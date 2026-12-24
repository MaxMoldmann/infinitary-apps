import type { WorkInvokeChannel } from "@shared/ipc";
import { contractChange, listsChange } from "../connection/contractChanges";

/** A home that answers whether a task may push the default branch (`default-branch-push-allow.md`). */
const DEFAULT_BRANCH_PUSH = contractChange("default-branch-push-allow");
/** A push waits this long for the home; past it the default branch stays refused. */
const ASK_MS = 15_000;

/**
 * Whether the captain allowed this task to push the default branch, asked of
 * the home at each push, which alone keeps the click: a home without the
 * change, out of reach or refusing answers no.
 */
export async function homeAllowsDefaultBranch(
  homeChanges: readonly string[] | null | undefined,
  ask: (channel: WorkInvokeChannel, args: unknown, signal?: AbortSignal) => Promise<unknown>,
  task: string,
): Promise<boolean> {
  if (!listsChange(homeChanges, DEFAULT_BRANCH_PUSH)) return false;
  try {
    const answer = await ask("inf:work:default-branch", [{ task }], AbortSignal.timeout(ASK_MS));
    return (answer as { allowed?: unknown } | undefined)?.allowed === true;
  } catch {
    return false;
  }
}
