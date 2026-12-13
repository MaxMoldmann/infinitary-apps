import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { type JcodeSdk, startJcodeInstance, stopJcodeInstance } from "./jcodeInstance";

/**
 * Where the instance starts differently: Windows has no `jcode api-bridge`,
 * so the app starts the daemon and the standalone bridge itself; every other
 * platform keeps the SDK's `launch()` (the Windows route's plan, task JCOD-6).
 * The two Windows start cases that need real processes run in the contract
 * suite (`jcodeSession.contract.integration.test.ts`).
 */

const servers: Server[] = [];

function scratchHome(): string {
  return scratchDir("jcode-instance-");
}

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

/** Where a socket path is dialled in these tests: a pipe on Windows, a short socket file elsewhere. */
function endpointOf(path: string): string {
  const name = `${basename(dirname(dirname(path)))}-${basename(path)}`;
  return process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join("/tmp", name);
}

function listenOn(path: string): Promise<void> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    server.listen(endpointOf(path), resolve);
  });
}

type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: null;
  stderr: EventEmitter;
};

function fakeChild(pid: number, exitCode: number | null = null, stderr = ""): FakeChild {
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode,
    signalCode: null,
    stderr: new EventEmitter(),
  });
  if (stderr) setImmediate(() => child.stderr.emit("data", Buffer.from(stderr)));
  return child;
}

