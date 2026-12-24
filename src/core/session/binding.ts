import { isCustomApiProvider } from "@shared/customApi";
import { type BackendId, backendForProvider } from "@shared/providers";
import type { ModelRuntime } from "../pi/types";
import type { SessionBinding } from "./session";

export type SessionBinderOptions = {
  /** Builds a Pi account's own runtime (the vault's `runtimeFor`); throws when its store is dead. */
  runtimeFor(accountId: string): Promise<ModelRuntime>;
  /** The base runtime for Pi; absent on a Claude-only caller. */
  baseRuntime?: ModelRuntime;
  /** The backend registered for an account's own row; absent on callers from before per-account backends. */
  accountBackend?: (accountId: string) => BackendId | undefined;
  /** The backend that owns a provider's accounts now (Jcode on OpenRouter); absent reads the catalog's. */
  providerBackend?: (providerId: string) => BackendId | undefined;
  /**
   * Every backend whose accounts may serve a provider: its owner and a
   * backend that offers it beside the owner (Jcode on Claude and Grok). Absent
   * means the owner alone.
   */
  providerBackends?: (providerId: string) => readonly BackendId[] | undefined;
};

/** An account the provider's owning backend does not hold; callers must not fall back to Pi. */
export class AccountBackendMismatchError extends Error {}

/**
 * Account to backend to binding, in one place. Each caller keeps its own
 * selection - which account, for which provider - and hands the binder the
 * result; the binder only knows how an account becomes a binding. The
 * account's backend is its provider's: a Claude account binds to the
 * machine's own login, which the app never builds a runtime for, as an
 * Antigravity account binds to the installed program's sign-in, and a Pi
 * account to its own runtime.
 */
export class SessionBinder {
  constructor(private readonly options: SessionBinderOptions) {}

  base(): SessionBinding {
    if (!this.options.baseRuntime) throw new Error("No Pi base runtime is configured.");
    return { backend: "pi", runtime: this.options.baseRuntime };
  }

  /**
   * One account's binding, with no fallback: a Pi account whose store cannot
   * build a runtime throws, so a caller walking candidates moves on.
   */
  async bindAccount(accountId: string, providerId: string | undefined): Promise<SessionBinding> {
    const actual = this.options.accountBackend?.(accountId);
    const owner = providerId
      ? (this.options.providerBackend?.(providerId) ?? backendForProvider(providerId))
      : undefined;
    const allowed = providerId ? this.options.providerBackends?.(providerId) : undefined;
    const mayServe = allowed && actual ? allowed.includes(actual) : actual === owner;
    if (this.options.providerBackend && owner && !mayServe) {
      throw new AccountBackendMismatchError(
        `Account "${accountId}" belongs to ${actual ?? "no live account"} and cannot serve ${providerId ?? "this provider"}.`,
      );
    }
    const backend = actual ?? owner ?? "pi";
    if (backend === "claude") return { backend: "claude", accountId };
    // The installed Antigravity's own sign-in, which only the program reads.
    if (backend === "antigravity") return { backend: "antigravity", accountId };
    if (backend === "jcode") return { backend: "jcode", accountId };
    return { backend: "pi", accountId, runtime: await this.options.runtimeFor(accountId) };
  }

  /**
   * An account's binding, or the base runtime when there is no account or
   * its store cannot build a runtime.
   */
  async bind(accountId?: string, providerId?: string): Promise<SessionBinding> {
    if (!accountId) {
      if (providerId && isCustomApiProvider(providerId))
        throw new Error("This custom connection needs its checked account.");
      if (providerId && this.options.providerBackend?.(providerId) === "jcode")
        throw new AccountBackendMismatchError(
          `OpenRouter work needs a Jcode account the app holds, not "${providerId}" with none.`,
        );
      return this.base();
    }
    try {
      return await this.bindAccount(accountId, providerId);
    } catch (error) {
      if (error instanceof AccountBackendMismatchError) throw error;
      if (providerId && isCustomApiProvider(providerId)) throw error;
      return this.base();
    }
  }
}
