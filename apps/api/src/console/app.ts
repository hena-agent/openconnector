import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import Fastify from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { ByokWriter, ProviderId } from "../byok.js";
import { usdMicros } from "../money.js";
import {
  activateByok, changeConnection, CompanyKeyRequired, CompanyKeyUnavailable, ConsoleNotFound, createProject,
  DefaultByokLocked, issueProjectKey, listProjects, ModelConflict, projectDetails, renameProject, revokeProjectKey,
  saveCompanyModel, selectDefaultModel, StaleConnection, updateBudget, VaultUnavailable,
} from "./store.js";
import type { CompanyModelForm } from "./store.js";
import type { ConsoleEnvironment } from "./environment.js";
import { styles } from "./styles.js";
import { consolePage, errorPage, issuedPage, loginPage, projectsPage, settingsPage } from "./views.js";

const sessionLifetime = 30 * 60 * 1000;
const cookieName = "__Host-connector_console";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const digest = (value: string) => createHash("sha256").update(value).digest();
const html = (reply: FastifyReply, markup: string) => reply.type("text/html; charset=utf-8").send(markup);

class InvalidForm extends Error {}

function field(request: FastifyRequest, name: string) {
  const body = request.body instanceof URLSearchParams ? request.body : null;
  const entries = body?.getAll(name);
  if (entries?.length !== 1) throw new InvalidForm();
  return entries[0];
}

function asId(value: string) {
  if (!uuid.test(value)) throw new ConsoleNotFound();
  return value.toLowerCase();
}

function asProvider(value: string): Extract<ProviderId, "openai" | "seedream" | "elevenlabs"> {
  if (value !== "openai" && value !== "seedream" && value !== "elevenlabs") throw new ConsoleNotFound();
  return value;
}

function boundedInt(value: string, maximum: number) {
  if (!/^[0-9]{1,10}$/.test(value)) throw new InvalidForm();
  const amount = Number(value);
  if (amount < 1 || amount > maximum) throw new InvalidForm();
  return amount;
}

function money(value: string) {
  try { return usdMicros(value.trim()); }
  catch { throw new InvalidForm("금액은 0 이상의 숫자로 입력하세요. 소수점은 최대 6자리입니다."); }
}

function label(value: string, max: number, message: string) {
  const text = value.trim();
  if (!text || [...text].length > max || /\p{Cc}/u.test(text)) throw new InvalidForm(message);
  return text;
}

function companyForm(request: FastifyRequest): CompanyModelForm {
  const provider = asProvider(field(request, "provider"));
  const modelId = field(request, "model_id");
  const model = field(request, "model").trim();
  const alias = field(request, "alias").trim();
  const prefix = { openai: "chat", seedream: "image", elevenlabs: "voice" }[provider];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(model)) throw new InvalidForm("공급자 콘솔에 표시된 모델 ID를 입력하세요.");
  if (!new RegExp(`^${prefix}/[a-z0-9][a-z0-9._-]{0,90}$`).test(alias)) throw new InvalidForm(`별칭은 ${prefix}/이름 형식으로 입력하세요.`);
  const providerKey = field(request, "provider_key").trim();
  if (providerKey && !/^[!-~]{12,512}$/.test(providerKey)) throw new InvalidForm("API 키의 형식을 확인하세요.");
  const common = { model, alias, modelId: modelId ? asId(modelId) : null, providerKey: providerKey || null,
    priceVersion: label(field(request, "price_version"), 80, "단가 기준일 또는 버전을 입력하세요.") };
  if (provider === "openai") {
    const contextLimit = boundedInt(field(request, "context_limit"), 2_147_483_647);
    const outputLimit = boundedInt(field(request, "output_limit"), contextLimit);
    const inputRate = money(field(request, "input_rate"));
    const cache = field(request, "cached_input_rate").trim();
    const cachedInputRate = cache ? money(cache) : null;
    if (cachedInputRate !== null && cachedInputRate > inputRate) throw new InvalidForm("캐시 단가는 입력 단가를 넘을 수 없습니다.");
    return { ...common, provider, contextLimit, outputLimit, inputRate, cachedInputRate, outputRate: money(field(request, "output_rate")) };
  }
  const unitRate = money(field(request, "unit_rate"));
  if (provider === "seedream") return { ...common, provider, unitRate };
  const voiceId = field(request, "voice_id").trim();
  const voiceAlias = field(request, "voice_alias").trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(voiceId) || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(voiceAlias)) {
    throw new InvalidForm("ElevenLabs 음성 ID와 음성 별칭의 형식을 확인하세요.");
  }
  return { ...common, provider, unitRate, voiceId, voiceAlias,
    maxTextLength: boundedInt(field(request, "max_text_length"), 5000),
    maxUnitsPerByte: boundedInt(field(request, "max_units_per_byte"), 10) };
}

