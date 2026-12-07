import type { AccountSpend } from "@shared/quota";
import { describe, expect, it } from "vitest";
import { budgetRow } from "../quota/budgetRows";
import { buildModelsCatalog } from "../quota/catalog";
import { parseCodexUsage } from "../quota/providers/codex";
import { route } from "./routingEngine";

/**
 * Routing by a spending budget (docs/routing.md, "Models no allowance is
 * read for"; INF-9941's plan, part 2): a budgeted connection is weighed as
 * measured, so behind an even pace to its budget it ranks ahead of a
 * subscription on pace, ahead of it it yields, and spent it serves nothing.
 */

const PROVIDER = "fm-custom-0123456789abcdef";
const custom = { provider: PROVIDER, id: "operator-model", name: "Operator model" };
const codex = { provider: "openai-codex", id: "gpt-6-astra", name: "GPT-6 Astra" };
// Noon local: half of the budget's day has passed.
const AT = new Date(2026, 10, 18, 12).getTime();

// A Codex week half used with half of it left: on an even pace.
const codexRow = {
  provider: "codex",
  label: "Codex",
  accountId: "codex-personal",
  status: "ok" as const,
  stale: false,
  windows: parseCodexUsage(
    {
      plan_type: "pro",
      rate_limit: {
        primary_window: {
          used_percent: 50,
          reset_after_seconds: 3.5 * 86_400,
          limit_window_seconds: 604_800,
        },
      },
    },
    AT,
  ).windows,
};

/** Who serves a medium start once the connection's $10 day budget has spent `spent` by noon. */
function serves(spent: number) {
  const ledger: AccountSpend[] = [
    { accountId: "acct_gateway", cost: spent, records: 3, unpriced: 0, uncounted: 0 },
  ];
  const budget = budgetRow(
    {
      accountId: "acct_gateway",
      providerId: PROVIDER,
      providerLabel: "Team gateway",
      label: "Team gateway",
      budget: { usd: 10, period: "day" },
    },
    () => ledger,
    AT,
  );
  if (!budget) throw new Error("A priced day gives a reading");
  const models = [custom, codex];
  const catalog = buildModelsCatalog(
    models,
    [budget, codexRow],
    new Date(AT).toISOString(),
    AT,
  ).models;
  return route({
    catalog,
    available: models,
    slotted: models.map((model) => ({ provider: model.provider, id: model.id, slot: "medium" })),
    pins: [],
    bucket: "medium",
  }).choice;
}

describe("a budgeted connection beside a subscription on pace", () => {
  it("serves the start while its spending is behind an even pace to the budget", () => {
    expect(serves(2)).toEqual({ provider: custom.provider, id: custom.id });
  });

  it("yields once its spending is ahead of that pace", () => {
    expect(serves(8)).toEqual({ provider: codex.provider, id: codex.id });
  });

  it("serves nothing once the budget is spent", () => {
    expect(serves(10)).toEqual({ provider: codex.provider, id: codex.id });
    expect(serves(12)).toEqual({ provider: codex.provider, id: codex.id });
  });
});
