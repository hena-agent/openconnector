import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, jsonSchema, Output } from "ai";
import OpenAI from "openai";
import pg from "pg";
import { createApp } from "../src/app.js";
import { migrate, provision } from "../src/bootstrap.js";
import { builtinProviders } from "../src/providers/registry.js";
import { openRouterProvider } from "../src/providers/openrouter.js";
import { decisionProvider } from "../src/providers/decisions.js";
import { openCodeProvider } from "../src/providers/opencode.js";
import { mistralProvider } from "../src/providers/mistral.js";
import { directChatProvider } from "../src/providers/direct-chat.js";
import { anthropicProvider } from "../src/providers/anthropic.js";
import { anthropicWorkloads } from "../src/providers/anthropic-auth.js";
import { geminiProvider } from "../src/providers/gemini.js";
import { vertexWorkloads } from "../src/providers/vertex-auth.js";
import { chatgptProvider } from "../src/providers/chatgpt.js";
import { chatgptAccess, chatgptHost, chatgptRegistration, disconnectChatgpt, saveChatgptConnection, saveWorkspaceChatgptConnection } from "../src/chatgpt-connections.js";
import { activateByok, ConsoleNotFound, deleteCompanyModel, ModelConflict, projectDetails, saveCompanyConnection, saveCompanyModel, saveWorkspaceModel, selectDefaultModel, StaleConnection, VaultUnavailable } from "../src/console/store.js";
import { findRoute } from "../src/store.js";
import type { ProviderRegistry } from "../src/providers/contracts.js";
import type { ResponsesRequest } from "../src/providers/openai-schemas.js";
import { purgeExpiredResponses } from "../src/stored-responses.js";

const database = process.env.TEST_DATABASE_URL;
const call = { messages: [{ role: "user", content: "private test prompt" }], max_completion_tokens: 10 };
const usage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 4 } };
const providerModel = "fixture-model-2026-01-01";
const completion = {
  id: "chatcmpl-fixture", model: providerModel, object: "chat.completion", created: 1, usage,
  choices: [{ index: 0, message: { role: "assistant", content: "private test response" }, finish_reason: "stop" }],
};
const options = { skip: !database && "set TEST_DATABASE_URL to a PostgreSQL test database", timeout: 12_000 };
type ProviderFetch = NonNullable<ConstructorParameters<typeof OpenAI>[0]>["fetch"];

function eventStream(data: string) {
  return new Response(data, { headers: { "content-type": "text/event-stream", "x-request-id": "fixture-stream" } });
}

