import { execFile } from "node:child_process";
import { chmodSync, mkdirSync } from "node:fs";
import { REFRESH_TOKEN_LAPSED } from "@shared/credentialHealth";
import * as m from "@shared/i18n/messages.generated";
import type {
  AccountBackend,
  AccountBinding,
  AccountLoginRequest,
  AccountStatus,
  LogoutOutcome,
} from "../accounts/accountBackend";
import { type AccountRef, statusFromHealth } from "../accounts/accountBackend";
import type { CredentialHealth, RenewalOutcome, RenewReason } from "../accounts/credentialHealth";
import { hostEnv } from "../hostEnv";
import type { CatalogReader, CatalogReadResult, ServedModel } from "../models/servedModels";
import {
  acquireJcodeInstance,
  jcodeBinary,
  type JcodeBinaryLocation,
  loadJcodeSdk,
  releaseJcodeInstance,
} from "./jcodeInstance";

/** The provider Jcode signs in and the app offers on its path (`docs/jcode-client.md`). */
export const JCODE_PROVIDER_ID = "openrouter";

const AUTH_STATUS_TIMEOUT_MS = 20_000;

export type JcodeAccountBackendOptions = {
  /** Whether Jcode is admitted in this checkout; absent is admitted for a directly constructed backend. */
  enabled?: () => boolean;
  /** Environment for finding the binary; production reads `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Resolves the Jcode binary for `jcode auth status --json`; tests point at a stand-in CLI. */
  binary?: () => string | undefined | Promise<string | undefined>;
  /** Where this build keeps the Jcode binary; absent resolves through the SDK's package. */
  binaryLocation?: JcodeBinaryLocation;
  /** Harness key provisioning; tests stand in a daemon. */
  setApiKey?: (home: string, provider: string, key: string) => Promise<void>;
  /** The OpenRouter ids Jcode lists; tests stand in the daemon or listModels answer. */
  listModels?: (home: string, provider: string) => Promise<string[]>;
};

type AuthStatusRun =
  | { ok: true; stdout: string }
  | { ok: false; reason: "client_missing" | "unknown" };

type JcodeAuthStatusReport = {
  providers?: Array<{ id?: unknown; status?: unknown }>;
};

/** The Jcode CLI's auth status report: only its JSON reaches the app, never any store file. */
async function runAuthStatus(home: string, binary: string | undefined): Promise<AuthStatusRun> {
  if (!binary) return { ok: false, reason: "client_missing" };
  return await new Promise<AuthStatusRun>((resolve) => {
    execFile(
      binary,
      ["auth", "status", "--json"],
      {
        env: { ...hostEnv(), JCODE_HOME: home, JCODE_NO_TELEMETRY: "1" },
        timeout: AUTH_STATUS_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) resolve({ ok: false, reason: "unknown" });
        else resolve({ ok: true, stdout: String(stdout) });
      },
    );
  });
}

/**
 * Turn `jcode auth status --json` into the app's credential health. Only the
 * harness's own answer is proof: `available` is connected, `expired` is a
 * lapsed sign-in, `not_configured` is unsigned, and a missing or unreadable
 * answer is unknown rather than a fabricated sign-out.
 */
export function jcodeHealthFromAuthStatus(
  stdout: string,
  providerId: string = JCODE_PROVIDER_ID,
): CredentialHealth {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { state: "degraded", reason: "unknown" };
  }
  if (!parsed || typeof parsed !== "object") return { state: "degraded", reason: "unknown" };
  const report = parsed as JcodeAuthStatusReport;
  if (!Array.isArray(report.providers)) return { state: "degraded", reason: "unknown" };
  const entry = report.providers.find(
    (provider): provider is { id: string; status?: unknown } =>
      provider !== null &&
      typeof provider === "object" &&
      (provider as { id?: unknown }).id === providerId,
  );
  if (!entry) return { state: "degraded", reason: "unknown" };
  const status = typeof entry.status === "string" ? entry.status : "";
  if (status === "available") return { state: "healthy", authType: "api_key" };
  if (status === "expired") return { state: "needs_reauth", reason: REFRESH_TOKEN_LAPSED };
  if (status === "not_configured") return { state: "unsigned" };
  return { state: "degraded", reason: "unknown" };
}

