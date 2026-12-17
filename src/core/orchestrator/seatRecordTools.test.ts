import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { seedTask } from "../tasks/seedTask";
import { TaskService } from "../tasks/taskService";
import type { DeliveryNote } from "./answerDelivery";
import type { FirstmateTaskToolsHost } from "./firstmateTaskTools";
import { seatRecordTools } from "./seatRecordTools";

describe("the first mate's task-record tools", () => {
  it("records a progress line and a report row on the named task's timeline as the first mate", async () => {
    const tasks = new TaskService({ db: freshDatabase(), strict: true });
    const task = seedTask(tasks, {
      id: "exchange-task",
      title: "Exchange over Jcode",
      status: "running",
    });
    const deliveries: DeliveryNote[] = [];
    const host = {
      options: { tasks },
      noteDelivery: (entry: DeliveryNote) => {
        deliveries.push(entry);
      },
    } as unknown as FirstmateTaskToolsHost;
    const tools = new Map(seatRecordTools(host).map((tool) => [tool.name, tool]));
    const noteProgress = tools.get("note_progress");
    const report = tools.get("report");
    if (!noteProgress || !report) throw new Error("the seat's record tools are not both served");

    await noteProgress.run({
      task: task.key || task.id,
      text: "Crewmate asked whether the exchange records both ends.",
    });
    await report.run({
      task: task.id,
      text: "Answered the crewmate and checked both task records.",
    });

    const timeline = tasks.timeline(task.id);
    expect(
      timeline.find(
        (event) =>
          event.kind === "progress" &&
          event.actor === "firstmate" &&
          event.text === "Crewmate asked whether the exchange records both ends.",
      ),
    ).toBeDefined();
    expect(timeline.findLast((event) => event.kind === "report")).toMatchObject({
      actor: "firstmate",
      text: "Answered the crewmate and checked both task records.",
      data: { summary: "Answered the crewmate and checked both task records." },
    });
    expect(tasks.get(task.id)?.outcome).toBeNull();
    expect(
      tasks.listFeedEvents(50).some((event) => event.taskId === task.id && event.kind === "report"),
    ).toBe(false);
    expect(deliveries).toEqual([
      { outcome: "action", kind: "record", tool: "note_progress", ref: task.id },
      { outcome: "action", kind: "record", tool: "report", ref: task.id },
    ]);
  });
});
