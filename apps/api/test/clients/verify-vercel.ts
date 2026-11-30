import assert from "node:assert/strict";
import { createOpenAI } from "@ai-sdk/openai";
import { isStepCount, jsonSchema, streamText, tool } from "ai";

const baseURL = process.env.TEST_GATEWAY_URL!;
const endpoint = new URL(baseURL);
assert.equal(endpoint.protocol, "http:");
assert.equal(endpoint.hostname, "127.0.0.1");
assert.equal(endpoint.pathname, "/v1");
const apiKey = process.env.TEST_PROJECT_KEY!;
const alias = process.env.TEST_MODEL_ALIAS!;
const openai = createOpenAI({ baseURL, apiKey });
for (const model of [openai.chat(alias), openai.responses(alias)]) {
  let executions = 0;
  const result = streamText({
    model, prompt: "Read the fixture", maxOutputTokens: 20, maxRetries: 0, stopWhen: isStepCount(2),
    providerOptions: { openai: { store: false, strictJsonSchema: false } },
    tools: {
      read_fixture: tool({
        inputSchema: jsonSchema<{ path: string }>({
          type: "object", properties: { path: { type: "string" } }, required: ["path"],
        }),
        strict: false,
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
console.log("SDK_ROUNDTRIP_OK");
