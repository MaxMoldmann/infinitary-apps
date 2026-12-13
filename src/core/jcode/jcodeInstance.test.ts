import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  JCODE_BRIDGE_BINARY_ENV,
  JCODE_BRIDGE_BUILD_COMMAND,
  type JcodeSdk,
  startJcodeInstance,
} from "./jcodeInstance";

/**
 * Where the instance starts differently: Windows has no `jcode api-bridge`,
 * so the app starts the daemon and the standalone bridge itself; every other
 * platform keeps the SDK's `launch()` (the Windows route's plan, task JCOD-6).
 * The two Windows start cases that need real processes run in the contract
 * suite (`jcodeSession.contract.integration.test.ts`).
 */

const homes: string[] = [];

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "jcode-instance-"));
  homes.push(home);
  return home;
}

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fakeSdk() {
  const client = { close: async () => {} };
  const launch = vi.fn(async () => client);
  const sdk = {
    JcodeClient: { launch, connect: vi.fn() },
    bundledJcodeBinary: () => "/runtime/jcode",
    transportEndpoint: (path: string) => path,
  } as unknown as JcodeSdk;
  return { sdk, launch, client };
}

describe("starting the private instance", () => {
  it("launches through the SDK on Linux and macOS, with the app's own home and no inherited login", async () => {
    const { sdk, launch, client } = fakeSdk();
    const home = scratchHome();
    const spawnProcess = vi.fn();
    for (const platform of ["linux", "darwin"] as const) {
      const instance = await startJcodeInstance({
        home,
        workingDir: home,
        platform,
        sdk,
        env: {},
        spawnProcess: spawnProcess as never,
      });
      expect(instance.client).toBe(client);
      expect(instance.processes).toBeUndefined();
    }
    expect(launch).toHaveBeenCalledTimes(2);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ jcodeHome: home, inheritLogins: false, wakeMode: "external" }),
    );
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it.each([
    ["unset", {}],
    ["naming a missing file", { [JCODE_BRIDGE_BINARY_ENV]: join(tmpdir(), "no-such-bridge.exe") }],
  ])(
    "refuses on Windows when the bridge variable is %s, naming it and the build command, with nothing spawned",
    async (_name, env) => {
      const { sdk, launch } = fakeSdk();
      const home = scratchHome();
      const spawnProcess = vi.fn();
      const started = startJcodeInstance({
        home,
        workingDir: home,
        platform: "win32",
        sdk,
        env,
        spawnProcess: spawnProcess as never,
      });
      await expect(started).rejects.toThrow(JCODE_BRIDGE_BINARY_ENV);
      await expect(started).rejects.toThrow(JCODE_BRIDGE_BUILD_COMMAND);
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );
});
