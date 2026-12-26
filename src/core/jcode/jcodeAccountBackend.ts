import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { REFRESH_TOKEN_LAPSED } from "@shared/credentialHealth";
import * as m from "@shared/i18n/messages.generated";
import { CLAUDE_PROVIDER_ID, catalogEntry } from "@shared/providers";
import type {
  AccountBackend,
  AccountBinding,
  AccountLoginRequest,
  AccountStatus,
  LogoutOutcome,
  SavedSignIn,
} from "../accounts/accountBackend";
import { type AccountRef, statusFromHealth } from "../accounts/accountBackend";
import type { CredentialHealth, RenewalOutcome, RenewReason } from "../accounts/credentialHealth";
import type { CatalogReader, CatalogReadResult, ServedModel } from "../models/servedModels";
import type { ProviderOutcome } from "../quota/outcome";
import {
  acquireJcodeInstance,
  type JcodeBinaryLocation,
  jcodeBinary,
  releaseJcodeInstance,
} from "./jcodeInstance";
import {
  ADDRESS_WAIT_MS,
  addressIn,
  CODE_EXCHANGE_WAIT_MS,
  deviceCodeIn,
  importClaudeSignInWithCli,
  JCODE_DEVICE_WAIT_MS,
  type JcodeChildHandle,
  jcodeChildEnv,
  saveKeyWithCli,
  startJcode,
  waitForOutput,
} from "./jcodeLogin";
import {
  JCODE_OPENROUTER_PROVIDER_ID,
  type JcodeProviderRow,
  jcodeIdFor,
  jcodeIdsOf,
  jcodeRowFor,
  jcodeServes,
} from "./jcodeProviders";
import { type JcodeUsageRun, jcodeUsageOutcome, runJcodeUsage } from "./jcodeUsage";

/** OpenRouter, Jcode's first provider: what a reader means when it names none. */
export const JCODE_PROVIDER_ID = JCODE_OPENROUTER_PROVIDER_ID;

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
  /** The ids Jcode lists for a provider's account; tests stand in the daemon or listModels answer. */
  listModels?: (home: string, provider: string) => Promise<string[]>;
  /** Runs `jcode usage --json` in a home; tests point at a stand-in answer. */
  usage?: (home: string) => Promise<JcodeUsageRun>;
};

type AuthStatusRun =
  | { ok: true; stdout: string }
  | { ok: false; reason: "client_missing" | "unknown" };

type JcodeAuthStatusEntry = {
  id?: unknown;
  status?: unknown;
  email?: unknown;
  plan?: unknown;
  organization?: unknown;
};

type JcodeAuthStatusReport = {
  providers?: JcodeAuthStatusEntry[];
};

