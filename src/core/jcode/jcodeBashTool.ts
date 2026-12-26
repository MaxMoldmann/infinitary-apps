import { spawn } from "node:child_process";
import { Type } from "typebox";
import { hostEnv, withTaskShell } from "../hostEnv";
import { killGroup, NO_GIT_BASH } from "../jobs/jobManager";
import { windowsBash } from "../pi/windowsBash";
import { processRoots } from "../placed/processRoots";
import { hostPlatform } from "../platform";
import type { TaskShell } from "../session/session";
import { type BoundTool, boundTool } from "../session/tools";
import { JCODE_TOOL_DEADLINE_MS } from "./jcodeTools";

/** Time left for the callback to return the answer inside Jcode's own 60-second ceiling. */
export const JCODE_WINDOWS_BASH_TIMEOUT_MS = JCODE_TOOL_DEADLINE_MS - 5_000;

/** Keep the tail; a command that prints megabytes keeps its last words. */
const OUTPUT_CAP = 30_000;

/**
 * The app's shell tool for a Jcode coding session on Windows: Jcode's own
 * `bash` runs `cmd.exe` there and never reads the shared daemon's per-session
 * `/bin/sh` wrapper, so it has no task shell environment. This tool runs the
 * same Git Bash a Pi crewmate's commands do, in the session's own task shell
 * and working folder, under the `bash` name the model already uses.
 *
 * Its call is synchronous because Jcode's custom-tool callback has a
 * 60-second ceiling; it stops a command just before that and returns exit
 * 124 rather than letting the daemon report a timed-out callback.
 */
export function jcodeWindowsBashTool(input: {
  cwd: string;
  /** Whose task the command runs for: the load line admits its heavy runs. */
  owner: string;
  shell?: TaskShell;
  findBash?: () => string | undefined;
}): BoundTool {
  // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
  return boundTool({
    name: "bash",
    label: "Bash",
    description:
      "Run a bash command in this task's Git Bash on Windows, with the task's environment from its working folder. Commands must finish within 55 seconds; they cannot run in the background.",
    parameters: Type.Object({
      command: Type.String({ description: "The bash command to run, with bash -c" }),
    }),
    run: (params, signal) =>
      new Promise((resolve) => {
        if (signal?.aborted) {
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          resolve({ text: "exit 130 (cancelled)\n(no output)" });
          return;
        }
        const bash = (input.findBash ?? windowsBash)();
        if (!bash) {
          resolve({ text: NO_GIT_BASH });
          return;
        }
        const env = withTaskShell(hostEnv(), input.shell);
        const windows = hostPlatform() === "win32";
        let output = "";
        let truncated = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let abortListener: (() => void) | undefined;
        const finish = (text: string) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (signal && abortListener) signal.removeEventListener("abort", abortListener);
          resolve({ text });
        };
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(bash, ["-c", params.command], {
            cwd: input.cwd,
            env,
            detached: !windows,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          resolve({ text: `exit 127\n${message}` });
          return;
        }
        // As a Pi crewmate's command is (`jobManager`): the app started it, so
        // the programs under it are the task's.
        if (child.pid) child.once("exit", processRoots.add(child.pid, input.owner));
        const onAbort = () => {
          killGroup({ child, windows }, "SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          const body = output || "(no output)"; // i18n-exempt: tool answer text, served to the model
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          finish(
            `exit 130 (cancelled)\n${body}${truncated ? "\n... (earlier output truncated)" : ""}`,
          );
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          abortListener = onAbort;
          signal.addEventListener("abort", onAbort, { once: true });
        }
        const append = (chunk: Buffer) => {
          output += chunk.toString("utf8");
          if (output.length > OUTPUT_CAP) {
            output = output.slice(-OUTPUT_CAP);
            truncated = true;
          }
        };
        child.stdout?.on("data", append);
        child.stderr?.on("data", append);
        child.on("error", (error) => {
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          finish(`exit 127\n${error.message}`);
        });
        child.on("close", (code, signal) => {
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          const status =
            code !== null ? `exit ${code}` : `exit by signal${signal ? ` ${signal}` : ""}`;
          const body = output || "(no output)"; // i18n-exempt: tool answer text, served to the model
          const tail = truncated ? "\n... (earlier output truncated)" : ""; // i18n-exempt: tool answer text, served to the model
          finish(`${status}\n${body}${tail}`);
        });
        timer = setTimeout(() => {
          killGroup({ child, windows }, "SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          const body = output || "(no output)"; // i18n-exempt: tool answer text, served to the model
          // i18n-exempt: a tool description and its answers are served to the model, never shown to a person
          finish(
            `exit 124 (stopped after ${JCODE_WINDOWS_BASH_TIMEOUT_MS / 1000} seconds)\n${body}${truncated ? "\n... (earlier output truncated)" : ""}`,
          );
        }, JCODE_WINDOWS_BASH_TIMEOUT_MS);
      }),
  });
}
