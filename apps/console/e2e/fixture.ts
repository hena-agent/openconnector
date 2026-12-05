import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { get } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test as base } from "@playwright/test";
import pg from "pg";
import { createApp } from "../../api/dist/src/app.js";
import { issueConsoleRecovery, migrate, provision } from "../../api/dist/src/bootstrap.js";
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

function probeConsole(port: number, host: string, basePath: string) {
  return new Promise<number | undefined>((resolve) => {
    const request = get({ hostname: "127.0.0.1", port, path: `${basePath}/en/login`, headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    request.once("error", () => resolve(undefined));
    request.setTimeout(500, () => request.destroy());
  });
}

export const test = base.extend<{
  localOAuthPreview: boolean;
  consoleAuthMode: "legacy" | "invite" | "local";
  publicSignup: boolean;
  connector: { consoleURL: string; gatewayURL: string; token: string;
    activity: () => Promise<{ providerCalls: number; requests: number; jobs: number; storageChecks: number }>;
    seedTeam: (ownerEmail: string) => Promise<{ workspace: string; project: string; otherProject: string }>;
    memberWorkspaces: (email: string) => Promise<{ id: string; budget: string; role: string }[]>;
    exhaustSignupMail: () => Promise<void>;
    issueRecovery: (email: string) => Promise<string>;
    mail: () => Promise<{ to: string; text: string }[]>;
    seedUsage: () => Promise<{ projectId: string; unconfirmedId: string; notSentId: string; otherId: string }> };
}>({
  localOAuthPreview: [true, { option: true }],
  consoleAuthMode: ["legacy", { option: true }],
  publicSignup: [false, { option: true }],
  connector: async ({ localOAuthPreview, consoleAuthMode, publicSignup }, use, testInfo) => {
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
      const basePath = process.env.CONNECTOR_CONSOLE_BASE_PATH ?? "";
      const consoleURL = `http://${host}${basePath}`;
      const mailbox = testInfo.outputPath("console-mail.jsonl");
      const bin = createRequire(import.meta.url).resolve("next/dist/bin/next");
      const child = spawn(process.execPath, [bin, "start", "--hostname", "127.0.0.1", "--port", String(port)], {
        cwd: new URL("../", import.meta.url),
        env: {
          ...process.env, ADMIN_DATABASE_URL: isolated.href, ADMIN_PORT: String(port),
          ADMIN_ORIGIN: "", ADMIN_ACCESS_PROXY_SECRET: "", ADMIN_AUTH_MODE: consoleAuthMode,
          ADMIN_ALLOW_SIGNUP: String(publicSignup),
          ADMIN_AUTH_SECRET: randomBytes(32).toString("hex"), ADMIN_MAIL_FROM: "auth@example.test",
          ADMIN_RESEND_API_KEY: "fixture", ADMIN_MAIL_SMTP_URL: "", TEST_CONSOLE_MAILBOX: mailbox,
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
        status = await probeConsole(port, host, basePath);
        if (status === (consoleAuthMode === "local" ? 307 : 200)) break;
        await delay(100);
      }
      assert.ok(status === (consoleAuthMode === "local" ? 307 : 200) && !stopped,
        `Next.js test console did not start (HTTP ${status ?? "unavailable"}):\n${output}`);
      await use({
        consoleURL, gatewayURL, token, activity: async () => {
          const { rows: [counts] } = await pool.query<{ requests: number; jobs: number }>(`
            SELECT (SELECT count(*)::int FROM requests) AS requests, (SELECT count(*)::int FROM media_jobs) AS jobs
          `);
          return { providerCalls, storageChecks, ...counts };
        },
        mail: async () => {
          const content = await readFile(mailbox, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return "";
            throw error;
          });
          return content.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
        },
        seedTeam: async (ownerEmail) => {
          const workspace = randomUUID(), project = randomUUID(), otherWorkspace = randomUUID(), otherProject = randomUUID();
          await pool.query("INSERT INTO workspaces (id,monthly_budget_microusd) VALUES ($1,20000000),($2,50000000)", [workspace, otherWorkspace]);
          await pool.query(`INSERT INTO projects (id,workspace_id,monthly_budget_microusd,name)
            VALUES ($1,$2,10000000,'Team project'),($3,$4,10000000,'Unrelated project')`,
          [project, workspace, otherProject, otherWorkspace]);
          await pool.query("INSERT INTO console_workspace_invitations (workspace_id,email,role) VALUES ($1,$2,'owner')", [workspace, ownerEmail]);
          return { workspace, project, otherProject };
        },
        memberWorkspaces: async (email) => {
          const { rows } = await pool.query<{ id: string; budget: string; role: string }>(`
            SELECT w.id,w.monthly_budget_microusd AS budget,m.role
            FROM console_users u JOIN console_workspace_members m ON m.user_id=u.id
            JOIN workspaces w ON w.id=m.workspace_id WHERE u.email=$1`, [email]);
          return rows;
        },
        exhaustSignupMail: async () => {
          await pool.query(`INSERT INTO console_mail_daily (day,purpose,sends)
            VALUES ((now() AT TIME ZONE 'UTC')::date,'signup',30)`);
        },
        issueRecovery: async (email) => {
          const token = randomBytes(32).toString("base64url");
          const digest = createHash("sha256").update(`reset-password:${token}`).digest("base64url");
          assert.equal(await issueConsoleRecovery(pool, email, digest), true);
          return `${consoleURL}/en/reset-password#${token}`;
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
