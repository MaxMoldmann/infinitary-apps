import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { socketScratchDir } from "../../../tests/helpers/scratchDirs";
import { FIRSTMATE_MAX_OUTPUT_TOKENS } from "../orchestrator/seat";
import {
  acquireJcodeInstance,
  jcodeDaemonHome,
  jcodeSwarmId,
  releaseJcodeInstance,
  startJcodeInstance,
} from "./jcodeInstance";

const sdk = vi.hoisted(() => ({
  launches: [] as { jcodeHome: string; env?: Record<string, string | undefined> }[],
  connects: [] as { socketPath: string }[],
  closes: 0,
  shutdowns: 0,
}));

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

  it("starts the daemon with its own home and the shared swarm enabled", async () => {
    const home = socketScratchDir("jcdu-start-");
    const before = sdk.launches.length;
    const daemon = await startJcodeInstance({ home, workingDir: home });
    expect(sdk.launches.length - before).toBe(1);
    expect(sdk.launches.at(-1)?.env?.JCODE_SWARM_ENABLED).toBe("1");
    expect(sdk.launches.at(-1)?.jcodeHome).toBe(home);
    await daemon.shutdown();
  });
});
