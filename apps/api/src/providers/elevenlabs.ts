import type { GeneratedMedia, MediaGenerator } from "./contracts.js";
import { bodyBytes, maxAssetBytes, rejectMedia, safeLabel } from "./media.js";

export const generateElevenLabsSpeech: MediaGenerator<"speech"> = async (input, model, key, request, signal) => {
  const voice = encodeURIComponent(input.voiceId);
  const response = await request(`https://api.elevenlabs.io/v1/text-to-speech/${voice}?output_format=mp3_44100_128`, {
    method: "POST", redirect: "error", signal,
    headers: { "xi-api-key": key, "content-type": "application/json", accept: "audio/mpeg" },
    body: JSON.stringify({ text: input.input, model_id: model }),
  });
  const header = response.headers.get("character-cost");
  const billed = header !== null && /^\d{1,9}$/.test(header) ? Number(header) : null;
  const result: GeneratedMedia = {
    upstreamId: safeLabel(response.headers.get("request-id")),
    usage: {
      input_characters: [...input.input].length, character_cost: billed,
      reservation_exceeded: billed === null ? null : billed > input.maxUnits,
    },
  };
  if (billed !== null) result.units = billed;
  if (!response.ok) return { ...result, error: await rejectMedia(response) };
  try {
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    if (mime !== "audio/mpeg" && mime !== "audio/mp3") {
      await response.body?.cancel();
      return { ...result, error: "invalid_provider_output" };
    }
    const data = await bodyBytes(response, maxAssetBytes);
    const looksLikeMp3 = data.length >= 4 &&
      (data.subarray(0, 3).toString() === "ID3" || (data[0] === 0xff && (data[1] & 0xe0) === 0xe0));
    if (!looksLikeMp3) return { ...result, error: "invalid_provider_output" };
    return { ...result, asset: { data, contentType: "audio/mpeg" } };
  } catch {
    return { ...result, error: signal.aborted ? "provider_timeout" : "invalid_provider_output" };
  }
};
