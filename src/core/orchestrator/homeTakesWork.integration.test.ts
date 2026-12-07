/**
 * The computer that runs the first mate with its Can take work off (outside
 * request #341; docs/devices.md, "What a computer can do" and "The first
 * mate's own computer"), through a real crew supervisor over real project
 * folders: where a task set to run there goes, what waits, and a bounded
 * check of one rule: no task is placed on a computer whose Can take work is
 * off. Every case of that check runs the real placement and reads where its
 * start would go: the computer it names, this computer, Automatic, or a wait.
 *
 * Bound: the first mate's computer and one other computer, each taking work
 * or not; a task of a project with a forge, one kept only here, or no
 * project; a forge project's Runs on here, on the other computer or
 * Automatic, the others' here; and the task's own Runs on absent, here, the
 * other computer or Automatic. 2 x 2 x (3 + 1 + 1) x 4 = 80 cases. Automatic's own choice is checked in
 * `automaticPlacement.test.ts`, which leaves out a computer that takes no work.
 */
import { execFileSync } from "node:child_process";
import { HERE } from "@shared/deviceNames";
import type { FmEvent } from "@shared/events";
import { AUTOMATIC_COMPUTER, AUTOMATIC_WORD } from "@shared/placement";
import { RUNS_ON_THIS_MAC } from "@shared/repos";
import { describe, expect, it, vi } from "vitest";
import { fakeCrewmate, fakeCrewTimersEachTest, setup } from "../../../tests/helpers/crewHarness";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { CrewMachines } from "../placed/crewMachines";
import { seedTask } from "../tasks/seedTask";

// This file chains real git and is not about the utility-QoS clamp, so what
// the product spawns runs at this run's own priority (tests/helpers/unclampedQos.ts).
vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeCrewTimersEachTest();

const MINI = "mini";

const MINI_NAME = "Mac mini";

/** One computer that runs work, in reach; `takes.mini` says whether its Can take work is on. */
function oneComputer(takes: { mini: boolean } = { mini: true }) {
  return {
    computers: () => [MINI],
    ready: () => true,
    nameOf: () => MINI_NAME,
    placeOf: () => ({ label: MINI_NAME, where: `on ${MINI_NAME}`, who: MINI_NAME }),
    signInWait: () => undefined,
    signInsOf: async () => undefined,
    takesRepoless: () => true,
    takesNewWork: (device: string) => device !== MINI || takes.mini,
    served: async () => undefined,
    accountOf: () => undefined,
    cutOffOf: () => undefined,
  } as unknown as CrewMachines;
}

/** A project adopted from a real folder, with a forge address or kept here only. */
async function adopt(repos: ReturnType<typeof setup>["repos"], name: string, origin?: string) {
  const dir = scratchDir(`infinitary-takes-work-${name}-`);
  execFileSync("git", ["-C", dir, "init", "--initial-branch=main"]);
  if (origin) execFileSync("git", ["-C", dir, "remote", "add", "origin", origin]);
  return (await repos.setup({ kind: "adopt", path: dir, name })).repo;
}

function feed(events: FmEvent[]): string[] {
  return events.flatMap((event) => (event.type === "firstmate_note" ? [event.text] : []));
}

