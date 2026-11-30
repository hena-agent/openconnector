import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import OpenAI from "openai";
import pg from "pg";
import { createApp } from "../src/app.js";
import { configureMedia, migrate, provision } from "../src/bootstrap.js";
import { assetKey, s3FromEnv } from "../src/media/assets.js";
import type { AssetStore } from "../src/media/assets.js";
import { claimJob, expireJobs } from "../src/media/store.js";
import { processNextJob } from "../src/media/worker.js";

const database = process.env.TEST_DATABASE_URL;
const s3Endpoint = process.env.TEST_S3_ENDPOINT;
const options = { skip: !database && "set TEST_DATABASE_URL to a PostgreSQL test database", timeout: 15_000 };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/uNUAAAAASUVORK5CYII=", "base64");
const mp3 = Buffer.from("ID3-example-bytes");

test("queues Seedream and ElevenLabs requests once, records usage, and exposes only project-owned results", options, async (t) => {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const db = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const encryptionKey = randomBytes(32);
  const files = new Map<string, { type: string; data: Buffer }>();
  const assets: AssetStore = {
    async put(key, type, data) { files.set(key, { type, data }); },
    async read(key) { return files.get(key)!.data; },
    async sign(key) {
      assert.ok(files.has(key));
      return { url: `https://storage.example/${key}?sig=example`, expiresAt: new Date("2030-01-01T00:05:00Z") };
    },
  };
  const app = await createApp({ pool, encryptionKey, assets });
  t.after(async () => {
    await app.close();
    await pool.end();
    try {
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await db.end();
    }
  });
  await db.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  const chat = {
    encryptionKey, providerKey: "fixture-openai-key", providerModel: "fixture-chat",
    alias: "chat/primary", priceVersion: "fixture-chat-price", contextLimit: 1000, outputLimit: 100,
    workspaceBudget: 1500n, projectBudget: 1500n, inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null,
  };
  const project = await provision(pool, chat);
  const other = await provision(pool, { ...chat, workspaceId: project.workspaceId });
  const seedream = {
    encryptionKey, projectId: project.projectId, provider: "seedream", providerKey: "fixture-image-key",
    providerModel: "fixture-image", alias: "image/hero", priceVersion: "fixture-image-price", unitRate: 1000n,
  } as const;
  await configureMedia(pool, seedream);
  await configureMedia(pool, { ...seedream, projectId: other.projectId });
  await configureMedia(pool, {
    encryptionKey, projectId: project.projectId, provider: "elevenlabs", providerKey: "fixture-audio-key",
    providerModel: "fixture-speech", alias: "voice/story", priceVersion: "fixture-voice-price", unitRate: 10n,
    voiceId: "mockVoice", voiceAlias: "narrator-ko", maxTextLength: 25, maxUnitsPerByte: 1,
  });

  const imagePath = "/v1/jobs/images";
  const speechPath = "/v1/jobs/speech";
  const post = (url: string, idempotency: string, payload: object, projectKey = project.projectKey) => app.inject({
    method: "POST", url, payload, headers: { authorization: `Bearer ${projectKey}`, "idempotency-key": idempotency },
  });
  const get = (url: string, projectKey = project.projectKey) => app.inject({ url, headers: { authorization: `Bearer ${projectKey}` } });
  const prompt = { prompt: "비공개 이미지 프롬프트", model: "image/hero" };
  const [first, second] = await Promise.all([post(imagePath, "image-1", prompt), post(imagePath, "image-1", prompt)]);
  assert.equal(first.statusCode, 202, first.body);
  assert.equal(second.statusCode, 202, second.body);
  const imageId = first.json().id;
  assert.equal(second.json().id, imageId);
  const location = `/v1/jobs/${imageId}`;
  assert.equal(first.headers.location, location);
  assert.equal(first.json().status, "queued");
  assert.equal((await post(imagePath, "image-1", { prompt: "different" })).statusCode, 409);
  assert.equal((await post(imagePath, "other-project", prompt, other.projectKey)).statusCode, 402);
  assert.equal((await get(location, other.projectKey)).statusCode, 404);
  assert.equal((await post(speechPath, "voice-invalid", { input: "안녕", voice: "missing" })).statusCode, 404);
  assert.equal((await post(speechPath, "voice-too-long", { input: "가".repeat(26) })).statusCode, 400);
  const voice = await post(speechPath, "voice-1", { input: "안녕", model: "voice/story", voice: "narrator-ko" });
  assert.equal(voice.statusCode, 202, voice.body);
  const voiceId = voice.json().id;
  const queued = await pool.query("SELECT encrypted_input FROM media_jobs ORDER BY created_at");
  assert.equal(queued.rowCount, 2);
  assert.doesNotMatch(JSON.stringify(queued.rows), /비공개|안녕/);
  const reserved = (await get("/v1/usage")).json().data;
  assert.equal(reserved.find((row: { capability: string }) => row.capability === "speech").reserved_microusd, "60");
  assert.equal(reserved.find((row: { capability: string }) => row.capability === "image").reserved_microusd, "1000");
  assert.deepEqual((await get("/v1/usage", other.projectKey)).json().data, []);

  const calls: string[] = [];
  const provider: typeof fetch = async (url, init) => {
    calls.push(String(url));
    const body = JSON.parse(String(init?.body));
    if (String(url).includes("bytepluses.com")) {
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-image-key");
      assert.deepEqual(body, { model: "fixture-image", prompt: prompt.prompt, size: "2048x2048", response_format: "b64_json", watermark: true });
      return Response.json({
        model: "fixture-image-actual",
        data: [{ b64_json: png.toString("base64"), size: "2048x2048" }],
        usage: { generated_images: 1, input_images: 0, output_tokens: 16384 },
      }, { headers: { "x-request-id": "image-fixture-request" } });
    }
    assert.match(String(url), /\/mockVoice\?output_format=mp3_44100_128$/);
    assert.equal(new Headers(init?.headers).get("xi-api-key"), "fixture-audio-key");
    assert.deepEqual(body, { text: "안녕", model_id: "fixture-speech" });
    return new Response(new Uint8Array(mp3), {
      headers: { "content-type": "audio/mpeg", "character-cost": "2", "request-id": "voice-fixture-request" },
    });
  };
  const worker = { pool, key: encryptionKey, assets, request: provider };
  const processed = await Promise.all([processNextJob(worker), processNextJob(worker), processNextJob(worker)]);
  assert.equal(processed.filter(Boolean).length, 2);
  assert.equal(calls.length, 2);
  const image = (await get(location)).json();
  assert.equal(image.status, "succeeded");
  assert.equal(image.result.content_type, "image/png");
  assert.equal(image.result.expires_at, "2030-01-01T00:05:00.000Z");
  assert.deepEqual(files.get(assetKey(project.projectId, imageId))?.data, png);
  const audio = (await get(`/v1/jobs/${voiceId}`)).json();
  assert.equal(audio.status, "succeeded");
  assert.equal(audio.result.content_type, "audio/mpeg");
  assert.deepEqual(files.get(assetKey(project.projectId, voiceId))?.data, mp3);
  assert.equal((await post(imagePath, "image-1", prompt)).json().id, imageId);
  assert.equal(await processNextJob(worker), false);
  const { data: usage } = (await get("/v1/usage")).json();
  const voiceUsage = usage.find((entry: { id: string }) => entry.id === voiceId);
  const imageUsage = usage.find((entry: { id: string }) => entry.id === imageId);
  assert.equal(voiceUsage.calculated_microusd, "20");
  assert.equal(voiceUsage.usage.character_cost, 2);
  assert.equal(imageUsage.calculated_microusd, "1000");
  assert.equal(imageUsage.usage.generated_images, 1);
  assert.equal(imageUsage.reported_model, "fixture-image-actual");
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM media_jobs WHERE encrypted_input IS NOT NULL")).rows[0].count, 0);
  assert.equal((await get("/v1/models")).json().data.find((row: { id: string }) => row.id === "voice/story").voice, "narrator-ko");
  const spec = (await app.inject("/openapi.json")).json();
  assert.ok(spec.paths[imagePath].post.responses["202"]);
  assert.ok(spec.paths["/v1/jobs/{id}"].get.responses["200"]);
  assert.ok(spec.paths["/v1/audio/speech"].post.responses["200"].content["audio/mpeg"]);

  const llm = await createApp({ pool, encryptionKey, llmOnly: true });
  try {
    const headers = { authorization: `Bearer ${project.projectKey}` };
    const models = (await llm.inject({ url: "/v1/models", headers })).json().data;
    assert.ok(models.some((model: { id: string }) => model.id === "chat/primary"));
    assert.ok(models.every((model: { capability: string }) => model.capability === "chat"));
    const llmSpec = (await llm.inject("/openapi.json")).json();
    assert.ok(llmSpec.paths["/v1/chat/completions"].post);
    assert.ok(llmSpec.paths["/v1/responses"].post);
    assert.ok(llmSpec.paths["/v1/usage"].get);
    for (const url of [imagePath, speechPath, "/v1/images/generations", "/v1/audio/speech"]) {
      assert.equal((await llm.inject({ method: "POST", url, headers })).statusCode, 404);
      assert.equal(llmSpec.paths[url], undefined);
    }
    assert.equal((await llm.inject({ url: location, headers })).statusCode, 404);
  } finally {
    await llm.close();
  }

  const sdk = new OpenAI({
    apiKey: project.projectKey, baseURL: `${await app.listen({ host: "127.0.0.1", port: 0 })}/v1`, maxRetries: 0,
  });
  const supported = await sdk.images.generate(prompt, { headers: { "idempotency-key": "image-1" } });
  assert.equal(supported.data?.[0].b64_json, png.toString("base64"));
  const requestedUrl = await sdk.images.generate({ ...prompt, response_format: "url" }, { headers: { "idempotency-key": "image-1" } });
  assert.equal(requestedUrl.data?.[0].url, image.result.url);
  const speak = { model: "voice/story", input: "안녕", voice: "narrator-ko" };
  const mp3Response = await sdk.audio.speech.create(speak, { headers: { "idempotency-key": "voice-1" } });
  assert.match(mp3Response.headers.get("content-type") ?? "", /^audio\/mpeg/);
  assert.deepEqual(Buffer.from(await mp3Response.arrayBuffer()), mp3);
  assert.equal(calls.length, 2);
  await assert.rejects(sdk.audio.speech.create({ ...speak, response_format: "wav" }), { status: 400 });

  // A crashed worker must not reissue an already-claimed request.
  const one = await post(speechPath, "stalled", { input: "안녕" });
  const two = await post(speechPath, "expired", { input: "안녕" });
  assert.equal(one.statusCode, 202);
  assert.equal(two.statusCode, 202);
  assert.equal((await claimJob(pool))?.id, one.json().id);
  await pool.query("UPDATE media_jobs SET lease_until=now()-interval '1 minute' WHERE id=$1", [one.json().id]);
  await pool.query("UPDATE media_jobs SET queue_deadline=now()-interval '1 minute' WHERE id=$1", [two.json().id]);
  await expireJobs(pool);
  assert.equal((await get(`/v1/jobs/${one.json().id}`)).json().error.code, "worker_interrupted");
  assert.equal((await get(`/v1/jobs/${two.json().id}`)).json().error.code, "queue_expired");
  const afterExpiry = (await get("/v1/usage")).json().data;
  assert.equal(afterExpiry.find((entry: { id: string }) => entry.id === one.json().id).state, "unconfirmed");
  assert.equal(afterExpiry.find((entry: { id: string }) => entry.id === two.json().id).state, "not_sent");
  assert.equal(await processNextJob(worker), false);
  assert.equal(calls.length, 2);

  const noStorage = await post(speechPath, "storage-failure", { input: "안녕" });
  assert.equal(noStorage.statusCode, 202);
  await processNextJob({ ...worker, assets: { ...assets, async put() { throw new Error("storage fixture error"); } } });
  const noStorageId = noStorage.json().id;
  assert.equal((await get(`/v1/jobs/${noStorageId}`)).json().error.code, "result_storage_failed");
  const { data: afterStorage } = (await get("/v1/usage")).json();
  assert.equal(afterStorage.find((entry: { id: string }) => entry.id === noStorageId).calculated_microusd, "20");
  assert.equal(await processNextJob(worker), false);
  assert.equal(calls.length, 3);

  // A normal SDK call need not provide an idempotency header or poll for a job.
  const synchronous = sdk.audio.speech.create(speak).then((result) => result);
  let claimed = false;
  for (let retries = 0; retries < 50 && !claimed; retries++) {
    claimed = await processNextJob(worker);
    if (!claimed) await delay(20);
  }
  assert.equal(claimed, true);
  assert.deepEqual(Buffer.from(await (await synchronous).arrayBuffer()), mp3);
  assert.equal(calls.length, 4);

  // A worker whose registry no longer contains the pinned adapter must not dispatch elsewhere.
  const missing = await post(speechPath, "adapter-unavailable", { input: "안녕" });
  assert.equal(missing.statusCode, 202);
  const missingId = missing.json().id;
  const unavailable = await createApp({ pool, encryptionKey, assets, providers: new Map() });
  try {
    const rejected = await unavailable.inject({
      method: "POST", url: speechPath, payload: { input: "안녕" },
      headers: { authorization: `Bearer ${project.projectKey}`, "idempotency-key": "adapter-absent-at-submit" },
    });
    assert.equal(rejected.statusCode, 503);
    assert.equal(rejected.json().error.code, "connection_unavailable");
  } finally {
    await unavailable.close();
  }
  assert.equal(await processNextJob({ ...worker, providers: new Map() }), true);
  assert.equal((await get(`/v1/jobs/${missingId}`)).json().error.code, "invalid_connection");
  const after = (await get("/v1/usage")).json().data;
  const failed = after.find((entry: { id: string }) => entry.id === missingId);
  assert.equal(failed.state, "not_sent");
  assert.equal(failed.calculated_microusd, null);
  assert.equal(await processNextJob(worker), false);
  assert.equal(calls.length, 4);
});

