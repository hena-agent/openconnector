import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import OpenAI from "openai";
import pg from "pg";
import { createApp } from "../src/app.js";
import { migrate } from "../src/bootstrap.js";
import {
  ConsoleNotFound, createInitialWorkspace, createProject, issueProjectKey, listCompanyConnections, listWorkspaceConnections, listWorkspaces, projectDetails, renameProjectKey,
  listWorkspaceModels, ModelConflict, publishWorkspaceModel, renameCompanyConnection, saveCompanyConnection, saveCompanyModel,
  saveWorkspaceConnection, saveWorkspaceModel, shareCompanyConnection, StaleConnection,
} from "../src/console/store.js";
import { findRoute } from "../src/store.js";
import type { AssetStore } from "../src/media/assets.js";
import { processNextJob } from "../src/media/worker.js";
import { builtinProviders } from "../src/providers/registry.js";

const database = process.env.TEST_DATABASE_URL;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/uNUAAAAASUVORK5CYII=", "base64");
const mp3 = Buffer.from("ID3-fixture");

test("console setup provisions one key for text, image, and speech, and shows their settled costs", {
  skip: !database && "set TEST_DATABASE_URL to a PostgreSQL test database", timeout: 30_000,
}, async (t) => {
  const schema = `test_onboarding_${randomBytes(8).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: database });
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const key = randomBytes(32);
  const files = new Map<string, Buffer>();
  const assets: AssetStore = {
    async put(path, _type, bytes) { files.set(path, bytes); },
    async read(path) {
      const bytes = files.get(path);
      assert.ok(bytes);
      return bytes;
    },
    async sign(path) {
      assert.ok(files.has(path));
      return { url: `https://storage.example/${path}?signature=fixture`, expiresAt: new Date(Date.now() + 300_000) };
    },
  };
  const calls = { openai: 0, seedream: 0, elevenlabs: 0 };
  const streamUsage = {
    prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 4 },
  };
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await pool.end();
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await admin.end();
      }
    }
  });
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);

  // These are the same persistence operations used by the Next.js server actions.
  const [initial, repeated] = await Promise.all([createInitialWorkspace(pool), createInitialWorkspace(pool)]);
  assert.equal(initial, repeated);
  assert.deepEqual(await listWorkspaces(pool), [initial]);
  const project = await createProject(pool, "First project", initial);
  const common = { modelId: null, priceVersion: "fixture-v1", providerKey: null };
  const textConnection = await saveCompanyConnection(pool, project, key, {
    provider: "openai", name: "Text team", providerKey: "fixture-text-company-key",
  });
  const imageConnection = await saveCompanyConnection(pool, project, key, {
    provider: "seedream", name: "Image team", providerKey: "fixture-image-company-key",
  });
  const voiceConnection = await saveCompanyConnection(pool, project, key, {
    provider: "elevenlabs", name: "Voice team", providerKey: "fixture-voice-company-key",
  });
  const textModel = {
    ...common, provider: "openai", connectionId: textConnection, alias: "chat/primary", model: "fixture-chat",
    contextLimit: 1024, outputLimit: 100, inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: 500_000n,
  } as const;
  await saveCompanyModel(pool, project, undefined, textModel);
  await saveCompanyModel(pool, project, undefined, {
    ...textModel, alias: "chat/secondary", model: "fixture-chat-secondary",
  });
  await saveCompanyModel(pool, project, undefined, {
    ...common, provider: "seedream", connectionId: imageConnection, alias: "image/primary", model: "fixture-image",
    unitRate: 1000n,
  });
  await saveCompanyModel(pool, project, undefined, {
    ...common, provider: "elevenlabs", connectionId: voiceConnection, alias: "voice/primary", model: "fixture-voice",
    unitRate: 10n, voiceId: "mockVoice", voiceAlias: "narrator-ko", maxTextLength: 100, maxUnitsPerByte: 1,
  });
  const projectKey = await issueProjectKey(pool, project, "  Backend service  ");
  const before = await projectDetails(pool, project);
  assert.equal(before.keys[0].name, "Backend service");
  assert.ok(!("key_hash" in before.keys[0]));
  await assert.rejects(renameProjectKey(pool, project, before.keys[0].id, "x".repeat(81)), RangeError);
  await renameProjectKey(pool, project, before.keys[0].id, "  Renamed  ");
  assert.equal((await projectDetails(pool, project)).keys[0].name, "Renamed");
  await renameProjectKey(pool, project, before.keys[0].id, " ");
  assert.equal((await projectDetails(pool, project)).keys[0].name, null);
  const otherProject = await createProject(pool, "Other project", before.project.workspace_id);
  const otherKey = await issueProjectKey(pool, otherProject);
  await assert.rejects(renameProjectKey(pool, otherProject, before.keys[0].id, "Wrong project"), ConsoleNotFound);
  assert.equal((await projectDetails(pool, otherProject)).keys[0].name, null);
  await assert.rejects(issueProjectKey(pool, project, "x".repeat(81)), RangeError);
  await assert.rejects(issueProjectKey(pool, project, "bad\u0001name"), RangeError);
  assert.deepEqual(await listCompanyConnections(pool, otherProject), []);
  await assert.rejects(saveCompanyModel(pool, otherProject, undefined, textModel), ConsoleNotFound);
  assert.equal(before.routes.filter((route) => route.connection_id === textConnection).length, 2);
  assert.deepEqual(before.audit.map((event) => event.action), [
    "key_issued", "company_model_saved", "company_model_saved", "company_model_saved", "company_model_saved",
    "company_connection_created", "company_connection_created", "company_connection_created", "project_created",
  ]);

  app = await createApp({
    pool, encryptionKey: key, assets,
    providers: builtinProviders((apiKey) => new OpenAI({ apiKey, maxRetries: 0, logLevel: "off", fetch: async (_url, init) => {
      calls.openai++;
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-text-company-key");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, "fixture-chat");
      assert.equal(body.stream_options.include_usage, true);
      const base = { id: "chatcmpl-onboarding", model: "fixture-chat", object: "chat.completion.chunk", created: 1 };
      const frames = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Connected" }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { ...base, choices: [], usage: streamUsage },
      ];
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } })),
  });
  const gateway = `${await app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
  const sdk = new OpenAI({ apiKey: projectKey, baseURL: gateway, maxRetries: 0, timeout: 5000 });
  const request = (path: string, apiKey = projectKey, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${apiKey}`);
    return fetch(`${gateway}${path}`, { ...init, headers, signal: AbortSignal.timeout(5000) });
  };
  const models = (await (await request("/models")).json()).data as { id: string; is_default: boolean }[];
  assert.deepEqual(models.filter(({ is_default }) => is_default).map(({ id }) => id).sort(),
    ["chat/primary", "image/primary", "voice/primary"]);
  const stream = await sdk.chat.completions.create({
    model: "chat/primary", messages: [{ role: "user", content: "Hello" }],
    stream: true, stream_options: { include_usage: true }, max_completion_tokens: 10,
  });
  let text = "";
  let inputTokens: number | undefined;
  for await (const chunk of stream) {
    text += chunk.choices[0]?.delta.content ?? "";
    inputTokens = chunk.usage?.prompt_tokens ?? inputTokens;
  }
  assert.equal(text, "Connected");
  assert.equal(inputTokens, 10);

  const image = { model: "image/primary", prompt: "A blue square" };
  const speech = { model: "voice/primary", input: "안녕", voice: "narrator-ko" };
  const idem = (kind: string) => ({ "idempotency-key": `onboarding-${kind}` });
  const enqueue = async (kind: string, body: object) => {
    const response = await request(`/jobs/${kind}`, projectKey, {
      method: "POST", headers: { "content-type": "application/json", ...idem(kind) }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 202);
    const result = await response.json();
    assert.equal(result.status, "queued");
    return `/jobs/${result.id}`;
  };
  const imageJob = await enqueue("images", image);
  const voiceJob = await enqueue("speech", speech);
  assert.equal((await request(imageJob, otherKey)).status, 404);
  const pending = await projectDetails(pool, project);
  assert.equal(pending.spend.settled, "12");
  assert.equal(pending.spend.reserved, "1060");

  const provider: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body));
    if (String(url).includes("bytepluses.com")) {
      calls.seedream++;
      assert.equal(headers.get("authorization"), "Bearer fixture-image-company-key");
      assert.equal(body.model, "fixture-image");
      return Response.json({
        model: "fixture-image", data: [{ b64_json: png.toString("base64"), size: "2048x2048" }],
        usage: { generated_images: 1, input_images: 0, output_tokens: 16_384 },
      });
    }
    assert.match(String(url), /\/mockVoice\?output_format=mp3_44100_128$/);
    calls.elevenlabs++;
    assert.equal(headers.get("xi-api-key"), "fixture-voice-company-key");
    assert.deepEqual(body, { text: "안녕", model_id: "fixture-voice" });
    return new Response(new Uint8Array(mp3), { headers: { "content-type": "audio/mpeg", "character-cost": "2" } });
  };
  const worker = { pool, key, assets, request: provider };
  assert.equal(await processNextJob(worker), true);
  assert.equal(await processNextJob(worker), true);
  assert.equal(await processNextJob(worker), false);
  for (const [path, type] of [[imageJob, "image/png"], [voiceJob, "audio/mpeg"]]) {
    const response = await request(path);
    assert.equal(response.status, 200);
    const job = await response.json();
    assert.equal(job.status, "succeeded");
    assert.equal(job.result.content_type, type);
    assert.match(job.result.url, /^https:\/\/storage\.example\//);
    assert.ok(Date.parse(job.result.expires_at) > Date.now());
  }
  // The standard SDK routes return media, not job IDs, and reuse the existing results.
  const generated = await sdk.images.generate(image, { headers: idem("images") });
  assert.equal(generated.data?.[0]?.b64_json, png.toString("base64"));
  const audio = await sdk.audio.speech.create(speech, { headers: idem("speech") });
  assert.match(audio.headers.get("content-type") ?? "", /^audio\/mpeg/);
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), mp3);
  assert.deepEqual(calls, { openai: 1, seedream: 1, elevenlabs: 1 });

  const console = await projectDetails(pool, project);
  assert.deepEqual(console.spend, { settled: "1032", reserved: "0", workspace_settled: "1032", workspace_reserved: "0" });
  assert.equal(BigInt(console.project.project_budget) - BigInt(console.spend.settled), 9_998_968n);
  assert.equal(BigInt(console.project.workspace_budget) - BigInt(console.spend.workspace_settled), 24_998_968n);
  const ledger = (await (await request("/usage")).json()).data;
  assert.equal(ledger.length, 3);
  assert.equal(console.usage.length, 3);
  const expected = [
    ["chat", "fixture-chat", "12", "cached_input_tokens", 4],
    ["image", "fixture-image", "1000", "generated_images", 1],
    ["speech", "fixture-voice", "20", "character_cost", 2],
  ] as const;
  for (const [capability, model, cost, unit, count] of expected) {
    const record = console.usage.find((row) => row.capability === capability);
    assert.ok(record);
    assert.equal(record.project_key_id, console.keys[0]?.id);
    assert.equal(record.provider_model, model);
    assert.equal(record.payer, "company");
    assert.equal(record.state, "settled");
    assert.equal(record.calculated_microusd, cost);
    assert.equal(record.confirmed_microusd, null);
    assert.equal(record.usage[unit], count);
    assert.ok(ledger.some((row: { id: string; calculated_microusd: string }) =>
      row.id === record.id && row.calculated_microusd === cost));
  }
  assert.deepEqual((await (await request("/usage", otherKey)).json()).data, []);
  assert.deepEqual((await projectDetails(pool, otherProject)).usage, []);

  const workspace = before.project.workspace_id;
  const thirdProject = await createProject(pool, "Separate workspace", null);
  await shareCompanyConnection(pool, project, "openai", textConnection);
  await shareCompanyConnection(pool, project, "openai", textConnection);
  await renameCompanyConnection(pool, { workspace }, textConnection, "Workspace text");
  assert.deepEqual(await listCompanyConnections(pool, otherProject), []);
  assert.deepEqual((await listCompanyConnections(pool, otherProject, true)).map(({ name }) => name), ["Workspace text"]);
  assert.deepEqual(await listCompanyConnections(pool, thirdProject, true), []);
  await assert.rejects(saveCompanyModel(pool, thirdProject, undefined, textModel), ConsoleNotFound);
  await saveCompanyModel(pool, otherProject, undefined, textModel);
  const otherSdk = new OpenAI({ apiKey: otherKey, baseURL: gateway, maxRetries: 0, timeout: 5000 });
  const otherStream = await otherSdk.chat.completions.create({
    model: "chat/primary", messages: [{ role: "user", content: "Hello" }], stream: true,
    stream_options: { include_usage: true }, max_completion_tokens: 10,
  });
  for await (const _chunk of otherStream) { /* Consume the stream to settle its usage. */ }
  assert.equal(calls.openai, 2);
  assert.equal((await projectDetails(pool, otherProject)).spend.settled, "12");
  assert.equal((await projectDetails(pool, project)).spend.settled, "1032");
  assert.equal((await projectDetails(pool, project)).spend.workspace_settled, "1044");
  assert.deepEqual((await listWorkspaceConnections(pool, workspace)).map(({ project_count, model_count }) =>
    [project_count, model_count]), [[2, 3]]);
  const unassigned = await saveWorkspaceConnection(pool, workspace, key, {
    provider: "openai", name: "Unused workspace key", providerKey: "fixture-other-company-key",
  });
  assert.ok((await listCompanyConnections(pool, otherProject, true)).some(({ id }) => id === unassigned));
  assert.ok(!(await listCompanyConnections(pool, otherProject)).some(({ id }) => id === unassigned));

  await shareCompanyConnection(pool, project, "seedream", imageConnection);
  await saveCompanyModel(pool, otherProject, undefined, {
    ...common, provider: "seedream", connectionId: imageConnection, alias: "image/primary", model: "fixture-image", unitRate: 1000n,
  });
  const queuedBeforeRotation = await request("/jobs/images", projectKey, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "pending-before-rotation" },
    body: JSON.stringify(image),
  });
  assert.equal(queuedBeforeRotation.status, 202);
  const pendingId = (await queuedBeforeRotation.json()).id;
  const replacementKey = {
    provider: "seedream", name: "", providerKey: "fixture-replacement-key", replaces: imageConnection,
  } as const;
  const replacement = await saveWorkspaceConnection(pool, workspace, key, replacementKey);
  await assert.rejects(saveWorkspaceConnection(pool, workspace, key, replacementKey), StaleConnection);
  assert.notEqual(replacement, imageConnection);
  assert.equal((await projectDetails(pool, project)).routes.find((route) => route.provider === "seedream")?.connection_id, replacement);
  assert.equal((await projectDetails(pool, otherProject)).routes.find((route) => route.provider === "seedream")?.connection_id, replacement);
  assert.equal(await processNextJob(worker), true);
  const after = (await projectDetails(pool, project)).usage.find((row) => row.id === pendingId);
  assert.equal(after?.state, "not_sent");
  assert.equal(after?.connection_id, imageConnection);
  assert.equal(calls.seedream, 1);

  const legacy = before.routes.find((route) => route.provider_model === textModel.model)!;
  await publishWorkspaceModel(pool, project, legacy.id);
  await assert.rejects(publishWorkspaceModel(pool, project, legacy.id), ModelConflict);
  assert.equal((await listWorkspaceModels(pool, workspace)).length, 1);
  await saveWorkspaceModel(pool, workspace, { ...textModel, alias: "workspace-text" });
  await assert.rejects(saveWorkspaceModel(pool, (await projectDetails(pool, thirdProject)).project.workspace_id, textModel), ConsoleNotFound);
  const consumer = await createProject(pool, "Workspace model consumer", workspace);
  const consumerKey = await issueProjectKey(pool, consumer);
  const inherited = await projectDetails(pool, consumer);
  assert.equal(inherited.routes.filter((route) => route.is_default).length, 1);
  assert.equal(inherited.routes.find((route) => route.is_default)?.alias, legacy.alias);
  assert.ok(inherited.routes.every((route) => route.workspace_model));
  assert.equal((await findRoute(pool, { workspace_id: workspace, project_id: project, key_id: console.keys[0].id }))?.id, legacy.id);
  assert.equal((await (await request("/models", consumerKey)).json()).data.some((entry: { id: string }) => entry.id === "workspace-text"), true);
  const inheritedResponse = await request("/chat/completions", consumerKey, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], max_completion_tokens: 10, stream: true, stream_options: { include_usage: true } }),
  });
  assert.equal(inheritedResponse.status, 200);
  assert.match(await inheritedResponse.text(), /Connected/);
  assert.equal((await projectDetails(pool, consumer)).spend.settled, "12");
  await shareCompanyConnection(pool, project, "elevenlabs", voiceConnection);
  await saveWorkspaceModel(pool, workspace, {
    ...common, provider: "elevenlabs", connectionId: voiceConnection, alias: "voice/workspace", model: "fixture-voice",
    unitRate: 10n, voiceId: "mockVoice", voiceAlias: "narrator-ko", maxTextLength: 100, maxUnitsPerByte: 1,
  });
  const inheritedSpeech = await request("/jobs/speech", consumerKey, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "inherited-speech" },
    body: JSON.stringify({ input: "안녕", voice: "narrator-ko" }),
  });
  assert.equal(inheritedSpeech.status, 202);
  assert.equal(await processNextJob(worker), true);
  assert.equal(calls.elevenlabs, 2);
  assert.equal((await projectDetails(pool, consumer)).spend.settled, "32");
});
