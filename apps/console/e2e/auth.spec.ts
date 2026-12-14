import { expect, type Page } from "@playwright/test";
import { database, test } from "./fixture";

test.skip(!database, "Requires a PostgreSQL test database");

const owner = "owner@example.test";
const member = "member@example.test";

async function requestLogin(page: Page, origin: string, email: string) {
  await page.goto(`${origin}/en/login`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByRole("button", { name: "Send sign-in link" }).click();
  await expect(page.getByRole("status")).toContainText("If this address has access");
}

test.describe("invite-only console", () => {
  test.use({ consoleAuthMode: "invite" });

  test("invites a member and restricts their access by workspace and role", async ({ connector, page, browser }) => {
    const { consoleURL, mail, seedTeam } = connector;
    const { workspace, project, otherProject } = await seedTeam(owner);
    const memberPage = await browser.newPage();
    try {
      await requestLogin(memberPage, consoleURL, member);
      expect(await mail()).toEqual([]);

      const signIn = async (target: Page, email: string) => {
        await requestLogin(target, consoleURL, email);
        const messages = await mail();
        const link = messages.filter(message => message.to === email).at(-1)?.text.match(/http:\/\/\S+\/verify#\S+/)?.[0];
        expect(link).toBeTruthy();
        await target.goto(link!);
        await target.getByRole("button", { name: "Continue signing in" }).click();
        await expect(target.getByRole("heading", { name: "Workspace invitations" })).toBeVisible();
        return link!;
      };

      const ownerLink = await signIn(page, owner);
      await memberPage.goto(ownerLink);
      await memberPage.getByRole("button", { name: "Continue signing in" }).click();
      await expect(memberPage.getByRole("alert").filter({ hasText: "expired or was already used" })).toBeVisible();
      await page.getByRole("button", { name: "Accept invitation" }).click();
      await expect(page.getByRole("link", { name: "Team project", exact: true })).toBeVisible();
      await expect(page.getByText("Unrelated project")).toHaveCount(0);
      await page.getByRole("link", { name: "Team project", exact: true }).click();
      await page.getByRole("link", { name: "Providers & models", exact: true }).click();
      await expect(page).toHaveURL(`${consoleURL}/en/workspaces/${workspace}/connections`);
      await page.goto(`${consoleURL}/en/workspaces/${workspace}/connections?type=chat&provider=openai`);
      await page.getByLabel("Connection name (optional)").fill("Owner OpenAI");
      await page.getByLabel("OpenAI API key", { exact: true }).fill("browser-secret-access");
      await page.getByRole("button", { name: "Add connection", exact: true }).click();
      await expect(page.getByRole("status")).toContainText("Connection added.");
      await expect(page.getByText("Owner OpenAI", { exact: true }).first()).toBeVisible();
      expect((await page.goto(`${consoleURL}/en/projects/${otherProject}/providers`))?.status()).toBe(404);
      await page.goto(`${consoleURL}/en/projects/${project}/usage`);
      const workspaceBudget = page.locator("section").filter({ has: page.getByRole("heading", { name: "Workspace budget" }) });
      await workspaceBudget.getByLabel("Monthly limit (USD)").fill("30");
      await workspaceBudget.getByRole("button", { name: "Save", exact: true }).click();
      await expect(workspaceBudget).toContainText("$30.00");
      await page.goto(`${consoleURL}/en/workspaces/${workspace}/members`);
      await page.getByLabel("Email").fill(member);
      await page.getByRole("button", { name: "Send invitation" }).click();
      await expect(page.getByRole("status")).toHaveText("Invitation email sent.");

      await signIn(memberPage, member);
      await memberPage.getByRole("button", { name: "Accept invitation" }).click();
      await memberPage.getByRole("link", { name: "Team project", exact: true }).click();
      await expect(memberPage.getByRole("heading", { name: "Team project" })).toBeVisible();
      await expect(memberPage.getByRole("button", { name: "Save name" })).toHaveCount(0);
      expect((await memberPage.goto(`${consoleURL}/en/projects/${project}/keys`))?.status()).toBe(404);
      expect((await memberPage.goto(`${consoleURL}/en/workspaces/${workspace}/connections`))?.status()).toBe(404);
      expect((await memberPage.goto(`${consoleURL}/en/projects/${project}/providers`))?.status()).toBe(404);
      expect((await memberPage.goto(`${consoleURL}/en/projects/${otherProject}/usage`))?.status()).toBe(404);

      await page.reload();
      await page.getByLabel(`Role · ${member}`).selectOption("admin");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByText(`${member} · Admin`, { exact: true })).toBeVisible();
      expect((await memberPage.goto(`${consoleURL}/en/projects/${project}/keys`))?.status()).toBe(200);
      expect((await memberPage.goto(`${consoleURL}/en/projects/${project}/providers`))?.status()).toBe(404);

      await page.getByLabel(`Role · ${member}`).selectOption("remove");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByLabel(`Role · ${member}`)).toHaveCount(0);
      expect((await memberPage.goto(`${consoleURL}/en/projects/${project}`))?.status()).toBe(404);
      await page.getByRole("button", { name: "Log out" }).click();
      await expect(page.getByRole("heading", { name: "Sign in to the console" })).toBeVisible();
      const resetLink = await connector.issueRecovery(owner);
      const password = "Fixture-only recovery passphrase";
      await page.goto(resetLink);
      await page.getByLabel("New password", { exact: true }).fill(password);
      await page.getByLabel("Confirm new password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Save password" }).click();
      await expect(page.getByRole("status")).toContainText("Your password was saved.");
      await page.goto(resetLink);
      await page.getByLabel("New password", { exact: true }).fill(password);
      await page.getByLabel("Confirm new password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Save password" }).click();
      await expect(page.getByText("The link expired or was already used.", { exact: false })).toBeVisible();
      await page.goto(`${consoleURL}/en/login`);
      await page.getByLabel("Account email", { exact: true }).fill(owner);
      await page.getByLabel("Password", { exact: true }).fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Team project", exact: true })).toBeVisible();
    } finally { await memberPage.close(); }
  });
});

