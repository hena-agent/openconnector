import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { servePublic } from "./public.mjs";

test("public pages and console entry do not intercept API or admin routes", async (t) => {
  const server = createServer(async (req, res) => {
    if (!await servePublic(req, res)) res.writeHead(418).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const path of ["/", "/docs", "/docs/sdks", "/docs/ai-sdk", "/docs/api", "/en", "/en/docs", "/en/docs/sdks", "/en/docs/ai-sdk", "/en/docs/api", "/site.css"]) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.ok(response.headers.get("content-security-policy"));
    const body = await response.text();
    assert.ok(body.length > 100);
    if (path !== "/site.css") assert.match(body, /rel="icon"[^>]+href="\/favicon\.svg"/);
  }
  const icon = await fetch(origin + "/favicon.svg");
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get("content-type"), /^image\/svg\+xml/);
  const head = await fetch(origin + "/docs", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  for (const suffix of ["?from=docs", "/en/login?from=bookmark"]) {
    const redirect = await fetch(`${origin}/admin${suffix}`, { redirect: "manual" });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), `/console${suffix}`);
  }
  for (const path of ["/console", "/console/en", "/api/v1/models", "/v1/models", "/api/openapi.json", "/administrator"]) {
    assert.equal((await fetch(origin + path, { redirect: "manual" })).status, 418, path);
  }
  assert.equal((await fetch(origin + "/docs", { method: "POST" })).status, 418);
  assert.equal((await fetch(origin + "/admin/en", { method: "POST" })).status, 418);
});
