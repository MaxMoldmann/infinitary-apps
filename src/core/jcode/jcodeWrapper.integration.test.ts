import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { scratchDir, socketScratchDir } from "../../../tests/helpers/scratchDirs";
import { AxiChannel } from "../axi/channel";
import { taskOfProgram } from "../placed/groupOwners";
import { readProcesses } from "../placed/processResources";
import { ShellGroups } from "../placed/shellGroups";
import { prepareJcodeHome, writeJcodeSessionEnv } from "./jcodeInstance";

/**
 * Intent (the Jcode sign-in on Claude and Grok): the daemon's HOME is the account home so
 * Jcode reads the account's own provider login, and each session's shell still gets the
 * person's HOME back from the bash wrapper on the daemon's search path.
 */
it("hands the person's HOME back to a session's shell", () => {
  const home = socketScratchDir("jcdw-");
  prepareJcodeHome(home);
  const personal = scratchDir("jcdw-person-");
  const run = spawnSync(`${home}/bin/bash`, ["-c", 'printf %s "$HOME"'], {
    env: { PATH: process.env.PATH ?? "", HOME: home, INFINITARY_HOST_HOME: personal },
    encoding: "utf8",
  });
  expect(run.stdout).toBe(personal);
});

/**
 * The bug report: a Jcode crewmate's own shell was refused by the load line, since the shared
 * daemon starts it and no one told the app whose it is. Real wrapper, task channel and process
 * table; the line's own rule (`taskOfProgram`) says whose the command's program is.
 */
it.skipIf(process.platform === "win32")(
  "shows the app that a session's command is its task's",
  async () => {
    const home = socketScratchDir("jcdw-");
    prepareJcodeHome(home);
    const groups = new ShellGroups();
    const channel = await AxiChannel.open({
      spawner: {
        spawn: () => {
          throw new Error("a shell naming itself starts nothing");
        },
      },
      keysDir: join(scratchDir("jcdw-keys-"), "keys"),
      binDir: resolve("resources/axi-bin"),
      version: "test",
      shellGroups: groups,
    });
    let shell: ChildProcess | undefined;
    try {
      writeJcodeSessionEnv(home, "session-a", channel.grant("task-a", {}));
      // As the daemon runs a call: `bash` from its own search path, leading a new group.
      // The nested `bash` is a script's, which must not ask the app again.
      shell = spawn(`${home}/bin/bash`, ["-c", 'bash -c "sleep 60 & echo \\$!; wait"'], {
        env: { PATH: `${home}/bin:/usr/bin:/bin`, JCODE_HOME: home, JCODE_SESSION_ID: "session-a" },
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const output = shell.stdout;
      if (!output) throw new Error("the shell has no output");
      const [line] = await once(output, "data");
      const rows = await readProcesses();
      if (!rows) throw new Error("the process table could not be read");
      const owner = taskOfProgram(Number(String(line).trim()), rows, {
        shells: (group) => groups.of(group),
      });
      expect(owner).toBe("task-a");
    } finally {
      if (shell?.pid) process.kill(-shell.pid, "SIGKILL");
      channel.close();
    }
  },
);