async function defaultBinary(
  env: NodeJS.ProcessEnv = process.env,
  location?: JcodeBinaryLocation,
): Promise<string | undefined> {
  const sdk = await loadJcodeSdk();
  return jcodeBinary(sdk, env, location);
}

/** Provision a key into the account's own Jcode home through the SDK harness. */
async function defaultSetApiKey(
  home: string,
  provider: string,
  key: string,
  env?: NodeJS.ProcessEnv,
  binaryLocation?: JcodeBinaryLocation,
): Promise<void> {
  const instance = await acquireJcodeInstance({
    home,
    workingDir: home,
    ...(env ? { env } : {}),
    ...(binaryLocation ? { binaryLocation } : {}),
  });
  try {
    // The bridge refuses stateful requests until the connection is attached to a workspace.
    await instance.client.createSession({ workingDir: home });
    await instance.client.setApiKey(provider, key);
  } finally {
    await releaseJcodeInstance(instance);
  }
}

/**
 * Read the OpenRouter ids from Jcode's own `listModels`, keeping each id
 * opaque (bracket suffixes included). The daemon lists every provider's ids
 * as bare strings, so the runtime's route catalog places each id with its
 * provider before OpenRouter's entries are handed to the served-models read.
 */
export type JcodeModelRoute = { model: string; provider?: string; api_method?: string };

/** Keep listModels ids that Jcode placed on a route for this provider. */
export function jcodeOpenRouterModelIds(
  models: readonly string[],
  routes: readonly JcodeModelRoute[],
  provider: string = JCODE_PROVIDER_ID,
): string[] {
  const wanted = provider.trim().toLowerCase();
  const routed = new Set(
    routes
      .filter((route) => {
        // Jcode labels OpenRouter routes by their upstream provider (Google,
        // Amazon Bedrock, auto...) and names the OpenRouter method in
        // api_method; a route without that field still matches by provider.
        const method = String(route.api_method ?? "")
          .trim()
          .toLowerCase();
        if (method) return method === wanted;
        return (
          String(route.provider ?? "")
            .trim()
            .toLowerCase() === wanted
        );
      })
      .map((route) => route.model),
  );
  return models.filter((id) => routed.has(id));
}

async function defaultListModels(
  home: string,
  provider: string,
  env?: NodeJS.ProcessEnv,
  binaryLocation?: JcodeBinaryLocation,
): Promise<string[]> {
  const instance = await acquireJcodeInstance({
    home,
    workingDir: home,
    ...(env ? { env } : {}),
    ...(binaryLocation ? { binaryLocation } : {}),
  });
  try {
    const created = await instance.client.createSession({ workingDir: home });
    const { models } = await instance.client.listModels(created.session_id);
    const info = await instance.client.getRuntimeInfo(created.session_id);
    return jcodeOpenRouterModelIds(models, info.routes ?? [], provider);
  } finally {
    await releaseJcodeInstance(instance);
  }
}

/**
 * The Jcode account backend (plan task 2): one isolated Jcode home per
 * account, a pasted API key provisioned only through the harness, and
 * credential health read only from `jcode auth status --json`. The app never
 * reads or parses a credential file in the Jcode store (`docs/jcode-client.md`).
 */
export class JcodeAccountBackend implements AccountBackend {
  readonly id = "jcode" as const;
  private readonly setKey: (home: string, provider: string, key: string) => Promise<void>;
  private readonly list: (home: string, provider: string) => Promise<string[]>;

  constructor(private readonly options: JcodeAccountBackendOptions = {}) {
    this.setKey =
      options.setApiKey ??
      ((home, provider, key) =>
        defaultSetApiKey(home, provider, key, options.env, options.binaryLocation));
    this.list =
      options.listModels ??
      ((home, provider) =>
        defaultListModels(home, provider, options.env, options.binaryLocation));
  }

