import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { NO_GIT_BASH } from "../jobs/jobManager";
import { windowsBash } from "../pi/windowsBash";
import { jcodeWindowsBashTool } from "./jcodeBashTool";

const BASH = process.platform === "win32" ? windowsBash() : "/bin/bash";

describe.runIf(BASH)("the app's Git Bash tool for a Windows Jcode session", () => {
  it("runs the command in the session's task shell and working folder, returning exit status and output", async () => {
    const cwd = scratchDir("jcode-win-bash-");
    writeFileSync(join(cwd, "marker.txt"), "working-folder-marker", "utf8");
    const tool = jcodeWindowsBashTool({
      cwd,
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
});

describe("a Windows Jcode session with no Git Bash", () => {
  it("answers with the app's refusal and starts no command", async () => {
    const tool = jcodeWindowsBashTool({
      cwd: scratchDir("jcode-win-bash-none-"),
      findBash: () => undefined,
    });
    const result = await tool.run({ command: "echo should-not-run" });
    expect(result.text).toBe(NO_GIT_BASH);
    expect(result.text).not.toContain("should-not-run");
  });
});
