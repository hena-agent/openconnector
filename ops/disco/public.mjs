import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const publicDir = new URL("../../public/", import.meta.url);
const pages = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/docs", ["docs.html", "text/html; charset=utf-8"]],
  ["/docs/sdks", ["sdks.html", "text/html; charset=utf-8"]],
  ["/docs/ai-sdk", ["ai-sdk.html", "text/html; charset=utf-8"]],
  ["/docs/api", ["api.html", "text/html; charset=utf-8"]],
  ["/en", ["index.en.html", "text/html; charset=utf-8"]],
  ["/en/docs", ["docs.en.html", "text/html; charset=utf-8"]],
  ["/en/docs/sdks", ["sdks.en.html", "text/html; charset=utf-8"]],
  ["/en/docs/ai-sdk", ["ai-sdk.en.html", "text/html; charset=utf-8"]],
  ["/en/docs/api", ["api.en.html", "text/html; charset=utf-8"]],
  ["/site.css", ["site.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["../apps/console/app/icon.svg", "image/svg+xml"]],
]);

export async function servePublic(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const target = req.url ?? "/";
  const pathname = target.split("?", 1)[0];
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    res.writeHead(302, { location: `/console${target.slice("/admin".length)}`, "cache-control": "no-store" }).end();
    return true;
  }
  const page = pages.get(pathname.replace(/\/$/, "") || "/");
  if (!page) return false;
  try {
    const body = await readFile(fileURLToPath(new URL(page[0], publicDir)));
    res.writeHead(200, {
      "content-type": page[1],
      "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch {
    res.writeHead(500, { "cache-control": "no-store" }).end();
  }
  return true;
}
