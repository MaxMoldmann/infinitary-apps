import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { hostEnv } from "../hostEnv";

function taskkill(pid: number): { file: string; args: string[] } {
  const root = process.env.SystemRoot ?? "C:\\Windows";
  return { file: join(root, "System32", "taskkill.exe"), args: ["/F", "/T", "/PID", String(pid)] };
}

/** Ends a program and every program under it on Windows, by force; `fallback` where taskkill cannot start. */
export function endWindowsTree(pid: number, fallback: () => void): void {
  const { file, args } = taskkill(pid);
  const kill = spawn(file, args, { env: hostEnv(), stdio: "ignore", windowsHide: true });
  kill.once("error", fallback);
}

/** The same kill, resolved once taskkill has finished (or could not start), so a caller can wait for the tree to be gone. */
export function endWindowsTreeAndWait(pid: number): Promise<void> {
  const { file, args } = taskkill(pid);
  return new Promise((resolve) => {
    const kill = spawn(file, args, { env: hostEnv(), stdio: "ignore", windowsHide: true });
    kill.once("error", () => resolve());
    kill.once("exit", () => resolve());
  });
}

/** The same kill, blocking: an exit handler cannot await. */
export function endWindowsTreeSync(pid: number): void {
  const { file, args } = taskkill(pid);
  spawnSync(file, args, { env: hostEnv(), stdio: "ignore", windowsHide: true });
}
