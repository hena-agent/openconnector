import type { ProviderId } from "./catalog.js";

const lookups: Partial<Record<ProviderId, { url: string; keyHeader?: string; version?: string; scoped?: boolean }>> = {
  openai: { url: "https://api.openai.com/v1/models" },
  anthropic: { url: "https://api.anthropic.com/v1/models?limit=1", keyHeader: "x-api-key", version: "2023-06-01" },
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", keyHeader: "x-goog-api-key" },
  openrouter: { url: "https://openrouter.ai/api/v1/key" },
  typesafe: { url: "https://api.typesafe.ai/v1/models" },
  mistral: { url: "https://api.mistral.ai/v1/models" },
  deepseek: { url: "https://api.deepseek.com/models" },
  groq: { url: "https://api.groq.com/openai/v1/models" },
  cerebras: { url: "https://api.cerebras.ai/v1/models" },
  elevenlabs: { url: "https://api.elevenlabs.io/v2/voices?page_size=1&include_total_count=false", keyHeader: "xi-api-key", scoped: true },
};

export async function verifyProviderApiKey(provider: ProviderId, key: string, request: typeof fetch = fetch) {
  const lookup = lookups[provider];
  if (!lookup) return "unconfirmed";
  const headers = new Headers({ accept: "application/json" });
  if (lookup.keyHeader) headers.set(lookup.keyHeader, key);
  else headers.set("authorization", `Bearer ${key}`);
  if (lookup.version) headers.set("anthropic-version", lookup.version);
  try {
    const response = await request(lookup.url, { method: "GET", headers, redirect: "error",
      cache: "no-store", signal: AbortSignal.timeout(4000) });
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 && !lookup.scoped) return "rejected";
    if (response.ok && response.headers.get("content-type")?.includes("application/json")) return "verified";
  } catch {
    // Network failures provide no evidence about the credential.
  }
  return "unconfirmed";
}
