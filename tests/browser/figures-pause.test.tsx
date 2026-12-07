import type { Card } from "@shared/cards";
import { expect, test } from "vitest";
import { fakeBridge } from "./bridge";
import { characters, firstmateIdle, nearCrew } from "./crew";
import { seededHome, subscribed } from "./freshHome";
import { answerStack, shownEntry, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * The first mate and the crew draw 60 frames a second while they can be
 * seen and do no frame work while they cannot (docs/renderer.md, "When the
 * figures can be seen"). The captain: "keep 60fps but when window is not
 * visible then we should pause the work". Chromium marks the page hidden
 * for a minimized, hidden or covered window or one on another Space; the
 * main process reports a locked screen, a sleeping display or a screen
 * saver as nobody present; and the figures stop once they have faded
 * behind the card stack, where their state name still follows the first
 * mate.
 */

const TITLE = "Nightly backup";

/** Every animation frame the page runs, counted as the window draws them. */
const frames = { count: 0 };
const requestFrame = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (callback) =>
  requestFrame((time) => {
    frames.count += 1;
    callback(time);
  });

/** The animation frames the page runs over half a second, after a moment to settle. */
async function framesOverHalfASecond(): Promise<number> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  const from = frames.count;
  await new Promise((resolve) => setTimeout(resolve, 500));
  return frames.count - from;
}

/** Chromium's report of a window nobody can see, as a minimized or covered window's page reads it. */
function pageHidden(hidden: boolean): void {
  if (hidden) Object.defineProperty(document, "hidden", { value: true, configurable: true });
  else Reflect.deleteProperty(document, "hidden");
  document.dispatchEvent(new Event("visibilitychange"));
}

const label = () => characters()[0]?.getAttribute("aria-label");

test("the figures draw while they can be seen and run no frames while the page is hidden, nobody is present or a card covers them", async () => {
  const home = await seededHome({ title: TITLE });
  const saved = home["inf:cards:list"] as Card[];
  const bridge = fakeBridge(subscribed({ ...home, "inf:cards:list": [] }));
  answerStack(bridge, { ...home, "inf:cards:list": saved });
  // A computer that tells presence is asked how long nobody has touched it.
  bridge.answer("inf:window:idle", { seconds: 0 });
  await openSize();
  await openWindow(bridge);
  await firstmateIdle();
  nearCrew();

  // Section: shown, both loops draw on every frame the window gives them.
  expect(await framesOverHalfASecond(), "frames while shown").toBeGreaterThan(15);

  // Section: the page hidden, as Chromium reads a minimized, hidden or covered window.
  pageHidden(true);
  expect(await framesOverHalfASecond(), "frames while the page is hidden").toBe(0);
  pageHidden(false);
  expect(await framesOverHalfASecond(), "frames once the page shows again").toBeGreaterThan(15);

  // Section: nobody present, as main reports a locked screen or a sleeping display.
  bridge.push("inf:window:presence", { away: true, watched: true });
  expect(await framesOverHalfASecond(), "frames while nobody is present").toBe(0);
  bridge.push("inf:window:presence", { away: false, watched: true });
  expect(await framesOverHalfASecond(), "frames once someone is back").toBeGreaterThan(15);

  // Section: a card on the stack; once the figures have faded behind it, no frames.
  bridge.push("inf:cards", saved);
  await expect.poll(() => shownEntry()).not.toBeNull();
  await stageAtRest();
  expect(await framesOverHalfASecond(), "frames behind the card stack").toBe(0);

  // Behind the stack the state name still follows the first mate's turn.
  bridge.push("inf:events", [{ type: "firstmate_state", busy: true }]);
  await expect
    .poll(label, { message: "a turn starts behind the stack" })
    .toBe("First mate - working");
  bridge.push("inf:events", [{ type: "firstmate_state", busy: false }]);
  await expect.poll(label, { message: "the turn ends behind the stack" }).toBe("First mate - idle");
  // An emote plays out on its own clock: its name shows, then idle once its time is up.
  bridge.push("inf:events", [{ type: "firstmate_emote", emote: "celebrate" }]);
  await expect
    .poll(label, { message: "an emote starts behind the stack" })
    .toBe("First mate - celebrate");
  await expect
    .poll(label, { message: "the emote ends behind the stack", timeout: 10_000 })
    .toBe("First mate - idle");
  expect(await framesOverHalfASecond(), "frames after the turn behind the stack").toBe(0);

  // Section: the card leaves and both figures draw again.
  bridge.push("inf:cards", []);
  await expect.poll(() => shownEntry()).toBeNull();
  expect(await framesOverHalfASecond(), "frames once the card leaves").toBeGreaterThan(15);
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
