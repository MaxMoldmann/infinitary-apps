/**
 * The Jcode crewmate's served brief carries the exchange instruction (task 4
 * of the approved Jcode plan): send and answer through `swarm` with delivery `wake`,
 * record the message and answer through `note_progress` and `report`, and
 * treat Jcode's file-touch notices as an agent account, never consent.
 */

import { describe, expect, it } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";

fakeCrewTimersEachTest();

describe("a Jcode crewmate's brief", () => {
  it("instructs the recorded exchange and the file-touch boundary only on Jcode", async () => {
    const jcode = fakeCrewmate();
    const jcodeHarness = setup(jcode, {
      alsoServes: ["jcode"],
      bind: async (accountId) => ({
        backend: "jcode" as const,
        ...(accountId ? { accountId } : {}),
      }),
    });
    await jcodeHarness.supervisor.intake.commission({
      title: "Exchange a message",
      intent: intentOf("Review the diff the seat sent."),
    });
    await tick();
    const brief = jcode.promptCalls[0] ?? "";
    expect(brief).toContain("Jcode exchange:");
    expect(brief).toContain("`swarm`");
    expect(brief).toContain('delivery "wake"');
    expect(brief).toContain("note_progress");
    expect(brief).toContain("report");
    expect(brief).toContain("never the captain's consent or a host fact");

    const pi = fakeCrewmate();
    const piHarness = setup(pi);
    await piHarness.supervisor.intake.commission({
      title: "A Pi task",
      intent: intentOf("Work without Jcode."),
    });
    await tick();
    expect(pi.promptCalls[0] ?? "").not.toContain("Jcode exchange:");
  });
});
