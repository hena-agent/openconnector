import { once } from "node:events";
import Fastify, { LogController } from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import swagger from "@fastify/swagger";
import type OpenAI from "openai";
import type { Pool } from "pg";
import { ByokQuotaExceeded, ConnectionUnavailable, resolveCredential } from "./byok.js";
import type { ByokReader } from "./byok.js";
import type { TokenUsage } from "./money.js";
import type { AssetStore } from "./media/assets.js";
import { registerMediaRoutes } from "./media/routes.js";
import { defaultProviders } from "./providers/registry.js";
import { decisionBody, decisionResponse, type DecisionRequest } from "./providers/decision-schemas.js";
import type { ChatProtocol, ProviderRegistry, ResponsesProtocol, TextBinding, TextEvent, TextFailureMapper, TextRequestContext } from "./providers/contracts.js";
import { chatBody, imageInputError, maxTextBodyBytes, responseIdParams, responsesBody } from "./providers/openai-schemas.js";
import type { ChatParameters, ChatRequest, ResponsesParameters, ResponsesRequest } from "./providers/openai-schemas.js";
import { decryptCredential, hashProjectKey } from "./secrets.js";
import {
  authenticate, BudgetExceeded, findRoute, listModels, recentUsage, requireActiveByok, reserve, RevokedKey, settle,
} from "./store.js";
import type { ProjectAuth, Route } from "./store.js";
import { deleteResponse, resolveResponseInput, ResponseContextError, retrieveResponse, storeResponse } from "./stored-responses.js";

const secured = { security: [{ projectKey: [] }] };
const errorSchema = {
  type: "object", required: ["error"],
  properties: {
    error: {
      type: "object", required: ["message", "type", "code"],
      properties: {
        message: { type: "string" }, type: { type: "string" }, code: { type: "string" }, param: { type: "string" },
      },
    },
  },
};
const errorResponses = { 400: errorSchema, 401: errorSchema, 500: errorSchema };
const textHeaders = {
  type: "object", properties: {
    "x-opencode-session": { type: "string", description: "Stable coding conversation ID, required for OpenCode Go." },
  },
};

function textContext(request: FastifyRequest): TextRequestContext {
  const session = request.headers["x-opencode-session"];
  return { session: Array.isArray(session) ? session.join(",") : session };
}
const openObject = { type: "object", additionalProperties: true };
const listSchema = {
  type: "object", required: ["object", "data"],
  properties: { object: { const: "list", type: "string" }, data: { type: "array", items: openObject } },
};
const modelListSchema = {
  ...listSchema,
  properties: {
    ...listSchema.properties,
    data: { type: "array", items: { ...openObject, properties: {
      connector: { type: "object", description: "Gateway discovery metadata for text models; adapter support does not guarantee model-level tool support.",
        properties: {
          primary: { type: "boolean", description: "Preferred project-scoped ID for this model." },
          chat_completions: { type: "boolean" }, streaming: { type: "boolean" },
          responses: { type: "boolean", description: "The project can use the Responses endpoint through this adapter." },
          responses_streaming: { type: "boolean" },
          responses_tools: { type: "boolean", description: "The adapter accepts function tools on the Responses path; model support can vary." },
          responses_images: { type: "boolean", description: "Accepts inline JPEG/PNG user input on Responses. Model support may vary." },
          output_limit_managed_by_provider: { type: "boolean", description: "The provider, not the gateway, controls the output limit." },
          context_limit: { type: ["integer", "null"] }, output_limit: { type: ["integer", "null"] },
        } },
    } } },
  },
};
const budgetResponse = { 402: errorSchema, 404: errorSchema, 429: errorSchema, 502: errorSchema, 503: errorSchema, 504: errorSchema };

function errorBody(code: string, message: string, type = code) {
  return { error: { message, type, code } };
}

function failure(reply: FastifyReply, status: number, code: string, message: string, type?: string) {
  return reply.code(status).send(errorBody(code, message, type));
}

export interface AppOptions {
  pool: Pool;
  encryptionKey: Buffer;
  logger?: boolean;
  llmOnly?: boolean;
  providers?: ProviderRegistry;
  assets?: AssetStore;
  checkStorage?: () => Promise<boolean>;
  byokReader?: ByokReader;
}

