import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "@shared/i18n/messages.generated";
import type { AuthNotice, ProviderView } from "@shared/providers";
import { CLAUDE_PROVIDER_ID, GROK_PROVIDER_ID } from "@shared/providers";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import type { AccountBackend, AccountLoginRequest } from "../accounts/accountBackend";
import { claudeFolderOf } from "../accounts/ownAccounts";
import { buildProviderViews } from "../accounts/providerViews";
import { AccountVault } from "../pi/accountVault";
import { claudeLoginContext } from "../pi/machineLogins";
import type { AuthInteractionBridge } from "../pi/piAuth";
import { SessionBinder } from "../session/binding";
import { JcodeAccountBackend, jcodeHealthFromAuthStatus } from "./jcodeAccountBackend";
import {
  JCODE_PROVIDER_ROWS,
  jcodeAlsoOffers,
  jcodeIdFor,
  jcodeIdsOf,
  jcodePrefixFor,
  jcodeRowFor,
} from "./jcodeProviders";

/*
 * INA-64's ask: Claude and Grok rows offer Jcode beside today's sign-in; Jcode's own
 * logins run as its CLI in the account's own home, with no real sign-in. The stand-in CLI
 * below plays what INA-62 measured of Jcode v0.94.0: `login -p claude --print-auth-url`
 * prints an address, `--auth-code` finishes it, `login -p grok-build` prints an address and a
 * one-time code and waits, and `auth status --json` reports the provider.
 */

let seq = 0;

type Stub = { binary: string; calls: string; envs: string; pids: string };

/** A Jcode CLI stand-in that logs every call, its environment and the pid of a waiting login. */
function stubCli(dir: string, options: { email?: string; hang?: boolean; badCode?: boolean } = {}) {
  const calls = join(dir, `calls-${++seq}.log`);
  const envs = join(dir, `envs-${seq}.log`);
  const pids = join(dir, `pids-${seq}.log`);
  const email = options.email ? `,"email":"${options.email}"` : "";
  const available = (id: string) => `{"providers":[{"id":"${id}","status":"available"${email}}]}`;
  const script = `#!/bin/sh
echo "$*" >> '${calls}'
env | cut -d= -f1 | grep -v -x -e PWD -e SHLVL -e _ -e OLDPWD | sort | tr '\\n' ' ' >> '${envs}'; echo >> '${envs}'
status_file="$JCODE_HOME/stub-status.json"
case "$1 $2" in
  "auth status")
    if [ -f "$status_file" ]; then cat "$status_file"; else echo '{"providers":[]}'; fi
    exit 0 ;;
esac
if [ "$1" = login ]; then
  provider="$3"
  for arg in "$@"; do last="$arg"; done
  case "$*" in
    *--print-auth-url*) echo "Open https://claude.example/authorize?state=abc to sign in"; exit 0 ;;
    *--auth-code*)
      if [ "$last" = "good-code" ]; then printf '%s' '${available("claude")}' > "$status_file"; exit 0; fi
      echo "bad code" >&2; exit 1 ;;
  esac
  echo "Visit https://grok.example/device and enter the code ABCD-1234"
  echo $$ >> '${pids}'
  ${options.hang ? "exec sleep 30" : "sleep 0.2"}
  printf '%s' '${available("grok-build")}' > "$status_file"
  exit 0
fi
exit 2
`;
  const binary = join(dir, `jcode-${seq}`);
  writeFileSync(binary, script);
  chmodSync(binary, 0o755);
  return { binary, calls, envs, pids } satisfies Stub;
}

function bridgeOf(
  answer: string,
  extra: Partial<AuthInteractionBridge> = {},
): AuthInteractionBridge & {
  prompts: Parameters<AuthInteractionBridge["prompt"]>[0][];
  notices: AuthNotice[];
  opened: string[];
} {
  const prompts: Parameters<AuthInteractionBridge["prompt"]>[0][] = [];
  const notices: AuthNotice[] = [];
  const opened: string[] = [];
  return {
    prompts,
    notices,
    opened,
    prompt: async (prompt) => {
      prompts.push(prompt);
      return answer;
    },
    notify: (notice) => notices.push(notice),
    openExternal: async (url) => {
      opened.push(url);
    },
    ...extra,
  };
}