function fakeSdk() {
  const client = { close: vi.fn(async () => {}) };
  const launch = vi.fn(async () => client);
  const connect = vi.fn(async () => client);
  const sdk = {
    JcodeClient: { launch, connect },
    bundledJcodeBinary: () => "/runtime/jcode",
    transportEndpoint: endpointOf,
  } as unknown as JcodeSdk;
  return { sdk, launch, connect, client };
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
    // SDK 1.3.0's launch sets this itself; 1.2.0's does not, and a private home looks out of date to the runtime.
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ env: expect.objectContaining({ JCODE_NO_AUTO_UPDATE: "1" }) }),
    );
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it.each([
    ["unset", {}],
    [
      "naming a missing file",
      { INFINITARY_JCODE_BRIDGE_BINARY: join(tmpdir(), "no-such-bridge.exe") },
    ],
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
      await expect(started).rejects.toThrow("INFINITARY_JCODE_BRIDGE_BINARY");
      await expect(started).rejects.toThrow(
        'CARGO_BUILD_RUSTC_WRAPPER="" cargo build --release -p jcode-harness-api-server --bin jcode-harness-api-bridge',
      );
      expect(spawnProcess).not.toHaveBeenCalled();
      expect(launch).not.toHaveBeenCalled();
    },
  );

  describe("on Windows, with the daemon and bridge faked", () => {
    function setup() {
      const home = scratchHome();
      const bridge = join(home, "jcode-harness-api-bridge.exe");
      writeFileSync(bridge, "");
      const api = join(home, "run", "jcode-api.sock");
      const legacy = join(home, "run", "jcode.sock");
      const endTree = { wait: vi.fn(async (_pid: number) => {}), sync: vi.fn() };
      const exitHandlers = process.listenerCount("exit");
      return { home, bridge, api, legacy, endTree, exitHandlers, ...fakeSdk() };
    }

    it("spawns the daemon then the bridge with the instance's own sockets and temp folder, and stops both trees", async () => {
      const t = setup();
      await listenOn(t.legacy);
      await listenOn(t.api);
      const daemon = fakeChild(101);
      const bridge = fakeChild(102);
      const spawnProcess = vi.fn().mockReturnValueOnce(daemon).mockReturnValueOnce(bridge);
      const instance = await startJcodeInstance({
        home: t.home,
        workingDir: t.home,
        platform: "win32",
        sdk: t.sdk,
        env: { INFINITARY_JCODE_BRIDGE_BINARY: t.bridge },
        spawnProcess: spawnProcess as never,
        endTree: t.endTree,
      });
      const [daemonBinary, daemonArgs, daemonOptions] = spawnProcess.mock.calls[0] ?? [];
      expect(daemonBinary).toBe("/runtime/jcode");
      expect(daemonArgs).toEqual(["--no-update", "serve"]);
      expect(daemonOptions.env).toMatchObject({
        JCODE_HOME: t.home,
        JCODE_RUNTIME_DIR: join(t.home, "run"),
        JCODE_SOCKET: t.legacy,
        JCODE_API_SOCKET: t.api,
        JCODE_NO_AUTO_UPDATE: "1",
        TEMP: join(t.home, "tmp"),
        TMP: join(t.home, "tmp"),
      });
      expect(spawnProcess.mock.calls[1]?.slice(0, 2)).toEqual([t.bridge, [t.api, t.legacy]]);
      expect(t.connect).toHaveBeenCalledWith({ socketPath: t.api });

      await stopJcodeInstance(instance);
      expect(t.client.close).toHaveBeenCalled();
      expect(t.endTree.wait.mock.calls.map(([pid]) => pid).sort()).toEqual([101, 102]);
      expect(process.listenerCount("exit")).toBe(t.exitHandlers);
    });

    it("reaps only the processes still alive when the app exits, and stops reaping after stop", async () => {
      const t = setup();
      await listenOn(t.legacy);
      await listenOn(t.api);
      const daemon = fakeChild(101);
      const bridge = fakeChild(102);
      const before = new Set(process.listeners("exit"));
      const instance = await startJcodeInstance({
        home: t.home,
        workingDir: t.home,
        platform: "win32",
        sdk: t.sdk,
        env: { INFINITARY_JCODE_BRIDGE_BINARY: t.bridge },
        spawnProcess: vi.fn().mockReturnValueOnce(daemon).mockReturnValueOnce(bridge) as never,
        endTree: t.endTree,
      });
      const reap = process.listeners("exit").find((listener) => !before.has(listener));
      expect(reap).toBeDefined();
      bridge.exitCode = 0;
      reap?.(0);
      expect(t.endTree.sync.mock.calls).toEqual([[101]]);

      await stopJcodeInstance(instance);
      expect(process.listeners("exit")).not.toContain(reap);
    });

    it("reports the daemon's stderr when it exits during startup, and never starts the bridge", async () => {
      const t = setup();
      const spawnProcess = vi.fn().mockReturnValueOnce(fakeChild(101, 2, "no such home"));
      await expect(
        startJcodeInstance({
          home: t.home,
          workingDir: t.home,
          platform: "win32",
          sdk: t.sdk,
          env: { INFINITARY_JCODE_BRIDGE_BINARY: t.bridge },
          spawnProcess: spawnProcess as never,
          endTree: t.endTree,
        }),
      ).rejects.toThrow(/daemon exited during startup \(code 2\)/);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
      expect(process.listenerCount("exit")).toBe(t.exitHandlers);
    });

    it("kills the daemon when the bridge fails to start", async () => {
      const t = setup();
      await listenOn(t.legacy);
      const spawnProcess = vi
        .fn()
        .mockReturnValueOnce(fakeChild(101))
        .mockReturnValueOnce(fakeChild(102, 1));
      await expect(
        startJcodeInstance({
          home: t.home,
          workingDir: t.home,
          platform: "win32",
          sdk: t.sdk,
          env: { INFINITARY_JCODE_BRIDGE_BINARY: t.bridge },
          spawnProcess: spawnProcess as never,
          endTree: t.endTree,
        }),
      ).rejects.toThrow(/bridge exited during startup/);
      expect(t.endTree.wait.mock.calls.map(([pid]) => pid)).toEqual([101]);
      expect(t.connect).not.toHaveBeenCalled();
      expect(process.listenerCount("exit")).toBe(t.exitHandlers);
    });
  });
});
