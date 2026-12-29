import pg from "pg";
import { configureMedia, grantChatgptRefresh, grantConsoleAuth, issueConsoleRecovery, migrate, provision } from "./bootstrap.js";
import { createBucketIfMissing, s3FromEnv } from "./media/assets.js";
import { usdMicros } from "./money.js";
import { encryptionKey } from "./secrets.js";
import { chatgptHost, chatgptProjects, chatgptRegistration, disconnectChatgpt, saveChatgptConnection } from "./chatgpt-connections.js";
import { chatgptLogin } from "./chatgpt-login.js";

class InvalidConfig extends Error {}

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new InvalidConfig(`${name} is required`);
  return value;
}

function usd(name: string): bigint {
  try {
    return usdMicros(required(name));
  } catch {
    throw new InvalidConfig(`${name} must be a nonnegative USD amount with up to 6 decimal places`);
  }
}

function positiveInt(name: string) {
  const value = required(name);
  const n = Number(value);
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
    throw new InvalidConfig(`${name} must be a positive 32-bit integer`);
  }
  return n;
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function configuredEncryptionKey() {
  const rawKey = required("CONNECTOR_ENCRYPTION_KEY");
  if (!/^[\da-f]{64}$/i.test(rawKey)) throw new InvalidConfig("CONNECTOR_ENCRYPTION_KEY must be 64 hex characters");
  return encryptionKey(rawKey);
}

