import { Integration, Model, Plugin, Provider } from "@opencode/plugin";
import { fetchInventory, gatewayURL, InventoryError, type InventoryItem } from "./inventory.js";

export default Plugin.define({
  id: "openconnector.models",
  async setup(ctx) {
    const providerID = Provider.ID.make("connector");
    const toolModels = new Set(Array.isArray(ctx.options.tools)
      ? ctx.options.tools.filter((value): value is string => typeof value === "string") : []);
    let inventory: InventoryItem[] = [];
    let active: { identity: string; baseURL: string; key: string; connection?: Awaited<ReturnType<typeof ctx.integration.connection.active>> } | undefined;
    let stopped = false;
    let running = false;
    let pending = false;

    await ctx.integration.transform((editor) => {
      editor.update("connector", (integration) => { integration.name = "OpenConnector"; });
      editor.method.update({
        integrationID: "connector",
        method: { type: "key", label: "Project API key", form: [{
          key: "baseURL", type: "string", title: "Gateway URL", required: true,
          placeholder: "http://127.0.0.1:3000/v1",
        }] },
      });
    });
    await ctx.provider.transform((editor) => {
      if (!active) return;
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: "OpenConnector",
          integrationID: Integration.ID.make("connector"),
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: active.baseURL },
        },
        ...(active.connection ? { sourceConnection: active.connection } : {}),
        models: inventory.map((item) => ({
          ...Model.Info.default(providerID, Model.ID.make(item.id)),
          capabilities: { tools: toolModels.has(item.id), input: ["text"], output: ["text"] },
          limit: { context: item.context, output: item.output },
        })),
      });
    });

    async function configured() {
      const connection = await ctx.integration.connection.active("connector");
      if (connection) {
        const credential = await ctx.integration.connection.resolve(connection);
        if (credential?.type !== "key" || typeof credential.metadata?.baseURL !== "string") return undefined;
        return { identity: JSON.stringify(connection), baseURL: gatewayURL(credential.metadata.baseURL), key: credential.key, connection };
      }
      if (!process.env.CONNECTOR_API_KEY || !process.env.CONNECTOR_BASE_URL) return undefined;
      return { identity: "environment", baseURL: gatewayURL(process.env.CONNECTOR_BASE_URL), key: process.env.CONNECTOR_API_KEY };
    }
    function same(a: typeof active, b: typeof active) {
      return a?.identity === b?.identity && a?.baseURL === b?.baseURL && a?.key === b?.key;
    }
    const refresh = async () => {
      pending = true;
      if (running || stopped) return;
      running = true;
      try {
        while (pending && !stopped) {
          pending = false;
          try {
            let next: typeof active;
            try {
              next = await configured();
            } catch (error) {
              if (active || inventory.length) {
                active = undefined;
                inventory = [];
                await ctx.provider.reload();
              }
              throw error;
            }
            if (stopped) break;
            if (!same(active, next)) {
              active = next;
              inventory = [];
              await ctx.provider.reload();
            }
            if (!next) continue;
            const models = await fetchInventory(next.baseURL, next.key);
            if (stopped) break;
            if (!same(next, await configured())) { pending = true; continue; }
            if (JSON.stringify(models) !== JSON.stringify(inventory)) {
              inventory = models;
              await ctx.provider.reload();
            }
          } catch (error) {
            if (stopped) break;
            if (error instanceof InventoryError && (error.status === 401 || error.status === 403) && inventory.length) {
              inventory = [];
              await ctx.provider.reload();
            }
            console.warn("OpenConnector: model discovery failed; check the gateway connection and project key");
          }
        }
      } finally {
        running = false;
      }
    };

    await ctx.session.hook("model.request", async (event) => {
      // Do not use a previous account's inventory or credentials during account switching.
      const current = await configured();
      if (!active || !same(active, current) || !inventory.some((model) => model.id === event.model.id)) {
        void refresh();
        throw new Error("OpenConnector connection changed; wait for model discovery");
      }
      event.baseURL = active.baseURL;
      event.headers.authorization = `Bearer ${active.key}`;
      event.headers["x-opencode-session"] = event.sessionID;
    }, { providerID: "connector" });

    const controller = new AbortController();
    void (async () => {
      try {
        for await (const _event of ctx.event.subscribe({
          types: ["credential.updated", "credential.switched"], signal: controller.signal,
        })) void refresh();
      } catch {
        if (!stopped) console.warn("OpenConnector: credential event subscription ended");
      }
    })();
    await refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => { stopped = true; controller.abort(); clearInterval(timer); };
  },
});
