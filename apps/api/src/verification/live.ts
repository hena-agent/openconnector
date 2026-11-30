import { randomUUID } from "node:crypto";

export const targets = {
  openai: { capability: "chat", path: "/v1/chat/completions", idHeader: "x-connector-request-id" },
  seedream: { capability: "image", path: "/v1/images/generations", idHeader: "x-connector-job-id" },
  elevenlabs: { capability: "speech", path: "/v1/audio/speech", idHeader: "x-connector-job-id" },
} as const;
export type Provider = keyof typeof targets;
type Model = { id: string; owned_by: string; capability: string; payer: string; available: boolean; voice?: string };
type Entry = {
  id: string; provider: string; capability: string; payer: string; state: string;
  usage: Record<string, unknown> | null; calculated_microusd: string | null; confirmed_microusd: string | null;
};
export class VerificationError extends Error {}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const micros = (value: unknown): value is string => typeof value === "string" && /^\d{1,20}$/.test(value);

export async function verifyLive(options: {
  provider: Provider; mode: "check" | "run"; base: string; key: string; model: string;
}, request: typeof fetch = fetch) {
  const { provider, mode, model, key } = options;
  const target = targets[provider];
  let base: URL;
  try { base = new URL(options.base); } catch { throw new VerificationError("Invalid gateway URL."); }
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password ||
    base.pathname !== "/" || base.search || base.hash) {
    throw new VerificationError("Use a loopback gateway origin such as http://127.0.0.1:3000 (without /v1).");
  }
  if (!/^cn_[A-Za-z0-9_-]{43}$/.test(key)) throw new VerificationError("Set CONNECTOR_API_KEY to a test project key.");
  if (!model || model.length > 200) throw new VerificationError("Pass the exact model alias or ID.");

  async function call(path: string, init: RequestInit = {}, timeout = 5000) {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${key}`);
    return request(new URL(path, base), { ...init, headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
  }

  const models = await call("/v1/models");
  if (models.status !== 200) throw new VerificationError(`Model preflight failed (HTTP ${models.status}).`);
  const { data } = await models.json() as { data: Model[] };
  const selected = data.find((entry) => entry.id === model);
  if (!selected || selected.owned_by !== provider || selected.capability !== target.capability ||
    selected.payer !== "company" || selected.available !== true || (provider === "elevenlabs" && !selected.voice)) {
    throw new VerificationError("The specified model is not available on a company connection for this provider.");
  }
  if (provider !== "openai") {
    const ready = await call("/ready");
    if (ready.status !== 200 || (await ready.json()).storage !== "ready") {
      throw new VerificationError("Media storage is not ready. No generation was submitted.");
    }
  }
  if (mode === "check") return { provider, model, status: "ready" };

  const payload = provider === "openai" ? {
    model, messages: [{ role: "user", content: "Reply with the single word OK." }],
    stream: true, stream_options: { include_usage: true }, max_completion_tokens: 32,
  } : provider === "seedream" ? {
    model, prompt: "One blue square on a plain white background.", n: 1, size: "2048x2048", response_format: "b64_json",
  } : { model, input: "안녕하세요.", voice: selected.voice, response_format: "mp3" };
  let id: string | null = null;
  try {
    const headers = new Headers({ "content-type": "application/json" });
    if (provider !== "openai") headers.set("idempotency-key", `connector-verify-${randomUUID()}`);
    const result = await call(target.path, { method: "POST", headers, body: JSON.stringify(payload) }, 165_000);
    const reported = result.headers.get(target.idHeader);
    id = reported && uuid.test(reported) ? reported : null;
    if (result.status !== 200) {
      await result.body?.cancel();
      throw new VerificationError(`Generation returned HTTP ${result.status}.`);
    }
    if (!id) {
      await result.body?.cancel();
      throw new VerificationError("Gateway did not return a request or job ID.");
    }

    await verifyResult(provider, result);
    const ledger = await call("/v1/usage");
    if (ledger.status !== 200) throw new VerificationError(`Usage lookup returned HTTP ${ledger.status}.`);
    const { data: entries } = await ledger.json() as { data: Entry[] };
    const row = entries.find((entry) => entry.id === id);
    if (!row || row.provider !== provider || row.capability !== target.capability || row.payer !== "company") {
      throw new VerificationError("No matching company usage entry.");
    }
    if (row.state !== "settled") throw new VerificationError("Usage has not settled.");
    const usage = expectedUnits(provider, row.usage);
    if (!usage || !micros(row.calculated_microusd) ||
      !(row.confirmed_microusd === null || micros(row.confirmed_microusd))) {
      throw new VerificationError("Usage units or calculated cost are missing; do not assume the request was free.");
    }
    return {
      provider, model, status: "verified", request_id: id, usage, calculated_microusd: row.calculated_microusd,
      confirmed_microusd: row.confirmed_microusd,
    };
  } catch (error) {
    const detail = error instanceof VerificationError ? error.message : "The response or usage could not be verified.";
    throw new VerificationError(`${detail}${id ? ` Request or job ID: ${id}.` : ""} Check the console before rerunning; the call may have been billed.`);
  }
}

async function verifyResult(provider: Provider, response: Response) {
  const type = response.headers.get("content-type")?.split(";")[0];
  if (provider === "openai" && type === "text/event-stream") {
    const data = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (data.pop() === "[DONE]" && data.map((event) => JSON.parse(event))
      .some((chunk) => chunk.choices?.some((choice: { delta?: { content?: string } }) => choice.delta?.content?.trim()))) return;
  } else if (provider === "seedream" && type === "application/json") {
    const { data } = await response.json();
    if (Array.isArray(data) && data.length === 1 && typeof data[0]?.b64_json === "string") {
      const image = Buffer.from(data[0].b64_json, "base64");
      if (image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ||
        image.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ||
        (image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP")) return;
    }
  } else if (provider === "elevenlabs" && type === "audio/mpeg") {
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length > 10 && (audio.toString("ascii", 0, 3) === "ID3" ||
      (audio[0] === 0xff && (audio[1] & 0xe0) === 0xe0))) return;
  }
  await response.body?.cancel().catch(() => undefined);
  throw new VerificationError("The response did not contain the expected text stream, image, or MP3.");
}

function expectedUnits(provider: Provider, usage: Entry["usage"]) {
  if (!usage) return;
  if (provider === "openai" && integer(usage.input_tokens) && integer(usage.output_tokens)) {
    return { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
      cached_input_tokens: integer(usage.cached_input_tokens) ? usage.cached_input_tokens : null };
  }
  if (provider === "seedream" && usage.generated_images === 1) return { generated_images: 1 };
  if (provider === "elevenlabs" && integer(usage.character_cost)) return { character_cost: usage.character_cost };
}
