import type { NextConfig } from "next";
export default {
  devIndicators: false, poweredByHeader: false, serverExternalPackages: ["pg"],
  logging: { incomingRequests: { ignore: [/^\/auth\/callback(?:\?|$)/] } },
} satisfies NextConfig;
