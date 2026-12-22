/**
 * A crewmate's Jcode turn that its provider fails goes on over Pi
 * (docs/jcode-client.md, "Falling back to Pi").
 */
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
} from "../../../tests/helpers/crewHarness";

fakeCrewTimersEachTest();

describe("a Jcode crewmate its provider fails", () => {
  it("starts a new conversation on the sign-in that takes over, without waking the first mate", async () => {
    const onJcode = fakeCrewmate({
      sessionId: "jcode-s1",
      resume: { backend: "jcode", sessionId: "jcode-s1" },
    });
    const onPi = fakeCrewmate({ sessionId: "pi-s1" });
    let fellBack = false;
    const fallBackFromJcode = vi.fn(() => {
      fellBack = true;
      return true;
    });
    const h = setup(onJcode, {
      crewmates: [onPi],
      alsoServes: ["jcode"],
      fallBackFromJcode,
      bind: async () =>
        fellBack
          ? { backend: "pi", accountId: "acct-other", runtime: {} as never }
          : { backend: "jcode", accountId: "acct-jcode" },
      routedModel: { provider: "fm-mock", id: "mock-1" },
      accounts: {
        selectForSpawn: () => "acct-jcode",
        reselectForResume: () => ({
          accountId: "acct-other",
          changed: true,
        }),
        labelOf: (accountId) => accountId,
      },
    });
    const { taskId, started } = await h.supervisor.intake.commission({
      title: "Read the log",
      intent: intentOf("read the build log"),
    });
    await started;
    await vi.waitFor(() => expect(onJcode.promptCalls).toHaveLength(1));
    // As a real session reports a provider's refusal: a failed turn that ends.
    onJcode.emit({
      type: "turn_failed",
      taskId,
      error: "claude-haiku-5-5 is not a valid model ID",
    });
    onJcode.emit({ type: "turn_end", taskId });
    onJcode.finishPrompt();
    await vi.waitFor(() => expect(onPi.promptCalls.length).toBeGreaterThan(0));
    expect(fallBackFromJcode).toHaveBeenCalledWith("acct-jcode");
    expect(onJcode.dispose).toHaveBeenCalled();
    const feed = h.tasks.timeline(taskId).map((event) => event.text);
    expect(feed.join("\n")).toContain("goes on through Pi");
    expect(h.events).not.toContainEqual(expect.objectContaining({ type: "task_finished" }));
    expect(h.events).not.toContainEqual(
      expect.objectContaining({ type: "firstmate_note", text: expect.stringContaining("failed:") }),
    );
    expect(h.tasks.get(taskId)?.status).toBe("active");
  });
});
