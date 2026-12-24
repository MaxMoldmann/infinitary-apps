/**
 * The captain's pick on the plan card, "Both computers": a computer that runs
 * work asks the home at push time, and anything but a yes refuses.
 */
import { describe, expect, it, vi } from "vitest";
import { homeAllowsDefaultBranch } from "./homeDefaultBranch";

const HOME_HAS_IT = ["default-branch-push-allow"];

describe("a computer that runs work asking the home about a default-branch push", () => {
  it("allows only on the home's yes for that task", async () => {
    const ask = vi.fn(async (_channel: string, args: unknown) => ({
      allowed: (args as { task: string }[])[0]?.task === "t-allowed",
    }));
    expect(await homeAllowsDefaultBranch(HOME_HAS_IT, ask, "t-allowed")).toBe(true);
    expect(await homeAllowsDefaultBranch(HOME_HAS_IT, ask, "t-other")).toBe(false);
  });

  it("refuses when the home gives no answer", async () => {
    const ask = async () => {
      throw new Error("out of reach");
    };
    expect(await homeAllowsDefaultBranch(HOME_HAS_IT, ask, "t-allowed")).toBe(false);
  });

  it("never asks a home without the change, and refuses", async () => {
    const ask = vi.fn(async () => ({ allowed: true }));
    expect(await homeAllowsDefaultBranch(["action-gate"], ask, "t-allowed")).toBe(false);
    expect(await homeAllowsDefaultBranch(null, ask, "t-allowed")).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});
