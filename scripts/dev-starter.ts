/**
 * `pnpm dev`'s starter (docs/alpha.md, "Updates from source"): it runs the
 * app from this copy and stays as its parent, so the app can ask it to
 * update and start again. `scripts/dev.ts` gives it the real git, pnpm and
 * electron-vite; tests give it stand-ins for the programs it starts.
 *
 * Each start: read the copy (commit, edited, lockfile digest), write the
 * session, start the app and wait for it to end. An app that asked for an
 * update leaves its request; the starter then moves the copy forward to the
 * asked commit, installs packages when they changed, prepares the build's
 * generated files, and starts again. A new commit that does not install,
 * prepare or reach the app's main process goes back to the commit before
 * it, which starts again and says why.
 * A local patch that conflicts leaves the copy mid-apply and starts the app
 * from a saved copy of the commit it ran, so the first mate can resolve it.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type SourceUpdateRequest,
  type StarterOutcome,
  takeSourceUpdate,
  takeStarted,
  writeStarterSession,
} from "../src/core/update/devStarter.ts";
import { type LocalPatchState, queueDigest, queueSummary, readQueueState } from "../src/core/update/localPatches.ts";
import { DEV_SERVER_PORT } from "./dev-port.ts";
import { type QueueDeps, restoreQueueState, runShell, snapshotQueueState, updateQueue } from "./local-patches.ts";

/** What changes which packages `pnpm install` puts in place. */
export const PACKAGE_FILES = ["pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml", "patches"];

export type DevStarterDeps = {
  /** The copy of the project. */
  root: string;
  /** The starter's private folder, named to the app. */
  session: string;
  /** Runs git in the copy and answers its output, throwing when it fails; `input` becomes its standard input. */
  git: (args: string[], input?: string) => Promise<string>;
  /** `pnpm install --frozen-lockfile` in the copy; its exit code. */
  install: () => Promise<number>;
  /** Regenerates the copy's lockfile (`LOCKFILE_INSTALL`), for a local patch that changes packages; its exit code. */
  lockfile: () => Promise<number>;
  /** The generated files a start needs (`predev`); its exit code. */
  prepare: () => Promise<number>;
  /** The generated files a copy at `root` needs (`predev`); its exit code. */
  prepareAt: (root: string) => Promise<number>;
  /**
   * Runs the app until it ends; its exit code. `updates` false starts it
   * without naming the starter's folder, so it has no update mode.
   */
  start: (updates: boolean, root?: string) => Promise<number>;
  /** True while another program listens on the renderer dev server's port. */
  portBusy: () => Promise<boolean>;
  /** A line for the person at the terminal. */
  say: (line: string) => void;
  /** True once the person stopped the starter, so nothing starts again. */
  stopping: () => boolean;
};

const short = (commit: string) => commit.slice(0, 7);

async function lockDigest(root: string): Promise<string> {
  try {
    return createHash("sha256")
      .update(await readFile(join(root, "pnpm-lock.yaml")))
      .digest("hex");
  } catch {
    return "";
  }
}

