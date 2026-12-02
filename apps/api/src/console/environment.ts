import type { Pool } from "pg";

export type Status = "ready" | "unavailable" | "unconfigured" | "unknown";
export interface ConsoleEnvironment {
  apiBase: string;
  gateway: Status;
  database: Status;
  worker: Status;
  storage: Status;
}

export function gatewayApiBase(port: number, origin?: string) {
  if (origin) {
    const url = new URL(origin);
    if (url.protocol !== "https:" || url.username || url.password ||
        !["/", "/api", "/api/"].includes(url.pathname) || url.search || url.hash) {
      throw new Error("ADMIN_GATEWAY_ORIGIN must be an HTTPS origin, optionally followed by /api");
    }
    return `${url.origin}${url.pathname === "/" ? "" : "/api"}/v1`;
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("ADMIN_GATEWAY_PORT is invalid");
  return `http://127.0.0.1:${port}/v1`;
}

export function makeEnvironmentCheck(pool: Pool, api: number | string, request: typeof fetch = fetch) {
  const apiBase = typeof api === "number" ? gatewayApiBase(api) : gatewayApiBase(3000, api);
  return async (): Promise<ConsoleEnvironment> => {
    const [worker, gateway] = await Promise.all([
      pool.query<{ active: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM worker_heartbeats WHERE seen_at > clock_timestamp() - interval '25 seconds'
      ) AS active`).then(({ rows: [row] }) => row.active ? "ready" as const : "unavailable" as const, () => "unknown" as const),
      request(new URL("../ready", `${apiBase}/`), { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(2000) }).then(async (response) => {
        if (!response.ok) return null;
        const { storage } = await response.json() as { storage?: string };
        return storage === "ready" || storage === "unavailable" || storage === "unconfigured" ? storage : null;
      }).catch(() => null),
    ]);
    return {
      apiBase,
      gateway: gateway ? "ready" : "unavailable",
      database: worker === "unknown" ? "unknown" : "ready",
      worker,
      storage: gateway ?? "unknown",
    };
  };
}
