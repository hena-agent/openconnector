"use client";

import { useActionState, useEffect, useState } from "react";
import Link from "next/link";
import { resetPassword } from "../lib/password-actions";
import { words, type Locale } from "../lib/locale";

export function ResetPassword({ locale, minimum, maximum }: { locale: Locale; minimum: number; maximum: number }) {
  const [token, setToken] = useState("");
  const [error, action, pending] = useActionState(resetPassword.bind(null, locale), null);
  const t = words(locale);
  useEffect(() => {
    if (!window.location.hash) return;
    setToken(window.location.hash.slice(1));
    window.history.replaceState(null, "", window.location.pathname);
  }, []);
  return <main className="login" id="main"><section className="panel login-panel">
    <h1>{t("새 비밀번호 설정", "Set a new password")}</h1>
    {error && <p className="alert" role="alert">{error === "password-format"
      ? t("새 비밀번호는 12자 이상이어야 하며 두 입력이 일치해야 합니다.", "Use at least 12 characters and enter the same password twice.")
      : t("링크가 만료되었거나 사용되었습니다. 새 링크를 요청하세요.", "The link expired or was already used. Request a new link.")}</p>}
    <form action={action} className="form">
      <input type="hidden" name="token" value={token} />
      <label>{t("새 비밀번호", "New password")}<input type="password" name="newPassword" autoComplete="new-password" minLength={minimum} maxLength={maximum} required /></label>
      <label>{t("새 비밀번호 확인", "Confirm new password")}<input type="password" name="confirmation" autoComplete="new-password" minLength={minimum} maxLength={maximum} required /></label>
      <button className="primary" disabled={!token || pending}>{t("비밀번호 저장", "Save password")}</button>
    </form>
    <p><Link href={`/${locale}/forgot-password`}>{t("새 재설정 링크 요청", "Request a new reset link")}</Link></p>
  </section></main>;
}