/** The native Claude backend's place in a vault: signs in nothing and names its login. */
function nativeClaude(identity: { label: string; organization?: string }): AccountBackend {
  return {
    id: "claude",
    authTypes: () => ["oauth"],
    login: async (_request: AccountLoginRequest) => {},
    logout: async () => undefined,
    health: async () => ({ state: "healthy", authType: "oauth", identity }),
    renew: async () => ({ outcome: "unsupported" }),
    status: async () => ({ connected: true, authType: "oauth", identity }),
    binding: (account) => ({ via: "own-folder", configDir: account.dir }),
  };
}

afterEach(() => {
  delete process.env.INF_TEST_HOST_SECRET;
});

let vaultSeq = 0;

/** Each vault keeps its own accounts folder, so two vaults in one test never share a registry. */
function newVault(dir: string, ...backends: AccountBackend[]): AccountVault {
  return AccountVault.create({ accountsDir: join(dir, `accounts-${++vaultSeq}`) }, { backends });
}

function accountsFolder(vault: AccountVault, providerId: string): string {
  const ids = vault.list(providerId);
  return ids.length > 0 ? "has accounts" : "none";
}

describe("the Jcode provider table", () => {
  // INA-64: one shared table with Claude (anthropic-claude to claude, OAuth) and Grok
  // (xai to grok-build, device code); an API-key answer uses anthropic-api and xai.
  it("maps Claude to claude by OAuth and Grok to grok-build by device code", () => {
    expect(jcodeRowFor(CLAUDE_PROVIDER_ID)).toMatchObject({
      appId: "anthropic-claude",
      jcodeId: "claude",
      authKind: "oauth",
      prefix: "claude",
    });
    expect(jcodeRowFor(GROK_PROVIDER_ID)).toMatchObject({
      appId: "xai",
      jcodeId: "grok-build",
      authKind: "device_code",
      prefix: "grok-build",
    });
    expect(JCODE_PROVIDER_ROWS.map((row) => row.appId)).toEqual([
      "openrouter",
      "anthropic-claude",
      "xai",
    ]);
  });

  it("answers an API key with anthropic-api and xai, and reads either id for health", () => {
    const claude = jcodeRowFor(CLAUDE_PROVIDER_ID);
    const grok = jcodeRowFor(GROK_PROVIDER_ID);
    if (!claude || !grok) throw new Error("rows missing");
    expect(jcodeIdFor(claude, "api_key")).toBe("anthropic-api");
    expect(jcodeIdFor(claude, "oauth")).toBe("claude");
    expect(jcodeIdFor(grok, "api_key")).toBe("xai");
    expect(jcodeIdFor(grok, "oauth")).toBe("grok-build");
    expect(jcodeIdsOf(claude)).toEqual(["claude", "anthropic-api"]);
  });

  it("offers Jcode beside the sign-in of Claude and Grok and replaces only OpenRouter's", () => {
    expect(jcodeAlsoOffers(CLAUDE_PROVIDER_ID)).toBe(true);
    expect(jcodeAlsoOffers(GROK_PROVIDER_ID)).toBe(true);
    expect(jcodeAlsoOffers("openrouter")).toBe(false);
    expect(jcodeAlsoOffers("openai-codex")).toBe(false);
  });
});