export async function createConsoleApp(options: {
  pool: Pool; token: string; port: number; writer?: ByokWriter; companyKey?: Buffer;
  environment?: () => Promise<ConsoleEnvironment>;
}) {
  if (!options.token.trim()) throw new Error("CONNECTOR_ADMIN_TOKEN is required");
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) throw new Error("ADMIN_PORT is invalid");
  const { pool, writer, companyKey } = options;
  const host = `connector.localhost:${options.port}`;
  const origin = `http://${host}`;
  const authDigest = digest(options.token);
  const sessions = new Map<string, number>();
  const failures: number[] = [];
  const app = Fastify({ logger: false, bodyLimit: 8192, trustProxy: false });
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, value, done) => {
    done(null, new URLSearchParams(String(value)));
  });

  function cookieHash(request: FastifyRequest) {
    const matches = (request.headers.cookie ?? "").split(";").map((pair) => pair.trim())
      .filter((pair) => pair.startsWith(`${cookieName}=`));
    if (matches.length !== 1) return undefined;
    const token = matches[0].slice(cookieName.length + 1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
    return digest(token).toString("hex");
  }

  function clearCookie(reply: FastifyReply) {
    return reply.header("set-cookie", `${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict; Secure`);
  }

  app.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "cache-control": "no-store", "referrer-policy": "same-origin", "x-content-type-options": "nosniff",
      "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    if (request.headers.host !== host) return html(reply.code(403), errorPage("허용되지 않은 콘솔 주소입니다."));
    if (request.method === "POST" && request.headers.origin !== origin) {
      return html(reply.code(403), errorPage("콘솔에서 열린 폼만 제출할 수 있습니다."));
    }
    if (request.url === "/login" || (request.method === "GET" && request.url === "/styles.css")) return;
    const id = cookieHash(request);
    if (!id || (sessions.get(id) ?? 0) <= Date.now()) {
      if (id) sessions.delete(id);
      return clearCookie(reply).code(303).redirect("/login");
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ConsoleNotFound) return html(reply.code(404), errorPage("프로젝트 또는 연결을 찾을 수 없습니다."));
    if (error instanceof StaleConnection) return html(reply.code(409), errorPage("다른 작업에서 연결을 변경했습니다. 새로고침하고 다시 확인하세요."));
    if (error instanceof VaultUnavailable) return html(reply.code(503), errorPage("BYOK를 저장하지 않았습니다. Cloudflare Worker 연결과 암호화 토큰을 확인하세요."));
    const project = (request.params as { project?: string } | undefined)?.project;
    const back = project && uuid.test(project) ? `/projects/${project}/providers` : "/projects";
    if (error instanceof CompanyKeyUnavailable) return html(reply.code(503), errorPage("회사 키를 저장할 암호화 설정이 없습니다.", "/settings"));
    if (error instanceof CompanyKeyRequired) return html(reply.code(400), errorPage("이 프로젝트에서 이 공급자를 처음 연결할 때는 회사 API 키가 필요합니다.", back));
    if (error instanceof ModelConflict || error instanceof DefaultByokLocked) {
      return html(reply.code(409), errorPage(error instanceof ModelConflict
        ? "같은 프로젝트에 이미 사용 중인 모델 ID 또는 별칭입니다."
        : "이 기능의 기본 모델에 BYOK가 지정되어 있습니다. 명시적으로 회사 키로 전환한 뒤 기본 모델을 바꾸세요.", back));
    }
    if (error instanceof RangeError || error instanceof InvalidForm) {
      return html(reply.code(400), errorPage(error instanceof InvalidForm && error.message || "입력값과 설정할 수 있는 범위를 확인하세요.", back));
    }
    if ((error as { statusCode?: number })?.statusCode === 413) return html(reply.code(413), errorPage("입력 크기가 너무 큽니다."));
    if ((error as { statusCode?: number })?.statusCode === 415) return html(reply.code(415), errorPage("콘솔 폼에서 다시 시도하세요."));
    return html(reply.code(500), errorPage("작업을 완료하지 못했습니다. 콘솔 설정을 확인하세요."));
  });
  app.setNotFoundHandler((_request, reply) => html(reply.code(404), errorPage("이 페이지를 찾을 수 없습니다.")));

  app.get("/styles.css", async (_request, reply) => reply.type("text/css; charset=utf-8").send(styles));
  app.get("/login", async (_request, reply) => html(reply, loginPage()));
  app.post("/login", async (request, reply) => {
    const now = Date.now();
    while (failures[0] !== undefined && failures[0] <= now - 60_000) failures.shift();
    if (failures.length >= 10) return html(reply.code(429).header("retry-after", "60"), loginPage("잠시 후 다시 시도하세요."));
    if (!timingSafeEqual(digest(field(request, "token")), authDigest)) {
      failures.push(now);
      return html(reply.code(401), loginPage("관리자 토큰을 확인하세요."));
    }
    const oldSession = cookieHash(request);
    if (oldSession) sessions.delete(oldSession);
    for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
    if (sessions.size >= 16) sessions.delete(sessions.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    sessions.set(digest(token).toString("hex"), now + sessionLifetime);
    return reply.header("set-cookie", `${cookieName}=${token}; Path=/; Max-Age=1800; HttpOnly; SameSite=Strict; Secure`).code(303).redirect("/");
  });
  app.post("/logout", async (request, reply) => {
    const id = cookieHash(request);
    if (id) sessions.delete(id);
    return clearCookie(reply).code(303).redirect("/login");
  });
  app.get("/", async (_request, reply) => {
    const projects = await listProjects(pool);
    if (projects.length) return reply.code(303).redirect(`/projects/${projects[0].id}`);
    return reply.code(303).redirect("/projects");
  });
  app.get("/projects", async (_request, reply) => html(reply, projectsPage(await listProjects(pool))));
  app.post("/projects", async (request, reply) => {
    const name = label(field(request, "name"), 80, "프로젝트 이름을 1~80자로 입력하세요.");
    const workspace = field(request, "workspace");
    const id = await createProject(pool, name, workspace === "new" ? null : asId(workspace), money(field(request, "amount")));
    return reply.code(303).redirect(`/projects/${id}/providers?notice=project-created`);
  });
  app.get<{ Querystring: { project?: string } }>("/settings", async (request, reply) => {
    const [projects, environment] = await Promise.all([listProjects(pool).catch(() => []), options.environment?.()]);
    return html(reply, settingsPage(projects, request.query.project, environment, Boolean(companyKey), Boolean(writer)));
  });
  app.get<{ Params: { project: string; section?: string }; Querystring: { notice?: string; provider?: string; model?: string } }>("/projects/:project/:section?", async (request, reply) => {
    const id = asId(request.params.project);
    const section = request.params.section;
    if (section && section !== "providers" && section !== "keys" && section !== "usage") throw new ConsoleNotFound();
    const [projects, details] = await Promise.all([listProjects(pool), projectDetails(pool, id)]);
    return html(reply, consolePage(projects, details, {
      section: section ?? "overview", vault: Boolean(writer), companyKey: Boolean(companyKey), ...request.query,
    }));
  });

  app.post<{ Params: { project: string; action: string } }>("/projects/:project/:action", async (request, reply) => {
    const id = asId(request.params.project);
    const action = request.params.action;
    const back = (notice: string, section: string) => reply.code(303).redirect(`/projects/${id}${section ? `/${section}` : ""}?notice=${notice}`);
    if (action === "issue-key") return html(reply.code(201), issuedPage(id, await issueProjectKey(pool, id), await listProjects(pool)));
    if (action === "rename") {
      await renameProject(pool, id, label(field(request, "name"), 80, "프로젝트 이름을 1~80자로 입력하세요."));
      return back("project-renamed", "");
    }
    if (action === "save-model") {
      await saveCompanyModel(pool, id, companyKey, companyForm(request));
      return back("model-saved", "providers");
    }
    if (action === "default-model") {
      await selectDefaultModel(pool, id, asId(field(request, "model_id")));
      return back("default-updated", "providers");
    }
    if (action === "revoke-key") {
      await revokeProjectKey(pool, id, asId(field(request, "key_id")));
      return back("key-revoked", "keys");
    }
    if (action === "budget") {
      const target = field(request, "target");
      if (target !== "workspace" && target !== "project") throw new InvalidForm();
      await updateBudget(pool, id, target, money(field(request, "amount")));
      return back("budget-updated", "usage");
    }
    if (action !== "connect-byok" && action !== "revoke-byok" && action !== "use-company") throw new ConsoleNotFound();
    const provider = asProvider(field(request, "provider"));
    const connection = field(request, "connection");
    const expected = connection === "company" ? null : asId(connection);
    if (action === "connect-byok") {
      const providerKey = field(request, "provider_key");
      const requestLimit = boundedInt(field(request, "request_limit"), 10_000);
      const unitLimit = boundedInt(field(request, "unit_limit"), 1_000_000_000);
      if (field(request, "scoped") !== "yes" || !/^[!-~]{16,512}$/.test(providerKey)) throw new InvalidForm();
      await activateByok(pool, writer, { projectId: id, provider, providerKey, requestLimit, unitLimit, expected });
      return back("byok-active", "providers");
    }
    await changeConnection(pool, id, provider, action === "use-company", expected);
    return back(action === "use-company" ? "company-active" : "byok-revoked", "providers");
  });
  return app;
}
