import Link from "next/link";
import { LocalTime } from "./local-time";
import { KeyMenu } from "./key-menu";
import { AudioLines, Blocks, Cable, ChartNoAxesColumn, ChevronDown, ChevronRight, Folder, Image as ImageIcon, KeyRound, LayoutDashboard, ListChecks, LogOut, Menu, MessageSquare, Pencil, Plus, Settings2, SquareStack, Star, Unplug, type LucideIcon } from "lucide-react";
import { RowAction, RowMenu, RowMenuItem } from "./row-menu";
import type { CompanyConnection, ConsoleRoute, ProjectSummary, UsageFilter, listWorkspaceConnections, projectDetails } from "@connector/api/console-store";
import { decisionModels, isDecisionProvider, isProviderId, jevInputRate, qualifiedTextModelId, supportedModelIds, supportsCapability, supportsWorkloadIdentity, type Capability, type ProviderId } from "@connector/api/provider-catalog";
import type { ConsoleEnvironment } from "@connector/api/console-environment";
import { addInitialWorkspace, addProject, changeWorkspaceModel, connectChatgpt, editWorkspaceConnection, login, logout, removeChatgptSession, removeWorkspaceChatgptSession, renameProjectOAuthConnection, saveConnection, shareConnection, signup, update, useProjectModelInWorkspace } from "../lib/actions";
import { signupEnabled } from "../lib/auth";
import { loginWithPassword, requestPasswordReset } from "../lib/password-actions";
import { capabilities, capabilityLabels, dollars, isCapability, labels, providers, sections, url, words, workspaceConnectionsUrl, type Locale, type Section } from "../lib/locale";
import IssueKey from "./issue-key";
import { FilterPicker, LanguagePicker, ProjectSwitcher, ProviderPicker, WorkspacePicker } from "./pickers";
import { QuickStart } from "./quick-start";
import { CopyExample } from "./copy-example";
import { DeleteModel } from "./delete-model";
import { ChatGPTDeviceLogin } from "./chatgpt-device";
import { chatgptImageModel } from "@connector/api/provider-catalog";
import { requestStates } from "../lib/usage";
import { accessOnly, inviteMode, localMode, type WorkspaceRole } from "../lib/server";

