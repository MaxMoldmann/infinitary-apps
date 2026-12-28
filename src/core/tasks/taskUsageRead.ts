import type { TaskTimeLane } from "@shared/taskTime";
import type { TaskUsageReport } from "@shared/taskUsage";
import type { TaskRecord } from "../storage/taskRecords";
import type { TaskUsageTotals } from "../storage/windowUsage";

/** What this read needs of a task's time: the whole's ends and each lane's total. */
export type TaskTimeTotals = {
  from: number;
  to: number;
  lanes: readonly { lane: TaskTimeLane; totalMs: number }[];
};

/**
 * What `infinitary-task-axi usage` reads for one task or an ending task and
 * the work it waited on: the record's time reader and the usage ledger's
 * totals, summed so the hand-off and the task record agree.
 */
export type TaskUsageRead = {
  /** Resolves a task key or id, or nothing for a key the record does not hold. */
  resolve: (ref: string) => TaskRecord | undefined;
  /** The calling task, read when no `task` was named. */
  caller: TaskRecord;
  /** One named task to read instead of the caller. */
  task?: string;
  /** Add the direct tasks the task waited on. */
  includeBlockers?: boolean;
  blockersOf: (record: TaskRecord) => readonly TaskRecord[];
  timeOf: (record: TaskRecord) => TaskTimeTotals;
  /** Kept totals for a closed task; absent when its close kept none. */
  keptTimeOf?: (record: TaskRecord) => TaskTimeTotals | undefined;
  usageOf: (taskIds: readonly string[]) => TaskUsageTotals;
};

const seconds = (ms: number): number => ms / 1000;

export function readTaskUsage(read: TaskUsageRead): TaskUsageReport {
  let main: TaskRecord;
  if (read.task !== undefined) {
    const found = read.resolve(read.task);
    if (!found) throw new Error(`No task with key ${read.task}.`);
    main = found;
  } else {
    main = read.caller;
  }
  const records: TaskRecord[] = [main];
  if (read.includeBlockers === true) {
    const seen = new Set([main.id]);
    for (const blocker of read.blockersOf(main)) {
      if (seen.has(blocker.id)) continue;
      seen.add(blocker.id);
      records.push(blocker);
    }
  }
  let workingMs = 0;
  let elapsedMs = 0;
  for (const record of records) {
    const kept = record.closedAt !== null ? read.keptTimeOf?.(record) : undefined;
    const time = kept ?? read.timeOf(record);
    const working = time.lanes.find((lane) => lane.lane === "working");
    workingMs += working?.totalMs ?? 0;
    elapsedMs += Math.max(0, time.to - time.from);
  }
  const totals = read.usageOf(records.map((record) => record.id));
  return {
    tasks: records.map((record) => record.key),
    durationSeconds: seconds(workingMs),
    elapsedSeconds: seconds(elapsedMs),
    costUsd: totals.cost,
    tokens: {
      up: totals.input,
      cached: totals.cacheRead,
      written: totals.cacheWrite,
      down: totals.output,
      reasoning: totals.reasoning,
    },
    models: [...new Set(totals.models)],
  };
}
