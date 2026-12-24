/**
 * The Jcode crewmate's prompt carries the exchange instruction for every
 * Jcode session, including one rerouted after its brief was minted: send
 * and answer through `swarm` with delivery `wake`, record the message and
 * answer through `note_progress` and `report`, and treat Jcode's file-touch
 * notices as an agent account, never consent.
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

describe("a Jcode crewmate's instructions", () => {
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
    const prompt = jcodeHarness.sessionSpecs[0]?.instructions.base ?? "";
    expect(prompt).toContain("Jcode exchange:");
    expect(prompt).toContain("`swarm`");
    expect(prompt).toContain('delivery "wake"');
    expect(prompt).toContain("note_progress");
    expect(prompt).toContain("report");
    expect(prompt).toContain("never the captain's consent or a host fact");

    const pi = fakeCrewmate();
    const piHarness = setup(pi);
    await piHarness.supervisor.intake.commission({
      title: "A Pi task",
      intent: intentOf("Work without Jcode."),
    });
    await tick();
    expect(piHarness.sessionSpecs[0]?.instructions.base ?? "").not.toContain("Jcode exchange:");
  });
});
