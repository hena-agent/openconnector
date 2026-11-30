import { isAbsolute } from "node:path";
import { identityTokenFromFile } from "@anthropic-ai/sdk/lib/credentials/identity-token";
import { oidcFederationProvider } from "@anthropic-ai/sdk/lib/credentials/oidc-federation";
import { TokenCache } from "@anthropic-ai/sdk/lib/credentials/token-cache";
import { ConnectionUnavailable } from "../byok.js";
import { workloadProfileName } from "./catalog.js";

export const claudeOrigin = "https://api.anthropic.com";
export type ResolveWorkload = (profile: string, project: string, signal: AbortSignal) => Promise<string>;

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokenFetch = 10_000;

export function anthropicWorkloads(config?: string, request: typeof fetch = fetch): ResolveWorkload {
  const clients = new Map<string, { project: string; tokens: TokenCache }>();
  if (config?.trim()) {
    try {
      const profiles: unknown = JSON.parse(config);
      if (!profiles || typeof profiles !== "object" || Array.isArray(profiles)) throw new Error();
      for (const [name, raw] of Object.entries(profiles)) {
        const { project, rule, organization, serviceAccount, workspace, tokenFile } = raw;
        if (!workloadProfileName.test(name) ||
          typeof project !== "string" || !uuid.test(project) ||
          typeof rule !== "string" || !/^fdrl_[A-Za-z0-9]+$/.test(rule) ||
          typeof organization !== "string" || !uuid.test(organization) ||
          typeof serviceAccount !== "string" || !/^svac_[A-Za-z0-9]+$/.test(serviceAccount) ||
          typeof workspace !== "string" || !/^wrkspc_[A-Za-z0-9]+$/.test(workspace) ||
          typeof tokenFile !== "string" || !isAbsolute(tokenFile)) throw new Error();
        const exchange = oidcFederationProvider({
          identityTokenProvider: identityTokenFromFile(tokenFile), federationRuleId: rule, organizationId: organization,
          serviceAccountId: serviceAccount, workspaceId: workspace, baseURL: claudeOrigin,
          fetch: (url, init) => request(url, { ...init, redirect: "error", signal: AbortSignal.timeout(tokenFetch) }),
        });
        clients.set(name, { project, tokens: new TokenCache(async () => {
          const result = await exchange();
          if (result.expiresAt === null || !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now() / 1000) {
            throw new ConnectionUnavailable();
          }
          return result;
        }) });
      }
    } catch {
      throw new Error("Invalid CONNECTOR_ANTHROPIC_WORKLOADS configuration");
    }
  }
  return async (profile, project, signal) => {
    const client = clients.get(profile);
    if (!client || client.project !== project || signal.aborted) throw new ConnectionUnavailable();
    try {
      const token = await client.tokens.getToken();
      if (signal.aborted) throw new Error();
      return token;
    } catch {
      throw new ConnectionUnavailable();
    }
  };
}
