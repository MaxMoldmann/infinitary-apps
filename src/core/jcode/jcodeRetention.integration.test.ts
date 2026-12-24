import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GOOGLE_DATA_KEPT } from "@shared/integrations";
import { fencedAnswer } from "@shared/outsideData";
import { outsideDataDeletedNote } from "@shared/savedOutsideData";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jcodeContractWorld } from "../../../tests/helpers/jcodeContractWorld";
import { type StubApi, startJcodeStub } from "../../../tests/helpers/jcodeStub";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { OutsideReads } from "../integrations";
import { SavedOutsideData } from "../integrations/savedOutsideData";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { appPathsFor, crewmateSessionsDir } from "../paths";
import { LOCAL_MACHINE_ID, type ModelSession } from "../session/session";
import { openInMemoryDatabase } from "../storage/db";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";

vi.setConfig({ testTimeout: 120_000 });

const DAY = 24 * 60 * 60 * 1000;
const OLD = Date.parse("2026-08-01T12:00:00.000Z");
const NOW = OLD + 40 * DAY;
const NOTE = outsideDataDeletedNote(GOOGLE_DATA_KEPT.what);

const apis: StubApi[] = [];
const sessions: ModelSession[] = [];
const dbs: { close(): void }[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.dispose();
    await session.closed();
  }
  for (const db of dbs.splice(0)) db.close();
  for (const api of apis.splice(0)) await api.close();
});

