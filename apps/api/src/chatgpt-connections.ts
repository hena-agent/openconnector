import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ConnectionUnavailable } from "./byok.js";
import { chatgptCodexResource, chatgptResource, deviceClientId, refreshChatgpt, revokeChatgpt, savedClientIdPattern, type Registration, type Session } from "./providers/chatgpt-auth.js";
import { decryptCredential, encryptCredential } from "./secrets.js";
import { transaction } from "./store.js";

import { chatgptImageModel } from "./providers/catalog.js";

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

async function current(client: Pool | PoolClient, key: Buffer, scope: Scope, id: string, _lock = false) {
  const project = "project" in scope;
  const { rows: [row] } = await client.query<{ credential: string; disabled_at: Date | null; oauth_revision: number }>(
    project
      ? "SELECT credential,disabled_at,oauth_revision FROM console_chatgpt_project_connection($1,$2)"
      : "SELECT credential,disabled_at,oauth_revision FROM console_chatgpt_workspace_connection($1,$2)",
    [project ? scope.project : scope.workspace, id]);
  if (!row?.credential) throw new ConnectionUnavailable();
  const saved = JSON.parse(decryptCredential(key, id, row.credential)) as Registration | Session;
  if (!savedClientIdPattern.test(saved.clientId) || !saved.subject || !saved.hostId) throw new ConnectionUnavailable();
  return { saved, disabled: row.disabled_at !== null, revision: row.oauth_revision };
}

export async function requireDeviceConnection(client: PoolClient, key: Buffer, scope: Scope, id: string) {
  const { saved, disabled } = await current(client, key, scope, id);
  if (disabled || saved.clientId !== deviceClientId || !("accessToken" in saved)) throw new ConnectionUnavailable();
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
      await client.query("SELECT console_update_chatgpt_connection($1,$2,$3,$4,$5)",
        [id, encryptCredential(key, id, JSON.stringify(session)), session.models, project, project ? null : workspace]);
    } else {
      id = randomUUID();
      await client.query("SELECT console_create_chatgpt_connection($1,$2,$3,$4,$5,$6)",
        [id, workspace, project, name, encryptCredential(key, id, JSON.stringify(session)), session.models]);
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
    await client.query("SELECT console_disable_chatgpt_connection($1,$2)",
      [id, encryptCredential(key, id, JSON.stringify({ clientId, subject, hostId }))]);
    return revoked;
  });
}

export const disconnectChatgpt = (pool: Pool, key: Buffer, project: string, id: string, request: typeof fetch = fetch) =>
  disconnect(pool, key, { project }, id, request);
export const disconnectWorkspaceChatgpt = (pool: Pool, key: Buffer, workspace: string, id: string, request: typeof fetch = fetch) =>
  disconnect(pool, key, { workspace }, id, request);

export async function chatgptInventory(pool: Pool, project: string) {
  return (await pool.query<{ id: string; models: string[] | null }>(
    "SELECT connection_id AS id, oauth_models AS models FROM console_chatgpt_project_inventory($1)", [project])).rows;
}

export async function chatgptWorkspaceInventory(pool: Pool, workspace: string) {
  return (await pool.query<{ id: string; models: string[] | null }>(
    "SELECT connection_id AS id, oauth_models AS models FROM console_chatgpt_workspace_inventory($1)", [workspace])).rows;
}

export function chatgptAccess(pool: Pool, key: Buffer, request: typeof fetch = fetch) {
  return async (project: string, id: string, model: string, signal: AbortSignal, capability: "chat" | "image" = "chat") => {
    try {
      return await transaction(pool, async (client) => {
        const { saved, disabled, revision } = await current(client, key, { project }, id, true);
        if (disabled || !("accessToken" in saved) || signal.aborted) throw new ConnectionUnavailable();
        if (capability === "image") {
          // The Codex image tool has its own model, outside the text catalog.
          if (saved.clientId !== deviceClientId || model !== chatgptImageModel || !(await client.query(`
            SELECT 1 FROM effective_project_models WHERE effective_project_id=$1 AND connection_id=$2
              AND provider='openai-chatgpt' AND capability='image' AND provider_model=$3
          `, [project, id, model])).rowCount) throw new ConnectionUnavailable();
        } else if (!saved.models.includes(model)) throw new ConnectionUnavailable();
        const baseUrl = saved.clientId.startsWith("app_") ? chatgptCodexResource : chatgptResource;
        if (saved.expiresAt > Date.now() + 60_000) return { token: saved.accessToken, baseUrl, accountId: saved.accountId };
        // Check permissions before exchanging a potentially single-use refresh token.
        const permission = await client.query("SELECT has_function_privilege('refresh_chatgpt_connection(uuid,uuid,integer,text)','EXECUTE') AS allowed");
        if (!permission.rows[0].allowed) throw new ConnectionUnavailable();
        const next = await refreshChatgpt(saved, signal, request);
        const updated = await client.query("SELECT refresh_chatgpt_connection($1,$2,$3,$4) AS saved",
          [project, id, revision, encryptCredential(key, id, JSON.stringify(next))]);
        if (!updated.rows[0].saved) throw new ConnectionUnavailable();
        return { token: next.accessToken, baseUrl, accountId: next.accountId };
      });
    } catch { throw new ConnectionUnavailable(); }
  };
}

export function runtimeChatgpt(pool: Pool, key: Buffer, env: NodeJS.ProcessEnv) {
  const host = env.HOST ?? "127.0.0.1";
  const local = env.CONNECTOR_PUBLIC_GATEWAY !== "1" && (host === "127.0.0.1" || host === "::1");
  const enabled = local || env.CONNECTOR_CHATGPT_HOSTED === "1";
  const projects = chatgptProjects(env.CONNECTOR_CHATGPT_PLAN_PROJECTS);
  return [enabled ? chatgptAccess(pool, key) : undefined, projects.length ? projects : undefined,
    undefined, chatgptProjects(env.CONNECTOR_CHATGPT_IMAGE_PROJECTS)] satisfies
    [ReturnType<typeof chatgptAccess> | undefined, string[] | undefined, undefined, string[]];
}