type Data = Awaited<ReturnType<typeof projectDetails>>;
type WorkspaceConnection = Awaited<ReturnType<typeof listWorkspaceConnections>>[number];
type Localized = { locale: Locale };
const short = (value: string) => value.slice(0, 8);
const nameOf = (project: ProjectSummary) => project.name || short(project.id);
const icons: Record<Section, LucideIcon> = { overview: LayoutDashboard, projects: Folder, providers: Blocks, keys: KeyRound, usage: ChartNoAxesColumn, settings: Settings2 };
function Title({ title, desc, tag }: { title: string; desc: string; tag?: string }) {
  return <header className="title">{tag && <p className="kicker">{tag}</p>}<h1>{title}</h1><p>{desc}</p></header>;
}
export function Shell({ locale, projects, project, workspace, active, children, canWrite = true, canManageProviders = !inviteMode() }: Localized & {
  projects: ProjectSummary[]; project?: string; workspace?: string; active: Section; children: React.ReactNode;
  canWrite?: boolean; canManageProviders?: boolean;
}) {
  const t = words(locale);
  const menu = labels(locale);
  const workspaceId = workspace ?? projects.find((entry) => entry.id === project)?.workspace_id;
  const hosted = inviteMode();
  const nav = <nav aria-label={t("사이드 메뉴", "Sidebar")}>
        <p className="kicker">{t("관리", "MANAGE")}</p>
        {hosted && <Link className="nav-item" href={`/${locale}/workspaces`}>
          <SquareStack size={18} strokeWidth={1.75} aria-hidden="true" />{t("워크스페이스", "Workspaces")}
        </Link>}
        {sections.filter(section => !hosted || (section !== "settings" &&
          (section !== "keys" || canWrite) && (section !== "providers" || canManageProviders))).map((section) => {
          const unavailable = !project && section !== "projects" && section !== "settings" && section !== "providers";
          const href = section === "providers" ? workspaceConnectionsUrl(locale, workspaceId) : url(locale, section, project);
          const Icon = icons[section];
          const content = <><Icon size={18} strokeWidth={1.75} aria-hidden="true" />{menu[section]}</>;
          return unavailable
            ? <span className="nav-item disabled" key={section}>{content}</span>
            : <Link className="nav-item" key={section} href={href} aria-current={active === section ? "page" : undefined}>
              {content}</Link>;
        })}
      </nav>;
  return <div className="shell">
    <aside className="sidebar">
      <Link className="brand" href={`/${locale}`}><span className="brand-icon"><Cable size={20} aria-hidden="true" /></span><span>OpenConnector<small>{t("운영 콘솔", "Admin console")}</small></span></Link>
      {nav}
      <div className="mobile-nav" key={`${locale}:${active}:${project ?? workspaceId}`}>
        <button popoverTarget="mobile-navigation" aria-label={`${menu[active]} · ${t("메뉴", "Menu")}`}><span>{menu[active]}</span><Menu size={18} /></button>
        <div id="mobile-navigation" popover="auto">{nav}</div>
      </div>
      <p className="sidebar-footer"><i />{hosted ? t("초대 전용", "Invite only") : t("로컬 전용", "Local only")}</p>
    </aside>
    <div className="workspace">
      <header className="topbar">
        <ProjectSwitcher locale={locale} selected={project} allHref={url(locale, "projects")}
           options={projects.map((p) => ({ id: p.id, label: nameOf(p), href: url(locale, hosted || active === "projects" ? "overview" : active, p.id) }))} />
        <div className="top-actions">
          <LanguagePicker locale={locale} />
          {hosted && <Link href={`/${locale}/account`}>{t("계정", "Account")}</Link>}
           {!localMode() && (accessOnly()
            ? <a className="logout" href="/cdn-cgi/access/logout" aria-label={t("Access 로그아웃", "Log out of Access")} title={t("Access 로그아웃", "Log out of Access")}><LogOut size={16} /><span>{t("Access 로그아웃", "Log out of Access")}</span></a>
             : <form action={logout.bind(null, locale)}><button className="logout" aria-label={t("로그아웃", "Log out")} title={t("로그아웃", "Log out")}><LogOut size={16} /><span>{t("로그아웃", "Log out")}</span></button></form>)}
        </div>
      </header>
      <main className="content" id="main" tabIndex={-1}>{children}</main>
    </div>
  </div>;
}
export function Flash({ locale, error, notice }: Localized & { error?: string; notice?: string }) {
  const t = words(locale);
  const messages: Record<string,string> = {
    credentials:t("관리자 토큰을 확인하세요.","Check the administrator token."), rate:t("잠시 후 다시 시도하세요.","Try again in a minute."),
    password: t("이메일 또는 비밀번호를 확인하세요.", "Check your email address and password."),
    "password-save": t("비밀번호를 변경하지 못했습니다. 현재 비밀번호를 확인하거나 다시 로그인하세요.", "Could not save the password. Check your current password or sign in again."),
    "password-format": t("새 비밀번호는 12자 이상이어야 하며 두 입력이 일치해야 합니다.", "Use at least 12 characters and enter the same new password twice."),
    link: t("로그인 링크가 만료되었거나 이미 사용되었습니다. 새 링크를 요청하세요.", "This sign-in link expired or was already used. Request a new one."),
    invite: t("초대를 보낼 수 없습니다. 이미 팀원이거나 최근에 보낸 초대인지 확인하세요.", "Could not send an invitation. Check for an existing member or a recently sent invitation."),
    mail: t("초대는 저장되었지만 메일을 보내지 못했습니다. 잠시 후 다시 보내세요.", "The invitation was saved but email delivery failed. Try sending it again shortly."),
    invalid:t("필수 값, 숫자 및 별칭 형식을 확인하세요.","Check the required values, numbers, and alias format."),
    encryption:t("공급자 API 키를 저장할 암호화 설정이 없습니다.","Provider API key encryption is not configured."),
    "key-required":t("이 프로젝트의 첫 공급자 연결에는 API 키가 필요합니다.","Enter an API key to set up this provider for the first time."),
    conflict:t("이미 사용 중인 모델 ID 또는 별칭입니다.","That model ID or alias is already in use."),
    vault:t("BYOK 보관소에 연결할 수 없습니다.","The BYOK vault is unavailable."),
    stale:t("설정이 변경되었습니다. 새로고침 후 다시 시도하세요.","The settings have changed. Refresh and try again."),
    "byok-default":t("기본 모델에 BYOK가 연결되어 있습니다. 운영 계정으로 전환한 뒤 다시 시도하세요.","Switch the current default to the managed account and try again."),
    "shared-connection":t("공유 연결은 직접 교체할 수 없습니다. 새 연결을 등록한 뒤 모델에서 선택하세요.",
      "A shared connection cannot be rotated here. Add a new connection and select it on your models."),
    missing:t("프로젝트 또는 연결을 찾을 수 없습니다.","The project or connection was not found."),
    "provider-key-rejected": t("공급자가 API 키를 거부했습니다. 입력한 키를 확인하세요.", "The provider rejected this API key. Check the key and try again."),
    "chatgpt-denied":t("ChatGPT 로그인을 취소했습니다.","ChatGPT sign-in was canceled."),
    "chatgpt-failed":t("ChatGPT 연결을 완료하지 못했습니다. 플랜 사용 권한과 콘솔 설정을 확인한 뒤 다시 시도하세요.",
      "Could not connect ChatGPT. Check plan permission and console settings, then try again."),
  };
  if (error) return <p className="alert" role="alert">{Object.hasOwn(messages, error) ? messages[error] : t("작업을 완료하지 못했습니다.","The action could not be completed.")}</p>;
  const notices: Record<string, string> = {
    invited: t("초대 메일을 보냈습니다.", "Invitation email sent."),
    link: t("초대받은 주소라면 로그인 링크를 보냈습니다.", "If this address has access, you’ll receive a sign-in link."),
    "reset-link": t("계정에 접근할 수 있는 주소라면 재설정 링크를 받을 수 있습니다.", "If this address has access, you’ll receive a reset link."),
    "password-saved": t("비밀번호를 저장했습니다.", "Your password was saved."),
    "signup-link": t("이메일을 확인해 주세요. 인증 링크를 열면 가입을 완료할 수 있습니다.", "Check your email for a link to finish signing up."),
    "project-created": t("프로젝트를 만들었습니다. 공급자를 연결하세요.","Project created. Connect your first provider."),
    "connection-created": t("연결을 추가했습니다. 모델에서 이 연결을 선택하세요.", "Connection added. Select it when adding a model."),
    "connection-rotated": t("연결 키를 교체했습니다.", "Connection key rotated."),
    "model-deleted": t("모델 설정을 삭제했습니다.", "Model removed."),
    "chatgpt-connected": t("ChatGPT에 연결했습니다. 계정에서 사용할 모델을 선택하세요.", "ChatGPT connected. Choose a model from this account."),
    "chatgpt-disconnected": t("ChatGPT 연결을 해제했습니다.", "ChatGPT disconnected."),
    "chatgpt-revocation-unconfirmed": t("로컬 연결을 해제했습니다. 원격 철회는 확인하지 못했으니 ChatGPT 설정에서 앱을 제거하세요.",
      "Disconnected locally. Remote revocation was not confirmed; remove the app in ChatGPT settings."),
    "connection-shared": t("이제 같은 워크스페이스의 프로젝트에서 이 연결을 선택할 수 있습니다.",
      "Projects in this workspace can now select this connection."),
    "model-published": t("기존 키로 이 모델을 워크스페이스에 추가했습니다.", "This model is now available in the workspace using its existing connection."),
  };
  return notice ? <p className="notice" role="status">{Object.hasOwn(notices, notice) ? notices[notice] : t("변경 사항을 저장했습니다.","Changes saved.")}</p> : null;
}
export function Login({ locale, error, notice, mode = "login" }: Localized & {
  error?: string; notice?: string; mode?: "login" | "signup" | "forgot-password";
}) {
  const t = words(locale);
  const hosted = inviteMode();
  const registering = mode === "signup";
  const resetting = mode === "forgot-password";
  const showPassword = hosted && mode === "login";
  const emailLogin = signupEnabled()
    ? t("계정 또는 초대에 사용한 이메일을 입력하세요.", "Use the email address from your account or invitation.")
    : t("초대받은 이메일로 로그인 링크를 받으세요.", "Request a sign-in link for your invited email address.");
  return <main className="login" id="main"><div className="login-top"><span className="brand">OpenConnector</span><LanguagePicker locale={locale} /></div>
    <section className="panel login-panel">
      <Title title={registering ? t("회원가입", "Sign up") : resetting ? t("비밀번호 재설정", "Reset password")
        : t("운영 콘솔 로그인", "Sign in to the console")}
        desc={registering ? t("이메일 인증 후 계정에서 비밀번호를 설정할 수 있습니다.", "Verify your email, then set a password in your account.")
          : resetting ? t("계정 이메일로 재설정 링크를 받으세요.", "Request a reset link for your account email.") : hosted
          ? emailLogin : t("로컬 관리자 토큰으로 로그인하세요.", "Use your local administrator token.")} />
      <Flash locale={locale} error={error} notice={notice} />
      {showPassword && <form action={loginWithPassword.bind(null, locale)} className="form" aria-label={t("비밀번호 로그인", "Password sign-in")}>
        <label>{t("계정 이메일", "Account email")}<input name="email" type="email" required autoComplete="username" maxLength={254} /></label>
        <label>{t("비밀번호", "Password")}<input name="password" type="password" autoComplete="current-password" required maxLength={128} /></label>
        <button className="primary">{t("로그인", "Sign in")}</button>
        <Link href={`/${locale}/forgot-password`}>{t("비밀번호를 잊으셨나요?", "Forgot your password?")}</Link>
      </form>}
      <form action={(registering ? signup : resetting ? requestPasswordReset : login).bind(null, locale)} className="form"
        aria-label={showPassword ? t("이메일 링크 로그인", "Email link sign-in") : undefined}>
        {hosted ? <label>{t("이메일", "Email")}<input name="email" type="email" required autoComplete="email" maxLength={254} /></label>
          : <label>{t("관리자 토큰", "Administrator token")}<input name="token" type="password" required autoComplete="current-password" /></label>}
        <button className={showPassword ? undefined : "primary"}>{registering ? t("가입 링크 보내기", "Send sign-up link")
          : resetting ? t("재설정 링크 보내기", "Send reset link")
            : hosted ? t("로그인 링크 보내기", "Send sign-in link") : t("로그인", "Sign in")}</button>
      </form>
      {(registering || resetting || signupEnabled()) && <p>
        {registering || resetting ? <Link href={`/${locale}/login`}>{t("로그인으로 돌아가기", "Back to sign-in")}</Link>
          : <Link href={`/${locale}/signup`}>{t("회원가입", "Sign up")}</Link>}
      </p>}
    </section>
  </main>;
}
export function Projects({ locale, projects, budgets, workspace, provider, create, writable }: Localized & {
  projects: ProjectSummary[]; budgets: Record<string, { remaining: string; editable: boolean }>; workspace?: string; provider?: string; create: boolean; writable: string[];
}) {
  const t = words(locale);
  const hosted = inviteMode();
  const canCreate = !hosted || writable.length > 0;
  return <><Title title={t("프로젝트", "Projects")} desc={t("프로젝트마다 모델, API 키, 예산을 따로 관리합니다.", "Manage models, API keys, and budgets separately for each project.")} />
      <section className="panel"><div className="section-heading"><h2>{t("프로젝트 목록", "Project list")}</h2>
        {canCreate && <Link className="button-link primary" href={`?create=1${workspace ? `&workspace=${workspace}` : ""}${provider && isProviderId(provider) ? `&provider=${provider}` : ""}#new-project`}><Plus size={16} />{t("프로젝트 추가", "Add project")}</Link>}</div>
      {projects.length ? <ul className="rows">{projects.map((p) => <li key={p.id}><Link className="project-name" href={url(locale,"overview",p.id)}><Folder size={16} />{nameOf(p)}</Link>
         {!hosted && <RowMenu label={`${t("프로젝트 관리", "Manage project")}: ${nameOf(p)}`}><RowMenuItem asChild><Link href={workspaceConnectionsUrl(locale, p.workspace_id)}><Blocks />{labels(locale).providers}</Link></RowMenuItem></RowMenu>}
      </li>)}</ul> : <p className="empty">{t("등록된 프로젝트가 없습니다.", "No projects yet.")}</p>}</section>
       {canCreate && (create || !projects.length) && <section className="panel compact" id="new-project"><h2>{t("새 프로젝트", "New project")}</h2><form action={addProject.bind(null, locale)} className="form">
        {provider && isProviderId(provider) && <input type="hidden" name="provider" value={provider} />}
        <label>{t("프로젝트 이름", "Project name")}<input name="name" maxLength={80} required /></label>
         <WorkspacePicker key={workspace ?? writable[0]} locale={locale} budgets={budgets} workspaces={writable} workspace={workspace && writable.includes(workspace) ? workspace : undefined} allowNew={!hosted} />
        <button className="primary">{t("프로젝트 만들기", "Create project")}</button>
      </form></section>}</>;
}

