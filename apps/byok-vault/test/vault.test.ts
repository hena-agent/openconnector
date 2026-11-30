import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import vault from "../src/index.js";

const secret = () => randomBytes(32).toString("hex");
const env = { VAULT_MASTER_KEY: secret(), VAULT_WRAP_TOKEN: secret(), VAULT_UNWRAP_TOKEN: secret() };
const scope = { workspaceId: randomUUID(), projectId: randomUUID(), connectionId: randomUUID(), provider: "openai" };

const call = (path: string, token: string, body: object, override: Record<string, string> = {}) => vault.fetch(
  new Request(`https://vault.test-connector.workers.dev/v1/${path}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...override },
    body: JSON.stringify(body),
  }), env,
);

test("the vault separates wrapping and unwrapping and authenticates the entire credential scope", async () => {
  assert.equal((await call("wrap", env.VAULT_UNWRAP_TOKEN, { scope })).status, 401);
  assert.equal((await call("wrap", env.VAULT_WRAP_TOKEN, { scope, provider_key: "must not be accepted" })).status, 400);
  assert.equal((await call("wrap", env.VAULT_WRAP_TOKEN, { scope: { ...scope, provider_key: "must not be accepted" } })).status, 400);
  const sealed = await call("wrap", env.VAULT_WRAP_TOKEN, { scope });
  assert.equal(sealed.status, 200);
  assert.equal(sealed.headers.get("cache-control"), "no-store");
  const { wrapped_key, data_key } = await sealed.json();
  assert.equal(Buffer.from(wrapped_key, "base64url").length, 60);
  assert.equal(Buffer.from(data_key, "base64url").length, 32);
  const another = await (await call("wrap", env.VAULT_WRAP_TOKEN, { scope })).json();
  assert.notEqual(another.data_key, data_key);
  assert.notEqual(another.wrapped_key, wrapped_key);
  assert.equal((await call("unwrap", env.VAULT_WRAP_TOKEN, { scope, wrapped_key })).status, 401);
  const unsealed = await call("unwrap", env.VAULT_UNWRAP_TOKEN, { scope, wrapped_key });
  assert.deepEqual(await unsealed.json(), { data_key });
  for (const change of [
    { workspaceId: randomUUID() }, { projectId: randomUUID() }, { connectionId: randomUUID() }, { provider: "seedream" },
  ]) {
    const wrong = await call("unwrap", env.VAULT_UNWRAP_TOKEN, { scope: { ...scope, ...change }, wrapped_key });
    assert.equal(wrong.status, 400);
    assert.equal(await wrong.text(), "");
  }
  const tampered = wrapped_key.slice(0, -1) + (wrapped_key.at(-1) === "A" ? "B" : "A");
  assert.equal((await call("unwrap", env.VAULT_UNWRAP_TOKEN, { scope, wrapped_key: tampered })).status, 400);
});

test("requests fail closed without secrets, with duplicate tokens, or from browser origins", async () => {
  const req = () => new Request("https://vault.test-connector.workers.dev/v1/wrap", {
    method: "POST", headers: { authorization: `Bearer ${env.VAULT_WRAP_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ scope }),
  });
  assert.equal((await vault.fetch(req(), {})).status, 503);
  assert.equal((await vault.fetch(req(), { ...env, VAULT_UNWRAP_TOKEN: env.VAULT_WRAP_TOKEN })).status, 503);
  assert.equal((await call("wrap", env.VAULT_WRAP_TOKEN, { scope }, { origin: "https://browser.example" })).status, 403);
  assert.equal((await call("wrap", env.VAULT_WRAP_TOKEN, { scope, padding: "x".repeat(3000) })).status, 400);
});
