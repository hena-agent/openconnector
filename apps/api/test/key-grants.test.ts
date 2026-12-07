import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import pg from "pg";

test("key name migration preserves column-scoped privileges for deployment-specific roles", {
  skip: !process.env.TEST_DATABASE_URL ? "set TEST_DATABASE_URL to a PostgreSQL test database" : false,
}, async (t) => {
  const suffix = randomBytes(8).toString("hex");
  const schema = `test_key_grants_${suffix}`;
  const consoleRole = `test_key_console_${suffix}`;
  const readerRole = `test_key_reader_${suffix}`;
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const client = await pool.connect();
  try {
    const { rows: [privileges] } = await client.query<{ can_create_role: boolean }>(
      "SELECT rolsuper OR rolcreaterole AS can_create_role FROM pg_roles WHERE rolname=current_user");
    if (!privileges.can_create_role) {
      t.skip("the test database user needs CREATEROLE to verify column-scoped grants");
      return;
    }
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`CREATE ROLE "${consoleRole}" NOLOGIN`);
    await client.query(`CREATE ROLE "${readerRole}" NOLOGIN`);
    await client.query(`SET search_path TO "${schema}"`);
    await client.query("CREATE TABLE project_keys (id uuid, project_id uuid, key_hash text, name text, revoked_at timestamptz)");
    await client.query("CREATE TABLE console_actions (action text CONSTRAINT console_actions_action_check CHECK (action <> ''))");
    await client.query(`GRANT SELECT (id, project_id), INSERT (id, project_id, key_hash), UPDATE (revoked_at) ON project_keys TO "${consoleRole}"`);
    await client.query(`GRANT SELECT (id, project_id) ON project_keys TO "${readerRole}"`);
    const sql = await readFile(new URL("../migrations/033_project_key_name_grants.sql", import.meta.url), "utf8");
    await client.query(sql);
    await client.query(await readFile(new URL("../migrations/034_rename_project_keys.sql", import.meta.url), "utf8"));
    const { rows: [row] } = await client.query<{
      console_read: boolean; console_write: boolean; hash_read: boolean; reader_read: boolean; reader_write: boolean; console_update: boolean; reader_update: boolean;
    }>(`SELECT
      has_column_privilege($1, 'project_keys', 'name', 'SELECT') AS console_read,
      has_column_privilege($1, 'project_keys', 'name', 'INSERT') AS console_write,
      has_column_privilege($1, 'project_keys', 'key_hash', 'SELECT') AS hash_read,
      has_column_privilege($2, 'project_keys', 'name', 'SELECT') AS reader_read,
      has_column_privilege($2, 'project_keys', 'name', 'INSERT') AS reader_write,
      has_column_privilege($1, 'project_keys', 'name', 'UPDATE') AS console_update,
      has_column_privilege($2, 'project_keys', 'name', 'UPDATE') AS reader_update`, [consoleRole, readerRole]);
    assert.deepEqual(row, { console_read: true, console_write: true, hash_read: false, reader_read: true, reader_write: false, console_update: true, reader_update: false });
  } finally {
    await client.query("RESET search_path");
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`DROP ROLE IF EXISTS "${consoleRole}"`);
    await client.query(`DROP ROLE IF EXISTS "${readerRole}"`);
    client.release();
    await pool.end();
  }
});
