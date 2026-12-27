import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  abortQueue,
  backQueue,
  conflictQueue,
  continueQueue,
  dropQueue,
  execGit,
  LOCKFILE_INSTALL,
  type QueueDeps,
  runCommand,
  saveQueue,
  statusQueue,
  updateQueue,
} from "../scripts/local-patches.ts";
import {
  itemPaths,
  queueDigest,
  queueDir,
  readQueue,
  readQueueState,
} from "../src/core/update/localPatches";
import { scratchDir } from "./helpers/scratchDirs";

// INA-20's approved plan (the captain's "Both now"): a copy run from source
// keeps its own changes as named patches in local-patches/ and applies them
// again after each update, naming the item and its file when one does not
// come across and putting the copy back exactly when it cannot.
// Fixture: real throwaway git repositories - a project where it lives (a bare
// repository), the person's own clone, and the tool over the clone's own git.
// Completion: the commits, files and state the tool leaves in the clone.

// Real git in throwaway repositories: the tool's own work, measured at about a second a case.
vi.setConfig({ testTimeout: 30_000 });

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};
const run = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV, stdio: "pipe" }).trim();

/** A copy on main following where the project lives, with a change of its own not yet saved. */
function copyWithOwnChange(files: Record<string, string> = { "own.txt": "mine\n" }) {
  const base = scratchDir("infinitary-local-patches-");
  const seed = join(base, "seed");
  run(base, "init", "--quiet", "--initial-branch=main", seed);
  writeFileSync(join(seed, "README.md"), "one\ntwo\nthree\n");
  writeFileSync(join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  run(seed, "add", ".");
  run(seed, "commit", "--quiet", "-m", "first");
  const remote = join(base, "remote.git");
  run(base, "clone", "--quiet", "--bare", seed, remote);
  const copy = join(base, "copy");
  run(base, "clone", "--quiet", remote, copy);
  // `git am` in the copy commits under its own config: the unit environment carries no identity.
  run(copy, "config", "user.name", "Test");
  run(copy, "config", "user.email", "test@example.invalid");
  const start = run(copy, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(join(copy, path), text);
    run(copy, "add", path);
    run(copy, "commit", "--quiet", "-m", `my ${path}`);
  }
  /** A newer commit where the project lives, in the files it names. */
  const advance = (changed: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(changed)) writeFileSync(join(seed, path), text);
    run(seed, "add", "-A");
    run(seed, "commit", "--quiet", "-m", message);
    run(seed, "push", "--quiet", remote, "main");
    return run(seed, "rev-parse", "HEAD");
  };
  return { base, seed, remote, copy, start, advance };
}

/** The tool over a real copy, with stand-ins for install and the proving commands. */
function tool(copy: string, options: { install?: number; prove?: Record<string, number> } = {}) {
  const said: string[] = [];
  const ran: string[] = [];
  const installs: number[] = [];
  const deps: QueueDeps = {
    root: copy,
    git: execGit(copy),
    install: async () => {
      installs.push(1);
      return options.install ?? 0;
    },
    prove: async (command) => {
      ran.push(command);
      return options.prove?.[command] ?? 0;
    },
    say: (line) => said.push(line),
  };
  return { deps, said, ran, installs };
}

const saved = (copy: string, over: { name?: string; intent?: string; prove?: string } = {}) =>
  saveQueue(tool(copy).deps, {
    name: over.name ?? "jcode-runtime",
    intent: over.intent ?? "run model sessions through Jcode",
    prove: over.prove ?? "",
    retires: "when the Jcode runtime merges upstream",
  });

