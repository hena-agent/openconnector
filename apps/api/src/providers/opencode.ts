import { createHmac } from "node:crypto";
import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import type { Route } from "../store.js";
import type { ProviderAdapter, TextRequestContext } from "./contracts.js";
import type { ChatParameters, ResponsesParameters } from "./openai-schemas.js";
import { compatibleClient, readResponseUsage, upstreamFailure } from "./openai.js";

const endpoints = {
  go: "https://opencode.ai/inference/go/openai/v1",
  balance: "https://opencode.ai/inference/openai/v1",
} as const;
const sessionPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const sources = new Set(["balance", "free", "go", "go-plus", "go-teams", "byok"]);
type Plan = keyof typeof endpoints;
type WireUsage = OpenAI.CompletionUsage | OpenAI.Responses.ResponseUsage;
type BillingFields = { cost?: unknown; opencode?: {
  billing_source?: unknown; list_cost?: unknown; allowance?: unknown; estimated?: unknown;
  tokens?: { input?: unknown; output?: unknown; cache_read?: unknown; cache_write_5m?: unknown; cache_write_1h?: unknown; reasoning?: unknown };
} };

function dollarsToMicros(value: unknown) {
  if (typeof value !== "number" || value < 0) return undefined;
  const micros = Math.ceil(value * 1_000_000);
  return Number.isSafeInteger(micros) ? BigInt(micros) : undefined;
}
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function meter<T extends WireUsage>(raw: T | null | undefined) {
  if (!raw) return { clean: raw, usage: null, confirmedMicrousd: undefined };
  const { opencode, cost, ...clean } = raw as T & BillingFields;
  const source = typeof opencode?.billing_source === "string" && sources.has(opencode.billing_source) ? opencode.billing_source : undefined;
  const list = dollarsToMicros(opencode?.list_cost)?.toString();
  const allowance = dollarsToMicros(opencode?.allowance)?.toString();
  const tokens = opencode?.tokens;
  const uncached = count(tokens?.input);
  const output = count(tokens?.output);
  const reads = count(tokens?.cache_read);
  const writes = [count(tokens?.cache_write_5m), count(tokens?.cache_write_1h)];
  const wrote = writes[0] !== undefined && writes[1] !== undefined ? writes[0] + writes[1] : undefined;
  const complete = [uncached, output, reads, wrote].every((value) => value !== undefined);
  const providerUsage = complete ? readUsage({
    prompt_tokens: uncached! + reads! + wrote!, completion_tokens: output!,
    prompt_tokens_details: { cached_tokens: reads },
    completion_tokens_details: { reasoning_tokens: tokens?.reasoning },
  }) : null;
  const usage = providerUsage ?? ("input_tokens" in raw ? readResponseUsage(raw) : readUsage(raw));
  if (usage) {
    if (wrote !== undefined && Number.isSafeInteger(wrote)) usage.cache_write_input_tokens = wrote;
    if (writes[0] !== undefined) usage.cache_write_5m_input_tokens = writes[0];
    if (writes[1] !== undefined) usage.cache_write_1h_input_tokens = writes[1];
    if (source || list !== undefined || allowance !== undefined) {
      usage.provider_billing = { source, list_microusd: list, allowance_microusd: allowance };
    }
  }
  // Balance overage remains a real charge even when the workspace was expected to use Go.
  // BYOK and estimates cannot establish what this workspace was charged.
  const confirmedMicrousd = source && source !== "byok" && opencode?.estimated !== true ? dollarsToMicros(cost) ?? null : null;
  return { clean: clean as T, usage, confirmedMicrousd };
}

const chatAllowed = (body: ChatParameters) => body.verbosity == null && !body.stream_options?.include_obfuscation &&
  (body.response_format == null || body.response_format.type === "text") &&
  !body.tools?.some((tool) => tool.type === "function" && tool.function.strict === true);
const responsesAllowed = (body: ResponsesParameters) => !body.stream_options?.include_obfuscation &&
  (body.text?.format == null || body.text.format.type === "text") && body.text?.verbosity == null &&
  !body.tools?.some((tool) => tool.type === "function" && tool.strict === true);

export function openCodeProvider(plan: Plan, request?: typeof fetch): ProviderAdapter {
  const contextError = ({ session }: TextRequestContext) => session === undefined
    ? plan === "go" ? { status: 400, code: "session_required", message: "OpenCode Go requires a stable x-opencode-session header for the coding conversation." } : undefined
    : sessionPattern.test(session) ? undefined
    : { status: 400, code: "invalid_session", message: "Use a single x-opencode-session header with 1–128 identifier characters." };
  function clientFor(key: string, route: Route, context: TextRequestContext) {
    if (route.payer !== "company" || route.authMode !== "api-key" || contextError(context)) throw new ConnectionUnavailable();
    const headers: Record<string, string> = { "User-Agent": "OpenConnector/0.1" };
    if (context.session) {
      const scoped = createHmac("sha256", key).update(`${route.projectId}:${context.session}`).digest("hex").slice(0, 32);
      headers["x-opencode-session"] = `ses_${scoped}`;
    }
    return compatibleClient(key, endpoints[plan], request, headers);
  }
  return { text: {
    failure: upstreamFailure,
    chat: { streaming: true, tools: true, supports: chatAllowed, contextError, connect(key, route, _signal, context) {
      const client = clientFor(key, route, context);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.chat.completions.create({ ...body, store: false, stream: false }, { signal }).withResponse();
          const { clean, ...measured } = meter(data.usage);
          return { data: { ...data, usage: clean ?? undefined }, reportedModel: data.model, upstreamId: request_id ?? data.id, ...measured };
        },
        async stream(body, signal) {
          const { data, request_id } = await client.chat.completions.create({
            ...body, store: false, stream: true, stream_options: { include_usage: true },
          }, { signal }).withResponse();
          return { upstreamId: request_id, events: (async function* () {
            for await (const chunk of data) {
              const { clean, ...measured } = meter(chunk.usage);
              yield { data: { ...chunk, usage: clean }, reportedModel: chunk.model, ...measured };
            }
          })() };
        },
      };
    } },
    responses: { streaming: true, tools: true, supports: responsesAllowed, contextError, connect(key, route, _signal, context) {
      const client = clientFor(key, route, context);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.responses.create({ ...body, store: false, stream: false }, { signal }).withResponse();
          const { clean, ...measured } = meter(data.usage);
          return { data: { ...data, usage: clean ?? undefined }, reportedModel: data.model, upstreamId: request_id ?? data.id, ...measured };
        },
        async stream(body, signal) {
          const { data, request_id } = await client.responses.create({ ...body, store: false, stream: true }, { signal }).withResponse();
          return { upstreamId: request_id, events: (async function* () {
            for await (const event of data) {
              if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
                const { clean, ...measured } = meter(event.response.usage);
                yield { data: { ...event, response: { ...event.response, usage: clean ?? undefined } },
                  reportedModel: event.response.model, ...measured };
              } else yield { data: event, usage: null };
            }
          })() };
        },
      };
    } },
  } };
}
