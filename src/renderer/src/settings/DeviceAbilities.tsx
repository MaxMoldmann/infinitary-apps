import {
  type DeviceAbilities as Abilities,
  type AbilityFixed,
  type DeviceAbility,
  FIRST_MATES_COMPUTER,
} from "@shared/deviceAbilities";
import {
  type DeviceView,
  deviceLabel,
  deviceTakesWork,
  namesInWords,
  userDisplayName,
} from "@shared/devices";
import * as m from "@shared/i18n/messages.generated";
import { type RepoView, runsHereOnly } from "@shared/repos";
import { useEffect, useRef, useState } from "react";
import { useShellStore } from "../app/store";
import { Button, Switch } from "../design";
import { useFirstMateName } from "../devices/useFirstMatePlace";
import { takesWork, useHomeAbilities } from "./useHomeAbilities";

const ORDER: readonly DeviceAbility[] = ["control", "work"];

/**
 * What turning off Can take work for the computer that runs the first mate
 * does to the projects set to run there (docs/devices.md, "The first mate's
 * own computer"): those that can run elsewhere go to Automatic, and those
 * kept only there wait. The personal workspace stays there.
 */
function homeProjects(repos: readonly RepoView[]): { automatic: string[]; kept: string[] } {
  const here = repos.filter((repo) => (repo.runsOn ?? null) === null && repo.kind !== "personal");
  return {
    automatic: here.filter((repo) => runsHereOnly(repo) === null).map((repo) => repo.name),
    kept: here.filter((repo) => runsHereOnly(repo) !== null).map((repo) => repo.name),
  };
}

/** `user` names another user on this computer by its macOS user, as its row's summary does. */
function fixedLine(fixed: AbilityFixed, label: string, user: string | undefined): string {
  switch (fixed) {
    case "phone":
      return m.settingsDevicesAbilityFixedPhone();
    case "another-user":
      return m.settingsDevicesAbilityFixedAnotherUser({
        device: user ? userDisplayName(user) : label,
      });
    case "own-first-mate":
      return m.settingsDevicesAbilityFixedOwnFirstMate();
    case "same-computer":
      return m.settingsDevicesAbilityFixedSameComputer();
    case "joined-before":
      return m.settingsDevicesAbilityFixedJoinedBefore();
    case "runs-first-mate":
      return m.settingsDevicesAbilityFixedRunsFirstMate();
    case "runner-work":
      return m.settingsDevicesAbilityFixedRunnerWork();
  }
}

/**
 * What the row leads its summary with when one switch is turned off and the
 * other stays on (docs/devices.md, "What a computer can do"); nothing while
 * both are on or a switch is off only because the device lacks the part.
 */
export function abilitiesLead(abilities: Abilities | undefined): string | null {
  if (!abilities) return null;
  const { control, work } = abilities;
  if (control.on && !work.on && !work.fixed) return m.settingsDevicesControlsOnly();
  if (work.on && !control.on && !control.fixed) return m.settingsDevicesTakesWorkOnly();
  return null;
}

type Asking = { ability: DeviceAbility; last: boolean };

/**
 * A device's two switches in view on its row, under its facts (docs/devices.md,
 * "What a computer can do"): Can control your first mate and Can take work,
 * each with one line. A switch the device lacks the part for is fixed, says
 * why, and stays a Tab stop. Turning one on asks nothing; turning one off
 * asks in place first, and turning off the last one asks to remove the
 * device instead. Escape closes a question and gives focus back to its switch.
 */
