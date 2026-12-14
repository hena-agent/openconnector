import type { Pool, PoolClient } from "pg";
import { ByokQuotaExceeded, ConnectionUnavailable } from "./byok.js";
import type { ProviderId } from "./byok.js";
import type { AuthMode } from "./providers/catalog.js";
import { priceTokens } from "./money.js";
import type { Pricing, TokenUsage } from "./money.js";

export interface ProjectAuth {
  workspace_id: string;
  project_id: string;
  key_id: string;
}

export interface Route extends Pricing {
  id: string;
  connectionId: string;
  projectId: string;
  authMode: AuthMode;
  credential: string | null;
  payer: "company" | "byok";
  alias: string;
  provider: ProviderId;
  providerModel: string;
  routingTarget: string | null;
  priceVersion: string;
  contextLimit: number;
  outputLimit: number;
}

export class BudgetExceeded extends Error {}
export class RevokedKey extends Error {}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const value = await work(client);
    await client.query("COMMIT");
    return value;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function authenticate(pool: Pool, hash: string): Promise<ProjectAuth | undefined> {
  const { rows } = await pool.query<ProjectAuth>(`
    SELECT p.workspace_id, p.id AS project_id, k.id AS key_id
    FROM project_keys k JOIN projects p ON p.id = k.project_id
    WHERE k.key_hash = $1 AND k.revoked_at IS NULL
  `, [hash]);
  return rows[0];
}

interface RouteRow {
  id: string;
  effective_id: string;
  auth_mode: AuthMode;
  credential: string | null;
  payer: Route["payer"];
  alias: string;
  provider: ProviderId;
  provider_model: string;
  routing_target: string | null;
  price_version: string;
  input_rate: string;
  output_rate: string;
  cached_input_rate: string | null;
  context_limit: number;
  output_limit: number;
}

export async function findRoute(pool: Pool, auth: ProjectAuth, model?: string, capability: "chat" | "decision" = "chat"): Promise<Route | undefined> {
  const { rows: [row] } = await pool.query<RouteRow>(`
    SELECT m.*, c.id AS effective_id, c.credential, c.payer, c.auth_mode
     FROM effective_project_models m JOIN connections c
      ON (c.workspace_id, c.id, c.provider) = (m.workspace_id, coalesce(m.byok_connection_id, m.connection_id), m.provider)
     WHERE m.workspace_id = $1 AND m.effective_project_id = $2 AND m.capability = $4
       AND (CASE WHEN $3::text IS NULL THEN m.effective_is_default
        ELSE m.alias = $3 OR m.qualified_alias = $3
          OR (m.provider <> 'openai-chatgpt' AND NOT m.qualified_only AND m.provider_model = $3) END)
    ORDER BY (m.alias = $3 OR coalesce(m.qualified_alias = $3,false)) DESC NULLS LAST
    LIMIT 1
  `, [auth.workspace_id, auth.project_id, model ?? null, capability]);
  if (!row) return undefined;
  return {
    id: row.id,
    connectionId: row.effective_id,
    projectId: auth.project_id,
    authMode: row.auth_mode,
    credential: row.credential,
    payer: row.payer,
    alias: row.alias,
    provider: row.provider,
    providerModel: row.provider_model,
    routingTarget: row.routing_target,
    priceVersion: row.price_version,
    inputRate: BigInt(row.input_rate),
    outputRate: BigInt(row.output_rate),
    cachedInputRate: row.cached_input_rate === null ? null : BigInt(row.cached_input_rate),
    contextLimit: row.context_limit,
    outputLimit: row.output_limit,
  };
}

export async function listModels(pool: Pool, auth: ProjectAuth, llmOnly = false) {
  const { rows } = await pool.query<{
    alias: string; provider_model: string; is_default: boolean; created: number;
    capability: string; provider: string; voice_alias: string | null; payer: string; available: boolean; qualified_only: boolean;
    qualified_alias: string | null; context_limit: number | null; output_limit: number | null;
  }>(`
     SELECT m.alias, m.provider_model, m.effective_is_default AS is_default, m.capability, m.provider, m.voice_alias,m.qualified_only,m.qualified_alias,
           m.context_limit, m.output_limit,
           c.payer, c.disabled_at IS NULL AS available,
           EXTRACT(EPOCH FROM now())::integer AS created
     FROM effective_project_models m JOIN connections c ON c.id=coalesce(m.byok_connection_id,m.connection_id)
      WHERE m.workspace_id = $1 AND m.effective_project_id = $2 AND (NOT $3::boolean OR m.capability IN ('chat','decision'))
    ORDER BY m.alias
  `, [auth.workspace_id, auth.project_id, llmOnly]);
  return rows;
}

export async function lockWorkspace(client: PoolClient, workspaceId: string) {
  // Shared by chat, media, and console writes. Advisory locks let the runtime
  // serialize reservations without permissions to update the budget tables.
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 402831))", [workspaceId]);
}