export function WorkspaceList({ locale, projects, workspaces, roles }: Localized & {
  projects: ProjectSummary[]; workspaces: string[]; roles?: Map<string, WorkspaceRole>;
}) {
  const t = words(locale);
  const members = Map.groupBy(projects, (project) => project.workspace_id);
  if (roles) return <section className="panel">
    <h1>{t("워크스페이스", "Workspaces")}</h1>
    <Link href={`/${locale}/invitations`}>{t("받은 초대", "My invitations")}</Link>
    <ul className="rows">{workspaces.map(id => <li key={id}>
      <Link href={`/${locale}/projects?workspace=${id}`}><code>{short(id)}</code></Link>
      {roles.get(id) === "owner" && <>
        <Link href={workspaceConnectionsUrl(locale, id)}>{t("공급자 및 모델", "Providers & models")}</Link>
        <Link href={`/${locale}/workspaces/${id}/members`}>{t("팀원 관리", "Team members")}</Link>
      </>}
    </li>)}</ul>
  </section>;
  return <>
    <Title title={labels(locale).providers}
      desc={t("회사 API 키는 워크스페이스에 한 번 등록하고, 같은 워크스페이스의 프로젝트에서 골라 씁니다.",
        "Register company API keys once per workspace and select them in projects within that workspace.")} />
    {workspaces.length ? <section className="panel">
      <h2>{t("워크스페이스 선택", "Choose a workspace")}</h2>
      <ul className="rows">{workspaces.map((id) => <li key={id}>
        <span><code>{short(id)}</code> · {members.get(id)?.map(nameOf).join(", ") || t("프로젝트 없음", "No projects")}</span>
        <Link href={workspaceConnectionsUrl(locale, id)}>{t("연결 관리", "Manage connections")}</Link>
      </li>)}</ul>
    </section> : <section className="panel">
      <h2>{t("첫 워크스페이스를 만들어 시작하세요", "Create your first workspace")}</h2>
      <p>{t("회사 API 키를 등록한 뒤, 이 워크스페이스에 프로젝트를 추가할 수 있습니다.",
        "Register your company API keys, then add projects to this workspace.")}</p>
      <form action={addInitialWorkspace.bind(null, locale)}>
        <button className="primary">{t("기본 워크스페이스 만들기", "Create default workspace")}</button>
      </form>
    </section>}
  </>;
}
function remaining(limit: string, calculated: string, reserved: string) {
  const result = BigInt(limit) - BigInt(calculated) - BigInt(reserved);
  return dollars(result > 0n ? result : 0n);
}
export function BudgetNotice({ locale, data, owner }: Localized & { data: Data; owner: boolean }) {
  const t = words(locale);
  const workspaceBlocked = BigInt(data.spend.workspace_settled) + BigInt(data.spend.workspace_reserved) >= BigInt(data.project.workspace_budget);
  const projectBlocked = BigInt(data.spend.settled) + BigInt(data.spend.reserved) >= BigInt(data.project.project_budget);
  if (!workspaceBlocked && !projectBlocked) return null;
  return <p className="alert">
      {workspaceBlocked && t("워크스페이스 잔액이 $0입니다. ", "Workspace balance is $0. ")}
      {projectBlocked && t("프로젝트 잔액이 $0입니다. ", "Project balance is $0. ")}
      {t("모든 새 AI 요청이 차단됩니다. ", "All new AI requests are blocked. ")}
      <Link href={url(locale, "usage", data.project.id)}>{owner ? t("예산 변경", "Edit budgets") : t("예산 확인", "View budgets")}</Link>
    </p>;
}
export function Overview({ locale, data, canWrite = true, canManageProviders = true }: Localized & {
  data: Data; canWrite?: boolean; canManageProviders?: boolean;
}) {
  const t = words(locale);
  const project = data.project.id;
  const routes = data.routes.filter(r => r.is_default);
  const activeKeys = data.keys.filter(k => !k.revoked_at).length;
  const recent = data.usage.filter(r => r.state === "unconfirmed" || r.state === "not_sent").slice(0,5);
  return <><Title title={nameOf(data.project)} tag={t("프로젝트 개요", "PROJECT OVERVIEW")} desc={t("연결 상태와 남은 예산을 확인하세요.", "Check model connections and remaining budget.")} />
    <div className="metrics">
       {!canManageProviders ? <div><span>{t("사용 가능한 기본 모델", "Available defaults")}</span><strong>{routes.filter(r => !r.disabled_at).length}<small> / 3</small></strong></div>
         : <Link href={url(locale, "providers", project)}><span>{t("사용 가능한 기본 모델", "Available defaults")}</span><strong>{routes.filter(r => !r.disabled_at).length}<small> / 3</small></strong></Link>}
      <Link href={url(locale, "usage", project)}><span>{t("이번 달 남은 운영 예산", "Monthly budget remaining")}</span><strong>{remaining(data.project.project_budget, data.spend.settled, data.spend.reserved)}</strong></Link>
       {canWrite && <Link href={url(locale, "keys", project)}><span>{t("표시된 활성 API 키", "Active keys in list")}</span><strong>{activeKeys}</strong></Link>}
    </div>
     {canManageProviders && (!routes.length || !activeKeys) ? <section className="panel"><h2>{t("시작하기", "Get started")}</h2>
      <ol className="setup"><li>{t("프로젝트 만들기 완료", "Project created")}</li><li><Link href={url(locale, "providers", project)}>{t("공급자 연결 및 기본 모델 설정", "Connect a provider and set a default")}</Link></li><li><Link href={url(locale, "keys", project)}>{t("프로젝트 API 키 발급", "Issue a project API key")}</Link></li></ol>
    </section> : null}
    <section className="panel"><h2>{t("확인이 필요한 최근 요청", "Recent requests to review")}</h2>
      {recent.length ? <ul className="rows">{recent.map(r => <li key={r.id}><Link href={url(locale,"usage",project)}>{r.provider_model}</Link><LocalTime at={r.created_at} locale={locale} /></li>)}</ul>
      : <p className="empty">{t("최근 요청에 확인이 필요한 항목이 없습니다.", "No recent requests need review.")}</p>}</section>
     {canWrite && <section className="panel compact"><h2>{t("프로젝트 이름", "Project name")}</h2><form className="inline" action={update.bind(null,locale,project,"rename")}>
      <label>{t("이름", "Name")}<input name="name" defaultValue={data.project.name ?? ""} required maxLength={80} /></label><button>{t("이름 저장", "Save name")}</button>
     </form></section>}
  </>;
}

function Input({ label, name, value, optional, type = "text", max }: {
  label: string; name: string; value?: string | number | null; optional?: boolean; type?: string; max?: number;
}) {
  return <label>{label}<input name={name} type={type} defaultValue={value ?? undefined}
    required={!optional} min={type === "number" ? 1 : undefined} max={type === "number" ? max : undefined}
    maxLength={type === "password" ? 512 : undefined} autoComplete={type === "password" ? "new-password" : undefined} /></label>;
}
function rate(value?: string | null) { return value == null ? "" : dollars(value, false); }

function GoPolicy({ locale }: Localized) {
  return <label className="check"><input type="checkbox" name="go_extra_usage_off" value="yes" required />
    {words(locale)("OpenCode Console에서 Extra Usage를 껐습니다.", "I turned off Extra Usage in OpenCode Console.")}
  </label>;
}

function WorkspaceKeyForm({ locale, workspace, provider, project, capability }: Localized & {
  workspace: string; provider: ProviderId; project?: string; capability: Capability;
}) {
  const t = words(locale);
  return <form className="form connection-form" action={editWorkspaceConnection.bind(null, locale, workspace, provider, "add", project)}>
    <input type="hidden" name="capability" value={capability} />
    <Input label={t("연결 이름 (선택)", "Connection name (optional)")} name="name" optional />
    <Input label={`${providers[provider].name} API ${t("키", "key")}`} name="provider_key" type="password" />
    {provider === "opencode-go" && <GoPolicy locale={locale} />}
    <button className="primary">{t("연결 추가", "Add connection")}</button>
  </form>;
}

function WorkspaceConnectionActions({ locale, workspace, company, connection, project, capability, allowRotate = true }: Localized & {
  workspace: string; company: boolean; connection: WorkspaceConnection; project?: string; capability: Capability; allowRotate?: boolean;
}) {
  const t = words(locale);
  return <>
    <small>{t(`프로젝트 ${connection.project_count}개 · 모델 ${connection.model_count}개에서 사용 중`,
      `Used by ${connection.model_count} model(s) across ${connection.project_count} project(s)`)}</small>
    <details className="advanced"><summary>{t("이름 변경", "Rename")}</summary>
      <form className="form" action={editWorkspaceConnection.bind(null, locale, workspace, connection.provider, "rename", project)}>
        <input type="hidden" name="capability" value={capability} />
        <input type="hidden" name="connection_id" value={connection.id} />
        <Input label={t("연결 이름", "Connection name")} name="name" value={connection.name} />
        <button>{t("이름 저장", "Save name")}</button>
      </form>
    </details>
    {company && allowRotate && <details className="advanced"><summary>{t("API 키 교체", "Rotate API key")}</summary>
      <form className="form" action={editWorkspaceConnection.bind(null, locale, workspace, connection.provider, "rotate", project)}>
        <input type="hidden" name="capability" value={capability} />
        <input type="hidden" name="connection_id" value={connection.id} />
        <p className="help">{t("이 연결을 쓰는 모든 프로젝트 모델이 전환됩니다. 이미 대기 중인 작업은 새 키로 보내지 않습니다.",
          "All models using this connection switch together. Queued work is not sent with the new key.")}</p>
        {connection.models.length > 0 && <ul aria-label={t("영향받는 모델", "Affected models")}>{connection.models.map((model) =>
          <li key={model.id}>{model.project_name ?? (model.project ? short(model.project) : t("워크스페이스", "Workspace"))} · <code className="model-call-id">{model.alias}</code></li>)}</ul>}
        <Input label={t("새 API 키", "New API key")} name="provider_key" type="password" />
        {connection.provider === "opencode-go" && <GoPolicy locale={locale} />}
        <button>{t("키 교체 저장", "Save replacement key")}</button>
      </form>
    </details>}
  </>;
}

