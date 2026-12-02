import pg from "pg";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { createApp } from "./app.js";
import { workerVaultReader } from "./byok.js";
import { s3FromEnv } from "./media/assets.js";
import { encryptionKey } from "./secrets.js";
import { builtinProviders } from "./providers/registry.js";
import { chatgptAccess, chatgptProjects } from "./chatgpt-connections.js";
import { purgeExpiredResponses } from "./stored-responses.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");
const key = encryptionKey(process.env.CONNECTOR_ENCRYPTION_KEY);
const host = process.env.HOST ?? "127.0.0.1";
const llmOnly = process.env.CONNECTOR_LLM_ONLY === "1";
const chatgptAllowed = chatgptProjects(process.env.CONNECTOR_CHATGPT_PLAN_PROJECTS);
const loopback = process.env.CONNECTOR_PUBLIC_GATEWAY !== "1" && (host === "127.0.0.1" || host === "::1");
const chatgptEnabled = loopback || process.env.CONNECTOR_CHATGPT_HOSTED === "1";
const s3 = llmOnly ? undefined : s3FromEnv(process.env);
const byokReader = workerVaultReader(process.env);
const pool = new pg.Pool({ connectionString });
const app = await createApp({
  pool, encryptionKey: key, assets: s3?.store, byokReader, logger: true, llmOnly,
  providers: builtinProviders(undefined, process.env.CONNECTOR_ANTHROPIC_WORKLOADS, process.env.CONNECTOR_VERTEX_WORKLOADS,
    [chatgptEnabled ? chatgptAccess(pool, key) : undefined, chatgptAllowed.length ? chatgptAllowed : undefined]),
  checkStorage: s3 ? async () => {
    await s3.client.send(new HeadBucketCommand({ Bucket: s3.bucket }), { abortSignal: AbortSignal.timeout(1500) });
    return true;
  } : undefined,
});
pool.on("error", () => app.log.error("Unexpected idle database connection error"));
let purgeTimer: NodeJS.Timeout | undefined;
let purgeRunning: Promise<void> | undefined;
function purge() {
  purgeRunning ??= purgeExpiredResponses(pool)
    .catch(() => app.log.error("Could not purge expired responses"))
    .finally(() => { purgeRunning = undefined; });
}
app.addHook("onClose", async () => {
  clearInterval(purgeTimer);
  await purgeRunning;
  s3?.client.destroy();
  await pool.end();
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
}

try {
  await pool.query("SELECT byok_connection_id FROM effective_project_models LIMIT 0");
  await pool.query("SELECT id FROM stored_responses LIMIT 0");
  await app.listen({ host, port: Number(process.env.PORT ?? "3000") });
  purge();
  purgeTimer = setInterval(purge, 60_000).unref();
} catch {
  app.log.error("Could not start the gateway. Check the database connection, run migrations, and verify the configured port.");
  await app.close();
  process.exitCode = 1;
}
