import type { BackendId } from "@shared/providers";
import { backendForProvider } from "@shared/providers";
import type { AccountBackend } from "../accounts/accountBackend";
import type { AccountRecord } from "./accountRecord";

/**
 * The backend that owns a provider right now: a provider entry with its own
 * backend, or an added backend that claims a Pi-catalog provider (Jcode on
 * OpenRouter). A Pi row is the fallback when nothing else claims it.
 */
export function owningBackendOf(
  backends: ReadonlyMap<BackendId, AccountBackend>,
  providerId: string,
): AccountBackend | undefined {
  const direct = backends.get(backendForProvider(providerId));
  if (direct && direct.id !== "pi") return direct;
  for (const backend of backends.values()) {
    if (backend.id === "pi") continue;
    if (backend.claimsProvider?.(providerId)) return backend;
  }
  return direct;
}

/**
 * The owner, then any backend that offers the provider beside it. A
 * backend that claims the provider outright is its owner, so it is not
 * listed twice.
 */
export function offeredBackendsOf(
  backends: ReadonlyMap<BackendId, AccountBackend>,
  providerId: string,
): AccountBackend[] {
  const owner = owningBackendOf(backends, providerId);
  const offered = [...backends.values()].filter(
    (backend) => backend !== owner && backend.offersProvider?.(providerId) === true,
  );
  return [...(owner ? [owner] : []), ...offered];
}

/** Whether a registry row's own backend is one that offers its provider now. */
export function rowIsServed(
  backends: ReadonlyMap<BackendId, AccountBackend>,
  account: AccountRecord,
): boolean {
  const mine = account.backend ?? backendForProvider(account.providerId);
  return (
    offeredBackendsOf(backends, account.providerId).some((backend) => backend.id === mine) ||
    (!owningBackendOf(backends, account.providerId) &&
      mine === backendForProvider(account.providerId))
  );
}
