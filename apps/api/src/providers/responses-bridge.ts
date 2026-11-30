import { randomUUID } from "node:crypto";
import type OpenAI from "openai";
import type { TokenUsage } from "../money.js";
import type { ChatProtocol, ResponsesProtocol, TextBinding, TextEvent } from "./contracts.js";
import type { ChatParameters, ResponsesParameters } from "./openai-schemas.js";

type Response = OpenAI.Responses.Response;
type Event = OpenAI.Responses.ResponseStreamEvent;
type OutputItem = OpenAI.Responses.ResponseOutputItem;
type FunctionCall = OpenAI.Responses.ResponseFunctionToolCall;
type Message = OpenAI.Responses.ResponseOutputMessage;
type Part = Message["content"][number];
type Finish = OpenAI.ChatCompletion.Choice["finish_reason"];
type FunctionTool = OpenAI.ChatCompletionFunctionTool;
type ChatBinding = TextBinding<ChatProtocol, ChatParameters>;
type EventBody<T> = T extends Event ? Omit<T, "sequence_number"> : never;

function toolChoice(choice: ResponsesParameters["tool_choice"]) {
  if (!choice || typeof choice === "string") return choice ?? "auto";
  if (choice.type !== "function") throw new Error("Unsupported tool choice");
  return { type: "function" as const, name: choice.name };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.every((item) =>
    (item.type === "input_text" || item.type === "output_text") && typeof item.text === "string" &&
    !item.annotations?.length && !item.logprobs?.length)) throw new Error("Unsupported content");
  return content.map((item) => item.text).join("");
}

function toChat(input: ResponsesParameters): ChatParameters {
  if (input.include?.length || input.reasoning?.summary != null ||
      (input.reasoning?.effort != null && input.reasoning.effort !== "none") ||
      input.truncation === "auto" || input.stream_options?.include_obfuscation ||
      input.text?.verbosity != null || (input.text?.format && input.text.format.type !== "text")) {
    throw new Error("Unsupported Responses option");
  }
  const messages: ChatParameters["messages"] = [];
  if (input.instructions) messages.push({ role: "system", content: input.instructions });
  const calls = new Set<string>();
  if (typeof input.input === "string") messages.push({ role: "user", content: input.input });
  else if (Array.isArray(input.input)) for (const item of input.input) {
    if (item.type === "function_call") {
      if (item.status && item.status !== "completed" || calls.has(item.call_id)) throw new Error("Invalid call replay");
      calls.add(item.call_id);
      const call = { type: "function" as const, id: item.call_id, function: { name: item.name, arguments: item.arguments } };
      const previous = messages.at(-1);
      if (previous?.role === "assistant") (previous.tool_calls ??= []).push(call);
      else messages.push({ role: "assistant", tool_calls: [call] });
    } else if (item.type === "function_call_output") {
      if (!calls.delete(item.call_id) || item.status && item.status !== "completed") throw new Error("Unmatched tool result");
      messages.push({ role: "tool", tool_call_id: item.call_id, content: textOf(item.output) });
    } else if ("role" in item && (item.type === "message" || !item.type) &&
        ["assistant", "user", "system", "developer"].includes(item.role)) {
      if ("status" in item && item.status === "in_progress") throw new Error("Incomplete message");
      if (calls.size) throw new Error("Missing tool result");
      messages.push({ role: item.role, content: textOf(item.content) });
    } else throw new Error("Unsupported Responses input item");
  }
  if (calls.size || !messages.length || messages.length > 256) throw new Error("Incomplete conversation");
  const tools: FunctionTool[] | undefined = input.tools?.map((tool) => {
    if (tool.type !== "function") throw new Error("Unsupported tool");
    const { type, ...definition } = tool;
    return { type, function: { ...definition, parameters: definition.parameters ?? undefined,
      description: definition.description ?? undefined } };
  });
  const choice = toolChoice(input.tool_choice);
  return {
    model: input.model, messages, max_completion_tokens: input.max_output_tokens, stream: input.stream,
    temperature: input.temperature, top_p: input.top_p, tools,
    tool_choice: typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } },
    parallel_tool_calls: input.parallel_tool_calls ?? undefined, reasoning_effort: input.reasoning?.effort, store: false,
  };
}

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const outputText = (text: string): OpenAI.Responses.ResponseOutputText => ({ type: "output_text", text, annotations: [], logprobs: [] });
const refusalPart = (refusal: string): OpenAI.Responses.ResponseOutputRefusal => ({ type: "refusal", refusal });
function responseOf(input: ResponsesParameters, responseId: string, created: number, model: string,
  output: OutputItem[], finish?: Finish, usage?: TokenUsage | null): Response {
  const reason = finish === "length" ? "max_output_tokens" : finish === "content_filter" ? "content_filter" : null;
  return {
    id: responseId, object: "response", model, created_at: created,
    status: !finish ? "in_progress" : reason ? "incomplete" : "completed",
    ...(finish ? { completed_at: Math.floor(Date.now() / 1000) } : {}),
    error: null, incomplete_details: reason ? { reason } : null,
    instructions: input.instructions ?? null, metadata: input.metadata ?? null,
    tools: input.tools ?? [], tool_choice: toolChoice(input.tool_choice),
    parallel_tool_calls: input.parallel_tool_calls ?? true,
    temperature: input.temperature ?? null, top_p: input.top_p ?? null, max_output_tokens: input.max_output_tokens ?? null,
    background: false, previous_response_id: null, truncation: "disabled",
    output, output_text: output.flatMap((item) => item.type === "message" ?
      item.content.map((part) => part.type === "output_text" ? part.text : "") : []).join(""),
    ...(usage ? { usage: {
      input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.input_tokens + usage.output_tokens,
      input_tokens_details: { cached_tokens: usage.cached_input_tokens ?? 0, cache_write_tokens: usage.cache_write_input_tokens ?? 0 },
      output_tokens_details: { reasoning_tokens: usage.reasoning_output_tokens ?? 0 },
    } } : {}),
  };
}

