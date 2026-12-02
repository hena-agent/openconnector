import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { get } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test as base } from "@playwright/test";
import pg from "pg";
import { createApp } from "../../api/dist/src/app.js";
import { migrate, provision } from "../../api/dist/src/bootstrap.js";
import { builtinProviders } from "../../api/dist/src/providers/registry.js";
import { compatibleClient } from "../../api/dist/src/providers/openai.js";

const usage = {
  prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 4 },
};
export const model = "fixture-browser-chat";
export const providerKey = "fixture-browser-company-key";
export const database = process.env.TEST_DATABASE_URL;

async function freePort() {
  const listener = createServer();
  return new Promise<number>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const address = listener.address();
      assert.ok(address && typeof address !== "string");
      listener.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

function probeConsole(port: number, host: string) {
  return new Promise<number | undefined>((resolve) => {
    const request = get({ hostname: "127.0.0.1", port, path: "/en/login", headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once("error", () => resolve(undefined));
    request.setTimeout(500, () => request.destroy());
  });
}

export const test = base.extend<{
  localOAuthPreview: boolean;
  connector: { consoleURL: string; gatewayURL: string; token: string;
    activity: () => Promise<{ providerCalls: number; requests: number; jobs: number; storageChecks: number }>;
    seedUsage: () => Promise<{ projectId: string; unconfirmedId: string; notSentId: string; otherId: string }> };
}>({
  localOAuthPreview: [true, { option: true }],
  connector: async ({ localOAuthPreview }, use) => {
    assert.ok(database, "Set TEST_DATABASE_URL to a PostgreSQL test database");
    const schema = `test_console_browser_${randomBytes(8).toString("hex")}`;
    const admin = new pg.Pool({ connectionString: database, connectionTimeoutMillis: 3000 });
    const isolated = new URL(database);
    isolated.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: isolated.href });
    const encryptionKey = randomBytes(32);
    const token = `local:${randomBytes(48).toString("base64url")}`;
    let gateway: Awaited<ReturnType<typeof createApp>> | undefined;
    let cleanupConsole: (() => Promise<void>) | undefined;
    let schemaCreated = false;
    let providerCalls = 0;
    let storageChecks = 0;
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      schemaCreated = true;
      await migrate(pool, new URL("../../api/migrations/", import.meta.url));
      gateway = await createApp({
        pool, encryptionKey, checkStorage: async () => { storageChecks++; return false; },
        providers: builtinProviders((apiKey) => compatibleClient(apiKey, "https://api.openai.com/v1", async (_url, init) => {
          providerCalls++;
          assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${providerKey}`);
          assert.equal(JSON.parse(String(init?.body)).model, model);
          const frame = { id: "chatcmpl-browser", object: "chat.completion.chunk", model, created: 1 };
          const chunks = [
            { ...frame, choices: [{ index: 0, delta: { role: "assistant", content: "Browser verified" }, finish_reason: null }] },
            { ...frame, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
            { ...frame, choices: [], usage },
          ];
          return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } });
        })),
      });
      const gatewayURL = `${await gateway.listen({ host: "127.0.0.1", port: 0 })}/v1`;
      const port = await freePort();
      const host = `connector.localhost:${port}`;
      const consoleURL = `http://${host}`;
      const bin = createRequire(import.meta.url).resolve("next/dist/bin/next");
      const child = spawn(process.execPath, [bin, "start", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env, ADMIN_DATABASE_URL: isolated.href, ADMIN_PORT: String(port),
          ADMIN_BIND: localOAuthPreview ? "127.0.0.1" : "0.0.0.0",
          ADMIN_GATEWAY_PORT: new URL(gatewayURL).port, CONNECTOR_ADMIN_TOKEN: token,
          CONNECTOR_ADMIN_COMPANY_KEY: encryptionKey.toString("hex"), BYOK_VAULT_URL: "", BYOK_VAULT_WRAP_TOKEN: "",
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${new URL("./chatgpt-mock.mjs", import.meta.url).href}`.trim(),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (bytes) => { output = (output + bytes.toString()).slice(-4000); });
      }
      let stopped = false;
      const closed = new Promise<void>((resolve) => {
        child.once("error", (error) => { output += error.message; });
        child.once("close", () => { stopped = true; resolve(); });
      });
      cleanupConsole = async () => {
        if (!stopped) {
          child.kill("SIGTERM");
          const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
          try { await closed; } finally { clearTimeout(kill); }
        }
      };
      // Use an explicit Host header for Node readiness; Chromium resolves *.localhost itself.
      let status: number | undefined;
      for (let attempt = 0; attempt < 30 && !stopped; attempt++) {
        status = await probeConsole(port, host);
        if (status === 200) break;
        await delay(100);
      }
      assert.ok(status === 200 && !stopped, `Next.js test console did not start (HTTP ${status ?? "unavailable"}):\n${output}`);
      await use({
        consoleURL, gatewayURL, token, activity: async () => {
          const { rows: [counts] } = await pool.query<{ requests: number; jobs: number }>(`
            SELECT (SELECT count(*)::int FROM requests) AS requests, (SELECT count(*)::int FROM media_jobs) AS jobs
          `);
          return { providerCalls, storageChecks, ...counts };
        },
        seedUsage: async () => {
          const config = { encryptionKey, providerKey, providerModel: model, alias: "chat/primary", priceVersion: "fixture-v1",
            contextLimit: 1024, outputLimit: 100, inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null,
            workspaceBudget: 25_000_000n, projectBudget: 10_000_000n };
          const project = await provision(pool, config);
          const other = await provision(pool, { ...config, workspaceId: project.workspaceId });
          const byok = randomUUID();
          // Historical BYOK ledger rows may outlive their revoked connection.
          await pool.query(`INSERT INTO connections (id,workspace_id,owner_project_id,provider,payer,disabled_at,
            daily_request_limit,daily_unit_limit) VALUES ($1,$2,$3,'openai','byok',now(),1,2000)`,
          [byok, project.workspaceId, project.projectId]);
          const input = (state: string, payer = "company", age = 100, reported = "historic-model") =>
            ({ id: randomUUID(), state, payer, age, reported });
          const unconfirmed = input("unconfirmed");
          const notSent = input("not_sent");
          const otherUnconfirmed = input("unconfirmed");
          async function insert(target: typeof project, rows: ReturnType<typeof input>[]) {
            await pool.query(`
              INSERT INTO requests (id,workspace_id,project_id,project_key_id,connection_id,provider,provider_model,
                reported_model,price_version,payer,state,created_at,budget_month,reserved_microusd,calculated_microusd,
                confirmed_microusd,quota_day,reserved_units)
              SELECT f.id,m.workspace_id,m.project_id,$2,
                CASE WHEN f.payer='byok' THEN $3::uuid ELSE m.connection_id END,m.provider,m.provider_model,f.reported,
                m.price_version,f.payer,f.state,now()-f.age*interval '1 minute',date_trunc('month',now() AT TIME ZONE 'UTC')::date,
                20,CASE WHEN f.state='settled' THEN 10 END,CASE WHEN f.state='settled' THEN 12 END,
                CASE WHEN f.payer='byok' THEN current_date END,CASE WHEN f.payer='byok' THEN 25 END
              FROM project_models m CROSS JOIN jsonb_to_recordset($4) AS f(id uuid,state text,payer text,age int,reported text)
              WHERE m.project_id=$1 AND m.is_default
            `, [target.projectId, target.keyId, byok, JSON.stringify(rows)]);
          }
          await insert(project, [...Array.from({ length: 51 }, (_, index) => input("settled", "company", index, "current-model")),
            unconfirmed, notSent, input("unconfirmed", "byok")]);
          await insert(other, [otherUnconfirmed]);
          return { projectId: project.projectId, unconfirmedId: unconfirmed.id, notSentId: notSent.id, otherId: otherUnconfirmed.id };
        },
      });
    } finally {
      try {
        await cleanupConsole?.();
        await gateway?.close();
      } finally {
        try {
          await pool.end();
          if (schemaCreated) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        } finally {
          await admin.end();
        }
      }
    }
  },
});
