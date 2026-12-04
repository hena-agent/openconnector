import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parseEnv } from "node:util";

const mode = process.argv[2];
if (mode !== "dev" && mode !== "start") throw new Error("Use dev or start");
const admin = new URL("../../.env.admin", import.meta.url);
if (existsSync(admin)) process.loadEnvFile(admin);
const local = new URL("../../.env", import.meta.url);
if (mode === "dev" && existsSync(local)) {
  const gateway = parseEnv(readFileSync(local, "utf8"));
  process.env.CONNECTOR_ADMIN_COMPANY_KEY ??= gateway.CONNECTOR_ENCRYPTION_KEY ?? "";
  process.env.ADMIN_GATEWAY_PORT ??= gateway.PORT ?? "3000";
}
if (!(process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL)) throw new Error("Set ADMIN_DATABASE_URL in .env.admin");
if (process.env.CONNECTOR_ADMIN_COMPANY_KEY && !/^[0-9a-f]{64}$/i.test(process.env.CONNECTOR_ADMIN_COMPANY_KEY)) {
  throw new Error("CONNECTOR_ADMIN_COMPANY_KEY must be 32 hex-encoded bytes");
}
const port = Number(process.env.ADMIN_PORT || 3040);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid ADMIN_PORT");
const bind = process.env.ADMIN_BIND || "127.0.0.1";
process.env.ADMIN_BIND = bind;
const authMode = process.env.ADMIN_AUTH_MODE || "legacy";
if (!["legacy", "local", "invite"].includes(authMode)) throw new Error("Invalid ADMIN_AUTH_MODE");
const proxySecret = process.env.ADMIN_ACCESS_PROXY_SECRET;
if (authMode === "local" && (bind !== "127.0.0.1" || process.env.ADMIN_ORIGIN || proxySecret ||
    process.env.CONNECTOR_CONSOLE_BASE_PATH)) {
  throw new Error("Local auth mode requires a direct loopback console");
}
if (authMode === "invite") {
  const origin = new URL(process.env.ADMIN_ORIGIN || `http://connector.localhost:${port}`);
  const devOrigin = mode === "dev" && bind === "127.0.0.1" && origin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "connector.localhost"].includes(origin.hostname);
  if ((!devOrigin && origin.protocol !== "https:") || origin.pathname !== "/" ||
      origin.username || origin.password || origin.search || origin.hash || proxySecret ||
      (process.env.ADMIN_AUTH_SECRET?.length ?? 0) < 32 || !process.env.ADMIN_MAIL_FROM ||
      (!process.env.ADMIN_RESEND_API_KEY && !process.env.ADMIN_MAIL_SMTP_URL)) {
    throw new Error("Invite mode requires a valid ADMIN_ORIGIN, ADMIN_AUTH_SECRET and mail settings");
  }
}
if (proxySecret && (mode !== "start" || bind !== "127.0.0.1" || !process.env.ADMIN_ORIGIN ||
    !/^[a-f0-9]{64}$/.test(proxySecret))) {
  throw new Error("Access-only admin requires a loopback production console with ADMIN_ORIGIN");
}
if (authMode === "legacy" && !proxySecret && !process.env.CONNECTOR_ADMIN_TOKEN?.trim()) {
  throw new Error("Set CONNECTOR_ADMIN_TOKEN in .env.admin");
}
if (authMode === "legacy" && bind !== "127.0.0.1" && (bind !== "0.0.0.0" || mode !== "start" ||
    !/^[a-f0-9]{64}$/i.test(process.env.CONNECTOR_ADMIN_TOKEN))) {
  throw new Error("Container admin requires start mode and a 32-byte hex admin token");
}
process.env.ADMIN_PORT = String(port);
const bin = createRequire(import.meta.url).resolve("next/dist/bin/next");
const child = spawn(process.execPath, [bin, mode, "--hostname", bind, "--port", String(port)], {
  cwd: new URL("./", import.meta.url), stdio: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
child.on("exit", (code) => { process.exitCode = code ?? 1; });
