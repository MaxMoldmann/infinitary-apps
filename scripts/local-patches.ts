#!/usr/bin/env node
/**
 * The local patch queue's tool (docs/local-patches.md): a copy of the
 * project run from source keeps the changes of its own as named patches in
 * `local-patches/` and re-applies them after each update, so `pnpm dev`'s
 * Update and restart moves the copy forward with its changes carried.
 *
 *   pnpm local:patches save <name> --intent <phrase> [--prove <command>] [--retires <how>]
 *   pnpm local:patches update [--to <commit>] [--no-prove] [--no-install] [--rollback]
 *   pnpm local:patches status
 *   pnpm local:patches conflict [--session <dir>]
 *   pnpm local:patches continue
 *   pnpm local:patches abort
 *   pnpm local:patches back
 *   pnpm local:patches drop <name>
 *
 * The folder is untracked, and the tool adds it to `.git/info/exclude`, so
 * no tracked file changes and an upstream update never sees it. Each item is
 * one concern: a mailbox patch and a metadata file naming its intent, the
 * files it touches, the command that proves it and how upstream will make it
 * obsolete. `update` fetches the followed branch, resets the copy to its new
 * commit and applies each item with `git am -3`, so git's three-way merge
 * does the carrying. A lockfile's hunk is never carried: an item that
 * changes packages has its lockfile regenerated instead. An item the new
 * commit already carries is skipped, named by the commit that carries it.
 * A conflict stops the update naming the item, its file and its intent, and
 * `continue` finishes it once the person has resolved it; `abort` puts the
 * copy back exactly as it was, and `back` returns to the last good state.
 *
 * The queue is the only state: `local-patches/` copied aside and put back
 * makes an update run the same way again.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  emptyState,
  isLockfile,
  isPackagePath,
  itemPaths,
  LOCAL_PATCH_ITEMS,
  LOCAL_PATCH_STATE,
  nextItemNumber,
  type LocalPatchItem,
  type LocalPatchState,
  queueDir,
  readQueue,
  readQueueState,
} from "../src/core/update/localPatches.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * pnpm's arguments for regenerating a lockfile. Its repeat-install shortcut answers "Already up to
 * date" on a lockfile a changed workspace setting left stale.
 */
export const LOCKFILE_INSTALL = [
  "install",
  "--lockfile-only",
  "--config.optimistic-repeat-install=false",
];

/** What the tool runs, given to it so tests can stand in for git, install and prove. */
export type QueueDeps = {
  /** The copy of the project the queue belongs to. */
  root: string;
  /** Git in the copy; `input` becomes its standard input. */
  git: (args: string[], input?: string) => Promise<string>;
  /** Regenerates the lockfile after an item that changes packages; its exit code. */
  install: () => Promise<number>;
  /** Runs a command in the copy, as a person's proving command runs; its exit code. */
  prove: (command: string) => Promise<number>;
  /** A line for the person at the terminal. */
  say: (line: string) => void;
};

type Outcome =
  | {
      ok: true;
      from: string;
      to: string;
      applied: string[];
      retired: { name: string; commit: string }[];
      packages: boolean;
    }
  | {
      ok: false;
      reason: "busy" | "nothing" | "move" | "conflict" | "prove" | "install";
      message: string;
      name?: string;
      files?: string[];
      intent?: string;
    };

const short = (commit: string) => commit.slice(0, 7);

async function quiet(deps: QueueDeps, args: string[]): Promise<string | null> {
  try {
    return (await deps.git(args)).trim();
  } catch {
    return null;
  }
}

