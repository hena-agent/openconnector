import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { isWorkerCiphertext } from "../byok.js";
import type { ByokWriter, ProviderId } from "../byok.js";
import { hashProjectKey, newProjectKey } from "../secrets.js";
import { insertCompanyConnection } from "../company-connections.js";
import { requireDeviceConnection } from "../chatgpt-connections.js";
import { chatgptImageModel } from "../providers/catalog.js";
import { decisionModels, jevInputRate, providerCatalog, qualifiedTextModelId, supportsWorkloadIdentity, validModelRouting, validProviderApiKey, workloadProfileName, type AuthMode, type Capability, type ChatProviderId, type DecisionProviderId } from "../providers/catalog.js";
import { budgetChargeSql, lockWorkspace, recentUsage, transaction } from "../store.js";
import type { UsageFilter } from "../store.js";
import type { Pricing } from "../money.js";

export { transaction, type UsageFilter } from "../store.js";

type Action = "byok_connected" | "byok_rotated" | "byok_revoked" | "company_selected" | "key_issued" |
  "key_revoked" | "key_renamed" | "project_budget_changed" | "workspace_budget_changed" | "project_created" | "project_renamed" |
  "company_model_saved" | "company_model_deleted" | "default_model_changed" | "company_connection_created" | "company_connection_rotated" |
  "company_connection_shared" | "company_connection_renamed";

export class ConsoleNotFound extends Error {}
export class VaultUnavailable extends Error {}
export class StaleConnection extends Error {}
export class CompanyKeyUnavailable extends Error {}
export class CompanyKeyRequired extends Error {}
export class ModelConflict extends Error {}
export class DefaultByokLocked extends Error {}
export class SharedCompanyConnection extends Error {}

export interface ProjectSummary {
  id: string;
  name: string | null;
  workspace_id: string;
  project_budget: string;
  workspace_budget: string;
}

export interface ConsoleRoute {
  id: string;
  is_default: boolean;
  workspace_model: boolean;
  provider: ProviderId;
  capability: Capability;
  provider_model: string;
  routing_target: string | null;
  alias: string;
  legacy_alias: string | null;
  qualified_only: boolean;
  connection_id: string;
  byok_connection_id: string | null;
  disabled_at: Date | null;
  daily_request_limit: number | null;
  daily_unit_limit: string | null;
  daily_calls: string;
  daily_units: string;
  minimum_unit_limit: number;
  price_version: string;
  input_rate: string | null;
  output_rate: string | null;
  cached_input_rate: string | null;
  context_limit: number | null;
  output_limit: number | null;
  unit_rate: string | null;
  voice_id: string | null;
  voice_alias: string | null;
  max_text_length: number | null;
  max_units_per_byte: number | null;
}

async function audit(client: PoolClient, projectId: string, action: Action, target: string) {
  await client.query("INSERT INTO console_actions (project_id,action,target_id) VALUES ($1,$2,$3)", [projectId, action, target]);
}

const projectSelect = `
  SELECT p.id,p.name,p.workspace_id,p.monthly_budget_microusd AS project_budget,w.monthly_budget_microusd AS workspace_budget
  FROM projects p JOIN workspaces w ON p.workspace_id=w.id
`;

async function lockProject(client: PoolClient, projectId: string) {
  const { rows: [project] } = await client.query<ProjectSummary>(`${projectSelect} WHERE p.id=$1`, [projectId]);
  if (!project) throw new ConsoleNotFound();
  await lockWorkspace(client, project.workspace_id);
  const { rows: [current] } = await client.query<ProjectSummary>(`${projectSelect} WHERE p.id=$1 AND p.workspace_id=$2`, [projectId, project.workspace_id]);
  if (!current) throw new ConsoleNotFound();
  return current;
}

export async function listProjects(pool: Pool, workspaces?: string[]) {
  const filter = workspaces === undefined ? "" : "WHERE p.workspace_id=ANY($1::uuid[])";
  return (await pool.query<ProjectSummary>(`${projectSelect} ${filter} ORDER BY p.workspace_id,p.id`,
    workspaces === undefined ? [] : [workspaces])).rows;
}

export async function listWorkspaces(pool: Pool) {
  return (await pool.query<{ id: string }>("SELECT id FROM workspaces ORDER BY id")).rows.map(({ id }) => id);
}

async function insertWorkspace(client: PoolClient, id: string) {
  await client.query("INSERT INTO workspaces (id,monthly_budget_microusd) VALUES ($1,25000000)", [id]);
}

export async function createInitialWorkspace(pool: Pool) {
  return transaction(pool, async (client) => {
    await lockWorkspace(client, "initial workspace");
    const { rows: [existing] } = await client.query<{ id: string }>("SELECT id FROM workspaces ORDER BY id LIMIT 1");
    if (existing) return existing.id;
    const id = randomUUID();
    await insertWorkspace(client, id);
    return id;
  });
}

export interface CompanyConnection {
  id: string;
  provider: ProviderId;
  name: string;
  auth_mode: AuthMode;
  shared: boolean;
  workspace_available: boolean;
  api_key_verified_at: Date | null;
  disabled_at: Date | null;
}

