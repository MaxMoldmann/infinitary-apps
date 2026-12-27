import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { writeMockClaudeClient } from "../../e2e/mockClaudeClient";
import { scratchDir } from "../../helpers/scratchDirs";

import { leaveProgram } from "./program";

it("makes scratch state and intentionally leaves a program only when asked by the approved cleanup regression", async () => {
  expect(scratchDir("infinitary-fixture-scratch-")).toContain(tmpdir());
  const home = scratchDir("infinitary-fixture-home-");
  const stub = writeMockClaudeClient(home, {
    turns: { baseUrl: "http://127.0.0.1:9", client: process.execPath },
  });
  expect(dirname(stub), "immutable preparation is separate from HOME state").not.toBe(home);
  if (process.env.INFINITARY_FIXTURE_LEAK) {
    const stray = mkdtempSync(join(tmpdir(), process.env.INFINITARY_FIXTURE_LEAK));
    if (process.env.INFINITARY_FIXTURE_SHUT) {
      writeFileSync(join(stray, "output.txt"), "");
      chmodSync(stray, 0o500);
    }
  }
  // The Jcode runtime's short socket-alias folder (runTempRoot.ts,
  // JCODE_SOCKET_ALIAS): a folder named for the user, holding one symlink to
  // a home too long for its socket path. Windows never makes one
  // (jcodeSocketHome returns the home there), and a Windows checkout may not
  // make a symlink, so it gets the folder alone.
  if (process.env.INFINITARY_FIXTURE_JCODE_ALIAS) {
    const alias = join(tmpdir(), `jc-${process.getuid?.() ?? 0}`);
    mkdirSync(alias, { recursive: true });
    if (process.platform !== "win32") symlinkSync(home, join(alias, "0123456789ab"), "dir");
  }

  await leaveProgram(home);
});
