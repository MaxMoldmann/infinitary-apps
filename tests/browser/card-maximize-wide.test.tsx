import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CARD_SIZES } from "../../src/renderer/src/cards/cardGeometry";
import { MAXIMIZED_WIDEST_PX } from "../../src/renderer/src/cards/prototypeSrcdoc";
import { MAXIMIZE_LABEL, RESTORE_LABEL } from "../../src/renderer/src/design/cards/cardSizeWords";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { bodyDrawn, inCardBody, showCard, stageAtRest } from "./stack";
import { openWindow } from "./window";

// INF-10197's approved plan, question 4 (Widen): a maximized card in a wide
// window no longer reads in its top left corner. Prose keeps its 66ch measure
// and a drawing its own width, both centred; tables, code and pictures take
// more room, up to a limit, centred; a preview takes the window up to that
// limit. The captain's rule beside it: nothing scales the card, so type keeps
// the size the display setting and the app's Size give it.

const READING = "Compare the two release plans";
const PREVIEW = "Preview of the release page";
const DRAWING = 750;
const PICTURE = 1_600;
const PICTURE_SRC = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${PICTURE}" height="400"><rect width="100%" height="100%" fill="teal"/></svg>`,
)}`;
const READING_BODY =
  `<p>I recommend the second plan: it keeps billing and login in one release, so people sign in once and see one set of changes.</p>` +
  `<figure aria-label="Two plans"><svg viewBox="0 0 ${DRAWING} 120" width="100%"><rect x="0" y="20" width="340" height="80"/></svg></figure>` +
  `<table><tr><th>Plan</th><th>Ships</th></tr><tr><td>One</td><td>Tuesday</td></tr></table>` +
  `<pre>pnpm release --plan two</pre>` +
  `<img src="${PICTURE_SRC}" alt="The release calendar" width="${PICTURE}" height="400">`;
const PREVIEW_BODY = `<style>.page { display: grid; grid-template-columns: 200px 1fr; }</style><div class="page"><nav>Releases</nav><p>Release page</p></div>`;

/** An element's box across the frame: its left edge, its width, and how far its centre is from the frame's. */
type Across = { left: number; width: number; offCentre: number };
type Read = {
  boxes: Record<string, Across>;
  marked: boolean;
  size: string;
  zoom: string;
};

/** Reads the body's document; it runs in the frame from its source, so it calls nothing outside itself. */
function readBody(selectors: string[]): Read {
  const centre = document.documentElement.clientWidth / 2;
  const boxes: Record<string, Across> = {};
  for (const selector of selectors) {
    const at = (document.querySelector(selector) as Element).getBoundingClientRect();
    boxes[selector] = {
      left: at.left,
      width: at.width,
      offCentre: Math.abs(at.left + at.width / 2 - centre),
    };
  }
  return {
    boxes,
    marked: document.documentElement.hasAttribute("data-inf-maximized"),
    size: getComputedStyle(document.querySelector("p") as Element).fontSize,
    zoom: getComputedStyle(document.documentElement).zoom,
  };
}

const read = (title: string, ...selectors: string[]) => inCardBody(title, readBody, selectors);
const box = async (title: string, selector: string) =>
  (await read(title, selector)).boxes[selector] as Across;

async function press(label: string): Promise<void> {
  const button = page.getByRole("button", { name: label, exact: true }).query() as HTMLElement;
  button.focus();
  await userEvent.keyboard("{Enter}");
  await stageAtRest();
}

async function maximize(): Promise<void> {
  await press(MAXIMIZE_LABEL);
  await expect
    .poll(() => document.querySelector("[data-card-layer][data-card-maximized]") !== null)
    .toBe(true);
}

async function restore(): Promise<void> {
  await press(RESTORE_LABEL);
  await expect
    .poll(() => document.querySelector("[data-card-layer][data-card-maximized]") === null)
    .toBe(true);
}

test("a maximized card in a wide window centres its text and drawing and widens its table, code and picture", async () => {
  const bridge = fakeBridge(
    await seededHome({
      cards: [
        { title: READING, body: READING_BODY },
        { title: PREVIEW, body: PREVIEW_BODY },
      ],
    }),
  );
  // An ultrawide window at Size 100%.
  await page.viewport(3_440, 1_400);
  await openWindow(bridge);
  await showCard(READING);
  await bodyDrawn(READING);

  const stage = await read(READING, "p", "svg");
  // On the stage the body still starts at its left edge.
  expect(stage.marked).toBe(false);
  expect(stage.boxes.svg?.left).toBe(stage.boxes.p?.left);

  await maximize();
  await expect.poll(async () => (await read(READING)).marked).toBe(true);
  await expect.poll(async () => (await box(READING, "p")).offCentre).toBeLessThanOrEqual(1);
  const wide = await read(READING, "p", "svg", "table", "pre", "img");
  const {
    p: text,
    svg: drawing,
    table,
    pre: code,
    img: picture,
  } = wide.boxes as Record<string, Across>;
  expect(text?.width).toBe(stage.boxes.p?.width);
  expect(drawing?.width).toBe(DRAWING);
  expect(drawing?.offCentre).toBeLessThanOrEqual(1);
  expect(table?.width).toBeGreaterThanOrEqual(CARD_SIZES.full);
  expect(table?.offCentre).toBeLessThanOrEqual(1);
  expect(code?.offCentre).toBeLessThanOrEqual(1);
  expect(picture?.width).toBe(PICTURE);
  expect(picture?.offCentre).toBeLessThanOrEqual(1);
  expect(wide.size).toBe(stage.size);
  expect(wide.zoom).toBe(stage.zoom);

  await restore();
  await expect.poll(async () => (await read(READING)).marked).toBe(false);
  await expect.poll(async () => (await box(READING, "p")).left).toBe(stage.boxes.p?.left);

  // A preview lays out its own measure: it takes the window up to the limit, centred.
  await showCard(PREVIEW);
  await bodyDrawn(PREVIEW);
  await maximize();
  await expect.poll(async () => (await read(PREVIEW)).marked).toBe(true);
  await expect.poll(async () => (await box(PREVIEW, "body")).width).toBe(MAXIMIZED_WIDEST_PX);
  expect((await box(PREVIEW, "body")).offCentre).toBeLessThanOrEqual(1);
});
