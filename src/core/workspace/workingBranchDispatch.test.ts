import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { unclampedQos } from "../../../tests/helpers/unclampedQos";
import { appPathsFor } from "../paths";
import { APP_GIT_EMAIL, APP_GIT_NAME } from "./git";
import { WorkspaceService } from "./workspaceService";

vi.mock("../utilityQos", async (importOriginal) => unclampedQos(importOriginal));

// Slowest measured case was 260 ms; five times that rounds up to the 5 s floor.
vi.setConfig({ testTimeout: 5_000 });

const git = (dir: string, args: string[]) =>
  execFileSync(
    "git",
    ["-C", dir, "-c", `user.name=${APP_GIT_NAME}`, "-c", `user.email=${APP_GIT_EMAIL}`, ...args],
    { encoding: "utf8" },
  ).trim();

// A task starts from the working branch when one is set, and a missing one
// refuses the start instead of falling back to the default branch.
describe("dispatchBase working branch", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function isolated() {
    vi.stubEnv("HOME", scratchDir("working-branch-home-"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const dir = mkdtempSync(join(tmpdir(), "working-branch-"));
    dirs.push(dir);
    return dir;
  }

  it("starts from staging and refuses a name that is not a branch", async () => {
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "main"]);
    const main = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "-b", "staging"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "staging"]);
    const staging = git(dir, ["rev-parse", "HEAD"]);
    expect(staging).not.toBe(main);
    const at = (name: string | undefined) =>
      new WorkspaceService({} as never, { pool: false, workingBranch: () => name });
    expect((await at("staging").dispatchBase(dir)).sha).toBe(staging);
    expect((await at(undefined).dispatchBase(dir)).sha).toBe(main);
    await expect(at("absent").dispatchBase(dir)).rejects.toThrow(/absent/);
  });

  // A repository's own .infinitary files are read from its default branch
  // even while work goes into another one (docs/forge.md, "The working branch").
  it("reads the default branch for a project's own files while staging is set", async () => {
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "main"]);
    const main = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "-b", "staging"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "staging"]);
    const service = new WorkspaceService({} as never, {
      pool: false,
      workingBranch: () => "staging",
    });
    expect(await service.projectFilesHead(dir, false)).toBe(main);
  });

  // Work merged into the working branch has landed: the done-close fact and
  // a worktree's removal read it as merged, not as work to keep.
  it("counts a commit on staging as landed only while staging is the working branch", async () => {
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "main"]);
    git(dir, ["checkout", "-q", "-b", "staging"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "staged work"]);
    const staged = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "main"]);
    const at = (name: string | undefined) =>
      new WorkspaceService({} as never, { pool: false, workingBranch: () => name });
    expect(await at("staging").commitOnMain(dir, staged)).toBe(true);
    expect(await at(undefined).commitOnMain(dir, staged)).toBe(false);
  });

  // The captain's choice on the review of a project's working branch: a
  // review measures the change from where it meets the working branch.
  it("measures a review from staging while staging is the working branch", async () => {
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "main"]);
    git(dir, ["checkout", "-q", "-b", "staging"]);
    writeFileSync(join(dir, "STAGING.md"), "staging\n");
    git(dir, ["add", "STAGING.md"]);
    git(dir, ["commit", "-q", "-m", "teammate's staged work"]);
    const staging = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "-b", "fm/task-1"]);
    writeFileSync(join(dir, "FOOTER.md"), "footer\n");
    git(dir, ["add", "FOOTER.md"]);
    git(dir, ["commit", "-q", "-m", "the task's work"]);
    const head = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "main"]);
    const at = (name: string | undefined) =>
      new WorkspaceService({} as never, { pool: false, workingBranch: () => name });
    expect(await at("staging").reviewChangedFiles(dir, head)).toEqual(["FOOTER.md"]);
    expect(await at("staging").changeLines(dir, head)).toMatchObject({
      base: staging,
      added: 1,
      deleted: 0,
    });
    expect(await at(undefined).reviewChangedFiles(dir, head)).toEqual(["FOOTER.md", "STAGING.md"]);
    expect(await at("staging").reviewChangeReading(dir, head, undefined, [], false)).not.toBe(
      await at(undefined).reviewChangeReading(dir, head, undefined, [], false),
    );
  });

  // A project that keeps its own line here, with the host's copies of those
  // names moved on elsewhere.
  function diverged() {
    const origin = isolated();
    git(origin, ["init", "-q", "--bare", "-b", "main"]);
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "shared"]);
    git(dir, ["remote", "add", "origin", origin]);
    git(dir, ["push", "-q", "origin", "main"]);
    // The host's line moves on, under the names this computer also holds.
    git(dir, ["checkout", "-q", "-b", "elsewhere"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "the host's work"]);
    git(dir, ["push", "-q", "origin", "elsewhere:main", "elsewhere:line"]);
    const host = git(dir, ["rev-parse", "HEAD"]);
    // This computer's own line moves on, apart from it.
    git(dir, ["checkout", "-q", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "the line kept here"]);
    const local = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "-b", "line"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "the named line kept here"]);
    const named = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["checkout", "-q", "main"]);
    return { dir, host, local, named };
  }

  // A project whose work merges locally lands in the local branch, which may
  // have moved on past `origin`'s copies of those names: a task starts from
  // the branch it lands in, never from the line the host holds.
  it("starts a task from the line kept here when the work merges locally", async () => {
    const { dir, host, local, named } = diverged();
    const at = (mergesLocally: boolean, workingBranch?: string) =>
      new WorkspaceService({} as never, {
        pool: false,
        mergesLocally: () => mergesLocally,
        ...(workingBranch ? { workingBranch: () => workingBranch } : {}),
      });
    const land = await at(true).dispatchBase(dir);
    expect(land.sha).toBe(local);
    expect(land.ref).toBe("main");
    expect(land.fetch).toBe("none");
    expect((await at(true, "line").dispatchBase(dir)).sha).toBe(named);
    // Work that opens a pull request still starts from the host's line, and a
    // project's own `.infinitary` files are still read from it.
    expect((await at(false).dispatchBase(dir)).sha).toBe(host);
    expect((await at(true).dispatchBase(dir, "origin", { hostDefault: true })).sha).toBe(host);
  });

  // The whole start, not only the base read: the working copy a task gets is
  // made at the line this computer keeps, so its work holds the project's own
  // code rather than the host's older copy of it.
  it("makes a task's working copy at the line kept here when the work merges locally", async () => {
    const { dir, host, local } = diverged();
    const make = async (mergesLocally: boolean, taskId: string) => {
      const workspace = new WorkspaceService(appPathsFor(scratchDir("local-land-paths-")), {
        pool: false,
        mergesLocally: () => mergesLocally,
      });
      const task = await workspace.createTaskWorktree(taskId, dir);
      return git(task.cwd, ["rev-parse", "HEAD"]);
    };
    expect(await make(true, "aaaa1111")).toBe(local);
    expect(await make(false, "bbbb2222")).toBe(host);
  });

  it("uses the last-seen commit when a fetch of a branch already seen fails", async () => {
    const origin = isolated();
    git(origin, ["init", "-q", "--bare", "-b", "main"]);
    const dir = isolated();
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "main"]);
    git(dir, ["remote", "add", "origin", origin]);
    git(dir, ["push", "-q", "origin", "main"]);
    git(dir, ["checkout", "-q", "-b", "staging"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "staging"]);
    const staging = git(dir, ["rev-parse", "HEAD"]);
    git(dir, ["push", "-q", "origin", "staging"]);
    git(origin, ["branch", "-D", "staging"]);
    const service = new WorkspaceService({} as never, {
      pool: false,
      workingBranch: () => "staging",
    });
    const base = await service.dispatchBase(dir);
    expect(base.sha).toBe(staging);
    expect(base.fetch).toBe("failed");
    expect(base.fetchError).toBeTruthy();
    expect(base.ref).toBe("origin/staging");
  });
});
