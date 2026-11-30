import pg from "pg";
import { workerVaultWriter } from "../byok.js";
import { createConsoleApp } from "./app.js";

const connectionString = process.env.ADMIN_DATABASE_URL ?? process.env.DATABASE_URL;
if (!connectionString) throw new Error("ADMIN_DATABASE_URL or DATABASE_URL is required");
const token = process.env.CONNECTOR_ADMIN_TOKEN;
if (!token) throw new Error("CONNECTOR_ADMIN_TOKEN is required");
const port = Number(process.env.ADMIN_PORT ?? "3040");
const writer = workerVaultWriter(process.env);
const pool = new pg.Pool({ connectionString });
const app = await createConsoleApp({ pool, token, port, writer });
pool.on("error", () => console.error("Unexpected idle console database connection error"));
app.addHook("onClose", async () => {
  await pool.end();
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void app.close().catch(() => { process.exitCode = 1; }); });
}

try {
  await pool.query("SELECT 1 FROM console_actions LIMIT 0");
  await app.listen({ host: "127.0.0.1", port });
  console.log(`OpenConnector console · http://connector.localhost:${port}`);
} catch {
  console.error("Could not start the console. Check database migrations and the port.");
  await app.close();
  process.exitCode = 1;
}
