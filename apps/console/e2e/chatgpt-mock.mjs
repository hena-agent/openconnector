// Preloaded only by the browser fixture. Never contact OpenAI from this test process.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "browser-fixture", alg: "RS256" };
const original = globalThis.fetch;
const encode = (part) => Buffer.from(JSON.stringify(part)).toString("base64url");
const deviceVerifier = "d".repeat(43);
const deviceChallenge = createHash("sha256").update(deviceVerifier).digest("base64url");
let devicePolls = 0;

globalThis.fetch = async function (input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.href === "https://api.resend.com/emails") {
    const mailbox = process.env.TEST_CONSOLE_MAILBOX;
    if (!mailbox) throw new Error("No test mailbox configured");
    await mkdir(dirname(mailbox), { recursive: true });
    await appendFile(mailbox, `${JSON.stringify(await new Request(url, init).json())}\n`);
    return Response.json({ id: "console-mail" });
  }
  if (url.hostname === "auth.openai.com" || url.hostname === "api.openai.com" || url.hostname === "chatgpt.com") {
    if (url.href === "https://auth.openai.com/.well-known/jwks.json") return Response.json({ keys: [jwk] });
    if (url.href === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      const body = await new Request(url, init).json();
      if (body.client_id !== "app_EMoamEEZ73f0CkXaXp7hrann") return Response.json({ error: "not enabled" }, { status: 404 });
      return Response.json({ device_auth_id: "browser-device-auth", user_code: "ABCD-EFGH", interval: "1" });
    }
    if (url.href === "https://auth.openai.com/api/accounts/deviceauth/token") {
      const body = await new Request(url, init).json();
      if (body.device_auth_id !== "browser-device-auth" || body.user_code !== "ABCD-EFGH") {
        return new Response(null, { status: 404 });
      }
      // Keep the first poll pending so the browser can show the one-time code.
      if (!devicePolls++) return new Response(null, { status: 403 });
      return Response.json({ authorization_code: "device-code", code_challenge: deviceChallenge, code_verifier: deviceVerifier });
    }
    if (url.href === "https://auth.openai.com/api/accounts/oauth/revoke") {
      const body = await new Request(url, init).formData();
      return new Response(null, { status: body.get("token") === "browser-secret-refresh" &&
        body.get("client_id") === "oaiapp_browser_fixture" ? 200 : 400 });
    }
    if (url.href === "https://auth.openai.com/api/accounts/oauth/token" || url.href === "https://auth.openai.com/oauth/token") {
      const body = await new Request(url, init).formData();
      const clientId = body.get("client_id");
      if (body.get("grant_type") === "authorization_code" &&
          body.get("redirect_uri") === "https://auth.openai.com/deviceauth/callback") {
        if (body.get("code") !== "device-code" || body.get("code_verifier") !== deviceVerifier ||
            clientId !== "app_EMoamEEZ73f0CkXaXp7hrann") return new Response(null, { status: 400 });
        const content = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({
          iss: "https://auth.openai.com", aud: clientId, sub: "browser-oauth-identity",
          "https://api.openai.com/auth": { chatgpt_account_id: "browser-account" },
          exp: Math.floor(Date.now() / 1000) + 3600,
        })}`;
        return Response.json({ token_type: "Bearer", access_token: "browser-secret-device",
          refresh_token: "browser-secret-refresh",
          id_token: `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`,
          expires_in: 3600, scope: "openid offline_access" });
      }
      const nonce = body.get("code");
      const secondary = clientId === "oaiapp_browser_secondary";
      if (body.get("grant_type") !== "authorization_code" || (!secondary && clientId !== "oaiapp_browser_fixture") ||
          typeof nonce !== "string" || !/^[\w-]{43}$/.test(nonce)) return new Response(null, { status: 400 });
      const content = `${encode({ alg: "RS256", kid: jwk.kid })}.${encode({
        iss: "https://auth.openai.com", aud: clientId, sub: secondary ? "secondary-oauth-identity" : "browser-oauth-identity",
        exp: Math.floor(Date.now() / 1000) + 3600, nonce,
      })}`;
      return Response.json({ token_type: "Bearer", access_token: secondary ? "browser-secret-secondary" : "browser-secret-access",
        refresh_token: "browser-secret-refresh",
        id_token: `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`,
        expires_in: 3600, scope: "openid resource.invoke offline_access chatgpt.tokens.use.direct" });
    }
    if (url.href === "https://chatgpt.com/backend-api/codex/models?client_version=0.200.0" && new Headers(init?.headers).get("authorization") === "Bearer browser-secret-device") {
      return Response.json({ models: [{ slug: "gpt-fixture-device", visibility: "list" }] });
    }
    if (url.href === "https://api.openai.com/v1/models" && new Headers(init?.headers).get("authorization") === "Bearer browser-secret-secondary") {
      return Response.json({ models: [{ slug: "gpt-fixture-secondary-account", visibility: "list" }] });
    }
    if (url.href === "https://api.openai.com/v1/models" && new Headers(init?.headers).get("authorization") === "Bearer browser-secret-access") {
      return Response.json({ models: [
        { slug: "gpt-fixture-one", visibility: "list" }, { slug: "gpt-fixture-two", visibility: "list" },
        { slug: "not-selectable", visibility: "hidden" },
      ] });
    }
    if (url.href === "https://api.openai.com/v1/models" && init?.method === "GET") {
      if (new Headers(init.headers).get("authorization") === "Bearer fixture-rejected-key") {
        return Response.json({ error: { message: "private rejection details" } }, { status: 401 });
      }
      return Response.json({ data: [] });
    }
    throw new Error("Unmocked OpenAI destination in browser fixture");
  }
  if (["api.anthropic.com", "generativelanguage.googleapis.com", "openrouter.ai", "api.elevenlabs.io",
    "api.deepseek.com", "api.groq.com", "api.cerebras.ai", "api.mistral.ai"].includes(url.hostname)) {
    if (init?.method !== "GET") throw new Error("Unexpected provider mutation in browser fixture");
    return Response.json({ error: "temporary fixture outage" }, { status: 503 });
  }
  return original(input, init);
};
