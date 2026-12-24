import { execFile } from "node:child_process";
import * as m from "@shared/i18n/messages.generated";
import type { QuotaWindowView } from "@shared/quota";
import { asNumber, asRecord, asString, clampPercent } from "../quota/json";
import type { ProviderOutcome } from "../quota/outcome";
import { buildWindow, parseTimestamp } from "../quota/pace";
import { claudeWindowLabel } from "../quota/providers/claude";
import { jcodeChildEnv } from "./jcodeLogin";
import type { JcodeProviderRow } from "./jcodeProviders";

/**
 * The Jcode allowance reader (`docs/quota.md`, "Read through Jcode"): the
 * account's own Jcode runs `jcode usage --json` in the account's home, and the
 * report names each provider it can read with its limits and extra lines.
 * The app keeps no credential: the command runs where Jcode keeps the login
 * (the OpenRouter key's usage included), and only its JSON comes back.
 */

const USAGE_TIMEOUT_MS = 30_000;

export type JcodeUsageRun =
  | { ok: true; stdout: string }
  | { ok: false; reason: "client_missing" | "unknown" };

/** Run `jcode usage --json` in an account's home. */
export async function runJcodeUsage(
  home: string,
  binary: string | undefined,
): Promise<JcodeUsageRun> {
  if (!binary) return { ok: false, reason: "client_missing" };
  return await new Promise<JcodeUsageRun>((resolve) => {
    execFile(
      binary,
      ["usage", "--json"],
      {
        env: jcodeChildEnv(home),
        timeout: USAGE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) =>
        resolve(error ? { ok: false, reason: "unknown" } : { ok: true, stdout: String(stdout) }),
    );
  });
}

/** Jcode's own window names, mapped to the ids the sensor's classification already reads. */
function windowId(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower === "5-hour window") return "five_hour";
  if (lower === "7-day window") return "seven_day";
  const model = lower.match(/^7-day ([a-z0-9. -]+) window$/);
  if (model?.[1]) return `seven_day_${model[1].trim().replace(/[^a-z0-9]+/g, "_")}`;
  if (lower === "credits") return "credits";
  if (lower === "key limit") return "key_limit";
  return `jcode_${lower.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`;
}

function labelOf(id: string, name: string): string {
  return id === "five_hour" || id === "seven_day" ? claudeWindowLabel(id) : name.trim();
}

/** The lines of a report that name an amount in dollars, as Jcode words them. */
function dollarLines(extra: unknown): string | undefined {
  if (!Array.isArray(extra)) return undefined;
  const lines = extra.flatMap((entry) => {
    if (!Array.isArray(entry)) return [];
    const [key, value] = entry;
    return typeof key === "string" && typeof value === "string" && value.includes("$")
      ? [`${key} ${value}`]
      : [];
  });
  return lines.length > 0 ? lines.join(" · ") : undefined;
}

/**
 * One account's allowance from a `jcode usage --json` answer. Every window is
 * Jcode's own percent used, read as left; OpenRouter's Credits and Key limit
 * carry no reset time, and its dollar lines ride as the row's detail. A
 * provider report with no limits (Grok's, today) is not measured, with the
 * reason, never a zero; an answer that is not the report is unavailable.
 */
export function jcodeUsageOutcome(
  stdout: string,
  row: JcodeProviderRow,
  now: number,
): ProviderOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: "unavailable", windows: [], reason: "jcode_usage_unreadable" };
  }
  const providers = asRecord(parsed)?.providers;
  if (!Array.isArray(providers))
    return { status: "unavailable", windows: [], reason: "jcode_usage_unreadable" };
  const report = providers
    .map(asRecord)
    .find((entry) => row.usageName.test(asString(entry?.provider_name) ?? ""));
  const failure = asString(report?.error);
  if (failure) return { status: "unavailable", windows: [], reason: "jcode_usage_error" };
  const windows: QuotaWindowView[] = [];
  const limits = Array.isArray(report?.limits) ? report.limits : [];
  for (const entry of limits) {
    const limit = asRecord(entry);
    const name = asString(limit?.name);
    const used = asNumber(limit?.usage_percent);
    if (!name || used === undefined) continue;
    const id = windowId(name);
    const resetsAtMs = parseTimestamp(limit?.resets_at);
    windows.push(
      buildWindow({
        id,
        label: labelOf(id, name),
        percentRemaining: clampPercent(100 - used),
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        now,
      }),
    );
  }
  if (windows.length === 0)
    return {
      status: "not_measured",
      windows: [],
      reason: "jcode_no_windows",
      detail: m.settingsJcodeNoWindows(),
    };
  const detail = row.authKind === "api_key" ? dollarLines(report?.extra_info) : undefined;
  return { status: "ok", windows, measuredAt: now, ...(detail ? { detail } : {}) };
}
