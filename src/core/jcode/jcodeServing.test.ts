import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import { scratchDir } from "../../../tests/helpers/scratchDirs";
import { ownAllowance } from "../accounts/ownAccounts";
import { absentKeychain } from "../host";
import { createAccountStore } from "../models/accountStore";
import type { AuthInteractionBridge } from "../pi/piAuth";
import { startHomeQuota } from "../quota/homeQuota";
import type { QuotaHttp } from "../quota/http";
import { JcodeAccountBackend } from "./jcodeAccountBackend";
import type { JcodeUsageRun } from "./jcodeUsage";

/**
 * Claude, Grok and OpenRouter accounts served by Jcode (INA-62, part
 * jcode-serving): the model list each account serves, the allowance read
 * through Jcode and nowhere else, and OpenRouter's spending budget kept
 * beside the key's own reading. Real parts: the account vault, the store's
 * served-model reads, the sensor and the home's quota. Stand-ins: Jcode's
 * CLI and daemon (status, `listModels`, `usage --json`), whose answers are
 * the shapes the pinned runtime printed.
 */

const CLAUDE_USAGE = JSON.stringify({
  providers: [
    {
      provider_name: "Anthropic (Claude) (a***z@example.com)",
      limits: [
        {
          name: "5-hour window",
          usage_percent: 7.0,
          resets_at: "2026-12-19T20:20:00+00:00",
          reset_in: "4h 6m",
        },
        {
          name: "7-day window",
          usage_percent: 29.0,
          resets_at: "2026-12-25T06:00:00+00:00",
          reset_in: "5d 13h",
        },
      ],
      extra_info: [["Today", "9,375 in · 113 out · $0.04 est."]],
      error: null,
    },
  ],
});
const OPENROUTER_USAGE = JSON.stringify({
  providers: [
    {
      provider_name: "OpenRouter",
      limits: [
        { name: "Credits", usage_percent: 20.0, resets_at: null, reset_in: null },
        { name: "Key limit", usage_percent: 20.0, resets_at: null, reset_in: null },
      ],
      extra_info: [
        ["Balance", "$80.00 / $100.00"],
        ["Today", "$2.00"],
      ],
      error: null,
    },
  ],
});

function bridge(answer: string): AuthInteractionBridge {
  return { prompt: async () => answer, notify: () => {}, openExternal: async () => {} };
}

