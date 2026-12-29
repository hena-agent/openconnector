import type { Pool } from "pg";
import { resolveCredential } from "../byok.js";
import type { ByokReader } from "../byok.js";
import { defaultProviders } from "../providers/registry.js";
import type { GeneratedMedia, ProviderAdapter, ProviderRegistry } from "../providers/contracts.js";
import { decryptCredential } from "../secrets.js";
import { requireActiveByok } from "../store.js";
import { assetKey } from "./assets.js";
import type { AssetStore } from "./assets.js";
import { claimJob, finishJob } from "./store.js";
import type { MediaInput } from "./store.js";

export async function processNextJob(options: {
  pool: Pool; key: Buffer; assets: AssetStore; request?: typeof fetch; byokReader?: ByokReader; providers?: ProviderRegistry;
}) {
  const { pool, key, assets, request = fetch, providers = defaultProviders } = options;
  const job = await claimJob(pool);
  if (!job) return false;

  let generate: BoundGenerator;
  let credential = "";
  try {
    const input: MediaInput = JSON.parse(decryptCredential(key, `media-job:${job.id}`, job.encrypted_input));
    if (input.capability !== job.capability) throw new Error();
    const adapter = providers.get(job.provider);
    if (job.provider === "openai-chatgpt") {
      if (!job.key_active || !adapter?.subscriptionImage || input.capability !== "image" || job.payer !== "company") throw new Error();
      const run = await adapter.subscriptionImage.connect(job.project_id, job.connection_id, job.provider_model, AbortSignal.timeout(15_000));
      generate = (_, signal) => run(input, request, signal);
    } else {
      generate = bindGenerator(adapter, input, job.provider_model, request);
      const scope = { workspaceId: job.workspace_id, projectId: job.project_id, connectionId: job.connection_id, provider: job.provider };
      credential = await resolveCredential(options.byokReader, scope, job.payer, job.credential,
        (ciphertext) => decryptCredential(key, job.connection_id, ciphertext));
      if (job.payer === "byok") await requireActiveByok(pool, job.project_id, job.connection_id);
    }
  } catch {
    await finishJob(pool, job.id, { error: "invalid_connection", notSent: true });
    return true;
  }

  let generated: GeneratedMedia;
  const signal = AbortSignal.timeout(job.provider === "openai-chatgpt" ? 220_000 : 120_000);
  try {
    generated = await generate(credential, signal);
  } catch {
    generated = { error: signal.aborted ? "provider_timeout" : "provider_unavailable" };
  }
  const billing = {
    usage: generated.usage, calculated: generated.units === undefined || job.unit_rate === null ? null : BigInt(generated.units) * BigInt(job.unit_rate),
    upstreamId: generated.upstreamId, reportedModel: generated.reportedModel,
  };
  if (!generated.asset) {
    await finishJob(pool, job.id, { ...billing, error: generated.error ?? "invalid_provider_output" });
    return true;
  }
  const { contentType, data } = generated.asset;
  try {
    await assets.put(assetKey(job.project_id, job.id), contentType, data);
  } catch {
    await finishJob(pool, job.id, { ...billing, error: "result_storage_failed" });
    return true;
  }
  await finishJob(pool, job.id, { ...billing, result: { contentType, bytes: data.length } });
  return true;
}

type BoundGenerator = (credential: string, signal: AbortSignal) => Promise<GeneratedMedia>;

function bindGenerator(adapter: ProviderAdapter | undefined, input: MediaInput, model: string, request: typeof fetch): BoundGenerator {
  if (input.capability === "image" && adapter?.image) {
    const generate = adapter.image;
    return (credential, signal) => generate(input, model, credential, request, signal);
  }
  if (input.capability === "speech" && adapter?.speech) {
    const generate = adapter.speech;
    return (credential, signal) => generate(input, model, credential, request, signal);
  }
  throw new Error("Provider does not support the queued capability");
}
