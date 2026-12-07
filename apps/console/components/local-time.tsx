"use client";
import { useEffect, useState } from "react";
import type { Locale } from "../lib/locale";

export function LocalTime({ at, locale }: { at: Date; locale: Locale }) {
  const [text, setText] = useState(() => new Intl.DateTimeFormat(locale === "ko" ? "ko-KR" : "en", {
    dateStyle: "medium", timeStyle: "short", timeZone: "UTC",
  }).format(at));
  useEffect(() => {
    setText(new Intl.DateTimeFormat(locale === "ko" ? "ko-KR" : "en", {
      dateStyle: "medium", timeStyle: "short",
    }).format(at));
  }, [at, locale]);
  return <time dateTime={at.toISOString()}>{text}</time>;
}
