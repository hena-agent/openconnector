"use server";

import { notFound, redirect } from "next/navigation";
import { consoleHref, emailAddress, sendInvitationMail } from "./auth";
import { isLocale, words, type Locale } from "./locale";
import { db, userSession, validId } from "./server";

const teamPath = (locale: Locale, workspace: string) => `/${locale}/workspaces/${workspace}/members`;
const owner = `EXISTS (SELECT 1 FROM console_workspace_members WHERE workspace_id=$1 AND user_id=$2 AND role='owner')`;

async function actor(locale: Locale, workspace: string) {
  if (!isLocale(locale) || !validId(workspace)) notFound();
  const session = await userSession();
  if (!session?.user.emailVerified) notFound();
  return session.user;
}

export async function acceptInvitation(locale: Locale, workspace: string) {
  const user = await actor(locale, workspace);
  await db().query(`WITH accepted AS (
    DELETE FROM console_workspace_invitations WHERE workspace_id=$1 AND email=$2 AND expires_at > now()
    RETURNING workspace_id,role
  ) INSERT INTO console_workspace_members (workspace_id,user_id,role)
    SELECT workspace_id,$3,role FROM accepted ON CONFLICT DO NOTHING`, [workspace, user.email, user.id]);
  redirect(`/${locale}/projects?workspace=${workspace}`);
}

export async function inviteMember(locale: Locale, workspace: string, form: FormData) {
  const user = await actor(locale, workspace);
  const path = teamPath(locale, workspace);
  const email = emailAddress(form.get("email"));
  const role = form.get("role");
  if (!email || (role !== "admin" && role !== "viewer")) redirect(`${path}?error=invalid`);
  const invitation = await db().query(`INSERT INTO console_workspace_invitations (workspace_id,email,role)
    SELECT $1,$3,$4 WHERE ${owner}
      AND NOT EXISTS (SELECT 1 FROM console_workspace_members m JOIN console_users u ON u.id=m.user_id
        WHERE m.workspace_id=$1 AND u.email=$3)
    ON CONFLICT (workspace_id,email) DO UPDATE SET role=EXCLUDED.role,expires_at=EXCLUDED.expires_at
    WHERE console_workspace_invitations.role<>'owner'
      AND console_workspace_invitations.expires_at <= now() + interval '7 days' - interval '1 minute'
    RETURNING email`, [workspace, user.id, email, role]);
  if (!invitation.rowCount) redirect(`${path}?error=invite`);
  const t = words(locale);
  try {
    await sendInvitationMail(db(), email, t("OpenConnector 팀 초대", "OpenConnector team invitation"),
      `${t("초대받은 이메일로 로그인한 다음 초대를 수락하세요.", "Sign in with the invited email, then accept your invitation.")}\n\n${consoleHref(`/${locale}/login`)}`);
  } catch { redirect(`${path}?error=mail`); }
  redirect(`${path}?notice=invited`);
}

export async function cancelInvitation(locale: Locale, workspace: string, email: string) {
  const user = await actor(locale, workspace);
  await db().query(`DELETE FROM console_workspace_invitations WHERE workspace_id=$1 AND email=$3 AND role<>'owner' AND ${owner}`,
    [workspace, user.id, email]);
  redirect(teamPath(locale, workspace));
}

export async function changeMember(locale: Locale, workspace: string, member: string, form: FormData) {
  const user = await actor(locale, workspace);
  const role = form.get("role");
  if (role === "remove") {
    await db().query(`DELETE FROM console_workspace_members WHERE workspace_id=$1 AND user_id=$3 AND role<>'owner' AND ${owner}`,
      [workspace, user.id, member]);
  } else if (role === "admin" || role === "viewer") {
    await db().query(`UPDATE console_workspace_members SET role=$4 WHERE workspace_id=$1 AND user_id=$3 AND role<>'owner' AND ${owner}`,
      [workspace, user.id, member, role]);
  }
  redirect(teamPath(locale, workspace));
}
