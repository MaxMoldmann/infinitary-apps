import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import * as m from "../../src/shared/i18n/messages.generated";
import { INTEGRATIONS_MCP_WORDS } from "../../src/shared/integrations";
import { scratchDir } from "../helpers/scratchDirs";
import { serveYouTrack, YOUTRACK_NEXT_TOKEN, YOUTRACK_TOKEN } from "../helpers/youtrackStandIn";
import { handoverCard, leaveSettings, offeredCard } from "./handoverCards";
import { askFirstmate } from "./lastTurn";
import type { LaunchedApp } from "./launch";
import { APP_CATALOG_PROMPT_MARKER } from "./mockProvider";
import { heroShot, regionShot } from "./pictures";
import { launchSecrets } from "./secretsHarness";
import { settingsSection } from "./settings";
import { focusOn, pressKey, runFromSearch, typeInto, untilFocused } from "./windowKeys";

let launched: LaunchedApp | undefined;

test.afterEach(async () => {
  await launched?.close();
  launched = undefined;
});

/**
 * YouTrack through a permanent token (docs/integrations.md, "YouTrack";
 * INA-36's part youtrack-connection: a YouTrack chip opens a setup whose
 * every step works from the keyboard, a token the instance refuses is not
 * kept, a good one adds a row as that person with the instance's tools, the
 * token is in no file Integrations writes, a token the instance stops
 * taking signs the row out until a new one is pasted, and the first mate's
 * offer opens the setup with nothing started).
 *
 * - Promised result: the chip opens the setup and focuses it; a refused token
 *   says so and leaves no row and no mark file; the address and token typed
 *   by keys and Connect add the row under the instance's default name, as the
 *   account the token belongs to, with every action at Asks you; no file holds
 *   the token and the instance saw only the token it took; a revoked token
 *   signs the row out on Check now, and Sign in again takes a new one by keys;
 *   the first mate's card opens the setup with the address filled in and
 *   nothing sent; Remove leaves the note that the token stays valid in YouTrack.
 * - Data: the stand-in YouTrack (`tests/helpers/youtrackStandIn.ts`) on this
 *   computer's loopback, which the MCP form allows over plain http.
 * - Completion signal: the setup's problem line, the row's account and
 *   actions, and the stand-in's record of the bearer on each request.
 * - Platform prerequisites: none.
 * - Shared resources: none.
 */
