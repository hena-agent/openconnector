import "server-only";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { cookies, headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { encryptionKey } from "@connector/api/console-crypto";
import { workerVaultWriter } from "@connector/api/console-vault";
import { gatewayApiBase, makeEnvironmentCheck } from "@connector/api/console-environment";
import type { Locale } from "./locale";
import { consoleAuth } from "./auth";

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
export const inviteMode = () => process.env.ADMIN_AUTH_MODE === "invite";
export const localMode = () => process.env.ADMIN_AUTH_MODE === "local";

async function localRequest() {
  if (!localMode() || process.env.ADMIN_BIND !== "127.0.0.1" || process.env.ADMIN_ORIGIN) return false;
  const request = await headers();
  const port = process.env.ADMIN_PORT || "3040";
  const hosts = [`connector.localhost:${port}`, `127.0.0.1:${port}`];
  const host = request.get("host");
  const forwarded = request.get("x-forwarded-host");
  return host !== null && hosts.includes(host) && (!forwarded || forwarded === host);
}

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
export const sessionIsActive = (id: string) => id === "local" ? localRequest() : (sessions.get(id) ?? 0) > Date.now();
export const accessOnly = () => !inviteMode() && !localMode() &&
  Boolean(process.env.ADMIN_ACCESS_PROXY_SECRET && !process.env.CONNECTOR_ADMIN_TOKEN);
export const userSession = async () => inviteMode() ? consoleAuth(db()).api.getSession({ headers: await headers() }) : null;
export async function activeSessionId() {
  if (localMode()) return await localRequest() ? "local" : null;
  if (inviteMode()) return null;
  const id = await sessionId();
  return id && await sessionIsActive(id) ? id : null;
}
export async function adminKey() {
  if (inviteMode()) {
    const session = await userSession();
    return session?.user.emailVerified ? session.session.id : null;
  }
  const id = await activeSessionId();
  if (id) return id;
  if (accessOnly() && await authenticated()) return "access";
  return null;
}
export async function adminKeyActive(key: string) {
  if (inviteMode()) return await adminKey() === key;
  if (key === "access") return accessOnly() && await authenticated();
  return sessionIsActive(key);
}
export async function authenticated() {
  if (inviteMode()) return Boolean((await userSession())?.user.emailVerified);
  if (localMode()) return localRequest();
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
  if (accessOnly() || localMode()) notFound();
  redirect(`/${locale}/login`);
}
export async function endSession() {
  if (inviteMode()) {
    await consoleAuth(db()).api.signOut({ headers: await headers() });
    return;
  }
  const id = await sessionId();
  if (id) sessions.delete(id);
  (await cookies()).set(cookie, "", { httpOnly: true, secure: true, sameSite: "strict", path: "/", maxAge: 0 });
}
export async function signIn(token: string) {
  if (inviteMode() || localMode() || accessOnly()) return "credentials";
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

export type WorkspaceRole = "owner" | "admin" | "viewer";
export type ConsolePermission = "write" | "owner";
export type ConsoleScope = { workspace: string } | { project: string };

export async function workspaceRoles(userId: string) {
  const result = await db().query<{ workspace_id: string; role: WorkspaceRole }>(
    "SELECT workspace_id,role FROM console_workspace_members WHERE user_id=$1", [userId]);
  return new Map(result.rows.map(row => [row.workspace_id, row.role]));
}

export async function hasScope(scope: ConsoleScope, permission: ConsolePermission) {
  const session = await userSession();
  if (!session?.user.emailVerified) return false;
  const { rows: [member] } = "workspace" in scope
    ? await db().query<{ role: WorkspaceRole }>("SELECT role FROM console_workspace_members WHERE user_id=$1 AND workspace_id=$2", [session.user.id, scope.workspace])
    : await db().query<{ role: WorkspaceRole }>(`SELECT m.role FROM console_workspace_members m
        JOIN projects p ON p.workspace_id=m.workspace_id WHERE m.user_id=$1 AND p.id=$2`, [session.user.id, scope.project]);
  return Boolean(member && (member.role === "owner" ||
    (permission === "write" && member.role === "admin")));
}

export async function requireScope(locale: Locale, scope: ConsoleScope, permission: ConsolePermission) {
  await requireSession(locale);
  if (inviteMode() && !await hasScope(scope, permission)) notFound();
}