const functionTool = {
  type: "function", function: { name: "read_fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
} as const;

test("model discovery metadata identifies the preferred chat route without leaking other projects", options, async (t) => {
  const f = await fixture(t, async () => { throw new Error("Unexpected generation"); },
    { contextLimit: 32_768, outputLimit: 4096 });
  const other = await f.makeProject(undefined, "chat/other");
  const models = (await f.endpoint("GET", "/v1/models")).json().data;
  const primary = models.filter((model: { connector?: { primary: boolean } }) => model.connector?.primary);
  assert.equal(primary.length, 1);
  assert.equal(primary[0].capability, "chat");
  assert.deepEqual(primary[0].connector, {
    primary: true, chat_completions: true, streaming: true, responses: true, responses_streaming: true,
    responses_tools: true, output_limit_managed_by_provider: false, context_limit: 32_768, output_limit: 4096,
  });
  const aliases = models.filter((model: { connector?: { primary: boolean } }) => model.connector && !model.connector.primary);
  assert.ok(aliases.length > 0);
  const foreign = (await f.endpoint("GET", "/v1/models", other.projectKey)).json().data;
  assert.equal(foreign.some((model: { id: string }) => model.id === "chat/primary"), false);
  assert.equal(models.some((model: { id: string }) => model.id === "chat/other"), false);
  const openapi = (await f.endpoint("GET", "/openapi.json")).json();
  assert.ok(openapi.paths["/v1/models"].get.responses["200"].content["application/json"].schema
    .properties.data.items.properties.connector);
});

test("ChatGPT OAuth is opt-in, Responses-only, does not switch billing, and serializes token rotation", options, async (t) => {
  let refreshes = 0, responses = 0, revocations = 0, planLimited = false;
  const native = providerModel;
  const alias = `openai/${native}`;
  const mock: typeof fetch = async (target, init) => {
    const req = new Request(target, init);
    assert.equal(req.redirect, "error");
    if (req.url === "https://auth.openai.com/api/accounts/oauth/token") {
      refreshes++;
      assert.deepEqual(Object.fromEntries(await req.formData()), { grant_type: "refresh_token", client_id: "oaiapp_fixture",
        refresh_token: "fixture-old-refresh", resource: "https://api.openai.com/v1" });
      return Response.json({ access_token: "fixture-new-access", refresh_token: "fixture-new-refresh",
        expires_in: 3600, scope: "resource.invoke offline_access chatgpt.tokens.use.direct", token_type: "Bearer" });
    }
    if (req.url === "https://auth.openai.com/api/accounts/oauth/revoke") {
      revocations++;
      assert.deepEqual(Object.fromEntries(await req.formData()), {
        client_id: "oaiapp_fixture", token: "fixture-new-refresh", token_type_hint: "refresh_token",
      });
      return new Response(null, { status: 200 });
    }
    responses++;
    assert.equal(req.url, "https://api.openai.com/v1/responses");
    assert.equal(req.headers.get("authorization"), "Bearer fixture-new-access");
    assert.deepEqual(await req.json(), { model: native, input: [{ type: "message", role: "user", content: "Hello" }],
      stream: true, store: false });
    const usage = { input_tokens: 8, output_tokens: 3, total_tokens: 11 };
    const response = { id: "resp_plan", object: "response", model: native, output: [],
      ...(planLimited ? { status: "failed", error: { code: "subscription_sharing_usage_limit_exceeded", message: "private plan details" } }
        : { status: "completed", usage }) };
    const type = planLimited ? "response.failed" : "response.completed";
    return eventStream(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: 0, response })}\n\n`);
  };
  const providers = new Map(builtinProviders(() => { throw new Error("Unexpected fallback to OpenAI API key"); }));
  const f = await fixture(t, mock, {}, providers);
  const other = await f.makeProject();
  const hostId = await chatgptHost(f.pool);
  const session = { clientId: "oaiapp_fixture", subject: "fixture-subject", hostId, accessToken: "fixture-old-access",
    refreshToken: "fixture-old-refresh", idToken: "fixture-id", expiresAt: Date.now() - 1000, models: [native] };
  async function configure(projectId: string) {
    const connectionId = await saveChatgptConnection(f.pool, f.encryptionKey, projectId, "ChatGPT fixture", session);
    await saveCompanyModel(f.pool, projectId, undefined, {
      provider: "openai-chatgpt", model: native, connectionId, providerKey: null, modelId: null,
      inputRate: 0n, outputRate: 0n, cachedInputRate: null, priceVersion: "chatgpt-plan", contextLimit: 1, outputLimit: 1,
    });
    return connectionId;
  }
  const id = await configure(f.project.projectId);
  await configure(other.projectId);
  for (const [project, revision] of [[other.projectId, 0], [f.project.projectId, -1]]) {
    const check = await f.pool.query("SELECT refresh_chatgpt_connection($1,$2,$3,$4) AS saved",
      [project, id, revision, "must-not-be-written"]);
    assert.equal(check.rows[0].saved, false);
  }
  const auth = { workspace_id: f.project.workspaceId, project_id: f.project.projectId, key_id: f.project.keyId };
  const legacy = await findRoute(f.pool, auth, "chat/primary");
  assert.equal((await findRoute(f.pool, auth, native))?.connectionId, legacy?.connectionId);
  assert.equal((await findRoute(f.pool, auth, alias))?.connectionId, id);
  await assert.rejects(saveCompanyModel(f.pool, f.project.projectId, undefined, {
    provider: "openai", connectionId: legacy!.connectionId, model: native, providerKey: null, modelId: null,
    inputRate: 1n, outputRate: 2n, cachedInputRate: null, priceVersion: "fixture", contextLimit: 1024, outputLimit: 100,
  }), ModelConflict);
  const { rows: [model] } = await f.pool.query("SELECT id,is_default FROM project_models WHERE project_id=$1 AND alias=$2",
    [f.project.projectId, alias]);
  assert.equal(model.is_default, false);
  await assert.rejects(selectDefaultModel(f.pool, f.project.projectId, model.id));
  const access = chatgptAccess(f.pool, f.encryptionKey, mock);
  await assert.rejects(access(other.projectId, id, native, AbortSignal.timeout(1000)));
  providers.set("openai-chatgpt", chatgptProvider(access, [f.project.projectId], mock));
  const planModel = (await f.endpoint("GET", "/v1/models")).json().data.find((item: { id: string }) => item.id === alias);
  assert.deepEqual(planModel.connector, {
    primary: true, chat_completions: false, streaming: false, responses: true, responses_streaming: true,
    responses_tools: true, responses_images: true, output_limit_managed_by_provider: true, context_limit: null, output_limit: null,
  });
  const body = { model: alias, input: "Hello", stream: true };
  const send = (payload: object, key?: string, path = "/v1/responses") => f.endpoint("POST", path, key, payload);
  await f.pool.query("UPDATE workspaces SET monthly_budget_microusd=0 WHERE id=$1", [auth.workspace_id]);
  const blocked = await send(body);
  assert.equal(blocked.statusCode, 402);
  assert.equal(blocked.json().error.message, "Workspace budget is set to $0.");
  await f.pool.query("UPDATE workspaces SET monthly_budget_microusd=5000 WHERE id=$1", [auth.workspace_id]);
  assert.equal((await send({ ...call, model: alias }, undefined, "/v1/chat/completions")).json().error.code, "unsupported_endpoint");
  assert.equal((await send({ ...body, stream: false })).json().error.code, "unsupported_feature");
  assert.equal((await send({ ...body, max_output_tokens: 20 })).json().error.code, "unsupported_feature");
  assert.equal((await send(body, other.projectKey)).json().error.code, "chatgpt_plan_disabled");
  assert.equal((await f.pool.query("SELECT 1 FROM requests")).rowCount, 0);
  assert.equal((await f.endpoint("GET", "/v1/models", other.projectKey)).json().data.find((model: { id: string }) =>
    model.id === alias).available, false);
  for (const result of await Promise.all([send(body), send(body)])) {
    assert.equal(result.statusCode, 200, result.body);
    assert.match(result.body, /event: response.completed/);
    assert.doesNotMatch(result.body, /fixture-new-access/);
  }
  assert.equal(refreshes, 1);
  assert.equal(responses, 2);
  planLimited = true;
  const limited = await send(body);
  assert.match(limited.body, /subscription_sharing_usage_limit_exceeded/);
  assert.doesNotMatch(limited.body, /private plan details/);
  const { rows } = await f.pool.query("SELECT provider, state, reserved_microusd, calculated_microusd, confirmed_microusd FROM requests");
  assert.equal(rows.length, 3);
  assert.equal(rows.filter((row) => row.state === "settled").length, 2);
  for (const row of rows) {
    assert.equal(row.provider, "openai-chatgpt");
    assert.deepEqual([row.reserved_microusd, row.calculated_microusd, row.confirmed_microusd], [null, null, null]);
  }
  const previous = await chatgptRegistration(f.pool, f.encryptionKey, f.project.projectId, id);
  assert.equal(await disconnectChatgpt(f.pool, f.encryptionKey, f.project.projectId, id, mock), true);
  assert.equal(revocations, 1);
  assert.equal((await send(body)).statusCode >= 400, true);
  assert.equal(responses, 3);
  assert.deepEqual(await chatgptRegistration(f.pool, f.encryptionKey, f.project.projectId, id),
    { hostId, clientId: session.clientId, subject: session.subject, revision: previous.revision + 1 });
  await assert.rejects(saveChatgptConnection(f.pool, f.encryptionKey, f.project.projectId, "ChatGPT fixture",
    session, { id, revision: previous.revision }));
});

test("ChatGPT OAuth streams function calls and replays tool output without changing billing accounts", options, async (t) => {
  const calls: Array<Record<string, unknown>> = [];
  const mock: typeof fetch = async (target, init) => {
    const req = new Request(target, init);
    assert.equal(req.url, "https://api.openai.com/v1/responses");
    assert.equal(req.headers.get("authorization"), "Bearer fixture-access");
    const body = await req.json() as Record<string, unknown>;
    calls.push(body);
    const tool = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "read_fixture",
      arguments: "{\"path\":\"fixture.txt\"}", status: "completed" };
    const result = { id: "resp_fixture", object: "response", model: providerModel, created_at: 1,
      status: "completed", output: calls.length === 1 ? [tool] : [],
      usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } };
    const events = calls.length === 1 ? [
      { type: "response.output_item.added", output_index: 0, item: { ...tool, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", item_id: tool.id, output_index: 0, delta: tool.arguments },
      { type: "response.output_item.done", output_index: 0, item: tool },
    ] : [];
    events.push({ type: "response.completed", response: result } as never);
    return eventStream(events.map((event, index) =>
      `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: index })}\n\n`).join(""));
  };
  const providers = new Map(builtinProviders(() => { throw new Error("Unexpected company-key fallback"); }));
  const f = await fixture(t, mock, {}, providers);
  const session = { clientId: "oaiapp_fixture", subject: "fixture-subject", hostId: await chatgptHost(f.pool),
    accessToken: "fixture-access", refreshToken: "fixture-refresh", idToken: "fixture-id",
    expiresAt: Date.now() + 3_600_000, models: [providerModel] };
  const connectionId = await saveChatgptConnection(f.pool, f.encryptionKey, f.project.projectId, "ChatGPT", session);
  await saveCompanyModel(f.pool, f.project.projectId, undefined, {
    provider: "openai-chatgpt", model: providerModel, connectionId, providerKey: null, modelId: null,
    inputRate: 0n, outputRate: 0n, cachedInputRate: null, priceVersion: "chatgpt-plan", contextLimit: 1, outputLimit: 1,
  });
  providers.set("openai-chatgpt", chatgptProvider(chatgptAccess(f.pool, f.encryptionKey, mock), [f.project.projectId], mock));
  const request = { model: `openai/${providerModel}`, stream: true, store: false,
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "function", name: "read_fixture", parameters: { type: "object", properties: { path: { type: "string" } } } }], tool_choice: "auto" };
  const image = { type: "input_image", detail: "auto",
    image_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aV0AAAAASUVORK5CYII=" };
  const user = { role: "user", content: [{ type: "input_text", text: "Read fixture" }, image] };
  for (const invalid of [{ ...user, role: "developer" }, { ...user, content: [image, image, image, image] },
    { ...user, content: [{ ...image, image_url: "https://example.com/image.png" }] },
    { ...user, content: [{ ...image, image_url: "data:image/png;base64,YWJj" }] }]) {
    assert.equal((await f.endpoint("POST", "/v1/responses", undefined, { ...request, input: [invalid] })).statusCode, 400);
  }
  const first = await f.endpoint("POST", "/v1/responses", undefined, { ...request, input: [user] });
  assert.equal(first.statusCode, 200, first.body);
  assert.deepEqual(calls[0].input, [user]);
  assert.match(first.body, /response.function_call_arguments.delta/);
  const replay = [
    user,
    { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "encrypted-fixture" },
    { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "read_fixture", arguments: "{\"path\":\"fixture.txt\"}" },
    { type: "function_call_output", call_id: "call_fixture", output: "fixture content" },
  ];
  const second = await f.endpoint("POST", "/v1/responses", undefined, { ...request, input: replay });
  assert.equal(second.statusCode, 200, second.body);
  assert.match(second.body, /response.completed/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].input, replay);
  assert.deepEqual(calls[1].tools, request.tools);
  assert.deepEqual(calls[1].include, request.include);
  assert.equal(calls[1].store, false);
  assert.equal((await f.endpoint("POST", "/v1/responses", undefined, { ...request, input: "Hi", max_output_tokens: 100 })).json().error.code,
    "unsupported_feature");
  const { rows } = await f.pool.query("SELECT provider,state,reserved_microusd,calculated_microusd FROM requests");
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.provider === "openai-chatgpt" && row.state === "settled" &&
    row.reserved_microusd === null && row.calculated_microusd === null));
});

test("ChatGPT OAuth workspace connections are shared by projects and workspace models", options, async (t) => {
  const native = providerModel;
  const alias = `openai/${native}`;
  const providers = new Map(builtinProviders(() => { throw new Error("Unexpected fallback to OpenAI API key"); }));
  const unused: typeof fetch = async () => { throw new Error("Unexpected provider call"); };
  const f = await fixture(t, unused, {}, providers);
  const session = { clientId: "oaiapp_workspace", subject: "workspace-subject", hostId: await chatgptHost(f.pool),
    accessToken: "workspace-access", refreshToken: "workspace-refresh", idToken: "workspace-id",
    expiresAt: Date.now() + 3_600_000, models: [native], accountId: "workspace-account" };
  const connectionId = await saveWorkspaceChatgptConnection(f.pool, f.encryptionKey, f.project.workspaceId, "ChatGPT workspace", session);
  await saveWorkspaceModel(f.pool, f.project.workspaceId, {
    provider: "openai-chatgpt", model: native, connectionId, providerKey: null, modelId: null,
    inputRate: 0n, outputRate: 0n, cachedInputRate: null, priceVersion: "chatgpt-plan", contextLimit: 1, outputLimit: 1,
  });
  const auth = { workspace_id: f.project.workspaceId, project_id: f.project.projectId, key_id: f.project.keyId };
  assert.equal((await findRoute(f.pool, auth, alias))?.connectionId, connectionId);
  const access = chatgptAccess(f.pool, f.encryptionKey);
  assert.deepEqual(await access(f.project.projectId, connectionId, native, AbortSignal.timeout(1000)),
    { token: "workspace-access", baseUrl: "https://api.openai.com/v1", accountId: "workspace-account" });
});

for (const [provider, model, url] of [
  ["deepseek", "deepseek-flash", "https://api.deepseek.com/chat/completions"],
  ["groq", "llama-3.3-70b-versatile", "https://api.groq.com/openai/v1/chat/completions"],
  ["cerebras", "qwen-3.8-27b", "https://api.cerebras.ai/v1/chat/completions"],
] as const) {
  test(`${provider} directly serves both text paths with streaming, tool replay and metering`, options, async (t) => {
    const tool = { id: "call_direct", type: "function", function: { name: "read_fixture", arguments: '{"path":"fixture"}' } };
    const wireUsage = { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25,
      ...(provider === "deepseek" ? { prompt_cache_hit_tokens: 4 } : {
        prompt_tokens_details: usage.prompt_tokens_details,
      }) };
    let calls = 0;
    const mock: typeof fetch = async (target, init) => {
      const req = new Request(target, init);
      calls++;
      assert.equal(req.url, url);
      assert.equal(req.redirect, "error");
      assert.equal(req.headers.get("authorization"), `Bearer fixture-${provider}-key`);
      const body = await req.json();
      assert.equal(body.model, model);
      assert.equal(body[provider === "deepseek" ? "max_tokens" : "max_completion_tokens"], 20);
      assert.deepEqual(body.thinking, provider === "deepseek" ? { type: "disabled" } : undefined);
      assert.equal(body.reasoning_effort, provider === "cerebras" ? "none" : undefined);
      assert.equal(body.store, undefined);
      const replay = body.messages.find((message: { role: string }) => message.role === "tool");
      if (replay) {
        assert.deepEqual(body.messages.at(-2).tool_calls, [tool]);
        assert.deepEqual(replay, { role: "tool", content: "fixture output", tool_call_id: tool.id });
      }
      const calling = !replay && Boolean(body.tools);
      const choice = { index: 0, finish_reason: calling ? "tool_calls" : "stop" };
      const delta = calling ? { tool_calls: [{ index: 0, ...tool }] } : { content: "fixture answer" };
      if (!body.stream) return Response.json({
        ...completion, model, usage: wireUsage,
        choices: [{ ...choice, message: { role: "assistant", content: calling ? null : "fixture answer",
          ...(calling ? { tool_calls: [tool] } : {}) } }],
      });
      assert.equal(body.stream_options?.include_usage, provider === "cerebras" ? undefined : true);
      const base = { id: "chatcmpl-direct", model, object: "chat.completion.chunk", created: 1 };
      const frames = [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] },
        { ...base, choices: [{ ...choice, delta: {} }],
          ...(provider !== "groq" ? { usage: wireUsage } : { x_groq: { id: "req_groq", usage: wireUsage } }) },
      ];
      return eventStream(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
    };
    const providers = new Map(builtinProviders(() => { throw new Error("Unexpected OpenAI fallback"); }));
    providers.set(provider, directChatProvider(provider, mock));
    const f = await fixture(t, mock, {}, providers);
    const connectionId = await saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
      provider, name: provider, providerKey: `fixture-${provider}-key`,
    });
    const alias = `chat/${provider}`;
    await saveCompanyModel(f.pool, f.project.projectId, undefined, {
      provider, connectionId, providerKey: null, modelId: null, model, alias,
      priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: 500_000n,
      contextLimit: 1000, outputLimit: 100,
    });
    const post = (path: string, body: object) => f.endpoint("POST", `/v1/${path}`, undefined, { model: alias, ...body });
    const chat = { ...call, max_completion_tokens: 20 };
    const responses = { input: "Read the fixture", max_output_tokens: 20 };
    assert.equal((await post("chat/completions", { ...chat, reasoning_effort: "high" })).json().error.code, "unsupported_feature");
    assert.equal(calls, 0);
    assert.equal((await f.pool.query("SELECT 1 FROM requests")).rowCount, 0);
    const chatJson = await post("chat/completions", { ...chat, tools: [functionTool] });
    assert.equal(chatJson.statusCode, 200, chatJson.body);
    assert.deepEqual(chatJson.json().choices[0].message.tool_calls, [tool]);
    const chatStream = await post("chat/completions", { ...chat, stream: true, messages: [
      ...chat.messages, chatJson.json().choices[0].message, { role: "tool", content: "fixture output", tool_call_id: tool.id },
    ] });
    assert.equal(chatStream.statusCode, 200, chatStream.body);
    assert.match(chatStream.body, /fixture answer/);
    const responseStream = await post("responses", { ...responses, stream: true, tools: [{ type: "function", ...functionTool.function }] });
    assert.equal(responseStream.statusCode, 200, responseStream.body);
    const responseDone = responseStream.body.split("\n").filter((line) => line.startsWith("data: "))
      .map((line) => JSON.parse(line.slice(6))).find((event) => event.type === "response.completed");
    assert.equal(responseDone.response.output[0].call_id, tool.id);
    const responseJson = await post("responses", { ...responses, input: [
      { role: "user", content: responses.input }, ...responseDone.response.output,
      { type: "function_call_output", call_id: tool.id, output: "fixture output" },
    ] });
    assert.equal(responseJson.statusCode, 200, responseJson.body);
    assert.match(responseJson.body, /fixture answer/);
    assert.equal(calls, 4);
    const { rows } = await f.pool.query("SELECT connection_id, state, calculated_microusd, confirmed_microusd FROM requests");
    assert.equal(rows.length, 4);
    for (const row of rows) assert.deepEqual(row, {
      connection_id: connectionId, state: "settled", calculated_microusd: "28", confirmed_microusd: null,
    });
  });
}

test("Vertex pins project, regional endpoint and OAuth identity; another project cannot use the profile", options, async (t) => {
  const providers = new Map(builtinProviders());
  let generations = 0, tokenRequests = 0, failCredentials = false;
  const model = "gemini-2.5-flash-lite";
  const mock: typeof fetch = async (target, init) => {
    generations++;
    const req = new Request(target, init);
    const streaming = req.url.endsWith(":streamGenerateContent?alt=sse");
    const operation = streaming ? "streamGenerateContent?alt=sse" : "generateContent";
    assert.equal(req.url, `https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-fixture/locations/us-central1/publishers/google/models/${model}:${operation}`);
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.get("authorization"), "Bearer fixture-vertex-token");
    assert.equal(req.headers.has("x-goog-api-key"), false);
    const body = await req.json();
    assert.equal(body.generationConfig.maxOutputTokens, 20);
    const last = body.contents.at(-1).parts[0];
    const replay = Boolean(last.functionResponse);
    if (replay) assert.deepEqual(last.functionResponse, { id: "fixture-native", name: "read_fixture", response: { output: "fixture result" } });
    const parts = !replay && body.tools ? [{ functionCall: { id: "fixture-native", name: "read_fixture", args: { path: "fixture" } },
      thoughtSignature: "Zml4dHVyZQ==" }] : [{ text: "Vertex verified" }];
    const result = { responseId: "vertex-fixture", modelVersion: model,
      candidates: [{ content: { parts }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 } };
    return streaming ? eventStream(`data: ${JSON.stringify(result)}\n\n`) : Response.json(result);
  };
  const f = await fixture(t, mock, {}, providers);
  const other = await f.makeProject();
  const serviceAccount = "vertex-runner@vertex-fixture.iam.gserviceaccount.com";
  const config = { project: f.project.projectId, cloudProject: "vertex-fixture", location: "us-central1", serviceAccount };
  assert.throws(() => vertexWorkloads(JSON.stringify({ bad: { ...config, location: "invalid.example" } })), /CONNECTOR_VERTEX_WORKLOADS/);
  providers.set("google-vertex", geminiProvider(mock, vertexWorkloads(JSON.stringify({ vertex: config }), async (identity) => {
    tokenRequests++;
    assert.equal(identity, serviceAccount);
    if (failCredentials) throw new Error("Private credential error");
    return "fixture-vertex-token";
  })));
  const alias = "chat/vertex";
  await assert.rejects(saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
    provider: "google-vertex", name: "Invalid", providerKey: "fixture-illegal-vertex-api-key",
  }));
  for (const project of [f.project, other]) {
    const connectionId = await saveCompanyConnection(f.pool, project.projectId, f.encryptionKey, {
      provider: "google-vertex", name: "Vertex", workloadProfile: "vertex",
    });
    await saveCompanyModel(f.pool, project.projectId, undefined, {
      provider: "google-vertex", connectionId, model, alias, providerKey: null, modelId: null,
      priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null,
      contextLimit: 1000, outputLimit: 100,
    });
  }
  const post = (path: string, body: object, key = f.project.projectKey) =>
    f.endpoint("POST", `/v1/${path}`, key, { model: alias, ...body });
  const chat = { ...call, max_completion_tokens: 20 };
  const rejected = await post("chat/completions", chat, other.projectKey);
  assert.ok(rejected.statusCode >= 400);
  assert.equal(tokenRequests, 0);
  assert.equal(generations, 0);
  failCredentials = true;
  const unavailable = await post("chat/completions", chat);
  assert.ok(unavailable.statusCode >= 400);
  assert.doesNotMatch(unavailable.body, /Private credential error/);
  assert.equal(generations, 0);
  failCredentials = false;
  const json = await post("chat/completions", { ...chat, tools: [functionTool] });
  assert.equal(json.statusCode, 200, json.body);
  const message = json.json().choices[0].message;
  assert.match(message.tool_calls[0].id, /^call_gm_/);
  const streaming = await post("chat/completions", { ...chat, stream: true, messages: [...chat.messages, message, {
    role: "tool", tool_call_id: message.tool_calls[0].id, content: "fixture result",
  }] });
  assert.equal(streaming.statusCode, 200, streaming.body);
  assert.match(streaming.body, /Vertex verified/);
  const response = await post("responses", { input: "Read fixture", max_output_tokens: 20, stream: true,
    tools: [{ type: "function", ...functionTool.function }] });
  assert.equal(response.statusCode, 200, response.body);
  const done = response.body.split("\n").filter((line) => line.startsWith("data: ")).map((line) =>
    JSON.parse(line.slice(6))).find((event) => event.type === "response.completed");
  const result = await post("responses", { max_output_tokens: 20, input: [
    { role: "user", content: "Read fixture" }, ...done.response.output,
    { type: "function_call_output", call_id: done.response.output[0].call_id, output: "fixture result" },
  ] });
  assert.equal(result.statusCode, 200, result.body);
  assert.match(result.body, /Vertex verified/);
  assert.equal(generations, 4);
  const { rows } = await f.pool.query("SELECT state, calculated_microusd FROM requests");
  assert.equal(rows.filter((row) => row.state === "not_sent").length, 2);
  assert.equal(rows.filter((row) => row.state === "settled" && row.calculated_microusd === "30").length, 4);
});

test("Claude uses Messages, exchanges a project-scoped OAuth token, and never falls back to a saved API key", options, async (t) => {
  const providers = new Map(builtinProviders());
  const fallback = async () => { throw new Error("Unexpected provider fallback"); };
  const f = await fixture(t, fallback, {}, providers);
  const dir = await mkdtemp(join(await realpath(process.env.TEST_TEMP_ROOT ?? tmpdir()), "connector-oidc-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, "id-token");
  await writeFile(tokenFile, "fixture.identity.token", { mode: 0o600 });
  const organization = "00000000-0000-4000-8000-000000000001";
  const config = JSON.stringify({ claude: {
    project: f.project.projectId, tokenFile, organization, rule: "fdrl_test", workspace: "wrkspc_test", serviceAccount: "svac_test",
  } });
  let exchanges = 0, generations = 0, rejectExchange = false;
  const model = "claude-fixture-model";
  const apiKeyModel = "claude-fixture-key-model";
  const measured = { input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 0, output_tokens: 4 };
  const mock: typeof fetch = async (url, init) => {
    const req = new Request(url, init);
    const payload = await req.json();
    assert.equal(req.redirect, "error");
    if (req.url === "https://api.anthropic.com/v1/oauth/token") {
      exchanges++;
      assert.equal(req.headers.has("authorization"), false);
      assert.deepEqual(payload, { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: "fixture.identity.token",
        organization_id: organization, federation_rule_id: "fdrl_test", workspace_id: "wrkspc_test", service_account_id: "svac_test" });
      return rejectExchange ? Response.json({ error: "invalid_grant" }, { status: 401 })
        : Response.json({ access_token: "fixture-oauth-token", expires_in: 3600, token_type: "Bearer" });
    }
    generations++;
    assert.equal(req.url, "https://api.anthropic.com/v1/messages");
    assert.equal(payload.max_tokens, 10);
    assert.equal(payload.messages[0].role, "user");
    if (payload.model === apiKeyModel) {
      assert.equal(req.headers.get("authorization"), "Bearer sk-ant-api03-fixture-key");
      assert.equal(req.headers.has("anthropic-beta"), false);
    } else {
      assert.equal(payload.model, model);
      assert.equal(req.headers.get("authorization"), "Bearer fixture-oauth-token");
      assert.equal(req.headers.has("x-api-key"), false);
    }
    const msg = { id: "msg_fixture", model: payload.model, type: "message", role: "assistant",
      content: [{ type: "text", text: "Claude verified" }], stop_reason: "end_turn", usage: measured };
    if (!payload.stream) return Response.json(msg, { headers: { "request-id": "claude-fixture" } });
    assert.equal(payload.tools[0].name, "read_fixture");
    const frames = [
      { type: "message_start", message: { ...msg, content: [], stop_reason: null, usage: { ...measured, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_fixture", name: "read_fixture", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":' } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"fixture"}' } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    return eventStream(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""));
  };
  const workloads = anthropicWorkloads(config, mock);
  providers.set("anthropic", anthropicProvider(mock, workloads));
  await assert.rejects(workloads("claude", organization, AbortSignal.timeout(1000)));
  assert.equal(exchanges, 0);
  const saveClaude = async (nativeModel: string, alias: string, auth: { providerKey: string } | { workloadProfile: string }) => {
    const connectionId = await saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
      provider: "anthropic", name: alias, ...auth,
    });
    await saveCompanyModel(f.pool, f.project.projectId, undefined, {
      provider: "anthropic", connectionId, providerKey: null, modelId: null, model: nativeModel, alias,
      priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null, contextLimit: 1000, outputLimit: 100,
    });
    return connectionId;
  };
  const oidc = await saveClaude(model, "chat/claude", { workloadProfile: "claude" });
  await saveClaude(apiKeyModel, "chat/claude-key", { providerKey: "sk-ant-api03-fixture-key" });
  const post = (url: string, data: object) => f.endpoint("POST", `/v1/${url}`, f.project.projectKey, data);
  const oauthCall = { ...call, model: "chat/claude" };
  const notSupported = await post("responses", { model: "chat/claude", input: "Hello", truncation: "auto" });
  assert.equal(notSupported.statusCode, 400);
  assert.equal(exchanges, 0);
  const responses = await Promise.all([
    post("chat/completions", oauthCall),
    post("chat/completions", { ...oauthCall, stream: true, tools: [functionTool] }),
  ]);
  assert.equal(exchanges, 1);
  assert.equal(generations, 2);
  for (const result of responses) {
    assert.equal(result.statusCode, 200, result.body);
    const row = (await f.pool.query("SELECT * FROM requests WHERE id=$1", [result.headers["x-connector-request-id"]])).rows[0];
    assert.equal(row.connection_id, oidc);
    assert.equal(row.state, "settled");
    assert.equal(row.calculated_microusd, "23");
    assert.equal(row.usage.cached_input_tokens, 3);
  }
  assert.match(responses[0].body, /Claude verified/);
  assert.match(responses[1].body, /tool_calls/);
  assert.match(responses[1].body, /\[DONE\]/);
  assert.equal((await post("chat/completions", { ...call, model: "chat/claude-key" })).statusCode, 200);
  providers.set("anthropic", anthropicProvider(mock, anthropicWorkloads(config, mock)));
  rejectExchange = true;
  const failed = await post("chat/completions", oauthCall);
  assert.equal(failed.statusCode, 503);
  assert.doesNotMatch(failed.body, /invalid_grant|fixture-oauth-token/);
  assert.equal(generations, 3);
  assert.equal(exchanges, 2);
  const { rows: [last] } = await f.pool.query("SELECT state FROM requests WHERE id=$1", [failed.headers["x-connector-request-id"]]);
  assert.equal(last.state, "not_sent");
});

function chatToolStream(name: string, args: string) {
  const base = { id: "chatcmpl-tool", object: "chat.completion.chunk", model: providerModel, created: 1 };
  const split = Math.max(1, Math.floor(args.length / 2));
  const frames = [
    { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_fixture", type: "function", function: { name, arguments: args.slice(0, split) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(split) } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage },
  ];
  return eventStream(frames.map((frame) => `data: ${JSON.stringify({ ...base, ...frame })}\n\n`).join("") + "data: [DONE]\n\n");
}

async function fixture(t: TestContext, fetch: ProviderFetch, budgets: {
  workspace?: bigint; project?: bigint; contextLimit?: number; outputLimit?: number; beforePreferredIds?: boolean;
} = {}, providers?: ProviderRegistry) {
  const schema = `test_${randomBytes(8).toString("hex")}`;
  const admin = new pg.Pool({ connectionString: database });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: database, options: `-c search_path=${schema}` });
  const encryptionKey = randomBytes(32);
  const app = await createApp({
    pool, encryptionKey,
    providers: providers ?? builtinProviders((apiKey) => new OpenAI({ apiKey, fetch, maxRetries: 0, logLevel: "off" })),
  });
  t.after(async () => {
    try {
      await app.close();
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  });
  if (budgets.beforePreferredIds) {
    const source = new URL("../migrations/", import.meta.url);
    const dir = await mkdtemp(join(tmpdir(), "openconnector-preferred-ids-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const file of await readdir(source)) {
      if (file < "018_") await symlink(new URL(file, source), join(dir, file));
    }
    await migrate(pool, pathToFileURL(`${dir}/`));
  } else {
    await migrate(pool);
    await migrate(pool);
  }
  const makeProject = (workspaceId?: string, alias = "chat/primary") => provision(pool, {
    encryptionKey, workspaceId, providerKey: "fake-provider-key", providerModel, alias,
    contextLimit: budgets.contextLimit ?? 1000, outputLimit: budgets.outputLimit ?? 100,
    inputRate: 1_000_000n, outputRate: 2_000_000n,
    cachedInputRate: 500_000n, workspaceBudget: budgets.workspace ?? 5000n,
    projectBudget: budgets.project ?? 5000n, priceVersion: "test-price",
  });
  const project = await makeProject();
  function endpoint(method: "GET" | "POST", url: string, key = project.projectKey, payload?: object) {
    return app.inject({ method, url, headers: { authorization: `Bearer ${key}` }, payload });
  }
  return { app, pool, project, makeProject, endpoint, encryptionKey };
}

test("Jev uses project-scoped decision routes, bounds concurrent spend, and preserves each provider's metering", options, async (t) => {
  const questions = {
    billing: { type: "noul", instructions: "Is this about billing?" },
    team: { type: "choice", criteria: { support: "Support", accounts: "Accounts" } },
    urgency: { type: "score", criteria: ["Can wait", "Immediate"] },
  };
  const payload = { state: { message: "I was billed twice" }, questions };
  const answers = {
    billing: { type: "noul", noul: 0.95 },
    team: { type: "choice", choice: "accounts", probabilities: { support: 0.1, accounts: 0.9 }, confidence: 0.8 },
    urgency: { type: "score", score: 0.3, legend: { 0: "Can wait", 1: "Immediate" }, probabilities: { 0: 0.7, 1: 0.3 } },
  };
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const upstreamPending = new Promise<void>((resolve) => { release = resolve; });
  let directCalls = 0;
  let routedCalls = 0;
  let omitCost = false;
  const mock: typeof fetch = async (target, init) => {
    const request = new Request(target, init);
    assert.equal(request.redirect, "error");
    const body = await request.json();
    if (request.url === "https://api.typesafe.ai/v1/systemone") {
      directCalls++;
      assert.equal(request.headers.get("authorization"), "Bearer fixture-typesafe-key");
      assert.deepEqual(body, { ...payload, model: "jev-1.14.0" });
      enter();
      await upstreamPending;
      return Response.json({ model: "jev-1.14.0", usage: { input_tokens: 120, output_tokens: 12 }, answers });
    }
    routedCalls++;
    assert.equal(request.url, "https://openrouter.ai/api/alpha/decisions");
    assert.equal(request.headers.get("authorization"), "Bearer fixture-router-key");
    assert.deepEqual(body, {
      ...payload, model: "typesafe/jev-1.14", provider: {
        only: ["typesafe"], allow_fallbacks: false, data_collection: "deny",
        max_price: { prompt: "0.042000", completion: "0", request: "0", image: "0", audio: "0" },
      },
    });
    return Response.json({ id: "gen-dec-fixture", model: "typesafe/jev-1.14-20261014", answers,
      usage: { input_tokens: 120, output_tokens: 12, input_tokens_details: { cached_tokens: 10 },
        ...(omitCost ? {} : { cost: 0.0000075 }) },
    });
  };
  const providers = new Map(builtinProviders());
  providers.set("typesafe", { decision: decisionProvider("typesafe", mock) });
  providers.set("openrouter", openRouterProvider(mock));
  const f = await fixture(t, mock, { project: 13_000n, workspace: 13_000n }, providers);
  const { projectId, projectKey } = f.project;
  const other = await f.makeProject();
  const direct = await saveCompanyConnection(f.pool, projectId, f.encryptionKey,
    { provider: "typesafe", name: "TypeSafe", providerKey: "fixture-typesafe-key" });
  const router = await saveCompanyConnection(f.pool, projectId, f.encryptionKey,
    { provider: "openrouter", name: "OpenRouter", providerKey: "fixture-router-key" });
  const common = { modelId: null, providerKey: null, priceVersion: "fixture", inputRate: 42_000n };
  await saveCompanyModel(f.pool, projectId, undefined, {
    ...common, capability: "decision", provider: "typesafe", model: "jev-1.14.0", alias: "decision/primary", connectionId: direct,
  });
  await saveCompanyModel(f.pool, projectId, undefined, {
    ...common, capability: "decision", provider: "openrouter", model: "typesafe/jev-1.14", alias: "decision/routed", connectionId: router,
  });
  assert.equal((await f.endpoint("GET", "/openapi.json")).json().paths["/v1/decisions"].post.responses["200"]
    .content["application/json"].schema.required.includes("answers"), true);
  const models = (await f.endpoint("GET", "/v1/models")).json().data;
  assert.ok(models.some((model: { id: string; capability: string; is_default: boolean; available: boolean }) =>
    model.id === "decision/primary" && model.capability === "decision" && model.is_default && model.available));
  assert.equal((await f.endpoint("POST", "/v1/decisions", other.projectKey, payload)).statusCode, 404);
  assert.equal((await f.endpoint("POST", "/v1/decisions", projectKey, { ...payload, model: "chat/primary" })).statusCode, 404);
  assert.equal((await f.endpoint("POST", "/v1/chat/completions", projectKey, { ...call, model: "decision/primary" })).statusCode, 404);
  assert.equal((await f.endpoint("POST", "/v1/decisions", projectKey, { ...payload, stream: true })).statusCode, 400);

  const routed = { ...payload, model: "decision/routed" };
  const pending = f.endpoint("POST", "/v1/decisions", projectKey, payload);
  try {
    await Promise.race([entered, pending.then((response) => assert.fail(response.body))]);
    assert.equal((await f.endpoint("POST", "/v1/decisions", projectKey, routed)).statusCode, 402);
  } finally {
    release();
  }
  const result = await pending;
  assert.equal(result.statusCode, 200, result.body);
  assert.deepEqual(result.json(), {
    model: "jev-1.14.0", answers, usage: { input_tokens: 120, output_tokens: 12, cached_input_tokens: null },
  });
  const routedResult = await f.endpoint("POST", "/v1/decisions", projectKey, routed);
  assert.equal(routedResult.statusCode, 200, routedResult.body);
  assert.equal(routedResult.json().usage.cached_input_tokens, 10);
  omitCost = true;
  assert.equal((await f.endpoint("POST", "/v1/decisions", projectKey, routed)).statusCode, 200);
  assert.equal((await f.endpoint("POST", "/v1/decisions", projectKey, routed)).statusCode, 402);

  const ledger = (await f.endpoint("GET", "/v1/usage")).json().data;
  assert.deepEqual(ledger.map((row: { capability: string; state: string; calculated_microusd: string; confirmed_microusd: string | null }) =>
    [row.capability, row.state, row.calculated_microusd, row.confirmed_microusd]), [
    ["decision", "unconfirmed", "6", null], ["decision", "settled", "6", "8"], ["decision", "settled", "6", null],
  ]);
  assert.equal(ledger[1].connection_id, router);
  assert.equal(ledger[1].reported_model, "typesafe/jev-1.14-20261014");
  assert.equal(directCalls, 1);
  assert.equal(routedCalls, 2);
});

test("existing model IDs gain a preferred ID only when it resolves to the same connection", options, async (t) => {
  const f = await fixture(t, async () => { throw new Error("Unexpected generation"); }, { beforePreferredIds: true });
  const oauthModel = "fixture-oauth";
  const connectionId = randomUUID();
  await f.pool.query(`INSERT INTO connections (id,workspace_id,provider,payer,credential,auth_mode,oauth_models)
    VALUES ($1,$2,'openai-chatgpt','company','fixture','chatgpt-oauth',$3)`,
  [connectionId, f.project.workspaceId, [oauthModel, providerModel]]);
  await f.pool.query(`INSERT INTO project_company_connections (workspace_id,project_id,connection_id,provider,name)
    VALUES ($1,$2,$3,'openai-chatgpt','OAuth fixture')`,
  [f.project.workspaceId, f.project.projectId, connectionId]);
  for (const [alias, model] of [["chat/chatgpt", oauthModel], ["chat/conflict", providerModel]]) {
    await f.pool.query(`INSERT INTO project_models (id,workspace_id,project_id,provider,connection_id,
      alias,provider_model,price_version,input_rate,output_rate,context_limit,output_limit)
      VALUES (gen_random_uuid(),$1,$2,'openai-chatgpt',$3,$4,$5,'fixture',0,0,1,1)`,
    [f.project.workspaceId, f.project.projectId, connectionId, alias, model]);
  }
  await migrate(f.pool);
  const auth = { workspace_id: f.project.workspaceId, project_id: f.project.projectId, key_id: f.project.keyId };
  assert.equal((await findRoute(f.pool, auth, `openai/${oauthModel}`))?.connectionId, connectionId);
  assert.equal((await findRoute(f.pool, auth, "chat/chatgpt"))?.connectionId, connectionId);
  assert.equal((await findRoute(f.pool, auth, "chat/conflict"))?.connectionId, connectionId);
  assert.equal(await findRoute(f.pool, auth, `openai/${providerModel}`), undefined);
  assert.equal((await findRoute(f.pool, auth, "chat/primary"))?.provider, "openai");
  assert.equal((await findRoute(f.pool, auth, providerModel))?.provider, "openai");
  const ids = (await f.endpoint("GET", "/v1/models")).json().data.map((model: { id: string }) => model.id);
  assert.ok(ids.includes("chat/chatgpt") && ids.includes(`openai/${oauthModel}`));
  assert.ok(!ids.includes(`openai/${providerModel}`));
  const { routes } = await projectDetails(f.pool, f.project.projectId);
  const oauthRoute = routes.find((route) => route.alias === `openai/${oauthModel}`);
  assert.equal(oauthRoute?.legacy_alias, "chat/chatgpt");
  const other = await f.makeProject();
  await assert.rejects(deleteCompanyModel(f.pool, other.projectId, oauthRoute!.id, false), ConsoleNotFound);
  await assert.rejects(deleteCompanyModel(f.pool, f.project.projectId, oauthRoute!.id, true), StaleConnection);
  await deleteCompanyModel(f.pool, f.project.projectId, oauthRoute!.id, false);
  assert.equal(await findRoute(f.pool, auth, `openai/${oauthModel}`), undefined);
  assert.equal(await findRoute(f.pool, auth, "chat/chatgpt"), undefined);
  assert.equal((await findRoute(f.pool, auth, "chat/conflict"))?.connectionId, connectionId);
  const defaultRoute = await findRoute(f.pool, auth);
  assert.ok(defaultRoute);
  await deleteCompanyModel(f.pool, f.project.projectId, defaultRoute.id, true);
  assert.equal(await findRoute(f.pool, auth), undefined);
});

test("OpenCode Go isolates coding sessions and distinguishes allowance from balance; Console uses its own endpoint", options, async (t) => {
  const providerKey = "oc_sk_fixture-one-workspace";
  const expectedSessions: string[] = [];
  let outcome: "go" | "overage" | "missing" | "limited" = "go";
  const upstreams: string[] = [];
  const mock: typeof fetch = async (url, init) => {
    const req = new Request(url, init);
    upstreams.push(req.url);
    const body = await req.json();
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.get("authorization"), `Bearer ${providerKey}`);
    assert.equal(req.headers.get("user-agent"), "OpenConnector/0.1");
    const go = req.url.startsWith("https://opencode.ai/inference/go/openai/v1/");
    if (go) {
      assert.equal(body.model, "kimi-k3");
      const session = req.headers.get("x-opencode-session");
      assert.match(session ?? "", /^ses_[a-f0-9]{32}$/);
      expectedSessions.push(session!);
    } else {
      assert.ok(req.url.startsWith("https://opencode.ai/inference/openai/v1/"));
      assert.equal(body.model, "gpt-5.4-mini");
      assert.equal(req.headers.has("x-opencode-session"), false);
    }
    assert.equal(body.store, false);
    if (go && outcome === "limited") return Response.json({ error: { message: "private quota body" } }, { status: 429 });
    const billing = go && outcome === "missing" ? { cost: 0 } : {
      cost: go && outcome === "go" ? 0 : 0.000041,
      opencode: {
        billing_source: go && outcome === "go" ? "go" : "balance",
        list_cost: 0.000049, ...(go && outcome === "go" ? { allowance: 0.000023 } : {}),
        tokens: { input: 14, output: 5, reasoning: 1, cache_read: 4, cache_write_5m: 2, cache_write_1h: 0 },
      },
    };
    if (req.url.endsWith("/responses")) {
      assert.equal(body.max_output_tokens, 20);
      const response = { id: "resp_go", object: "response", status: "completed", model: body.model, output: [],
        usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, ...billing } };
      return body.stream ? eventStream(`event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed", sequence_number: 0, response,
      })}\n\n`) : Response.json(response);
    }
    assert.match(req.url, /\/chat\/completions$/);
    assert.equal(body.max_completion_tokens, 10);
    const metered = { ...usage, ...billing };
    if (!body.stream) return Response.json({ ...completion, model: body.model, usage: metered });
    assert.equal(body.stream_options.include_usage, true);
    assert.deepEqual(body.tools, [functionTool]);
    const base = { id: "go_stream", model: body.model, object: "chat.completion.chunk", created: 1 };
    return eventStream([
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_go", type: "function",
        function: { name: "read_fixture", arguments: '{"path":"example"}' } }] }, finish_reason: "tool_calls" }] },
      { ...base, choices: [], usage: metered },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  };
  const providers = new Map(builtinProviders(() => { throw new Error("Unexpected OpenAI fallback"); }));
  providers.set("opencode-go", openCodeProvider("go", mock));
  providers.set("opencode", openCodeProvider("balance", mock));
  const f = await fixture(t, mock, {}, providers);
  async function configure(projectId: string, provider: "opencode-go" | "opencode") {
    const connection = await saveCompanyConnection(f.pool, projectId, f.encryptionKey, { provider, name: provider, providerKey });
    await saveCompanyModel(f.pool, projectId, undefined, {
      provider, connectionId: connection, modelId: null, providerKey: null, alias: `chat/${provider}`,
      model: provider === "opencode-go" ? "kimi-k3" : "gpt-5.4-mini",
      priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null, contextLimit: 1000, outputLimit: 100,
    });
    return connection;
  }
  const goConnection = await configure(f.project.projectId, "opencode-go");
  const paygConnection = await configure(f.project.projectId, "opencode");
  const other = await f.makeProject();
  await configure(other.projectId, "opencode-go");
  const post = (path: string, body: object, session?: string, projectKey = f.project.projectKey, alias = "chat/opencode-go") =>
    f.app.inject({ method: "POST", url: `/v1/${path}`, payload: { ...body, model: alias },
      headers: { authorization: `Bearer ${projectKey}`, ...(session === undefined ? {} : { "x-opencode-session": session }) } });
  const ledger = async (id: unknown) => (await f.pool.query("SELECT * FROM requests WHERE id=$1", [id])).rows[0];
  for (const [path, body] of [["chat/completions", call], ["responses", { input: "Write a fixture test", max_output_tokens: 20 }]] as const) {
    assert.equal((await post(path, body)).json().error.code, "session_required");
    assert.equal((await post(path, body, "session,duplicate")).json().error.code, "invalid_session");
  }
  assert.equal(upstreams.length, 0);
  assert.equal((await f.pool.query("SELECT 1 FROM requests")).rowCount, 0);
  const codeSession = "coding-room-1";
  for (const [path, body] of [
    ["chat/completions", call], ["chat/completions", { ...call, stream: true, tools: [functionTool] }],
    ["responses", { input: "Write a fixture test", max_output_tokens: 20 }],
    ["responses", { input: "Write a fixture test", max_output_tokens: 20, stream: true }],
  ] as const) {
    const res = await post(path, body, codeSession);
    assert.equal(res.statusCode, 200, res.body);
    assert.doesNotMatch(res.body, /list_cost|billing_source|allowance/);
    const row = await ledger(res.headers["x-connector-request-id"]);
    assert.equal(row.connection_id, goConnection);
    assert.equal(row.confirmed_microusd, "0");
    assert.equal(row.state, "settled");
    assert.equal(row.usage.cache_write_5m_input_tokens, 2);
    assert.deepEqual(row.usage.provider_billing, { source: "go", list_microusd: "49", allowance_microusd: "23" });
  }
  assert.equal(new Set(expectedSessions).size, 1);
  assert.equal((await post("chat/completions", call, codeSession, other.projectKey)).statusCode, 200);
  assert.notEqual(expectedSessions[0], expectedSessions.at(-1));
  outcome = "missing";
  const missing = await post("chat/completions", call, codeSession);
  assert.equal((await ledger(missing.headers["x-connector-request-id"])).state, "unconfirmed");
  outcome = "overage";
  const overage = await post("chat/completions", call, codeSession);
  const overageRow = await ledger(overage.headers["x-connector-request-id"]);
  assert.equal(overageRow.usage.provider_billing.source, "balance");
  assert.equal(overageRow.confirmed_microusd, "41");
  outcome = "limited";
  const n = upstreams.length;
  const limited = await post("chat/completions", call, codeSession);
  assert.equal(limited.statusCode, 429);
  assert.doesNotMatch(limited.body, /private quota body/);
  assert.equal(upstreams.length, n + 1);
  const balance = await post("chat/completions", call, undefined, f.project.projectKey, "chat/opencode");
  assert.equal(balance.statusCode, 200, balance.body);
  const row = await ledger(balance.headers["x-connector-request-id"]);
  assert.equal(row.connection_id, paygConnection);
  assert.equal(row.confirmed_microusd, "41");
});

test("Mistral uses fixed Chat Completions upstream for both public text APIs", options, async (t) => {
  let calls = 0;
  const model = "mistral-large-latest";
  const mock: typeof fetch = async (url, init) => {
    calls++;
    const req = new Request(url, init);
    assert.equal(req.url, "https://api.mistral.ai/v1/chat/completions");
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.get("authorization"), "Bearer fixture-mistral-key");
    const body = await req.json();
    assert.equal(body.model, model);
    assert.equal(body.max_tokens, 20);
    assert.equal(body.max_completion_tokens, undefined);
    assert.equal(body.stream_options, undefined);
    if (!body.stream) return Response.json({ ...completion, model });
    assert.equal(body.tools[0].function.name, "read_fixture");
    const base = { id: "mistral-cmpl", model, object: "chat.completion.chunk", created: 1 };
    return eventStream([
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "tool12345",
        function: { name: "read_fixture", arguments: { path: "example" } } }] }, finish_reason: "tool_calls" }], usage },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  };
  const providers = new Map(builtinProviders());
  providers.set("mistral", mistralProvider(mock));
  const f = await fixture(t, mock, {}, providers);
  const connectionId = await saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
    provider: "mistral", name: "Mistral", providerKey: "fixture-mistral-key",
  });
  await saveCompanyModel(f.pool, f.project.projectId, undefined, {
    provider: "mistral", connectionId, providerKey: null, modelId: null, model, alias: "chat/mistral",
    priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null, contextLimit: 1000, outputLimit: 100,
  });
  const result = await f.endpoint("POST", "/v1/chat/completions", undefined, { ...call, model: "chat/mistral", max_completion_tokens: 20 });
  assert.equal(result.statusCode, 200, result.body);
  const streamed = await f.endpoint("POST", "/v1/responses", undefined, {
    input: "Write a fixture test", stream: true, model: "chat/mistral", max_output_tokens: 20,
    tools: [{ type: "function", ...functionTool.function }],
  });
  assert.equal(streamed.statusCode, 200, streamed.body);
  assert.match(streamed.body, /response\.function_call_arguments\.done/);
  assert.match(streamed.body, /event: response.completed/);
  assert.equal(calls, 2);
  const { rows } = await f.pool.query("SELECT connection_id, state, calculated_microusd FROM requests");
  for (const row of rows) assert.deepEqual(row, { connection_id: connectionId, state: "settled", calculated_microusd: "30" });
});

test("OpenRouter pins routing and settles reported cost on both public text protocols", options, async (t) => {
  let calls = 0;
  let upstreamError = false;
  let omitCost = false;
  const model = "fixture/router-model";
  const target = "fixture/region";
  const mockUpstream: typeof fetch = async (url, init) => {
    calls++;
    const request = new Request(url, init);
    assert.equal(request.headers.get("authorization"), "Bearer fixture-router-key");
    assert.equal(request.redirect, "error");
    const body = await request.json();
    assert.equal(body.model, model);
    assert.deepEqual(body.provider, {
      only: [target], order: [target], allow_fallbacks: false, require_parameters: true, data_collection: "deny",
      max_price: { prompt: "1.000000", completion: "2.000000", request: "0", image: "0", audio: "0" },
    });
    assert.equal(body.models, undefined);
    if (upstreamError) return Response.json({ error: { message: "private upstream failure" } }, { status: 429 });
    const cost = omitCost ? {} : { cost: 0.000041, is_byok: false };
    if (request.url === "https://openrouter.ai/api/v1/responses") {
      assert.equal(body.store, false);
      const response = { id: "gen-response", object: "response", model, status: "completed", output: [],
        usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, ...cost } };
      if (!body.stream) return Response.json(response);
      return eventStream(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", sequence_number: 0, response })}\n\n`);
    }
    assert.equal(request.url, "https://openrouter.ai/api/v1/chat/completions");
    const measured = { ...usage, ...cost, prompt_tokens_details: { cached_tokens: 4, cache_write_tokens: 3 } };
    if (!body.stream) return Response.json({ ...completion, model, usage: measured });
    assert.deepEqual(body.tools, [functionTool]);
    assert.equal(body.stream_options, undefined);
    const base = { id: "gen-chat", model, object: "chat.completion.chunk", created: 1 };
    return eventStream([
      { ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_router", type: "function",
        function: { name: "read_fixture", arguments: "{}" } }] }, finish_reason: "tool_calls" }] },
      { ...base, choices: [], usage: measured },
    ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n");
  };
  const fallback = async () => { assert.fail("Must not fall back to OpenAI"); };
  const providers = new Map(builtinProviders((apiKey) => new OpenAI({ apiKey, fetch: fallback, maxRetries: 0 })));
  providers.set("openrouter", openRouterProvider(mockUpstream));
  const f = await fixture(t, fallback, {}, providers);
  const { projectId, projectKey } = f.project;
  const connectionId = await saveCompanyConnection(f.pool, projectId, f.encryptionKey,
    { provider: "openrouter", name: "OpenRouter test", providerKey: "fixture-router-key" });
  await saveCompanyModel(f.pool, projectId, undefined, {
    provider: "openrouter", providerKey: null, modelId: null, model, connectionId, routingTarget: target, alias: "chat/router",
    priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: null, contextLimit: 1000, outputLimit: 100,
  });
  const { rows: [route] } = await f.pool.query("SELECT id FROM project_models WHERE project_id=$1 AND provider='openrouter'", [projectId]);
  await selectDefaultModel(f.pool, projectId, route.id);
  await assert.rejects(activateByok(f.pool, { seal: fallback }, {
    projectId, provider: "openrouter", expected: null, providerKey: "never-sent", requestLimit: 1, unitLimit: 2000,
  }), VaultUnavailable);

  const post = (path: string, body: object) => f.endpoint("POST", `/v1/${path}`, projectKey, body);
  const getLedger = async (requestId: unknown) => (await f.pool.query("SELECT * FROM requests WHERE id=$1", [requestId])).rows[0];
  const rejected = await post("chat/completions", { ...call, verbosity: "high" });
  assert.equal(rejected.statusCode, 400);
  assert.equal(calls, 0);
  assert.equal((await f.pool.query("SELECT 1 FROM requests")).rowCount, 0);
  for (const [path, payload] of [
    ["chat/completions", call],
    ["chat/completions", { ...call, stream: true, tools: [functionTool] }],
    ["responses", { input: "Hello", max_output_tokens: 20 }],
    ["responses", { input: "Hello", max_output_tokens: 20, stream: true }],
  ] as const) {
    const result = await post(path, payload);
    assert.equal(result.statusCode, 200, result.body);
    if ("stream" in payload && path === "chat/completions") {
      assert.match(result.body, /"name":"read_fixture"/);
      assert.match(result.body, /\[DONE\]/);
      assert.doesNotMatch(result.body, /"usage"/);
    }
    if ("stream" in payload && path === "responses") assert.match(result.body, /event: response.completed/);
    const ledger = await getLedger(result.headers["x-connector-request-id"]);
    assert.equal(ledger.connection_id, connectionId);
    assert.equal(ledger.routing_target, target);
    assert.equal(ledger.state, "settled");
    assert.equal(ledger.confirmed_microusd, "41");
    assert.equal(ledger.calculated_microusd, "30");
    if (path === "chat/completions") assert.equal(ledger.usage.cache_write_input_tokens, 3);
  }
  omitCost = true;
  const unknown = await post("chat/completions", call);
  const ledger = await getLedger(unknown.headers["x-connector-request-id"]);
  assert.equal(ledger.state, "unconfirmed");
  assert.equal(ledger.confirmed_microusd, null);
  upstreamError = true;
  const failed = await post("chat/completions", call);
  assert.equal(failed.statusCode, 429);
  assert.doesNotMatch(failed.body, /private upstream failure/);
  assert.equal(calls, 6);
});

