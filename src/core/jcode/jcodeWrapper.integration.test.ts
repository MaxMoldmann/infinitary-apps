import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { scratchDir, socketScratchDir } from "../../../tests/helpers/scratchDirs";
import { prepareJcodeHome } from "./jcodeInstance";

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
