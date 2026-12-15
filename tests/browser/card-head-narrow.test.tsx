import * as m from "@shared/i18n/messages.generated";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CARD_DRAG_MIN } from "../../src/renderer/src/cards/cardGeometry";
import { fakeBridge } from "./bridge";
import { seededHome } from "./freshHome";
import { intersects, type Rect } from "./layout";
import { inShown, stageAtRest } from "./stack";
import { APP_WINDOW, openWindow } from "./window";

/**
 * A card's head keeps its parts whole and apart (the captain's report: in a
 * small window a review card's model chip broke its name letter by letter
 * and was drawn over the task's key; design skill
 * `components/cards/ResponseCard.prompt.md`, the model chip): the chip rides
 * the head's first row when the words move under the kind and the age, and
 * follows the words when the first row has no room for it.
 */

const TITLE = "Review the stop-older-copy change";
const CARD = "Review of the update change: three choices on stopping an older copy at an update";
const MODEL = "DeepSeek: DeepSeek Flash Latest";

const box = (element: Element): Rect => element.getBoundingClientRect();

/** The parts a card head draws: its kind, its age and the words that follow them. */
const HEAD_PARTS = ["kind", "finding", "age", "key", "meta", "model"] as const;
type HeadPart = (typeof HEAD_PARTS)[number];
const middle = (rect: Rect) => rect.y + rect.height / 2;

/** The shown card's head chip reading `words`: the outermost part of the head that reads only them. */
function headChip(words: string): Element {
  const chip = [...inShown("[data-card-head]").querySelectorAll("*")].find(
    (part) => part.textContent === words && part.parentElement?.textContent !== words,
  );
  if (!chip) throw new Error(`The shown card's head drew no chip reading ${words}`);
  return chip;
}

function headParts(): Record<string, Element> {
  const corner = [...inShown("[data-card-corner]").querySelectorAll("button")];
  return {
    kind: headChip(m.uiCardKindDecision()),
    finding: headChip(m.cardReviewFinding()),
    age: inShown("[data-card-age-words]"),
    key: inShown("[data-card-key]"),
    meta: inShown("[data-card-meta]"),
    model: inShown("[data-model-chip]"),
    ...Object.fromEntries(corner.map((button) => [button.getAttribute("aria-label"), button])),
  };
}

/**
 * Returns once the head's look has settled: every face the page asked for
 * has loaded and the stage has drawn it at rest. A part measured while its
 * face is still loading is measured in the computer's fallback, whose width
 * differs from the face the window draws in: on Linux the default mono face
 * sets the model chip's name narrower than the code font does.
 */
async function headSettled(): Promise<void> {
  await document.fonts.ready;
  await stageAtRest();
}

function overlaps(): string[] {
  const parts = Object.entries(headParts());
  return parts.flatMap(([name, part], at) =>
    parts
      .slice(at + 1)
      .filter(([, other]) => intersects(box(part), box(other)))
      .map(([other]) => `${name} over ${other}`),
  );
}