test("Gemini uses native generateContent JSON and streams, and rejects unsupported features before billing", options, async (t) => {
  const model = "gemini-3.5-flash-lite";
  let requests = 0;
  const providers = new Map(builtinProviders());
  const mock: typeof fetch = async (url, init) => {
    requests++;
    const req = new Request(url, init);
    assert.equal(req.headers.get("x-goog-api-key"), "fixture-gemini-key");
    assert.equal(req.headers.has("authorization"), false);
    assert.equal(req.redirect, "error");
    assert.deepEqual(await req.json(), {
      contents: [{ role: "user", parts: [{ text: call.messages[0].content }] }],
      generationConfig: { maxOutputTokens: 10, candidateCount: 1, thinkingConfig: { thinkingLevel: "MINIMAL" } },
    });
    const metadata = { promptTokenCount: 19, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 25, cachedContentTokenCount: 3 };
    const base = { modelVersion: model, responseId: "gemini-fixture" };
    const frame = { ...base, candidates: [{ content: { parts: [{ text: "Gemini verified" }] } }] };
    const stop = { ...base, candidates: [{ finishReason: "STOP" }], usageMetadata: metadata };
    if (requests === 1) {
      assert.equal(req.url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`);
      return Response.json({ ...stop, candidates: [{ ...frame.candidates[0], finishReason: "STOP" }] });
    }
    assert.equal(req.url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`);
    return eventStream([frame, stop].map((item) => `data: ${JSON.stringify(item)}\n\n`).join(""));
  };
  providers.set("gemini", geminiProvider(mock));
  const f = await fixture(t, mock, { project: 1_000_000n, workspace: 1_000_000n }, providers);
  const connectionId = await saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
    provider: "gemini", name: "Gemini", providerKey: "fixture-gemini-key",
  });
  await saveCompanyModel(f.pool, f.project.projectId, undefined, {
    provider: "gemini", connectionId, providerKey: null, modelId: null, model, alias: "chat/gemini",
    priceVersion: "fixture", inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: 500_000n, contextLimit: 1000, outputLimit: 100,
  });
  const post = (path: string, data: object) => f.endpoint("POST", `/v1/${path}`, f.project.projectKey, { ...data, model: "chat/gemini" });
  assert.equal((await post("chat/completions", { ...call, tools: [functionTool], parallel_tool_calls: false })).statusCode, 400);
  assert.equal((await post("responses", { input: "Hello", include: ["reasoning.encrypted_content"] })).statusCode, 400);
  assert.equal(requests, 0);
  assert.equal((await f.pool.query("SELECT 1 FROM requests")).rowCount, 0);
  for (const stream of [false, true]) {
    const result = await post("chat/completions", { ...call, stream });
    assert.equal(result.statusCode, 200, result.body);
    assert.match(result.body, /Gemini verified/);
    if (stream) assert.match(result.body, /\[DONE\]/);
    const { rows: [row] } = await f.pool.query("SELECT * FROM requests WHERE id=$1", [result.headers["x-connector-request-id"]]);
    assert.equal(row.provider, "gemini");
    assert.equal(row.connection_id, connectionId);
    assert.equal(row.state, "settled");
    assert.equal(row.calculated_microusd, "30");
    assert.equal(row.reserved_microusd, "132092");
    assert.equal(row.usage.reasoning_output_tokens, 2);
  }
  assert.equal(requests, 2);
});

