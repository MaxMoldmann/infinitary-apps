import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import { hostPlatform } from "../platform";

/**
 * The Jcode daemon Infinitary runs for itself: one private instance under a
 * home this app owns, never the person's own `~/.jcode`: every connection
 * dials the socket inside our own home, never the default one that would
 * attach to their running Jcode. The plan the captain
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

/**
 * One home for every session of one task under the dev root. A daemon fixes
 * its environment when it launches - its bash carries the task's commit name
 * and command search path - so sessions of different tasks never share a
 * daemon, while a resumed session of one task finds the same store its
 * conversation token names.
 */
export function jcodeTaskHome(devHome: string, owner: string): string {
  // encodeURIComponent keeps a task id with a slash or other separator one folder.
  return join(devHome, encodeURIComponent(owner));
}

/**
 * One home for a bound account's task, nested under its account store so a
 * removed account takes its task stores with it. Only credential and config
 * files are linked into it; sessions, logs and the daemon stay task-private.
 */
export function jcodeAccountTaskHome(accountHome: string, owner: string): string {
  return jcodeTaskHome(join(accountHome, "tasks"), owner);
}

const JCODE_ACCOUNT_CREDENTIAL_FILES = [
  "auth.json",
  "openai-auth.json",
  "antigravity_oauth.json",
  "gemini_oauth.json",
  "google_oauth.json",
  "google_credentials.json",
] as const;

/**
 * Link an account home's credential and config files into a task home, without
 * reading any file's contents: the account store keeps rotation coherent and
 * the task daemon sees its own home, lock and shell. Links are files, never
 * directories, so neither the SDK's cleanup nor a task can traverse into the
 * account store.
 */