function writeWhole(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function writeState(root: string, state: LocalPatchState): void {
  writeWhole(join(queueDir(root), LOCAL_PATCH_STATE), `${JSON.stringify(state, null, 2)}\n`);
}

/** The queue's state as it is now, for the starter to put back if an update it moved the copy for does not stand. */
export function snapshotQueueState(root: string): LocalPatchState | null {
  return readQueueState(root);
}

/** Puts a snapshot back; a queue that held no state reads as the empty state, which is what it reads as without one. */
export function restoreQueueState(root: string, snapshot: LocalPatchState | null): void {
  writeState(root, snapshot ?? emptyState());
}

/**
 * Keeps the queue out of git in this copy alone, so it is never committed
 * and no upstream update carries it: `.git/info/exclude` is the copy's own
 * file and is never fetched.
 */
async function keepQueueUntracked(deps: QueueDeps): Promise<void> {
  const gitDir = (await deps.git(["rev-parse", "--absolute-git-dir"])).trim();
  const path = join(gitDir, "info", "exclude");
  const line = "local-patches/";
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (text.split(/\r?\n/).includes(line)) return;
  writeWhole(path, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`);
}

/**
 * git's patch id for a mailbox patch's commits, one per commit: the same
 * id an upstream commit with the same change has, whatever its base, which
 * is how an item upstream already carries is found.
 */
export async function patchIds(deps: QueueDeps, text: string): Promise<string[]> {
  const out = await deps.git(["patch-id", "--stable"], text);
  return out
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((id) => /^[a-f0-9]{40,64}$/.test(id));
}

/** Each upstream commit by the patch id of the change it makes, over `range`. */
export async function upstreamPatchIds(deps: QueueDeps, range: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const log = await deps.git(["log", "--no-merges", "-p", range]);
  const out = await deps.git(["patch-id", "--stable"], log);
  for (const line of out.split("\n")) {
    const [id, commit] = line.trim().split(/\s+/);
    if (id && commit) found.set(id, commit);
  }
  return found;
}

/**
 * A mailbox patch without its lockfile hunks: the lockfile is regenerated
 * against the new base instead of merged, since it changes on both sides of
 * almost every upstream commit.
 */
export function withoutLockfileHunks(patch: string): string {
  const lines = patch.split("\n");
  const kept: string[] = [];
  let skipping = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const path = /^diff --git a\/(.+?) b\//.exec(line)?.[1] ?? "";
      skipping = isLockfile(path);
    } else if (skipping && (/^-- $/.test(line) || /^From [a-f0-9]{7,} /.test(line))) {
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n");
}

/**
 * The mailbox patch without the commits that carry no change once their
 * lockfile hunks are gone: an item whose commit only changed a lockfile has
 * nothing to apply, and an empty patch would stop `git am`.
 */
export function withoutEmptyCommits(patch: string): string {
  const sections: string[][] = [];
  for (const line of patch.split("\n")) {
    if (/^From [a-f0-9]{40,64} /.test(line) || sections.length === 0) sections.push([line]);
    else sections[sections.length - 1]?.push(line);
  }
  return sections
    .filter((section) => section.some((line) => line.startsWith("diff --git ")))
    .map((section) => section.join("\n"))
    .join("\n");
}

/** The tracked files a failed apply left in conflict, or the item's own when git names none. */
async function conflictFiles(deps: QueueDeps, files: string[]): Promise<string[]> {
  const unmerged = await quiet(deps, ["diff", "--name-only", "--diff-filter=U"]);
  return unmerged ? unmerged.split("\n") : files;
}

async function upstreamOf(deps: QueueDeps): Promise<{ remote: string; merge: string; branch: string } | null> {
  const branch = await quiet(deps, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch) return null;
  const remote = await quiet(deps, ["config", `branch.${branch}.remote`]);
  const merge = await quiet(deps, ["config", `branch.${branch}.merge`]);
  return remote && merge ? { remote, merge, branch } : null;
}

/** The commit `@{upstream}` names now, or null on a copy following no branch. */
async function followedCommit(deps: QueueDeps): Promise<string | null> {
  return quiet(deps, ["rev-parse", "--verify", "@{upstream}"]);
}

async function contains(deps: QueueDeps, commit: string, head: string): Promise<boolean> {
  return (await quiet(deps, ["merge-base", "--is-ancestor", commit, head])) !== null;
}

/**
 * The upstream commit `head` is built on: what the queue records, `drop` resets onto and upstream's
 * newer commits are read from. The followed branch's tip is not it once a fetch moved the tip past
 * the copy. The recorded base wins when it is the nearer one, as after `update --to` a commit off the
 * followed branch; a record `head` does not contain is ignored.
 */
async function builtOn(deps: QueueDeps, head: string, followed: string | null): Promise<string | null> {
  const shared = followed ? await quiet(deps, ["merge-base", head, followed]) : null;
  const recorded = readQueueState(deps.root)?.good?.upstream;
  if (!recorded || !(await contains(deps, recorded, head))) return shared;
  return !shared || (await contains(deps, shared, recorded)) ? recorded : shared;
}

/**
 * Puts the copy back where the update found it, exactly: git's apply
 * abandoned, the head reset to the saved commit. The queue files never
 * change during an update, so this is the whole of it.
 */
async function restoreSaved(deps: QueueDeps, state: LocalPatchState): Promise<boolean> {
  if (!state.saved) return false;
  await quiet(deps, ["am", "--abort"]);
  await deps.git(["reset", "--hard", "--quiet", state.saved.head]);
  writeState(deps.root, {
    ...state,
    phase: "idle",
    saved: null,
    stopped: null,
  });
  return true;
}

/** Resolves the commit an update moves to: the followed branch's, fetched, or the one named. */
async function targetCommit(deps: QueueDeps, options: { to?: string }): Promise<string | null> {
  if (options.to) {
    return options.to === "FETCH_HEAD"
      ? (await deps.git(["rev-parse", "FETCH_HEAD"])).trim()
      : (await deps.git(["rev-parse", "--verify", `${options.to}^{commit}`])).trim();
  }
  const following = await upstreamOf(deps);
  if (!following) return null;
  await deps.git(["fetch", "--quiet", "--no-tags", following.remote, following.merge]);
  return (await deps.git(["rev-parse", "FETCH_HEAD"])).trim();
}

type ApplyOptions = {
  from: string;
  target: string;
  upstream: string;
  start: number;
  prove: boolean;
  install: boolean;
  /** The starter's update puts the copy back when an item conflicts; the terminal leaves it to resolve. */
  rollbackOnConflict: boolean;
};

/**
 * Applies the queue's items from `start` on, proving each one, and records
 * the state the copy ends in. A conflict, a failing install or a failing
 * proving command stops it: the copy then holds what the update put there
 * until the person continues it or puts it back.
 */
async function applyFrom(deps: QueueDeps, state: LocalPatchState, options: ApplyOptions): Promise<Outcome> {
  const items = readQueue(deps.root);
  const paths = itemPaths(deps.root);
  const range = `${options.upstream}..${options.target}`;
  let carried: Map<string, string>;
  try {
    carried = await upstreamPatchIds(deps, range);
  } catch (error) {
    // The copy already stands on the target here, so it goes back to what it ran before anything applies.
    await restoreSaved(deps, state);
    return {
      ok: false,
      reason: "move",
      message: `Infinitary could not read the upstream commits ${range}: ${String(error)}. This copy goes back to what it ran.`,
    };
  }
  const applied: string[] = [];
  const retired: { name: string; commit: string }[] = [];
  let packages = false;
  let next = options.start;

  const stop = async (failure: Extract<Outcome, { ok: false }>, rollback: boolean): Promise<Outcome> => {
    const stopped: LocalPatchState["stopped"] = failure.name
      ? {
          name: failure.name,
          files: failure.files ?? [],
          intent: failure.intent ?? "",
          reason: failure.reason === "conflict" ? "conflict" : failure.reason === "prove" ? "prove" : "install",
        }
      : null;
    if (rollback) {
      await restoreSaved(deps, { ...state, stopped });
      return failure;
    }
    writeState(deps.root, {
      ...state,
      phase: stopped ? "stopped" : "updating",
      stopped,
      retired: Object.fromEntries(retired.map((item) => [item.name, item.commit])),
    });
    return failure;
  };

  for (; next < items.length; next++) {
    const item = items[next];
    const path = paths[next];
    if (!item || !path) continue;
    const ids = await patchIds(deps, readFileSync(path.patch, "utf8"));
    const carries = ids.map((id) => carried.get(id)).find((commit) => commit !== undefined);
    if (carries) {
      retired.push({ name: item.name, commit: carries });
      deps.say(`${item.name} is already in ${short(options.target)}, carried by ${short(carries)}: skipped.`);
      continue;
    }
    deps.say(`Applying ${item.name}.`);
    let remembered = false;
    try {
      await deps.git(["am", "-3", "--quiet", path.patch]);
    } catch (error) {
      // A conflict git has resolved before is staged by rerere, and git am
      // still stops. Carry it the way a person's continue would, so an
      // update the app starts needs no hand for a conflict already settled.
      const staged = /using previous resolution/i.test(String(error));
      if (staged && (await quiet(deps, ["diff", "--name-only", "--diff-filter=U"])) === "") {
        try {
          await deps.git(["am", "--continue"], "");
          remembered = true;
          deps.say(`${item.name} came across on a resolution git remembered.`);
        } catch {
          // The stop below names the item and its files, as before.
        }
      }
      if (!remembered) {
        const files = await conflictFiles(deps, item.files);
        deps.say(`${item.name} did not apply: ${files.join(", ") || "a file it touches"}.`);
        deps.say(`It is there to ${item.intent}.`);
        deps.say(
          options.rollbackOnConflict
            ? "This copy goes back to what it ran."
            : `Resolve the conflict, stage it, then run pnpm local:patches continue; pnpm local:patches abort puts the copy back as it was.`,
        );
        return stop(
          { ok: false, reason: "conflict", message: `${item.name} did not apply`, name: item.name, files, intent: item.intent },
          options.rollbackOnConflict,
        );
      }
    }
    applied.push(item.name);
    if (item.packages) {
      packages = true;
      if (options.install) {
        deps.say("The item changes packages, so the lockfile is regenerated.");
        if ((await deps.install()) !== 0) {
          const failure: Outcome = {
            ok: false,
            reason: "install",
            message: `Installing packages after ${item.name} failed`,
            name: item.name,
            files: item.files,
            intent: item.intent,
          };
          return stop(failure, true);
        }
        await deps.git(["add", "-A"]);
        if (await quiet(deps, ["diff", "--cached", "--name-only"]))
          await deps.git(["commit", "--amend", "--no-edit", "--quiet"]);
      }
    }
    if (item.prove && options.prove) {
      deps.say(`Proving ${item.name}: ${item.prove}`);
      if ((await deps.prove(item.prove)) !== 0) {
        const failure: Outcome = {
          ok: false,
          reason: "prove",
          message: `${item.name} applied but its proving command failed`,
          name: item.name,
          files: item.files,
          intent: item.intent,
        };
        deps.say(`Its proving command failed, so this copy goes back to what it ran.`);
        await restoreSaved(deps, { ...state, stopped: null });
        return failure;
      }
    }
  }

  const head = (await deps.git(["rev-parse", "HEAD"])).trim();
  writeState(deps.root, {
    version: 1,
    phase: "idle",
    good: { upstream: options.target, head },
    saved: null,
    stopped: null,
    retired: Object.fromEntries(retired.map((item) => [item.name, item.commit])),
  });
  return { ok: true, from: options.from, to: options.target, applied, retired, packages };
}

/**
 * Moves the copy to the followed branch's new commit and carries the queue
 * across it: the whole of Update and restart on a copy that carries patches.
 */
export async function updateQueue(
  deps: QueueDeps,
  options: { to?: string; prove?: boolean; install?: boolean; rollbackOnConflict?: boolean } = {},
): Promise<Outcome> {
  const state = readQueueState(deps.root) ?? emptyState();
  if (state.phase !== "idle")
    return {
      ok: false,
      reason: "busy",
      message:
        state.phase === "stopped"
          ? "An update is stopped at a patch: continue it or abort it first."
          : "An update is under way in this copy.",
    };
  const from = (await deps.git(["rev-parse", "HEAD"])).trim();
  // A queue copied into this copy from elsewhere is kept untracked here too.
  if (itemPaths(deps.root).length > 0) await keepQueueUntracked(deps);
  const base = await builtOn(deps, from, await followedCommit(deps));
  const target = await targetCommit(deps, options);
  if (!target) return { ok: false, reason: "move", message: "This copy follows no branch to update from." };
  const before = base ?? (await quiet(deps, ["merge-base", from, target])) ?? from;
  const edited = (await quiet(deps, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"])) ?? "";
  if (edited !== "") return { ok: false, reason: "move", message: "This copy has edited files, so nothing was moved." };

  if (target === from) {
    deps.say(`This copy is already at ${short(from)}.`);
    // With no base known the last record stands, since `from` holds the copy's own commits.
    const good = base ? { upstream: base, head: from } : state.good;
    writeState(deps.root, { ...state, phase: "idle", good, saved: null, stopped: null });
    return { ok: true, from, to: from, applied: [], retired: [], packages: false };
  }

  deps.say(`Updating this copy from ${short(from)} to ${short(target)}.`);
  // Recorded before anything moves, so a copy left mid-update can be put back exactly.
  const updating: LocalPatchState = {
    ...state,
    phase: "updating",
    saved: { head: from, upstream: before, target },
    stopped: null,
    retired: {},
  };
  writeState(deps.root, updating);
  // This copy's own git config alone: a resolution made once resolves itself next time.
  await quiet(deps, ["config", "rerere.enabled", "true"]);
  await quiet(deps, ["config", "rerere.autoupdate", "true"]);
  try {
    await deps.git(["reset", "--hard", "--quiet", target]);
  } catch (error) {
    await restoreSaved(deps, updating);
    return { ok: false, reason: "move", message: `This copy could not move to ${short(target)}: ${String(error)}` };
  }
  return applyFrom(deps, updating, {
    from,
    target,
    upstream: before,
    start: 0,
    prove: options.prove ?? true,
    install: options.install ?? true,
    rollbackOnConflict: options.rollbackOnConflict ?? false,
  });
}

/**
 * Saves the copy's own commits as one queue item: its mailbox patch, its
 * metadata, and the state naming what the copy holds now.
 */
export async function saveQueue(
  deps: QueueDeps,
  input: { name: string; intent: string; prove: string; retires: string; from?: string },
): Promise<{ ok: true; name: string; file: string; files: string[] } | { ok: false; message: string }> {
  const state = readQueueState(deps.root) ?? emptyState();
  if (state.phase !== "idle")
    return { ok: false, message: "An update is under way or stopped at a patch; finish it first." };
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.name))
    return { ok: false, message: "A name is a few lowercase words joined by hyphens, such as jcode-runtime." };
  if (!input.intent.trim()) return { ok: false, message: "Say what the change is for, with --intent." };
  if (!input.retires.trim()) return { ok: false, message: "Say how upstream retires it, with --retires." };
  const paths = itemPaths(deps.root);
  if (paths.some((item) => item.name.replace(/^\d+-/, "") === input.name))
    return { ok: false, message: `The queue already holds ${input.name}.` };
  const upstream = input.from ?? (await followedCommit(deps));
  if (!upstream)
    return { ok: false, message: "This copy follows no branch, so it has no upstream to save its changes against." };
  // What is new since the last save; without one, everything since the branch the copy follows.
  const lastSaved = state.good?.head ?? "";
  const sinceLastSave =
    lastSaved !== "" && (await quiet(deps, ["merge-base", "--is-ancestor", lastSaved, "HEAD"])) !== null;
  const base = sinceLastSave ? lastSaved : (await deps.git(["merge-base", upstream, "HEAD"])).trim();
  const commits = (await deps.git(["rev-list", "--reverse", `${base}..HEAD`])).trim();
  if (!commits) return { ok: false, message: "This copy has no commits of its own to save." };
  const files = (await deps.git(["diff", "--name-only", base, "HEAD"])).trim().split("\n").filter(Boolean);
  // Only the newlines go: a hunk's blank context line ends the patch in a line holding one space.
  const stamped = (await deps.git(["format-patch", "--no-signature", "--stdout", `${base}..HEAD`])).replace(/\n+$/, "");
  const patch = withoutEmptyCommits(withoutLockfileHunks(stamped));
  if (!patch.includes("diff --git "))
    return { ok: false, message: "This change only touches a lockfile, so there is nothing to carry: it is regenerated." };
  const saved: LocalPatchItem = {
    name: input.name,
    intent: input.intent.trim(),
    files,
    prove: input.prove.trim(),
    retires: input.retires.trim(),
    packages: files.some(isPackagePath),
    commits: [],
  };
  const ids = await patchIds(deps, patch);
  const subjects = (await deps.git(["log", "--format=%s", "--reverse", `${base}..HEAD`])).trim().split("\n");
  saved.commits = ids.map((patchId, index) => ({ subject: subjects[index] ?? "", patchId }));
  const number = String(nextItemNumber(deps.root)).padStart(2, "0");
  const stem = `${number}-${input.name}`;
  const dir = join(queueDir(deps.root), LOCAL_PATCH_ITEMS);
  writeWhole(join(dir, `${stem}.patch`), `${patch}\n`);
  writeWhole(join(dir, `${stem}.json`), `${JSON.stringify(saved, null, 2)}\n`);
  await keepQueueUntracked(deps);
  const head = (await deps.git(["rev-parse", "HEAD"])).trim();
  const built = (await builtOn(deps, head, (await followedCommit(deps)) ?? upstream)) ?? base;
  writeState(deps.root, { ...state, phase: "idle", good: { upstream: built, head } });
  return { ok: true, name: input.name, file: stem, files };
}

/**
 * Finishes a stopped update once its conflict is resolved: git applies the
 * rest of the item, its proving command runs, and the queue continues.
 */
export async function continueQueue(
  deps: QueueDeps,
  options: { prove?: boolean; install?: boolean } = {},
): Promise<Outcome> {
  const state = readQueueState(deps.root);
  if (!state || state.phase !== "stopped" || !state.stopped)
    return { ok: false, reason: "nothing", message: "No update is stopped at a patch." };
  if (state.stopped.reason !== "conflict")
    return { ok: false, reason: "nothing", message: "This update did not stop at a conflict; run update again." };
  const unmerged = await quiet(deps, ["diff", "--name-only", "--diff-filter=U"]);
  if (unmerged)
    return { ok: false, reason: "conflict", message: `Still in conflict: ${unmerged.split("\n").join(", ")}.` };
  try {
    await deps.git(["am", "--continue"], "");
  } catch {
    const files = await conflictFiles(deps, state.stopped.files);
    writeState(deps.root, { ...state, stopped: { ...state.stopped, files } });
    return {
      ok: false,
      reason: "conflict",
      message: `${state.stopped.name} still does not apply`,
      name: state.stopped.name,
      files,
      intent: state.stopped.intent,
    };
  }
  const items = readQueue(deps.root);
  const index = items.findIndex((item) => item.name === state.stopped?.name);
  const item = items[index];
  if (item?.packages && (options.install ?? true)) {
    // The stopped item's lockfile step, which the update never reached.
    deps.say("The item changes packages, so the lockfile is regenerated.");
    if ((await deps.install()) !== 0) {
      await restoreSaved(deps, { ...state, stopped: null });
      return {
        ok: false,
        reason: "install",
        message: `Installing packages after ${item.name} failed`,
        name: item.name,
        files: item.files,
        intent: item.intent,
      };
    }
    await deps.git(["add", "-A"]);
    if (await quiet(deps, ["diff", "--cached", "--name-only"]))
      await deps.git(["commit", "--amend", "--no-edit", "--quiet"]);
  }
  if (item?.prove && (options.prove ?? true)) {
    deps.say(`Proving ${item.name}: ${item.prove}`);
    if ((await deps.prove(item.prove)) !== 0) {
      deps.say("Its proving command failed, so this copy goes back to what it ran.");
      await restoreSaved(deps, { ...state, stopped: null });
      return {
        ok: false,
        reason: "prove",
        message: `${item.name} applied but its proving command failed`,
        name: item.name,
        files: item.files,
        intent: item.intent,
      };
    }
  }
  const moved = state.saved;
  if (!moved) return { ok: false, reason: "move", message: "This update does not say what it moved to." };
  return applyFrom(deps, { ...state, phase: "updating" }, {
    from: moved.head,
    target: moved.target,
    upstream: moved.upstream,
    start: index + 1,
    prove: options.prove ?? true,
    install: options.install ?? true,
    rollbackOnConflict: false,
  });
}

/** Puts the copy back exactly where the stopped or failed update found it. */
export async function abortQueue(deps: QueueDeps): Promise<{ ok: true } | { ok: false; message: string }> {
  const state = readQueueState(deps.root);
  if (!state || !state.saved) return { ok: false, message: "No update is under way in this copy." };
  if (!(await restoreSaved(deps, state))) return { ok: false, message: "No state to put back." };
  deps.say(`This copy is back at ${short(state.saved.head)}, as it was before the update.`);
  return { ok: true };
}

/** Restores the last state an update finished in, whatever the copy holds now. */
export async function backQueue(deps: QueueDeps): Promise<{ ok: true } | { ok: false; message: string }> {
  const state = readQueueState(deps.root);
  if (!state?.good) return { ok: false, message: "No update has finished in this copy yet, so there is nothing to go back to." };
  await quiet(deps, ["am", "--abort"]);
  await deps.git(["reset", "--hard", "--quiet", state.good.head]);
  writeState(deps.root, { ...state, phase: "idle", saved: null, stopped: null });
  deps.say(`This copy is back at ${short(state.good.head)}, the last state an update finished in.`);
  return { ok: true };
}

/** Retires one item: its patch and metadata go, and the queue is applied again without it. */
export async function dropQueue(
  deps: QueueDeps,
  name: string,
  options: { prove?: boolean; install?: boolean } = {},
): Promise<Outcome> {
  const state = readQueueState(deps.root) ?? emptyState();
  if (state.phase !== "idle") return { ok: false, reason: "busy", message: "Finish the update under way first." };
  const path = itemPaths(deps.root).find((item) => item.name.replace(/^\d+-/, "") === name || item.name === name);
  if (!path) return { ok: false, reason: "nothing", message: `The queue holds no ${name}.` };
  const from = (await deps.git(["rev-parse", "HEAD"])).trim();
  // Found before the item leaves, so a copy with no base keeps its queue whole.
  const base = await builtOn(deps, from, await followedCommit(deps));
  if (!base) return { ok: false, reason: "move", message: "This copy follows no branch to re-apply the queue onto." };
  rmSync(path.patch, { force: true });
  rmSync(path.meta, { force: true });
  deps.say(`${path.name.replace(/^\d+-/, "")} left the queue.`);
  const applying: LocalPatchState = {
    ...state,
    phase: "updating",
    saved: { head: from, upstream: base, target: base },
    stopped: null,
  };
  writeState(deps.root, applying);
  await quiet(deps, ["am", "--abort"]);
  await deps.git(["reset", "--hard", "--quiet", base]);
  return applyFrom(deps, applying, {
    from,
    target: base,
    upstream: base,
    start: 0,
    prove: options.prove ?? true,
    install: options.install ?? true,
    rollbackOnConflict: false,
  });
}

/** What the queue holds and where the copy stands, item by item, for the person at the terminal. */
export async function statusQueue(deps: QueueDeps): Promise<{ lines: string[]; upstream: Map<string, string> }> {
  const state = readQueueState(deps.root) ?? emptyState();
  const items = readQueue(deps.root);
  const paths = itemPaths(deps.root);
  const lines: string[] = [];
  const following = await upstreamOf(deps);
  let upstream = new Map<string, string>();
  if (following) {
    try {
      upstream = await upstreamPatchIds(deps, `${state.good?.upstream ?? "HEAD"}..@{upstream}`);
    } catch (error) {
      lines.push(`Upstream's commits could not be read, so none is shown as carrying an item: ${String(error)}.`);
    }
  }
  // What an update already found upstream stays found, whichever commit the copy is on now.
  for (const [name, commit] of Object.entries(state.retired)) if (!upstream.has(name)) upstream.set(name, commit);
  const head = (await deps.git(["rev-parse", "HEAD"])).trim();
  lines.push(`This copy is at ${short(head)}${following ? `, following ${following.branch}` : ""}.`);
  lines.push(
    state.good
      ? `The last update finished at ${short(state.good.head)}, on ${short(state.good.upstream)}.`
      : "No update has finished in this copy yet.",
  );
  if (state.phase === "stopped" && state.stopped)
    lines.push(
      `Stopped at ${state.stopped.name} (${state.stopped.files.join(", ")}): it is there to ${state.stopped.intent}.`,
    );
  else if (state.phase === "updating") lines.push("An update is under way.");
  lines.push(`The queue holds ${items.length} ${items.length === 1 ? "item" : "items"}, in this order:`);
  for (const [index, item] of items.entries()) {
    const path = paths[index];
    const ids = path ? await patchIds(deps, readFileSync(path.patch, "utf8")) : [];
    const carries = state.retired[item.name] ?? ids.map((id) => upstream.get(id)).find((commit) => commit !== undefined);
    lines.push(
      [
        `${path?.name ?? item.name}: ${item.intent}.`,
        `Files: ${item.files.join(", ") || "none tracked"}.`,
        item.prove ? `Proves: ${item.prove}.` : "No proving command.",
        `Retires ${item.retires}.`,
        carries ? `Upstream already carries it, in ${short(carries)}.` : "Upstream does not carry it yet.",
      ].join(" "),
    );
  }
  return { lines, upstream };
}

