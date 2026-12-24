import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_DATA_KEPT } from "@shared/integrations";
import { fenced, fencedAnswer } from "@shared/outsideData";
import { outsideDataDeletedNote } from "@shared/savedOutsideData";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { OutsideReads } from "../integrations";
import { SavedOutsideData } from "../integrations/savedOutsideData";
import { appPathsFor, crewmateSessionsDir } from "../paths";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { deleteJcodeSessions, jcodeSessionFiles, jcodeSessionIdsFor } from "./jcodeStore";

const DAY = 24 * 60 * 60 * 1000;
const OLD = Date.parse("2026-08-01T12:00:00.000Z");
const NOW = OLD + 40 * DAY;
const NOTE = outsideDataDeletedNote(GOOGLE_DATA_KEPT.what);
const LABEL = "google-data";
const ALPHA = "session_alpha";
const BETA = "session_beta";
const SEAT = "session_seat";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function fenceAt(at: number, value = "0123456789abcdef") {
  return { label: LABEL, value, at };
}

function metadataDb(home: string, rows: { id: string; generated: string; custom: string }[]): void {
  const db = new Database(join(home, "session-metadata-v1.sqlite3"));
  db.pragma("journal_mode = WAL");
  db.exec(`CREATE TABLE recent_sessions (
    session_id TEXT PRIMARY KEY,
    working_dir TEXT,
    generated_title TEXT,
    custom_title TEXT,
    todo_title TEXT,
    updated_at_ms INTEGER,
    last_active_at_ms INTEGER,
    saved INTEGER,
    save_label TEXT
  )`);
  const insert = db.prepare(
    `INSERT INTO recent_sessions
      (session_id, working_dir, generated_title, custom_title, todo_title, updated_at_ms, last_active_at_ms, saved, save_label)
     VALUES (?, ?, ?, ?, NULL, ?, ?, 0, NULL)`,
  );
  for (const row of rows) {
    insert.run(row.id, "/work", row.generated, row.custom, NOW, NOW);
  }
  db.close();
}

function nativeSession(home: string, id: string, words: string): void {
  const dir = join(home, "sessions");
  mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({
    id,
    title: `Conversation ${id}`,
    messages: [{ role: "user", content: [{ type: "text", text: words }] }],
  });
  writeFileSync(join(dir, `${id}.json`), body);
  writeFileSync(join(dir, `${id}.bak`), body);
}

async function world(
  hooks: {
    releaseJcodeIdle?: (state: {
      busy: { value: boolean };
      held: { value: boolean };
    }) => Promise<void>;
  } = {},
) {
  const root = scratchDir("jcode-store-");
  const home = join(root, "jcode-home");
  const paths = appPathsFor(join(root, "userData"));
  const db = openInMemoryDatabase();
  cleanup.push(() => db.close());
  const tasks = new TaskService({ db, strict: true });
  seedTask(tasks, {
    id: "t1",
    title: "Read the invoice",
    status: "idle",
    worktreeDir: join(root, "worktrees", "t1"),
    sessionFile: `jcode:${ALPHA}`,
  });
  const sessions = crewmateSessionsDir(paths, "t1");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(paths.firstmateSessionsDir, { recursive: true });
  const reads = new OutsideReads(paths.integrationsDir);
  reads.note("t1", OLD, LABEL);
  const busy = { value: false };
  const held = { value: false };
  const releaseJcodeIdle = hooks.releaseJcodeIdle;
  const saved = new SavedOutsideData({
    paths,
    reads,
    task: (id) => tasks.get(id),
    tasks: () => tasks.list(),
    kept: () => [{ label: LABEL, ...GOOGLE_DATA_KEPT }],
    legacy: () => [],
    claudeConfigDirs: () => [],
    openTasks: () => [],
    firstmateClaudeSessions: () => [],
    jcodeHomes: () => [home],
    firstmateJcodeSessions: () => [`jcode:${SEAT}`],
    releaseJcodeIdle: releaseJcodeIdle ? () => releaseJcodeIdle({ busy, held }) : undefined,
    conversations: {
      busy: () => busy.value,
      release: async () => true,
      held: () => held.value,
    },
    placed: async () => "unchanged",
    runs: { rewrite: () => 0 },
    inbox: { rewrite: () => 0 },
    now: () => NOW,
    log: () => {},
  });
  return { root, home, paths, tasks, sessions, reads, saved, busy, held };
}