describe("Jcode's native session store waits for its daemon during the outside-data sweep", () => {
  it("leaves a running daemon's native session alone, then scrubs it once the daemon is idle", async () => {
    const api = await startJcodeStub();
    apis.push(api);
    const world = await jcodeContractWorld(api);
    const home = world.jcodeHome;
    if (!home) throw new Error("Jcode's world names no native home");
    const root = scratchDir("jcode-retention-data-");
    const paths = appPathsFor(join(root, "userData"));
    const spec = (taskId: string) =>
      crewmateSessionSpec(
        paths,
        {
          taskId,
          machineId: LOCAL_MACHINE_ID,
          cwd: world.homeDir,
          model: world.model,
        },
        world.binding,
      );
    world.answer({ text: "Ready." });
    const first = await world.factory.open(spec("task-1"));
    sessions.push(first);
    await first.prompt("Say hello.");
    const id = first.sessionId;
    const native = join(home, "sessions", `${id}.json`);
    await expect.poll(() => existsSync(native), { timeout: 20_000 }).toBe(true);
    first.dispose();
    await first.closed();
    await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);

    const fence = { label: "google-data", value: "0123456789abcdef", at: OLD };
    const due = fencedAnswer("SECRET_WORDS", fence);
    const original = JSON.parse(readFileSync(native, "utf8")) as Record<string, unknown>;
    original.messages = [{ role: "user", content: [{ type: "text", text: due }] }];
    writeFileSync(native, JSON.stringify(original));

    const db = openInMemoryDatabase();
    dbs.push(db);
    const tasks = new TaskService({ db, strict: true });
    seedTask(tasks, {
      id: "task-1",
      title: "Read mail",
      status: "idle",
      worktreeDir: world.homeDir,
      sessionFile: `jcode:${id}`,
    });
    const recordDir = crewmateSessionsDir(paths, "task-1");
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(join(recordDir, `${id}.jsonl`), "{}\n");
    const reads = new OutsideReads(paths.integrationsDir);
    reads.note("task-1", OLD, "google-data");
    const saved = new SavedOutsideData({
      paths,
      reads,
      task: (taskId) => tasks.get(taskId),
      tasks: () => tasks.list(),
      kept: () => [{ label: "google-data", ...GOOGLE_DATA_KEPT }],
      legacy: () => [],
      claudeConfigDirs: () => [],
      openTasks: () => [],
      firstmateClaudeSessions: () => [],
      jcodeHomes: () => [home],
      firstmateJcodeSessions: () => [],
      conversations: { busy: () => false, release: async () => true, held: () => false },
      placed: async () => "unchanged",
      runs: { rewrite: () => 0 },
      inbox: { rewrite: () => 0 },
      now: () => NOW,
      log: () => {},
    });

    world.answer({ text: "Holding the daemon." });
    const second = await world.factory.open(spec("task-2"));
    sessions.push(second);
    await saved.sweep();
    expect(readFileSync(native, "utf8")).toContain("SECRET_WORDS");

    second.dispose();
    await second.closed();
    await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
    await saved.sweep();
    const scrubbed = readFileSync(native, "utf8");
    expect(scrubbed).not.toContain("SECRET_WORDS");
    expect(scrubbed).toContain(NOTE);
  });

  it("lets idle Jcode conversations go before waiting on their shared home", async () => {
    const api = await startJcodeStub();
    apis.push(api);
    const world = await jcodeContractWorld(api);
    const home = world.jcodeHome;
    if (!home) throw new Error("Jcode's world names no native home");
    const root = scratchDir("jcode-retention-release-");
    const paths = appPathsFor(join(root, "userData"));
    const spec = (taskId: string) =>
      crewmateSessionSpec(
        paths,
        {
          taskId,
          machineId: LOCAL_MACHINE_ID,
          cwd: world.homeDir,
          model: world.model,
        },
        world.binding,
      );
    world.answer({ text: "Ready." });
    const first = await world.factory.open(spec("task-1"));
    sessions.push(first);
    await first.prompt("Say hello.");
    const id = first.sessionId;
    const native = join(home, "sessions", `${id}.json`);
    await expect.poll(() => existsSync(native), { timeout: 20_000 }).toBe(true);
    first.dispose();
    await first.closed();
    await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);

    const fence = { label: "google-data", value: "0123456789abcdef", at: OLD };
    const due = fencedAnswer("SECRET_WORDS", fence);
    const original = JSON.parse(readFileSync(native, "utf8")) as Record<string, unknown>;
    original.messages = [{ role: "user", content: [{ type: "text", text: due }] }];
    writeFileSync(native, JSON.stringify(original));

    const db = openInMemoryDatabase();
    dbs.push(db);
    const tasks = new TaskService({ db, strict: true });
    seedTask(tasks, {
      id: "task-1",
      title: "Read mail",
      status: "idle",
      worktreeDir: world.homeDir,
      sessionFile: `jcode:${id}`,
    });
    const recordDir = crewmateSessionsDir(paths, "task-1");
    mkdirSync(recordDir, { recursive: true });
    writeFileSync(join(recordDir, `${id}.jsonl`), "{}\n");
    const reads = new OutsideReads(paths.integrationsDir);
    reads.note("task-1", OLD, "google-data");

    world.answer({ text: "Holding the daemon." });
    const second = await world.factory.open(spec("task-2"));
    sessions.push(second);
    let releases = 0;
    const saved = new SavedOutsideData({
      paths,
      reads,
      task: (taskId) => tasks.get(taskId),
      tasks: () => tasks.list(),
      kept: () => [{ label: "google-data", ...GOOGLE_DATA_KEPT }],
      legacy: () => [],
      claudeConfigDirs: () => [],
      openTasks: () => [],
      firstmateClaudeSessions: () => [],
      jcodeHomes: () => [home],
      firstmateJcodeSessions: () => [],
      releaseJcodeIdle: async () => {
        releases += 1;
        second.dispose();
        await second.closed();
      },
      conversations: { busy: () => false, release: async () => true, held: () => false },
      placed: async () => "unchanged",
      runs: { rewrite: () => 0 },
      inbox: { rewrite: () => 0 },
      now: () => NOW,
      log: () => {},
    });

    await saved.sweep();
    expect(releases).toBe(1);
    const scrubbed = readFileSync(native, "utf8");
    expect(scrubbed).not.toContain("SECRET_WORDS");
    expect(scrubbed).toContain(NOTE);
  });
});
