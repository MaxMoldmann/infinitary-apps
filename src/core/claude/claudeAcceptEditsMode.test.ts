import { describe, expect, it } from "vitest";
import { claudeModeWorks, OPEN_CLAUDE_MODE_POLICY } from "./claudePermissionMode";

const bypassOff = { ...OPEN_CLAUDE_MODE_POLICY, bypassOff: true };

describe("a client that starts in accept-edits mode", () => {
  it("still works for a crewmate, whose action gate answers each prompt", () => {
    expect(claudeModeWorks("acceptEdits", "auto", "crew", bypassOff)).toBe(true);
  });

  it("still works for the first mate while the app's allow rule counts", () => {
    expect(claudeModeWorks("acceptEdits", "default", "app-tools", bypassOff)).toBe(true);
  });

  it("stops the first mate when the policy ignores the app's allow rule", () => {
    const rulesOnly = { ...bypassOff, managedRulesOnly: true };
    expect(claudeModeWorks("acceptEdits", "auto", "app-tools", rulesOnly)).toBe(false);
  });

  it("leaves a mode that asks for every edit out", () => {
    expect(claudeModeWorks("plan", "default", "app-tools", bypassOff)).toBe(false);
  });
});
