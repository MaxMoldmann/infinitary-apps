import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, readlink, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { JcodeClient } from "@1jehuang/jcode-sdk";
import { hostEnv } from "../hostEnv";
import { FIRSTMATE_MAX_OUTPUT_TOKENS } from "../orchestrator/seat";
import { hostPlatform } from "../platform";
import { jcodeAllOutputCaps } from "./jcodeProviders";

/**
 * The Jcode daemon Infinitary runs for itself: one private instance under a
 * home this app owns, never the person's own `~/.jcode`: every connection
 * dials the socket inside our own home, never the default one that would
 * attach to their running Jcode. The plan the captain
 * approved on the INA-7 card (2026-12-07) admits it as a second agent
 * runtime, and the captain's later words (2026-12-25) make it the runtime
 * every agent runs on: the switch below is the one way back, in an
 * unpackaged checkout (`docs/jcode-client.md`).
 *
 * The runtime is a local install: `INFINITARY_JCODE_BINARY` names it, else the
 * `vendor/jcode` tree, else the person's installed `jcode` on their PATH. The
 * SDK's platform package is not installed and never a fallback.
 */

/**
 * The environment variable that turns the Jcode runtime off in an unpackaged
 * checkout: `0` runs the app without it, exactly as it ran before the runtime
 * joined it. Every other value, an unset one included, runs Jcode.
 */
export const JCODE_SWITCH_ENV = "INFINITARY_JCODE";

/** Where a checkout names the installed Jcode binary by an absolute path. */
export const JCODE_BINARY_ENV = "INFINITARY_JCODE_BINARY";

/** Where this build keeps its Jcode tree, from the host's own location facts. */
export type JcodeBinaryLocation = {
  readonly projectRoot?: string;
  /** Whether the person's installed `jcode` on their login PATH may serve. */
  readonly installed?: boolean;
};

function isExecutable(filePath: string, platform: NodeJS.Platform): boolean {
  if (!existsSync(filePath)) return false;
  if (platform === "win32") return true;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The switch for an unpackaged checkout: one value, read at the factories'
 * start. Only the exact `0` turns the runtime off, so a copy that sets
 * nothing runs Jcode, and one that means to keep it off says so.
 */
export function jcodeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[JCODE_SWITCH_ENV] !== "0";
}

/** Whether this build admits Jcode: never a packaged build (rev-21), a checkout whose switch is not `0`. */
export function jcodeAdmitted(packaged: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  return !packaged && jcodeEnabled(env);
}

/**
 * The home a crewmate's dev instance keeps its sessions in, under the app's
 * own `userData`: 0700, and one folder for every role session's conversation
 * lives inside Jcode's own store there. Step 2 gives an account its own home
 * instead; this one belongs to a session that carries none.
 */
export function jcodeDevHome(userData: string): string {
  return join(userData, "dev", "jcode");
}

/**
 * One home for the seat and its crewmates on an account or under the dev
 * root: Jcode's swarm state and file-touch tracking live in the daemon for
 * one home, so seat and crewmates share a daemon and a home instead of each
 * task keeping its own. An account's home sits under its own store; the dev
 * switch uses `jcodeDevHome`.
 */
export function jcodeDaemonHome(devHome: string, accountHome?: string): string {
  return accountHome ?? devHome;
}

/**
 * The swarm id a daemon home's sessions join. It is derived from the home
 * so every seat and crewmate on that home is in one swarm, and a resumed
 * conversation rejoins the same swarm after a restart.
 */
export function jcodeSwarmId(home: string): string {
  return `infinitary-${createHash("sha256").update(home).digest("hex").slice(0, 16)}`;
}

/** The SDK, loaded only once the switch has admitted the work (`open` never imports it earlier). */
export type JcodeSdk = typeof import("@1jehuang/jcode-sdk");

export async function loadJcodeSdk(): Promise<JcodeSdk> {
  return await import("@1jehuang/jcode-sdk");
}

/**
 * The executable this instance runs: `INFINITARY_JCODE_BINARY` when it names an
 * absolute path, else the vendored tree, else the installed `jcode` on the
 * login PATH. No path means do not launch.
 */
