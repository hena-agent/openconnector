import "server-only";
import { randomBytes } from "node:crypto";
import { betterAuth } from "better-auth";
import { magicLink } from "better-auth/plugins/magic-link";
import { nextCookies } from "better-auth/next-js";
import { createTransport } from "nodemailer";
import type { Pool } from "pg";
import { adminOrigin } from "./origin";
import { words, type Locale } from "./locale";

const basePath = () => process.env.CONNECTOR_CONSOLE_BASE_PATH ?? "";
export const consoleHref = (path: string) => new URL(`${basePath()}${path}`, adminOrigin()).href;
export function emailAddress(value: unknown) {
  if (typeof value !== "string") return undefined;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[a-z0-9_+'-]+(?:\.[a-z0-9_+'-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(email) ? email : undefined;
}

export async function sendConsoleMail(to: string, subject: string, text: string) {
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

const eligible = `(EXISTS (SELECT 1 FROM console_workspace_invitations WHERE email=$1 AND expires_at > now())
  OR EXISTS (SELECT 1 FROM console_workspace_members m JOIN console_users u ON u.id=m.user_id WHERE u.email=$1))`;

async function reserveLoginMail(pool: Pool, email: string) {
  const result = await pool.query(`INSERT INTO console_login_requests (email,sent_at)
    SELECT $1,now() WHERE ${eligible}
    ON CONFLICT (email) DO UPDATE SET sent_at=EXCLUDED.sent_at
    WHERE console_login_requests.sent_at <= now() - interval '1 minute' RETURNING email`, [email]);
  return Boolean(result.rowCount);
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
    verification: { modelName: "console_verifications" },
    logger: { disabled: true },
    databaseHooks: { user: { create: { async before(user) {
      return (await database.query<{ allowed: boolean }>(`SELECT ${eligible} AS allowed`, [user.email])).rows[0].allowed;
    } } } },
    plugins: [
      magicLink({ storeToken: "hashed", generateToken: () => randomBytes(32).toString("base64url"), async sendMagicLink({ email, url, metadata }) {
        const t = words(metadata?.locale === "en" ? "en" : "ko");
        // The mail link opens a confirmation page before Better Auth consumes it.
        const landing = new URL(consoleHref(`/${metadata?.locale === "en" ? "en" : "ko"}/verify`));
        landing.hash = new URL(url).searchParams.get("token") ?? "";
        await sendConsoleMail(email, "OpenConnector", `${t("로그인을 계속하려면 링크를 여세요.", "Open this link to continue signing in.")}\n\n${landing.href}`);
      } }),
      nextCookies(),
    ],
  });
}

let auth: ReturnType<typeof createAuth> | undefined;
export function consoleAuth(pool: Pool) { return auth ??= createAuth(pool); }

export async function sendLoginLink(pool: Pool, locale: Locale, email: string) {
  if (await reserveLoginMail(pool, email)) {
    await consoleAuth(pool).api.signInMagicLink({
      headers: new Headers({ origin: adminOrigin().origin }),
      body: { email, callbackURL: consoleHref(`/${locale}`), metadata: { locale } },
    });
  }
}
