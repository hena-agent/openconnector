import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { workerVaultReader } from "./byok.js";
import { s3FromEnv } from "./media/assets.js";
import { expireJobs } from "./media/store.js";
import { processNextJob } from "./media/worker.js";
import { encryptionKey } from "./secrets.js";
import { runtimeChatgpt } from "./chatgpt-connections.js";
import { builtinProviders } from "./providers/registry.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL is required");
const key = encryptionKey(process.env.CONNECTOR_ENCRYPTION_KEY);
const s3 = s3FromEnv(process.env);
if (!s3) throw new Error("S3_BUCKET is required for the worker");
const byokReader = workerVaultReader(process.env);
const pool = new pg.Pool({ connectionString });
const providers = builtinProviders(undefined, undefined, undefined, runtimeChatgpt(pool, key, process.env));
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => shutdown.abort());
pool.on("error", () => console.error("Unexpected idle worker database connection error"));
const workerId = randomUUID();
let heartbeatTimer: NodeJS.Timeout | undefined;
let heartbeatWrite: Promise<unknown> | undefined;
const beat = () => {
  if (heartbeatWrite) return heartbeatWrite;
  heartbeatWrite = pool.query(`INSERT INTO worker_heartbeats (id) VALUES ($1)
    ON CONFLICT (id) DO UPDATE SET seen_at=clock_timestamp()`, [workerId]).finally(() => { heartbeatWrite = undefined; });
  return heartbeatWrite;
};

try {
  await pool.query("SELECT reserved_units FROM requests LIMIT 0");
  await pool.query("DELETE FROM worker_heartbeats WHERE seen_at < now() - interval '1 day'");
  await beat();
  heartbeatTimer = setInterval(() => { void beat().catch(() => console.error("Worker heartbeat write failed.")); }, 10_000);
  heartbeatTimer.unref();
  console.log("Media worker ready.");
  let nextSweep = 0;
  while (!shutdown.signal.aborted) {
    try {
      if (Date.now() >= nextSweep) {
        await expireJobs(pool);
        nextSweep = Date.now() + 10_000;
      }
      if (await processNextJob({ pool, key, assets: s3.store, byokReader, providers })) continue;
    } catch {
      console.error("Media worker iteration failed.");
    }
    await wait(1000, undefined, { signal: shutdown.signal }).catch((error) => {
      if (!shutdown.signal.aborted) throw error;
    });
  }
} catch {
  console.error("The media worker stopped. Check database configuration and migrations.");
  process.exitCode = 1;
} finally {
  clearInterval(heartbeatTimer);
  await heartbeatWrite?.catch(() => {});
  if (heartbeatTimer) await pool.query("DELETE FROM worker_heartbeats WHERE id=$1", [workerId]).catch(() => {});
  s3.client.destroy();
  await pool.end();
}
