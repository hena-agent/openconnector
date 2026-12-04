import { NextResponse, type NextRequest } from "next/server";
import { adminOrigin, localCallbackHost, localOAuthPreview } from "./lib/origin";

export function proxy(request: NextRequest) {
  const origin = adminOrigin();
  const path = request.nextUrl.pathname;
  if (request.method === "GET" && path === "/auth/callback" && localOAuthPreview() &&
      request.headers.get("host") === localCallbackHost()) return NextResponse.next();
  if (request.headers.get("host") !== origin.host ||
      (request.method === "POST" && request.headers.get("origin") !== origin.origin)) {
    return new NextResponse(null, { status: 403, headers: { "cache-control": "no-store" } });
  }
  if ((request.method === "GET" || request.method === "HEAD") && path === "/icon.svg") return NextResponse.next();
  const confirmation = process.env.ADMIN_AUTH_MODE === "invite" && path === "/api/auth/confirm";
  if (!confirmation && !/^\/(?:ko|en)(?:\/|$)/.test(path)) {
    const locale = /^en\b/i.test(request.headers.get("accept-language") ?? "") ? "en" : "ko";
    const url = new URL(origin);
    url.pathname = `${request.nextUrl.basePath}/${locale}${path === "/" ? "" : path}`;
    url.search = request.nextUrl.search;
    return NextResponse.redirect(url);
  }
  const nonce = btoa(crypto.randomUUID());
  const development = process.env.NODE_ENV !== "production";
  const policy = [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'",
    "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
  ].join("; ");
  const headers = new Headers(request.headers);
  headers.set("content-security-policy", policy);
  headers.set("x-nonce", nonce);
  headers.set("x-console-path", path);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("content-security-policy", policy);
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "same-origin");
  response.headers.set("cross-origin-opener-policy", "same-origin");
  response.headers.set("cross-origin-resource-policy", "same-origin");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  return response;
}

export const config = { matcher: ["/((?!_next/).*)"] };
