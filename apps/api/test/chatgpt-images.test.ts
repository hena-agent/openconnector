import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import OpenAI from "openai";
import pg from "pg";
import sharp from "sharp";
import { createApp } from "../src/app.js";
import { migrate, provision } from "../src/bootstrap.js";
import { chatgptAccess, saveWorkspaceChatgptConnection } from "../src/chatgpt-connections.js";
import { saveWorkspaceModel } from "../src/console/store.js";
import type { AssetStore } from "../src/media/assets.js";
import { processNextJob } from "../src/media/worker.js";
import { chatgptCodexResource, deviceClientId } from "../src/providers/chatgpt-auth.js";
import { generateChatgptImage } from "../src/providers/chatgpt-images.js";
import { builtinProviders } from "../src/providers/registry.js";

test("image errors are terminal, sanitized and never retried against another endpoint", async () => {
  const input = { capability: "image", prompt: "test" } as const;
  const grant = { baseUrl: chatgptCodexResource, token: "test" };
  let calls = 0;
  for (const [status, code] of [[429, "chatgpt_usage_limit_reached"], [401, "chatgpt_reauth_required"],
    [403, "image_generation_unavailable"], [200, "invalid_provider_output"]] as const) {
    const result = await generateChatgptImage(input, grant, async () => {
      calls++;
      return Response.json({ error: { type: "usage_limit_reached", message: "secret" } }, { status });
    }, AbortSignal.timeout(1000));
    assert.equal(result.error, code);
    assert.doesNotMatch(JSON.stringify(result), /secret/);
  }
  await assert.rejects(generateChatgptImage(input, { ...grant, baseUrl: "https://api.openai.com/v1" },
    async () => { calls++; return new Response(); }, AbortSignal.timeout(1000)));
  assert.equal(calls, 4);
});

