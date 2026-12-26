import type { ForgeChange } from "@core/forge";
import { describe, expect, it, vi } from "vitest";
import { readRecord } from "../../../scripts/careful-review-check.mjs";
import { noSurfaceProof } from "../../../tests/helpers/liveValidation";
import { insertDirectPrTask, setup } from "../../../tests/helpers/prCiHarness";
import { original, saved } from "../../../tests/helpers/savedStory";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { NO_MISTAKES_ATTESTATION_PREFIX, NO_MISTAKES_SIGNATURE } from "../forge";

// Integration cohort (docs/test-cohorts.md): real git at the run's own
// priority, the slowest test (the first, which loads the file's modules)
// 1.44 s at its fastest of five Mac runs, so five times fits vitest's 5 s
// default and the file sets no budget.

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// The review record at the end of a published story (docs/forge.md, "No-mistakes' attestation").
describe("the review record at the end of a published story", () => {
  // INF-1793, the captain: "it's my intended design to have infinitary's careful rigor be counted
  // as no-mistakes in those PR enforcements". Since INF-1876 the records decide, not the care's
  // name: a passed review and accepted live proof at the version write the lines at any care.
  // INF-7476, the captain's answer A: "Only where the project's checks read it, with no new
  // setting"; a crewmate asks for it where a failed check kept outside those files reads it.
  it.each([
    ["reviewed", true, undefined, true],
    ["standard", true, undefined, true],
    ["reviewed", false, undefined, false],
    ["reviewed", false, true, true],
  ] as const)(
    "INF-1793: a %s story, checks naming the record %s and a crewmate's ask %s, carries no-mistakes' attestation: %s",
    async (rigor, checksRead, record, carried) => {
      const at = await saved();
      at.tasks.placement.setDevice("ab12cd34", null);
      at.repos.configure(at.tasks.get("ab12cd34")!.repoId!, { rigor });
      at.forge.checksReadRecord = async () => checksRead;
      seedDelivery(at.tasks, "ab12cd34", {
        reviewVerdict: "pass",
        reviewSha: original,
        liveValidation: noSurfaceProof(original),
      });
      const title = "fix: explain the publication recovery";
      at.tasks.delivery.updateChangePresentation("ab12cd34", (current) => ({
        ...current!,
        revisions: [...current!.revisions, { ...at.story, revision: 2, title }],
      }));
      const ask = record ? { record } : {};
      await at.service.publication.open("ab12cd34", { title, presentation: 2, ...ask });
      const body = at.forge.change?.body ?? "";
      expect(at.tasks.delivery.changePresentation("ab12cd34")?.published?.revision).toBe(2);
      expect(body).not.toContain("infinitary-story");
      expect(body.includes(NO_MISTAKES_SIGNATURE)).toBe(carried);
      const start =
        body.indexOf(NO_MISTAKES_ATTESTATION_PREFIX) + NO_MISTAKES_ATTESTATION_PREFIX.length;
      expect(start >= NO_MISTAKES_ATTESTATION_PREFIX.length).toBe(carried);
      if (!carried) return;
      expect(JSON.parse(body.slice(start, body.indexOf(" -->", start)))).toEqual({
        head_sha: original,
        steps: [
          { step: "review", status: "completed" },
          { step: "test", status: "completed" },
          { step: "document", status: "completed" },
        ],
        producer: "infinitary",
      });
    },
  );
});

// The record at the end of a description that carries no saved story: the pull request a task met
// already open, whose description INF-291 has the crewmate's own words replace, and which
// therefore carried no record at all (docs/forge.md, "No-mistakes' attestation"). The project's
// own check reads it (`scripts/careful-review-check.mjs`, "The Careful review check").
describe("the review record at the end of a description with no saved story", () => {
  const WORDS = "## Why\n\nThe keyboard page named the wrong key.";
  /** The version the open pull request is at, which the review and live proof cover. */
  const HEAD = "9f96b866a1b2c3d4e5f60718293a4b5c6d7e8f90";
  /** A version the records do not cover. */
  const NEXT = "1e2d3c4b5a69788796a5b4c3d2e1f00918273645";

  /** The task's branch already has an open pull request, and no story was saved for it. */
  async function legacyRequest() {
    const at = setup();
    await insertDirectPrTask(at.tasks, at.repos);
    at.forge.change = { ...(at.forge.change as ForgeChange), headSha: HEAD };
    seedDelivery(at.tasks, "ab12cd34", {
      reviewVerdict: "pass",
      reviewSha: HEAD,
      liveValidation: noSurfaceProof(HEAD),
    });
    return at;
  }

  it("ends the words the crewmate passes with the app's record where the project's checks read it", async () => {
    const { service, forge } = await legacyRequest();
    forge.checksReadRecord = async () => true;
    const said = await service.publication.open("ab12cd34", { title: "fix: ship it", body: WORDS });
    const body = forge.change?.body ?? "";
    expect(body.startsWith(WORDS)).toBe(true);
    expect(said).toContain("It ends with the app's review record for 9f96b86.");
    // The project's own Careful review check passes the description the app wrote.
    expect(readRecord(body, HEAD)).toMatchObject({ ok: true, live: { verdict: "no-surface" } });
  });

  it("writes it for a crewmate's record ask where the project's checks name none", async () => {
    const { service, forge } = await legacyRequest();
    forge.checksReadRecord = async () => false;
    const said = await service.publication.open("ab12cd34", {
      title: "fix: ship it",
      body: WORDS,
      record: true,
    });
    expect(said).toContain("It ends with the app's review record for 9f96b86.");
    expect(readRecord(forge.change?.body ?? "", HEAD).ok).toBe(true);
  });

  it("leaves the words as they are where no check reads a record and the crewmate asks for none", async () => {
    const { service, forge } = await legacyRequest();
    forge.checksReadRecord = async () => false;
    const said = await service.publication.open("ab12cd34", { title: "fix: ship it", body: WORDS });
    expect(forge.change?.body).toBe(WORDS);
    expect(said).not.toContain("review record");
  });

  it("says no record was added where the records do not cover the request's version", async () => {
    const { service, forge } = await legacyRequest();
    forge.change = { ...(forge.change as ForgeChange), headSha: NEXT };
    const said = await service.publication.open("ab12cd34", {
      title: "fix: ship it",
      body: WORDS,
      record: true,
    });
    expect(forge.change?.body).toBe(WORDS);
    expect(said).toContain(
      "No review record was added: no passed review and accepted live proof cover 1e2d3c4.",
    );
  });
});
