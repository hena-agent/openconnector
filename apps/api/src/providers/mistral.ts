import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import type { ChatProtocol, ProviderAdapter, TextBinding } from "./contracts.js";
import type { ChatParameters } from "./openai-schemas.js";
import { compatibleClient, upstreamFailure } from "./openai.js";
import { responsesFromChat } from "./responses-bridge.js";

function input(body: ChatParameters) {
  if (body.verbosity != null || body.metadata != null || body.reasoning_effort != null ||
      body.stream_options?.include_obfuscation || (body.response_format && body.response_format.type !== "text")) {
    throw new Error("Unsupported Mistral chat option");
  }
  const messages = body.messages.map((message) => {
    if ("name" in message && message.name !== undefined || "refusal" in message && message.refusal != null) {
      throw new Error("Unsupported message metadata");
    }
    const { role, content } = message;
    const text = Array.isArray(content) ? content.map((part) => {
      if (part.type !== "text") throw new Error("Unsupported message content");
      return part.text;
    }).join("") : content;
    if (role === "developer") return { role: "system" as const, content: text! };
    if (role === "assistant") return { role, content: text ?? null, tool_calls: message.tool_calls };
    if (role === "tool") return { role, content: text!, tool_call_id: message.tool_call_id };
    if (role === "user" || role === "system") return { role, content: text! };
    throw new Error("Unsupported Mistral role");
  });
  const tools = body.tools?.map((tool) => {
    if (tool.type !== "function" || tool.function.strict === true) throw new Error("Unsupported tool");
    const { strict: _strict, ...definition } = tool.function;
    return { type: "function" as const, function: definition };
  });
  return {
    model: body.model, messages, tools, tool_choice: body.tool_choice,
    max_tokens: body.max_completion_tokens, temperature: body.temperature, top_p: body.top_p, stop: body.stop,
    frequency_penalty: body.frequency_penalty, presence_penalty: body.presence_penalty, random_seed: body.seed,
    parallel_tool_calls: body.parallel_tool_calls,
  };
}

function textContent(content: unknown) {
  if (content == null || typeof content === "string") return content as string | null | undefined;
  if (!Array.isArray(content)) throw new Error("Invalid Mistral response content");
  let text = "";
  for (const part of content) {
    if (part?.type === "thinking") continue; // The gateway does not publish reasoning blocks.
    if (part?.type !== "text" || typeof part.text !== "string") throw new Error("Unsupported Mistral output part");
    text += part.text;
  }
  return text;
}

function args(value: unknown) {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : value as string;
}

function checkStop(reason: unknown) {
  if (reason != null && reason !== "stop" && reason !== "length" && reason !== "tool_calls" && reason !== "content_filter") {
    throw new Error("Mistral reported an unsuccessful finish");
  }
}

export function mistralProvider(request?: typeof fetch): ProviderAdapter {
  const chat: TextBinding<ChatProtocol, ChatParameters> = {
    streaming: true, tools: true,
    supports(body) { try { input(body); return true; } catch { return false; } },
    connect(key, route) {
      if (route.payer !== "company" || route.authMode !== "api-key") throw new ConnectionUnavailable();
      const client = compatibleClient(key, "https://api.mistral.ai/v1", request);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.chat.completions.create({ ...input(body), stream: false }, { signal }).withResponse();
          const choices = data.choices.map((choice) => {
            checkStop(choice.finish_reason);
            const tool_calls = choice.message.tool_calls?.map((tool) => {
              if (tool.type !== "function") throw new Error("Unexpected Mistral tool");
              return { ...tool, function: { ...tool.function, arguments: args(tool.function.arguments) } };
            });
            return { ...choice, message: { ...choice.message, content: textContent(choice.message.content) ?? null, tool_calls } };
          });
          return { data: { ...data, choices }, usage: readUsage(data.usage), reportedModel: data.model, upstreamId: request_id ?? data.id };
        },
        async stream(body, signal) {
          // Mistral sends usage as part of its final chunk without stream_options.
          const { data, request_id } = await client.chat.completions.create({ ...input(body), stream: true }, { signal }).withResponse();
          return { upstreamId: request_id, events: (async function* () {
            for await (const frame of data) {
              const chunk = (frame as typeof frame & { data?: typeof frame }).data ?? frame;
              const choices = chunk.choices.map((choice) => {
                checkStop(choice.finish_reason);
                const delta = choice.delta;
                return { ...choice, delta: { ...delta, content: textContent(delta.content),
                  tool_calls: delta.tool_calls?.map((tool) => ({ ...tool,
                    type: tool.id && tool.function?.name ? "function" as const : tool.type,
                    ...(tool.function ? { function: { ...tool.function, arguments: args(tool.function.arguments) } } : {}),
                  })),
                } };
              });
              yield { data: { ...chunk, choices }, usage: readUsage(chunk.usage), reportedModel: chunk.model };
            }
          })() };
        },
      };
    },
  };
  return { text: { failure: upstreamFailure, chat, responses: responsesFromChat(chat) } };
}
