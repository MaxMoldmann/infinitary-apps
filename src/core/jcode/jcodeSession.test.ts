import { EventEmitter } from "node:events";
import { mkdirSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiEvent, JcodeClient } from "@1jehuang/jcode-sdk";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID, type SessionEvent, type SessionSpec } from "../session/session";
import { boundTool } from "../session/tools";
import {
  JCODE_BINARY_ENV,
  JCODE_SWITCH_ENV,
  type JcodeInstance,
  type JcodeSdk,
  jcodeBinary,
  jcodeDevHome,
  jcodeEnabled,
} from "./jcodeInstance";
import { createJcodeSessionFactory, JCODE_CONTROL_PROFILE } from "./jcodeSession";
import { JCODE_CODING_TOOLS, type JcodeToolHooks, jcodeToolsOf } from "./jcodeTools";

/** The fake instance the session opens in the connection-loss case. */
const fakeInstance = vi.hoisted(() => ({
  current: undefined as JcodeInstance | undefined,
  lastHome: undefined as string | undefined,
}));

vi.mock("./jcodeInstance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./jcodeInstance")>();
  return {
    ...actual,
    acquireJcodeInstance: async (options: { home: string }) => {
      fakeInstance.lastHome = options.home;
      if (!fakeInstance.current) throw new Error("no fake instance is set");
      return fakeInstance.current;
    },
    releaseJcodeInstance: async () => {},
  };
});

/**
 * A session's connection to the daemon, faked down to the calls the session
 * makes: one session, an event stream that ends on "close", and a prompt that
 * is accepted and left running until its turn ends.
 */
type FakeTools = { enabled?: string[]; custom?: { name: string }[] };

class FakeJcodeClient extends EventEmitter {
  sent = 0;
  readonly created: { tools?: FakeTools }[] = [];

  private readonly stream: { closed: boolean; queue: ApiEvent[]; wake: (() => void)[] } = {
    closed: false,
    queue: [],
    wake: [],
  };

  push(event: ApiEvent): void {
    this.stream.queue.push(event);
    for (const wake of this.stream.wake.splice(0)) wake();
  }

  async createSession(options?: { tools?: FakeTools }): Promise<{ session_id: string }> {
    this.created.push(options ?? {});
    return { session_id: "jcode-fake-1" };
  }

  async attachSession(): Promise<undefined> {
    return undefined;
  }

  async configureTools(): Promise<void> {}

  async getRuntimeInfo() {
    return {
      server: "jcode-fake",
      protocolVersion: 1,
      capabilities: [],
      healthy: true as const,
      sessionId: "jcode-fake-1",
      provider: MODEL.provider,
      model: MODEL.id,
      providers: [],
      routes: [],
    };
  }

  async setModel(): Promise<void> {}

  async setReasoningEffort(): Promise<void> {}

  async getHistory(): Promise<[]> {
    return [];
  }

  async sendMessage(): Promise<void> {
    this.sent += 1;
  }

  async cancel(): Promise<void> {}

  async close(): Promise<void> {}

