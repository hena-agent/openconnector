import { listCompanyConnections, listProjects, listWorkspaceConnections, listWorkspaceModels, listWorkspaces, projectDetails, workspaceBalances, ConsoleNotFound } from "@connector/api/console-store";
import { notFound, redirect } from "next/navigation";
import { accessOnly, authenticated, canStoreCompany, configuredApiBase, db, environment, inviteMode, localMode, requireScope, requireSession, userSession, validId, vault, workspaceRoles } from "../../../lib/server";
import { isLocale, url, words, workspaceConnectionsUrl } from "../../../lib/locale";
import { BudgetNotice, Environment, Keys, Login, Overview, Projects, Routing, Shell, Usage, Flash, WorkspaceList } from "../../../components/console";
import type { Section } from "../../../lib/locale";
import { readUsageFilter } from "../../../lib/usage";
import { localOAuthPreview } from "../../../lib/origin";
import { chatgptInventory, chatgptWorkspaceInventory } from "@connector/api/chatgpt-connections";
import { consoleHref, maximumPasswordLength, minimumPasswordLength, signupEnabled } from "../../../lib/auth";
import { savePassword } from "../../../lib/password-actions";
import { ResetPassword } from "../../../components/reset-password";
import { pendingInvitations, workspaceTeam } from "../../../lib/members";
import { ConfirmLogin } from "../../../components/confirm-login";
import { Invitations, Team } from "../../../components/members";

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
  const hosted = inviteMode();
  if (hosted && group === "verify" && parts.length === 1) {
    return <ConfirmLogin locale={locale} endpoint={consoleHref("/api/auth/confirm")} />;
  }
  if (hosted && group === "reset-password" && parts.length === 1) {
    return <ResetPassword locale={locale} minimum={minimumPasswordLength} maximum={maximumPasswordLength} />;
  }
  if ((group === "login" || group === "signup" || group === "forgot-password") && parts.length === 1) {
    const registering = group === "signup";
    if (registering && !signupEnabled()) notFound();
    if (group === "forgot-password" && !hosted) notFound();
    if (await authenticated()) redirect(`/${locale}`);
    if (accessOnly() || localMode()) notFound();
    const error = one(query.error);
    return <Login locale={locale} error={hosted && error && !["invalid", "password", "rate"].includes(error) ? "link" : error}
      notice={one(query.notice)} mode={group} />;
  }
  await requireSession(locale);
  const session = await userSession();
  if (hosted && !session?.user.emailVerified) notFound();
  const roles = session ? await workspaceRoles(session.user.id) : undefined;
  const scoped = roles ? [...roles.keys()] : undefined;
  const projects = hosted ? await listProjects(db(), scoped ?? []) : await listProjects(db()).catch(() => null);
  const flash = <Flash locale={locale} error={one(query.error)} notice={one(query.notice)} />;
  if (session && group === "account" && parts.length === 1) {
    const t = words(locale);
    const { rowCount } = await db().query(`SELECT 1 FROM console_accounts
      WHERE "userId"=$1 AND "providerId"='credential' AND password IS NOT NULL`, [session.user.id]);
    return <Shell locale={locale} active="settings" projects={projects ?? []}>
      <section className="panel compact">
        <h1>{t("계정", "Account")}</h1><p>{session.user.email}</p>
        {flash}
        <form action={savePassword.bind(null, locale)} className="form">
          {Boolean(rowCount) && <label>{t("현재 비밀번호", "Current password")}<input type="password" name="currentPassword" autoComplete="current-password" maxLength={maximumPasswordLength} required /></label>}
          <label>{t("새 비밀번호", "New password")}<input type="password" name="newPassword" autoComplete="new-password" minLength={minimumPasswordLength} maxLength={maximumPasswordLength} required /></label>
          <label>{t("새 비밀번호 확인", "Confirm new password")}<input type="password" name="confirmation" autoComplete="new-password" minLength={minimumPasswordLength} maxLength={maximumPasswordLength} required /></label>
          <button className="primary">{t("비밀번호 저장", "Save password")}</button>
        </form>
      </section>
    </Shell>;
  }
  if (session && (group === "invitations" && parts.length === 1 || !group && !scoped?.length)) {
    return <Shell locale={locale} active="providers" projects={projects ?? []}>
      <Invitations locale={locale} invitations={await pendingInvitations(session.user.email)} />
    </Shell>;
  }
  if (hosted && group === "workspaces" && id && validId(id) && view === "members" && parts.length === 3) {
    await requireScope(locale, { workspace: id }, "owner");
    return <Shell locale={locale} active="providers" projects={projects ?? []} workspace={id} canManageProviders>
      <Team locale={locale} workspace={id} team={await workspaceTeam(id)} error={one(query.error)} notice={one(query.notice)} />
    </Shell>;
  }
  if (!group) {
    if (!projects) redirect(url(locale, "settings"));
    const first = projects[0]?.id;
    if (first) redirect(url(locale, "overview", first));
    if (hosted) redirect(url(locale, "projects"));
    const workspaces = await listWorkspaces(db());
    redirect(workspaceConnectionsUrl(locale, workspaces.length === 1 ? workspaces[0] : undefined));
  }
  const company = canStoreCompany();
  const byok = Boolean(vault());
  if (group === "settings" && parts.length === 1) {
    if (hosted) notFound();
    const selected = projects?.find((project) => project.id === query.project)?.id;
    const readiness = await environment().catch(() => undefined);
    return <Shell locale={locale} active="settings" project={selected} projects={projects ?? []}>
      {flash}<Environment locale={locale} env={readiness} company={company} byok={byok} />
    </Shell>;
  }
  if (!projects) redirect(url(locale, "settings"));
  if (group === "projects" && parts.length === 1) {
    const workspaces = scoped ?? await listWorkspaces(db());
    if (!workspaces.length) redirect(hosted ? `/${locale}/invitations` : workspaceConnectionsUrl(locale));
    const workspace = workspaces.find((id) => id === query.workspace);
    const shown = hosted && workspace ? projects.filter(p => p.workspace_id === workspace) : projects;
    const writable = workspaces.filter(workspace => !hosted || roles?.get(workspace) === "owner" || roles?.get(workspace) === "admin");
    const create = query.create === "1" || !!query.provider || !shown.length;
    const balances = create ? await workspaceBalances(db(), writable) : [];
    return <Shell locale={locale} active="projects" projects={projects} workspace={workspace}
      canManageProviders={!hosted || Boolean(workspace && roles?.get(workspace) === "owner")}>
      {flash}<Projects locale={locale} projects={shown} workspace={workspace} writable={writable} provider={one(query.provider)} create={create}
        budgets={Object.fromEntries(balances.map(({ id, remaining }) => [id, { remaining, editable: !hosted || roles?.get(id) === "owner" }]))} />
    </Shell>;
  }
  if (group === "workspaces" && parts.length === 1) {
    return <Shell locale={locale} active="providers" projects={projects}>
      {flash}<WorkspaceList locale={locale} projects={projects} workspaces={scoped ?? await listWorkspaces(db())} roles={roles} />
    </Shell>;
  }
  if (group === "workspaces" && id && validId(id) && view === "connections" && parts.length === 3) {
    if (hosted ? roles?.get(id) !== "owner" : !(await listWorkspaces(db())).includes(id)) notFound();
    const provider = query.provider === "openai" && query.auth === "chatgpt" ? "openai-chatgpt" : one(query.provider);
    const [workspaceConnections, routes, planModels] = await Promise.all([
      listWorkspaceConnections(db(), id), listWorkspaceModels(db(), id),
      provider === "openai-chatgpt" ? chatgptWorkspaceInventory(db(), id).catch(() => []) : Promise.resolve([]),
    ]);
    return <Shell locale={locale} active="providers" workspace={id} projects={projects} canManageProviders>
      {flash}<Routing locale={locale} workspace={id} projects={projects.filter((project) => project.workspace_id === id)}
        routes={routes} selected={provider} type={one(query.type)} model={one(query.model)}
        allowChatgpt localChatgpt={localOAuthPreview()} chatgpt={provider === "openai-chatgpt"}
        planModels={planModels} connection={one(query.connection)} byok={false} company={company} workspaceConnections={workspaceConnections}
        connections={workspaceConnections.map((entry) => ({ ...entry, shared: false, workspace_available: true }))} />
    </Shell>;
  }
  if (group !== "projects" || !id || !validId(id) || parts.length > 3 ||
      (view && view !== "providers" && view !== "keys" && view !== "usage")) notFound();
  const section: Section = view as Section ?? "overview";
  const role = roles && roles.get(projects.find(project => project.id === id)?.workspace_id ?? "");
  const canWrite = !hosted || role === "owner" || role === "admin";
  const owner = !hosted || role === "owner";
  if (hosted && (!role || (section === "providers" && !owner) || (section === "keys" && !canWrite))) notFound();
  const filters = section === "usage" ? readUsageFilter(query) : {};
  let details: Awaited<ReturnType<typeof projectDetails>>;
  try { details = await projectDetails(db(), id, filters); }
  catch (error) { if (error instanceof ConsoleNotFound) notFound(); throw error; }
  const [connections, workspaceConnections] = section === "providers" ? await Promise.all([
    listCompanyConnections(db(), id, true), listWorkspaceConnections(db(), details.project.workspace_id),
  ]) : [[], []];
  const allowChatgpt = true;
  const chatgpt = section === "providers" && (query.provider === "openai-chatgpt" ||
    query.provider === "openai" && query.auth === "chatgpt" ||
    typeof query.model === "string" && details.routes.some((route) => route.id === query.model && route.provider === "openai-chatgpt"));
  const planModels = chatgpt ? await chatgptInventory(db(), id).catch(() => []) : [];
  return <Shell locale={locale} active={section} project={id} projects={projects} canWrite={canWrite} canManageProviders={owner}>
    {flash}
    {section !== "usage" && <BudgetNotice locale={locale} data={details} owner={owner} />}
    {section === "overview" && <Overview locale={locale} data={details} canWrite={canWrite} canManageProviders={owner} />}
    {section === "providers" && <Routing locale={locale} routes={details.routes} workspace={details.project.workspace_id} project={id}
      connections={connections} workspaceConnections={workspaceConnections} company={company} byok={byok}
      type={one(query.type)} selected={one(query.provider)} model={one(query.model)} chatgpt={chatgpt} allowChatgpt
      localChatgpt={localOAuthPreview()} connection={one(query.connection)} planModels={planModels} />}
    {section === "keys" && <Keys locale={locale} data={details} apiBase={configuredApiBase()} byok={byok} canManageProviders={owner} />}
    {section === "usage" && <Usage locale={locale} data={details} filters={filters} projectBudget={owner} workspaceBudget={owner} />}
  </Shell>;
}
