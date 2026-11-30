import { decryptCredential, encryptCredential } from "./secrets.js";
import type { ProviderId } from "./providers/catalog.js";
export type { ProviderId } from "./providers/catalog.js";

export interface CredentialScope {
  workspaceId: string;
  projectId: string;
  connectionId: string;
  provider: ProviderId;
}

export interface ByokReader {
  open(ciphertext: string, scope: CredentialScope): Promise<string>;
}

export interface ByokWriter {
  seal(plaintext: string, scope: CredentialScope): Promise<string>;
}

const prefix = "cfw:v1:";
const tokenPattern = /^[a-f0-9]{64}$/;
const providerKeyPattern = /^[!-~]{16,512}$/;
const wrappedPattern = /^[A-Za-z0-9_-]{80}$/;
const envelope = /^cfw:v1:([A-Za-z0-9_-]{80})\.([A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22,683})$/;

export function isWorkerCiphertext(value: string) {
  return envelope.test(value);
}

function context(scope: CredentialScope) {
  return JSON.stringify(["the-connector/byok-credential/v1", scope.workspaceId, scope.projectId, scope.connectionId, scope.provider]);
}

function vaultClient(env: NodeJS.ProcessEnv, action: "wrap" | "unwrap", request: typeof fetch) {
  const endpoint = env.BYOK_VAULT_URL?.trim();
  const token = (action === "wrap" ? env.BYOK_VAULT_WRAP_TOKEN : env.BYOK_VAULT_UNWRAP_TOKEN)?.trim();
  if (!endpoint || !token) return undefined;
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !/^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.workers\.dev$/.test(url.hostname)) {
    throw new Error("BYOK_VAULT_URL must be an HTTPS workers.dev origin");
  }
  if (!tokenPattern.test(token)) throw new Error(`BYOK Vault ${action} token must be 32 lowercase hex-encoded bytes`);
  const route = new URL(`/v1/${action}`, url);
  return async (body: { scope: CredentialScope; wrapped_key?: string }) => {
    const response = await request(route, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("BYOK Vault request rejected");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Invalid BYOK Vault response");
    const bytes = Buffer.alloc(1024);
    let length = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (next.value.length + length > bytes.length) throw new Error("Invalid BYOK Vault response");
        bytes.set(next.value, length);
        length += next.value.length;
      }
      return JSON.parse(bytes.subarray(0, length).toString("utf8")) as Record<string, unknown>;
    } finally {
      bytes.fill(0);
      await reader.cancel().catch(() => {});
    }
  };
}

function dataKey(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("Invalid BYOK data key");
  return Buffer.from(value, "base64url");
}

export function workerVaultWriter(env: NodeJS.ProcessEnv, request: typeof fetch = fetch): ByokWriter | undefined {
  const wrap = vaultClient(env, "wrap", request);
  if (!wrap) return undefined;
  return {
    async seal(plaintext, scope) {
      if (!providerKeyPattern.test(plaintext)) throw new Error("Invalid provider key");
      const result = await wrap({ scope });
      if (typeof result.wrapped_key !== "string" || !wrappedPattern.test(result.wrapped_key)) throw new Error("Invalid wrapped BYOK key");
      const key = dataKey(result.data_key);
      try {
        return `${prefix}${result.wrapped_key}.${encryptCredential(key, context(scope), plaintext)}`;
      } finally {
        key.fill(0);
      }
    },
  };
}

export function workerVaultReader(env: NodeJS.ProcessEnv, request: typeof fetch = fetch): ByokReader | undefined {
  const unwrap = vaultClient(env, "unwrap", request);
  if (!unwrap) return undefined;
  return {
    async open(ciphertext, scope) {
      const parts = envelope.exec(ciphertext);
      if (!parts) throw new Error("Invalid BYOK ciphertext");
      const [, wrapped, encrypted] = parts;
      const result = await unwrap({ scope, wrapped_key: wrapped });
      const key = dataKey(result.data_key);
      try {
        const plaintext = decryptCredential(key, context(scope), encrypted);
        if (!providerKeyPattern.test(plaintext)) throw new Error("Invalid provider key");
        return plaintext;
      } finally {
        key.fill(0);
      }
    },
  };
}

export class ConnectionUnavailable extends Error {}
export class ByokQuotaExceeded extends Error {}

export async function resolveCredential(
  reader: ByokReader | undefined,
  scope: CredentialScope,
  payer: "company" | "byok",
  credential: string | null,
  openCompany: (ciphertext: string) => string,
) {
  if (!credential || (payer === "byok" && !reader)) throw new ConnectionUnavailable();
  try {
    return payer === "byok" ? await reader!.open(credential, scope) : openCompany(credential);
  } catch {
    throw new ConnectionUnavailable();
  }
}
