import pg from "pg";
import { HeadBucketCommand } from "@aws-sdk/client-s3";
import { createApp } from "./app.js";
import { workerVaultReader } from "./byok.js";
import { s3FromEnv } from "./media/assets.js";
import { encryptionKey } from "./secrets.js";
import { builtinProviders } from "./providers/registry.js";
import { chatgptAccess, chatgptProjects } from "./chatgpt-connections.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");
const key = encryptionKey(process.env.CONNECTOR_ENCRYPTION_KEY);
const host = process.env.HOST ?? "127.0.0.1";
const chatgptAllowed = chatgptProjects(process.env.CONNECTOR_CHATGPT_PLAN_PROJECTS);
const loopback = host === "127.0.0.1" || host === "::1";
const s3 = s3FromEnv(process.env);
const byokReader = workerVaultReader(process.env);
const pool = new pg.Pool({ connectionString });
const app = await createApp({
  pool, encryptionKey: key, assets: s3?.store, byokReader, logger: true,
  providers: builtinProviders(undefined, process.env.CONNECTOR_ANTHROPIC_WORKLOADS, process.env.CONNECTOR_VERTEX_WORKLOADS,
    [loopback ? chatgptAccess(pool, key) : undefined, chatgptAllowed.length ? chatgptAllowed : undefined]),
  checkStorage: s3 ? async () => {
    await s3.client.send(new HeadBucketCommand({ Bucket: s3.bucket }), { abortSignal: AbortSignal.timeout(1500) });
    return true;
  } : undefined,
});
pool.on("error", () => app.log.error("Unexpected idle database connection error"));
app.addHook("onClose", async () => {
  s3?.client.destroy();
  await pool.end();
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
}

try {
  await pool.query("SELECT byok_connection_id FROM project_models LIMIT 0");
  await app.listen({ host, port: Number(process.env.PORT ?? "3000") });
} catch {
  app.log.error("Could not start the gateway. Check the database connection, run migrations, and verify the configured port.");
  await app.close();
  process.exitCode = 1;
}
