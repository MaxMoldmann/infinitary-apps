import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { JCODE_TOKEN } from "../session/session";
import { type Scrubbed, type ScrubRule, scrubValue } from "../storage/outsideDataScrub";
import { jcodeDevHome, jcodeHomeInUse } from "./jcodeInstance";

/**
 * Jcode's native session store, reached only by retention: the
 * words-from-outside sweep and the Settings purge
 * (`docs/task-retention.md`). Jcode keeps each conversation under a home's
 * `sessions/<session_id>.json` with a `.bak` copy beside it, and the
 * recent sessions' titles in `session-metadata-v1.sqlite3`.
 *
 * A rewrite waits while any session or a stopping daemon still holds that
 * home's daemon (`jcodeHomeInUse`): the daemon owns those files while it
 * runs. The app never reads a credential file in the store.
 */

const METADATA_DB = "session-metadata-v1.sqlite3";
const METADATA_TABLE = "recent_sessions";
const TITLE_COLUMNS = ["generated_title", "custom_title", "todo_title", "save_label"] as const;

/** A Jcode session id this app can name files by; the daemon names sessions `session_…`. */
const SESSION_ID = /^session_[A-Za-z0-9._-]+$/;

/** A computer's Jcode homes: its dev home, and every account home Jcode owns. */
export type JcodeHomeSource = {
  list(): readonly { id: string }[];
  backendIdOf(accountId: string): string | undefined;
  binding(accountId: string): { via: string; home?: string } | undefined;
};

export function jcodeHomeDirs(appDataDir: string, vault?: JcodeHomeSource): string[] {
  const homes = [jcodeDevHome(appDataDir)];
  for (const account of vault?.list() ?? []) {
    if (vault?.backendIdOf(account.id) !== "jcode") continue;
    const binding = vault?.binding(account.id);
    if (binding?.via === "jcode-home" && binding.home) homes.push(binding.home);
  }
  return [...new Set(homes)];
}

