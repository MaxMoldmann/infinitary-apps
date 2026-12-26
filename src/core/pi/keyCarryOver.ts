import { createHash, randomBytes } from "node:crypto";
import type { AccountBackend, AccountRef } from "../accounts/accountBackend";
import type { AccountRecord } from "./accountRecord";

export type KeyCarryHost = {
  registry: () => { accounts: AccountRecord[] };
  save: () => void;
  owner: (providerId: string) => AccountBackend | undefined;
  savedKey: (account: AccountRecord) => Promise<string | undefined>;
  refFor: (account: AccountRecord) => AccountRef;
  removeStoreDir: (providerId: string, accountId: string) => void;
};

/**
 * Jcode reads only its own store, so each API key saved on a provider Jcode
 * has claimed gets a Jcode account beside the Pi row. The Pi row and its key
 * stay as they are, so `INFINITARY_JCODE=0` still runs on them. Subscription
 * logins are never copied: two stores rotating one refresh token sign each
 * other out. Returns how many accounts it wrote.
 */
export async function carryKeys(host: KeyCarryHost): Promise<number> {
  let carried = 0;
  for (const source of [...host.registry().accounts]) {
    if (source.kind !== "api_key" || (source.backend ?? "pi") !== "pi") continue;
    const backend = host.owner(source.providerId);
    if (!backend?.carryKey) continue;
    try {
      const key = await host.savedKey(source);
      if (!key) continue;
      const hash = createHash("sha256").update(key).digest("hex");
      if (source.carriedKey === hash) continue;
      const copy = host.registry().accounts.find((entry) => entry.carriedFrom === source.id);
      // A copy the person removed stays removed.
      if (source.carriedKey && !copy) continue;
      const id = copy?.id ?? `acct_${randomBytes(4).toString("hex")}`;
      // What the Pi row observed about its own use says nothing about Jcode's.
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
        await backend.carryKey(host.refFor(record), key);
      } catch (caught) {
        if (!copy) host.removeStoreDir(source.providerId, id);
        throw caught;
      }
      if (!copy) host.registry().accounts.push(record);
      source.carriedKey = hash;
      host.save();
      carried += 1;
    } catch (caught) {
      // Unmarked, so the next start tries again. The key never reaches the message.
      console.warn(`could not carry the key of account ${source.id} to Jcode`, caught);
    }
  }
  return carried;
}
