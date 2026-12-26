import * as m from "@shared/i18n/messages.generated";
import type { RepoView } from "@shared/repos";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { shown } from "./devicesTab";
import { seededHome } from "./freshHome";
import { APP_WINDOW, openWindow } from "./window";

/**
 * The captain's ask about the Add a repository button having too little
 * room, applied by the approved plan's add-repository-room: at 960 x 640,
 * in a project holding two repositories, the Repositories strip gives Add a
 * repository 12 px horizontal padding, 8 px between its plus and label, 8 px
 * after the last repository tab, and keeps the label on one line.
 */

const PROJECT = { name: "wallet", key: "WAL" } as const;
const SECOND = "wallet-api";
const SMALL = { width: 960, height: 640 } as const;

test("Add a repository keeps its label on one line with 12 px padding and 8 px gaps at 960 x 640", async () => {
  const home = await seededHome({ project: PROJECT, second: SECOND });
  const repos = home["inf:repos:list"] as RepoView[];
  if (!repos.some((repo) => repo.name === SECOND)) {
    throw new Error(`The seeded home lists no ${SECOND}`);
  }
  await page.viewport(SMALL.width, SMALL.height);
  try {
    await openWindow(fakeBridge(home));
    await userEvent.click(page.getByRole("button", { name: "Settings", exact: true }));
    await userEvent.click(page.getByRole("tab", { name: "Projects", exact: true }));
    await userEvent.click(await shown(`[data-project-line="${PROJECT.key}"]`));
    await shown("[data-repository-strip]");
    await shown("[data-add-repository-tab]");

    const layout = (() => {
      const strip = document.querySelector<HTMLElement>("[data-repository-strip]");
      const add = document.querySelector<HTMLButtonElement>("[data-add-repository-tab]");
      const tablist = strip?.querySelector<HTMLElement>('[role="tablist"]');
      const tabs = [...(strip?.querySelectorAll<HTMLElement>("[data-repository-tab]") ?? [])];
      const plus = add?.querySelector("svg");
      const lastTab = tabs[tabs.length - 1];
      if (!strip || !add || !tablist || !plus || !lastTab) {
        throw new Error(
          "The Repositories strip is missing its tabs, plus or Add a repository button",
        );
      }
      const label = [...add.childNodes].find(
        (node): node is Text =>
          node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim().length > 0,
      );
      if (!label) throw new Error("The Add a repository button has no label text");
      const range = document.createRange();
      range.selectNodeContents(label);
      const labelRects = [...range.getClientRects()];
      const labelBox = range.getBoundingClientRect();
      const plusBox = plus.getBoundingClientRect();
      const addBox = add.getBoundingClientRect();
      const lastTabBox = lastTab.getBoundingClientRect();
      const addStyle = getComputedStyle(add);
      return {
        label: label.textContent?.trim(),
        labelLines: new Set(labelRects.map((rect) => Math.round(rect.top))).size,
        paddingTop: Number.parseFloat(addStyle.paddingTop),
        paddingBottom: Number.parseFloat(addStyle.paddingBottom),
        paddingLeft: Number.parseFloat(addStyle.paddingLeft),
        paddingRight: Number.parseFloat(addStyle.paddingRight),
        plusToLabel: labelBox.left - plusBox.right,
        leftPadDrawn: plusBox.left - addBox.left,
        lastTabToAdd: addBox.left - lastTabBox.right,
        tablistGap: Number.parseFloat(getComputedStyle(tablist).columnGap),
        stripGap: Number.parseFloat(getComputedStyle(strip).columnGap),
        tabPaddingLeft: Number.parseFloat(getComputedStyle(lastTab).paddingLeft),
        tabPaddingRight: Number.parseFloat(getComputedStyle(lastTab).paddingRight),
      };
    })();

    expect(layout.label).toBe(m.settingsAddRepositoryTitle());
    expect(layout.labelLines).toBe(1);
    expect(layout.paddingTop).toBe(8);
    expect(layout.paddingBottom).toBe(8);
    expect(layout.paddingLeft).toBe(12);
    expect(layout.paddingRight).toBe(12);
    // The drawn left padding matches the computed value, and the flex gap
    // sits between the plus and the label's first line.
    const measured = JSON.stringify(layout);
    expect(Math.abs(layout.leftPadDrawn - 12), measured).toBeLessThanOrEqual(0.5);
    expect(Math.abs(layout.plusToLabel - 8), measured).toBeLessThanOrEqual(0.5);
    expect(Math.abs(layout.stripGap - 8), measured).toBeLessThanOrEqual(0.5);
    expect(Math.abs(layout.lastTabToAdd - 8), measured).toBeLessThanOrEqual(0.5);
    expect(layout.tablistGap).toBe(4);
    expect(layout.tabPaddingLeft).toBe(8);
    expect(layout.tabPaddingRight).toBe(8);
  } finally {
    await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  }
});
