"use server";

import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { consoleAuth, emailAddress, maximumPasswordLength, minimumPasswordLength, reservePasswordAttempt, sendResetLink } from "./auth";
import { isLocale, type Locale } from "./locale";
import { db, inviteMode, requireSession, userSession } from "./server";

function requirePasswordMode(locale: Locale) {
  if (!isLocale(locale) || !inviteMode()) notFound();
}

function newPassword(form: FormData) {
  const value = form.get("newPassword");
  return typeof value === "string" && value.length >= minimumPasswordLength && value.length <= maximumPasswordLength &&
    value === form.get("confirmation") ? value : null;
}

export async function loginWithPassword(locale: Locale, form: FormData) {
  requirePasswordMode(locale);
  const path = `/${locale}/login`;
  const email = emailAddress(form.get("email"));
  const password = form.get("password");
  if (!email || typeof password !== "string" || !password || password.length > maximumPasswordLength) {
    redirect(`${path}?error=password`);
  }
  if (!await reservePasswordAttempt(db(), email)) redirect(`${path}?error=rate`);
  try {
    await consoleAuth(db()).api.signInEmail({ headers: await headers(), body: { email, password } });
  } catch { redirect(`${path}?error=password`); }
  redirect(`/${locale}`);
}

export async function savePassword(locale: Locale, form: FormData) {
  requirePasswordMode(locale);
  await requireSession(locale);
  const session = await userSession();
  if (!session?.user.emailVerified) notFound();
  const path = `/${locale}/account`;
  const password = newPassword(form);
  if (!password) redirect(`${path}?error=password-format`);
  const currentPassword = form.get("currentPassword");
  if (!await reservePasswordAttempt(db(), session.user.email)) redirect(`${path}?error=rate`);
  try {
    const auth = consoleAuth(db());
    const request = await headers();
    if (typeof currentPassword === "string" && currentPassword) {
      await auth.api.changePassword({ headers: request, body: { currentPassword, newPassword: password, revokeOtherSessions: true } });
    } else {
      await auth.api.setPassword({ headers: request, body: { newPassword: password } });
    }
  } catch { redirect(`${path}?error=password-save`); }
  redirect(`${path}?notice=password-saved`);
}

export async function requestPasswordReset(locale: Locale, form: FormData) {
  requirePasswordMode(locale);
  const email = emailAddress(form.get("email"));
  if (!email) redirect(`/${locale}/forgot-password?error=invalid`);
  try { await sendResetLink(db(), locale, email); }
  catch { console.error("Console reset email could not be sent"); }
  redirect(`/${locale}/forgot-password?notice=reset-link`);
}

export async function resetPassword(locale: Locale, _previous: string | null, form: FormData) {
  requirePasswordMode(locale);
  const password = newPassword(form);
  const token = form.get("token");
  if (!password) return "password-format";
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{24,64}$/.test(token)) return "reset-expired";
  try {
    await consoleAuth(db()).api.resetPassword({ headers: await headers(), body: { token, newPassword: password } });
  } catch { return "reset-expired"; }
  redirect(`/${locale}/login?notice=password-saved`);
}
