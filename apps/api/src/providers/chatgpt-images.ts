import sharp from "sharp";
import type { ImageInput } from "../media/store.js";
import { chatgptImageModel } from "./catalog.js";
import { chatgptCodexResource } from "./chatgpt-auth.js";
import type { GeneratedMedia } from "./contracts.js";
import { bodyBytes, maxAssetBytes, safeLabel } from "./media.js";

const limits = { limitInputPixels: 16_777_216, failOn: "error" } as const;
const formats = ["png", "jpeg", "webp"];

function decode(value: unknown) {
  if (typeof value !== "string" || !value || value.length > Math.ceil(maxAssetBytes / 3) * 4) throw new Error();
  const data = Buffer.from(value, "base64");
  if (data.length > maxAssetBytes || data.toString("base64") !== value) throw new Error();
  return data;
}

export async function referenceImage(value: string | File) {
  const data = typeof value === "string" ? decode(value.slice(value.indexOf(",") + 1)) : Buffer.from(await value.arrayBuffer());
  const { format, pages } = await sharp(data, limits).metadata();
  if (!formats.includes(format) || (pages ?? 1) !== 1) throw new Error();
  const url = `data:image/${format};base64,${data.toString("base64")}`;
  if (typeof value === "string" && value !== url) throw new Error();
  return url;
}

async function rejection(response: Response) {
  if (response.status === 401) return "chatgpt_reauth_required";
  if (response.status === 403) return "image_generation_unavailable";
  if (response.status === 429) {
    try {
      const { error } = JSON.parse((await bodyBytes(response, 65536)).toString());
      if (error?.type === "usage_limit_reached" || error?.code === "usage_limit_reached") return "chatgpt_usage_limit_reached";
    } catch { /* Keep the HTTP status when error details are unavailable. */ }
    return "provider_rate_limit";
  }
  return [400, 413, 422].includes(response.status) ? "provider_rejected_input" : "provider_unavailable";
}

export async function generateChatgptImage(input: ImageInput, grant: { baseUrl: string; token: string; accountId?: string },
  request: typeof fetch, signal: AbortSignal): Promise<GeneratedMedia> {
  if (grant.baseUrl !== chatgptCodexResource) throw new Error("Device OAuth required");
  const response = await request(`${chatgptCodexResource}/images/${input.images ? "edits" : "generations"}`, {
    method: "POST", redirect: "error", signal,
    headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json",
      ...(grant.accountId ? { "chatgpt-account-id": grant.accountId } : {}) },
    body: JSON.stringify({ model: chatgptImageModel, prompt: input.prompt, size: input.size ?? "auto",
      quality: input.quality ?? "auto", background: "opaque", images: input.images?.map(image_url => ({ image_url })) }),
  });
  const result: GeneratedMedia = {
    upstreamId: safeLabel(response.headers.get("x-codex-imagegen-request-id") ?? response.headers.get("x-request-id")),
  };
  if (!response.ok) {
    result.error = await rejection(response);
    if (!response.bodyUsed) await response.body?.cancel();
    return result;
  }
  try {
    const payload = JSON.parse((await bodyBytes(response, Math.ceil(maxAssetBytes * 4 / 3) + 1_048_576)).toString());
    if (!Array.isArray(payload?.data) || payload.data.length !== 1) throw new Error();
    const data = decode(payload.data[0]?.b64_json);
    const image = sharp(data, limits);
    const { format, width, height, pages } = await image.metadata();
    if (!formats.includes(format) || (pages ?? 1) !== 1) throw new Error();
    const size = `${width}x${height}`;
    const tokens = payload.usage?.output_tokens;
    result.reportedModel = safeLabel(payload.model);
    result.usage = { generated_images: 1, input_images: input.images?.length ?? 0, image_size: size,
      output_tokens: Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : null };
    if (input.size && size !== input.size) throw new Error();
    // Codex chooses the wire encoding. Honor the public format locally.
    const output = input.output_format ?? "png";
    const bytes = await image.toFormat(output).toBuffer();
    if (bytes.length > maxAssetBytes) throw new Error();
    result.asset = { contentType: `image/${output}`, data: bytes };
  } catch {
    result.error = signal.aborted ? "provider_timeout" : "invalid_provider_output";
  }
  return result;
}
