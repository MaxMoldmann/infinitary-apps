import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ApiEvent,
  type JcodeClient,
  JcodeClient as SdkJcodeClient,
} from "@1jehuang/jcode-sdk";
import { placedEventSchema } from "@shared/work";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { seatSpec } from "../../../tests/helpers/seatSession";
import { crewmateSessionSpec } from "../orchestrator/crewSession";
import { FIRSTMATE_MAX_OUTPUT_TOKENS } from "../orchestrator/seat";
import { appPathsFor } from "../paths";
import { LOCAL_MACHINE_ID, type SessionEvent, type SessionSpec } from "../session/session";
import { boundTool } from "../session/tools";
import {
  JCODE_BINARY_ENV,
  JCODE_SWITCH_ENV,
  type JcodeInstance,
  jcodeBinary,
  jcodeDevHome,
  jcodeEnabled,
  jcodeSwarmId,
  prepareJcodeHome,
  writeJcodeSessionEnv,
} from "./jcodeInstance";
import { createJcodeSessionFactory, JCODE_CONTROL_PROFILE, jcodeShellExit } from "./jcodeSession";
import {
  JCODE_CODING_TOOLS,
  JCODE_EXCHANGE_TOOLS,
  JCODE_WINDOWS_CODING_TOOLS,
  type JcodeToolHooks,
  jcodeToolsOf,
} from "./jcodeTools";

/** The fake instance the session opens in the connection-loss case. */
const fakeInstance = vi.hoisted(() => ({
  current: undefined as JcodeInstance | undefined,
  lastHome: undefined as string | undefined,
  lastEnv: undefined as Record<string, string | undefined> | undefined,
}));

