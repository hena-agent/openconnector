import { readFile } from "node:fs/promises";
import pg from "pg";
import { migrate } from "./dist/src/bootstrap.js";
import { transaction } from "./dist/src/store.js";

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error("Set MIGRATION_DATABASE_URL for the deploy hook.");
const pool = new pg.Pool({ connectionString });
try {
  await migrate(pool);
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(197121319, 2)");
    const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'connector_runtime'");
    if (!rowCount) {
      for (const file of ["postgres-roles", "postgres-console-setup", "postgres-provider-connections", "postgres-workload-identity"]) {
        const sql = await readFile(new URL(`../../ops/${file}.sql`, import.meta.url), "utf8");
        await client.query(sql.replace(/^BEGIN;\s*$/m, "").replace(/^COMMIT;\s*$/m, ""));
      }
    }
    await client.query("GRANT connector_runtime TO connector_api_login");
    await client.query("GRANT connector_console TO connector_admin_login");
  });
  console.log("Database migrations and service roles ready.");
} catch {
  console.error("Database migration or role setup failed.");
  process.exitCode = 1;
} finally {
  await pool.end();
}
