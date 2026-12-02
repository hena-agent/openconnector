import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { authorization, deviceClientId, exchangeChatgptCode, exchangeDeviceCode, pollDeviceCode, requestDeviceCode } from "../src/providers/chatgpt-auth.js";

test("ChatGPT OAuth uses issued registration, PKCE, verified identity, and a granted inference scope", async () => {
  const callback = "http://127.0.0.1:1455/auth/callback";
  const hostId = "urn:uuid:00000000-0000-4000-8000-000000000001";
  const attempt = authorization(callback, hostId);
  assert.equal(attempt.url.origin, "https://auth.openai.com");
  assert.equal(attempt.url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(attempt.url.searchParams.get("ext_agent_host_id"), hostId);
  assert.equal(attempt.url.searchParams.get("code_challenge"), createHash("sha256").update(attempt.verifier).digest("base64url"));
  assert.notEqual(attempt.state, authorization(callback, hostId).state);
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const clientId = "oaiapp_fixture";
  const idToken = await new SignJWT({ nonce: attempt.nonce }).setIssuer("https://auth.openai.com").setAudience(clientId)
    .setSubject("verified-account").setExpirationTime("1h").setProtectedHeader({ alg: "RS256" }).sign(privateKey);
  let modelReads = 0, scope = "offline_access resource.invoke chatgpt.tokens.use.direct";
  const mock: typeof fetch = async (target, init) => {
    const request = new Request(target, init);
    assert.equal(request.redirect, "error");
    if (request.url === "https://auth.openai.com/api/accounts/oauth/token") {
      assert.deepEqual(Object.fromEntries(await request.formData()), { grant_type: "authorization_code", code: "fixture",
        redirect_uri: callback, client_id: clientId, code_verifier: attempt.verifier, resource: "https://api.openai.com/v1" });
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", id_token: idToken, token_type: "Bearer", expires_in: 3600, scope });
    }
    assert.equal(request.url, "https://api.openai.com/v1/models");
    assert.equal(request.headers.get("authorization"), "Bearer fixture-access");
    modelReads++;
    return Response.json({ models: [{ slug: "gpt-fixture", visibility: "list" }, { slug: "hidden", visibility: "hidden" }] });
  };
  const input = { ...attempt, callback, hostId, clientId, code: "fixture" };
  const ready = await exchangeChatgptCode(input, mock, keys);
  assert.equal(ready.subject, "verified-account");
  assert.deepEqual(ready.models, ["gpt-fixture"]);
  assert.equal(authorization(callback, hostId, ready).url.searchParams.get("client_id"), clientId);
  await assert.rejects(exchangeChatgptCode({ ...input, nonce: "wrong" }, mock, keys));
  await assert.rejects(exchangeChatgptCode({ ...input, previous: { ...ready, subject: "different-account" } }, mock, keys));
  scope = "openid email";
  await assert.rejects(exchangeChatgptCode(input, mock, keys));
  assert.equal(modelReads, 1);
});

test("ChatGPT device authorization polls a one-time code and verifies identity without a nonce", async () => {
  const clientId = deviceClientId;
  const hostId = "urn:uuid:00000000-0000-4000-8000-000000000002";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [await exportJWK(publicKey)] });
  const codeVerifier = "v".repeat(43);
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  let polls = 0;
  const mock: typeof fetch = async (target, init) => {
    const request = new Request(target, init);
    if (request.url === "https://auth.openai.com/api/accounts/deviceauth/usercode") {
      assert.equal(request.method, "POST");
      assert.deepEqual(await request.json(), { client_id: clientId });
      assert.equal(request.headers.get("user-agent"), "openconnector/admin");
      return Response.json({ device_auth_id: "device-fixture", user_code: "ABCD-EFGH", interval: "2" });
    }
    if (request.url === "https://auth.openai.com/api/accounts/deviceauth/token") {
      assert.deepEqual(await request.json(), { device_auth_id: "device-fixture", user_code: "ABCD-EFGH" });
      if (!polls++) return new Response(null, { status: 403 });
      return Response.json({ authorization_code: "device-code", code_challenge: codeChallenge, code_verifier: codeVerifier });
    }
    if (request.url === "https://auth.openai.com/oauth/token") {
      assert.deepEqual(Object.fromEntries(await request.formData()), { grant_type: "authorization_code", code: "device-code",
        redirect_uri: "https://auth.openai.com/deviceauth/callback", client_id: clientId,
        code_verifier: codeVerifier });
      const idToken = await new SignJWT({ "https://api.openai.com/auth": { chatgpt_account_id: "account-fixture" } })
        .setIssuer("https://auth.openai.com").setAudience(clientId)
        .setSubject("device-account").setExpirationTime("1h").setProtectedHeader({ alg: "RS256" }).sign(privateKey);
      return Response.json({ access_token: "device-access", refresh_token: "device-refresh", id_token: idToken,
        token_type: "Bearer", expires_in: 3600, scope: "openid offline_access" });
    }
    assert.equal(request.url, "https://chatgpt.com/backend-api/codex/models?client_version=0.160.0");
    assert.equal(request.headers.get("authorization"), "Bearer device-access");
    assert.equal(request.headers.get("chatgpt-account-id"), "account-fixture");
    return Response.json({ models: [{ slug: "gpt-device", visibility: "list" }, { slug: "hidden", visibility: "hide" }] });
  };
  const challenge = await requestDeviceCode(undefined, mock);
  assert.deepEqual(challenge, { verificationUrl: "https://auth.openai.com/codex/device",
    deviceAuthId: "device-fixture", userCode: "ABCD-EFGH", interval: 2 });
  assert.equal(await pollDeviceCode(challenge.deviceAuthId, challenge.userCode, mock), null);
  const grant = await pollDeviceCode(challenge.deviceAuthId, challenge.userCode, mock);
  assert.deepEqual(grant, { authorizationCode: "device-code", codeVerifier });
  const session = await exchangeDeviceCode({ grant: grant!, clientId, hostId }, mock, keys);
  assert.equal(session.subject, "device-account");
  assert.equal(session.accountId, "account-fixture");
  assert.deepEqual(session.models, ["gpt-device"]);
  const migrated = await exchangeDeviceCode({ grant: grant!, clientId, hostId,
    previous: { ...session, clientId: "oaiapp_browser_client", subject: session.subject } }, mock, keys);
  assert.equal(migrated.clientId, clientId);
  await assert.rejects(exchangeDeviceCode({ grant: grant!, clientId, hostId,
    previous: { ...session, subject: "another-account" } }, mock, keys));
  await assert.rejects(requestDeviceCode("dynamic_agent_client", mock));
});
