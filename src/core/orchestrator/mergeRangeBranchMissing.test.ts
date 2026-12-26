import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { insertDirectPrTask, recordPr, setup } from "../../../tests/helpers/prCiHarness";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

// Integration budget (docs/test-cohorts.md): real git and one merge read.
vi.setConfig({ testTimeout: 10_000 });

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=test@example.com", "-C", cwd, ...args],
    { stdio: "pipe" },
  )
    .toString()
    .trim();

/**
 * The captain's ask (INA-41): a project may name a branch that exists only on
 * this computer, and the change's range is still read from the address the
 * project lives at. When that address holds no branch of that name, the
 * refusal names the branch and the push that would put it there, instead of
 * only saying the refresh failed.
 */
it("names the branch and the push when the address has no branch the change goes onto", async () => {
  const h = setup({ realRange: true });
  await insertDirectPrTask(h.tasks, h.repos);
  const task = h.tasks.get("ab12cd34");
  if (!task?.repoId || !task.branch) throw new Error("the fixture task has no project");
  const home = task.repoDir;
  const address = "https://github.com/x/y.git";
  const bare = join(h.paths, "origin.git");
  const other = join(h.paths, "elsewhere");
  git(h.paths, "init", "-q", "--bare", "-b", "main", bare);
  git(h.paths, "clone", "-q", bare, other);
  git(other, "commit", "-q", "--allow-empty", "-m", "chore: start the meter project");
  const start = git(other, "rev-parse", "HEAD");
  git(other, "push", "-q", "origin", "main");
  git(home, "config", `url.${bare}.insteadOf`, address);
  git(home, "remote", "add", "origin", address);
  git(home, "fetch", "-q", "origin");
  h.repos.configure(task.repoId, { origin: address });
  git(home, "switch", "-q", "-c", task.branch, start);
  git(home, "commit", "-q", "--allow-empty", "-m", "fix: count each meter reading once");
  const head = git(home, "rev-parse", "HEAD");
  git(home, "push", "-q", "origin", `${task.branch}:refs/heads/${task.branch}`);
  // The project names a line kept only here: the address holds no such branch.
  git(home, "branch", "forge-line", start);
  h.repos.configure(task.repoId, { workingBranch: "forge-line" });

  h.forge.change = {
    number: 23,
    url: "https://github.com/x/y/pull/23",
    branch: task.branch,
    headSha: head,
    base: "forge-line",
    title: "fix: count each meter reading once",
  };
  recordPr(h.tasks, 23);
  h.readHead.mockResolvedValue(head);

  const merge = await h.service.merges.merge(task.id);

  expect(merge.ok).toBe(false);
  expect(merge.text).toContain("has no branch forge-line");
  expect(merge.text).toContain("Push a branch of that name there");
});
