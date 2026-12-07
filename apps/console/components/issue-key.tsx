"use client";
import { useActionState, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { issueKey } from "../lib/actions";
import { words, type Locale } from "../lib/locale";

export default function IssueKey({ locale, project }: { locale: Locale; project: string }) {
  const t = words(locale);
  const [state, issue, pending] = useActionState(issueKey.bind(null, locale, project), {});
  const [copied, setCopied] = useState<string>();
  const [hidden, setHidden] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (state.key) dialog.current?.close(); }, [state.key]);
  return <div className="key-action">
    <div className="section-heading"><h2>{t("최근 발급한 키", "Recently issued keys")}</h2>
      <button type="button" className="primary button-link" onClick={() => dialog.current?.showModal()}><Plus size={16} />{t("API 키 발급", "Issue API key")}</button></div>
    <dialog ref={dialog} className="console-dialog" aria-labelledby="issue-key-title">
    <h2 id="issue-key-title">{t("API 키 발급", "Issue API key")}</h2>
    <form action={issue} className="key-dialog-form">
      <label>{t("키 이름 (선택)", "Key name (optional)")}
        <input name="name" maxLength={80} autoComplete="off" placeholder={t("예: 개발 앱", "e.g. Development app")} />
      </label>
      {state.error && <p className="alert" role="alert">{t("키를 발급하지 못했습니다.", "The key could not be issued.")}</p>}
      <div className="buttons dialog-actions"><button type="button" disabled={pending} onClick={() => dialog.current?.close()}>{t("취소", "Cancel")}</button>
      <button className="primary button-link" disabled={pending}>{pending ? t("발급 중…", "Issuing…") : t("발급", "Issue")}</button></div>
    </form>
    </dialog>
    {state.key && state.key !== hidden && <section className="panel once" aria-label={t("새 API 키", "New API key")}>
      <p role="status">{t("키 원문은 이 화면에서만 확인할 수 있습니다.", "This is the only time the full key is shown.")}</p>
      <label>{t("새 API 키", "New API key")}<input className="mono" readOnly value={state.key} onFocus={(event) => event.currentTarget.select()} /></label>
      <div className="buttons"><button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(state.key!); setCopied(state.key); } catch { setCopied(undefined); }
      }}>{copied === state.key ? t("복사됨", "Copied") : t("복사", "Copy")}</button>
      <button type="button" onClick={() => setHidden(state.key)}>{t("숨기기", "Hide")}</button></div>
    </section>}
  </div>;
}
