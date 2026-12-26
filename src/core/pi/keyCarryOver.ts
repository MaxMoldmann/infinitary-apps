import { createHash, randomBytes } from "node:crypto";
import { backendForProvider } from "@shared/providers";
import type { AccountBackend, AccountRef, SavedSignIn } from "../accounts/accountBackend";
import type { AccountRecord } from "./accountRecord";

export type KeyCarryHost = {
  registry: () => { accounts: AccountRecord[] };
  save: () => void;
  owner: (providerId: string) => AccountBackend | undefined;
  savedKey: (account: AccountRecord) => Promise<string | undefined>;
  savedSignIn: (account: AccountRecord) => Promise<SavedSignIn | undefined>;
  refFor: (account: AccountRecord) => AccountRef;
  removeStoreDir: (providerId: string, accountId: string) => void;
};

/** The mark of a copied sign-in: it rotates, so it is copied once and never compared. */
const SIGN_IN_CARRIED = "sign-in";

/**
 * Jcode reads only its own store, so each API key or Claude sign-in saved for
 * a provider Jcode has claimed gets a Jcode account beside the saved row. That
 * row stays as it is, so `INFINITARY_JCODE=0` still runs on it. A sign-in is
 * copied, not moved: once either side rotates the refresh token, the other may
 * have to sign in again. Returns how many accounts it wrote.
 */
export async function carryKeys(host: KeyCarryHost): Promise<number> {
  let carried = 0;
  for (const source of [...host.registry().accounts]) {
    if ((source.backend ?? backendForProvider(source.providerId)) === "jcode") continue;
    const backend = host.owner(source.providerId);
    if (!backend) continue;
    try {
      const found = await readSaved(host, backend, source);
      if (!found || source.carriedKey === found.mark) continue;
      const copy = host.registry().accounts.find((entry) => entry.carriedFrom === source.id);
      // A copy the person removed stays removed.
      if (source.carriedKey && !copy) continue;
      const id = copy?.id ?? `acct_${randomBytes(4).toString("hex")}`;
      // What the saved row observed about its own use says nothing about Jcode's.
      const {
        cutOff: _cutOff,
        modelHolds: _holds,
        quotaWait: _wait,
        lastSelectedAt: _selected,
        goesByAnswers: _answers,
        login: _login,
        carriedKey: _carried,
        ...settings
      } = source;
      const record: AccountRecord = copy ?? {
        ...settings,
        id,
        backend: backend.id,
        carriedFrom: source.id,
      };
      try {
        await found.put(host.refFor(record));
      } catch (caught) {
        if (!copy) host.removeStoreDir(source.providerId, id);
        throw caught;
      }
      if (!copy) host.registry().accounts.push(record);
      source.carriedKey = found.mark;
      host.save();
      carried += 1;
    } catch (caught) {
      // Unmarked, so the next start tries again. No secret reaches the message.
      console.warn(`could not carry the sign-in of account ${source.id} to Jcode`, caught);
    }
  }
  return carried;
}

/** What the saved row holds that this backend can take, and how it takes it. */
async function readSaved(
  host: KeyCarryHost,
  backend: AccountBackend,
  source: AccountRecord,
): Promise<{ mark: string; put: (to: AccountRef) => Promise<void> } | undefined> {
  if (source.kind === "api_key") {
    const key = backend.carryKey && (await host.savedKey(source));
    if (!key) return undefined;
    return {
      mark: createHash("sha256").update(key).digest("hex"),
      put: async (to) => backend.carryKey?.(to, key),
    };
  }
  if (!backend.carrySignIn || source.carriedKey) return undefined;
  const signIn = await host.savedSignIn(source);
  if (!signIn) return undefined;
  return { mark: SIGN_IN_CARRIED, put: async (to) => backend.carrySignIn?.(to, signIn) };
}
