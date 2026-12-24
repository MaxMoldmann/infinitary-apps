/**
 * `pnpm dev:restart`. Intent, the user's ask: a script that gracefully ends
 * the running Infinitary process and then runs `pnpm dev`.
 */
import { describe, expect, it } from "vitest";
import {
  devRuns,
  QUIT_LIMIT_MS,
  type RestartDeps,
  readRows,
  restart,
} from "../scripts/dev-restart";

// `ps -axo pid=,ppid=,command=` on a Mac running `pnpm dev`, the home folder renamed.
const COPY = "/Users/dev/infinitary-apps";
const ELECTRON = `${COPY}/node_modules/.pnpm/electron@43.10.1/node_modules/electron/dist/Electron.app/Contents`;
const RUNNING = `
27487 27486 -zsh
40341 27487 pnpm dev
40377 40345 node scripts/dev.ts
40396 40377 /opt/homebrew/Cellar/node/26.15.1_2/bin/node ${COPY}/node_modules/electron-vite/bin/electron-vite.js dev
40397 40396 ${COPY}/node_modules/.pnpm/@esbuild+darwin-arm64@0.25.12/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.25.12 --ping
40473 40396 ${ELECTRON}/MacOS/Electron .
40474 40473 ${ELECTRON}/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper --type=gpu-process
29869 40473 /Users/dev/.local/bin/claude --output-format stream-json
`;
const OTHERS = `
501 1 /Applications/Infinitary.app/Contents/MacOS/Infinitary
600 599 node /Users/dev/other-copy/node_modules/electron-vite/bin/electron-vite.js dev
601 600 /Users/dev/other-copy/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron .
700 699 ${ELECTRON}/MacOS/Electron ${COPY} --user-data-dir=/tmp/journey
`;

/** A restart whose process list is `readings`, one per look, the last one repeating. */
function stage(readings: string[], over: Partial<RestartDeps> = {}) {
  const did: string[] = [];
  let look = 0;
  const deps: RestartDeps = {
    root: COPY,
    self: 900,
    terminal: true,
    processes: async () => readRows(readings[Math.min(look++, readings.length - 1)] as string),
    quit: async (app) => void did.push(`quit ${app}`),
    reopen: async () => void did.push("reopen"),
    start: async () => {
      did.push(`start after look ${look}`);
      return 0;
    },
    say: () => {},
    wait: async () => {},
    ...over,
  };
  return { deps, did };
}

describe("pnpm dev:restart", () => {
  it("matches only the run of its own copy", () => {
    expect(devRuns(readRows(RUNNING + OTHERS), COPY)).toEqual([
      { app: 40473, pids: [40473, 40396, 40377] },
    ]);
  });

  it("quits the app and starts pnpm dev only once the whole run has ended", async () => {
    const starterLeft = "40377 40345 node scripts/dev.ts\n";
    const { deps, did } = stage([RUNNING + OTHERS, RUNNING, starterLeft, OTHERS]);
    expect(await restart(deps)).toBe(0);
    expect(did).toEqual(["quit 40473", "start after look 4"]);
  });

  it("starts nothing while the app has not ended", async () => {
    let waited = 0;
    const { deps, did } = stage([RUNNING], {
      wait: async (ms) => {
        waited += ms;
      },
    });
    expect(await restart(deps)).toBe(1);
    expect(did).toEqual(["quit 40473"]);
    expect(waited).toBe(QUIT_LIMIT_MS);
  });

  it.each([
    ["from a shell the app started", `${RUNNING}900 29869 node scripts/dev-restart.ts\n`, true],
    ["with no terminal", RUNNING, false],
  ])("hands over to a new terminal window, quitting nothing, %s", async (_, rows, terminal) => {
    const { deps, did } = stage([rows], { terminal });
    expect(await restart(deps)).toBe(0);
    expect(did).toEqual(["reopen"]);
  });

  it("stops nothing while pnpm dev is still building", async () => {
    const building = RUNNING.split("\n")
      .filter((line) => !line.startsWith("40473") && !line.startsWith("40474"))
      .join("\n");
    const { deps, did } = stage([building]);
    expect(await restart(deps)).toBe(1);
    expect(did).toEqual([]);
  });

  it("starts pnpm dev when nothing from this copy is running", async () => {
    const { deps, did } = stage([OTHERS]);
    expect(await restart(deps)).toBe(0);
    expect(did).toEqual(["start after look 2"]);
  });
});
