import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { TASK_USAGE_TOOL } from "../pi/taskUsageTool";
import { bindTool } from "../session/tools";
import { openInMemoryDatabase } from "../storage/db";
import type { TaskRecord } from "../storage/taskRecords";
import { UsageStore } from "../storage/usageStore";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import { TIME_EVENT_KINDS, taskTimeFrom } from "../tasks/taskTimeRead";
import { readTaskUsage } from "../tasks/taskUsageRead";
import { seedProject } from "../workspace/seedProject";
import { answerAppToolOp } from "./appToolCalls";
import { type AppToolConnection, appToolAxi, type BridgeToolSpec } from "./appToolCommands";
import { runTaskAxiCli } from "./cli";

const TASK_AXI = "infinitary-task-axi";

type Fixture = {
  db: ReturnType<typeof openInMemoryDatabase>;
  tasks: TaskService;
  usage: UsageStore;
  clock: { now: number };
};

function setup(): Fixture {
  const db = openInMemoryDatabase();
  seedProject(db, {
    id: "repo",
    key: "AICF",
    name: "AI coding flow",
    path: "/repos/repo",
    delivery: "direct-pr",
    addedAt: 0,
  });
  const clock = { now: 0 };
  const tasks = new TaskService({ db, strict: true, now: () => clock.now });
  const usage = new UsageStore(db);
  return { db, tasks, usage, clock };
}

/** The real task time read: the record's own events and the crew turns given. */
function timeReader(
  fixture: Fixture,
  turns: Record<string, readonly { from: number; to: number | null }[]>,
) {
  return (record: TaskRecord) =>
    taskTimeFrom({
      record,
      events: fixture.tasks
        .timeline(record.id)
        .filter((event) => TIME_EVENT_KINDS.includes(event.kind)),
      children: fixture.tasks.graph.children(record.id),
      startHolds: () => ({ work: [], parts: [] }),
      observations: [],
      turns: turns[record.id] ?? [],
      runs: [],
      runningTurnFrom: null,
      now: fixture.clock.now,
    });
}

function delegateFor(
  fixture: Fixture,
  callerId: string,
  turns: Record<string, readonly { from: number; to: number | null }[]>,
  cwd?: string,
) {
  const timeOf = timeReader(fixture, turns);
  const bound = bindTool(TASK_USAGE_TOOL, {
    taskId: callerId,
    ...(cwd ? { cwd } : {}),
    onTaskUsage: (input) => {
      const caller = fixture.tasks.get(callerId);
      if (!caller) throw new Error(`No task with key ${callerId}.`);
      return readTaskUsage({
        resolve: (ref) => fixture.tasks.resolve(ref),
        caller,
        ...(input.task !== undefined ? { task: input.task } : {}),
        ...(input.include_blockers === true ? { includeBlockers: true } : {}),
        blockersOf: (record) => fixture.tasks.graph.blockers(record.id),
        timeOf,
        usageOf: (ids) => fixture.usage.taskUsageTotals(ids),
      });
    },
  });
  return bound;
}

async function runUsage(
  fixture: Fixture,
  callerId: string,
  turns: Record<string, readonly { from: number; to: number | null }[]>,
  argv: string[],
  cwd = "",
  json = false,
) {
  const bound = delegateFor(fixture, callerId, turns, cwd);
  const spec: BridgeToolSpec = {
    name: bound.name,
    description: bound.description,
    parameters: bound.parameters as unknown as BridgeToolSpec["parameters"],
  };
  const connect = async (): Promise<AppToolConnection> => ({
    call: async (_verb, op, input) => {
      const answer = await answerAppToolOp({ appTools: [bound] }, TASK_AXI, op, input);
      return { kind: "answer", answer };
    },
  });
  const saved = process.exitCode;
  process.exitCode = 0;
  let stdout = "";
  try {
    await runTaskAxiCli(appToolAxi(TASK_AXI, [spec], "9.9.9-test", connect, cwd), argv, {
      write: (chunk) => {
        stdout += chunk;
      },
    });
    return { stdout, exitCode: Number(process.exitCode ?? 0) };
  } finally {
    process.exitCode = saved;
  }
}