export async function lockBudget(client: PoolClient, auth: ProjectAuth) {
  await lockWorkspace(client, auth.workspace_id);
  const { rows: [limits] } = await client.query<{ workspace_budget: string; project_budget: string }>(`
    SELECT w.monthly_budget_microusd AS workspace_budget, p.monthly_budget_microusd AS project_budget
    FROM workspaces w JOIN projects p ON p.workspace_id = w.id
    WHERE w.id = $1 AND p.id = $2
  `, [auth.workspace_id, auth.project_id]);
  const key = await client.query(
    "SELECT 1 FROM project_keys WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL",
    [auth.key_id, auth.project_id],
  );
  if (!limits || key.rowCount !== 1) throw new RevokedKey();
  return limits;
}

export const budgetChargeSql = `CASE WHEN state = 'not_sent' THEN 0
  WHEN state = 'settled' THEN coalesce(confirmed_microusd, calculated_microusd, reserved_microusd)
  ELSE reserved_microusd END`;

export async function ensureBudget(
  client: PoolClient, auth: ProjectAuth, limits: Awaited<ReturnType<typeof lockBudget>>, payer: Route["payer"], estimate: bigint | null,
) {
  const { rows: [period] } = await client.query<{ month: string; day: string }>(`
    SELECT date_trunc('month', utc)::date::text AS month, utc::date::text AS day
    FROM (SELECT clock_timestamp() AT TIME ZONE 'UTC' AS utc) t
  `);
  const projectLimit = BigInt(limits.project_budget);
  const workspaceLimit = BigInt(limits.workspace_budget);
  if (!projectLimit) throw new BudgetExceeded("Project budget is set to $0.");
  if (!workspaceLimit) throw new BudgetExceeded("Workspace budget is set to $0.");
  const { rows: [total] } = await client.query<{ workspace_total: string; project_total: string }>(`
        SELECT coalesce(sum(amount), 0) AS workspace_total,
               coalesce(sum(amount) FILTER (WHERE project_id = $2), 0) AS project_total
        FROM (
          SELECT project_id, ${budgetChargeSql} AS amount
          FROM requests WHERE workspace_id = $1 AND budget_month = $3 AND payer = 'company'
        ) monthly
    `, [auth.workspace_id, auth.project_id, period.month]);
  const projectRemaining = projectLimit - BigInt(total.project_total);
  const workspaceRemaining = workspaceLimit - BigInt(total.workspace_total);
  if (projectRemaining <= 0n) throw new BudgetExceeded("Monthly project budget exhausted.");
  if (workspaceRemaining <= 0n) throw new BudgetExceeded("Monthly workspace budget exhausted.");
  if (payer === "company" && estimate !== null) {
    if (estimate > projectRemaining) throw new BudgetExceeded("Insufficient remaining project budget for this request.");
    if (estimate > workspaceRemaining) throw new BudgetExceeded("Insufficient remaining workspace budget for this request.");
  }
  return period;
}

export async function ensureByokQuota(
  client: PoolClient, auth: ProjectAuth, connectionId: string, provider: ProviderId, day: string, reservedUnits: number,
) {
  const { rows: [config] } = await client.query<{ daily_request_limit: number; daily_unit_limit: string }>(`
    SELECT daily_request_limit,daily_unit_limit FROM connections
    WHERE workspace_id=$1 AND owner_project_id=$2 AND id=$3 AND provider=$4 AND payer='byok'
      AND disabled_at IS NULL AND credential IS NOT NULL
  `, [auth.workspace_id, auth.project_id, connectionId, provider]);
  if (!config) throw new ConnectionUnavailable();
  const { rows: [used] } = await client.query<{ calls: string; units: string }>(`
    SELECT count(*) AS calls,coalesce(sum(reserved_units),0) AS units FROM requests
    WHERE project_id=$1 AND provider=$2 AND quota_day=$3 AND payer='byok' AND state <> 'not_sent'
  `, [auth.project_id, provider, day]);
  if (BigInt(used.calls) >= BigInt(config.daily_request_limit) ||
      BigInt(used.units) + BigInt(reservedUnits) > BigInt(config.daily_unit_limit)) throw new ByokQuotaExceeded();
}

export async function requireActiveByok(pool: Pool, projectId: string, connectionId: string) {
  const result = await pool.query(
    "SELECT 1 FROM connections WHERE id=$1 AND owner_project_id=$2 AND payer='byok' AND disabled_at IS NULL",
    [connectionId, projectId],
  );
  if (!result.rowCount) throw new ConnectionUnavailable();
}

