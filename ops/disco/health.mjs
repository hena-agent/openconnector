import { get } from "node:http";

const admin = process.env.OPENCONNECTOR_SERVICE === "admin";
const host = admin ? new URL(process.env.ADMIN_ORIGIN || "http://connector.localhost:3000").host : "127.0.0.1:3000";
const path = admin ? `${process.env.CONNECTOR_CONSOLE_BASE_PATH ?? ""}/en/login` : "/api/ready";
const request = get({ hostname: "127.0.0.1", port: 3000, path, headers: { host }, timeout: 5000 }, (response) => {
  response.resume();
  if (response.statusCode !== 200) process.exitCode = 1;
});
request.on("timeout", () => request.destroy());
request.on("error", () => { process.exitCode = 1; });