export async function listCompanyConnections(pool: Pool, project: string, includeWorkspace = false) {
  const { rows } = await pool.query<CompanyConnection>(`
    SELECT c.id,c.provider,coalesce(w.name,a.name) AS name,c.auth_mode,c.api_key_verified_at,c.disabled_at,
      w.connection_id IS NOT NULL AS workspace_available, EXISTS (
        SELECT 1 FROM project_company_connections other WHERE other.workspace_id=p.workspace_id
        AND other.connection_id=c.id AND other.project_id<>p.id
      ) AS shared
    FROM projects p JOIN connections c ON c.workspace_id=p.workspace_id AND c.payer='company'
    LEFT JOIN project_company_connections a ON (a.workspace_id,a.project_id,a.connection_id,a.provider)=(p.workspace_id,p.id,c.id,c.provider)
    LEFT JOIN workspace_company_connections w ON (w.workspace_id,w.connection_id,w.provider)=(p.workspace_id,c.id,c.provider)
    WHERE p.id=$1 AND (a.connection_id IS NOT NULL OR ($2 AND w.connection_id IS NOT NULL))
      AND (c.disabled_at IS NULL OR c.provider='openai-chatgpt')
    ORDER BY name,c.id
  `, [project, includeWorkspace]);
  return rows;
}

async function selectableConnection(client: PoolClient, project: ProjectSummary, provider: ProviderId, id: string) {
  const { rows: [row] } = await client.query<{ name: string; shared: boolean; workspace_available: boolean; auth_mode: AuthMode }>(`
    SELECT a.name,c.auth_mode,w.connection_id IS NOT NULL AS workspace_available,EXISTS (
      SELECT 1 FROM project_company_connections other WHERE other.workspace_id=a.workspace_id
      AND other.connection_id=a.connection_id AND other.project_id<>a.project_id
    ) AS shared
    FROM project_company_connections a JOIN connections c ON c.id=a.connection_id
    LEFT JOIN workspace_company_connections w ON (w.workspace_id,w.connection_id,w.provider)=(a.workspace_id,a.connection_id,a.provider)
    WHERE a.workspace_id=$1 AND a.project_id=$2 AND a.provider=$3 AND a.connection_id=$4 AND c.disabled_at IS NULL
  `, [project.workspace_id, project.id, provider, id]);
  if (!row) throw new ConsoleNotFound();
  return row;
}

export async function listWorkspaceConnections(pool: Pool, workspace: string) {
  return (await pool.query<Omit<CompanyConnection, "shared" | "workspace_available"> & {
    project_count: number; model_count: number; models: { id: string; alias: string; project: string | null; project_name: string | null }[];
  }>(`
    SELECT w.connection_id AS id,w.provider,w.name,c.auth_mode,c.api_key_verified_at,c.disabled_at,
      count(DISTINCT m.project_id)::int AS project_count,count(m.id)::int AS model_count,
      coalesce(json_agg(json_build_object('id',m.id,'alias',m.alias,'project',p.id,'project_name',p.name)
        ORDER BY p.name,p.id,m.alias) FILTER (WHERE m.id IS NOT NULL), '[]') AS models
    FROM workspace_company_connections w JOIN connections c ON c.id=w.connection_id
    LEFT JOIN project_models m ON (m.workspace_id,m.connection_id,m.provider)=(w.workspace_id,w.connection_id,w.provider)
    LEFT JOIN projects p ON (p.workspace_id,p.id)=(m.workspace_id,m.project_id)
    WHERE w.workspace_id=$1 AND (c.disabled_at IS NULL OR c.provider='openai-chatgpt')
    GROUP BY w.connection_id,w.provider,w.name,c.id
    ORDER BY w.name,w.connection_id
  `, [workspace])).rows;
}

async function workspaceConnectionAudit(client: PoolClient, workspace: string, action: Action, target: string) {
  await client.query("INSERT INTO console_actions (workspace_id,action,target_id) VALUES ($1,$2,$3)", [workspace, action, target]);
}

export async function shareCompanyConnection(pool: Pool, project: string, provider: ProviderId, connection: string) {
  await transaction(pool, async (client) => {
    const current = await lockProject(client, project);
    await shareProjectConnection(client, current, provider, connection);
  });
}

async function shareProjectConnection(client: PoolClient, project: ProjectSummary, provider: ProviderId, connection: string) {
  const existing = await selectableConnection(client, project, provider, connection);
  if (existing.auth_mode !== "api-key" || provider === "openai-chatgpt") throw new ConsoleNotFound();
  const result = await client.query(`
    INSERT INTO workspace_company_connections (workspace_id,connection_id,provider,name) VALUES ($1,$2,$3,$4)
    ON CONFLICT DO NOTHING
  `, [project.workspace_id, connection, provider, existing.name]);
  if (result.rowCount) await workspaceConnectionAudit(client, project.workspace_id, "company_connection_shared", connection);
}

export async function renameCompanyConnection(pool: Pool, scope: { workspace: string } | { project: string }, connection: string, name: string) {
  await transaction(pool, async (client) => {
    if ("workspace" in scope) {
      await lockWorkspace(client, scope.workspace);
      const result = await client.query("UPDATE workspace_company_connections SET name=$3 WHERE workspace_id=$1 AND connection_id=$2",
        [scope.workspace, connection, name]);
      if (!result.rowCount) throw new ConsoleNotFound();
      await workspaceConnectionAudit(client, scope.workspace, "company_connection_renamed", connection);
    } else {
      const { workspace_id } = await lockProject(client, scope.project);
      const result = await client.query(`
        UPDATE project_company_connections a SET name=$4 FROM connections c
        WHERE a.workspace_id=$1 AND a.project_id=$2 AND a.connection_id=$3 AND c.id=a.connection_id
          AND c.auth_mode IN ('chatgpt-oauth','workload-identity')
      `, [workspace_id, scope.project, connection, name]);
      if (!result.rowCount) throw new ConsoleNotFound();
      await audit(client, scope.project, "company_connection_renamed", connection);
    }
  });
}

