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

  it("keeps the first mate's report row on the timeline without reading it as the crewmate's report", async () => {
    let clock = 1_000;
    const tasks = new TaskService({ db: freshDatabase(), strict: true, now: () => clock });
    const task = seedTask(tasks, {
      id: "exchange-readers",
      title: "Exchange readers",
      status: "running",
    });
    const host = {
      options: { tasks },
      noteDelivery: () => {},
    } as unknown as FirstmateTaskToolsHost;
    const report = seatRecordTools(host).find((tool) => tool.name === "report");
    if (!report) throw new Error("the seat's report tool is not served");

    clock = 1_100;
    tasks.turns.recordReport(task.id, {
      text: "Crewmate answered and waits on the captain's review.",
      declared: {
        workWait: {
          observation: "The captain has not read the answer yet.",
          cheapestWay: "Ask the captain to read it.",
        },
        needsFirstmate: "Relay the answer to the captain.",
        result: { answer: 42 },
      },
    });
    const crewReport = tasks.timeline(task.id).find((event) => event.kind === "report");
    if (!crewReport) throw new Error("the crewmate's report was not recorded");
    clock = 1_200;
    await report.run({ task: task.id, text: "Seat answered the crewmate on the exchange." });

    const reportsOnTimeline = tasks.timeline(task.id).filter((event) => event.kind === "report");
    expect(reportsOnTimeline.map((event) => event.actor)).toEqual(["crewmate", "firstmate"]);
    expect(tasks.get(task.id)?.outcome).toBe(
      "Crewmate answered and waits on the captain's review.",
    );
    expect(tasks.reportEntries(task.id).map((entry) => entry.actor)).toEqual(["crewmate"]);
    expect(tasks.lastReportEntries(task.id).at(-1)).toMatchObject({
      actor: "crewmate",
      declared: { needsFirstmate: "Relay the answer to the captain." },
    });
    expect(tasks.lastReportAt(task.id)).toBe(crewReport.at);
    expect(tasks.turns.newestReportWait(task.id)).toMatchObject({
      at: crewReport.at,
      workWait: { observation: "The captain has not read the answer yet." },
    });
    expect(tasks.latestResult(task.id)).toEqual({ at: crewReport.at, value: { answer: 42 } });
    expect(tasks.turns.firstTurnEndAtSince(task.id, 1_150)).toBeUndefined();
    expect(tasks.turns.firstTurnEndAtSince(task.id, 1_050)).toBe(crewReport.at);
  });
});
