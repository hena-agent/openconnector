import type { Pool, PoolClient } from "pg";
import { ConnectionUnavailable } from "./byok.js";
import { insertCompanyConnection } from "./company-connections.js";
import { chatgptCodexResource, chatgptResource, refreshChatgpt, revokeChatgpt, savedClientIdPattern, type Registration, type Session } from "./providers/chatgpt-auth.js";
import { decryptCredential, encryptCredential } from "./secrets.js";
import { transaction } from "./store.js";

type Scope = { project: string } | { workspace: string };

export function chatgptProjects(config?: string) {
  const ids = config?.trim() ? config.split(",").map((value) => value.trim().toLowerCase()) : [];
  if (!ids.every((id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))) {
    throw new Error("Invalid CONNECTOR_CHATGPT_PLAN_PROJECTS configuration");
  }
  return ids;
}

export async function chatgptHost(pool: Pool) {
  const { rows: [row] } = await pool.query<{ id: string }>("SELECT id FROM chatgpt_oauth_host WHERE singleton");
  if (!row) throw new ConnectionUnavailable();
  return `urn:uuid:${row.id}`;
}

async function current(client: Pool | PoolClient, key: Buffer, scope: Scope, id: string, lock = false) {
  const project = "project" in scope;
  const { rows: [row] } = await client.query<{ credential: string; disabled_at: Date | null; oauth_revision: number }>(`
    SELECT coalesce(c.credential,c.oauth_registration) AS credential,c.disabled_at,c.oauth_revision
    FROM ${project ? "projects p JOIN chatgpt_connections c ON c.workspace_id=p.workspace_id AND c.id=$2"
      : "chatgpt_connections c JOIN workspace_company_connections w ON (w.workspace_id,w.connection_id,w.provider)=(c.workspace_id,c.id,c.provider)"}
    WHERE ${project
      ? `p.id=$1 AND (
          EXISTS (SELECT 1 FROM project_company_connections a
            WHERE a.workspace_id=p.workspace_id AND a.project_id=p.id AND a.connection_id=c.id)
          OR EXISTS (SELECT 1 FROM workspace_company_connections w
            WHERE w.workspace_id=p.workspace_id AND w.connection_id=c.id))`
      : "w.workspace_id=$1 AND c.id=$2"}
    ${lock ? "FOR UPDATE OF c" : ""}
  `, [project ? scope.project : scope.workspace, id]);
  if (!row?.credential) throw new ConnectionUnavailable();
  const saved = JSON.parse(decryptCredential(key, id, row.credential)) as Registration | Session;
  if (!savedClientIdPattern.test(saved.clientId) || !saved.subject || !saved.hostId) throw new ConnectionUnavailable();
  return { saved, disabled: row.disabled_at !== null, revision: row.oauth_revision };
}

async function registration(pool: Pool, key: Buffer, scope: Scope, id: string): Promise<Registration & { revision: number }> {
  const { saved: { clientId, subject, hostId }, revision } = await current(pool, key, scope, id);
  return { clientId, subject, hostId, revision };
}

export const chatgptRegistration = (pool: Pool, key: Buffer, project: string, id: string) =>
  registration(pool, key, { project }, id);
export const chatgptWorkspaceRegistration = (pool: Pool, key: Buffer, workspace: string, id: string) =>
  registration(pool, key, { workspace }, id);

async function save(pool: Pool, key: Buffer, scope: Scope, name: string, session: Session,
  existing: ({ id: string; revision: number }) | undefined, allowClientChange: boolean) {
  return transaction(pool, async (client) => {
    let workspace: string;
    let project: string | null = null;
    if ("project" in scope) {
      const { rows: [row] } = await client.query<{ workspace_id: string }>("SELECT workspace_id FROM projects WHERE id=$1", [scope.project]);
      if (!row) throw new ConnectionUnavailable();
      workspace = row.workspace_id;
      project = scope.project;
    } else {
      if (!(await client.query("SELECT 1 FROM workspaces WHERE id=$1", [scope.workspace])).rowCount) throw new ConnectionUnavailable();
      workspace = scope.workspace;
    }
    let id: string;
    if (existing) {
      const { saved, revision } = await current(client, key, scope, existing.id, true);
      if (revision !== existing.revision || saved.subject !== session.subject || saved.hostId !== session.hostId ||
          (!allowClientChange && saved.clientId !== session.clientId)) {
        throw new ConnectionUnavailable();
      }
      id = existing.id;
      await client.query(`UPDATE chatgpt_connections SET credential=$2,disabled_at=NULL,oauth_registration=NULL,
        oauth_models=$3,oauth_revision=oauth_revision+1 WHERE id=$1`,
        [id, encryptCredential(key, id, JSON.stringify(session)), session.models]);
    } else {
      id = await insertCompanyConnection(client, { workspaceId: workspace, projectId: project, provider: "openai-chatgpt",
        name, key, credential: JSON.stringify(session), authMode: "chatgpt-oauth", oauthModels: session.models });
    }
    if (project) {
      await client.query("INSERT INTO console_actions (project_id,action,target_id) VALUES ($1,$2,$3)",
        [project, existing ? "company_connection_rotated" : "company_connection_created", id]);
    } else {
      await client.query("INSERT INTO console_actions (workspace_id,action,target_id) VALUES ($1,$2,$3)",
        [workspace, existing ? "company_connection_rotated" : "company_connection_created", id]);
    }
    return id;
  });
}

