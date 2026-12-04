import Link from "next/link";
import { acceptInvitation, cancelInvitation, changeMember, inviteMember } from "../lib/member-actions";
import type { pendingInvitations, workspaceTeam } from "../lib/members";
import { words, type Locale } from "../lib/locale";
import { Flash } from "./console";

export function Invitations({ locale, invitations }: {
  locale: Locale; invitations: Awaited<ReturnType<typeof pendingInvitations>>;
}) {
  const t = words(locale);
  return <section className="panel">
    <h1>{t("워크스페이스 초대", "Workspace invitations")}</h1>
    {invitations.length ? <ul className="rows">{invitations.map(({ workspace_id }) => <li key={workspace_id}>
      <code>{workspace_id.slice(0, 8)}</code>
      <form action={acceptInvitation.bind(null, locale, workspace_id)}>
        <button>{t("초대 수락", "Accept invitation")}</button>
      </form>
    </li>)}</ul> : <p>{t("대기 중인 초대가 없습니다.", "No pending invitations.")}</p>}
    <Link href={`/${locale}/workspaces`}>{t("내 워크스페이스", "My workspaces")}</Link>
  </section>;
}

export function Team({ locale, workspace, team, error, notice }: {
  locale: Locale; workspace: string; team: Awaited<ReturnType<typeof workspaceTeam>>; error?: string; notice?: string;
}) {
  const t = words(locale);
  const roles: Record<string, string> = {
    owner: t("소유자", "Owner"), admin: t("관리자", "Admin"), viewer: t("조회 전용", "Viewer"),
  };
  const roleOptions = <><option value="viewer">{roles.viewer}</option><option value="admin">{roles.admin}</option></>;
  return <>
    <h1>{t("팀원 관리", "Team members")} · <code>{workspace.slice(0, 8)}</code></h1>
    <Flash locale={locale} error={error} notice={notice} />
    <section className="panel">
      <h2>{t("팀원 초대", "Invite a member")}</h2>
      <form action={inviteMember.bind(null, locale, workspace)} className="form">
        <label>{t("이메일", "Email")}<input name="email" type="email" required maxLength={254} /></label>
        <label>{t("역할", "Role")}<select name="role">{roleOptions}</select></label>
        <button className="primary">{t("초대 보내기", "Send invitation")}</button>
      </form>
    </section>
    <section className="panel">
      <h2>{t("팀원", "Members")}</h2>
      <ul className="rows">{team.members.map(member => <li key={member.id}>
        <span>{member.email} · {roles[member.role]}</span>
        {member.role !== "owner" && <form action={changeMember.bind(null, locale, workspace, member.id)} className="inline">
          <select name="role" aria-label={`${t("역할", "Role")} · ${member.email}`} defaultValue={member.role}>
            {roleOptions}<option value="remove">{t("제거", "Remove")}</option>
          </select>
          <button>{t("저장", "Save")}</button>
        </form>}
      </li>)}</ul>
    </section>
    <section className="panel">
      <h2>{t("대기 중인 초대", "Pending invitations")}</h2>
      <ul className="rows">{team.invitations.map(invitation => <li key={invitation.email}>
        <span>{invitation.email} · {roles[invitation.role]}</span>
        {invitation.role !== "owner" && <form action={cancelInvitation.bind(null, locale, workspace, invitation.email)}>
          <button>{t("초대 취소", "Cancel invitation")}</button>
        </form>}
      </li>)}</ul>
    </section>
  </>;
}
