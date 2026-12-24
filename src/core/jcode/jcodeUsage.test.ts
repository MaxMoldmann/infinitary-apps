import { describe, expect, it } from "vitest";
import { jcodeRowFor } from "./jcodeProviders";
import { jcodeUsageOutcome } from "./jcodeUsage";

const NOW = Date.parse("2026-12-19T16:14:00Z");

function row(appId: string) {
  const found = jcodeRowFor(appId);
  if (!found) throw new Error(`no row for ${appId}`);
  return found;
}

// `jcode usage --json` as the runtime printed it signed in to a Claude subscription
// (the account's email is masked by Jcode itself).
const CLAUDE_REPORT = JSON.stringify({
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
      extra_info: [
        ["Extra usage (long context)", "disabled"],
        ["Today", "9,375 in · 113 out · $0.04 est."],
      ],
      error: null,
    },
  ],
});

// The same command for an OpenRouter key: Credits carries no reset time.
const OPENROUTER_REPORT = JSON.stringify({
  providers: [
    {
      provider_name: "OpenRouter",
      limits: [
        { name: "Credits", usage_percent: 96.21248, resets_at: null, reset_in: null },
        { name: "Key limit", usage_percent: 20.0, resets_at: null, reset_in: null },
      ],
      extra_info: [
        ["Balance", "$26.89 / $710.00"],
        ["Today", "$1.08"],
        ["Tracking", "Jcode only"],
      ],
      error: null,
    },
  ],
});

describe("the Jcode allowance reader (INA-62: read Claude, Grok and OpenRouter through Jcode)", () => {
  it("reads a Claude subscription's two windows as the session and weekly windows with their resets", () => {
    const outcome = jcodeUsageOutcome(CLAUDE_REPORT, row("anthropic-claude"), NOW);
    expect(outcome.status).toBe("ok");
    expect(
      outcome.windows.map((window) => [
        window.id,
        window.label,
        window.percentRemaining,
        window.resetsAtMs,
      ]),
    ).toEqual([
      ["five_hour", "session", 93, Date.parse("2026-12-19T20:20:00Z")],
      ["seven_day", "weekly", 71, Date.parse("2026-12-25T06:00:00Z")],
    ]);
    expect(outcome.detail).toBeUndefined();
  });

  it("reads OpenRouter's Credits and Key limit with no reset and keeps its dollar lines", () => {
    const outcome = jcodeUsageOutcome(OPENROUTER_REPORT, row("openrouter"), NOW);
    expect(outcome.status).toBe("ok");
    expect(outcome.windows.map((window) => [window.id, window.label])).toEqual([
      ["credits", "Credits"],
      ["key_limit", "Key limit"],
    ]);
    expect(outcome.windows[0]?.percentRemaining).toBeCloseTo(3.78752, 4);
    expect(outcome.windows[1]?.percentRemaining).toBe(80);
    expect(outcome.windows.every((window) => window.resetsAtMs === undefined)).toBe(true);
    expect(outcome.detail).toBe("Balance $26.89 / $710.00 · Today $1.08");
  });

  it("does not read another provider's report as this account's", () => {
    const outcome = jcodeUsageOutcome(OPENROUTER_REPORT, row("anthropic-claude"), NOW);
    expect(outcome).toMatchObject({
      status: "not_measured",
      windows: [],
      reason: "jcode_no_windows",
    });
  });

  it("is not measured, with the reason, when Jcode reports no windows (a Grok sign-in's empty report)", () => {
    const outcome = jcodeUsageOutcome(JSON.stringify({ providers: [] }), row("xai"), NOW);
    expect(outcome).toMatchObject({
      status: "not_measured",
      windows: [],
      reason: "jcode_no_windows",
    });
    expect(outcome.detail).toContain("Jcode reported no usage windows");
  });

  it("is unavailable, never a zero, when the answer is not the report or names an error", () => {
    expect(jcodeUsageOutcome("Error: boom", row("anthropic-claude"), NOW)).toMatchObject({
      status: "unavailable",
      windows: [],
      reason: "jcode_usage_unreadable",
    });
    const failed = JSON.stringify({
      providers: [{ provider_name: "OpenRouter", limits: [], extra_info: [], error: "401" }],
    });
    expect(jcodeUsageOutcome(failed, row("openrouter"), NOW)).toMatchObject({
      status: "unavailable",
      reason: "jcode_usage_error",
    });
  });
});
