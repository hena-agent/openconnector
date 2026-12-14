import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vault from "@connector/byok-vault";
import OpenAI from "openai";
import pg from "pg";
import { createApp } from "../src/app.js";
import { configureMedia, migrate, provision } from "../src/bootstrap.js";
import { workerVaultReader, workerVaultWriter } from "../src/byok.js";
import { createConsoleApp } from "../src/console/app.js";
import { readProviderSetup } from "../src/console/store.js";
import { builtinProviders } from "../src/providers/registry.js";
import type { AssetStore } from "../src/media/assets.js";
import { processNextJob } from "../src/media/worker.js";

const db = process.env.TEST_DATABASE_URL;
const host = "connector.localhost:3040";
const origin = `http://${host}`;
const body = { messages: [{ role: "user", content: "request-fixture" }], max_completion_tokens: 10 };

test("migrating the old vault disables its connection without switching to company billing", {
  skip: !db && "set TEST_DATABASE_URL for PostgreSQL",
}, async () => {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: db });
  const pool = new pg.Pool({ connectionString: db, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const directory = new URL("../migrations/", import.meta.url);
    const apply = async (file: string) => pool.query(await readFile(new URL(file, directory), "utf8"));
    await apply("001_chat.sql");
    await apply("002_media.sql");
    await apply("003_byok_console.sql");
    const project = { workspaceId: randomUUID(), projectId: randomUUID() };
    const companyId = randomUUID();
    await pool.query("INSERT INTO workspaces VALUES ($1,10000)", [project.workspaceId]);
    await pool.query("INSERT INTO projects VALUES ($1,$2,10000)", [project.projectId, project.workspaceId]);
    await pool.query("INSERT INTO connections (id,workspace_id,provider,payer,credential) VALUES ($1,$2,'openai','company','legacy-company')",
      [companyId, project.workspaceId]);
    await pool.query(`INSERT INTO project_models (id,workspace_id,project_id,connection_id,alias,provider_model,is_default,price_version,
      input_rate,output_rate,context_limit,output_limit) VALUES ($1,$2,$3,$4,'chat/primary','fixture-chat',true,'test-price',1,2,1000,100)`,
    [randomUUID(), project.workspaceId, project.projectId, companyId]);
    const oldConnection = crypto.randomUUID();
    await pool.query(`
      INSERT INTO connections (id,workspace_id,provider,payer,credential,owner_project_id,daily_request_limit,daily_unit_limit)
      VALUES ($1,$2,'openai','byok','kms:v1:legacy-fixture',$3,1,2000)
    `, [oldConnection, project.workspaceId, project.projectId]);
    await pool.query("UPDATE project_models SET byok_connection_id=$1 WHERE project_id=$2", [oldConnection, project.projectId]);
    await apply("004_worker_vault.sql");
    const { rows: [saved] } = await pool.query(
      "SELECT m.byok_connection_id,c.disabled_at,c.credential FROM project_models m JOIN connections c ON c.id=m.byok_connection_id",
    );
    assert.equal(saved.byok_connection_id, oldConnection);
    assert.ok(saved.disabled_at);
    assert.equal(saved.credential, null);
    assert.equal((await pool.query("SELECT action FROM console_actions")).rows[0].action, "byok_revoked");
    await apply("005_console_setup.sql");
    await apply("006_provider_connections.sql");
    const { rows: [assignment] } = await pool.query("SELECT connection_id,project_id FROM project_company_connections");
    assert.deepEqual(assignment, { connection_id: companyId, project_id: project.projectId });
    assert.equal((await pool.query("SELECT byok_connection_id FROM project_models")).rows[0].byok_connection_id, oldConnection);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  }
});

