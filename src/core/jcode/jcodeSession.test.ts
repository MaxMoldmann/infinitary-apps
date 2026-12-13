import { join } from "node:path";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID, type SessionSpec } from "../session/session";
import { boundTool } from "../session/tools";
import {
  JCODE_BINARY_ENV,
  JCODE_SWITCH_ENV,
  type JcodeSdk,
  jcodeBinary,
  jcodeDevHome,
  jcodeEnabled,
} from "./jcodeInstance";
import { createJcodeSessionFactory, JCODE_CONTROL_PROFILE } from "./jcodeSession";
import {
  JCODE_CODING_TOOLS,
  type JcodeToolHooks,
  jcodeBuiltinTools,
  jcodeToolsOf,
} from "./jcodeTools";

const HOME = "/tmp/jcode-unit-home";
const MODEL = { provider: "infinitary-stub", id: "stub-1" };

function crewmateSpec(binding: SessionSpec["binding"] = { backend: "jcode" }): SessionSpec {
  const spec = crewmateSessionSpec(
    appPathsFor(join(HOME, "app")),
    { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: HOME, model: MODEL },
    binding,
  );
  return { ...spec, tools: [] };
}

function only<T>(tools: readonly T[]): T {
  const [one] = tools;
  if (!one) throw new Error("the tool mapping produced no tool");
  return one;
}

function factory(admitted: boolean) {
  return createJcodeSessionFactory({ home: HOME, enabled: () => admitted });
}

describe("the dev switch", () => {
  it("admits the backend on the one value for it, and on nothing else", () => {
    expect(jcodeEnabled({ [JCODE_SWITCH_ENV]: "1" })).toBe(true);
    expect(jcodeEnabled({ [JCODE_SWITCH_ENV]: "0" })).toBe(false);
    expect(jcodeEnabled({})).toBe(false);
  });

  it("refuses an open with the words that say what to set", async () => {
    await expect(factory(false).open(crewmateSpec())).rejects.toThrow(JCODE_SWITCH_ENV);
  });

  it("keeps a crewmate's dev instance under the app's own data", () => {
    expect(jcodeDevHome("/app/data")).toBe(join("/app/data", "dev", "jcode"));
  });
});

describe("the factory's refusals", () => {
  it("declares its backend, its control profile and the coding reach it serves", () => {
    const jcode = factory(true);
    expect(jcode.backend).toBe("jcode");
    expect(jcode.controlProfile).toEqual(JCODE_CONTROL_PROFILE);
    expect(jcode.controlProfile.steer).toBe("native");
  });

  it("refuses a conversation that is not its own, before it starts anything", async () => {
    await expect(
      factory(true).open(crewmateSpec({ backend: "claude", accountId: "acct_claude" })),
    ).rejects.toThrow("A Jcode session cannot serve a claude binding.");
  });

  it("refuses a session for another computer", async () => {
    const spec = crewmateSpec();
    await expect(factory(true).open({ ...spec, machine: "another-mac" })).rejects.toThrow(
      "A Jcode session cannot run on machine another-mac.",
    );
  });

  it("refuses the seat's rolling session and a question's one-shot, naming the step that builds them", async () => {
    const spec = crewmateSpec();
    await expect(factory(true).open({ ...spec, builtins: "none" })).rejects.toThrow(
      "the first mate's seat is a later step",
    );
    await expect(factory(true).open({ ...spec, shape: { turns: "one" } })).rejects.toThrow(
      "rolling session only",
    );
  });
});

describe("the built-in tools a session enables", () => {
  // INA-19: the contract's fenced case runs only where a bridge is built, so
  // this keeps the fence checked on every computer.
  it("serves the coding set, and none of it to a fenced session", () => {
    expect(jcodeBuiltinTools({})).toEqual([...JCODE_CODING_TOOLS]);
    expect(jcodeBuiltinTools({ fenced: true })).toEqual([]);
  });
});

describe("the app's tools, as Jcode custom tools", () => {
  const lookUp = boundTool({
    name: "look_up",
    label: "Look up",
    description: "Read a named thing.",
    parameters: Type.Object({ name: Type.String() }),
    run: async (params) => ({ text: `read ${params.name}` }),
  });

  it("keeps the name, the words and the schema the model reads on every backend, and caps the call at the measured deadline", () => {
    const tool = only(jcodeToolsOf([lookUp]));
    expect(tool.name).toBe("look_up");
    expect(tool.description).toBe("Read a named thing.");
    expect(tool.parameters).toEqual(lookUp.parameters);
    expect(tool.timeoutMs).toBe(60_000);
    expect(JCODE_CODING_TOOLS).toEqual(["read", "bash", "edit", "write"]);
  });

  it("answers the tool's own text, and its failure as the tool's error", async () => {
    const failing = boundTool({
      name: "fails",
      label: "Fails",
      description: "Fails on purpose.",
      parameters: Type.Object({}),
      run: () => {
        throw new Error("the command exited 1");
      },
    });
    const tools = jcodeToolsOf([lookUp, failing]);
    const ok = only(tools);
    const bad = only(tools.slice(1));
    await expect(ok.execute({ name: "kite" }, { callId: "c1" } as never)).resolves.toEqual({
      output: "read kite",
    });
    await expect(bad.execute({}, { callId: "c2" } as never)).resolves.toEqual({
      output: "",
      error: "the command exited 1",
    });
  });

  it("answers a stop's blocked words in place of a call it stands before, and runs nothing", async () => {
    let ran = 0;
    const held = boundTool({
      name: "slow",
      label: "Slow",
      description: "Never runs behind a stop.",
      parameters: Type.Object({}),
      run: () => {
        ran += 1;
        return { text: "ran" };
      },
    });
    const hooks: JcodeToolHooks = {
      beforeRun: (callId) => (callId === "c3" ? "A stop is under way." : undefined),
    };
    const tool = only(jcodeToolsOf([held], hooks));
    await expect(tool.execute({}, { callId: "c3" } as never)).resolves.toEqual({
      output: "",
      error: "A stop is under way.",
    });
    expect(ran).toBe(0);
    await expect(tool.execute({}, { callId: "c4" } as never)).resolves.toEqual({ output: "ran" });
    expect(ran).toBe(1);
  });
});

describe("the binary", () => {
  const sdk = { bundledJcodeBinary: () => "/sdk/bin/jcode" } as unknown as JcodeSdk;

  it("takes the checkout's own word when it names an absolute path, and the SDK's package otherwise", () => {
    expect(jcodeBinary(sdk, { [JCODE_BINARY_ENV]: "/opt/jcode/bin/jcode" })).toBe(
      "/opt/jcode/bin/jcode",
    );
    expect(jcodeBinary(sdk, { [JCODE_BINARY_ENV]: "bin/jcode" })).toBeUndefined();
    expect(jcodeBinary(sdk, {})).toBe("/sdk/bin/jcode");
  });
});