test("a head that wraps gives its model chip the first row, and the rows under it when it will not fit", async () => {
  const bridge = fakeBridge(await seededHome({ title: TITLE, card: CARD, model: MODEL }));
  // The core records that the captain saw the card, as it does.
  bridge.answer("inf:cards:seen-update", { ok: true });
  await page.viewport(APP_WINDOW.width, APP_WINDOW.height);
  await openWindow(bridge);
  await expect.element(page.getByRole("region", { name: CARD, exact: true })).toBeVisible();
  await headSettled();

  const line = inShown("[data-card-head-line]");
  const edge = document.querySelector<HTMLElement>('[data-card-layer] [data-card-edge="right"]');
  if (!edge) throw new Error("The shown card drew no right edge");
  edge.focus();
  const rowOf = (part: Element) => middle(box(part));
  const drawn = () => {
    const parts = headParts();
    const missing = HEAD_PARTS.filter((name) => !parts[name]);
    if (missing.length) throw new Error(`The head drew no ${missing.join(", ")}`);
    return parts as Record<string, Element> & Record<HeadPart, Element>;
  };
  const step = async (key: string) => {
    await userEvent.keyboard(key);
    await headSettled();
  };

  // A head that fits on one row keeps the order it always had: the words,
  // and then the chip at the end of them.
  await step("{End}");
  const wide = drawn();
  const widest = box(wide.model);
  for (const [name, part] of Object.entries(wide)) {
    expect(
      Math.abs(rowOf(part) - rowOf(wide.model)),
      `${name} sits on the head's one row`,
    ).toBeLessThanOrEqual(1);
  }
  expect(widest.x, "the chip ends the words' row").toBeGreaterThan(box(wide.meta).x);
  expect(overlaps()).toEqual([]);

  // Narrowed until the words have to move under the kind and the age, the
  // chip takes that first row's right content edge, level with them and with
  // the corner's buttons, and the key and the meta line start the row under.
  let wrapped = wide;
  for (let press = 0; press < 16; press++) {
    await step("{ArrowLeft}");
    wrapped = drawn();
    if (box(wrapped.meta).y > box(wrapped.kind).y + box(wrapped.kind).height) break;
  }
  expect(box(wrapped.meta).y, "the words move under the chips").toBeGreaterThan(
    box(wrapped.kind).y + box(wrapped.kind).height,
  );
  expect(rowOf(wrapped.age), "the age stays on the head's top row").toBeCloseTo(
    rowOf(wrapped.kind),
    0,
  );
  expect(rowOf(wrapped.model), "the chip rides the head's top row").toBeCloseTo(
    rowOf(wrapped.kind),
    0,
  );
  const close = inShown("[data-card-corner]").querySelector("button");
  if (!close) throw new Error("The head drew no corner button");
  expect(rowOf(wrapped.model), "the chip is level with the corner's buttons").toBeCloseTo(
    rowOf(close),
    0,
  );
  expect(
    box(wrapped.model).x + box(wrapped.model).width,
    "the chip keeps the head's right content edge",
  ).toBeCloseTo(box(line).x + box(line).width, 0);
  expect(rowOf(wrapped.key), "the key starts the words' row").toBeCloseTo(rowOf(wrapped.meta), 0);
  expect(overlaps()).toEqual([]);

  // Narrowed until the first row has no room for it, the chip follows the
  // words on the row under them, whole and clear of everything.
  await step("{Home}");
  const layer = document.querySelector("[data-card-layer]") as Element;
  await expect.poll(() => box(layer).width).toBeCloseTo(CARD_DRAG_MIN, 0);
  await headSettled();
  const narrow = drawn();
  expect(rowOf(narrow.model), "the chip follows the words").toBeGreaterThan(rowOf(narrow.meta));
  expect(box(narrow.model).width, "the chip keeps its whole name").toBeCloseTo(widest.width, 0);
  expect(box(narrow.model).height, "the chip keeps its name on one line").toBeCloseTo(
    widest.height,
    0,
  );
  // The chip stands whole inside the window and inside every ancestor that
  // clips it, the guard toBeInViewport({ ratio: 1 }) gave. That matcher's ratio
  // rounds just below 1 at a fractional height (0.99999994 reads as 1.000), so
  // the boxes are compared directly, with half a pixel of tolerance.
  await expect
    .poll(() => {
      const chip = box(narrow.model);
      const slack = 0.5;
      const within = (outer: Rect) =>
        chip.x >= outer.x - slack &&
        chip.y >= outer.y - slack &&
        chip.x + chip.width <= outer.x + outer.width + slack &&
        chip.y + chip.height <= outer.y + outer.height + slack;
      if (!within({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }))
        return false;
      for (let node = narrow.model.parentElement; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.overflowX === "visible" && style.overflowY === "visible") continue;
        if (!within(box(node))) return false;
      }
      return true;
    })
    .toBe(true);
  expect(overlaps()).toEqual([]);
  expect([...new Set(bridge.unanswered)]).toEqual([]);
});
