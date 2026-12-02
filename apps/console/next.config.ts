import type { NextConfig } from "next";
export default {
  basePath: process.env.CONNECTOR_CONSOLE_BASE_PATH ?? "",
  devIndicators: false, poweredByHeader: false, serverExternalPackages: ["pg"],
  logging: { incomingRequests: { ignore: [/^\/auth\/callback(?:\?|$)/] } },
} satisfies NextConfig;
