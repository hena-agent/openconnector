import { expect } from "@playwright/test";
import { database, test } from "./fixture";

test.skip(!database, "Set TEST_DATABASE_URL to a PostgreSQL test database");
test.use({ timezoneId: "Asia/Seoul" });

test("project keys can be issued with or without a name", async ({ page, connector }) => {
  const { project } = await connector.seedTeam("owner@example.test");
  await page.goto(`${connector.consoleURL}/en/login`);
  await page.getByLabel("Administrator token").fill(connector.token);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).not.toHaveURL(/\/login$/);
  await page.goto(`${connector.consoleURL}/en/projects/${project}/keys`);
  await page.getByRole("button", { name: "Issue API key" }).click();
  await page.getByLabel("Key name (optional)").fill("Production app");
  await page.getByRole("dialog").getByRole("button", { name: "Issue", exact: true }).click();
  const secret = page.getByRole("textbox", { name: "New API key" });
  await expect(secret).toBeVisible();
  const issuedKey = await secret.inputValue();
  await expect(page.getByRole("listitem").filter({ hasText: "Production app" })).toBeVisible();
  const time = page.getByRole("listitem").filter({ hasText: "Production app" }).locator("time");
  const timestamp = await time.getAttribute("datetime");
  const expected = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(timestamp!));
  await expect(time).toHaveText(expected);
  await page.getByRole("button", { name: /Manage key: Production app/ }).click();
  await page.getByRole("menuitem", { name: "Edit name" }).click();
  await page.getByRole("dialog").getByLabel("Key name (optional)").fill("Renamed app");
  await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Renamed app" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("listitem").filter({ hasText: "Renamed app" })).toBeVisible();
  expect(await page.content()).not.toContain(issuedKey);
  await page.getByRole("button", { name: "Issue API key" }).click();
  await page.getByRole("dialog").getByLabel("Key name (optional)").fill("");
  await page.getByRole("dialog").getByRole("button", { name: "Issue", exact: true }).click();
  await expect(secret).toBeVisible();
  await expect(page.locator(".rows > li")).toHaveCount(2);
});
