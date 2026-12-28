import { z } from "zod";

/**
 * The usage facts `infinitary-task-axi usage` reports for one task or a task
 * and the work it waited on (docs/axi-commands/task-usage.md): the
 * contract a software-factory hand-off reads to fill the task log's duration,
 * credits, tokens and models.
 */

/**
 * Token use by category, each the sum of the ledger rows that reported it.
 * A category no summed row reported is null, never zero.
 */
export const taskUsageTokensSchema = z.object({
  up: z.number().nullable(),
  cached: z.number().nullable(),
  written: z.number().nullable(),
  down: z.number().nullable(),
  reasoning: z.number().nullable(),
});
export type TaskUsageTokens = z.infer<typeof taskUsageTokensSchema>;

export const taskUsageReportSchema = z.object({
  /** The task keys summed, in the order read: the caller or the named task, then any blockers. */
  tasks: z.array(z.string()),
  /** The working lane's total, in seconds. */
  durationSeconds: z.number(),
  /** Created to closed, or to now while open, in seconds; for reference. */
  elapsedSeconds: z.number(),
  /** The summed estimate over priced ledger rows, null when none was priced. */
  costUsd: z.number().nullable(),
  tokens: taskUsageTokensSchema,
  /** Distinct model names from the summed ledger rows. */
  models: z.array(z.string()),
});
export type TaskUsageReport = z.infer<typeof taskUsageReportSchema>;

export const taskUsageInputSchema = z.object({
  /** A task key to read instead of the calling task. */
  task: z.string().optional(),
  /** Add the direct tasks the task waited on, so an ending task sums the work. */
  include_blockers: z.boolean().optional(),
});
export type TaskUsageInput = z.infer<typeof taskUsageInputSchema>;
