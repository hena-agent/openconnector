import "server-only";
import { randomBytes } from "node:crypto";
import { authorization, clientIdPattern, exchangeChatgptCode, exchangeDeviceCode, pollDeviceCode, requestDeviceCode } from "@connector/api/chatgpt-auth";
import { chatgptHost, chatgptRegistration, saveChatgptConnection } from "@connector/api/chatgpt-connections";
import { companyKey, db, sessionIsActive } from "./server";
import { url, type Locale } from "./locale";
import { localAdminOrigin, localCallbackHost, localOAuthPreview } from "./origin";

type Attempt = { project: string; locale: Locale; adminSession: string; hostId: string; callback: string;
  verifier: string; nonce: string; expiresAt: number; name: string;
  previous?: Awaited<ReturnType<typeof chatgptRegistration>> & { id: string } };
type DeviceAttempt = { project: string; locale: Locale; adminSession: string; hostId: string; clientId: string;
  deviceAuthId: string; userCode: string; interval: number; expiresAt: number; name: string; busy?: boolean;
  previous?: Awaited<ReturnType<typeof chatgptRegistration>> & { id: string } };
const globalState = globalThis as typeof globalThis & {
  connectorChatgptAttempts?: Map<string, Attempt>;
  connectorChatgptDeviceAttempts?: Map<string, DeviceAttempt>;
};
const attempts = globalState.connectorChatgptAttempts ??= new Map();
const deviceAttempts = globalState.connectorChatgptDeviceAttempts ??= new Map();
const deviceLifetime = 15 * 60_000;
export const consoleHost = () => new URL(localAdminOrigin()).host;
export const callbackHost = localCallbackHost;
export class DeviceLoginUnavailable extends Error {}
export type DevicePoll =
  | { status: "pending" }
  | { status: "connected"; href: string }
  | { status: "expired" }
  | { status: "failed" };

// A device code only works with a client OpenAI has already issued. Existing connections
// carry that client ID; a brand-new connection needs one configured explicitly.
const configuredDeviceClient = () => {
  const value = process.env.CONNECTOR_CHATGPT_DEVICE_CLIENT_ID?.trim();
  return value && clientIdPattern.test(value) ? value : undefined;
};

export async function startChatgpt(project: string, locale: Locale, adminSession: string, connection: string | undefined, name: string) {
  const key = companyKey();
  if (!localOAuthPreview() || !key || !sessionIsActive(adminSession) ||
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
  if (attempt.expiresAt <= Date.now() || !sessionIsActive(attempt.adminSession)) return null;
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
    if (!sessionIsActive(attempt.adminSession)) return null;
    const id = await saveChatgptConnection(db(), key, project, attempt.name, session, attempt.previous);
    return { project, locale, connection: id };
  } catch {
    return { project, locale, error: "chatgpt-failed" };
  }
}

export async function startChatgptDevice(project: string, locale: Locale, adminSession: string,
  connection: string | undefined, name: string) {
  const key = companyKey();
  if (!localOAuthPreview() || !key || !sessionIsActive(adminSession) ||
      !(await db().query("SELECT 1 FROM projects WHERE id=$1", [project])).rowCount) throw new DeviceLoginUnavailable();
  const hostId = await chatgptHost(db());
  const previous = connection ? { ...await chatgptRegistration(db(), key, project, connection), id: connection } : undefined;
  if (previous && previous.hostId !== hostId) throw new DeviceLoginUnavailable();
  const clientId = previous?.clientId ?? configuredDeviceClient();
  if (!clientId) throw new DeviceLoginUnavailable();
  const challenge = await requestDeviceCode(clientId);
  const now = Date.now();
  for (const [id, pending] of deviceAttempts) {
    if (pending.expiresAt <= now || !sessionIsActive(pending.adminSession) ||
        pending.adminSession === adminSession && pending.project === project) deviceAttempts.delete(id);
  }
  if (deviceAttempts.size >= 32) throw new DeviceLoginUnavailable();
  const expiresAt = now + deviceLifetime;
  const id = randomBytes(32).toString("base64url");
  deviceAttempts.set(id, { project, locale, adminSession, hostId, clientId, name, expiresAt, previous,
    deviceAuthId: challenge.deviceAuthId, userCode: challenge.userCode, interval: challenge.interval });
  return { id, verificationUrl: challenge.verificationUrl, userCode: challenge.userCode,
    interval: challenge.interval, expiresAt };
}

export async function pollChatgptDevice(id: string): Promise<DevicePoll> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) return { status: "expired" };
  const attempt = deviceAttempts.get(id);
  if (!attempt) return { status: "expired" };
  if (attempt.expiresAt <= Date.now() || !sessionIsActive(attempt.adminSession)) {
    deviceAttempts.delete(id);
    return { status: "expired" };
  }
  if (attempt.busy) return { status: "pending" };
  attempt.busy = true;
  try {
    const grant = await pollDeviceCode(attempt.deviceAuthId, attempt.userCode);
    if (!grant) return { status: "pending" };
    if (!sessionIsActive(attempt.adminSession)) { deviceAttempts.delete(id); return { status: "expired" }; }
    const key = companyKey();
    if (!key) throw new Error();
    const session = await exchangeDeviceCode({ grant, clientId: attempt.clientId, hostId: attempt.hostId, previous: attempt.previous });
    if (!sessionIsActive(attempt.adminSession)) { deviceAttempts.delete(id); return { status: "expired" }; }
    const connection = await saveChatgptConnection(db(), key, attempt.project, attempt.name, session, attempt.previous);
    deviceAttempts.delete(id);
    return { status: "connected", href: `${url(attempt.locale, "providers", attempt.project)}` +
      `?type=chat&provider=openai&auth=chatgpt&notice=chatgpt-connected&connection=${connection}` };
  } catch {
    deviceAttempts.delete(id);
    return { status: "failed" };
  } finally {
    if (deviceAttempts.get(id) === attempt) attempt.busy = false;
  }
}
