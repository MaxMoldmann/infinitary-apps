import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  abortQueue,
  backQueue,
  continueQueue,
  dropQueue,
  execGit,
  type QueueDeps,
  saveQueue,
  statusQueue,
  updateQueue,
  upstreamPatchIds,
} from "../scripts/local-patches.ts";
import { queueDigest, queueDir, readQueue, readQueueState } from "../src/core/update/localPatches";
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
    expect(readFileSync(join(copy, "package.json"), "utf8")).toContain("theirs");
    const after = run(copy, "rev-parse", "HEAD");
    expect(after).not.toBe(good);
    // back puts the copy at the last state an update finished in - here the resume's own.
    expect(await backQueue(control.deps)).toMatchObject({ ok: true });
    expect(run(copy, "rev-parse", "HEAD")).toBe(after);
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
  it("retires an item whose upstream commit carries the same change with a lockfile change too", async () => {
    // Fixture: the copy's commit changes own.txt and the lockfile; upstream makes the same
    // own.txt change with its own lockfile, so only the lockfile differs between them.
    const { copy, seed, remote } = copyWithOwnChange({});
    writeFileSync(join(copy, "own.txt"), "mine\n");
    writeFileSync(join(copy, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {mine: 1}\n");
    run(copy, "add", "own.txt", "pnpm-lock.yaml");
    run(copy, "commit", "--quiet", "-m", "my own change with its lockfile");
    await saved(copy, { name: "own-lockfile" });
    writeFileSync(join(seed, "own.txt"), "mine\n");
    writeFileSync(
      join(seed, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\npackages: {upstream: 1}\n",
    );
    run(seed, "add", "own.txt", "pnpm-lock.yaml");
    run(seed, "commit", "--quiet", "-m", "the same change, upstream, with its lockfile");
    run(seed, "push", "--quiet", remote, "main");
    const carrying = run(seed, "rev-parse", "HEAD");
    expect(await updateQueue(tool(copy).deps)).toMatchObject({
      ok: true,
      applied: [],
      retired: [{ name: "own-lockfile", commit: carrying }],
    });
  });

  it("fails the update when upstream's log cannot be read, rather than carrying nothing", async () => {
    const { copy } = copyWithOwnChange({});
    await expect(upstreamPatchIds(tool(copy).deps, "no-such-commit..HEAD")).rejects.toThrow();
  });

  it("saves each commit's subject with the commit it came from, skipping one that only changes the lockfile", async () => {
    const { copy } = copyWithOwnChange({});
    writeFileSync(join(copy, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {only: 1}\n");
    run(copy, "add", "pnpm-lock.yaml");
    run(copy, "commit", "--quiet", "-m", "regenerate the lockfile");
    writeFileSync(join(copy, "own.txt"), "mine\n");
    run(copy, "add", "own.txt");
    run(copy, "commit", "--quiet", "-m", "my own change");
    await saved(copy, { name: "own-runner" });
    expect(readQueue(copy)[0]?.commits.map((commit) => commit.subject)).toEqual(["my own change"]);
  });

  it("numbers a new item after the highest number still in the queue, so a dropped gap is not reused", async () => {
    const { copy } = copyWithOwnChange({});
    writeFileSync(join(copy, "first.txt"), "first\n");
    run(copy, "add", "first.txt");
    run(copy, "commit", "--quiet", "-m", "my first");
    await saved(copy, { name: "alpha-first" });
    writeFileSync(join(copy, "second.txt"), "second\n");
    run(copy, "add", "second.txt");
    run(copy, "commit", "--quiet", "-m", "my second");
    await saved(copy, { name: "zeta" });
    // Dropping item 01 leaves a gap at the front: the queue holds only 02-zeta.
    const items = join(queueDir(copy), "items");
    rmSync(join(items, "01-alpha-first.patch"));
    rmSync(join(items, "01-alpha-first.json"));
    writeFileSync(join(copy, "third.txt"), "third\n");
    run(copy, "add", "third.txt");
    run(copy, "commit", "--quiet", "-m", "my third");
    const answer = await saved(copy, { name: "alpha" });
    expect(answer).toMatchObject({ ok: true, file: "03-alpha" });
    expect(readQueue(copy).map((item) => item.name)).toEqual(["zeta", "alpha"]);
  });

  it("keeps each queue item's status line with its own patch when an earlier item's metadata is unreadable", async () => {
    const { copy } = copyWithOwnChange({});
    for (const [file, name] of [
      ["alpha.txt", "alpha-one"],
      ["beta.txt", "beta-two"],
      ["gamma.txt", "gamma-three"],
    ] as const) {
      writeFileSync(join(copy, file), `${name}\n`);
      run(copy, "add", file);
      run(copy, "commit", "--quiet", "-m", `my ${name}`);
      await saved(copy, { name });
    }
    writeFileSync(join(queueDir(copy), "items", "02-beta-two.json"), "{not json");
    const { lines } = await statusQueue(tool(copy).deps);
    const gamma = lines.find((line) => line.includes("gamma-three"));
    expect(gamma).toMatch(/^03-gamma-three/);
    expect(lines.join("\n")).not.toContain("02-beta-two");
  });

  it("stages only tracked files when a package item regenerates the lockfile", async () => {
    const { copy } = copyWithOwnChange({ "package.json": '{"name":"copy"}\n' });
    await saved(copy, { name: "own-package" });
    const { deps } = tool(copy);
    deps.install = async () => {
      // The regenerated lockfile is tracked, and the install leaves an untracked file behind.
      writeFileSync(
        join(copy, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\npackages: {regenerated: 1}\n",
      );
      writeFileSync(join(copy, "install.log"), "untracked\n");
      return 0;
    };
    const answer = await updateQueue(deps, { install: true });
    expect(answer).toMatchObject({ ok: true, applied: ["own-package"] });
    expect(run(copy, "show", "--name-only", "--format=", "HEAD").split("\n")).not.toContain(
      "install.log",
    );
    expect(run(copy, "ls-files", "--others", "--exclude-standard")).toContain("install.log");
  });
  it("restores the copy and its saved state when an upstream log cannot be read, and does not start the update", async () => {
    const { copy, advance } = copyWithOwnChange();
    await saved(copy, { name: "own-runner" });
    const before = run(copy, "rev-parse", "HEAD");
    const state = readQueueState(copy);
    advance({ "README.md": "one\ntwo\nthree\nfour\n" }, "upstream four");
    // The git log that reads the upstream commits fails, as one over its output buffer does.
    const control = tool(copy);
    const git = control.deps.git;
    control.deps.git = async (args, input) => {
      if (args[0] === "log") throw new Error("stdout maxBuffer length exceeded");
      return git(args, input);
    };
    const answer = await updateQueue(control.deps);
    expect(answer).toMatchObject({ ok: false, reason: "move" });
    expect(answer.ok ? "" : answer.message).toContain("could not read the upstream commits");
    expect(run(copy, "rev-parse", "HEAD")).toBe(before);
    expect(readQueueState(copy)).toEqual(state);
    expect(readQueue(copy).map((item) => item.name)).toEqual(["own-runner"]);
  });

  it("reports an unreadable upstream log in the queue's status, rather than failing it", async () => {
    const { copy } = copyWithOwnChange();
    await saved(copy, { name: "own-runner" });
    const control = tool(copy);
    const git = control.deps.git;
    control.deps.git = async (args, input) => {
      if (args[0] === "log") throw new Error("stdout maxBuffer length exceeded");
      return git(args, input);
    };
    const status = await statusQueue(control.deps);
    expect(status.lines.join("\n")).toContain("Upstream's commits could not be read");
    expect(status.lines.join("\n")).toContain("The queue holds 1 item");
  });
});