describe("the local patch queue", () => {
  it("saves the copy's own commits as one named item, kept out of git", async () => {
    const { copy } = copyWithOwnChange({
      "own.txt": "mine\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\nimporters: {}\n",
    });
    const answer = await saved(copy);
    expect(answer).toMatchObject({ ok: true, name: "jcode-runtime", file: "01-jcode-runtime" });
    const queue = readQueue(copy);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      name: "jcode-runtime",
      intent: "run model sessions through Jcode",
      files: ["own.txt", "pnpm-lock.yaml"],
      retires: "when the Jcode runtime merges upstream",
      packages: true,
    });
    // The lockfile's hunk is never carried: the tool regenerates it instead.
    expect(
      readFileSync(join(copy, "local-patches/items/01-jcode-runtime.patch"), "utf8"),
    ).not.toContain("pnpm-lock.yaml");
    // The folder is the copy's own business, so no tracked file changes.
    expect(readFileSync(join(copy, ".git/info/exclude"), "utf8")).toContain("local-patches/");
    expect(run(copy, "status", "--porcelain", "--untracked-files=all")).toBe("");
    expect(readQueueState(copy)?.good).toMatchObject({ head: run(copy, "rev-parse", "HEAD") });
  });

  it("numbers a saved item after the highest in the queue, past a gap and a duplicate", async () => {
    // A save numbered by how many items the queue holds writes a number inside the queue whenever a
    // number is missing or doubled: its patch then applies before the item whose commits it sits on,
    // and the next save takes that number again.
    const { copy } = copyWithOwnChange({ "own.txt": "mine\n" });
    expect(await saved(copy, { name: "dev-port-in-use-message" })).toMatchObject({
      ok: true,
      file: "01-dev-port-in-use-message",
    });
    const items = join(copy, "local-patches/items");
    renameSync(
      join(items, "01-dev-port-in-use-message.patch"),
      join(items, "23-dev-port-in-use-message.patch"),
    );
    renameSync(
      join(items, "01-dev-port-in-use-message.json"),
      join(items, "23-dev-port-in-use-message.json"),
    );
    // A second item sharing that number, as a hand-tended queue had.
    cpSync(
      join(items, "23-dev-port-in-use-message.patch"),
      join(items, "23-merge-way-setting.patch"),
    );
    cpSync(
      join(items, "23-dev-port-in-use-message.json"),
      join(items, "23-merge-way-setting.json"),
    );
    writeFileSync(join(copy, "port.txt"), "port\n");
    run(copy, "add", "port.txt");
    run(copy, "commit", "--quiet", "-m", "my port.txt");
    const answer = await saved(copy, { name: "jcode-port" });
    expect(answer).toMatchObject({ ok: true, name: "jcode-port", file: "24-jcode-port" });
    // It applies last: every item before it, in the order the queue applies them.
    expect(itemPaths(copy).map((item) => item.name)).toEqual([
      "23-dev-port-in-use-message",
      "23-merge-way-setting",
      "24-jcode-port",
    ]);
  });

  it("saves a commit whose patch is larger than 64 MB", async () => {
    // Generated bundles in a commit's history make a patch this large: PR 1060's is about 150 MB,
    // and the save's git output is read whole, so its buffer must hold the patch.
    const bundle = "x".repeat(70 * 1024 * 1024);
    const { copy } = copyWithOwnChange({ "bundle.generated.js": bundle });
    const answer = await saved(copy, { name: "large-bundle" });
    expect(answer).toMatchObject({ ok: true, name: "large-bundle", file: "01-large-bundle" });
    expect(readQueue(copy)[0]?.files).toEqual(["bundle.generated.js"]);
    expect(statSync(join(copy, "local-patches/items/01-large-bundle.patch")).size).toBeGreaterThan(
      64 * 1024 * 1024,
    );
  });

  it("keeps a blank context line at the end of a saved patch, so the item applies", async () => {
    // A hunk that ends in a blank context line ends its patch in a line holding one space;
    // trimming the output drops it and git refuses the patch as corrupt.
    const { base, copy, remote, start } = copyWithOwnChange({ "doc.md": "alpha\nbeta\n\n" });
    writeFileSync(join(copy, "doc.md"), "ALPHA\nbeta\n\n");
    run(copy, "add", "doc.md");
    run(copy, "commit", "--quiet", "-m", "shout the first line");
    expect(await saved(copy, { name: "blank-context" })).toMatchObject({ ok: true });
    const check = join(base, "check");
    run(base, "clone", "--quiet", remote, check);
    run(check, "checkout", "--quiet", start);
    run(check, "am", "-3", "--quiet", join(copy, "local-patches/items/01-blank-context.patch"));
    expect(readFileSync(join(check, "doc.md"), "utf8")).toBe("ALPHA\nbeta\n\n");
  });

  it("applies the item on the newer upstream commit and runs its proving command", async () => {
    const { copy, advance } = copyWithOwnChange();
    await saved(copy, { prove: "test -f own.txt" });
    const control = tool(copy);
    const target = advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    const answer = await updateQueue(control.deps);
    expect(answer).toMatchObject({ ok: true, applied: ["jcode-runtime"], packages: false });
    expect(control.ran).toEqual(["test -f own.txt"]);
    expect(run(copy, "rev-parse", "HEAD~1")).toBe(target);
    expect(readFileSync(join(copy, "own.txt"), "utf8")).toBe("mine\n");
    expect(readQueueState(copy)).toMatchObject({ phase: "idle", good: { upstream: target } });
  });

  it("stops naming the item, its file and its intent, and abort puts the copy back exactly", async () => {
    const { copy, advance } = copyWithOwnChange({
      "package.json": '{\n  "name": "x",\n  "mine": true\n}\n',
    });
    await saved(copy);
    const before = run(copy, "rev-parse", "HEAD");
    const digest = queueDigest(copy);
    const control = tool(copy);
    advance({ "package.json": '{\n  "name": "x",\n  "theirs": true\n}\n' }, "upstream package");
    const stopped = await updateQueue(control.deps);
    expect(stopped).toMatchObject({
      ok: false,
      reason: "conflict",
      name: "jcode-runtime",
      files: ["package.json"],
      intent: "run model sessions through Jcode",
    });
    expect(readQueueState(copy)).toMatchObject({
      phase: "stopped",
      stopped: { name: "jcode-runtime" },
    });
    expect(await abortQueue(control.deps)).toMatchObject({ ok: true });
    expect(run(copy, "rev-parse", "HEAD")).toBe(before);
    expect(run(copy, "status", "--porcelain", "--untracked-files=no")).toBe("");
    expect(readQueueState(copy)).toMatchObject({ phase: "idle", saved: null });
    // The queue is the only state: it is exactly what it was before the update.
    expect(queueDigest(copy)).toBe(digest);
  });

  it("names the upstream commit that already carries an item and skips it", async () => {
    const { copy, seed, remote } = copyWithOwnChange();
    await saved(copy);
    // Upstream makes the same change itself, so git's patch id matches the item's.
    writeFileSync(join(seed, "own.txt"), "mine\n");
    run(seed, "add", "own.txt");
    run(seed, "commit", "--quiet", "-m", "the same change, upstream");
    run(seed, "push", "--quiet", remote, "main");
    const carrying = run(seed, "rev-parse", "HEAD");
    const control = tool(copy);
    const answer = await updateQueue(control.deps);
    expect(answer).toMatchObject({
      ok: true,
      applied: [],
      retired: [{ name: "jcode-runtime", commit: carrying }],
    });
    expect(run(copy, "rev-parse", "HEAD")).toBe(carrying);
    expect(await statusQueue(control.deps)).toMatchObject({ lines: expect.any(Array) });
    expect((await statusQueue(tool(copy).deps)).lines.join("\n")).toContain(
      `Upstream already carries it, in ${carrying.slice(0, 7)}.`,
    );
  });

  it("puts the copy back when an item's proving command fails", async () => {
    const { copy, advance } = copyWithOwnChange();
    await saved(copy, { prove: "pnpm test:jcode" });
    const before = run(copy, "rev-parse", "HEAD");
    advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    const control = tool(copy, { prove: { "pnpm test:jcode": 1 } });
    const answer = await updateQueue(control.deps);
    expect(answer).toMatchObject({ ok: false, reason: "prove", name: "jcode-runtime" });
    expect(run(copy, "rev-parse", "HEAD")).toBe(before);
    expect(readQueueState(copy)).toMatchObject({ phase: "idle", saved: null });
  });

  it("continues a stopped item once its conflict is resolved, and back returns to the good state", async () => {
    const { copy, advance } = copyWithOwnChange({
      "package.json": '{\n  "name": "x",\n  "mine": true\n}\n',
    });
    await saved(copy);
    const control = tool(copy);
    advance({ "package.json": '{\n  "name": "x",\n  "theirs": true\n}\n' }, "upstream package");
    expect(await updateQueue(control.deps)).toMatchObject({ ok: false, reason: "conflict" });
    const good = run(copy, "rev-parse", "HEAD");
    // The person resolves it the way they resolve any conflict, then continues.
    writeFileSync(
      join(copy, "package.json"),
      '{\n  "name": "x",\n  "mine": true,\n  "theirs": true\n}\n',
    );
    run(copy, "add", "package.json");
    const resumed = await continueQueue(control.deps);
    expect(resumed).toMatchObject({ ok: true, to: expect.any(String) });
    // The stopped item changes packages, so continue regenerates the lockfile too.
    expect(control.installs).toHaveLength(1);
    expect(readFileSync(join(copy, "package.json"), "utf8")).toContain("theirs");
    const after = run(copy, "rev-parse", "HEAD");
    expect(after).not.toBe(good);
    // back puts the copy at the last state an update finished in - here the resume's own.
    expect(await backQueue(control.deps)).toMatchObject({ ok: true });
    expect(run(copy, "rev-parse", "HEAD")).toBe(after);
  });

  it("carries a conflict git remembered without a second stop", async () => {
    const { copy, advance } = copyWithOwnChange({
      "package.json": '{\n  "name": "x",\n  "mine": true\n}\n',
    });
    await saved(copy);
    const control = tool(copy);
    const before = run(copy, "rev-parse", "HEAD");
    advance({ "package.json": '{\n  "name": "x",\n  "theirs": true\n}\n' }, "upstream package");
    expect(await updateQueue(control.deps)).toMatchObject({ ok: false, reason: "conflict" });
    // The person resolves it once and continues; rerere records the resolution.
    writeFileSync(
      join(copy, "package.json"),
      '{\n  "name": "x",\n  "mine": true,\n  "theirs": true\n}\n',
    );
    run(copy, "add", "package.json");
    expect(await continueQueue(control.deps)).toMatchObject({ ok: true });
    // The same update from the same start meets the same conflict, which rerere settles.
    run(copy, "reset", "--hard", before);
    expect(await updateQueue(control.deps)).toMatchObject({
      ok: true,
      applied: ["jcode-runtime"],
    });
    expect(readFileSync(join(copy, "package.json"), "utf8")).toContain("theirs");
  });

  it("names a stopped conflict and the continue step in one command", async () => {
    const { copy, advance } = copyWithOwnChange({
      "package.json": '{\n  "name": "x",\n  "mine": true\n}\n',
    });
    await saved(copy);
    const control = tool(copy);
    advance({ "package.json": '{\n  "name": "x",\n  "theirs": true\n}\n' }, "upstream package");
    expect(await updateQueue(control.deps)).toMatchObject({ ok: false, reason: "conflict" });
    const said = (await conflictQueue(control.deps)).lines.join("\n");
    expect(said).toContain("jcode-runtime");
    expect(said).toContain("package.json");
    expect(said).toContain("pnpm local:patches continue");
  });

  it("drops one item and applies the rest", async () => {
    const { copy, advance } = copyWithOwnChange({ "own.txt": "mine\n" });
    await saved(copy, { name: "own-runner" });
    writeFileSync(join(copy, "second.txt"), "also mine\n");
    run(copy, "add", "second.txt");
    run(copy, "commit", "--quiet", "-m", "my second");
    await saved(copy, { name: "second-concern" });
    expect(readQueue(copy).map((item) => item.name)).toEqual(["own-runner", "second-concern"]);
    const target = advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    // The copy updates first, so both items sit on the new commit before one is retired.
    expect(await updateQueue(tool(copy).deps)).toMatchObject({
      ok: true,
      applied: ["own-runner", "second-concern"],
    });
    const dropped = await dropQueue(tool(copy).deps, "own-runner");
    expect(dropped).toMatchObject({ ok: true, applied: ["second-concern"] });
    expect(readQueue(copy).map((item) => item.name)).toEqual(["second-concern"]);
    expect(run(copy, "rev-parse", "HEAD~1")).toBe(target);
    expect(existsSync(join(copy, "own.txt"))).toBe(false);
    expect(readFileSync(join(copy, "second.txt"), "utf8")).toBe("also mine\n");
    expect(readQueueState(copy)?.good).toMatchObject({ upstream: target });
  });

  it("runs the update the same way when the queue folder is copied aside and put back", async () => {
    const { copy, advance } = copyWithOwnChange();
    await saved(copy);
    const queue = join(copy, "local-patches");
    const aside = join(copy, "..", "queue-aside");
    cpSync(queue, aside, { recursive: true });
    const digest = queueDigest(copy);
    const first = await updateQueue(tool(copy).deps);
    expect(first).toMatchObject({ ok: true, applied: ["jcode-runtime"] });
    // The queue is the only state: its folder put back makes the next update carry it again.
    rmSync(queue, { recursive: true, force: true });
    cpSync(aside, queue, { recursive: true });
    expect(queueDigest(copy)).toBe(digest);
    const target = advance({ "README.md": "one\ntwo\nthree\nfour\nfive\n" }, "upstream five");
    expect(await updateQueue(tool(copy).deps)).toMatchObject({
      ok: true,
      applied: ["jcode-runtime"],
    });
    expect(readFileSync(join(copy, "README.md"), "utf8")).toContain("five");
    expect(run(copy, "rev-parse", "HEAD~1")).toBe(target);
  });
  it("goes back when a resumed update cannot read upstream's log, rather than carrying nothing", async () => {
    const { copy, advance } = copyWithOwnChange({
      "package.json": '{\n  "name": "x",\n  "mine": true\n}\n',
    });
    await saved(copy);
    const control = tool(copy);
    advance({ "package.json": '{\n  "name": "x",\n  "theirs": true\n}\n' }, "upstream package");
    expect(await updateQueue(control.deps)).toMatchObject({ ok: false, reason: "conflict" });
    writeFileSync(
      join(copy, "package.json"),
      '{\n  "name": "x",\n  "mine": true,\n  "theirs": true\n}\n',
    );
    run(copy, "add", "package.json");
    // The recorded upstream commit is gone, so the rest of the update cannot read its log.
    const stopped = readQueueState(copy);
    if (!stopped?.saved) throw new Error("the stopped update recorded no saved state");
    writeFileSync(
      join(queueDir(copy), "state.json"),
      `${JSON.stringify({ ...stopped, saved: { ...stopped.saved, upstream: "0".repeat(40) } }, null, 2)}\n`,
    );
    const answer = await continueQueue(control.deps);
    expect(answer).toMatchObject({ ok: false, reason: "move" });
    expect(answer).toMatchObject({
      message: expect.stringContaining("could not read the upstream commits"),
    });
    expect(run(copy, "rev-parse", "HEAD")).toBe(stopped.saved.head);
  });

  it("says in the status that upstream's log cannot be read, instead of failing", async () => {
    const { copy } = copyWithOwnChange({ "own.txt": "mine\n" });
    await saved(copy, { name: "own-runner" });
    const state = readQueueState(copy);
    if (!state?.good) throw new Error("the save recorded no good state");
    writeFileSync(
      join(queueDir(copy), "state.json"),
      `${JSON.stringify({ ...state, good: { ...state.good, upstream: "0".repeat(40) } }, null, 2)}\n`,
    );
    const status = await statusQueue(tool(copy).deps);
    expect(status.lines.join("\n")).toContain("Upstream's commits could not be read");
  });

  it("records the commit the copy is built on, not the fetched tip it does not hold", async () => {
    const { copy, start, advance } = copyWithOwnChange();
    await saved(copy);
    advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    run(copy, "fetch", "--quiet");
    const head = run(copy, "rev-parse", "HEAD");
    expect(await updateQueue(tool(copy).deps, { to: "HEAD" })).toMatchObject({ ok: true });
    expect(readQueueState(copy)?.good).toEqual({ upstream: start, head });
    writeFileSync(join(copy, "other.txt"), "also mine\n");
    run(copy, "add", "other.txt");
    run(copy, "commit", "--quiet", "-m", "my other.txt");
    expect(await saved(copy, { name: "other" })).toMatchObject({ ok: true });
    expect(readQueueState(copy)?.good?.upstream).toBe(start);
  });

  it("drops onto the commit the copy holds when the record names one it does not", async () => {
    const { copy, start, advance } = copyWithOwnChange();
    await saved(copy);
    const tip = advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    run(copy, "fetch", "--quiet");
    const state = readQueueState(copy);
    writeFileSync(
      join(queueDir(copy), "state.json"),
      JSON.stringify({ ...state, good: { ...state?.good, upstream: tip } }),
    );
    expect(await dropQueue(tool(copy).deps, "jcode-runtime")).toMatchObject({ ok: true });
    expect(run(copy, "rev-parse", "HEAD")).toBe(start);
  });

  it("keeps the recorded base of a commit off the followed branch", async () => {
    const { copy, seed, remote } = copyWithOwnChange();
    await saved(copy);
    run(seed, "checkout", "--quiet", "-b", "side");
    writeFileSync(join(seed, "side.txt"), "side\n");
    run(seed, "add", "side.txt");
    run(seed, "commit", "--quiet", "-m", "side work");
    const side = run(seed, "rev-parse", "HEAD");
    run(seed, "push", "--quiet", remote, "side");
    run(copy, "fetch", "--quiet");
    await updateQueue(tool(copy).deps, { to: side });
    await updateQueue(tool(copy).deps, { to: "HEAD" });
    expect(readQueueState(copy)?.good?.upstream).toBe(side);
  });

  it("skips an item upstream carries when the branch was fetched before the update", async () => {
    const { copy, seed, remote } = copyWithOwnChange();
    await saved(copy);
    writeFileSync(join(seed, "own.txt"), "mine\n");
    run(seed, "add", "own.txt");
    run(seed, "commit", "--quiet", "-m", "upstream takes it");
    run(seed, "push", "--quiet", remote, "main");
    run(copy, "fetch", "--quiet");
    expect(await updateQueue(tool(copy).deps)).toMatchObject({
      ok: true,
      applied: [],
      retired: [{ name: "jcode-runtime", commit: run(seed, "rev-parse", "HEAD") }],
    });
  });

  it("regenerates a lockfile that a changed workspace setting left stale", async () => {
    // Real pnpm over local packages: its repeat-install shortcut is what skipped the regeneration.
    const root = scratchDir("infinitary-local-patches-lock-");
    const write = (path: string, text: string) => {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write("opt/package.json", '{"name":"opt","version":"1.0.0"}');
    write(
      "dep/package.json",
      '{"name":"dep","version":"1.0.0","optionalDependencies":{"opt":"file:../opt"}}',
    );
    // The project's own pnpm: the shortcut differs between pnpm's releases.
    const { packageManager } = JSON.parse(
      readFileSync(join(import.meta.dirname, "../package.json"), "utf8"),
    );
    write(
      "package.json",
      JSON.stringify({
        name: "root",
        private: true,
        packageManager,
        dependencies: { dep: "file:./dep" },
      }),
    );
    write("pnpm-workspace.yaml", 'packages:\n  - "."\n');
    expect(await runCommand("pnpm", ["install"], root)).toBe(0);
    appendFileSync(join(root, "pnpm-workspace.yaml"), "ignoredOptionalDependencies:\n  - opt\n");
    expect(await runCommand("pnpm", LOCKFILE_INSTALL, root)).toBe(0);
    expect(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")).toContain(
      "ignoredOptionalDependencies",
    );
  });
});
