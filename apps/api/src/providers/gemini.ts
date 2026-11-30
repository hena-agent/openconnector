import { randomUUID } from "node:crypto";
import { Stream } from "openai/core/streaming";
import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import type { ChatParameters } from "./openai-schemas.js";
import { maxToolCallIdLength } from "./openai-schemas.js";
import type { ChatProtocol, ProviderAdapter, TextBinding, TextEvent, TextFailure } from "./contracts.js";
import { geminiModelIds } from "./catalog.js";
import { responsesFromChat } from "./responses-bridge.js";
import type { ResolveVertex } from "./vertex-auth.js";

type NativeCall = { name: string; id?: string; args?: Record<string, unknown> };
type NativePart = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: NativeCall;
  functionResponse?: { name: string; id?: string; response: { output: string } } };
type Turn = { role: "user" | "model"; parts: NativePart[] };
type Usage = { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number;
  thoughtsTokenCount?: number; totalTokenCount?: number; toolUsePromptTokenCount?: number };
type Payload = {
  responseId?: string; modelVersion?: string; usageMetadata?: Usage; promptFeedback?: { blockReason?: string };
  candidates?: { content?: { parts?: NativePart[] }; finishReason?: string }[];
  error?: unknown;
};

const models = new Set<string>(geminiModelIds);
const canThink = (model: string) => model === "gemini-3.5-flash-lite";
// Google's generateContent limit is described in terms of candidates. On this model
// reserve separately for up to the full published output limit in thought tokens.
const thoughtCeiling = 65_536;
const mapped = new Set(["model", "messages", "max_completion_tokens", "stream", "stream_options",
  "temperature", "top_p", "stop", "seed", "n", "service_tier", "store", "reasoning_effort", "response_format",
  "tools", "tool_choice", "parallel_tool_calls"]);

type Continuation = { id?: string; signature?: string };
const opaquePrefix = "call_gm_";
const encoded = /^[A-Za-z0-9_-]+$/;
const signaturePattern = /^[A-Za-z0-9+/=_-]+$/;
function continuation(value: string): Continuation {
  if (!value.startsWith(opaquePrefix)) return {};
  const match = /^call_gm_[a-f0-9]{32}\.([A-Za-z0-9_-]+)$/.exec(value);
  if (!match || value.length > maxToolCallIdLength) throw new Error("Invalid Gemini tool ID");
  const data: Continuation = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      data.id !== undefined && (typeof data.id !== "string" || data.id.length > 512) ||
      data.signature !== undefined && (typeof data.signature !== "string" || !signaturePattern.test(data.signature))) {
    throw new Error("Invalid Gemini tool continuation");
  }
  return data;
}

function toToolCall(part: NativePart): OpenAI.ChatCompletionMessageFunctionToolCall {
  const upstream = part.functionCall!;
  const { id, name, args } = upstream;
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name) ||
      id !== undefined && (typeof id !== "string" || id.length > 512) ||
      part.thoughtSignature !== undefined && (typeof part.thoughtSignature !== "string" || !signaturePattern.test(part.thoughtSignature)) ||
      args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) throw new Error("Invalid Gemini tool call");
  const payload = Buffer.from(JSON.stringify({ id, signature: part.thoughtSignature })).toString("base64url");
  const callId = `${opaquePrefix}${randomUUID().replaceAll("-", "")}.${payload}`;
  if (!encoded.test(payload) || callId.length > maxToolCallIdLength) throw new Error("Gemini tool continuation too large");
  return { type: "function", id: callId, function: { name, arguments: JSON.stringify(args ?? {}) } };
}

function textParts(content: unknown): { text: string }[] {
  if (content == null) return [];
  const parts = typeof content === "string" ? [{ text: content }] : Array.isArray(content) ? content.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") throw new Error("Unsupported content");
    return { text: part.text };
  }) : undefined;
  if (!parts) throw new Error("Unsupported content");
  return parts.filter((part) => part.text.length > 0);
}