  private admitted(): boolean {
    return this.options.enabled ? this.options.enabled() : true;
  }

  claimsProvider(providerId: string): boolean {
    return this.admitted() && providerId === JCODE_PROVIDER_ID;
  }

  authTypes(providerId: string): ("oauth" | "api_key")[] {
    return this.claimsProvider(providerId) ? ["api_key"] : [];
  }

  binding(account: AccountRef): AccountBinding {
    return { via: "jcode-home", home: account.dir };
  }

  async login(request: AccountLoginRequest): Promise<void> {
    if (!this.admitted() || request.providerId !== JCODE_PROVIDER_ID) {
      throw new Error("This provider is not available to connect.");
    }
    if (request.type !== "api_key") {
      throw new Error("This provider signs in with an API key.");
    }
    if (request.bridge.signal?.aborted) throw new Error(m.accountsJcodeSignInCancelled());
    const key = await this.askForApiKey(request);
    if (request.bridge.signal?.aborted) throw new Error(m.accountsJcodeSignInCancelled());
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new Error(m.accountsJcodeKeyRequired());
    }
    mkdirSync(request.dir, { recursive: true, mode: 0o700 });
    chmodSync(request.dir, 0o700);
    await this.setKey(request.dir, request.providerId, key.trim());
  }

  private askForApiKey(request: AccountLoginRequest): Promise<string> {
    return request.bridge.prompt({
      promptId: `jcode-api-key:${request.accountId}`,
      providerId: request.providerId,
      accountId: request.accountId,
      kind: "secret",
      message: m.accountsJcodeKeyPrompt(),
      placeholder: m.accountsJcodeKeyPlaceholder(),
    });
  }

  async logout(_account: AccountRef): Promise<LogoutOutcome | undefined> {
    // Removing the account deletes its isolated home; there is no vendor
    // refresh or session to revoke for a pasted API key.
    return undefined;
  }

  async health(account: AccountRef): Promise<CredentialHealth> {
    if (!this.admitted()) return { state: "degraded", reason: "client_missing" };
    const binary = this.options.binary
      ? await this.options.binary()
      : await defaultBinary(this.options.env, this.options.binaryLocation);
    const run = await runAuthStatus(account.dir, binary);
    if (!run.ok) {
      return {
        state: "degraded",
        reason: run.reason === "client_missing" ? "client_missing" : "unknown",
      };
    }
    return jcodeHealthFromAuthStatus(run.stdout, account.providerId);
  }

  async status(account: AccountRef): Promise<AccountStatus> {
    return statusFromHealth(await this.health(account));
  }

  async renew(_account: AccountRef, _reason: RenewReason): Promise<RenewalOutcome> {
    // A pasted API key does not refresh; a refusal is its only renewal.
    return { outcome: "unsupported" };
  }

  /** The OpenRouter model ids Jcode lists in this account's home. */
  async openRouterModels(home: string): Promise<string[]> {
    return await this.list(home, JCODE_PROVIDER_ID);
  }
}

/**
 * The account's own OpenRouter list, read from Jcode's `listModels` answer:
 * a provider with no Jcode account here returns `skipped` (never a log), and
 * an empty or failed read falls back to the shipped catalog as every read does.
 */
export function jcodeCatalogReader(
  backend: JcodeAccountBackend,
  homeOf: (accountId: string) => string | undefined,
): CatalogReader {
  return async (account): Promise<CatalogReadResult> => {
    const home = homeOf(account.accountId);
    if (!home) return { status: "skipped" };
    try {
      const models = await backend.openRouterModels(home);
      if (models.length === 0) {
        return { status: "failed", reason: "unrecognised" };
      }
      const served: ServedModel[] = models.map((id) => ({ id }));
      return { status: "ok", models: served };
    } catch {
      return { status: "failed", reason: "error" };
    }
  };
}
