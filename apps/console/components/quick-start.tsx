import Link from "next/link";
import type { ConsoleRoute } from "@connector/api/console-store";
import { url, words, type Locale } from "../lib/locale";
import { CopyExample } from "./copy-example";
import { ImageTest } from "./image-test";

const examples = [
  { capability: "chat", ko: "텍스트 스트리밍", en: "Text streaming", path: "/chat/completions" },
  { capability: "image", ko: "이미지 생성", en: "Image generation", path: "/images/generations" },
  { capability: "speech", ko: "음성 생성", en: "Speech generation", path: "/audio/speech" },
  { capability: "decision", ko: "판단", en: "Decisions", path: "/decisions" },
] as const;

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

function command(base: string, path: string, route: ConsoleRoute, locale: Locale) {
  const model = route.alias;
  const t = words(locale);
  const responses = route.provider === "openai-chatgpt" && route.capability === "chat";
  const body = responses
    ? { model, input: t("짧게 인사해 주세요.", "Say hello briefly."), stream: true }
    : route.capability === "chat"
      ? { model, messages: [{ role: "user", content: route.provider === "opencode-go"
        ? t("TypeScript에서 중복을 제거하는 짧은 함수를 작성해 주세요.", "Write a short TypeScript function to deduplicate an array.")
        : t("짧게 인사해 주세요.", "Say hello briefly.") }],
        stream: true, max_completion_tokens: Math.min(32, route.output_limit ?? 32) }
      : route.capability === "image"
        ? { model, prompt: t("흰 배경의 파란 정사각형", "A blue square on a white background"), response_format: "url" }
         : route.capability === "decision"
           ? { model, state: t("구독 요금이 두 번 청구됐어요.", "I was billed twice for my subscription."),
             questions: { billing: { type: "noul", instructions: t("결제 관련 문의인가요?", "Is this message about billing?") } } }
           : { model, voice: route.voice_alias, input: t("안녕하세요.", "Hello.").slice(0, route.max_text_length ?? undefined) };
  const option = route.capability === "chat" ? " --no-buffer" : "";
  const lines = [
    `curl --silent --show-error --fail-with-body${option} ${shellQuote(`${base}${responses ? "/responses" : path}`)}`,
    '  -H "Authorization: Bearer $CONNECTOR_API_KEY"',
    ...(route.provider === "opencode-go" ? ['  -H "x-opencode-session: $CONNECTOR_SESSION_ID"'] : []),
    "  -H 'Content-Type: application/json'",
    `  --data-raw ${shellQuote(JSON.stringify(body))}`,
  ];
  if (route.capability === "speech") lines.push("  --output speech.mp3");
  return lines.join(" \\\n");
}

export function QuickStart({ locale, project, routes, apiBase, byok, canManageProviders = true, showEnvironment = true }: {
  locale: Locale; project: string; routes: ConsoleRoute[]; apiBase?: string; byok: boolean;
  canManageProviders?: boolean; showEnvironment?: boolean;
}) {
  const t = words(locale);
  const baseLabel = t("API 주소", "API base URL");
  return <section className="panel quick-start" aria-labelledby="quick-start-title">
    <h2 id="quick-start-title">{t("빠른 시작", "Quick start")}</h2>
    <p className="help">{t("프로젝트 키를 터미널의 ", "Set your project key as ")}<code>CONNECTOR_API_KEY</code>
      {t(" 환경변수에 설정한 뒤 예제를 실행하세요. 생성 요청은 과금될 수 있습니다.", " in your terminal before running an example. Generation requests may incur charges.")}</p>
    {apiBase ? <>
      <div className="quick-base">
        <div><strong>{baseLabel}</strong><code>{apiBase}</code></div>
        <CopyExample locale={locale} label={baseLabel} text={apiBase} />
      </div>
      {examples.map(({ capability, ko, en, path }) => {
        const label = t(ko, en);
        const route = routes.find((model) => model.capability === capability && model.is_default) ??
          routes.find((model) => model.capability === capability && model.provider === "openai-chatgpt" && !model.disabled_at);
        if (!route || route.disabled_at || (route.byok_connection_id && !byok) || (capability === "speech" && !route.voice_alias)) {
          return <div className="example-unavailable" key={capability}><strong>{label}</strong>
             {!canManageProviders ? <span>{t("워크스페이스 소유자에게 기본 모델 설정을 요청하세요.", "Ask the workspace owner to configure the default model.")}</span>
               : <Link href={`${url(locale, "providers", project)}?type=${capability}`}>
               {route ? t("기본 모델 연결 확인", "Check default model connection") : t("기본 모델 설정", "Set up a default model")}
             </Link>}
          </div>;
        }
        const snippet = command(apiBase, path, route, locale);
        return <details className="quick-example" key={route.id} open={capability === "chat"}>
          <summary><strong>{label}</strong><code>{route.alias}</code></summary>
          {route.provider === "opencode-go" && <p className="help">
            <code>CONNECTOR_SESSION_ID</code>{t("에 이 코딩 대화의 고유 ID를 설정하고 후속 요청에서도 재사용하세요.",
              " must be a unique ID for this coding conversation. Reuse it across follow-up requests.")}
          </p>}
          <CopyExample key={snippet} locale={locale} label={label} text={snippet} />
          <pre className="example-command"><code>{snippet}</code></pre>
        </details>;
      })}
      {routes.filter(route => route.capability === "image" && route.provider === "openai-chatgpt" && !route.disabled_at).map(route =>
        <ImageTest key={route.id} locale={locale} apiBase={apiBase} model={route.alias} />)}
     </> : <p className="help">{!showEnvironment ? t("운영자에게 게이트웨이 주소를 문의하세요.", "Ask the operator for the gateway address.")
       : <Link href={url(locale, "settings", project)}>
       {t("환경 설정에서 게이트웨이 주소를 확인하세요.", "Check the gateway address in Environment.")}
     </Link>}</p>}
  </section>;
}
