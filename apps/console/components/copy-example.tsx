"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { words, type Locale } from "../lib/locale";

export function CopyExample({ locale, label, text, failureMessage, compact }: {
  locale: Locale; label: string; text: string; failureMessage?: string; compact?: boolean;
}) {
  const t = words(locale);
  const [status, setStatus] = useState<"copied" | "failed">();
  const name = `${label} · ${t("복사", "Copy")}`;
  return <span className="example-copy">
    <button type="button" className={compact ? "icon-button" : undefined} aria-label={name} title={compact ? name : undefined} onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setStatus("copied");
      } catch {
        setStatus("failed");
      }
    }}>{compact ? status === "copied" ? <Check size={15} /> : <Copy size={15} /> : t("복사", "Copy")}</button>
    <span className={compact && status !== "failed" ? "sr-only" : "help"} role="status">
      {status === "copied" ? t("복사했습니다.", "Copied.") :
        status === "failed" ? failureMessage ?? t("복사할 수 없습니다. 아래 텍스트를 직접 복사하세요.", "Could not copy. Select and copy the text below.") : ""}
    </span>
  </span>;
}
