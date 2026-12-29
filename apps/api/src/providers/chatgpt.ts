import { ConnectionUnavailable } from "../byok.js";
import type { chatgptAccess } from "../chatgpt-connections.js";
import type { ProviderAdapter } from "./contracts.js";
import type { ResponsesParameters } from "./openai-schemas.js";
import { compatibleClient, readResponseUsage, upstreamFailure } from "./openai.js";
import { generateChatgptImage } from "./chatgpt-images.js";

const supported = new Set(["model", "input", "instructions", "stream", "store", "tools", "tool_choice", "parallel_tool_calls", "include"]);
function input(body: ResponsesParameters) {
  if (!body.stream || Object.entries(body).some(([key, value]) => !supported.has(key) && value != null)) return;
  const items = typeof body.input === "string" ? [{ type: "message" as const, role: "user" as const, content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  if (!items.length || !items.every((item) => {
    if ("status" in item && item.status === "in_progress") return false;
    if ("type" in item && (item.type === "function_call" || item.type === "function_call_output")) return true;
    if ("type" in item && item.type === "reasoning") return typeof item.encrypted_content === "string" && !!item.encrypted_content;
    return ("type" in item ? item.type == null || item.type === "message" : true) &&
      "role" in item && item.role !== "system";
  })) return;
  return {
    model: body.model, input: items, instructions: body.instructions ?? undefined, stream: true as const, store: false,
    ...(body.tools?.length ? { tools: body.tools } : {}),
    ...(body.tool_choice != null ? { tool_choice: body.tool_choice } : {}),
    ...(body.parallel_tool_calls != null ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
    ...(body.include?.length ? { include: body.include } : {}),
  };
}

export function chatgptProvider(access?: ReturnType<typeof chatgptAccess>, projects?: readonly string[], request?: typeof fetch,
  imageProjects: readonly string[] = []): ProviderAdapter {
  const allowed = (project: string) => projects === undefined || projects.includes(project);
  const imageAllowed = (project: string) => !!access && allowed(project) && imageProjects.includes(project);
  return { subscriptionImage: {
    allowed: imageAllowed,
    async connect(project, connection, model, signal) {
      if (!access || !imageAllowed(project)) throw new ConnectionUnavailable();
      const grant = await access(project, connection, model, signal, "image");
      return (input, fetcher, deadline) => generateChatgptImage(input, grant, request ?? fetcher, deadline);
    },
  }, text: {
    failure: upstreamFailure,
    responses: {
      streaming: true, tools: true, outputLimit: "provider-managed",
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
