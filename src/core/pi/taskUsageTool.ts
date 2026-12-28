import type { TaskUsageReport } from "@shared/taskUsage";
import { type Static, Type } from "typebox";
import { callWithSignal, crewmateTool } from "../session/tools";
import { writeOutText } from "../sql/agentSqlAnswers";

/**
 * `usage`: report a task's working time, estimated cost, token totals and
 * model names for the software-factory hand-off, with its waited-on work
 * included when asked. It is served only as the command
 * `infinitary-task-axi usage`, as every bridged tool is, and its answer is
 * printed as written (plain prose or JSON, never TOON).
 */

export const USAGE_TOOL_NAME = "usage";

// i18n-exempt: served to agents in English
const DESCRIPTION = () =>
  [
    "Report a task's working time, estimated cost, token totals and model names.",
    "Use it before finishing work that records usage for the software-factory hand-off.",
    "Pass include_blockers on an ending task that waited on work tasks, so their usage is summed too.",
  ].join(" ");

const PARAMETERS = Type.Object({
  task: Type.Optional(
    Type.String({
      // i18n-exempt: served to agents in English
      description: "A task key to read instead of the calling task.",
    }),
  ),
  include_blockers: Type.Optional(
    Type.Boolean({
      // i18n-exempt: served to agents in English
      description: "Add the direct tasks the task waited on, so an ending task sums the work.",
    }),
  ),
  json: Type.Optional(
    Type.Boolean({
      // i18n-exempt: served to agents in English
      description: "Print the usage contract as JSON instead of a short summary.",
    }),
  ),
  out: Type.Optional(
    Type.String({
      // i18n-exempt: served to agents in English
      description:
        "Write the JSON usage report to this file inside your working copy or temporary folder.",
    }),
  ),
});

type Params = Static<typeof PARAMETERS>;

function duration(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const rest = whole % 60;
  // i18n-exempt: served to agents in English
  if (hours > 0) return `${hours}h ${minutes}m ${rest}s`;
  // i18n-exempt: served to agents in English
  if (minutes > 0) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

function summary(report: TaskUsageReport): string {
  // i18n-exempt: served to agents in English
  const cost = report.costUsd === null ? "cost unpriced" : `$${report.costUsd} estimated`;
  const tokens = report.tokens;
  const count = (value: number | null) => (value === null ? "none" : String(value));
  const models = report.models.length > 0 ? report.models.join(", ") : "none";
  // i18n-exempt: served to agents in English
  return [
    `${report.tasks.join(", ")}: ${duration(report.durationSeconds)} working, ${duration(report.elapsedSeconds)} elapsed, ${cost}`,
    `tokens: up ${count(tokens.up)}, cached ${count(tokens.cached)}, written ${count(tokens.written)}, down ${count(tokens.down)}, reasoning ${count(tokens.reasoning)}`,
    `models: ${models}`,
  ].join("\n");
}

function jsonOf(report: TaskUsageReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export const TASK_USAGE_TOOL = crewmateTool({
  name: USAGE_TOOL_NAME,
  // i18n-exempt: a tool label served to agents
  label: "Task usage",
  description: DESCRIPTION(),
  parameters: PARAMETERS,
  bind: ({ onTaskUsage, cwd, tempDir }) =>
    onTaskUsage &&
    (async (params: Params, signal) => {
      const report = await callWithSignal(
        onTaskUsage,
        [
          {
            ...(params.task !== undefined ? { task: params.task } : {}),
            ...(params.include_blockers === true ? { include_blockers: true } : {}),
          },
        ],
        signal,
      );
      if (params.out !== undefined) {
        if (!cwd) {
          throw new Error(
            "--out needs a working copy or a temporary folder, and this task has neither.",
          );
        }
        const path = await writeOutText(jsonOf(report), params.out, {
          cwd,
          roots: [cwd, ...(tempDir ? [tempDir] : [])],
        });
        // i18n-exempt: served to agents in English
        return { text: `Wrote ${path}.\n` };
      }
      return { text: `${params.json === true ? jsonOf(report) : `${summary(report)}\n`}` };
    }),
});
