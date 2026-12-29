import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { assetKey } from "./assets.js";
import type { AssetStore } from "./assets.js";
import { enqueue, findJob, IdempotencyConflict, MediaInputTooLong, MediaModelNotFound, VoiceNotFound } from "./store.js";
import { ImageDisabled, UnsupportedImageOption, type ImageInput, type Job, type MediaRequest } from "./store.js";
import { referenceImage } from "../providers/chatgpt-images.js";
import type { ProjectAuth } from "../store.js";
import type { ProviderRegistry } from "../providers/contracts.js";

const uuid = { type: "string", pattern: "^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" };
const idempotencyHeader = "idempotency-key";
const model = { type: "string", minLength: 1, maxLength: 200, description: "Omit to use the project default for this capability." };
const prompt = { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" };
const speechInput = { type: "string", minLength: 1, maxLength: 5000, pattern: "\\S" };
const voice = { type: "string", minLength: 1, maxLength: 100, description: "A project voice alias; omit to use the model's configured voice." };
type ImageBody = Omit<ImageInput, "capability"> & { model?: string; response_format?: "b64_json" | "url" };
const imageOptions = {
  model, prompt, n: { const: 1 },
  size: { enum: ["auto", "2048x2048", "1024x1024", "1536x1024", "1024x1536"] },
  quality: { enum: ["auto", "low", "medium", "high"] },
  output_format: { enum: ["png", "jpeg", "webp"] },
};
const references = { type: "array", minItems: 1, maxItems: 5, items: { type: "string", pattern: "^data:image/(png|jpeg|webp);base64," } };
const editLimit = 12 * 1024 * 1024;
type SpeechBody = { model?: string; input: string; voice?: string };
const jobSchema = {
  type: "object", required: ["id", "capability", "status", "created_at", "finished_at", "error", "result"],
  properties: {
    id: uuid,
    capability: { type: "string", enum: ["image", "speech"] },
    status: { type: "string", enum: ["queued", "running", "succeeded", "failed"] },
    created_at: { type: "string", format: "date-time" },
    finished_at: { type: "string", format: "date-time", nullable: true },
    error: {
      type: "object", nullable: true, required: ["code"],
      properties: { code: { type: "string" } },
    },
    result: {
      type: "object", nullable: true, required: ["url", "expires_at", "content_type", "bytes"],
      properties: {
        url: { type: "string" }, expires_at: { type: "string", format: "date-time" },
        content_type: { type: "string" }, bytes: { type: "integer" },
      },
    },
  },
};

export function registerMediaRoutes(app: FastifyInstance, options: {
  pool: Pool;
  encryptionKey: Buffer;
  assets?: AssetStore;
  byokEnabled: boolean;
  providers: ProviderRegistry;
  getAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<ProjectAuth | null>;
  failure: (reply: FastifyReply, status: number, code: string, message: string) => FastifyReply;
  errorSchema: object;
}) {
  const { pool, encryptionKey, assets, getAuth, failure, errorSchema } = options;
  const security = [{ projectKey: [] }];
  const authenticated = new WeakMap<FastifyRequest, ProjectAuth>();
  async function authorizeUpload(request: FastifyRequest, reply: FastifyReply) {
    const auth = await getAuth(request, reply);
    if (!auth) return reply;
    authenticated.set(request, auth);
  }
  const errors = { 400: errorSchema, 401: errorSchema, 404: errorSchema, 500: errorSchema, 503: errorSchema };

  async function present(job: Job) {
    let result = null;
    if (job.status === "succeeded" && assets) {
      const signed = await assets.sign(assetKey(job.project_id, job.id));
      result = { url: signed.url, expires_at: signed.expiresAt, content_type: job.content_type, bytes: job.byte_length };
    }
    return {
      id: job.id, capability: job.capability, status: job.status, created_at: job.created_at,
      finished_at: job.finished_at, error: job.error_code ? { code: job.error_code } : null, result,
    };
  }

  async function submit(request: FastifyRequest, reply: FastifyReply, input: MediaRequest, result?: "b64_json" | "url" | "mp3") {
    const auth = authenticated.get(request) ?? await getAuth(request, reply);
    if (!auth) return reply;
    if (!assets) return failure(reply, 503, "media_not_configured", "Media storage is not configured.");
    if (input.capability === "image" && input.images && !request.headers["content-type"]?.startsWith("multipart/form-data")) {
      try {
        input.images = await Promise.all(input.images.map(referenceImage));
      } catch {
        return failure(reply, 400, "invalid_image", "Expected a static PNG, JPEG or WebP reference image.");
      }
    }
    try {
      const key = (request.headers[idempotencyHeader] as string | undefined) ?? randomUUID();
      if (result) reply.header("x-should-retry", "false");
      const job = await enqueue(pool, encryptionKey, auth, key, input, options.providers, options.byokEnabled);
      if (result) {
        reply.header("x-connector-job-id", job.id).header("cache-control", "no-store");
        return waitForMedia(reply, auth, job, result, assets);
      }
      return reply.code(202).header("location", `/v1/jobs/${job.id}`).header("cache-control", "no-store").send(await present(job));
    } catch (error) {
      if (error instanceof ImageDisabled) return failure(reply, 403, "chatgpt_images_disabled", "ChatGPT images are disabled for this project.");
      if (error instanceof UnsupportedImageOption) return failure(reply, 400, "unsupported_feature", "This image model does not support the requested options.");
      if (error instanceof IdempotencyConflict) return failure(reply, 409, "idempotency_conflict", "This key was used for a different request.");
      if (error instanceof MediaModelNotFound) return failure(reply, 404, "model_not_found", "No matching model is enabled for this project.");
      if (error instanceof VoiceNotFound) return failure(reply, 404, "voice_not_found", "This voice alias is not enabled for the model.");
      if (error instanceof MediaInputTooLong) return failure(reply, 400, "input_too_long", "The input exceeds the configured limit for this speech model.");
      throw error;
    }
  }

  async function waitForMedia(
    reply: FastifyReply, auth: ProjectAuth, job: Job, result: "b64_json" | "url" | "mp3", store: AssetStore,
  ) {
    const close = new AbortController();
    const cancel = () => close.abort();
    const signal = AbortSignal.any([close.signal, AbortSignal.timeout(150_000)]);
    reply.raw.once("close", cancel);
    try {
      if (reply.raw.destroyed) return reply.hijack();
      while (job.status === "queued" || job.status === "running") {
        await delay(350, undefined, { signal });
        const current = await findJob(pool, auth, job.id);
        if (!current) return failure(reply, 404, "job_not_found", "The job does not exist.");
        job = current;
      }
      if (job.status === "failed") {
        const code = job.error_code ?? "generation_failed";
        const status = code === "provider_rejected_input" ? 400 : code === "provider_rate_limit" || code === "chatgpt_usage_limit_reached" ? 429
          : code === "chatgpt_reauth_required" ? 503 : code === "image_generation_unavailable" ? 403
          : code === "queue_expired" || code === "provider_timeout" ? 504 : 502;
        return failure(reply, status, code, "The generation could not be completed.");
      }
      const object = assetKey(job.project_id, job.id);
      if (result === "url") {
        const signed = await store.sign(object);
        return reply.send({ created: Math.floor(job.created_at.getTime() / 1000), data: [{ url: signed.url }] });
      }
      let data: Buffer;
      try {
        data = await store.read(object, job.byte_length ?? 0, signal);
      } catch {
        if (close.signal.aborted || signal.aborted) signal.throwIfAborted();
        return failure(reply, 502, "result_storage_failed", "The generated media could not be retrieved.");
      }
      if (reply.raw.destroyed) return reply.hijack();
      if (result === "mp3") return reply.type("audio/mpeg").send(data);
      return reply.send({ created: Math.floor(job.created_at.getTime() / 1000), data: [{ b64_json: data.toString("base64") }] });
    } catch (error) {
      if (close.signal.aborted || reply.raw.destroyed) return reply.hijack();
      if (signal.aborted) return failure(reply, 504, "job_wait_timeout", "The job is still tracked. Check its status using x-connector-job-id.");
      throw error;
    } finally {
      reply.raw.off("close", cancel);
    }
  }

  const idempotencyHeaders = {
    type: "object",
    properties: {
      [idempotencyHeader]: {
        type: "string", pattern: "^[A-Za-z0-9._-]{1,100}$",
        description: "Project-scoped request key. Reuse it only when resending the same generation.",
      },
    },
  };
  const submitErrors = { ...errors, 402: errorSchema, 403: errorSchema, 409: errorSchema, 413: errorSchema, 415: errorSchema, 429: errorSchema };
  const submission = {
    security,
    headers: { ...idempotencyHeaders, required: [idempotencyHeader] },
    response: { ...submitErrors, 202: jobSchema },
  };
  function imageRequest(body: ImageBody): MediaRequest {
    // Stable ordering and unchanged fingerprints for existing prompt-only jobs.
    return { capability: "image", model: body.model, prompt: body.prompt, size: body.size === "auto" ? undefined : body.size,
      quality: body.quality, output_format: body.output_format, images: body.images };
  }
  app.post<{ Body: ImageBody }>("/v1/jobs/images", {
    onRequest: authorizeUpload,
    bodyLimit: editLimit,
    schema: {
      ...submission, description: "Queue one image. Seedream: auto or 2048x2048. Experimental ChatGPT Device OAuth: quality, size, output_format and optional images (1–5 inline data URLs for editing). 12 MiB total body limit.",
      body: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: { ...imageOptions, images: references },
      },
    },
  }, async (request, reply) => submit(request, reply, imageRequest(request.body)));

  app.post<{ Body: SpeechBody }>("/v1/jobs/speech", {
    schema: {
      ...submission, description: "Queue ElevenLabs text-to-speech and return a job. Successful jobs produce an MP3.",
      body: {
        type: "object", additionalProperties: false, required: ["input"],
        properties: {
          model, input: speechInput, voice,
        },
      },
    },
  }, async (request, reply) => submit(request, reply, { capability: "speech", model: request.body.model, input: request.body.input, voice: request.body.voice }));

  const compatibility = { security, headers: idempotencyHeaders };
  const compatibleErrors = { ...submitErrors, 502: errorSchema, 504: errorSchema };
  const imageResponse = {
    ...compatibleErrors,
    200: { type: "object", required: ["created", "data"], properties: {
      created: { type: "integer" },
      data: { type: "array", items: { type: "object", properties: { url: { type: "string" }, b64_json: { type: "string" } } } },
    } },
  };
  const syncOptions = { ...imageOptions, response_format: { enum: ["b64_json", "url"] }, stream: { const: false } };
  const syncImage = (request: FastifyRequest<{ Body: ImageBody }>, reply: FastifyReply) =>
    submit(request, reply, imageRequest(request.body), request.body.response_format ?? "b64_json");
  app.post<{ Body: ImageBody }>("/v1/images/generations", {
    schema: {
      ...compatibility,
      description: "One image as b64_json or a short-lived URL. Seedream: auto or 2048x2048 only. Experimental Device OAuth: explicit image alias, size, quality, local output_format conversion. 403 disabled, 429 subscription limit, 503 reauthentication required.",
      body: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: syncOptions,
      },
      response: imageResponse,
    },
  }, syncImage);

  app.register(async edits => {
    edits.addContentTypeParser("multipart/form-data", { parseAs: "buffer", bodyLimit: editLimit }, async (req: FastifyRequest, bytes: Buffer) => {
      try {
        const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": req.headers["content-type"]! } }).formData();
        const fields: Record<string, unknown> = Object.create(null);
        const images: string[] = [];
        for (const [key, value] of form) {
          if (key === "image" || key === "image[]") {
            if (typeof value === "string" || images.length >= 5) throw new Error();
            images.push(await referenceImage(value));
          } else {
            if (typeof value !== "string" || !Object.hasOwn(syncOptions, key) || Object.hasOwn(fields, key)) throw new Error();
            fields[key] = key === "n" && value === "1" ? 1 : key === "stream" && value === "false" ? false : value;
          }
        }
        return { ...fields, images };
      } catch {
        return {}; // Reject malformed multipart through the same required-field schema.
      }
    });
    const editSchema = { type: "object", required: ["model", "prompt", "images"], additionalProperties: false,
      properties: { ...syncOptions, images: references } };
    edits.post<{ Body: ImageBody }>("/v1/images/edits", {
      onRequest: authorizeUpload,
      bodyLimit: editLimit,
      config: { swaggerTransform: ({ schema, url }) => ({
        url, schema: { ...schema, body: { content: {
          "application/json": { schema: editSchema },
          "multipart/form-data": { schema: { type: "object", additionalProperties: false,
            required: ["model", "prompt", "image"], properties: { ...syncOptions, image: { type: "string", format: "binary" } } } },
        } } },
      }) },
      schema: { ...compatibility, description: "Experimental ChatGPT image edit. Send multipart image or image[] files (OpenAI SDK), or JSON images with inline data URLs. 1–5 static PNG/JPEG/WebP images, 12 MiB total.",
        body: editSchema, response: imageResponse },
    }, syncImage);
  });

  app.post<{ Body: SpeechBody }>("/v1/audio/speech", {
    schema: {
      ...compatibility,
      description: "OpenAI-style text-to-speech: returns raw MP3 bytes produced by ElevenLabs.",
      body: {
        type: "object", additionalProperties: false, required: ["input"],
        properties: { model, voice, input: speechInput, response_format: { const: "mp3" }, stream_format: { const: "audio" } },
      },
      response: {
        ...compatibleErrors,
        200: { description: "MP3 audio", content: { "audio/mpeg": { schema: { type: "string", format: "binary" } } } },
      },
    },
  }, async (request, reply) => submit(request, reply,
    { capability: "speech", model: request.body.model, input: request.body.input, voice: request.body.voice }, "mp3"));

  app.get<{ Params: { id: string } }>("/v1/jobs/:id", {
    schema: {
      security, description: "Get a project job. Successful results have a download URL valid for five minutes.",
      params: { type: "object", required: ["id"], properties: { id: uuid } },
      response: { ...errors, 200: jobSchema },
    },
  }, async (request, reply) => {
    const auth = await getAuth(request, reply);
    if (!auth) return reply;
    const job = await findJob(pool, auth, request.params.id);
    if (!job) return failure(reply, 404, "job_not_found", "The job does not exist.");
    if (job.status === "succeeded" && !assets) return failure(reply, 503, "media_not_configured", "Media storage is not configured.");
    return reply.header("cache-control", "no-store").send(await present(job));
  });
}
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