function functionOptions(body: ChatParameters) {
  const functionDeclarations = body.tools?.map((tool) => {
    if (tool.type !== "function" || tool.function.strict === true) throw new Error("Unsupported Gemini tool");
    const { name, description, parameters } = tool.function;
    if (parameters?.type !== undefined && parameters.type !== "object") throw new Error("Tool schema must be an object");
    return { name, description, ...(parameters ? { parametersJsonSchema: { ...parameters, type: "object" } } : {}) };
  }) ?? [];
  const choice = body.tool_choice;
  if ((choice === "required" || choice && typeof choice === "object") && !functionDeclarations.length) throw new Error("Missing tools");
  if (!functionDeclarations.length) return {};
  if (body.parallel_tool_calls === false && choice !== "none") throw new Error("Gemini does not expose a single-call constraint");
  if (choice && typeof choice === "object" && (choice.type !== "function" ||
      !functionDeclarations.some((tool) => tool.name === choice.function.name))) throw new Error("Unknown tool choice");
  const mode = choice === "none" ? "NONE" : choice === "required" || typeof choice === "object" && choice !== null ? "ANY" : "AUTO";
  return { tools: [{ functionDeclarations }], toolConfig: { functionCallingConfig: {
    mode, ...(choice && typeof choice === "object" && choice.type === "function" ? { allowedFunctionNames: [choice.function.name] } : {}),
  } } };
}