export function jcodeBinary(
  env: NodeJS.ProcessEnv = process.env,
  location?: JcodeBinaryLocation,
  platform: NodeJS.Platform = hostPlatform(),
  arch: string = process.arch,
): string | undefined {
  const binaryName = platform === "win32" ? "jcode.exe" : "jcode";
  const chip = arch === "arm64" ? "arm64" : "x64";
  const named = env[JCODE_BINARY_ENV];
  if (named) return isAbsolute(named) ? named : undefined;
  if (location) {
    const vendored = join(
      location.projectRoot ?? process.cwd(),
      "vendor",
      "jcode",
      `${platform}-${chip}`,
      binaryName,
    );
    if (isExecutable(vendored, platform)) return vendored;
  }
  if (location?.installed) {
    for (const folder of (hostEnv().PATH ?? "").split(delimiter)) {
      if (!isAbsolute(folder)) continue;
      const found = join(folder, binaryName);
      if (isExecutable(found, platform)) return found;
    }
  }
  return undefined;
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
  // One daemon serves the seat and its crewmates, so its environment is
  // fixed once: a per-session bash wrapper sources the session's own shell
  // file (below) when `/bin/bash` is spawned through this home's `bin`.
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  mkdirSync(join(home, "session-env"), { recursive: true, mode: 0o700 });
  const wrapper = join(bin, "bash");
  if (!existsSync(wrapper) || readFileSync(wrapper, "utf8") !== JCODE_BASH_WRAPPER) {
    writeFileSync(wrapper, JCODE_BASH_WRAPPER, { mode: 0o755 });
    chmodSync(wrapper, 0o755);
  }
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

/**
 * Variables of the person's own shell that would point the private daemon at
 * their Jcode home or serve a session from their provider keys, in any letter case since Windows names are case-insensitive. The SDK merges
 * `options.env` after its own `JCODE_HOME`, so a host value would win.
 */
const HOST_LOGIN_VARIABLE =
  /^(JCODE_(HOME|RUNTIME_DIR)|(OPENAI|ANTHROPIC|OPENROUTER|XAI|GROK|GEMINI|GOOGLE)_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/i;

export function withoutHostLogins(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !HOST_LOGIN_VARIABLE.test(name)),
  );
}

/**
 * Wraps the shell Jcode's bash tool spawns. The daemon's environment is
 * fixed at launch, but one daemon now holds the seat and its crewmates:
 * before handing the call to `/bin/bash`, the wrapper sources the file
 * written for this call's Jcode session (`writeJcodeSessionEnv`), so the
 * task's commit name, AXI channel and command search path reach its own
 * bash and never another task's.
 */
// i18n-exempt: shell code written into a shared daemon's wrapper, never shown in the window.
const JCODE_BASH_WRAPPER = `#!/bin/sh
# Infinitary per-session shell environment for a shared Jcode daemon.
# The daemon's HOME is the account home, so a session's shell gets the person's back.
if [ -n "$INFINITARY_HOST_HOME" ]; then
  HOME="$INFINITARY_HOST_HOME"
  export HOME
fi
if [ -n "$JCODE_SESSION_ID" ] && [ -n "$JCODE_HOME" ]; then
  env_file="$JCODE_HOME/session-env/$JCODE_SESSION_ID.env"
  if [ -f "$env_file" ]; then
    . "$env_file"
  fi
fi
exec /bin/bash "$@"
`;

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Write one Jcode session's shell environment for the shared daemon's bash
 * wrapper. The file lives under the daemon home's private `session-env`
 * folder and is named by the daemon's session id; it overrides only this
 * session's shell variables and prepends this session's search path.
 */
