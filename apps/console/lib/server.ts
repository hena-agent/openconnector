import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { encryptionKey } from "@connector/api/console-crypto";
import { workerVaultWriter } from "@connector/api/console-vault";
import { gatewayApiBase, makeEnvironmentCheck } from "@connector/api/console-environment";
import type { Locale } from "./locale";

const state = globalThis as typeof globalThis & {
  connectorConsolePool?: pg.Pool;
  connectorConsoleSessions?: Map<string, number>;
  connectorConsoleFailures?: number[];
};
const sessions = state.connectorConsoleSessions ??= new Map();
const failures = state.connectorConsoleFailures ??= [];
const cookie = "__Host-connector_console";
const digest = (text: string) => createHash("sha256").update(text).digest();
export const validId = (value: string) => /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export function db() {
  if (!state.connectorConsolePool) {
    const connectionString = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
    if (!connectionString) throw new Error("Console database not configured");
    const pool = new pg.Pool({ connectionString, max: 6, connectionTimeoutMillis: 2000, query_timeout: 4000 });
    pool.on("error", () => console.error("Console database connection closed unexpectedly"));
    state.connectorConsolePool = pool;
  }
  return state.connectorConsolePool;
}

export const canStoreCompany = () => Boolean(process.env.CONNECTOR_ADMIN_COMPANY_KEY);
export const companyKey = () => canStoreCompany() ? encryptionKey(process.env.CONNECTOR_ADMIN_COMPANY_KEY) : undefined;
export const vault = () => workerVaultWriter(process.env);
const gatewayPort = () => Number(process.env.ADMIN_GATEWAY_PORT || "3000");
export const environment = () => makeEnvironmentCheck(db(), process.env.ADMIN_GATEWAY_ORIGIN || gatewayPort())();
export function configuredApiBase() {
  try { return gatewayApiBase(gatewayPort(), process.env.ADMIN_GATEWAY_ORIGIN); } catch { return undefined; }
}

async function sessionId() {
  const value = (await cookies()).get(cookie)?.value ?? "";
  return /^[A-Za-z0-9_-]{43}$/.test(value) ? digest(value).toString("hex") : null;
}
export const sessionIsActive = (id: string) => (sessions.get(id) ?? 0) > Date.now();
export const accessOnly = () => Boolean(process.env.ADMIN_ACCESS_PROXY_SECRET && !process.env.CONNECTOR_ADMIN_TOKEN);
export async function activeSessionId() {
  const id = await sessionId();
  return id && sessionIsActive(id) ? id : null;
}
export async function adminKey() {
  const id = await activeSessionId();
  if (id) return id;
  if (accessOnly() && await authenticated()) return "access";
  return null;
}
export async function adminKeyActive(key: string) {
  if (key === "access") return accessOnly() && await authenticated();
  return sessionIsActive(key);
}
export async function authenticated() {
  if (accessOnly()) {
    const assertion = (await headers()).get("x-connector-admin-access");
    return assertion !== null && timingSafeEqual(digest(assertion), digest(process.env.ADMIN_ACCESS_PROXY_SECRET!));
  }
  const id = await sessionId();
  if (!id) return false;
  if ((sessions.get(id) ?? 0) > Date.now()) return true;
  sessions.delete(id);
  return false;
}
export async function requireSession(locale: Locale) {
  if (await authenticated()) return;
  if (accessOnly()) notFound();
  redirect(`/${locale}/login`);
}
export async function endSession() {
  const id = await sessionId();
  if (id) sessions.delete(id);
  (await cookies()).set(cookie, "", { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 0 });
}
export async function signIn(token: string) {
  const now = Date.now();
  while (failures[0] !== undefined && failures[0] <= now - 60_000) failures.shift();
  if (failures.length >= 10) return "rate";
  const expected = process.env.CONNECTOR_ADMIN_TOKEN ?? "";
  if (!expected.trim() || !timingSafeEqual(digest(token), digest(expected))) {
    failures.push(now);
    return "credentials";
  }
  const previous = await sessionId();
  if (previous) sessions.delete(previous);
  if (sessions.size >= 16) {
    for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
    if (sessions.size >= 16) sessions.delete(sessions.keys().next().value!);
  }
  const value = randomBytes(32).toString("base64url");
  sessions.set(digest(value).toString("hex"), now + 1_800_000);
  (await cookies()).set(cookie, value, { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 1800 });
  return null;
}
