/**
 * The local patch queue (docs/local-patches.md): a copy of the project run
 * from source keeps the changes of its own as named patches in
 * `local-patches/`, untracked, and applies them again after each update.
 * This module owns the queue's shape, its digest and the one state file the
 * tool writes. `scripts/local-patches.ts` is its only writer; the starter
 * and the app's update path read it through here.
 *
 * Plain Node loads this module through the starter, so it imports nothing
 * through the project's aliases.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** The queue's folder in the copy, kept out of git by the tool through `.git/info/exclude`. */
export const LOCAL_PATCHES_DIR = "local-patches";
/** The queue's items: one mailbox patch and one metadata file per concern. */
export const LOCAL_PATCH_ITEMS = "items";
/** The one state file the tool writes. */
export const LOCAL_PATCH_STATE = "state.json";

/**
 * What changes which packages a copy installs: an item that touches one of
 * these carries no lockfile hunk, and the tool regenerates the lockfile
 * against the new base instead.
 */
export const PACKAGE_FILES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "package.json",
  "pnpm-workspace.yaml",
  "patches/",
] as const;

/** The files the tool never carries a hunk for; it regenerates them instead. */
export const LOCKFILES: readonly string[] = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

/** True when a path is one whose packages a copy installs from a regenerated lockfile. */
export function isPackagePath(path: string): boolean {
  return PACKAGE_FILES.some((name) => (name.endsWith("/") ? path.startsWith(name) : path === name));
}

export function isLockfile(path: string): boolean {
  return LOCKFILES.some((name) => path === name || path.endsWith(`/${name}`));
}

const commitSchema = z.string().regex(/^[a-f0-9]{7,64}$/);

/** One item's metadata, beside its patch: what a person and the tool need to know about the concern. */
export const localPatchItemSchema = z.object({
  /** The item's name, from its file names and what `drop` takes: a few lowercase words joined by hyphens. */
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** Why the change exists, as a phrase that follows "It is there to": "run model sessions through Jcode". */
  intent: z.string().min(1),
  /** Each tracked file the change touches. */
  files: z.array(z.string()),
  /** The command that proves the change on the new base; empty when it has none. */
  prove: z.string(),
  /** How an upstream change makes the item obsolete: "when the Jcode runtime merges upstream". */
  retires: z.string().min(1),
  /** It changes dependency inputs, so the tool regenerates the lockfile after applying it. */
  packages: z.boolean(),
  /** Each local commit it was saved from, by subject and git's patch id. */
  commits: z.array(z.object({ subject: z.string(), patchId: z.string() })),
});
export type LocalPatchItem = z.infer<typeof localPatchItemSchema>;

/** Where an update stands, and what it needs to put the copy back exactly. */
export const localPatchStateSchema = z.object({
  version: z.literal(1),
  phase: z.enum(["idle", "updating", "stopped"]),
  /** The state after the last update that finished: the upstream commit and the copy's own commit. */
  good: z.object({ upstream: commitSchema, head: commitSchema }).nullable(),
  /** The copy before an update under way, which `abort` puts back exactly, and the commit it moves to. */
  saved: z.object({ head: commitSchema, upstream: commitSchema, target: commitSchema }).nullable(),
  /** The item an update stopped on, when it stopped. */
  stopped: z
    .object({
      name: z.string(),
      files: z.array(z.string()),
      intent: z.string(),
      reason: z.enum(["conflict", "prove", "install"]),
    })
    .nullable(),
  /** Items the followed branch already carries, by the commit that carries each. */
  retired: z.record(z.string(), z.string()),
});
export type LocalPatchState = z.infer<typeof localPatchStateSchema>;

export function emptyState(): LocalPatchState {
  return { version: 1, phase: "idle", good: null, saved: null, stopped: null, retired: {} };
}

export function queueDir(root: string): string {
  return join(root, LOCAL_PATCHES_DIR);
}

function itemsDir(root: string): string {
  return join(queueDir(root), LOCAL_PATCH_ITEMS);
}

/**
 * Each item in the order it applies: the patches' file names sort, and a save
 * numbers its item after the highest here, so an item saved onto a queue with
 * a gap or a duplicate number still applies last.
 */
export function itemPaths(root: string): { name: string; patch: string; meta: string }[] {
  const dir = itemsDir(root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".patch"))
    .sort()
    .map((file) => {
      const stem = file.slice(0, -".patch".length);
      return { name: stem, patch: join(dir, file), meta: join(dir, `${stem}.json`) };
    });
}

/**
 * The number a save gives its item: one past the highest the queue holds.
 * Numbering by how many items the queue holds numbers a save inside the
 * queue whenever a number is missing or doubled, so its patch applies before
 * the item whose commits it sits on; the queue's last number is what a new
 * item has to sort after.
 */
export function nextItemNumber(root: string): number {
  let highest = 0;
  for (const item of itemPaths(root)) {
    const number = Number.parseInt(item.name, 10);
    if (Number.isFinite(number) && number > highest) highest = number;
  }
  return highest + 1;
}

export function readItem(root: string, name: string): LocalPatchItem | null {
  const path = join(itemsDir(root), `${name}.json`);
  try {
    const parsed = localPatchItemSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Every item the queue holds, in the order it applies; one whose metadata cannot be read is skipped. */
export function readQueue(root: string): LocalPatchItem[] {
  return itemPaths(root)
    .map((item) => readItem(root, item.name))
    .filter((item): item is LocalPatchItem => item !== null);
}

/**
 * A digest of what the queue holds, patch bytes included: the starter writes
 * it before a start and the app asks for it again, so a queue that changed
 * after an update was offered is never applied unseen.
 */
export function queueDigest(root: string): string {
  const hash = createHash("sha256");
  for (const item of itemPaths(root)) {
    hash.update(item.name);
    hash.update("\0");
    try {
      hash.update(readFileSync(item.patch));
    } catch {
      hash.update("missing");
    }
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function readQueueState(root: string): LocalPatchState | null {
  try {
    const parsed = localPatchStateSchema.safeParse(
      JSON.parse(readFileSync(join(queueDir(root), LOCAL_PATCH_STATE), "utf8")),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * What the app needs from the queue: how many items it holds and the digest
 * the starter wrote, so the update row can say the copy carries patches and
 * the request can name the queue it was offered on.
 */
export function queueSummary(root: string): { count: number; digest: string } {
  return { count: itemPaths(root).length, digest: queueDigest(root) };
}

/**
 * Whether the copy's own commit is the queue fully applied: the state after
 * the last update names it. A commit made by hand is not, so it keeps the
 * app from offering an update that would drop it.
 */
export function queueCarriesHead(root: string, head: string): boolean {
  return readQueueState(root)?.good?.head === head;
}
