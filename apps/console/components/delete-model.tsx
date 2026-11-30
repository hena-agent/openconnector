"use client";

import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { update } from "../lib/actions";
import { words, type Locale } from "../lib/locale";
import { useDialogs } from "./dialogs";

function DeleteButton({ locale, model, onClick }: { locale: Locale; model: string; onClick: () => void }) {
  const { pending } = useFormStatus();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const t = words(locale);
  return <button type="button" className="danger" onClick={(event) => {
    event.currentTarget.focus({ preventScroll: true });
    onClick();
  }} disabled={!ready || pending}
    aria-label={`${t("모델 삭제", "Delete model")}: ${model}`}>
    {pending ? t("삭제 중…", "Deleting…") : t("삭제", "Delete")}
  </button>;
}

export function DeleteModel({ locale, project, id, provider, model, isDefault }: {
  locale: Locale; project: string; id: string; provider: string; model: string; isDefault: boolean;
}) {
  const t = words(locale);
  const form = useRef<HTMLFormElement>(null);
  const { confirm } = useDialogs();
  async function confirmDeletion() {
    const accepted = await confirm({
      title: t("모델을 삭제할까요?", "Delete this model?"),
      description: <>
        <p><code>{model}</code></p>
        <p>{t("이 모델의 호출 ID는 더 이상 작동하지 않습니다.", "This model’s API IDs will stop working.")}</p>
        {isDefault && <p>{t("이 기능에는 기본 모델이 남지 않습니다.", "This capability will have no default model.")}</p>}
      </>,
      actionLabel: t("모델 삭제", "Delete model"),
      destructive: true,
    });
    if (accepted) form.current?.requestSubmit();
  }
  return <form ref={form} action={update.bind(null, locale, project, "delete-model")}>
    <input type="hidden" name="model_id" value={id} />
    <input type="hidden" name="provider" value={provider} />
    <input type="hidden" name="is_default" value={isDefault ? "yes" : "no"} />
    <DeleteButton locale={locale} model={model} onClick={confirmDeletion} />
  </form>;
}
