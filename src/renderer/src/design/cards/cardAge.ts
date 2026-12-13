import * as m from "@shared/i18n/messages.generated";

/**
 * How old a card looks (SCR-254, the captain: "at the top (or bottom) of the
 * card there could be one one colored band ... the older the card since its
 * lat update the more the color turns into a dark yellow with saturation at
 * an age of 3 days or older"). A card's head keeps the card's own colour for
 * its first 15 minutes, then turns to the dark yellow quickly and then more
 * slowly, and is there whole at three days.
 */

/**
 * The age a card's head still has the card's own colour at: 15 minutes, so a
 * card left waiting a quarter of an hour already reads as aging (the captain:
 * "let the aging start after 15 minutes instead of one hour").
 */
export const CARD_AGE_FLAT_MS = 15 * 60 * 1000;

/** The age a card's head has turned the whole way to the dark yellow at: three days. */
export const CARD_AGE_FULL_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The turn's shape: the third power makes the minutes just past the flat
 * start change quickest and every later one change less, so a card reads as
 * old long before its third day and never on a straight line.
 */
const CARD_AGE_TURN = 3;

/** The dark yellow's share of the card's head, 0 to 1, `ageMs` after its last update. */
export function cardAgeFill(ageMs: number): number {
  // A card written later than the clock reads (a clock that moved) sits at the
  // flat start: a negative age is never a share.
  if (!(ageMs > CARD_AGE_FLAT_MS)) return 0;
  const turn = Math.min(1, (ageMs - CARD_AGE_FLAT_MS) / (CARD_AGE_FULL_MS - CARD_AGE_FLAT_MS));
  return 1 - (1 - turn) ** CARD_AGE_TURN;
}

/**
 * How long ago `at` was, in the words the card's head prints after what
 * comes before the age: "just now", "12 min ago", "5 hr ago", "3 days ago".
 * The borders are the record's (`agoWords`, `@shared/recordBar`), so a card
 * and the task it is about never count one age two ways.
 */
export function cardAgeWords(at: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return m.cardAgeJustNow();
  if (minutes < 60) return m.cardAgeMinutes({ count: minutes });
  if (minutes < 48 * 60) return m.cardAgeHours({ count: Math.floor(minutes / 60) });
  return m.cardAgeDays({ count: Math.floor(minutes / (24 * 60)) });
}