/**
 * What to do about a patch conflict, from the queue's own state or the
 * starter's last update. One command, so a first mate asked to resolve it
 * does not have to read the queue files or the app's session.
 */
export async function conflictQueue(
  deps: QueueDeps,
  sessionDir?: string,
): Promise<{ lines: string[] }> {
  const state = readQueueState(deps.root);
  const stopped = state?.phase === "stopped" ? state.stopped : undefined;
  let name = stopped?.name;
  let files = stopped?.files;
  let intent = stopped?.intent;
  let midApply = stopped !== undefined;
  if (!stopped && sessionDir) {
    try {
      const session = JSON.parse(readFileSync(join(sessionDir, "session.json"), "utf8")) as {
        last?: { step?: string; patch?: { name?: string; files?: string[]; intent?: string } };
      };
      const patch = session.last?.step === "patches" ? session.last.patch : undefined;
      if (patch?.name) {
        name = patch.name;
        files = patch.files;
        intent = patch.intent;
        midApply = false;
      }
    } catch {
      // No session to read; the idle words below stand.
    }
  }
  if (!name)
    return {
      lines: [
        "No patch conflict is known in this copy. Run pnpm local:patches update; if it stops, resolve the named files and run pnpm local:patches continue.",
      ],
    };
  const lines = [
    `${name} needs a hand${files?.length ? ` at ${files.join(", ")}` : ""}${intent ? `: it is there to ${intent}` : ""}.`,
    midApply
      ? "The copy is mid-apply with git's markers. Resolve each named file, git add it, then run pnpm local:patches continue."
      : "Run pnpm local:patches update. It stops at the same patch with git's markers; resolve each named file, git add it, then run pnpm local:patches continue.",
    "Quit Infinitary first if it is running; the starter installs and starts it again when the copy is at the new commit. If that fails, run pnpm install, then pnpm dev in this copy.",
  ];
  return { lines };
}

