import assert from "node:assert/strict";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, isStepCount, jsonSchema, streamText, tool } from "ai";
import OpenAI from "openai";

const baseURL = process.env.TEST_GATEWAY_URL!;
const endpoint = new URL(baseURL);
assert.equal(endpoint.protocol, "http:");
assert.equal(endpoint.hostname, "127.0.0.1");
assert.equal(endpoint.pathname, "/v1");
const apiKey = process.env.TEST_PROJECT_KEY!;
const alias = process.env.TEST_MODEL_ALIAS!;
const models = await new OpenAI({ baseURL, apiKey, maxRetries: 0 }).models.list();
const registered = models.data.find((model) => model.id === alias);
assert.ok(registered);
const openai = createOpenAI({ baseURL, apiKey });
for (const model of [openai.chat(registered.id), openai.responses(registered.id)]) {
  let executions = 0;
  const result = streamText({
    model, prompt: "Read the fixture", maxOutputTokens: 20, maxRetries: 0, stopWhen: isStepCount(2),
    tools: {
      read_fixture: tool({
        inputSchema: jsonSchema<{ path: string }>({
          type: "object", properties: { path: { type: "string" } }, required: ["path"],
        }),
        execute(input) {
          assert.deepEqual(input, { path: "example" });
          executions++;
          return "fixture result";
        },
      }),
    },
  });
  let text = "";
  for await (const part of result.stream) {
    if (part.type === "error") throw part.error;
    if (part.type === "text-delta") text += part.text;
  }
  assert.equal(text, "fixture result");
  assert.equal(executions, 1);
  assert.equal((await result.totalUsage).outputTokens, 10);
}

const model = openai(registered.id);
const prompt = "Read the fixture";
const settings = { model, maxOutputTokens: 20, maxRetries: 0 };
const first = await generateText({ ...settings, prompt });
assert.equal(first.text, "fixture result");
const second = await generateText({ ...settings, messages: [
  { role: "user", content: prompt }, ...first.response.messages, { role: "user", content: "Read it again" },
] });
assert.equal(second.text, "fixture result");
console.log("SDK_ROUNDTRIP_OK");
