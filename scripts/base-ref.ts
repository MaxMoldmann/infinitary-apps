import { execFileSync } from "node:child_process";

/**
 * The default branch's name here and where the project lives. `origin/HEAD`
 * is not read: only a clone sets it.
 */
const DEFAULT_BRANCH = "main";

/**
 * The commit the line a change merges into stands at where `commit` left it:
 * the newest of `commit`'s merge bases with the local default branch and
 * `origin`'s copy of that name, or undefined when this checkout holds
 * neither, such as the branch check's one-commit checkout of a push.
 *
 * A project whose work merges locally lands in the local branch, which may
 * have moved on past `origin`'s copy of that name, so a branch built on that
 * line measures from there and never from the host's older copy, which would
 * read the line's own commits as the branch's (`docs/testing.md`, "A push's
 * proof"). A branch built on `origin`'s copy, as one that opens a pull
 * request is, measures from that copy, as it did before.
 */
export function lineAt(commit: string, cwd?: string): string | undefined {
  let base: string | undefined;
  for (const ref of [DEFAULT_BRANCH, `origin/${DEFAULT_BRANCH}`]) {
    const found = read(["merge-base", commit, ref], cwd);
    if (!found) continue;
    // The base is the newest of them: the one the other is an ancestor of.
    if (base !== undefined && !isAncestor(base, found, cwd)) continue;
    base = found;
  }
  return base;
}

/**
 * The commit a branch's change is measured from: where the working copy's own
 * HEAD left the line its work merges into, or HEAD's own commit in a checkout
 * holding no such branch, where nothing is committed since. Every local tool
 * that measures a branch's own files, and the changed-files gate, asks this
 * one rule.
 */
export function baseRef(cwd?: string): string {
  return lineAt("HEAD", cwd) ?? git(["rev-parse", "HEAD"], cwd);
}

/** A git answer, or undefined when git refused the question: an unknown ref, or no merge base. */
function read(args: string[], cwd?: string): string | undefined {
  try {
    return git(args, cwd);
  } catch {
    return undefined;
  }
}

function git(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** Whether `ancestor` is `descendant` or an ancestor of it; git answers 1 when it is neither. */
function isAncestor(ancestor: string, descendant: string, cwd?: string): boolean {
  return read(["merge-base", "--is-ancestor", ancestor, descendant], cwd) !== undefined;
}
