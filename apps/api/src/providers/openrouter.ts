import type OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import type { Route } from "../store.js";
import { validModelRouting } from "./catalog.js";
import type { ProviderAdapter } from "./contracts.js";
import { compatibleClient, upstreamFailure } from "./openai.js";
import { decisionProvider } from "./decisions.js";

function usd(micros: bigint) {
  return `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, "0")}`;
}

function routing(route: Route) {
  const target = route.routingTarget;
  if (route.payer !== "company" || !target || !validModelRouting("openrouter", route.providerModel, target) ||
      route.inputRate <= 0n || route.outputRate <= 0n) throw new ConnectionUnavailable();
  return {
    only: [target], order: [target], allow_fallbacks: false, require_parameters: true, data_collection: "deny",
    max_price: { prompt: usd(route.inputRate), completion: usd(route.outputRate), request: "0", image: "0", audio: "0" },
  };
}

function metering(raw: OpenAI.CompletionUsage | OpenAI.Responses.ResponseUsage | null | undefined) {
  const extra = raw as (typeof raw & { cost?: unknown; is_byok?: unknown });
  const amount = extra?.cost;
  const micros = typeof amount === "number" && amount >= 0 ? Math.ceil(amount * 1_000_000) : NaN;
  const details = raw && ("input_tokens" in raw ? raw.input_tokens_details : raw.prompt_tokens_details);
  const usage = raw && "input_tokens" in raw ? readUsage({
    prompt_tokens: raw.input_tokens, completion_tokens: raw.output_tokens,
    prompt_tokens_details: details, completion_tokens_details: raw.output_tokens_details,
  }) : readUsage(raw);
  const writes = (details as { cache_write_tokens?: unknown } | null | undefined)?.cache_write_tokens;
  if (usage && typeof writes === "number" && Number.isSafeInteger(writes) && writes >= 0) {
    usage.cache_write_input_tokens = writes;
  }
  return { usage, confirmedMicrousd: extra?.is_byok !== true && Number.isSafeInteger(micros) ? BigInt(micros) : null };
}

export function openRouterProvider(request?: typeof fetch): ProviderAdapter {
  const clientFor = (key: string) => compatibleClient(key, "https://openrouter.ai/api/v1", request);
  return { decision: decisionProvider("openrouter", request), text: {
    failure: upstreamFailure,
    chat: {
      streaming: true, tools: true,
      supports: (body) => body.verbosity == null && !body.stream_options?.include_obfuscation &&
        !body.tools?.some((tool) => tool.type === "function" && tool.function.strict === true),
      connect(key, route) {
        const provider = routing(route);
        const client = clientFor(key);
        return {
          async complete(body, signal) {
            const { stream_options: _options, verbosity: _verbosity, store: _store, ...params } = body;
            const upstream = { ...params, provider, stream: false as const };
            const data = await client.chat.completions.create(upstream, { signal });
            return { data, upstreamId: data.id, reportedModel: data.model, ...metering(data.usage) };
          },
          async stream(body, signal) {
            // Usage is always included by OpenRouter. The gateway controls its visibility.
            const { stream_options: _options, verbosity: _verbosity, store: _store, ...params } = body;
            const upstream = { ...params, provider, stream: true as const };
            const { data, request_id } = await client.chat.completions.create(upstream, { signal }).withResponse();
            return { upstreamId: request_id, events: (async function* () {
              for await (const chunk of data) yield {
                data: chunk, reportedModel: chunk.model, ...metering(chunk.usage),
              };
            })() };
          },
        };
      },
    },
    responses: {
      streaming: true, tools: true,
      supports: (body) => !body.stream_options?.include_obfuscation &&
        !body.tools?.some((tool) => tool.type === "function" && tool.strict === true),
      connect(key, route) {
        const provider = routing(route);
        const client = clientFor(key);
        return {
          async complete(body, signal) {
            const { stream_options: _options, ...params } = body;
            const upstream = { ...params, provider, store: false, stream: false as const };
            const data = await client.responses.create(upstream, { signal });
            return { data, upstreamId: data.id, reportedModel: data.model, ...metering(data.usage) };
          },
          async stream(body, signal) {
            const { stream_options: _options, ...params } = body;
            const upstream = { ...params, provider, store: false, stream: true as const };
            const { data, request_id } = await client.responses.create(upstream, { signal }).withResponse();
            return { upstreamId: request_id, events: (async function* () {
              for await (const event of data) {
                if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
                  yield { data: event, reportedModel: event.response.model, ...metering(event.response.usage) };
                } else yield { data: event, usage: null };
              }
            })() };
          },
        };
      },
    },
  } };
}