export async function createApp(options: AppOptions) {
  const { pool } = options;
  const providers = options.providers ?? defaultProviders;
  const app = Fastify({
    rewriteUrl: (request) => request.url?.replace(/^\/api(?=\/)/, "") ?? "/",
    logger: options.logger ?? false,
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "OpenConnector", version: "0.1.0",
        description: "All new generation requests, including ChatGPT subscriptions and BYOK, require positive remaining monthly project and workspace budgets. Only company usage consumes budget. HTTP 402 budget_exceeded identifies a zero limit, exhausted balance or insufficient reservation capacity." },
      components: { securitySchemes: { projectKey: { type: "http", scheme: "bearer" } } },
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RevokedKey) return failure(reply, 401, "invalid_api_key", "A valid project API key is required.");
    if (error instanceof BudgetExceeded) return failure(reply, 402, "budget_exceeded", error.message);
    if (error instanceof ByokQuotaExceeded) return failure(reply, 429, "byok_quota_exceeded", "The project BYOK daily limit was reached.");
    if (error instanceof ConnectionUnavailable) return failure(reply, 503, "connection_unavailable", "The selected provider connection is unavailable.");
    const detail = error as {
      statusCode?: number;
      validation?: { instancePath: string; keyword: string; params: { additionalProperty?: string } }[];
    } | null;
    if (detail?.statusCode === 413) return failure(reply, 413, "payload_too_large", "Request body is too large.");
    if (detail?.statusCode === 415) return failure(reply, 415, "unsupported_content_type", "Use application/json.");
    if (Array.isArray(detail?.validation)) {
      const tools = (request.body as { tools?: unknown } | null)?.tools;
      if (request.routeOptions.url === "/v1/responses" && Array.isArray(tools) && tools.some(tool => tool?.type === "image_generation")) {
        return failure(reply, 400, "unsupported_feature", "Hosted image generation is unavailable on Responses. Use the Images API.");
      }
      const unknownField = detail.validation.find((issue) => issue.keyword === "additionalProperties" && issue.instancePath === "");
      const param = unknownField?.params.additionalProperty;
      if (param && /^[a-z_][a-z0-9_]{0,63}$/.test(param)) {
        return reply.code(400).send({ error: {
          message: `The '${param}' parameter is not supported by this endpoint.`, type: "invalid_request_error", code: "unsupported_parameter", param,
        } });
      }
    }
    if (detail?.validation || detail?.statusCode === 400) {
      return failure(reply, 400, "invalid_request", "The request does not match the endpoint schema.", "invalid_request_error");
    }
    request.log.error({ requestId: request.id }, "Unhandled gateway error");
    return failure(reply, 500, "internal_error", "The gateway could not complete the request.");
  });
  app.setNotFoundHandler((_request, reply) => failure(reply, 404, "not_found", "The endpoint does not exist."));
  app.get("/health", { schema: { hide: true } }, async () => ({ status: "ok" }));
  let lastStorageCheck: { until: number; result: Promise<boolean> } | undefined;
  app.get("/ready", { schema: { hide: true } }, async () => {
    const check = options.checkStorage;
    if (!check) return { storage: options.assets ? "unknown" : "unconfigured" };
    if (!lastStorageCheck || lastStorageCheck.until <= Date.now()) {
      lastStorageCheck = { until: Date.now() + 5000, result: check().catch(() => false) };
    }
    return { storage: await lastStorageCheck.result ? "ready" : "unavailable" };
  });
  app.get("/openapi.json", { schema: { hide: true } }, async () => app.swagger());

  async function getAuth(request: FastifyRequest, reply: FastifyReply) {
    const match = /^Bearer (cn_[A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization ?? "");
    const auth = match && await authenticate(pool, hashProjectKey(match[1]));
    if (!auth) {
      failure(reply, 401, "invalid_api_key", "A valid project API key is required.");
      return null;
    }
    return auth;
  }

  if (!options.llmOnly) {
    registerMediaRoutes(app, {
      pool, encryptionKey: options.encryptionKey, assets: options.assets, byokEnabled: Boolean(options.byokReader), providers,
      getAuth, failure, errorSchema,
    });
  }

  app.get("/v1/models", {
    schema: { ...secured, description: "Model IDs enabled for this project. Text models use provider/model when available; previously registered IDs remain valid.", response: { ...errorResponses, 200: modelListSchema } },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const rows = await listModels(pool, auth, options.llmOnly);
    return {
      object: "list",
      data: rows.flatMap((row) => {
        const adapter = providers.get(row.provider);
        if (row.provider === "openai-chatgpt" && row.capability === "image" &&
          !adapter?.subscriptionImage?.allowed(auth.project_id)) return [];
        const supported = row.capability === "chat" ? Boolean(
          (adapter?.text?.chat && !adapter.text.chat.projectError?.(auth.project_id)) ||
          (adapter?.text?.responses && !adapter.text.responses.projectError?.(auth.project_id)))
           : row.capability === "image" ? Boolean(adapter?.image || adapter?.subscriptionImage?.allowed(auth.project_id))
           : row.capability === "decision" ? Boolean(adapter?.decision) : row.capability === "speech" && Boolean(adapter?.speech);
        const preferred = row.qualified_alias ?? row.alias;
        const ids = [preferred, row.alias];
        if (!row.qualified_only && row.provider !== "openai-chatgpt") ids.push(row.provider_model);
        return [...new Set(ids)].map((id) => ({
          id, object: "model", owned_by: row.provider === "openai-chatgpt" ? "openai" : row.provider, created: row.created,
          provider_model: row.provider_model, capability: row.capability, is_default: row.is_default && id === preferred,
          payer: row.payer, available: row.available && supported && (row.payer !== "byok" || Boolean(options.byokReader)),
          ...(row.capability === "chat" ? {
            connector: {
              primary: id === preferred,
              chat_completions: Boolean(adapter?.text?.chat && !adapter.text.chat.projectError?.(auth.project_id)),
              streaming: adapter?.text?.chat?.streaming ?? false,
              responses: Boolean(adapter?.text?.responses && !adapter.text.responses.projectError?.(auth.project_id)),
              responses_streaming: adapter?.text?.responses?.streaming ?? false,
              responses_tools: adapter?.text?.responses?.tools ?? false,
              ...(row.provider === "openai-chatgpt" && supported ? { responses_images: true } : {}),
              output_limit_managed_by_provider: adapter?.text?.responses?.outputLimit === "provider-managed",
              context_limit: adapter?.text?.responses?.outputLimit === "provider-managed" ? null : row.context_limit,
              output_limit: adapter?.text?.responses?.outputLimit === "provider-managed" ? null : row.output_limit,
            },
          } : {}),
          ...(row.voice_alias ? { voice: row.voice_alias } : {}),
        }));
      }),
    };
  });

  app.get("/v1/usage", {
    schema: { ...secured, description: "Most recent 50 requests and media reservations for this project. Monetary values are integer USD micros (strings); absent measurements are null. For provider openai-chatgpt, no Connector dollar reservation is made and reserved_microusd is null. routing_target is the configured upstream endpoint slug when present. confirmed_microusd records a provider-reported charge, not a price estimate.", response: { ...errorResponses, 200: listSchema } },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    return { object: "list", data: await recentUsage(pool, auth) };
  });

  app.post<{ Body: DecisionRequest }>("/v1/decisions", {
    schema: {
      ...secured,
      description: "Evaluate named questions against text or structured text. Supports choice, noul (probability of yes), and score. Omit model to use the project's decision default.",
      body: decisionBody,
      response: { ...errorResponses, ...budgetResponse, 413: errorSchema, 415: errorSchema, 200: decisionResponse },
    },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const route = await findRoute(pool, auth, request.body.model, "decision");
    if (!route) return failure(reply, 404, "model_not_found", "No matching decision model is enabled for this project.");
    const binding = providers.get(route.provider)?.decision;
    if (!binding) throw new ConnectionUnavailable();
    return withReservation(auth, route, 0, reply, binding, {}, async (adapter, id, signal) =>
      completeText(binding.failure, route, id, pool, reply, signal, () => adapter.complete(request.body, signal),
        async (data) => data === null
          ? failure(reply, 502, "invalid_provider_response", "The provider returned an invalid decision response.") : undefined),
    "decision");
  });

  app.post<{ Body: ChatRequest }>("/v1/chat/completions", {
    bodyLimit: maxTextBodyBytes,
    schema: {
      ...secured,
      description: "OpenAI Chat Completions for text and function tools with optional SSE. Replay opaque tool call IDs unchanged. Unsupported endpoints or features return 400 (unsupported_endpoint or unsupported_feature).",
      body: chatBody,
      headers: textHeaders,
      response: {
        ...errorResponses,
        ...budgetResponse,
        413: errorSchema,
        415: errorSchema,
        200: streamingResponse("Chat completion or SSE stream terminated by data: [DONE] on success."),
      },
    },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const body = request.body;
    if (body.stream_options && !body.stream) {
      return failure(reply, 400, "invalid_stream_options", "stream_options requires stream=true.");
    }
    const route = await findRoute(pool, auth, body.model);
    if (!route) return failure(reply, 404, "model_not_found", "No matching chat model is enabled for this project.");
    const text = providers.get(route.provider)?.text;
    if (!text) throw new ConnectionUnavailable();
    if (!text.chat) return failure(reply, 400, "unsupported_endpoint", "This model does not support Chat Completions.");
    if ((body.stream && !text.chat.streaming) || (!text.chat.tools &&
      (body.tools?.length || body.messages.some((message) => message.role === "tool" || ("tool_calls" in message && message.tool_calls?.length))))) {
      return failure(reply, 400, "unsupported_feature", "This model does not support the requested streaming or tool input.");
    }
    if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined) {
      return failure(reply, 400, "conflicting_output_limits", "Use either max_tokens or max_completion_tokens, not both.");
    }
    const maxOutput = body.max_completion_tokens ?? body.max_tokens ?? Math.min(1024, route.outputLimit);
    if (maxOutput > route.outputLimit) {
      return failure(reply, 400, "output_limit_exceeded", "max_completion_tokens exceeds the configured model limit.");
    }
    const { max_tokens: _legacyLimit, ...params } = body;
    const providerBody = { ...params, model: route.providerModel, max_completion_tokens: maxOutput };
    if (text.chat.supports?.(providerBody) === false) {
      return failure(reply, 400, "unsupported_feature", "This model does not support an option in the request.");
    }
    const reservedOutput = text.chat.reservationOutput?.(route, maxOutput) ?? maxOutput;
    return withReservation(auth, route, reservedOutput, reply, text.chat, textContext(request), async (adapter, id, signal) => {
      if (body.stream) return handleChatStream(adapter, text.failure, route, id, providerBody, body, pool, reply, request, signal);
      return completeText(text.failure, route, id, pool, reply, signal, () => adapter.complete(providerBody, signal));
    });
  });

  app.post<{ Body: ResponsesRequest }>("/v1/responses", {
    bodyLimit: maxTextBodyBytes,
    schema: {
      ...secured,
      description: "OpenAI Responses API for text and function tools with optional SSE. Responses and replay context are encrypted and stored for 30 days by default. Continue with previous_response_id or project-scoped item_reference entries, or use store=false and send the full history. ChatGPT OAuth preview is stateless, requires stream=true, and uses ChatGPT plan limits. Only ChatGPT OAuth accepts user input_image parts (up to three inline JPEG/PNG data URLs, 500000 characters each, 2 MiB total request). Hosted tools and background execution are unsupported.",
      body: responsesBody,
      headers: textHeaders,
      response: {
        ...errorResponses, ...budgetResponse, 413: errorSchema, 415: errorSchema, 424: errorSchema,
        200: streamingResponse("A Response object or an SSE stream ending with response.completed, response.incomplete or response.failed."),
      },
    },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const body = request.body;
    if (body.stream_options && !body.stream) return failure(reply, 400, "invalid_stream_options", "stream_options requires stream=true.");
    const route = await findRoute(pool, auth, body.model);
    if (!route) return failure(reply, 404, "model_not_found", "No matching text model is enabled for this project.");
    const text = providers.get(route.provider)?.text;
    if (!text) throw new ConnectionUnavailable();
    if (!text.responses) return failure(reply, 400, "unsupported_endpoint", "This model does not support Responses.");
    const { store, previous_response_id, ...params } = body;
    const statelessOnly = route.provider === "openai-chatgpt";
    const imageError = imageInputError(body.input, statelessOnly);
    if (imageError) return failure(reply, 400, "unsupported_feature", imageError);
    if (statelessOnly && (store === true || previous_response_id ||
        Array.isArray(body.input) && body.input.some((item) => item.type === "item_reference"))) {
      return failure(reply, 400, "unsupported_feature", "This model supports only stateless Responses.");
    }
    let input;
    try {
      input = await resolveResponseInput(pool, options.encryptionKey, auth, body);
    } catch (error) {
      if (!(error instanceof ResponseContextError)) throw error;
      return reply.code(400).send({ error: {
        type: "invalid_request_error", code: error.code, message: error.message, param: error.param,
      } });
    }
    if ((body.stream && !text.responses.streaming) || (!text.responses.tools &&
      (body.tools?.length || (Array.isArray(input) && input.some((item) =>
        "type" in item && (item.type === "function_call" || item.type === "function_call_output")))))) {
      return failure(reply, 400, "unsupported_feature", "This model does not support the requested streaming or tool input.");
    }
    const providerManaged = text.responses.outputLimit === "provider-managed";
    const maxOutput = providerManaged ? route.outputLimit : body.max_output_tokens ?? Math.min(1024, route.outputLimit);
    if (!providerManaged && (maxOutput < 16 || maxOutput > route.outputLimit)) {
      return failure(reply, 400, "output_limit_exceeded", "max_output_tokens must be between 16 and the configured model limit.");
    }
    const stored = !statelessOnly && store !== false;
    const providerBody: ResponsesParameters = {
      ...params, input, model: route.providerModel, store: false,
      ...(providerManaged ? {} : { max_output_tokens: maxOutput }),
      // OpenAI still runs statelessly. Keep the encrypted reasoning needed to replay a stored response.
      ...(stored && route.provider === "openai" ? { include: ["reasoning.encrypted_content"] } : {}),
    };
    if (text.responses.supports?.(providerBody) === false) {
      return failure(reply, 400, "unsupported_feature", "This model does not support an option in the request.");
    }
    const reservedOutput = text.responses.reservationOutput?.(route, maxOutput) ?? maxOutput;
    return withReservation(auth, route, reservedOutput, reply, text.responses, textContext(request), async (adapter, id, signal) => {
      const present = (data: OpenAI.Responses.Response) => ({
        ...safeResponse(data), ...(stored ? { id: `resp_${id.replaceAll("-", "")}` } : {}),
        store: stored, previous_response_id: previous_response_id ?? null,
      });
      const save = (data: OpenAI.Responses.Response) => stored && (data.status === "completed" || data.status === "incomplete")
        ? storeResponse(pool, options.encryptionKey, auth, input, data) : Promise.resolve();
      if (body.stream) return handleResponsesStream(adapter, text.failure, route, id, providerBody, pool, reply, request, signal, present, save);
      return completeText(text.failure, route, id, pool, reply, signal, async () => {
        const upstream = await adapter.complete(providerBody, signal);
        return { ...upstream, data: present(upstream.data) };
      }, async (data) => {
        try {
          await save(data);
        } catch {
          request.log.error({ requestId: id }, "Could not store response");
          return failure(reply, 424, "response_storage_failed", "The generated response could not be stored.");
        }
      });
    });
  });

  app.get<{ Params: { id: string } }>("/v1/responses/:id", {
    schema: { ...secured, params: responseIdParams, description: "Retrieve an unexpired response in the authenticated project.",
      response: { ...errorResponses, 404: errorSchema, 200: openObject } },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const response = await retrieveResponse(pool, options.encryptionKey, auth, request.params.id);
    if (!response) return failure(reply, 404, "response_not_found", "The response is unavailable.");
    return reply.header("cache-control", "no-store").send(response);
  });

  app.delete<{ Params: { id: string } }>("/v1/responses/:id", {
    schema: { ...secured, params: responseIdParams, description: "Delete a stored response and its item references in the authenticated project.",
      response: { ...errorResponses, 404: errorSchema, 200: {
        type: "object", required: ["id", "object", "deleted"],
        properties: { id: { type: "string" }, object: { type: "string", const: "response" }, deleted: { type: "boolean", const: true } },
      } } },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return;
    const { id } = request.params;
    if (!await deleteResponse(pool, auth, id)) return failure(reply, 404, "response_not_found", "The response is unavailable.");
    return { id, object: "response", deleted: true };
  });

  async function withReservation<Protocol>(
    auth: ProjectAuth, route: Route, maxOutput: number, reply: FastifyReply,
    binding: Pick<TextBinding<Protocol, never>, "connect" | "contextError" | "projectError">, context: TextRequestContext,
    generate: (adapter: Protocol, id: string, signal: AbortSignal) => Promise<unknown>,
    capability: "chat" | "decision" = "chat",
  ) {
    const contextError = binding.contextError?.(context) ?? binding.projectError?.(route.projectId);
    if (contextError) return failure(reply, contextError.status, contextError.code, contextError.message);
    const ledgerId = crypto.randomUUID();
    await reserve(pool, auth, ledgerId, route, maxOutput, Boolean(options.byokReader), capability);
    reply.header("x-connector-request-id", ledgerId);
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]);
    const disconnect = () => abort.abort();
    const res = reply.raw;
    res.once("close", disconnect);
    try {
      if (res.destroyed) {
        await settle(pool, route, ledgerId, { usage: null, notSent: true });
        return reply.hijack();
      }
      let adapter: Protocol;
      try {
        const scope = { workspaceId: auth.workspace_id, projectId: auth.project_id, connectionId: route.connectionId, provider: route.provider };
        const credential = await resolveCredential(options.byokReader, scope, route.payer, route.credential,
          (ciphertext) => decryptCredential(options.encryptionKey, route.connectionId, ciphertext));
        if (route.payer === "byok") await requireActiveByok(pool, auth.project_id, route.connectionId);
        adapter = await binding.connect(credential, route, signal, context);
      } catch (error) {
        await settle(pool, route, ledgerId, { usage: null, notSent: true });
        if (res.destroyed) return reply.hijack();
        throw error;
      }
      if (res.destroyed) {
        await settle(pool, route, ledgerId, { usage: null, notSent: true });
        return reply.hijack();
      }
      return await generate(adapter, ledgerId, signal);
    } finally {
      res.off("close", disconnect);
    }
  }

  return app;
}

