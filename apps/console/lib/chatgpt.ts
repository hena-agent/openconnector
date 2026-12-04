import "server-only";
import { randomBytes } from "node:crypto";
import { authorization, clientIdPattern, deviceClientId, exchangeChatgptCode, exchangeDeviceCode, pollDeviceCode, requestDeviceCode } from "@connector/api/chatgpt-auth";
import { chatgptHost, chatgptRegistration, chatgptWorkspaceRegistration, saveChatgptConnection, saveWorkspaceChatgptConnection } from "@connector/api/chatgpt-connections";
import { adminKeyActive, companyKey, db, hasScope, inviteMode, sessionIsActive } from "./server";
import { url, workspaceConnectionsUrl, type Locale } from "./locale";
import { localAdminOrigin, localCallbackHost, localOAuthPreview } from "./origin";

type Attempt = { project: string; locale: Locale; adminSession: string; hostId: string; callback: string;
  verifier: string; nonce: string; expiresAt: number; name: string;
  previous?: Awaited<ReturnType<typeof chatgptRegistration>> & { id: string } };
type DeviceScope = { project: string } | { workspace: string };
type DeviceAttempt = { scope: DeviceScope; locale: Locale; adminSession: string; hostId: string; clientId: string;
  deviceAuthId: string; userCode: string; interval: number; expiresAt: number; name: string; busy?: boolean;
  previous?: Awaited<ReturnType<typeof chatgptRegistration>> & { id: string } };
const globalState = globalThis as typeof globalThis & {
  connectorChatgptAttempts?: Map<string, Attempt>;
  connectorChatgptDeviceAttempts?: Map<string, DeviceAttempt>;
};
const attempts = globalState.connectorChatgptAttempts ??= new Map();
const deviceAttempts = globalState.connectorChatgptDeviceAttempts ??= new Map();
const deviceLifetime = 15 * 60_000;
// Device OAuth does not carry a dynamic-agent host; keep a stable local scope.
const deviceHost = "urn:uuid:00000000-0000-4000-8000-000000000000";
export const consoleHost = () => new URL(localAdminOrigin()).host;
export const callbackHost = localCallbackHost;
export class DeviceLoginUnavailable extends Error {}
export type DevicePoll =
  | { status: "pending" }
  | { status: "connected"; href: string }
  | { status: "expired" }
  | { status: "failed"; stage?: string; detail?: string };

export async function startChatgpt(project: string, locale: Locale, adminSession: string, connection: string | undefined, name: string) {
  const key = companyKey();
  if (!localOAuthPreview() || !key || !await sessionIsActive(adminSession) ||
      !(await db().query("SELECT 1 FROM projects WHERE id=$1", [project])).rowCount) throw new Error("ChatGPT connection unavailable");
  const hostId = await chatgptHost(db());
  const previous = connection ? { ...await chatgptRegistration(db(), key, project, connection), id: connection } : undefined;
  if (previous && previous.hostId !== hostId) throw new Error("Registration belongs to a different host");
  const callback = `http://${callbackHost()}/auth/callback`;
  const { url, verifier, nonce, state } = authorization(callback, hostId, previous);
  const now = Date.now();
  for (const [id, pending] of attempts) {
    if (pending.expiresAt <= now || pending.adminSession === adminSession && pending.project === project) attempts.delete(id);
  }
  if (attempts.size >= 32) throw new Error("Too many sign-in attempts");
  attempts.set(state, { project, locale, adminSession, hostId, callback, verifier, nonce, previous, name, expiresAt: now + 300_000 });
  return url.href;
}

export async function finishChatgpt(params: URLSearchParams) {
  const state = params.get("state") ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || params.getAll("state").length !== 1) return null;
  const attempt = attempts.get(state);
  if (!attempt) return null;
  attempts.delete(state);
  if (attempt.expiresAt <= Date.now() || !await sessionIsActive(attempt.adminSession)) return null;
  const { project, locale } = attempt;
  const code = params.get("code");
  const clientId = params.get("client_id") ?? attempt.previous?.clientId;
  if (params.has("error") || !code || code.length > 4096 || !clientId || !clientIdPattern.test(clientId) ||
      params.getAll("code").length !== 1 || params.getAll("client_id").length > 1) {
    return { project, locale, error: params.get("error") === "access_denied" ? "chatgpt-denied" : "chatgpt-failed" };
  }
  try {
    const key = companyKey();
    if (!key) throw new Error();
    const session = await exchangeChatgptCode({ ...attempt, code, clientId });
    if (!await sessionIsActive(attempt.adminSession)) return null;
    const id = await saveChatgptConnection(db(), key, project, attempt.name, session, attempt.previous);
    return { project, locale, connection: id };
  } catch {
    return { project, locale, error: "chatgpt-failed" };
  }
}