export function DeviceAbilities({
  device,
  abilities,
  askFirst,
  onAskedFirst,
  onAskRemove,
  homeLabel,
}: {
  /** Absent for the first mate's own computer, whose Can take work alone turns. */
  device?: DeviceView;
  abilities: Abilities;
  /** A card's button arrived to turn this switch off: its question opens at once. */
  askFirst?: DeviceAbility | undefined;
  /** Its question opened: the arrival is spent, so going back to Devices asks nothing. */
  onAskedFirst?: (() => void) | undefined;
  onAskRemove?: (deviceId: string) => void;
  /** How the first mate's own computer's row names it, for that row. */
  homeLabel?: string;
}) {
  const firstMateName = useFirstMateName();
  // Only asked in that computer's own window is it the one in use now.
  const ownEntry = useShellStore((s) =>
    s.thisMac?.role === "view" ? s.thisMac.deviceId : undefined,
  );
  const place = firstMateName ?? m.placeThisComputer();
  const label = device ? deviceLabel(device) : (homeLabel ?? place);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [pending, setPending] = useState<DeviceAbility | null>(null);
  const [repos, setRepos] = useState<readonly RepoView[]>([]);
  const [listed, setListed] = useState<readonly DeviceView[]>([]);
  const homeWork = takesWork(useHomeAbilities());
  const switches = useRef<Partial<Record<DeviceAbility, HTMLDivElement | null>>>({});
  const refocus = useRef<DeviceAbility | null>(null);

  const lastIf = (ability: DeviceAbility): boolean => {
    const other = ability === "control" ? abilities.work : abilities.control;
    return !other.on;
  };

  // Opened once per arrival, which is then spent; a later list read keeps the question as it is.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the arrival alone opens it.
  useEffect(() => {
    if (!askFirst) return;
    onAskedFirst?.();
    if (!device || !abilities[askFirst].on || abilities[askFirst].fixed) return;
    setAsking({ ability: askFirst, last: lastIf(askFirst) });
  }, [askFirst]);

  useEffect(() => {
    if (asking || !refocus.current) return;
    const ability = refocus.current;
    refocus.current = null;
    switches.current[ability]?.querySelector<HTMLElement>('[role="switch"]')?.focus();
  }, [asking]);

  // A Can take work question reads, as it opens, whether another computer
  // still takes work, and the home's names the projects that move or wait.
  useEffect(() => {
    if (asking?.ability !== "work") return;
    let live = true;
    void window.infinitary.devices
      .list()
      .then((next) => live && setListed(next))
      .catch(() => {});
    if (!device)
      void window.infinitary.repos
        .list()
        .then((next) => live && setRepos(next))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [device, asking]);

  const close = (ability: DeviceAbility) => {
    refocus.current = ability;
    setAsking(null);
  };

  const turn = (ability: DeviceAbility, on: boolean) => {
    setProblem(null);
    setPending(ability);
    void window.infinitary.devices
      .setAbility(device?.id ?? FIRST_MATES_COMPUTER, ability, on)
      .then((answer) => {
        if (answer.ok) return;
        if (answer.refused === "last") setAsking({ ability, last: true });
        else if (answer.refused === "unreadable") setProblem(m.settingsDevicesAbilityUnreadable());
      })
      // A window turning off its own control is cut as the first mate keeps
      // it, before the answer can come back: that lost answer is the change.
      .catch(() => {
        if (!(ability === "control" && !on && device?.id === ownEntry))
          setProblem(m.settingsSaveFailed());
      })
      .finally(() => setPending(null));
  };

  // Turning this one off would leave no computer taking work: new tasks then wait.
  const noOtherTaker =
    !(device ? homeWork : false) &&
    !listed.some((each) => each.id !== device?.id && deviceTakesWork(each));

  const question = (ability: DeviceAbility, last: boolean): string[] => {
    if (last) return [m.settingsDevicesLastAbilityAsk({ device: label })];
    const warning = noOtherTaker ? [m.settingsDevicesNoOtherTakesWork()] : [];
    if (ability === "work" && !device) {
      const { automatic, kept } = homeProjects(repos);
      return [
        // Mid-sentence, this computer is named as a place, never by its row's capitalised label.
        m.settingsDevicesHomeWorkOffAsk({ device: place }),
        ...(automatic.length > 0
          ? [m.settingsDevicesHomeWorkOffProjects({ projects: namesInWords(automatic) })]
          : []),
        ...(kept.length > 0
          ? [m.settingsDevicesHomeWorkOffKept({ projects: namesInWords(kept) })]
          : []),
        ...warning,
      ];
    }
    if (ability === "work") {
      const runs = device?.runs ?? [];
      return [
        m.settingsDevicesWorkOffAsk({ device: label }),
        ...(runs.length > 0
          ? [
              homeWork
                ? m.settingsDevicesWorkOffProjects({ projects: namesInWords(runs), home: place })
                : m.settingsDevicesWorkOffProjectsAutomatic({ projects: namesInWords(runs) }),
            ]
          : []),
        ...warning,
      ];
    }
    return [
      m.settingsDevicesControlOffAsk({ device: label }),
      ...(device?.system === "macos" ? [m.settingsDevicesControlOffSecrets()] : []),
      ...(device && device.id === ownEntry ? [m.settingsDevicesControlOffHere()] : []),
    ];
  };

  return (
    <fieldset className="fm-device-abilities" data-device-abilities={device?.id ?? "this"}>
      <legend className="fm-device-abilities-label">{m.settingsDevicesAbilities()}</legend>
      {ORDER.map((ability) => {
        const one = abilities[ability];
        const title =
          ability === "control"
            ? m.settingsDevicesAbilityControl()
            : m.settingsDevicesAbilityWork();
        const named =
          ability === "control"
            ? m.settingsDevicesAbilityControlNamed({ device: label })
            : m.settingsDevicesAbilityWorkNamed({ device: label });
        const line = one.fixed
          ? fixedLine(one.fixed, label, device?.user)
          : ability === "control"
            ? m.settingsDevicesAbilityControlLine()
            : m.settingsDevicesAbilityWorkLine();
        const open = asking?.ability === ability ? asking : null;
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: Escape bubbles from the question's buttons.
          <div
            key={ability}
            className="fm-device-ability"
            data-ability={ability}
            data-on={one.on ? "" : undefined}
            data-fixed={one.fixed}
            ref={(node) => {
              switches.current[ability] = node;
            }}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || !open) return;
              event.stopPropagation();
              close(ability);
            }}
          >
            <span className="fm-device-ability-text">
              <span className="fm-device-ability-title">{title}</span>
              {!open && (
                <span className="fm-device-ability-line" data-ability-line="">
                  {line}
                </span>
              )}
            </span>
            <Switch
              checked={one.on}
              aria-label={named}
              off={one.fixed !== undefined}
              note={one.fixed ? line : undefined}
              disabled={pending !== null}
              onChange={(on) => {
                if (on) turn(ability, true);
                else setAsking({ ability, last: lastIf(ability) });
              }}
            />
            {open && (
              <div className="fm-device-ability-question" data-ability-question={ability}>
                {question(ability, open.last).map((text) => (
                  <span key={text} className="fm-devices-question">
                    {text}
                  </span>
                ))}
                <span className="fm-device-ability-acts">
                  <Button variant="ghost" size="sm" autoFocus onClick={() => close(ability)}>
                    {open.last ? m.settingsDevicesKeepIt() : m.settingsDevicesAbilityKeepOn()}
                  </Button>
                  {open.last ? (
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => {
                        setAsking(null);
                        if (device) onAskRemove?.(device.id);
                      }}
                    >
                      {m.settingsDevicesRemoveButton()}
                    </Button>
                  ) : (
                    <Button
                      variant="danger"
                      size="sm"
                      data-ability-turn-off={ability}
                      onClick={() => {
                        close(ability);
                        turn(ability, false);
                      }}
                    >
                      {m.settingsDevicesAbilityTurnOff()}
                    </Button>
                  )}
                </span>
              </div>
            )}
          </div>
        );
      })}
      {problem && (
        <span className="fm-device-ability-problem" role="alert">
          {problem}
        </span>
      )}
    </fieldset>
  );
}