vi.mock("./jcodeInstance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./jcodeInstance")>();
  return {
    ...actual,
    acquireJcodeInstance: async (options: {
      home: string;
      env?: Record<string, string | undefined>;
    }) => {
      fakeInstance.lastHome = options.home;
      fakeInstance.lastEnv = options.env;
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
type FakeCustomTool = {
  name: string;
  execute(input: unknown, context: { callId: string }): Promise<{ output: string; error?: string }>;
};
type FakeTools = { enabled?: string[]; custom?: FakeCustomTool[] };

/**
 * The daemon's side of the wire for the SDK's own client: every request is
 * acknowledged with `ok`, and the frames the client writes are kept, so a test
 * can see the `tool_result` the SDK sends.
 */
/** The SDK keeps its tool callbacks private; the fake reaches them to play the daemon's side. */
type CallbacksOf = {
  abort(sessionId: string): void;
  dispatch(sessionId: string, callId: string, name: string, input: unknown): void;
};
function callbacksOf(client: SdkJcodeClient): CallbacksOf {
  return (client as unknown as { toolCallbacks: CallbacksOf }).toolCallbacks;
}

class AckingTransport {
  readonly written: { id: number; req?: string; call_id?: string }[] = [];
  private listener: ((chunk: string) => void) | undefined;

  onData(listener: (chunk: string) => void): void {
    this.listener = listener;
  }

  onClose(): void {}

  write(chunk: string): void {
    for (const line of chunk.split("\n")) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as { id: number; req?: string; call_id?: string };
      this.written.push(frame);
      queueMicrotask(() =>
        this.listener?.(`${JSON.stringify({ reply_to: frame.id, ev: "ok" })}\n`),
      );
    }
  }

  close(): void {}
}

class FakeJcodeClient extends EventEmitter {
  sent = 0;
  readonly created: { systemPrompt?: string; tools?: FakeTools }[] = [];
  /** The SDK's own client, which dispatches the app's tool callbacks and aborts them on cancel. */
  readonly transport = new AckingTransport();
  readonly sdk = Object.assign(
    Reflect.construct(SdkJcodeClient, [
      this.transport,
      0,
      undefined,
      "jcode-fake",
    ]) as SdkJcodeClient,
    { capabilities: ["session_tools"] },
  );
  private nextId = 0;

  private readonly stream: { closed: boolean; queue: ApiEvent[]; wake: (() => void)[] } = {
    closed: false,
    queue: [],
    wake: [],
  };

  push(event: ApiEvent): void {
    this.stream.queue.push(event);
    for (const wake of this.stream.wake.splice(0)) wake();
  }

  async createSession(options?: {
    systemPrompt?: string;
    tools?: FakeTools;
  }): Promise<{ session_id: string }> {
    this.created.push(options ?? {});
    this.nextId += 1;
    const sessionId = `jcode-fake-${this.nextId}`;
    if (options?.tools) {
      await this.sdk.configureTools(sessionId, options.tools as never);
    }
    return { session_id: sessionId };
  }

  async attachSession(sessionId?: string): Promise<{ session_id: string } | undefined> {
    if (!sessionId) return undefined;
    const known = /^jcode-fake-(\d+)$/.exec(sessionId);
    if (known) this.nextId = Math.max(this.nextId, Number(known[1]));
    return { session_id: sessionId };
  }

  async configureTools(): Promise<void> {}

  runtime = { provider: MODEL.provider, model: MODEL.id };
  modelsSet: string[] = [];

  async getRuntimeInfo() {
    return {
      server: "jcode-fake",
      protocolVersion: 1,
      capabilities: [],
      healthy: true as const,
      sessionId: "jcode-fake-1",
      provider: this.runtime.provider,
      model: this.runtime.model,
      providers: [],
      routes: [],
    };
  }

  async setModel(_sessionId: string, model: string): Promise<void> {
    this.modelsSet.push(model);
    this.runtime = model.startsWith("openrouter:")
      ? { provider: "OpenRouter", model: model.slice("openrouter:".length) }
      : { provider: MODEL.provider, model };
  }

  async setReasoningEffort(): Promise<void> {}

  async getHistory(): Promise<[]> {
    return [];
  }

  async sendMessage(): Promise<void> {
    this.sent += 1;
  }

  cancelled = 0;
  softSteers: { text: string; clientId?: string }[] = [];

  async softInterruptWithId(
    _sessionId: string,
    text: string,
    options?: { clientId?: string },
  ): Promise<void> {
    this.softSteers.push({ text, clientId: options?.clientId });
  }

  async cancelSoftInterrupts(): Promise<void> {
    this.cancelled += 1;
  }

  cancels = 0;

  /** The SDK's cancel, minus its request: the abort of the callbacks still running is the SDK's own. */
  async cancel(sessionId: string): Promise<void> {
    this.cancels += 1;
    callbacksOf(this.sdk).abort(sessionId);
  }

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

describe("the switch", () => {
  it("admits the backend unless the environment turns it off, and only that says off", () => {
    expect(jcodeEnabled({})).toBe(true);
    expect(jcodeEnabled({ [JCODE_SWITCH_ENV]: "1" })).toBe(true);
    expect(jcodeEnabled({ [JCODE_SWITCH_ENV]: "0" })).toBe(false);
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

  it("refuses a question's one-shot, naming the rolling session it serves", async () => {
    const spec = crewmateSpec();
    await expect(factory(true).open({ ...spec, shape: { turns: "one" } })).rejects.toThrow(
      "rolling session only",
    );
  });
});

describe("a bound Jcode account home", () => {
  it("opens on the account's one home shared by the seat and its crewmates, and refuses when it has none", async () => {
    const dir = scratchDir("jcode-unit-account-home-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const accountHome = join(dir, "account-home");
      mkdirSync(accountHome, { recursive: true, mode: 0o700 });
      mkdirSync(join(accountHome, "config", "jcode"), { recursive: true, mode: 0o700 });
      writeFileSync(join(accountHome, "config.toml"), "[tools]\nauto_background_timeout_ms = 0\n");
      const accountFactory = createJcodeSessionFactory({
        home: HOME,
        enabled: () => true,
        accountHome: (accountId) => (accountId === "acct_jcode" ? accountHome : undefined),
      });
      const spec = crewmateSpec({ backend: "jcode", accountId: "acct_jcode" });
      const session = await accountFactory.open(spec);
      expect(fakeInstance.lastHome).toBe(accountHome);
      session.dispose();
      await session.closed();

      const other = await accountFactory.open({ ...spec, owner: "INA-10" });
      expect(fakeInstance.lastHome).toBe(accountHome);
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
  it("gives a fenced crewmate none of Jcode's tools and an open one its coding and exchange tools", async () => {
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
      expect(client.created[0]?.tools?.enabled).toEqual([
        ...JCODE_CODING_TOOLS,
        ...JCODE_EXCHANGE_TOOLS,
      ]);
      open.dispose();
      await open.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

describe("a Windows coding session on Jcode", () => {
  it("replaces Jcode's cmd.exe bash with the app's Git Bash custom tool and keeps read, edit, write and swarm", async () => {
    const dir = scratchDir("jcode-unit-windows-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    const lookUp = boundTool({
      name: "look_up",
      label: "Look up",
      description: "Read a named thing.",
      parameters: Type.Object({}),
      run: async () => ({ text: "read" }),
    });
    const windowsFactory = createJcodeSessionFactory({
      home: dir,
      enabled: () => true,
      platform: "win32",
      gitBash: () => "/bin/bash",
    });
    try {
      const spec = {
        ...crewmateSessionSpec(
          appPathsFor(join(dir, "app")),
          { taskId: "INA-9", machineId: LOCAL_MACHINE_ID, cwd: dir, model: MODEL },
          { backend: "jcode" },
        ),
        tools: [lookUp],
      };
      const session = await windowsFactory.open(spec);
      expect(client.created[0]?.tools?.enabled).toEqual([
        ...JCODE_WINDOWS_CODING_TOOLS,
        ...JCODE_EXCHANGE_TOOLS,
      ]);
      expect(client.created[0]?.tools?.enabled).not.toContain("bash");
      expect(client.created[0]?.tools?.custom?.map((tool) => tool.name)).toEqual([
        "look_up",
        "bash",
      ]);
      session.dispose();
      await session.closed();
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
  it("takes an absolute path and does not use a bundled package when none is named", () => {
    expect(jcodeBinary({ [JCODE_BINARY_ENV]: "/opt/jcode/bin/jcode" })).toBe(
      "/opt/jcode/bin/jcode",
    );
    expect(jcodeBinary({ [JCODE_BINARY_ENV]: "bin/jcode" })).toBeUndefined();
    expect(jcodeBinary({})).toBeUndefined();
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

describe("the first mate seat on Jcode", () => {
  const lookUp = boundTool({
    name: "look_up",
    label: "Look up",
    description: "Read a named thing.",
    parameters: Type.Object({}),
    run: async () => ({ text: "read" }),
  });

  const SERVED = { text: "Serve the contract in one word.", sha: "sha-served-one" };

  function seatSetup(name: string, tools = [lookUp], model = MODEL) {
    const dir = scratchDir(name);
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    fakeInstance.lastEnv = undefined;
    const spec = seatSpec({
      cwd: dir,
      sessionsDir: join(dir, "firstmate"),
      binding: { backend: "jcode" },
      model,
      tools,
      instructions: SERVED,
    });
    return { client, spec };
  }

  it.each([
    ["anthropic-claude", "claude-opus-5-5", "8192"],
    ["xai", "grok-4.6", undefined],
  ])(
    "dials the output cap of the %s dial alone, naming %s explicitly",
    async (provider, id, dial) => {
      const { client, spec } = seatSetup(`jcode-unit-seat-cap-${provider}-`, [lookUp], {
        provider,
        id,
      });
      try {
        await factory(true).open(spec);
        const env = fakeInstance.lastEnv ?? {};
        expect(env.JCODE_OPENROUTER_MAX_TOKENS).toBeUndefined();
        expect(env.JCODE_ANTHROPIC_MAX_TOKENS).toBe(dial);
        expect(client.modelsSet.at(-1)).toBe(
          provider === "xai" ? `grok-build:${id}` : `claude:${id}`,
        );
      } finally {
        fakeInstance.current = undefined;
      }
    },
  );

  it("passes an absolute installed binary from the process environment when the seat environment omits it", async () => {
    vi.stubEnv(JCODE_BINARY_ENV, "/opt/jcode/bin/jcode");
    const { spec } = seatSetup("jcode-unit-seat-binary-");
    try {
      await factory(true).open(spec);
      expect(fakeInstance.lastEnv?.[JCODE_BINARY_ENV]).toBe("/opt/jcode/bin/jcode");
    } finally {
      vi.unstubAllEnvs();
      fakeInstance.current = undefined;
    }
  });

  it("does not copy a relative process binary, so a vendored tree stays reachable", async () => {
    vi.stubEnv(JCODE_BINARY_ENV, "bin/jcode");
    const { spec } = seatSetup("jcode-unit-seat-relative-");
    try {
      await factory(true).open(spec);
      expect(fakeInstance.lastEnv?.[JCODE_BINARY_ENV]).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      fakeInstance.current = undefined;
    }
  });

  it("opens with Jcode's own tools off, the app's tools alone, the seat's output cap and a stamped record", async () => {
    const { client, spec } = seatSetup("jcode-unit-seat-open-");
    try {
      const session = await factory(true).open(spec);
      expect(client.created[0]?.tools?.enabled).toEqual([...JCODE_EXCHANGE_TOOLS]);
      expect(client.created[0]?.tools?.custom?.map((tool) => tool.name)).toEqual(["look_up"]);
      expect(client.created[0]?.systemPrompt).toContain(SERVED.text);
      expect(fakeInstance.lastEnv?.JCODE_OPENROUTER_MAX_TOKENS).toBe(
        String(FIRSTMATE_MAX_OUTPUT_TOKENS),
      );
      expect(fakeInstance.lastEnv?.JCODE_MEMORY_ENABLED).toBe("0");
      expect(spec.shape.turns).toBe("rolling");
      const stamps = readRecord(session.recordPath());
      expect(stamps).toEqual([
        expect.objectContaining({
          version: expect.any(String),
          prompt_sha: expect.any(String),
          tools_sha: expect.any(String),
          instructions_sha: SERVED.sha,
        }),
      ]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
      fakeInstance.lastEnv = undefined;
    }
  });

  it("chooses an OpenRouter account's model by naming OpenRouter, not by a bare id another provider shares", async () => {
    const dir = scratchDir("jcode-unit-seat-openrouter-model-");
    const client = new FakeJcodeClient();
    client.runtime = { provider: "OpenRouter", model: "anthropic/claude-sonnet-4" };
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const accountHome = join(dir, "account-home");
      mkdirSync(accountHome, { recursive: true, mode: 0o700 });
      const accountFactory = createJcodeSessionFactory({
        home: HOME,
        enabled: () => true,
        accountHome: (accountId) => (accountId === "acct_openrouter" ? accountHome : undefined),
      });
      const spec = seatSpec({
        cwd: dir,
        sessionsDir: join(dir, "firstmate"),
        binding: { backend: "jcode", accountId: "acct_openrouter" },
        model: { provider: "openrouter", id: "claude-haiku-4-5" },
        tools: [lookUp],
        instructions: SERVED,
      });
      const session = await accountFactory.open(spec);
      expect(client.modelsSet).toEqual(["openrouter:claude-haiku-4-5"]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it.each([
    ["oauth", "anthropic-claude", "claude:claude-haiku-4-5"],
    ["api_key", "anthropic-claude", "anthropic-api:claude-haiku-4-5"],
    ["api_key", "xai", "xai:grok-4"],
    ["oauth", "xai", "grok-build:grok-4"],
  ] as const)(
    "names a %s %s account's model under the provider it signed in with",
    async (kind, provider, named) => {
      const dir = scratchDir("jcode-unit-seat-account-kind-");
      const client = new FakeJcodeClient();
      fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
      try {
        const accountHome = join(dir, "account-home");
        mkdirSync(accountHome, { recursive: true, mode: 0o700 });
        const accountFactory = createJcodeSessionFactory({
          home: HOME,
          enabled: () => true,
          accountHome: () => accountHome,
          accountKind: () => kind,
        });
        const session = await accountFactory.open(
          seatSpec({
            cwd: dir,
            sessionsDir: join(dir, "firstmate"),
            binding: { backend: "jcode", accountId: "acct_x" },
            model: { provider, id: named.split(":")[1] ?? "" },
            tools: [lookUp],
            instructions: SERVED,
          }),
        );
        expect(client.modelsSet).toEqual([named]);
        session.dispose();
        await session.closed();
      } finally {
        fakeInstance.current = undefined;
      }
    },
  );

  it("names OpenRouter even when the runtime reports the same bare model id on another provider", async () => {
    const dir = scratchDir("jcode-unit-seat-openrouter-same-id-");
    const client = new FakeJcodeClient();
    client.runtime = { provider: "Claude", model: "claude-haiku-4-5" };
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const accountHome = join(dir, "account-home");
      mkdirSync(accountHome, { recursive: true, mode: 0o700 });
      const accountFactory = createJcodeSessionFactory({
        home: HOME,
        enabled: () => true,
        accountHome: (accountId) => (accountId === "acct_openrouter" ? accountHome : undefined),
      });
      const spec = seatSpec({
        cwd: dir,
        sessionsDir: join(dir, "firstmate"),
        binding: { backend: "jcode", accountId: "acct_openrouter" },
        model: { provider: "openrouter", id: "claude-haiku-4-5" },
        tools: [lookUp],
        instructions: SERVED,
      });
      const session = await accountFactory.open(spec);
      expect(client.modelsSet).toEqual(["openrouter:claude-haiku-4-5"]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it.each([
    ["anthropic-claude", "Claude"],
    ["openrouter", "OpenRouter"],
    ["xai", "Grok Build"],
  ])(
    "reports a %s model under the app's provider id when Jcode calls it %s",
    async (provider, name) => {
      const dir = scratchDir("jcode-unit-served-ref-");
      const client = new FakeJcodeClient();
      client.setModel = async () => {
        client.runtime = { provider: name, model: "model-1" };
      };
      fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
      try {
        const accountHome = join(dir, "account-home");
        mkdirSync(accountHome, { recursive: true, mode: 0o700 });
        const accountFactory = createJcodeSessionFactory({
          home: HOME,
          enabled: () => true,
          accountHome: () => accountHome,
        });
        const session = await accountFactory.open(
          seatSpec({
            cwd: dir,
            sessionsDir: join(dir, "firstmate"),
            binding: { backend: "jcode", accountId: "acct_x" },
            model: { provider, id: "model-1" },
            tools: [lookUp],
            instructions: SERVED,
          }),
        );
        expect(session.modelRef()).toEqual({ provider, id: "model-1" });
        session.dispose();
        await session.closed();
      } finally {
        fakeInstance.current = undefined;
      }
    },
  );

  it("starts a new conversation with its own contract stamp when the served instructions change", async () => {
    const { client, spec } = seatSetup("jcode-unit-seat-changed-");
    try {
      const session = await factory(true).open(spec);
      const firstPath = session.recordPath();
      expect(firstPath).toEqual(expect.any(String));
      session.serveInstructions({ text: "Serve the contract in two words.", sha: "sha-two" });
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      expect(client.created).toHaveLength(2);
      expect(client.created[1]?.systemPrompt).toContain("Serve the contract in two words.");
      expect(client.created[1]?.systemPrompt).not.toContain(SERVED.text);
      client.push({ ev: "turn_done" } as ApiEvent);
      await prompting;
      expect(session.recordPath()).not.toBe(firstPath);
      expect(readRecord(session.recordPath())).toEqual([
        expect.objectContaining({ instructions_sha: "sha-two" }),
      ]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it("renews and stamps a resumed conversation when the prompt, tools or version changed, even with the same served instructions", async () => {
    const dir = scratchDir("jcode-unit-seat-resume-stamp-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const sessionsDir = join(dir, "firstmate");
      mkdirSync(sessionsDir, { recursive: true });
      const spec = seatSpec({
        cwd: dir,
        sessionsDir,
        binding: { backend: "jcode" },
        model: MODEL,
        tools: [lookUp],
        instructions: SERVED,
        resume: { backend: "jcode", sessionId: "jcode-fake-1" },
      });
      const oldPath = join(sessionsDir, "jcode-fake-1.jsonl");
      writeFileSync(
        oldPath,
        `${[
          JSON.stringify({
            type: "session",
            version: 3,
            id: "jcode-fake-1",
            timestamp: "2026-12-16T00:00:00.000Z",
            cwd: dir,
          }),
          JSON.stringify({
            type: "custom",
            customType: "fm-contract",
            data: {
              version: "old-version",
              prompt_sha: "old-prompt",
              tools_sha: "old-tools",
              instructions_sha: SERVED.sha,
            },
            id: "old-contract",
            parentId: null,
            timestamp: "2026-12-16T00:00:00.000Z",
          }),
        ].join("\n")}\n`,
      );
      const session = await factory(true).open(spec);
      expect(session.sessionId).toBe("jcode-fake-1");
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      expect(session.sessionId).not.toBe("jcode-fake-1");
      expect(session.takeRenewal()).toEqual({
        from: "jcode-fake-1",
        changed: ["prompt", "instructions"],
      });
      client.push({ ev: "turn_done" } as ApiEvent);
      await prompting;
      expect(session.recordPath()).not.toBe(oldPath);
      expect(readRecord(oldPath)).toEqual([
        expect.objectContaining({
          version: "old-version",
          prompt_sha: "old-prompt",
          tools_sha: "old-tools",
          instructions_sha: SERVED.sha,
        }),
      ]);
      expect(readRecord(session.recordPath())).toEqual([
        expect.objectContaining({
          version: spec.shape.turns === "rolling" ? spec.shape.record.stamp?.version : undefined,
          prompt_sha:
            spec.shape.turns === "rolling" ? spec.shape.record.stamp?.promptSha : undefined,
          tools_sha: spec.shape.turns === "rolling" ? spec.shape.record.stamp?.toolsSha : undefined,
          instructions_sha: SERVED.sha,
        }),
      ]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it("stops a model that keeps calling its tools at the model-turn cap, after the last allowed tools ran", async () => {
    const { client, spec } = seatSetup("jcode-unit-seat-cap-");
    try {
      const capped = {
        ...spec,
        bounds: { ...spec.bounds, request: { ...spec.bounds?.request, maxModelTurns: 2 } },
      };
      const session = await factory(true).open(capped);
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      const prompting = session.prompt("loop");
      await expect.poll(() => client.sent).toBe(1);
      const tool = client.created[0]?.tools?.custom?.[0];
      if (!tool) throw new Error("the seat registered no tool");
      client.push({ ev: "connection_phase", phase: "sending request" } as ApiEvent);
      await tool.execute({}, { callId: "c1" });
      expect(client.cancels).toBe(0);
      client.push({ ev: "connection_phase", phase: "sending request" } as ApiEvent);
      await tool.execute({}, { callId: "c2" });
      expect(client.cancels).toBe(1);
      client.push({ ev: "turn_done" } as ApiEvent);
      await prompting;
      expect(events.filter((event) => event.type === "turn_failed")).toEqual([
        { type: "turn_failed", taskId: "firstmate", error: expect.stringContaining("2") },
      ]);
      expect(session.isStreaming()).toBe(false);
      const next = session.prompt("again");
      await expect.poll(() => client.sent).toBe(2);
      client.push({ ev: "turn_done" } as ApiEvent);
      await next;
      expect(events.filter((event) => event.type === "turn_failed")).toHaveLength(1);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it("clears a pending soft interrupt at turn end and returns the undelivered steer exactly once", async () => {
    const { client, spec } = seatSetup("jcode-unit-seat-pending-");
    try {
      const session = await factory(true).open(spec);
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      await session.steer("one more thing");
      expect(client.softSteers).toEqual([expect.objectContaining({ text: "one more thing" })]);
      expect(session.takeUndeliveredSteers()).toEqual([]);
      client.push({ ev: "turn_done", pending_soft_interrupts: 1 } as ApiEvent);
      await prompting;
      expect(client.cancelled).toBe(1);
      expect(session.takeUndeliveredSteers()).toEqual(["one more thing"]);
      expect(session.takeUndeliveredSteers()).toEqual([]);
      expect(events.some((event) => event.type === "turn_closed")).toBe(true);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });

  it("returns no steer and clears nothing when the steer was injected before the turn ended", async () => {
    const { client, spec } = seatSetup("jcode-unit-seat-delivered-");
    try {
      const session = await factory(true).open(spec);
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      await session.steer("seen in time");
      const clientId = sessionSteerClientId(session);
      expect(clientId).toBeDefined();
      client.push({
        ev: "soft_interrupt_injected",
        point: "B",
        client_ids: [clientId],
      } as ApiEvent);
      client.push({ ev: "turn_done", pending_soft_interrupts: 0 } as ApiEvent);
      await prompting;
      expect(client.cancelled).toBe(0);
      expect(session.takeUndeliveredSteers()).toEqual([]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

function sessionSteerClientId(session: unknown): string | undefined {
  const steers = (session as { steers?: Map<string, unknown> }).steers;
  return steers ? [...steers.keys()][0] : undefined;
}

function readRecord(path: string | undefined): Record<string, unknown>[] {
  if (!path) throw new Error("the session kept no record");
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as { type?: string; customType?: string; data?: Record<string, unknown> },
    )
    .filter((entry) => entry.type === "custom" && entry.customType === "fm-contract")
    .map((entry) => entry.data ?? {});
}

describe("the shared Jcode daemon's per-session shell", () => {
  it("writes each session's private shell env for the bash wrapper and keeps the swarm id per home", () => {
    const dir = scratchDir("jcode-unit-shell-env-");
    prepareJcodeHome(dir);
    writeJcodeSessionEnv(dir, "session_a", {
      env: { GIT_AUTHOR_NAME: "Crew A", INFINITARY_TASK_ID: "INA-101", QUOTED: "it's fine" },
      path: ["/task-a/bin"],
    });
    writeJcodeSessionEnv(dir, "session_b", {
      env: { GIT_AUTHOR_NAME: "Crew B", INFINITARY_TASK_ID: "INA-102" },
      path: ["/task-b/bin"],
    });
    const envA = readFileSync(join(dir, "session-env", "session_a.env"), "utf8");
    const envB = readFileSync(join(dir, "session-env", "session_b.env"), "utf8");
    expect(envA).toContain("export GIT_AUTHOR_NAME='Crew A'");
    expect(envA).toContain("export INFINITARY_TASK_ID='INA-101'");
    expect(envA).toContain("export QUOTED='it'\\''s fine'");
    expect(envA).toContain("export PATH='/task-a/bin':\"$PATH\"");
    expect(envB).toContain("export GIT_AUTHOR_NAME='Crew B'");
    expect(envB).toContain("export PATH='/task-b/bin':\"$PATH\"");
    expect(envB).not.toContain("Crew A");
    const wrapper = readFileSync(join(dir, "bin", "bash"), "utf8");
    expect(wrapper).toContain('env_file="$JCODE_HOME/session-env/$JCODE_SESSION_ID.env"');
    expect(wrapper).toContain('exec /bin/bash "$@"');
    expect(statSync(join(dir, "session-env", "session_a.env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "bin", "bash")).mode & 0o777).toBe(0o755);
    expect(jcodeSwarmId(dir)).toBe(jcodeSwarmId(dir));
    expect(jcodeSwarmId(dir)).not.toBe(jcodeSwarmId(`${dir}-other`));
  });
});

describe("Jcode bash calls on the audit stream", () => {
  it("reads native and Windows tool exit statuses and treats an error with no status as failed", () => {
    expect(jcodeShellExit("hi\n", undefined, false)).toBe(0);
    expect(jcodeShellExit("hi\n\n\nExit code: 3", undefined, false)).toBe(3);
    expect(jcodeShellExit("partial", "killed", false)).toBeUndefined();
    expect(jcodeShellExit("exit 0\nfinished", undefined, true)).toBe(0);
    expect(jcodeShellExit("exit 124 (stopped after 55 seconds)\noutput", undefined, true)).toBe(
      124,
    );
    expect(jcodeShellExit("exit by signal SIGTERM\noutput", undefined, true)).toBeNull();
    expect(jcodeShellExit("No Git for Windows found", undefined, true)).toBeUndefined();
  });

  it("reports a custom tool call's command once with the exit code its answer carries", async () => {
    const dir = scratchDir("jcode-unit-win-bash-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    try {
      const windows = createJcodeSessionFactory({
        home: dir,
        enabled: () => true,
        platform: "win32",
      });
      const session = await windows.open(crewmateSpec());
      const bodies: {
        name: string;
        command?: string;
        exitCode?: number | null;
        success?: boolean;
      }[] = [];
      session.shellCommands?.((body) => bodies.push(body));
      client.push({
        ev: "tool_call",
        session_id: session.sessionId,
        call_id: "call_custom_1",
        name: "bash",
        input: { command: "printf hi", description: "Say hi" },
      } as ApiEvent);
      client.push({
        ev: "tool_done",
        session_id: session.sessionId,
        call_id: "call_custom_1",
        name: "bash",
        output: "exit 4\nfinished",
      } as ApiEvent);
      await vi.waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({
        name: "shell.command",
        command: "printf hi",
        description: "Say hi",
        folder: ".",
        exitCode: 4,
        success: false,
      });
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

describe("a safe stop and the call it lets finish", () => {
  it("sends the running call's result to the daemon before the stop's cancel aborts callbacks", async () => {
    const dir = scratchDir("jcode-unit-stop-result-");
    const client = new FakeJcodeClient();
    fakeInstance.current = { client: client as unknown as JcodeClient, home: dir };
    let running = (): void => {};
    const started = new Promise<void>((resolve) => {
      running = resolve;
    });
    let finish = (): void => {};
    const released = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const lookUp = boundTool({
      name: "look_up",
      label: "Look up",
      description: "Read a named thing.",
      parameters: Type.Object({}),
      run: async () => {
        running();
        await released;
        return { text: "read" };
      },
    });
    try {
      const session = await factory(true).open({ ...crewmateSpec(), tools: [lookUp] });
      const prompting = session.prompt("hello");
      await expect.poll(() => client.sent).toBe(1);
      client.push({
        ev: "tool_start",
        session_id: session.sessionId,
        call_id: "call_stop_1",
        name: "look_up",
      } as ApiEvent);
      callbacksOf(client.sdk).dispatch(session.sessionId, "call_stop_1", "look_up", {});
      await started;
      const waits: string[][] = [];
      const stopping = session.stopSafely?.({
        waiting: (calls) => waits.push(calls.map((call) => call.toolName)),
      });
      await expect.poll(() => waits.at(-1)).toEqual(["look_up"]);
      finish();
      await expect.poll(() => client.cancels).toBe(1);
      client.push({ ev: "turn_done", session_id: session.sessionId } as ApiEvent);
      await expect(stopping).resolves.toBe("stopped");
      await prompting;
      await expect
        .poll(() => client.transport.written.filter((frame) => frame.req === "tool_result"))
        .toEqual([expect.objectContaining({ call_id: "call_stop_1" })]);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});

describe("a Jcode message wake", () => {
  it("hands the delivery to the owner as a typed announcement instead of starting a turn", async () => {
    const dir = scratchDir("jcode-unit-wake-");
    const client = new FakeJcodeClient();
    fakeInstance.current = {
      client: client as unknown as JcodeClient,
      home: dir,
    };
    try {
      const session = await factory(true).open(crewmateSpec());
      const events: SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      client.push({
        ev: "wake_requested",
        session_id: session.sessionId,
        reason: "communication_delivery",
        notification: "DM from calf: review the diff",
      } as ApiEvent);
      await vi.waitFor(() =>
        expect(events).toContainEqual({
          type: "crewmate_announcement",
          reason: "communication_delivery",
          notification: "DM from calf: review the diff",
        }),
      );
      expect(placedEventSchema.parse(events.at(-1))).toEqual(events.at(-1));
      expect(client.sent).toBe(0);
      session.dispose();
      await session.closed();
    } finally {
      fakeInstance.current = undefined;
    }
  });
});
