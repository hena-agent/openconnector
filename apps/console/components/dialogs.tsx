"use client";

import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { words, type Locale } from "../lib/locale";

type Message = { title: string; description: ReactNode; actionLabel?: string };
type Confirmation = Message & { cancelLabel?: string; destructive?: boolean };
type Request = (
  | { kind: "confirm"; content: Confirmation }
  | { kind: "alert"; content: Message }
) & { resolve: (accepted: boolean) => void };

const Dialogs = createContext<{
  confirm: (message: Confirmation) => Promise<boolean>;
  alert: (message: Message) => Promise<void>;
} | null>(null);

export function DialogProvider({ children, locale }: { children: ReactNode; locale: Locale }) {
  const t = words(locale);
  const [active, setActive] = useState<Request>();
  const queue = useRef<Request[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const firstButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  const enqueue = useCallback((request: Request) => {
    const first = queue.current.length === 0;
    queue.current.push(request);
    if (first) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setActive(request);
    }
  }, []);

  function finish(accepted: boolean) {
    if (!active || queue.current[0] !== active) return;
    queue.current.shift();
    setActive(queue.current[0]);
    if (!queue.current.length) {
      dialog.current?.close();
      if (returnFocus.current?.isConnected) returnFocus.current.focus({ preventScroll: true });
      returnFocus.current = null;
    }
    active.resolve(accepted);
  }

  useLayoutEffect(() => {
    if (!active || !dialog.current) return;
    if (!dialog.current.open) dialog.current.showModal();
    firstButton.current?.focus({ preventScroll: true });
  }, [active]);

  useEffect(() => () => {
    for (const request of queue.current.splice(0)) request.resolve(false);
  }, []);

  const confirm = useCallback((content: Confirmation) =>
    new Promise<boolean>((resolve) => enqueue({ kind: "confirm", content, resolve })), [enqueue]);
  const alert = useCallback((content: Message) =>
    new Promise<void>((resolve) => enqueue({ kind: "alert", content, resolve: () => resolve() })), [enqueue]);

  return <Dialogs.Provider value={{ confirm, alert }}>
    {children}
    <dialog ref={dialog} className="console-dialog" role={active?.kind === "confirm" ? "alertdialog" : undefined}
      aria-labelledby={titleId} aria-describedby={descriptionId} onCancel={(event) => {
        event.preventDefault();
        finish(false);
      }}>
      {active && <>
        <h2 id={titleId}>{active.content.title}</h2>
        <div id={descriptionId} className="dialog-description">{active.content.description}</div>
        <div className="buttons dialog-actions">
          {active.kind === "confirm" ? <>
            <button ref={firstButton} type="button" onClick={() => finish(false)}>
              {active.content.cancelLabel ?? t("취소", "Cancel")}
            </button>
            <button type="button" className={active.content.destructive ? "danger dialog-destructive" : "primary"} onClick={() => finish(true)}>
              {active.content.actionLabel ?? t("확인", "Confirm")}
            </button>
          </> : <button ref={firstButton} type="button" className="primary" onClick={() => finish(true)}>
            {active.content.actionLabel ?? t("닫기", "Close")}
          </button>}
        </div>
      </>}
    </dialog>
  </Dialogs.Provider>;
}

export function useDialogs() {
  const dialogs = useContext(Dialogs);
  if (!dialogs) throw new Error("useDialogs requires DialogProvider");
  return dialogs;
}
