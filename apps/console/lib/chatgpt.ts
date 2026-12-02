import "server-only";
import { authorization, clientIdPattern, exchangeChatgptCode } from "@connector/api/chatgpt-auth";
import { chatgptHost, chatgptRegistration, saveChatgptConnection } from "@connector/api/chatgpt-connections";
import { companyKey, db, sessionIsActive } from "./server";
import type { Locale } from "./locale";
import { localAdminOrigin, localCallbackHost, localOAuthPreview } from "./origin";

type Attempt = { project: string; locale: Locale; adminSession: string; hostId: string; callback: string;
  verifier: string; nonce: string; expiresAt: number; name: string;
  previous?: Awaited<ReturnType<typeof chatgptRegistration>> & { id: string } };
const globalState = globalThis as typeof globalThis & { connectorChatgptAttempts?: Map<string, Attempt> };
const attempts = globalState.connectorChatgptAttempts ??= new Map();
export const consoleHost = () => new URL(localAdminOrigin()).host;
export const callbackHost = localCallbackHost;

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