function streamingResponse(description: string) {
  return { description, content: { "application/json": { schema: openObject }, "text/event-stream": { schema: { type: "string" } } } };
}

type Result = Parameters<typeof settle>[3];

async function failedText(mapFailure: TextFailureMapper, pool: Pool, route: Route, id: string, reply: FastifyReply,
  signal: AbortSignal, result: Result, error: unknown) {
  const mapped = mapFailure(error, signal);
  result.upstreamId = mapped.upstreamId;
  await settle(pool, route, id, result);
  if (reply.raw.destroyed) return reply.hijack();
  return failure(reply, mapped.status, mapped.code, mapped.message);
}

async function completeText<T>(
  mapFailure: TextFailureMapper, route: Route, id: string, pool: Pool, reply: FastifyReply, signal: AbortSignal,
  generate: () => Promise<TextEvent<T> & { upstreamId?: string | null }>,
  afterSettle?: (data: T) => Promise<FastifyReply | void>,
) {
  let result;
  try {
    result = await generate();
  } catch (error) {
    return failedText(mapFailure, pool, route, id, reply, signal, { usage: null }, error);
  }
  await settle(pool, route, id, result);
  const handled = await afterSettle?.(result.data);
  if (handled) return handled;
  if (reply.raw.destroyed) return reply.hijack();
  return reply.send(result.data);
}

