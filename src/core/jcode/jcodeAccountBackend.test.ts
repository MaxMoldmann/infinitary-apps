import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { REFRESH_TOKEN_LAPSED } from "@shared/credentialHealth";
import * as m from "@shared/i18n/messages.generated";
import { listedIds } from "@shared/modelListing";
import { backendForProvider } from "@shared/providers";
import { describe, expect, it, vi } from "vitest";
import { seedAccountRegistry } from "../../../tests/e2e/accountFixtures";
import { removeLater, scratchDir } from "../../../tests/helpers/scratchDirs";
import { CUT_OFF_SIGNED_OUT } from "../accounts/credentialHealth";
import { buildProviderViews } from "../accounts/providerViews";
import { withheldModelsOf } from "../computers/accountChoice";
import { ownAccountFacts } from "../computers/accountFacts";
import { createAccountStore } from "../models/accountStore";
import { AccountVault } from "../pi/accountVault";
import type { AuthInteractionBridge } from "../pi/piAuth";
import { AccountSelector } from "../routing/accountRouter";
import { ModelSlots } from "../routing/modelSlots";
import { SessionBinder } from "../session/binding";
import { openInMemoryDatabase } from "../storage/db";
import { DecisionStore } from "../storage/decisionStore";
import { SettingsStore } from "../storage/settingsStore";
import {
  JCODE_PROVIDER_ID,
  JcodeAccountBackend,
  jcodeCatalogReader,
  jcodeCliModelIds,
  jcodeHealthFromAuthStatus,
  jcodeModelIds,
} from "./jcodeAccountBackend";
import { jcodeSocketHome } from "./jcodeInstance";
import { type JcodeProviderRow, jcodeRowFor } from "./jcodeProviders";

const fsProbe = vi.hoisted(() => ({ credentialReads: 0 }));
const credentialNames = new Set([
  "auth.json",
  "openai-auth.json",
  "antigravity_oauth.json",
  "gemini_oauth.json",
  "google_oauth.json",
  "google_credentials.json",
  "config.toml",
]);

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const guard = (path: Parameters<typeof actual.readFileSync>[0]) => {
    const name = String(path);
    const inJcodeConfig = /[/\\]config[/\\]jcode[/\\][^/\\]+\.env$/.test(name);
    const fileName = name.split(/[/\\]/).pop() ?? "";
    if (inJcodeConfig || credentialNames.has(fileName)) {
      fsProbe.credentialReads += 1;
      throw new Error("Jcode credential file was opened");
    }
  };
  const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) => {
    guard(args[0]);
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  const openSync = ((...args: Parameters<typeof actual.openSync>) => {
    guard(args[0]);
    return actual.openSync(...args);
  }) as typeof actual.openSync;
  return { ...actual, readFileSync, openSync };
});

let scriptSeq = 0;

