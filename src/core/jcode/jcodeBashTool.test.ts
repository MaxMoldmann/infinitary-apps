import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { NO_GIT_BASH } from "../jobs/jobManager";
import { windowsBash } from "../pi/windowsBash";
import { processRoots } from "../placed/processRoots";
import { jcodeWindowsBashTool } from "./jcodeBashTool";

const BASH = process.platform === "win32" ? windowsBash() : "/bin/bash";

describe.runIf(BASH)("the app's Git Bash tool for a Windows Jcode session", () => {
  it("runs the command in the session's task shell and working folder, returning exit status and output", async () => {
    const cwd = scratchDir("jcode-win-bash-");
    writeFileSync(join(cwd, "marker.txt"), "working-folder-marker", "utf8");
    const tool = jcodeWindowsBashTool({
      cwd,
      owner: "task-1",
      shell: {
        env: { GIT_AUTHOR_NAME: "Exchange Mate", INFINITARY_AXI_TEST: "task-channel" },
        path: ["/task/bin", "/other"],
      },
      findBash: () => BASH,
    });
    const result = await tool.run({
      command:
        'printf "%s|%s\\n" "$GIT_AUTHOR_NAME" "$INFINITARY_AXI_TEST"; cat marker.txt; printf "\\nboom\\n" >&2; exit 3',
    });
    expect(result.text).toMatch(/^exit 3\n/);
    expect(result.text).toContain("Exchange Mate|task-channel");
    expect(result.text).toContain("working-folder-marker");
    expect(result.text).toContain("boom");
  });

  it("kills the running command tree and resolves at once when the callback's signal aborts", async () => {
    const cwd = scratchDir("jcode-win-bash-abort-");
    const tool = jcodeWindowsBashTool({ cwd, owner: "task-1", findBash: () => BASH });
    const controller = new AbortController();
    const pending = tool.run({ command: "echo $$ > child.pid; sleep 2" }, controller.signal);
    const readPid = () => {
      try {
        return readFileSync(join(cwd, "child.pid"), "utf8").trim();
      } catch {
        return "";
      }
    };
    await vi.waitFor(() => expect(readPid()).not.toBe(""));
    const pid = Number(readPid());
    // The load line reads whose a program is from here.
    expect(processRoots.read().get(pid)).toBe("task-1");
    controller.abort();
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        settleTimer = setTimeout(
          () => reject(new Error("the bash call did not settle after abort")),
          1_000,
        );
      }),
    ]);
    if (settleTimer) clearTimeout(settleTimer);
    expect(result.text).toMatch(/^exit 130 \(cancelled\)\n/);
    if (process.platform !== "win32") {
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 1_000 });
    }
  });
});

describe("a Windows Jcode session whose Bash call is already cancelled", () => {
  it("returns at once without looking for or starting Git Bash", async () => {
    let looked = false;
    const controller = new AbortController();
    controller.abort();
    const tool = jcodeWindowsBashTool({
      cwd: scratchDir("jcode-win-bash-cancelled-"),
      owner: "task-1",
      findBash: () => {
        looked = true;
        return "/bin/bash";
      },
    });
    const result = await tool.run({ command: "echo should-not-run" }, controller.signal);
    expect(result.text).toBe("exit 130 (cancelled)\n(no output)");
    expect(looked).toBe(false);
  });
});

describe("a Windows Jcode session with no Git Bash", () => {
  it("answers with the app's refusal and starts no command", async () => {
    const tool = jcodeWindowsBashTool({
      cwd: scratchDir("jcode-win-bash-none-"),
      owner: "task-1",
      findBash: () => undefined,
    });
    const result = await tool.run({ command: "echo should-not-run" });
    expect(result.text).toBe(NO_GIT_BASH);
    expect(result.text).not.toContain("should-not-run");
  });
});