export function writeJcodeSessionEnv(
  home: string,
  sessionId: string,
  shell: { env: Readonly<Record<string, string>>; path: readonly string[] } | undefined,
): void {
  if (!shell || !/^[A-Za-z0-9_.-]+$/.test(sessionId)) return;
  const dir = join(home, "session-env");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lines: string[] = [];
  for (const [key, value] of Object.entries(shell.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push(`export ${key}=${shellQuote(value)}`);
  }
  // i18n-exempt: a shell assignment written into a session's private env file, never shown in the window.
  if (shell.path.length > 0)
    lines.push(`export PATH=${shellQuote(shell.path.join(delimiter))}:"$PATH"`);
  const file = join(dir, `${sessionId}.env`);
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** Drop one session's shell file when its session lets go of the shared daemon. */
export function removeJcodeSessionEnv(home: string, sessionId: string | undefined): void {
  if (!sessionId || !/^[A-Za-z0-9_.-]+$/.test(sessionId)) return;
  try {
    unlinkSync(join(home, "session-env", `${sessionId}.env`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
  /**
   * Where this build keeps the vendored tree. Absent, only an absolute
   * `INFINITARY_JCODE_BINARY` names the binary.
   */
  binaryLocation?: JcodeBinaryLocation;
};

/** The private daemon one home holds: its socket serves a connection per session. */
export type JcodeDaemon = {
  socketPath: string;
  shutdown: () => Promise<void>;
};

const UNIX_SOCKET_PATH_MAX = 99;

/**
 * Drop the aliases in a socket-alias folder whose home is gone. The folder
 * sits in the computer's shared temporary directory and is never removed, so
 * an entry would otherwise collect there for every home ever used.
 *
 * An alias whose home still exists stays: a daemon running under it keeps
 * being dialled through that path until it stops, and the home outlives the
 * daemon that bound the socket inside it.
 *
 * Every call here uses the asynchronous form, since a new synchronous file
 * reference on the main thread is what this project refuses
 * (`scripts/main-thread-waits.ts`).
 */
async function removeStaleSocketAliases(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const alias = join(dir, name);
    try {
      if (!(await lstat(alias)).isSymbolicLink()) continue;
      // Read the target as this folder's own link, so a relative one is not
      // judged against whatever directory the app happens to run in.
      const target = resolve(dir, await readlink(alias));
      try {
        await stat(target);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") await unlink(alias);
      }
    } catch {
      // Another process removed or replaced the entry; leave it to whoever owns it now.
    }
  }
}

/**
 * The path to hand Jcode as its `JCODE_HOME` so its Unix sockets fit the
 * platform path limit. An account's real home under the app's store can exceed
 * macOS's 99-byte `sun_path` limit once `/run/jcode-api.sock` is appended, so a
 * short per-user temporary symlink points at the same 0700 home; state still
 * lives only in the real home, and the binding keeps naming it.
 */
export async function jcodeSocketHome(home: string): Promise<string> {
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
  await removeStaleSocketAliases(dir);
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
  const binary = jcodeBinary(options.env, options.binaryLocation);
  // Omitting `binary` makes launchInstance select the npm-bundled platform package.
  if (!binary) {
    throw new Error(
      "Jcode binary was not found. Install jcode on your PATH, or set INFINITARY_JCODE_BINARY to an absolute path.",
    );
  }
  prepareJcodeHome(options.home);
  // Jcode loads a checkout's saved cloud environment before every bash call
  // and refuses any symlink on the way to JCODE_HOME; the short socket home
  // below can be a symlink and macOS `/tmp` and `/var` are too, so the daemon
  // keeps its state under the canonical real path while its sockets stay on
  // the short one passed to launchInstance.
  const canonicalHome = realpathSync(options.home);
  const base = { ...withoutHostLogins(hostEnv()), ...options.env };
  const path = [join(options.home, "bin"), base.PATH]
    .filter((entry): entry is string => Boolean(entry))
    .join(delimiter);
  const launched = await sdk.launchInstance({
    jcodeHome: await jcodeSocketHome(options.home),
    workingDir: options.workingDir,
    inheritLogins: false,
    inheritStderr: false,
    startupTimeoutMs: 30_000,
    wakeMode: "external",
    binary,
    // One daemon holds the seat and its crewmates, so this environment is
    // the daemon's, not a task's: the wrapper on PATH overlays each
    // session's own shell, and the swarm id joins them in one swarm so
    // messaging and file-touch notices work between them. Telemetry and
    // memory extraction stay off either way.
    env: {
      ...base,
      JCODE_HOME: canonicalHome,
      // Jcode reads a provider's own login file (Grok's under $HOME/.grok)
      // from HOME, so the daemon's HOME is the account home and never the
      // person's, whose terminal logins would otherwise serve the session.
      // The bash wrapper hands the person's HOME back to each session's shell.
      ...(base.HOME ? { INFINITARY_HOST_HOME: base.HOME } : {}),
      HOME: options.home,
      ...(hostPlatform() === "win32" ? { USERPROFILE: options.home } : {}),
      PATH: path,
      JCODE_NO_TELEMETRY: "1",
      JCODE_MEMORY_ENABLED: "0",
      JCODE_SWARM_ENABLED: "1",
      JCODE_SWARM_ID: jcodeSwarmId(options.home),
      // The daemon fixes the provider output cap at launch; an account
      // operation may start the shared daemon before the seat, so the seat's
      // bound is always present unless a caller names its own.
      ...Object.fromEntries(
        Object.entries(jcodeAllOutputCaps(FIRSTMATE_MAX_OUTPUT_TOKENS)).map(([name, value]) => [
          name,
          base[name] ?? value,
        ]),
      ),
      TMPDIR: join(options.home, "tmp"),
    },
  });
  return { socketPath: launched.socketPath, shutdown: () => launched.shutdown() };
}

const DAEMON_CONNECT_GRACE_MS = 2_000;
const DAEMON_CONNECT_RETRY_MS = 25;

/** A refusal from a socket file that exists but whose bridge has not listened yet. */
function isConnectRefused(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; cause?: unknown };
  const cause = candidate.cause as { code?: unknown } | null | undefined;
  return candidate.code === "connect_failed" && cause?.code === "ECONNREFUSED";
}

/** One session's own connection to the daemon's socket, dialled inside our home. */
async function connectJcodeDaemon(daemon: JcodeDaemon): Promise<JcodeClient> {
  const sdk = await loadJcodeSdk();
  // The SDK returns once the bridge's socket file exists, a moment before the
  // listener accepts; a dial that lands in that gap gets ECONNREFUSED. Retry
  // only that refusal and only briefly, so a bridge that never listens fails.
  const deadline = Date.now() + DAEMON_CONNECT_GRACE_MS;
  for (;;) {
    try {
      return await sdk.JcodeClient.connect({ socketPath: daemon.socketPath });
    } catch (error) {
      if (!isConnectRefused(error) || Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, DAEMON_CONNECT_RETRY_MS));
    }
  }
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

/** Whether a running or stopping daemon still holds this home, so retention waits to write it. */
export function jcodeHomeInUse(home: string): boolean {
  return heldHomes.has(home);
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
