const port = () => process.env.ADMIN_PORT || "3040";

export const localAdminOrigin = () => `http://connector.localhost:${port()}`;
export const localCallbackHost = () => `127.0.0.1:${port()}`;
export const localOAuthPreview = () => process.env.ADMIN_AUTH_MODE !== "invite" && !process.env.ADMIN_ORIGIN && process.env.ADMIN_BIND !== "0.0.0.0";

export function adminOrigin() {
  const configured = process.env.ADMIN_ORIGIN;
  if (!configured) return new URL(localAdminOrigin());
  const origin = new URL(configured);
  const localHttp = process.env.ADMIN_AUTH_MODE === "invite" && process.env.NODE_ENV !== "production" &&
    origin.protocol === "http:" && ["localhost", "127.0.0.1", "connector.localhost"].includes(origin.hostname);
  if ((!localHttp && origin.protocol !== "https:") || origin.username || origin.password ||
      origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("ADMIN_ORIGIN must be an HTTPS origin");
  }
  return origin;
}
