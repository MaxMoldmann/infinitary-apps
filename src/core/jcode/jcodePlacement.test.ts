import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { AccountView } from "@shared/accounts";
import { OPENROUTER_PROVIDER_ID } from "@shared/budgetProviders";
import * as m from "@shared/i18n/messages.generated";
import { signInPlace } from "@shared/signIns";
import { expect, it } from "vitest";
import { computerSelectors } from "../../../tests/helpers/accountSelectors";
import { fakeCrewmate, setup } from "../../../tests/helpers/crewHarness";
import { listsChange } from "../connection/contractChanges";
import type { CrewMachines } from "../placed/crewMachines";
import { PlacedAccounts } from "../placed/placedAccounts";
import { JCODE_ON_COMPUTERS } from "./placedContract";

const shipped = getBuiltinModels(OPENROUTER_PROVIDER_ID)[0];
if (!shipped) throw new Error("The shipped OpenRouter catalog is empty.");
const MODEL = { provider: OPENROUTER_PROVIDER_ID, id: shipped.id };

function placedWith(
  rows: () => AccountView[],
  changes: () => readonly string[],
  modelsFor: (row: AccountView) => { provider: string; id: string }[] = (row) =>
    row.providerId === MODEL.provider ? [MODEL] : [],
) {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const report = () => ({
    providers: [],
    accounts: rows(),
    quota: null,
    served: rows().map((row) => ({
      accountId: row.id,
      models: modelsFor(row),
    })),
  });
  const selectors = computerSelectors(report, { now: () => now });
  const pool = new PlacedAccounts({
    now: () => now,
    placeOf: () => signInPlace({ name: "Mac mini", onThisMac: false }),
    signIns: async () => report(),
    saidSignIns: () => report(),
    selectors: () => selectors,
  });
  return setup(fakeCrewmate(), {
    machines: {
      listsChange: (_machine, change) => listsChange(changes(), change),
      served: pool.served.bind(pool),
    } satisfies Pick<CrewMachines, "listsChange" | "served"> as CrewMachines,
  }).supervisor.placement;
}

function openRouterRow(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "acct_jcode",
    providerId: OPENROUTER_PROVIDER_ID,
    backend: "jcode",
    kind: "api_key",
    label: "OpenRouter",
    enabled: true,
    connected: true,
    pinned: false,
    createdAt: 1,
    ...overrides,
  };
}

it("places OpenRouter work on Jcode only when the paired computer lists the change and has a serving own account", async () => {
  let rows = [openRouterRow()];
  let changes: string[] = [JCODE_ON_COMPUTERS];
  const placement = placedWith(
    () => rows,
    () => changes,
  );

  await expect(placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID)).resolves.toEqual({
    backend: "jcode",
    accountId: "acct_jcode",
  });
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, "acct_jcode", MODEL),
  ).resolves.toEqual({ backend: "jcode", accountId: "acct_jcode" });

  changes = [];
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, "acct_jcode", MODEL),
  ).rejects.toThrow(/update infinitary/i);

  changes = [JCODE_ON_COMPUTERS];
  rows = [openRouterRow({ backend: "pi", kind: "subscription_oauth" })];
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, "acct_jcode", MODEL),
  ).resolves.toMatchObject({ backend: "pi", accountId: "acct_jcode" });
});

it("keeps a held Jcode conversation attachable on a compatible home and refuses a new one once its account signs out", async () => {
  let rows = [openRouterRow()];
  const placement = placedWith(
    () => rows,
    () => [JCODE_ON_COMPUTERS],
  );

  rows = [
    openRouterRow({
      connected: false,
      cutOff: { class: "signed_out", since: Date.parse("2026-12-03T11:00:00Z") },
    }),
  ];
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, "acct_jcode", MODEL, "task-1"),
  ).rejects.toThrow(m.accountsNoSignInHere({ provider: OPENROUTER_PROVIDER_ID }));
  await expect(
    placement.placedBinding(
      "mac-mini",
      OPENROUTER_PROVIDER_ID,
      "acct_jcode",
      MODEL,
      "task-1",
      true,
    ),
  ).resolves.toEqual({ backend: "jcode", accountId: "acct_jcode" });
});

it("binds the Jcode account serving the task's model when accounts differ", async () => {
  const otherModel = { provider: OPENROUTER_PROVIDER_ID, id: "other-served-model" };
  const rows = [openRouterRow({ id: "acct_jcode_a" }), openRouterRow({ id: "acct_jcode_b" })];
  const placement = placedWith(
    () => rows,
    () => [JCODE_ON_COMPUTERS],
    (row) => (row.id === "acct_jcode_b" ? [otherModel] : [MODEL]),
  );
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, undefined, otherModel),
  ).resolves.toEqual({ backend: "jcode", accountId: "acct_jcode_b" });
  await expect(
    placement.placedBinding("mac-mini", OPENROUTER_PROVIDER_ID, "acct_jcode_b", otherModel),
  ).resolves.toEqual({ backend: "jcode", accountId: "acct_jcode_b" });
});