function input(body: ChatParameters) {
  if (!models.has(body.model) || Object.entries(body).some(([key, value]) => !mapped.has(key) && value != null) ||
      body.stream_options?.include_obfuscation || (body.reasoning_effort != null && (body.reasoning_effort !== "none" || canThink(body.model))) ||
      (body.response_format && body.response_format.type !== "text")) throw new Error("Unsupported Gemini option");
  const instructions: { text: string }[] = [];
  const contents: Turn[] = [];
  const calls = new Map<string, { name: string; nativeId?: string }>();
  const seen = new Set<string>();
  function append(role: Turn["role"], parts: NativePart[]) {
    if (!parts.length) throw new Error("Missing content");
    const previous = contents.at(-1);
    if (previous?.role === role) previous.parts.push(...parts);
    else contents.push({ role, parts });
  }
  for (const message of body.messages) {
    if (("name" in message && message.name !== undefined) ||
        ("refusal" in message && message.refusal != null)) throw new Error("Unsupported Gemini message");
    const parts: NativePart[] = textParts(message.content);
    if (message.role === "system" || message.role === "developer") {
      if (contents.length) throw new Error("Instructions must precede the conversation");
      instructions.push(...textParts(message.content));
    } else if (message.role === "assistant") {
      if (calls.size && contents.at(-1)?.role !== "model") throw new Error("Missing tool results");
      for (const call of message.tool_calls ?? []) {
        if (call.type !== "function" || seen.has(call.id)) throw new Error("Invalid tool call");
        const { id, signature } = continuation(call.id);
        const args: unknown = JSON.parse(call.function.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object");
        seen.add(call.id);
        calls.set(call.id, { name: call.function.name, nativeId: id });
        parts.push({ functionCall: { name: call.function.name, args: args as Record<string, unknown>, ...(id ? { id } : {}) },
          ...(signature ? { thoughtSignature: signature } : {}) });
      }
      append("model", parts);
    } else if (message.role === "tool") {
      const call = calls.get(message.tool_call_id);
      if (!call) throw new Error("Unmatched tool result");
      calls.delete(message.tool_call_id);
      append("user", [{ functionResponse: { name: call.name, ...(call.nativeId ? { id: call.nativeId } : {}),
        response: { output: parts.map((part) => part.text).join("") } } }]);
    } else if (message.role === "user") {
      if (calls.size) throw new Error("Missing tool results");
      append("user", parts);
    } else throw new Error("Unsupported role");
  }
  if (contents[0]?.role !== "user" || calls.size) throw new Error("Missing conversation");
  return {
    contents, ...(instructions.length ? { systemInstruction: { parts: instructions } } : {}),
    ...functionOptions(body),
    generationConfig: {
      maxOutputTokens: body.max_completion_tokens, candidateCount: 1,
      thinkingConfig: canThink(body.model) ? { thinkingLevel: "MINIMAL" } : { thinkingBudget: 0 },
      ...(body.temperature == null ? {} : { temperature: body.temperature }),
      ...(body.top_p == null ? {} : { topP: body.top_p }),
      ...(body.seed == null ? {} : { seed: body.seed }),
      ...(body.stop == null ? {} : { stopSequences: Array.isArray(body.stop) ? body.stop : [body.stop] }),
    },
  };
}

function metering(raw: Usage | undefined, model: string) {
  if (!raw) return { billed: undefined, usage: null, confirmedMicrousd: undefined };
  const prompt = raw.promptTokenCount;
  const thoughts = raw.thoughtsTokenCount ?? 0;
  const tool = raw.toolUsePromptTokenCount ?? 0;
  const count = raw.candidatesTokenCount ?? (raw.totalTokenCount === prompt! + thoughts + tool ? 0 : undefined);
  const output = typeof count === "number" ? count + thoughts : undefined;
  const billed = {
    prompt_tokens: typeof prompt === "number" ? prompt + tool : undefined, completion_tokens: output, total_tokens: raw.totalTokenCount,
    prompt_tokens_details: { cached_tokens: raw.cachedContentTokenCount },
    completion_tokens_details: { reasoning_tokens: raw.thoughtsTokenCount },
  };
  const usage = readUsage(billed);
  const valid = usage && raw.totalTokenCount === usage.input_tokens + usage.output_tokens;
  return {
    billed: valid ? { ...billed, prompt_tokens: usage.input_tokens, completion_tokens: usage.output_tokens, total_tokens: raw.totalTokenCount! } : undefined,
    usage: valid ? usage : null, confirmedMicrousd: tool || thoughts && (!canThink(model) || thoughts > thoughtCeiling) ? null : undefined,
  };
}

const filtered = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY"]);
function completion(payload: Payload) {
  if (payload.error) throw new Error("Gemini stream error");
  const candidate = payload.candidates?.[0];
  const reason = candidate?.finishReason;
  let finish: OpenAI.ChatCompletion.Choice["finish_reason"] | null = null;
  if (reason === "STOP") finish = "stop";
  else if (reason === "MAX_TOKENS") finish = "length";
  else if (payload.promptFeedback?.blockReason || reason && filtered.has(reason)) finish = "content_filter";
  else if (reason && reason !== "FINISH_REASON_UNSPECIFIED") throw new Error("Unsupported Gemini finish reason");
  return { finish, parts: (candidate?.content?.parts ?? []).filter((part) => !part.thought) };
}

class GeminiError extends Error {
  constructor(readonly status: number, readonly upstreamId: string | null) { super("Gemini request failed"); }
}
function failure(error: unknown, signal: AbortSignal): TextFailure {
  const upstreamId = error instanceof GeminiError ? error.upstreamId : undefined;
  if (signal.aborted || error instanceof GeminiError && error.status === 504) {
    return { upstreamId, status: 504, code: "upstream_timeout", message: "The provider did not complete the request in time." };
  }
  if (error instanceof GeminiError && error.status === 429) {
    return { upstreamId, status: 429, code: "provider_rate_limit", message: "The provider rate limit was reached." };
  }
  if (error instanceof GeminiError && [400, 413, 422].includes(error.status)) {
    return { upstreamId, status: 400, code: "provider_rejected_input", message: "The provider rejected the input." };
  }
  return { upstreamId, status: 502, code: "provider_unavailable", message: "The provider could not complete the request." };
}

export function geminiProvider(request: typeof fetch = fetch, vertex?: ResolveVertex): ProviderAdapter {
  const chat: TextBinding<ChatProtocol, ChatParameters> = {
    streaming: true, tools: true,
    supports(body) { try { input(body); return true; } catch { return false; } },
    reservationOutput: (route, output) => output + (canThink(route.providerModel) ? thoughtCeiling : 0),
    async connect(credential, route, signal) {
      if (route.payer !== "company" || route.authMode !== (vertex ? "workload-identity" : "api-key")) {
        throw new ConnectionUnavailable();
      }
      const target = vertex ? await vertex(credential, route.projectId, signal) : undefined;
      const baseURL = target?.baseURL ?? "https://generativelanguage.googleapis.com/v1beta/models";
      const headers = new Headers({ "content-type": "application/json" });
      if (target) headers.set("authorization", `Bearer ${target.token}`);
      else headers.set("x-goog-api-key", credential);
      async function send(body: ChatParameters, signal: AbortSignal, stream: boolean) {
        const method = stream ? "streamGenerateContent?alt=sse" : "generateContent";
        const response = await request(`${baseURL}/${encodeURIComponent(body.model)}:${method}`, {
          method: "POST", redirect: "error", signal, headers,
          body: JSON.stringify(input(body)),
        });
        const upstreamId = response.headers.get("x-request-id");
        if (!response.ok || stream && !response.headers.get("content-type")?.includes("text/event-stream")) {
          await response.body?.cancel().catch(() => {});
          throw new GeminiError(response.status, upstreamId);
        }
        return { response, upstreamId };
      }
      return {
        async complete(body, signal) {
          const { response, upstreamId } = await send(body, signal, false);
          const payload = await response.json() as Payload;
          const part = completion(payload);
          if (!part.finish) throw new Error("Missing Gemini finish reason");
          const tools = part.parts.filter((item) => item.functionCall).map(toToolCall);
          const text = part.parts.map((item) => item.text ?? "").join("");
          const { billed, ...measured } = metering(payload.usageMetadata, body.model);
          const reportedModel = payload.modelVersion;
          const data: OpenAI.ChatCompletion = { id: payload.responseId ?? `chatcmpl-${randomUUID()}`, object: "chat.completion",
            model: reportedModel ?? body.model, created: Math.floor(Date.now() / 1000), ...(billed ? { usage: billed } : {}),
            choices: [{ index: 0, finish_reason: part.finish === "stop" && tools.length ? "tool_calls" : part.finish, logprobs: null,
              message: { role: "assistant", content: text || null, refusal: null, ...(tools.length ? { tool_calls: tools } : {}) } }] };
          return { data, reportedModel, upstreamId: upstreamId ?? payload.responseId, ...measured };
        },
        async stream(body, signal) {
          const abort = new AbortController();
          const { response, upstreamId } = await send(body, AbortSignal.any([signal, abort.signal]), true);
          const source = Stream.fromSSEResponse<Payload>(response, abort);
          async function* events(): AsyncIterable<TextEvent<OpenAI.ChatCompletionChunk>> {
            const created = Math.floor(Date.now() / 1000);
            let id: string | undefined, reportedModel: string | undefined;
            let finish: OpenAI.ChatCompletion.Choice["finish_reason"] | null = null;
            let toolIndex = 0;
            let usage: Usage | undefined;
            const frame = (choices: OpenAI.ChatCompletionChunk.Choice[], measured?: ReturnType<typeof metering>) => ({
              data: { id: id!, object: "chat.completion.chunk" as const, model: reportedModel ?? body.model, created, choices,
                ...(measured?.billed ? { usage: measured.billed } : {}) },
              reportedModel, usage: measured?.usage ?? null, confirmedMicrousd: measured?.confirmedMicrousd,
            });
            for await (const payload of source) {
              const part = completion(payload);
              reportedModel = payload.modelVersion ?? reportedModel;
              if (!id) {
                id = payload.responseId ?? `chatcmpl-${randomUUID()}`;
                yield frame([{ index: 0, finish_reason: null, delta: { role: "assistant" } }]);
              }
              for (const item of part.parts) {
                if (item.text) yield frame([{ index: 0, finish_reason: null, delta: { content: item.text } }]);
                if (item.functionCall) {
                  yield frame([{ index: 0, finish_reason: null, delta: {
                    tool_calls: [{ ...toToolCall(item), index: toolIndex++ }],
                  } }]);
                }
              }
              finish = part.finish ?? finish;
              usage = payload.usageMetadata ?? usage;
            }
            if (finish && !signal.aborted) {
              yield frame([{ index: 0, finish_reason: finish === "stop" && toolIndex ? "tool_calls" : finish, delta: {} }]);
              yield frame([], metering(usage, body.model));
            }
          }
          return { events: events(), upstreamId };
        },
      };
    },
  };
  return { text: { failure, chat, responses: responsesFromChat(chat) } };
}
