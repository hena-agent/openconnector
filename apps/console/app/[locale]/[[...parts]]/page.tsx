import { listCompanyConnections, listProjects, listWorkspaceConnections, listWorkspaces, projectDetails, ConsoleNotFound } from "@connector/api/console-store";
import { notFound, redirect } from "next/navigation";
import { accessOnly, authenticated, canStoreCompany, configuredApiBase, db, environment, requireSession, validId, vault } from "../../../lib/server";
import { isLocale, providers, url, workspaceConnectionsUrl } from "../../../lib/locale";
import { Environment, Keys, Login, Overview, Projects, Routing, Shell, Usage, Flash, WorkspaceConnections, WorkspaceList } from "../../../components/console";
import type { Section } from "../../../lib/locale";
import { readUsageFilter } from "../../../lib/usage";
import { localOAuthPreview } from "../../../lib/origin";
import { chatgptInventory } from "@connector/api/chatgpt-connections";
import { isProviderId } from "@connector/api/provider-catalog";

type Query = Record<string, string | string[] | undefined>;
const one = (x: string | string[] | undefined) => typeof x === "string" ? x : undefined;

export default async function Page({ params, searchParams }: {
  params: Promise<{ locale: string; parts?: string[] }>;
  searchParams: Promise<Query>;
}) {
  const { locale, parts = [] } = await params;
  if (!isLocale(locale)) notFound();
  const query = await searchParams;
  const [group, id, view] = parts;
  if (group === "login" && parts.length === 1) {
    if (await authenticated()) redirect(`/${locale}`);
    if (accessOnly()) notFound();
    return <Login locale={locale} error={one(query.error)} />;
  }
  await requireSession(locale);
  const projects = await listProjects(db()).catch(() => null);
  if (!group) {
    if (!projects) redirect(url(locale, "settings"));
    const first = projects[0]?.id;
    if (first) redirect(url(locale, "overview", first));
    const workspaces = await listWorkspaces(db());
    redirect(workspaceConnectionsUrl(locale, workspaces.length === 1 ? workspaces[0] : undefined));
  }
  const company = canStoreCompany();
  const byok = Boolean(vault());
  const flash = <Flash locale={locale} error={one(query.error)} notice={one(query.notice)} />;
  if (group === "settings" && parts.length === 1) {
    const selected = projects?.find((project) => project.id === query.project)?.id;
    const readiness = await environment().catch(() => undefined);
    return <Shell locale={locale} active="settings" project={selected} projects={projects ?? []}>
      {flash}<Environment locale={locale} env={readiness} company={company} byok={byok} />
    </Shell>;
  }
  if (!projects) redirect(url(locale, "settings"));
  if (group === "projects" && parts.length === 1) {
    const workspaces = await listWorkspaces(db());
    if (!workspaces.length) redirect(workspaceConnectionsUrl(locale));
    const workspace = workspaces.find((id) => id === query.workspace);
    return <Shell locale={locale} active="projects" projects={projects} workspace={workspace}>
      {flash}<Projects locale={locale} projects={projects} workspaces={workspaces} workspace={workspace} provider={one(query.provider)} />
    </Shell>;
  }
  if (group === "workspaces" && parts.length === 1) {
    return <Shell locale={locale} active="providers" projects={projects}>
      {flash}<WorkspaceList locale={locale} projects={projects} workspaces={await listWorkspaces(db())} />
    </Shell>;
  }
  if (group === "workspaces" && id && validId(id) && view === "connections" && parts.length === 3) {
    if (!(await listWorkspaces(db())).includes(id)) notFound();
    const workspaceProject = projects.find((project) => project.workspace_id === id);
    const provider = query.provider === "openai" && query.auth === "chatgpt" ? "openai-chatgpt" : one(query.provider);
    if (workspaceProject) {
      const target = url(locale, "providers", workspaceProject.id);
      redirect(provider && isProviderId(provider) ? `${target}?type=${providers[provider].capability}&provider=${provider}` : target);
    }
    return <Shell locale={locale} active="providers" workspace={id} projects={projects}>
      {flash}<WorkspaceConnections locale={locale} workspace={id} selected={provider} type={one(query.type)} allowChatgptPreview={localOAuthPreview()}
        company={company} connections={await listWorkspaceConnections(db(), id)} />
    </Shell>;
  }
  if (group !== "projects" || !id || !validId(id) || parts.length > 3 ||
      (view && view !== "providers" && view !== "keys" && view !== "usage")) notFound();
  const section: Section = view as Section ?? "overview";
  const filters = section === "usage" ? readUsageFilter(query) : {};
  let details: Awaited<ReturnType<typeof projectDetails>>;
  try { details = await projectDetails(db(), id, filters); }
  catch (error) { if (error instanceof ConsoleNotFound) notFound(); throw error; }
  const [connections, workspaceConnections] = section === "providers" ? await Promise.all([
    listCompanyConnections(db(), id, true), listWorkspaceConnections(db(), details.project.workspace_id),
  ]) : [[], []];
  const allowChatgptPreview = localOAuthPreview();
  const chatgpt = section === "providers" && (query.provider === "openai-chatgpt" ||
    query.provider === "openai" && query.auth === "chatgpt" ||
    typeof query.model === "string" && details.routes.some((route) => route.id === query.model && route.provider === "openai-chatgpt"));
  const planModels = chatgpt && allowChatgptPreview ? await chatgptInventory(db(), id).catch(() => []) : [];
  return <Shell locale={locale} active={section} project={id} projects={projects}>
    {flash}
    {section === "overview" && <Overview locale={locale} data={details} />}
    {section === "providers" && <Routing locale={locale} data={details} connections={connections} workspaceConnections={workspaceConnections} company={company} byok={byok}
      type={one(query.type)} selected={one(query.provider)} model={one(query.model)} chatgpt={chatgpt} allowChatgptPreview={allowChatgptPreview}
      connection={one(query.connection)} planModels={planModels} />}
    {section === "keys" && <Keys locale={locale} data={details} apiBase={configuredApiBase()} byok={byok} />}
    {section === "usage" && <Usage locale={locale} data={details} filters={filters} />}
  </Shell>;
}
