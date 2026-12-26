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
   * How Jcode's route catalog places this provider's ids (`getRuntimeInfo`
   * routes): by `api_method` first, since a bracket-suffixed or shared id also
   * sits on other providers' routes, and by the route's `provider` name only
   * when the route names no method. Matched case-insensitively, and a method's
   * `@<account>` suffix (`claude-oauth@claude-1`) is dropped first.
   */
  routes: { methods: readonly string[]; providers: readonly string[] };
  /**
   * The daemon's `listModels` cannot list this provider when an account is read
   * (none of Grok Build's ids are in it, and it answers for OpenRouter before the
   * catalog has downloaded), so its ids come from
   * `jcode model list --provider <id> --json` in the account's home.
   */
  listsByCli?: boolean;
  /**
   * The daemon variable that caps one request's output for this provider, or
   * absent when Jcode has no dial for it (Grok Build's output cap is Jcode's own).
   */
  outputCapEnv?: string;
  /** How `jcode usage --json` names this provider's report (`provider_name`), matched at its start. */
  usageName: RegExp;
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
    // `jcode usage --json` reads the key's Credits and Key limit; the account's
    // spending budget stays beside that reading (`docs/quota.md`).
    usageSource: "jcode-usage",
    routes: { methods: ["openrouter"], providers: ["openrouter"] },
    outputCapEnv: "JCODE_OPENROUTER_MAX_TOKENS",
    listsByCli: true,
    usageName: /^openrouter/i,
  },
  {
    appId: CLAUDE_PROVIDER_ID,
    jcodeId: "claude",
    authKind: "oauth",
    prefix: "claude",
    modelRoute: "prefixed",
    usageSource: "jcode-usage",
    routes: { methods: ["claude-oauth", "claude-api"], providers: ["anthropic"] },
    outputCapEnv: "JCODE_ANTHROPIC_MAX_TOKENS",
    usageName: /^anthropic/i,
    apiKey: { jcodeId: "anthropic-api", prefix: "anthropic-api" },
  },
  {
    appId: GROK_PROVIDER_ID,
    jcodeId: "grok-build",
    authKind: "device_code",
    prefix: "grok-build",
    modelRoute: "prefixed",
    usageSource: "jcode-usage",
    // i18n-exempt: the provider name Jcode's runtime reports on a route, matched not shown
    routes: { methods: ["grok-build-acp", "grok-build", "xai"], providers: ["grok build", "xai"] },
    listsByCli: true,
    usageName: /^(grok|xai)/i,
    apiKey: { jcodeId: "xai", prefix: "xai" },
  },
];

/**
 * OpenRouter: Jcode's first provider, and the one a reader means when it
 * names no provider.
 */
export const JCODE_OPENROUTER_PROVIDER_ID = "openrouter";

/**
 * Whether Jcode serves a provider at all: a row in the table above. Every
 * provider it serves is Jcode's while it is admitted, so the same table
 * decides what the runtime claims and what it leaves to Pi
 * (`docs/jcode-client.md`, "Admission").
 */
export function jcodeServes(appId: string): boolean {
  return jcodeRowFor(appId) !== undefined;
}

/** The env entries that cap a provider's output for its daemon: none for a provider with no dial. */
export function jcodeOutputCapEnv(
  row: JcodeProviderRow | undefined,
  tokens: number,
): Record<string, string> {
  return row?.outputCapEnv ? { [row.outputCapEnv]: String(tokens) } : {};
}

/** Every provider's output-cap dial at one value, for a daemon an account operation starts first. */
export function jcodeAllOutputCaps(tokens: number): Record<string, string> {
  return Object.assign({}, ...JCODE_PROVIDER_ROWS.map((row) => jcodeOutputCapEnv(row, tokens)));
}

export function jcodeRowFor(appId: string): JcodeProviderRow | undefined {
  return JCODE_PROVIDER_ROWS.find((row) => row.appId === appId);
}

/**
 * A served model under the app's provider id. Jcode reports its own name for
 * the asked provider (`Claude` for `anthropic-claude`), and the app compares the
 * opened model with the asked one. Another provider's name stays as reported.
 */
export function jcodeServedRef(
  asked: { provider: string; id: string } | undefined,
  served: { provider: string; id: string },
): { provider: string; id: string } {
  const row = asked && jcodeRowFor(asked.provider);
  if (!row) return served;
  const names = [row.jcodeId, row.apiKey?.jcodeId, ...row.routes.providers];
  return names.includes(served.provider.toLowerCase())
    ? { provider: row.appId, id: served.id }
    : served;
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
