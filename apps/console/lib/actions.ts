"use server";

import { randomUUID } from "node:crypto";
import { notFound, redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  activateByok, changeConnection, CompanyKeyRequired, CompanyKeyUnavailable, ConsoleNotFound,
  createInitialWorkspace, createProject, DefaultByokLocked, deleteCompanyModel, issueProjectKey, ModelConflict, renameCompanyConnection, renameProject, renameProjectKey, revokeProjectKey,
  editWorkspaceModel, publishWorkspaceModel, saveCompanyConnection, saveCompanyModel, saveWorkspaceConnection, saveWorkspaceModel, selectDefaultModel, shareCompanyConnection,
  SharedCompanyConnection, StaleConnection, updateBudget, VaultUnavailable, type CompanyModelForm,
} from "@connector/api/console-store";
import { usdMicros } from "@connector/api/money";
import { decisionModels, isDecisionProvider, isProviderId, providerCatalog, supportsCapability, validModelRouting, validProviderApiKey, type AuthMode, type ProviderId } from "@connector/api/provider-catalog";
import { verifyProviderApiKey } from "@connector/api/verify-api-key";
import { isCapability, isLocale, url, workspaceConnectionsUrl, type Locale, type Section } from "./locale";
import { activeSessionId, adminKey, companyKey, db, endSession, hasScope, inviteMode, requireScope, requireSession, signIn, validId, vault } from "./server";
import { emailAddress, sendLoginLink, signupEnabled } from "./auth";
import { DeviceLoginUnavailable, pollChatgptDevice, startChatgpt, startChatgptDevice, startWorkspaceChatgptDevice } from "./chatgpt";
import { disconnectChatgpt, disconnectWorkspaceChatgpt } from "@connector/api/chatgpt-connections";

