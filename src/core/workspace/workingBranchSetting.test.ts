import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { openInMemoryDatabase } from "../storage/db";
import { git } from "./git";
import { RepoRegistry } from "./repoRegistry";

// Both cases set up a project with real git; the slower measured about 2 s,
// so five times that is its budget.
vi.setConfig({ testTimeout: 10_000 });

// The working branch is a project setting: a name is saved, an empty value
// clears it, and a space or a leading dash is refused with the record unchanged.
describe("working branch setting", () => {
  let db: ReturnType<typeof openInMemoryDatabase>;
  afterEach(() => {
    db?.close();
    vi.unstubAllEnvs();
  });

  it("saves staging, clears it, and refuses a name with a space", async () => {
    vi.stubEnv("HOME", scratchDir("working-branch-home-"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    db = openInMemoryDatabase();
    const registry = new RepoRegistry(db, scratchDir("working-branch-fleet-"));
    const { repo } = await registry.setup({ kind: "init", name: "meter" });
    expect(repo.workingBranch).toBeUndefined();
    registry.configure(repo.id, { workingBranch: "staging" });
    expect(registry.get(repo.id)?.workingBranch).toBe("staging");
    registry.configure(repo.id, { workingBranch: null });
    expect(registry.get(repo.id)?.workingBranch).toBeUndefined();
    registry.configure(repo.id, { workingBranch: "staging" });
    expect(() => registry.configure(repo.id, { workingBranch: "has space" })).toThrow(
      /branch name/i,
    );
    expect(() => registry.configure(repo.id, { workingBranch: "-bad" })).toThrow(/branch name/i);
    expect(registry.get(repo.id)?.workingBranch).toBe("staging");
  });

  // The captain's ask (INA-41): a line kept only on this computer can be named,
  // so the folder's own ref is enough even where the project has an origin. A
  // name neither place holds is refused with the push that would put it there.
  it("saves a branch the folder or the address holds, and refuses one neither holds", async () => {
    vi.stubEnv("HOME", scratchDir("working-branch-home-"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    db = openInMemoryDatabase();
    const registry = new RepoRegistry(db, scratchDir("working-branch-fleet-"));
    const { repo } = await registry.setup({ kind: "init", name: "meter" });
    const missing = (branch: string) => `${branch} is not a branch where this project lives`;
    await expect(registry.checkDetails(repo.id, { workingBranch: "staging" })).rejects.toThrow(
      missing("staging"),
    );
    await git(repo.path, ["branch", "staging"]);

    const origin = scratchDir("working-branch-origin-");
    await git(origin, ["init", "--quiet", "--bare"]);
    await git(repo.path, ["remote", "add", "origin", origin]);
    // Only in the folder, and the address holds no branch of that name.
    await registry.checkDetails(repo.id, { workingBranch: "staging" });
    // Only at the address, which the folder holds no branch of.
    await git(repo.path, ["push", "--quiet", "origin", "staging:refs/heads/release"]);
    await registry.checkDetails(repo.id, { workingBranch: "release" });
    // Neither place holds it: the refusal names it and the push it needs.
    await expect(registry.checkDetails(repo.id, { workingBranch: "hotfix" })).rejects.toThrow(
      missing("hotfix"),
    );
    await expect(registry.checkDetails(repo.id, { workingBranch: "hotfix" })).rejects.toThrow(
      "Push a branch of that name there, or make it in the folder, then name it again.",
    );
  });
});
