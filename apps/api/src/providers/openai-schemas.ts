import type OpenAI from "openai";

export type ChatParameters = Omit<OpenAI.Chat.ChatCompletionCreateParamsNonStreaming, "stream"> & { stream?: boolean };
export type ResponsesParameters = Omit<OpenAI.Responses.ResponseCreateParamsNonStreaming, "stream" | "model" | "previous_response_id"> & { stream?: boolean; model: string };
export type ChatRequest = Omit<ChatParameters, "model"> & { model?: string };
export type ResponsesRequest = Omit<ResponsesParameters, "model"> & { model?: string; previous_response_id?: string | null };
export const maxTextBodyBytes = 2 * 1024 * 1024;
export const maxResponseItems = 256;

const object = { type: "object", additionalProperties: true };
const string = { type: "string" };
const boolean = { type: "boolean" };
const number = { type: "number" };
const count = { type: "integer", minimum: 1 };
const nullableString = { type: ["string", "null"] };
const nullableBoolean = { type: ["boolean", "null"] };
const model = { ...string, minLength: 1, maxLength: 264, description: "Use the project's model ID (for example, openai/gpt-6.2-sol). Omit to use the project default." };
const name = { ...string, pattern: "^[A-Za-z0-9_-]{1,64}$" };
const id = { ...string, minLength: 1, maxLength: 512, pattern: "^[^\\u0000]+$" };
export const responseIdParams = { type: "object", properties: { id }, required: ["id"], additionalProperties: false };
// Some native providers attach opaque continuation data to a tool call.
export const maxToolCallIdLength = 32 * 1024;
const toolCallId = { ...id, maxLength: maxToolCallIdLength };
const effort = { enum: ["none", "minimal", "low", "medium", "high", "xhigh", "max", null] };
const store = { enum: [false, null], description: "The gateway only supports stateless requests." };
const serviceTier = { enum: ["default", null], description: "Only standard processing is supported." };
const toolPolicy = { enum: ["none", "auto", "required"] };
const status = { enum: ["in_progress", "completed", "incomplete"] };
const metadata = { type: ["object", "null"], maxProperties: 16, additionalProperties: { ...string, maxLength: 512 } };

function fixed(properties: Record<string, unknown>, required: string[]) {
  return { type: "object", additionalProperties: false, properties, required };
}

function array(items: object, maxItems = 128) {
  return { type: "array", items, maxItems };
}

const content = { anyOf: [string, array(fixed({ type: { const: "text" }, text: string }, ["type", "text"]))] };
const assistantContent = {
  anyOf: [nullableString, array({ oneOf: [
    fixed({ type: { const: "text" }, text: string }, ["type", "text"]),
    fixed({ type: { const: "refusal" }, refusal: string }, ["type", "refusal"]),
  ] })],
};
const functionCall = fixed({
  id: toolCallId, type: { const: "function" },
  function: fixed({ name, arguments: string }, ["name", "arguments"]),
}, ["id", "type", "function"]);
const functionDefinition = { name, description: string, parameters: { ...object, type: ["object", "null"] }, strict: nullableBoolean };
const chatTool = fixed({ type: { const: "function" }, function: fixed(functionDefinition, ["name"]) }, ["type", "function"]);
const formatSchema = { name, description: string, schema: object, strict: nullableBoolean };

export const chatBody = fixed({
  model,
  messages: { ...array({ oneOf: [
    fixed({ role: { enum: ["developer", "system", "user"] }, content, name: string }, ["role", "content"]),
    {
      ...fixed({
        role: { const: "assistant" }, content: assistantContent, name: string, refusal: nullableString,
        tool_calls: array(functionCall),
      }, ["role"]),
      anyOf: [{ required: ["content"] }, { required: ["tool_calls"] }],
    },
    fixed({ role: { const: "tool" }, content, tool_call_id: toolCallId }, ["role", "content", "tool_call_id"]),
  ] }, 256), minItems: 1 },
  max_completion_tokens: count, max_tokens: count,
  stream: boolean,
  stream_options: fixed({ include_usage: boolean, include_obfuscation: boolean }, []),
  tools: array(chatTool),
  tool_choice: { anyOf: [toolPolicy,
    fixed({ type: { const: "function" }, function: fixed({ name }, ["name"]) }, ["type", "function"]),
  ] },
  parallel_tool_calls: boolean,
  reasoning_effort: effort,
  n: { const: 1 },
  temperature: { ...number, minimum: 0, maximum: 2 },
  top_p: { ...number, minimum: 0, maximum: 1 },
  presence_penalty: { ...number, minimum: -2, maximum: 2 },
  frequency_penalty: { ...number, minimum: -2, maximum: 2 },
  stop: { anyOf: [nullableString, array(string, 4)] },
  seed: { type: "integer" },
  response_format: { oneOf: [
    fixed({ type: { enum: ["text", "json_object"] } }, ["type"]),
    fixed({ type: { const: "json_schema" }, json_schema: fixed(formatSchema, ["name", "schema"]) }, ["type", "json_schema"]),
  ] },
  verbosity: { enum: ["low", "medium", "high", null] },
  metadata, store, service_tier: serviceTier,
}, ["messages"]);

