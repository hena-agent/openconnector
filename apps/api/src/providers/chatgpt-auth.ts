import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ConnectionUnavailable } from "../byok.js";

const issuer = "https://auth.openai.com";
export const chatgptResource = "https://api.openai.com/v1";
const required = ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];
const jwtKeys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 5000 });
const opaque = (v: unknown): v is string => typeof v === "string" && /^[!-~]{1,32768}$/.test(v);
export const clientIdPattern = /^oaiapp_[A-Za-z0-9_-]{1,200}$/;
const random = () => randomBytes(32).toString("base64url");

export type Registration = { clientId: string; subject: string; hostId: string };
export type Session = Registration & {
  accessToken: string; refreshToken: string; idToken: string; expiresAt: number; models: string[];
};

export function authorization(callback: string, hostId: string, existing?: Registration) {
  const state = random(), nonce = random(), verifier = random();
  const url = new URL(`${issuer}/api/accounts/authorize`);
  url.search = new URLSearchParams({
    client_id: existing?.clientId ?? "dynamic_agent_client",
    ...(existing ? {} : { agent_name_hint: "OpenConnector" }),
    ext_agent_host_id: hostId, response_type: "code", redirect_uri: callback, resource: chatgptResource,
    scope: ["openid", "profile", "email", ...required].join(" "),
    state, nonce, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return { url, state, nonce, verifier };
}

async function tokens(form: Record<string, string>, request: typeof fetch, signal?: AbortSignal) {
  const res = await request(`${issuer}/api/accounts/oauth/token`, {
    method: "POST", redirect: "error", signal: deadline(signal), body: new URLSearchParams({ ...form, resource: chatgptResource }),
  });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new ConnectionUnavailable(); }
  const result = await res.json();
  if (!opaque(result?.access_token) || !opaque(result?.refresh_token) || result.token_type?.toLowerCase() !== "bearer" ||
      !Number.isSafeInteger(result.expires_in) || result.expires_in <= 0 || result.expires_in > 3600 ||
      !required.every((scope) => typeof result.scope === "string" && result.scope.split(/\s+/).includes(scope))) {
    throw new ConnectionUnavailable();
  }
  return { accessToken: result.access_token as string, refreshToken: result.refresh_token as string,
    expiresAt: Date.now() + result.expires_in * 1000, idToken: result.id_token as unknown };
}

const deadline = (signal?: AbortSignal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);

export async function exchangeChatgptCode(input: {
  code: string; callback: string; clientId: string; verifier: string; nonce: string; hostId: string;
  previous?: Registration;
}, request: typeof fetch = fetch, keys: JWTVerifyGetKey = jwtKeys): Promise<Session> {
  if (!clientIdPattern.test(input.clientId) || input.previous && input.previous.clientId !== input.clientId) {
    throw new ConnectionUnavailable();
  }
  const received = await tokens({ grant_type: "authorization_code", code: input.code, redirect_uri: input.callback,
    client_id: input.clientId, code_verifier: input.verifier }, request);
  if (!opaque(received.idToken)) throw new ConnectionUnavailable();
  const { payload } = await jwtVerify(received.idToken, keys, {
    issuer, audience: input.clientId, algorithms: ["RS256"], requiredClaims: ["exp", "sub", "nonce"],
  });
  if (payload.nonce !== input.nonce || typeof payload.sub !== "string" || !payload.sub ||
      input.previous && input.previous.subject !== payload.sub ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== input.clientId) ||
      (payload.azp !== undefined && payload.azp !== input.clientId)) throw new ConnectionUnavailable();
  const models = await chatgptModels(received.accessToken, request);
  return { ...received, idToken: received.idToken, subject: payload.sub, hostId: input.hostId, clientId: input.clientId, models };
}

export async function chatgptModels(token: string, request: typeof fetch = fetch) {
  const res = await request(`${chatgptResource}/models`, {
    redirect: "error", headers: { authorization: `Bearer ${token}` }, signal: deadline(),
  });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new ConnectionUnavailable(); }
  const { models } = await res.json();
  if (!Array.isArray(models)) throw new ConnectionUnavailable();
  return [...new Set<string>(models.flatMap((model) => model?.visibility === "list" &&
    typeof model.slug === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(model.slug) ? [model.slug] : []))].sort();
}

export async function refreshChatgpt(session: Session, signal: AbortSignal, request: typeof fetch = fetch): Promise<Session> {
  const received = await tokens({ grant_type: "refresh_token", client_id: session.clientId,
    refresh_token: session.refreshToken }, request, signal);
  // Retain the verified original ID token for registration identity. Refresh retains the issued client grant.
  return { ...session, accessToken: received.accessToken, refreshToken: received.refreshToken, expiresAt: received.expiresAt };
}

export async function revokeChatgpt(session: Session, request: typeof fetch = fetch) {
  try {
    const res = await request(`${issuer}/api/accounts/oauth/revoke`, { method: "POST", redirect: "error", signal: deadline(),
      body: new URLSearchParams({ token: session.refreshToken, token_type_hint: "refresh_token", client_id: session.clientId }) });
    await res.body?.cancel().catch(() => {});
    return res.status === 200;
  } catch { return false; }
}
