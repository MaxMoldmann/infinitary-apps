/**
 * The captain's ask: Jcode reuses the API keys already saved, so nobody pastes
 * them again (`keyCarryOver.ts`).
 */
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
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
