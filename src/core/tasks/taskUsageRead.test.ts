import { taskTimeOf } from "@shared/taskTime";
import { describe, expect, it } from "vitest";
import { openInMemoryDatabase } from "../storage/db";
import type { TaskRecord } from "../storage/taskRecords";
import { UsageStore } from "../storage/usageStore";
import { seedTask } from "./seedTask";
import { TaskService } from "./taskService";
import { readTaskUsage } from "./taskUsageRead";

describe("readTaskUsage", () => {
  function fixture() {
    const db = openInMemoryDatabase();
    const tasks = new TaskService({ db, strict: true, now: () => 1_000_000 });
    const usage = new UsageStore(db);
    const record = seedTask(tasks, {
      id: "task",
      title: "Task",
      status: "idle",
      createdAt: 0,
    });
    return { tasks, usage, record };
  }

  const timeOf = (record: TaskRecord) =>
    taskTimeOf({
      from: record.createdAt,
      to: record.closedAt ?? 1_000_000,
      open: record.closedAt === null,
      records: [{ record: "crew-turn", from: record.createdAt, to: record.createdAt + 954_643 }],
    });

  it("uses a closed task's kept totals instead of reading its sessions live", () => {
    const db = openInMemoryDatabase();
    let now = 0;
    const tasks = new TaskService({ db, strict: true, now: () => now });
    const usage = new UsageStore(db);
    const kept = taskTimeOf({
      from: 0,
      to: 100_000,
      open: false,
      records: [{ record: "crew-turn", from: 0, to: 80_000 }],
    });
    tasks.keepTimeAtClose(() => kept);
    const record = seedTask(tasks, {
      id: "kept",
      title: "Kept",
      status: "idle",
      createdAt: 0,
    });
    now = 100_000;
    tasks.close(record.id, { status: "done", reason: "finished", actor: "host" });
    const closed = tasks.get(record.id);
    if (!closed) throw new Error("closed task missing");
    const report = readTaskUsage({
      resolve: (ref) => tasks.resolve(ref),
      caller: closed,
      blockersOf: (r) => tasks.graph.blockers(r.id),
      timeOf: () => {
        throw new Error("live read must not run for a closed task with kept totals");
      },
      keptTimeOf: (r) => tasks.keptTime(r.id),
      usageOf: (ids) => usage.taskUsageTotals(ids),
    });
    expect(report.durationSeconds).toBe(80);
    expect(report.elapsedSeconds).toBe(100);
  });

  it("sums priced cost and reported token categories, leaving unreported ones null", () => {
    const { tasks, usage, record } = fixture();
    usage.record({
      taskId: record.id,
      model: { provider: "anthropic-claude", id: "claude-sonnet-5-5" },
      usage: {
        input: 48,
        output: 12847,
        cacheRead: 2400079,
        cacheWrite: 73336,
        reasoning: 5,
        cost: 0.6619179,
        costSource: "listed-prices",
      },
      at: 1000,
    });
    const report = readTaskUsage({
      resolve: (ref) => tasks.resolve(ref),
      caller: record,
      blockersOf: (r) => tasks.graph.blockers(r.id),
      timeOf,
      usageOf: (ids) => usage.taskUsageTotals(ids),
    });
    expect(report).toEqual({
      tasks: [record.key],
      durationSeconds: 954.643,
      elapsedSeconds: 1000,
      costUsd: 0.6619179,
      tokens: {
        up: 48,
        cached: 2400079,
        written: 73336,
        down: 12847,
        reasoning: 5,
      },
      models: ["claude-sonnet-5-5"],
    });
  });

  it("keeps costUsd null for only unpriced rows and still reports the duration", () => {
    const { tasks, usage, record } = fixture();
    usage.record({
      taskId: record.id,
      model: { provider: "unknown", id: "unknown-model" },
      usage: { input: 7 },
      at: 1000,
    });
    const report = readTaskUsage({
      resolve: (ref) => tasks.resolve(ref),
      caller: record,
      blockersOf: (r) => tasks.graph.blockers(r.id),
      timeOf,
      usageOf: (ids) => usage.taskUsageTotals(ids),
    });
    expect(report.costUsd).toBeNull();
    expect(report.durationSeconds).toBe(954.643);
    expect(report.tokens).toEqual({
      up: 7,
      cached: null,
      written: null,
      down: null,
      reasoning: null,
    });
  });

  it("throws with the unknown key when a named task is not in the record", () => {
    const { tasks, usage, record } = fixture();
    expect(() =>
      readTaskUsage({
        resolve: (ref) => tasks.resolve(ref),
        caller: record,
        task: "NOPE-404",
        blockersOf: (r) => tasks.graph.blockers(r.id),
        timeOf,
        usageOf: (ids) => usage.taskUsageTotals(ids),
      }),
    ).toThrow("NOPE-404");
  });
});
