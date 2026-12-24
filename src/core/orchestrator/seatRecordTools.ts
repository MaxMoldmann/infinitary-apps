import { cutText } from "@shared/textCut";
import { Type } from "typebox";
import { boundTool } from "../session/tools";
import type { TaskRecord } from "../storage/taskRecordTypes";
import type { FirstmateTaskToolsHost } from "./firstmateTaskTools";

/**
 * The first mate's own progress and report writers: one line or one report
 * row on a named task's timeline, recorded as the first mate. They let the
 * seat keep both ends of a Jcode exchange on the task's own record under the
 * same tool names its instructions already use, without a card or feed line.
 */
export function seatRecordTools(host: FirstmateTaskToolsHost) {
  const tasks = host.options.tasks;
  const resolve = (ref: string): TaskRecord => {
    const task = tasks.resolve(ref);
    if (!task) {
      throw new Error(
        `Unknown task "${ref}". Use a task id or key from the context's crew, crew_status, or the tasks tool.`,
      );
    }
    return task;
  };
  const nameOf = (task: TaskRecord): string => task.key || task.id;

  const noteProgress = boundTool({
    name: "note_progress",
    label: "Note progress",
    description: "Put one line on a task's timeline.",
    parameters: Type.Object({
      task: Type.String({ description: "Task id or key" }),
      text: Type.String({ description: "One line, factual" }),
    }),
    run: (params) => {
      const task = resolve(params.task);
      const line = params.text.replace(/\s+/g, " ").trim();
      if (!line) throw new Error("text is required: one line of progress.");
      tasks.noteProgress(task.id, cutText(line, 500), "firstmate");
      host.noteDelivery({
        outcome: "action",
        kind: "record",
        tool: "note_progress",
        ref: task.id,
      });
      return { text: `Noted on ${nameOf(task)}'s timeline.` };
    },
  });

  const report = boundTool({
    name: "report",
    label: "Report",
    description: "Record a report row on a task's timeline.",
    parameters: Type.Object({
      task: Type.String({ description: "Task id or key" }),
      text: Type.String({ description: "Outcome first, then what you verified" }),
    }),
    run: (params) => {
      const task = resolve(params.task);
      const body = params.text.trim();
      if (!body) throw new Error("text is required: the report in plain prose.");
      tasks.turns.noteReportRow(task.id, { text: body, actor: "firstmate" });
      host.noteDelivery({
        outcome: "action",
        kind: "record",
        tool: "report",
        ref: task.id,
      });
      return { text: `Report recorded on ${nameOf(task)}'s timeline.` };
    },
  });

  return [noteProgress, report];
}