describe("Jcode's own sign-in in the account's home", () => {
  it("signs Claude in through the URL and pasted-code prompts, in a 0700 home with a cleared environment", async () => {
    // INA-64: existing prompts, 0700 home, cleared env, private HOME, JCODE_NO_TELEMETRY=1,
    // and never `auth import`.
    process.env.INF_TEST_HOST_SECRET = "host-secret";
    const dir = scratchDir("jcode-claude-login-");
    const stub = stubCli(dir, { email: "me@example.com" });
    const backend = new JcodeAccountBackend({ binary: () => stub.binary });
    const vault = newVault(dir, backend);
    const bridge = bridgeOf("good-code");
    const account = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridge, { backend: "jcode" });
    const home = (vault.binding(account.id) as { home: string }).home;

    expect(account.backend).toBe("jcode");
    expect(vault.backendIdOf(account.id)).toBe("jcode");
    expect(vault.binding(account.id)).toEqual({ via: "jcode-home", home });
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(bridge.prompts).toHaveLength(1);
    expect(bridge.prompts[0]).toMatchObject({
      kind: "manual_code",
      providerId: CLAUDE_PROVIDER_ID,
    });
    expect(bridge.notices[0]).toMatchObject({
      kind: "auth_url",
      url: "https://claude.example/authorize?state=abc",
    });
    expect(bridge.opened).toEqual(["https://claude.example/authorize?state=abc"]);
    expect(account.label).toBe("me@example.com");

    const calls = readFileSync(stub.calls, "utf8").trim().split("\n");
    expect(calls.slice(0, 2)).toEqual([
      "login -p claude --print-auth-url",
      "login -p claude --auth-code good-code",
    ]);
    expect(calls.some((call) => call.includes("import"))).toBe(false);
    // Every child, the login ones and each `auth status --json` read, gets the cleared set.
    const reads = readFileSync(stub.envs, "utf8").trim().split("\n");
    expect(reads.length).toBeGreaterThan(2);
    for (const read of reads)
      expect(read.trim().split(" ")).toEqual(["HOME", "JCODE_HOME", "JCODE_NO_TELEMETRY", "PATH"]);
    expect(calls.some((call) => call.startsWith("auth status"))).toBe(true);
  });

  it("signs Grok in by device code with the address and code as a device_code notice", async () => {
    const dir = scratchDir("jcode-grok-login-");
    const stub = stubCli(dir);
    const vault = newVault(dir, new JcodeAccountBackend({ binary: () => stub.binary }));
    const bridge = bridgeOf("");
    const account = await vault.add(GROK_PROVIDER_ID, "oauth", bridge, { backend: "jcode" });
    expect(bridge.prompts).toEqual([]);
    expect(bridge.notices[0]).toMatchObject({
      kind: "device_code",
      url: "https://grok.example/device",
      userCode: "ABCD-1234",
    });
    const calls = readFileSync(stub.calls, "utf8").trim().split("\n");
    expect(calls[0]).toBe("login -p grok-build");
    expect(calls.some((call) => call.includes("import"))).toBe(false);
    expect(vault.backendIdOf(account.id)).toBe("jcode");
    expect(vault.binding(account.id)).toMatchObject({ via: "jcode-home" });
  });

  it("kills the waiting child and sweeps the home when the sign-in is aborted", async () => {
    const dir = scratchDir("jcode-grok-abort-");
    const stub = stubCli(dir, { hang: true });
    const vault = newVault(dir, new JcodeAccountBackend({ binary: () => stub.binary }));
    const controller = new AbortController();
    const bridge = bridgeOf("", {
      signal: controller.signal,
      notify: () => controller.abort(),
    });
    await expect(
      vault.add(GROK_PROVIDER_ID, "oauth", bridge, { backend: "jcode" }),
    ).rejects.toThrow(m.accountsJcodeSignInCancelledFor({ provider: "Grok" }));
    await vault.swept();
    const pid = Number(readFileSync(stub.pids, "utf8").trim().split("\n")[0]);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(vault.list(GROK_PROVIDER_ID)).toEqual([]);
    expect(accountsFolder(vault, GROK_PROVIDER_ID)).toBe("none");
  });

  it("sweeps the home when the code is refused and records no account", async () => {
    const dir = scratchDir("jcode-claude-refused-");
    const stub = stubCli(dir);
    const vault = newVault(dir, new JcodeAccountBackend({ binary: () => stub.binary }));
    await expect(
      vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("wrong-code"), { backend: "jcode" }),
    ).rejects.toThrow(m.accountsJcodeSignInFailed({ provider: "Claude" }));
    await vault.swept();
    expect(vault.list(CLAUDE_PROVIDER_ID)).toEqual([]);
    expect(accountsFolder(vault, CLAUDE_PROVIDER_ID)).toBe("none");
  });

  it("answers an API key with Jcode's anthropic-api and xai ids", async () => {
    const dir = scratchDir("jcode-key-ids-");
    const keys: { provider: string; key: string }[] = [];
    const backend = new JcodeAccountBackend({
      binary: () => stubCli(dir).binary,
      setApiKey: async (_home, provider, key) => {
        keys.push({ provider, key });
      },
    });
    const vault = newVault(dir, backend);
    const claude = bridgeOf("sk-ant");
    const viaKey = await vault.add(CLAUDE_PROVIDER_ID, "api_key", claude, { backend: "jcode" });
    await vault.add(GROK_PROVIDER_ID, "api_key", bridgeOf("xai-key"), { backend: "jcode" });
    expect(claude.prompts[0]).toMatchObject({
      kind: "secret",
      message: m.accountsJcodeKeyPromptFor({ provider: "Claude" }),
    });
    expect(keys).toEqual([
      { provider: "anthropic-api", key: "sk-ant" },
      { provider: "xai", key: "xai-key" },
    ]);
    expect(viaKey.kind).toBe("api_key");
    expect(vault.backendIdOf(viaKey.id)).toBe("jcode");
  });
});

