import "server-only";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { transaction } from "@connector/api/console-store";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins/magic-link";
import { nextCookies } from "better-auth/next-js";
import { createTransport } from "nodemailer";
import type { Pool, PoolClient } from "pg";
import { adminOrigin } from "./origin";
import { words, type Locale } from "./locale";

const basePath = () => process.env.CONNECTOR_CONSOLE_BASE_PATH ?? "";
export const consoleHref = (path: string) => new URL(`${basePath()}${path}`, adminOrigin()).href;
export const signupEnabled = () => process.env.ADMIN_AUTH_MODE === "invite" && process.env.ADMIN_ALLOW_SIGNUP === "true";
export const minimumPasswordLength = 12;
export const maximumPasswordLength = 128;
export function emailAddress(value: unknown) {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[a-z0-9_+'-]+(?:\.[a-z0-9_+'-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(email) ? email : undefined;
}

type MailPurpose = "signup" | "login" | "invitation";
const dailyMailLimit: Record<MailPurpose, number> = { signup: 30, login: 50, invitation: 20 };
class MailLimitReached extends Error {}

async function reserveMail(db: Pool | PoolClient, purpose: MailPurpose) {
  const reserved = await db.query(`INSERT INTO console_mail_daily (day,purpose,sends)
    VALUES ((now() AT TIME ZONE 'UTC')::date,$1,1)
    ON CONFLICT (day,purpose) DO UPDATE SET sends=console_mail_daily.sends+1
    WHERE console_mail_daily.sends<$2 RETURNING sends`, [purpose, dailyMailLimit[purpose]]);
  if (!reserved.rowCount) throw new MailLimitReached();
}

async function sendConsoleMail(to: string, subject: string, text: string) {
  const from = process.env.ADMIN_MAIL_FROM;
  if (!from) throw new Error("Console mail sender is not configured");
  if (process.env.ADMIN_MAIL_SMTP_URL) {
    await createTransport(process.env.ADMIN_MAIL_SMTP_URL).sendMail({ from, to, subject, text });
    return;
  }
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST", signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${process.env.ADMIN_RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to, subject, text }),
  });
  if (!response.ok) throw new Error(`Console mail delivery failed (${response.status})`);
}

export async function sendInvitationMail(pool: Pool, to: string, subject: string, text: string) {
  await reserveMail(pool, "invitation");
  await sendConsoleMail(to, subject, text);
}

const eligible = `(EXISTS (SELECT 1 FROM console_workspace_invitations WHERE email=$1 AND expires_at > now())
  OR EXISTS (SELECT 1 FROM console_workspace_members m JOIN console_users u ON u.id=m.user_id WHERE u.email=$1))`;

async function reserveLoginMail(pool: Pool, email: string, signup: boolean) {
  try {
    return await transaction(pool, async client => {
      const result = await client.query(`INSERT INTO console_login_requests (email,sent_at,signup_until)
        SELECT $1,now(),CASE WHEN $2 AND NOT ${eligible} THEN now() + interval '10 minutes' END
        WHERE $2 OR ${eligible}
        ON CONFLICT (email) DO UPDATE SET sent_at=EXCLUDED.sent_at,signup_until=EXCLUDED.signup_until
        WHERE console_login_requests.sent_at <= now() - interval '1 minute' RETURNING email`, [email, signup]);
      if (!result.rowCount) return false;
      await reserveMail(client, signup ? "signup" : "login");
      return true;
    });
  } catch (error) {
    if (error instanceof MailLimitReached) return false;
    throw error;
  }
}

async function provisionSignupWorkspace(pool: Pool, userId: string) {
  // Consuming the signup request and creating the membership are one atomic operation.
  await pool.query(`WITH signup AS (
    UPDATE console_login_requests r SET signup_until=NULL FROM console_users u
    WHERE u.id=$1 AND u."emailVerified" AND r.email=u.email AND r.signup_until>now()
    RETURNING r.email
  ), workspace AS (
    INSERT INTO workspaces (id,monthly_budget_microusd)
    SELECT $2,0 FROM signup
    WHERE NOT EXISTS (SELECT 1 FROM console_workspace_members WHERE user_id=$1)
      AND NOT EXISTS (SELECT 1 FROM console_workspace_invitations i WHERE i.email=signup.email AND i.expires_at>now())
    RETURNING id
  )
  INSERT INTO console_workspace_members (workspace_id,user_id,role)
  SELECT id,$1,'owner' FROM workspace`, [userId, randomUUID()]);
}

