import { expect } from "@playwright/test";
import OpenAI from "openai";
import { database, model, providerKey, test } from "./fixture";

test.skip(!database, "Set TEST_DATABASE_URL to a PostgreSQL test database");

test("create a project, copy its quick start, and review a gateway request and budget", async ({ page, context, connector }) => {
  await page.goto(`${connector.consoleURL}/en/projects`);
  await expect(page).toHaveURL(/\/en\/login$/);
  const language = page.getByRole("button", { name: "Language · English" });
  await language.press("Enter");
  await expect(page.getByRole("menuitem", { name: "English" })).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("menuitem")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(language).toBeFocused();
  await page.getByLabel("Administrator token").fill(connector.token);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Create your first workspace" })).toBeVisible();
  const sidebar = page.getByRole("navigation", { name: "Sidebar" });
  await expect(sidebar.getByRole("link", { name: "Providers & models" })).toHaveAttribute("aria-current", "page");
  await expect(sidebar.getByRole("link", { name: "Workspace connections" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create default workspace" }).click();
  const addPanel = page.getByRole("region", { name: "Provider connections" });
  await addPanel.getByLabel("Connection name (optional)").fill("Primary text team");
  await addPanel.getByLabel("OpenAI API key", { exact: true }).fill(providerKey);
  await addPanel.getByRole("button", { name: "Add connection" }).click();
  await expect(addPanel.getByText("Primary text team", { exact: true })).toBeVisible();
  const addModel = page.getByRole("link", { name: "Add model", exact: true });
  await addModel.click();
  await page.getByLabel("Provider model ID").fill("pre-project-model");
  await page.getByLabel("API alias (optional)").fill("workspace-text");
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("Context token limit").fill("1024");
  await page.getByLabel("Output token limit").fill("100");
  await page.getByLabel("Input USD / M tokens", { exact: true }).fill("1");
  await page.getByLabel("Output USD / M tokens", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Save model" }).click();
  await expect(page.getByRole("region", { name: "Configured models" }).getByText("workspace-text")).toBeVisible();
  await page.getByRole("link", { name: "Add a project" }).click();
  await page.getByLabel("Project name").fill("Browser onboarding");
  await page.getByRole("button", { name: "Create project" }).click();
  await expect(page.getByRole("heading", { name: "Providers & models" })).toBeVisible();
  const types = page.getByRole("navigation", { name: "Capability types" });
  const chooseProvider = async (name: string) => {
    await page.getByRole("button", { name: /^Provider · / }).click();
    await page.getByRole("menuitem", { name, exact: true }).click();
    await expect(page.getByRole("button", { name: `Provider · ${name}` })).toBeVisible();
  };
  await expect(types.getByRole("link", { name: /^Text/ })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Provider · OpenAI" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["OpenAI", "Anthropic", "Gemini", "OpenRouter", "OpenCode Go", "OpenCode Console", "Mistral", "DeepSeek", "Groq", "Google Vertex AI", "Cerebras"]);
  await page.keyboard.press("Escape");
  await chooseProvider("OpenAI");
  await expect(page.getByRole("button", { name: "Check setup" })).toHaveCount(0);

  const connectionPanel = page.getByRole("region", { name: "Provider connections" });
  const configuredModels = page.getByRole("region", { name: "Configured models" });
  async function addConnection(provider: string, name: string, key: string) {
    const keyInput = connectionPanel.getByLabel(`${provider} API key`, { exact: true });
    if (!await keyInput.isVisible()) await connectionPanel.getByText("Add API key connection", { exact: true }).click();
    await connectionPanel.getByLabel("Connection name (optional)", { exact: true }).fill(name);
    await keyInput.fill(key);
    if (provider === "OpenCode Go") {
      await connectionPanel.getByRole("checkbox", { name: "I turned off Extra Usage in OpenCode Console." }).check();
    }
    await connectionPanel.getByRole("button", { name: "Add connection" }).click();
    await expect(connectionPanel.getByText(name, { exact: true })).toBeVisible();
    await expect(keyInput).toHaveValue("");
  }
  await expect(addModel).toBeVisible();
  const primary = connectionPanel.getByRole("listitem").filter({ hasText: "Primary text team" });
  await expect(primary).toContainText("Key verified on save");
  await primary.getByText("Manage connection", { exact: true }).click();
  await primary.getByText("Rotate API key", { exact: true }).click();
  await primary.getByLabel("New API key").fill("fixture-rejected-key");
  await primary.getByRole("button", { name: "Save replacement key" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The provider rejected this API key" })).toBeVisible();
  await expect(primary).toContainText("Key verified on save");
  await addConnection("OpenAI", "Alternate text team", "fixture-other-company-key");
  await addModel.click();
  await page.getByRole("combobox", { name: "Provider connection" }).click();
  await page.getByRole("option", { name: /^Primary text team/ }).click();
  await page.getByLabel("Provider model ID").fill(model);
  await expect(page.getByLabel("API alias")).toHaveCount(0);
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("Context token limit").fill("1024");
  await page.getByLabel("Output token limit").fill("100");
  await page.getByLabel("Input USD / M tokens", { exact: true }).fill("1");
  await page.getByLabel("Output USD / M tokens", { exact: true }).fill("2");
  await page.getByLabel("Cached input USD / M tokens (optional)").fill("0.5");
  await page.getByRole("button", { name: "Save model" }).click();
  await expect(page.getByText(`openai/${model}`, { exact: true }).first()).toBeVisible();
  await expect(configuredModels.getByRole("listitem").filter({ hasText: model })).toContainText("Primary text team");
  expect((await connector.activity()).storageChecks).toBe(0);

  await chooseProvider("OpenRouter");
  const routerKey = "fixture-openrouter-company-key";
  await addConnection("OpenRouter", "Router team", routerKey);
  const routerConnection = connectionPanel.getByRole("listitem").filter({ hasText: "Router team" });
  await expect(routerConnection).toContainText("Authentication unverified");
  await routerConnection.getByText("Manage connection", { exact: true }).click();
  await routerConnection.getByText("Rotate API key", { exact: true }).click();
  await expect(routerConnection.getByLabel("New API key", { exact: true })).toBeVisible();
  await addModel.click();
  await page.getByLabel("Provider model ID").fill("fixture/router-text");
  await page.getByLabel("OpenRouter provider endpoint slug").fill("fixture/region");
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("Context token limit").fill("1024");
  await page.getByLabel("Output token limit").fill("100");
  await page.getByLabel("Input USD / M tokens", { exact: true }).fill("1");
  await page.getByLabel("Output USD / M tokens", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Save model" }).click();
  const router = configuredModels.getByRole("listitem").filter({ hasText: "fixture/router-text" });
  await expect(router).toContainText("Router team");
  expect(await page.content()).not.toContain(routerKey);
  await router.getByRole("button", { name: /^Manage model:/ }).click();
  await page.getByRole("menuitem", { name: "Set as default" }).click();
  await expect(types.getByRole("link", { name: /^Text/ })).toContainText("openrouter/fixture/router-text");
  await configuredModels.getByRole("listitem").filter({ hasText: model }).getByRole("button", { name: /^Manage model:/ }).click();
  await page.getByRole("menuitem", { name: "Set as default" }).click();
  await expect(types.getByRole("link", { name: /^Text/ })).toContainText(`openai/${model}`);

  await chooseProvider("Anthropic");
  await addConnection("Anthropic", "Claude API key", "sk-ant-api03-fixture-key");
  await connectionPanel.getByText("Connect with workload identity (OAuth)", { exact: true }).click();
  await connectionPanel.getByLabel("OAuth connection name").fill("Claude workload");
  await connectionPanel.getByLabel("Workload profile").fill("test-profile");
  await connectionPanel.getByRole("button", { name: "Add OAuth connection" }).click();
  await expect(connectionPanel.getByRole("listitem").filter({ hasText: "Claude workload" })).toContainText("Workload identity · OAuth");
  await chooseProvider("Gemini");
  await expect(page.getByText(/Supported models: gemini-3.5-flash-lite/)).toBeVisible();
  await expect(connectionPanel.getByText("Connect with workload identity (OAuth)", { exact: true })).toHaveCount(0);
  await addConnection("Gemini", "Gemini API key", "fixture-gemini-key");

  await chooseProvider("OpenCode Go");
  await expect(connectionPanel.getByText("x-opencode-session", { exact: true })).toBeVisible();
  await addConnection("OpenCode Go", "Go coding workspace", "oc_sk_fixture-go-key");

  await chooseProvider("DeepSeek");
  await expect(page.getByText(/Supported models: deepseek-flash/)).toBeVisible();
  await addConnection("DeepSeek", "DeepSeek team", "fixture-deepseek-key");
  await chooseProvider("Groq");
  await expect(page.getByText(/Supported models: llama-3.1-8b-instant/)).toBeVisible();
  await addConnection("Groq", "Groq team", "fixture-groq-key");
  await addModel.click();
  await page.getByLabel("Provider model ID").fill("llama-3.3-70b-versatile");
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("Context token limit").fill("1024");
  await page.getByLabel("Output token limit").fill("100");
  await page.getByLabel("Input USD / M tokens", { exact: true }).fill("1");
  await page.getByLabel("Output USD / M tokens", { exact: true }).fill("2");
  await page.getByRole("button", { name: "Save model" }).click();
  await expect(configuredModels.getByRole("listitem").filter({ hasText: "groq/llama-3.3-70b-versatile" })).toContainText("Groq team");

  await chooseProvider("Google Vertex AI");
  await expect(connectionPanel.getByLabel("Google Vertex AI API key")).toHaveCount(0);
  await connectionPanel.getByLabel("OAuth connection name").fill("Vertex service account");
  await connectionPanel.getByLabel("Workload profile").fill("vertex-test");
  await connectionPanel.getByRole("button", { name: "Add OAuth connection" }).click();
  await expect(connectionPanel.getByRole("listitem").filter({ hasText: "Vertex service account" })).toContainText("Workload identity · OAuth");
  await chooseProvider("Cerebras");
  await expect(page.getByText(/Supported models: qwen-3.8-27b/)).toBeVisible();
  await addConnection("Cerebras", "Cerebras team", "fixture-cerebras-key");

  await types.getByRole("link", { name: /^Image/ }).click();
  await chooseProvider("Seedream");
  await expect(connectionPanel.getByText("Primary text team", { exact: true })).toHaveCount(0);
  await addConnection("Seedream", "Image team", "fixture-image-company-key");
  await addModel.click();
  await page.getByLabel("Provider model ID").fill("fixture-browser-image");
  await page.getByLabel("API alias").fill("image/browser");
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("USD per 2048×2048 image").fill("0.04");
  await page.getByRole("button", { name: "Save model" }).click();
  await expect(page.getByRole("status").getByText("Changes saved.")).toBeVisible();

  await types.getByRole("link", { name: /^Speech/ }).click();
  await chooseProvider("ElevenLabs");
  await addConnection("ElevenLabs", "Voice team", "fixture-voice-company-key");
  await addModel.click();
  await page.getByLabel("Provider model ID").fill("fixture-browser-voice");
  await page.getByLabel("API alias").fill("voice/browser");
  await page.getByLabel("Pricing date or version").fill("fixture-v1");
  await page.getByLabel("USD per billed character unit").fill("0.00001");
  await page.getByLabel("Voice ID", { exact: true }).fill("testVoice");
  await page.getByLabel("Voice alias").fill("browser-narrator");
  await page.getByRole("button", { name: "Save model" }).click();
  await expect(page.getByRole("status").getByText("Changes saved.")).toBeVisible();

  await expect(types.getByRole("link", { name: /^Speech/ })).toHaveAttribute("aria-current", "page");
  await expect(types.getByRole("link", { name: /^Text/ })).toContainText(`openai/${model}`);
  await expect(types.getByRole("link", { name: /^Image/ })).toContainText("image/browser");
  await expect(types.getByRole("link", { name: /^Speech/ })).toContainText("voice/browser");
  await expect(page.getByRole("button", { name: "Check setup" })).toHaveCount(0);
  expect(await connector.activity()).toEqual({ providerCalls: 0, requests: 0, jobs: 0, storageChecks: 0 });

  await language.click();
  await page.getByRole("menuitem", { name: "한국어", exact: true }).click();
  await expect(page.getByRole("region", { name: "공급자 연결" })).toBeVisible();
  await page.getByRole("link", { name: "API 키", exact: true }).click();
  await page.getByRole("button", { name: "API 키 발급", exact: true }).click();
  await page.getByLabel("키 이름 (선택)").fill("브라우저 테스트 앱");
  await page.getByRole("dialog").getByRole("button", { name: "발급", exact: true }).click();
  const secret = page.getByRole("textbox", { name: "새 API 키", exact: true });
  await expect(secret).toBeVisible();
  const apiKey = await secret.inputValue();
  await expect(page.getByRole("listitem").filter({ hasText: "브라우저 테스트 앱" })).toBeVisible();
  await page.getByRole("button", { name: "숨기기", exact: true }).click();
  await expect(secret).toHaveCount(0);

  const quickStart = page.getByRole("region", { name: "빠른 시작" });
  await expect(quickStart.getByText(connector.gatewayURL, { exact: true })).toBeVisible();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: connector.consoleURL });
  await quickStart.getByRole("button", { name: "텍스트 스트리밍 · 복사" }).click();
  await expect(quickStart.getByText("복사했습니다.", { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain(`${connector.gatewayURL}/chat/completions`);
  expect(copied).toContain(`"model":"openai/${model}"`);
  expect(copied).toContain("$CONNECTOR_API_KEY");
  expect(copied.includes(apiKey)).toBe(false);
  await quickStart.getByText("이미지 생성", { exact: true }).click();
  await expect(quickStart.locator("pre", { hasText: "/images/generations" })).toContainText('"model":"image/browser"');
  await quickStart.getByText("음성 생성", { exact: true }).click();
  await expect(quickStart.locator("pre", { hasText: "/audio/speech" })).toContainText('"voice":"browser-narrator"');
  await page.setViewportSize({ width: 320, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.getByLabel("API 키 · 메뉴").click();
  await expect(page.getByRole("navigation", { name: "사이드 메뉴" }).getByRole("link", { name: "프로젝트", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });

  const sdk = new OpenAI({ apiKey, baseURL: connector.gatewayURL, maxRetries: 0, timeout: 5000 });
  const stream = await sdk.chat.completions.create({
    model: `openai/${model}`, messages: [{ role: "user", content: "Hello" }], max_completion_tokens: 10,
    stream: true, stream_options: { include_usage: true },
  });
  let reply = "";
  for await (const chunk of stream) reply += chunk.choices[0]?.delta.content ?? "";
  expect(reply).toBe("Browser verified");

  await page.getByRole("link", { name: "사용량 및 예산", exact: true }).click();
  const row = page.getByRole("row").filter({ hasText: model });
  await expect(row).toContainText("20 입력 / 5 출력");
  await expect(row).toContainText("$0.000028");
  await expect(row).toContainText("정산됨");
  await expect(page.getByText("$9.999972", { exact: false })).toBeVisible();

  await page.getByRole("navigation", { name: "사이드 메뉴" }).getByRole("link", { name: "프로젝트", exact: true }).click();
  await page.getByRole("link", { name: "프로젝트 추가", exact: true }).click();
  await page.getByLabel("프로젝트 이름").fill("Second project");
  await expect(page.getByText(/워크스페이스 잔액: \$24.999972/)).toBeVisible();
  await page.getByLabel("프로젝트 월 예산 (USD)").fill("0");
  await page.getByRole("button", { name: "프로젝트 만들기" }).click();
  await expect(page.getByRole("heading", { name: "공급자 및 모델" })).toBeVisible();
  await expect(page.getByRole("region", { name: "공급자 연결" }).getByText("Primary text team", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "예산 변경", exact: true }).click();
  await expect(page.getByText(/월 한도가 \$0입니다/)).toBeVisible();
  await page.getByRole("link", { name: "API 키", exact: true }).click();
  for (const capability of ["image", "speech", "decision"]) {
    await expect(quickStart.locator(`a[href$="?type=${capability}"]`)).toHaveText("기본 모델 설정");
  }
  await expect(quickStart.locator("pre", { hasText: "/chat/completions" })).toContainText('"model":"workspace-text"');
  await page.getByRole("button", { name: /현재 프로젝트/ }).click();
  await page.getByRole("menuitem", { name: "Browser onboarding" }).click();
  await expect(quickStart.locator("pre", { hasText: "/chat/completions" })).toContainText(`"model":"openai/${model}"`);
});