describe("Jcode health for the subscription and key answers", () => {
  // INA-64: health from auth status --json; the key answer reads the key's own Jcode id.
  const status = (providers: unknown[]) => JSON.stringify({ providers });

  it("reads Claude's OAuth id as oauth and anthropic-api as an API key", () => {
    expect(
      jcodeHealthFromAuthStatus(
        status([{ id: "claude", status: "available" }]),
        CLAUDE_PROVIDER_ID,
      ),
    ).toEqual({ state: "healthy", authType: "oauth" });
    expect(
      jcodeHealthFromAuthStatus(
        status([
          { id: "claude", status: "not_configured" },
          { id: "anthropic-api", status: "available" },
        ]),
        CLAUDE_PROVIDER_ID,
      ),
    ).toEqual({ state: "healthy", authType: "api_key" });
    expect(
      jcodeHealthFromAuthStatus(status([{ id: "xai", status: "available" }]), GROK_PROVIDER_ID),
    ).toEqual({ state: "healthy", authType: "api_key" });
  });

  it("names an identity only when the CLI's own status does", () => {
    expect(
      jcodeHealthFromAuthStatus(
        status([{ id: "claude", status: "available", email: "me@example.com" }]),
        CLAUDE_PROVIDER_ID,
      ),
    ).toEqual({ state: "healthy", authType: "oauth", identity: { label: "me@example.com" } });
  });

  it("keeps an expired Claude sign-in a lapsed login, not a sign-out", () => {
    expect(
      jcodeHealthFromAuthStatus(status([{ id: "claude", status: "expired" }]), CLAUDE_PROVIDER_ID),
    ).toMatchObject({ state: "needs_reauth" });
  });
});