export async function saveWorkspaceConnection(pool: Pool, workspace: string, key: Buffer | undefined, form: {
  provider: ProviderId; name: string; providerKey: string; replaces?: string; apiKeyVerified?: boolean;
}) {
  if (!key) throw new CompanyKeyUnavailable();
  if (form.provider === "openai-chatgpt" || !validProviderApiKey(form.provider, form.providerKey)) throw new RangeError("Invalid provider API key");
  return transaction(pool, async (client) => {
    await lockWorkspace(client, workspace);
    if (!(await client.query("SELECT 1 FROM workspaces WHERE id=$1", [workspace])).rowCount) throw new ConsoleNotFound();
    let name = form.name;
    if (form.replaces) {
      const { rows: [old] } = await client.query<{ name: string }>(`
        SELECT w.name FROM workspace_company_connections w JOIN connections c ON c.id=w.connection_id
        WHERE w.workspace_id=$1 AND w.connection_id=$2 AND w.provider=$3 AND c.disabled_at IS NULL AND c.auth_mode='api-key'
      `, [workspace, form.replaces, form.provider]);
      if (!old) throw new StaleConnection();
      name = old.name;
    }
    const id = await insertCompanyConnection(client, {
      workspaceId: workspace, projectId: null, provider: form.provider, name, key, credential: form.providerKey,
      apiKeyVerified: form.apiKeyVerified,
    });
    if (form.replaces) {
      await client.query(`
        INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name)
        SELECT workspace_id,project_id,$3,provider,$4 FROM project_company_connections
        WHERE workspace_id=$1 AND connection_id=$2
      `, [workspace, form.replaces, id, name]);
      await client.query("UPDATE project_models SET connection_id=$3 WHERE workspace_id=$1 AND connection_id=$2",
        [workspace, form.replaces, id]);
      await client.query("DELETE FROM workspace_company_connections WHERE workspace_id=$1 AND connection_id=$2", [workspace, form.replaces]);
      await client.query("UPDATE connections SET disabled_at=clock_timestamp(),credential=NULL WHERE workspace_id=$1 AND id=$2 AND payer='company'",
        [workspace, form.replaces]);
    }
    await workspaceConnectionAudit(client, workspace, form.replaces ? "company_connection_rotated" : "company_connection_created", id);
    return id;
  });
}

export async function saveCompanyConnection(pool: Pool, projectId: string, key: Buffer | undefined, form: {
  provider: ProviderId; name: string;
} & ({ providerKey: string; replaces?: string; apiKeyVerified?: boolean } | { workloadProfile: string })) {
  if (!key) throw new CompanyKeyUnavailable();
  const federated = "workloadProfile" in form;
  if (federated && (!supportsWorkloadIdentity(form.provider) || !workloadProfileName.test(form.workloadProfile))) {
    throw new RangeError("Invalid workload identity profile");
  }
  if (!federated && !validProviderApiKey(form.provider, form.providerKey)) throw new RangeError("Invalid provider API key");
  const replaces = "replaces" in form ? form.replaces : undefined;
  return transaction(pool, async (client) => {
    const project = await lockProject(client, projectId);
    const old = replaces ? await selectableConnection(client, project, form.provider, replaces) : null;
    if (old?.shared || old?.workspace_available) throw new SharedCompanyConnection();
    if (old && (old.auth_mode !== "api-key" || federated)) throw new RangeError("Cannot change authentication mode during rotation");
    const id = await insertCompanyConnection(client, {
      workspaceId: project.workspace_id, projectId, provider: form.provider, name: old?.name ?? form.name, key,
      authMode: federated ? "workload-identity" : "api-key", credential: federated ? form.workloadProfile : form.providerKey,
      apiKeyVerified: !federated && form.apiKeyVerified,
    });
    if (replaces) {
      await client.query("UPDATE project_models SET connection_id=$3 WHERE project_id=$1 AND connection_id=$2", [
        projectId, replaces, id,
      ]);
      // Retire rather than update in place: queued requests still reference the old ID.
      await client.query("UPDATE connections SET disabled_at=clock_timestamp(),credential=NULL WHERE id=$1 AND payer='company'", [replaces]);
    }
    await audit(client, projectId, old ? "company_connection_rotated" : "company_connection_created", id);
    return id;
  });
}

export async function readProviderSetup(pool: Pool, project: string, provider: ProviderId) {
  const { rows: [row] } = await pool.query<{
    model: string | null;
    alias: string | null;
    voice_alias: string | null;
    payer: "company" | "byok" | null;
    connection_found: boolean;
    disabled_at: Date | null;
  }>(`
    SELECT m.provider_model AS model, m.alias, m.voice_alias,
      CASE WHEN m.id IS NULL THEN NULL WHEN m.byok_connection_id IS NOT NULL THEN 'byok' ELSE 'company' END AS payer,
      c.id IS NOT NULL AS connection_found, c.disabled_at
    FROM projects p
    LEFT JOIN effective_project_models m
       ON m.effective_project_id=p.id AND m.workspace_id=p.workspace_id AND m.provider=$2 AND m.effective_is_default
    LEFT JOIN connections c
      ON c.id=coalesce(m.byok_connection_id,m.connection_id) AND c.workspace_id=p.workspace_id AND c.provider=m.provider
      AND ((m.byok_connection_id IS NULL AND c.payer='company' AND c.owner_project_id IS NULL)
        OR (m.byok_connection_id IS NOT NULL AND c.payer='byok' AND c.owner_project_id=p.id))
    WHERE p.id=$1
  `, [project, provider]);
  if (!row) throw new ConsoleNotFound();
  return {
    model: row.model, alias: row.alias, voiceAlias: row.voice_alias, payer: row.payer,
    connection: !row.payer ? "unconfigured" as const : !row.connection_found ? "unknown" as const :
      row.disabled_at ? "unavailable" as const : "ready" as const,
  };
}

