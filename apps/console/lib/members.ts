import "server-only";
import { db } from "./server";

export async function pendingInvitations(email: string) {
  return (await db().query<{ workspace_id: string; role: string }>(`SELECT workspace_id,role
    FROM console_workspace_invitations WHERE email=$1 AND expires_at > now() ORDER BY workspace_id`, [email])).rows;
}

export async function workspaceTeam(workspace: string) {
  const [members, invitations] = await Promise.all([
    db().query<{ id: string; email: string; role: string }>(`SELECT u.id,u.email,m.role FROM console_workspace_members m
      JOIN console_users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY u.email`, [workspace]),
    db().query<{ email: string; role: string; expires_at: Date }>(`SELECT email,role,expires_at FROM console_workspace_invitations
      WHERE workspace_id=$1 AND expires_at > now() ORDER BY email`, [workspace]),
  ]);
  return { members: members.rows, invitations: invitations.rows };
}