test("admin isolation and project BYOK limits, rotation, revocation, and queue handling", {
  skip: !db && "set TEST_DATABASE_URL for PostgreSQL", timeout: 20_000,
}, async (t) => {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const adminDb = new pg.Pool({ connectionString: db });
  const pool = new pg.Pool({ connectionString: db, options: `-c search_path=${schema}` });
  await adminDb.query(`CREATE SCHEMA ${schema}`);
  const encryptionKey = randomBytes(32);
  const env = {
    VAULT_MASTER_KEY: randomBytes(32).toString("hex"),
    VAULT_WRAP_TOKEN: randomBytes(32).toString("hex"),
    VAULT_UNWRAP_TOKEN: randomBytes(32).toString("hex"),
  };
  const url = "https://vault.test-connector.workers.dev";
  let opens = 0;
  let readerDown = false;
  const vaultCalls: string[] = [];
  const callVault: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, url);
    assert.equal(request.redirect, "error");
    const content = await request.clone().text();
    vaultCalls.push(content);
    assert.doesNotMatch(content, /test-user|provider_key|cfw:v1:/);
    if (new URL(request.url).pathname === "/v1/unwrap") {
      opens++;
      if (readerDown) return new Response(null, { status: 503 });
    }
    return vault.fetch(request, env);
  };
  const writer = workerVaultWriter({ BYOK_VAULT_URL: url, BYOK_VAULT_WRAP_TOKEN: env.VAULT_WRAP_TOKEN }, callVault)!;
  const reader = workerVaultReader({ BYOK_VAULT_URL: url, BYOK_VAULT_UNWRAP_TOKEN: env.VAULT_UNWRAP_TOKEN }, callVault)!;
  const assets: AssetStore = {
    async put() { assert.fail("no assets should be generated by this test"); },
    async read() { assert.fail("no assets should be read by this test"); },
    async sign() { throw new Error("no assets"); },
  };
  const token = randomBytes(32).toString("hex");
  const sent: string[] = [];
  const api = await createApp({
    pool, encryptionKey, assets, byokReader: reader,
    providers: builtinProviders((apiKey) => new OpenAI({
      apiKey, maxRetries: 0, logLevel: "off",
      fetch: async (_url, init) => {
        sent.push(new Headers(init?.headers).get("authorization")!);
        return Response.json({ model: "chat-fixture", usage: { prompt_tokens: 3, completion_tokens: 4 }, choices: [] });
      },
    })),
  });
  const console = await createConsoleApp({ pool, writer, token, port: 3040 });
  const noVault = await createConsoleApp({ pool, token, port: 3040 });
  t.after(async () => {
    await Promise.all([console.close(), noVault.close(), api.close()]);
    await pool.end();
    try { await adminDb.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await adminDb.end(); }
  });
  await migrate(pool);
  const provisionOptions = {
    encryptionKey, providerKey: "test-company-only-credential", providerModel: "chat-fixture",
    alias: "chat/primary", priceVersion: "test-price", contextLimit: 1000, outputLimit: 100,
    workspaceBudget: 10_000n, projectBudget: 10_000n, inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null,
  };
  const p = await provision(pool, provisionOptions);
  const other = await provision(pool, { ...provisionOptions, workspaceId: p.workspaceId });
  await configureMedia(pool, {
    encryptionKey, projectId: p.projectId, providerKey: "test-company-image-key", provider: "seedream",
    providerModel: "image-fixture", alias: "image/main", priceVersion: "test-media", unitRate: 20n,
  });

  const path = `/projects/${p.projectId}`;
  const page = await console.inject({ url: path, headers: { host } });
  assert.equal(page.headers.location, "/login");
  assert.equal((await console.inject({ url: "/login", headers: { host: "untrusted.local:3040" } })).statusCode, 403);
  const login = (app = console) => app.inject({
    url: "/login", method: "POST", headers: { host, origin, "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ token }).toString(),
  });
  const session = await login();
  const cookie = String(session.headers["set-cookie"]).split(";")[0];
  assert.equal(session.statusCode, 303);
  assert.match(String(session.headers["set-cookie"]), /HttpOnly; SameSite=Strict/);
  assert.match(String(session.headers["set-cookie"]), /; Secure/);
  assert.equal(session.headers["cache-control"], "no-store");
  assert.match(String(session.headers["content-security-policy"]), /form-action 'self'/);
  const post = (action: string, data: Record<string, string> = {}, overrides: Record<string, string> = {}, app = console) => app.inject({
    method: "POST", url: `${path}/${action}`, headers: { host, origin, cookie, "content-type": "application/x-www-form-urlencoded", ...overrides },
    payload: new URLSearchParams(data).toString(),
  });
  const chat = (key = p.projectKey) => api.inject({
    method: "POST", url: "/v1/chat/completions", headers: { authorization: `Bearer ${key}` }, payload: body,
  });

  const form = {
    provider: "openai", provider_key: "test-user-only-credential", connection: "company",
    request_limit: "1", unit_limit: "2000", scoped: "yes",
  };
  assert.equal((await post("connect-byok", form, { origin: "http://connector.localhost:9999" })).statusCode, 403);
  assert.equal((await post("connect-byok", { ...form, scoped: "no" })).statusCode, 400);
  const otherSession = await login(noVault);
  assert.equal((await post("connect-byok", form, { cookie: String(otherSession.headers["set-cookie"]).split(";")[0] }, noVault)).statusCode, 503);
  const connected = await post("connect-byok", form);
  assert.equal(connected.statusCode, 303, connected.body);
  const activeSetup = await readProviderSetup(pool, p.projectId, "openai");
  assert.equal(activeSetup.payer, "byok");
  assert.equal(activeSetup.connection, "ready");
  assert.deepEqual(Object.keys(activeSetup).sort(), ["alias", "connection", "model", "payer", "voiceAlias"]);
  assert.equal((await readProviderSetup(pool, other.projectId, "openai")).payer, "company");
  const { rows: [old] } = await pool.query("SELECT id, credential FROM connections WHERE payer='byok' AND provider='openai'");
  assert.match(old.credential, /^cfw:v1:/);
  assert.ok(!old.credential.includes(form.provider_key));
  await assert.rejects(reader.open(old.credential, {
    workspaceId: other.workspaceId, projectId: other.projectId, provider: "openai", connectionId: old.id,
  }));
  await assert.rejects(pool.query("UPDATE project_models SET byok_connection_id=$1 WHERE project_id=$2", [old.id, other.projectId]), /foreign key/);
  const dashboard = await console.inject({ url: path, headers: { host, cookie } });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /BYOK · 개인 부담/);
  assert.doesNotMatch(dashboard.body, /test-user-only|cfw:v1:|test-company-only/);
  assert.equal((await api.inject(path)).statusCode, 404);

  readerDown = true;
  assert.equal((await chat()).json().error.code, "connection_unavailable");
  assert.deepEqual(sent, []);
  readerDown = false;
  assert.equal((await post("budget", { target: "project", amount: "0" })).statusCode, 303);
  const blocked = await chat();
  assert.equal(blocked.statusCode, 402);
  assert.equal(blocked.json().error.message, "Project budget is set to $0.");
  assert.deepEqual(sent, []);
  assert.equal((await post("budget", { target: "project", amount: "0.000001" })).statusCode, 303);
  const responses = await Promise.all([chat(), chat()]);
  assert.deepEqual(responses.map((r) => r.statusCode).sort(), [200, 429]);
  assert.equal(responses.find((r) => r.statusCode === 429)!.json().error.code, "byok_quota_exceeded");
  assert.deepEqual(sent, [`Bearer ${form.provider_key}`]);
  const rotation = await post("connect-byok", { ...form, provider_key: "new-test-user-only-credential", connection: old.id });
  assert.equal(rotation.statusCode, 303);
  const { rows: [rotated] } = await pool.query("SELECT id FROM connections WHERE payer='byok' AND provider='openai' AND disabled_at IS NULL");
  assert.notEqual(rotated.id, old.id);
  assert.equal((await chat()).statusCode, 429, "daily quota should survive credential rotation");
  const oldRow = await pool.query("SELECT credential,disabled_at FROM connections WHERE id=$1", [old.id]);
  assert.equal(oldRow.rows[0].credential, null);
  assert.ok(oldRow.rows[0].disabled_at);
  assert.equal((await post("revoke-byok", { provider: "openai", connection: old.id })).statusCode, 409);
  assert.equal((await post("revoke-byok", { provider: "openai", connection: rotated.id })).statusCode, 303);
  assert.deepEqual(await readProviderSetup(pool, p.projectId, "openai"), { ...activeSetup, connection: "unavailable" });
  assert.equal((await chat()).statusCode, 503);
  assert.equal(sent.length, 1, "a blocked connection never falls back");
  assert.equal((await chat(other.projectKey)).statusCode, 200);
  assert.equal(sent.at(-1), "Bearer test-company-only-credential");
  assert.equal((await post("use-company", { provider: "openai", connection: rotated.id })).statusCode, 303);
  assert.deepEqual(await readProviderSetup(pool, p.projectId, "openai"), { ...activeSetup, payer: "company" });
  assert.equal((await chat()).statusCode, 402, "company reservation exceeds the positive balance");

  const imageConfig = { ...form, provider: "seedream", provider_key: "test-user-image-credential", request_limit: "5", unit_limit: "5" };
  assert.equal((await post("connect-byok", imageConfig)).statusCode, 303);
  const queued = await api.inject({
    method: "POST", url: "/v1/jobs/images", payload: { prompt: "test" },
    headers: { authorization: `Bearer ${p.projectKey}`, "idempotency-key": "revoke-before-claim" },
  });
  assert.equal(queued.statusCode, 202, queued.body);
  const { rows: [mediaConnection] } = await pool.query("SELECT id FROM connections WHERE payer='byok' AND provider='seedream'");
  assert.equal((await post("revoke-byok", { provider: "seedream", connection: mediaConnection.id })).statusCode, 303);
  const before = opens;
  assert.equal(await processNextJob({
    pool, key: encryptionKey, assets, byokReader: reader, request: async () => { assert.fail("revoked key must not be sent"); },
  }), true);
  assert.equal(opens, before, "the worker must not decrypt a disabled connection");
  const { rows: [jobRequest] } = await pool.query("SELECT state FROM requests WHERE id=$1", [queued.json().id]);
  assert.equal(jobRequest.state, "not_sent");

  const issued = await post("issue-key");
  assert.equal(issued.statusCode, 201, issued.body);
  const oneTimeKey = issued.body.match(/cn_[A-Za-z0-9_-]{43}/)?.[0];
  assert.ok(oneTimeKey);
  assert.equal((await chat(oneTimeKey)).statusCode, 402);
  assert.equal((await post("revoke-key", { key_id: p.keyId })).statusCode, 303);
  assert.equal((await chat()).statusCode, 401);
  assert.equal((await console.inject({ method: "POST", url: "/logout", headers: { host, origin, cookie } })).statusCode, 303);
  assert.equal((await console.inject({ url: path, headers: { host, cookie } })).headers.location, "/login");
  assert.ok(vaultCalls.every((content) => Object.keys(JSON.parse(content)).every((key) => key === "scope" || key === "wrapped_key")));
});