export async function projectDetails(pool: Pool, id: string, usageFilter?: UsageFilter) {
  const { rows: [project] } = await pool.query<ProjectSummary>(`${projectSelect} WHERE p.id=$1`, [id]);
  if (!project) throw new ConsoleNotFound();
  const [routes, keys, spend, usage, auditTrail] = await Promise.all([
    pool.query<ConsoleRoute>(`
      SELECT m.id,m.effective_is_default AS is_default,m.project_id IS NULL AS workspace_model,
        m.provider,m.capability,m.provider_model,coalesce(m.qualified_alias,m.alias) AS alias,
        CASE WHEN m.qualified_alias IS NOT NULL THEN m.alias END AS legacy_alias,m.qualified_only,
        m.connection_id,m.byok_connection_id,c.disabled_at,
        m.price_version,m.input_rate,m.output_rate,m.cached_input_rate,m.context_limit,m.output_limit,m.unit_rate,m.routing_target,
        m.voice_id,m.voice_alias,m.max_text_length,m.max_units_per_byte,
        c.daily_request_limit,c.daily_unit_limit,used.daily_calls,used.daily_units,
        CASE WHEN m.capability='chat' THEN m.context_limit + 1::bigint ELSE 1 END::float8 AS minimum_unit_limit
      FROM effective_project_models m LEFT JOIN connections c ON c.id=m.byok_connection_id
      CROSS JOIN LATERAL (
        SELECT count(*) AS daily_calls,coalesce(sum(reserved_units),0) AS daily_units FROM requests r
        WHERE r.project_id=m.effective_project_id AND r.provider=m.provider AND r.payer='byok' AND r.state<>'not_sent'
          AND r.quota_day=(now() AT TIME ZONE 'UTC')::date
      ) used
       WHERE m.effective_project_id=$1 ORDER BY array_position(ARRAY['chat','image','speech','decision'], m.capability),m.effective_is_default DESC,m.alias
    `, [id]),
    pool.query<{ id: string; name: string | null; created_at: Date; revoked_at: Date | null }>(
      "SELECT id,name,created_at,revoked_at FROM project_keys WHERE project_id=$1 ORDER BY created_at DESC,id LIMIT 50", [id],
    ),
    pool.query<{ settled: string; reserved: string; workspace_settled: string; workspace_reserved: string }>(`
      SELECT
        coalesce(sum(spend) FILTER (WHERE project_id=$2),0) AS settled,
        coalesce(sum(held) FILTER (WHERE project_id=$2),0) AS reserved,
        coalesce(sum(spend),0) AS workspace_settled,coalesce(sum(held),0) AS workspace_reserved
      FROM (
        SELECT project_id,
          CASE WHEN state='settled' THEN coalesce(confirmed_microusd,calculated_microusd,reserved_microusd) ELSE 0 END AS spend,
          CASE WHEN state IN ('pending','unconfirmed') THEN reserved_microusd ELSE 0 END AS held
        FROM requests WHERE workspace_id=$1 AND payer='company' AND budget_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date
      ) budget
    `, [project.workspace_id, id]),
    recentUsage(pool, { workspace_id: project.workspace_id, project_id: id }, usageFilter),
    pool.query<{ action: Action; target_id: string; created_at: Date }>(
      "SELECT action,target_id,created_at FROM console_actions WHERE project_id=$1 ORDER BY id DESC LIMIT 12", [id],
    ),
  ]);
  return { project, routes: routes.rows, keys: keys.rows, spend: spend.rows[0], usage, audit: auditTrail.rows };
}

export async function workspaceBalances(pool: Pool, ids: string[]) {
  const { rows } = await pool.query<{ id: string; remaining: string }>(`
    SELECT w.id, greatest(0, w.monthly_budget_microusd - coalesce(sum(${budgetChargeSql}),0))::text AS remaining
    FROM workspaces w LEFT JOIN requests r ON r.workspace_id=w.id AND r.payer='company'
      AND r.budget_month=date_trunc('month',now() AT TIME ZONE 'UTC')::date
    WHERE w.id=ANY($1::uuid[]) GROUP BY w.id
  `, [ids]);
  return rows;
}

export async function createProject(pool: Pool, name: string, parent: string | null, budget = 10_000_000n) {
  const id = randomUUID();
  const workspace = parent ?? randomUUID();
  await transaction(pool, async (client) => {
    if (parent) {
      await lockWorkspace(client, parent);
      if (!(await client.query("SELECT 1 FROM workspaces WHERE id=$1", [parent])).rowCount) throw new ConsoleNotFound();
    } else {
      await insertWorkspace(client, workspace);
    }
    await client.query("INSERT INTO projects (id,workspace_id,monthly_budget_microusd,name) VALUES ($1,$2,$3,$4)", [id, workspace, budget, name]);
    await audit(client, id, "project_created", id);
  });
  return id;
}

