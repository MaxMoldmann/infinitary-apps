import { type ChildProcess, spawn } from "node:child_process";
import { hostEnv } from "../hostEnv";
import { hostPlatform } from "../platform";

/**
 * Jcode's own subscription sign-ins, run as Jcode's CLI in the account's
 * home (`docs/jcode-client.md`, "Signing in"). The app only relays what the
 * CLI prints: an address, a one-time code, and the person's pasted code. It
 * never reads the credential Jcode saves, never runs `auth import` and never
 * brings another client's login in.
 */

/** The longest a device-code approval may take before the child is stopped. */
export const JCODE_DEVICE_WAIT_MS = 15 * 60_000;
export const ADDRESS_WAIT_MS = 60_000;
export const CODE_EXCHANGE_WAIT_MS = 60_000;
const KILL_GRACE_MS = 2_000;
const MAX_OUTPUT = 64 * 1024;

/**
 * The environment a Jcode child runs with: the search path to find its own
 * helpers, and nothing else of the host's. HOME is the account's own home,
 * so a login another client keeps for the person is out of reach, and
 * telemetry is off.
 */
export function jcodeChildEnv(
  home: string,
  host: NodeJS.ProcessEnv = hostEnv(),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: host.PATH ?? host.Path ?? "",
    HOME: home,
    JCODE_HOME: home,
    JCODE_NO_TELEMETRY: "1",
  };
  if (hostPlatform() === "win32") {
    env.USERPROFILE = home;
    for (const key of ["SystemRoot", "windir", "ComSpec", "PATHEXT"]) {
      const value = host[key];
      if (value) env[key] = value;
    }
  }
  return env;
}

export type JcodeChildResult = { code: number | null; stdout: string; aborted: boolean };

export type JcodeChildHandle = {
  child: ChildProcess;
  /** Resolves once the child has exited, with what it printed. */
  done: Promise<JcodeChildResult>;
  /** What the child has printed so far, last 64 KiB. */
  output: () => string;
  /** Stop the child: SIGTERM, then SIGKILL after a short grace. */
  kill: () => void;
};

/** Start one Jcode CLI command in the account's home; stdout is read as it arrives. */
export function startJcode(
  binary: string,
  args: readonly string[],
  home: string,
  onOutput?: (text: string) => void,
): JcodeChildHandle {
  const child = spawn(binary, [...args], {
    cwd: home,
    env: jcodeChildEnv(home),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdout = "";
  let killed = false;
  const take = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stdout = (stdout + text).slice(-MAX_OUTPUT);
    onOutput?.(stdout);
  };
  child.stdout?.on("data", take);
  // Some sign-ins print their address to stderr.
  child.stderr?.on("data", take);
  let timer: NodeJS.Timeout | undefined;
  const kill = () => {
    if (child.exitCode !== null || killed) return;
    killed = true;
    child.kill("SIGTERM");
    timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, KILL_GRACE_MS);
    timer.unref();
  };
  const done = new Promise<JcodeChildResult>((resolve) => {
    child.once("error", () => resolve({ code: null, stdout, aborted: killed }));
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, aborted: killed });
    });
  });
  return { child, done, output: () => stdout, kill };
}

const ADDRESS = /https?:\/\/[^\s"'<>)\]]+/;
const CODE = /\b[A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+\b/;

/** The first web address a sign-in printed, or undefined. */
export function addressIn(text: string): string | undefined {
  return ADDRESS.exec(text)?.[0].replace(/[.,;]+$/, "");
}

/** The one-time code a device sign-in printed: a dash-joined group of capitals and digits. */
export function deviceCodeIn(text: string): string | undefined {
  const labelled = /code\W{0,3}\s*([A-Z0-9]{4,12}(?:-[A-Z0-9]{3,12})?)/i.exec(text);
  const found = CODE.exec(text)?.[0] ?? labelled?.[1];
  return found?.toUpperCase();
}

/** Wait until the child prints what `ready` finds, exits, or the wait runs out. */
export function waitForOutput<T>(
  handle: JcodeChildHandle,
  ready: (stdout: string) => T | undefined,
  waitMs: number,
  signal?: AbortSignal,
): Promise<{ found: T } | { found?: undefined; result?: JcodeChildResult }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { found: T } | { found?: undefined; result?: JcodeChildResult }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const check = () => {
      const found = ready(handle.output());
      if (found !== undefined) finish({ found });
    };
    const onAbort = () => finish({});
    const timer = setTimeout(() => finish({}), waitMs);
    const poll = setInterval(check, 100);
    signal?.addEventListener("abort", onAbort, { once: true });
    void handle.done.then((result) => {
      const found = ready(result.stdout);
      finish(found !== undefined ? { found } : { result });
    });
  });
}