for (const provider of ["anthropic", "gemini"] as const) {
  test(`${provider}: SDKs complete Responses and Chat tool round trips`, { ...options, timeout: 90_000 }, async (t) => {
    const model = provider === "gemini" ? "gemini-3.5-flash-lite" : "claude-fixture";
    const providerKey = provider === "gemini" ? "fixture-gemini-key" : "sk-ant-api03-fixture-key";
    const alias = `chat/${provider}`;
    const signature = Buffer.alloc(700, 7).toString("base64");
    const output = "fixture result";
    const nativeId = "fixture_tool_id";
    const args = { path: "example" };
    let replayed = 0, calls = 0, textReplays = 0;
    const native: typeof fetch = async (url, init) => {
      calls++;
      const req = new Request(url, init);
      const body = await req.json();
      if (provider === "anthropic") {
        assert.equal(req.url, "https://api.anthropic.com/v1/messages");
        assert.equal(body.model, model);
        assert.equal(req.headers.get("authorization"), `Bearer ${providerKey}`);
        assert.equal(body.max_tokens, 20);
        const tail = body.messages.at(-1);
        if (tail?.content === "Read it again") {
          assert.deepEqual(body.messages.at(-2), { role: "assistant", content: [{ type: "text", text: output }] });
          textReplays++;
        }
        const replay = typeof tail?.content === "object" && tail.content[0]?.type === "tool_result";
        if (replay) {
          assert.deepEqual(tail.content, [{ type: "tool_result", tool_use_id: nativeId, content: output }]);
          assert.deepEqual(body.messages.at(-2).content, [{ type: "tool_use", id: nativeId, name: "read_fixture", input: args }]);
          replayed++;
        }
        const tool = !replay && body.tools?.length;
        if (tool) assert.equal(body.tools[0].name, "read_fixture");
        const measured = { input_tokens: 14, cache_read_input_tokens: 3, output_tokens: 5 };
        const block = tool ? { type: "tool_use", id: nativeId, name: "read_fixture", input: args } : { type: "text", text: output };
        const stop_reason = tool ? "tool_use" : "end_turn";
        const message = { id: "msg_native", model, type: "message", role: "assistant", content: [block], stop_reason, usage: measured };
        if (!body.stream) return Response.json(message);
        const frames = [
          { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { ...measured, output_tokens: 0 } } },
          { type: "content_block_start", index: 0, content_block: tool ? { ...block, input: {} } : { ...block, text: "" } },
          ...(tool ? ['{"path":', '"example"}'].map((partial_json) => ({
            type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json },
          })) : [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: output } }]),
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 5 } },
          { type: "message_stop" },
        ];
        return eventStream(frames.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
      }

      assert.equal(req.headers.get("x-goog-api-key"), providerKey);
      assert.equal(body.generationConfig.maxOutputTokens, 20);
      const contents = body.contents;
      if (contents.at(-1)?.parts[0]?.text === "Read it again") {
        assert.deepEqual(contents.at(-2), { role: "model", parts: [{ text: output }] });
        textReplays++;
      }
      const response = contents.at(-1)?.parts[0]?.functionResponse;
      if (response) {
        assert.deepEqual(response, { name: "read_fixture", id: nativeId, response: { output } });
        assert.deepEqual(contents.at(-2).parts, [{ functionCall: { name: "read_fixture", id: nativeId, args }, thoughtSignature: signature }]);
        replayed++;
      }
      const tool = !response && body.tools?.length;
      if (tool) {
        assert.equal(body.tools[0].functionDeclarations[0].name, "read_fixture");
        assert.equal(body.toolConfig.functionCallingConfig.mode, "AUTO");
      }
      const parts = tool ? [{ functionCall: { name: "read_fixture", id: nativeId, args }, thoughtSignature: signature }] : [{ text: output }];
      const usageMetadata = { promptTokenCount: 17, candidatesTokenCount: 4, thoughtsTokenCount: 1, totalTokenCount: 22, cachedContentTokenCount: 3 };
      const base = { responseId: "gemini_response", modelVersion: model };
      if (req.url.endsWith(":generateContent")) {
        return Response.json({ ...base, candidates: [{ content: { parts }, finishReason: "STOP" }], usageMetadata });
      }
      assert.equal(req.url, `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`);
      return eventStream([
        { ...base, candidates: [{ content: { parts } }] },
        { ...base, candidates: [{ finishReason: "STOP" }], usageMetadata },
      ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
    };
    const providers = new Map(builtinProviders());
    providers.set(provider, provider === "anthropic" ? anthropicProvider(native) : geminiProvider(native));
    const f = await fixture(t, native, { workspace: 1_000_000n, project: 1_000_000n }, providers);
    const connectionId = await saveCompanyConnection(f.pool, f.project.projectId, f.encryptionKey, {
      provider, name: provider, providerKey,
    });
    await saveCompanyModel(f.pool, f.project.projectId, undefined, {
      modelId: null, providerKey: null, connectionId, alias, model, provider, priceVersion: "test-price",
      inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: 500_000n, contextLimit: 1000, outputLimit: 100,
    });
    const traffic: string[] = [];
    const validation: string[] = [];
    let itemReferences = 0;
    f.app.addHook("onResponse", async (req, reply) => {
      traffic.push(`${req.url}:${reply.statusCode}`);
      if (req.url === "/v1/responses") {
        const input = (req.body as ResponsesRequest | undefined)?.input;
        if (Array.isArray(input) && input.some((item) => item.type === "item_reference")) itemReferences++;
      }
    });
    f.app.addHook("onError", async (_req, _reply, error) => {
      if (error.validation) validation.push(...error.validation.map((issue) =>
        `${issue.instancePath}:${issue.keyword}:${JSON.stringify(issue.params)}`));
    });
    const baseURL = `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
    const client = new OpenAI({ apiKey: f.project.projectKey, maxRetries: 0, baseURL });
    const text = "Read the fixture";
    const tool = { type: "function", ...functionTool.function, strict: false } as const;
    const initial = { model: alias, input: text, max_output_tokens: 20, tools: [tool] };
    const json = await client.responses.create(initial);
    assert.equal(json.status, "completed");
    assert.equal(json.output[0]?.type, "function_call");
    assert.equal(json.usage?.output_tokens, 5);

    const stream = client.responses.stream(initial);
    const events: OpenAI.Responses.ResponseStreamEvent[] = [];
    for await (const event of stream) events.push(event);
    const terminal = await stream.finalResponse();
    assert.equal(events[0]?.type, "response.created");
    assert.equal(events.at(-1)?.type, "response.completed");
    assert.deepEqual(events.map((event) => event.sequence_number), events.map((_, index) => index));
    const wireTerminal = events.at(-1);
    assert.ok(wireTerminal?.type === "response.completed");
    assert.equal(terminal.id, wireTerminal.response.id);
    const streamedCall = wireTerminal.response.output[0];
    assert.ok(streamedCall?.type === "function_call");
    assert.deepEqual(JSON.parse(streamedCall.arguments), args);
    assert.ok(events.some((event) => event.type === "response.function_call_arguments.delta"));
    assert.ok(events.some((event) => event.type === "response.function_call_arguments.done" &&
      event.item_id === streamedCall.id && event.arguments === streamedCall.arguments));
    if (provider === "gemini") assert.ok(streamedCall.call_id.length > 512);
    const continuation: OpenAI.Responses.ResponseInput = [
      { role: "user", content: text }, streamedCall,
      { type: "function_call_output", call_id: streamedCall.call_id, output },
    ];
    const followup = client.responses.stream({ ...initial, input: continuation });
    let delta = "";
    for await (const event of followup) if (event.type === "response.output_text.delta") delta += event.delta;
    assert.equal(delta, output);
    assert.equal((await followup.finalResponse()).output_text, output);

    const messages = [{ role: "user", content: text }] as const;
    const chatParams = { model: alias, max_completion_tokens: 20, tools: [functionTool] } as const;
    const chat = await client.chat.completions.create({ ...chatParams, messages: [...messages], tools: [...chatParams.tools] });
    const assistant = chat.choices[0].message;
    const callId = assistant.tool_calls?.[0]?.id;
    assert.equal(chat.choices[0].finish_reason, "tool_calls");
    assert.ok(callId);
    const answer = await client.chat.completions.create({
      ...chatParams, tools: [...chatParams.tools], messages: [...messages,
        { role: "assistant", content: assistant.content, tool_calls: assistant.tool_calls },
        { role: "tool", tool_call_id: callId, content: output },
      ],
    });
    assert.equal(answer.choices[0].message.content, output);
    assert.equal(calls, 5);
    assert.equal(replayed, 2);
    async function checkLedger(count: number) {
      const { rows } = await f.pool.query("SELECT provider, connection_id, state, calculated_microusd FROM requests");
      assert.equal(rows.length, count);
      for (const row of rows) assert.deepEqual(row, { provider, connection_id: connectionId, state: "settled", calculated_microusd: "26" });
    }
    await checkLedger(5);

    const script = (file: string) => fileURLToPath(new URL(`./clients/${file}`, import.meta.url));
    const uv = process.env.TEST_UV;
    for (const [label, executable, args] of [
      ["Vercel AI SDK", process.execPath, ["--import", "tsx", script("verify-vercel.ts")]],
      ["OpenAI Python SDK", uv, ["run", "--script", script("verify-python.py"), "openai"]],
      ["LangChain Python", uv, ["run", "--script", script("verify-python.py"), "langchain"]],
    ] as const) {
      await t.test(label, { skip: !executable && "set TEST_UV to the absolute path of uv", timeout: 30_000 }, async () => {
        const before = calls;
        const previousReplays = replayed;
        const start = traffic.length;
        validation.length = 0;
        try {
          const result = await promisify(execFile)(executable!, [...args], { timeout: 25_000, env: {
            PATH: process.env.PATH, HOME: process.env.HOME, UV_NO_PROGRESS: "1",
            TEST_GATEWAY_URL: baseURL, TEST_PROJECT_KEY: f.project.projectKey, TEST_MODEL_ALIAS: alias,
          } });
          assert.match(result.stdout, /SDK_ROUNDTRIP_OK/);
        } catch (error) {
          throw new Error(`${label} failed; gateway validation: ${validation.join(", ") || "none"}`, { cause: error });
        }
        const vercel = label === "Vercel AI SDK";
        assert.equal(calls - before, vercel ? 6 : 4);
        assert.equal(replayed - previousReplays, 2);
        if (vercel) {
          assert.equal(textReplays, 1);
          assert.equal(itemReferences, 1);
        }
        assert.deepEqual(traffic.slice(start), [
          ...(vercel ? ["/v1/models:200"] : []),
          "/v1/chat/completions:200", "/v1/chat/completions:200", "/v1/responses:200", "/v1/responses:200",
          ...(vercel ? ["/v1/responses:200", "/v1/responses:200"] : []),
        ]);
        await checkLedger(calls);
      });
    }
  });
}

for (const [name, command] of [
  ["Pi", process.env.TEST_PI_CLI], ["OpenCode", process.env.TEST_OPENCODE_CLI],
  ["OpenCode plugin", process.env.TEST_OPENCODE_V2_CLI],
] as const) {
  test(`${name} runs a read-only tool round trip against the gateway`, {
    skip: !database || !command ? "set TEST_DATABASE_URL and the corresponding TEST_*_CLI executable" : false,
    timeout: 40_000,
  }, async (t) => {
    const dir = await mkdtemp(join(await realpath(process.env.TEST_TEMP_ROOT ?? tmpdir()), "connector-agent-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = join(dir, "tool-fixture.txt");
    const marker = "GATEWAY_TEST_READ_MARKER";
    await writeFile(source, marker);
    let requestedTool = false;
    let receivedOutput = false;
    let streamedTool = false;
    let streamedAnswer = false;
    const upstreamShapes: string[] = [];
    const gatewayTraffic: string[] = [];
    const f = await fixture(t, async (_url, request) => {
      const body = JSON.parse(String(request?.body));
      upstreamShapes.push(`${body.stream ? "stream" : "json"}:${body.messages.map((item: { role: string }) => item.role).join(",")}`);
      const read = body.tools?.find((item: { type: string; function: { name: string } }) => item.type === "function" && item.function.name === "read");
      const output = body.messages.find((item: { role: string }) => item.role === "tool");
      if (read && !output && !requestedTool) {
        requestedTool = true;
        streamedTool = body.stream === true;
        const field = "filePath" in read.function.parameters.properties ? "filePath" : "path";
        return chatToolStream("read", JSON.stringify({ [field]: source }));
      }
      if (output) receivedOutput ||= JSON.stringify(output.content).includes(marker);
      if (output && receivedOutput) streamedAnswer ||= body.stream === true;
      const text = receivedOutput ? "TOOL_ROUNDTRIP_OK" : "Ready";
      if (!body.stream) return Response.json({
        ...completion, choices: [{ ...completion.choices[0], message: { role: "assistant", content: text } }],
      });
      const base = { id: "chatcmpl-answer", object: "chat.completion.chunk", model: providerModel, created: 1 };
      const frames = [
        { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        { choices: [], usage },
      ];
      return eventStream(frames.map((frame) => `data: ${JSON.stringify({ ...base, ...frame })}\n\n`).join("") + "data: [DONE]\n\n");
    }, { workspace: 1_000_000n, project: 1_000_000n, contextLimit: 32_768, outputLimit: 4096 });
    f.app.addHook("onResponse", async (request, reply) => {
      gatewayTraffic.push(`${request.method} ${request.routeOptions.url} ${reply.statusCode} [${Object.keys(request.body ?? {}).join(",")}]`);
    });
    f.app.addHook("onError", async (_request, _reply, error) => {
      const validation = error.validation?.[0];
      if (validation) gatewayTraffic.push(`${validation.instancePath}: ${validation.message}`);
    });
    const baseURL = `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
    // Test against synthetic upstream output without inheriting any real credentials,
    // user integrations, or permissions from the machine running the test.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"),
      XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), XDG_CACHE_HOME: join(dir, "cache"),
      CONNECTOR_TEST_KEY: f.project.projectKey, CI: "1", NO_COLOR: "1",
    };
    let args: string[];
    if (name === "Pi") {
      const agentDir = join(dir, "pi");
      await mkdir(agentDir);
      env.PI_CODING_AGENT_DIR = agentDir;
      env.PI_TELEMETRY = "0";
      await writeFile(join(agentDir, "models.json"), JSON.stringify({
        providers: { connector: { baseUrl: baseURL, api: "openai-completions", apiKey: "$CONNECTOR_TEST_KEY",
          models: [{ id: providerModel, contextWindow: 32_768, maxTokens: 4096 }] } },
      }));
      args = ["--offline", "--no-session", "--no-extensions", "--no-mcp", "--no-context-files", "--tools", "read", "--mode", "json",
        "--model", `connector/${providerModel}`, "-p", "Read tool-fixture.txt, then report the result."];
    } else if (name === "OpenCode plugin") {
      env.CONNECTOR_API_KEY = f.project.projectKey;
      env.CONNECTOR_BASE_URL = baseURL;
      const models = (await f.endpoint("GET", "/v1/models")).json().data;
      const model = models.find((item: { connector?: { primary?: boolean } }) => item.connector?.primary);
      assert.ok(model?.id);
      await writeFile(join(dir, "opencode.json"), JSON.stringify({
        plugins: [{ package: fileURLToPath(new URL("../../../packages/opencode-plugin/", import.meta.url)),
          options: { tools: [model.id] } }],
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "tool-fixture.txt", effect: "allow" },
        ],
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "connector", effect: "allow" },
          { action: "tool.use", resource: "*", effect: "deny" },
          { action: "tool.use", resource: "read:tool-fixture.txt", effect: "allow" },
        ],
      }));
      args = ["--standalone", "run", "-m", `connector/${model.id}`, "Read tool-fixture.txt, then report the result."];
    } else {
      // The installed legacy CLI is also useful as a wire-compatibility test;
      // the public setup recipe uses the current V2 config.
      const legacy = process.env.TEST_OPENCODE_LEGACY === "1";
      const limit = { context: 32_768, output: 4096 };
      env.OPENCODE_DISABLE_MODELS_FETCH = "1";
      env.OPENCODE_DISABLE_AUTOSHARE = "1";
      await writeFile(join(dir, "opencode.json"), JSON.stringify(legacy ? {
        autoupdate: false, share: "disabled", permission: { "*": "deny", read: "allow" },
        provider: { connector: { npm: "@ai-sdk/openai-compatible", name: "Connector test",
          options: { baseURL, apiKey: "{env:CONNECTOR_TEST_KEY}" }, models: { [providerModel]: { name: "Test model", limit } } } },
      } : {
        permissions: [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "tool-fixture.txt", effect: "allow" },
        ],
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "connector", effect: "allow" },
          { action: "tool.use", resource: "*", effect: "deny" },
          { action: "tool.use", resource: "read:tool-fixture.txt", effect: "allow" },
        ],
        providers: { connector: { package: "@opencode/ai/providers/openai-compatible", env: ["CONNECTOR_TEST_KEY"],
          settings: { baseURL }, models: { fixture: { modelID: "chat/primary", name: "Test model", limit,
            capabilities: { tools: true, input: ["text"], output: ["text"] } } } } },
      }));
      args = legacy ? ["run", "--pure", "--format", "json", "-m", `connector/${providerModel}`]
        : ["--standalone", "run", "-m", "connector/fixture"];
      args.push("Read tool-fixture.txt, then report the result.");
    }
    try {
      const run = promisify(execFile)(command!, args, { cwd: dir, env, timeout: 30_000, maxBuffer: 512_000 });
      run.child.stdin?.end();
      const result = await run;
      assert.match(result.stdout, /TOOL_ROUNDTRIP_OK/, `client output: ${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`);
    } catch (error) {
      const diagnostic = error as { stdout?: string; stderr?: string };
      assert.fail(`${name}: ${String(error)}\n${diagnostic.stdout?.slice(-3000)}\n${diagnostic.stderr?.slice(-3000)}\nGateway: ${gatewayTraffic.join(" | ")}\nUpstream: ${upstreamShapes.join(" | ")}`);
    }
    assert.equal(requestedTool, true, upstreamShapes.join(" | "));
    assert.equal(receivedOutput, true, upstreamShapes.join(" | "));
    assert.equal(streamedTool && streamedAnswer, true, upstreamShapes.join(" | "));
    const ledger = (await f.endpoint("GET", "/v1/usage")).json().data;
    assert.ok(ledger.filter((row: { state: string; provider_model: string; calculated_microusd: string }) =>
      row.state === "settled" && row.provider_model === providerModel && row.calculated_microusd === "28").length >= 2);
  });
}