function localeOf(locale: Locale) { if (!isLocale(locale)) throw new Error("Invalid locale"); return locale; }
class Invalid extends Error {}
class ProviderKeyRejected extends Error {}
function field(form: FormData, key: string) {
  const entries = form.getAll(key);
  if (entries.length !== 1 || typeof entries[0] !== "string") throw new Invalid();
  return entries[0].trim();
}
function id(value: string) { if (!validId(value)) throw new Invalid(); return value.toLowerCase(); }
function name(value: string, max = 80) {
  if (!value || [...value].length > max || /\p{Cc}/u.test(value)) throw new Invalid();
  return value;
}
function positive(value: string, max = 2_147_483_647) {
  if (!/^\d{1,10}$/.test(value) || Number(value) < 1 || Number(value) > max) throw new Invalid();
  return Number(value);
}
function amount(value: string) { try { return usdMicros(value); } catch { throw new Invalid(); } }
function provider(value: string) {
  if (!isProviderId(value)) throw new Invalid();
  return value;
}
function providerTab(kind: ProviderId, form: FormData) {
  const tab = form.get("capability");
  return typeof tab === "string" && isCapability(tab) && supportsCapability(kind, tab)
    ? tab : providerCatalog[kind].capability;
}
function connectionName(label: string, form: FormData) {
  const value = form.has("name") ? field(form, "name") : "";
  return value ? name(value) : `${label} · ${randomUUID().slice(0, 8)}`;
}
async function verifiedKey(kind: ReturnType<typeof provider>, form: FormData) {
  if (kind === "opencode-go" && field(form, "go_extra_usage_off") !== "yes") throw new Invalid();
  const providerKey = field(form, "provider_key");
  if (!validProviderApiKey(kind, providerKey)) throw new Invalid();
  if (!companyKey()) throw new CompanyKeyUnavailable();
  const verification = await verifyProviderApiKey(kind, providerKey);
  if (verification === "rejected") throw new ProviderKeyRejected();
  return { providerKey, apiKeyVerified: verification === "verified" };
}
function modelForm(form: FormData): CompanyModelForm {
  const descriptor = providerCatalog[provider(field(form, "provider"))];
  const model = field(form, "model");
  const modelId = field(form, "model_id");
  const common = { model, modelId: modelId ? id(modelId) : null, providerKey: null,
    connectionId: id(field(form, "connection_id")),
    priceVersion: name(field(form, "price_version")) };
  if (providerTab(descriptor.id, form) === "decision" && isDecisionProvider(descriptor.id)) {
    if (model !== decisionModels[descriptor.id].model) throw new Invalid();
    return { ...common, capability: "decision", provider: descriptor.id, alias: field(form, "alias"), inputRate: amount(field(form, "input_rate")) };
  }
  const routingTarget = descriptor.routingTarget ? field(form, "routing_target") : undefined;
  if (!validModelRouting(descriptor.id, model, routingTarget)) throw new Invalid();
  if (descriptor.id === "openai-chatgpt" && providerTab(descriptor.id, form) === "image") {
    return { ...common, capability: "image", provider: descriptor.id, alias: field(form, "alias"), priceVersion: "chatgpt-plan" };
  }
  if (descriptor.capability === "chat") {
    if (descriptor.id === "openai-chatgpt") return { ...common, provider: descriptor.id,
      priceVersion: "chatgpt-plan", contextLimit: 1, outputLimit: 1, inputRate: 0n, outputRate: 0n, cachedInputRate: null };
    const contextLimit = positive(field(form, "context_limit"));
    const outputLimit = positive(field(form, "output_limit"), contextLimit);
    const inputRate = amount(field(form, "input_rate"));
    const cache = field(form, "cached_input_rate");
    const cachedInputRate = cache ? amount(cache) : null;
    if (cachedInputRate !== null && cachedInputRate > inputRate) throw new Invalid();
    return { ...common, provider: descriptor.id, routingTarget, contextLimit, outputLimit, inputRate, cachedInputRate, outputRate: amount(field(form, "output_rate")) };
  }
  const alias = field(form, "alias");
  if (!new RegExp(`^${descriptor.prefix}/[a-z0-9][a-z0-9._-]{0,90}$`).test(alias)) throw new Invalid();
  const unitRate = amount(field(form, "unit_rate"));
  if (descriptor.capability === "image") return { ...common, alias, provider: descriptor.id, unitRate };
  if (descriptor.capability !== "speech") throw new Invalid();
  const voiceId = field(form, "voice_id");
  const voiceAlias = field(form, "voice_alias");
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(voiceId) || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(voiceAlias)) throw new Invalid();
  return { ...common, alias, provider: descriptor.id, unitRate, voiceId, voiceAlias, maxTextLength: positive(field(form, "max_text_length"), 5000),
    maxUnitsPerByte: positive(field(form, "max_units_per_byte"), 10) };
}

function reason(error: unknown) {
  if (error instanceof Invalid || error instanceof RangeError) return "invalid";
  if (error instanceof ProviderKeyRejected) return "provider-key-rejected";
  if (error instanceof CompanyKeyUnavailable) return "encryption";
  if (error instanceof CompanyKeyRequired) return "key-required";
  if (error instanceof ModelConflict) return "conflict";
  if (error instanceof DefaultByokLocked) return "byok-default";
  if (error instanceof SharedCompanyConnection) return "shared-connection";
  if (error instanceof VaultUnavailable) return "vault";
  if (error instanceof StaleConnection) return "stale";
  if (error instanceof ConsoleNotFound) return "missing";
  return "failed";
}

export async function login(locale: Locale, form: FormData) {
  const next = localeOf(locale);
  if (inviteMode()) {
    const email = emailAddress(form.get("email"));
    if (!email) redirect(`/${next}/login?error=invalid`);
    try { await sendLoginLink(db(), next, email); }
    catch { console.error("Console sign-in email could not be sent"); }
    redirect(`/${next}/login?notice=link`);
  }
  const error = await signIn(String(form.get("token") ?? ""));
  redirect(error ? `/${next}/login?error=${error}` : `/${next}`);
}
export async function signup(locale: Locale, form: FormData) {
  const next = localeOf(locale);
  if (!signupEnabled()) notFound();
  const email = emailAddress(form.get("email"));
  if (!email) redirect(`/${next}/signup?error=invalid`);
  try { await sendLoginLink(db(), next, email, true); }
  catch { console.error("Console signup email could not be sent"); }
  redirect(`/${next}/signup?notice=signup-link`);
}
export async function logout(locale: Locale) {
  await endSession();
  redirect(`/${localeOf(locale)}/login`);
}
export async function connectChatgpt(locale: Locale, project: string, form: FormData) {
  const admin = await activeSessionId();
  if (!admin) redirect(`/${localeOf(locale)}/login`);
  localeOf(locale);
  const target = `${url(locale, "providers", id(project))}?type=chat&provider=openai&auth=chatgpt`;
  let authorization: string;
  try {
    const connection = form.has("connection_id") ? id(field(form, "connection_id")) : undefined;
    if (!connection && field(form, "accept_policy") !== "yes") throw new Invalid();
    authorization = await startChatgpt(project, locale, admin, connection, connectionName("ChatGPT", form));
  } catch { redirect(`${target}&error=chatgpt-failed`); }
  redirect(authorization);
}