/** Jcode's CLI as `auth status --json` answers it with every provider the test signs in. */
function statusCli(dir: string): string {
  const path = join(dir, "jcode-status.sh");
  const providers = ["openrouter", "anthropic-api", "xai"].map((id) => ({
    id,
    status: "available",
  }));
  writeFileSync(
    path,
    `#!/bin/sh\ncat <<'JCODE_STATUS'\n${JSON.stringify({ providers })}\nJCODE_STATUS\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

function setup(listed: Record<string, string[]> = {}) {
  const dir = scratchDir("jcode-serving-");
  const answers = new Map<string, JcodeUsageRun>();
  const backend = new JcodeAccountBackend({
    binary: () => statusCli(dir),
    setApiKey: async () => {},
    listModels: async (_home, provider) => listed[provider] ?? [],
    usage: async (home) => answers.get(home) ?? { ok: false, reason: "unknown" },
  });
  const claudeListReads: string[] = [];
  const store = createAccountStore(
    { accountsDir: join(dir, "accounts") },
    {
      backends: [backend],
      packaged: false,
      claudeConfigDir: () => join(dir, ".claude"),
      claudeList: {
        read: async (configDir) => {
          claudeListReads.push(configDir);
          return [];
        },
        clientVersion: async () => undefined,
      },
      rail: "home",
    },
  );
  /** A Jcode account of a provider whose `jcode usage --json` prints `stdout`. */
  const connect = async (providerId: string, stdout?: string) => {
    const account = await store.vault.add(
      providerId,
      providerId === "openrouter" || providerId === "xai" || providerId === "anthropic-claude"
        ? "api_key"
        : "oauth",
      bridge("key-for-test"),
      providerId === "openrouter" ? {} : { backend: "jcode" },
    );
    const binding = store.vault.binding(account.id);
    if (stdout !== undefined && binding.via === "jcode-home")
      answers.set(binding.home, { ok: true, stdout });
    return account;
  };
  const sensor = () => {
    const asked: string[] = [];
    const allowance = ownAllowance(store, {
      access: async () => undefined,
      configDir: () => join(dir, ".claude"),
      keychain: absentKeychain,
      mayAsk: true,
    });
    const http: QuotaHttp = async (url) => {
      asked.push(url);
      return { status: 500, json: {} };
    };
    return { allowance, http, asked };
  };
  return { dir, store, claudeListReads, connect, sensor };
}

describe("models a Jcode account serves, read through Jcode", () => {
  // Ids as the pinned runtime lists them: bracket suffixes stay part of the id.
  it("serves a Claude account the ids Jcode lists for it and never reads the Claude client's list", async () => {
    const { store, claudeListReads, connect } = setup({
      "anthropic-claude": ["claude-opus-5-5", "claude-opus-4-6[1m]"],
    });
    const account = await connect("anthropic-claude");
    await store.readAccount(account.id);
    expect(store.served.read(account.id)?.models.map((model) => model.id)).toEqual([
      "claude-opus-5-5",
      "claude-opus-4-6[1m]",
    ]);
    expect(claudeListReads).toEqual([]);
  });

  it("serves a Grok account the ids Jcode lists for it", async () => {
    const { store, connect } = setup({ xai: ["grok-4.6", "grok-4.5"] });
    const account = await connect("xai");
    await store.readAccount(account.id);
    expect(store.served.read(account.id)?.models.map((model) => model.id)).toEqual([
      "grok-4.6",
      "grok-4.5",
    ]);
    // Jcode's runtime refuses a faster tier on Grok Build, so no speed is served for it.
    expect(store.served.read(account.id)?.models.every((model) => model.speeds === undefined)).toBe(
      true,
    );
  });
});

describe("the allowance of a Jcode account, read through Jcode", () => {
  it("reads a Claude account's windows from its own Jcode and asks no vendor service", async () => {
    const { connect, sensor } = setup();
    const account = await connect("anthropic-claude", CLAUDE_USAGE);
    const { allowance, http, asked } = sensor();
    const { snapshot } = await allowance.sensor({ http })("test");
    const row = snapshot.providers.find((entry) => entry.accountId === account.id);
    expect(row).toMatchObject({ provider: "claude", status: "ok" });
    expect(row?.windows.map((window) => [window.id, window.percentRemaining])).toEqual([
      ["five_hour", 93],
      ["seven_day", 71],
    ]);
    expect(asked).toEqual([]);
  });

  it("shows a Grok account unmeasured, with the reason, when Jcode reports no windows", async () => {
    const { connect, sensor } = setup();
    const account = await connect("xai", JSON.stringify({ providers: [] }));
    const { allowance, http, asked } = sensor();
    const { snapshot } = await allowance.sensor({ http })("test");
    expect(snapshot.providers.find((entry) => entry.accountId === account.id)).toMatchObject({
      status: "not_measured",
      reason: "jcode_no_windows",
      windows: [],
    });
    expect(asked).toEqual([]);
  });

  it("reads an OpenRouter account's Credits and Key limit from Jcode, with no reset time", async () => {
    const { connect, sensor } = setup();
    const account = await connect("openrouter", OPENROUTER_USAGE);
    const { allowance, http } = sensor();
    const { snapshot } = await allowance.sensor({ http })("test");
    const row = snapshot.providers.find((entry) => entry.accountId === account.id);
    expect(row).toMatchObject({
      provider: "openrouter",
      status: "ok",
      detail: "Balance $80.00 / $100.00 · Today $2.00",
    });
    expect(row?.windows.map((window) => [window.id, window.percentRemaining])).toEqual([
      ["credits", 80],
      ["key_limit", 80],
    ]);
    expect(row?.windows.every((window) => window.resetsAtMs === undefined)).toBe(true);
  });

  it("keeps an OpenRouter account's spending budget on the same row as Jcode's reading", async () => {
    const { store, connect, sensor } = setup();
    const account = await connect("openrouter", OPENROUTER_USAGE);
    const { allowance } = sensor();
    const homeQuota = startHomeQuota({
      standIns: {},
      db: freshDatabase(),
      own: { vault: store.vault, served: store.served, allowance },
      auth: { catalogModels: () => [] } as never,
      broadcast: () => {},
    });
    await homeQuota.setBudget(account.id, { usd: 10, period: "month" });
    await homeQuota.quota.refresh("demand");
    const rows = (homeQuota.quota.latest()?.providers ?? []).filter(
      (entry) => entry.accountId === account.id,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.windows.map((window) => window.id)).toEqual(["credits", "key_limit", "budget"]);
    expect(rows[0]?.budget).toMatchObject({ usd: 10, period: "month" });
  });

  it("keeps a failed Jcode read's status when the account also has a spending budget", async () => {
    const { store, connect, sensor } = setup();
    const account = await connect("openrouter");
    const { allowance } = sensor();
    const homeQuota = startHomeQuota({
      standIns: {},
      db: freshDatabase(),
      own: { vault: store.vault, served: store.served, allowance },
      auth: { catalogModels: () => [] } as never,
      broadcast: () => {},
    });
    await homeQuota.setBudget(account.id, { usd: 10, period: "month" });
    await homeQuota.quota.refresh("demand");
    const row = (homeQuota.quota.latest()?.providers ?? []).find(
      (entry) => entry.accountId === account.id,
    );
    expect(row).toMatchObject({ status: "unavailable", reason: "jcode_usage_failed" });
  });

  it("does not let Jcode's remaining credits end a spent spending budget's hold", async () => {
    const { store, connect, sensor } = setup();
    const account = await connect("openrouter", OPENROUTER_USAGE);
    const resetsAt = Date.now() + 86_400_000;
    store.vault.noteCutOff(account.id, { class: "no_headroom", resetsAt }, { leftPercent: 0 });
    const { allowance, http } = sensor();
    await allowance.sensor({ http })("test");
    expect(store.vault.cutOff(account.id)?.class).toBe("no_headroom");
  });

  it("says unavailable, never a zero, when Jcode's usage command could not run", async () => {
    const { connect, sensor } = setup();
    const account = await connect("anthropic-claude");
    const { allowance, http } = sensor();
    const { snapshot } = await allowance.sensor({ http })("test");
    expect(snapshot.providers.find((entry) => entry.accountId === account.id)).toMatchObject({
      status: "unavailable",
      reason: "jcode_usage_failed",
      windows: [],
    });
  });
});
