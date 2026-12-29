"use client";

import { useRef, useState } from "react";
import { words, type Locale } from "../lib/locale";

export function ImageTest({ locale, apiBase, model }: { locale: Locale; apiBase: string; model: string }) {
  const t = words(locale);
  const [pending, setPending] = useState(false);
  const key = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  return <details className="quick-example">
    <summary><strong>{t("이미지 생성 테스트", "Test image generation")}</strong><code>{model}</code></summary>
    <form className="form" method="post" onSubmit={async event => {
      event.preventDefault();
      if (pending) return;
      const form = event.currentTarget;
      const data = new FormData(form);
      setPending(true);
      setError("");
      setResult("");
      try {
        const endpoint = new URL(`${apiBase}/images/generations`, location.href);
        if (endpoint.origin !== location.origin) {
          setError(t("다른 도메인의 API는 터미널 예제로 테스트하세요.", "Use the terminal example for a cross-origin API."));
          return;
        }
        const response = await fetch(endpoint, {
          method: "POST", redirect: "error", credentials: "omit",
          headers: { authorization: `Bearer ${key.current?.value.trim()}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({ model, prompt: data.get("prompt"), response_format: "url" }),
        });
        const body = await response.json();
        if (response.ok && body.data?.[0]?.url?.startsWith("https://")) setResult(body.data[0].url);
        else setError(body.error?.code ?? t("결과를 확인할 수 없습니다.", "Result unavailable."));
      } catch {
        setError(t("응답이 끊겼습니다. 다시 생성하기 전에 사용량을 확인하세요.", "Connection lost. Check usage before generating again."));
      } finally {
        form.reset();
        setPending(false);
      }
    }}>
      <p className="help">{t("테스트 1회에 구독 한도 또는 추가 크레딧이 사용됩니다.", "Each test consumes plan usage or extra credits.")}</p>
      <label>{t("프로젝트 키", "Project key")}<input type="password" ref={key} required autoComplete="off" disabled={pending} /></label>
      <label>{t("프롬프트", "Prompt")}<input name="prompt" required maxLength={4000} disabled={pending} /></label>
      <button className="primary" disabled={pending}>{pending ? t("생성 중…", "Generating…") : t("이미지 1장 생성", "Generate one image")}</button>
      {error && <p role="alert">{error}</p>}
      {result && <a href={result} target="_blank" rel="noreferrer">{t("생성 이미지 열기 · 임시 링크", "Open generated image · temporary link")}</a>}
    </form>
  </details>;
}