function CapabilityTabs({ locale, path, active, routes }: Localized & {
  path: string; active: Data["routes"][number]["capability"]; routes?: Data["routes"];
}) {
  const t = words(locale);
  const names = capabilityLabels(locale);
  return <nav className="capability-menu" aria-label={t("기능 유형", "Capability types")}>
    {capabilities.map((entry) => {
      const Icon = { chat: MessageSquare, image: ImageIcon, speech: AudioLines, decision: ListChecks }[entry];
      return <Link key={entry} href={`${path}?type=${entry}`} aria-current={active === entry ? "page" : undefined}>
      <Icon size={16} aria-hidden="true" />
      <strong>{names[entry]}</strong>
      {routes && <small className="sr-only">{routes.find((route) => route.capability === entry && route.is_default)?.alias ??
        t("기본 모델 미설정", "No default model")}</small>}
    </Link>; })}
  </nav>;
}

function OpenAIAuthTabs({ locale, typePath, plan }: Localized & { typePath: string; plan: boolean }) {
  const t = words(locale);
  return <nav className="auth-methods" aria-label={t("OpenAI 인증 방식", "OpenAI authentication")}>
    <Link aria-current={!plan ? "page" : undefined} href={`${typePath}&provider=openai`}>{t("OpenAI API 키", "OpenAI API key")}</Link>
    <Link aria-current={plan ? "page" : undefined} href={`${typePath}&provider=openai&auth=chatgpt`}>{t("ChatGPT로 로그인", "ChatGPT sign-in")}</Link>
  </nav>;
}