export async function renameProject(pool: Pool, projectId: string, name: string) {
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    await client.query("UPDATE projects SET name=$2 WHERE id=$1", [projectId, name]);
    await audit(client, projectId, "project_renamed", projectId);
  });
}

export type CompanyModelForm = {
  modelId: string | null; providerKey: string | null; connectionId?: string; model: string; priceVersion: string;
} & (
  | ({ provider: ChatProviderId; alias?: string; contextLimit: number; outputLimit: number; routingTarget?: string } & Pricing)
  | { provider: DecisionProviderId; capability: "decision"; alias: string; inputRate: bigint }
  | { provider: "seedream"; alias: string; unitRate: bigint }
  | { provider: "openai-chatgpt"; capability: "image"; alias: string }
  | { provider: "elevenlabs"; alias: string; unitRate: bigint; voiceId: string; voiceAlias: string; maxTextLength: number; maxUnitsPerByte: number }
);

export async function saveCompanyModel(pool: Pool, projectId: string, key: Buffer | undefined, form: CompanyModelForm) {
  return saveModel(pool, { project: projectId }, key, form);
}

export async function saveWorkspaceModel(pool: Pool, workspace: string, form: CompanyModelForm, key?: Buffer) {
  return saveModel(pool, { workspace }, key, form);
}

