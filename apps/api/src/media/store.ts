import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { ConnectionUnavailable } from "../byok.js";
import type { ProviderId } from "../byok.js";
import type { ProviderRegistry } from "../providers/contracts.js";
import { encryptCredential } from "../secrets.js";
import { ensureBudget, ensureByokQuota, lockBudget, transaction } from "../store.js";
import type { ProjectAuth } from "../store.js";

export type ImageInput = {
  capability: "image"; prompt: string; size?: string; quality?: "auto" | "low" | "medium" | "high";
  output_format?: "png" | "jpeg" | "webp"; images?: string[];
};
export type MediaRequest =
  | (ImageInput & { model?: string })
  | { capability: "speech"; model?: string; input: string; voice?: string };

export type MediaInput =
  | ImageInput
  | { capability: "speech"; input: string; voiceId: string; maxUnits: number };

export type MediaUsage =
  | { generated_images: number | null; image_size: string | null; output_tokens: number | null; input_images: number | null }
  | { input_characters: number; character_cost: number | null; reservation_exceeded: boolean | null };

export class IdempotencyConflict extends Error {}
export class ImageDisabled extends Error {}
export class UnsupportedImageOption extends Error {}
export class MediaModelNotFound extends Error {}
export class VoiceNotFound extends Error {}
export class MediaInputTooLong extends Error {}

export interface Job {
  id: string;
  project_id: string;
  capability: MediaRequest["capability"];
  status: "queued" | "running" | "succeeded" | "failed";
  error_code: string | null;
  content_type: string | null;
  byte_length: number | null;
  created_at: Date;
  finished_at: Date | null;
}

interface MediaRoute {
  provider: ProviderId;
  provider_model: string;
  price_version: string;
  payer: "company" | "byok";
  connection_id: string;
  unit_rate: string | null;
  max_text_length: number | null;
  max_units_per_byte: number | null;
  voice_alias: string | null;
  voice_id: string | null;
  available: boolean;
}

export async function enqueue(
  pool: Pool, encryptionKey: Buffer, auth: ProjectAuth, idempotencyKey: string, request: MediaRequest,
  providers: ProviderRegistry, byokEnabled = false,
): Promise<Job> {
  const fingerprint = createHmac("sha256", encryptionKey)
    .update("media-idempotency-v1\0")
    .update(JSON.stringify([auth.project_id, idempotencyKey, request]))
    .digest("hex");
  return transaction(pool, async (client) => {
    const limits = await lockBudget(client, auth);
    const { rows: [existing] } = await client.query<Job & { input_fingerprint: string }>(`
      SELECT * FROM media_jobs WHERE workspace_id = $1 AND project_id = $2 AND idempotency_key = $3
    `, [auth.workspace_id, auth.project_id, idempotencyKey]);
    if (existing) {
      if (existing.input_fingerprint !== fingerprint) throw new IdempotencyConflict();
      return existing;
    }
    const { rows: [route] } = await client.query<MediaRoute>(`
      SELECT m.*, c.payer, c.id AS connection_id, (c.disabled_at IS NULL AND c.credential IS NOT NULL) AS available
      FROM effective_project_models m
      JOIN connections c ON (c.workspace_id, c.id, c.provider) = (m.workspace_id, coalesce(m.byok_connection_id, m.connection_id), m.provider)
      WHERE m.workspace_id = $1 AND m.effective_project_id = $2 AND m.capability = $3
        AND (CASE WHEN $4::text IS NULL THEN m.effective_is_default ELSE m.alias = $4
          OR (m.provider <> 'openai-chatgpt' AND m.provider_model = $4) END)
      ORDER BY (m.alias = $4) DESC NULLS LAST LIMIT 1
    `, [auth.workspace_id, auth.project_id, request.capability, request.model ?? null]);
    if (!route) throw new MediaModelNotFound();
    const subscription = route.provider === "openai-chatgpt";
    const adapter = providers.get(route.provider);
    if (subscription && (request.capability !== "image" || !adapter?.subscriptionImage?.allowed(auth.project_id))) throw new ImageDisabled();
    if (!route.available || (!subscription && !adapter?.[request.capability]) || (route.payer === "byok" && !byokEnabled)) {
      throw new ConnectionUnavailable();
    }
    let input: MediaInput;
    let maxUnits: number;
    if (request.capability === "speech") {
      if (!route.voice_id || (request.voice !== undefined && request.voice !== route.voice_alias)) throw new VoiceNotFound();
      if ([...request.input].length > route.max_text_length!) throw new MediaInputTooLong();
      const inputBytes = Buffer.byteLength(request.input, "utf8");
      maxUnits = inputBytes * route.max_units_per_byte!;
      input = { capability: "speech", input: request.input, voiceId: route.voice_id, maxUnits };
    } else {
      maxUnits = 1;
      if (!subscription && (request.quality || request.output_format || request.images || (request.size && request.size !== "2048x2048"))) {
        throw new UnsupportedImageOption();
      }
      const { model: _model, ...image } = request;
      input = image;
    }
    const estimate = subscription ? null : BigInt(route.unit_rate!) * BigInt(maxUnits);
    const { month, day } = await ensureBudget(client, auth, limits, route.payer, estimate);
    if (route.payer === "byok") await ensureByokQuota(client, auth, route.connection_id, route.provider, day, maxUnits);
    const id = randomUUID();
    await client.query(`
      INSERT INTO requests (id,workspace_id,project_id,project_key_id,connection_id,payer,provider,
        provider_model,price_version,budget_month,reserved_microusd,capability,unit_rate,price_unit,quota_day,reserved_units)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    `, [
      id, auth.workspace_id, auth.project_id, auth.key_id, route.connection_id, route.payer, route.provider,
      route.provider_model, route.price_version, month, estimate,
      request.capability, route.unit_rate, request.capability === "image" ? "image" : "tts_character_cost",
      route.payer === "byok" ? day : null, route.payer === "byok" ? maxUnits : null,
    ]);
    const { rows: [job] } = await client.query<Job>(`
      INSERT INTO media_jobs (id,workspace_id,project_id,capability,idempotency_key,input_fingerprint,encrypted_input,queue_deadline)
      VALUES ($1,$2,$3,$4,$5,$6,$7,
        least(clock_timestamp() + interval '1 hour', (($8::date + interval '1 month') AT TIME ZONE 'UTC'),
          (($9::date + interval '1 day') AT TIME ZONE 'UTC')))
      RETURNING *
    `, [
      id, auth.workspace_id, auth.project_id, request.capability, idempotencyKey, fingerprint,
      encryptCredential(encryptionKey, `media-job:${id}`, JSON.stringify(input)), month, route.payer === "byok" ? day : null,
    ]);
    return job;
  });
}

