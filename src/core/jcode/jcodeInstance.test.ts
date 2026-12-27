import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir, socketScratchDir } from "../../../tests/helpers/scratchDirs";
import { FIRSTMATE_MAX_OUTPUT_TOKENS } from "../orchestrator/seat";
import {
  acquireJcodeInstance,
  jcodeAdmitted,
  jcodeBinary,
  jcodeDaemonHome,
  jcodeSocketHome,
  jcodeSwarmId,
  releaseJcodeInstance,
  startJcodeInstance,
} from "./jcodeInstance";

/** Absolute path the daemon tests name so a launch does not depend on the host environment. */
const installedBinary = { INFINITARY_JCODE_BINARY: "/opt/jcode/bin/jcode" };

const sdk = vi.hoisted(() => ({
  launches: [] as {
    jcodeHome: string;
    binary?: string;
    env?: Record<string, string | undefined>;
  }[],
  connects: [] as { socketPath: string }[],
  nextErrors: [] as unknown[],
  closes: 0,
  shutdowns: 0,
}));

function connectFailure(causeCode: string): Error {
  return Object.assign(new Error(`connect_failed: connect ${causeCode}`), {
    code: "connect_failed",
    cause: Object.assign(new Error(`connect ${causeCode}`), { code: causeCode }),
  });
}

vi.mock("@1jehuang/jcode-sdk", () => ({
  bundledJcodeBinary: () => undefined,
  launchInstance: async (options: {
    jcodeHome: string;
    binary?: string;
    env?: Record<string, string | undefined>;
  }) => {
    sdk.launches.push({
      jcodeHome: options.jcodeHome,
      binary: options.binary,
      env: options.env,
    });
    return {
      socketPath: join(options.jcodeHome, "run", "jcode-api.sock"),
      shutdown: async () => {
        sdk.shutdowns += 1;
      },
    };
  },
  JcodeClient: {
    connect: async (options: { socketPath: string }) => {
      sdk.connects.push(options);
      if (sdk.nextErrors.length > 0) throw sdk.nextErrors.shift();
      return {
        close: async () => {
          sdk.closes += 1;
        },
      };
    },
  },
}));