/** The command line, as `pnpm local:patches` runs it: a command, an optional name, then flags. */
function parse(argv: string[]): { command: string; name: string; flags: Map<string, string | true> } {
  const [command = "status", ...rest] = argv;
  const flags = new Map<string, string | true>();
  let name = "";
  for (let index = 0; index < rest.length; index++) {
    const word = rest[index] ?? "";
    if (word.startsWith("--")) {
      const at = word.indexOf("=");
      if (at > 2) {
        flags.set(word.slice(2, at), word.slice(at + 1));
        continue;
      }
      const key = word.slice(2);
      const next = rest[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        index++;
      } else flags.set(key, true);
    } else if (!name) name = word;
  }
  return { command, name, flags };
}

const flagText = (flags: Map<string, string | true>, key: string): string => {
  const value = flags.get(key);
  return typeof value === "string" ? value : "";
};

/** The tool as a person runs it in their copy. */
export async function runLocalPatches(argv: string[], root: string = ROOT): Promise<number> {
  const deps: QueueDeps = {
    root,
    git: execGit(root),
    install: () => runCommand("pnpm", LOCKFILE_INSTALL, root),
    prove: (command) => runShell(command, root),
    say: (line) => console.log(line),
  };
  const { command, name, flags } = parse(argv);
  const prove = !flags.has("no-prove");
  const install = !flags.has("no-install");
  switch (command) {
    case "save": {
      const saved = await saveQueue(deps, {
        name,
        intent: flagText(flags, "intent"),
        prove: flagText(flags, "prove"),
        retires: flagText(flags, "retires") || "when upstream makes the change itself",
        ...(flagText(flags, "from") ? { from: flagText(flags, "from") } : {}),
      });
      if (!saved.ok) {
        console.error(saved.message);
        return 1;
      }
      deps.say(`${saved.file} saved: ${saved.files.length} files.`);
      return 0;
    }
    case "update":
    case "drop":
    case "continue": {
      const outcome =
        command === "update"
          ? await updateQueue(deps, {
              to: flagText(flags, "to") || undefined,
              prove,
              install,
              rollbackOnConflict: flags.has("rollback"),
            })
          : command === "drop"
            ? await dropQueue(deps, name, { prove, install })
            : await continueQueue(deps, { prove, install });
      if (!outcome.ok) {
        console.error(outcome.message);
        return outcome.reason === "conflict" ? 2 : 1;
      }
      const retired = outcome.retired.map((item) => `${item.name} (upstream ${short(item.commit)})`);
      deps.say(
        `This copy is at ${short(outcome.to)} with ${outcome.applied.length} ${
          outcome.applied.length === 1 ? "item" : "items"
        } applied${retired.length ? `, and ${retired.join(", ")} skipped` : ""}.`,
      );
      return 0;
    }
    case "abort":
    case "back": {
      const answered = command === "abort" ? await abortQueue(deps) : await backQueue(deps);
      if (!answered.ok) {
        console.error(answered.message);
        return 1;
      }
      return 0;
    }
    case "status": {
      const { lines } = await statusQueue(deps);
      for (const line of lines) deps.say(line);
      return 0;
    }
    case "conflict": {
      const { lines } = await conflictQueue(
        deps,
        flagText(flags, "session") || process.env.INFINITARY_DEV_STARTER,
      );
      for (const line of lines) deps.say(line);
      return 0;
    }
    default: {
      console.error(
        "pnpm local:patches save <name> --intent <phrase> | update | continue | abort | back | status | conflict | drop <name>",
      );
      return 1;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runLocalPatches(process.argv.slice(2));
}

/** Runs one program in the copy, its output reaching the terminal; its exit code. */
export function runCommand(file: string, args: string[], root: string): Promise<number> {
  return new Promise((done) => {
    const child = spawn(file, args, { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", () => done(1));
    child.once("close", (code) => done(code ?? 1));
  });
}

/** Runs one command through this computer's shell; its exit code. */
export function runShell(command: string, root: string): Promise<number> {
  return new Promise((done) => {
    const file = process.platform === "win32" ? "cmd" : "sh";
    const args = process.platform === "win32" ? ["/c", command] : ["-c", command];
    const child = spawn(file, args, { cwd: root, stdio: "inherit" });
    child.once("error", () => done(1));
    child.once("close", (code) => done(code ?? 1));
  });
}

/** Git in the copy, as the tool's command line runs it. */
export function execGit(root: string): (args: string[], input?: string) => Promise<string> {
  // LC_ALL keeps git's words, above all rerere's "using previous resolution", the same
  // whichever language the person reads.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" };
  return (args, input) =>
    input === undefined
      ? new Promise((done, fail) =>
          execFile(
            "git",
            ["-C", root, ...args],
            // A commit's generated bundles can make format-patch output past 150 MB (PR 1060's
            // save), and execFile fails with maxBuffer above its limit, so the limit is 1 GiB.
            { env, maxBuffer: 1024 * 1024 * 1024 },
            (error, stdout) => (error ? fail(error) : done(stdout)),
          ),
        )
      : new Promise((done, fail) => {
          const child = spawn("git", ["-C", root, ...args], { env });
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            err += chunk.toString();
          });
          child.once("error", fail);
          child.once("close", (code) =>
            code === 0 ? done(out) : fail(new Error(err.trim() || `git ${args.join(" ")} answered ${code}`)),
          );
          child.stdin.end(input);
        });
}
