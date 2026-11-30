import Anthropic from "@anthropic-ai/sdk";
import { OAUTH_API_BETA_HEADER } from "@anthropic-ai/sdk/lib/credentials/types";
import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import type { ChatParameters } from "./openai-schemas.js";
import type { ChatProtocol, ProviderAdapter, TextBinding, TextEvent, TextFailure } from "./contracts.js";
import { anthropicWorkloads, claudeOrigin, type ResolveWorkload } from "./anthropic-auth.js";
import { responsesFromChat } from "./responses-bridge.js";

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content) && content.every((part) => part.type === "text" && typeof part.text === "string")) {
    return content.map((part) => part.text).join("");
  }
  throw new Error("Unsupported content");
}

const nonNative = new Set(["presence_penalty", "frequency_penalty", "seed", "verbosity", "metadata"]);
function parameters(body: ChatParameters): Omit<Anthropic.MessageCreateParamsNonStreaming, "stream"> {
  if (Object.keys(body).some((key) => nonNative.has(key) && (body as unknown as Record<string, unknown>)[key] != null) ||
      body.stream_options?.include_obfuscation || body.temperature != null && body.temperature > 1 ||
      (body.reasoning_effort != null && body.reasoning_effort !== "none") ||
      (body.response_format && body.response_format.type !== "text")) throw new Error("Unsupported option");
  const system: Anthropic.TextBlockParam[] = [];
  const messages: Anthropic.MessageParam[] = [];
  for (const message of body.messages) {
    if (("name" in message && message.name !== undefined) || ("refusal" in message && message.refusal != null)) throw new Error("Unsupported role metadata");
    const value = text(message.content);
    if (message.role === "system" || message.role === "developer") {
      if (messages.length) throw new Error("System instructions must precede the conversation");
      if (value) system.push({ type: "text", text: value });
    } else if (message.role === "tool") {
      const block: Anthropic.ToolResultBlockParam = { type: "tool_result", tool_use_id: message.tool_call_id, content: value };
      const prior = messages.at(-1);
      if (prior?.role === "user" && Array.isArray(prior.content) && prior.content.every((part) => part.type === "tool_result")) {
        prior.content.push(block);
      } else messages.push({ role: "user", content: [block] });
    } else if (message.role === "assistant") {
      const blocks: Anthropic.ContentBlockParam[] = value ? [{ type: "text", text: value }] : [];
      for (const tool of message.tool_calls ?? []) {
        if (tool.type !== "function") throw new Error("Unsupported tool");
        const input: unknown = JSON.parse(tool.function.arguments);
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Tool arguments must be an object");
        blocks.push({ type: "tool_use", id: tool.id, name: tool.function.name, input });
      }
      if (!blocks.length) throw new Error("Empty assistant message");
      messages.push({ role: "assistant", content: blocks });
    } else if (message.role === "user" && value) {
      messages.push({ role: "user", content: value });
    } else throw new Error("Unsupported message");
  }
  if (!messages.length) throw new Error("Missing conversation");
  const tools: Anthropic.Tool[] = body.tools?.map((tool) => {
    if (tool.type !== "function" || tool.function.strict === true) throw new Error("Unsupported tool");
    const definition = tool.function.parameters ?? {};
    if (definition.type !== undefined && definition.type !== "object") throw new Error("Tool schema must be an object");
    return { name: tool.function.name, description: tool.function.description, input_schema: { ...definition, type: "object" } };
  }) ?? [];
  const preference = body.tool_choice;
  const parallel = body.parallel_tool_calls == null ? {} : { disable_parallel_tool_use: !body.parallel_tool_calls };
  const tool_choice: Anthropic.ToolChoice | undefined = !tools.length
    ? undefined : preference === "none" ? { type: "none" }
    : preference === "required" ? { type: "any", ...parallel }
    : preference && typeof preference === "object" && preference.type === "function" ? { type: "tool", name: preference.function.name, ...parallel }
    : { type: "auto", ...parallel };
  if (preference != null && typeof preference === "object" && preference.type !== "function" ||
      !tools.length && (preference === "required" || typeof preference === "object" && preference !== null)) throw new Error("Missing tools");
  return {
    model: body.model, max_tokens: body.max_completion_tokens!, messages,
    ...(system.length ? { system } : {}), ...(tools.length ? { tools, tool_choice } : {}),
    ...(body.temperature == null ? {} : { temperature: body.temperature }),
    ...(body.top_p == null ? {} : { top_p: body.top_p }),
    ...(body.stop == null ? {} : { stop_sequences: Array.isArray(body.stop) ? body.stop : [body.stop] }),
  };
}

