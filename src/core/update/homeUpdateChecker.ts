import type { HostCapabilities } from "../host";
import type { CrewSupervisor } from "../orchestrator/crewSupervisor";
import type { TypedWake } from "../orchestrator/wakes";
import type { ManagedPolicyOwner } from "../policy/managedPolicy";
import { channelPolicyOf } from "./channelLock";
import { createInstalledUpdateChecker } from "./updateChecker";
import { crewWorkFor } from "./updateWork";

/**
 * The home's update checker, saving running crew work before an update
 * replaces the copy and following any channel locked by managed policy
 * (docs/alpha.md, docs/managed-policy.md).
 */
export function startHomeUpdateChecker({
  host,
  supervisor,
  policy,
  notify,
}: {
  host: Pick<
    HostCapabilities,
    "app" | "macUpdates" | "openExternal" | "relaunch" | "endForInstaller"
  >;
  supervisor: Pick<CrewSupervisor, "updates">;
  policy: ManagedPolicyOwner;
  /** Queues a first mate wake for a source copy's patch conflict. */
  notify?: (wake: TypedWake) => unknown;
}) {
  return createInstalledUpdateChecker({
    app: host.app,
    ...(notify ? { notify } : {}),
    ...(host.macUpdates ? { macDriver: host.macUpdates } : {}),
    openExternal: (url) => host.openExternal(url),
    ...(host.relaunch ? { relaunch: host.relaunch } : {}),
    ...(host.endForInstaller ? { endForInstaller: host.endForInstaller } : {}),
    // This computer's crew saves its running work before an update
    // replaces the copy (docs/alpha.md, "Saving work before an update").
    work: crewWorkFor(supervisor.updates),
    // An update channel the organization locks is the one read (docs/managed-policy.md).
    policy: channelPolicyOf(policy),
  });
}

type HomeUpdateWiring = Parameters<typeof startHomeUpdateChecker>[0];

/**
 * Starts the home's update checker with the first mate's wake: the update
 * wiring `createServices` calls, so the services file only names it.
 */
export function startHomeUpdates(
  host: HomeUpdateWiring["host"],
  supervisor: HomeUpdateWiring["supervisor"],
  policy: HomeUpdateWiring["policy"],
  notifyFirstmate: (wake: TypedWake, origin: "scheduled") => number | null,
) {
  return startHomeUpdateChecker({
    host,
    supervisor,
    policy,
    notify: (wake) => notifyFirstmate(wake, "scheduled"),
  });
}
