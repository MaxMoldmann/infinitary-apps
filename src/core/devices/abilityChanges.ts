import {
  type AbilityAnswer,
  type DeviceAbility,
  FIRST_MATES_COMPUTER,
} from "@shared/deviceAbilities";
import type { DeviceView } from "@shared/devices";
import type { FmEvent } from "@shared/events";
import { englishOf } from "@shared/i18n/said";
import { AUTOMATIC_COMPUTER } from "@shared/placement";
import { type RepoView, runsHereOnly, runsOnSaid } from "@shared/repos";

type Repos = { list(): RepoView[]; setRunsOn(id: string, deviceId: string | null): RepoView };

/**
 * Every project that runs on the computer runs on this computer from now, as
 * Remove and turning off its Can take work both do; or, while this computer
 * takes no work itself, on Automatic (docs/devices.md, "The first mate's own
 * computer"). Answers their names.
 */
export function moveProjectsHome(
  repos: { list(): RepoView[]; setRunsOn(id: string, deviceId: string | null): unknown },
  deviceId: string,
  homeTakesWork = true,
): string[] {
  const moved: string[] = [];
  for (const repo of repos.list()) {
    if (repo.runsOn !== deviceId) continue;
    repos.setRunsOn(repo.id, homeTakesWork ? null : AUTOMATIC_COMPUTER);
    moved.push(repo.name);
  }
  return moved;
}

/**
 * Every project set to run on this computer, which may run elsewhere, goes
 * to Automatic as this computer stops taking work; one kept only here stays,
 * and its tasks wait until the switch is on again.
 */
function moveProjectsToAutomatic(repos: Repos): RepoView[] {
  return repos
    .list()
    .filter((repo) => (repo.runsOn ?? null) === null && runsHereOnly(repo) === null)
    .map((repo) => repos.setRunsOn(repo.id, AUTOMATIC_COMPUTER));
}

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
      homeTakesWork(): boolean;
      setHomeWork(on: boolean): AbilityAnswer;
    };
    repos: Repos;
    broadcastEvent: (event: FmEvent) => void;
    /** This computer's name, as its row in Settings -> Devices names it. */
    ownComputerName?: string;
  },
  deviceId: string,
  ability: DeviceAbility,
  on: boolean,
  /** The device id of the window that turned it, or undefined for this computer's own. */
  view: string | undefined,
): AbilityAnswer {
  if (deviceId === FIRST_MATES_COMPUTER) return setHomeWork(options, ability, on, view);
  const before = options.devices.list().find((device) => device.id === deviceId);
  const was = before?.abilities?.[ability].on;
  const answer = options.devices.setAbility(deviceId, ability, on);
  if (!answer.ok || !before || was === on) return answer;
  // Tasks already started there finish there; only the next task's place moves.
  const moved: RepoView[] = [];
  const homeTakesWork = options.devices.homeTakesWork();
  if (ability === "work" && !on)
    moveProjectsHome(
      {
        list: () => options.repos.list(),
        setRunsOn: (id, to) => {
          const repo = options.repos.setRunsOn(id, to);
          moved.push(repo);
          return repo;
        },
      },
      deviceId,
      homeTakesWork,
    );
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
  sayMoved(options, moved, !homeTakesWork);
  return answer;
}

/**
 * The captain turning Can take work for the computer that runs the first mate
 * (docs/devices.md, "The first mate's own computer"). Its Can control never
 * turns. Turning it off sends each project set to run here to Automatic; it
 * is allowed with no other computer taking work, and new tasks then wait.
 */
function setHomeWork(
  options: Parameters<typeof setDeviceAbility>[0],
  ability: DeviceAbility,
  on: boolean,
  view: string | undefined,
): AbilityAnswer {
  if (ability !== "work") return { ok: false, refused: "fixed" };
  const was = options.devices.homeTakesWork();
  const answer = options.devices.setHomeWork(on);
  if (!answer.ok || was === on) return answer;
  const moved = on ? [] : moveProjectsToAutomatic(options.repos);
  const name = options.ownComputerName ?? FIRST_MATES_COMPUTER;
  const changedOn = view
    ? options.devices.list().find((device) => device.id === view)?.name
    : undefined;
  options.broadcastEvent({
    type: "device_ability",
    deviceId: FIRST_MATES_COMPUTER,
    name,
    ability,
    on,
    ...(changedOn ? { changedOn } : {}),
  });
  sayMoved(options, moved, true);
  return answer;
}

/**
 * Each reader of a project's Runs on - Settings, another computer's window,
 * the phone - reads it again on this event, as for a Runs on the captain chose.
 */
function sayMoved(
  options: { broadcastEvent: (event: FmEvent) => void },
  moved: readonly RepoView[],
  automatic: boolean,
): void {
  for (const repo of moved) {
    const fact = runsOnSaid(repo.name, null, true, automatic);
    options.broadcastEvent({
      type: "repo_runs_on",
      repoId: repo.id,
      name: repo.name,
      runsOn: repo.runsOn ?? null,
      text: englishOf(fact),
      said: fact,
    });
  }
}