export function Routing({ locale, routes, workspace, project: pid, projects, connections, workspaceConnections,
  company, byok, type, selected, model, chatgpt, allowChatgpt, localChatgpt, connection, planModels }: Localized & {
  routes: ConsoleRoute[]; workspace: string; project?: string; projects?: ProjectSummary[];
  connections: CompanyConnection[]; workspaceConnections: WorkspaceConnection[]; company: boolean; byok: boolean; type?: string; selected?: string; model?: string;
  chatgpt: boolean; allowChatgpt: boolean; localChatgpt: boolean; connection?: string; planModels: { id: string; models: string[] | null }[];
}) {
  const t = words(locale);
  const workspacePath = workspaceConnectionsUrl(locale, workspace);
  const path = pid ? url(locale, "providers", pid) : workspacePath;
  const candidate = routes.find((route) => route.id === model && (!pid || !route.workspace_model));
  const selectedProvider = selected && isProviderId(selected) ? providers[selected] : undefined;
  const capability = type && isCapability(type) ? type : candidate?.capability ?? selectedProvider?.capability ?? "chat";
  const edit = candidate?.capability === capability ? candidate : undefined;
  const configured = routes.filter((route) => route.capability === capability);
  const defaultRoute = configured.find((route) => route.is_default);
  const allowed = Object.values(providers).filter((provider) => supportsCapability(provider.id, capability));
  const selectedId = selectedProvider && supportsCapability(selectedProvider.id, capability) ? selectedProvider.id : undefined;
  const chosen = allowed.find((provider) => provider.id === (edit?.provider ?? selectedId ?? defaultRoute?.provider)) ??
    allowed.find(provider => provider.id !== "openai-chatgpt") ?? allowed[0];
  const title = <Title title={labels(locale).providers} tag={!pid ? `${t("워크스페이스", "WORKSPACE")} · ${short(workspace)}` : undefined}
    desc={pid ? t("이 프로젝트에서 사용하는 모델과 기존 프로젝트 전용 설정입니다.",
      "View models used by this project and manage its existing project-specific settings.")
      : t("공급자 연결과 모델을 한 번 설정하면 이 워크스페이스의 프로젝트에서 사용할 수 있습니다.",
        "Set up provider connections and models once for projects in this workspace.")} />;
  const tabs = <CapabilityTabs locale={locale} path={path} active={capability} routes={routes} />;
  if (!chosen) return <>{title}{tabs}<p className="panel">{t("이 기능을 지원하는 공급자가 아직 없습니다.", "No provider supports this capability yet.")}</p></>;
  const { id: kind, prefix, pricing } = chosen;
  const decision = capability === "decision" && isDecisionProvider(kind) ? decisionModels[kind] : undefined;
  const planImage = capability === "image" && (chatgpt || kind === "openai-chatgpt");
  const plan = (capability === "chat" && chatgpt) || planImage;
  const kindId = plan ? "openai-chatgpt" : kind;
  const typePath = `${path}?type=${capability}`;
  const planPath = `${typePath}&provider=openai&auth=chatgpt`;
  const providerConnections = connections.filter((connection) => connection.provider === kindId);
  const available = providerConnections.filter((connection) => !connection.disabled_at);
  const requestedConnection = plan || !edit ? available.find((entry) => entry.id === connection)?.id : undefined;
  const selectedConnection = requestedConnection ?? (edit
    ? available.find((connection) => connection.id === edit.connection_id)?.id
    : plan ? available[0]?.id : available.length === 1 ? available[0].id : undefined);
  const models = planImage ? [chatgptImageModel] : planModels.find((entry) => entry.id === selectedConnection)?.models ?? [];
  const projectOnlyProvider = !pid && kind === "google-vertex";
  const defaultAction = pid ? update.bind(null, locale, pid, "default-model")
    : changeWorkspaceModel.bind(null, locale, workspace, "default");
  const saveAction = pid ? update.bind(null, locale, pid, "save-model")
    : changeWorkspaceModel.bind(null, locale, workspace, "save");
  const modelScope = pid ? { project: pid } : { workspace };
  const providerPath = plan ? planPath : `${typePath}&provider=${kind}`;
  const listPath = `${providerPath}${requestedConnection ? `&connection=${requestedConnection}` : ""}`;
  const addPath = `${listPath}&model=new#provider-form`;
  const editing = model === "new" || !!edit;
  const pickerPath = editing ? `${typePath}&model=new` : typePath;
  const providerControls = <div className="provider-controls">
    <ProviderPicker locale={locale} current={planImage ? kindId : plan ? "openai" : kind} options={allowed.filter((provider) => capability === "image" || provider.id !== "openai-chatgpt").map((provider) => ({
      id: provider.id, label: provider.name, href: `${pickerPath}&provider=${provider.id}`,
    }))} />
    {capability === "chat" && (kind === "openai" || plan) && <OpenAIAuthTabs locale={locale} typePath={pickerPath} plan={plan} />}
  </div>;
  return <>{title}{tabs}
      <section className="panel registry" aria-labelledby="configured-models-title">
        <div className="section-heading"><div>
          <h2 id="configured-models-title"><span>{t("등록된 모델", "Configured models")}</span> <span className="row-count" aria-hidden="true">{configured.length}</span></h2>
          <p className="help">{t("등록된 모델만 API로 호출할 수 있습니다.", "Only configured models can be called through the API.")}</p>
        </div><Link className="button-link primary" href={addPath}><Plus size={16} />{t("모델 추가", "Add model")}</Link></div>
        {configured.length > 0 && <div className="model-labels" aria-hidden="true"><span>{t("모델 / 호출 ID", "Model / API ID")}</span><span>{t("공급자 / 연결", "Provider / connection")}</span></div>}
        {configured.length ? <ul className="model-list">{configured.map((r) => {
          const connection = connections.find((entry) => entry.id === r.connection_id);
           const providerName = providers[r.provider].name;
          const connectionName = r.byok_connection_id ? r.disabled_at ? t("BYOK 차단됨", "BYOK disabled") : "BYOK"
            : connection && !connection.disabled_at ? connection.name : t("사용 불가", "Unavailable");
          return <li key={r.id}>
          <div className="model-identity"><div className="model-name"><strong>{r.provider_model}</strong>
            {r.is_default && <span className="model-default">{t("기본", "Default")}</span>}</div>
            <div className="model-id"><span><span className="sr-only">{t("호출 ID", "API model ID")}: </span><code className="model-call-id">{r.alias}</code></span>
              <CopyExample compact locale={locale} label={`${t("호출 ID", "Model ID")}: ${r.alias}`} text={r.alias} /></div>
            {r.legacy_alias && <small>{t("기존 호출 ID", "Legacy model ID")}: <code className="legacy-model-id">{r.legacy_alias}</code></small>}
            {r.capability === "chat" && !r.qualified_only && !r.legacy_alias &&
              r.alias !== qualifiedTextModelId(r.provider, r.provider_model) && <small>
                {qualifiedTextModelId(r.provider, r.provider_model).length > 264
                  ? t("공급자/모델 ID가 너무 길어 기존 ID를 사용합니다.", "The provider/model ID is too long. Use the existing ID.")
                  : t("다른 모델 또는 연결과 호출 ID가 겹쳐 기존 ID를 사용합니다.", "The provider/model ID conflicts with another model or connection. Use the existing ID.")}
              </small>}
          </div>
          <div className="model-connection"><small>{providerName}</small><span>{connectionName}</span></div>
          <RowMenu label={`${t("모델 관리", "Manage model")}: ${r.provider_model}`}>
             <RowMenuItem asChild><Link href={`${pid && r.workspace_model ? `${workspacePath}?type=${capability}&provider=${r.provider}`
               : r.provider === "openai-chatgpt" ? planPath : `${typePath}&provider=${r.provider}`}&model=${r.id}#provider-form`}><Pencil />{t("편집", "Edit")}</Link></RowMenuItem>
             {!r.is_default && r.provider !== "openai-chatgpt" && (!pid || !r.workspace_model) && <RowAction action={defaultAction}
               fields={{ model_id: r.id, provider: r.provider, capability }}><Star />{t("기본으로 지정", "Set as default")}</RowAction>}
             {pid && !r.workspace_model && !r.byok_connection_id && connection?.auth_mode === "api-key" && <RowAction
               action={useProjectModelInWorkspace.bind(null, locale, pid)} fields={{ model_id: r.id, provider: r.provider, capability }}><SquareStack />{t("워크스페이스에 추가", "Add to workspace")}</RowAction>}
              {(!pid || !r.workspace_model) && <DeleteModel locale={locale} scope={modelScope} id={r.id} provider={r.provider} capability={capability} model={r.alias} isDefault={r.is_default} />}
          </RowMenu>
          </li>;
        })}</ul> : <p className="empty">{t("이 기능에 등록된 모델이 없습니다.", "No models configured for this capability.")}</p>}
        {pid && defaultRoute && !defaultRoute.workspace_model && ((byok && providers[defaultRoute.provider].byok) || defaultRoute.byok_connection_id)
          ? <Byok locale={locale} project={pid} route={defaultRoute} enabled={byok} /> : null}
        {pid && <Link className="registry-footer" href={workspacePath}>{t("워크스페이스 모델 관리", "Manage workspace models")}<ChevronRight size={14} /></Link>}
      </section>
      {editing && <section className="panel model-editor" id="provider-form"><div className="section-heading"><h2>{edit ? t("모델 편집", "Edit model") : t("모델 추가", "Add a model")}</h2>
        <Link href={listPath}>{t("닫기", "Close")}</Link></div>
      {providerControls}
      {projectOnlyProvider ? <p className="help">{t("이 인증 방식은 프로젝트 전용 설정에서 연결합니다.", "This authentication method is configured in project-specific settings.")}</p> :
       !available.length ? <p className="help"><a href="#company-connections">{t("먼저 공급자 연결을 추가하세요.", "Add a provider connection first.")}</a></p> :
      plan && !models.length ? <p className="help">{t("이 연결에 선택할 모델이 없습니다. ChatGPT 계정의 플랜 권한을 확인하고 다시 연결하세요.",
        "This connection has no selectable models. Check the ChatGPT account’s plan access and connect again.")}</p> :
       <form className="form" key={`${capability}:${kindId}:${edit?.id ?? ""}:${selectedConnection ?? ""}`} action={saveAction}>
        <input type="hidden" name="capability" value={capability} />
        <input type="hidden" name="provider" value={kindId} /><input type="hidden" name="model_id" value={edit?.id ?? ""} />
        {plan && !planImage ? <input type="hidden" name="connection_id" value={selectedConnection} /> :
        <FilterPicker label={t("공급자 연결", "Provider connection")} name="connection_id" value={selectedConnection}
          placeholder={t("연결 선택", "Choose a connection")}
          options={available.map((connection) => ({ value: connection.id, label: `${connection.name} · ${short(connection.id)}` }))} />}
        <div className="fields">{plan
          ? <FilterPicker label={t("ChatGPT 모델", "ChatGPT model")} name="model"
            value={edit && models.includes(edit.provider_model) ? edit.provider_model : models.length === 1 ? models[0] : undefined}
            placeholder={t("모델 선택", "Choose a model")} options={models.map((id) => ({ value: id, label: id }))} />
           : decision ? <label>{t("공급자 모델 ID", "Provider model ID")}<input name="model" value={decision.model} readOnly /></label>
           : <Input label={t("공급자 모델 ID", "Provider model ID")} name="model" value={edit?.provider_model} />}
           {capability !== "chat" && <Input label={t("API 별칭", "API alias")} name="alias"
             value={edit?.alias ?? (planImage ? "image/chatgpt" : `${decision ? "decision" : prefix}/${configured.length === 0 ? "primary" : ""}`)} />}
           {!pid && capability === "chat" && !plan && <Input label={t("API 별칭 (선택)", "API alias (optional)")} name="alias" value={edit?.alias} optional />}
        </div>
        {capability === "chat" && <p className="help">{edit
          ? <>{t("호출 ID", "Model ID")}: <code>{edit.alias}</code></>
          : t("저장하면 공급자/모델 형식의 호출 ID가 자동으로 생성됩니다.", "Saving creates a provider/model ID for API calls.")}</p>}
        {plan ? <>
          <input name="price_version" type="hidden" value="chatgpt-plan" />
          <p className="help">{planImage ? t("실험 기능입니다. 기기 코드 연결을 선택하고 API와 워커에서 프로젝트를 허용하세요. 생성 시 구독 한도 또는 추가 크레딧을 사용합니다.",
            "Experimental. Select a device-code connection and enable the project on the API and worker. Generation consumes plan usage or extra credits.") : t("호출할 때 모델 ID를 명시하고 Responses 스트리밍을 사용하세요.",
            "Send the model ID explicitly and use streaming Responses.")}</p>
        </> : <div className="fields"><Input label={t("단가 기준일 또는 버전", "Pricing date or version")} name="price_version" value={edit?.price_version} />
           <a className="pricing" href={decision?.pricing ?? pricing} target="_blank" rel="noreferrer">{t("공식 단가 확인 ↗", "Check official pricing ↗")}</a></div>}
        {chosen.routingTarget && capability === "chat" && <>
          <Input label={t("OpenRouter 공급자 엔드포인트 슬러그", "OpenRouter provider endpoint slug")} name="routing_target" value={edit?.routing_target} />
          <p className="help">{t("모델 ID는 공급사/모델 형식으로 입력하세요. 모델 페이지에서 엔드포인트 슬러그를 복사하세요. 다른 공급자로 우회하지 않습니다.",
            "Use the author/model ID and copy the endpoint slug from the model page. Requests do not fall back to other providers.")}</p>
          <p className="help">{t("BYOK나 자동 플러그인이 없는 전용 OpenRouter 워크스페이스 키를 사용하세요. 전체 컨텍스트와 최대 입력·출력 단가를 입력하세요.",
            "Use a dedicated OpenRouter workspace key without BYOK or automatic plugins. Enter the full model context and maximum input and output prices.")}</p>
        </>}
        {plan ? null : decision ? <>
          <Input label={t("최대 입력 USD / 100만 토큰", "Maximum input USD / M tokens")} name="input_rate" value={rate(edit?.input_rate ?? String(jevInputRate))} />
          <p className="help">{t("출력은 무료이며, 입력 토큰 상한을 기준으로 예산을 예약합니다.",
            "Output is free. The reservation covers the model’s maximum input token count.")}</p>
          {kind === "openrouter" && <p className="help">{t("TypeSafe 엔드포인트에만 전송합니다. BYOK가 없는 OpenRouter 워크스페이스 키를 사용하세요.",
            "Requests go only to the TypeSafe endpoint. Use an OpenRouter workspace key without BYOK.")}</p>}
        </> : capability === "chat" ? <>
          <div className="fields"><Input label={t("컨텍스트 토큰 한도", "Context token limit")} name="context_limit" value={edit?.context_limit} type="number" />
          <Input label={t("출력 토큰 한도", "Output token limit")} name="output_limit" value={edit?.output_limit} type="number" /></div>
          <div className="fields"><Input label={t("입력 USD / 100만 토큰", "Input USD / M tokens")} name="input_rate" value={rate(edit?.input_rate)} />
          <Input label={t("출력 USD / 100만 토큰", "Output USD / M tokens")} name="output_rate" value={rate(edit?.output_rate)} /></div>
          <Input label={t("캐시 USD / 100만 토큰 (선택)", "Cached input USD / M tokens (optional)")} name="cached_input_rate" optional value={rate(edit?.cached_input_rate)} />
        </> : <Input label={capability === "image" ? t("2048×2048 이미지 1장 USD", "USD per 2048×2048 image") : t("문자 과금 단위당 USD", "USD per billed character unit")} name="unit_rate" value={rate(edit?.unit_rate)} />}
        {capability === "speech" && <>
          <div className="fields"><Input label={t("음성 ID", "Voice ID")} name="voice_id" value={edit?.voice_id} />
          <Input label={t("음성 별칭", "Voice alias")} name="voice_alias" value={edit?.voice_alias ?? "narrator-ko"} /></div>
          <div className="fields"><Input label={t("입력 최대 문자 수", "Maximum input characters")} name="max_text_length" value={edit?.max_text_length ?? 5000} type="number" max={5000} />
          <Input label={t("바이트당 최대 과금 단위", "Maximum billed units per byte")} name="max_units_per_byte" value={edit?.max_units_per_byte ?? 1} type="number" max={10} /></div>
        </>}
        <div className="buttons"><button className="primary">{t("모델 저장", "Save model")}</button>
          {edit && <Link href={addPath}>{t("새 모델 추가", "Add another model")}</Link>}</div>
      </form>}</section>}
       <CompanyConnections locale={locale} project={pid} workspace={workspace} provider={kindId} capability={capability} company={company}
        controls={!editing && providerControls}
        connections={providerConnections} workspaceConnections={workspaceConnections} allowChatgpt={allowChatgpt} localChatgpt={localChatgpt && !planImage}
        planPath={`${planPath}&model=${edit?.id ?? "new"}`} selectedConnection={selectedConnection} />
      {!pid && <section className="panel"><div className="section-heading"><h2>{t("프로젝트", "Projects")}</h2>
        <Link className="button-link" href={`${url(locale, "projects")}?workspace=${workspace}&create=1#new-project`}><Plus size={16} />{t("프로젝트 추가", "Add a project")}</Link></div>
        {projects?.length ? <ul className="rows">{projects.map((project) => <li key={project.id}>
          <Link href={url(locale, "providers", project.id)}>{nameOf(project)} · {t("프로젝트 전용 설정", "Project-specific settings")}</Link>
        </li>)}</ul> : null}
      </section>}
    </>;
}
function CompanyConnections({ locale, project, workspace, provider, capability, company, controls, connections, workspaceConnections, planPath, selectedConnection,
  allowChatgpt, localChatgpt }: Localized & {
  project?: string; workspace: string; provider: ProviderId; company: boolean; controls: React.ReactNode; connections: CompanyConnection[]; planPath: string; selectedConnection?: string;
  workspaceConnections: WorkspaceConnection[]; allowChatgpt: boolean; localChatgpt: boolean; capability: Capability;
}) {
  const t = words(locale);
  const keyLabel = `${providers[provider].name} API ${t("키", "key")}`;
  const vertex = provider === "google-vertex";
  const chatgpt = provider === "openai-chatgpt";
  const goPolicy = provider === "opencode-go" && <GoPolicy locale={locale} />;
  const managedConnections = new Map(workspaceConnections.map((connection) => [connection.id, connection]));
  return <section className="panel" id="company-connections" aria-labelledby="company-connections-title">
    <h2 id="company-connections-title">{t("공급자 연결", "Provider connections")}</h2>
    {controls}
    {supportedModelIds(provider) && <p className="help">{t("지원 모델", "Supported models")}: {supportedModelIds(provider)?.join(", ")}</p>}
    {chatgpt ? <>
      <p className="help">{t("Connector의 금액·출력 상한은 적용되지 않습니다. ", "Connector cost and output caps do not apply. ")}
        <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">{t("ChatGPT 사용량 설정", "ChatGPT usage settings")}</a>
        {t("에서 한도를 정하고 초과 크레딧 사용을 끄세요.", ": set limits and turn off extra credits.")}</p>
    </> : <p className="help">{vertex
      ? t("Vertex AI는 서버에 설정한 Google Cloud 서비스 계정을 사용합니다. API 키는 입력하지 않습니다.",
        "Vertex AI uses a Google Cloud service account configured on the server. Do not enter an API key.")
      : t("여기서 등록한 회사 키는 같은 워크스페이스의 프로젝트에서 골라 쓸 수 있습니다.",
        "Company keys added here can be selected by other projects in this workspace.")}</p>}
    {provider === "opencode-go" && <p className="help">
      {t("Go 구독이 적용되는 키를 사용하세요. 코딩 앱은 대화마다 같은 ", "Use a Go-eligible key. Coding apps must send the same ")}
      <code>x-opencode-session</code>{t(" 헤더를 보내야 합니다.", " header throughout each conversation.")}
    </p>}
    {connections.length ? <ul className="connection-list">{connections.map((connection) => {
      const managed = managedConnections.get(connection.id);
      return <li key={connection.id}>
      <div className="connection-head">
        <strong>{connection.name}</strong>
        {connection.auth_mode === "chatgpt-oauth"
          ? <small className={`status ${connection.disabled_at ? "unavailable" : "ready"}`}>
            {connection.disabled_at ? t("연결 해제됨", "Disconnected") : t("연결됨", "Connected")}</small>
          : connection.auth_mode === "workload-identity"
            ? <small className="status unknown">{t("워크로드 ID · OAuth · 인증 미확인", "Workload identity · OAuth · Authentication unverified")}</small>
            : <small className={`status ${connection.api_key_verified_at ? "ready" : "unknown"}`}>
              {connection.api_key_verified_at ? t("저장 시 키 확인됨", "Key verified on save") : t("저장됨 · 인증 미확인", "Saved · Authentication unverified")}
            </small>}
      </div>
      {connection.auth_mode === "chatgpt-oauth" && allowChatgpt && !connection.disabled_at && connections.length > 1 &&
        (selectedConnection === connection.id ? <small>{t("선택한 계정", "Selected account")}</small>
          : <Link href={`${planPath}&connection=${connection.id}#provider-form`}>{t("이 계정 선택", "Choose this account")}</Link>)}
      <details className="connection-management">
        <summary>{t("연결 관리", "Manage connection")}<ChevronDown size={14} /></summary>
        <small>{t("연결 ID", "Connection ID")}: <code>{connection.id}</code></small>
      {connection.auth_mode === "chatgpt-oauth" && company && <>
          <div className="row-actions">
          {localChatgpt && project && <form action={connectChatgpt.bind(null, locale, project)}>
            <input type="hidden" name="connection_id" value={connection.id} />
            <button>{t("다시 로그인", "Sign in again")}</button>
          </form>}
          {!connection.disabled_at && <form action={project
            ? removeChatgptSession.bind(null, locale, project)
            : removeWorkspaceChatgptSession.bind(null, locale, workspace)}>
            <input type="hidden" name="connection_id" value={connection.id} />
            <button className="danger">{t("연결 해제", "Disconnect")}</button>
          </form>}
         </div>
          <details className="advanced">
            <summary>{t("기기 코드로 로그인", "Sign in with a device code")}</summary>
            <ChatGPTDeviceLogin locale={locale} project={project} workspace={project ? undefined : workspace} connection={connection.id} />
          </details>
      </>}
      {project && connection.auth_mode !== "api-key" && <details className="advanced"><summary>{t("이름 변경", "Rename")}</summary>
        <form className="form" action={renameProjectOAuthConnection.bind(null, locale, project, provider)}>
          <input type="hidden" name="connection_id" value={connection.id} />
          <Input label={t("연결 이름", "Connection name")} name="name" value={connection.name} />
          <button>{t("이름 저장", "Save name")}</button>
        </form>
      </details>}
      {connection.auth_mode === "api-key" && (connection.workspace_available
        ? <small>{t("워크스페이스에서 사용 가능", "Available in this workspace")}</small>
        : project && <form action={shareConnection.bind(null, locale, project, provider)}>
          <input type="hidden" name="capability" value={capability} />
          <input type="hidden" name="connection_id" value={connection.id} />
          <button>{t("워크스페이스에서 사용 가능으로 전환", "Make available in this workspace")}</button>
        </form>)}
      {managed && <WorkspaceConnectionActions locale={locale} workspace={workspace} company={company}
        project={project} connection={managed} capability={capability} allowRotate={connection.auth_mode === "api-key"} />}
      {project && connection.auth_mode === "api-key" && !connection.workspace_available && !connection.shared && company && <details className="advanced">
          <summary>{t("API 키 교체", "Rotate API key")}</summary>
           <form className="form" action={saveConnection.bind(null, locale, project, provider, true, "api-key")}>
             <input type="hidden" name="capability" value={capability} />
            <input name="connection_id" type="hidden" value={connection.id} />
            <Input label={`${t("새", "New")} ${keyLabel}`} name="provider_key" type="password" />
            {goPolicy}
            <p className="help">{t("이 연결을 쓰는 모델만 변경됩니다. 대기 중인 작업은 새 키로 보내지 않습니다.",
              "Only models using this connection are updated. Queued work is not sent with the new key.")}</p>
            <button>{t("키 교체 저장", "Save replacement key")}</button>
          </form>
        </details>}
      </details>
    </li>; })}</ul> : <p className="empty">{t("등록된 공급자 연결이 없습니다.", "No provider connections yet.")}</p>}
     {chatgpt && (company ? <details className="connection-create" key={`add-${connections.length}`} open={!connections.length}>
      <summary><Plus size={15} />{t("계정 추가", "Add account")}</summary>
      {localChatgpt && project && <form className="form" action={connectChatgpt.bind(null, locale, project)}>
       <Input label={t("연결 이름 (선택)", "Connection name (optional)")} name="name" optional />
       <label className="check"><input type="checkbox" name="accept_policy" value="yes" required />
         {t("이 프로젝트에서 ChatGPT 플랜 한도를 사용합니다.", "Use this ChatGPT plan’s limits for this project.")}</label>
       <button className="primary">{t("ChatGPT로 계속", "Continue with ChatGPT")}</button>
      </form>}
      <details className="advanced" open={!project || !localChatgpt}>
        <summary>{t("기기 코드로 로그인", "Sign in with a device code")}</summary>
        <ChatGPTDeviceLogin locale={locale} project={project} workspace={project ? undefined : workspace} requirePolicy />
      </details>
     </details> : <p className="help">{t("환경 설정에서 연결 암호화 키를 설정하세요.", "Configure the connection encryption key in Environment.")}</p>)}
     {company && !vertex && !chatgpt &&
       <details className="connection-create" key={`${provider}:${connections.length}`} open={!connections.length}>
         <summary><Plus size={15} />{t("API 키 연결 추가", "Add API key connection")}</summary>
          <WorkspaceKeyForm locale={locale} workspace={workspace} provider={provider} project={project} capability={capability} />
       </details>}
     {!company && !chatgpt && <p className="help">{inviteMode()
       ? t("운영자에게 공급자 연결 암호화 설정을 요청하세요.", "Ask the operator to configure provider connection encryption.")
       : <Link href={url(locale, "settings", project)}>
         {t("공급자 연결을 저장하려면 암호화 설정을 확인하세요.", "Check encryption settings to save provider connections.")}
       </Link>}</p>}
     {project && company && !inviteMode() && supportsWorkloadIdentity(provider) && <details className="advanced" open={vertex || undefined}>
      <summary>{t("워크로드 ID로 연결 (OAuth)", "Connect with workload identity (OAuth)")}</summary>
      <p className="help">{t("서버에 이 프로젝트용으로 등록한 워크로드 프로필의 이름을 입력하세요. 토큰이나 개인 구독 로그인은 사용하지 않습니다.",
        "Enter the server-configured workload profile for this project. Do not enter a token or sign in with a personal subscription.")}</p>
      <form className="form" action={saveConnection.bind(null, locale, project, provider, false, "workload-identity")}>
        <Input label={t("OAuth 연결 이름 (선택)", "OAuth connection name (optional)")} name="name" optional />
        <Input label={t("워크로드 프로필", "Workload profile")} name="workload_profile" />
        <button>{t("OAuth 연결 추가", "Add OAuth connection")}</button>
      </form>
    </details>}
  </section>;
}
function Byok({ locale, project, route, enabled }: Localized & { project: string; route: ConsoleRoute; enabled: boolean }) {
  const t = words(locale);
  const connection = route.byok_connection_id;
  const fields = <><input type="hidden" name="provider" value={route.provider} /><input type="hidden" name="connection" value={connection ?? "company"} /></>;
  return <details className="advanced"><summary>BYOK · {connection ? route.disabled_at ? t("비활성", "Disabled") : t("연결됨", "Connected") : t("선택 사항", "Optional")}</summary>
    {enabled && <form className="form" action={update.bind(null,locale,project,"byok-connect")}>{fields}
      <Input name="provider_key" type="password" label={t("개인 API 키", "Personal API key")} />
      <div className="fields"><Input label={t("일일 요청 상한", "Daily request limit")} name="request_limit" type="number" value={route.daily_request_limit ?? 10} max={10000}/>
      <Input label={t("일일 사용 단위 상한", "Daily usage-unit limit")} name="unit_limit" type="number" value={route.daily_unit_limit ?? route.minimum_unit_limit + 2048} max={1_000_000_000}/></div>
      <label className="check"><input type="checkbox" name="scoped" value="yes" required />{t("공급자 키에 최소 권한과 지출 상한을 설정했습니다.", "I configured minimum permissions and a spending limit.")}</label>
      <button>{t("BYOK 저장", "Save BYOK")}</button>
    </form>}
    {connection && <div className="buttons">
      {!route.disabled_at && <form action={update.bind(null,locale,project,"byok-disable")}>{fields}<button className="danger">{t("BYOK 차단", "Disable BYOK")}</button></form>}
      <form action={update.bind(null,locale,project,"use-company")}>{fields}<button>{t("운영 계정으로 전환", "Switch to managed account")}</button></form>
    </div>}
  </details>;
}
export function Keys({ locale, data, apiBase, byok, canManageProviders = true }: Localized & {
  data: Data; apiBase?: string; byok: boolean; canManageProviders?: boolean;
}) {
  const t = words(locale);
  const project = data.project.id;
  return <><Title title={labels(locale).keys} desc={t("앱에 OpenConnector 프로젝트 키를 사용하세요. 공급자 키는 앱에 넣지 않습니다.", "Use an OpenConnector project key in your app. Do not put provider keys in clients.")} />
  <section className="panel"><IssueKey key={project} locale={locale} project={project} />
  {data.keys.length ? <ul className="rows key-rows">{data.keys.map((k) => <li key={k.id}><span className="key-identity"><code>{short(k.id)}</code>{k.name && <strong>{k.name}</strong>}</span><LocalTime at={k.created_at} locale={locale} />
  <span className="key-status">{k.revoked_at && <span className="status">{t("폐기됨", "Revoked")}</span>}</span>
  <KeyMenu locale={locale} project={project} id={k.id} name={k.name} shortId={short(k.id)} revoked={!!k.revoked_at} /></li>)}</ul> : <p className="empty">{t("발급된 키가 없습니다.", "No API keys issued yet.")}</p>}
   </section><QuickStart key={project} locale={locale} project={project} routes={data.routes} apiBase={apiBase} byok={byok}
     canManageProviders={canManageProviders} showEnvironment={!inviteMode()} /></>;
}
function Budget({ locale, project, target, limit, settled, reserved, editable }: Localized & {
  project: string; target: "project"|"workspace"; limit: string; settled: string; reserved: string; editable: boolean;
}) {
  const t = words(locale);
  const used = BigInt(settled) + BigInt(reserved);
  const ceiling = BigInt(limit);
  const fill = ceiling > 0n ? Number(100n * (used < ceiling ? used : ceiling) / ceiling) : 100;
  const title = target === "project" ? t("프로젝트 예산", "Project budget") : t("워크스페이스 예산", "Workspace budget");
  return <section className="panel"><h2>{title}</h2><p className="amount">{remaining(limit,settled,reserved)} <small>/ {dollars(limit)}</small></p>
    <meter min={0} max={100} value={fill} aria-label={title} />
    {used >= ceiling && <p className="alert">{ceiling === 0n ? t("월 한도가 $0입니다.", "Monthly limit is $0.") : t("이번 달 예산을 모두 사용했습니다.", "Monthly budget exhausted.")} {t("새 AI 요청이 차단됩니다.", "New AI requests are blocked.")}</p>}
    <p className="help">{t("사용", "Used")} {dollars(settled)} · {t("예약", "Reserved")} {dollars(reserved)}</p>
    {editable && <form className="inline" action={update.bind(null,locale,project,"budget")}>
      <input type="hidden" name="target" value={target} /><label>{t("월 한도 (USD)", "Monthly limit (USD)")}<input name="amount" inputMode="decimal" required defaultValue={dollars(limit,false)} /></label><button>{t("저장", "Save")}</button>
    </form>}</section>;
}
export function Usage({ locale, data, filters, projectBudget = true, workspaceBudget = true }: Localized & {
  data: Data; filters: UsageFilter; projectBudget?: boolean; workspaceBudget?: boolean;
}) {
  const t = words(locale);
  const raw = data.spend;
  const text: Record<string, string> = requestStates(locale);
  const usagePath = url(locale, "usage", data.project.id);
  const hasFilter = Boolean(filters.model || filters.state || filters.payer);
  const all = { value: "all", label: t("전체", "All") };
  const models = [...new Set<string>([
    ...data.routes.map((route) => route.provider_model),
    ...data.usage.flatMap((row) => [row.provider_model, row.reported_model].filter(Boolean)),
  ])].sort();
  const audit: Record<string,string> = {
    byok_connected:t("BYOK 연결","BYOK connected"), byok_rotated:t("BYOK 교체","BYOK rotated"), byok_revoked:t("BYOK 차단","BYOK disabled"),
    company_selected:t("운영 계정으로 전환","Switched to managed account"), key_issued:t("키 발급","Key issued"),
    key_revoked:t("키 폐기","Key revoked"), key_renamed:t("키 이름 변경","Key renamed"), project_budget_changed:t("프로젝트 예산 변경","Project budget updated"),
    workspace_budget_changed:t("워크스페이스 예산 변경","Workspace budget updated"), project_created:t("프로젝트 생성","Project created"),
    project_renamed:t("프로젝트 이름 변경","Project renamed"), company_model_saved:t("모델 저장","Model saved"),
    company_model_deleted:t("모델 삭제","Model removed"),
    default_model_changed:t("기본 모델 변경","Default model updated"),
    company_connection_created:t("공급자 연결 추가","Provider connection added"),
    company_connection_rotated:t("공급자 API 키 교체","Provider API key rotated"),
  };
  return <><Title title={labels(locale).usage} desc={t("두 예산에 모두 잔액이 있어야 새 AI 요청을 보낼 수 있습니다. ChatGPT 구독과 BYOK는 예산을 차감하지 않습니다. 시간 기준은 UTC입니다.", "New AI requests require a positive balance in both budgets. ChatGPT subscriptions and BYOK do not consume budget. Times are in UTC.")} />
  <div className="columns even"><Budget locale={locale} project={data.project.id} target="project" limit={data.project.project_budget} settled={raw.settled} reserved={raw.reserved} editable={projectBudget} />
  <Budget locale={locale} project={data.project.id} target="workspace" limit={data.project.workspace_budget} settled={raw.workspace_settled} reserved={raw.workspace_reserved} editable={workspaceBudget} /></div>
  <section className="panel" aria-labelledby="recent-requests">
    <h2 id="recent-requests">{t("최근 요청", "Recent requests")}</h2>
    <form className="usage-filters" method="get" action={usagePath} aria-label={t("요청 필터", "Request filters")}
      key={JSON.stringify([usagePath, filters])}>
      <label>{t("모델 ID", "Model ID")}<input name="model" list="usage-models" defaultValue={filters.model} maxLength={200}
        placeholder={t("모델 ID 입력", "Enter a model ID")} /></label>
      <datalist id="usage-models">{models.map((model) => <option value={model} key={model} />)}</datalist>
      <FilterPicker label={t("상태", "Status")} name="state" value={filters.state ?? "all"}
        options={[all, ...Object.entries(text).map(([value, label]) => ({ value, label }))]} />
      <FilterPicker label={t("결제 주체", "Billing source")} name="payer" value={filters.payer ?? "all"}
          options={[all, { value: "company", label: t("운영 계정", "Managed account") }, { value: "byok", label: "BYOK" },
            { value: "subscription", label: t("ChatGPT 구독", "ChatGPT plan") }]} />
      <div className="buttons">
        <button className="primary">{t("필터 적용", "Apply filters")}</button>
        {hasFilter && <Link href={usagePath}>{t("초기화", "Reset")}</Link>}
      </div>
    </form>
    <p className="help usage-note">{t(
      "조건에 맞는 최신 50건까지 표시합니다. 미전송은 공급자에 보내지 않은 요청이며, 비용 미확인은 과금 여부를 확정하지 못한 요청입니다.",
      "Shows up to 50 matching requests. Not sent means the provider was not contacted; cost unconfirmed means billing is unknown.",
    )}</p>
    {data.usage.length ? <div className="table-wrap" role="region" aria-label={t("최근 요청 표", "Recent requests table")} tabIndex={0}>
      <table className="usage-table">
        <thead><tr>{[
          t("시각", "Time"), t("모델", "Model"), t("사용량", "Usage"), t("상태", "Status"),
          t("계산 비용", "Calculated cost"), t("공급자 확인 비용", "Provider-confirmed cost"), t("요청 ID", "Request ID"),
        ].map((label) => <th scope="col" key={label}>{label}</th>)}</tr></thead>
        <tbody>{data.usage.map((row) => <tr key={row.id}>
          <td><LocalTime at={row.created_at} locale={locale} /></td>
           <td>{row.reported_model || row.provider_model}<small>{row.provider === "openai-chatgpt" ? t("ChatGPT 구독", "ChatGPT plan")
             : row.payer === "byok" ? "BYOK" : t("운영 계정", "Managed account")}
            {row.routing_target && ` · ${row.routing_target}`}</small></td>
           <td>{row.usage ? row.capability === "chat" || row.capability === "decision"
            ? `${row.usage.input_tokens ?? "—"} ${t("입력", "in")} / ${row.usage.output_tokens ?? "—"} ${t("출력", "out")}`
            : row.capability === "image" ? `${row.usage.generated_images ?? "—"} ${t("장", "images")}`
              : `${row.usage.character_cost ?? "—"} ${t("과금 단위", "billing units")}` : "—"}</td>
          <td><span className={`status ${row.state === "settled" ? "ready" : row.state === "unconfirmed" ? "warning" : ""}`}>
            {Object.hasOwn(text, row.state) ? text[row.state] : row.state}
          </span></td>
          <td className="usage-cost">{row.calculated_microusd == null
            ? <small>{row.state === "not_sent" ? "—" : t("미확인", "Unknown")}</small> : dollars(row.calculated_microusd)}</td>
          <td className="usage-cost">{row.confirmed_microusd == null
            ? <small>{row.state === "not_sent" ? "—" : t("미확인", "Unknown")}</small> : dollars(row.confirmed_microusd)}
            {row.usage?.provider_billing?.allowance_microusd != null && <small>
              {t("Go 한도 사용", "Go allowance used")}: {dollars(row.usage.provider_billing.allowance_microusd)}
            </small>}
            {row.provider === "opencode-go" && row.usage?.provider_billing?.source === "balance" &&
              <small>{t("크레딧 차감 · Extra Usage 설정 확인", "Credits charged · check Extra Usage settings")}</small>}
          </td>
          <td className="usage-id"><code title={row.id}>{short(row.id)}</code>
            <CopyExample locale={locale} label={`${t("요청 ID", "Request ID")} ${short(row.id)}`}
              text={row.id} failureMessage={`${t("복사 실패:", "Could not copy:")} ${row.id}`} /></td>
        </tr>)}</tbody>
      </table>
    </div> : <p className="empty">{hasFilter ? t("조건에 맞는 요청이 없습니다.", "No requests match these filters.")
      : t("기록된 요청이 없습니다.", "No requests recorded.")}</p>}
  </section>
  <section className="panel"><h2>{t("최근 관리 변경","Recent admin changes")}</h2>
    {data.audit.length ? <ul className="rows">{data.audit.map((entry, index) => <li key={`${entry.target_id}-${index}`}>
      <span>{audit[entry.action]}</span><code>{short(entry.target_id)}</code><LocalTime at={entry.created_at} locale={locale} />
    </li>)}</ul> : <p className="empty">{t("기록된 변경이 없습니다.", "No admin changes recorded.")}</p>}
  </section></>;
}
export function Environment({ locale, env, company, byok }: Localized & { env?: ConsoleEnvironment; company: boolean; byok: boolean }) {
  const t = words(locale);
  const state = { ready:t("정상","Ready"), unavailable:t("사용 불가","Unavailable"), unconfigured:t("미설정","Not configured"), unknown:t("확인 불가","Unknown") };
  const checks = [
    [t("게이트웨이 API","Gateway API"),env?.gateway ?? "unknown","pnpm dev"],
    ["PostgreSQL",env?.database ?? "unknown","docker compose up -d db · pnpm db:migrate"],
    [t("미디어 워커","Media worker"),env?.worker ?? "unknown","pnpm dev:media"],
    [t("파일 스토리지","Object storage"),env?.storage ?? "unknown","docker compose up -d storage · pnpm storage:init"],
    [t("공급자 API 키 암호화","Provider API key encryption"),company ? "ready" : "unconfigured","CONNECTOR_ADMIN_COMPANY_KEY"],
    ["BYOK",byok ? "ready" : "unconfigured",t("선택 사항","Optional")],
  ] as const;
  return <><Title title={labels(locale).settings} desc={t("실행 상태와 설정 위치를 확인하세요. 비밀값은 표시하지 않습니다.", "Check runtime status and configuration locations. Secret values are never displayed.")} />
    <section className="panel"><h2>{t("API 주소", "API base URL")}</h2><label className="address">{t("SDK에 넣을 주소", "URL to use in SDKs")}<input readOnly className="mono" value={env?.apiBase ?? t("확인 불가", "Unavailable")} /></label></section>
    <section className="panel"><h2>{t("서비스 상태", "Service status")}</h2><ul className="rows checks">
      {checks.map(([label, value, hint]) => <li key={label}><div><strong>{label}</strong>{value !== "ready" && <code>{hint}</code>}</div><span className={`status ${value}`}>{state[value]}</span></li>)}
    </ul></section>
    <section className="panel"><h2>{t("시작 설정", "Startup configuration")}</h2>
      <p className="help">{t("런타임 설정은 .env, 콘솔 설정은 .env.admin에서 변경하세요. 변경을 적용하려면 해당 프로세스를 재시작해야 합니다.", "Edit runtime settings in .env and console settings in .env.admin. Restart the affected process to apply changes.")}</p>
    </section></>;
}
