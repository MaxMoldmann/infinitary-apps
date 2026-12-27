import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../tests/helpers/scratchDirs";
import { unclampedQos } from "../../tests/helpers/unclampedQos";
import { homeProjectWorkspace } from "./homeProjectGit";
import { appPathsFor } from "./paths";

vi.mock("./utilityQos", async (importOriginal) => unclampedQos(importOriginal));

// Slowest measured case was 260 ms; five times that rounds up to the 5 s floor.
vi.setConfig({ testTimeout: 5_000 });

const git = (dir: string, args: string[]) =>
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();

/** A project that keeps its own line here, with the host's copy moved on elsewhere. */
function diverged() {
  const origin = scratchDir("inf-home-git-origin-");
  git(origin, ["init", "-q", "--bare", "-b", "main"]);
  const dir = scratchDir("inf-home-git-line-");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "shared"]);
  git(dir, ["remote", "add", "origin", origin]);
  git(dir, ["push", "-q", "origin", "main"]);
  git(dir, ["checkout", "-q", "-b", "elsewhere"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "the host's work"]);
  git(dir, ["push", "-q", "origin", "elsewhere:main"]);
  const host = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["checkout", "-q", "main"]);
  git(dir, ["commit", "-q", "--allow-empty", "-m", "the line kept here"]);
  return { dir, host, local: git(dir, ["rev-parse", "HEAD"]) };
}

/**
 * The home's workspace reads each project's delivery, so a project whose work
 * merges locally starts its tasks from the line its land uses, while a project
 * that opens pull requests still starts from the host's line.
 */
describe("the home's workspace over the project registry", () => {
  function workspaceOver(dir: string, delivery: string) {
    return homeProjectWorkspace(
      appPathsFor(scratchDir("inf-home-git-paths-")),
      () => [],
      () => ({ get: () => undefined }) as never,
      () => ({ list: () => [{ path: dir, delivery }] }) as never,
    );
  }

  it("starts a local-only project's task from the line kept here", async () => {
    const { dir, local } = diverged();
    const base = await workspaceOver(dir, "local-only").dispatchBase(dir);
    expect(base.sha).toBe(local);
    expect(base.ref).toBe("main");
  });

  it("keeps the host's line for a project that opens pull requests", async () => {
    const { dir, host } = diverged();
    expect((await workspaceOver(dir, "direct-pr").dispatchBase(dir)).sha).toBe(host);
  });
});