function meter(raw: Partial<Anthropic.Usage>) {
  const reads = raw.cache_read_input_tokens ?? 0;
  const writes = raw.cache_creation_input_tokens ?? 0;
  const input = raw.input_tokens;
  const output = raw.output_tokens;
  if (![reads, writes, input, output].every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)) {
    return { data: undefined, usage: null, confirmedMicrousd: undefined };
  }
  const prompt = input! + reads + writes;
  const data = { prompt_tokens: prompt, completion_tokens: output!, total_tokens: prompt + output!,
    prompt_tokens_details: { cached_tokens: reads, cache_write_tokens: writes } };
  const usage = readUsage(data);
  if (usage && writes) usage.cache_write_input_tokens = writes;
  // This binding never requests cache writes. Hold the reservation if the upstream still reports them.
  return { data, usage, ...(writes ? { confirmedMicrousd: null } : {}) };
}

function finish(reason: Anthropic.StopReason | null): OpenAI.ChatCompletion.Choice["finish_reason"] {
  switch (reason) {
    case "end_turn": case "stop_sequence": return "stop";
    case "tool_use": return "tool_calls";
    case "max_tokens": case "model_context_window_exceeded": return "length";
    case "refusal": return "content_filter";
    default: throw new Error("Unexpected upstream stop reason");
  }
}

async function* streamEvents(events: AsyncIterable<Anthropic.MessageStreamEvent>): AsyncIterable<TextEvent<OpenAI.ChatCompletionChunk>> {
  let message: Anthropic.Message | undefined;
  let usage: Partial<Anthropic.Usage> = {};
  let stop: Anthropic.StopReason | null = null;
  const created = Math.floor(Date.now() / 1000);
  const tools = new Map<number, { index: number; hasArguments: boolean }>();
  const frame = (choices: OpenAI.ChatCompletionChunk.Choice[], metered?: ReturnType<typeof meter>) => ({
    reportedModel: message!.model, usage: metered?.usage ?? null, confirmedMicrousd: metered?.confirmedMicrousd,
    data: { id: message!.id, model: message!.model, object: "chat.completion.chunk" as const, created, choices,
      ...(metered?.data ? { usage: metered.data } : {}) },
  });
  const delta = (value: OpenAI.ChatCompletionChunk.Choice.Delta) => frame([{ index: 0, delta: value, finish_reason: null }]);
  for await (const event of events) {
    if (event.type === "message_start") {
      message = event.message;
      usage = { ...message.usage };
      yield delta({ role: "assistant" });
    } else if (!message) throw new Error("Missing message start");
    else if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "text" && block.text) yield delta({ content: block.text });
      if (block.type === "tool_use") {
        const index = tools.size;
        const args = Object.keys(block.input as object).length ? JSON.stringify(block.input) : "";
        tools.set(event.index, { index, hasArguments: Boolean(args) });
        yield delta({ tool_calls: [{ index, id: block.id, type: "function",
          function: { name: block.name, arguments: args } }] });
      }
    } else if (event.type === "content_block_delta") {
      if (event.delta.type === "text_delta") yield delta({ content: event.delta.text });
      if (event.delta.type === "input_json_delta") {
        const tool = tools.get(event.index);
        if (!tool) throw new Error("Missing tool start");
        tool.hasArguments ||= Boolean(event.delta.partial_json);
        yield delta({ tool_calls: [{ index: tool.index, function: { arguments: event.delta.partial_json } }] });
      }
    } else if (event.type === "content_block_stop") {
      const tool = tools.get(event.index);
      if (tool && !tool.hasArguments) yield delta({ tool_calls: [{ index: tool.index, function: { arguments: "{}" } }] });
    } else if (event.type === "message_delta") {
      stop = event.delta.stop_reason ?? stop;
      for (const key of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const) {
        if (event.usage[key] != null) usage[key] = event.usage[key];
      }
    } else if (event.type === "message_stop") {
      yield frame([{ index: 0, delta: {}, finish_reason: finish(stop) }]);
      yield frame([], meter(usage));
      return;
    }
  }
}

