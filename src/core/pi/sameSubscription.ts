import { mkdirSync } from "node:fs";
import * as m from "@shared/i18n/messages.generated";
import type { AccountBackend, AccountRef, AccountStatus } from "../accounts/accountBackend";
import type { AccountRecord } from "./accountRecord";

/**
 * One subscription cannot back two accounts: a new Claude account whose
 * sign-in names the same person and organization as an account on another
 * backend is refused before it is recorded, and its store is swept by the
 * caller. The name comes only from each backend's own status read; a backend
 * that names none cannot be compared, so nothing is refused for it.
 */
export async function refuseSameSubscriptionLogin(args: {
  backend: AccountBackend;
  ref: AccountRef;
  existing: boolean;
  others: AccountRecord[];
  statusOf: (accountId: string, options?: { refresh?: boolean }) => Promise<AccountStatus>;
  removeStoreDir: (providerId: string, accountId: string) => void;
}): Promise<void> {
  const { backend, ref, existing, others } = args;
  // With nothing to compare against, the new login is not read twice.
  if (others.length === 0) return;
  const fresh = await backend
    .health(ref)
    .then((health) => health.identity)
    .catch(() => undefined);
  const label = fresh?.label?.trim().toLowerCase();
  if (!label) return;
  for (const other of others) {
    const theirs = (await args.statusOf(other.id).catch(() => undefined))?.identity;
    if (theirs?.label?.trim().toLowerCase() !== label) continue;
    // A work seat and a personal plan under one address are two subscriptions.
    if (theirs.organization && fresh?.organization && theirs.organization !== fresh.organization)
      continue;
    // The refused login already changed its store: a native sign-in made
    // a folder and a Keychain item beside the vault's bookkeeping directory.
    await backend.logout(ref).catch(() => undefined);
    if (existing) {
      // The re-signed login replaced the account's own, so the row ends
      // signed out and signs in afresh. Clearing a Jcode home also drops
      // Jcode's own saved conversations there; the app's session records stay.
      if (backend.id === "jcode") {
        args.removeStoreDir(ref.providerId, ref.accountId);
        mkdirSync(ref.dir, { recursive: true, mode: 0o700 });
      }
      await args.statusOf(ref.accountId, { refresh: true }).catch(() => undefined);
    }
    throw new Error(m.accountsClaudeAlreadyConnected());
  }
}
