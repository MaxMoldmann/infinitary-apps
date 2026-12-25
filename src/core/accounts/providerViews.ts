import type { ProviderView } from "@shared/providers";
import { isComingSoonProvider, keepsOneAccount, PROVIDER_CATALOG } from "@shared/providers";
import { comingSoonUnavailable } from "../models/piAccountLists";
import type { AccountVault } from "../pi/accountVault";
import { owningBackendOf } from "../pi/backendOwnership";
import type { AccountBackend } from "./accountBackend";

/**
 * The provider rows the Subscriptions tab renders. Pi-served providers get
 * their auth methods from Pi's own catalog; every other provider gets them
 * from its backend. The row itself is the same either way, which is the
 * point: the user sees a subscription and its accounts, and nothing about
 * which client Infinitary runs to reach it.
 */

export type ProviderViewSources = {
  /** Pi's view of the providers it serves; absent ids are simply not shown. */
  piProviders: () => ProviderView[];
  backends: Map<string, AccountBackend>;
  /**
   * The vault's accounts, which decide a non-Pi row's connected state.
   * `connected: undefined` means not checked yet - the row reads as not
   * connected until a status read says otherwise, never the reverse.
   */
  accounts: () => { providerId: string; connected: boolean | undefined }[];
  /**
   * The coming-soon providers this computer holds a saved sign-in for
   * (`AccountVault.comingSoonHeld`), which no live read lists.
   */
  comingSoonHeld?: () => readonly string[];
};

export function buildProviderViews(sources: ProviderViewSources): ProviderView[] {
  const piViews = new Map(sources.piProviders().map((view) => [view.id, view]));
  const accounts = sources.accounts();
  const views: ProviderView[] = [];
  // A backend that signs the provider in beside its own backend's sign-in
  // (Jcode on Claude and Grok) is named on the row, so the connect step can
  // offer it; a backend that claims the provider outright replaces the row.
  const alsoOn = (providerId: string): Pick<ProviderView, "alsoOn"> => {
    const also = [...sources.backends.values()].filter(
      (backend) => backend.id === "jcode" && backend.offersProvider?.(providerId) === true,
    );
    return also.length > 0 ? { alsoOn: ["jcode"] } : {};
  };
  for (const entry of PROVIDER_CATALOG) {
    // A provider off for now keeps its chip, greyed out as coming soon, and
    // its backend is not asked: nothing runs for it. `connected` says a
    // saved sign-in is held here, which the home reads to ask the person
    // to move (`syncComingSoonCards`).
    if (isComingSoonProvider(entry.id)) {
      views.push({
        id: entry.id,
        name: entry.name,
        tier: entry.tier,
        authTypes: [],
        unavailable: comingSoonUnavailable(entry.name),
        connected: sources.comingSoonHeld?.().includes(entry.id) ?? false,
        billedPerToken: false,
      });
      continue;
    }
    // The same owner the vault routes with, so a claimed provider's row and
    // its sessions never disagree about which backend holds it.
    const owner = owningBackendOf(sources.backends, entry.id);
    const backend = owner?.id === "pi" ? undefined : owner;
    if (!backend) {
      if (entry.backend === "pi") {
        const view = piViews.get(entry.id);
        if (view) views.push({ ...view, ...alsoOn(entry.id) });
      }
      continue;
    }
    const authTypes = backend.authTypes(entry.id);
    // A backend with no way to sign in is listed only when it can say why
    // (a client the person installs, F14) - the chip then renders disabled
    // with the words. Otherwise a row whose only button cannot work would
    // be worse than none.
    const unavailable = authTypes.length === 0 ? backend.unavailable?.(entry.id) : undefined;
    if (authTypes.length === 0 && !unavailable && !alsoOn(entry.id).alsoOn) continue;
    const owned = accounts.filter((account) => account.providerId === entry.id);
    const connected = owned.some((account) => account.connected === true);
    views.push({
      id: entry.id,
      name: entry.name,
      tier: entry.tier,
      authTypes,
      ...(unavailable ? { unavailable } : {}),
      connected,
      ...(connected
        ? {
            activeAuthType:
              authTypes.length > 0 && !authTypes.includes("oauth")
                ? ("api_key" as const)
                : ("oauth" as const),
          }
        : {}),
      // Subscriptions bill by plan window, not per token (D-18).
      billedPerToken: false,
      ...(keepsOneAccount(entry.id) ? { oneAccount: true as const } : {}),
      ...alsoOn(entry.id),
    });
  }
  return views;
}

/** A computer's provider rows over its own store: Pi's providers and the other backends it runs. */
export function providerViewsOf(
  vault: Pick<AccountVault, "list" | "connectedSync" | "comingSoonHeld">,
  pi: { providers: () => ProviderView[] },
  backends: AccountBackend[],
): ProviderView[] {
  return buildProviderViews({
    piProviders: () => pi.providers(),
    backends: new Map(backends.map((backend) => [backend.id, backend] as const)),
    accounts: () =>
      vault.list().map((account) => ({
        providerId: account.providerId,
        connected: vault.connectedSync(account.id),
      })),
    comingSoonHeld: () => vault.comingSoonHeld(),
  });
}
