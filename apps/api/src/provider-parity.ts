import { readFile } from "node:fs/promises";
import { directModelIds, geminiModelIds, providerCatalog } from "./providers/catalog.js";
import { defaultProviders } from "./providers/registry.js";

const source = "https://models.opencode.ai/experimental/v2.0/api.json?type=chat";
const [snapshot] = process.argv.slice(2);
const catalog: unknown = JSON.parse(snapshot ? await readFile(snapshot, "utf8") : await (async () => {
  const res = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OpenCode catalog HTTP ${res.status}`);
  return res.text();
})());

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
if (!record(catalog)) throw new Error("Unexpected OpenCode V2 catalog");

const localRuntimes = new Set(["ollama", "lmstudio", "vllm"]);
const runtimeProviders = new Map<string, { id: string; name: string; models: string[] }>();
for (const [id, raw] of Object.entries(catalog)) {
  if (!record(raw) || raw.id !== id || typeof raw.name !== "string" || !record(raw.models)) {
    throw new Error(`Unexpected OpenCode V2 provider: ${id}`);
  }
  if (id === "azure-cognitive-services" || id === "google-vertex-anthropic") continue;
  const models = Object.values(raw.models).flatMap((model) =>
    record(model) && model.type === "chat" && typeof model.id === "string" ? [model.id] : []);
  if (models.length) runtimeProviders.set(id, { id, name: raw.name, models: [...new Set(models)].sort() });
}
if (!runtimeProviders.size) throw new Error("OpenCode V2 catalog contains no chat providers");
const catalogCount = runtimeProviders.size;
for (const id of localRuntimes) {
  if (!runtimeProviders.has(id)) runtimeProviders.set(id, { id, name: id, models: [] });
}
const connectorIds = new Map<string, string>(Object.values(providerCatalog)
  .filter((entry) => entry.capability === "chat")
  .map(({ id }) => [id === "gemini" ? "google" : id, id]));
const configuredModelIds = new Map<string, readonly string[]>([
  ["google", geminiModelIds], ...Object.entries(directModelIds),
]);
const providers = [...runtimeProviders.values()].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, name, models }) => {
  const connectorId = connectorIds.get(id);
  const text = connectorId ? defaultProviders.get(connectorId)?.text : undefined;
  const allowlist = configuredModelIds.get(id);
  const status = text?.chat && text.responses ? "adapter-present"
    : localRuntimes.has(id) ? "runtime-discovery-not-implemented"
    : id === "github-copilot" ? "official-gateway-auth-not-implemented"
    : "adapter-not-implemented";
  return { id, name, connectorId: connectorId ?? null, status, catalogModels: models,
    explicitModelAllowlist: allowlist ?? null,
    catalogModelsOutsideAllowlist: allowlist ? models.filter((model) => !allowlist.includes(model)) : null };
});
console.log(JSON.stringify({
  source: snapshot ? "input snapshot" : source,
  catalogProviders: catalogCount,
  trackedProviders: providers.length,
  withBothGatewayEndpoints: providers.filter((provider) => provider.status === "adapter-present").length,
  providers,
}, null, 2));
