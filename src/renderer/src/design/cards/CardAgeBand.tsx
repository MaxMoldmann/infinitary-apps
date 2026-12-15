import { formatDateTime } from "@shared/i18n/format";
import type { CSSProperties, ReactNode } from "react";
import { useRestLabel } from "../core/restLabel";
import { useMinute } from "../core/useMinute";
import { cardAgeFill, cardAgeWords } from "./cardAge";

/**
 * The card's head, worn as its age band (`cardAge`): the kind's chip, the
 * words after it and the corner's controls on one fill, which is the card's
 * own colour for the first 15 minutes and the dark yellow by three days. The band
 * holds the minute, so only this row redraws as a card ages, never the card's
 * body under it.
 */
export function CardHeadBand({
  at,
  style,
  children,
}: {
  /** When the card's shown version was written; absent on a view that is no card. */
  at: number | undefined;
  style: CSSProperties;
  children: ReactNode;
}) {
  const now = useMinute();
  const fill = at === undefined ? 0 : cardAgeFill(now - at);
  const share = `${Math.round(fill * 100)}%`;
  // The band's wash: at nothing it is the card, and at three days it is the
  // dark yellow the captain asked for.
  const wash = `color-mix(in oklab, var(--card-age-band) ${share}, transparent)`;
  return (
    <div
      data-card-head=""
      data-card-age={fill === 0 ? "fresh" : fill === 1 ? "full" : "aging"}
      style={
        {
          ...style,
          background: wash,
          // The wash reaches 6 points under the head's line into the air above
          // the body without taking layout height, so the head keeps the height
          // its line always had and a merge card's body loses no room.
          boxShadow: `0 6px 0 0 ${wash}`,
          // The head's own words strengthen as the band yellows, from the meta
          // line's grey toward the secondary ink, so they keep their contrast
          // over the fill they sit on.
          "--card-head-ink": `color-mix(in oklab, var(--fg-2) ${share}, var(--fg-3))`,
        } as CSSProperties
      }
    >
      {children}
    </div>
  );
}

/**
 * The card's age in words, on the head's top row right after the chips, where
 * it stays when what follows moves under them (the captain: "always show the
 * age of the card text on the top even when the band is wrapped into 2
 * lines"). Its exact time shows on rest, as every other age in the app does.
 */
export function CardAgeWords({ at }: { at: number }) {
  const now = useMinute();
  const words = cardAgeWords(at, now);
  const exact = formatDateTime(at);
  const rest = useRestLabel(exact, { fact: true });
  return (
    <time
      data-card-age-words=""
      dateTime={new Date(at).toISOString()}
      role="img"
      aria-label={`${words} · ${exact}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a fact shown on rest is a stop of its own, so the keyboard reads it as the pointer does
      tabIndex={0}
      {...rest}
    >
      {words}
    </time>
  );
}
