import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { gitIn } from "../scripts/dev-git.ts";
import { scratchDir } from "./helpers/scratchDirs";

const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

// The most output execFile returned before the starter's git was raised to 1 GiB.
const OLD_OUTPUT_LIMIT = 16 * 1024 * 1024;

describe("the starter's git in the copy", () => {
  it("returns a log longer than the old 16 MiB limit, as the queue's own git does", async () => {
    const root = scratchDir("infinitary-dev-git-");
    run(root, "init", "--quiet", "--initial-branch=main");
    // One line of 20 MiB: the log's patch alone is longer than the old limit.
    writeFileSync(join(root, "big.txt"), `${"x".repeat(20 * 1024 * 1024)}\n`);
    run(root, "add", "big.txt");
    run(
      root,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--quiet",
      "-m",
      "large",
    );
    const log = await gitIn(root, ["log", "--no-merges", "-p", "HEAD"]);
    expect(log.length).toBeGreaterThan(OLD_OUTPUT_LIMIT);
  });
});
