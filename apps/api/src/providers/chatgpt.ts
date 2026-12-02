import { ConnectionUnavailable } from "../byok.js";
import type { chatgptAccess } from "../chatgpt-connections.js";
import type { ProviderAdapter } from "./contracts.js";
import type { ResponsesParameters } from "./openai-schemas.js";
import { compatibleClient, readResponseUsage, upstreamFailure } from "./openai.js";

const supported = new Set(["model", "input", "instructions", "stream", "store"]);
function input(body: ResponsesParameters) {
  if (!body.stream || Object.entries(body).some(([key, value]) => !supported.has(key) && value != null)) return;
  const items = typeof body.input === "string" ? [{ type: "message" as const, role: "user" as const, content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  if (!items.length || !items.every((item) => ("type" in item ? item.type == null || item.type === "message" : true) &&
      "role" in item && item.role !== "system" && (!("status" in item) || item.status !== "in_progress"))) return;
  return { model: body.model, input: items, instructions: body.instructions ?? undefined, stream: true as const, store: false };
}

export function chatgptProvider(access?: ReturnType<typeof chatgptAccess>, projects?: readonly string[], request?: typeof fetch): ProviderAdapter {
  const allowed = (project: string) => projects === undefined || projects.includes(project);
  return { text: {
    failure: upstreamFailure,
    responses: {
      streaming: true, tools: false, outputLimit: "provider-managed",
      supports: (body) => Boolean(input(body)),
      projectError: (projectId) => access && allowed(projectId) ? undefined : {
        status: 403, code: "chatgpt_plan_disabled",
        message: "This project has not been enabled for ChatGPT plan usage without a Connector output or dollar cap.",
      },
      async connect(_credential, route, signal) {
        if (!access || !allowed(route.projectId) || route.payer !== "company" || route.authMode !== "chatgpt-oauth") {
          throw new ConnectionUnavailable();
        }
        const grant = await access(route.projectId, route.connectionId, route.providerModel, signal);
        const client = compatibleClient(grant.token, grant.baseUrl, request,
          grant.accountId ? { "chatgpt-account-id": grant.accountId } : undefined);
        return {
          async complete() { throw new Error("ChatGPT OAuth requires streaming"); },
          async stream(body, signal) {
            const payload = input(body);
            if (!payload) throw new Error("Unsupported ChatGPT OAuth request");
            const { data, request_id } = await client.responses.create(payload, { signal }).withResponse();
            return { upstreamId: request_id, events: (async function* () {
              for await (const event of data) {
                const final = event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed";
                yield { data: event, usage: final ? readResponseUsage(event.response.usage) : null,
                  reportedModel: final ? event.response.model : undefined };
              }
            })() };
          },
        };
      },
    },
  } };
}
