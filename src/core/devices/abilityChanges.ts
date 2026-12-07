import type { AbilityAnswer, DeviceAbility } from "@shared/deviceAbilities";
import type { DeviceView } from "@shared/devices";
import type { FmEvent } from "@shared/events";
import type { RepoView } from "@shared/repos";

/**
 * The captain turning one switch of a computer on the list (docs/devices.md,
 * "What a computer can do"), answered on the first mate's computer: the
 * pairing keeps it, the projects that ran on a computer that takes no new
 * work run on this computer after, and Activity says what changed and, when
 * the captain turned it from another computer's window, where.
 */
export function setDeviceAbility(
  options: {
    devices: {
      setAbility(deviceId: string, ability: DeviceAbility, on: boolean): AbilityAnswer;
      list(): DeviceView[];
    };
    repos: { list(): RepoView[]; setRunsOn(id: string, deviceId: string | null): RepoView };
    broadcastEvent: (event: FmEvent) => void;
  },
  deviceId: string,
  ability: DeviceAbility,
  on: boolean,
  /** The device id of the window that turned it, or undefined for this computer's own. */
  view: string | undefined,
): AbilityAnswer {
  const before = options.devices.list().find((device) => device.id === deviceId);
  const was = before?.abilities?.[ability].on;
  const answer = options.devices.setAbility(deviceId, ability, on);
  if (!answer.ok || !before || was === on) return answer;
  // Tasks already started there finish there; only the next task's place moves.
  if (ability === "work" && !on)
    for (const repo of options.repos.list())
      if (repo.runsOn === deviceId) options.repos.setRunsOn(repo.id, null);
  const changedOn =
    view && view !== deviceId
      ? options.devices.list().find((device) => device.id === view)?.name
      : view === deviceId
        ? before.name
        : undefined;
  options.broadcastEvent({
    type: "device_ability",
    deviceId,
    name: before.name,
    ability,
    on,
    ...(changedOn ? { changedOn } : {}),
  });
  return answer;
}
