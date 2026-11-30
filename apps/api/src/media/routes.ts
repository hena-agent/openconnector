import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { assetKey } from "./assets.js";
import type { AssetStore } from "./assets.js";
import { enqueue, findJob, IdempotencyConflict, MediaInputTooLong, MediaModelNotFound, VoiceNotFound } from "./store.js";
import type { Job, MediaRequest } from "./store.js";
import type { ProjectAuth } from "../store.js";
import type { ProviderRegistry } from "../providers/contracts.js";

const uuid = { type: "string", pattern: "^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" };
const idempotencyHeader = "idempotency-key";
const model = { type: "string", minLength: 1, maxLength: 200, description: "Omit to use the project default for this capability." };
const prompt = { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" };
const speechInput = { type: "string", minLength: 1, maxLength: 5000, pattern: "\\S" };
const voice = { type: "string", minLength: 1, maxLength: 100, description: "A project voice alias; omit to use the model's configured voice." };
type ImageBody = { model?: string; prompt: string; response_format?: "b64_json" | "url" };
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
    const auth = await getAuth(request, reply);
    if (!auth) return reply;
    if (!assets) return failure(reply, 503, "media_not_configured", "Media storage is not configured.");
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
        const status = code === "provider_rejected_input" ? 400 : code === "provider_rate_limit" ? 429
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
  const submitErrors = { ...errors, 402: errorSchema, 409: errorSchema, 413: errorSchema, 415: errorSchema, 429: errorSchema };
  const submission = {
    security,
    headers: { ...idempotencyHeaders, required: [idempotencyHeader] },
    response: { ...submitErrors, 202: jobSchema },
  };
  app.post<{ Body: ImageBody }>("/v1/jobs/images", {
    schema: {
      ...submission, description: "Queue one Seedream image from a text prompt at 2048×2048. Returns a job, not an OpenAI-format result.",
      body: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: { model, prompt },
      },
    },
  }, async (request, reply) => submit(request, reply, { capability: "image", model: request.body.model, prompt: request.body.prompt }));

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
  app.post<{ Body: ImageBody }>("/v1/images/generations", {
    schema: {
      ...compatibility,
      description: "OpenAI-style image generation: one Seedream 2048×2048 image. Returns b64_json or a short-lived URL.",
      body: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: { model, prompt, n: { const: 1 }, size: { enum: ["auto", "2048x2048"] },
          response_format: { enum: ["b64_json", "url"] }, stream: { const: false } },
      },
      response: {
        ...compatibleErrors,
        200: { type: "object", required: ["created", "data"], properties: {
          created: { type: "integer" },
          data: { type: "array", items: { type: "object", properties: { url: { type: "string" }, b64_json: { type: "string" } } } },
        } },
      },
    },
  }, async (request, reply) => submit(request, reply,
    { capability: "image", model: request.body.model, prompt: request.body.prompt }, request.body.response_format ?? "b64_json"));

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
