import type { AppDatabase } from "./db";
import { prepared } from "./statements";
import { PRICED_RECORD } from "./usageDays";

/**
 * The ledger totals an ending task reports to its hand-off: each token
 * category summed over every row that reported it, null when none did, the
 * cost over priced rows only, null when none was priced, and the distinct
 * model names that produced those rows.
 */
export type TaskUsageTotals = {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
  cost: number | null;
  models: string[];
};

export const noTaskUsageTotals = (): TaskUsageTotals => ({
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  reasoning: null,
  cost: null,
  models: [],
});

/**
 * One task or several tasks' ledger rows summed (`infinitary-task-axi usage`),
 * from the ledger itself so reasoning is included; an absent count stays
 * null, never zero, as the record reports it.
 */
export function taskUsageTotals(db: AppDatabase, taskIds: readonly string[]): TaskUsageTotals {
  if (taskIds.length === 0) return noTaskUsageTotals();
  // i18n-exempt: SQL, never shown to a person
  const rows = prepared(
    db,
    `SELECT model,
       SUM(input) AS input, SUM(output) AS output,
       SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
       SUM(reasoning) AS reasoning,
       SUM(CASE WHEN ${PRICED_RECORD} THEN cost END) AS cost
     FROM usage_events WHERE task_id IN (SELECT value FROM json_each(?))
     GROUP BY model ORDER BY model`,
  ).all(JSON.stringify(taskIds)) as Array<{
    model: string | null;
    input: number | null;
    output: number | null;
    cacheRead: number | null;
    cacheWrite: number | null;
    reasoning: number | null;
    cost: number | null;
  }>;
  const totals = noTaskUsageTotals();
  const add = (held: number | null, next: number | null) =>
    next === null ? held : held === null ? next : held + next;
  for (const row of rows) {
    totals.input = add(totals.input, row.input);
    totals.output = add(totals.output, row.output);
    totals.cacheRead = add(totals.cacheRead, row.cacheRead);
    totals.cacheWrite = add(totals.cacheWrite, row.cacheWrite);
    totals.reasoning = add(totals.reasoning, row.reasoning);
    totals.cost = add(totals.cost, row.cost);
    if (row.model !== null) totals.models.push(row.model);
  }
  return totals;
}
