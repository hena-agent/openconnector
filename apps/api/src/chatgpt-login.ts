import { createServer } from "node:http";
import { once } from "node:events";
import { authorization, exchangeChatgptCode, type Registration } from "./providers/chatgpt-auth.js";

export async function chatgptLogin(hostId: string, previous?: Registration) {
  const server = createServer();
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  const addr = server.address();
  if (!addr || typeof addr === "string") { server.close(); throw new Error("Loopback listener unavailable"); }
  const origin = `http://127.0.0.1:${addr.port}`;
  const callback = `${origin}/auth/callback`;
  const attempt = authorization(callback, hostId, previous);
  try {
    const grant = await new Promise<{ code: string; clientId: string }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Sign-in expired")), 5 * 60_000);
      let used = false;
      server.on("request", (req, res) => {
        const send = (status: number, message: string) => {
          res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
            "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'", connection: "close" });
          res.end(message);
        };
        if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${addr.port}` || !req.url?.startsWith("/auth/callback?")) {
          return send(404, "Not found.");
        }
        const params = new URL(req.url, origin).searchParams;
        if (used || params.getAll("state").length !== 1 || params.get("state") !== attempt.state) return send(400, "Invalid sign-in state.");
        used = true;
        clearTimeout(timeout);
        const code = params.get("code");
        const clientId = params.get("client_id") ?? previous?.clientId;
        if (params.has("error") || params.getAll("code").length !== 1 || params.getAll("client_id").length > 1 ||
            !code || code.length > 4096 || !clientId) {
          send(400, "Sign-in not completed. Return to the Connector terminal.");
          reject(new Error("Sign-in declined or incomplete"));
          return;
        }
        send(200, "Authorization received. Return to the Connector terminal to check the result.");
        resolve({ code, clientId });
      });
      console.log(`Open this URL in a browser on this machine (expires in 5 minutes):\n${attempt.url.href}`);
    });
    return await exchangeChatgptCode({ ...grant, callback, verifier: attempt.verifier, nonce: attempt.nonce, hostId, previous });
  } finally {
    server.close();
    server.closeIdleConnections();
  }
}
