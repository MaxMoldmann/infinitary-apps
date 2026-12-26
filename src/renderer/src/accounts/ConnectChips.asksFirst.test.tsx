import type { ProviderView } from "@shared/providers";
import { describe, expect, it } from "vitest";
import { asksFirst } from "./ConnectChips";

/**
 * Intent: the captain's ask that every agent run on Jcode - the connect step
 * asks which way in only when a row has more than one, since nothing signs a
 * provider in beside Jcode now (src/core/jcode/jcodeAccountBackend.ts, its
 * claim). The Claude row's two ways in are both Jcode's own.
 */

const row = (id: string, name: string, authTypes: ProviderView["authTypes"]): ProviderView => ({
  id,
  name,
  tier: "subscription",
  authTypes,
  connected: false,
  billedPerToken: false,
});

describe("the connect step's ask-first rule", () => {
  it("asks which way in on a row Jcode serves with both, and starts a one-way row at once", () => {
    expect(asksFirst(row("anthropic-claude", "Claude", ["oauth", "api_key"]))).toBe(true);
    expect(asksFirst(row("openai-codex", "Codex", ["oauth"]))).toBe(false);
  });
});
