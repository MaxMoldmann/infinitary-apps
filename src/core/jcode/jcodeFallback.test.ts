/** A fall back from Jcode drops that provider's claim and keeps its accounts (docs/jcode-client.md). */
import { CLAUDE_PROVIDER_ID, GROK_PROVIDER_ID } from "@shared/providers";
import { describe, expect, it } from "vitest";
import { JcodeAccountBackend } from "./jcodeAccountBackend";

describe("JcodeAccountBackend fall back", () => {
  it("claims every provider Jcode serves, so no session of theirs leaves it", () => {
    const backend = new JcodeAccountBackend({});
    expect(backend.claimsProvider("openrouter")).toBe(true);
    expect(backend.claimsProvider(CLAUDE_PROVIDER_ID)).toBe(true);
    expect(backend.claimsProvider(GROK_PROVIDER_ID)).toBe(true);
    expect(backend.offersProvider("openrouter")).toBe(false);
    expect(backend.offersProvider(CLAUDE_PROVIDER_ID)).toBe(false);
  });

  it("drops the claim of the one provider that fell back and keeps the others", () => {
    const backend = new JcodeAccountBackend({});
    backend.fallBack("openrouter");
    expect(backend.claimsProvider("openrouter")).toBe(false);
    expect(backend.offersProvider("openrouter")).toBe(true);
    expect(backend.fellBack("openrouter")).toBe(true);
    expect(backend.fellBack(GROK_PROVIDER_ID)).toBe(false);
    expect(backend.claimsProvider(GROK_PROVIDER_ID)).toBe(true);
    expect(backend.offersProvider(GROK_PROVIDER_ID)).toBe(false);
  });

  it("claims and offers nothing for a provider Jcode does not serve", () => {
    const backend = new JcodeAccountBackend({});
    expect(backend.claimsProvider("openai-codex")).toBe(false);
    expect(backend.offersProvider("openai-codex")).toBe(false);
  });

  it("claims and offers nothing while the checkout has switched Jcode off", () => {
    const backend = new JcodeAccountBackend({ enabled: () => false });
    expect(backend.claimsProvider("openrouter")).toBe(false);
    expect(backend.offersProvider("openrouter")).toBe(false);
  });
});
