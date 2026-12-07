import { expect, test } from "@playwright/test";
import { CardStore } from "../../src/core/storage/cardStore";
import { openDatabase } from "../../src/core/storage/db";
import { scratchDir } from "../helpers/scratchDirs";
import { type LaunchedApp, launchApp } from "./launch";
import { resizeWindow } from "./layout";
import { showCard, shownCard } from "./stack";
import { pressKey } from "./windowKeys";

/**
 * INF-10325's approved plan, part health-checks-once, from the outside
 * request (#356) about slow clicks on a view over a high-latency link: a card
 * shown, seen and answered on a view asks the first mate's computer no
 * healthcheck, since the view's program tells the window what that home takes
 * from each welcome (docs/view.md, "What the cards there read"). The data: the
 * first mate's computer holding one ready card with a button, and a second app
 * joined to it as a view, both on this Mac with their own data. The view's
 * healthcheck never answers and counts each ask, so a card that waits on one
 * is never marked seen there and the count says it asked.
 */

const TITLE = "Pick the harbour";

test("a card shown, seen and answered on a view asks its home no healthcheck", async () => {
  test.setTimeout(120_000);
  const userDataDir = scratchDir("infinitary-view-no-healthcheck-");
  const db = openDatabase(userDataDir);
  new CardStore(db).upsert({
    id: "harbour",
    title: TITLE,
    author: "firstmate",
    priority: 50,
    meta: "firstmate",
    body: "<p>The south harbour is open after the tide.</p>",
    status: "ready",
    createdAt: Date.now(),
    actions: [{ id: "south", label: "South harbour", default: true }],
  });
  db.close();
  const home = await launchApp({ userDataDir, withMockProvider: true });
  let view: LaunchedApp | undefined;
  try {
    const invite = await home.page.evaluate(() =>
      window.infinitary.devices.invite({ kind: "mac" }),
    );
    view = await launchApp();
    const { app, page } = view;
    // Joining starts the window over as the other Mac's, so the call is not awaited in it.
    await page.evaluate((link) => {
      void window.infinitary.devices.join(link);
    }, invite.link);
    const remote = page.locator("[data-remote-control]");
    await expect(remote).toHaveAttribute("data-remote-control", "in-reach");
    await app.evaluate(({ ipcMain }) => {
      const counted = globalThis as { healthchecks?: number };
      counted.healthchecks = 0;
      ipcMain.removeHandler("inf:app:healthcheck");
      ipcMain.handle("inf:app:healthcheck", () => {
        counted.healthchecks = (counted.healthchecks ?? 0) + 1;
        return new Promise(() => {});
      });
    });
    const asked = () =>
      app.evaluate(() => (globalThis as { healthchecks?: number }).healthchecks ?? 0);
    // The window starts over under the counting healthcheck, so its every card read is counted.
    await page.reload();
    await expect(remote).toHaveAttribute("data-remote-control", "in-reach");
    await resizeWindow(app, page, { width: 1280, height: 800 });
    const stateAtHome = () =>
      home.page.evaluate(
        async () =>
          (await window.infinitary.cards.list()).find((card) => card.id === "harbour") ?? null,
      );

    await test.step("shown and seen on the view, the home marks the card seen", async () => {
      await showCard(page, TITLE);
      // A hidden test window must actually gain foreground focus before its card counts as read.
      await shownCard(page, TITLE).locator("[data-card-title]").click();
      await expect.poll(async () => (await stateAtHome())?.currentUpdateSeen).toBe(true);
    });

    await test.step("answered on the view, the home takes the press", async () => {
      await pressKey(page.getByRole("button", { name: "South harbour", exact: true }), "Enter");
      await expect.poll(async () => (await stateAtHome())?.status ?? "gone").not.toBe("ready");
    });

    expect(await asked()).toBe(0);
  } finally {
    await view?.close();
    await home.close();
  }
});
