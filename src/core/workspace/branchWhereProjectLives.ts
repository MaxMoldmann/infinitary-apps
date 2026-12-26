import { git, REMOTE_TIMEOUT_MS } from "./git";

/** Where a branch is: at the address the project lives at, or in its own folder. */
export type BranchPlace = "origin" | "here";

/**
 * Where `branch` is: `origin` when the address the project lives at holds
 * it, `here` when this folder's own `refs/heads/<branch>` does, else
 * undefined. The project's working branch and a task's own branch are both
 * refused when this answers undefined, and are taken from where it answers:
 * a line kept only on this computer is a line work can be named from.
 *
 * The folder is read first, so a branch it holds is answered without asking
 * the address, and a project kept only on this computer is answered by its
 * own refs alone.
 */
export async function whereBranchLives(
  path: string,
  branch: string,
): Promise<BranchPlace | undefined> {
  if (await holdsBranch(path, `refs/heads/${branch}`)) return "here";
  const remotes = await git(path, ["remote"]);
  if (!remotes.split("\n").some((remote) => remote.trim() === "origin")) return undefined;
  const listed = await git(path, ["ls-remote", "--heads", "--", "origin", `refs/heads/${branch}`], {
    timeoutMs: REMOTE_TIMEOUT_MS,
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
  return listed === "" ? undefined : "origin";
}

function holdsBranch(path: string, ref: string): Promise<boolean> {
  return git(path, ["show-ref", "--verify", "--quiet", ref]).then(
    () => true,
    () => false,
  );
}