async function saveModel(pool: Pool, scope: { project: string } | { workspace: string }, key: Buffer | undefined, form: CompanyModelForm) {
  if (form.providerKey && !key) throw new CompanyKeyUnavailable();
  const { provider, modelId, model } = form;
  const decision = "capability" in form && form.capability === "decision" ? form : null;
  const capability = "capability" in form ? form.capability : providerCatalog[provider].capability;
  const planImage = provider === "openai-chatgpt" && capability === "image";
  if (planImage && (model !== chatgptImageModel || !/^image\/[a-z0-9][a-z0-9._-]{0,90}$/.test(form.alias ?? "") || form.providerKey)) {
    throw new RangeError("Invalid ChatGPT image model");
  }
  const chat = "contextLimit" in form ? form : null;
  const billing = decision ? {
    inputRate: decision.inputRate, outputRate: 0n, cachedInputRate: null,
    contextLimit: decisionModels[decision.provider].contextLimit, outputLimit: 1,
  } : chat;
  if (decision ? model !== decisionModels[decision.provider].model || decision.inputRate < jevInputRate ||
      !/^decision\/[a-z0-9][a-z0-9._-]{0,90}$/.test(decision.alias) :
      !validModelRouting(provider, model, chat?.routingTarget) ||
      (providerCatalog[provider].routingTarget && (!chat || chat.inputRate <= 0n || chat.outputRate <= 0n))) {
    throw new RangeError("Invalid model routing");
  }
  await transaction(pool, async (client) => {
    const project = "project" in scope ? await lockProject(client, scope.project) : null;
    const projectId = project?.id ?? null;
    const workspace = "workspace" in scope ? scope.workspace : project!.workspace_id;
    if (!project) await lockWorkspace(client, workspace);
    const { rows: models } = await client.query<{ id: string; connection_id: string; is_default: boolean; alias: string; qualified_only: boolean }>(`
      SELECT id,connection_id,is_default,alias,qualified_only FROM project_models
      WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND provider=$3 AND capability=$4
      ORDER BY is_default DESC,id
    `, [workspace, projectId, provider, capability]);
    const existing = models.find(({ id }) => id === modelId);
    if (modelId && !existing) throw new ConsoleNotFound();
    const qualifiedOnly = existing?.qualified_only ?? (chat !== null && (!project || form.alias === undefined));
    const alias = form.alias ?? existing?.alias ?? (chat && qualifiedTextModelId(chat.provider, model));
    if (!alias) throw new RangeError("Missing model ID");
    const hasUpstreamId = !qualifiedOnly && provider !== "openai-chatgpt";
    const duplicate = await client.query(`
      SELECT 1 FROM project_models WHERE workspace_id=$6 AND project_id IS NOT DISTINCT FROM $1 AND id IS DISTINCT FROM $2::uuid
        AND (alias=$3 OR qualified_alias=$3 OR (provider<>'openai-chatgpt' AND NOT qualified_only AND provider_model=$3)
          OR ($5 AND (alias=$4 OR qualified_alias=$4 OR (provider<>'openai-chatgpt' AND NOT qualified_only AND provider_model=$4))))
    `, [projectId, modelId, alias, model, hasUpstreamId, workspace]);
    if (duplicate.rowCount) throw new ModelConflict();

    let connection = form.connectionId ?? existing?.connection_id ?? models[0]?.connection_id;
    if (planImage) {
      if (!key || !form.connectionId) throw new CompanyKeyRequired();
      await requireDeviceConnection(client, key, scope, form.connectionId);
    } else if (!project) {
      if (!connection) throw new ConsoleNotFound();
      const valid = provider === "openai-chatgpt"
        ? (await client.query<{ ok: boolean }>("SELECT console_chatgpt_workspace_model($1,$2,$3) AS ok",
          [workspace, connection, model])).rows[0]?.ok
        : (await client.query(`
          SELECT 1 FROM workspace_company_connections w JOIN connections c ON c.id=w.connection_id
          WHERE w.workspace_id=$1 AND w.connection_id=$2 AND w.provider=$3 AND c.disabled_at IS NULL AND c.auth_mode='api-key'
        `, [workspace, connection, provider])).rowCount;
      if (!valid) throw new ConsoleNotFound();
    } else if (form.connectionId) {
      if (provider === "openai-chatgpt") {
        if (!(await client.query<{ ok: boolean }>("SELECT console_chatgpt_project_model($1,$2,$3) AS ok",
          [projectId, form.connectionId, model])).rows[0]?.ok) {
          throw new RangeError("Model is not listed for this ChatGPT connection");
        }
      } else {
        await client.query(`
          INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name)
          SELECT w.workspace_id,$2,w.connection_id,w.provider,w.name FROM workspace_company_connections w
          JOIN connections c ON c.id=w.connection_id AND c.disabled_at IS NULL AND c.auth_mode='api-key'
          WHERE w.workspace_id=$1 AND w.connection_id=$3 AND w.provider=$4 ON CONFLICT DO NOTHING
        `, [project.workspace_id, projectId, form.connectionId, provider]);
        await selectableConnection(client, project, provider, form.connectionId);
      }
    } else if (form.providerKey && key) {
      // Legacy Fastify setup flow, not used by the Next.js model form.
      connection = await insertCompanyConnection(client, {
        workspaceId: project.workspace_id, projectId, provider, name: `${providerCatalog[provider].name} · Console`,
        key, credential: form.providerKey,
      });
      await client.query("UPDATE project_models SET connection_id=$3 WHERE project_id=$1 AND provider=$2",
        [projectId, provider, connection]);
      for (const previous of new Set(models.map((entry) => entry.connection_id))) {
        // Old queued jobs keep their pinned connection; do not resend with the replacement key.
        await client.query(`
          UPDATE connections SET disabled_at=clock_timestamp(),credential=NULL WHERE id=$1 AND payer='company'
            AND disabled_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM project_company_connections WHERE connection_id=$1 AND project_id<>$2
            ) AND NOT EXISTS (
              SELECT 1 FROM workspace_company_connections WHERE connection_id=$1
            )
        `, [previous, projectId]);
      }
    }
    if (!connection) throw new CompanyKeyRequired();

    const voice = "voiceId" in form ? form : null;
    const id = modelId ?? randomUUID();
    const hasDefault = existing ? true : Boolean((await client.query(
      "SELECT 1 FROM project_models WHERE workspace_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND capability=$3 AND is_default",
      [workspace, projectId, capability],
    )).rowCount);
    await client.query(`
      INSERT INTO project_models (id,workspace_id,project_id,connection_id,alias,provider_model,price_version,is_default,
        capability,provider,input_rate,output_rate,cached_input_rate,context_limit,output_limit,unit_rate,
        voice_id,voice_alias,max_text_length,max_units_per_byte,routing_target,qualified_only)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      ON CONFLICT (id) DO UPDATE SET connection_id=excluded.connection_id,alias=excluded.alias,
        provider_model=excluded.provider_model,price_version=excluded.price_version,
        input_rate=excluded.input_rate,output_rate=excluded.output_rate,cached_input_rate=excluded.cached_input_rate,
        context_limit=excluded.context_limit,output_limit=excluded.output_limit,unit_rate=excluded.unit_rate,
        voice_id=excluded.voice_id,voice_alias=excluded.voice_alias,max_text_length=excluded.max_text_length,routing_target=excluded.routing_target,
        max_units_per_byte=excluded.max_units_per_byte
    `, [
      id, workspace, projectId, connection, alias, model, form.priceVersion,
      provider === "openai-chatgpt" ? false : existing?.is_default ?? !hasDefault, capability, provider,
      billing?.inputRate, billing?.outputRate, billing?.cachedInputRate, billing?.contextLimit, billing?.outputLimit,
      "unitRate" in form ? form.unitRate : null, voice?.voiceId, voice?.voiceAlias, voice?.maxTextLength, voice?.maxUnitsPerByte,
      chat?.routingTarget ?? null, qualifiedOnly,
    ]);
    if (projectId) await audit(client, projectId, "company_model_saved", id);
    else await workspaceConnectionAudit(client, workspace, "company_model_saved", id);
  });
}

export async function listWorkspaceModels(pool: Pool, workspace: string) {
  return (await pool.query<ConsoleRoute>(`
    SELECT m.*,true AS workspace_model,c.disabled_at,NULL AS legacy_alias,NULL AS daily_request_limit,
      NULL AS daily_unit_limit,'0' AS daily_calls,'0' AS daily_units,1 AS minimum_unit_limit
    FROM project_models m JOIN connections c ON c.id=m.connection_id
    WHERE m.workspace_id=$1 AND m.project_id IS NULL
    ORDER BY m.capability,m.is_default DESC,m.alias
  `, [workspace])).rows;
}

