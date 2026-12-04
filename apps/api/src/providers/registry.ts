import type { ProviderRegistry } from "./contracts.js";
import { anthropicProvider } from "./anthropic.js";
import { anthropicWorkloads } from "./anthropic-auth.js";
import { geminiProvider } from "./gemini.js";
import { generateElevenLabsSpeech } from "./elevenlabs.js";
import { openaiProvider } from "./openai.js";
import { openRouterProvider } from "./openrouter.js";
import { openCodeProvider } from "./opencode.js";
import { mistralProvider } from "./mistral.js";
import { directChatProvider } from "./direct-chat.js";
import { generateSeedreamImage } from "./seedream.js";
import { vertexWorkloads } from "./vertex-auth.js";
import { chatgptProvider } from "./chatgpt.js";
import { decisionProvider } from "./decisions.js";

export function builtinProviders(createOpenAIClient?: Parameters<typeof openaiProvider>[0], anthropicConfig?: string, vertexConfig?: string,
  chatgpt?: Parameters<typeof chatgptProvider>): ProviderRegistry {
  return new Map([
    ["openai", openaiProvider(createOpenAIClient)],
    ["anthropic", anthropicProvider(undefined, anthropicWorkloads(anthropicConfig))],
    ["gemini", geminiProvider()],
    ["openrouter", openRouterProvider()],
    ["opencode-go", openCodeProvider("go")],
    ["opencode", openCodeProvider("balance")],
    ["mistral", mistralProvider()],
    ["deepseek", directChatProvider("deepseek")],
    ["groq", directChatProvider("groq")],
    ["google-vertex", geminiProvider(undefined, vertexWorkloads(vertexConfig))],
    ["cerebras", directChatProvider("cerebras")],
    ["openai-chatgpt", chatgptProvider(...chatgpt ?? [])],
    ["seedream", { image: generateSeedreamImage }],
    ["elevenlabs", { speech: generateElevenLabsSpeech }],
    ["typesafe", { decision: decisionProvider("typesafe") }],
  ]);
}

export const defaultProviders = builtinProviders();
