import { callbackHost, consoleHost, finishChatgpt } from "../../../lib/chatgpt";

export async function GET(request: Request) {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'" };
  if (request.headers.get("host") !== callbackHost()) return new Response(null, { status: 403, headers });
  const result = await finishChatgpt(new URL(request.url).searchParams);
  if (!result) return new Response("This sign-in attempt is invalid or has expired. Start again in the Connector console.", { status: 400, headers });
  const relay = new URL(`http://${consoleHost()}/${result.locale}/oauth-return`);
  relay.searchParams.set("project", result.project);
  if (result.connection) relay.searchParams.set("connection", result.connection);
  else relay.searchParams.set("error", result.error ?? "chatgpt-failed");
  return new Response(null, { status: 303, headers: { ...headers, location: relay.href } });
}