test.describe("local console", () => {
  test.use({ consoleAuthMode: "local" });

  test("opens a direct loopback console without a session cookie", async ({ connector, page, request }) => {
    await page.goto(`${connector.consoleURL}/en/login`);
    await expect(page.getByRole("heading", { name: "Create your first workspace" })).toBeVisible();
    const icon = await page.locator('link[rel="icon"]').getAttribute("href");
    const iconResponse = await request.get(new URL(icon!, page.url()).href, { maxRedirects: 0 });
    expect(iconResponse.ok()).toBe(true);
    expect(iconResponse.headers()["content-type"]).toContain("image/svg+xml");
    expect(await page.evaluate(async () => {
      const faces = await document.fonts.load('600 16px "IBM Plex Sans Variable"', "OpenConnector");
      const korean = await document.fonts.load('600 16px "Noto Sans KR Variable"', "워크스페이스");
      return faces.length > 0 && korean.length > 0;
    })).toBe(true);
    expect(await page.context().cookies()).toEqual([]);
    const response = await request.get(`${connector.consoleURL.replace("connector.localhost", "127.0.0.1")}/en`,
      { headers: { host: "outside.example.test" }, maxRedirects: 0 });
    expect(response.status()).toBe(403);
  });
});

test.describe("public signup", () => {
  test.use({ consoleAuthMode: "invite", publicSignup: true });

  test("verifies a new user and creates an isolated workspace with no funded budget", async ({ page, connector }) => {
    const { consoleURL, mail, seedTeam, memberWorkspaces } = connector;
    const { workspace, project } = await seedTeam(owner);
    await requestLogin(page, consoleURL, member);
    expect(await mail()).toEqual([]);
    await page.getByRole("link", { name: "Sign up", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Sign up", exact: true })).toBeVisible();
    await page.getByLabel("Email").fill(member);
    await page.getByRole("button", { name: "Send sign-up link" }).click();
    await expect(page.getByRole("status")).toContainText("finish signing up");
    const [message] = await mail();
    const link = message.text.match(/http:\/\/\S+\/verify#\S+/)?.[0];
    expect(await memberWorkspaces(member)).toEqual([]);
    await page.goto(link!);
    await page.getByRole("button", { name: "Continue signing in" }).click();
    await expect(page.getByRole("heading", { name: "New project" })).toBeVisible();
    const owned = await memberWorkspaces(member);
    expect(owned).toEqual([{ id: expect.any(String), budget: "0", role: "owner" }]);
    expect(owned[0].id).not.toBe(workspace);
    expect((await page.goto(`${consoleURL}/en/projects/${project}`))?.status()).toBe(404);
    expect((await page.goto(`${consoleURL}/en/workspaces/${workspace}/members`))?.status()).toBe(404);
    await page.goto(`${consoleURL}/en/projects`);
    await page.getByLabel("Project name").fill("Starter project");
    const budget = page.getByLabel("Monthly project budget (USD)");
    await expect(budget).toHaveValue("10.00");
    await expect(page.getByText(/Workspace remaining: \$0.00/)).toBeVisible();
    await budget.fill("12.50");
    await page.getByRole("button", { name: "Create project" }).click();
    await expect(page.getByRole("heading", { name: "Starter project" })).toBeVisible();
    await expect(page.getByRole("link", { name: /Monthly budget remaining/ })).toContainText("$12.50");
    await expect(page.getByRole("link", { name: "Edit budgets" })).toBeVisible();
    await page.getByRole("link", { name: "Account", exact: true }).click();
    const password = "Fixture-only account passphrase";
    await page.getByLabel("New password", { exact: true }).fill(password);
    await page.getByLabel("Confirm new password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Save password" }).click();
    await expect(page.getByRole("status")).toContainText("Your password was saved.");
    await expect(page.getByLabel("Current password")).toBeVisible();
  });

  test("keeps invited sign-in available after the signup mail limit is reached", async ({ page, connector }) => {
    const { consoleURL, mail, seedTeam, exhaustSignupMail } = connector;
    const { workspace } = await seedTeam(owner);
    await exhaustSignupMail();
    await page.goto(`${consoleURL}/en/signup`);
    await page.getByLabel("Email").fill(member);
    await page.getByRole("button", { name: "Send sign-up link" }).click();
    await expect(page.getByRole("status")).toContainText("finish signing up");
    expect(await mail()).toEqual([]);
    await requestLogin(page, consoleURL, owner);
    const [message] = await mail();
    expect(message.to).toBe(owner);
    await page.goto(message.text.match(/http:\/\/\S+\/verify#\S+/)![0]);
    await page.getByRole("button", { name: "Continue signing in" }).click();
    await expect(page.getByRole("heading", { name: "Workspace invitations" })).toBeVisible();
    await page.getByRole("button", { name: "Accept invitation" }).click();
    await expect(page.getByRole("link", { name: "Team project", exact: true })).toBeVisible();
    expect(await connector.memberWorkspaces(owner)).toEqual([{ id: workspace, budget: "20000000", role: "owner" }]);
  });
});