export async function publishWorkspaceModel(pool: Pool, projectId: string, modelId: string) {
  await transaction(pool, async (client) => {
    const project = await lockProject(client, projectId);
    const { rows: [model] } = await client.query<{ provider: ProviderId; connection_id: string; alias: string; model: string; capability: string }>(`
      SELECT provider,connection_id,coalesce(qualified_alias,alias) AS alias,provider_model AS model,capability FROM project_models
      WHERE workspace_id=$1 AND project_id=$2 AND id=$3 AND byok_connection_id IS NULL
    `, [project.workspace_id, projectId, modelId]);
    if (!model) throw new ConsoleNotFound();
    await shareProjectConnection(client, project, model.provider, model.connection_id);
    if ((await client.query(`
      SELECT 1 FROM project_models WHERE workspace_id=$1 AND project_id IS NULL
        AND ($2=alias OR $2=qualified_alias OR (NOT qualified_only AND $2=provider_model)
          OR ($3 AND (alias=$4 OR qualified_alias=$4 OR (NOT qualified_only AND provider_model=$4))))
    `, [project.workspace_id, model.alias, model.capability !== "chat", model.model])).rowCount) throw new ModelConflict();
    const id = randomUUID();
    await client.query(`
      INSERT INTO project_models (id,workspace_id,connection_id,alias,provider_model,price_version,is_default,
        capability,provider,input_rate,output_rate,cached_input_rate,context_limit,output_limit,unit_rate,
        voice_id,voice_alias,max_text_length,max_units_per_byte,routing_target,qualified_only)
      SELECT $2,m.workspace_id,m.connection_id,$3,m.provider_model,m.price_version,
        NOT EXISTS (
          SELECT 1 FROM project_models w WHERE w.workspace_id=m.workspace_id AND w.project_id IS NULL
            AND w.capability=m.capability AND w.is_default
        ),m.capability,m.provider,m.input_rate,m.output_rate,m.cached_input_rate,m.context_limit,m.output_limit,m.unit_rate,
        m.voice_id,m.voice_alias,m.max_text_length,m.max_units_per_byte,m.routing_target,m.capability='chat'
      FROM project_models m WHERE m.id=$1
    `, [modelId, id, model.alias]);
    await workspaceConnectionAudit(client, project.workspace_id, "company_model_saved", id);
  });
}

export async function editWorkspaceModel(pool: Pool, workspace: string, id: string,
  operation: { remove: true; expectedDefault: boolean } | { remove: false }) {
  await transaction(pool, async (client) => {
    await lockWorkspace(client, workspace);
    const { rows: [model] } = await client.query<{ capability: string; is_default: boolean; provider: string }>(
      "SELECT capability,is_default,provider FROM project_models WHERE workspace_id=$1 AND project_id IS NULL AND id=$2", [workspace, id],
    );
    if (!model) throw new ConsoleNotFound();
    if (operation.remove) {
      if (model.is_default !== operation.expectedDefault) throw new StaleConnection();
      await client.query("DELETE FROM project_models WHERE workspace_id=$1 AND project_id IS NULL AND id=$2", [workspace, id]);
      await workspaceConnectionAudit(client, workspace, "company_model_deleted", id);
    } else {
      if (model.provider === "openai-chatgpt") throw new RangeError("ChatGPT OAuth requires an explicit model");
      if (!model.is_default) {
        await client.query("UPDATE project_models SET is_default=false WHERE workspace_id=$1 AND project_id IS NULL AND capability=$2 AND is_default",
          [workspace, model.capability]);
        await client.query("UPDATE project_models SET is_default=true WHERE workspace_id=$1 AND project_id IS NULL AND id=$2", [workspace, id]);
        await workspaceConnectionAudit(client, workspace, "default_model_changed", id);
      }
    }
  });
}

export async function selectDefaultModel(pool: Pool, projectId: string, id: string) {
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    const { rows: [model] } = await client.query<{ capability: string; is_default: boolean; provider: string }>(
      "SELECT capability,is_default,provider FROM project_models WHERE project_id=$1 AND id=$2", [projectId, id],
    );
    if (!model) throw new ConsoleNotFound();
    if (model.provider === "openai-chatgpt") throw new RangeError("ChatGPT OAuth requires an explicit model");
    if (model.is_default) return;
    const { rows: [previous] } = await client.query<{ byok_connection_id: string | null }>(
      "SELECT byok_connection_id FROM project_models WHERE project_id=$1 AND capability=$2 AND is_default", [projectId, model.capability],
    );
    if (previous?.byok_connection_id) throw new DefaultByokLocked();
    await client.query("UPDATE project_models SET is_default=false WHERE project_id=$1 AND capability=$2 AND is_default",
      [projectId, model.capability]);
    await client.query("UPDATE project_models SET is_default=true WHERE project_id=$1 AND id=$2", [projectId, id]);
    await audit(client, projectId, "default_model_changed", id);
  });
}

export async function deleteCompanyModel(pool: Pool, projectId: string, id: string, expectedDefault: boolean) {
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    const { rows: [model] } = await client.query<{ is_default: boolean; byok_connection_id: string | null }>(
      "SELECT is_default,byok_connection_id FROM project_models WHERE project_id=$1 AND id=$2", [projectId, id],
    );
    if (!model) throw new ConsoleNotFound();
    if (model.byok_connection_id) throw new DefaultByokLocked();
    if (model.is_default !== expectedDefault) throw new StaleConnection();
    await client.query("DELETE FROM project_models WHERE project_id=$1 AND id=$2", [projectId, id]);
    await audit(client, projectId, "company_model_deleted", id);
  });
}

