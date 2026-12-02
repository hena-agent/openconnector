"use client";

import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { changeWorkspaceModel, update } from "../lib/actions";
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

export function DeleteModel({ locale, scope, id, provider, model, isDefault }: {
  locale: Locale; scope: { project: string } | { workspace: string }; id: string; provider: string; model: string; isDefault: boolean;
}) {
  const t = words(locale);
  const form = useRef<HTMLFormElement>(null);
  const { confirm } = useDialogs();
  const workspaceModel = "workspace" in scope;
  async function confirmDeletion() {
    const accepted = await confirm({
      title: t("모델을 삭제할까요?", "Delete this model?"),
      description: <>
        <p><code>{model}</code></p>
        <p>{workspaceModel
          ? t("이 모델을 상속받는 모든 프로젝트에서 제거됩니다. 기존 프로젝트 전용 설정은 유지됩니다.",
            "This removes the model from every project that inherits it. Project-specific models stay in place.")
          : t("이 프로젝트 전용 모델을 제거합니다. 워크스페이스에 같은 모델이 있으면 그 설정을 사용합니다.",
            "This removes the project-specific model. A matching workspace model can become available afterward.")}</p>
        {isDefault && <p>{workspaceModel
          ? t("이 기능의 워크스페이스 기본 모델이 해제됩니다.", "This clears the workspace default for this capability.")
          : t("프로젝트 기본 모델이 해제되고, 있으면 워크스페이스 기본값을 사용합니다.",
            "This clears the project default. The workspace default applies if configured.")}</p>}
      </>,
      actionLabel: t("모델 삭제", "Delete model"),
      destructive: true,
    });
    if (accepted) form.current?.requestSubmit();
  }
  const action = "project" in scope ? update.bind(null, locale, scope.project, "delete-model")
    : changeWorkspaceModel.bind(null, locale, scope.workspace, "delete");
  return <form ref={form} action={action}>
    <input type="hidden" name="model_id" value={id} />
    <input type="hidden" name="provider" value={provider} />
    <input type="hidden" name="is_default" value={isDefault ? "yes" : "no"} />
    <DeleteButton locale={locale} model={model} onClick={confirmDeletion} />
  </form>;
}