function cli(dir: string, body: string): string {
  const path = join(dir, `jcode-cli-${++scriptSeq}.sh`);
  writeFileSync(path, `#!/bin/sh\nset -e\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

function authCli(dir: string, status: string, marker?: string): string {
  const json = JSON.stringify({ providers: [{ id: JCODE_PROVIDER_ID, status }] });
  const extra = marker ? `printf '%s' "$JCODE_HOME" > '${marker}'\n` : "";
  return cli(
    dir,
    `if [ "$1" != "auth" ] || [ "$2" != "status" ] || [ "$3" != "--json" ]; then echo bad >&2; exit 2; fi\n${extra}cat <<'JCODE_STATUS'\n${json}\nJCODE_STATUS`,
  );
}

function bridge(answer: string | (() => Promise<string>)): AuthInteractionBridge & {
  prompts: Parameters<AuthInteractionBridge["prompt"]>[0][];
} {
  const prompts: Parameters<AuthInteractionBridge["prompt"]>[0][] = [];
  return {
    prompts,
    prompt: async (prompt) => {
      prompts.push(prompt);
      return typeof answer === "string" ? answer : await answer();
    },
    notify: () => {},
    openExternal: async () => {},
  };
}

function freshAccountVault(
  dir: string,
  backend: JcodeAccountBackend,
  options: { now?: () => number } = {},
): AccountVault {
  return AccountVault.create(
    { accountsDir: join(dir, "accounts") },
    { backends: [backend], ...options },
  );
}

describe("JcodeAccountBackend sign-in and home", () => {
  // Plan task 2: one 0700 home per Jcode account, a pasted key provisioned
  // only through the harness, and health from jcode auth status --json.
  it("signs an OpenRouter account in with a pasted key into its own 0700 home", async () => {
    const dir = scratchDir("jcode-account-");
    const calls: { home: string; provider: string; key: string }[] = [];
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async (home, provider, key) => {
        calls.push({ home, provider, key });
      },
    });
    const vault = freshAccountVault(dir, backend);
    const prompt = bridge("  sk-or-test  ");
    const account = await vault.add(JCODE_PROVIDER_ID, "api_key", prompt);
    const home = join(dir, "accounts", JCODE_PROVIDER_ID, account.id);
    expect(prompt.prompts).toHaveLength(1);
    expect(prompt.prompts[0]).toMatchObject({
      kind: "secret",
      message: m.accountsJcodeKeyPrompt(),
    });
    expect(calls).toEqual([{ home, provider: JCODE_PROVIDER_ID, key: "sk-or-test" }]);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(vault.backendIdOf(account.id)).toBe("jcode");
    expect(vault.binding(account.id)).toEqual({ via: "jcode-home", home });
    expect(account.backend).toBe("jcode");
    const status = await vault.status(account.id, { refresh: true });
    expect(status).toMatchObject({ connected: true, authType: "api_key" });
    const row = (await vault.views()).find((view) => view.id === account.id);
    expect(row).toMatchObject({ providerId: "openrouter", connected: true, kind: "api_key" });
  });

  // The harness refuses an xAI key (jcode v1.11.7), and a key on the command
  // line would show in the process list.
  it("saves a Grok key through jcode login on stdin, never on its command line", async () => {
    const dir = scratchDir("jcode-account-grok-key-");
    const argv = join(dir, "argv");
    const stdin = join(dir, "stdin");
    const binary = cli(dir, `printf '%s\\n' "$@" > '${argv}'\ncat > '${stdin}'`);
    const backend = new JcodeAccountBackend({ env: { INFINITARY_JCODE_BINARY: binary } });
    const key = `xai-${"9d8c7b6a".repeat(10)}`;

    await backend.carryKey({ providerId: "xai", accountId: "acct_1", dir: join(dir, "home") }, key);

    expect(readFileSync(stdin, "utf8")).toBe(`${key}\n`);
    expect(readFileSync(argv, "utf8").split("\n")).toEqual(
      expect.arrayContaining(["login", "--provider", "xai", "--no-validate"]),
    );
    expect(readFileSync(argv, "utf8")).not.toContain(key);
  });

  it("hands a Claude sign-in to jcode auth import on stdin, never on its command line", async () => {
    const dir = scratchDir("jcode-account-claude-copy-");
    const argv = join(dir, "argv");
    const stdin = join(dir, "stdin");
    const binary = cli(dir, `printf '%s\\n' "$@" > '${argv}'\ncat > '${stdin}'`);
    const backend = new JcodeAccountBackend({ env: { INFINITARY_JCODE_BINARY: binary } });

    await backend.carrySignIn(
      { providerId: "anthropic-claude", accountId: "acct_1", dir: join(dir, "home") },
      {
        access: "sk-ant-oat01-access",
        refresh: "sk-ant-ort01-refresh",
        expires: 1_900_000_000_000,
        scopes: ["user:inference"],
        subscriptionType: "max",
      },
    );

    // Jcode's transfer envelope, which refuses a field it does not know (v1.11.7).
    expect(JSON.parse(readFileSync(stdin, "utf8"))).toEqual({
      version: 1,
      provider: "claude",
      credential: {
        access: "sk-ant-oat01-access",
        refresh: "sk-ant-ort01-refresh",
        expires: 1_900_000_000_000,
        scopes: ["user:inference"],
        subscription_type: "max",
      },
    });
    expect(readFileSync(argv, "utf8").split("\n")).toEqual(
      expect.arrayContaining(["auth", "import", "--provider", "claude", "--stdin"]),
    );
    expect(readFileSync(argv, "utf8")).not.toContain("sk-ant");
  });

  it("refuses a non-api-key method, an empty key, a refused prompt and a refused harness, sweeping the store", async () => {
    const dir = scratchDir("jcode-account-refused-");
    let setCalls = 0;
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {
        setCalls += 1;
        throw new Error("harness refused set_api_key");
      },
    });
    const vault = freshAccountVault(dir, backend);
    const oauthPrompt = bridge("sk-or-test");
    await expect(vault.add(JCODE_PROVIDER_ID, "oauth", oauthPrompt)).rejects.toThrow(/API key/);
    expect(oauthPrompt.prompts).toEqual([]);

    const emptyPrompt = bridge("   ");
    await expect(vault.add(JCODE_PROVIDER_ID, "api_key", emptyPrompt)).rejects.toThrow(
      m.accountsJcodeKeyRequired(),
    );
    expect(setCalls).toBe(0);

    const cancelledPrompt = bridge(async () => {
      throw new Error("cancelled by person");
    });
    await expect(vault.add(JCODE_PROVIDER_ID, "api_key", cancelledPrompt)).rejects.toThrow(
      /cancelled by person/,
    );

    await expect(vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"))).rejects.toThrow(
      /harness refused set_api_key/,
    );
    await vault.swept();
    expect(vault.list(JCODE_PROVIDER_ID)).toEqual([]);
    const providerDir = join(dir, "accounts", JCODE_PROVIDER_ID);
    expect(!existsSync(providerDir) || readdirSync(providerDir).length === 0).toBe(true);
  });

  it("rejects the login when the bridge is aborted before the harness is called", async () => {
    const dir = scratchDir("jcode-account-cancelled-");
    let setCalls = 0;
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {
        setCalls += 1;
      },
    });
    const vault = freshAccountVault(dir, backend);
    const controller = new AbortController();
    controller.abort();
    const prompt = { ...bridge("sk-or-late"), signal: controller.signal };
    await expect(vault.add(JCODE_PROVIDER_ID, "api_key", prompt)).rejects.toThrow(/cancelled/);
    expect(prompt.prompts).toEqual([]);
    expect(setCalls).toBe(0);
    expect(vault.list(JCODE_PROVIDER_ID)).toEqual([]);
  });
});

describe("Jcode credential health", () => {
  it("reads available, expired, not_configured and garbage auth status as the harness reported", () => {
    expect(
      jcodeHealthFromAuthStatus(
        JSON.stringify({ providers: [{ id: "openrouter", status: "available" }] }),
      ),
    ).toEqual({ state: "healthy", authType: "api_key" });
    expect(
      jcodeHealthFromAuthStatus(
        JSON.stringify({ providers: [{ id: "openrouter", status: "expired" }] }),
      ),
    ).toEqual({ state: "needs_reauth", reason: REFRESH_TOKEN_LAPSED });
    expect(
      jcodeHealthFromAuthStatus(
        JSON.stringify({ providers: [{ id: "openrouter", status: "not_configured" }] }),
      ),
    ).toEqual({ state: "unsigned" });
    expect(jcodeHealthFromAuthStatus("not json")).toEqual({
      state: "degraded",
      reason: "unknown",
    });
    expect(jcodeHealthFromAuthStatus(JSON.stringify({ providers: [] }))).toEqual({
      state: "degraded",
      reason: "unknown",
    });
    expect(
      jcodeHealthFromAuthStatus(
        JSON.stringify({ providers: [{ id: "openrouter", status: "weird" }] }),
      ),
    ).toEqual({ state: "degraded", reason: "unknown" });
  });

  it("reports a lapsed or unsigned status without connected and lets the row sign in again", async () => {
    const dir = scratchDir("jcode-account-lapsed-");
    let status = "available";
    const calls: string[] = [];
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, status),
      setApiKey: async (_home, _provider, key) => {
        calls.push(key);
        status = "available";
      },
    });
    const vault = freshAccountVault(dir, backend);
    const account = await vault.add(JCODE_PROVIDER_ID, "api_key", bridge("old-key"));
    const home = join(dir, "accounts", JCODE_PROVIDER_ID, account.id);
    const ref = { providerId: JCODE_PROVIDER_ID, accountId: account.id, dir: home };

    status = "expired";
    expect(await backend.health(ref)).toEqual({
      state: "needs_reauth",
      reason: REFRESH_TOKEN_LAPSED,
    });
    expect((await vault.status(account.id, { refresh: true })).connected).toBe(false);

    status = "not_configured";
    expect(await backend.health(ref)).toEqual({ state: "unsigned" });
    expect((await vault.status(account.id, { refresh: true })).connected).toBe(false);

    status = "available";
    await vault.signIn(account.id, bridge("new-key"));
    expect(calls).toEqual(["old-key", "new-key"]);
    expect((await vault.status(account.id, { refresh: true })).connected).toBe(true);
    const view = (await vault.views()).find((row) => row.id === account.id);
    expect(view).toMatchObject({ providerId: "openrouter", connected: true });
  });

  it("keeps process failure and unreadable status unknown rather than a fabricated sign-out", async () => {
    const dir = scratchDir("jcode-account-unknown-");
    const failingCli = cli(dir, "exit 3");
    const backend = new JcodeAccountBackend({ binary: () => failingCli });
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const ref = { providerId: JCODE_PROVIDER_ID, accountId: "acct_test", dir: home };
    expect(await backend.health(ref)).toEqual({ state: "degraded", reason: "unknown" });
    const broken = new JcodeAccountBackend({
      binary: () => cli(dir, "printf 'not json'"),
    });
    expect(await broken.health(ref)).toEqual({ state: "degraded", reason: "unknown" });
    const missing = new JcodeAccountBackend({ binary: () => undefined });
    expect(await missing.health(ref)).toEqual({ state: "degraded", reason: "client_missing" });
  });

  it("reads health and status through jcode auth status --json without opening Jcode's credential file", async () => {
    fsProbe.credentialReads = 0;
    const dir = scratchDir("jcode-account-store-");
    const marker = join(dir, "home-read.txt");
    const backend = new JcodeAccountBackend({ binary: () => authCli(dir, "available", marker) });
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "config", "jcode"), { recursive: true, mode: 0o700 });
    const secret = join(home, "config", "jcode", "openrouter.env");
    writeFileSync(secret, "OPENROUTER_API_KEY=sk-or-never-read\n", { mode: 0o600 });
    chmodSync(secret, 0o000);
    const ref = { providerId: JCODE_PROVIDER_ID, accountId: "acct_store", dir: home };
    expect(await backend.health(ref)).toEqual({ state: "healthy", authType: "api_key" });
    expect(await backend.status(ref)).toMatchObject({ connected: true, authType: "api_key" });
    expect(readFileSync(marker, "utf8")).toBe(home);
    expect(fsProbe.credentialReads).toBe(0);
  });
});

describe("Jcode provider row and account-only routing", () => {
  it("offers OpenRouter on the Jcode path with api_key auth and backend-aware connected state", () => {
    const jcode = new JcodeAccountBackend({ binary: () => undefined });
    const piOpenRouter = {
      id: "openrouter",
      name: "OpenRouter",
      tier: "key" as const,
      authTypes: ["oauth" as const],
      connected: true,
      activeAuthType: "oauth" as const,
      billedPerToken: false,
    };
    const connected = buildProviderViews({
      piProviders: () => [piOpenRouter],
      backends: new Map([["jcode", jcode]]),
      accounts: () => [{ providerId: "openrouter", connected: true }],
    });
    expect(connected.find((view) => view.id === "openrouter")).toEqual({
      id: "openrouter",
      name: "OpenRouter",
      tier: "key",
      authTypes: ["api_key"],
      connected: true,
      activeAuthType: "api_key",
      billedPerToken: false,
    });
    const disconnected = buildProviderViews({
      piProviders: () => [piOpenRouter],
      backends: new Map([["jcode", jcode]]),
      accounts: () => [{ providerId: "openrouter", connected: false }],
    });
    expect(disconnected.find((view) => view.id === "openrouter")).toEqual({
      id: "openrouter",
      name: "OpenRouter",
      tier: "key",
      authTypes: ["api_key"],
      connected: false,
      billedPerToken: false,
    });
    const off = buildProviderViews({
      piProviders: () => [piOpenRouter],
      backends: new Map([["jcode", new JcodeAccountBackend({ enabled: () => false })]]),
      accounts: () => [],
    });
    expect(off.find((view) => view.id === "openrouter")).toEqual(piOpenRouter);
  });

  it("routes OpenRouter crewmate work only to the account Jcode holds and refuses unheld accounts", async () => {
    const dir = scratchDir("jcode-account-routing-");
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {},
      listModels: async () => [
        "~anthropic/claude-opus-latest",
        "anthropic/claude-opus-5.5",
        "vendor/unplaceable-id",
      ],
    });
    mkdirSync(join(dir, "accounts"), { recursive: true, mode: 0o700 });
    seedAccountRegistry(dir, [
      {
        id: "acct_pi_openrouter_old",
        providerId: "openrouter",
        kind: "api_key",
        label: "Old Pi key",
        enabled: true,
        createdAt: 1,
      },
    ]);
    const store = createAccountStore(
      { accountsDir: join(dir, "accounts") },
      {
        packaged: false,
        claudeConfigDir: () => join(dir, "claude"),
        rail: "home",
        backends: [backend],
        now: () => 1000,
      },
    );
    const account = await store.vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"));
    await store.readAccount(account.id);
    const jcodeId = account.id;
    const unheldId = "acct_pi_openrouter_old";
    const selector = new AccountSelector({
      pool: store.vault,
      quota: { latest: () => undefined },
      flagshipAccountId: () => null,
      decisions: new DecisionStore(openInMemoryDatabase()),
      accountModels: () => store.vault.availableModelsByAccount(),
    });
    expect(
      selector.crewAccount(JCODE_PROVIDER_ID, "~anthropic/claude-opus-latest", undefined, "task-1"),
    ).toBe(jcodeId);
    expect(
      selector.crewAccount(JCODE_PROVIDER_ID, "anthropic/claude-opus-5.5", undefined, "task-1"),
    ).toBe(jcodeId);
    expect(store.vault.list(JCODE_PROVIDER_ID).map((row) => row.id)).toEqual([jcodeId]);

    const binder = new SessionBinder({
      runtimeFor: async () => {
        throw new Error("Pi runtime must not be built for a Jcode account");
      },
      accountBackend: (id) => (id === jcodeId ? "jcode" : id === unheldId ? "pi" : undefined),
      providerBackend: (providerId) =>
        providerId === JCODE_PROVIDER_ID ? "jcode" : backendForProvider(providerId),
    });
    expect(await binder.bindAccount(jcodeId, JCODE_PROVIDER_ID)).toEqual({
      backend: "jcode",
      accountId: jcodeId,
    });
    await expect(binder.bindAccount(unheldId, JCODE_PROVIDER_ID)).rejects.toThrow(/cannot serve/);
    await expect(binder.bindAccount("acct_unknown", JCODE_PROVIDER_ID)).rejects.toThrow(
      /cannot serve/,
    );
    await expect(binder.bind(unheldId, JCODE_PROVIDER_ID)).rejects.toThrow(/cannot serve/);
    await expect(binder.bind(undefined, JCODE_PROVIDER_ID)).rejects.toThrow(/Jcode account/);
  });

  it("feeds Jcode ids through the listing rule, keeps unplaceable ids reachable by name, and reads burn", async () => {
    const dir = scratchDir("jcode-account-models-");
    const ids = [
      "~anthropic/claude-opus-latest",
      "anthropic/claude-opus-5.5",
      "vendor/unplaceable-id",
    ];
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {},
      listModels: async () => ids,
    });
    const store = createAccountStore(
      { accountsDir: join(dir, "accounts") },
      {
        packaged: false,
        claudeConfigDir: () => join(dir, "claude"),
        rail: "home",
        backends: [backend],
        now: () => 1000,
      },
    );
    const account = await store.vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"));
    await store.readAccount(account.id);
    expect(store.served.read(account.id)?.models.map((model) => model.id)).toEqual(ids);
    expect(
      store.vault
        .availableModelsByAccount()
        .find((row) => row.accountId === account.id)
        ?.models.map((model) => model.id),
    ).toEqual(ids);
    expect([...listedIds("openrouter", ids)].sort()).toEqual(["~anthropic/claude-opus-latest"]);
    const slots = new ModelSlots({
      settings: new SettingsStore(openInMemoryDatabase()),
      accounts: () => store.vault.availableModelsByAccount(),
      quotaModels: () => undefined,
    });
    slots.reconcile();
    const board = slots.view();
    expect(board.models.map((row) => row.id)).toContain("~anthropic/claude-opus-latest");
    expect(board.byName.map((row) => row.id)).toEqual(
      expect.arrayContaining(["anthropic/claude-opus-5.5", "vendor/unplaceable-id"]),
    );
    expect(
      slots
        .routable(store.vault.availableModelsByAccount().flatMap((row) => row.models))
        .models.map((row) => row.id),
    ).toEqual(["~anthropic/claude-opus-latest"]);
    const missingHome = jcodeCatalogReader(backend, () => undefined);
    expect(await missingHome({ accountId: account.id, providerId: JCODE_PROVIDER_ID })).toEqual({
      status: "skipped",
    });
    const failing = jcodeCatalogReader(
      new JcodeAccountBackend({
        binary: () => authCli(dir, "available"),
        setApiKey: async () => {},
        listModels: async () => {
          throw new Error("daemon refused");
        },
      }),
      () => join(dir, "home"),
    );
    expect(await failing({ accountId: account.id, providerId: JCODE_PROVIDER_ID })).toEqual({
      status: "failed",
      reason: "error",
    });
    const empty = jcodeCatalogReader(
      new JcodeAccountBackend({
        binary: () => authCli(dir, "available"),
        listModels: async () => [],
      }),
      () => join(dir, "home"),
    );
    expect(await empty({ accountId: account.id, providerId: JCODE_PROVIDER_ID })).toEqual({
      status: "failed",
      reason: "unrecognised",
    });
  });

  it("keeps OpenRouter listModels ids placed by api_method and preserves unknown ids", () => {
    const models = [
      "anthropic/claude-sonnet-4",
      "claude-opus-5-5",
      "gpt-5.6",
      "vendor/unplaceable-id",
      "claude-opus-5",
      "only-in-catalog",
    ];
    const routes = [
      { model: "anthropic/claude-sonnet-4", provider: "auto", api_method: "openrouter" },
      { model: "claude-opus-5-5", provider: "Anthropic", api_method: "openrouter" },
      { model: "claude-opus-5-5", provider: "Anthropic", api_method: "claude-api" },
      { model: "gpt-5.6", provider: "OpenAI", api_method: "openai-oauth" },
      { model: "vendor/unplaceable-id", provider: "Google", api_method: "openrouter" },
      { model: "claude-opus-5", provider: "OpenRouter" },
      { model: "not-in-list", provider: "OpenRouter", api_method: "openrouter" },
    ];
    expect(jcodeModelIds(models, routes, jcodeRowFor("openrouter") as JcodeProviderRow)).toEqual([
      "anthropic/claude-sonnet-4",
      "claude-opus-5-5",
      "vendor/unplaceable-id",
      "claude-opus-5",
    ]);
  });

  // Routes as the pinned runtime's getRuntimeInfo answered for a signed-in Claude login:
  // the OAuth route names its login (`claude-oauth@claude-1`) and bracket ids stay opaque.
  it("serves a Claude account the ids on its OAuth and key routes, never OpenAI's or OpenRouter's", () => {
    const models = [
      "claude-opus-5-5",
      "claude-opus-4-6[1m]",
      "gpt-5.6",
      "gpt-5.6-pro[web]",
      "anthropic/claude-sonnet-4",
    ];
    const routes = [
      { model: "claude-opus-5-5", provider: "Anthropic", api_method: "claude-oauth@claude-1" },
      { model: "claude-opus-4-6[1m]", provider: "Anthropic", api_method: "claude-oauth@claude-1" },
      { model: "claude-opus-5-5", provider: "Anthropic", api_method: "claude-api" },
      { model: "gpt-5.6", provider: "OpenAI", api_method: "openai-oauth" },
      { model: "gpt-5.6-pro[web]", provider: "OpenAI", api_method: "chatgpt-web" },
      { model: "anthropic/claude-sonnet-4", provider: "Anthropic", api_method: "openrouter" },
    ];
    expect(
      jcodeModelIds(models, routes, jcodeRowFor("anthropic-claude") as JcodeProviderRow),
    ).toEqual(["claude-opus-5-5", "claude-opus-4-6[1m]"]);
    expect(jcodeModelIds(models, routes, jcodeRowFor("xai") as JcodeProviderRow)).toEqual([]);
  });

  // `jcode model list --provider grok-build --json` as the pinned runtime printed it.
  it("reads Grok's ids from the CLI's routes when the daemon lists none of them", () => {
    const stdout = JSON.stringify({
      provider: "Grok Build",
      selected_model: "grok-4.6",
      models: ["grok-4.6", "grok-4.5", "grok-code-fast-1"],
      routes: [
        { provider: "Grok Build", model: "grok-4.6", method: "grok-build-acp", available: true },
        { provider: "Grok Build", model: "grok-4.5", method: "grok-build-acp", available: true },
        {
          provider: "Grok Build",
          model: "grok-code-fast-1",
          method: "grok-build-acp",
          available: false,
        },
      ],
    });
    expect(jcodeCliModelIds(stdout)).toEqual(["grok-4.6", "grok-4.5"]);
    expect(jcodeCliModelIds("not json")).toEqual([]);
  });

  it("uses a short per-user symlink when a home would push Jcode's socket past the limit", () => {
    const home = `/tmp/${"j".repeat(80)}`;
    const alias = jcodeSocketHome(home);
    // The alias folder outlives the symlink this test removes, so the run's
    // temp root would end holding it. Remove it only when it sits inside that
    // root: a temp root too long to hold a socket path sends jcodeSocketHome to
    // the shared /tmp/jc-<uid>, which is the running app's folder, not the run's.
    const folder = dirname(alias);
    if (!relative(tmpdir(), folder).startsWith("..")) removeLater(folder);
    try {
      expect(alias).not.toBe(home);
      expect(alias.length + "/run/jcode-api.sock".length).toBeLessThanOrEqual(99);
      expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      expect(readlinkSync(alias)).toBe(home);
    } finally {
      try {
        unlinkSync(alias);
      } catch {
        // The alias was already gone; nothing to clean up.
      }
    }
    expect(jcodeSocketHome("/tmp/short-jcode-home")).toBe("/tmp/short-jcode-home");
  });

  it("hides a saved Jcode OpenRouter account while its backend is switched off and shows it again when on", async () => {
    const dir = scratchDir("jcode-account-switch-");
    let on = true;
    const backend = new JcodeAccountBackend({
      enabled: () => on,
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {},
    });
    const vault = freshAccountVault(dir, backend);
    const account = await vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"));
    expect((await vault.views()).map((view) => view.id)).toContain(account.id);
    expect((await vault.views()).find((view) => view.id === account.id)?.backend).toBe("jcode");

    on = false;
    expect((await vault.views()).map((view) => view.id)).not.toContain(account.id);
    expect(vault.list(JCODE_PROVIDER_ID)).toEqual([]);

    on = true;
    expect((await vault.views()).map((view) => view.id)).toContain(account.id);
  });

  it("falls back to the shipped OpenRouter catalog when Jcode listModels fails or returns nothing", async () => {
    const shipped = getBuiltinModels("openrouter").map((model) => model.id);
    for (const listModels of [
      async () => {
        throw new Error("daemon refused");
      },
      async () => [],
    ]) {
      const dir = scratchDir("jcode-account-fallback-");
      const backend = new JcodeAccountBackend({
        binary: () => authCli(dir, "available"),
        setApiKey: async () => {},
        listModels,
      });
      const store = createAccountStore(
        { accountsDir: join(dir, "accounts") },
        {
          packaged: false,
          claudeConfigDir: () => join(dir, "claude"),
          rail: "home",
          backends: [backend],
          now: () => 1000,
        },
      );
      const account = await store.vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"));
      await store.readAccount(account.id);
      expect(store.served.read(account.id)).toBeUndefined();
      expect(store.vault.listedModels(account).map((model) => model.id)).toEqual(shipped);
    }
  });

  it("names a withheld Jcode-held OpenRouter account's listed models by its own backend", async () => {
    const dir = scratchDir("jcode-account-withheld-");
    const ids = ["~anthropic/claude-opus-latest", "anthropic/claude-opus-5.5"];
    const backend = new JcodeAccountBackend({
      binary: () => authCli(dir, "available"),
      setApiKey: async () => {},
      listModels: async () => ids,
    });
    const store = createAccountStore(
      { accountsDir: join(dir, "accounts") },
      {
        packaged: false,
        claudeConfigDir: () => join(dir, "claude"),
        rail: "home",
        backends: [backend],
        now: () => 1000,
      },
    );
    const account = await store.vault.add(JCODE_PROVIDER_ID, "api_key", bridge("sk-or-test"));
    await store.readAccount(account.id);
    store.vault.noteCutOff(account.id, { class: "signed_out" });
    const facts = ownAccountFacts({
      rows: () => store.vault.viewsNow(),
      vault: store.vault,
      allowance: () => null,
    });
    expect(withheldModelsOf(facts, Date.now(), (row) => store.vault.listedModels(row))).toEqual(
      ids.map((id) => ({ provider: JCODE_PROVIDER_ID, id, reason: CUT_OFF_SIGNED_OUT })),
    );
  });
});
