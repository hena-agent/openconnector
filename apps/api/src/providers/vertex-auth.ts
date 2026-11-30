import { GoogleAuth, Impersonated } from "google-auth-library";
import { ConnectionUnavailable } from "../byok.js";
import { workloadProfileName } from "./catalog.js";

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const googleProject = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const locationName = /^(global|[a-z]+-[a-z]+\d+)$/;
const email = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;
const scope = "https://www.googleapis.com/auth/cloud-platform";

export type VertexWorkload = { baseURL: string; token: string };
export type ResolveVertex = (profile: string, project: string, signal: AbortSignal) => Promise<VertexWorkload>;

function adcTokens() {
  const adc = new GoogleAuth({ scopes: [scope] });
  const accounts = new Map<string, Impersonated>();
  return async (serviceAccount: string) => {
    let account = accounts.get(serviceAccount);
    if (!account) {
      const sourceClient = await adc.getClient();
      account = accounts.get(serviceAccount);
      if (!account) {
        account = new Impersonated({ sourceClient, targetPrincipal: serviceAccount, targetScopes: [scope], lifetime: 900 });
        accounts.set(serviceAccount, account);
      }
    }
    return (await account.getAccessToken()).token;
  };
}

export function vertexWorkloads(config?: string, accessToken = adcTokens()): ResolveVertex {
  const profiles = new Map<string, { project: string; baseURL: string; serviceAccount: string }>();
  if (config?.trim()) {
    try {
      const parsed: unknown = JSON.parse(config);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      for (const [name, raw] of Object.entries(parsed)) {
        const { project, cloudProject, location, serviceAccount } = raw;
        if (!workloadProfileName.test(name) ||
            typeof project !== "string" || !uuid.test(project) ||
            typeof cloudProject !== "string" || !googleProject.test(cloudProject) ||
            typeof location !== "string" || !locationName.test(location) ||
            typeof serviceAccount !== "string" || !email.test(serviceAccount)) throw new Error();
        const host = location === "global" ? "aiplatform.googleapis.com" : `${location}-aiplatform.googleapis.com`;
        profiles.set(name, { project, serviceAccount,
          baseURL: `https://${host}/v1/projects/${cloudProject}/locations/${location}/publishers/google/models` });
      }
    } catch {
      throw new Error("Invalid CONNECTOR_VERTEX_WORKLOADS configuration");
    }
  }
  return async (profile, project, signal) => {
    const selected = profiles.get(profile);
    if (!selected || selected.project !== project || signal.aborted) throw new ConnectionUnavailable();
    try {
      const token = await accessToken(selected.serviceAccount);
      if (!token || !/^[!-~]+$/.test(token) || signal.aborted) throw new Error();
      return { token, baseURL: selected.baseURL };
    } catch {
      throw new ConnectionUnavailable();
    }
  };
}
