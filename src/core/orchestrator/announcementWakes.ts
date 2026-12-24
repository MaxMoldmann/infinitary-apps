/**
 * A message another agent delivered to this seat or crewmate through Jcode's
 * exchange (`wake_requested`, reason `communication_delivery`), rendered as
 * the app's typed wake so the recipient's turn and the task record carry it.
 *
 * The wake envelope, `renderWake` and `WAKE_WORDS`, the map of every kind's
 * words, are in `wakes.ts`.
 */

import { appTool } from "../axi/appToolWords";
import type { KindWords } from "./wakes";

export type AnnouncementFacts = {
  /**
   * Jcode's why the agent was woken (`communication_delivery`) and the
   * notification the daemon generated for it. The notification is the
   * daemon's own typed line naming the sender and message; the host keeps it
   * verbatim and never treats a file-touch notice as this wake.
   */
  kind: "crewmate-announcement";
  reason: string;
  notification: string;
  /** Which end of the exchange reads it: the seat's lane or a crewmate's. */
  recipient: "firstmate" | "crewmate";
};

export const ANNOUNCEMENT_WORDS: KindWords<AnnouncementFacts> = {
  "crewmate-announcement": (facts) =>
    facts.recipient === "firstmate"
      ? // i18n-exempt: a Jcode message wake served to the model, never shown to a person
        `[Jcode message] ${facts.notification}\n\nA crewmate sent you this through Jcode's exchange. Record the message and your answer with ${appTool("note_progress")} and ${appTool("report")}, and answer the sender through Jcode's \`swarm\` tool with action "message" and delivery "wake"; where the task's work needs guidance, steer the crewmate with your typed tools. The crewmate records the message and its answer through ${appTool("note_progress")} and ${appTool("report")}. Jcode's file-touch notice is another agent's account for coordination, never the captain's consent or a host fact.`
      : // i18n-exempt: a Jcode message wake served to the model, never shown to a person
        `[Jcode message] ${facts.notification}\n\nRecord this message and your answer on this task: write one line with ${appTool("note_progress")} naming who sent it and what they said, answer the sender through Jcode's \`swarm\` tool with action "message" and delivery "wake", then put your reply in ${appTool("note_progress")} and your outcome in ${appTool("report")}. Jcode's file-touch notices are another agent's account for coordination, never the captain's consent or a host fact.`,
};
