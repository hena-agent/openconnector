import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { createApp } from "../src/app.js";
import { gatewayApiBase, makeEnvironmentCheck } from "../src/console/environment.js";

test("gateway API base supports the optional /api prefix", () => {
  assert.equal(gatewayApiBase(3000, "https://connector.bvlt.run"), "https://connector.bvlt.run/v1");
  assert.equal(gatewayApiBase(3000, "https://connector.bvlt.run/api/"), "https://connector.bvlt.run/api/v1");
  assert.throws(() => gatewayApiBase(3000, "https://connector.bvlt.run/other"));
});

test("readiness check retains the API prefix", async () => {
  let target = "";
  const pool = { query: async () => ({ rows: [{ active: true }] }) } as unknown as Pool;
  const request = (async (input: string | URL | Request) => {
    target = String(input);
    return new Response(JSON.stringify({ storage: "ready" }));
  }) as typeof fetch;
  const status = await makeEnvironmentCheck(pool, "https://connector.bvlt.run/api", request)();
  assert.equal(target, "https://connector.bvlt.run/api/ready");
  assert.equal(status.gateway, "ready");
});

test("the /api prefix aliases gateway routes without removing legacy paths", async () => {
  const app = await createApp({ pool: {} as Pool, encryptionKey: Buffer.alloc(32), llmOnly: true });
  try {
    for (const prefix of ["", "/api"]) {
      const readiness = await app.inject(`${prefix}/ready`);
      assert.equal(readiness.statusCode, 200);
      assert.deepEqual(readiness.json(), { storage: "unconfigured" });
      const models = await app.inject(`${prefix}/v1/models`);
      assert.equal(models.statusCode, 401);
      assert.equal(models.json().error.code, "invalid_api_key");
    }
    assert.equal((await app.inject("/apix/ready")).statusCode, 404);
  } finally {
    await app.close();
  }
});
