import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { ConnectionUnavailable } from "../byok.js";

const issuer = "https://auth.openai.com";
export const chatgptResource = "https://api.openai.com/v1";
const required = ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];
const jwtKeys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 5000 });
const opaque = (v: unknown): v is string => typeof v === "string" && /^[!-~]{1,32768}$/.test(v);
export const clientIdPattern = /^oaiapp_[A-Za-z0-9_-]{1,200}$/;
const deviceBase = `${issuer}/api/accounts/deviceauth`;
const deviceRedirect = `${issuer}/deviceauth/callback`;
const deviceVerification = `${issuer}/codex/device`;
const verifierPattern = /^[A-Za-z0-9\-._~]{43,128}$/;
const random = () => randomBytes(32).toString("base64url");

export type Registration = { clientId: string; subject: string; hostId: string };
export type Session = Registration & {
  accessToken: string; refreshToken: string; idToken: string; expiresAt: number; models: string[];
};
export type DeviceChallenge = {
  verificationUrl: string; deviceAuthId: string; userCode: string; interval: number;
};
export type DeviceGrant = { authorizationCode: string; codeVerifier: string };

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

async function verifiedSubject(idToken: string, clientId: string, keys: JWTVerifyGetKey, nonce?: string) {
  const { payload } = await jwtVerify(idToken, keys, {
    issuer, audience: clientId, algorithms: ["RS256"],
    requiredClaims: nonce === undefined ? ["exp", "sub"] : ["exp", "sub", "nonce"],
  });
  if (typeof payload.sub !== "string" || !payload.sub || nonce !== undefined && payload.nonce !== nonce ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
      (payload.azp !== undefined && payload.azp !== clientId)) throw new ConnectionUnavailable();
  return payload.sub;
}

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
  const subject = await verifiedSubject(received.idToken, input.clientId, keys, input.nonce);
  if (input.previous && input.previous.subject !== subject) throw new ConnectionUnavailable();
  const models = await chatgptModels(received.accessToken, request);
  return { ...received, idToken: received.idToken, subject, hostId: input.hostId, clientId: input.clientId, models };
}

/**
 * Start the OAuth device authorization grant used by ChatGPT/Codex for headless sign-in.
 * The caller shows `verificationUrl` and `userCode`, then polls `pollDeviceCode` at `interval`.
 */
export async function requestDeviceCode(clientId: string, request: typeof fetch = fetch): Promise<DeviceChallenge> {
  if (!clientIdPattern.test(clientId)) throw new ConnectionUnavailable();
  const res = await request(`${deviceBase}/usercode`, {
    method: "POST", redirect: "error", signal: deadline(), headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_id: clientId }),
  });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new ConnectionUnavailable(); }
  const result = await res.json();
  const interval = Number(result?.interval ?? 5);
  if (!opaque(result?.device_auth_id) || result.device_auth_id.length > 256 ||
      !opaque(result?.user_code) || result.user_code.length > 64 ||
      !Number.isSafeInteger(interval) || interval < 1 || interval > 60) throw new ConnectionUnavailable();
  return { verificationUrl: deviceVerification, deviceAuthId: result.device_auth_id, userCode: result.user_code, interval };
}

/** Check once for a granted device code. Returns `null` while ChatGPT still waits for the user. */
export async function pollDeviceCode(deviceAuthId: string, userCode: string, request: typeof fetch = fetch): Promise<DeviceGrant | null> {
  if (!opaque(deviceAuthId) || !opaque(userCode)) throw new ConnectionUnavailable();
  const res = await request(`${deviceBase}/token`, {
    method: "POST", redirect: "error", signal: deadline(), headers: { "content-type": "application/json" },
    body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
  });
  if (res.status === 403 || res.status === 404) { await res.body?.cancel().catch(() => {}); return null; }
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new ConnectionUnavailable(); }
  const result = await res.json();
  if (!opaque(result?.authorization_code) || result.authorization_code.length > 4096 ||
      typeof result?.code_verifier !== "string" || !verifierPattern.test(result.code_verifier) ||
      typeof result?.code_challenge !== "string" ||
      createHash("sha256").update(result.code_verifier).digest("base64url") !== result.code_challenge) {
    throw new ConnectionUnavailable();
  }
  return { authorizationCode: result.authorization_code, codeVerifier: result.code_verifier };
}

export async function exchangeDeviceCode(input: {
  grant: DeviceGrant; clientId: string; hostId: string; previous?: Registration;
}, request: typeof fetch = fetch, keys: JWTVerifyGetKey = jwtKeys): Promise<Session> {
  if (!clientIdPattern.test(input.clientId) || input.previous && input.previous.clientId !== input.clientId) {
    throw new ConnectionUnavailable();
  }
  const received = await tokens({ grant_type: "authorization_code", code: input.grant.authorizationCode,
    redirect_uri: deviceRedirect, client_id: input.clientId, code_verifier: input.grant.codeVerifier }, request);
  if (!opaque(received.idToken)) throw new ConnectionUnavailable();
  const subject = await verifiedSubject(received.idToken, input.clientId, keys);
  if (input.previous && input.previous.subject !== subject) throw new ConnectionUnavailable();
  const models = await chatgptModels(received.accessToken, request);
  return { ...received, idToken: received.idToken, subject, hostId: input.hostId, clientId: input.clientId, models };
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
