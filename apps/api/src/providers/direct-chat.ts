import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import { validModelRouting } from "./catalog.js";
import type { ChatProtocol, ProviderAdapter, TextBinding } from "./contracts.js";
import type { ChatParameters } from "./openai-schemas.js";
import { compatibleClient, upstreamFailure } from "./openai.js";
import { responsesFromChat } from "./responses-bridge.js";

const endpoints = {
  deepseek: "https://api.deepseek.com",
  groq: "https://api.groq.com/openai/v1",
  cerebras: "https://api.cerebras.ai/v1",
} as const;
type Provider = keyof typeof endpoints;
type WireUsage = OpenAI.CompletionUsage & { prompt_cache_hit_tokens?: number };
type WireMetadata = { x_groq?: { id?: string; usage?: WireUsage }; usage?: WireUsage | null };

function input(provider: Provider, body: ChatParameters) {
  const deepseek = provider === "deepseek";
  const cerebras = provider === "cerebras";
  if (!validModelRouting(provider, body.model) || body.metadata != null || body.verbosity != null ||
      (body.reasoning_effort != null && body.reasoning_effort !== "none") || body.stream_options?.include_obfuscation ||
      body.frequency_penalty != null || body.presence_penalty != null ||
      (deepseek && (body.seed != null || body.parallel_tool_calls != null ||
        (body.model === "deepseek-flash" && body.top_p != null))) ||
      (body.response_format != null && body.response_format.type !== "text")) {
    throw new Error("Unsupported direct chat option");
  }
  const messages = body.messages.map((message) => {
    if (("name" in message && message.name != null) || ("refusal" in message && message.refusal != null)) {
      throw new Error("Unsupported message metadata");
    }
    const { role, content } = message;
    const text = Array.isArray(content) ? content.map((part) => {
      if (part.type !== "text") throw new Error("Unsupported message content");
      return part.text;
    }).join("") : content;
    if (role === "assistant") return { role, content: text ?? null, tool_calls: message.tool_calls };
    if (role === "tool") return { role, content: text!, tool_call_id: message.tool_call_id };
    if (role === "user" || role === "system" || role === "developer") {
      return { role: role === "developer" ? "system" as const : role, content: text! };
    }
    throw new Error("Unsupported message role");
  });
  const tools = body.tools?.map((tool) => {
    if (tool.type !== "function" || tool.function.strict === true) throw new Error("Unsupported tool");
    const { strict: _strict, ...definition } = tool.function;
    return { type: "function" as const, function: definition };
  });
  return {
    model: body.model, messages, tools, tool_choice: tools?.length || body.tool_choice !== "auto" ? body.tool_choice : undefined,
    temperature: body.temperature, top_p: body.top_p, stop: body.stop,
    ...(deepseek
      ? { max_tokens: body.max_completion_tokens, thinking: { type: "disabled" } }
      : { max_completion_tokens: body.max_completion_tokens, seed: body.seed,
        parallel_tool_calls: body.parallel_tool_calls, ...(cerebras ? { reasoning_effort: "none" as const } : {}) }),
  };
}

function normalize<T extends { usage?: OpenAI.CompletionUsage | null; choices: { finish_reason: string | null }[] }>(frame: T) {
  const { x_groq, usage: raw, ...rest } = frame as T & WireMetadata;
  for (const choice of frame.choices) {
    if (choice.finish_reason != null && !["stop", "length", "tool_calls", "content_filter"].includes(choice.finish_reason)) {
      throw new Error("Provider reported an unsuccessful finish");
    }
  }
  const wire = raw ?? x_groq?.usage;
  const usage = wire ? {
    ...wire,
    prompt_tokens_details: { ...wire.prompt_tokens_details,
      cached_tokens: wire.prompt_tokens_details?.cached_tokens ?? wire.prompt_cache_hit_tokens },
  } : raw;
  return { data: { ...rest, usage } as T, usage: readUsage(usage), upstreamId: x_groq?.id };
}

export function directChatProvider(provider: Provider, request?: typeof fetch): ProviderAdapter {
  const chat: TextBinding<ChatProtocol, ChatParameters> = {
    streaming: true, tools: true,
    supports(body) { try { input(provider, body); return true; } catch { return false; } },
    connect(key, route) {
      if (route.payer !== "company" || route.authMode !== "api-key") throw new ConnectionUnavailable();
      const client = compatibleClient(key, endpoints[provider], request);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.chat.completions
            .create({ ...input(provider, body), stream: false }, { signal }).withResponse();
          const result = normalize(data);
          return { ...result, upstreamId: request_id ?? result.upstreamId ?? data.id, reportedModel: data.model };
        },
        async stream(body, signal) {
          // Cerebras includes usage in its terminal frame without a stream_options field.
          const streamOptions = provider === "cerebras" ? undefined : { include_usage: true };
          const { data, request_id } = await client.chat.completions
            .create({ ...input(provider, body), stream: true, stream_options: streamOptions }, { signal }).withResponse();
          return { upstreamId: request_id, events: (async function* () {
            for await (const frame of data) yield { ...normalize(frame), reportedModel: frame.model };
          })() };
        },
      };
    },
  };
  return { text: { failure: upstreamFailure, chat, responses: responsesFromChat(chat) } };
}
