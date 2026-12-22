/** A fall back from Jcode drops its claim and keeps its accounts (docs/jcode-client.md). */
import { describe, expect, it } from "vitest";
import { JcodeAccountBackend } from "./jcodeAccountBackend";

describe("JcodeAccountBackend fall back", () => {
  it("stops claiming OpenRouter but still offers it, and leaves other providers be", () => {
    const backend = new JcodeAccountBackend({});
    expect(backend.claimsProvider("openrouter")).toBe(true);
    expect(backend.offersProvider("openrouter")).toBe(false);
    backend.fallBack("openrouter");
    expect(backend.claimsProvider("openrouter")).toBe(false);
    expect(backend.offersProvider("openrouter")).toBe(true);
    expect(backend.fellBack("openrouter")).toBe(true);
    expect(backend.fellBack("xai")).toBe(false);
    expect(backend.offersProvider("xai")).toBe(true);
  });
});
