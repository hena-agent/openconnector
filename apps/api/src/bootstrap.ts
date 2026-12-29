import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { Pool } from "pg";
import type { Pricing } from "./money.js";
import { hashProjectKey, newProjectKey } from "./secrets.js";
import { transaction } from "./store.js";
import { insertCompanyConnection } from "./company-connections.js";
import { qualifiedTextModelId } from "./providers/catalog.js";

export async function migrate(pool: Pool, directory = new URL("../migrations/", import.meta.url)) {
  const names = (await readdir(directory)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(197121319, 1)");
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
    for (const name of names) {
      const applied = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
      if (applied.rowCount) continue;
      await client.query(await readFile(new URL(name, directory), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
  });
}

export async function grantChatgptRefresh(pool: Pool, runtime: Pool) {
  const { rows: [db] } = await runtime.query("SELECT current_user AS role,current_database() AS db,current_schema() AS schema");
  const { rows: [target] } = await pool.query(`SELECT quote_ident($1) AS role,quote_ident($2) AS schema
    WHERE current_schema()=$2 AND current_database()=$3`, [db.role, db.schema, db.db]);
  if (!target) throw new Error("Runtime and migration connections must use the same database and schema");
  await pool.query(`GRANT EXECUTE ON FUNCTION ${target.schema}.refresh_chatgpt_connection(uuid,uuid,integer,text) TO ${target.role}`);
}

export async function grantConsoleAuth(pool: Pool, consolePool: Pool, signup: boolean) {
  const { rows: [consoleDb] } = await consolePool.query<{ role: string; database: string; schema: string }>(
    'SELECT current_user AS role,current_database() AS database,current_schema() AS schema');
  await transaction(pool, async client => {
    const { rows: [target] } = await client.query<{ matches: boolean; role: string; schema: string }>(
      `SELECT current_database()=$1 AND current_schema()=$2 AS matches,
        quote_ident($3) AS role,quote_ident($2) AS schema`, [consoleDb.database, consoleDb.schema, consoleDb.role]);
    if (!target.matches) throw new Error("Console and migration connections must use the same database and schema");
    const tables = ["console_users", "console_sessions", "console_accounts", "console_verifications",
      "console_workspace_members", "console_workspace_invitations", "console_login_requests"];
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${tables.map(table => `${target.schema}.${table}`).join(", ")} TO ${target.role}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE ON ${target.schema}.console_mail_daily,
      ${target.schema}.console_password_attempts TO ${target.role}`);
    if (signup) {
      await client.query(`GRANT INSERT (id,monthly_budget_microusd) ON ${target.schema}.workspaces TO ${target.role}`);
    }
  });
}

export async function issueConsoleRecovery(pool: Pool, email: string, digest: string) {
  const issued = await pool.query(`INSERT INTO console_verifications (id,identifier,value,"expiresAt","createdAt","updatedAt")
    SELECT $3,$2,u.id,now()+interval '10 minutes',now(),now() FROM console_users u
    WHERE u.email=$1 AND u."emailVerified"
      AND EXISTS (SELECT 1 FROM console_workspace_members m WHERE m.user_id=u.id)`, [email, digest, randomUUID()]);
  return Boolean(issued.rowCount);
}

export interface ProvisionOptions extends Pricing {
  encryptionKey: Buffer;
  providerKey: string;
  providerModel: string;
  alias?: string;
  priceVersion: string;
  contextLimit: number;
  outputLimit: number;
  workspaceBudget: bigint;
  workspaceId?: string;
  projectBudget: bigint;
}

export async function provision(pool: Pool, options: ProvisionOptions) {
  const workspaceId = options.workspaceId ?? randomUUID();
  const projectId = randomUUID();
  const keyId = randomUUID();
  const projectKey = newProjectKey();
  const alias = options.alias ?? qualifiedTextModelId("openai", options.providerModel);
  await transaction(pool, async (client) => {
    if (!options.workspaceId) {
      await client.query("INSERT INTO workspaces VALUES ($1,$2)", [workspaceId, options.workspaceBudget]);
    }
    await client.query("INSERT INTO projects (id,workspace_id,monthly_budget_microusd) VALUES ($1,$2,$3)", [projectId, workspaceId, options.projectBudget]);
    await client.query(`
      INSERT INTO project_keys (id,project_id,key_hash) VALUES ($1,$2,$3)
    `, [keyId, projectId, hashProjectKey(projectKey)]);
    const connectionId = await insertCompanyConnection(client, {
      workspaceId, projectId, provider: "openai", name: "OpenAI · CLI", key: options.encryptionKey, credential: options.providerKey,
    });
    await client.query(`
      INSERT INTO project_models (id,workspace_id,project_id,connection_id,alias,provider_model,
         is_default,price_version,input_rate,output_rate,cached_input_rate,context_limit,output_limit,qualified_only)
      VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11,$12,$13)
    `, [
      randomUUID(), workspaceId, projectId, connectionId, alias, options.providerModel,
      options.priceVersion, options.inputRate, options.outputRate, options.cachedInputRate,
      options.contextLimit, options.outputLimit, options.alias === undefined,
    ]);
  });
  return { workspaceId, projectId, keyId, projectKey };
}

export type MediaConfiguration = {
  encryptionKey: Buffer; providerKey: string; projectId: string; providerModel: string;
  alias: string; priceVersion: string; unitRate: bigint;
} & (
  | { provider: "seedream" }
  | { provider: "elevenlabs"; voiceId: string; voiceAlias: string; maxTextLength: number; maxUnitsPerByte: number }
);

export async function configureMedia(pool: Pool, config: MediaConfiguration) {
  const speech = config.provider === "elevenlabs" ? config : null;
  const result = await transaction(pool, async (client) => {
    const { rows: [project] } = await client.query<{ workspace_id: string }>(
      "SELECT workspace_id FROM projects WHERE id=$1", [config.projectId],
    );
    if (!project) return null;
    const connectionId = await insertCompanyConnection(client, {
      workspaceId: project.workspace_id, projectId: config.projectId, provider: config.provider,
      name: `${config.provider} · CLI`, key: config.encryptionKey, credential: config.providerKey,
    });
    await client.query(`
      INSERT INTO project_models (id,workspace_id,project_id,connection_id,alias,provider_model,
        is_default,price_version,capability,provider,unit_rate,voice_id,voice_alias,max_text_length,max_units_per_byte)
      VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11,$12,$13,$14)
    `, [
      randomUUID(), project.workspace_id, config.projectId, connectionId, config.alias, config.providerModel,
      config.priceVersion, speech ? "speech" : "image", config.provider, config.unitRate,
      speech?.voiceId, speech?.voiceAlias, speech?.maxTextLength, speech?.maxUnitsPerByte,
    ]);
    return { projectId: config.projectId, connectionId, alias: config.alias };
  });
  return result;
}