describe("two backends on one provider", () => {
  const claudeRow = (alsoOn?: ProviderView["alsoOn"]): ProviderView => ({
    id: CLAUDE_PROVIDER_ID,
    name: "Claude",
    tier: "subscription",
    authTypes: ["oauth"],
    connected: false,
    billedPerToken: false,
    ...(alsoOn ? { alsoOn } : {}),
  });

  it("marks Claude and Grok rows with a Jcode choice and no other row", () => {
    const jcode = new JcodeAccountBackend({ binary: () => undefined });
    const views = buildProviderViews({
      piProviders: () => [
        { ...claudeRow(), id: GROK_PROVIDER_ID, name: "Grok" },
        { ...claudeRow(), id: "openai-codex", name: "Codex" },
      ],
      backends: new Map<string, AccountBackend>([
        ["jcode", jcode],
        ["claude", nativeClaude({ label: "x" })],
      ]),
      accounts: () => [],
    });
    const by = (id: string) => views.find((view) => view.id === id);
    expect(by(CLAUDE_PROVIDER_ID)?.alsoOn).toEqual(["jcode"]);
    expect(by(CLAUDE_PROVIDER_ID)?.authTypes).toEqual(["oauth"]);
    expect(by(GROK_PROVIDER_ID)?.alsoOn).toEqual(["jcode"]);
    expect(by("openai-codex")?.alsoOn).toBeUndefined();
  });

  it("leaves a native Claude account unchanged beside a new Jcode one and refuses a foreign backend", async () => {
    const dir = scratchDir("jcode-two-backends-");
    const stub = stubCli(dir);
    const vault = newVault(
      dir,
      nativeClaude({ label: "work@example.com" }),
      new JcodeAccountBackend({ binary: () => stub.binary }),
    );
    const native = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    const viaJcode = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), {
      backend: "jcode",
    });
    expect(native.backend).toBeUndefined();
    expect(vault.backendIdOf(native.id)).toBe("claude");
    expect(vault.backendIdOf(viaJcode.id)).toBe("jcode");
    expect(vault.list(CLAUDE_PROVIDER_ID).map((row) => row.id)).toEqual([native.id, viaJcode.id]);
    expect(vault.backendIdsForProvider(CLAUDE_PROVIDER_ID)).toEqual(["claude", "jcode"]);
    await expect(
      vault.add("openai-codex", "oauth", bridgeOf(""), { backend: "jcode" }),
    ).rejects.toThrow();

    const binder = new SessionBinder({
      runtimeFor: async () => {
        throw new Error("no Pi runtime");
      },
      accountBackend: (id) => vault.backendIdOf(id),
      providerBackend: (id) => vault.backendIdForProvider(id),
      providerBackends: (id) => vault.backendIdsForProvider(id),
    });
    expect(await binder.bindAccount(native.id, CLAUDE_PROVIDER_ID)).toEqual({
      backend: "claude",
      accountId: native.id,
    });
    expect(await binder.bindAccount(viaJcode.id, CLAUDE_PROVIDER_ID)).toEqual({
      backend: "jcode",
      accountId: viaJcode.id,
    });
    await expect(binder.bindAccount(viaJcode.id, "openai-codex")).rejects.toThrow(/cannot serve/);
  });

  it("refuses connecting one Claude subscription twice across backends, sweeping the new home", async () => {
    const dir = scratchDir("jcode-duplicate-");
    const same = stubCli(dir, { email: "Work@Example.com" });
    const other = stubCli(dir, { email: "other@example.com" });
    const nameless = stubCli(dir);
    const native = nativeClaude({ label: "work@example.com" });
    const vault = newVault(dir, native, new JcodeAccountBackend({ binary: () => same.binary }));
    await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    await expect(
      vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" }),
    ).rejects.toThrow(m.accountsClaudeAlreadyConnected());
    await vault.swept();
    expect(vault.list(CLAUDE_PROVIDER_ID)).toHaveLength(1);

    const second = newVault(dir, native, new JcodeAccountBackend({ binary: () => other.binary }));
    await second.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    const added = await second.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), {
      backend: "jcode",
    });
    expect(second.list(CLAUDE_PROVIDER_ID)).toHaveLength(2);
    expect(added.label).toBe("other@example.com");

    // A CLI that names nobody gives nothing to compare, so nothing is refused.
    const third = newVault(dir, native, new JcodeAccountBackend({ binary: () => nameless.binary }));
    await third.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    await third.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" });
    expect(third.list(CLAUDE_PROVIDER_ID)).toHaveLength(2);
  });
});

describe("one subscription never backs two accounts, across or within a backend", () => {
  it("refuses a second Jcode Claude account on the same subscription, sweeping its home", async () => {
    const dir = scratchDir("jcode-same-backend-");
    const stub = stubCli(dir, { email: "work@example.com" });
    const vault = newVault(dir, new JcodeAccountBackend({ binary: () => stub.binary }));
    await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" });
    await expect(
      vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" }),
    ).rejects.toThrow(m.accountsClaudeAlreadyConnected());
    await vault.swept();
    expect(vault.list(CLAUDE_PROVIDER_ID)).toHaveLength(1);
  });

  it("signs a native Claude login out when it is refused as a duplicate", async () => {
    const dir = scratchDir("jcode-native-leftover-");
    const stub = stubCli(dir, { email: "work@example.com" });
    let loggedOut = 0;
    const native: AccountBackend = {
      ...nativeClaude({ label: "work@example.com" }),
      logout: async () => {
        loggedOut += 1;
        return undefined;
      },
    };
    const vault = newVault(dir, native, new JcodeAccountBackend({ binary: () => stub.binary }));
    await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" });
    await expect(vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""))).rejects.toThrow(
      m.accountsClaudeAlreadyConnected(),
    );
    expect(loggedOut).toBe(1);
    expect(vault.list(CLAUDE_PROVIDER_ID)).toHaveLength(1);
  });

  it("refuses a re-sign-in that lands on a subscription the other backend holds", async () => {
    const dir = scratchDir("jcode-resign-");
    const stub = stubCli(dir, { email: "work@example.com" });
    let identity = { label: "personal@example.com" };
    let loggedOut = 0;
    const native: AccountBackend = {
      ...nativeClaude(identity),
      logout: async () => {
        loggedOut += 1;
        return undefined;
      },
      health: async () => ({ state: "healthy", authType: "oauth", identity }),
      status: async () => ({ connected: true, authType: "oauth", identity }),
    };
    const vault = newVault(dir, native, new JcodeAccountBackend({ binary: () => stub.binary }));
    const account = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), { backend: "jcode" });
    await expect(vault.signIn(account.id, bridgeOf(""))).resolves.toBeUndefined();
    identity = { label: "work@example.com" };
    await expect(vault.signIn(account.id, bridgeOf(""))).rejects.toThrow(
      m.accountsClaudeAlreadyConnected(),
    );
    // The refused row's re-signed login is signed out (the captain's choice: it signs in afresh).
    expect(loggedOut).toBe(1);
  });

  it("clears a Jcode home whose re-sign-in landed on a subscription another account holds", async () => {
    const dir = scratchDir("jcode-resign-clear-");
    const first = stubCli(dir, { email: "other@example.com" });
    const second = stubCli(dir, { email: "work@example.com" });
    let current = first.binary;
    const native = nativeClaude({ label: "work@example.com" });
    const vault = newVault(dir, native, new JcodeAccountBackend({ binary: () => current }));
    await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    const account = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), {
      backend: "jcode",
    });
    const home = (vault.binding(account.id) as { home: string }).home;
    expect(existsSync(join(home, "stub-status.json"))).toBe(true);
    current = second.binary;
    await expect(vault.signIn(account.id, bridgeOf("good-code"))).rejects.toThrow(
      m.accountsClaudeAlreadyConnected(),
    );
    expect(existsSync(join(home, "stub-status.json"))).toBe(false);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });
});

