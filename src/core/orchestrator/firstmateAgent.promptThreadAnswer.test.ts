import { describe, expect, it, vi } from "vitest";
import { finish, noticeOf, retries, states } from "../../../tests/helpers/firstmateDeliveryHarness";
import {
  drained,
  fakeClockEachTest,
  setup,
  tick,
  toolsOf,
} from "../../../tests/helpers/firstmateHarness";
import { FIRSTMATE_RECIPIENT, InboxStore } from "../storage/inboxStore";

// What the product spawns runs at this run's own priority, not the
// utility-QoS clamp this file is not about (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeClockEachTest();

// A card reply while the first mate is idle starts a prompt. A session that
// tells that prompt's read only when the turn ends, after tools have run,
// left a thread answer with answers_message and no ask_id uncounted, and the
// retry then raised the missed-message notice.
describe("a thread answer to a card reply before the prompt's read is told", () => {
  const showAnswer = async () => {
    const f = setup({ silent: true });
    await f.agent.converse("when does the release go out?");
    await toolsOf(f.specs).get("emit_card")?.execute("c0", {
      id: "plan-answer",
      title: "The release date is Friday",
      body: "<p>The release goes out Friday.</p>",
    });
    await finish(f, "Answered on the card.");
    const card = f.supervisor.cards
      .snapshot()
      .find((entry) => entry.title === "The release date is Friday");
    if (!card) throw new Error("answer note not up");
    return { f, card };
  };

  const replyUnder = async (
    f: ReturnType<typeof setup>,
    cardId: string,
    text: string,
  ): Promise<number> => {
    f.session.holdPromptReads();
    f.supervisor.cardActions.replyToCard(cardId, text);
    await tick();
    return f.supervisor.cards.thread(cardId).messages.at(-1)?.id ?? 0;
  };

  it("covers the message the line answers, with no retry and no notice", async () => {
    const { f, card } = await showAnswer();
    const asked = await replyUnder(f, card.id, "which time on Friday?");
    expect(asked).toBeGreaterThan(0);
    await toolsOf(f.specs).get("emit_card")?.execute("c1", {
      id: card.id,
      reply: "At 9 AM Pacific.",
      answers_message: asked,
    });
    const reply = f.tasks.capture.listAsks().at(-1);
    expect(reply?.deliveryFacts.entries).toEqual([
      expect.objectContaining({ outcome: "action", kind: "reply", ref: card.id }),
    ]);
    expect(reply?.turnState).toBe("open");

    f.session.readPrompt();
    await finish(f, "Answered in the thread.");

    expect(states(f)).toEqual(["covered", "covered"]);
    expect(f.tasks.capture.getAsk(reply?.id ?? "")?.turnState).toBe("closed");
    expect(f.session.prompts).toHaveLength(2);
    expect(retries(f)).toEqual([]);
    expect(noticeOf(f)).toBeUndefined();
    expect(new InboxStore(f.db).allFor(FIRSTMATE_RECIPIENT)).toEqual([]);
  });

  it("covers the message when the retry's thread answer lands before its read", async () => {
    const { f, card } = await showAnswer();
    const asked = await replyUnder(f, card.id, "which time on Friday?");
    f.session.readPrompt();
    await finish(f, "");
    expect(states(f)).toEqual(["covered", "retrying"]);
    await drained(f.session, 3);

    await toolsOf(f.specs).get("emit_card")?.execute("c1", {
      id: card.id,
      reply: "At 9 AM Pacific.",
      answers_message: asked,
    });
    expect(f.tasks.capture.listAsks().at(-1)?.deliveryFacts.entries).toEqual([
      expect.objectContaining({ outcome: "action", kind: "reply", ref: card.id }),
    ]);

    f.session.readPrompt();
    await finish(f, "Answered in the thread.");
    expect(states(f)).toEqual(["covered", "covered"]);
    expect(noticeOf(f)).toBeUndefined();
    expect(f.session.prompts).toHaveLength(3);
  });

  it("still raises the one notice when the retry also does not answer", async () => {
    const { f, card } = await showAnswer();
    await replyUnder(f, card.id, "which time on Friday?");
    f.session.readPrompt();
    await finish(f, "");
    expect(states(f)).toEqual(["covered", "retrying"]);
    await drained(f.session, 3);

    f.session.readPrompt();
    await finish(f, "");
    await vi.waitFor(() => expect(noticeOf(f)).toBeDefined());
    expect(f.tasks.capture.listAsks().at(-1)?.delivery).toBe("unresolved");
    expect(retries(f)).toHaveLength(1);
  });

  it("credits nothing when the session refuses the prompt", async () => {
    const { f, card } = await showAnswer();
    await replyUnder(f, card.id, "which time on Friday?");
    f.session.rejectNextPrompt("The session refused the prompt.");
    await tick();

    const reply = f.tasks.capture.listAsks().at(-1);
    expect(reply?.deliveryFacts.entries).toEqual([]);
    expect(reply?.delivery).not.toBe("covered");
    expect(noticeOf(f)).toBeUndefined();
    expect(retries(f)).toEqual([]);
  });
});
