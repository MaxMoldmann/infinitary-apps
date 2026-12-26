/**
 * The captain's ask: Jcode reuses the API keys and sign-ins already saved, so
 * nobody enters them again (`keyCarryOver.ts`).
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  seedAccountRegistry,
  seedAccountRoot,
  seedAccountStore,
} from "../../../tests/e2e/accountFixtures";
import { accountDir, ownFolderAccount } from "../../../tests/helpers/claudeAuthClient";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ClaudeAuthBackend } from "../claude/claudeAuth";
import { JcodeAccountBackend } from "../jcode/jcodeAccountBackend";
import { AccountVault } from "./accountVault";
import { catalogRefreshesSettled } from "./modelRuntime";
import type { AuthInteractionBridge } from "./piAuth";

const KEY = `sk-or-v1-${"4f9c2a7b".repeat(8)}`;
const NEW_KEY = `sk-or-v1-${"b81d05e3".repeat(8)}`;

const paste = (key: string): AuthInteractionBridge => ({
  prompt: async () => key,
  notify: () => {},
  openExternal: async () => {},
});

/** A home with one OpenRouter key saved while Jcode was off. */
async function savedOnPi() {
  const accountsDir = join(scratchDir("jcode-carry-"), "accounts");
  const off = AccountVault.create({ accountsDir });
  const source = await off.add("openrouter", "api_key", paste(KEY));
  off.rename(source.id, "Work");
  off.setUseOn(source.id, ["project-a"]);
  const given: { home: string; provider: string; key: string }[] = [];
  const on = () =>
    AccountVault.create(
      { accountsDir },
      {
        backends: [
          new JcodeAccountBackend({
            setApiKey: async (home, provider, key) => {
              given.push({ home, provider, key });
            },
          }),
        ],
      },
    );
  return { accountsDir, source, given, on };
}

describe("carrying saved API keys to Jcode", () => {
  // Pi's background catalog read writes into the account's folder after sign-in.
  afterEach(() => catalogRefreshesSettled());

  it("gives Jcode the saved key once, under the same name and project limit", async () => {
    const { accountsDir, source, given, on } = await savedOnPi();

    expect(await on().carryKeysToJcode()).toBe(1);
    expect(await on().carryKeysToJcode()).toBe(0);

    const rows = on().list("openrouter");
    expect(rows).toMatchObject([{ backend: "jcode", label: "Work", useOn: ["project-a"] }]);
    expect(given).toEqual([
      {
        home: join(accountsDir, "openrouter", rows[0]?.id ?? ""),
        provider: "openrouter",
        key: KEY,
      },
    ]);
    // With Jcode switched off the Pi account is the one that serves, unchanged.
    expect(AccountVault.create({ accountsDir }).list("openrouter")).toMatchObject([
      { id: source.id, label: "Work" },
    ]);
  });

  it("gives the same Jcode account the key saved again while Jcode was off", async () => {
    const { accountsDir, source, given, on } = await savedOnPi();
    await on().carryKeysToJcode();
    const first = on().list("openrouter")[0]?.id;

    await AccountVault.create({ accountsDir }).signIn(source.id, paste(NEW_KEY));
    await on().carryKeysToJcode();

    expect(
      on()
        .list("openrouter")
        .map((row) => row.id),
    ).toEqual([first]);
    expect(given.map((call) => call.key)).toEqual([KEY, NEW_KEY]);
  });

  it("leaves a removed Jcode account removed", async () => {
    const { given, on } = await savedOnPi();
    const vault = on();
    await vault.carryKeysToJcode();
    await vault.remove(vault.list("openrouter")[0]?.id ?? "");

    expect(await on().carryKeysToJcode()).toBe(0);
    expect(on().list("openrouter")).toEqual([]);
    expect(given).toHaveLength(1);
  });

  it("tries again at the next start when Jcode refuses the key", async () => {
    const { accountsDir, on } = await savedOnPi();
    const refusing = AccountVault.create(
      { accountsDir },
      {
        backends: [
          new JcodeAccountBackend({
            setApiKey: async () => {
              throw new Error("harness refused set_api_key");
            },
          }),
        ],
      },
    );

    expect(await refusing.carryKeysToJcode()).toBe(0);
    expect(refusing.list("openrouter")).toEqual([]);
    expect(await on().carryKeysToJcode()).toBe(1);
  });
});

const LOGIN = {
  accessToken: "sk-ant-oat01-access",
  refreshToken: "sk-ant-ort01-refresh",
  expiresAt: Date.now() + 3_600_000,
  scopes: ["user:inference"],
};

/** One Claude account whose login is in `folderFor`'s folder. */
function savedClaude(where: "own" | "terminal") {
  const home = scratchDir("jcode-carry-claude-");
  const terminal = accountDir("carry-terminal");
  const { folder, ref } = ownFolderAccount(terminal, "c1a0de01");
  writeFileSync(
    join(where === "own" ? folder : terminal, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: LOGIN }),
  );
  seedAccountRoot(home);
  seedAccountStore(home, ref.providerId, ref.accountId);
  if (where === "own") {
    writeFileSync(
      join(home, "accounts", ref.providerId, ref.accountId, "claude-folder.json"),
      readFileSync(join(ref.dir, "claude-folder.json")),
    );
  }
  seedAccountRegistry(home, [
    {
      id: ref.accountId,
      providerId: ref.providerId,
      kind: "subscription_oauth",
      backend: "claude",
      label: "Personal",
      enabled: true,
      createdAt: 1,
    },
  ]);
  // Stands in for `jcode auth import`, keeping each envelope it was handed.
  const received = join(home, "received");
  const binary = join(home, "jcode.sh");
  writeFileSync(binary, `#!/bin/sh\ncat >> '${received}'\necho >> '${received}'\n`);
  chmodSync(binary, 0o755);
  const given = () =>
    existsSync(received)
      ? readFileSync(received, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line).credential)
      : [];
  const on = () =>
    AccountVault.create(
      { accountsDir: join(home, "accounts") },
      {
        backends: [
          new ClaudeAuthBackend({ configDir: () => terminal, available: () => true }),
          new JcodeAccountBackend({ env: { INFINITARY_JCODE_BINARY: binary } }),
        ],
      },
    );
  return { given, on };
}

describe("carrying a saved Claude sign-in to Jcode", () => {
  it("copies an account's own sign-in once, under the same name", async () => {
    const { given, on } = savedClaude("own");

    expect(await on().carryKeysToJcode()).toBe(1);
    expect(await on().carryKeysToJcode()).toBe(0);

    expect(on().list("anthropic-claude")).toMatchObject([{ backend: "jcode", label: "Personal" }]);
    expect(given()).toEqual([
      {
        access: LOGIN.accessToken,
        refresh: LOGIN.refreshToken,
        expires: LOGIN.expiresAt,
        scopes: LOGIN.scopes,
      },
    ]);
  });

  // A copy that rotates the refresh token would sign the person out of Claude Code.
  it("never copies the terminal's own login", async () => {
    const { given, on } = savedClaude("terminal");

    expect(await on().carryKeysToJcode()).toBe(0);
    expect(given()).toEqual([]);
  });
});