export type DeviceStart =
  | { status: "ready"; id: string; verificationUrl: string; userCode: string; interval: number; expiresAt: number }
  | { status: "unavailable" }
  | { status: "failed"; stage?: string };

const deviceStage = (error: unknown) => error instanceof Error ? (error as Error & { stage?: string }).stage : undefined;

export async function beginChatgptDevice(locale: Locale, project: string, form: FormData): Promise<DeviceStart> {
  const admin = await adminKey();
  if (!admin) return { status: "unavailable" };
  try {
    localeOf(locale);
    const connection = form.has("connection_id") ? id(field(form, "connection_id")) : undefined;
    if (!connection && field(form, "accept_policy") !== "yes") throw new Invalid();
    const ready = await startChatgptDevice(id(project), locale, admin, connection, connectionName("ChatGPT", form));
    return { status: "ready", ...ready };
  } catch (error) {
    if (!(error instanceof DeviceLoginUnavailable)) console.error("ChatGPT device start failed", error);
    return error instanceof DeviceLoginUnavailable ? { status: "unavailable" } : { status: "failed", stage: deviceStage(error) };
  }
}

export async function beginWorkspaceChatgptDevice(locale: Locale, workspace: string, form: FormData): Promise<DeviceStart> {
  const admin = await adminKey();
  if (!admin) return { status: "unavailable" };
  try {
    localeOf(locale);
    const connection = form.has("connection_id") ? id(field(form, "connection_id")) : undefined;
    if (!connection && field(form, "accept_policy") !== "yes") throw new Invalid();
    const ready = await startWorkspaceChatgptDevice(id(workspace), locale, admin, connection, connectionName("ChatGPT", form));
    return { status: "ready", ...ready };
  } catch (error) {
    if (!(error instanceof DeviceLoginUnavailable)) console.error("ChatGPT workspace device start failed", error);
    return error instanceof DeviceLoginUnavailable ? { status: "unavailable" } : { status: "failed", stage: deviceStage(error) };
  }
}

export async function checkChatgptDevice(attempt: string) {
  if (!(await adminKey()) || !/^[A-Za-z0-9_-]{43}$/.test(attempt)) return { status: "expired" as const };
  return pollChatgptDevice(attempt);
}

export async function removeChatgptSession(locale: Locale, project: string, form: FormData) {
  const p = id(project);
  await requireScope(localeOf(locale), { project: p }, "owner");
  const path = url(locale, "providers", p);
  let outcome: string;
  try {
    const key = companyKey();
    if (!key) throw new CompanyKeyUnavailable();
    const confirmed = await disconnectChatgpt(db(), key, p, id(field(form, "connection_id")));
    outcome = confirmed === false ? "notice=chatgpt-revocation-unconfirmed" : "notice=chatgpt-disconnected";
  } catch { outcome = "error=chatgpt-failed"; }
  revalidatePath(path);
  redirect(`${path}?type=chat&provider=openai&auth=chatgpt&${outcome}#company-connections`);
}

