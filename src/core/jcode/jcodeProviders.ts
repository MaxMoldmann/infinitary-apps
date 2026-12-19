import { CLAUDE_PROVIDER_ID, GROK_PROVIDER_ID } from "@shared/providers";

/**
 * The one table of providers Jcode serves (`docs/jcode-client.md`, "Providers").
 * Every place that connects, health-reads, binds or routes a Jcode account
 * reads a row here, so a provider is a row, never a branch of its own.
 */

/** How the person proves the sign-in to Jcode's own CLI. */
export type JcodeAuthKind = "oauth" | "device_code" | "api_key";

/** Where a provider's allowance is read from; `none` means the app reads no allowance for it. */
export type JcodeUsageSource = "jcode-usage" | "none";

export type JcodeProviderRow = {
  /** The id the app's provider catalog uses. */
  appId: string;
  /** The id Jcode signs the subscription in under (`jcode login -p <id>`, `auth status --json`). */
  jcodeId: string;
  /** What the subscription sign-in asks of the person. */
  authKind: JcodeAuthKind;
  /**
   * The prefix a session's model name carries so Jcode resolves it through
   * this provider: Jcode otherwise resolves a bare id through every provider
   * it knows and can pick one the account has no credential for.
   */
  prefix: string;
  /** `prefixed`: the account's model ids come from `listModels` and are named `<prefix>:<id>`. */
  modelRoute: "prefixed";
  usageSource: JcodeUsageSource;
  /**
   * What a pasted API key answers with instead of the subscription sign-in:
   * a different Jcode provider with its own prefix. Absent when the provider
   * has only the one way in.
   */
  apiKey?: { jcodeId: string; prefix: string };
};

export const JCODE_PROVIDER_ROWS: readonly JcodeProviderRow[] = [
  {
    appId: "openrouter",
    jcodeId: "openrouter",
    authKind: "api_key",
    prefix: "openrouter",
    modelRoute: "prefixed",
    // OpenRouter's key usage is read by `jcode usage --json` too (INA-62), but the
    // account keeps its spending budget until the allowance reader lands.
    usageSource: "none",
  },
  {
    appId: CLAUDE_PROVIDER_ID,
    jcodeId: "claude",
    authKind: "oauth",
    prefix: "claude",
    modelRoute: "prefixed",
    usageSource: "jcode-usage",
    apiKey: { jcodeId: "anthropic-api", prefix: "anthropic-api" },
  },
  {
    appId: GROK_PROVIDER_ID,
    jcodeId: "grok-build",
    authKind: "device_code",
    prefix: "grok-build",
    modelRoute: "prefixed",
    usageSource: "jcode-usage",
    apiKey: { jcodeId: "xai", prefix: "xai" },
  },
];

/** The provider whose Jcode path replaces its older sign-in outright (`claimsProvider`). */
export const JCODE_CLAIMED_PROVIDER_ID = "openrouter";

export function jcodeRowFor(appId: string): JcodeProviderRow | undefined {
  return JCODE_PROVIDER_ROWS.find((row) => row.appId === appId);
}

/**
 * The providers that keep today's sign-in and add Jcode beside it: a row
 * with a subscription sign-in of its own (`oauth` or `device_code`).
 */
export function jcodeAlsoOffers(appId: string): boolean {
  const row = jcodeRowFor(appId);
  return row !== undefined && row.authKind !== "api_key";
}

/** The Jcode provider id a sign-in of this kind uses: the subscription's, or the key's own. */
export function jcodeIdFor(row: JcodeProviderRow, type: "oauth" | "api_key"): string {
  if (type === "api_key" && row.apiKey) return row.apiKey.jcodeId;
  return row.jcodeId;
}

/** The prefix a model name carries for a sign-in of this kind: the subscription's, or the key's own provider's. */
export function jcodePrefixFor(row: JcodeProviderRow, type: "oauth" | "api_key"): string {
  if (type === "api_key" && row.apiKey) return row.apiKey.prefix;
  return row.prefix;
}

/** Every Jcode id a provider's account may hold a credential under, subscription first. */
export function jcodeIdsOf(row: JcodeProviderRow): string[] {
  return row.apiKey ? [row.jcodeId, row.apiKey.jcodeId] : [row.jcodeId];
}