function createAuth(database: Pool) {
  return betterAuth({
    database,
    baseURL: adminOrigin().origin,
    basePath: `${basePath()}/api/auth`,
    secret: process.env.ADMIN_AUTH_SECRET,
    user: { modelName: "console_users" },
    account: { modelName: "console_accounts" },
    session: { modelName: "console_sessions", expiresIn: 8 * 3600 },
    verification: { modelName: "console_verifications",
      storeIdentifier: { default: "plain", overrides: { "reset-password:": "hashed" } } },
    emailAndPassword: {
      enabled: true, disableSignUp: true, requireEmailVerification: true,
      minPasswordLength: minimumPasswordLength, maxPasswordLength: maximumPasswordLength,
      resetPasswordTokenExpiresIn: 600, revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, token, url }) {
        const callback = new URL(url).searchParams.get("callbackURL");
        const locale = callback?.endsWith("/en/reset-password") ? "en" : "ko";
        const t = words(locale);
        const landing = new URL(consoleHref(`/${locale}/reset-password`));
        landing.hash = token;
        await sendConsoleMail(user.email, t("OpenConnector 비밀번호 재설정", "Reset your OpenConnector password"),
          `${t("10분 안에 링크를 열어 비밀번호를 재설정하세요.", "Open this link within 10 minutes to reset your password.")}\n\n${landing.href}`);
      },
    },
    logger: { disabled: true },
    // Only the confirmation route calls this endpoint. Tokens have 256 bits of entropy
    // and are single-use; a proxy's missing IP must not create a shared login lockout.
    rateLimit: { customRules: { "/magic-link/verify": false } },
    databaseHooks: {
      user: { create: { async before(user) {
        const { rows: [result] } = await database.query<{ allowed: boolean }>(`SELECT (${eligible}
          OR ($2 AND EXISTS (SELECT 1 FROM console_login_requests WHERE email=$1 AND signup_until>now()))) AS allowed`,
        [user.email, signupEnabled()]);
        return result.allowed;
      } } },
      session: { create: { async before(session) {
        if (signupEnabled()) await provisionSignupWorkspace(database, session.userId);
      } } },
    },
    plugins: [
      magicLink({ storeToken: "hashed", generateToken: () => randomBytes(32).toString("base64url"), async sendMagicLink({ email, url, metadata }) {
        const t = words(metadata?.locale === "en" ? "en" : "ko");
        // The mail link opens a confirmation page before Better Auth consumes it.
        const landing = new URL(consoleHref(`/${metadata?.locale === "en" ? "en" : "ko"}/verify`));
        landing.hash = new URL(url).searchParams.get("token") ?? "";
        await sendConsoleMail(email, "OpenConnector",
          `${t("이메일을 확인하려면 링크를 여세요.", "Open this link to verify your email.")}\n\n${landing.href}`);
      } }),
      nextCookies(),
    ],
  });
}

let auth: ReturnType<typeof createAuth> | undefined;
export function consoleAuth(pool: Pool) { return auth ??= createAuth(pool); }

export async function sendLoginLink(pool: Pool, locale: Locale, email: string, signup = false) {
  if (signup && !signupEnabled()) return;
  if (await reserveLoginMail(pool, email, signup)) {
    await consoleAuth(pool).api.signInMagicLink({
      headers: new Headers({ origin: adminOrigin().origin }),
      body: { email, callbackURL: consoleHref(`/${locale}`), metadata: { locale } },
    });
  }
}

export async function sendResetLink(pool: Pool, locale: Locale, email: string) {
  if (await reserveLoginMail(pool, email, false)) {
    await consoleAuth(pool).api.requestPasswordReset({
      headers: new Headers({ origin: adminOrigin().origin }),
      body: { email, redirectTo: consoleHref(`/${locale}/reset-password`) },
    });
  }
}

export async function reservePasswordAttempt(pool: Pool, email: string) {
  // Use a bounded set of buckets even for requests targeting non-existent addresses.
  const bucket = createHash("sha256").update(email).digest().readUInt16BE(0);
  const result = await pool.query(`INSERT INTO console_password_attempts (bucket,started_at,attempts)
    VALUES ($1,now(),1)
    ON CONFLICT (bucket) DO UPDATE SET
      started_at=CASE WHEN console_password_attempts.started_at<=now()-interval '1 minute' THEN now() ELSE console_password_attempts.started_at END,
      attempts=CASE WHEN console_password_attempts.started_at<=now()-interval '1 minute' THEN 1 ELSE console_password_attempts.attempts+1 END
    WHERE console_password_attempts.started_at<=now()-interval '1 minute' OR console_password_attempts.attempts<8
    RETURNING attempts`, [bucket]);
  return Boolean(result.rowCount);
}