const database = process.env.TEST_DATABASE_URL;
test("Device OAuth images: project gates, refresh, SDK generation and multipart edit, usage, replay and revocation",
  { skip: !database, timeout: 20_000 }, async t => {
    const schema = `test_${randomBytes(8).toString("hex")}`;
    const db = new pg.Pool({ connectionString: database });
    const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
    const key = randomBytes(32);
    const files = new Map<string, Buffer>();
    const assets: AssetStore = {
      async put(path, _, data) { files.set(path, data); },
      async read(path) { return files.get(path)!; },
      async sign(path) { return { url: `https://example.org/${path}`, expiresAt: new Date() }; },
    };
    t.after(async () => {
      await pool.end();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    });
    await db.query(`CREATE SCHEMA ${schema}`);
    await migrate(pool);
    const config = { encryptionKey: key, providerKey: "fixture-openai-key", providerModel: "fixture-chat",
      alias: "chat/primary", priceVersion: "fixture", contextLimit: 1000, outputLimit: 100,
      workspaceBudget: 1500n, projectBudget: 1500n, inputRate: 1n, outputRate: 2n, cachedInputRate: null };
    const project = await provision(pool, config);
    const other = await provision(pool, { ...config, workspaceId: project.workspaceId });
    const session = { clientId: deviceClientId, subject: "subject", hostId: "host", accountId: "account",
      accessToken: "old", refreshToken: "refresh", idToken: "id", expiresAt: 1, models: ["text-only"] };
    const connectionId = await saveWorkspaceChatgptConnection(pool, key, project.workspaceId, "Device", session);
    const model = "image/chatgpt";
    const form = { provider: "openai-chatgpt", model: "gpt-image-2", connectionId, providerKey: null,
      capability: "image", modelId: null, alias: model, priceVersion: "chatgpt-plan" } as const;
    const browser = await saveWorkspaceChatgptConnection(pool, key, project.workspaceId, "Browser", { ...session, clientId: "oaiapp_test" });
    await assert.rejects(saveWorkspaceModel(pool, project.workspaceId, { ...form, connectionId: browser }, key));
    await saveWorkspaceModel(pool, project.workspaceId, form, key);
    const png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "white" } }).png().toBuffer();
    const calls: string[] = [];
    const mock: typeof fetch = async (url, init) => {
      calls.push(String(url));
      if (String(url).endsWith("/oauth/token")) return Response.json({
        access_token: "new", refresh_token: "rotated", expires_in: 3600, token_type: "Bearer",
      });
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer new");
      assert.equal(headers.get("chatgpt-account-id"), "account");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "gpt-image-2");
      if (String(url).endsWith("/edits")) assert.equal(body.images[0].image_url, `data:image/png;base64,${png.toString("base64")}`);
      else assert.equal(body.size, "1024x1024");
      return Response.json({ data: [{ b64_json: png.toString("base64") }] });
    };
    const providers = builtinProviders(undefined, undefined, undefined, [chatgptAccess(pool, key, mock), undefined, mock, [project.projectId]]);
    const app = await createApp({ pool, encryptionKey: key, assets, providers });
    t.after(() => app.close());
    const sdk = new OpenAI({ baseURL: `${await app.listen({ host: "127.0.0.1", port: 0 })}/v1`, apiKey: project.projectKey, maxRetries: 0 });
    const spec = (await app.inject("/openapi.json")).json();
    const content = spec.paths["/v1/images/edits"].post.requestBody.content;
    assert.ok(content["multipart/form-data"].schema.properties.image);
    assert.ok(content["application/json"].schema.properties.images);
    assert.ok((await sdk.models.list()).data.some(item => item.id === model));
    const hidden = await app.inject({ url: "/v1/models", headers: { authorization: `Bearer ${other.projectKey}` } });
    assert.doesNotMatch(hidden.body, /image\/chatgpt/);
    const hosted = await app.inject({ method: "POST", url: "/v1/responses", headers: { authorization: `Bearer ${project.projectKey}` },
      payload: { model: "chat/primary", input: "test", tools: [{ type: "image_generation" }] } });
    assert.equal(hosted.json().error.code, "unsupported_feature");
    const payload = { model, prompt: "private prompt", size: "1024x1024" } as const;
    const post = (id: string, body: object, token = project.projectKey) => app.inject({ method: "POST", url: "/v1/jobs/images",
      headers: { authorization: `Bearer ${token}`, "idempotency-key": id }, payload: body });
    assert.equal((await post("blocked", payload, other.projectKey)).statusCode, 403);
    assert.equal((await post("raw", { ...payload, model: form.model })).statusCode, 404);
    assert.equal((await post("remote", { ...payload, images: ["https://example.org/image.png"] })).statusCode, 400);
    const [a, b] = await Promise.all([post("once", payload), post("once", payload)]);
    assert.equal(a.statusCode, 202, a.body);
    assert.equal(a.json().id, b.json().id);
    assert.equal((await post("once", { ...payload, quality: "high" })).statusCode, 409);
    const run = () => processNextJob({ pool, key, assets, providers, request: mock });
    assert.ok(await run());
    const generated = await sdk.images.generate(payload, { headers: { "Idempotency-Key": "once" } });
    assert.ok(generated.data?.[0]?.b64_json);
    const edit = { model, prompt: "edit", output_format: "webp" } as const;
    assert.equal((await post("edit", { ...edit, images: [`data:image/png;base64,${png.toString("base64")}`] })).statusCode, 202);
    assert.ok(await run());
    const edited = await sdk.images.edit({ ...edit, image: new File([new Uint8Array(png)], "input.png", { type: "image/png" }) },
      { headers: { "Idempotency-Key": "edit" } });
    assert.equal(Buffer.from(edited.data![0]!.b64_json!, "base64").toString("ascii", 8, 12), "WEBP");
    const ledger = await pool.query("SELECT * FROM requests ORDER BY created_at");
    assert.equal(ledger.rows.length, 2);
    for (const row of ledger.rows) {
      assert.equal(row.state, "settled");
      assert.equal(row.reserved_microusd, null);
      assert.equal(row.calculated_microusd, null);
      assert.equal(row.usage.generated_images, 1);
    }
    assert.equal(ledger.rows[1].usage.input_images, 1);
    const queued = await post("revoked", payload);
    await pool.query("UPDATE connections SET disabled_at=now(),credential=NULL WHERE id=$1", [connectionId]);
    assert.ok(await run());
    assert.equal((await pool.query("SELECT error_code FROM media_jobs WHERE id=$1", [queued.json().id])).rows[0].error_code, "invalid_connection");
    assert.deepEqual(calls, ["https://auth.openai.com/oauth/token", `${chatgptCodexResource}/images/generations`, `${chatgptCodexResource}/images/edits`]);
  });