/** Tracked files that differ from the commit; untracked files never block a forward move. */
async function edited(deps: DevStarterDeps): Promise<boolean> {
  // Without git's optional index lock, so a commit the person makes meanwhile never fails on it.
  const status = await deps.git(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"]);
  return status.trim() !== "";
}

async function packagesChanged(deps: DevStarterDeps, from: string, to: string): Promise<boolean> {
  const names = await deps.git(["diff", "--name-only", from, to, "--", ...PACKAGE_FILES]);
  return names.trim() !== "";
}

/**
 * Moves the copy back to `from` after an update moved it; false when it could not.
 * `queueBefore` is the queue's state as the update found it: the state names the
 * commit the copy stands on, so it goes back with the commit.
 */
async function goBack(
  deps: DevStarterDeps,
  from: string,
  reinstall: boolean,
  queueBefore?: LocalPatchState | null,
): Promise<boolean> {
  try {
    await deps.git(["reset", "--keep", from]);
  } catch (error) {
    deps.say(`Infinitary could not move this copy back to ${short(from)}: ${String(error)}`);
    return false;
  }
  if (queueBefore !== undefined) restoreQueueState(deps.root, queueBefore);
  if (reinstall && (await deps.install()) !== 0) {
    deps.say(`Installing packages for ${short(from)} failed. Run pnpm install, then pnpm dev.`);
    return false;
  }
  if ((await deps.prepare()) !== 0) {
    deps.say(`Preparing ${short(from)} failed. Run pnpm dev again.`);
    return false;
  }
  return true;
}

/**
 * A copy of `from` to run the app from while the main copy stays mid-apply
 * with a conflict: `git worktree add` in a temporary folder, with the main
 * copy's packages linked in. The app's project is still the main copy; only
 * its code comes from here, so the first mate can resolve the conflict in
 * the main copy while the app keeps running.
 */
async function savedCopy(deps: DevStarterDeps, from: string): Promise<string> {
  const dir = join(tmpdir(), `infinitary-resolve-${short(from)}-${randomUUID().slice(0, 8)}`);
  await deps.git(["worktree", "add", "--detach", "--quiet", dir, from]);
  const modules = join(deps.root, "node_modules");
  if (existsSync(modules)) {
    try {
      await symlink(modules, join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      deps.say(`The saved copy has no packages: ${String(error)}.`);
    }
  }
  return dir;
}

/** Removes the saved copy and its worktree record; a stop can leave it behind. */
async function forgetSavedCopy(deps: DevStarterDeps, dir: string): Promise<void> {
  try {
    await deps.git(["worktree", "remove", "--force", dir]);
  } catch {
    // Already gone, or git could not remove it; the prune below still clears the record.
  }
  try {
    await deps.git(["worktree", "prune"]);
  } catch {
    // A copy git cannot read has no record to prune.
  }
}

type Moved =
  | { ok: true; outcome: StarterOutcome; reinstall: boolean; resolve?: string; queueBefore?: LocalPatchState | null }
  | { ok: false; outcome: StarterOutcome | null };

/** Moves the copy forward to the asked commit, or back where it was when a step fails. */
async function updateByMerge(deps: DevStarterDeps, request: SourceUpdateRequest): Promise<Moved> {
  const { from, to } = request;
  const notMoved: StarterOutcome = { outcome: "went-back", from, to, step: "move" };
  const head = (await deps.git(["rev-parse", "HEAD"])).trim();
  if (head !== from || (await edited(deps))) {
    deps.say("This copy changed after the update was offered, so nothing was moved.");
    return { ok: true, outcome: notMoved, reinstall: false };
  }
  deps.say(`Updating this copy from ${short(from)} to ${short(to)}.`);
  try {
    await deps.git(["merge", "--ff-only", "--quiet", to]);
  } catch (error) {
    deps.say(`This copy could not move forward to ${short(to)}: ${String(error)}`);
    return { ok: true, outcome: notMoved, reinstall: false };
  }
  const reinstall = await packagesChanged(deps, from, to);
  if (reinstall) {
    deps.say("The packages changed, so pnpm install runs.");
    if ((await deps.install()) !== 0) {
      deps.say(`Installing packages for ${short(to)} failed, so this copy goes back to ${short(from)}.`);
      const back = await goBack(deps, from, true);
      return back
        ? { ok: true, outcome: { outcome: "went-back", from, to, step: "install" }, reinstall: false }
        : { ok: false, outcome: null };
    }
  }
  if ((await deps.prepare()) !== 0) {
    deps.say(`Preparing ${short(to)} failed, so this copy goes back to ${short(from)}.`);
    const back = await goBack(deps, from, reinstall);
    return back
      ? { ok: true, outcome: { outcome: "went-back", from, to, step: "build" }, reinstall: false }
      : { ok: false, outcome: null };
  }
  return { ok: true, outcome: { outcome: "updated", from, to, installed: reinstall }, reinstall };
}


/** What the tool needs to drive this copy's queue, from the starter's own programs. */
function queueDeps(deps: DevStarterDeps): QueueDeps {
  return {
    root: deps.root,
    git: deps.git,
    install: deps.lockfile,
    prove: (command) => runShell(command, deps.root),
    say: deps.say,
  };
}

/**
 * Moves the copy forward with the local patches it carries re-applied on the
 * new commit (docs/local-patches.md): what Update and restart does on a copy
 * someone keeps their own changes in. A patch that does not come across puts
 * the copy back where it ran and is named, so the app starts as it was and
 * says which patch needs the person's hand.
 */
async function updateWithPatches(deps: DevStarterDeps, request: SourceUpdateRequest): Promise<Moved> {
  const { from, to } = request;
  const notMoved: StarterOutcome = { outcome: "went-back", from, to, step: "move" };
  if ((await deps.git(["rev-parse", "HEAD"])).trim() !== from || queueDigest(deps.root) !== request.patches || (await edited(deps))) {
    deps.say("This copy or its patches changed after the update was offered, so nothing was moved.");
    return { ok: true, outcome: notMoved, reinstall: false };
  }
  deps.say(`Updating this copy from ${short(from)} to ${short(to)}, carrying its local patches.`);
  // A conflict stays in the main copy, so the first mate can resolve it; the
  // app then runs from a saved copy of the commit it ran before the update.
  const queueBefore = snapshotQueueState(deps.root);
  const moved = await updateQueue(queueDeps(deps), { to, rollbackOnConflict: false });
  if (!moved.ok) {
    const patch =
      moved.name !== undefined
        ? {
            name: moved.name,
            files: moved.files ?? [],
            intent: moved.intent ?? "",
            reason: moved.reason === "conflict" ? ("conflict" as const) : moved.reason === "prove" ? ("prove" as const) : ("install" as const),
          }
        : undefined;
    const outcome: StarterOutcome = { outcome: "went-back", from, to, step: "patches", ...(patch ? { patch } : {}) };
    if (moved.reason !== "conflict") {
      deps.say(`${moved.message}. This copy stays where it ran.`);
      return { ok: true, outcome, reinstall: false };
    }
    deps.say(`${moved.message}. The copy is stopped at the patch; the app starts from a saved copy of ${short(from)}.`);
    let dir: string;
    try {
      dir = await savedCopy(deps, from);
    } catch (error) {
      deps.say(`No saved copy could start: ${String(error)}. Run pnpm local:patches conflict in this copy.`);
      return { ok: false, outcome: null };
    }
    if ((await deps.prepareAt(dir)) !== 0) {
      await forgetSavedCopy(deps, dir);
      deps.say(`Preparing the saved copy at ${short(from)} failed. The copy is stopped at a patch; run pnpm local:patches conflict.`);
      return { ok: false, outcome: null };
    }
    return { ok: true, outcome, reinstall: false, resolve: dir };
  }
  const reinstall = (await packagesChanged(deps, from, to)) || moved.packages;
  if (reinstall) {
    deps.say("The packages changed, so pnpm install runs.");
    if ((await deps.install()) !== 0) {
      deps.say(`Installing packages for ${short(to)} failed, so this copy goes back to ${short(from)}.`);
      const back = await goBack(deps, from, true, queueBefore);
      return back
        ? { ok: true, outcome: { outcome: "went-back", from, to, step: "install" }, reinstall: false }
        : { ok: false, outcome: null };
    }
  }
  if ((await deps.prepare()) !== 0) {
    deps.say(`Preparing ${short(to)} failed, so this copy goes back to ${short(from)}.`);
    const back = await goBack(deps, from, reinstall, queueBefore);
    return back
      ? { ok: true, outcome: { outcome: "went-back", from, to, step: "build" }, reinstall: false }
      : { ok: false, outcome: null };
  }
  return { ok: true, outcome: { outcome: "updated", from, to, installed: reinstall }, reinstall, queueBefore };
}

/** Moves the copy forward: across the local patch queue it carries, or as a fast-forward. */
async function update(deps: DevStarterDeps, request: SourceUpdateRequest): Promise<Moved> {
  return request.patches === undefined ? updateByMerge(deps, request) : updateWithPatches(deps, request);
}

/** Runs the app from the copy until it ends without asking for an update; the exit code. */
export async function runDevStarter(deps: DevStarterDeps): Promise<number> {
  let last: StarterOutcome | undefined;
  // An update that moved the copy, until its first start reaches the app's main process.
  let unproven: { from: string; to: string; reinstall: boolean; queueBefore?: LocalPatchState | null } | undefined;
  // A saved copy the app runs from while the main copy waits at a conflict.
  let resolving: string | undefined;
  let code = 0;
  // A stop can leave a saved copy behind; its folder and record are not wanted then.
  try {
    await deps.git(["worktree", "prune"]);
  } catch {
    // A copy git cannot read has no worktrees to prune.
  }
  try {
    for (let first = true; ; first = false) {
      // A stop during an update starts nothing again.
      if (!first && deps.stopping()) return code;
      // A session already running holds the port; starting a second would end
      // inside Vite's own port error, so the person hears which one this is.
      if (await deps.portBusy()) {
        deps.say(
          `Port ${DEV_SERVER_PORT} is already in use, so another pnpm dev is probably running. Stop that one, then run pnpm dev again.`,
        );
        return 1;
      }
      let commit: string;
      try {
        commit = (await deps.git(["rev-parse", "HEAD"])).trim();
      } catch (error) {
        // A copy git cannot read, such as a downloaded archive, runs as before, without updates.
        if (!first) throw error;
        deps.say(`Git cannot read this copy, so it starts without updates: ${String(error)}`);
        return deps.start(false);
      }
      const queue = queueSummary(deps.root);
      writeStarterSession(deps.session, {
        root: deps.root,
        commit,
        edited: await edited(deps),
        lockDigest: await lockDigest(deps.root),
        ...(queue.count > 0 ? { patches: queue } : {}),
        ...(last ? { last } : {}),
      });
      // Nothing left from an earlier start counts for this one.
      takeStarted(deps.session);
      takeSourceUpdate(deps.session);
      code = await deps.start(true, resolving);
      const started = takeStarted(deps.session);
      const request = takeSourceUpdate(deps.session);
      if (deps.stopping()) return code;
      if (resolving) {
        const dir = resolving;
        resolving = undefined;
        await forgetSavedCopy(deps, dir);
        const conflict = last;
        const state = readQueueState(deps.root);
        if (
          conflict?.outcome === "went-back" &&
          state?.phase === "idle" &&
          state.good?.upstream === conflict.to
        ) {
          deps.say("The copy is at the new commit; installing and starting Infinitary again.");
          if ((await deps.install()) !== 0) {
            deps.say("Installing packages failed. Run pnpm install, then pnpm dev.");
            return 1;
          }
          if ((await deps.prepare()) !== 0) {
            deps.say("Preparing the copy failed. Run pnpm dev again.");
            return 1;
          }
          last = { outcome: "updated", from: conflict.from, to: conflict.to, installed: true };
          continue;
        }
        if (request) deps.say("The copy is stopped at a patch; finish it before updating.");
        return code;
      }
      if (unproven && !started) {
        const { from, to, reinstall, queueBefore } = unproven;
        unproven = undefined;
        deps.say(`${short(to)} did not start, so this copy goes back to ${short(from)}.`);
        if (!(await goBack(deps, from, reinstall, queueBefore))) return 1;
        last = { outcome: "went-back", from, to, step: "build" };
        continue;
      }
      unproven = undefined;
      if (!request) return code;
      const moved = await update(deps, request);
      if (!moved.ok) return 1;
      last = moved.outcome;
      if (moved.resolve) {
        resolving = moved.resolve;
        deps.say("Starting Infinitary from the saved copy so the conflict can be resolved.");
        continue;
      }
      if (moved.outcome.outcome === "updated")
        unproven = { from: request.from, to: request.to, reinstall: moved.reinstall, queueBefore: moved.queueBefore };
      deps.say("Starting Infinitary again.");
    }
  } finally {
    if (resolving) await forgetSavedCopy(deps, resolving);
  }
}
