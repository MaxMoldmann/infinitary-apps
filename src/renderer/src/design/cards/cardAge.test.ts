import { describe, expect, it } from "vitest";
import { CARD_AGE_FLAT_MS, CARD_AGE_FULL_MS, cardAgeFill, cardAgeWords } from "./cardAge";

/**
 * The card's age band (INA-34, the captain's words: "at the top (or bottom) of
 * the card there could be one one colored band ... the older the card since its
 * lat update the more the color turns into a dark yellow with saturation at an
 * age of 3 days or older", and "the color should not change gradually but more
 * like in an accelerated way at first and then slowing down", with "a flat line
 * initially only after a little while the band color starts to change").
 */
describe("a card's age band", () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  // The captain asked for the flat start to be 15 minutes rather than an hour.
  it("keeps the card's own colour for its first 15 minutes", () => {
    expect(CARD_AGE_FLAT_MS).toBe(15 * 60 * 1000);
    expect(cardAgeFill(0)).toBe(0);
    expect(cardAgeFill(CARD_AGE_FLAT_MS - 1)).toBe(0);
    expect(cardAgeFill(CARD_AGE_FLAT_MS)).toBe(0);
  });

  it("is the whole dark yellow at three days and stays there", () => {
    expect(cardAgeFill(CARD_AGE_FULL_MS)).toBe(1);
    expect(cardAgeFill(6 * DAY)).toBe(1);
  });

  it("turns quickly at first and then more slowly, never on a straight line", () => {
    const start = CARD_AGE_FLAT_MS;
    const span = CARD_AGE_FULL_MS - start;
    const fill = (share: number) => cardAgeFill(start + share * span);
    // A straight line would put the half-way card at 0.5 and the first tenth at 0.1.
    expect(fill(0.5)).toBeGreaterThan(0.8);
    expect(fill(0.1)).toBeGreaterThan(0.2);
    // Each step of the same length changes the colour less than the one before it.
    const step = 0.1;
    const changes = Array.from(
      { length: 9 },
      (_, index) => fill((index + 1) * step) - fill(index * step),
    );
    for (let index = 1; index < changes.length; index += 1) {
      expect(changes[index] as number).toBeLessThan(changes[index - 1] as number);
    }
  });

  it("never turns backwards as the card ages", () => {
    let last = 0;
    for (let age = 0; age <= 4 * DAY; age += HOUR / 2) {
      const fill = cardAgeFill(age);
      expect(fill).toBeGreaterThanOrEqual(last);
      expect(fill).toBeLessThanOrEqual(1);
      last = fill;
    }
  });

  it("counts no age for a card written later than the clock reads", () => {
    expect(cardAgeFill(-DAY)).toBe(0);
    expect(cardAgeWords(Date.now() + DAY, Date.now())).toBe("just now");
  });

  it("says the age in words after what comes before it", () => {
    const now = Date.parse("2026-12-13T12:00:00Z");
    const ago = (ms: number) => cardAgeWords(now - ms, now);
    expect(ago(30_000)).toBe("just now");
    expect(ago(12 * 60_000)).toBe("12 min ago");
    expect(ago(5 * HOUR)).toBe("5 hr ago");
    expect(ago(3 * DAY)).toBe("3 days ago");
  });
});
