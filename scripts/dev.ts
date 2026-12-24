#!/usr/bin/env node
/**
 * `pnpm dev`: runs the app from this copy through its starter
 * (`scripts/dev-starter.ts`; docs/alpha.md, "Updates from source"), which
 * stays as electron-vite's parent so the app's Update and restart can move
 * the copy forward and start it again. Words after `pnpm dev` go to
 * electron-vite, as they did when `pnpm dev` ran it directly.
 *
 * The programs it starts take this terminal's own environment, as
 * electron-vite did when `pnpm dev` started it: a person starts this from a
 * shell, so there is no login environment to read in its place.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_STARTER_VARIABLE } from "../src/core/update/devStarter.ts";
import { DEV_SERVER_PORT } from "./dev-port.ts";
import { runDevStarter } from "./dev-starter.ts";
import { gitIn } from "./dev-git.ts";
import { LOCKFILE_INSTALL } from "./local-patches.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const session = mkdtempSync(join(tmpdir(), "infinitary-dev-"));
const extra = process.argv.slice(2);

/**
 * pnpm itself, as the running pnpm named it: its script through Node, or a
 * standalone pnpm directly. Without that name, the pnpm on the search path,
 * through the shell on Windows, where it is a .cmd file.
 */
const execPath = process.env.npm_execpath;
const pnpm: [string, string[]] = !execPath
  ? ["pnpm", []]
  : /\.[cm]?js$/.test(execPath)
    ? [process.execPath, [execPath]]
    : [execPath, []];
const viaShell = !execPath && process.platform === "win32";

let stopping = false;
let child: ReturnType<typeof spawn> | undefined;

function run(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = root,
): Promise<number> {
  return new Promise((done) => {
    const started = spawn(file, args, { cwd, env, stdio: "inherit", shell: viaShell && file === "pnpm" });
    child = started;
    started.once("error", (error) => {
      console.error(String(error));
      done(1);
    });
    started.once("exit", (code, signal) => {
      if (child === started) child = undefined;
      done(code ?? (signal ? 1 : 0));
    });
  });
}

// Ctrl-C reaches every program in the terminal's group, the app included, so
// the starter only stops starting it again; a stop sent to the starter
// alone is passed on to what it runs.
process.on("SIGINT", () => {
  stopping = true;
});
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    stopping = true;
    child?.kill(signal);
  });


/** True when something accepts connections on `host`:`port`. */
function listening(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port });
    const finish = (busy: boolean) => {
      socket.destroy();
      done(busy);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** True while another dev session's server holds the port, on either loopback address. */
async function portBusy(): Promise<boolean> {
  return (await listening("127.0.0.1", DEV_SERVER_PORT)) || (await listening("::1", DEV_SERVER_PORT));
}

let code = 1;
try {
  code = await runDevStarter({
    root,
    session,
    git: (args, input) => gitIn(root, args, input),
    install: () => run(pnpm[0], [...pnpm[1], "install", "--frozen-lockfile"]),
    lockfile: () => run(pnpm[0], [...pnpm[1], ...LOCKFILE_INSTALL]),
    prepare: () => run(pnpm[0], [...pnpm[1], "run", "predev"]),
    prepareAt: (at) => run(pnpm[0], [...pnpm[1], "run", "predev"], process.env, at),
    portBusy,
    start: (updates, at = root) =>
      run(
        process.execPath,
        [join(at, "node_modules/electron-vite/bin/electron-vite.js"), "dev", ...extra],
        updates ? { ...process.env, [DEV_STARTER_VARIABLE]: session } : process.env,
        at,
      ),
    say: (line) => console.log(`[pnpm dev] ${line}`),
    stopping: () => stopping,
  });
} finally {
  rmSync(session, { recursive: true, force: true });
}
process.exit(code);
