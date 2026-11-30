import { targets, VerificationError, verifyLive, type Provider } from "./verification/live.js";

const [flag, provider, model, ...extra] = process.argv.slice(2);
if ((flag !== "--check" && flag !== "--accept-provider-charges") || !provider ||
  !Object.hasOwn(targets, provider) || !model || extra.length) {
  console.error("Usage: pnpm verify:live <--check|--accept-provider-charges> <openai|seedream|elevenlabs> <model-alias-or-id>");
  process.exitCode = 1;
} else {
  try {
    const report = await verifyLive({
      mode: flag === "--check" ? "check" : "run", provider: provider as Provider, model,
      base: process.env.CONNECTOR_VERIFY_ORIGIN ?? "http://127.0.0.1:3000", key: process.env.CONNECTOR_API_KEY ?? "",
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error instanceof VerificationError ? error.message : "Gateway preflight failed or could not be reached.");
    process.exitCode = 1;
  }
}
