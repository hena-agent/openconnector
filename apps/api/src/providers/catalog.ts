export const providerCatalog = {
  openai: { id: "openai", name: "OpenAI", capability: "chat", prefix: "chat", pricing: "https://openai.com/api/pricing/", byok: true, routingTarget: false },
  anthropic: { id: "anthropic", name: "Anthropic", capability: "chat", prefix: "chat", pricing: "https://platform.claude.com/docs/en/about-claude/pricing", byok: false, routingTarget: false, workloadIdentity: true },
  gemini: { id: "gemini", name: "Gemini", capability: "chat", prefix: "chat", pricing: "https://ai.google.dev/gemini-api/docs/pricing", byok: false, routingTarget: false },
  openrouter: { id: "openrouter", name: "OpenRouter", capability: "chat", prefix: "chat", pricing: "https://openrouter.ai/models", byok: false, routingTarget: true },
  "opencode-go": { id: "opencode-go", name: "OpenCode Go", capability: "chat", prefix: "chat", pricing: "https://opencode.ai/console/go#pricing", byok: false, routingTarget: false },
  opencode: { id: "opencode", name: "OpenCode Console", capability: "chat", prefix: "chat", pricing: "https://opencode.ai/docs/console/models#pricing", byok: false, routingTarget: false },
  mistral: { id: "mistral", name: "Mistral", capability: "chat", prefix: "chat", pricing: "https://mistral.ai/pricing", byok: false, routingTarget: false },
  deepseek: { id: "deepseek", name: "DeepSeek", capability: "chat", prefix: "chat", pricing: "https://api-docs.deepseek.com/quick_start/pricing", byok: false, routingTarget: false },
  groq: { id: "groq", name: "Groq", capability: "chat", prefix: "chat", pricing: "https://groq.com/pricing", byok: false, routingTarget: false },
  "google-vertex": { id: "google-vertex", name: "Google Vertex AI", capability: "chat", prefix: "chat", pricing: "https://cloud.google.com/vertex-ai/generative-ai/pricing", byok: false, routingTarget: false, workloadIdentity: true },
  cerebras: { id: "cerebras", name: "Cerebras", capability: "chat", prefix: "chat", pricing: "https://www.cerebras.ai/pricing", byok: false, routingTarget: false },
  "openai-chatgpt": { id: "openai-chatgpt", name: "OpenAI · ChatGPT OAuth", capability: "chat", prefix: "chat", pricing: "https://chatgpt.com/settings/usage", byok: false, routingTarget: false },
  seedream: { id: "seedream", name: "Seedream", capability: "image", prefix: "image", pricing: "https://docs.byteplus.com/en/docs/modelark/model-pricing", byok: true, routingTarget: false },
  elevenlabs: { id: "elevenlabs", name: "ElevenLabs", capability: "speech", prefix: "voice", pricing: "https://elevenlabs.io/pricing/api", byok: true, routingTarget: false },
  typesafe: { id: "typesafe", name: "TypeSafe", capability: "decision", prefix: "decision", pricing: "https://docs.typesafe.ai/models", byok: false, routingTarget: false },
} as const;

export type ProviderId = keyof typeof providerCatalog;
export type ChatProviderId = Extract<typeof providerCatalog[ProviderId], { capability: "chat" }>["id"];
export type Capability = typeof providerCatalog[ProviderId]["capability"];

export const decisionModels = {
  typesafe: { model: "jev-1.14.0", contextLimit: 65_536, pricing: providerCatalog.typesafe.pricing },
  openrouter: { model: "typesafe/jev-1.14", contextLimit: 262_144, pricing: "https://openrouter.ai/typesafe/jev-1.14" },
} as const;
export type DecisionProviderId = keyof typeof decisionModels;
export const jevInputRate = 42_000n; // USD micros per million input tokens

export function isDecisionProvider(provider: ProviderId): provider is DecisionProviderId {
  return Object.hasOwn(decisionModels, provider);
}

export function supportsCapability(provider: ProviderId, capability: Capability) {
  if (provider === "openai-chatgpt" && capability === "image") return true;
  return capability === "decision" ? isDecisionProvider(provider) : providerCatalog[provider].capability === capability;
}

export const chatgptImageModel = "gpt-image-2";

export function qualifiedTextModelId(provider: ProviderId, model: string) {
  const publicId = provider === "openai-chatgpt" ? "openai" : provider === "gemini" ? "google" : provider;
  return `${publicId}/${model}`;
}
export type AuthMode = "api-key" | "workload-identity" | "chatgpt-oauth";
export const workloadProfileName = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const geminiModelIds = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite"] as const;
export const directModelIds = {
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  groq: ["llama-3.1-8b-instant", "llama-3.3-70b-versatile"],
  cerebras: ["qwen-3.8-27b"],
  "google-vertex": geminiModelIds,
} as const;
export function validProviderApiKey(provider: ProviderId, value: string) {
  return provider !== "google-vertex" && provider !== "openai-chatgpt" && /^[!-~]{12,512}$/.test(value) &&
    (provider !== "anthropic" || value.startsWith("sk-ant-api"));
}
export function supportsWorkloadIdentity(provider: ProviderId) {
  return "workloadIdentity" in providerCatalog[provider];
}

export function validModelRouting(provider: ProviderId, model: string, target?: string | null) {
  const allowlist = supportedModelIds(provider);
  if (allowlist) return !target && allowlist.includes(model);
  if (providerCatalog[provider].routingTarget) {
    return model.length <= 200 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(model)
      && !model.startsWith("openrouter/") && !!target && /^[a-z0-9][a-z0-9-]{0,63}(\/[a-z0-9][a-z0-9-]{0,63}){0,2}$/.test(target);
  }
  return !target && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(model);
}

export function supportedModelIds(provider: ProviderId): readonly string[] | undefined {
  if (provider === "gemini") return geminiModelIds;
  if (provider === "deepseek" || provider === "groq" || provider === "cerebras" || provider === "google-vertex") {
    return directModelIds[provider];
  }
}

export function isProviderId(value: string): value is ProviderId {
  return Object.hasOwn(providerCatalog, value);
}
