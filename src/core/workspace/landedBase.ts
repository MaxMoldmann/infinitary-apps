import { isAncestor } from "./changeReading";
import { git, gitFailure } from "./git";
import { landedRefs } from "./workspaceRefs";

/**
 * A squash or rebase leaves the task's commits out of history, so git would
 * compare the branch's next merge with where the task started and clash with
 * its own landed work. A branch that still holds those commits (one brought
 * home from another computer, or one that could not be moved) is instead
 * merged from the commit that landed, which `keepLanded` records.
 */
export async function keepLanded(
  repoDir: string,
  branch: string,
  task: string,
  into: string,
): Promise<void> {
  const refs = landedRefs(branch);
  try {
    await git(repoDir, ["update-ref", refs.task, task]);
    await git(repoDir, ["update-ref", refs.into, into]);
  } catch (caught) {
    // The work has landed by now, so a record git cannot write is only noted.
    console.warn(`[workspace] ${branch}'s landing is not recorded: ${gitFailure(caught)}`);
  }
}

/**
 * The task's commit an earlier squash or rebase merged, while `head` builds on
 * it without holding what landed it, and `target` still holds that: a later
 * revert there then stays reverted.
 */
export async function mergedBefore(
  repoDir: string,
  branch: string,
  target: string,
  head: string,
): Promise<string | undefined> {
  const refs = landedRefs(branch);
  const read = (ref: string) =>
    git(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).catch(() => "");
  const [task, into] = await Promise.all([read(refs.task), read(refs.into)]);
  if (!task || !into) return undefined;
  const applies =
    (await isAncestor(repoDir, task, head)) &&
    !(await isAncestor(repoDir, into, head)) &&
    (await isAncestor(repoDir, into, target));
  return applies ? task : undefined;
}

/**
 * `target`'s files in a commit that also descends from `from`, so any git's
 * merge of the task's branch with it starts at `from`. No branch ever holds it.
 */
export function mergeSide(repoDir: string, target: string, from: string): Promise<string> {
  // i18n-exempt: a commit no person reads, which nothing lands.
  const message = "merge base of landed work";
  return git(repoDir, ["commit-tree", `${target}^{tree}`, "-p", target, "-p", from, "-m", message]);
}
