export const maxAssetBytes = 24 * 1024 * 1024;

export async function bodyBytes(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (!response.body) throw new Error("A provider response body was required");
  if (declared > limit) {
    await response.body.cancel();
    throw new Error("A provider response exceeded the size limit");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error("A provider response exceeded the size limit");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, size);
}

export function safeLabel(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9._:/-]{1,200}$/.test(value) ? value : null;
}

export async function rejectMedia(response: Response): Promise<string> {
  await response.body?.cancel();
  if (response.status === 429) return "provider_rate_limit";
  if ([401, 403].includes(response.status)) return "provider_auth_failed";
  if ([400, 404, 413, 422].includes(response.status)) return "provider_rejected_input";
  return "provider_unavailable";
}