function failure(error: unknown, signal: AbortSignal): TextFailure {
  const upstreamId = error instanceof Anthropic.APIError ? error.headers?.get("request-id") : undefined;
  if (signal.aborted || error instanceof Anthropic.APIConnectionTimeoutError) {
    return { upstreamId, status: 504, code: "upstream_timeout", message: "The provider did not complete the request in time." };
  }
  if (error instanceof Anthropic.APIError && error.status === 429) {
    return { upstreamId, status: 429, code: "provider_rate_limit", message: "The provider rate limit was reached." };
  }
  if (error instanceof Anthropic.APIError && [400, 413, 422].includes(error.status ?? 0)) {
    return { upstreamId, status: 400, code: "provider_rejected_input", message: "The provider rejected the input." };
  }
  return { upstreamId, status: 502, code: "provider_unavailable", message: "The provider could not complete the request." };
}

export function anthropicProvider(request?: typeof fetch, resolveWorkload: ResolveWorkload = anthropicWorkloads()): ProviderAdapter {
  const chat: TextBinding<ChatProtocol, ChatParameters> = {
    streaming: true, tools: true,
    supports(body) {
      try { parameters(body); return true; } catch { return false; }
    },
    async connect(credential, route, signal) {
      if (route.payer !== "company") throw new ConnectionUnavailable();
      const oauth = route.authMode === "workload-identity";
      if (!oauth && !/^sk-ant-api[!-~]+$/.test(credential)) throw new ConnectionUnavailable();
      const client = new Anthropic({
        baseURL: claudeOrigin, apiKey: oauth ? null : credential,
        authToken: oauth ? await resolveWorkload(credential, route.projectId, signal) : null,
        defaultHeaders: oauth ? { "anthropic-beta": OAUTH_API_BETA_HEADER } : undefined,
        fetch: request, fetchOptions: { redirect: "error" }, maxRetries: 0, logLevel: "off",
      });
      return {
        async complete(body, signal) {
          const { data: message, response } = await client.messages.create(parameters(body), { signal }).withResponse();
          const { data: billed, ...metered } = meter(message.usage);
          const functionCalls = message.content.flatMap((block) => block.type === "tool_use" ? [{
            type: "function" as const, id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) },
          }] : []);
          const data: OpenAI.ChatCompletion = {
            id: message.id, model: message.model, created: Math.floor(Date.now() / 1000), object: "chat.completion",
            choices: [{ index: 0, finish_reason: finish(message.stop_reason), logprobs: null, message: {
              role: "assistant", content: message.content.filter((block) => block.type === "text").map((block) => block.text).join("") || null,
              refusal: null, ...(functionCalls.length ? { tool_calls: functionCalls } : {}),
            } }], ...(billed ? { usage: billed } : {}),
          };
          return { data, reportedModel: message.model, upstreamId: response.headers.get("request-id"), ...metered };
        },
        async stream(body, signal) {
          const { data, response } = await client.messages.create({ ...parameters(body), stream: true }, { signal }).withResponse();
          return { events: streamEvents(data), upstreamId: response.headers.get("request-id") };
        },
      };
    },
  };
  return { text: { failure, chat, responses: responsesFromChat(chat) } };
}
