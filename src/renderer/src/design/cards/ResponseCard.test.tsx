import { CARD_LEAVE } from "@shared/cardLeave";
import * as m from "@shared/i18n/messages.generated";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Button } from "../core/Button";
import { CardSizeContext } from "./CardSize";
import { MAXIMIZE_LABEL, RESTORE_LABEL } from "./cardSizeWords";
import { ResponseCard } from "./ResponseCard";

describe("ResponseCard chrome", () => {
  it("gives every card a non-ending corner and leaves a note without a Done button", () => {
    const html = renderToStaticMarkup(
      <ResponseCard kind="note" title="Quota note" meta="firstmate">
        All steady.
      </ResponseCard>,
    );
    expect(html).toContain(`aria-label="${CARD_LEAVE["window-panel"].label}"`);
    expect(html).not.toContain(">Done</");
  });

  // INA-34 (the captain: one coloured band at the top of the card holding the
  // kind and the author, turning to a dark yellow by three days, "the age ...
  // printed in words as well right after the first mate text").
  it("wears the card's age on its head's top row, ahead of the words that move under it", () => {
    const threeDays = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const html = renderToStaticMarkup(
      <ResponseCard
        kind="decision"
        title="Add the footer links"
        meta="first mate"
        ageAt={threeDays}
      >
        Pick one.
      </ResponseCard>,
    );
    // At three days the head's fill is the dark yellow whole. The age stands
    // beside the chips, ahead of the meta words, which is the row the head keeps
    // when the words move under them (INA-39, the captain: "always show the age
    // of the card text on the top even when the band is wrapped into 2 lines").
    expect(html).toContain('data-card-age="full"');
    expect(html).toContain("--card-age-band) 100%");
    expect(html).toContain('data-card-meta=""');
    expect(html).toContain(`>${m.cardAgeDays({ count: 3 })}</time>`);
    expect(html.indexOf("data-card-age-words")).toBeGreaterThan(
      html.indexOf(m.uiCardKindDecision()),
    );
    expect(html.indexOf("data-card-age-words")).toBeLessThan(html.indexOf('data-card-meta=""'));
    // A card inside its first 15 minutes wears the card's own colour.
    const fresh = renderToStaticMarkup(
      <ResponseCard kind="note" title="Just filed" meta="first mate" ageAt={Date.now()} />,
    );
    expect(fresh).toContain('data-card-age="fresh"');
    expect(fresh).toContain("--card-age-band) 0%");
  });

  it("reads where a card's task runs right after its meta line, as its own words", () => {
    const title = "Fix the footer links on the pricing page and recheck the mobile layout";
    const html = renderToStaticMarkup(
      <ResponseCard
        kind="note"
        title="Footer fixed"
        meta={title}
        place="on Mac mini"
        model="GPT-6 Sol"
      >
        Done.
      </ResponseCard>,
    );
    // The meta line, then the place in its own element that keeps its
    // width, so the meta line is the one that gives way; then the model chip.
    const head = html.match(
      /<span data-card-meta="" style="[^"]*">([^<]*)<\/span><span data-card-place="" style="([^"]*)">([^<]*)<\/span><\/span><span data-model-chip=""/,
    );
    expect(head?.[1]).toBe(title);
    expect(head?.[2]).toContain("flex-shrink:0");
    expect(head?.[3]).toBe("· on Mac mini");
    // Alone, with no meta line before it, it needs no separator.
    expect(renderToStaticMarkup(<ResponseCard place="on Mac mini">Done.</ResponseCard>)).toMatch(
      /<span data-card-place="" style="[^"]*">on Mac mini<\/span>/,
    );
  });

  // INA-38's approved plan, part lift-model-chip: the key, the meta line and
  // the place are one group and the chip ends it, which is the order the head
  // keeps until a window measures that the words wrap and lifts the chip to
  // its first row (tests/browser/card-head-narrow.test.tsx).
  it("ends the words' row with the model chip, and lifts none before a window measures", () => {
    const html = renderToStaticMarkup(
      <ResponseCard
        kind="decision"
        title="Footer fixed"
        taskKey={<span data-task-key="SCR-7">SCR-7</span>}
        meta="Fix the footer links"
        place="on Mac mini"
        model="GPT-6 Sol"
        ageAt={Date.now()}
      >
        Done.
      </ResponseCard>,
    );
    expect(html.indexOf("data-card-words")).toBeGreaterThan(-1);
    expect(html.indexOf("data-card-words")).toBeLessThan(html.indexOf("data-card-key"));
    expect(html.indexOf("data-card-meta")).toBeLessThan(html.indexOf("data-card-place"));
    expect(html.indexOf("data-card-place")).toBeLessThan(html.indexOf("data-model-chip"));
    expect(html).not.toContain("data-card-head-lift");
  });

  it("leads the head with the task's key when the card is about a task, and draws none otherwise (INF-358)", () => {
    const title = "Fix the footer links on the pricing page";
    const keyed = renderToStaticMarkup(
      <ResponseCard
        kind="decision"
        title="Footer fixed"
        taskKey={<span data-task-key="SCR-7">SCR-7</span>}
        meta={title}
        model="GPT-6 Sol"
      >
        Done.
      </ResponseCard>,
    );
    // The key first, whole, then the separator, then the meta line as its own
    // words, so what reads the meta line still reads the title alone.
    const head = keyed.match(
      /<span data-card-key="" style="([^"]*)"><span data-task-key="SCR-7">SCR-7<\/span><\/span><span aria-hidden="true">·<\/span><span data-card-meta="" style="[^"]*">([^<]*)<\/span>/,
    );
    expect(head?.[1]).toContain("flex-shrink:0");
    expect(head?.[2]).toBe(title);
    expect(keyed.indexOf("data-card-key")).toBeLessThan(keyed.indexOf("data-model-chip"));
    const plain = renderToStaticMarkup(
      <ResponseCard kind="note" title="Quota note" meta="firstmate">
        All steady.
      </ResponseCard>,
    );
    expect(plain).not.toContain("data-card-key");
    expect(plain).not.toContain(">·<");
  });

  // INF-4344 (the captain's direction C of INF-4341): a quick answer's card
  // says it is quick right after its kind, and a card that is not says nothing.
  it("draws the Quick answer mark after the kind chip only on a quick answer's card", () => {
    const quick = renderToStaticMarkup(
      <ResponseCard
        kind="decision"
        title="Our project caused it"
        meta="INF-4304"
        model="GPT-6 Sol"
        quick
      >
        Our own file-size check failed.
      </ResponseCard>,
    );
    const head = quick.match(
      /Decision<\/span><span data-card-quick="" style="[^"]*"><span style="([^"]*)">([^<]*)<\/span><\/span>/,
    );
    expect(head?.[2]).toBe(m.cardQuickAnswer());
    // The outline chip, not a control: no button and no Tab stop.
    expect(head?.[1]).toContain("background:transparent");
    expect(quick.indexOf("data-card-quick")).toBeLessThan(quick.indexOf("data-model-chip"));
    const research = renderToStaticMarkup(
      <ResponseCard kind="decision" title="Our project caused it" meta="INF-4305" model="GPT-6 Sol">
        Our own file-size check failed.
      </ResponseCard>,
    );
    expect(research).not.toContain("data-card-quick");
    expect(research).not.toContain(m.cardQuickAnswer());
  });

  it("draws the unsafe data line under the title only on a reader's card", () => {
    const reader = renderToStaticMarkup(
      <ResponseCard
        kind="note"
        title="Two issues need a reply"
        meta="INF-6390"
        asked="You asked: read the waiting issues"
        unsafeData
      >
        Issue 12 asks for a Windows build.
      </ResponseCard>,
    );
    expect(reader.match(/data-card-unsafe-data="" style="[^"]*">([^<]*)<\/div>/)?.[1]).toBe(
      m.cardReaderUnsafeData(),
    );
    // The card's middle is a reversed column, so a higher order draws higher:
    // the line sits under the You asked line and above the body, and the
    // markup reads in that same order.
    const order = (row: string) =>
      Number(reader.match(new RegExp(`${row}="" style="[^"]*order:(\\d+)`))?.[1] ?? 0);
    expect(order("data-card-asked-row")).toBeGreaterThan(order("data-card-unsafe-data"));
    expect(order("data-card-unsafe-data")).toBeGreaterThan(order("data-card-body"));
    expect(reader.indexOf("data-card-asked-row")).toBeLessThan(
      reader.indexOf("data-card-unsafe-data"),
    );
    expect(reader.indexOf("data-card-unsafe-data")).toBeLessThan(reader.indexOf("data-card-body"));
    const plain = renderToStaticMarkup(
      <ResponseCard kind="note" title="Two issues need a reply" meta="INF-6391">
        Issue 12 asks for a Windows build.
      </ResponseCard>,
    );
    expect(plain).not.toContain("data-card-unsafe-data");
  });

  it("keeps real footer actions next to the leaving control", () => {
    const html = renderToStaticMarkup(
      <ResponseCard
        kind="decision"
        title="Refactor finished"
        actions={
          <>
            <Button variant="ghost">Discard task</Button>
            <Button variant="secondary">Land this work</Button>
            <Button>Done</Button>
          </>
        }
      >
        14 files changed.
      </ResponseCard>,
    );
    expect(html).toContain(`aria-label="${CARD_LEAVE["window-panel"].label}"`);
    expect(html).toContain("Discard task");
    expect(html).toContain("Land this work");
    expect(html).toContain(">Done</button>");
    expect(html).toContain("padding:var(--space-3) 16px 16px");
  });

  it("draws the size control right before the minus only where the stage lends a size", () => {
    const card = (
      <ResponseCard kind="note" title="Quota note">
        All steady.
      </ResponseCard>
    );
    expect(renderToStaticMarkup(card)).not.toContain(MAXIMIZE_LABEL);
    const lent = (maximized: boolean) =>
      renderToStaticMarkup(
        <CardSizeContext.Provider value={{ maximized, toggle: () => {} }}>
          {card}
        </CardSizeContext.Provider>,
      );
    const usual = lent(false);
    expect(usual.indexOf(`aria-label="${MAXIMIZE_LABEL}"`)).toBeGreaterThan(-1);
    expect(usual.indexOf(`aria-label="${MAXIMIZE_LABEL}"`)).toBeLessThan(
      usual.indexOf(`aria-label="${CARD_LEAVE["window-panel"].label}"`),
    );
    expect(lent(true)).toContain(`aria-label="${RESTORE_LABEL}"`);
    expect(lent(true)).toContain(`aria-label="${CARD_LEAVE["window-panel"].label}"`);
  });
});
