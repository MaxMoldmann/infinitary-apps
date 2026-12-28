import type { AppDatabase } from "./db";
import { indexedByBuilt } from "./indexReadiness";
import { firstRunsOf } from "./runTasks";
import { prepared } from "./statements";
import { everyTask } from "./taskInvariants";
import { FIRSTMATE_USAGE_TASK_ID, PRICED_RECORD } from "./usageDays";

/**
 * A review window's token use (docs/axi-commands.md, "Reading a review
 * window"), read from the ledger rows dated inside it. A week of a long
 * record is a hundred thousand rows over thousands of tasks, so the record
 * process answers it whole and only a page's rows and the totals cross to
 * the main thread (docs/usage.md).
 */

/**
 * A task and model's ledger rows inside a window, summed: counts the
 * session left out add nothing, and `cost` sums only priced rows, null when
 * none was.
 */
export type WindowUsageRow = {
  taskId: string;
  provider: string | null;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number | null;
  records: number;
};

/** Token use as the ledger sums it: counts left out add nothing, cost only priced rows. */
export type WindowTokens = {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  /** Estimated US dollars over the priced rows; null when none was priced. */
  cost: number | null;
  /** Ledger rows summed. */
  records: number;
};

export type WindowModelTokens = WindowTokens & { provider: string | null; model: string | null };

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

/** Every ledger row dated inside the window, summed each way a review reads it. */
export type WindowTotals = {
  tokens: WindowTokens;
  by_project: (WindowTokens & { project: string })[];
  by_rule: (WindowTokens & { rule: string; name?: string })[];
  by_model: WindowModelTokens[];
  /** The first mate's own turns. */
  first_mate: WindowTokens;
  /** Rows under no task of the record, such as a question asked about none. */
  other?: WindowTokens;
};

/** The window, both ends inclusive, and the tasks whose rows a page shows; `totals` asks the window's too. */
export type WindowUsageInput = {
  since: number;
  until: number;
  taskIds: readonly string[];
  totals?: boolean;
};

export type WindowUsage = { rows: WindowUsageRow[]; totals?: WindowTotals };

export function windowUsage(db: AppDatabase, input: WindowUsageInput): WindowUsage {
  if (!input.totals) return { rows: ledgerRows(db, input, input.taskIds) };
  const ledger = ledgerRows(db, input);
  const shown = new Set(input.taskIds);
  return {
    rows: ledger.filter((row) => shown.has(row.taskId)),
    totals: windowTotals(db, ledger),
  };
}

/** The ledger's own rows, not the daily totals, since a window starts and ends at any moment of a day. */
function ledgerRows(
  db: AppDatabase,
  window: { since: number; until: number },
  taskIds?: readonly string[],
): WindowUsageRow[] {
  if (taskIds?.length === 0) return [];
  // i18n-exempt: SQL, never shown to a person
  const sql = `SELECT task_id AS taskId, provider, model,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
      COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite,
      SUM(CASE WHEN ${PRICED_RECORD} THEN cost END) AS cost, COUNT(*) AS records
    FROM usage_events WHERE at >= ? AND at <= ?
      ${taskIds ? "AND task_id IN (SELECT value FROM json_each(?))" : ""}
    GROUP BY task_id, provider, model ORDER BY task_id, provider, model`;
  return prepared(db, sql).all(
    window.since,
    window.until,
    ...(taskIds ? [JSON.stringify(taskIds)] : []),
  ) as WindowUsageRow[];
}

export const noTokens = (): WindowTokens => ({
  input: 0,
  output: 0,
  cache_read: 0,
  cache_write: 0,
  cost: null,
  records: 0,
});

export function addTokens(into: WindowTokens, row: WindowUsageRow): void {
  into.input += row.input;
  into.output += row.output;
  into.cache_read += row.cacheRead;
  into.cache_write += row.cacheWrite;
  if (row.cost !== null) into.cost = (into.cost ?? 0) + row.cost;
  into.records += row.records;
}

/** The busiest first, by every token it read and wrote. */
export function heaviest<T extends WindowTokens>(rows: Iterable<T>): T[] {
  const size = (row: WindowTokens) => row.input + row.output + row.cache_read + row.cache_write;
  return [...rows].sort((a, b) => size(b) - size(a));
}

/**
 * Each row once in the total, once by model, and once by its task's
 * project, the first mate's own turns or other; a task's rule adds it once
 * more by rule.
 */
function windowTotals(db: AppDatabase, rows: readonly WindowUsageRow[]): WindowTotals {
  const tokens = noTokens();
  const firstMate = noTokens();
  const other = noTokens();
  const projects = new Map<string, WindowTokens & { project: string }>();
  const rules = new Map<string, WindowTokens & { rule: string; name?: string }>();
  const models = new Map<string, WindowModelTokens>();
  const ids = [...new Set(rows.map((row) => row.taskId))];
  const projectOf = projectsOf(db, ids);
  const runOf = firstRunsOf(db, ids);
  for (const row of rows) {
    addTokens(tokens, row);
    const modelKey = JSON.stringify([row.provider, row.model]);
    const model = models.get(modelKey) ?? {
      provider: row.provider,
      model: row.model,
      ...noTokens(),
    };
    addTokens(model, row);
    models.set(modelKey, model);
    if (row.taskId === FIRSTMATE_USAGE_TASK_ID) {
      addTokens(firstMate, row);
      continue;
    }
    const project = projectOf.get(row.taskId);
    if (project === undefined) {
      addTokens(other, row);
      continue;
    }
    const byProject = projects.get(project) ?? { project, ...noTokens() };
    addTokens(byProject, row);
    projects.set(project, byProject);
    const run = runOf.get(row.taskId);
    if (run) {
      const byRule = rules.get(run.ruleId) ?? {
        rule: run.ruleId,
        ...(run.name ? { name: run.name } : {}),
        ...noTokens(),
      };
      addTokens(byRule, row);
      rules.set(run.ruleId, byRule);
    }
  }
  return {
    tokens,
    by_project: heaviest(projects.values()),
    by_rule: heaviest(rules.values()),
    by_model: heaviest(models.values()),
    first_mate: firstMate,
    ...(other.records > 0 ? { other } : {}),
  };
}

/** Each task's project key, its id where the project is gone, without composing a record; a task the record no longer holds has none. */
function projectsOf(db: AppDatabase, ids: readonly string[]): Map<string, string> {
  const rows = prepared(
    db,
    // i18n-exempt: SQL, never shown to a person
    `SELECT t.id, COALESCE(p.key, t.project_id, '') AS project
     FROM tasks t ${indexedByBuilt(db, "tasks_lineage")} LEFT JOIN projects p ON p.id = t.project_id
     WHERE ${everyTask("t.")} AND t.id IN (SELECT value FROM json_each(?))`,
  ).all(JSON.stringify(ids)) as { id: string; project: string }[];
  return new Map(rows.map((row) => [row.id, row.project]));
}