test("OpenCode plugin uses ChatGPT Responses with tool replay through the gateway", {
  skip: !database || !process.env.TEST_OPENCODE_V2_CLI ? "set TEST_DATABASE_URL and TEST_OPENCODE_V2_CLI" : false,
  timeout: 40_000,
}, async (t) => {
  const dir = await mkdtemp(join(await realpath(process.env.TEST_TEMP_ROOT ?? tmpdir()), "connector-responses-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "tool-fixture.txt");
  const nativeModel = "gpt-6.1-terra";
  await writeFile(source, "RESPONSES_READ_MARKER");
  let invoked = false, replayed = false;
  const shapes: string[] = [];
  const mock: typeof fetch = async (target, init) => {
    const req = new Request(target, init);
    const body = await req.json() as { model: string; input: Array<{ type?: string; output?: unknown }>;
      tools?: Array<{ type: string; name: string; parameters: { properties: Record<string, unknown> } }> };
    shapes.push(`input=${body.input.map((item) => item.type).join(",")} tools=${body.tools?.map((tool) => tool.name).join(",")}`);
    const read = body.tools?.find((tool) => tool.type === "function" && tool.name === "read");
    const result = body.input.find((item) => item.type === "function_call_output");
    if (result) replayed ||= JSON.stringify(result.output).includes("RESPONSES_READ_MARKER");
    const base = { id: "resp_fixture", object: "response", model: nativeModel, created_at: 1,
      status: "in_progress", output: [], error: null, incomplete_details: null };
    const frames: Array<Record<string, unknown>> = [{ type: "response.created", response: base }];
    if (read && !result && !invoked) {
      invoked = true;
      const field = "filePath" in read.parameters.properties ? "filePath" : "path";
      const args = JSON.stringify({ [field]: source });
      const item = { id: "fc_fixture", type: "function_call", call_id: "call_fixture", name: "read", arguments: args, status: "completed" };
      frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: args },
        { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: args },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...base, status: "completed", output: [item], usage: {
          input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        } } });
    } else {
      const text = replayed ? "RESPONSES_ROUNDTRIP_OK" : "READY";
      const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] };
      frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
          part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...base, status: "completed", output: [item], usage: {
          input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 },
        } } });
    }
    return eventStream(frames.map((frame, index) =>
      `event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number: index })}\n\n`).join("") + "data: [DONE]\n\n");
  };
  const providers = new Map(builtinProviders(() => { throw new Error("Unexpected company-key fallback"); }));
  const f = await fixture(t, mock, {}, providers);
  const session = { clientId: "oaiapp_fixture", subject: "fixture-subject", hostId: await chatgptHost(f.pool),
    accessToken: "fixture-access", refreshToken: "fixture-refresh", idToken: "fixture-id",
    expiresAt: Date.now() + 3_600_000, models: [nativeModel] };
  const connectionId = await saveChatgptConnection(f.pool, f.encryptionKey, f.project.projectId, "ChatGPT", session);
  await saveCompanyModel(f.pool, f.project.projectId, undefined, {
    provider: "openai-chatgpt", model: nativeModel, connectionId, providerKey: null, modelId: null,
    inputRate: 0n, outputRate: 0n, cachedInputRate: null, priceVersion: "chatgpt-plan", contextLimit: 1, outputLimit: 1,
  });
  providers.set("openai-chatgpt", chatgptProvider(chatgptAccess(f.pool, f.encryptionKey, mock), [f.project.projectId], mock));
  const baseURL = `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
  await writeFile(join(dir, "opencode.json"), JSON.stringify({
    plugins: [fileURLToPath(new URL("../../../packages/opencode-plugin/", import.meta.url))],
    providers: { openai: { models: { [nativeModel]: {
      capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 32768, output: 4096 },
    } } } },
    permissions: [{ action: "*", resource: "*", effect: "deny" }, { action: "read", resource: "tool-fixture.txt", effect: "allow" }],
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "connector", effect: "allow" },
      { action: "tool.use", resource: "*", effect: "deny" }, { action: "tool.use", resource: "read:tool-fixture.txt", effect: "allow" }],
  }));
  const env = { PATH: process.env.PATH, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"), XDG_CACHE_HOME: join(dir, "cache"), CONNECTOR_API_KEY: f.project.projectKey,
    CONNECTOR_BASE_URL: baseURL, CI: "1", NO_COLOR: "1" };
  try {
    const run = promisify(execFile)(process.env.TEST_OPENCODE_V2_CLI!,
      ["--standalone", "run", "-m", `connector/openai/${nativeModel}`, "Read tool-fixture.txt, then report the result."],
      { cwd: dir, env, timeout: 30_000, maxBuffer: 512_000 });
    run.child.stdin?.end();
    const result = await run;
    assert.match(result.stdout, /RESPONSES_ROUNDTRIP_OK/);
  } catch (error) {
    const detail = error as { stdout?: string; stderr?: string };
    assert.fail(`${String(error)}\n${detail.stdout?.slice(-3000)}\n${detail.stderr?.slice(-3000)}\n${shapes.join(" | ")}`);
  }
  assert.equal(invoked && replayed, true);
  const { rows } = await f.pool.query("SELECT provider,state FROM requests");
  assert.ok(rows.filter((row) => row.provider === "openai-chatgpt" && row.state === "settled").length >= 2);
});

test("text dispatch uses the registered contract and rejects unsupported features before reserving", options, async (t) => {
  let connections = 0;
  // Use an existing DB provider ID, but a different implementation without an SDK client.
  const providers: ProviderRegistry = new Map([["openai", { text: {
    failure: () => ({ status: 502, code: "provider_unavailable", message: "The provider could not complete the request." }),
    chat: { streaming: false, tools: false, connect(credential) {
      connections++;
      assert.equal(credential, "fake-provider-key");
      return {
        async complete(input) {
          assert.equal(input.model, providerModel);
          assert.equal(input.max_completion_tokens, 10);
          const data: OpenAI.ChatCompletion = { id: "chatcmpl-adapter", object: "chat.completion", created: 1, model: providerModel,
            choices: [{ index: 0, finish_reason: "stop", logprobs: null, message: { role: "assistant", content: "Adapted", refusal: null } }] };
          return { data, reportedModel: "adapter-reported-model", upstreamId: "adapter-request",
            usage: { input_tokens: 10, output_tokens: 2, cached_input_tokens: null, reasoning_output_tokens: null } };
        },
        async stream() { assert.fail("The unsupported stream must not be invoked"); },
      };
    } },
  } }]]);
  const f = await fixture(t, async () => { assert.fail("No OpenAI SDK client should be used"); }, {}, providers);
  const send = (path: string, payload: object) => f.endpoint("POST", path, f.project.projectKey, payload);
  for (const [path, payload, code] of [
    ["/v1/chat/completions", { ...call, stream: true }, "unsupported_feature"],
    ["/v1/chat/completions", { ...call, tools: [functionTool] }, "unsupported_feature"],
    ["/v1/responses", { input: "hello" }, "unsupported_endpoint"],
  ] as const) {
    const response = await send(path, payload);
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, code);
  }
  assert.equal(connections, 0);
  assert.deepEqual((await f.endpoint("GET", "/v1/usage")).json().data, []);
  assert.equal((await send("/v1/chat/completions", call)).statusCode, 200);
  assert.equal(connections, 1);
  const { data: [entry] } = (await f.endpoint("GET", "/v1/usage")).json();
  assert.equal(entry.provider, "openai");
  assert.equal(entry.reported_model, "adapter-reported-model");
  assert.equal(entry.calculated_microusd, "14");
});

test("the official SDK works for JSON and SSE, with project-scoped usage and an OpenAPI schema", options, async (t) => {
  const f = await fixture(t, async (_url, request) => {
    assert.equal(new Headers(request?.headers).get("authorization"), "Bearer fake-provider-key");
    const body = JSON.parse(String(request?.body));
    assert.equal(body.model, providerModel);
    if (!body.stream) return Response.json(completion, { headers: { "x-request-id": "req_fixture_json" } });
    assert.equal(body.stream_options.include_usage, true);
    const base = { id: "chatcmpl-stream", object: "chat.completion.chunk", model: providerModel, created: 1 };
    const frames = [
      { ...base, choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }], usage: null },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: null },
      { ...base, choices: [], usage },
    ];
    return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream", "x-request-id": "req_fixture_stream" },
    });
  });
  const second = await f.makeProject(f.project.workspaceId, "chat/secondary");
  const baseURL = `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
  const sdk = new OpenAI({ baseURL, apiKey: f.project.projectKey, maxRetries: 0 });
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: "private test prompt" }];
  const result = await sdk.chat.completions.create({ model: "chat/primary", messages, max_completion_tokens: 10 });
  assert.equal(result.choices[0].message.content, "private test response");

  const stream = await sdk.chat.completions.create({
    model: providerModel, messages, max_completion_tokens: 10, stream: true, stream_options: { include_usage: true },
  });
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  assert.equal(chunks[0].choices[0].delta.content, "hi");
  assert.equal(chunks.at(-1)?.usage?.total_tokens, 25);
  const defaultChat = await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, call);
  assert.equal(defaultChat.statusCode, 200);
  const withoutUsage = await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, { ...call, stream: true });
  assert.match(withoutUsage.body, /data: \[DONE\]/);
  assert.doesNotMatch(withoutUsage.body, /"usage":/);

  const models = await f.endpoint("GET", "/v1/models", second.projectKey);
  assert.deepEqual(models.json().data.map((model: { id: string }) => model.id), ["chat/secondary", providerModel]);
  const forbiddenModel = await f.endpoint("POST", "/v1/chat/completions", second.projectKey, { ...call, model: "chat/primary" });
  assert.equal(forbiddenModel.statusCode, 404);
  assert.deepEqual((await f.endpoint("GET", "/v1/usage", second.projectKey)).json().data, []);
  const ledger = (await f.endpoint("GET", "/v1/usage")).json().data;
  assert.equal(ledger.length, 4);
  assert.equal(ledger[0].usage.cached_input_tokens, 4);
  assert.equal(ledger[0].calculated_microusd, "28");
  assert.equal(ledger[0].confirmed_microusd, null);
  assert.doesNotMatch(JSON.stringify(ledger), /private test (prompt|response)|fake-provider-key/);
  const { rows: [stored] } = await f.pool.query(
    "SELECT to_jsonb(r)::text AS ledger, c.credential FROM requests r JOIN connections c ON c.id=r.connection_id LIMIT 1",
  );
  assert.doesNotMatch(stored.ledger, /private test (prompt|response)/);
  assert.notEqual(stored.credential, "fake-provider-key");
  assert.equal((await f.endpoint("GET", "/v1/models", "invalid")).statusCode, 401);
  await f.pool.query("UPDATE project_keys SET revoked_at = now() WHERE id = $1", [second.keyId]);
  assert.equal((await f.endpoint("GET", "/v1/models", second.projectKey)).statusCode, 401);
  const spec = (await f.endpoint("GET", "/openapi.json")).json();
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/v1/chat/completions"].post.responses["200"].content["text/event-stream"]);
});

