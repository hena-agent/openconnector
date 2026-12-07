import assert from "node:assert/strict";
import test from "node:test";
import { fetchInventory, gatewayURL, InventoryError, parseInventory } from "../src/inventory.js";

const chat = {
  id: "chat/main", capability: "chat", available: true,
  connector: { primary: true, chat_completions: true, streaming: true, context_limit: 32768, output_limit: 4096 },
};

test("selects only available primary streaming chat models and preserves stable IDs", () => {
  const rows = [
    chat, { ...chat, id: "upstream/model", connector: { ...chat.connector, primary: false } },
    { ...chat, id: "unavailable", available: false },
    { ...chat, id: "image", capability: "image" },
    { ...chat, id: "responses-only", connector: { ...chat.connector, chat_completions: false } },
    { ...chat, id: "no-stream", connector: { ...chat.connector, streaming: false } },
  ];
  assert.deepEqual(parseInventory({ object: "list", data: rows }), [{ id: "chat/main", context: 32768, output: 4096 }]);
});

test("rejects malformed inventory without replacing the previous successful list", () => {
  assert.throws(() => parseInventory({ data: [] }));
  assert.throws(() => parseInventory({ object: "list", data: [chat, chat] }));
  assert.throws(() => parseInventory({ object: "list", data: [{ ...chat, connector: { ...chat.connector, output_limit: null } }] }));
});

test("only sends keys to explicitly configured secure or loopback addresses", async () => {
  assert.equal(gatewayURL("http://127.0.0.1:3000/v1/"), "http://127.0.0.1:3000/v1");
  assert.throws(() => gatewayURL("http://example.com/v1"));
  assert.throws(() => gatewayURL("https://user:pass@example.com/v1"));
  await fetchInventory("https://example.com/v1", "secret", async (url, init) => {
    assert.equal(url, "https://example.com/v1/models");
    assert.equal(init?.redirect, "error");
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer secret");
    return Response.json({ object: "list", data: [chat] });
  });
  await assert.rejects(fetchInventory("https://example.com/v1", "secret",
    async () => new Response(null, { status: 401 })), (error: Error) => error instanceof InventoryError && error.status === 401);
});