export async function reserve(pool: Pool, auth: ProjectAuth, id: string, route: Route, maxOutput: number, byokEnabled = false,
  capability: "chat" | "decision" = "chat") {
  const subscription = route.provider === "openai-chatgpt";
  const estimate = subscription ? null : priceTokens(route, route.contextLimit, maxOutput);
  await transaction(pool, async (client) => {
    const limits = await lockBudget(client, auth);
    const current = await client.query(`
      SELECT 1 FROM effective_project_models m JOIN connections c ON c.id=coalesce(m.byok_connection_id,m.connection_id)
      WHERE m.workspace_id=$1 AND m.effective_project_id=$2 AND m.id=$3 AND c.id=$4
        AND c.disabled_at IS NULL AND c.credential IS NOT NULL
        AND m.provider=$5 AND c.provider=$5 AND m.provider_model=$6 AND m.price_version=$7 AND m.input_rate=$8 AND m.output_rate=$9
        AND m.cached_input_rate IS NOT DISTINCT FROM $10::bigint AND m.context_limit=$11 AND m.output_limit=$12
        AND m.routing_target IS NOT DISTINCT FROM $13::text AND m.capability=$14
    `, [auth.workspace_id, auth.project_id, route.id, route.connectionId, route.provider, route.providerModel, route.priceVersion,
      route.inputRate, route.outputRate, route.cachedInputRate, route.contextLimit, route.outputLimit, route.routingTarget, capability]);
    if (!current.rowCount || (route.payer === "byok" && !byokEnabled)) throw new ConnectionUnavailable();
    const { month, day } = await ensureBudget(client, auth, limits, route.payer, estimate);
    const reservedUnits = route.contextLimit + maxOutput;
    if (route.payer === "byok") await ensureByokQuota(client, auth, route.connectionId, route.provider, day, reservedUnits);
    await client.query(`
      INSERT INTO requests (id, workspace_id, project_id, project_key_id, connection_id, payer,
        provider, provider_model, price_version, input_rate, output_rate, cached_input_rate,
        budget_month, reserved_microusd, quota_day, reserved_units,routing_target,capability)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
    `, [
      id, auth.workspace_id, auth.project_id, auth.key_id, route.connectionId, route.payer, route.provider,
      route.providerModel, route.priceVersion, route.inputRate, route.outputRate, route.cachedInputRate,
      month, estimate, route.payer === "byok" ? day : null, route.payer === "byok" ? reservedUnits : null,
      route.routingTarget, capability,
    ]);
  });
}

export async function settle(
  pool: Pool, route: Route, id: string,
  result: { usage: TokenUsage | null; upstreamId?: string | null; reportedModel?: string; notSent?: boolean; confirmedMicrousd?: bigint | null },
) {
  const { usage } = result;
  const subscription = route.provider === "openai-chatgpt";
  const calculated = usage && !subscription
    ? priceTokens(route, usage.input_tokens, usage.output_tokens, usage.cached_input_tokens ?? 0)
    : null;
  const amount = result.confirmedMicrousd === undefined ? calculated : result.confirmedMicrousd;
  const state = result.notSent ? "not_sent" : (subscription ? !usage : amount === null) ? "unconfirmed" : "settled";
  await pool.query(`
    UPDATE requests SET state = $2, calculated_microusd = $3, usage = $4, upstream_request_id = $5,
      reported_model = $6, confirmed_microusd = $7, finished_at = now()
    WHERE id = $1 AND state = 'pending'
  `, [id, state, calculated, usage, result.upstreamId ?? null, result.reportedModel ?? null, result.confirmedMicrousd ?? null]);
}

export type UsageFilter = {
  model?: string;
  state?: "pending" | "settled" | "unconfirmed" | "not_sent";
  payer?: "company" | "byok" | "subscription";
};

export async function recentUsage(pool: Pool, auth: Pick<ProjectAuth, "workspace_id" | "project_id">, filter?: UsageFilter) {
  const parameters: string[] = [auth.workspace_id, auth.project_id];
  const where = ["workspace_id = $1", "project_id = $2"];
  if (filter?.model) {
    const model = `$${parameters.push(filter.model)}`;
    where.push(`(provider_model = ${model} OR reported_model = ${model})`);
  }
  if (filter?.state) where.push(`state = $${parameters.push(filter.state)}`);
  if (filter?.payer === "subscription") where.push("provider = 'openai-chatgpt'");
  else if (filter?.payer) {
    where.push(`payer = $${parameters.push(filter.payer)}`);
    if (filter.payer === "company") where.push("provider <> 'openai-chatgpt'");
  }
  const { rows } = await pool.query(`
    SELECT id, project_key_id, connection_id, provider, provider_model, reported_model, routing_target, payer,
           capability, price_version, state, usage, budget_month::text, unit_rate, price_unit, quota_day::text, reserved_units,
           reserved_microusd, calculated_microusd, confirmed_microusd, created_at, finished_at
    FROM requests WHERE ${where.join(" AND ")}
    ORDER BY created_at DESC, id DESC LIMIT 50
  `, parameters);
  return rows;
}
