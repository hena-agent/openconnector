import type { UsageFilter } from "@connector/api/console-store";
import { words, type Locale } from "./locale";

export function readUsageFilter(query: Record<string, string | string[] | undefined>): UsageFilter {
  const model = typeof query.model === "string" ? query.model.trim() : "";
  const { state, payer } = query;
  return {
    model: model && model.length <= 200 && !/\p{Cc}/u.test(model) ? model : undefined,
    state: state === "settled" || state === "pending" || state === "unconfirmed" || state === "not_sent" ? state : undefined,
    payer: payer === "company" || payer === "byok" || payer === "subscription" ? payer : undefined,
  };
}

export function requestStates(locale: Locale): Record<NonNullable<UsageFilter["state"]>, string> {
  const t = words(locale);
  return { settled: t("정산됨", "Settled"), pending: t("진행 중", "Pending"),
    unconfirmed: t("비용 미확인", "Cost unconfirmed"), not_sent: t("미전송", "Not sent") };
}
