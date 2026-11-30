import type { GeneratedMedia, MediaGenerator } from "./contracts.js";
import { bodyBytes, maxAssetBytes, rejectMedia, safeLabel } from "./media.js";

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function imageType(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  if (data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP") return "image/webp";
  return null;
}

export const generateSeedreamImage: MediaGenerator<"image"> = async (input, model, key, request, signal) => {
  // Request inline bytes rather than fetching a provider-supplied URL.
  const response = await request("https://ark.ap-southeast.bytepluses.com/api/v3/images/generations", {
    method: "POST", redirect: "error", signal,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, prompt: input.prompt, size: "2048x2048", response_format: "b64_json", watermark: true }),
  });
  const result: GeneratedMedia = { upstreamId: safeLabel(response.headers.get("x-request-id")) };
  if (!response.ok) return { ...result, error: await rejectMedia(response) };
  try {
    const payload = JSON.parse((await bodyBytes(response, Math.ceil(maxAssetBytes * 4 / 3) + 16384)).toString("utf8"));
    const images = Array.isArray(payload?.data) ? payload.data : [];
    const image = images[0];
    const size = typeof image?.size === "string" && /^\d{1,5}x\d{1,5}$/.test(image.size) ? image.size as string : null;
    const generated = count(payload?.usage?.generated_images);
    result.reportedModel = safeLabel(payload?.model);
    result.usage = {
      generated_images: generated, image_size: size,
      output_tokens: count(payload?.usage?.output_tokens), input_images: count(payload?.usage?.input_images),
    };
    // Only one 2K image is authorized; don't apply a configured single-image tariff to a mismatched response.
    if (generated === 0) result.units = 0;
    if (generated === 1 && (size === null || size === "2048x2048")) result.units = 1;
    if (images.length !== 1 || generated === 0 || (generated !== null && generated > 1) || typeof image?.b64_json !== "string") {
      return { ...result, error: "invalid_provider_output" };
    }
    const imageData = Buffer.from(image.b64_json, "base64");
    const contentType = imageType(imageData);
    if (contentType === null || imageData.length > maxAssetBytes) return { ...result, error: "invalid_provider_output" };
    return { ...result, asset: { contentType, data: imageData } };
  } catch {
    return { ...result, error: signal.aborted ? "provider_timeout" : "invalid_provider_output" };
  }
};
