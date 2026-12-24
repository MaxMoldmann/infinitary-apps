#!/usr/bin/env node
/**
 * `pnpm dev:restart` (macOS): quits the app this copy's `pnpm dev` runs, as
 * ⌘Q does, waits for that whole run to end, then runs `pnpm dev` here
 * (docs/alpha.md, "Updates from source").
 */
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type ProcessRow = { pid: number; ppid: number; command: string };

/** `pid ppid command` lines, as `ps -axo pid=,ppid=,command=` prints them. */
export function readRows(ps: string): ProcessRow[] {
  return ps.split("\n").flatMap((line) => {
    const read = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return read ? [{ pid: Number(read[1]), ppid: Number(read[2]), command: read[3] as string }] : [];
  });
}

/** One `pnpm dev` run of a copy: the app's main process, and everything that ends with it. */
export type DevRun = { app: number | undefined; pids: number[] };

/**
 * The runs started from the copy at `root`, found by their electron-vite, so
 * an installed app, another copy's run and a test's app are never matched.
 * A run still building has no app yet.
 */
export function devRuns(rows: ProcessRow[], root: string): DevRun[] {
  const vite = `${root}/node_modules/electron-vite/bin/electron-vite.js dev`;
  return rows
    .filter(({ command }) => command.endsWith(vite) || command.includes(`${vite} `))
    .map((builder) => {
      const app = rows.find(
        (row) => row.ppid === builder.pid && /\/Contents\/MacOS\/Electron( |$)/.test(row.command),
      );
      const starter = rows.find(
        (row) => row.pid === builder.ppid && /scripts\/dev\.ts( |$)/.test(row.command),
      );
      return {
        app: app?.pid,
        pids: [app?.pid, builder.pid, starter?.pid].filter((pid) => pid !== undefined),
      };
    });
}

/** Whether `pid` runs under `ancestor`, as a shell the app started does. */
export function runsUnder(rows: ProcessRow[], pid: number, ancestor: number): boolean {
  const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
  for (let at = parents.get(pid); at !== undefined && at > 1; at = parents.get(at))
    if (at === ancestor) return true;
  return false;
}

export type RestartDeps = {
  root: string;
  /** This script's own process. */
  self: number;
  /** A person's terminal holds this script's input. */
  terminal: boolean;
  processes: () => Promise<ProcessRow[]>;
  /** Asks the app to quit; it decides when it has saved enough to end. */
  quit: (app: number) => Promise<void>;
  /** Runs this script again in a new terminal window, which the app does not own. */
  reopen: () => Promise<void>;
  /** `pnpm dev`; its exit code. */
  start: () => Promise<number>;
  say: (line: string) => void;
  wait: (milliseconds: number) => Promise<void>;
};

export const QUIT_LIMIT_MS = 5 * 60_000;
const POLL_MS = 500;

export async function restart(deps: RestartDeps): Promise<number> {
  const rows = await deps.processes();
  const runs = devRuns(rows, deps.root);
  // Without a terminal, or inside the app, this script would end with the app it quits.
  if (!deps.terminal || runs.some(({ app }) => app && runsUnder(rows, deps.self, app))) {
    await deps.reopen();
    deps.say("Restarting in a new Terminal window.");
    return 0;
  }
  if (runs.some(({ app }) => app === undefined)) {
    deps.say("pnpm dev is still starting, so nothing was stopped. Try again once its window shows.");
    return 1;
  }
  for (const { app } of runs) {
    deps.say(`Quitting Infinitary (process ${app}).`);
    await deps.quit(app as number);
  }
  const ending = new Set(runs.flatMap(({ pids }) => pids));
  for (let waited = 0; ; waited += POLL_MS) {
    if (!(await deps.processes()).some(({ pid }) => ending.has(pid))) break;
    if (waited >= QUIT_LIMIT_MS) {
      deps.say("Infinitary is still running, so nothing was forced and pnpm dev was not started.");
      return 1;
    }
    await deps.wait(POLL_MS);
  }
  if (runs.length === 0) deps.say("No pnpm dev from this copy is running.");
  deps.say("Starting pnpm dev.");
  return deps.start();
}

/**
 * The quit event ⌘Q and the Dock send, to one process. A SIGTERM would not
 * do: once a module in the app listens for it, Node can end the app by the
 * signal itself, before it saves its work (src/main/runLife.ts).
 */
export async function quitApp(pid: number): Promise<void> {
  await promisify(execFile)("osascript", [
    "-l",
    "JavaScript",
    "-e",
    `ObjC.import("AppKit");
     const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});
     if (!app.isNil() && !app.terminate) throw new Error("macOS would not ask process ${pid} to quit");`,
  ]);
}

const quoted = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * What `open` gets when it has to start Terminal, which then keeps it: the
 * caller's own variables, an agent's among them, must not reach the app.
 */
const PERSON_VARIABLES = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG"];

/** Terminal runs a `.command` file in the person's own shell. */
async function reopenInTerminal(root: string): Promise<void> {
  const file = join(mkdtempSync(join(tmpdir(), "infinitary-restart-")), "restart.command");
  writeFileSync(
    file,
    `#!/bin/sh\nrm -r -- ${quoted(dirname(file))}\ncd ${quoted(root)} && exec node scripts/dev-restart.ts\n`,
    { mode: 0o700 },
  );
  const env = Object.fromEntries(PERSON_VARIABLES.map((name) => [name, process.env[name]]));
  await promisify(execFile)("/usr/bin/open", ["-a", "Terminal", file], {
    env: { ...env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  });
}

async function main(): Promise<number> {
  if (process.platform !== "darwin") {
    console.error("pnpm dev:restart runs on macOS only.");
    return 1;
  }
  const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
  return restart({
    root,
    self: process.pid,
    terminal: process.stdin.isTTY === true,
    processes: async () =>
      readRows(
        (
          await promisify(execFile)("ps", ["-axww", "-o", "pid=,ppid=,command="], {
            maxBuffer: 16 * 1024 * 1024,
          })
        ).stdout,
      ),
    quit: quitApp,
    reopen: () => reopenInTerminal(root),
    start: () =>
      new Promise((done) => {
        // Ctrl-C reaches `pnpm dev` through the terminal's group; this script only waits for it.
        process.on("SIGINT", () => {});
        const child = spawn("pnpm", ["dev"], { cwd: root, stdio: "inherit" });
        for (const signal of ["SIGTERM", "SIGHUP"] as const)
          process.on(signal, () => child.kill(signal));
        child.once("error", (error) => {
          console.error(String(error));
          done(1);
        });
        child.once("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
      }),
    say: (line) => console.log(`[pnpm dev:restart] ${line}`),
    wait: (milliseconds) => new Promise((done) => setTimeout(done, milliseconds)),
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = await main();
