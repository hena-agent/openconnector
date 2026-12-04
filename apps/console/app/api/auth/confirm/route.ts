import { adminOrigin } from "../../../../lib/origin";
import { consoleAuth, consoleHref } from "../../../../lib/auth";
import { isLocale } from "../../../../lib/locale";
import { db, inviteMode } from "../../../../lib/server";

export async function POST(request: Request) {
  if (!inviteMode()) return new Response(null, { status: 404 });
  if (request.headers.get("origin") !== adminOrigin().origin) return new Response(null, { status: 403 });
  const form = await request.formData();
  const token = form.get("token");
  const locale = form.get("locale");
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(token) ||
      typeof locale !== "string" || !isLocale(locale)) return new Response(null, { status: 400 });
  const verify = new URL(consoleHref("/api/auth/magic-link/verify"));
  verify.searchParams.set("token", token);
  verify.searchParams.set("callbackURL", consoleHref(`/${locale}`));
  verify.searchParams.set("errorCallbackURL", consoleHref(`/${locale}/login`));
  const authHeaders = new Headers(request.headers);
  authHeaders.delete("content-length");
  authHeaders.delete("content-type");
  const result = await consoleAuth(db()).handler(new Request(verify, { headers: authHeaders }));
  const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
  headers.set("location", result.headers.get("location") ?? consoleHref(`/${locale}/login?error=link`));
  for (const cookie of result.headers.getSetCookie()) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}