function entriesOf(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/** The conversation ids a task's record folder holds records for (`<id>.jsonl`). */
export function jcodeRecordIdsIn(dir: string): string[] {
  return entriesOf(dir)
    .filter((name) => name.endsWith(".jsonl") && !name.endsWith(".served.jsonl"))
    .map((name) => basename(name, ".jsonl"))
    .filter((id) => SESSION_ID.test(id));
}

/** The Jcode conversation ids a token and its record folders name, for native store lookups. */
export function jcodeSessionIdsFor(
  tokens: readonly (string | undefined)[],
  recordDirs: readonly string[],
): string[] {
  const ids = new Set<string>();
  for (const token of tokens) {
    if (!token) continue;
    const id = token.startsWith(JCODE_TOKEN)
      ? token.slice(JCODE_TOKEN.length)
      : SESSION_ID.test(token)
        ? token
        : undefined;
    if (id && SESSION_ID.test(id)) ids.add(id);
  }
  for (const dir of recordDirs) for (const id of jcodeRecordIdsIn(dir)) ids.add(id);
  return [...ids];
}

/** The native files Jcode keeps for each session id under these homes. */
export function jcodeSessionFiles(homes: readonly string[], ids: readonly string[]): string[] {
  const files: string[] = [];
  for (const home of homes) {
    for (const id of ids) {
      for (const name of [`${id}.json`, `${id}.bak`]) {
        const file = join(home, "sessions", name);
        if (isFile(file)) files.push(file);
      }
    }
  }
  return files;
}

type MetadataUpdate = {
  sessionId: string;
  column: string;
  value: string;
  replaced: number;
};

/** What a pass found due in one home's recent-session metadata database. */
export type JcodeMetadataDue = {
  file: string;
  size: number;
  mtimeMs: number;
  replaced: number;
  updates: MetadataUpdate[];
  sessionIds: string[];
};

function openMetadata(file: string, readOnly: boolean): Database.Database | undefined {
  try {
    return new Database(file, {
      readonly: readOnly,
      fileMustExist: true,
      timeout: readOnly ? 500 : 1_500,
    });
  } catch {
    return undefined;
  }
}

function titleColumns(db: Database.Database): string[] {
  try {
    // i18n-exempt: SQLite schema query
    const columns = db.prepare(`PRAGMA table_info(${METADATA_TABLE})`).all() as {
      name: string;
    }[];
    const names = new Set(columns.map((column) => column.name));
    return TITLE_COLUMNS.filter((column) => names.has(column));
  } catch {
    return [];
  }
}

function metadataUpdates(
  file: string,
  ids: readonly string[],
  rule: ScrubRule,
  at: number,
): MetadataUpdate[] {
  const db = openMetadata(file, true);
  if (!db) return [];
  try {
    const columns = titleColumns(db);
    if (columns.length === 0 || ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const selected = columns.map((column) => `"${column}"`).join(", ");
    // i18n-exempt: SQLite metadata query
    const rows = db
      .prepare(
        `SELECT session_id, ${selected} FROM ${METADATA_TABLE} WHERE session_id IN (${placeholders})`,
      )
      .all(...ids) as Record<string, unknown>[];
    const updates: MetadataUpdate[] = [];
    for (const row of rows) {
      if (typeof row.session_id !== "string") continue;
      for (const column of columns) {
        const value = row[column];
        if (typeof value !== "string") continue;
        const done = scrubValue(value, rule, at) as Scrubbed<string>;
        if (done.replaced === 0 || typeof done.value !== "string") continue;
        updates.push({
          sessionId: row.session_id,
          column,
          value: done.value,
          replaced: done.replaced,
        });
      }
    }
    return updates;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/** What is due in the homes' recent-session metadata DBs for these ids. */
export async function jcodeMetadataDue(
  homes: readonly string[],
  ids: readonly string[],
  rule: ScrubRule,
  since?: number,
): Promise<JcodeMetadataDue[]> {
  if (ids.length === 0) return [];
  const due: JcodeMetadataDue[] = [];
  for (const home of homes) {
    const file = join(home, METADATA_DB);
    let facts: Awaited<ReturnType<typeof stat>>;
    try {
      facts = await stat(file);
    } catch {
      continue;
    }
    if (!facts.isFile()) continue;
    if (since !== undefined && facts.mtimeMs < since) continue;
    const updates = metadataUpdates(file, ids, rule, facts.mtimeMs);
    if (updates.length === 0) continue;
    due.push({
      file,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
      replaced: updates.reduce((sum, update) => sum + update.replaced, 0),
      updates,
      sessionIds: [...new Set(updates.map((update) => update.sessionId))],
    });
  }
  return due;
}

function applyMetadata(
  file: string,
  updates: readonly MetadataUpdate[],
  deleteIds?: readonly string[],
): boolean {
  const db = openMetadata(file, false);
  if (!db) return false;
  try {
    // The old title's bytes must not stay in freed pages or the WAL after an update.
    // i18n-exempt: SQLite pragma
    db.pragma("secure_delete = ON");
    const columns = new Set(titleColumns(db));
    const kept = updates.filter((update) => columns.has(update.column));
    const write = db.transaction(() => {
      const statements = new Map<string, Database.Statement>();
      for (const update of kept) {
        let statement = statements.get(update.column);
        if (!statement) {
          // i18n-exempt: SQLite metadata update
          statement = db.prepare(
            `UPDATE ${METADATA_TABLE} SET "${update.column}" = ? WHERE session_id = ?`,
          );
          statements.set(update.column, statement);
        }
        statement.run(update.value, update.sessionId);
      }
      if (deleteIds && deleteIds.length > 0) {
        const placeholders = deleteIds.map(() => "?").join(", ");
        // i18n-exempt: SQLite metadata delete
        db.prepare(`DELETE FROM ${METADATA_TABLE} WHERE session_id IN (${placeholders})`).run(
          ...deleteIds,
        );
      }
    });
    write();
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // A checkpoint another reader blocks is retried by the next pass or the daemon's close.
    }
    return kept.length > 0 || (deleteIds?.length ?? 0) > 0;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/** Replace due titles in a metadata database found due, checking it still matches the read. */
export function rewriteJcodeMetadata(due: JcodeMetadataDue, rule: ScrubRule): number {
  let facts: ReturnType<typeof statSync>;
  try {
    facts = statSync(due.file);
  } catch {
    return 0;
  }
  let updates = due.updates;
  if (!facts.isFile() || facts.size !== due.size || facts.mtimeMs !== due.mtimeMs) {
    updates = metadataUpdates(due.file, due.sessionIds, rule, facts.mtimeMs);
  }
  if (updates.length === 0) return 0;
  if (!applyMetadata(due.file, updates)) return 0;
  return updates.reduce((sum, update) => sum + update.replaced, 0);
}

/** Delete one session's native files and metadata row under every home. */
export async function deleteJcodeSessions(
  homes: readonly string[],
  ids: readonly string[],
  options?: { waitForIdleMs?: number; requireIdle?: boolean },
): Promise<{ files: number; rows: number; complete: boolean }> {
  const wanted = ids.filter((id) => SESSION_ID.test(id));
  if (wanted.length === 0) return { files: 0, rows: 0, complete: true };
  let files = 0;
  let rows = 0;
  let complete = true;
  for (const home of homes) {
    if (options?.waitForIdleMs && jcodeHomeInUse(home)) {
      const deadline = Date.now() + options.waitForIdleMs;
      while (jcodeHomeInUse(home) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (options?.requireIdle && jcodeHomeInUse(home)) {
      complete = false;
      continue;
    }
    for (const id of wanted) {
      for (const name of [`${id}.json`, `${id}.bak`]) {
        const file = join(home, "sessions", name);
        if (!existsSync(file)) continue;
        await rm(file, { force: true });
        files += 1;
      }
      await rm(join(home, "session-env", `${id}.env`), { force: true });
    }
    const metadata = join(home, METADATA_DB);
    if (!existsSync(metadata)) continue;
    let db: Database.Database | undefined;
    try {
      db = openMetadata(metadata, true);
      if (!db) {
        complete = false;
        continue;
      }
      // i18n-exempt: SQLite schema query
      const table = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(METADATA_TABLE);
      if (!table) continue;
      const placeholders = wanted.map(() => "?").join(", ");
      // i18n-exempt: SQLite metadata count
      const count = db
        .prepare(
          `SELECT COUNT(*) AS count FROM ${METADATA_TABLE} WHERE session_id IN (${placeholders})`,
        )
        .get(...wanted) as { count: number };
      db.close();
      db = undefined;
      if (count.count > 0) {
        if (applyMetadata(metadata, [], wanted)) rows += count.count;
        else complete = false;
      }
    } catch {
      // A locked or unreadable metadata database keeps its rows; a later pass or removal retries this home.
      complete = false;
    } finally {
      try {
        db?.close();
      } catch {
        // Already closed.
      }
    }
  }
  return { files, rows, complete };
}