describe("the first mate's own computer taking no work", () => {
  // Intent: outside request #341 - docs/devices.md, "The first mate's own
  // computer". With the first mate's computer taking no work, a project set
  // to run there goes to Automatic; a task only it can run waits there and
  // says why once; and a task's own Runs on cannot name it.
  it("sends work set to run on the first mate's computer to Automatic while it takes no work, and holds what only it can run", async () => {
    const home = { work: false };
    const { supervisor, tasks, events, repos } = setup(fakeCrewmate(), {
      machines: oneComputer(),
      homeTakesWork: () => home.work,
    });
    const ledger = await adopt(repos, "ledger", "https://github.com/o/ledger.git");
    const notes = await adopt(repos, "notes");
    // Set to run on the first mate's computer, as a project added before Automatic was.
    repos.setRunsOn(ledger.id, null);
    seedTask(tasks, { id: "t-ledger", title: "Ledger", status: "queued", repoId: ledger.id });
    seedTask(tasks, { id: "t-notes", title: "Notes", status: "queued", repoId: notes.id });
    const record = (id: string) => tasks.get(id) as NonNullable<ReturnType<typeof tasks.get>>;
    const waitWords =
      "Waiting: only the computer that runs your first mate can run this task, and it takes no work now. Turn on Can take work for it in Settings → Devices.";

    expect(supervisor.placement.runsOnFact(record("t-ledger"))?.label).toBe(AUTOMATIC_WORD);
    expect(supervisor.placement.waitsForHome(record("t-notes"))).toBe(true);
    await supervisor.starts.dispatchQueuedTask("t-notes");
    await supervisor.starts.dispatchQueuedTask("t-notes");
    expect(record("t-notes")).toMatchObject({ status: "open", startPolicy: "when-ready" });
    expect(record("t-notes").shape?.placement_wait?.words).toBe(waitWords);
    expect(feed(events)).toEqual([`"Notes": ${waitWords}`]);
    expect(() => supervisor.placement.resolveRunsOn(RUNS_ON_THIS_MAC)).toThrow(
      `${HERE.This} takes no new work: its Can take work is off in Settings → Devices. Only the captain turns it on there.`,
    );

    // Turned on again: the project runs here as it is set, and nothing waits.
    home.work = true;
    expect(supervisor.placement.runsOnFact(record("t-ledger"))?.label).toBe(HERE.This);
    expect(supervisor.placement.waitsForHome(record("t-notes"))).toBe(false);
    expect(supervisor.placement.resolveRunsOn(RUNS_ON_THIS_MAC)).toBe(RUNS_ON_THIS_MAC);
  });
});

describe("no task is placed on a computer whose Can take work is off", () => {
  it("holds for every case up to two computers, three kinds of project and four task asks", async () => {
    const takes = { home: true, mini: true };
    const { supervisor, tasks, repos } = setup(fakeCrewmate(), {
      machines: oneComputer(takes),
      automatic: { choose: async () => undefined },
      homeTakesWork: () => takes.home,
    });
    const projects = {
      forge: (await adopt(repos, "ledger", "https://github.com/o/ledger.git")).id,
      local: (await adopt(repos, "notes")).id,
      none: null,
    };
    const projectRunsOn = [null, MINI, AUTOMATIC_COMPUTER];
    const asks = [undefined, RUNS_ON_THIS_MAC, MINI, AUTOMATIC_COMPUTER];

    let cases = 0;
    const broken: string[] = [];
    // Only a project with a forge can be set to run elsewhere.
    for (const home of [true, false])
      for (const mini of [true, false])
        for (const [kind, repoId] of Object.entries(projects))
          for (const runsOn of kind === "forge" ? projectRunsOn : [null])
            for (const ask of asks) {
              takes.home = home;
              takes.mini = mini;
              if (repoId) repos.setRunsOn(repoId, runsOn);
              const id = `t-${cases++}`;
              const record = seedTask(tasks, {
                id,
                title: id,
                status: "queued",
                repoId,
                ...(ask ? { shape: { kind: "unclear" as const, runs_on_ask: ask } } : {}),
              });
              const waits = supervisor.placement.waitsForHome(record);
              const place = supervisor.placement.startPlace(record);
              const where = waits ? "waits" : (place ?? "this computer");
              const off = (where === "this computer" && !home) || (where === MINI && !mini);
              if (off)
                broken.push(
                  `home ${home ? "on" : "off"}, mini ${mini ? "on" : "off"}, ${kind} project on ${runsOn ?? "here"}, ask ${ask ?? "none"}: placed on ${where}`,
                );
            }

    expect(cases).toBe(80);
    expect(broken).toEqual([]);
  });
});