export async function removeWorkspaceChatgptSession(locale: Locale, workspace: string, form: FormData) {
  const w = id(workspace);
  await requireScope(localeOf(locale), { workspace: w }, "owner");
  const path = workspaceConnectionsUrl(locale, w);
  let outcome: string;
  try {
    const key = companyKey();
    if (!key) throw new CompanyKeyUnavailable();
    const confirmed = await disconnectWorkspaceChatgpt(db(), key, w, id(field(form, "connection_id")));
    outcome = confirmed === false ? "notice=chatgpt-revocation-unconfirmed" : "notice=chatgpt-disconnected";
  } catch { outcome = "error=chatgpt-failed"; }
  revalidatePath(path);
  redirect(`${path}?type=chat&provider=openai&auth=chatgpt&${outcome}#company-connections`);
}
export async function addProject(locale: Locale, form: FormData) {
  await requireSession(localeOf(locale));
  let project: string;
  try {
    const parent = field(form, "workspace");
    if (inviteMode() && parent === "new") throw new Invalid();
    if (parent !== "new") await requireScope(locale, { workspace: id(parent) }, "write");
    const owner = !inviteMode() || await hasScope({ workspace: parent }, "owner");
    const budget = owner ? amount(field(form, "amount")) : 0n;
    project = await createProject(db(), name(field(form, "name")), parent === "new" ? null : id(parent), budget);
  } catch (error) {
    redirect(`${url(locale, "projects")}?error=${reason(error)}`);
  }
  revalidatePath(`/${locale}/projects`);
  if (inviteMode()) redirect(url(locale, "overview", project));
  const selected = form.get("provider");
  const outcome = new URLSearchParams({ notice: "project-created" });
  if (typeof selected === "string" && isProviderId(selected)) {
    outcome.set("provider", selected);
    outcome.set("type", providerCatalog[selected].capability);
  }
  redirect(`${url(locale, "providers", project)}?${outcome}`);
}

export async function addInitialWorkspace(locale: Locale) {
  await requireSession(localeOf(locale));
  if (inviteMode()) notFound();
  let workspace: string;
  try {
    workspace = await createInitialWorkspace(db());
  } catch (error) { redirect(`${workspaceConnectionsUrl(locale)}?error=${reason(error)}`); }
  revalidatePath(`/${locale}`, "layout");
  redirect(workspaceConnectionsUrl(locale, workspace));
}

type Mutation = "rename" | "save-model" | "delete-model" | "default-model" | "revoke-key" | "rename-key" | "budget" | "byok-connect" | "byok-disable" | "use-company";
const destinations: Record<Mutation, Section> = {
  rename: "overview", "save-model": "providers", "delete-model": "providers", "default-model": "providers", "revoke-key": "keys", "rename-key": "keys",
  budget: "usage", "byok-connect": "providers", "byok-disable": "providers", "use-company": "providers",
};
export async function update(locale: Locale, project: string, mutation: Mutation, form: FormData) {
  const p = id(project);
  if (!Object.hasOwn(destinations, mutation)) throw new Error("Invalid console action");
  const permission = mutation === "rename" || mutation === "revoke-key" || mutation === "rename-key" ? "write" : "owner";
  await requireScope(localeOf(locale), { project: p }, permission);
  const target = url(locale, destinations[mutation], p);
  let errorCode: string | undefined;
  try {
    const pool = db();
    switch (mutation) {
      case "rename": await renameProject(pool, p, name(field(form, "name"))); break;
      case "save-model": {
        const model = modelForm(form);
        await saveCompanyModel(pool, p, model.provider === "openai-chatgpt" ? companyKey() : undefined, model);
        break;
      }
      case "delete-model": {
        const expected = field(form, "is_default");
        if (expected !== "yes" && expected !== "no") throw new Invalid();
        await deleteCompanyModel(pool, p, id(field(form, "model_id")), expected === "yes");
        break;
      }
      case "default-model": await selectDefaultModel(pool, p, id(field(form, "model_id"))); break;
      case "revoke-key": await revokeProjectKey(pool, p, id(field(form, "key_id"))); break;
      case "rename-key": await renameProjectKey(pool, p, id(field(form, "key_id")), field(form, "name")); break;
      case "budget": {
        const budgetTarget = field(form, "target");
        if (budgetTarget !== "workspace" && budgetTarget !== "project") throw new Invalid();
        await updateBudget(pool, p, budgetTarget, amount(field(form, "amount")));
        break;
      }
      case "byok-connect": {
        const raw = field(form, "connection");
        const providerKey = field(form, "provider_key");
        if (field(form, "scoped") !== "yes" || !/^[!-~]{16,512}$/.test(providerKey)) throw new Invalid();
        await activateByok(pool, vault(), {
          projectId: p, provider: provider(field(form, "provider")), expected: raw === "company" ? null : id(raw), providerKey,
          requestLimit: positive(field(form, "request_limit"), 10000), unitLimit: positive(field(form, "unit_limit"), 1_000_000_000),
        });
        break;
      }
      case "byok-disable":
      case "use-company":
        await changeConnection(pool, p, provider(field(form, "provider")), mutation === "use-company", id(field(form, "connection")));
        break;
    }
  } catch (error) { errorCode = reason(error); }
  if (!errorCode) revalidatePath(target.split("?")[0]);
  const selected = form.get("provider");
  const planConnection = form.get("connection_id");
  const scope = destinations[mutation] === "providers" && selected === "openai-chatgpt"
    ? `type=${providerTab(selected, form)}&provider=openai&auth=chatgpt&${typeof planConnection === "string" && validId(planConnection) ? `connection=${planConnection}&` : ""}`
    : destinations[mutation] === "providers" && typeof selected === "string" && isProviderId(selected)
    ? `type=${providerTab(selected, form)}&provider=${selected}&` : "";
  redirect(`${target}?${scope}${errorCode ? `error=${errorCode}` : mutation === "delete-model" ? "notice=model-deleted" : "notice=saved"}`);
}