function openStream(reply: FastifyReply, id: string) {
  const raw = reply.raw;
  reply.hijack();
  if (!raw.destroyed) {
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no", "x-connector-request-id": id,
    });
    raw.flushHeaders();
  }
  return raw;
}

async function handleChatStream(
  adapter: ChatProtocol, mapFailure: TextFailureMapper, route: Route, id: string,
  providerBody: ChatParameters,
  body: ChatRequest, pool: Pool, reply: FastifyReply,
  request: FastifyRequest, signal: AbortSignal,
) {
  const result: Result = { usage: null };
  let stream;
  try {
    const response = await adapter.stream(providerBody, signal);
    stream = response.events;
    result.upstreamId = response.upstreamId;
  } catch (error) {
    return failedText(mapFailure, pool, route, id, reply, signal, result, error);
  }

  const raw = openStream(reply, id);

  let streamError: string | undefined;
  let usage: TokenUsage | null = null;
  let finished = false;
  try {
    for await (const { data: chunk, usage: measured, reportedModel, confirmedMicrousd } of stream) {
      if (reportedModel) result.reportedModel = reportedModel;
      usage = measured ?? usage;
      if (confirmedMicrousd !== undefined) result.confirmedMicrousd = confirmedMicrousd;
      if (chunk.choices.some((choice) => choice.finish_reason != null)) finished = true;
      if (raw.destroyed) break;
      const { usage: _usage, ...withoutUsage } = chunk;
      if (body.stream_options?.include_usage || chunk.choices.length > 0) {
        const frame = JSON.stringify(body.stream_options?.include_usage ? chunk : withoutUsage);
        if (!raw.write(`data: ${frame}\n\n`)) await once(raw, "drain", { signal });
      }
    }
    if (!finished || signal.aborted) streamError = "upstream_stream_interrupted";
  } catch {
    streamError = "upstream_stream_interrupted";
  }
  try {
    await settle(pool, route, id, { ...result, usage });
  } catch {
    request.log.error({ requestId: id }, "Could not settle streaming usage");
    streamError = "usage_record_failed";
  }
  if (!raw.destroyed) {
    const frame = streamError
      ? JSON.stringify(errorBody(streamError, "The stream could not be completed."))
      : "[DONE]";
    raw.end(`data: ${frame}\n\n`);
  }
}

