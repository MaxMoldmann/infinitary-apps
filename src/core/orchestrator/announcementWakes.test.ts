/**
 * The typed crewmate announcement a Jcode message wakes (the approved
 * Jcode exchange step): the daemon's `wake_requested` delivery reaches the task's lane as a
 * steer, appears in the task timeline, and keeps a report quiet while it
 * waits (`docs/report-sort.md`, "A Jcode message reaches its recipient
 * through the task's lane, not through the first mate").
 */

import { describe, expect, it } from "vitest";
import {
  fakeCrewTimersEachTest,
  fakeQueuedSteerCrewmate,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { FirstmateSessionEvents } from "./firstmateSessionEvents";
import type { TypedWake } from "./wakes";

fakeCrewTimersEachTest();

describe("a typed crewmate announcement from Jcode", () => {
  it("records the message on the lane and the timeline, and sorts a report while it waits as still moving", async () => {
    // A crewmate that cannot take a mid-turn steer keeps the announcement
    // waiting on its lane until the turn ends, which is when its report sorts.
    const crewmate = fakeQueuedSteerCrewmate();
    const harness = setup(crewmate);
    const { taskId } = await harness.supervisor.intake.commission({
      title: "Exchange a message",
      intent: intentOf("Review the diff the seat sent."),
    });
    await tick();

    crewmate.emit({
      type: "crewmate_announcement",
      reason: "communication_delivery",
      notification: "DM from seat: review the diff",
    });
    await tick();

    const announced = harness.inbox
      .allFor(taskId)
      .filter((row) => row.facts?.kind === "crewmate-announcement");
    expect(announced).toHaveLength(1);
    expect(announced[0]?.facts).toMatchObject({
      kind: "crewmate-announcement",
      reason: "communication_delivery",
      notification: "DM from seat: review the diff",
      recipient: "crewmate",
    });

    const steered = harness.tasks
      .timeline(taskId)
      .find((event) => event.kind === "steered" && event.text.includes("DM from seat"));
    expect(steered?.text).toContain("note_progress");
    expect(steered?.text).toContain("report");
    expect(steered?.text).toContain("never the captain's consent or a host fact");
    expect(steered?.actor).toBe("supervisor");

    expect(harness.supervisor.facts.servesTurn(taskId, Date.now())).toBe(true);
    crewmate.emit({
      type: "assistant_delta",
      taskId,
      text: "Recorded the message; answering the seat.",
    });
    crewmate.emit({ type: "turn_end", taskId });
    crewmate.finishPrompt();
    await tick();
    expect(harness.sorts.at(-1)).toEqual({ taskId, verdict: "routine", rule: "still-moving" });
    expect(harness.ops.filter((line) => line.includes("reported on task"))).toHaveLength(0);
  });

  it("announces a message the seat receives on its own lane", () => {
    const delivered: { wake: TypedWake; origin: string }[] = [];
    const events = new FirstmateSessionEvents({
      notifyOp: (wake: TypedWake, origin: string) => {
        delivered.push({ wake, origin });
        return 1;
      },
    } as unknown as ConstructorParameters<typeof FirstmateSessionEvents>[0]);
    events.onSessionEvent({
      type: "crewmate_announcement",
      reason: "communication_delivery",
      notification: "DM from crewmate-1: done, tests pass",
    });
    expect(delivered).toEqual([
      {
        wake: {
          facts: {
            kind: "crewmate-announcement",
            reason: "communication_delivery",
            notification: "DM from crewmate-1: done, tests pass",
            recipient: "firstmate",
          },
        },
        origin: "agent",
      },
    ]);
  });
});