test("an in-flight reservation blocks a second project before calling the provider", options, async (t) => {
  let calls = 0;
  let release!: () => void;
  let enter!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const f = await fixture(t, async () => {
    calls++;
    enter();
    await pending;
    return Response.json(completion);
  }, { workspace: 1500n });
  const second = await f.makeProject(f.project.workspaceId);
  const ongoing = f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, call).then((response) => response);
  try {
    await entered;
    const blocked = await f.endpoint("POST", "/v1/chat/completions", second.projectKey, call);
    assert.equal(blocked.statusCode, 402);
    assert.equal(blocked.json().error.code, "budget_exceeded");
    assert.equal(blocked.json().error.message, "Insufficient remaining workspace budget for this request.");
    await f.pool.query(`UPDATE workspaces SET monthly_budget_microusd =
      (SELECT reserved_microusd FROM requests WHERE workspace_id=$1) WHERE id=$1`, [f.project.workspaceId]);
    const exhausted = await f.endpoint("POST", "/v1/chat/completions", second.projectKey, call);
    assert.equal(exhausted.json().error.message, "Monthly workspace budget exhausted.");
    await f.pool.query("UPDATE workspaces SET monthly_budget_microusd=1500 WHERE id=$1", [f.project.workspaceId]);
    assert.equal(calls, 1);
  } finally {
    release();
  }
  assert.equal((await ongoing).statusCode, 200);
  assert.equal((await f.endpoint("POST", "/v1/chat/completions", second.projectKey, call)).statusCode, 200);
  assert.equal(calls, 2);
});