describe("Jcode's native session store in retention", () => {
  it("names native sessions from resume tokens and record files, never from other harnesses' ids", () => {
    const root = scratchDir("jcode-ids-");
    const dir = join(root, "sessions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${ALPHA}.jsonl`), "{}\n");
    writeFileSync(join(dir, "b0cd136b-1ae0-4fc3-b4e1-3c8a17807411.jsonl"), "{}\n");
    writeFileSync(join(dir, `${BETA}.served.jsonl`), "{}\n");
    const ids = jcodeSessionIdsFor(
      [`jcode:${ALPHA}`, "b0cd136b-1ae0-4fc3-b4e1-3c8a17807411", "/tmp/x.jsonl"],
      [dir],
    );
    expect(ids).toEqual([ALPHA]);
    const files = jcodeSessionFiles([join(root, "home")], [ALPHA]);
    expect(files).toEqual([]);
  });

  it("scrubs due words in the native session files, their .bak copies and the recent titles", async () => {
    const w = await world();
    const answer = fencedAnswer("SECRET_WORDS", fenceAt(OLD));
    nativeSession(w.home, ALPHA, answer);
    nativeSession(w.home, BETA, fencedAnswer("OTHER_SECRET", fenceAt(OLD, "fedcba9876543210")));
    writeFileSync(
      join(w.sessions, `${ALPHA}.jsonl`),
      `${JSON.stringify({ type: "message", text: answer })}\n`,
    );
    metadataDb(w.home, [
      {
        id: ALPHA,
        generated: fenced("SECRET_WORDS title", fenceAt(OLD)),
        custom: "Plain title",
      },
      {
        id: BETA,
        generated: fenced("OTHER_SECRET title", fenceAt(OLD, "fedcba9876543210")),
        custom: "Other title",
      },
    ]);

    // A turn still running leaves the store alone and asks for another pass.
    w.busy.value = true;
    await w.saved.sweep();
    expect(readFileSync(join(w.home, "sessions", `${ALPHA}.json`), "utf8")).toContain(
      "SECRET_WORDS",
    );
    w.busy.value = false;

    await w.saved.sweep();
    for (const name of [`${ALPHA}.json`, `${ALPHA}.bak`]) {
      const text = readFileSync(join(w.home, "sessions", name), "utf8");
      expect(text).not.toContain("SECRET_WORDS");
      expect(text).toContain(NOTE);
    }
    expect(readFileSync(join(w.sessions, `${ALPHA}.jsonl`), "utf8")).not.toContain("SECRET_WORDS");
    const metadata = new Database(join(w.home, "session-metadata-v1.sqlite3"), {
      readonly: true,
    });
    const row = (id: string) =>
      metadata
        .prepare("SELECT generated_title, custom_title FROM recent_sessions WHERE session_id = ?")
        .get(id) as { generated_title: string; custom_title: string };
    expect(row(ALPHA).generated_title).not.toContain("SECRET_WORDS");
    expect(row(ALPHA).generated_title).toContain(NOTE);
    expect(row(ALPHA).custom_title).toBe("Plain title");
    expect(row(BETA).generated_title).toContain("OTHER_SECRET");
    metadata.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = join(w.home, `session-metadata-v1.sqlite3${suffix}`);
      if (!existsSync(file)) continue;
      expect(readFileSync(file).toString("utf8")).not.toContain("SECRET_WORDS");
    }
  });

  it.each(["busy", "held"] as const)(
    "waits when a reader becomes %s while idle Jcode conversations are released",
    async (kind) => {
      let releaseOnce = true;
      const w = await world({
        releaseJcodeIdle: async (state) => {
          if (!releaseOnce) return;
          releaseOnce = false;
          state[kind].value = true;
        },
      });
      nativeSession(w.home, ALPHA, fencedAnswer("SECRET_WORDS", fenceAt(OLD)));
      const file = join(w.home, "sessions", `${ALPHA}.json`);

      await w.saved.sweep();
      expect(readFileSync(file, "utf8")).toContain("SECRET_WORDS");

      w[kind].value = false;
      await w.saved.sweep();
      expect(readFileSync(file, "utf8")).not.toContain("SECRET_WORDS");
      expect(readFileSync(file, "utf8")).toContain(NOTE);
    },
  );

  it("deletes the task's and seat's native sessions on purge, keeping other sessions", async () => {
    const w = await world();
    nativeSession(w.home, ALPHA, "alpha words");
    nativeSession(w.home, BETA, "beta words");
    nativeSession(w.home, SEAT, "seat words");
    writeFileSync(join(w.sessions, `${ALPHA}.jsonl`), "{}\n");
    writeFileSync(join(w.paths.firstmateSessionsDir, `${SEAT}.jsonl`), "{}\n");
    metadataDb(w.home, [
      { id: ALPHA, generated: "Alpha", custom: "Alpha" },
      { id: BETA, generated: "Beta", custom: "Beta" },
      { id: SEAT, generated: "Seat", custom: "Seat" },
    ]);

    const ids = w.saved.jcodeConversationIds();
    expect(ids.sort()).toEqual([ALPHA, SEAT]);
    await w.saved.purgeJcode(ids);

    expect(existsSync(join(w.home, "sessions", `${ALPHA}.json`))).toBe(false);
    expect(existsSync(join(w.home, "sessions", `${ALPHA}.bak`))).toBe(false);
    expect(existsSync(join(w.home, "sessions", `${SEAT}.json`))).toBe(false);
    expect(existsSync(join(w.home, "sessions", `${BETA}.json`))).toBe(true);
    const metadata = new Database(join(w.home, "session-metadata-v1.sqlite3"), {
      readonly: true,
    });
    const idsLeft = metadata
      .prepare("SELECT session_id FROM recent_sessions ORDER BY session_id")
      .all() as { session_id: string }[];
    expect(idsLeft.map((row) => row.session_id)).toEqual([BETA]);
    metadata.close();
  });

  it("counts a metadata database without recent_sessions as cleared on delete", async () => {
    const root = scratchDir("jcode-delete-schema-");
    const home = join(root, "jcode-home");
    nativeSession(home, ALPHA, "alpha words");
    const db = new Database(join(home, "session-metadata-v1.sqlite3"));
    db.exec("CREATE TABLE other (id TEXT PRIMARY KEY)");
    db.close();

    expect(await deleteJcodeSessions([home], [ALPHA])).toEqual({
      files: 2,
      rows: 0,
      complete: true,
    });
    expect(existsSync(join(home, "sessions", `${ALPHA}.json`))).toBe(false);
    expect(existsSync(join(home, "sessions", `${ALPHA}.bak`))).toBe(false);
  });
});