export async function saveConnection(locale: Locale, project: string, selected: string, rotates: boolean, mode: AuthMode, form: FormData) {
  const p = id(project);
  await requireScope(localeOf(locale), { project: p }, "owner");
  const kind = provider(selected);
  const target = url(locale, "providers", p);
  let errorCode: string | undefined;
  let saved: string | undefined;
  try {
    const input = { provider: kind, name: rotates ? "" : connectionName(providerCatalog[kind].name, form) };
    if (mode === "workload-identity" && !rotates) {
      if (inviteMode()) throw new Invalid();
      saved = await saveCompanyConnection(db(), p, companyKey(), { ...input, workloadProfile: field(form, "workload_profile") });
    } else {
      if (mode !== "api-key") throw new Invalid();
      const replaces = rotates ? id(field(form, "connection_id")) : undefined;
      saved = await saveCompanyConnection(db(), p, companyKey(), {
        ...input, replaces, ...await verifiedKey(kind, form),
      });
    }
  } catch (error) { errorCode = reason(error); }
  if (!errorCode) revalidatePath(target);
  const outcome = new URLSearchParams({ type: providerTab(kind, form), provider: kind });
  if (errorCode) outcome.set("error", errorCode);
  else {
    outcome.set("notice", rotates ? "connection-rotated" : "connection-created");
    if (saved) outcome.set("connection", saved);
  }
  redirect(`${target}?${outcome}#company-connections`);
}

export async function editWorkspaceConnection(locale: Locale, workspace: string, selected: string,
  operation: "add" | "rotate" | "rename", project: string | undefined, form: FormData) {
  const w = id(workspace);
  await requireScope(localeOf(locale), { workspace: w }, "owner");
  const kind = provider(selected);
  const target = project ? url(locale, "providers", id(project)) : workspaceConnectionsUrl(locale, w);
  const outcome = new URLSearchParams({ provider: kind });
  outcome.set("type", providerTab(kind, form));
  try {
    if (kind === "openai-chatgpt") throw new Invalid();
    if (operation === "rename") {
      await renameCompanyConnection(db(), { workspace: w }, id(field(form, "connection_id")), name(field(form, "name")));
    } else {
      if (operation !== "add" && operation !== "rotate") throw new Invalid();
      const replaces = operation === "rotate" ? id(field(form, "connection_id")) : undefined;
      const saved = await saveWorkspaceConnection(db(), w, companyKey(), {
        provider: kind, name: replaces ? "" : connectionName(providerCatalog[kind].name, form),
        replaces, ...await verifiedKey(kind, form),
      });
      if (project) outcome.set("connection", saved);
    }
    revalidatePath(`/${locale}`, "layout");
    outcome.set("notice", operation === "add" ? "connection-created" : operation === "rotate" ? "connection-rotated" : "saved");
  } catch (error) { outcome.set("error", reason(error)); }
  redirect(`${target}?${outcome}${project ? "#company-connections" : ""}`);
}

