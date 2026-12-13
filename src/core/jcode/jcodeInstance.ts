import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { isAbsolute, join } from "node:path";
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";
import { endWindowsTreeAndWait, endWindowsTreeSync } from "../tasks/windowsTree";

/**
 * The Jcode daemon Infinitary runs for itself: one private instance under a
 * home this app owns, never the person's own `~/.jcode`.
 * `connect()` is called only on this instance's own socket in its own home,
 * never to attach to a running one. The plan the captain
 * approved on the INA-7 card (2026-12-07) admits it as a second agent
 * runtime behind a dev switch, so nothing here is reached by a packaged
 * build's routing, and the app's own providers, quota reads and accounts
 * stay on Pi (`docs/jcode-client.md`).
 *
 * The runtime comes from the SDK's own optional platform package. Step 5 of
 * that plan ships the binary as an extra resource; until it does, a checkout
 * resolves the package `@1jehuang/jcode-sdk` installs for this machine, and
 * `INFINITARY_JCODE_BINARY` names one elsewhere.
 */

/** The one environment variable a dev checkout sets to admit this runtime. */
export const JCODE_SWITCH_ENV = "INFINITARY_JCODE";

/** Where a developer names the binary themselves, instead of the installed package's. */
export const JCODE_BINARY_ENV = "INFINITARY_JCODE_BINARY";

/**
 * Where a Windows checkout names the standalone harness bridge. The SDK's
 * `launch()` runs `jcode api-bridge`, a subcommand the Windows runtime does
 * not have, so on win32 the app starts the daemon and this bridge itself.
 */
export const JCODE_BRIDGE_BINARY_ENV = "INFINITARY_JCODE_BRIDGE_BINARY";

/** How to build the bridge, from the jcode checkout at the runtime's tag. */
// i18n-exempt: a shell command for a developer, never shown in the window.
export const JCODE_BRIDGE_BUILD_COMMAND =
  'CARGO_BUILD_RUSTC_WRAPPER="" cargo build --release -p jcode-harness-api-server --bin jcode-harness-api-bridge';

/** The dev switch: one value, read at the factories' start and at every session open. */
export function jcodeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[JCODE_SWITCH_ENV] === "1";
}

/**
 * The home a crewmate's dev instance keeps its sessions in, under the app's
 * own `userData`: 0700, and one folder for every role session's conversation
 * lives inside Jcode's own store there. Step 2 gives an account its own home
 * instead; this one belongs to the dev switch alone.
 */
export function jcodeDevHome(userData: string): string {
  return join(userData, "dev", "jcode");
}

/** The SDK, loaded only once the switch has admitted the work (`open` never imports it earlier). */
export type JcodeSdk = typeof import("@1jehuang/jcode-sdk");

export async function loadJcodeSdk(): Promise<JcodeSdk> {
  return await import("@1jehuang/jcode-sdk");
}

/** The executable this instance runs: the checkout's own word, else the SDK's platform package. */
export function jcodeBinary(
  sdk: JcodeSdk,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const named = env[JCODE_BINARY_ENV];
  if (named) return isAbsolute(named) ? named : undefined;
  return sdk.bundledJcodeBinary();
}

/**
 * Prepare a home the daemon may start in: owner-only, telemetry off by both
 * means the runtime reads (the environment and its marker file), and no
 * automatic tool handoff.
 *
 * The 3-second handoff would take a call the app's own tools run - a
 * browser action, a workflow log read - away from the turn and let the model
 * carry on without its result, so this instance turns it off and a call ends
 * where the app's callback does. `config.toml` is written only when the home
 * has none: a test's provider profile and, later, an account's own file
 * already speak for their home.
 */
export function prepareJcodeHome(home: string): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  // The daemon's own temporary files - its background-task folder and whatever
  // else it writes - stay in its home, so they go when the instance does and
  // never land in the computer's shared temp directory.
  mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
  const marker = join(home, "no_telemetry");
  if (!existsSync(marker)) writeFileSync(marker, "");
  const config = join(home, "config.toml");
  if (!existsSync(config)) {
    // i18n-exempt: a comment written into the daemon's own config file, never shown in the window.
    writeFileSync(
      config,
      [
        "# Written by Infinitary for its own private instance; edited only by the app.",
        "[tools]",
        "auto_background_timeout_ms = 0",
        "",
      ].join("\n"),
    );
  }
}

