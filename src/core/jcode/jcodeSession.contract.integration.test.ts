import { Type } from "typebox";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { jcodeContractWorld } from "../../../tests/helpers/jcodeContractWorld";
import { type StubApi, startJcodeStub } from "../../../tests/helpers/jcodeStub";
import { describeSessionContract } from "../../../tests/helpers/sessionContract";
import { crewmateResumeToken, crewmateSessionSpec } from "../orchestrator/crewSession";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID } from "../session/session";
import { boundTool } from "../session/tools";

/**
 * Jcode's harness for the session contract: the real daemon, in a private
 * instance of its own, on a stub OpenAI-compatible provider. The crewmate's
 * cases are the ones this step of the Jcode plan serves (the plan the
 * captain approved on the INA-7 card); the question's one-shot and the first
 * mate's seat are later steps and the factory refuses them.
 *
 * A case launches one daemon and stops it again, which is the measured work
 * the budget is sized to (`docs/test-cohorts.md`).
 */

vi.setConfig({ testTimeout: 90_000 });

let api: StubApi;

beforeAll(async () => {
  api = await startJcodeStub();
});

afterAll(async () => {
  await api.close();
});

describeSessionContract({
  name: "Jcode, real daemon, against a stub provider",
  backend: "jcode",
  roles: ["crewmate"],
  world: () => jcodeContractWorld(api),
});

/**
 * The crewmate's changed-instruction case sits in the seat's describe, which
 * `roles: ["crewmate"]` skips, and the plan this step serves names the rule:
 * a changed served instruction starts a new conversation, as Claude's does.
 */
describe("a changed served instruction on a crewmate's rolling session", () => {
  it("opens a new conversation and names the one it left", async () => {
    const world = await jcodeContractWorld(api);
    const spec = crewmateSessionSpec(
      appPathsFor(world.homeDir),
      { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: world.homeDir, model: world.model },
      world.binding,
    );
    const session = await world.factory.open(spec);
    world.answer({ text: "the first answer" });
    await session.prompt("the first question");
    const first = session.sessionId;
    expect(first).toBeTruthy();

    world.answer({ text: "the second answer" });
    session.serveInstructions({
      text: "an instruction changed after the first turn",
      sha: "changed",
    });
    await session.prompt("the second question");
    expect(session.sessionId).not.toBe(first);
    expect(session.takeRenewal()).toEqual({ from: first, changed: ["prompt", "instructions"] });

    await session.dispose();
    await session.closed();
    await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
  });
});

/**
 * The SDK keeps a conversation's tool policy and its callbacks on the
 * connection that registered them, so a resume has to register them again;
 * this case calls the app's tool after a resume, which is where registering
 * nothing leaves the call to a daemon that has no handler for it.
 */
describe("a crewmate conversation resumed on a new connection", () => {
  it("registers the app's tools again, so a call after the resume runs", async () => {
    const world = await jcodeContractWorld(api);
    let runs = 0;
    const tool = boundTool({
      name: "look_up",
      label: "Look up",
      description: "Look the contract answer up.",
      parameters: Type.Object({}),
      run: async () => {
        runs += 1;
        return { text: "The record says left." };
      },
    });
    const spec = (resumeToken?: string) => ({
      ...crewmateSessionSpec(
        appPathsFor(world.homeDir),
        {
          taskId: "INA-9",
          machineId: LOCAL_MACHINE_ID,
          cwd: world.homeDir,
          model: world.model,
          ...(resumeToken ? { resumeToken } : {}),
        },
        world.binding,
      ),
      tools: [tool],
    });

    const first = await world.factory.open(spec());
    world.answer({ tool: "look_up", answer: "left" });
    await first.prompt("Which way?");
    expect(runs).toBe(1);
    const token = crewmateResumeToken(first.resume());
    expect(token).toBeTruthy();
    first.dispose();
    await first.closed();

    const second = await world.factory.open(spec(token));
    expect(crewmateResumeToken(second.resume())).toBe(token);
    // The resumed conversation already holds the first call's result, so the
    // stub itself is told to ask again: what this measures is the handler
    // running that call on the connection the resume opened.
    api.answer({ tool: "look_up", answer: "left", repeat: true });
    await second.prompt("Which way?");
    expect(runs).toBe(2);

    second.dispose();
    await second.closed();
    await expect.poll(() => world.released(), { timeout: 20_000 }).toBe(true);
  });
});
