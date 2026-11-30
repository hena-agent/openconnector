"use client";

import { useState } from "react";
import { words, type Locale } from "../lib/locale";

export function CopyExample({ locale, label, text, failureMessage }: {
  locale: Locale; label: string; text: string; failureMessage?: string;
}) {
  const t = words(locale);
  const [status, setStatus] = useState<"copied" | "failed">();
  return <div className="example-copy">
    <button type="button" aria-label={`${label} · ${t("복사", "Copy")}`} onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setStatus("copied");
      } catch {
        setStatus("failed");
      }
    }}>{t("복사", "Copy")}</button>
    <span className="help" role="status">
      {status === "copied" ? t("복사했습니다.", "Copied.") :
        status === "failed" ? failureMessage ?? t("복사할 수 없습니다. 아래 텍스트를 직접 복사하세요.", "Could not copy. Select and copy the text below.") : ""}
    </span>
  </div>;
}