test("Chat Completions preserves split tool deltas, tool results, and the legacy max_tokens limit", options, async (t) => {
  const f = await fixture(t, async (_url, request) => {
    const input = JSON.parse(String(request?.body));
    assert.equal(input.model, providerModel);
    assert.equal(input.max_completion_tokens, 32);
    assert.equal(input.max_tokens, undefined);
    assert.equal(input.store, false);
    assert.equal(input.service_tier, "default");
    if (input.stream) {
      assert.equal(input.tools[0].function.name, "read_fixture");
      return chatToolStream("read_fixture", '{"path":"hello.txt"}');
    }
    assert.equal(input.messages[1].tool_calls[0].id, "call_fixture");
    assert.deepEqual(input.messages[2], { role: "tool", tool_call_id: "call_fixture", content: "WORKED" });
    return Response.json(completion);
  });
  const sdk = new OpenAI({
    baseURL: `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`, apiKey: f.project.projectKey, maxRetries: 0,
  });
  const first: OpenAI.Chat.ChatCompletionMessageParam = { role: "user", content: [{ type: "text", text: "Read the fixture" }] };
  const tool: OpenAI.Chat.ChatCompletionTool = { ...functionTool, function: { ...functionTool.function } };
  const streamed = await sdk.chat.completions.create({
    model: "chat/primary", messages: [first], tools: [tool], max_tokens: 32, stream: true,
  });
  let args = "";
  let callId = "";
  let name = "";
  for await (const frame of streamed) {
    const delta = frame.choices[0]?.delta.tool_calls?.[0];
    if (!delta) continue;
    callId = delta.id ?? callId;
    name = delta.function?.name ?? name;
    args += delta.function?.arguments ?? "";
  }
  assert.deepEqual(JSON.parse(args), { path: "hello.txt" });
  assert.equal(name, "read_fixture");
  assert.equal(callId, "call_fixture");
  const last = await sdk.chat.completions.create({
    model: "chat/primary", max_tokens: 32, tools: [tool], messages: [
      first,
      { role: "assistant", content: null, tool_calls: [{ type: "function", id: callId, function: { name, arguments: args } }] },
      { role: "tool", tool_call_id: callId, content: "WORKED" },
    ],
  });
  assert.equal(last.choices[0].message.content, "private test response");
  const ledger = (await f.endpoint("GET", "/v1/usage")).json().data;
  assert.equal(ledger.length, 2);
  assert.ok(ledger.every((row: { calculated_microusd: string }) => row.calculated_microusd === "28"));
  const invalid = await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, { ...call, n: 2 });
  assert.equal(invalid.statusCode, 400);
});

