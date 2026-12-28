import type { TaskTime, TaskTimeLane } from "@shared/taskTime";
import type { AppDatabase } from "./db";
import { prepared } from "./statements";

/** What a finished task's kept totals carry for an ending task's usage read. */
export type KeptTaskTime = {
  from: number;
  to: number;
  lanes: { lane: TaskTimeLane; totalMs: number }[];
};

/**
 * Each finished task's time totals (docs/task-record.md, "A finished task's
 * time, kept"): one `task_time_totals` row per task and lane, written once
 * at the task's close from the same read its Timeline tab draws, and
 * published as `v_task_time_v1`. Written only through `TaskService`, whose
 * writer holds this store. A task closed before the table existed has no
 * row, and nothing fills one in for it.
 */
export class TaskTimeStore {
  private present: boolean | undefined;
  constructor(private readonly db: AppDatabase) {}

  /** A record opened at an older version has no totals table and keeps none. */
  exists(): boolean {
    this.present ??=
      this.db
        // i18n-exempt: SQL, never shown to a person
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_time_totals'")
        .get() !== undefined;
    return this.present;
  }

  /**
   * The task's totals at this close, in place of any an earlier close kept:
   * a task reopened and closed again keeps only its newest close's.
   */
  keep(taskId: string, time: TaskTime): void {
    if (!this.exists()) return;
    // i18n-exempt: SQL, never shown to a person
    prepared(this.db, "DELETE FROM task_time_totals WHERE task_id = ?").run(taskId);
    const insert = prepared(
      this.db,
      // i18n-exempt: SQL, never shown to a person
      `INSERT INTO task_time_totals (task_id, lane, total_ms, from_at, to_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const lane of time.lanes)
      insert.run(taskId, lane.lane, Math.round(lane.totalMs), time.from, time.to);
  }

  /**
   * The totals kept at the task's last close, or undefined when the task
   * closed before the table existed or has no kept row.
   */
  read(taskId: string): KeptTaskTime | undefined {
    if (!this.exists()) return undefined;
    const rows = prepared(
      this.db,
      // i18n-exempt: SQL, never shown to a person
      "SELECT lane, total_ms, from_at, to_at FROM task_time_totals WHERE task_id = ?",
    ).all(taskId) as { lane: TaskTimeLane; total_ms: number; from_at: number; to_at: number }[];
    if (rows.length === 0) return undefined;
    return {
      from: Math.min(...rows.map((row) => row.from_at)),
      to: Math.max(...rows.map((row) => row.to_at)),
      lanes: rows.map((row) => ({ lane: row.lane, totalMs: row.total_ms })),
    };
  }

  /** Every row of a task: its own purge. */
  deleteFor(taskId: string): void {
    if (!this.exists()) return;
    // i18n-exempt: SQL, never shown to a person
    prepared(this.db, "DELETE FROM task_time_totals WHERE task_id = ?").run(taskId);
  }

  deleteAll(): void {
    // i18n-exempt: SQL, never shown to a person
    if (this.exists()) this.db.prepare("DELETE FROM task_time_totals").run();
  }
}
