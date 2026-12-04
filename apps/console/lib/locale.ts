export type Locale = "ko" | "en";
export const isLocale = (value: string): value is Locale => value === "ko" || value === "en";
export const words = (locale: Locale) => (ko: string, en: string) => locale === "ko" ? ko : en;
export const sections = ["overview", "projects", "providers", "keys", "usage", "settings"] as const;
export type Section = typeof sections[number];
export const labels = (locale: Locale): Record<Section, string> => locale === "ko"
  ? {overview:"개요",projects:"프로젝트",providers:"공급자 및 모델",keys:"API 키",usage:"사용량 및 예산",settings:"환경 설정"}
  : {overview:"Overview",projects:"Projects",providers:"Providers & models",keys:"API keys",usage:"Usage & budgets",settings:"Environment"};

export function url(locale: Locale, section: Section, project?: string) {
  if (section === "projects") return `/${locale}/projects`;
  if (section === "settings") return `/${locale}/settings${project ? `?project=${project}` : ""}`;
  return project ? `/${locale}/projects/${project}${section === "overview" ? "" : `/${section}`}` : `/${locale}/projects`;
}

export const workspaceConnectionsUrl = (locale: Locale, workspace?: string) =>
  workspace ? `/${locale}/workspaces/${workspace}/connections` : `/${locale}/workspaces`;

export function dollars(value: string | bigint, display = true) {
  const amount = BigInt(value);
  const whole = String(amount / 1_000_000n);
  const decimals = String(amount % 1_000_000n).padStart(6, "0").replace(/0+$/, "");
  return display ? `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${decimals.padEnd(2, "0")}`
    : `${whole}${decimals ? `.${decimals}` : ""}`;
}
export { providerCatalog as providers } from "@connector/api/provider-catalog";

export const capabilities = ["chat", "image", "speech", "decision"] as const;
export type Capability = typeof capabilities[number];
export const isCapability = (value: string): value is Capability => capabilities.some((capability) => capability === value);
export function capabilityLabels(locale: Locale): Record<Capability, string> {
  const t = words(locale);
  return { chat: t("텍스트", "Text"), image: t("이미지", "Image"), speech: t("음성", "Speech"), decision: t("판단", "Decisions") };
}
