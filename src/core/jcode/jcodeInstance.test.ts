import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir, socketScratchDir } from "../../../tests/helpers/scratchDirs";
import { FIRSTMATE_MAX_OUTPUT_TOKENS } from "../orchestrator/seat";
import {
  acquireJcodeInstance,
  type JcodeSdk,
  jcodeAdmitted,
  jcodeBinary,
  jcodeDaemonHome,
  jcodeSwarmId,
  releaseJcodeInstance,
  startJcodeInstance,
} from "./jcodeInstance";

const sdk = vi.hoisted(() => ({
  launches: [] as { jcodeHome: string; env?: Record<string, string | undefined> }[],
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
    env?: Record<string, string | undefined>;
  }) => {
    sdk.launches.push({ jcodeHome: options.jcodeHome, env: options.env });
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
    const first = await acquireJcodeInstance({ home, workingDir: home });
    const second = await acquireJcodeInstance({ home, workingDir: home });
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
    const first = await acquireJcodeInstance({ home, workingDir: home });
    await releaseJcodeInstance(first);
    const again = await acquireJcodeInstance({ home, workingDir: home });
    const secondHome = await acquireJcodeInstance({ home: other, workingDir: other });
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
      const held = await acquireJcodeInstance({ home, workingDir: home });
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
      await expect(acquireJcodeInstance({ home, workingDir: home })).rejects.toThrow(
        "connect_failed",
      );
      expect(sdk.connects.length - connects).toBe(1);
    } finally {
      sdk.nextErrors.length = 0;
    }
  });

  it("starts the daemon with its own home and the shared swarm enabled", async () => {
    const home = socketScratchDir("jcdu-start-");
    const before = sdk.launches.length;
    const daemon = await startJcodeInstance({ home, workingDir: home });
    expect(sdk.launches.length - before).toBe(1);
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
      const daemon = await startJcodeInstance({ home, workingDir: home });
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

describe("where the packaged runtime comes from", () => {
  const sdkPackage = {
    bundledJcodeBinary: () => "/sdk/package/jcode",
  } as unknown as JcodeSdk;

  it("runs the packaged app's own resource copy, whatever the environment points at", () => {
    const resourcesDir = scratchDir("jcbin-res-");
    const location = { packaged: true, resourcesDir, projectRoot: resourcesDir };
    expect(
      jcodeBinary(
        sdkPackage,
        { INFINITARY_JCODE_BINARY: "/elsewhere/jcode" },
        location,
        "darwin",
        "arm64",
      ),
    ).toBe(join(resourcesDir, "jcode", "darwin-arm64", "jcode"));
    expect(jcodeBinary(sdkPackage, {}, location, "darwin", "x64")).toBe(
      join(resourcesDir, "jcode", "darwin-x64", "jcode"),
    );
    expect(jcodeBinary(sdkPackage, {}, location, "win32", "x64")).toBe(
      join(resourcesDir, "jcode", "win32-x64", "jcode.exe"),
    );
  });

  it("returns the packaged path even when the bundled binary is missing, never a search-path jcode", () => {
    const resourcesDir = scratchDir("jcbin-missing-");
    const resolved = jcodeBinary(
      sdkPackage,
      {},
      { packaged: true, resourcesDir },
      "darwin",
      "arm64",
    );
    expect(resolved).toBe(join(resourcesDir, "jcode", "darwin-arm64", "jcode"));
    expect(existsSync(resolved ?? "")).toBe(false);
  });

  it("prefers a checkout's named binary, then its vendored copy, then the SDK package", () => {
    const projectRoot = scratchDir("jcbin-proj-");
    const vendored = join(projectRoot, "vendor", "jcode", "darwin-arm64", "jcode");
    mkdirSync(dirname(vendored), { recursive: true });
    writeFileSync(vendored, "#!/bin/sh\n");
    chmodSync(vendored, 0o755);
    const location = { packaged: false, resourcesDir: "/res", projectRoot };
    expect(
      jcodeBinary(
        sdkPackage,
        { INFINITARY_JCODE_BINARY: "/custom/jcode" },
        location,
        "darwin",
        "arm64",
      ),
    ).toBe("/custom/jcode");
    expect(
      jcodeBinary(
        sdkPackage,
        { INFINITARY_JCODE_BINARY: "relative/jcode" },
        location,
        "darwin",
        "arm64",
      ),
    ).toBeUndefined();
    expect(jcodeBinary(sdkPackage, {}, location, "darwin", "arm64")).toBe(vendored);
    expect(
      jcodeBinary(
        sdkPackage,
        {},
        { ...location, projectRoot: scratchDir("jcbin-empty-") },
        "darwin",
        "arm64",
      ),
    ).toBe("/sdk/package/jcode");
  });

  it("admits Jcode in every packaged build and otherwise only with the dev switch", () => {
    expect(jcodeAdmitted(true, {})).toBe(true);
    expect(jcodeAdmitted(true, { INFINITARY_JCODE: "0" })).toBe(true);
    expect(jcodeAdmitted(false, {})).toBe(false);
    expect(jcodeAdmitted(false, { INFINITARY_JCODE: "1" })).toBe(true);
  });
});

describe("the daemon's HOME", () => {
  it("is the account home, so a provider login file read from HOME is the account's own", async () => {
    const home = socketScratchDir("jcdh-");
    const hostHome = process.env.HOME;
    const before = sdk.launches.length;
    const instance = await acquireJcodeInstance({ home, workingDir: home });
    const env = sdk.launches[before]?.env;
    expect(env?.HOME).toBe(home);
    expect(env?.INFINITARY_HOST_HOME).toBe(hostHome);
    await releaseJcodeInstance(instance);
  });
});
