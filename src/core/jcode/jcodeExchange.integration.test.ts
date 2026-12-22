import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { jcodeContractWorld } from "../../../tests/helpers/jcodeContractWorld";
import { type StubApi, startJcodeStub } from "../../../tests/helpers/jcodeStub";
import { seatSpec } from "../../../tests/helpers/seatSession";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID } from "../session/session";

/**
 * A real Jcode exchange between the seat and a crewmate on the daemon one
 * account home runs: the daemon reports the
 * delivery as `wake_requested`, each end answers with the `swarm` tool, and
 * both records keep the words. A peer file-touch notice reaches the other
 * agent's model context and never the task record or a consent.
 */

vi.setConfig({ testTimeout: 120_000 });

let api: StubApi;

beforeAll(async () => {
  api = await startJcodeStub();
});

afterAll(async () => {
  await api.close();
});

function recordText(path: string | undefined): string {
  if (!path) throw new Error("no record path");
  return readFileSync(path, "utf8");
}

describe("a Jcode exchange between the seat and its crewmate", () => {
  it("delivers the message and answer and both records keep them", async () => {
    const world = await jcodeContractWorld(api);
    const seat = await world.factory.open(
      seatSpec({
        cwd: world.paths.firstmateHomeDir,
        sessionsDir: world.paths.firstmateSessionsDir,
        binding: world.binding,
        model: world.model,
        tools: [],
      }),
    );
    let crewmate: Awaited<ReturnType<typeof world.factory.open>> | undefined;
    try {
      crewmate = await world.factory.open(
        crewmateSessionSpec(
          appPathsFor(world.homeDir),
          {
            taskId: "INA-101",
            machineId: LOCAL_MACHINE_ID,
            cwd: world.homeDir,
            model: world.model,
          },
          world.binding,
        ),
      );
      const seatEvents: { type: string; notification?: string }[] = [];
      const crewEvents: { type: string; notification?: string }[] = [];
      seat.subscribe((event) => {
        if (event.type === "crewmate_announcement") {
          seatEvents.push({ type: event.type, notification: event.notification });
        }
      });
      crewmate.subscribe((event) => {
        if (event.type === "crewmate_announcement") {
          crewEvents.push({ type: event.type, notification: event.notification });
        }
      });

      const message = "review the diff please";
      world.answer({
        tool: "swarm",
        answer: "the seat sent its message",
        args: {
          action: "message",
          to_session: crewmate.sessionId,
          message,
          delivery: "wake",
        },
      });
      await seat.prompt("Message the crewmate that it should review the diff.");

      await expect.poll(() => crewEvents.length, { timeout: 20_000 }).toBeGreaterThan(0);
      const received = crewEvents[0]!;
      expect(received.notification).toContain(message);

      const reply = "I reviewed it, all good";
      world.answer({
        tool: "swarm",
        answer: "the crewmate sent its answer",
        args: {
          action: "message",
          to_session: seat.sessionId,
          message: reply,
          delivery: "wake",
        },
      });
      await crewmate.prompt(
        `[Jcode message] ${received.notification}\n\nRecord this message and answer the sender.`,
      );

      await expect.poll(() => seatEvents.length, { timeout: 20_000 }).toBeGreaterThan(0);
      expect(seatEvents[0]!.notification).toContain(reply);

      world.answer({ text: "the seat recorded the answer" });
      await seat.prompt(
        `[Jcode message] ${seatEvents[0]!.notification}\n\nRecord this message and answer the crewmate.`,
      );

      const seatRecord = recordText(await seat.recordPath({ refresh: true }));
      const crewRecord = recordText(await crewmate.recordPath({ refresh: true }));
      expect(seatRecord).toContain(message);
      expect(seatRecord).toContain(reply);
      expect(crewRecord).toContain(message);
      expect(crewRecord).toContain(reply);

      // One daemon serves both sessions: the seat's `swarm` message reached
      // the crewmate's session on the same account home.
      expect(seat.sessionId).not.toBe(crewmate.sessionId);
    } finally {
      seat.dispose();
      crewmate?.dispose();
      await seat.closed();
      await crewmate?.closed();
      await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
    }
  });

  it("keeps each shared-daemon session's bash on its own task shell", async () => {
    const world = await jcodeContractWorld(api);
    const spec = (taskId: string, author: string) =>
      crewmateSessionSpec(
        appPathsFor(world.homeDir),
        {
          taskId,
          machineId: LOCAL_MACHINE_ID,
          cwd: world.homeDir,
          model: world.model,
          shell: { env: { GIT_AUTHOR_NAME: author }, path: [] },
        },
        world.binding,
      );
    const a = await world.factory.open(spec("INA-104", "Crew A"));
    let b: Awaited<ReturnType<typeof world.factory.open>> | undefined;
    try {
      b = await world.factory.open(spec("INA-105", "Crew B"));
      const run = async (
        session: Awaited<ReturnType<typeof world.factory.open>>,
        file: string,
        author: string,
      ) => {
        const out = join(world.homeDir, file);
        world.answer({
          tool: "bash",
          answer: "ran",
          args: {
            command: `printf '%s' "$GIT_AUTHOR_NAME" > ${JSON.stringify(out)}`,
            intent: "write the session shell's author",
          },
        });
        await session.prompt("Write your shell's author to the file.");
        await expect
          .poll(() => existsSync(out) && readFileSync(out, "utf8"), { timeout: 20_000 })
          .toBe(author);
      };
      await run(a, "a-shell.txt", "Crew A");
      await run(b, "b-shell.txt", "Crew B");
    } finally {
      a.dispose();
      b?.dispose();
      await a.closed();
      await b?.closed();
      await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
    }
  });

  it("shows a peer file-touch notice to the affected agent's model, not as a fact", async () => {
    const world = await jcodeContractWorld(api);
    const crewSpec = (taskId: string) =>
      crewmateSessionSpec(
        appPathsFor(world.homeDir),
        {
          taskId,
          machineId: LOCAL_MACHINE_ID,
          cwd: world.homeDir,
          model: world.model,
        },
        world.binding,
      );
    const a = await world.factory.open(crewSpec("INA-102"));
    let b: Awaited<ReturnType<typeof world.factory.open>> | undefined;
    try {
      b = await world.factory.open(crewSpec("INA-103"));
      const announcements: string[] = [];
      a.subscribe((event) => {
        if (event.type === "crewmate_announcement") announcements.push(event.notification);
      });
      writeFileSync(join(world.homeDir, "a.txt"), "original\n");

      world.answer({
        tool: "edit",
        answer: "a edited",
        args: {
          file_path: "a.txt",
          intent: "change a for the test",
          old_string: "original",
          new_string: "changed by a",
        },
      });
      await a.prompt("Edit a.txt.");
      expect(readFileSync(join(world.homeDir, "a.txt"), "utf8")).toContain("changed by a");

      world.answer({
        tool: "edit",
        answer: "b edited",
        args: {
          file_path: "a.txt",
          intent: "change a again",
          old_string: "changed by a",
          new_string: "changed by b",
        },
      });
      await b.prompt("Edit a.txt again.");
      expect(readFileSync(join(world.homeDir, "a.txt"), "utf8")).toContain("changed by b");

      const beforeA = api.requests.length;
      world.answer({ text: "a read the notice" });
      await a.prompt("Take your next turn after the peer edit.");
      // The notice is the daemon's own account of a peer's change; it reaches
      // the other agent's model context as a soft interrupt, never the host.
      const aRequests = api.requests.slice(beforeA);
      const notice = aRequests.find(
        (request) => request.raw.includes("edited a.txt") && request.raw.includes("change a again"),
      );
      expect(
        notice,
        `a's next turn should carry the peer notice in its model context (${aRequests.length} requests)`,
      ).toBeTruthy();
      expect(notice?.raw).toContain("edited a.txt");
      expect(notice?.raw).toContain("change a again");
      // The diff itself stays out of the notice.
      expect(notice?.raw).not.toContain("changed by b");

      // The notice never became a host wake or entered the app record: it is
      // the daemon's context to one agent, not a typed announcement or fact.
      expect(announcements).toEqual([]);
      const recordA = recordText(await a.recordPath({ refresh: true }));
      expect(recordA).toContain("a edited");
      expect(recordA).not.toContain("edited a.txt");
      expect(recordA).not.toContain("change a again");
      expect(recordA).not.toContain("changed by b");
    } finally {
      a.dispose();
      b?.dispose();
      await a.closed();
      await b?.closed();
      await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
    }
  });
});
