import type { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { choosePresenceReading, presenceWatch } from "./presence";

// The figures' loops stop while nobody can see the screen (docs/renderer.md,
// "When the figures can be seen"), and a locked screen marks no window
// hidden, so an app started on one has to read the lock itself. On a Mac,
// Electron's idle state reads a lock already in place as "idle", so the app
// reads the console session's own flag.

/** The console session's entry as `ioreg -n Root -d1` prints it on a locked Mac, names left out. */
const LOCKED_SESSION =
  '    |   "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionSystemSafeBoot"=No,"kCGSessionLoginDoneKey"=Yes,"kCGSSessionGroupIDKey"=20,"CGSSessionScreenLockedTime"=3943934983,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionSecureInputPID"=202,"kCGSSessionLoginwindowSafeLogin"=No})\n';

const monitor = vi.hoisted(() => ({ emitter: null as EventEmitter | null }));
const ioreg = vi.hoisted(() => ({
  answer: null as ((error: Error | null, out: string) => void) | null,
}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  const emitter = new EventEmitter();
  monitor.emitter = emitter;
  return {
    powerMonitor: Object.assign(emitter, {
      getSystemIdleState: () => "idle",
      getSystemIdleTime: () => 0,
    }),
    systemPreferences: { subscribeWorkspaceNotification: () => 0, subscribeNotification: () => 0 },
  };
});
vi.mock("node:child_process", () => ({
  execFile: (_file: string, _args: string[], _options: unknown, done: typeof ioreg.answer) => {
    ioreg.answer = done;
  },
}));
vi.mock("../core/hostEnv", () => ({ hostEnv: () => ({}) }));
vi.mock("../core/platform", () => ({ hostPlatform: () => "darwin" }));
vi.mock("./windowsDisplay", () => ({ watchWindowsDisplay: () => () => undefined }));

it("counts nobody present when the app starts on a locked Mac, until it is unlocked", () => {
  choosePresenceReading(false);
  const watch = presenceWatch();
  ioreg.answer?.(null, LOCKED_SESSION);
  expect(watch.presence()).toEqual({ away: true, watched: true });
  monitor.emitter?.emit("unlock-screen");
  expect(watch.presence()).toEqual({ away: false, watched: true });
});
