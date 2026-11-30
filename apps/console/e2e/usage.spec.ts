import { expect } from "@playwright/test";
import { database, test } from "./fixture";

test.skip(!database, "Set TEST_DATABASE_URL to a PostgreSQL test database");

test("filters older request history without changing monthly totals or crossing projects", async ({ page, context, connector }) => {
  const { projectId, unconfirmedId, notSentId, otherId } = await connector.seedUsage();
  const path = `/en/projects/${projectId}/usage`;
  await page.goto(`${connector.consoleURL}${path}`);
  await page.getByLabel("Administrator token").fill(connector.token);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(/\/en\/projects\/[^/]+$/);
  await page.goto(`${connector.consoleURL}${path}`);

  const table = page.getByRole("region", { name: "Recent requests table" });
  await expect(table.getByRole("row")).toHaveCount(51);
  await expect(table.getByText("historic-model", { exact: true })).toHaveCount(0);
  const costs = table.getByRole("row").nth(1).getByRole("cell");
  await expect(costs.nth(4)).toHaveText("$0.00001");
  await expect(costs.nth(5)).toHaveText("$0.000012");
  const budget = page.locator(".amount").first();
  const budgetBefore = await budget.innerText();
  const filters = page.getByRole("form", { name: "Request filters" });
  async function select(label: string, choice: string) {
    await filters.getByRole("combobox", { name: label }).click();
    await page.getByRole("option", { name: choice, exact: true }).click();
  }
  await filters.getByLabel("Model ID").fill("historic-model");
  await select("Status", "Cost unconfirmed");
  await select("Billing source", "Managed account");
  await filters.getByRole("button", { name: "Apply filters" }).click();
  await expect(page).toHaveURL(/\?model=historic-model&state=unconfirmed&payer=company$/);
  await expect(table.getByRole("row")).toHaveCount(2);
  const row = table.getByRole("row").nth(1);
  await expect(row).toContainText("Cost unconfirmed");
  await expect(row.getByText("Unknown", { exact: true })).toHaveCount(2);
  await expect(row.locator(`code[title="${otherId}"]`)).toHaveCount(0);
  await expect(budget).toHaveText(budgetBefore);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: connector.consoleURL });
  await row.getByRole("button", { name: /Request ID .* Copy/ }).click();
  await expect(row.getByText("Copied.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(unconfirmedId);
  await page.getByRole("button", { name: "Language · English" }).click();
  await page.getByRole("menuitem", { name: "한국어" }).click();
  await expect(page).toHaveURL(/\/ko\/projects\/[^/]+\/usage\?model=historic-model&state=unconfirmed&payer=company$/);
  await expect(page.getByRole("heading", { name: "사용량 및 예산" })).toBeVisible();
  await page.getByRole("button", { name: "언어 · 한국어" }).click();
  await page.getByRole("menuitem", { name: "English" }).click();
  await expect(page.getByRole("heading", { name: "Usage & budgets" })).toBeVisible();

  await select("Status", "Not sent");
  await filters.getByRole("button", { name: "Apply filters" }).click();
  await expect(row).toContainText("Not sent");
  await expect(row.getByText("Unknown", { exact: true })).toHaveCount(0);
  await expect(row.locator(`code[title="${notSentId}"]`)).toBeVisible();

  await select("Billing source", "BYOK");
  await filters.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("No requests match these filters.")).toBeVisible();
  await filters.getByRole("link", { name: "Reset" }).click();
  await expect(table.getByRole("row")).toHaveCount(51);
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