const outputStatus = (finish: Finish) => finish === "length" || finish === "content_filter" ? "incomplete" : "completed";
function jsonOutput(data: OpenAI.ChatCompletion) {
  const choice = data.choices[0];
  if (!choice) throw new Error("Missing upstream choice");
  const status = outputStatus(choice.finish_reason);
  const output: OutputItem[] = [];
  const parts: Part[] = [];
  if (choice.message.content) parts.push(outputText(choice.message.content));
  if (choice.message.refusal) parts.push(refusalPart(choice.message.refusal));
  if (parts.length) output.push({ type: "message", id: id("msg"), role: "assistant", content: parts, status });
  for (const tool of choice.message.tool_calls ?? []) {
    if (tool.type !== "function") throw new Error("Unexpected upstream tool");
    output.push({ type: "function_call", id: id("fc"), call_id: tool.id, ...tool.function, status });
  }
  return { output, finish: choice.finish_reason };
}

async function* responseEvents(input: ResponsesParameters, source: AsyncIterable<TextEvent<OpenAI.ChatCompletionChunk>>)
  : AsyncIterable<TextEvent<Event>> {
  const responseId = id("resp");
  const created = Math.floor(Date.now() / 1000);
  let sequence = 0;
  let model = input.model;
  let reportedModel: string | undefined;
  let usage: TokenUsage | null = null;
  let confirmedMicrousd: bigint | null | undefined;
  let finish: Finish | undefined;
  const emit = (data: EventBody<Event>): TextEvent<Event> => ({ data: { ...data, sequence_number: sequence++ }, usage: null });
  const output: (Message | FunctionCall)[] = [];
  const tools = new Map<number, { item: FunctionCall; index: number }>();
  let message: { item: Message; index: number } | undefined;
  yield emit({ type: "response.created", response: responseOf(input, responseId, created, model, []) });
  yield emit({ type: "response.in_progress", response: responseOf(input, responseId, created, model, []) });
  for await (const frame of source) {
    model = frame.data.model || model;
    reportedModel = frame.reportedModel ?? reportedModel;
    usage = frame.usage ?? usage;
    if (frame.confirmedMicrousd !== undefined) confirmedMicrousd = frame.confirmedMicrousd;
    const choice = frame.data.choices[0];
    if (!choice) continue;
    finish = choice.finish_reason ?? finish;
    for (const [kind, delta] of [["output_text", choice.delta.content], ["refusal", choice.delta.refusal]] as const) {
      if (!delta) continue;
      if (!message) {
        const item: Message = { type: "message", id: id("msg"), role: "assistant", content: [], status: "in_progress" };
        message = { item, index: output.push(item) - 1 };
        yield emit({ type: "response.output_item.added", output_index: message.index, item: { ...item, content: [] } });
      }
      const { item, index } = message;
      let contentIndex = item.content.findIndex((part) => part.type === kind);
      if (contentIndex === -1) {
        const part = kind === "output_text" ? outputText("") : refusalPart("");
        contentIndex = item.content.push(part) - 1;
        yield emit({ type: "response.content_part.added", item_id: item.id, output_index: index, content_index: contentIndex, part: { ...part } });
      }
      const part = item.content[contentIndex];
      const location = { item_id: item.id, output_index: index, content_index: contentIndex };
      if (part.type === "output_text") {
        part.text += delta;
        yield emit({ type: "response.output_text.delta", ...location, delta, logprobs: [] });
      } else {
        part.refusal += delta;
        yield emit({ type: "response.refusal.delta", ...location, delta });
      }
    }
    for (const delta of choice.delta.tool_calls ?? []) {
      let tool = tools.get(delta.index);
      if (!tool) {
        if (!delta.id || !delta.function?.name || delta.type !== "function") throw new Error("Missing upstream tool start");
        const item: FunctionCall = { type: "function_call", id: id("fc"), call_id: delta.id, name: delta.function.name, arguments: "", status: "in_progress" };
        tool = { item, index: output.push(item) - 1 };
        tools.set(delta.index, tool);
        yield emit({ type: "response.output_item.added", output_index: tool.index, item: { ...item } });
      }
      const args = delta.function?.arguments;
      if (args) {
        tool.item.arguments += args;
        yield emit({ type: "response.function_call_arguments.delta", item_id: tool.item.id!, output_index: tool.index, delta: args });
      }
    }
  }
  if (!finish) throw new Error("Upstream stream has no terminal choice");
  const status = outputStatus(finish);
  for (const [output_index, item] of output.entries()) {
    item.status = status;
    if (item.type === "message") {
      for (const [content_index, part] of item.content.entries()) {
        const location = { item_id: item.id, output_index, content_index };
        if (part.type === "output_text") yield emit({ type: "response.output_text.done", ...location, text: part.text, logprobs: [] });
        else yield emit({ type: "response.refusal.done", ...location, refusal: part.refusal });
        yield emit({ type: "response.content_part.done", ...location, part });
      }
    } else {
      yield emit({ type: "response.function_call_arguments.done", item_id: item.id!, output_index, name: item.name, arguments: item.arguments });
    }
    yield emit({ type: "response.output_item.done", output_index, item });
  }
  const response = responseOf(input, responseId, created, model, output, finish, usage);
  yield { ...emit({ type: response.status === "incomplete" ? "response.incomplete" : "response.completed", response }),
    usage, confirmedMicrousd, reportedModel };
}

/** The native provider still makes one generation call, with its existing auth and metering. */
export function responsesFromChat(chat: ChatBinding): TextBinding<ResponsesProtocol, ResponsesParameters> {
  return {
    streaming: chat.streaming, tools: chat.tools, reservationOutput: chat.reservationOutput, contextError: chat.contextError,
    supports(input) {
      try { return chat.supports?.(toChat(input)) !== false; }
      catch { return false; }
    },
    async connect(credential, route, signal, context) {
      const protocol = await chat.connect(credential, route, signal, context);
      return {
        async complete(input, signal) {
          const result = await protocol.complete(toChat(input), signal);
          const { output, finish } = jsonOutput(result.data);
          return { ...result, data: responseOf(input, id("resp"), result.data.created, result.data.model, output, finish, result.usage) };
        },
        async stream(input, signal) {
          const upstream = await protocol.stream(toChat(input), signal);
          return { ...upstream, events: responseEvents(input, upstream.events) };
        },
      };
    },
  };
}