describe("a Jcode account's login never reads another client's store", () => {
  it("leaves Jcode accounts out of a native Claude sign-in's related accounts", () => {
    const live = [
      { id: "a", providerId: CLAUDE_PROVIDER_ID },
      { id: "b", providerId: CLAUDE_PROVIDER_ID, backend: "jcode" },
      { id: "c", providerId: CLAUDE_PROVIDER_ID, backend: "claude" },
    ];
    const context = claudeLoginContext(CLAUDE_PROVIDER_ID, "a", live, (account) => ({
      providerId: account.providerId,
      accountId: account.id,
      dir: account.id,
    }));
    expect(context.relatedAccounts?.map((ref) => ref.accountId)).toEqual(["c"]);
  });

  it("gives a Jcode Claude account no Claude folder for quota sensing", async () => {
    const dir = scratchDir("jcode-folder-");
    const stub = stubCli(dir);
    const vault = newVault(
      dir,
      nativeClaude({ label: "x" }),
      new JcodeAccountBackend({ binary: () => stub.binary }),
    );
    const viaJcode = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf("good-code"), {
      backend: "jcode",
    });
    const native = await vault.add(CLAUDE_PROVIDER_ID, "oauth", bridgeOf(""));
    expect(claudeFolderOf(vault, viaJcode.id, () => "/terminal")).toBeUndefined();
    expect(claudeFolderOf(vault, native.id, () => "/terminal")).toBeDefined();
  });

  it("prefixes a key account's models with its key provider", () => {
    const claude = jcodeRowFor(CLAUDE_PROVIDER_ID);
    const grok = jcodeRowFor(GROK_PROVIDER_ID);
    if (!claude || !grok) throw new Error("rows missing");
    expect(jcodePrefixFor(claude, "oauth")).toBe("claude");
    expect(jcodePrefixFor(claude, "api_key")).toBe("anthropic-api");
    expect(jcodePrefixFor(grok, "oauth")).toBe("grok-build");
    expect(jcodePrefixFor(grok, "api_key")).toBe("xai");
  });
});

describe("the Claude row when Claude Code is missing", () => {
  it("still offers the Jcode choices", () => {
    const missing: AccountBackend = {
      ...nativeClaude({ label: "x" }),
      authTypes: () => [],
      unavailable: () => ({ note: "Install Claude Code", detail: "Claude Code is not installed" }),
    };
    const views = buildProviderViews({
      piProviders: () => [],
      backends: new Map<string, AccountBackend>([
        ["claude", missing],
        ["jcode", new JcodeAccountBackend({ binary: () => undefined })],
      ]),
      accounts: () => [],
    });
    const row = views.find((view) => view.id === CLAUDE_PROVIDER_ID);
    expect(row?.alsoOn).toEqual(["jcode"]);
    expect(row?.authTypes).toEqual([]);
  });
});