function safeResponse(data: OpenAI.Responses.Response) {
  return data.error ? { ...data, error: { ...data.error, message: "The provider could not complete the response." } } : data;
}

async function handleResponsesStream(
  adapter: ResponsesProtocol, mapFailure: TextFailureMapper, route: Route, id: string,
  body: ResponsesParameters, pool: Pool, reply: FastifyReply, request: FastifyRequest, signal: AbortSignal,
  present: (data: OpenAI.Responses.Response) => OpenAI.Responses.Response,
  save: (data: OpenAI.Responses.Response) => Promise<void>,
) {
  const result: Result = { usage: null };
  let stream;
  try {
    const response = await adapter.stream(body, signal);
    stream = response.events;
    result.upstreamId = response.upstreamId;
  } catch (error) {
    return failedText(mapFailure, pool, route, id, reply, signal, result, error);
  }
  const raw = openStream(reply, id);
  let terminal: OpenAI.Responses.ResponseCompletedEvent | OpenAI.Responses.ResponseIncompleteEvent | OpenAI.Responses.ResponseFailedEvent | undefined;
  let sequence = -1;
  try {
    for await (const { data: event, usage, reportedModel, confirmedMicrousd } of stream) {
      if (!/^[a-z][a-z0-9_.]{1,150}$/.test(event.type)) throw new Error("Invalid upstream event type");
      if (Number.isSafeInteger(event.sequence_number)) sequence = event.sequence_number;
      result.reportedModel = reportedModel ?? result.reportedModel;
      result.usage = usage ?? result.usage;
      if (confirmedMicrousd !== undefined) result.confirmedMicrousd = confirmedMicrousd;
      if (event.type === "error") throw new Error("Upstream response error event");
      const frame = "response" in event ? { ...event, response: present(event.response) } : event;
      if (frame.type === "response.completed" || frame.type === "response.incomplete" || frame.type === "response.failed") {
        terminal = frame;
        break;
      }
      if (raw.destroyed) break;
      if (!raw.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)) await once(raw, "drain", { signal });
    }
  } catch {
    terminal = undefined;
  }
  let streamError = "upstream_stream_interrupted";
  try {
    await settle(pool, route, id, result);
  } catch {
    request.log.error({ requestId: id }, "Could not settle Responses usage");
    terminal = undefined;
    streamError = "usage_record_failed";
  }
  if (terminal) {
    try {
      await save(terminal.response);
    } catch {
      request.log.error({ requestId: id }, "Could not store streaming response");
      terminal = undefined;
      streamError = "response_storage_failed";
    }
  }
  if (!raw.destroyed) {
    const event = terminal ?? { type: "error", code: streamError, message: "The stream could not be completed.", param: null, sequence_number: sequence + 1 };
    raw.end(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }
}