test("YouTrack connects with a permanent token from its setup by keys, signs out on a refused token and removes", async () => {
  const userDataDir = scratchDir("infinitary-youtrack-");
  const youtrack = await serveYouTrack("legacy");
  const name = `YouTrack (${new URL(youtrack.address).host})`;
  try {
    launched = await launchSecrets({ userDataDir, withMockProvider: true });
    const { app, page } = launched;
    const tab = settingsSection(page, "integrations");
    const setup = tab.locator("[data-integration-youtrack-setup]");
    const address = setup.getByLabel(m.integrationsYouTrackAddressField(), { exact: true });
    const token = setup.getByLabel(m.integrationsYouTrackTokenField(), { exact: true });
    const problem = setup.locator("[data-integration-youtrack-problem]");
    const rowId = async () =>
      (await page.evaluate(() => window.infinitary.integrations.list())).integrations.find(
        (entry) => entry.name === name,
      )?.id;

    await test.step("the YouTrack chip opens the setup, which takes focus", async () => {
      await runFromSearch(app, page, "settings.integrations");
      await pressKey(tab.locator("[data-integration-youtrack]"), "Enter");
      await untilFocused(setup);
      await expect(
        setup.getByRole("button", { name: m.integrationsSlackSetupConnect() }),
      ).toBeDisabled();
    });

    await test.step("a token the instance refuses is not kept, and the setup says why", async () => {
      await focusOn(address);
      await typeInto(address, youtrack.address);
      await focusOn(token);
      await typeInto(token, YOUTRACK_NEXT_TOKEN);
      const evidence =
        test.info().repeatEachIndex === 0 ? process.env.INFINITARY_TASK_EVIDENCE_DIR : undefined;
      if (evidence) {
        await regionShot(setup, join(evidence, "youtrack-setup-after.png"));
        await heroShot(app, page, { region: setup, name: "youtrack-connection" });
      }
      await pressKey(token, "Enter");
      await expect(problem).toHaveText(m.integrationsYouTrackTokenRefused(), { timeout: 30_000 });
      expect(await rowId()).toBeUndefined();
      expect(existsSync(join(userDataDir, "integrations", "mcp-youtrack.json"))).toBe(false);
      expect(youtrack.state.seen.filter(({ path }) => path === "/mcp")).toEqual([]);
    });

    await test.step("the right token typed by keys and Connect add the row as that person", async () => {
      await token.fill("");
      await typeInto(token, YOUTRACK_TOKEN);
      await pressKey(token, "Enter");
      await expect(setup).toHaveCount(0, { timeout: 30_000 });
      const id = await rowId();
      expect(id).toBeDefined();
      const view = await page.evaluate(() => window.infinitary.integrations.list());
      const row = view.integrations.find((entry) => entry.id === id);
      expect(row).toMatchObject({ kind: "mcp", account: "Mia Lind (mia)", health: "ok" });
      expect(row?.actions.length).toBeGreaterThan(0);
      expect(row?.actions.every((action) => action.rule === "ask")).toBe(true);
      for (const file of ["mcp.json", "mcp-youtrack.json"])
        expect(readFileSync(join(userDataDir, "integrations", file), "utf8")).not.toContain(
          YOUTRACK_TOKEN,
        );
      // The instance saw the refused token once, at Connect's check, and the good one on every later request.
      for (const { path, bearer } of youtrack.state.seen.filter(({ path: at }) => at === "/mcp"))
        expect([path, bearer]).toEqual(["/mcp", YOUTRACK_TOKEN]);
    });

    await test.step("a revoked token signs the row out, and Sign in again takes a new one by keys", async () => {
      youtrack.state.valid = YOUTRACK_NEXT_TOKEN;
      const id = (await rowId()) ?? "";
      const row = tab.locator(`[data-integration-row="${id}"]`);
      const label = m.settingsIntegrationsActionsLabel({ name });
      await pressKey(row.getByRole("button", { name: label }), "Enter");
      await pressKey(
        page
          .getByRole("menu", { name: label })
          .getByRole("menuitem", { name: m.settingsIntegrationsCheckNow() }),
        "Enter",
      );
      const detail = tab.locator(`[data-integration-youtrack-row="${id}"]`);
      await expect(detail).toContainText(m.integrationsYouTrackSignedOut());
      await pressKey(
        row.getByRole("button", { name: m.settingsIntegrationsSignInAgain(), exact: true }),
        "Enter",
      );
      const field = detail.getByLabel(m.integrationsYouTrackNewToken(), { exact: true });
      await untilFocused(field);
      await typeInto(field, YOUTRACK_NEXT_TOKEN);
      await pressKey(field, "Enter");
      await expect(detail).toHaveCount(0);
      expect(youtrack.state.seen.at(-1)?.bearer).toBe(YOUTRACK_NEXT_TOKEN);
      const view = await page.evaluate(() => window.infinitary.integrations.list());
      expect(view.integrations.find((entry) => entry.id === id)?.health).toBe("ok");
    });

    await test.step("the first mate's card opens the setup with the address filled in and nothing sent", async () => {
      const value = { kind: "mcp", name: "Work tracker", runs: "https://acme.youtrack.cloud/mcp" };
      const current = await page.evaluate(() => window.infinitary.integrations.list());
      const offer = offeredCard("integration-add", value, current);
      await leaveSettings(page);
      await askFirstmate(
        page,
        APP_CATALOG_PROMPT_MARKER + JSON.stringify({ action: "integration-add", value }),
      );
      const card = await handoverCard(page, offer);
      const before = youtrack.state.seen.length;
      await pressKey(card.getByRole("button", { name: offer.label, exact: true }), "Enter");
      await expect(address).toHaveValue("https://acme.youtrack.cloud");
      await expect(token).toHaveValue("");
      expect(youtrack.state.seen.length).toBe(before);
      await pressKey(
        setup.getByRole("button", { name: m.integrationsSignInCancel(), exact: true }),
        "Enter",
      );
    });

    await test.step("removing the row says the token stays valid in YouTrack", async () => {
      const id = (await rowId()) ?? "";
      const row = tab.locator(`[data-integration-row="${id}"]`);
      const label = m.settingsIntegrationsActionsLabel({ name });
      await pressKey(row.getByRole("button", { name: label }), "Enter");
      await pressKey(
        page
          .getByRole("menu", { name: label })
          .getByRole("menuitem", { name: INTEGRATIONS_MCP_WORDS.remove }),
        "Enter",
      );
      await expect(row).toHaveCount(0);
      await expect(tab.locator("[data-integration-youtrack-removed]")).toContainText(
        m.integrationsYouTrackRemoved(),
      );
    });
  } finally {
    await launched?.close();
    launched = undefined;
    await youtrack.http.close();
  }
});
