interface Env {
  VAULT_MASTER_KEY?: string;
  VAULT_WRAP_TOKEN?: string;
  VAULT_UNWRAP_TOKEN?: string;
}

const secretPattern = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const text = new TextEncoder();
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const maxBody = 2048;

function fail(status: number) {
  return new Response(null, { status, headers });
}

function json(value: Record<string, string>) {
  return Response.json(value, { headers });
}

function pack(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function unpack(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

function hex(value: string) {
  return Uint8Array.from(value.match(/../g)!, (pair) => Number.parseInt(pair, 16));
}

function equal(left: Uint8Array, right: Uint8Array) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index++) diff |= left[index] ^ right[index];
  return diff === 0;
}

async function payload(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error();
  let length = 0;
  const buffer = new Uint8Array(maxBody);
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.length + length > maxBody) throw new Error();
      buffer.set(next.value, length);
      length += next.value.length;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    buffer.fill(0);
  }
}

function metadata(value: unknown) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4) throw new Error();
  const { workspaceId, projectId, connectionId, provider } = value as Record<string, unknown>;
  if (typeof workspaceId !== "string" || !uuid.test(workspaceId) || typeof projectId !== "string" || !uuid.test(projectId) ||
      typeof connectionId !== "string" || !uuid.test(connectionId) ||
      (provider !== "openai" && provider !== "seedream" && provider !== "elevenlabs")) throw new Error();
  return text.encode(JSON.stringify(["the-connector/byok-wrap/v1", workspaceId, projectId, connectionId, provider]));
}

async function handle(request: Request, env: Env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (url.search || (path !== "/v1/wrap" && path !== "/v1/unwrap")) return fail(404);
  if (request.method !== "POST") return fail(405);
  if (request.headers.has("origin")) return fail(403);
  const { VAULT_MASTER_KEY: master, VAULT_WRAP_TOKEN: wrap, VAULT_UNWRAP_TOKEN: unwrap } = env;
  if (!master || !wrap || !unwrap || ![master, wrap, unwrap].every((value) => value.length === 64 && secretPattern.test(value)) ||
      new Set([master, wrap, unwrap]).size !== 3) return fail(503);
  const authorization = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("authorization") ?? "");
  const wrapping = path === "/v1/wrap";
  if (!authorization || !equal(text.encode(authorization[1]), text.encode(wrapping ? wrap : unwrap))) return fail(401);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return fail(415);

  let aad: Uint8Array<ArrayBuffer>;
  let wrapped: Uint8Array<ArrayBuffer> | undefined;
  try {
    const value = await payload(request);
    if (!value || typeof value !== "object") return fail(400);
    const parts = value as Record<string, unknown>;
    // The service never accepts a provider key or encrypted provider payload.
    if (Object.keys(parts).length !== (wrapping ? 1 : 2) || !("scope" in parts)) return fail(400);
    aad = metadata(parts.scope);
    if (!wrapping) {
      if (typeof parts.wrapped_key !== "string" || !/^[A-Za-z0-9_-]{80}$/.test(parts.wrapped_key)) return fail(400);
      wrapped = unpack(parts.wrapped_key);
    }
  } catch {
    return fail(400);
  }

  const keyBytes = hex(master);
  let dataKey: Uint8Array<ArrayBuffer> | undefined;
  try {
    const masterKey = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, [wrapping ? "encrypt" : "decrypt"]);
    if (wrapping) {
      dataKey = crypto.getRandomValues(new Uint8Array(32));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, masterKey, dataKey));
      const packed = new Uint8Array(iv.length + encrypted.length);
      packed.set(iv);
      packed.set(encrypted, iv.length);
      return json({ wrapped_key: pack(packed), data_key: pack(dataKey) });
    }
    const cipher = wrapped!;
    dataKey = new Uint8Array(await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: cipher.subarray(0, 12), additionalData: aad }, masterKey, cipher.subarray(12),
    ));
    if (dataKey.length !== 32) return fail(400);
    return json({ data_key: pack(dataKey) });
  } catch {
    return fail(400);
  } finally {
    keyBytes.fill(0);
    dataKey?.fill(0);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    try {
      return await handle(request, env);
    } catch {
      return fail(503);
    }
  },
};
