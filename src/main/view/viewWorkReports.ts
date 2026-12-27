/** What a computer's window tells a first mate about the work this computer can run for it. */
import { contractChange, listsChange } from "@core/connection/contractChanges";
import type { HomeLink } from "@core/devices/homeLink";
import type { DeviceUser } from "@shared/connection";
import { invokeContract } from "@shared/ipc";
import type { WorkSetupReport } from "@shared/workSetup";

type Link = Pick<HomeLink, "invoke" | "state">;

/** What this Mac's window found of its work half, told to its home (`work-setup.md`). */
const WORK_SETUP = contractChange("work-setup");
/** A computer beside its own first mate says it can run work too (`own-first-mate-work.md`). */
const OWN_FIRST_MATE_WORK = contractChange("own-first-mate-work");
/** Newer saved work and a copy that was gone, in a work report (`work-setup-newer-work.md`). */
const WORK_SETUP_NEWER = contractChange("work-setup-newer-work");

/** A work report as a home reads it: one from before hears neither newer saved work nor a copy that was gone. */
function toldHome(
  report: WorkSetupReport,
  changes: Parameters<typeof listsChange>[0],
): WorkSetupReport {
  if (listsChange(changes, WORK_SETUP_NEWER)) return report;
  const { copyGone: _gone, ...before } = report;
  return before.reason === "newer-work" ? { ...before, reason: "not-reached" } : before;
}

/** Tells the first mate what this computer found of its work, where it listens for it. */
export function tellWorkSetup(link: Link, report: WorkSetupReport | null): void {
  const changes = link.state().homeChanges;
  if (!report || !listsChange(changes, WORK_SETUP)) return;
  link.invoke("inf:devices:work-setup", [toldHome(report, changes)]).catch((error: unknown) => {
    console.warn(`[view] could not say what this Mac found of its work: ${String(error)}`);
  });
}

/**
 * Tells the first mate there, which lists this computer as one that only
 * controls beside its own first mate, that it can run work too
 * (docs/devices.md, "A computer that only controls"): true once that one
 * lists it so. A first mate from before the request is not asked.
 */
export async function tellRunsWork(link: Link, user: DeviceUser): Promise<boolean> {
  if (!listsChange(link.state().homeChanges, OWN_FIRST_MATE_WORK)) return false;
  try {
    const said = await link.invoke("inf:devices:runs-work", [user]);
    return invokeContract["inf:devices:runs-work"].response.parse(said).runs;
  } catch (error) {
    console.warn(`[view] could not say this computer runs work: ${String(error)}`);
    return false;
  }
}
