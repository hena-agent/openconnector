import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, request } from "node:http";
import { pipeline } from "node:stream";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { servePublic } from "./public.mjs";

const apiPort = 3001;
const adminPort = 3040;
const adminOrigin = process.env.ADMIN_ORIGIN;
const accessIssuer = process.env.ADMIN_ACCESS_ISSUER;
const accessAudience = process.env.ADMIN_ACCESS_AUDIENCE;
const adminToken = process.env.CONNECTOR_ADMIN_TOKEN;
const inviteMode = process.env.ADMIN_AUTH_MODE === "invite";
if (process.env.ADMIN_AUTH_MODE && !["legacy", "invite"].includes(process.env.ADMIN_AUTH_MODE)) {
  throw new Error("Disco supports legacy and invite console auth");
}
const adminEnabled = inviteMode || Boolean(accessIssuer || accessAudience);
const adminHost = adminEnabled ? new URL(adminOrigin).host : undefined;
if (adminEnabled && (`https://${adminHost}` !== adminOrigin || !process.env.ADMIN_DATABASE_URL ||
    (!inviteMode && (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(accessIssuer ?? "") ||
      !/^[a-f0-9]{64}$/.test(accessAudience ?? "") || (adminToken && !/^[a-f0-9]{64}$/i.test(adminToken)))))) {
  throw new Error("Invalid Disco admin origin, Cloudflare Access settings, or admin credentials");
}
const signingKeys = adminEnabled && !inviteMode
  ? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", accessIssuer))
  : undefined;
// Only the Access proxy and the loopback console share this per-start secret.
const accessProxySecret = signingKeys && !adminToken ? randomBytes(32).toString("hex") : undefined;

async function allowed(req) {
  if (inviteMode) return req.headers.host === adminHost;
  const assertion = req.headers["cf-access-jwt-assertion"];
  if (!signingKeys || req.headers.host !== adminHost || typeof assertion !== "string") return false;
  try {
    const { payload } = await jwtVerify(assertion, signingKeys, {
      algorithms: ["RS256"], issuer: accessIssuer, audience: accessAudience,
      requiredClaims: ["exp", "sub", "email"],
    });
    return payload.type === "app" && typeof payload.email === "string" &&
      /^[^@\s]+@(hena\.dev|ambivalent\.dev)$/i.test(payload.email);
  } catch {
    return false;
  }
}

const server = createServer(async (req, res) => {
  if (await servePublic(req, res)) return;
  const path = req.url ?? "/";
  const admin = /^\/console(?=\/|\?|$)/.test(path);
  if (admin && !await allowed(req)) {
    res.writeHead(adminEnabled ? 403 : 404, { "cache-control": "no-store" }).end();
    return;
  }
  const adminRoot = admin && /^\/console\/?(?=\?|$)/.test(path);
  if (adminRoot && (req.method === "GET" || req.method === "HEAD")) {
    const locale = /^en\b/i.test(req.headers["accept-language"] ?? "") ? "en" : "ko";
    const query = path.includes("?") ? path.slice(path.indexOf("?")) : "";
    res.writeHead(307, { location: `/console/${locale}${query}`, "cache-control": "no-store" }).end();
    return;
  }
  const headers = { ...req.headers };
  delete headers["cf-access-jwt-assertion"];
  delete headers["x-connector-admin-access"];
  delete headers["transfer-encoding"];
  delete headers.connection;
  if (admin) {
    headers["x-forwarded-host"] = adminHost;
    headers["x-forwarded-proto"] = "https";
    if (accessProxySecret) headers["x-connector-admin-access"] = accessProxySecret;
  } else {
    delete headers.cookie;
  }
  const upstream = request({
    hostname: "127.0.0.1", port: admin ? adminPort : apiPort, method: req.method, path, headers,
  }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    pipeline(response, res, () => {});
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502).end();
    else res.destroy();
  });
  res.on("close", () => upstream.destroy());
  req.on("error", () => upstream.destroy());
  req.pipe(upstream);
});

const mediaEnabled = process.env.CONNECTOR_LLM_ONLY === "0";
if (mediaEnabled && !process.env.S3_BUCKET?.trim()) throw new Error("Disco media requires S3_BUCKET");
const apiEnv = { ...process.env, HOST: "127.0.0.1", PORT: String(apiPort),
  CONNECTOR_LLM_ONLY: mediaEnabled ? "0" : "1", CONNECTOR_PUBLIC_GATEWAY: "1" };
for (const name of Object.keys(apiEnv)) {
  if (name.startsWith("ADMIN_") || name.startsWith("CONNECTOR_ADMIN_") ||
      name === "MIGRATION_DATABASE_URL" || name === "BYOK_VAULT_WRAP_TOKEN") delete apiEnv[name];
}
const children = [spawn(process.execPath, ["apps/api/dist/src/server.js"], { env: apiEnv, stdio: "inherit" })];
if (mediaEnabled) children.push(spawn(process.execPath, ["apps/api/dist/src/worker.js"], { env: apiEnv, stdio: "inherit" }));
if (adminEnabled) {
  const adminEnv = {
    PATH: process.env.PATH, NODE_ENV: "production",
    CONNECTOR_CONSOLE_BASE_PATH: "/console",
    ADMIN_ORIGIN: adminOrigin, ADMIN_PORT: String(adminPort), ADMIN_BIND: "127.0.0.1",
    ADMIN_DATABASE_URL: process.env.ADMIN_DATABASE_URL,
    ADMIN_GATEWAY_ORIGIN: process.env.ADMIN_GATEWAY_ORIGIN ?? `${adminOrigin}/api`,
    CONNECTOR_ADMIN_TOKEN: adminToken,
    ADMIN_AUTH_MODE: process.env.ADMIN_AUTH_MODE,
    ADMIN_ALLOW_SIGNUP: process.env.ADMIN_ALLOW_SIGNUP,
    ADMIN_AUTH_SECRET: process.env.ADMIN_AUTH_SECRET,
    ADMIN_MAIL_FROM: process.env.ADMIN_MAIL_FROM,
    ADMIN_MAIL_SMTP_URL: process.env.ADMIN_MAIL_SMTP_URL,
    ADMIN_RESEND_API_KEY: process.env.ADMIN_RESEND_API_KEY,
    ADMIN_ACCESS_PROXY_SECRET: accessProxySecret,
    CONNECTOR_ADMIN_COMPANY_KEY: process.env.CONNECTOR_ADMIN_COMPANY_KEY,
    CONNECTOR_CHATGPT_CLIENT_VERSION: process.env.CONNECTOR_CHATGPT_CLIENT_VERSION,
    BYOK_VAULT_URL: process.env.BYOK_VAULT_URL, BYOK_VAULT_WRAP_TOKEN: process.env.BYOK_VAULT_WRAP_TOKEN,
  };
  children.push(spawn(process.execPath, ["apps/console/launch.mjs", "start"], { env: adminEnv, stdio: "inherit" }));
}

let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  server.close();
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => process.exit(code), 10_000).unref();
}
for (const child of children) {
  child.once("exit", () => stop(1));
  child.once("error", () => stop(1));
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => stop(0));
server.once("error", () => stop(1));
server.listen(3000, "0.0.0.0");