export async function findJob(pool: Pool, auth: ProjectAuth, id: string): Promise<Job | undefined> {
  const { rows } = await pool.query<Job>(`
    SELECT id, project_id, capability, status, error_code, content_type, byte_length, created_at, finished_at
    FROM media_jobs WHERE workspace_id = $1 AND project_id = $2 AND id = $3
  `, [auth.workspace_id, auth.project_id, id]);
  return rows[0];
}

export interface Claim {
  id: string;
  key_active: boolean;
  project_id: string;
  workspace_id: string;
  encrypted_input: string;
  capability: MediaRequest["capability"];
  provider: MediaRoute["provider"];
  provider_model: string;
  connection_id: string;
  credential: string | null;
  payer: "company" | "byok";
  unit_rate: string | null;
}

export async function claimJob(pool: Pool): Promise<Claim | undefined> {
  // Never reclaim a running job. Its upstream request may already have been charged.
  const { rows } = await pool.query<Claim>(`
    WITH next AS (
      SELECT id, encrypted_input FROM media_jobs
      WHERE status = 'queued' AND queue_deadline > clock_timestamp()
      ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE media_jobs j SET status = 'running', lease_until = clock_timestamp() + interval '5 minutes', encrypted_input = NULL
    FROM next, requests r, connections c
    WHERE next.id = j.id AND r.id = j.id AND c.id = r.connection_id
    RETURNING j.id,j.project_id,j.workspace_id,j.capability,next.encrypted_input,r.provider,r.provider_model,r.connection_id,
      EXISTS (SELECT 1 FROM project_keys k WHERE k.id=r.project_key_id AND k.project_id=r.project_id AND k.revoked_at IS NULL) AS key_active,
      r.unit_rate,r.payer,CASE WHEN c.disabled_at IS NULL AND r.provider <> 'openai-chatgpt' THEN c.credential END AS credential
  `);
  return rows[0];
}

interface Finish {
  error?: string;
  result?: { contentType: string; bytes: number };
  usage?: MediaUsage | null;
  calculated?: bigint | null;
  upstreamId?: string | null;
  reportedModel?: string | null;
  notSent?: boolean;
}

async function finishLedger(client: PoolClient, id: string, outcome: Finish) {
  const amount = outcome.calculated ?? null;
  const state = outcome.notSent ? "not_sent" : amount === null ? "unconfirmed" : "settled";
  await client.query(`
    UPDATE requests SET state=CASE WHEN provider='openai-chatgpt' AND $4::jsonb IS NOT NULL THEN 'settled' ELSE $2 END,
      calculated_microusd=$3,usage=$4,upstream_request_id=$5,reported_model=$6,finished_at=now()
    WHERE id=$1 AND state='pending'
  `, [id, state, amount, outcome.usage ?? null, outcome.upstreamId ?? null, outcome.reportedModel ?? null]);
}

export async function finishJob(pool: Pool, id: string, outcome: Finish) {
  await transaction(pool, async (client) => {
    const update = await client.query(`
      UPDATE media_jobs SET status=$2,error_code=$3,content_type=$4,byte_length=$5,finished_at=now(),lease_until=NULL
      WHERE id=$1 AND status='running'
    `, [id, outcome.result ? "succeeded" : "failed", outcome.error ?? null, outcome.result?.contentType ?? null, outcome.result?.bytes ?? null]);
    if (update.rowCount) await finishLedger(client, id, outcome);
  });
}

export async function expireJobs(pool: Pool) {
  await transaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string; status: "queued" | "running" }>(`
      WITH expired AS (
        SELECT id,status FROM media_jobs
        WHERE (status='queued' AND queue_deadline<=clock_timestamp()) OR (status='running' AND lease_until<=clock_timestamp())
        ORDER BY created_at LIMIT 100 FOR UPDATE SKIP LOCKED
      )
      UPDATE media_jobs j SET status='failed',finished_at=now(),encrypted_input=NULL,lease_until=NULL,
        error_code=CASE expired.status WHEN 'queued' THEN 'queue_expired' ELSE 'worker_interrupted' END
      FROM expired WHERE j.id=expired.id RETURNING j.id,expired.status
    `);
    for (const job of rows) await finishLedger(client, job.id, { notSent: job.status === "queued" });
  });
}