export async function changeWorkspaceModel(locale: Locale, workspace: string, operation: "save" | "default" | "delete", form: FormData) {
  const w = id(workspace);
  await requireScope(localeOf(locale), { workspace: w }, "owner");
  const kind = provider(field(form, "provider"));
  const target = workspaceConnectionsUrl(locale, w);
  const outcome = new URLSearchParams({ type: providerTab(kind, form), provider: kind });
  try {
    if (operation === "save") {
      const model = modelForm(form);
      const alias = providerTab(kind, form) === "chat" && form.has("alias") ? field(form, "alias") : undefined;
      if (alias && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(alias)) throw new Invalid();
      await saveWorkspaceModel(db(), w, alias ? { ...model, alias } : model, kind === "openai-chatgpt" ? companyKey() : undefined);
    }
    else if (operation === "default") await editWorkspaceModel(db(), w, id(field(form, "model_id")), { remove: false });
    else if (operation === "delete") {
      const expected = field(form, "is_default");
      if (expected !== "yes" && expected !== "no") throw new Invalid();
      await editWorkspaceModel(db(), w, id(field(form, "model_id")), { remove: true, expectedDefault: expected === "yes" });
    } else throw new Invalid();
    revalidatePath(`/${locale}`, "layout");
    outcome.set("notice", operation === "delete" ? "model-deleted" : "saved");
  } catch (error) { outcome.set("error", reason(error)); }
  redirect(`${target}?${outcome}`);
}

export async function useProjectModelInWorkspace(locale: Locale, project: string, form: FormData) {
  const p = id(project);
  await requireScope(localeOf(locale), { project: p }, "owner");
  const kind = provider(field(form, "provider"));
  const outcome = new URLSearchParams({ type: providerTab(kind, form), provider: kind });
  try {
    await publishWorkspaceModel(db(), p, id(field(form, "model_id")));
    revalidatePath(`/${locale}`, "layout");
    outcome.set("notice", "model-published");
  } catch (error) { outcome.set("error", reason(error)); }
  redirect(`${url(locale, "providers", p)}?${outcome}`);
}

export async function shareConnection(locale: Locale, project: string, selected: string, form: FormData) {
  const p = id(project);
  await requireScope(localeOf(locale), { project: p }, "owner");
  const kind = provider(selected);
  const target = url(locale, "providers", p);
  const outcome = new URLSearchParams({ type: providerTab(kind, form), provider: kind });
  try {
    await shareCompanyConnection(db(), p, kind, id(field(form, "connection_id")));
    revalidatePath(`/${locale}`, "layout");
    outcome.set("notice", "connection-shared");
  } catch (error) { outcome.set("error", reason(error)); }
  redirect(`${target}?${outcome}#company-connections`);
}

export async function renameProjectOAuthConnection(locale: Locale, project: string, selected: string, form: FormData) {
  const p = id(project);
  await requireScope(localeOf(locale), { project: p }, "owner");
  const kind = provider(selected);
  const target = url(locale, "providers", p);
  const query = kind === "openai-chatgpt" ? "type=chat&provider=openai&auth=chatgpt"
    : `type=${providerCatalog[kind].capability}&provider=${kind}`;
  let outcome = "notice=saved";
  try {
    await renameCompanyConnection(db(), { project: p }, id(field(form, "connection_id")), name(field(form, "name")));
    revalidatePath(target);
  } catch (error) { outcome = `error=${reason(error)}`; }
  redirect(`${target}?${query}&${outcome}#company-connections`);
}

export async function issueKey(locale: Locale, project: string, _previous: { key?: string; error?: boolean }, form: FormData):
Promise<{ key?: string; error?: boolean }> {
    await requireScope(localeOf(locale), { project: id(project) }, "write");
  try {
    const key = await issueProjectKey(db(), id(project), field(form, "name"));
    revalidatePath(url(locale, "keys", project));
    return { key };
  }
  catch { return { error: true }; }
}