async function startDevice(scope: DeviceScope, locale: Locale, adminSession: string,
  connection: string | undefined, name: string) {
  let stage = "config";
  try {
    const key = companyKey();
    if (!key || !await canManageDevice(scope, adminSession)) throw new DeviceLoginUnavailable();
    stage = "scope";
    const exists = "project" in scope
      ? await db().query("SELECT 1 FROM projects WHERE id=$1", [scope.project])
      : await db().query("SELECT 1 FROM workspaces WHERE id=$1", [scope.workspace]);
    if (!exists.rowCount) throw new DeviceLoginUnavailable();
    stage = "registration";
    const previous = connection ? {
      ...("project" in scope
        ? await chatgptRegistration(db(), key, scope.project, connection)
        : await chatgptWorkspaceRegistration(db(), key, scope.workspace, connection)),
      id: connection,
    } : undefined;
    const hostId = previous?.hostId ?? deviceHost;
    stage = "openai";
    const challenge = await requestDeviceCode(deviceClientId);
    const now = Date.now();
    for (const [id, pending] of deviceAttempts) {
      const same = "project" in pending.scope && "project" in scope ? pending.scope.project === scope.project
        : "workspace" in pending.scope && "workspace" in scope ? pending.scope.workspace === scope.workspace : false;
      if (pending.expiresAt <= now || pending.adminSession === adminSession && same ||
          (!inviteMode() && !(await adminKeyActive(pending.adminSession)))) deviceAttempts.delete(id);
    }
    if (deviceAttempts.size >= 32) throw new DeviceLoginUnavailable();
    const expiresAt = now + deviceLifetime;
    const id = randomBytes(32).toString("base64url");
    deviceAttempts.set(id, { scope, locale, adminSession, hostId, clientId: deviceClientId, name, expiresAt, previous,
      deviceAuthId: challenge.deviceAuthId, userCode: challenge.userCode, interval: challenge.interval });
    return { id, verificationUrl: challenge.verificationUrl, userCode: challenge.userCode,
      interval: challenge.interval, expiresAt };
  } catch (error) {
    if (error instanceof Error && !(error instanceof DeviceLoginUnavailable)) {
      (error as Error & { stage?: string }).stage = stage;
      console.error("ChatGPT device start failed at", stage, error);
    }
    throw error;
  }
}

export const startChatgptDevice = (project: string, locale: Locale, adminSession: string,
  connection: string | undefined, name: string) =>
  startDevice({ project }, locale, adminSession, connection, name);

export const startWorkspaceChatgptDevice = (workspace: string, locale: Locale, adminSession: string,
  connection: string | undefined, name: string) =>
  startDevice({ workspace }, locale, adminSession, connection, name);

async function canManageDevice(scope: DeviceScope, adminSession: string) {
  return await adminKeyActive(adminSession) && (!inviteMode() || await hasScope(scope, "owner"));
}

export async function pollChatgptDevice(id: string): Promise<DevicePoll> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return { status: "expired" };
  const attempt = deviceAttempts.get(id);
  if (!attempt) return { status: "expired" };
  if (attempt.expiresAt <= Date.now()) {
    deviceAttempts.delete(id);
    return { status: "expired" };
  }
  if (!await canManageDevice(attempt.scope, attempt.adminSession)) return { status: "expired" };
  if (attempt.busy) return { status: "pending" };
  attempt.busy = true;
  let stage = "poll";
  try {
    const grant = await pollDeviceCode(attempt.deviceAuthId, attempt.userCode);
    if (!grant) return { status: "pending" };
    if (!await canManageDevice(attempt.scope, attempt.adminSession)) { deviceAttempts.delete(id); return { status: "expired" }; }
    stage = "exchange";
    const key = companyKey();
    if (!key) throw new Error("connection encryption is not configured");
    const session = await exchangeDeviceCode({ grant, clientId: attempt.clientId, hostId: attempt.hostId, previous: attempt.previous });
    if (!await canManageDevice(attempt.scope, attempt.adminSession)) { deviceAttempts.delete(id); return { status: "expired" }; }
    stage = "save";
    const connection = "project" in attempt.scope
      ? await saveChatgptConnection(db(), key, attempt.scope.project, attempt.name, session, attempt.previous, true)
      : await saveWorkspaceChatgptConnection(db(), key, attempt.scope.workspace, attempt.name, session, attempt.previous, true);
    deviceAttempts.delete(id);
    const target = "project" in attempt.scope
      ? url(attempt.locale, "providers", attempt.scope.project)
      : workspaceConnectionsUrl(attempt.locale, attempt.scope.workspace);
    // The client redirects with window.location, which does not add Next's basePath.
    const base = `${(process.env.CONNECTOR_CONSOLE_BASE_PATH ?? "").replace(/\/+$/, "")}${target}`;
    return { status: "connected", href: `${base}` +
      `?type=chat&provider=openai&auth=chatgpt&notice=chatgpt-connected&connection=${connection}` };
  } catch (error) {
    const detail = error instanceof Error ? error.message : undefined;
    console.error("ChatGPT device poll failed at", stage, error);
    deviceAttempts.delete(id);
    return { status: "failed", stage, detail };
  } finally {
    if (deviceAttempts.get(id) === attempt) attempt.busy = false;
  }
}