test("a private S3 object is retrievable only with the signed URL", {
  skip: !s3Endpoint && "set TEST_S3_ENDPOINT and initialize the local test bucket",
  timeout: 15_000,
}, async () => {
  const s3 = s3FromEnv({
    S3_ENDPOINT: s3Endpoint, S3_BUCKET: "connector-media", S3_REGION: "us-east-1",
    S3_ACCESS_KEY_ID: "connector-local", S3_SECRET_ACCESS_KEY: "connector-local-secret",
  })!;
  const key = `verification/${randomBytes(8).toString("hex")}`;
  let uploaded = false;
  try {
    await s3.store.put(key, "image/png", png);
    assert.deepEqual(await s3.store.read(key, png.length, AbortSignal.timeout(5000)), png);
    uploaded = true;
    const signed = await s3.store.sign(key);
    const unsigned = new URL(signed.url);
    unsigned.search = "";
    assert.equal((await fetch(unsigned)).status, 403);
    assert.ok(signed.expiresAt.getTime() - Date.now() > 290_000);
    const response = await fetch(signed.url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  } finally {
    try {
      if (uploaded) await s3.client.send(new DeleteObjectCommand({ Bucket: s3.bucket, Key: key }));
    } finally {
      s3.client.destroy();
    }
  }
});
