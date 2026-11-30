export interface Pricing {
  inputRate: bigint;
  outputRate: bigint;
  cachedInputRate: bigint | null;
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number | null;
  reasoning_output_tokens: number | null;
  cache_write_input_tokens?: number;
  cache_write_5m_input_tokens?: number;
  cache_write_1h_input_tokens?: number;
  provider_billing?: {
    source?: string;
    list_microusd?: string;
    allowance_microusd?: string;
  };
}

const million = 1_000_000n;

export function usdMicros(value: string): bigint {
  if (!/^\d{1,9}(\.\d{1,6})?$/.test(value)) {
    throw new Error("USD amount must have at most 9 whole and 6 decimal digits");
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * million + BigInt(fraction.padEnd(6, "0"));
}

export function priceTokens(pricing: Pricing, input: number, output: number, cached = 0): bigint {
  const discount = pricing.inputRate - (pricing.cachedInputRate ?? pricing.inputRate);
  const numerator =
    BigInt(input) * pricing.inputRate + BigInt(output) * pricing.outputRate - BigInt(cached) * discount;
  return (numerator + million - 1n) / million;
}

function asCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function readUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== "object") return null;
  const usage = value as Record<string, unknown>;
  const input = asCount(usage.prompt_tokens);
  const output = asCount(usage.completion_tokens);
  if (input === null || output === null) return null;
  const cached = asCount((usage.prompt_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens);
  const reasoning = asCount((usage.completion_tokens_details as { reasoning_tokens?: unknown } | undefined)?.reasoning_tokens);
  return {
    input_tokens: input,
    output_tokens: output,
    cached_input_tokens: cached !== null && cached <= input ? cached : null,
    reasoning_output_tokens: reasoning !== null && reasoning <= output ? reasoning : null,
  };
}
