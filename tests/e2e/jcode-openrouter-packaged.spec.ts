import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { scratchDir } from "../helpers/scratchDirs";
import { seedAccountRoot } from "./accountFixtures";
import { chooseWhereFirstMateLives } from "./firstLaunch";
import { launchApp } from "./launch";
import { writeMockClaudeClient } from "./mockClaudeClient";
import { heroShot, windowShot } from "./pictures";

/**
 * The packaged build admits the bundled Jcode runtime: connecting OpenRouter
 * asks for an API key at once, with no browser-vs-key choice. An unpackaged
 * checkout keeps the switch off, so its OpenRouter chip still asks first.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function clients() {
  return {
    INFINITARY_CLAUDE_CLI: writeMockClaudeClient(scratchDir("infinitary-claude-stub-")),
  };
}

async function openIntelligence(page: Page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("tab", { name: "Intelligence" }).click();
  await expect(page.locator("[data-subscriptions]")).toBeVisible({ timeout: 15_000 });
}

test("an unpackaged checkout without the switch asks how to connect OpenRouter", async () => {
  test.setTimeout(90_000);
  const userDataDir = scratchDir("infinitary-e2e-");
  seedAccountRoot(userDataDir);
  const app = await launchApp({ userDataDir, env: clients() });
  try {
    await openIntelligence(app.page);
    await app.page
      .getByRole("button", { name: m.accountsConnectProvider({ provider: "OpenRouter" }) })
      .click();
    const choice = app.page.locator("[data-connect-method]");
    await expect(choice).toBeVisible({ timeout: 10_000 });
    await expect(choice.getByRole("button", { name: m.accountsConnectBrowser() })).toBeVisible();
    await expect(choice.getByRole("button", { name: "API key" })).toBeVisible();
    await windowShot(app.page, test.info().outputPath("unpackaged-openrouter-choice.png"));
  } finally {
    await app.close();
  }
});

test("a packaged build asks for an OpenRouter API key directly", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-e2e-");
  seedAccountRoot(userDataDir);
  const app = await launchApp({ userDataDir, packaged: true, env: clients() });
  try {
    await expect(app.page.locator('[data-first-run-gate="open"]')).toBeVisible();
    await chooseWhereFirstMateLives(app.page, "running");
    // The packaged entry hands the app a scratch resources folder: put the
    // vendored host binary where the builder's extraResources puts it.
    const resources = await app.app.evaluate(() => process.resourcesPath);
    const target = `${process.platform}-${process.arch === "arm64" ? "arm64" : "x64"}`;
    const binary = process.platform === "win32" ? "jcode.exe" : "jcode";
    mkdirSync(join(resources, "jcode", target), { recursive: true });
    symlinkSync(
      join(repoRoot, "vendor", "jcode", target, binary),
      join(resources, "jcode", target, binary),
    );
    await openIntelligence(app.page);
    await app.page
      .getByRole("button", { name: m.accountsConnectProvider({ provider: "OpenRouter" }) })
      .click();
    const prompt = app.page.locator('[data-connect-prompt="openrouter"]');
    await expect(prompt).toBeVisible({ timeout: 20_000 });
    await expect(prompt).toContainText(m.accountsJcodeKeyPrompt());
    await expect(app.page.locator("[data-connect-method]")).toHaveCount(0);
    await expect(app.page.getByRole("button", { name: "Sign in with your browser" })).toHaveCount(
      0,
    );
    await expect(prompt.getByPlaceholder(m.accountsJcodeKeyPlaceholder())).toBeVisible();
    await expect(prompt.getByRole("button", { name: m.accountsConnectSubmit() })).toBeVisible();

    await heroShot(app.app, app.page, {
      region: prompt,
      anchors: [
        app.page.locator("[data-subscriptions]").getByText(m.settingsSubscriptionsHeading()),
        app.page.locator('[data-connect-provider="openrouter"]'),
      ],
      name: "jcode-runtime-packaged",
    });
    await windowShot(app.page, test.info().outputPath("packaged-openrouter-prompt.png"));
  } finally {
    await app.close();
  }
});
