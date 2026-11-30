import assert from "node:assert/strict";
import { test } from "node:test";
import { targets, verifyLive, type Provider } from "../src/verification/live.js";

const key = `cn_${"A".repeat(43)}`;
const id = "e4c5be2c-949d-490d-873d-f16088c3ef42";
const base = "http://127.0.0.1:3000";
const cases = {
  openai: {
    model: "chat/primary",
    usage: { input_tokens: 10, output_tokens: 1, cached_input_tokens: 0 },
    type: "text/event-stream; charset=utf-8",
    result: 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
  },
  seedream: {
    model: "image/primary", usage: { generated_images: 1 }, type: "application/json",
    result: JSON.stringify({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/uNUAAAAASUVORK5CYII=" }] }),
  },
  elevenlabs: {
    model: "voice/primary", usage: { character_cost: 6 }, type: "audio/mpeg", result: "ID3-test-bytes",
  },
} as const;

function gateway(provider: Provider, options: { payer?: string; status?: number; cost?: string | null; storage?: string; wrongId?: boolean } = {}) {
  const target = targets[provider];
  const fixture = cases[provider];
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), `Bearer ${key}`);
    assert.equal(init?.redirect, "error");
    calls.push(`${method} ${path}`);
    if (path === "/v1/models") return Response.json({ data: [{
      id: fixture.model, owned_by: provider, capability: target.capability, payer: options.payer ?? "company",
      available: true, voice: "narrator-ko",
    }] });
    if (path === "/ready") return Response.json({ storage: options.storage ?? "ready" });
    if (path === target.path) {
      assert.equal(method, "POST");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, fixture.model);
      if (provider === "openai") {
        assert.equal(body.max_completion_tokens, 32);
        assert.equal(body.stream_options.include_usage, true);
      } else {
        assert.match(headers.get("idempotency-key") ?? "", /^connector-verify-/);
        if (provider === "seedream") assert.equal(body.n, 1);
        else assert.equal(body.voice, "narrator-ko");
      }
      return new Response(fixture.result, { status: options.status ?? 200,
        headers: { "content-type": fixture.type, [target.idHeader]: id } });
    }
    assert.equal(path, "/v1/usage");
    return Response.json({ data: [{
      id: options.wrongId ? "unrelated-request" : id, provider, capability: target.capability, payer: "company",
      state: "settled", usage: fixture.usage, confirmed_microusd: null,
      calculated_microusd: options.cost === undefined ? "42" : options.cost,
    }] });
  };
  return { request, calls };
}

for (const provider of Object.keys(cases) as Provider[]) {
  test(`live check and one ${provider} request validate the gateway contract without real charges`, async () => {
    const fixture = cases[provider];
    const target = targets[provider];
    const options = { provider, base, key, model: fixture.model };
    const stub = gateway(provider);
    assert.deepEqual(await verifyLive({ ...options, mode: "check" }, stub.request),
      { provider, model: fixture.model, status: "ready" });
    const preflight = provider === "openai" ? ["GET /v1/models"] : ["GET /v1/models", "GET /ready"];
    assert.deepEqual(stub.calls, preflight);

    stub.calls.length = 0;
    assert.deepEqual(await verifyLive({ ...options, mode: "run" }, stub.request), {
      provider, model: fixture.model, status: "verified", request_id: id, usage: fixture.usage,
      calculated_microusd: "42", confirmed_microusd: null,
    });
    assert.deepEqual(stub.calls, [...preflight, `POST ${target.path}`, "GET /v1/usage"]);
  });
}

test("preflight rejects non-loopback origins, BYOK, and unavailable media before charging", async () => {
  const options = { provider: "seedream", mode: "run", base, key, model: cases.seedream.model } as const;
  const byok = gateway("seedream", { payer: "byok" });
  await assert.rejects(verifyLive({ ...options, base: "https://example.com" }, byok.request), /loopback/);
  assert.deepEqual(byok.calls, []);
  await assert.rejects(verifyLive(options, byok.request), /not available on a company connection/);
  assert.deepEqual(byok.calls, ["GET /v1/models"]);
  const notReady = gateway("seedream", { storage: "unavailable" });
  await assert.rejects(verifyLive(options, notReady.request), /No generation was submitted/);
  assert.deepEqual(notReady.calls, ["GET /v1/models", "GET /ready"]);
});

test("charged attempts are never retried and missing costs or unrelated rows fail verification", async () => {
  const options = { provider: "openai", mode: "run", base, key, model: cases.openai.model } as const;
  for (const [settings, message] of [
    [{ status: 504 }, /HTTP 504/], [{ cost: null }, /do not assume the request was free/], [{ wrongId: true }, /No matching/],
  ] as const) {
    const stub = gateway("openai", settings);
    await assert.rejects(verifyLive(options, stub.request), (error: Error) =>
      message.test(error.message) && error.message.includes(id) && error.message.includes("may have been billed"));
    assert.equal(stub.calls.filter((call) => call.startsWith("POST ")).length, 1);
  }
});
