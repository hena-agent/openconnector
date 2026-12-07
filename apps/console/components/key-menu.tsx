"use client";
import { useRef } from "react";
import { Pencil, Unplug } from "lucide-react";
import { update } from "../lib/actions";
import { words, type Locale } from "../lib/locale";
import { RowAction, RowMenu, RowMenuItem } from "./row-menu";

export function KeyMenu({ locale, project, id, name, shortId, revoked }: {
  locale: Locale; project: string; id: string; name: string | null; shortId: string; revoked: boolean;
}) {
  const t = words(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <RowMenu label={`${t("키 관리", "Manage key")}: ${name ? `${name} · ` : ""}${shortId}`}>
      <RowMenuItem afterClose={() => dialog.current?.showModal()}><Pencil />{t("이름 수정", "Edit name")}</RowMenuItem>
      {!revoked && <RowAction destructive action={update.bind(null, locale, project, "revoke-key")} fields={{ key_id: id }}><Unplug />{t("키 폐기", "Revoke key")}</RowAction>}
    </RowMenu>
    <dialog ref={dialog} className="console-dialog" aria-label={t("키 이름 수정", "Edit key name")}>
      <h2>{t("키 이름 수정", "Edit key name")}</h2>
      <form action={update.bind(null, locale, project, "rename-key")} className="key-dialog-form">
        <input type="hidden" name="key_id" value={id} />
        <label>{t("키 이름 (선택)", "Key name (optional)")}<input name="name" defaultValue={name ?? ""} maxLength={80} autoComplete="off" /></label>
        <div className="buttons dialog-actions"><button type="button" onClick={() => dialog.current?.close()}>{t("취소", "Cancel")}</button><button className="primary">{t("저장", "Save")}</button></div>
      </form>
    </dialog>
  </>;
}
