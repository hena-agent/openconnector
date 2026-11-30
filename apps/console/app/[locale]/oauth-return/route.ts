import { isLocale, url } from "../../../lib/locale";
import { validId } from "../../../lib/server";

export async function GET(request: Request, { params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const query = new URL(request.url).searchParams;
  const project = query.get("project"), connection = query.get("connection");
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "content-type": "text/html; charset=utf-8" };
  if (!isLocale(locale) || !project || !validId(project)) return new Response(null, { status: 400, headers });
  // Serve a same-site document before returning to the Strict-cookie console.
  const outcome = connection && validId(connection) ? `notice=chatgpt-connected&connection=${connection}`
    : `error=${query.get("error") === "chatgpt-denied" ? "chatgpt-denied" : "chatgpt-failed"}`;
  const target = `${url(locale, "providers", project)}?type=chat&provider=openai&auth=chatgpt&${outcome}`.replaceAll("&", "&amp;");
  const label = locale === "ko" ? "OpenAI 설정으로 돌아가기" : "Return to OpenAI settings";
  return new Response(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><title>${label}</title><meta http-equiv="refresh" content="0;url=${target}"><body><a href="${target}">${label}</a></body></html>`, { headers });
}
