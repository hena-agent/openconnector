export interface InventoryItem {
  id: string;
  context: number | null;
  output: number | null;
  protocol?: "responses";
  upstream?: string;
  owner?: string;
  tools?: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseInventory(input: unknown): InventoryItem[] {
  if (!record(input) || input.object !== "list" || !Array.isArray(input.data)) throw new Error("Invalid model list");
  const result: InventoryItem[] = [];
  const seen = new Set<string>();
  for (const item of input.data) {
    if (!record(item) || !record(item.connector)) continue;
    const meta = item.connector;
    if (item.capability !== "chat" || item.available !== true || meta.primary !== true) continue;
    const chat = meta.chat_completions === true && meta.streaming === true;
    const responses = !chat && meta.responses === true && meta.responses_streaming === true &&
      meta.output_limit_managed_by_provider === true;
    if (!chat && !responses) continue;
    if (typeof item.id !== "string" || !item.id || item.id.includes("#") || seen.has(item.id)) throw new Error("Invalid model metadata");
    if (responses) {
      if (typeof item.provider_model !== "string" || typeof item.owned_by !== "string" || meta.responses_tools !== true) continue;
      seen.add(item.id);
      result.push({ id: item.id, context: null, output: null, protocol: "responses", upstream: item.provider_model,
        owner: item.owned_by, tools: true });
      continue;
    }
    if (!Number.isSafeInteger(meta.context_limit) || !Number.isSafeInteger(meta.output_limit) ||
        (meta.context_limit as number) <= 0 || (meta.output_limit as number) <= 0 ||
        (meta.output_limit as number) > (meta.context_limit as number)) throw new Error("Invalid model metadata");
    seen.add(item.id);
    result.push({ id: item.id, context: meta.context_limit as number, output: meta.output_limit as number });
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchInventory(baseURL: string, key: string, request: typeof fetch = fetch): Promise<InventoryItem[]> {
  const response = await request(`${baseURL}/models`, {
    headers: { authorization: `Bearer ${key}` },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new InventoryError(response.status);
  return parseInventory(await response.json());
}

export class InventoryError extends Error {
  constructor(readonly status: number) {
    super(`Model discovery failed (HTTP ${status})`);
  }
}

export function gatewayURL(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Gateway URL must use HTTPS or local HTTP, without credentials, query or fragment");
  }
  return url.toString().replace(/\/+$/, "");
}