const inputText = fixed({ type: { const: "input_text" }, text: string }, ["type", "text"]);
const inputImage = fixed({
  type: { const: "input_image" },
  image_url: { type: "string", maxLength: 500000, pattern: "^data:image/(jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$" },
  detail: { enum: ["auto", "low", "high"] },
}, ["type", "image_url"]);

export function imageInputError(input: ResponsesRequest["input"], supported: boolean) {
  let count = 0;
  if (Array.isArray(input)) for (const message of input) {
    if (!("role" in message) || message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "input_image") continue;
      if (!supported) return "Image input requires a ChatGPT OAuth Responses model.";
      if (++count > 3) return "At most three images are allowed per request.";
      const url = part.image_url ?? "";
      const encoded = url.slice(url.indexOf(",") + 1);
      const bytes = Buffer.from(encoded, "base64");
      const signature = url.startsWith("data:image/jpeg;") ? "ffd8ff" : "89504e470d0a1a0a";
      if (bytes.toString("base64") !== encoded || bytes.subarray(0, signature.length / 2).toString("hex") !== signature)
        return "Expected an inline JPEG or PNG image.";
    }
  }
}
const summaryText = fixed({ type: { const: "summary_text" }, text: string }, ["type", "text"]);
const responseItems = array({ oneOf: [
  fixed({
    type: { const: "message" }, role: { const: "user" },
    status, content: { anyOf: [string, array({ oneOf: [inputText, inputImage] })] },
  }, ["role", "content"]),
  fixed({
    type: { const: "message" }, role: { enum: ["system", "developer"] },
    status, content: { anyOf: [string, array(inputText)] },
  }, ["role", "content"]),
  fixed({
    type: { const: "message" }, role: { const: "assistant" }, id, status,
    phase: { enum: ["commentary", "final_answer", null] },
    content: { anyOf: [string, array({ oneOf: [
      inputText,
      fixed({ type: { const: "output_text" }, text: string, annotations: { ...array(object, 0) }, logprobs: array(object, 0) },
        ["type", "text", "annotations"]),
      fixed({ type: { const: "refusal" }, refusal: string }, ["type", "refusal"]),
    ] })] },
  }, ["role", "content"]),
  fixed({
    type: { const: "function_call" }, id, call_id: toolCallId, name, arguments: string, status,
  }, ["type", "call_id", "name", "arguments"]),
  fixed({
    type: { const: "function_call_output" }, id, call_id: toolCallId, output: { anyOf: [string, array(inputText)] }, status,
  }, ["type", "call_id", "output"]),
  fixed({
    type: { const: "reasoning" }, id, status, encrypted_content: string, summary: array(summaryText),
    content: array(fixed({ type: { const: "reasoning_text" }, text: string }, ["type", "text"])),
  }, ["type", "id", "summary", "encrypted_content"]),
  fixed({ type: { const: "item_reference" }, id }, ["type", "id"]),
] }, maxResponseItems);

export const responsesBody = fixed({
  model,
  input: { anyOf: [string, responseItems] },
  instructions: nullableString,
  max_output_tokens: { ...count, minimum: 16 },
  stream: boolean,
  stream_options: fixed({ include_obfuscation: boolean }, []),
  tools: array(fixed({ type: { const: "function" }, ...functionDefinition }, ["type", "name"])),
  tool_choice: { anyOf: [toolPolicy, fixed({ type: { const: "function" }, name }, ["type", "name"])] },
  parallel_tool_calls: boolean,
  include: array({ const: "reasoning.encrypted_content" }, 1),
  reasoning: fixed({
    effort, summary: { enum: ["auto", "concise", "detailed", null] },
  }, []),
  text: fixed({
    verbosity: { enum: ["low", "medium", "high", null] },
    format: { oneOf: [
      fixed({ type: { enum: ["text", "json_object"] } }, ["type"]),
      fixed({ type: { const: "json_schema" }, ...formatSchema }, ["type", "name", "schema"]),
    ] },
  }, []),
  temperature: { ...number, minimum: 0, maximum: 2 },
  top_p: { ...number, minimum: 0, maximum: 1 },
  truncation: { enum: ["auto", "disabled"] },
  previous_response_id: { ...id, type: ["string", "null"] },
  metadata,
  store: { ...nullableBoolean, description: "Defaults to true; store the response and replay context in OpenConnector for 30 days. Use false to opt out." },
  service_tier: serviceTier,
}, ["input"]);
