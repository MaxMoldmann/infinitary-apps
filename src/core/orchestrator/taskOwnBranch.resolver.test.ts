import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { deliveryForRecord } from "@shared/repos";
import { branchWorkGoesInto, taskWorkBranch } from "@shared/workingBranch";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { unclampedQos } from "../../../tests/helpers/unclampedQos";
import type { Forge } from "../forge/forge";
import { APP_GIT_EMAIL, APP_GIT_NAME } from "../workspace/git";
import { WorkspaceService } from "../workspace/workspaceService";
import { ChangeContext } from "./changeContext";
import { routeWorkingBranches } from "./protectedBranches";

vi.mock("../utilityQos", async (importOriginal) => unclampedQos(importOriginal));

// Integration budget (docs/test-cohorts.md): real git, the sixteen cases measured at 2.3 s.
vi.setConfig({ testTimeout: 15_000 });

const git = (dir: string, args: string[]) =>
  execFileSync(
    "git",
    ["-C", dir, "-c", `user.name=${APP_GIT_NAME}`, "-c", `user.email=${APP_GIT_EMAIL}`, ...args],
    { encoding: "utf8" },
  ).trim();

/** A project whose host default is `hostDefault`, with a distinct commit on each other branch. */
function repository(hostDefault: string): { dir: string; tips: Map<string, string> } {
  const dir = scratchDir(`task-branch-${hostDefault}-`);
  git(dir, ["init", "-q", "-b", hostDefault]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", hostDefault]);
  const tips = new Map([[hostDefault, git(dir, ["rev-parse", "HEAD"])]]);
  for (const branch of ["team", "staging", "hotfix"]) {
    git(dir, ["checkout", "-q", "-b", branch, hostDefault]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", branch]);
    tips.set(branch, git(dir, ["rev-parse", "HEAD"]));
  }
  git(dir, ["checkout", "-q", hostDefault]);
  return { dir, tips };
}

/**
 * Formal verification, bounded check (part 2 of the working-branch plan):
 * for every set or unset combination of the task's branch, the project
 * file's, the project setting's and two host defaults, each reader resolves
 * the same branch, the first one set winning in that order. The project file
 * reaches the readers as the registry's working branch, the file winning
 * over the setting, so it is modeled here as that overlay.
 */
describe("one branch for every reader", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("names the first one set of task, file, setting and host default at each reader", async () => {
    vi.stubEnv("HOME", scratchDir("task-branch-home-"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const repos = new Map(["main", "trunk"].map((name) => [name, repository(name)]));
    const cases: string[] = [];
    for (const hostDefault of ["main", "trunk"])
      for (const into of [undefined, "hotfix"])
        for (const file of [undefined, "team"])
          for (const setting of [undefined, "staging"]) {
            const expected = [into, file, setting, hostDefault].find(Boolean) as string;
            const fromProject = [file, setting, hostDefault].find(Boolean) as string;
            const label = `task ${into ?? "-"} file ${file ?? "-"} setting ${setting ?? "-"} host ${hostDefault}`;
            const { dir, tips } = repos.get(hostDefault) as {
              dir: string;
              tips: Map<string, string>;
            };
            const task = { repoId: "repo-meter", shape: into ? { into } : null };
            const project = {
              id: "repo-meter",
              origin: "https://github.com/acme/meter.git",
              ...(file || setting ? { workingBranch: file ?? setting } : {}),
            };
            const forge = { defaultBranch: async () => hostDefault } as unknown as Forge;

            // The shared resolver every reader calls.
            expect(await taskWorkBranch(task, project, forge.defaultBranch), label).toBe(expected);
            // Where a change is offered onto and its range is measured from.
            expect(
              await ChangeContext.prototype.workBranch.call(undefined, project, forge, task),
              label,
            ).toBe(expected);
            // Where the task's working copy starts, read by its id as the app wires it.
            const root = scratchDir("task-branch-copies-");
            const workspace = new WorkspaceService(
              {
                worktreesDir: join(root, "worktrees"),
                worktreeTrashDir: join(root, "trash"),
                worktreePoolDir: join(root, "pool"),
                defaultWorkspaceDir: join(root, "default"),
              },
              {
                pool: false,
                workingBranch: (_repo, taskId) =>
                  branchWorkGoesInto(taskId === "task01" ? task : undefined, project),
              },
            );
            const copy = await workspace.createTaskWorktree("task01", dir);
            expect(git(copy.cwd, ["rev-parse", "HEAD"]), label).toBe(tips.get(expected));
            await workspace.removeTaskWorktree(copy);
            // Whether it opens its own pull request on a batched project.
            expect(deliveryForRecord(task, "queue-pr", project), label).toBe(
              expected === fromProject ? "queue-pr" : "direct-pr",
            );
            // The write guard protects it; the host default has a guard of its own.
            const protectedNames = await routeWorkingBranches(
              { list: () => [project] },
              `/repos/acme/meter/git/refs/heads/${expected}`,
              { listLive: () => [task] },
            )();
            expect(protectedNames.includes(expected), label).toBe(expected !== hostDefault);
            cases.push(label);
          }
    expect(cases).toHaveLength(16);
  });
});