export const saveChatgptConnection = (pool: Pool, key: Buffer, project: string, name: string, session: Session,
  existing?: { id: string; revision: number }, allowClientChange = false) =>
  save(pool, key, { project }, name, session, existing, allowClientChange);

export const saveWorkspaceChatgptConnection = (pool: Pool, key: Buffer, workspace: string, name: string, session: Session,
  existing?: { id: string; revision: number }, allowClientChange = false) =>
  save(pool, key, { workspace }, name, session, existing, allowClientChange);

async function disconnect(pool: Pool, key: Buffer, scope: Scope, id: string, request: typeof fetch) {
  return transaction(pool, async (client) => {
    const { saved, disabled } = await current(client, key, scope, id, true);
    if (disabled) return null;
    const revoked = "refreshToken" in saved && await revokeChatgpt(saved, request);
    const { clientId, subject, hostId } = saved;
    await client.query(`UPDATE chatgpt_connections SET disabled_at=clock_timestamp(),credential=NULL,
      oauth_registration=$2,oauth_models=NULL,oauth_revision=oauth_revision+1 WHERE id=$1`,
      [id, encryptCredential(key, id, JSON.stringify({ clientId, subject, hostId }))]);
    return revoked;
  });
}

export const disconnectChatgpt = (pool: Pool, key: Buffer, project: string, id: string, request: typeof fetch = fetch) =>
  disconnect(pool, key, { project }, id, request);
export const disconnectWorkspaceChatgpt = (pool: Pool, key: Buffer, workspace: string, id: string, request: typeof fetch = fetch) =>
  disconnect(pool, key, { workspace }, id, request);

export async function chatgptInventory(pool: Pool, project: string) {
  const { rows } = await pool.query<{ id: string; models: string[] | null }>(`
    SELECT c.id,c.oauth_models AS models
    FROM projects p JOIN connections c ON c.workspace_id=p.workspace_id
    WHERE p.id=$1 AND c.provider='openai-chatgpt' AND c.disabled_at IS NULL AND (
      EXISTS (SELECT 1 FROM project_company_connections a
        WHERE a.workspace_id=p.workspace_id AND a.project_id=p.id AND a.connection_id=c.id)
      OR EXISTS (SELECT 1 FROM workspace_company_connections w
        WHERE w.workspace_id=p.workspace_id AND w.connection_id=c.id)
    )
  `, [project]);
  return rows;
}

export async function chatgptWorkspaceInventory(pool: Pool, workspace: string) {
  const { rows } = await pool.query<{ id: string; models: string[] | null }>(`
    SELECT c.id,c.oauth_models AS models
    FROM workspace_company_connections w JOIN connections c ON c.id=w.connection_id
    WHERE w.workspace_id=$1 AND w.provider='openai-chatgpt' AND c.disabled_at IS NULL
  `, [workspace]);
  return rows;
}

export function chatgptAccess(pool: Pool, key: Buffer, request: typeof fetch = fetch) {
  return async (project: string, id: string, model: string, signal: AbortSignal) => {
    try {
      return await transaction(pool, async (client) => {
        const { saved, disabled } = await current(client, key, { project }, id, true);
        if (disabled || !("accessToken" in saved) || !saved.models.includes(model) || signal.aborted) throw new ConnectionUnavailable();
        const baseUrl = saved.clientId.startsWith("app_") ? chatgptCodexResource : chatgptResource;
        if (saved.expiresAt > Date.now() + 60_000) return { token: saved.accessToken, baseUrl, accountId: saved.accountId };
        const next = await refreshChatgpt(saved, signal, request);
        await client.query("UPDATE chatgpt_connections SET credential=$2 WHERE id=$1",
          [id, encryptCredential(key, id, JSON.stringify(next))]);
        return { token: next.accessToken, baseUrl, accountId: next.accountId };
      });
    } catch { throw new ConnectionUnavailable(); }
  };
}
