import OpenAI from "openai";

import { readUsage } from "../money.js";
import type { ProviderAdapter, TextEvent, TextFailure } from "./contracts.js";

export function compatibleClient(credential: string, baseURL: string, request?: typeof fetch, defaultHeaders?: Record<string, string>) {
  return new OpenAI({
    apiKey: credential,
    baseURL,
    fetch: request,
    defaultHeaders,
    organization: null,
    project: null,
    fetchOptions: { redirect: "error" },
    maxRetries: 0,
    logLevel: "off",
  });
}

const requestDefaults = { store: false, service_tier: "default" } as const;

async function* normalize<T>(source: AsyncIterable<T>, map: (data: T) => TextEvent<T>) {
  for await (const data of source) yield map(data);
}

export function openaiProvider(createClient: (credential: string) => OpenAI =
  (credential) => compatibleClient(credential, "https://api.openai.com/v1")): ProviderAdapter {
  return { text: {
    failure: upstreamFailure,
    chat: { streaming: true, tools: true, connect(credential) {
      const client = createClient(credential);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.chat.completions
            .create({ ...body, ...requestDefaults, stream: false }, { signal }).withResponse();
          return { data, upstreamId: request_id, reportedModel: data.model, usage: readUsage(data.usage) };
        },
        async stream(body, signal) {
          const { data, request_id } = await client.chat.completions.create({
            ...body, ...requestDefaults, stream: true, stream_options: { ...body.stream_options, include_usage: true },
          }, { signal }).withResponse();
          return { upstreamId: request_id, events: normalize(data, (chunk) => ({
            data: chunk, reportedModel: chunk.model, usage: readUsage(chunk.usage),
          })) };
        },
      };
    } },
    responses: { streaming: true, tools: true, connect(credential) {
      const client = createClient(credential);
      return {
        async complete(body, signal) {
          const { data, request_id } = await client.responses
            .create({ ...body, ...requestDefaults, stream: false }, { signal }).withResponse();
          return { data, upstreamId: request_id, reportedModel: data.model, usage: readResponseUsage(data.usage) };
        },
        async stream(body, signal) {
          const { data, request_id } = await client.responses
            .create({ ...body, ...requestDefaults, stream: true }, { signal }).withResponse();
          return { upstreamId: request_id, events: normalize(data, (event) => ({
            data: event, reportedModel: "response" in event ? event.response.model : undefined,
            usage: "response" in event ? readResponseUsage(event.response.usage) : null,
          })) };
        },
      };
    } },
  } };
}

export function readResponseUsage(usage: OpenAI.Responses.ResponseUsage | null | undefined) {
  return usage ? readUsage({
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    prompt_tokens_details: { cached_tokens: usage.input_tokens_details?.cached_tokens },
    completion_tokens_details: { reasoning_tokens: usage.output_tokens_details?.reasoning_tokens },
  }) : null;
}

export function upstreamFailure(error: unknown, requestSignal: AbortSignal): TextFailure {
  const upstreamId = error instanceof OpenAI.APIError ? error.requestID : null;
  if (requestSignal.aborted || error instanceof OpenAI.APIConnectionTimeoutError) {
    return { upstreamId, status: 504, code: "upstream_timeout", message: "The provider did not complete the request in time." };
  }
  if (error instanceof OpenAI.APIError && error.status === 429) {
    return { upstreamId, status: 429, code: "provider_rate_limit", message: "The provider rate limit was reached." };
  }
  if (error instanceof OpenAI.APIError && [400, 413, 422].includes(error.status ?? 0)) {
    return { upstreamId, status: 400, code: "provider_rejected_input", message: "The provider rejected the input." };
  }
  return { upstreamId, status: 502, code: "provider_unavailable", message: "The provider could not complete the request." };
}
