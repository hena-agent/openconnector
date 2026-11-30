import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { priceTokens, readUsage, usdMicros } from "../src/money.js";
import { decryptCredential, encryptCredential, hashProjectKey, newProjectKey } from "../src/secrets.js";

test("pricing uses integer micros and conservatively rounds up", () => {
  assert.equal(usdMicros("1.012345"), 1_012_345n);
  assert.equal(priceTokens({ inputRate: 100_000n, outputRate: 0n, cachedInputRate: null }, 1, 0), 1n);
  assert.equal(priceTokens({ inputRate: 1_000_000n, outputRate: 2_000_000n, cachedInputRate: 500_000n }, 20, 5, 4), 28n);
  assert.equal(readUsage({ prompt_tokens: 5 }), null);
  assert.deepEqual(readUsage({ prompt_tokens: 0, completion_tokens: 0 }), {
    input_tokens: 0, output_tokens: 0, cached_input_tokens: null, reasoning_output_tokens: null,
  });
  assert.throws(() => usdMicros("1.0000001"));
});

test("credentials are authenticated and bound to their connection; project keys are hashed", () => {
  const secret = randomBytes(32);
  const id = randomUUID();
  const credential = "example-provider-key";
  const encrypted = encryptCredential(secret, id, credential);
  assert.equal(decryptCredential(secret, id, encrypted), credential);
  assert.notEqual(encrypted, encryptCredential(secret, id, credential));
  assert.throws(() => decryptCredential(secret, randomUUID(), encrypted));
  assert.throws(() => decryptCredential(randomBytes(32), id, encrypted));
  const key = newProjectKey();
  assert.match(key, /^cn_[A-Za-z0-9_-]{43}$/);
  assert.match(hashProjectKey(key), /^[0-9a-f]{64}$/);
});