let pool: pg.Pool | undefined;
let command: string | undefined;
try {
  command = process.argv[2];
  if (!command || !["migrate", "provision", "configure-media", "create-bucket", "chatgpt-connect", "chatgpt-disconnect", "console-recover"].includes(command)) {
    throw new InvalidConfig("Use migrate, provision, configure-media, create-bucket, chatgpt-connect, chatgpt-disconnect, or console-recover");
  }
  if (command === "create-bucket") {
    const config = s3FromEnv(process.env);
    if (!config) throw new InvalidConfig("S3_BUCKET is required");
    try {
      await createBucketIfMissing(config);
      console.log("Media bucket is ready.");
    } finally {
      config.client.destroy();
    }
  } else {
    pool = new pg.Pool({ connectionString: required("DATABASE_URL") });
  }
  if (pool && command === "migrate") {
    await migrate(pool);
    if (process.env.CONNECTOR_RUNTIME_DATABASE_URL) {
      const runtime = new pg.Pool({ connectionString: required("CONNECTOR_RUNTIME_DATABASE_URL"), connectionTimeoutMillis: 5000 });
      try { await grantChatgptRefresh(pool, runtime); } finally { await runtime.end(); }
    }
    if (process.env.ADMIN_AUTH_MODE === "invite") {
      const consolePool = new pg.Pool({ connectionString: required("ADMIN_DATABASE_URL"), connectionTimeoutMillis: 5000 });
      try {
        await grantConsoleAuth(pool, consolePool, process.env.ADMIN_ALLOW_SIGNUP === "true");
      } finally { await consolePool.end(); }
    }
    console.log("Migrations applied.");
  } else if (pool && command === "console-recover") {
    const email = process.argv[3]?.trim().toLowerCase();
    const digest = process.argv[4];
    if (!email || !digest || !/^[A-Za-z0-9_-]{43}$/.test(digest)) throw new InvalidConfig("Use console-recover <email> <reset token digest>");
    if (!await issueConsoleRecovery(pool, email, digest)) throw new InvalidConfig("No verified console member matches the email");
    console.log("Issued a one-time console password reset valid for 10 minutes.");
  } else if (pool && command === "provision") {
    const contextLimit = positiveInt("MODEL_CONTEXT_LIMIT");
    const outputLimit = positiveInt("MODEL_OUTPUT_LIMIT");
    const inputRate = usd("INPUT_USD_PER_MTOK");
    const cachedInputRate = process.env.CACHED_INPUT_USD_PER_MTOK?.trim() ? usd("CACHED_INPUT_USD_PER_MTOK") : null;
    const providerModel = required("OPENAI_MODEL");
    const alias = process.env.MODEL_ALIAS?.trim() || undefined;
    const workspaceId = process.env.WORKSPACE_ID?.trim() || undefined;
    if (outputLimit > contextLimit) throw new InvalidConfig("MODEL_OUTPUT_LIMIT cannot exceed MODEL_CONTEXT_LIMIT");
    if (cachedInputRate !== null && cachedInputRate > inputRate) throw new InvalidConfig("Cached input rate cannot exceed input rate");
    if (providerModel.length > 200 || (alias && (alias.length > 200 || !/^chat\/[a-z0-9][a-z0-9._-]*$/.test(alias)))) {
      throw new InvalidConfig("Use a chat/<name> alias and a model ID of at most 200 characters");
    }
    if (workspaceId && !uuid.test(workspaceId)) {
      throw new InvalidConfig("WORKSPACE_ID must be the UUID of an existing workspace");
    }
    const result = await provision(pool, {
      workspaceId, contextLimit, outputLimit, inputRate, cachedInputRate, alias, providerModel,
      outputRate: usd("OUTPUT_USD_PER_MTOK"),
      encryptionKey: configuredEncryptionKey(),
      providerKey: required("OPENAI_API_KEY"),
      priceVersion: required("PRICE_VERSION"),
      workspaceBudget: workspaceId ? 0n : usd("WORKSPACE_MONTHLY_USD"),
      projectBudget: usd("PROJECT_MONTHLY_USD"),
    });
    // The plaintext project key is shown only at creation.
    console.log(JSON.stringify(result, null, 2));
  } else if (pool && command === "configure-media") {
    const provider = process.argv[3];
    if (provider !== "seedream" && provider !== "elevenlabs") throw new InvalidConfig("Specify seedream or elevenlabs");
    const projectId = required("PROJECT_ID");
    if (!uuid.test(projectId)) throw new InvalidConfig("PROJECT_ID must be the UUID of an existing project");
    const prefix = provider.toUpperCase();
    const capability = provider === "seedream" ? "image" : "voice";
    const alias = process.env[`${prefix}_ALIAS`]?.trim() || `${capability}/primary`;
    const providerModel = required(`${prefix}_MODEL`);
    if (!new RegExp(`^${capability}/[a-z0-9][a-z0-9._-]{0,90}$`).test(alias) ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(providerModel)) {
      throw new InvalidConfig(`Use a ${capability}/<name> alias and a valid provider model ID`);
    }
    const common = {
      projectId, providerModel, alias, encryptionKey: configuredEncryptionKey(),
      priceVersion: required(`${prefix}_PRICE_VERSION`), providerKey: required(`${prefix}_API_KEY`),
    };
    if (provider === "seedream") {
      const result = await configureMedia(pool, { ...common, provider, unitRate: usd("SEEDREAM_USD_PER_IMAGE") });
      if (!result) throw new InvalidConfig("Project does not exist");
    } else {
      const voiceId = required("ELEVENLABS_VOICE_ID");
      const voiceAlias = required("ELEVENLABS_VOICE_ALIAS");
      const maxTextLength = positiveInt("ELEVENLABS_MAX_TEXT_LENGTH");
      const maxUnitsPerByte = positiveInt("ELEVENLABS_MAX_COST_UNITS_PER_BYTE");
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(voiceId) || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(voiceAlias) ||
          maxTextLength > 5000 || maxUnitsPerByte > 10) {
        throw new InvalidConfig("Check the voice ID/alias, maximum length (≤ 5000) and maximum cost units per byte (≤ 10)");
      }
      const result = await configureMedia(pool, {
        ...common, provider, voiceId, voiceAlias, maxTextLength, maxUnitsPerByte,
        unitRate: usd("ELEVENLABS_USD_PER_COST_UNIT"),
      });
      if (!result) throw new InvalidConfig("Project does not exist");
    }
    console.log(`Configured ${alias} for ${projectId}.`);
  } else if (pool && (command === "chatgpt-connect" || command === "chatgpt-disconnect")) {
    const project = process.argv[3]?.toLowerCase(), connection = process.argv[4]?.toLowerCase();
    if (!project || !uuid.test(project) || connection && !uuid.test(connection) || command === "chatgpt-disconnect" && !connection) {
      throw new InvalidConfig("Specify a Connector project UUID and, for reconnect or disconnect, its connection UUID.");
    }
    const key = configuredEncryptionKey();
    if (command === "chatgpt-disconnect") {
      const revoked = await disconnectChatgpt(pool, key, project, connection!);
      console.log(revoked === null ? "Already disconnected." : revoked ? "Disconnected and revoked." :
        "Disconnected locally. Remote revocation was not confirmed; remove the app in ChatGPT Settings.");
    } else {
      if (!chatgptProjects(process.env.CONNECTOR_CHATGPT_PLAN_PROJECTS).includes(project)) {
        throw new InvalidConfig("Enable this project in CONNECTOR_CHATGPT_PLAN_PROJECTS before connecting.");
      }
      if (!(await pool.query("SELECT 1 FROM projects WHERE id=$1", [project])).rowCount) throw new InvalidConfig("Project not found.");
      const previous = connection ? await chatgptRegistration(pool, key, project, connection) : undefined;
      const host = await chatgptHost(pool);
      if (previous && previous.hostId !== host) throw new InvalidConfig("This registration belongs to another host.");
      const session = await chatgptLogin(host, previous);
      const id = await saveChatgptConnection(pool, key, project, `ChatGPT · ${session.clientId.slice(-8)}`, session,
        connection && previous ? { id: connection, revision: previous.revision } : undefined);
      console.log(`Connection ${id}\nAvailable model IDs:\n${session.models.join("\n") || "(none)"}`);
    }
  }
} catch (error) {
  console.error(error instanceof InvalidConfig ? error.message
    : command === "create-bucket" ? "Bucket operation failed. Check S3 configuration and permissions."
    : command?.startsWith("chatgpt-") ? "ChatGPT operation failed. Check the project, connection, database permissions and sign-in grant."
    : "Database operation failed. Check the connection, schema, and whether this project already has a default model.");
  process.exitCode = 1;
} finally {
  await pool?.end();
}
