import { CardStore } from "../../../src/core/storage/cardStore";
import { openDatabase } from "../../../src/core/storage/db";
import type { HomeRead } from "../browserFreshHome";

const IDS = ["card-wide-reading", "card-wide-preview"];

export const asked: HomeRead[] = IDS.map((id) => ["inf:cards:thread", [id]]);

type Words = { cards: { title: string; body: string }[] };

/** Full-width first mate notes whose bodies are the given HTML, the first one on top. */
export default function seed(userDataDir: string, { cards }: Words): void {
  const db = openDatabase(userDataDir);
  try {
    const store = new CardStore(db);
    cards.forEach(({ title, body }, index) => {
      store.upsert({
        id: IDS[index] ?? `card-wide-${index}`,
        author: "firstmate",
        meta: "firstmate",
        priority: 30 - index,
        title,
        body,
        width: "full",
        status: "ready",
        createdAt: Date.now(),
        actions: [],
      });
    });
  } finally {
    db.close();
  }
}
