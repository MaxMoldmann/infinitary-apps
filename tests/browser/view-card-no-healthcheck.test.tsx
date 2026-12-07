import type { CardNote } from "@shared/cardNotes";
import type { ThisMac } from "@shared/devices";
import { expect, test } from "vitest";
import { page, userEvent } from "vitest/browser";
import { fakeBridge } from "./bridge";
import { seededHome, subscribed } from "./freshHome";
import { bodyDrawn, stageAtRest } from "./stack";
import { openSize, openWindow } from "./window";

/**
 * INF-10325's approved plan, part health-checks-once, from an outside request
 * about slow clicks on a computer that controls the first mate's over a
 * high-latency link: a card shown, seen and answered there asks the first
 * mate's computer no healthcheck. The window reads what that computer takes
 * from `ThisMac`, which the view's program fills from each welcome
 * (docs/view.md, "What the cards there read"; the welcome side is
 * `src/main/view/viewBackend.test.ts`). The healthcheck here never answers, so
 * a sighting or a press that waits on it never goes; the press carries a note
 * from the card's field, the path that asked before.
 */

/** The card the seed (tests/helpers/browserHomes/view-card-no-healthcheck.ts) puts on the home. */
const CARD_ID = "harbour";
const TITLE = "Pick the harbour";
// Its key hint joins the name once a note waits in the field.
const BUTTON = /^South harbour/;

/** A computer controlling the first mate on Mac mini, whose welcome listed every card change. */
const VIEW: ThisMac = {
  role: "view",
  name: "Mac mini",
  address: "192.168.1.20",
  joinedAt: Date.now() - 3_600_000,
  contact: "in-reach",
  readOnly: null,
  heardAt: Date.now(),
  caughtUp: 0,
  cardAnnotations: true,
  notePlaces: true,
  choiceAttachments: true,
  crewmateFiles: true,
  seenUpdates: true,
  cardDrafts: true,
};

const NOTE: CardNote = {
  start: 0,
  key: "p:0",
  kind: "paragraph",
  excerpt: "The south harbour is open after the tide.",
  comment: "Only after the evening tide",
  line: 1,
};

test("a card shown, seen and answered with a note on a view asks its home no healthcheck", async () => {
  const bridge = fakeBridge(subscribed(await seededHome()));
  bridge.answer("inf:devices:this-mac", VIEW);
  bridge.answer("inf:app:healthcheck", () => new Promise(() => {}));
  bridge.answer("inf:cards:seen-update", { ok: true });
  bridge.answer("inf:cards:act", { ok: true });
  await openSize();
  await openWindow(bridge);
  const button = page.getByRole("button", { name: BUTTON });
  await expect.element(button).toBeVisible();
  await bodyDrawn(TITLE);
  await stageAtRest();

  // Seen: the sighting goes as one request, with no healthcheck before it.
  await expect.poll(() => bridge.requests("inf:cards:seen-update").length).toBeGreaterThan(0);
  expect(bridge.requests("inf:cards:seen-update")[0]?.[0]).toBe(CARD_ID);

  // Answered: a note waiting in the card's field goes with the press.
  const { useShellStore } = await import("../../src/renderer/src/app/store");
  useShellStore.setState((s) => ({ replyNotes: { ...s.replyNotes, [CARD_ID]: [NOTE] } }));
  await userEvent.click(button);
  await expect.poll(() => bridge.requests("inf:cards:act").length).toBe(1);
  const [cardId, actionId, , value] = bridge.requests("inf:cards:act")[0] ?? [];
  expect([cardId, actionId]).toEqual([CARD_ID, "south"]);
  expect((value as { notes?: CardNote[] } | undefined)?.notes?.map((n) => n.comment)).toEqual([
    NOTE.comment,
  ]);

  expect(bridge.requests("inf:app:healthcheck")).toEqual([]);
});
