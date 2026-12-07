import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { createServer as createTCPServer } from "node:net";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

for (const protocol of ["chat", "responses"] as const) test(`OpenCode V2 discovers and calls a ${protocol} model through the plugin`, {
  skip: !process.env.TEST_OPENCODE_V2_CLI ? "set TEST_OPENCODE_V2_CLI to the OpenCode V2 executable" : false,
  timeout: 45_000,
}, async (t) => {
  const directory = await mkdtemp(join(await realpath(process.env.TEST_TEMP_ROOT ?? tmpdir()), "connector-plugin-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: string[] = [];
  let toolCalled = false;
  let toolReturned = false;
  const server = createServer(async (req, res) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    if (req.headers.authorization !== "Bearer fixture-key") { res.writeHead(401).end(); return; }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      const model = protocol === "chat" ? {
        id: "chat/primary", capability: "chat", available: true,
        connector: { primary: true, chat_completions: true, streaming: true, context_limit: 32768, output_limit: 4096 },
      } : {
        id: "openai/gpt-6.1-terra", provider_model: "gpt-6.1-terra", owned_by: "openai", capability: "chat", available: true,
        connector: { primary: true, chat_completions: false, streaming: false, responses: true,
          responses_streaming: true, responses_tools: true, output_limit_managed_by_provider: true, context_limit: null, output_limit: null },
      };
      res.end(JSON.stringify({ object: "list", data: [model] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/responses") {
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      calls.push(`responses keys=${Object.keys(body).join(",")} include=${JSON.stringify(body.include)} input=${JSON.stringify(body.input)} tools=${body.tools?.map((item: { name: string }) => item.name).join(",")}`);
      const supported = new Set(["model", "input", "instructions", "stream", "store", "tools", "tool_choice", "parallel_tool_calls", "include"]);
      if (body.model !== "openai/gpt-6.1-terra" || Object.keys(body).some((key) => !supported.has(key)) ||
          body.store !== false || body.stream !== true || !req.headers["x-opencode-session"]) {
        res.writeHead(400).end(); return;
      }
      const read = body.tools?.find((item: { name: string }) => item.name === "read");
      const output = body.input?.find((item: { type: string }) => item.type === "function_call_output");
      if (output) toolReturned ||= JSON.stringify(output.output).includes("PLUGIN_READ_MARKER");
      const base = { id: "resp_fixture", object: "response", model: body.model, created_at: 1, status: "in_progress",
        output: [], error: null, incomplete_details: null };
      const frames: Array<Record<string, unknown>> = [{ type: "response.created", response: base }];
      if (read && !output && !toolCalled) {
        toolCalled = true;
        const field = "filePath" in read.parameters.properties ? "filePath" : "path";
        const args = JSON.stringify({ [field]: join(directory, "fixture.txt") });
        const item = { id: "fc_fixture", type: "function_call", call_id: "call_test", name: "read", arguments: args, status: "completed" };
        frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
          { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: args },
          { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: args },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { ...base, status: "completed", output: [item],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      } else {
        const text = toolReturned ? "CONNECTOR_PLUGIN_OK" : "NO_TOOL";
        const item = { id: "msg_fixture", type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text, annotations: [] }] };
        frames.push({ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
          { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0,
            part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { ...base, status: "completed", output: [item],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      frames.forEach((frame, index) => res.write(`event: ${frame.type}\ndata: ${JSON.stringify({ ...frame, sequence_number: index })}\n\n`));
      res.end("data: [DONE]\n\n");
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let data = "";
      for await (const chunk of req) data += chunk;
      const body = JSON.parse(data);
      calls.push(`body roles=${body.messages.map((item: { role: string }) => item.role).join(",")} tools=${body.tools?.map((item: { function?: { name: string } }) => item.function?.name).join(",")}`);
      if (body.model !== "chat/primary" || !req.headers["x-opencode-session"]) { res.writeHead(400).end(); return; }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: "chatcmpl-fixture", object: "chat.completion.chunk", model: body.model, created: 1 };
      const read = body.tools?.find((item: { function?: { name: string } }) => item.function?.name === "read");
      const output = body.messages.find((item: { role: string }) => item.role === "tool");
      if (output) calls.push(`tool output ${JSON.stringify(output.content)}`);
      if (output) toolReturned ||= JSON.stringify(output.content).includes("PLUGIN_READ_MARKER");
      let frames;
      if (read && !output && !toolCalled) {
        toolCalled = true;
        const field = "filePath" in read.function.parameters.properties ? "filePath" : "path";
        frames = [
          { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{
            index: 0, id: "call_test", type: "function",
            function: { name: "read", arguments: JSON.stringify({ [field]: join(directory, "fixture.txt") }) },
          }] }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        ];
      } else {
        frames = [
          { choices: [{ index: 0, delta: { role: "assistant", content: toolReturned ? "CONNECTOR_PLUGIN_OK" : "NO_TOOL" }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
        ];
      }
      for (const frame of [
        ...frames,
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ]) res.write(`data: ${JSON.stringify({ ...base, ...frame })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await writeFile(join(directory, "fixture.txt"), "PLUGIN_READ_MARKER");
  await writeFile(join(directory, "opencode.json"), JSON.stringify({
    enabled_providers: ["openai"],
    plugins: [{ package: fileURLToPath(new URL("..", import.meta.url)), options: { tools: ["chat/primary"] } }],
    providers: { openai: { models: { "gpt-6.1-terra": {
      capabilities: { tools: true, input: ["text"], output: ["text"] }, limit: { context: 32768, output: 4096 },
    } } } },
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "fixture.txt", effect: "allow" },
    ],
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "connector", effect: "allow" },
      { action: "tool.use", resource: "*", effect: "deny" },
      { action: "tool.use", resource: "read:fixture.txt", effect: "allow" },
    ],
  }));
  const env = {
    PATH: process.env.PATH, HOME: directory, XDG_CONFIG_HOME: join(directory, "config"),
    XDG_DATA_HOME: join(directory, "data"), XDG_STATE_HOME: join(directory, "state"), XDG_CACHE_HOME: join(directory, "cache"),
    CI: "1", NO_COLOR: "1", OPENCODE_PASSWORD: "fixture-server-password",
  };
  const socket = createTCPServer();
  await new Promise<void>((done) => socket.listen(0, "127.0.0.1", done));
  const apiAddress = socket.address();
  assert.ok(apiAddress && typeof apiAddress !== "string");
  const port = apiAddress.port;
  await new Promise<void>((done) => socket.close(() => done()));
  const api = spawn(process.env.TEST_OPENCODE_V2_CLI!, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  api.stdout.on("data", (chunk) => { serverLog += chunk; });
  api.stderr.on("data", (chunk) => { serverLog += chunk; });
  t.after(() => { if (api.exitCode === null) api.kill(); });
  const origin = `http://127.0.0.1:${port}`;
  const authorization = `Basic ${Buffer.from("opencode:fixture-server-password").toString("base64")}`;
  let integration: { methods?: Array<{ type: string; form?: Array<{ key: string }> }> } | undefined;
  let lastResponse = "";
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`${origin}/api/integration/connector`, { headers: { authorization } });
      if (response.ok) { integration = (await response.json() as { data: typeof integration }).data; break; }
      lastResponse = `${response.status} ${await response.text()}`;
    } catch { /* Server is starting. */ }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(integration?.methods?.some((method) => method.type === "key" && method.form?.some((field) => field.key === "baseURL")),
    `OpenConnector must appear as a native key integration with a gateway URL form: ${JSON.stringify(integration)} ${lastResponse} ${serverLog}`);
  const connect = await fetch(`${origin}/api/integration/connector/connect/key`, {
    method: "POST", headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({ key: "fixture-key", answer: { baseURL: `http://127.0.0.1:${address.port}/v1` } }),
  });
  assert.ok(connect.ok, `connecting fixture account failed: ${connect.status} ${await connect.text()}`);
  let found = false;
  for (let i = 0; i < 100; i++) {
    const response = await fetch(`${origin}/api/model`, { headers: { authorization } });
    if (response.ok) {
      const payload = await response.json() as { data?: Array<{ providerID: string; id: string }> };
      if (payload.data?.some((model) => model.providerID === "connector" &&
          model.id === (protocol === "chat" ? "chat/primary" : "openai/gpt-6.1-terra"))) {
        found = true;
        break;
      }
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(found, "the registered model must appear without reloading the server");
  const provider = await fetch(`${origin}/api/provider/connector`, { headers: { authorization } });
  const providerData = await provider.json() as { data?: { integrationID?: string } };
  assert.equal(providerData.data?.integrationID, "connector");
  const beforeSwitch = await fetch(`${origin}/api/integration/connector`, { headers: { authorization } });
  const connectionData = await beforeSwitch.json() as { data: { connections: Array<{ id?: string }> } };
  const originalID = connectionData.data.connections[0]?.id;
  assert.ok(originalID);
  const switched = await fetch(`${origin}/api/integration/connector/connect/key`, {
    method: "POST", headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({ key: "other-key", answer: { baseURL: `http://127.0.0.1:${address.port}/v1` } }),
  });
  assert.ok(switched.ok);
  let removed = false;
  for (let i = 0; i < 100; i++) {
    const response = await fetch(`${origin}/api/model`, { headers: { authorization } });
    const payload = await response.json() as { data?: Array<{ providerID: string }> };
    if (!payload.data?.some((model) => model.providerID === "connector")) { removed = true; break; }
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.ok(removed, "a different account must not retain the previous account's models");
  const activate = await fetch(`${origin}/api/credential/${encodeURIComponent(originalID)}/activate`, {
    method: "POST", headers: { authorization },
  });
  assert.ok(activate.ok);
  api.kill();
  await new Promise<void>((done) => api.once("exit", () => done()));
  try {
    const run = promisify(execFile)(process.env.TEST_OPENCODE_V2_CLI!,
      ["--standalone", "run", "-m", protocol === "chat" ? "connector/chat/primary" : "connector/openai/gpt-6.1-terra",
        "Read fixture.txt and report it"], { cwd: directory, env, timeout: 35_000 });
    run.child.stdin?.end();
    const result = await run;
    assert.match(result.stdout, /CONNECTOR_PLUGIN_OK/);
  } catch (error) {
    const detail = error as { stdout?: string; stderr?: string };
    assert.fail(`${String(error)}\n${detail.stdout}\n${detail.stderr}\n${calls.join("\n")}`);
  }
  assert.ok(calls.some((call) => call.startsWith("GET /v1/models")));
  assert.ok(calls.some((call) => call.startsWith(protocol === "chat" ? "POST /v1/chat/completions" : "POST /v1/responses")));
  assert.equal(toolCalled && toolReturned, true);
});