export async function activateByok(pool: Pool, writer: ByokWriter | undefined, params: {
  projectId: string; provider: ProviderId; providerKey: string; requestLimit: number; unitLimit: number; expected: string | null;
}) {
  if (!writer) throw new VaultUnavailable();
  const { projectId, provider, providerKey, requestLimit, unitLimit } = params;
  if (!providerCatalog[provider].byok) throw new VaultUnavailable();
  const { rows: [candidate] } = await pool.query<{ workspace_id: string }>(`
    SELECT workspace_id FROM project_models WHERE project_id=$1 AND provider=$2 AND is_default
  `, [projectId, provider]);
  if (!candidate) throw new ConsoleNotFound();
  const connectionId = randomUUID();
  let ciphertext: string;
  try {
    ciphertext = await writer.seal(providerKey, { workspaceId: candidate.workspace_id, projectId, provider, connectionId });
    if (!isWorkerCiphertext(ciphertext)) throw new Error();
  } catch {
    throw new VaultUnavailable();
  }
  await transaction(pool, async (client) => {
    const project = await lockProject(client, projectId);
    const { rows: [model] } = await client.query<{ id: string; context_limit: number | null; byok_connection_id: string | null }>(`
      SELECT id,context_limit,byok_connection_id FROM project_models WHERE project_id=$1 AND provider=$2 AND is_default FOR UPDATE
    `, [projectId, provider]);
    if (!model || project.workspace_id !== candidate.workspace_id) throw new ConsoleNotFound();
    if (model.byok_connection_id !== params.expected) throw new StaleConnection();
    if (unitLimit < (model.context_limit ?? 0) + 1) throw new RangeError("usage limit below minimum");
    await disablePrevious(client, projectId, provider);
    await client.query(`
      INSERT INTO connections (id,workspace_id,provider,payer,credential,owner_project_id,daily_request_limit,daily_unit_limit)
      VALUES ($1,$2,$3,'byok',$4,$5,$6,$7)
    `, [connectionId, project.workspace_id, provider, ciphertext, projectId, requestLimit, unitLimit]);
    await client.query("UPDATE project_models SET byok_connection_id=$1 WHERE id=$2", [connectionId, model.id]);
    await audit(client, projectId, model.byok_connection_id ? "byok_rotated" : "byok_connected", connectionId);
  });
}

async function disablePrevious(client: PoolClient, projectId: string, provider: ProviderId) {
  await client.query(`
    UPDATE connections SET disabled_at=clock_timestamp(),credential=NULL
    WHERE owner_project_id=$1 AND provider=$2 AND payer='byok' AND disabled_at IS NULL
  `, [projectId, provider]);
}

export async function changeConnection(pool: Pool, projectId: string, provider: ProviderId, useCompany: boolean, expected: string | null) {
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    const { rows: [model] } = await client.query<{ id: string; byok_connection_id: string | null }>(`
      SELECT id,byok_connection_id FROM project_models WHERE project_id=$1 AND provider=$2 AND is_default FOR UPDATE
    `, [projectId, provider]);
    if (!model) throw new ConsoleNotFound();
    if (model.byok_connection_id !== expected) throw new StaleConnection();
    if (!model.byok_connection_id) throw new ConsoleNotFound();
    await disablePrevious(client, projectId, provider);
    if (useCompany) await client.query("UPDATE project_models SET byok_connection_id=NULL WHERE id=$1", [model.id]);
    await audit(client, projectId, useCompany ? "company_selected" : "byok_revoked", model.byok_connection_id);
  });
}

export async function issueProjectKey(pool: Pool, projectId: string, name?: string) {
  const label = name?.trim() || null;
  if (label && ([...label].length > 80 || /\p{Cc}/u.test(label))) throw new RangeError("Invalid API key name");
  const key = newProjectKey();
  const keyId = randomUUID();
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    await client.query("INSERT INTO project_keys (id,project_id,key_hash,name) VALUES ($1,$2,$3,$4)", [keyId, projectId, hashProjectKey(key), label]);
    await audit(client, projectId, "key_issued", keyId);
  });
  return key;
}

export async function revokeProjectKey(pool: Pool, projectId: string, keyId: string) {
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    const revoked = await client.query(`
      UPDATE project_keys SET revoked_at=clock_timestamp() WHERE id=$1 AND project_id=$2 AND revoked_at IS NULL
    `, [keyId, projectId]);
    if (!revoked.rowCount) throw new ConsoleNotFound();
    await audit(client, projectId, "key_revoked", keyId);
  });
}

export async function renameProjectKey(pool: Pool, projectId: string, keyId: string, name: string) {
  const label = name.trim() || null;
  if (label && ([...label].length > 80 || /\p{Cc}/u.test(label))) throw new RangeError("Invalid API key name");
  await transaction(pool, async (client) => {
    await lockProject(client, projectId);
    const result = await client.query("UPDATE project_keys SET name=$1 WHERE id=$2 AND project_id=$3", [label, keyId, projectId]);
    if (!result.rowCount) throw new ConsoleNotFound();
    await audit(client, projectId, "key_renamed", keyId);
  });
}

export async function updateBudget(pool: Pool, projectId: string, target: "workspace" | "project", amount: bigint) {
  await transaction(pool, async (client) => {
    const project = await lockProject(client, projectId);
    if (target === "workspace") {
      await client.query("UPDATE workspaces SET monthly_budget_microusd=$1 WHERE id=$2", [amount, project.workspace_id]);
      await audit(client, projectId, "workspace_budget_changed", project.workspace_id);
    } else {
      await client.query("UPDATE projects SET monthly_budget_microusd=$1 WHERE id=$2", [amount, projectId]);
      await audit(client, projectId, "project_budget_changed", projectId);
    }
  });
}
