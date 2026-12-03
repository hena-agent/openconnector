"use client";

import { useEffect, useId, useState, useTransition } from "react";
import { beginChatgptDevice, beginWorkspaceChatgptDevice, checkChatgptDevice, type DeviceStart } from "../lib/actions";
import { words, type Locale } from "../lib/locale";

type Challenge = Extract<DeviceStart, { status: "ready" }>;
type Failure = "unavailable" | "failed" | "expired";

const wait = (seconds: number) => Math.max(seconds, 3) * 1000;

export function ChatGPTDeviceLogin({ locale, project, workspace, connection, requirePolicy }: {
  locale: Locale; project?: string; workspace?: string; connection?: string; requirePolicy?: boolean;
}) {
  const t = words(locale);
  const id = useId();
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [stage, setStage] = useState<string>();
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (!challenge) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      startTransition(async () => {
        const result = await checkChatgptDevice(challenge.id);
        if (cancelled) return;
        if (result.status === "connected") { window.location.assign(result.href); return; }
        if (result.status === "pending") { timer = setTimeout(check, wait(challenge.interval)); return; }
        setChallenge(null);
        setFailure(result.status);
        setStage(result.status === "failed" ? result.detail ?? result.stage : undefined);
      });
    };
    check();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [challenge, startTransition]);

  if (challenge) return <div className="device-login" role="group" aria-label={t("기기 코드 로그인", "Device code sign-in")} aria-busy={pending}>
    <p className="help">{t("브라우저에서 아래 주소를 열고 ChatGPT에 로그인한 뒤 일회용 코드를 입력하세요. 코드는 15분 동안 유효합니다.",
      "Open the address below in a browser, sign in to ChatGPT, and enter the one-time code. The code is valid for 15 minutes.")}</p>
    <p><a href={challenge.verificationUrl} target="_blank" rel="noreferrer">{challenge.verificationUrl} ↗</a></p>
    <p className="device-code" aria-label={t("일회용 코드", "One-time code")}><code>{challenge.userCode}</code></p>
    <p className="help" role="status" aria-live="polite">{t("ChatGPT의 승인을 기다리는 중입니다…", "Waiting for approval in ChatGPT…")}</p>
    <div className="buttons"><button type="button" onClick={() => setChallenge(null)}>{t("취소", "Cancel")}</button></div>
  </div>;

  return <form className="form" onSubmit={(event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setFailure(null);
    setStage(undefined);
    startTransition(async () => {
      const result = workspace
        ? await beginWorkspaceChatgptDevice(locale, workspace, form)
        : await beginChatgptDevice(locale, project!, form);
      if (result.status === "ready") setChallenge(result);
      else {
        setFailure(result.status);
        setStage(result.status === "failed" ? result.stage : undefined);
      }
    });
  }}>
    {failure && <p className="alert" role="alert">{failure === "unavailable"
      ? t("기기 코드 로그인을 시작할 수 없습니다. ChatGPT 계정이나 워크스페이스에서 기기 코드 로그인을 허용했는지 확인하세요. 새 연결은 브라우저로 한 번 연결한 뒤 다시 시도하세요.",
        "Device code sign-in could not start. Check that device code login is allowed for your ChatGPT account or workspace. Connect once with the browser, then try again.")
      : failure === "expired"
        ? t("기기 코드가 만료되었거나 취소되었습니다. 새 코드를 받으세요.", "The device code expired or was canceled. Request a new code.")
        : t("ChatGPT 기기 코드 연결을 완료하지 못했습니다. 잠시 후 다시 시도하세요.", "Could not complete device code sign-in with ChatGPT. Try again in a moment.")}
        {stage ? ` (${stage})` : ""}</p>}
    {connection && <input type="hidden" name="connection_id" value={connection} />}
    {!connection && <>
      <label htmlFor={`${id}-name`}>{t("기기 코드 연결 이름 (선택)", "Device sign-in name (optional)")}
        <input id={`${id}-name`} name="name" autoComplete="off" /></label>
      {requirePolicy && <label className="check"><input type="checkbox" name="accept_policy" value="yes" required />
        {workspace ? t("이 워크스페이스에서 ChatGPT 플랜 한도를 사용합니다.", "Use this ChatGPT plan’s limits for this workspace.")
          : t("이 프로젝트에서 ChatGPT 플랜 한도를 사용합니다.", "Use this ChatGPT plan’s limits for this project.")}</label>}
    </>}
    <button className="primary" disabled={pending} aria-busy={pending}>
      {pending ? t("코드 요청 중…", "Requesting code…") : t("기기 코드 받기", "Get a device code")}</button>
  </form>;
}