test("Responses uses native tool items and named SSE events, with stateless replay and shared metering", options, async (t) => {
  const toolItem = { type: "function_call" as const, id: "fc_fixture", call_id: "call_r", name: "read_fixture",
    arguments: '{"path":"hello.txt"}', status: "completed" as const };
  const answer = { type: "message", id: "msg_fixture", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Done", annotations: [] }] };
  const measured = { input_tokens: 20, output_tokens: 5, total_tokens: 25,
    input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 2 } };
  const response = { id: "resp_fixture", object: "response", model: providerModel, created_at: 1,
    status: "completed", error: null, usage: measured };
  const f = await fixture(t, async (url, request) => {
    assert.equal(new URL(String(url)).pathname, "/v1/responses");
    const input = JSON.parse(String(request?.body));
    assert.equal(input.store, false);
    assert.equal(input.max_output_tokens, 32);
    assert.equal(input.model, providerModel);
    assert.equal(input.tools[0].name, "read_fixture");
    if (!input.stream) {
      assert.deepEqual(input.input[1], toolItem);
      assert.deepEqual(input.input[2], { type: "function_call_output", call_id: "call_r", output: "fixture output" });
      return Response.json({ ...response, output: [answer] });
    }
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", output: [], usage: null } },
      { type: "response.output_item.added", item: { ...toolItem, status: "in_progress", arguments: "" }, output_index: 0 },
      { type: "response.function_call_arguments.delta", item_id: "fc_fixture", output_index: 0, delta: toolItem.arguments },
      { type: "response.output_item.done", item: toolItem, output_index: 0 },
      { type: "response.completed", response: { ...response, output: [toolItem] } },
    ];
    return eventStream(events.map((item, sequence_number) => `event: ${item.type}\ndata: ${JSON.stringify({ ...item, sequence_number })}\n\n`).join(""));
  });
  const sdk = new OpenAI({
    baseURL: `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`, apiKey: f.project.projectKey, maxRetries: 0,
  });
  const tools: OpenAI.Responses.Tool[] = [{
    type: "function", name: "read_fixture", strict: false, parameters: { type: "object" },
  }];
  const responseStream = await sdk.responses.create({
    model: "chat/primary", max_output_tokens: 32, input: "Find the fixture", tools, stream: true,
  });
  const actual: OpenAI.Responses.ResponseStreamEvent[] = [];
  for await (const event of responseStream) actual.push(event);
  assert.deepEqual(actual.map((event) => event.type), [
    "response.created", "response.output_item.added", "response.function_call_arguments.delta", "response.output_item.done", "response.completed",
  ]);
  const output = await sdk.responses.create({
    model: "chat/primary", max_output_tokens: 32, tools, input: [
      { role: "user", content: "Find the fixture" }, toolItem,
      { type: "function_call_output", call_id: "call_r", output: "fixture output" },
    ],
  });
  assert.equal(output.output_text, "Done");
  const rejected = await f.endpoint("POST", "/v1/responses", f.project.projectKey, {
    input: "Not shared", previous_response_id: "resp_another_project",
  });
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.param, "previous_response_id");
  const usage = (await f.endpoint("GET", "/v1/usage")).json().data;
  assert.equal(usage.length, 2);
  assert.ok(usage.every((row: { usage: { reasoning_output_tokens: number }; calculated_microusd: string }) =>
    row.usage.reasoning_output_tokens === 2 && row.calculated_microusd === "28"));
});

test("AI SDK structured output and project-scoped Responses storage work with native OpenAI", options, async (t) => {
  const calls: { path: string; body: Record<string, any> }[] = [];
  const answer = '{"value":"fixture"}';
  const f = await fixture(t, async (url, request) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(request?.body));
    calls.push({ path, body });
    assert.equal(body.store, false);
    if (path === "/v1/chat/completions") {
      return Response.json({ ...completion, choices: [{ ...completion.choices[0], message: { role: "assistant", content: answer } }] });
    }
    assert.equal(path, "/v1/responses");
    assert.equal(body.previous_response_id, undefined);
    return Response.json({
      id: "resp_upstream", object: "response", model: providerModel, created_at: 1, status: "completed",
      output: [
        { type: "message", id: `msg_${calls.length}`, role: "assistant", status: "completed",
          content: [{ type: "output_text", text: answer, annotations: [] }] },
        ...(body.instructions ? [{ type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "encrypted-reasoning-fixture" }] : []),
      ],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
    });
  });
  const other = await f.makeProject(f.project.workspaceId, "chat/other");
  const baseURL = `${await f.app.listen({ host: "127.0.0.1", port: 0 })}/v1`;
  const provider = createOpenAI({ baseURL, apiKey: f.project.projectKey });
  const sdk = new OpenAI({ baseURL, apiKey: f.project.projectKey, maxRetries: 0 });
  const model = "chat/primary";
  const output = Output.object({ schema: jsonSchema<{ value: string }>({
    type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false,
  }) });
  const instructions = "separate first-response instructions";
  const prompt = "private prompt for response storage";
  for (const languageModel of [provider.chat(model), provider.responses(model)]) {
    const generated = await generateText({ model: languageModel, prompt, output, maxOutputTokens: 32, maxRetries: 0 });
    assert.deepEqual(generated.output, { value: "fixture" });
    assert.equal(generated.usage.outputTokens, 5);
  }
  assert.equal(calls[0].body.response_format.json_schema.strict, true);
  assert.equal(calls[1].body.text.format.strict, true);

  const first = await sdk.responses.create({ model, input: prompt, instructions, store: true, max_output_tokens: 32 });
  assert.deepEqual(calls.at(-1)?.body.include, ["reasoning.encrypted_content"]);
  assert.equal((await sdk.responses.retrieve(first.id)).id, first.id);
  const item = first.output[0];
  assert.ok(item.type === "message");
  const post = (payload: object, key?: string) =>
    f.endpoint("POST", "/v1/responses", key, { model, max_output_tokens: 32, ...payload });
  assert.equal((await f.endpoint("GET", `/v1/responses/${first.id}`, other.projectKey)).statusCode, 404);
  assert.equal((await f.app.inject({
    method: "DELETE", url: `/v1/responses/${first.id}`, headers: { authorization: `Bearer ${other.projectKey}` },
  })).statusCode, 404);
  const denied = await post({ model: "chat/other", input: "next", previous_response_id: first.id }, other.projectKey);
  assert.equal(denied.json().error.code, "response_not_found");
  const itemReference = { type: "item_reference", id: item.id } as const;
  assert.equal((await post({ model: "chat/other", input: [itemReference] }, other.projectKey)).json().error.code, "item_not_found");
  assert.equal(calls.length, 3);

  const next = await generateText({
    model: provider.responses(model), prompt: "next", maxOutputTokens: 32, maxRetries: 0,
    providerOptions: { openai: { previousResponseId: first.id, store: false } },
  });
  assert.equal(next.text, answer);
  assert.equal(calls.at(-1)?.body.instructions, undefined);
  assert.deepEqual(calls.at(-1)?.body.input.slice(0, -1), [
    { type: "message", role: "user", content: prompt }, ...first.output,
  ]);
  assert.equal(calls.at(-1)?.body.input.at(-1).role, "user");
  await assert.rejects(sdk.responses.retrieve(next.response.id), { status: 404 });
  assert.equal((await post({ store: false, input: [itemReference, { role: "user", content: "followup" }] })).statusCode, 200);
  assert.deepEqual(calls.at(-1)?.body.input[0], item);
  await assert.rejects(generateText({
    model: provider.responses(model), prompt, maxOutputTokens: 32, maxRetries: 0,
    providerOptions: { openai: { previousResponseId: "resp_missing" } },
  }), { statusCode: 400 });

  const { rows: [storage] } = await f.pool.query("SELECT input_ciphertext,response_ciphertext FROM stored_responses WHERE id=$1", [first.id]);
  assert.doesNotMatch(JSON.stringify(storage), /private prompt|separate first-response|fixture/);
  await sdk.responses.delete(first.id);
  await assert.rejects(sdk.responses.retrieve(first.id), { status: 404 });
  assert.equal((await post({ input: [itemReference] })).json().error.code, "item_not_found");
  assert.equal(calls.length, 5);

  await f.pool.query("UPDATE stored_responses SET expires_at=now()");
  const expired = await f.pool.query("SELECT id FROM stored_responses");
  assert.equal(expired.rowCount, 1);
  await assert.rejects(sdk.responses.retrieve(expired.rows[0].id), { status: 404 });
  await purgeExpiredResponses(f.pool);
  assert.equal((await f.pool.query("SELECT 1 FROM stored_response_items")).rowCount, 0);

  const spec = (await f.app.inject("/openapi.json")).json();
  assert.ok(spec.paths["/v1/responses/{id}"].get && spec.paths["/v1/responses/{id}"].delete);
  assert.ok(spec.paths["/v1/responses"].post.requestBody.content["application/json"].schema.properties.previous_response_id);
});

test("unknown upstream cost keeps the reservation and upstream details stay private", options, async (t) => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    return Response.json({ error: { message: "private provider detail" } }, { status: 500 });
  }, { project: 1500n });
  const result = await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, call);
  assert.equal(result.statusCode, 502);
  assert.doesNotMatch(result.body, /private provider detail/);
  const invalid = await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, { ...call, tools: [{ type: "web_search" }] });
  assert.equal(invalid.statusCode, 400);
  assert.equal((await f.endpoint("POST", "/v1/chat/completions", f.project.projectKey, call)).statusCode, 402);
  const { data: [entry] } = (await f.endpoint("GET", "/v1/usage")).json();
  assert.equal(entry.state, "unconfirmed");
  assert.equal(entry.usage, null);
  assert.equal(entry.reserved_microusd, "1020");
  assert.equal(calls, 1);
});