export type JcodeInstance = {
  client: JcodeClient;
  home: string;
  /** Windows only: the daemon and bridge this app spawned, which the SDK does not own. */
  processes?: ChildProcess[];
  endTree?: { wait: (pid: number) => Promise<void>; sync: (pid: number) => void };
  /** The exit handler registered with the processes, removed once they are stopped. */
  reap?: () => void;
};

export type JcodeInstanceOptions = {
  home: string;
  /** The working copy a session starts in. */
  workingDir: string;
  env?: NodeJS.ProcessEnv;
  /** Injected by tests; the real platform decides otherwise. */
  platform?: NodeJS.Platform;
  /** Injected by tests; the real SDK is loaded otherwise. */
  sdk?: JcodeSdk;
  spawnProcess?: typeof spawn;
  /** Injected by tests; ends a process tree on Windows, waiting or at exit. */
  endTree?: { wait: (pid: number) => Promise<void>; sync: (pid: number) => void };
};

/**
 * The settings every instance runs with, whichever way it is started.
 * `JCODE_NO_AUTO_UPDATE` is set here, not left to the SDK: its 1.3.0 launch
 * sets it and its 1.2.0 launch does not, and a private home looks out of date
 * to the runtime, which would restart itself mid-session.
 */
function instanceEnv(home: string): Record<string, string> {
  return { JCODE_NO_TELEMETRY: "1", JCODE_NO_AUTO_UPDATE: "1", TMPDIR: join(home, "tmp") };
}

/**
 * Start the private instance and hand back its connected client. Provider
 * logins are never inherited: an instance that inherited the person's own
 * sign-ins would spend them from a second runtime the app does not account
 * for, which is step 2's account to give on purpose.
 *
 * Wakes are `external`, so nothing in the instance decides on its own to
 * start a turn; the app owns every turn a crewmate runs.
 */
export async function startJcodeInstance(options: JcodeInstanceOptions): Promise<JcodeInstance> {
  const sdk = options.sdk ?? (await loadJcodeSdk());
  prepareJcodeHome(options.home);
  if ((options.platform ?? hostPlatform()) === "win32") {
    return await startWindowsInstance(sdk, options);
  }
  const client = await sdk.JcodeClient.launch({
    jcodeHome: options.home,
    workingDir: options.workingDir,
    inheritLogins: false,
    inheritStderr: false,
    startupTimeoutMs: 30_000,
    wakeMode: "external",
    ...(jcodeBinary(sdk, options.env) ? { binary: jcodeBinary(sdk, options.env) } : {}),
    env: instanceEnv(options.home),
  });
  return { client, home: options.home };
}

/** The bridge executable a Windows start needs, or the error that names how to get one. */
function bridgeBinary(env: NodeJS.ProcessEnv): string {
  const named = env[JCODE_BRIDGE_BINARY_ENV];
  if (named && isAbsolute(named) && existsSync(named) && statSync(named).isFile()) return named;
  // i18n-exempt: a developer-facing error for the dev switch, never shown in the window.
  throw new Error(
    `Jcode on Windows needs the standalone bridge: set ${JCODE_BRIDGE_BINARY_ENV} to the absolute path of jcode-harness-api-bridge.exe ` +
      `(${named ? `"${named}" is not a file` : "it is not set"}). ` +
      `Build it in the jcode checkout at the runtime's tag: ${JCODE_BRIDGE_BUILD_COMMAND}`,
  );
}

/** Dial the endpoint once; true when something accepts. A pipe never shows up as a file on Windows. */
function accepts(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(endpoint);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitUntilAccepting(
  endpoint: string,
  child: ChildProcess,
  what: string,
  stderr: () => string,
): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      // i18n-exempt: a developer-facing error, never shown in the window.
      throw new Error(`${what} exited during startup (code ${child.exitCode}): ${stderr().trim()}`);
    }
    if (await accepts(endpoint)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  // i18n-exempt: a developer-facing error, never shown in the window.
  throw new Error(
    `${what} did not accept connections at ${endpoint} within ${STARTUP_TIMEOUT_MS} ms`,
  );
}

