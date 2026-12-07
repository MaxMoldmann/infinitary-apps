import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import type { HomeRead } from "../browserFreshHome";

const CARD_ID = "harbour";

/** The card's thread, read when it shows. */
export const asked: HomeRead[] = [["inf:cards:thread", [CARD_ID]]];

/** The first mate's own ready card with one button, as the first mate's computer holds it. */
export default function seed(userDataDir: string): void {
  const db = openDatabase(userDataDir);
  try {
    new CardStore(db).upsert({
      id: CARD_ID,
      title: "Pick the harbour",
      author: "firstmate",
      priority: 50,
      meta: "firstmate",
      body: "<p>The south harbour is open after the tide.</p>",
      status: "ready",
      createdAt: Date.now(),
      actions: [{ id: "south", label: "South harbour", default: true }],
    });
  } finally {
    db.close();
  }
}