describe("one Jcode daemon per home", () => {
  it("launches once for every holder of the same home and stops on the last release", async () => {
    const home = socketScratchDir("jcdu-");
    const launches = sdk.launches.length;
    const connects = sdk.connects.length;
    const closes = sdk.closes;
    const shutdowns = sdk.shutdowns;
    const first = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
    const second = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
    expect(first.home).toBe(home);
    expect(second.home).toBe(home);
    expect(first.client).not.toBe(second.client);
    expect(sdk.launches.length - launches).toBe(1);
    expect(sdk.connects.length - connects).toBe(2);
    expect(sdk.launches[launches]?.env).toMatchObject({
      JCODE_NO_TELEMETRY: "1",
      JCODE_MEMORY_ENABLED: "0",
      JCODE_SWARM_ENABLED: "1",
      JCODE_SWARM_ID: jcodeSwarmId(home),
      JCODE_OPENROUTER_MAX_TOKENS: String(FIRSTMATE_MAX_OUTPUT_TOKENS),
      TMPDIR: join(home, "tmp"),
    });
    expect(sdk.launches[launches]?.env?.PATH?.startsWith(`${join(home, "bin")}:`)).toBe(true);

    await releaseJcodeInstance(first);
    expect(sdk.closes - closes).toBe(1);
    expect(sdk.shutdowns - shutdowns).toBe(0);
    await releaseJcodeInstance(second);
    expect(sdk.closes - closes).toBe(2);
    expect(sdk.shutdowns - shutdowns).toBe(1);
  });

  it("launches again once the home has no holder, and another home has its own daemon and swarm id", async () => {
    const home = socketScratchDir("jcdu-a-");
    const other = socketScratchDir("jcdu-b-");
    const launches = sdk.launches.length;
    const first = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
    await releaseJcodeInstance(first);
    const again = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
    const secondHome = await acquireJcodeInstance({
      home: other,
      workingDir: other,
      env: installedBinary,
    });
    await releaseJcodeInstance(again);
    await releaseJcodeInstance(secondHome);
    expect(sdk.launches.length - launches).toBe(3);
    expect(sdk.launches[launches]?.env?.JCODE_SWARM_ID).toBe(jcodeSwarmId(home));
    expect(sdk.launches[launches + 1]?.env?.JCODE_SWARM_ID).toBe(jcodeSwarmId(home));
    expect(sdk.launches[launches + 2]?.env?.JCODE_SWARM_ID).toBe(jcodeSwarmId(other));
    expect(jcodeSwarmId(home)).not.toBe(jcodeSwarmId(other));
    expect(jcodeDaemonHome(home, other)).toBe(other);
    expect(jcodeDaemonHome(home)).toBe(home);
  });

  it("retries a connection refused while the bridge finishes listening", async () => {
    const home = socketScratchDir("jcdu-retry-");
    const connects = sdk.connects.length;
    sdk.nextErrors.push(connectFailure("ECONNREFUSED"));
    try {
      const held = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
      try {
        expect(sdk.connects.length - connects).toBe(2);
      } finally {
        await releaseJcodeInstance(held);
      }
    } finally {
      sdk.nextErrors.length = 0;
    }
  });

  it("does not retry a connection failure other than a refused live socket", async () => {
    const home = socketScratchDir("jcdu-missing-");
    const connects = sdk.connects.length;
    sdk.nextErrors.push(connectFailure("ENOENT"));
    try {
      await expect(
        acquireJcodeInstance({ home, workingDir: home, env: installedBinary }),
      ).rejects.toThrow("connect_failed");
      expect(sdk.connects.length - connects).toBe(1);
    } finally {
      sdk.nextErrors.length = 0;
    }
  });

  it("starts the daemon with its own home and the shared swarm enabled", async () => {
    const home = socketScratchDir("jcdu-start-");
    const before = sdk.launches.length;
    const daemon = await startJcodeInstance({ home, workingDir: home, env: installedBinary });
    expect(sdk.launches.length - before).toBe(1);
    expect(sdk.launches.at(-1)?.binary).toBe(installedBinary.INFINITARY_JCODE_BINARY);
    expect(sdk.launches.at(-1)?.env?.JCODE_SWARM_ENABLED).toBe("1");
    expect(sdk.launches.at(-1)?.jcodeHome).toBe(home);
    await daemon.shutdown();
  });

  it("leaves the person's Jcode home and provider keys out of the daemon's environment", async () => {
    vi.stubEnv("JCODE_HOME", "/host/jcode");
    vi.stubEnv("JCODE_RUNTIME_DIR", "/host/run");
    vi.stubEnv("OPENAI_API_KEY", "host-openai");
    vi.stubEnv("ANTHROPIC_API_KEY", "host-anthropic");
    vi.stubEnv("Openrouter_Api_Key", "host-mixed-case");
    try {
      const home = socketScratchDir("jcdu-env-");
      const daemon = await startJcodeInstance({ home, workingDir: home, env: installedBinary });
      const env = sdk.launches.at(-1)?.env ?? {};
      expect(env.JCODE_HOME).toBe(realpathSync(home));
      expect(env.JCODE_RUNTIME_DIR).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.Openrouter_Api_Key).toBeUndefined();
      expect(env.HOME).toBe(home);
      await daemon.shutdown();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("where the checkout's runtime comes from", () => {
  it("prefers a checkout's named binary, then its vendored copy, and never a bundled package", () => {
    const projectRoot = scratchDir("jcbin-proj-");
    const vendored = join(projectRoot, "vendor", "jcode", "darwin-arm64", "jcode");
    mkdirSync(dirname(vendored), { recursive: true });
    writeFileSync(vendored, "#!/bin/sh\n");
    chmodSync(vendored, 0o755);
    const location = { projectRoot };
    expect(
      jcodeBinary({ INFINITARY_JCODE_BINARY: "/custom/jcode" }, location, "darwin", "arm64"),
    ).toBe("/custom/jcode");
    expect(
      jcodeBinary({ INFINITARY_JCODE_BINARY: "relative/jcode" }, location, "darwin", "arm64"),
    ).toBeUndefined();
    expect(jcodeBinary({}, location, "darwin", "arm64")).toBe(vendored);
    expect(
      jcodeBinary({}, { ...location, projectRoot: scratchDir("jcbin-empty-") }, "darwin", "arm64"),
    ).toBeUndefined();
  });

  it("does not launch when no installed or vendored binary is resolved", async () => {
    const before = sdk.launches.length;
    const home = socketScratchDir("jcbin-missing-");
    await expect(startJcodeInstance({ home, workingDir: home, env: {} })).rejects.toThrow();
    expect(sdk.launches.length).toBe(before);
  });

  it("admits Jcode unless the checkout switches it off, and never in a packaged build", () => {
    expect(jcodeAdmitted(false, {})).toBe(true);
    expect(jcodeAdmitted(false, { INFINITARY_JCODE: "1" })).toBe(true);
    expect(jcodeAdmitted(false, { INFINITARY_JCODE: "0" })).toBe(false);
    expect(jcodeAdmitted(true, {})).toBe(false);
  });
});

describe("the daemon's HOME", () => {
  it("is the account home, so a provider login file read from HOME is the account's own", async () => {
    const home = socketScratchDir("jcdh-");
    const hostHome = process.env.HOME;
    const before = sdk.launches.length;
    const instance = await acquireJcodeInstance({ home, workingDir: home, env: installedBinary });
    const env = sdk.launches[before]?.env;
    expect(env?.HOME).toBe(home);
    expect(env?.INFINITARY_HOST_HOME).toBe(hostHome);
    await releaseJcodeInstance(instance);
  });
});

describe("the folder a short socket home lives in", () => {
  it("drops the aliases of homes that are gone and keeps every other entry", async () => {
    const shared = socketScratchDir("jcsock-");
    const tmp = process.env.TMPDIR;
    // The folder is `tmpdir()/jc-<uid>`: a short temporary root of this test's
    // own keeps it out of the shared `/tmp/jc-<uid>` every instance on this
    // computer writes.
    process.env.TMPDIR = shared;
    try {
      const home = join(shared, "h".repeat(70));
      mkdirSync(home, { recursive: true });
      const alias = await jcodeSocketHome(home);
      const folder = dirname(alias);
      expect(dirname(folder)).toBe(shared);

      const liveHome = join(shared, "live-home");
      mkdirSync(liveHome, { recursive: true });
      const live = join(folder, "aaaaaaaabbbb");
      symlinkSync(liveHome, live, "dir");
      const stale = join(folder, "ccccccccdddd");
      symlinkSync(join(shared, "gone-home"), stale, "dir");
      const note = join(folder, "notes");
      writeFileSync(note, "another process left this here\n");

      expect(await jcodeSocketHome(home)).toBe(alias);

      expect(() => lstatSync(stale)).toThrow();
      expect(readlinkSync(live)).toBe(liveHome);
      expect(readFileSync(note, "utf8")).toBe("another process left this here\n");
      expect(readlinkSync(alias)).toBe(home);
      expect(readdirSync(folder).sort()).toEqual([basename(alias), "aaaaaaaabbbb", "notes"].sort());
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
  });
});