/** The Jcode CLI's auth status report: only its JSON reaches the app, never any store file. */
async function runAuthStatus(home: string, binary: string | undefined): Promise<AuthStatusRun> {
  if (!binary) return { ok: false, reason: "client_missing" };
  return await new Promise<AuthStatusRun>((resolve) => {
    execFile(
      binary,
      ["auth", "status", "--json"],
      {
        env: jcodeChildEnv(home),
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
 * answer is unknown rather than a fabricated sign-out. A provider with a key
 * answer (`anthropic-api`, `xai`) reads every id the account may hold, the
 * available one first; the identity is whatever the CLI itself names.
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
  const row = jcodeRowFor(providerId);
  const ids = row ? jcodeIdsOf(row) : [providerId];
  const entries = ids
    .map((id) =>
      report.providers?.find(
        (provider): provider is JcodeAuthStatusEntry =>
          provider !== null && typeof provider === "object" && provider.id === id,
      ),
    )
    .filter((entry): entry is JcodeAuthStatusEntry => entry !== undefined);
  if (entries.length === 0) return { state: "degraded", reason: "unknown" };
  const statusOf = (entry: JcodeAuthStatusEntry) =>
    typeof entry.status === "string" ? entry.status : "";
  const entry = entries.find((one) => statusOf(one) === "available") ?? entries[0];
  if (!entry) return { state: "degraded", reason: "unknown" };
  const status = statusOf(entry);
  if (status === "available") {
    const viaKey = row?.apiKey !== undefined && entry.id === row.apiKey.jcodeId;
    const authType = viaKey || row?.authKind === "api_key" || !row ? "api_key" : "oauth";
    const identity = identityOf(entry);
    return {
      state: "healthy",
      authType,
      ...(identity ? { identity } : {}),
    };
  }
  if (status === "expired") return { state: "needs_reauth", reason: REFRESH_TOKEN_LAPSED };
  if (status === "not_configured") return { state: "unsigned" };
  return { state: "degraded", reason: "unknown" };
}

/** The identity Jcode's own CLI names for a sign-in; never read from a credential file. */
function identityOf(
  entry: JcodeAuthStatusEntry,
): { label?: string; plan?: string; organization?: string } | undefined {
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  const label = text(entry.email);
  const plan = text(entry.plan);
  const organization = text(entry.organization);
  if (!label && !plan && !organization) return undefined;
  return {
    ...(label ? { label } : {}),
    ...(plan ? { plan } : {}),
    ...(organization ? { organization } : {}),
  };
}

function defaultBinary(
  env: NodeJS.ProcessEnv = process.env,
  location?: JcodeBinaryLocation,
): string | undefined {
  return jcodeBinary(env, location);
}

/** Provision a key into the account's own Jcode home through the SDK harness. */
async function defaultSetApiKey(
  home: string,
  provider: string,
  key: string,
  env?: NodeJS.ProcessEnv,
  binaryLocation?: JcodeBinaryLocation,
): Promise<void> {
  if (provider !== JCODE_OPENROUTER_PROVIDER_ID) {
    const binary = defaultBinary(env, binaryLocation);
    if (!binary) throw new Error(m.accountsJcodeNoClient());
    await saveKeyWithCli(binary, home, provider, key);
    return;
  }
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
 * One route of Jcode's catalog (`getRuntimeInfo` routes). The daemon lists
 * every provider's ids as bare strings, so the route catalog places each id
 * with its provider before one provider's ids are handed to the served-models
 * read; each id stays opaque, bracket suffixes included.
 */
export type JcodeModelRoute = {
  model: string;
  provider?: string;
  api_method?: string;
  method?: string;
  available?: boolean;
};

/** A route's method without the `@<account>` suffix Jcode appends to a named login. */
function routeMethod(route: JcodeModelRoute): string {
  const method = String(route.api_method ?? route.method ?? "")
    .trim()
    .toLowerCase();
  return method.split("@")[0] ?? "";
}

/**
 * The per-provider route filter: keep the `listModels` ids Jcode placed on a
 * route of this provider's row. A route's method decides when it names one (an
 * OpenRouter route is labelled by its upstream provider, Google or Amazon
 * Bedrock, and names OpenRouter only in the method); a route without a method
 * matches by provider name.
 */
export function jcodeModelIds(
  models: readonly string[],
  routes: readonly JcodeModelRoute[],
  row: JcodeProviderRow,
): string[] {
  const methods = new Set(row.routes.methods);
  const providers = new Set(row.routes.providers);
  const routed = new Set(
    routes
      .filter((route) => {
        const method = routeMethod(route);
        if (method) return methods.has(method);
        return providers.has(
          String(route.provider ?? "")
            .trim()
            .toLowerCase(),
        );
      })
      .map((route) => route.model),
  );
  return models.filter((id) => routed.has(id));
}

/** `jcode model list --provider <id> --json`: the ids a provider lists that its own route reports available. */
export function jcodeCliModelIds(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const report = (parsed ?? {}) as { models?: unknown; routes?: unknown };
  const available = new Set<string>();
  let unavailable = 0;
  if (Array.isArray(report.routes))
    for (const route of report.routes as JcodeModelRoute[]) {
      if (typeof route?.model !== "string") continue;
      if (route.available === false) unavailable += 1;
      else available.add(route.model);
    }
  const models = Array.isArray(report.models)
    ? report.models.filter((id): id is string => typeof id === "string")
    : [];
  if (available.size > 0) return models.filter((id) => available.has(id));
  return unavailable > 0 ? [] : models;
}

async function cliListModels(
  home: string,
  providerId: string,
  env?: NodeJS.ProcessEnv,
  binaryLocation?: JcodeBinaryLocation,
): Promise<string[]> {
  const binary = await defaultBinary(env, binaryLocation);
  if (!binary) return [];
  return await new Promise<string[]>((resolve) => {
    execFile(
      binary,
      ["model", "list", "--provider", providerId, "--json"],
      {
        env: jcodeChildEnv(home),
        timeout: AUTH_STATUS_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => resolve(error ? [] : jcodeCliModelIds(String(stdout))),
    );
  });
}

async function defaultListModels(
  home: string,
  provider: string,
  env?: NodeJS.ProcessEnv,
  binaryLocation?: JcodeBinaryLocation,
): Promise<string[]> {
  const row = jcodeRowFor(provider);
  if (!row) return [];
  if (row.listsByCli) {
    // Jcode's own listing carries none of these ids, so the daemon is skipped. A pasted
    // key signs in under another Jcode id than the subscription, so each id is asked.
    const lists = await Promise.all(
      jcodeIdsOf(row).map((id) => cliListModels(home, id, env, binaryLocation)),
    );
    return [...new Set(lists.flat())];
  }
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
    const routed = jcodeModelIds(models, info.routes ?? [], row);
    return routed;
  } finally {
    await releaseJcodeInstance(instance);
  }
}

/** The words a provider is named by in a prompt: the catalog's name. */
function nameOf(providerId: string): string {
  return catalogEntry(providerId)?.name ?? providerId;
}

/**
 * The Jcode account backend: one isolated Jcode home per account. It holds
 * every provider it serves outright, Claude and Grok included
 * (`claimsProvider`): Jcode's own sign-in runs in the account's home, or a
 * pasted key answers instead, and no other backend serves that provider
 * while the switch admits Jcode. Credential health is read only from
 * `jcode auth status --json`. The app never reads a credential file in the
 * Jcode store, never runs `auth import` and never brings another client's
 * login in (`docs/jcode-client.md`).
 */
export class JcodeAccountBackend implements AccountBackend {
  readonly id = "jcode" as const;
  private readonly setKey: (home: string, provider: string, key: string) => Promise<void>;
  private readonly list: (home: string, provider: string) => Promise<string[]>;
  /** Sign-in children still running per account, so the vault's second sweep waits for them. */
  private readonly running = new Map<string, Set<JcodeChildHandle>>();

  constructor(private readonly options: JcodeAccountBackendOptions = {}) {
    this.setKey =
      options.setApiKey ??
      ((home, provider, key) =>
        defaultSetApiKey(home, provider, key, options.env, options.binaryLocation));
    this.list =
      options.listModels ??
      ((home, provider) => defaultListModels(home, provider, options.env, options.binaryLocation));
  }

  private admitted(): boolean {
    return this.options.enabled ? this.options.enabled() : true;
  }

  claimsProvider(providerId: string): boolean {
    return this.admitted() && jcodeServes(providerId);
  }

  authTypes(providerId: string): ("oauth" | "api_key")[] {
    const row = jcodeRowFor(providerId);
    if (!row || !this.admitted()) return [];
    if (row.authKind === "api_key") return ["api_key"];
    return row.apiKey ? ["oauth", "api_key"] : ["oauth"];
  }

  binding(account: AccountRef): AccountBinding {
    return { via: "jcode-home", home: account.dir };
  }

  async login(request: AccountLoginRequest): Promise<void> {
    const row = jcodeRowFor(request.providerId);
    if (!this.admitted() || !row) {
      throw new Error("This provider is not available to connect.");
    }
    if (!this.authTypes(request.providerId).includes(request.type)) {
      throw new Error(
        row.authKind === "api_key"
          ? "This provider signs in with an API key."
          : "This provider does not sign in that way.",
      );
    }
    const cancelled = () => new Error(this.cancelledWords(row));
    if (request.bridge.signal?.aborted) throw cancelled();
    mkdirSync(request.dir, { recursive: true, mode: 0o700 });
    chmodSync(request.dir, 0o700);
    if (request.type === "api_key") {
      const key = await this.askForApiKey(request, row);
      if (request.bridge.signal?.aborted) throw cancelled();
      if (typeof key !== "string" || key.trim().length === 0) {
        throw new Error(this.keyRequiredWords(row));
      }
      await this.setKey(request.dir, jcodeIdFor(row, "api_key"), key.trim());
      return;
    }
    await this.subscriptionLogin(request, row);
  }

  async carryKey(account: AccountRef, key: string): Promise<void> {
    const row = jcodeRowFor(account.providerId);
    if (!row || !this.authTypes(account.providerId).includes("api_key")) {
      throw new Error("This provider does not sign in that way.");
    }
    mkdirSync(account.dir, { recursive: true, mode: 0o700 });
    chmodSync(account.dir, 0o700);
    await this.setKey(account.dir, jcodeIdFor(row, "api_key"), key);
  }

  async carrySignIn(account: AccountRef, signIn: SavedSignIn): Promise<void> {
    if (!this.admitted() || account.providerId !== CLAUDE_PROVIDER_ID) {
      throw new Error("This provider does not take a copied sign-in.");
    }
    const binary = this.options.binary
      ? await this.options.binary()
      : await defaultBinary(this.options.env, this.options.binaryLocation);
    if (!binary) throw new Error(m.accountsJcodeNoClient());
    mkdirSync(account.dir, { recursive: true, mode: 0o700 });
    chmodSync(account.dir, 0o700);
    // Jcode refuses a credential store it reaches through a symlink.
    await importClaudeSignInWithCli(binary, realpathSync(account.dir), signIn);
  }

  private cancelledWords(row: JcodeProviderRow): string {
    return row.appId === JCODE_PROVIDER_ID
      ? m.accountsJcodeSignInCancelled()
      : m.accountsJcodeSignInCancelledFor({ provider: nameOf(row.appId) });
  }

  private keyRequiredWords(row: JcodeProviderRow): string {
    return row.appId === JCODE_PROVIDER_ID
      ? m.accountsJcodeKeyRequired()
      : m.accountsJcodeKeyRequiredFor({ provider: nameOf(row.appId) });
  }

  private askForApiKey(request: AccountLoginRequest, row: JcodeProviderRow): Promise<string> {
    return request.bridge.prompt({
      promptId: `jcode-api-key:${request.accountId}`,
      providerId: request.providerId,
      accountId: request.accountId,
      kind: "secret",
      message:
        row.appId === JCODE_PROVIDER_ID
          ? m.accountsJcodeKeyPrompt()
          : m.accountsJcodeKeyPromptFor({ provider: nameOf(row.appId) }),
      placeholder: m.accountsJcodeKeyPlaceholder(),
    });
  }

  /**
   * Jcode's own sign-in for a subscription, as the CLI runs it in the account's
   * home: Claude prints an address, then takes the pasted code; Grok prints an
   * address and a one-time code, then waits for the person to approve. Either
   * way the sign-in is proved by `auth status --json`, not by an exit code.
   */
  private async subscriptionLogin(
    request: AccountLoginRequest,
    row: JcodeProviderRow,
  ): Promise<void> {
    const binary = this.options.binary
      ? await this.options.binary()
      : await defaultBinary(this.options.env, this.options.binaryLocation);
    if (!binary) throw new Error(m.accountsJcodeNoClient());
    const signal = request.bridge.signal;
    const handles = this.handlesOf(request.accountId);
    const start = (args: readonly string[]) => {
      const handle = startJcode(binary, args, request.dir);
      handles.add(handle);
      void handle.done.then(() => handles.delete(handle));
      return handle;
    };
    const stopAll = () => {
      for (const handle of handles) handle.kill();
    };
    signal?.addEventListener("abort", stopAll, { once: true });
    const cancelled = () => new Error(this.cancelledWords(row));
    const name = nameOf(row.appId);
    try {
      if (row.authKind === "device_code") {
        await this.deviceLogin(request, row, start, name, cancelled);
      } else {
        await this.codeLogin(request, row, start, name, cancelled);
      }
      if (signal?.aborted) throw cancelled();
      const health = await this.health({
        providerId: request.providerId,
        accountId: request.accountId,
        dir: request.dir,
      });
      if (health.state !== "healthy") {
        throw new Error(m.accountsJcodeSignInFailed({ provider: name }));
      }
    } finally {
      signal?.removeEventListener("abort", stopAll);
      stopAll();
    }
  }

  private async codeLogin(
    request: AccountLoginRequest,
    row: JcodeProviderRow,
    start: (args: readonly string[]) => JcodeChildHandle,
    name: string,
    cancelled: () => Error,
  ): Promise<void> {
    const signal = request.bridge.signal;
    const first = start(["login", "-p", row.jcodeId, "--print-auth-url"]);
    const printed = await waitForOutput(first, addressIn, ADDRESS_WAIT_MS, signal);
    if (signal?.aborted) throw cancelled();
    if (printed.found === undefined) throw new Error(m.accountsJcodeNoAddress({ provider: name }));
    this.announce(request, {
      kind: "auth_url",
      message: m.accountsJcodeOpenPage({ provider: name }),
      url: printed.found,
    });
    const code = await request.bridge.prompt({
      promptId: `jcode-code:${request.accountId}`,
      providerId: request.providerId,
      accountId: request.accountId,
      kind: "manual_code",
      message: m.accountsJcodeCodePrompt(),
      placeholder: m.accountsJcodeCodePlaceholder(),
    });
    if (signal?.aborted) throw cancelled();
    if (typeof code !== "string" || code.trim() === "") {
      throw new Error(m.accountsJcodeCodeRequired());
    }
    first.kill();
    const second = start(["login", "-p", row.jcodeId, "--auth-code", code.trim()]);
    await this.finish(second, CODE_EXCHANGE_WAIT_MS, signal);
    if (signal?.aborted) throw cancelled();
    // The exit code does not decide the sign-in: the health read below does.
    // A CLI that exits non-zero after saving the credential must not fail
    // a sign-in that `auth status --json` then reads as available.
  }

  private async deviceLogin(
    request: AccountLoginRequest,
    row: JcodeProviderRow,
    start: (args: readonly string[]) => JcodeChildHandle,
    name: string,
    cancelled: () => Error,
  ): Promise<void> {
    const signal = request.bridge.signal;
    const child = start(["login", "-p", row.jcodeId]);
    const printed = await waitForOutput(
      child,
      (text) => {
        const url = addressIn(text);
        const userCode = deviceCodeIn(text);
        return url && userCode ? { url, userCode } : undefined;
      },
      ADDRESS_WAIT_MS,
      signal,
    );
    if (signal?.aborted) throw cancelled();
    if (printed.found === undefined) throw new Error(m.accountsJcodeNoAddress({ provider: name }));
    this.announce(request, {
      kind: "device_code",
      message: m.accountsJcodeDeviceCode({ url: printed.found.url }),
      url: printed.found.url,
      userCode: printed.found.userCode,
      expiresAt: Date.now() + JCODE_DEVICE_WAIT_MS,
    });
    await this.finish(child, JCODE_DEVICE_WAIT_MS, signal);
    if (signal?.aborted) throw cancelled();
    // The exit code does not decide the sign-in: the health read below does.
    // A CLI that exits non-zero after saving the credential must not fail
    // a sign-in that `auth status --json` then reads as available.
  }

  /** The child's exit code; a child still running past the wait, or an abort, is stopped. */
  private async finish(
    handle: JcodeChildHandle,
    waitMs: number,
    signal: AbortSignal | undefined,
  ): Promise<number | null> {
    const timer = setTimeout(() => handle.kill(), waitMs);
    const onAbort = () => handle.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return (await handle.done).code;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private announce(
    request: AccountLoginRequest,
    notice: {
      kind: "auth_url" | "device_code";
      message: string;
      url: string;
      userCode?: string;
      expiresAt?: number;
    },
  ): void {
    const base = {
      providerId: request.providerId,
      accountId: request.accountId,
      ...notice,
    };
    request.bridge.notify(base);
    void request.bridge.openExternal(notice.url).catch(() => {
      request.bridge.notify({ ...base, openFailed: true });
    });
  }

  private handlesOf(accountId: string): Set<JcodeChildHandle> {
    let handles = this.running.get(accountId);
    if (!handles) {
      handles = new Set();
      this.running.set(accountId, handles);
    }
    return handles;
  }

  /** Resolves once every sign-in child of the account has exited, so the vault's second sweep is last. */
  async settled(accountId: string): Promise<void> {
    const handles = this.running.get(accountId);
    if (handles) await Promise.allSettled([...handles].map((handle) => handle.done));
    this.running.delete(accountId);
  }

  forget(accountId: string): void {
    for (const handle of this.running.get(accountId) ?? []) handle.kill();
    this.running.delete(accountId);
  }

  async logout(_account: AccountRef): Promise<LogoutOutcome | undefined> {
    // Removing the account deletes its isolated home, which holds the only copy
    // of the login. Jcode has no revoke call the app uses, and the app never
    // signs out any other client's login.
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
    // Jcode refreshes its own login; the app has no renewal to run, and a
    // lapsed one is signed in again.
    return { outcome: "unsupported" };
  }

  /**
   * The account's allowance, read by its own Jcode (`jcode usage --json` in
   * its home). Never falls through to another client's folder, Keychain or Pi.
   */
  async usageOf(home: string, providerId: string, now: number): Promise<ProviderOutcome> {
    const row = jcodeRowFor(providerId);
    if (!row || row.usageSource !== "jcode-usage")
      return { status: "not_measured", windows: [], reason: "jcode_no_windows" };
    const run = this.options.usage
      ? await this.options.usage(home)
      : await runJcodeUsage(
          home,
          await defaultBinary(this.options.env, this.options.binaryLocation),
        );
    if (!run.ok)
      return {
        status: "unavailable",
        windows: [],
        reason: run.reason === "client_missing" ? "no_client" : "jcode_usage_failed",
      };
    return jcodeUsageOutcome(run.stdout, row, now);
  }

  /** The model ids Jcode lists for a provider in this account's home. */
  async modelsOf(home: string, providerId: string): Promise<string[]> {
    return await this.list(home, providerId);
  }
}

/**
 * The account's own list for one provider, read from Jcode's `listModels`
 * answer: an account that does not live in a Jcode home returns `skipped`
 * (never a log). An empty or failed read is not a successful catalog. A Jcode
 * Claude or Grok account then has no models until a read succeeds, and never
 * another client's shipped list.
 */
export function jcodeCatalogReader(
  backend: JcodeAccountBackend,
  homeOf: (accountId: string) => string | undefined,
): CatalogReader {
  return async (account): Promise<CatalogReadResult> => {
    const home = homeOf(account.accountId);
    if (!home) return { status: "skipped" };
    try {
      const models = await backend.modelsOf(home, account.providerId);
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
