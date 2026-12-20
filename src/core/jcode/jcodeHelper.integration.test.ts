import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPENROUTER_PROVIDER_ID } from "@shared/budgetProviders";
import { fencedAnswer } from "@shared/outsideData";
import { CLAUDE_PROVIDER_ID } from "@shared/providers";
import { type PlacedEventRecord, type PlacedSpec, workRequests } from "@shared/work";
import { WORK_SAVE_ORDER } from "@shared/workUpdate";
import { expect, it } from "vitest";
import { startJcodeStub } from "../../../tests/helpers/jcodeStub";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { startComputerAccounts } from "../helper/accounts";
import { bindHere, ownAccounts } from "../helper/conversations";
import type { HeldForges } from "../helper/forges";
import { PlacedTasks } from "../helper/placedTasks";
import { SessionHost } from "../helper/sessionHost";
import { SignInHost } from "../helper/signIns";
import type { WorkingCopies } from "../helper/workingCopies";
import { catalogRefreshesSettled } from "../pi/modelRuntime";
import { JCODE_PROVIDER_ID } from "./jcodeAccountBackend";
import { JCODE_ON_COMPUTERS } from "./placedContract";

function authCli(dir: string): string {
  const path = join(dir, "jcode-auth-status.sh");
  const json = JSON.stringify({ providers: [{ id: JCODE_PROVIDER_ID, status: "available" }] });
  writeFileSync(
    path,
    `#!/bin/sh\nset -e\nif [ "$1" != "auth" ] || [ "$2" != "status" ] || [ "$3" != "--json" ]; then echo bad >&2; exit 2; fi\ncat <<'JCODE_STATUS'\n${json}\nJCODE_STATUS\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

const PROMPT = {
  prompt: async () => "sk-or-test",
  notify: () => {},
  openExternal: async () => {},
};

const MODEL = { provider: "infinitary-stub", id: "stub-1" };

function stubConfig(url: string): string {
  return `[provider]
default_provider = "infinitary-stub"
default_model = "stub-1"

[providers.infinitary-stub]
type = "openai-compatible"
base_url = "${url}/v1"
api_key = "stub-key"
requires_api_key = true
model_catalog = false
models = [{ id = "stub-1", context_window = 128000, input = ["text"] }]

[tools]
auto_background_timeout_ms = 0
`;
}

it("binds a paired computer's own Jcode account and holds its conversation only for a compatible home", async () => {
  const api = await startJcodeStub();
  const root = scratchDir("infinitary-jcode-helper-");
  const accounts = await startComputerAccounts({
    dataDir: root,
    clock: false,
    onAllowance: () => {},
    claude: { available: () => false },
    jcode: {
      enabled: () => true,
      binary: () => authCli(root),
      setApiKey: async () => {},
      listModels: async () => ["stub-1"],
    },
  });
  const events: PlacedEventRecord[] = [];
  const incompatible: number[] = [];
  const tasks = new PlacedTasks(root);
  let compatible = false;
  let host: SessionHost | undefined;
  try {
    const account = await accounts.vault.add(OPENROUTER_PROVIDER_ID, "api_key", PROMPT);
    const binding = accounts.vault.binding(account.id);
    if (binding.via !== "jcode-home") throw new Error("The account has no Jcode home.");
    writeFileSync(join(binding.home, "config.toml"), stubConfig(api.url));
    const plantHome = join(root, "plant-home");

    expect(accounts.jcodeSessions?.backend).toBe("jcode");
    expect(accounts.jcodeOwns?.(OPENROUTER_PROVIDER_ID)).toBe(true);
    await expect(
      bindHere({ backend: "jcode", provider: OPENROUTER_PROVIDER_ID }, accounts),
    ).resolves.toEqual({ backend: "jcode", accountId: account.id });
    const second = await accounts.vault.add(OPENROUTER_PROVIDER_ID, "api_key", PROMPT);
    await expect(
      bindHere(
        { backend: "jcode", provider: OPENROUTER_PROVIDER_ID, accountId: second.id },
        accounts,
      ),
    ).resolves.toEqual({ backend: "jcode", accountId: second.id });
    await expect(
      bindHere({ backend: "jcode", provider: OPENROUTER_PROVIDER_ID }, accounts),
    ).resolves.toEqual({ backend: "jcode", accountId: account.id });
    accounts.vault.setEnabled(second.id, false);
    await expect(
      bindHere(
        { backend: "jcode", provider: OPENROUTER_PROVIDER_ID, accountId: second.id },
        accounts,
      ),
    ).resolves.toEqual({ backend: "jcode", accountId: account.id });
    accounts.vault.setEnabled(account.id, false);
    await expect(
      bindHere({ backend: "jcode", provider: OPENROUTER_PROVIDER_ID }, accounts),
    ).rejects.toThrow(/no sign-in/i);
    accounts.vault.setEnabled(account.id, true);

    let changes: readonly string[] = [];
    const signIns = new SignInHost({
      accounts,
      forges: { view: () => ({ signIns: [], hosts: [] }) } as unknown as HeldForges,
      tell: async () => ({}),
      log: () => {},
      homeChanges: () => changes,
    });
    await accounts.readModels?.(account.id);
    const hidden = await signIns.list();
    expect(hidden.providers.map((provider) => provider.id)).not.toContain(OPENROUTER_PROVIDER_ID);
    expect(hidden.accounts.map((row) => row.id)).not.toContain(account.id);
    expect(hidden.served?.map((row) => row.accountId) ?? []).not.toContain(account.id);
    changes = [JCODE_ON_COMPUTERS];
    const shown = await signIns.list();
    expect(shown.providers.map((provider) => provider.id)).toContain(OPENROUTER_PROVIDER_ID);
    expect(shown.accounts).toContainEqual(
      expect.objectContaining({
        id: account.id,
        providerId: OPENROUTER_PROVIDER_ID,
        backend: "jcode",
      }),
    );
    expect(shown.served?.map((row) => row.accountId) ?? []).toContain(account.id);

    const heldHost = new SessionHost({
      tasks,
      homeChanges: () => (compatible ? [JCODE_ON_COMPUTERS] : []),
      factories: { jcode: accounts.jcodeSessions },
      bind: (placed) => bindHere(placed, accounts),
      accounts: ownAccounts(
        async () => accounts,
        () => {},
      ),
      ask: async (channel, args) => {
        if (channel !== "inf:work:events") throw new Error(`Unexpected helper request: ${channel}`);
        const [{ events: batch }] = workRequests["inf:work:events"].request.parse(args);
        if (!compatible) {
          const unknown = batch.filter(
            ({ event }) => event.type === "turn_ended" && event.state?.backend === "jcode",
          );
          incompatible.push(...unknown.map(({ seq }) => seq));
          if (unknown.length > 0)
            throw new Error("The old home cannot decode Jcode session state.");
        }
        events.push(...batch);
        const last = batch.at(-1)?.seq ?? 0;
        return { kept: last, through: last };
      },
    });
    host = heldHost;
    const task = "jcode-print-proof";
    const spec: PlacedSpec = {
      binding: { backend: "jcode", accountId: account.id, provider: OPENROUTER_PROVIDER_ID },
      model: MODEL,
      thinking: { level: "medium" },
      instructions: "Check the print alignment.",
      tools: [],
    };
    const open = (orderId: string, reattach = false) =>
      heldHost.answer("inf:session:open", [
        { orderId, task, spec: { ...spec, ...(reattach ? { reattach } : {}) } },
      ]);

    await expect(open("older-home")).rejects.toThrow(/update the first mate/i);
    compatible = true;
    const opened = await open("open");
    expect(opened).toMatchObject({ state: { backend: "jcode", accountId: account.id } });
    api.answer("hang");
    const beforeRequest = api.requests.length;
    await heldHost.answer("inf:session:prompt", [
      { orderId: "prompt-1", task, text: "Check the footer alignment." },
    ]);
    await expect.poll(() => api.requests.length).toBeGreaterThan(beforeRequest);
    await expect(
      heldHost.answer("inf:session:steer", [
        { orderId: "steer-1", task, text: "Check the next page." },
      ]),
    ).resolves.toEqual({ delivered: true });
    compatible = false;
    await heldHost.answer("inf:session:abort", [{ orderId: "stop-1", task }]);
    await expect
      .poll(() => tasks.outbox(task, 0).find(({ event }) => event.type === "turn_ended")?.seq)
      .toEqual(expect.any(Number));

    expect(await open("older-reattach", true)).toEqual({ needsOpen: true });
    await expect(heldHost.answer(WORK_SAVE_ORDER, [])).rejects.toThrow(/update the first mate/i);
    expect(events.some(({ event }) => event.type === "turn_ended")).toBe(false);
    compatible = true;
    heldHost.reached();
    await expect
      .poll(() => events.filter(({ event }) => event.type === "turn_ended"))
      .toHaveLength(1);
    expect(events.map(({ seq }) => seq)).toEqual(events.map((_, index) => index + 1));
    expect(incompatible).toEqual([]);
  } finally {
    await host?.close();
    accounts.close();
    await api.close();
  }
}, 120_000);

it("binds no Jcode account of another provider when the task names one", async () => {
  const root = scratchDir("infinitary-jcode-helper-provider-");
  const accounts = await startComputerAccounts({
    dataDir: root,
    clock: false,
    onAllowance: () => {},
    claude: { available: () => false },
    jcode: {
      enabled: () => true,
      binary: () => authCli(root),
      setApiKey: async () => {},
      listModels: async () => ["stub-1"],
    },
  });
  try {
    await accounts.vault.add(OPENROUTER_PROVIDER_ID, "api_key", PROMPT);
    await expect(
      bindHere({ backend: "jcode", provider: CLAUDE_PROVIDER_ID }, accounts),
    ).rejects.toThrow(CLAUDE_PROVIDER_ID);
  } finally {
    accounts.close();
  }
}, 120_000);

async function startJcodeRetentionHost() {
  const api = await startJcodeStub();
  const root = scratchDir("infinitary-jcode-helper-retention-");
  const accounts = await startComputerAccounts({
    dataDir: root,
    clock: false,
    onAllowance: () => {},
    claude: { available: () => false },
    jcode: {
      enabled: () => true,
      binary: () => authCli(root),
      setApiKey: async () => {},
      listModels: async () => ["stub-1"],
    },
  });
  let host: SessionHost | undefined;
  const close = async () => {
    await host?.close();
    accounts.close();
    await api.close();
  };
  try {
    const account = await accounts.vault.add(OPENROUTER_PROVIDER_ID, "api_key", PROMPT);
    const binding = accounts.vault.binding(account.id);
    if (binding.via !== "jcode-home") throw new Error("The account has no Jcode home.");
    writeFileSync(join(binding.home, "config.toml"), stubConfig(api.url));
    const plantHome = join(root, "plant-home");
    const tasks = new PlacedTasks(root);
    const copiedTasks = new Set<string>();
    const copies = {
      has: (task: string) => copiedTasks.has(task),
      leftover: () => false,
      list: () => [...copiedTasks],
      leftovers: () => [],
      worktreesDir: join(root, "worktrees"),
    } as unknown as WorkingCopies;
    const events: PlacedEventRecord[] = [];
    const sessionHost = new SessionHost({
      tasks,
      copies,
      homeChanges: () => [JCODE_ON_COMPUTERS],
      factories: { jcode: accounts.jcodeSessions },
      bind: (placed) => bindHere(placed, accounts),
      accounts: ownAccounts(
        async () => accounts,
        () => {},
      ),
      jcodeHomes: async () => [binding.home, plantHome],
      ask: async (channel, args) => {
        if (channel !== "inf:work:events") throw new Error(`Unexpected helper request: ${channel}`);
        const [{ events: batch }] = workRequests["inf:work:events"].request.parse(args);
        events.push(...batch);
        const last = batch.at(-1)?.seq ?? 0;
        return { kept: last, through: last };
      },
      log: () => {},
    });
    host = sessionHost;
    const spec: PlacedSpec = {
      binding: { backend: "jcode", accountId: account.id, provider: OPENROUTER_PROVIDER_ID },
      model: MODEL,
      thinking: { level: "medium" },
      instructions: "Check the log.",
      tools: [],
    };
    const open = async (orderId: string, task: string) => {
      copiedTasks.add(task);
      return sessionHost.answer("inf:session:open", [{ orderId, task, spec }]);
    };
    return { api, binding, plantHome, tasks, copiedTasks, events, sessionHost, spec, open, close };
  } catch (error) {
    await close();
    throw error;
  }
}

it("releases idle Jcode conversations for an outside-data scrub and waits for an idle home to remove a task", async () => {
  const h = await startJcodeRetentionHost();
  try {
    const { api, binding, plantHome, tasks, copiedTasks, sessionHost, open } = h;
    const openedA = (await open("open-a", "task-a")) as {
      state?: { resume?: string };
    };
    const token = openedA.state?.resume;
    if (!token?.startsWith("jcode:")) throw new Error("Task A holds no Jcode session.");
    const idA = token.slice("jcode:".length);
    await open("open-b", "task-b");
    api.answer({ text: "Done." });
    await sessionHost.answer("inf:session:prompt", [
      { orderId: "prompt-a", task: "task-a", text: "Read the log." },
    ]);
    await expect
      .poll(() => tasks.outbox("task-a", 0).some(({ event }) => event.type === "turn_ended"))
      .toBe(true);
    const nativeA = join(binding.home, "sessions", `${idA}.json`);
    await expect.poll(() => existsSync(nativeA), { timeout: 20_000 }).toBe(true);
    const fence = { label: "google-data", value: "0123456789abcdef", at: 1 };
    mkdirSync(join(plantHome, "sessions"), { recursive: true });
    const planted = join(plantHome, "sessions", `${idA}.json`);
    writeFileSync(
      planted,
      JSON.stringify({
        id: idA,
        messages: [
          { role: "user", content: [{ type: "text", text: fencedAnswer("SECRET_WORDS", fence) }] },
        ],
      }),
    );

    const scrubbed = await sessionHost.answer("inf:session:delete-outside", [
      {
        orderId: "outside-a",
        task: "task-a",
        kinds: [{ label: "google-data", until: 2, note: "[removed]" }],
        legacy: [],
        holdReopen: true,
      },
    ]);
    expect(scrubbed).toMatchObject({ status: "changed", reopen: true });
    const scrubbedFile = readFileSync(planted, "utf8");
    expect(scrubbedFile).not.toContain("SECRET_WORDS");
    expect(scrubbedFile).toContain("[removed]");

    // The home's next prompt for task-b reaches the conversation released above,
    // without an open first: releasing it detached it and must keep it resumable.
    api.answer({ text: "Continued after the scrub." });
    await sessionHost.answer("inf:session:prompt", [
      { orderId: "prompt-b", task: "task-b", text: "Continue after the scrub." },
    ]);
    await expect
      .poll(() => tasks.outbox("task-b", 0).some(({ event }) => event.type === "turn_ended"))
      .toBe(true);

    await sessionHost.answer("inf:session:close", [
      { orderId: "close-a", task: "task-a", startedAt: 1 },
    ]);
    copiedTasks.delete("task-a");
    const removing = sessionHost.answer("inf:session:remove", [
      { orderId: "remove-a", task: "task-a" },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(existsSync(nativeA)).toBe(true);
    await sessionHost.answer("inf:session:detach", [
      { orderId: "detach-b", task: "task-b", idle: true },
    ]);
    expect(await removing).toEqual({ ok: true });
    expect(existsSync(nativeA)).toBe(false);
  } finally {
    await h.close();
  }
}, 120_000);

it("keeps a closed task's folder when its Jcode home stays in use past the removal wait", async () => {
  const h = await startJcodeRetentionHost();
  try {
    const { api, binding, tasks, copiedTasks, sessionHost, open } = h;
    const openedA = (await open("open-a", "task-a")) as {
      state?: { resume?: string };
    };
    const token = openedA.state?.resume;
    if (!token?.startsWith("jcode:")) throw new Error("Task A holds no Jcode session.");
    const nativeA = join(binding.home, "sessions", `${token.slice("jcode:".length)}.json`);
    await open("open-b", "task-b");
    api.answer({ text: "Ready." });
    await sessionHost.answer("inf:session:prompt", [
      { orderId: "prompt-a", task: "task-a", text: "Read the log." },
    ]);
    await expect
      .poll(() => tasks.outbox("task-a", 0).some(({ event }) => event.type === "turn_ended"))
      .toBe(true);
    await expect.poll(() => existsSync(nativeA), { timeout: 20_000 }).toBe(true);
    api.answer({ text: "Holding the home." });
    await sessionHost.answer("inf:session:prompt", [
      { orderId: "prompt-b", task: "task-b", text: "Hold the home." },
    ]);
    await expect
      .poll(() => tasks.outbox("task-b", 0).some(({ event }) => event.type === "turn_ended"))
      .toBe(true);
    await sessionHost.answer("inf:session:close", [
      { orderId: "close-a", task: "task-a", startedAt: 1 },
    ]);
    copiedTasks.delete("task-a");

    await expect(
      sessionHost.answer("inf:session:remove", [{ orderId: "remove-a", task: "task-a" }]),
    ).rejects.toThrow("Jcode home is still in use");
    expect(tasks.has("task-a")).toBe(true);
    expect(existsSync(nativeA)).toBe(true);

    await sessionHost.answer("inf:session:detach", [
      { orderId: "detach-b", task: "task-b", idle: true },
    ]);
    expect(
      await sessionHost.answer("inf:session:remove", [
        { orderId: "remove-a-again", task: "task-a" },
      ]),
    ).toEqual({ ok: true });
    expect(tasks.has("task-a")).toBe(false);
    expect(existsSync(nativeA)).toBe(false);
  } finally {
    await h.close();
  }
}, 120_000);

it("admits Jcode on a packaged computer without any development switch", async () => {
  const root = scratchDir("infinitary-jcode-helper-packaged-");
  const accounts = await startComputerAccounts({
    dataDir: root,
    packaged: true,
    clock: false,
    onAllowance: () => {},
    claude: { available: () => false },
  });
  try {
    expect(accounts.jcodeSessions?.backend).toBe("jcode");
    expect(accounts.jcodeOwns?.(OPENROUTER_PROVIDER_ID)).toBe(true);
  } finally {
    accounts.close();
    await catalogRefreshesSettled();
  }
}, 60_000);
