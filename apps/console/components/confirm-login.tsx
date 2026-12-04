"use client";

import { useEffect, useState } from "react";
import { words, type Locale } from "../lib/locale";

export function ConfirmLogin({ locale, endpoint }: { locale: Locale; endpoint: string }) {
  const [token, setToken] = useState("");
  const t = words(locale);
  useEffect(() => {
    if (!window.location.hash) return;
    setToken(window.location.hash.slice(1));
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }, []);
  return <main className="login" id="main"><section className="panel login-panel">
    <h1>{t("로그인 확인", "Confirm sign-in")}</h1>
    <form action={endpoint} method="post" className="form">
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="locale" value={locale} />
      <button className="primary" disabled={!/^[a-zA-Z0-9_-]{43}$/.test(token)}>{t("로그인 계속", "Continue signing in")}</button>
    </form>
  </section></main>;
}