export function linkJcodeAccountStore(accountHome: string, taskHome: string): void {
  mkdirSync(taskHome, { recursive: true, mode: 0o700 });
  chmodSync(taskHome, 0o700);
  const linkFile = (source: string, destination: string): void => {
    try {
      const existing = lstatSync(destination);
      if (existing.isSymbolicLink() && readlinkSync(destination) === source) return;
      if (existing.isDirectory()) return;
      unlinkSync(destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    symlinkSync(source, destination, "file");
  };
  const config = join(accountHome, "config.toml");
  if (existsSync(config)) linkFile(config, join(taskHome, "config.toml"));
  for (const name of JCODE_ACCOUNT_CREDENTIAL_FILES) {
    const source = join(accountHome, name);
    if (existsSync(source)) linkFile(source, join(taskHome, name));
  }
  const envDir = join(accountHome, "config", "jcode");
  try {
    for (const entry of readdirSync(envDir, { withFileTypes: true })) {
      if (!entry.name.endsWith(".env")) continue;
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      linkFile(join(envDir, entry.name), join(taskHome, "config", "jcode", entry.name));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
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
  /**
   * This session's own connection to the daemon. The SDK attaches one session
   * and its custom-tool callbacks to a connection, and an attach or create on
   * it clears the callbacks it held, so two sessions never share one.
   */
  client: JcodeClient;
  home: string;
};

export type JcodeInstanceOptions = {
  home: string;
  /** The working copy a session starts in. */
  workingDir: string;
  env?: NodeJS.ProcessEnv;
};

/** The private daemon one home holds: its socket serves a connection per session. */
export type JcodeDaemon = {
  socketPath: string;
  shutdown: () => Promise<void>;
};

const UNIX_SOCKET_PATH_MAX = 99;

/**
 * The path to hand Jcode as its `JCODE_HOME` so its Unix sockets fit the
 * platform path limit. An account's real home under the app's store can exceed
 * macOS's 99-byte `sun_path` limit once `/run/jcode-api.sock` is appended, so a
 * short per-user temporary symlink points at the same 0700 home; state still
 * lives only in the real home, and the binding keeps naming it.
 */
export function jcodeSocketHome(home: string): string {
  if (hostPlatform() === "win32") return home;
  if (Buffer.byteLength(join(home, "run", "jcode-api.sock")) <= UNIX_SOCKET_PATH_MAX) return home;
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const preferred = join(tmpdir(), `jc-${uid}`);
  const fallback = `/tmp/jc-${uid}`;
  const fits = (dir: string) =>
    Buffer.byteLength(join(dir, "000000000000", "run", "jcode-api.sock")) <= UNIX_SOCKET_PATH_MAX;
  const dir = fits(preferred) ? preferred : fallback;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const alias = join(dir, createHash("sha256").update(home).digest("hex").slice(0, 12));
  try {
    const existing = lstatSync(alias);
    if (existing.isSymbolicLink() && readlinkSync(alias) === home) return alias;
    if (existing.isSymbolicLink() || existing.isFile()) unlinkSync(alias);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  symlinkSync(home, alias, "dir");
  return alias;
}

/**
 * Start the private daemon under its home. Provider logins are never
 * inherited: an instance that inherited the person's own sign-ins would spend
 * them from a second runtime the app does not account for, which is step 2's
 * account to give on purpose.
 *
 * Wakes are `external`, so nothing in the instance decides on its own to
 * start a turn; the app owns every turn a crewmate runs.
 */
export async function startJcodeInstance(options: JcodeInstanceOptions): Promise<JcodeDaemon> {
  const sdk = await loadJcodeSdk();
  prepareJcodeHome(options.home);
  const binary = jcodeBinary(sdk, options.env);
  const launched = await sdk.launchInstance({
    jcodeHome: jcodeSocketHome(options.home),
    workingDir: options.workingDir,
    inheritLogins: false,
    inheritStderr: false,
    startupTimeoutMs: 30_000,
    wakeMode: "external",
    ...(binary ? { binary } : {}),
    // The session's own shell (its task's commands) rides the launch's
    // environment, so the crewmate's commit name and command search path
    // reach the bash the daemon runs; telemetry stays off either way.
    env: {
      ...options.env,
      JCODE_NO_TELEMETRY: "1",
      TMPDIR: join(options.home, "tmp"),
    },
  });
  return { socketPath: launched.socketPath, shutdown: () => launched.shutdown() };
}

/** One session's own connection to the daemon's socket, dialled inside our home. */
async function connectJcodeDaemon(daemon: JcodeDaemon): Promise<JcodeClient> {
  const sdk = await loadJcodeSdk();
  return sdk.JcodeClient.connect({ socketPath: daemon.socketPath });
}

type HeldHome =
  | { state: "running"; started: Promise<JcodeDaemon>; holders: number }
  | { state: "stopping"; stopped: Promise<void> };

/**
 * One daemon per home: the SDK's launch clears a running instance's sockets
 * when a second one starts on the same home, so a session on a home another
 * session already holds joins that daemon and only the last holder to let go
 * stops it. A home whose daemon is still stopping stays in the map, so an open
 * arriving meanwhile waits for the stop rather than launching a second daemon
 * on it. Each hold dials its own connection to that daemon, because the SDK
 * keeps one attached session and its custom-tool callbacks per connection.
 */
const heldHomes = new Map<string, HeldHome>();

export async function acquireJcodeInstance(options: JcodeInstanceOptions): Promise<JcodeInstance> {
  for (;;) {
    const held = heldHomes.get(options.home);
    if (held?.state === "stopping") {
      await held.stopped;
      continue;
    }
    if (held) {
      held.holders += 1;
      try {
        const daemon = await held.started;
        return { client: await connectJcodeDaemon(daemon), home: options.home };
      } catch (error) {
        await letGo(options.home, undefined).catch(() => {});
        throw error;
      }
    }
    const started = startJcodeInstance(options);
    const entry: HeldHome = { state: "running", started, holders: 1 };
    heldHomes.set(options.home, entry);
    try {
      return { client: await connectJcodeDaemon(await started), home: options.home };
    } catch (error) {
      await letGo(options.home, undefined).catch(() => {});
      throw error;
    }
  }
}

/** Drop one hold: close this session's connection; the last hold stops the daemon. */
export async function releaseJcodeInstance(instance: JcodeInstance): Promise<void> {
  await letGo(instance.home, instance.client);
}

async function letGo(home: string, client: JcodeClient | undefined): Promise<void> {
  const held = heldHomes.get(home);
  if (held?.state !== "running") {
    await client?.close();
    return;
  }
  held.holders -= 1;
  if (held.holders > 0) {
    await client?.close();
    return;
  }
  const stopped = (async () => {
    await client?.close();
    await (await held.started).shutdown();
  })();
  // Waiters on this home see the stop finish (either way) before they launch a
  // daemon of their own.
  const stopping: HeldHome = {
    state: "stopping",
    stopped: stopped.then(
      () => {},
      () => {},
    ),
  };
  heldHomes.set(home, stopping);
  try {
    await stopped;
  } finally {
    if (heldHomes.get(home) === stopping) heldHomes.delete(home);
  }
}
