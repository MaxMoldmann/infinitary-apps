import { backendForProvider } from "@shared/providers";
import type { AccountBackend } from "../accounts/accountBackend";
import type { AccountRecord } from "./accountRecord";

/**
 * The backend that owns a provider right now: an added backend that claims
 * it (Jcode on OpenRouter, Claude and Grok), else the provider entry's own
 * backend. A claim wins over the catalog entry so a claimed provider's row
 * and its sessions follow the claiming backend, not the client the catalog
 * names as the fallback. A Pi row is the fallback when nothing else claims
 * the provider.
 */
export function owningBackendOf(
  backends: ReadonlyMap<string, AccountBackend>,
  providerId: string,
): AccountBackend | undefined {
  for (const backend of backends.values()) {
    if (backend.id === "pi") continue;
    if (backend.claimsProvider?.(providerId)) return backend;
  }
  return backends.get(backendForProvider(providerId));
}

/**
 * Every backend that serves the provider: its owner, and nothing else. A
 * claim is total while it lasts, so no sign-in beside the owner takes the
 * provider's work over (docs/jcode-client.md).
 */
export function servingBackendsOf(
  backends: ReadonlyMap<string, AccountBackend>,
  providerId: string,
): AccountBackend[] {
  const owner = owningBackendOf(backends, providerId);
  return owner ? [owner] : [];
}

/** Whether a registry row's own backend is one that serves its provider now. */
export function rowIsServed(
  backends: ReadonlyMap<string, AccountBackend>,
  account: AccountRecord,
): boolean {
  const mine = account.backend ?? backendForProvider(account.providerId);
  const owner = owningBackendOf(backends, account.providerId);
  // With no backend registered for the provider, the catalog's own backend
  // is what serves a row recorded on it.
  if (!owner) return mine === backendForProvider(account.providerId);
  return owner.id === mine;
}
