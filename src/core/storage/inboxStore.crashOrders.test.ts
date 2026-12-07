/**
 * INF-9988 part 6, the crash breaker (docs/inbox.md, "A turn the app stops
 * under twice"), as a bounded check over every order of run ends: a task
 * lane is held exactly when its turn was running at two unexpected ends in
 * a row, with no stop in order and no turn ending between them, wherever the
 * turn ran (this app, or a computer that runs work); another lane with no
 * running turn is never held.
 */
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { InboxStore } from "./inboxStore";

const EVENTS = ["app-crash", "app-stop", "computer-crash", "computer-stop", "answered"] as const;
type RunEnd = (typeof EVENTS)[number];
const BOUND = 5;

/** Every sequence of run ends up to `BOUND` long. */
function* orders(prefix: RunEnd[] = []): Generator<RunEnd[]> {
  yield prefix;
  if (prefix.length === BOUND) return;
  for (const event of EVENTS) yield* orders([...prefix, event]);
}

/** The rule as the plan words it, worked out apart from the store. */
function heldAfter(order: readonly RunEnd[]): boolean {
  let inARow = 0;
  for (const event of order) {
    inARow = event === "app-crash" || event === "computer-crash" ? inARow + 1 : 0;
    if (inARow === 2) return true;
  }
  return false;
}

/** The store's verdict, driving it through the same order on one database. */
function storeHeldAfter(order: readonly RunEnd[]): { held: boolean; idleHeld: boolean } {
  const db = freshDatabase();
  let inbox = new InboxStore(db);
  const id = inbox.enqueue("task-1", "Run the release checklist");
  inbox.enqueue("task-2", "Update the changelog");
  for (const event of order) {
    if (inbox.stuck("task-1")) break;
    inbox.markDelivered([id]);
    if (event === "app-crash" || event === "app-stop") {
      inbox = new InboxStore(db);
      inbox.resetInFlight([], { unexpected: event === "app-crash" });
    } else if (event === "computer-crash" || event === "computer-stop") {
      inbox.releaseCut([id], { unexpected: event === "computer-crash" });
    } else {
      // A turn on the lane ended with the app up while this row still waits.
      inbox.resetInFlight();
      inbox.answered("task-1");
    }
  }
  const held = inbox.stuck("task-1")?.crashes !== undefined;
  const idleHeld = inbox.stuck("task-2") !== undefined;
  db.close();
  return { held, idleHeld };
}

describe("the crash breaker over every order of run ends", () => {
  it(`holds a lane exactly after two unexpected ends in a row, over every order up to ${BOUND} ends`, () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const order of orders()) {
      cases += 1;
      const { held, idleHeld } = storeHeldAfter(order);
      if (held !== heldAfter(order) || idleHeld) wrong.push(order.join(" > ") || "(none)");
    }
    expect(cases).toBe(3906);
    expect(wrong).toEqual([]);
  });
});
