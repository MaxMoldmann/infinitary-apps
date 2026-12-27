import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { changeBase } from "../scripts/check-changed.ts";
import { batchedProject } from "./helpers/batchedProject";

/**
 * INF-9183: `pnpm check:changed` measured a branch rebuilt on an open batch's
 * version from where it left main, so the size headroom refused a file only
 * the batch's own commit had grown, and the branch check, which starts at the
 * batch version, would not. Each case drives real git
 * (tests/helpers/batchedProject.ts).
 */
describe("the base pnpm check:changed measures from", () => {
  it("keeps where the branch left main when no batch or practice version is under it", () => {
    const { git, own, main } = batchedProject();
    git("checkout", "-q", "-b", "inf/own", "origin/main");
    own("src/core/own.ts");
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({ base: main });
  });

  it("starts a branch rebuilt on a batch branch's version at that version", () => {
    const { git, own, batch } = batchedProject();
    git("fetch", "-q", "origin", "infinitary-batch/b1");
    git("checkout", "-q", "-b", "inf/on-batch", "origin/infinitary-batch/b1");
    own("src/core/own.ts");
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({ base: batch, batch });
  });

  it("starts a branch rebuilt on a practice version, which only origin names, at that version", () => {
    const { git, own, practice } = batchedProject();
    git("fetch", "-q", "origin", "refs/infinitary/practice/p1");
    expect(git("for-each-ref", "refs/infinitary/")).toBe("");
    git("checkout", "-q", "-b", "inf/on-practice", "FETCH_HEAD");
    own("src/core/own.ts");
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({
      base: practice,
      batch: practice,
    });
  });

  it("falls back to the batch branches the copy holds when origin cannot be listed, and says why", () => {
    const { root, git, own, batch } = batchedProject();
    git("fetch", "-q", "origin", "refs/infinitary/practice/p1");
    git("checkout", "-q", "-b", "inf/on-practice", "FETCH_HEAD");
    own("src/core/own.ts");
    git("remote", "set-url", "origin", join(root, "gone.git"));
    const found = changeBase(git("rev-parse", "--show-toplevel"));
    expect(found).toMatchObject({ base: batch, batch });
    expect(found.unread).toMatch(/gone\.git/);
  });

  it("asks origin nothing for a branch with no commit of its own", () => {
    const { root, git, main } = batchedProject();
    git("checkout", "-q", "-b", "inf/fresh", "origin/main");
    git("remote", "set-url", "origin", join(root, "gone.git"));
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({ base: main });
  });

  // A project whose work merges locally keeps its own line here, and lands in
  // it: the branch left that line, so every step measures from it, never from
  // `origin`'s older copy, which counted the line's own commits as the
  // branch's.
  it("measures a branch built on the line kept here from that line", () => {
    const { git, own, commit } = batchedProject();
    const local = commit(
      "src/core/local.ts",
      "export const local = 1;\n",
      "fix: the line kept here",
    );
    git("checkout", "-q", "-b", "inf/own", "main");
    own("src/core/own.ts");
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({ base: local });
  });

  // The host's line is still the base of a branch that grew from it, as a
  // change that opens a pull request does, while the line here moved on.
  it("keeps origin's copy as the base of a branch built on it", () => {
    const { git, own, commit, main } = batchedProject();
    commit("src/core/local.ts", "export const local = 1;\n", "fix: the line kept here");
    git("checkout", "-q", "-b", "inf/own", "origin/main");
    own("src/core/own.ts");
    expect(changeBase(git("rev-parse", "--show-toplevel"))).toEqual({ base: main });
  });
});