  events(): AsyncIterator<ApiEvent> {
    this.once("close", () => {
      this.stream.closed = true;
      for (const wake of this.stream.wake.splice(0)) wake();
    });
    const next = (): Promise<IteratorResult<ApiEvent>> => {
      const queued = this.stream.queue.shift();
      if (queued) return Promise.resolve({ value: queued, done: false });
      if (this.stream.closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise((resolve) => {
        this.stream.wake.push(() => {
          const item = this.stream.queue.shift();
          resolve(item ? { value: item, done: false } : { value: undefined, done: true });
        });
      });
    };
    return {
      next,
      return: () => Promise.resolve({ value: undefined, done: true }),
    };
  }
}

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

describe("a bound Jcode account home", () => {
  it("opens under a per-task home linked to the account store and refuses when it has none", async () => {
    const dir = scratchDir("jcode-unit-account-home-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const accountHome = join(dir, "account-home");
      const config = join(accountHome, "config.toml");
      const credential = join(accountHome, "config", "jcode", "openrouter.env");
      mkdirSync(join(accountHome, "config", "jcode"), { recursive: true, mode: 0o700 });
      writeFileSync(config, "[tools]\nauto_background_timeout_ms = 0\n");
      writeFileSync(credential, "OPENROUTER_API_KEY=sk-or-test\n", { mode: 0o600 });
      const accountFactory = createJcodeSessionFactory({
        home: HOME,
        enabled: () => true,
        accountHome: (accountId) => (accountId === "acct_jcode" ? accountHome : undefined),
      });
      const spec = crewmateSpec({ backend: "jcode", accountId: "acct_jcode" });
      const session = await accountFactory.open(spec);
      const firstHome = fakeInstance.lastHome;
      expect(firstHome).toBe(join(accountHome, "tasks", encodeURIComponent(spec.owner)));
      expect(firstHome).not.toBe(accountHome);
      expect(readlinkSync(join(firstHome ?? "", "config.toml"))).toBe(config);
      expect(readlinkSync(join(firstHome ?? "", "config", "jcode", "openrouter.env"))).toBe(
        credential,
      );
      expect(statSync(firstHome ?? "").mode & 0o777).toBe(0o700);
      session.dispose();
      await session.closed();

      const other = await accountFactory.open({ ...spec, owner: "INA-10" });
      const secondHome = fakeInstance.lastHome;
      expect(secondHome).toBe(join(accountHome, "tasks", encodeURIComponent("INA-10")));
      expect(secondHome).not.toBe(firstHome);
      expect(readlinkSync(join(secondHome ?? "", "config", "jcode", "openrouter.env"))).toBe(
        credential,
      );
      other.dispose();
      await other.closed();

      const missing = createJcodeSessionFactory({ home: HOME, enabled: () => true });
      await expect(
        missing.open(crewmateSpec({ backend: "jcode", accountId: "acct_missing" })),
      ).rejects.toThrow(/no isolated home/);
    } finally {
      fakeInstance.current = undefined;
      fakeInstance.lastHome = undefined;
    }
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

describe("a fenced crewmate on Jcode", () => {
  it("opens with none of Jcode's coding tools and keeps the app's own tools", async () => {
    const dir = scratchDir("jcode-unit-fenced-");
    const client = new FakeJcodeClient();
    fakeInstance.current = {
      client: client as unknown as JcodeClient,
      home: dir,
    };
    const lookUp = boundTool({
      name: "look_up",
      label: "Look up",
      description: "Read a named thing.",
      parameters: Type.Object({}),
      run: async () => ({ text: "read" }),
    });
    const spec = (fenced: boolean) => ({
      ...crewmateSessionSpec(
        appPathsFor(join(dir, "app")),
        { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: dir, model: MODEL },
        { backend: "jcode" },
      ),
      ...(fenced ? { fenced: true as const } : {}),
      tools: [lookUp],
    });
    try {
      const fenced = await factory(true).open(spec(true));
      expect(client.created[0]?.tools?.enabled).toEqual([]);
      expect(client.created[0]?.tools?.custom?.map((tool) => tool.name)).toEqual(["look_up"]);
      fenced.dispose();
      await fenced.closed();

      client.created.length = 0;
      const open = await factory(true).open(spec(false));
      expect(client.created[0]?.tools?.enabled).toEqual(JCODE_CODING_TOOLS);
      open.dispose();
      await open.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

describe("a daemon connection that closes under a turn", () => {
  it("ends the running turn as failed, so the prompt settles", async () => {
    const dir = scratchDir("jcode-unit-close-");
    const client = new FakeJcodeClient();
    fakeInstance.current = {
      client: client as unknown as JcodeClient,
      home: dir,
    };
    try {
      const spec = {
        ...crewmateSessionSpec(
          appPathsFor(join(dir, "app")),
          { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: dir, model: MODEL },
          { backend: "jcode" },
        ),
        tools: [],
      };
      const session = await factory(true).open(spec);
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      client.emit("close", new Error("socket hang up"));
      await prompting;
      expect(
        events.some(
          (event) => event.type === "turn_failed" && event.error.includes("socket hang up"),
        ),
      ).toBe(true);
      expect(events.some((event) => event.type === "turn_closed")).toBe(true);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

describe("a turn's token usage", () => {
  it("adds each token_usage event into the turn's burn once and reports it on turn_end", async () => {
    const dir = scratchDir("jcode-unit-usage-");
    const client = new FakeJcodeClient();
    fakeInstance.current = {
      client: client as unknown as JcodeClient,
      home: dir,
    };
    try {
      const spec = {
        ...crewmateSessionSpec(
          appPathsFor(join(dir, "app")),
          { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: dir, model: MODEL },
          { backend: "jcode" },
        ),
        tools: [],
      };
      const session = await factory(true).open(spec);
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      client.push({ ev: "token_usage", input: 12, output: 3 } as ApiEvent);
      client.push({ ev: "token_usage", input: 5, output: 7 } as ApiEvent);
      client.push({ ev: "turn_done" } as ApiEvent);
      await prompting;
      const ended = events.find((event) => event.type === "turn_end");
      expect(ended).toMatchObject({ type: "turn_end", usage: { input: 17, output: 10 } });
      expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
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

describe("a stop while a prompt is still opening", () => {
  it("clears the stop when the opening fails so the next prompt can start", async () => {
    const dir = scratchDir("jcode-unit-open-fail-");
    const client = new FakeJcodeClient();
    const createSession = client.createSession.bind(client);
    let failNext = false;
    let openingAt: (() => void) | undefined;
    client.createSession = async (options) => {
      if (failNext) {
        failNext = false;
        await new Promise<void>((resolve) => {
          openingAt = resolve;
        });
        throw new Error("session open failed");
      }
      return createSession(options);
    };
    fakeInstance.current = {
      client: client as unknown as JcodeClient,
      home: dir,
    };
    const spec = {
      ...crewmateSessionSpec(
        appPathsFor(join(dir, "app")),
        { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: dir, model: MODEL },
        { backend: "jcode" },
      ),
      tools: [],
    };
    try {
      const session = await factory(true).open(spec);
      session.serveInstructions({ text: "fresh instructions", sha: "fresh" });
      failNext = true;
      const opening = session.prompt("hello");
      await expect.poll(() => openingAt).toBeDefined();
      expect(session.stopSafely).toBeDefined();
      expect(await session.stopSafely?.()).toBe("stopped");
      openingAt?.();
      await expect(opening).rejects.toThrow(/session open failed/);

      const next = session.prompt("again");
      await expect.poll(() => client.sent).toBe(1);
      client.push({ ev: "turn_done" } as ApiEvent);
      await next;
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});
