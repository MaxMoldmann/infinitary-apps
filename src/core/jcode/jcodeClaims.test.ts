/** Jcode's claim is the only way a provider it serves is held (docs/jcode-client.md). */
import {
  type BackendId,
  backendForProvider,
  CLAUDE_PROVIDER_ID,
  GROK_PROVIDER_ID,
} from "@shared/providers";
import { describe, expect, it } from "vitest";
import type { AccountBackend } from "../accounts/accountBackend";
import { buildProviderViews } from "../accounts/providerViews";
import type { AccountRecord } from "../pi/accountRecord";
import { owningBackendOf, rowIsServed, servingBackendsOf } from "../pi/backendOwnership";
import { JcodeAccountBackend } from "./jcodeAccountBackend";

const claudeClient: AccountBackend = {
  id: "claude",
  authTypes: () => ["oauth"],
  login: async () => {},
  logout: async () => undefined,
  health: async () => ({ state: "healthy", authType: "oauth", identity: { label: "x" } }),
  renew: async () => ({ outcome: "unsupported" }),
  status: async () => ({ connected: true, authType: "oauth", identity: { label: "x" } }),
  binding: (account) => ({ via: "own-folder", configDir: account.dir }),
};

const pi: AccountBackend = {
  ...claudeClient,
  id: "pi",
  authTypes: () => ["api_key"],
};

const backends = (jcode: JcodeAccountBackend): Map<string, AccountBackend> =>
  new Map<string, AccountBackend>([
    ["pi", pi],
    ["claude", claudeClient],
    ["jcode", jcode],
  ]);

describe("Jcode's claim on a provider", () => {
  it("claims every provider Jcode serves, so no session of theirs leaves it", () => {
    const backend = new JcodeAccountBackend({});
    expect(backend.claimsProvider("openrouter")).toBe(true);
    expect(backend.claimsProvider(CLAUDE_PROVIDER_ID)).toBe(true);
    expect(backend.claimsProvider(GROK_PROVIDER_ID)).toBe(true);
  });

  it("claims nothing for a provider Jcode does not serve", () => {
    expect(new JcodeAccountBackend({}).claimsProvider("openai-codex")).toBe(false);
  });

  it("claims nothing while the checkout has switched Jcode off", () => {
    expect(new JcodeAccountBackend({ enabled: () => false }).claimsProvider("openrouter")).toBe(
      false,
    );
  });

  it("owns a claimed provider over the catalog's own backend, and serves it alone", () => {
    const jcode = new JcodeAccountBackend({});
    const map = backends(jcode);
    expect(owningBackendOf(map, CLAUDE_PROVIDER_ID)).toBe(jcode);
    expect(servingBackendsOf(map, CLAUDE_PROVIDER_ID)).toEqual([jcode]);
    // A provider nothing claims is served by the backend its catalog names.
    expect(servingBackendsOf(map, "openai-codex")).toEqual([pi]);
  });

  it("leaves a row recorded on another backend unserved while Jcode claims its provider", () => {
    const map = backends(new JcodeAccountBackend({}));
    const row = (backend: BackendId, providerId = CLAUDE_PROVIDER_ID): AccountRecord => ({
      id: "acct",
      providerId,
      backend,
      kind: "subscription_oauth",
      label: "me@example.com",
      enabled: true,
      createdAt: 0,
    });
    expect(rowIsServed(map, row("jcode"))).toBe(true);
    expect(rowIsServed(map, row("claude"))).toBe(false);
    // A provider nothing claims is served by the backend its catalog names.
    expect(rowIsServed(map, row("pi", "openai-codex"))).toBe(true);
    expect(backendForProvider(CLAUDE_PROVIDER_ID)).toBe("claude");
  });

  it("draws a claimed provider's row from Jcode's own way in", () => {
    const views = buildProviderViews({
      piProviders: () => [],
      backends: backends(new JcodeAccountBackend({ binary: () => undefined })),
      accounts: () => [],
    });
    const row = views.find((view) => view.id === CLAUDE_PROVIDER_ID);
    expect(row?.authTypes).toEqual(["oauth", "api_key"]);
  });
});