describe("infinitary-task-axi usage", () => {
  it("reports priced usage, working time, tokens and models as JSON", async () => {
    const fixture = setup();
    fixture.clock.now = 0;
    const task = seedTask(fixture.tasks, {
      id: "work",
      title: "Work",
      status: "idle",
      createdAt: 0,
    });
    fixture.usage.record({
      taskId: task.id,
      model: { provider: "anthropic-claude", id: "claude-sonnet-5-5" },
      usage: {
        input: 48,
        output: 12847,
        cacheRead: 2400079,
        cacheWrite: 73336,
        reasoning: 12,
        cost: 0.5,
        costSource: "listed-prices",
      },
      at: 500_000,
    });
    fixture.usage.record({
      taskId: task.id,
      model: { provider: "openai", id: "gpt-5.5" },
      usage: { input: 2, output: 3, cost: 0.1619179, costSource: "listed-prices" },
      at: 600_000,
    });
    fixture.clock.now = 993_214;
    fixture.tasks.close(task.id, { status: "done", reason: "finished", actor: "host" });
    const res = await runUsage(fixture, task.id, { [task.id]: [{ from: 0, to: 954_643 }] }, [
      "usage",
      "--json",
    ]);
    expect(res.exitCode, res.stdout).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report).toEqual({
      tasks: [task.key],
      durationSeconds: 954.643,
      elapsedSeconds: 993.214,
      costUsd: expect.closeTo(0.6619179, 10),
      tokens: {
        up: 50,
        cached: 2400079,
        written: 73336,
        down: 12850,
        reasoning: 12,
      },
      models: ["claude-sonnet-5-5", "gpt-5.5"],
    });
  });

  it("sums the work an ending task waited on with --include-blockers, and reads one task with --task", async () => {
    const fixture = setup();
    fixture.clock.now = 0;
    const work = seedTask(fixture.tasks, {
      id: "work",
      title: "Work",
      status: "idle",
      createdAt: 0,
    });
    fixture.usage.record({
      taskId: work.id,
      model: { provider: "anthropic-claude", id: "claude-sonnet-5-5" },
      usage: { input: 10, output: 20, cost: 0.25, costSource: "listed-prices" },
      at: 100,
    });
    fixture.clock.now = 500_000;
    fixture.tasks.close(work.id, { status: "done", reason: "finished", actor: "host" });
    const ending = seedTask(fixture.tasks, {
      id: "ending",
      title: "Ending",
      status: "idle",
      createdAt: 500_000,
      blockedBy: [work.id],
    });
    fixture.usage.record({
      taskId: ending.id,
      model: { provider: "anthropic-claude", id: "claude-sonnet-5-5" },
      usage: { input: 5, output: 6, cost: 0.05, costSource: "listed-prices" },
      at: 600_000,
    });
    fixture.clock.now = 800_000;
    fixture.tasks.close(ending.id, { status: "done", reason: "finished", actor: "host" });
    const turns = {
      [work.id]: [{ from: 0, to: 100_000 }],
      [ending.id]: [{ from: 500_000, to: 550_000 }],
    };
    const combined = await runUsage(fixture, ending.id, turns, [
      "usage",
      "--include-blockers",
      "--json",
    ]);
    expect(combined.exitCode, combined.stdout).toBe(0);
    const combinedReport = JSON.parse(combined.stdout);
    expect(combinedReport).toMatchObject({
      tasks: [ending.key, work.key],
      durationSeconds: 150,
      elapsedSeconds: 800,
      tokens: { up: 15, cached: null, written: null, down: 26, reasoning: null },
    });
    expect(combinedReport.costUsd).toBeCloseTo(0.3, 10);
    const named = await runUsage(fixture, ending.id, turns, [
      "usage",
      "--task",
      work.key,
      "--json",
    ]);
    expect(named.exitCode, named.stdout).toBe(0);
    const namedReport = JSON.parse(named.stdout);
    expect(namedReport).toMatchObject({
      tasks: [work.key],
      durationSeconds: 100,
      tokens: { up: 10, down: 20 },
    });
    expect(namedReport.costUsd).toBeCloseTo(0.25, 10);
  });

  it("keeps cost and unreported token categories null for unpriced rows, and still reports duration", async () => {
    const fixture = setup();
    const task = seedTask(fixture.tasks, {
      id: "unpriced",
      title: "Unpriced",
      status: "idle",
      createdAt: 0,
    });
    fixture.usage.record({
      taskId: task.id,
      model: { provider: "unknown", id: "unknown-model" },
      usage: { input: 7 },
      at: 1000,
    });
    fixture.clock.now = 90_000;
    const res = await runUsage(fixture, task.id, { [task.id]: [{ from: 0, to: 90_000 }] }, [
      "usage",
      "--json",
    ]);
    expect(res.exitCode, res.stdout).toBe(0);
    const report = JSON.parse(res.stdout);
    expect(report.costUsd).toBeNull();
    expect(report.durationSeconds).toBe(90);
    expect(report.tokens).toEqual({
      up: 7,
      cached: null,
      written: null,
      down: null,
      reasoning: null,
    });
  });

  it("writes UTF-8 JSON with --out and names an unknown task key", async () => {
    const fixture = setup();
    const task = seedTask(fixture.tasks, {
      id: "out",
      title: "Out",
      status: "idle",
      createdAt: 0,
    });
    fixture.usage.record({
      taskId: task.id,
      model: { provider: "anthropic-claude", id: "claude-sonnet-5-5" },
      usage: { input: 1, output: 2, cost: 0.01, costSource: "listed-prices" },
      at: 10,
    });
    fixture.clock.now = 10_000;
    const dir = scratchDir("infinitary-usage-out-");
    const res = await runUsage(
      fixture,
      task.id,
      { [task.id]: [{ from: 0, to: 10_000 }] },
      ["usage", "--json", "--out", "usage.json"],
      dir,
    );
    expect(res.exitCode, res.stdout).toBe(0);
    const written = readFileSync(join(dir, "usage.json"), "utf8");
    const parsed = JSON.parse(written);
    expect(parsed).toMatchObject({
      tasks: [task.key],
      durationSeconds: 10,
      costUsd: 0.01,
      tokens: { up: 1, down: 2 },
      models: ["claude-sonnet-5-5"],
    });
    const unknown = await runUsage(fixture, task.id, { [task.id]: [{ from: 0, to: 10_000 }] }, [
      "usage",
      "--task",
      "NOPE-404",
      "--json",
    ]);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stdout).toContain("NOPE-404");
  });
});
