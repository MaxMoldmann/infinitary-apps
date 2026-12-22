import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  fakeCrewmate,
  fakeCrewTimersEachTest,
  intentOf,
  setup,
  tick,
} from "../../../tests/helpers/crewHarness";
import { gitRepo } from "../../../tests/helpers/crewHarnessGit";
import { noSurfaceProof } from "../../../tests/helpers/liveValidation";
import { seedDelivery } from "../../../tests/helpers/taskDelivery";
import { currentCarefulApproval } from "./carefulRepair";
import { type ChangeDelivery, createChangeDelivery } from "./changeDelivery";
import type { CrewmateSpec } from "./crewSession";

// Intent: INA-108. A local-only careful approval stored with the project's
// GitHub origin was refused as "no CI to check"; only an empty origin declared.

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);
fakeCrewTimersEachTest();
vi.setConfig({ testTimeout: 10_000 });

const PROJECT_ORIGIN = "https://github.com/octo/meter.git";
const OTHER_ORIGIN = "https://github.com/other/meter.git";
const RECORDED = "Local repair recorded for review history only";
const NO_CI = "its work never has a PR, so there is no CI to check";

async function localRepairLab(origin: string | null) {
  const crewmate = fakeCrewmate();
  let delivery: ChangeDelivery | undefined;
  const service = () => {
    if (!delivery) throw new Error("The change delivery is wired after the harness.");
    return delivery;
  };
  const at = setup(crewmate, {
    realWorkspace: true,
    openChange: (id, input) => service().publication.open(id, input),
    checkChange: (id, input) => service().checkTool.checkForCrew(id, input),
  });
  const forgeAsks: string[] = [];
  delivery = createChangeDelivery({
    tasks: at.tasks,
    repos: at.repos,
    forgeFor: (repo) => {
      forgeAsks.push(repo?.path ?? "none");
      throw new Error("A task that merges locally reads no forge.");
    },
  });
  const { dir } = gitRepo("meter");
  const { repo } = await at.repos.setup({ kind: "adopt", path: dir, name: "meter" });
  at.repos.configure(repo.id, {
    delivery: "local-only",
    rigor: "reviewed",
    ...(origin ? { origin } : {}),
  });
  const { taskId, started } = await at.supervisor.intake.commission({
    title: "Fix the meter",
    intent: intentOf("Fix the meter reading"),
    repoId: repo.id,
    shape: { rigor_ask: "reviewed" },
  });
  await started;
  await tick();
  const record = at.tasks.get(taskId);
  const worktree = record?.worktreeDir;
  const own = record?.branch;
  const spec = at.specs[0] as CrewmateSpec | undefined;
  if (!worktree || !own || !spec) throw new Error("The task started with no working copy.");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=T", "-c", "user.email=t@l", ...args], {
      encoding: "utf8",
    }).trim();
  const commit = (cwd: string, file: string, text: string, message: string) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const approved = commit(
    worktree,
    "meter.ts",
    "export const meter = 1;\n",
    "fix(meter): read true",
  );
  const now = at.tasks.get(taskId);
  const base = now?.delivery?.checkTarget?.base ?? now?.delivery?.prBase;
  seedDelivery(at.tasks, taskId, {
    liveValidation: noSurfaceProof(approved),
    carefulApprovals: [
      {
        offerId: "offer-local",
        at: 21,
        target: {
          repoId: repo.id,
          origin: origin ?? "",
          branch: own,
          ...(base !== undefined ? { base } : {}),
        },
        head: approved,
        reviewHead: approved,
        proofHead: approved,
        proofRevision: 1,
        scenarioRevision: 1,
        scope: "same-change",
      },
    ],
  });
  if (!currentCarefulApproval(at.tasks.get(taskId)))
    throw new Error("the seeded careful approval must be current");
  return { at, taskId, dir, worktree, own, spec, git, commit, approved, forgeAsks, repo };
}

async function declareRebaseRepair(lab: Awaited<ReturnType<typeof localRepairLab>>) {
  const { git, dir, worktree, commit, approved, spec, own } = lab;
  const newBase = commit(dir, "release.txt", "0.8.18\n", "chore(release): newer release");
  git(worktree, "rebase", "main");
  const repaired = git(worktree, "rev-parse", "HEAD");
  expect(git(dir, "rev-parse", `refs/heads/${own}`)).toBe(repaired);
  const said = String(
    await spec.onCheckChange?.({
      conflictRepair: {
        fromHead: approved,
        toHead: repaired,
        newBase,
        impact: "none",
        changedPaths: [],
        evidence: "git range-diff shows the approved commit unchanged on the newer base",
        validation: "The meter test passed at the repaired head.",
      },
    }),
  );
  return { said, repaired, newBase };
}

describe("local-only check_change conflictRepair origin", () => {
  it("records a repair when the careful approval names the project's GitHub origin", async () => {
    const lab = await localRepairLab(PROJECT_ORIGIN);
    const { said, repaired } = await declareRebaseRepair(lab);
    expect(said).toContain(RECORDED);
    expect(said).not.toContain(NO_CI);
    expect(lab.forgeAsks).toEqual([]);
    expect(currentCarefulApproval(lab.at.tasks.get(lab.taskId))?.repair).toMatchObject({
      toHead: repaired,
      impact: "none",
    });
  });

  it("still records a repair when the careful approval origin is empty", async () => {
    const lab = await localRepairLab(null);
    const { said, repaired } = await declareRebaseRepair(lab);
    expect(said).toContain(RECORDED);
    expect(said).not.toContain(NO_CI);
    expect(currentCarefulApproval(lab.at.tasks.get(lab.taskId))?.repair).toMatchObject({
      toHead: repaired,
      impact: "none",
    });
  });

  it("answers that there is no CI when the approval names another GitHub origin", async () => {
    const lab = await localRepairLab(PROJECT_ORIGIN);
    const now = lab.at.tasks.get(lab.taskId);
    const base = now?.delivery?.checkTarget?.base ?? now?.delivery?.prBase;
    seedDelivery(lab.at.tasks, lab.taskId, {
      liveValidation: noSurfaceProof(lab.approved),
      carefulApprovals: [
        {
          offerId: "offer-other",
          at: 21,
          target: {
            repoId: lab.repo.id,
            origin: OTHER_ORIGIN,
            branch: lab.own,
            ...(base !== undefined ? { base } : {}),
          },
          head: lab.approved,
          reviewHead: lab.approved,
          proofHead: lab.approved,
          proofRevision: 1,
          scenarioRevision: 1,
          scope: "same-change",
        },
      ],
    });
    const said = String(
      await lab.spec.onCheckChange?.({
        conflictRepair: {
          fromHead: lab.approved,
          toHead: lab.approved,
          newBase: lab.approved,
          impact: "none",
          changedPaths: [],
          evidence: "unused",
          validation: "unused",
        },
      }),
    );
    expect(said).toContain(NO_CI);
    expect(said).not.toContain(RECORDED);
    expect(currentCarefulApproval(lab.at.tasks.get(lab.taskId))?.repair).toBeUndefined();
    expect(lab.forgeAsks).toEqual([]);
  });
});
