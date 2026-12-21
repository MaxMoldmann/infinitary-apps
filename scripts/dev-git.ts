import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

/**
 * The most output one git call may return: a queue's upstream log can run to
 * hundreds of megabytes, so the limit matches the queue's own git calls.
 */
const GIT_OUTPUT_LIMIT = 1024 * 1024 * 1024;

/**
 * Git in the copy, answering its output; `input` becomes its standard input,
 * which the local patch queue's `git patch-id` reads (docs/local-patches.md).
 */
export function gitIn(root: string, args: string[], input?: string): Promise<string> {
  // LC_ALL keeps git's words, above all rerere's "using previous resolution", the same
  // whichever language the person reads.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  if (input === undefined)
    return promisify(execFile)("git", ["-C", root, ...args], { env, maxBuffer: GIT_OUTPUT_LIMIT }).then(
      (answer) => answer.stdout,
    );
  return new Promise((done, fail) => {
    const child = spawn("git", ["-C", root, ...args], { env });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0 ? done(out) : fail(new Error(err.trim() || `git ${args.join(" ")} answered ${code}`)),
    );
    child.stdin.end(input);
  });
}