const STARTUP_TIMEOUT_MS = 30_000;

/** Kill a process and everything it started; the daemon spawns helpers a plain kill leaves behind. */
function killTree(child: ChildProcess, end: (pid: number) => Promise<void>): Promise<void> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null) return Promise.resolve();
  return end(pid);
}

/**
 * Windows has no `jcode api-bridge`, so the app runs the two programs the
 * SDK's launch would: the daemon (`serve`), then the standalone bridge between
 * the harness socket and the daemon's. Both are named pipes there, so
 * readiness is a dial of the pipe the SDK itself dials, never a file check.
 */
async function startWindowsInstance(
  sdk: JcodeSdk,
  options: JcodeInstanceOptions,
): Promise<JcodeInstance> {
  const env = options.env ?? process.env;
  // Checked before anything is spawned, so a missing bridge leaves no daemon behind.
  const bridge = bridgeBinary(env);
  const daemonBinary = jcodeBinary(sdk, env) ?? "jcode";
  const run = options.spawnProcess ?? spawn;
  const end = options.endTree ?? { wait: endWindowsTreeAndWait, sync: endWindowsTreeSync };
  const runtimeDir = join(options.home, "run");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const apiSocket = join(runtimeDir, "jcode-api.sock");
  const legacySocket = join(runtimeDir, "jcode.sock");
  const processes: ChildProcess[] = [];
  const stderrOf = new Map<ChildProcess, string>();
  const start = (binary: string, args: string[]): ChildProcess => {
    const child = run(binary, args, {
      cwd: options.workingDir,
      env: hostEnv({
        JCODE_HOME: options.home,
        JCODE_RUNTIME_DIR: runtimeDir,
        JCODE_SOCKET: legacySocket,
        JCODE_API_SOCKET: apiSocket,
        JCODE_WAKE_MODE: "external",
        ...instanceEnv(options.home),
        // Windows programs read TEMP and TMP, not TMPDIR.
        TEMP: join(options.home, "tmp"),
        TMP: join(options.home, "tmp"),
      }),
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    stderrOf.set(child, "");
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrOf.set(child, `${stderrOf.get(child)}${chunk.toString()}`.slice(-4000));
    });
    child.once("error", (error) => stderrOf.set(child, String(error)));
    processes.push(child);
    return child;
  };
  // The SDK's launch() reaps its daemon when this process exits; the processes
  // started here need the same, or a crash leaves them holding their pipes.
  const reap = () => {
    for (const child of processes) {
      if (child.pid !== undefined && child.exitCode === null) end.sync(child.pid);
    }
  };
  process.once("exit", reap);
  try {
    const daemon = start(daemonBinary, ["--no-update", "serve"]);
    // i18n-exempt: a developer-facing name in the startup error, never shown in the window.
    await waitUntilAccepting(
      sdk.transportEndpoint(legacySocket),
      daemon,
      "the Jcode daemon",
      () => stderrOf.get(daemon) ?? "",
    );
    const bridgeProcess = start(bridge, [apiSocket, legacySocket]);
    // i18n-exempt: a developer-facing name in the startup error, never shown in the window.
    await waitUntilAccepting(
      sdk.transportEndpoint(apiSocket),
      bridgeProcess,
      "the Jcode bridge",
      () => stderrOf.get(bridgeProcess) ?? "",
    );
    const client = await sdk.JcodeClient.connect({ socketPath: apiSocket });
    return { client, home: options.home, processes, endTree: end, reap };
  } catch (error) {
    process.removeListener("exit", reap);
    await Promise.all(processes.map((child) => killTree(child, end.wait)));
    throw error;
  }
}

/** Stop the instance and wait for its daemon to be gone. */
export async function stopJcodeInstance(instance: JcodeInstance): Promise<void> {
  await instance.client.close();
  if (instance.reap) process.removeListener("exit", instance.reap);
  const wait = instance.endTree?.wait ?? endWindowsTreeAndWait;
  await Promise.all((instance.processes ?? []).map((child) => killTree(child, wait)));
}
