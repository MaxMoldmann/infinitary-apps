import type { DeviceAbilities } from "@shared/deviceAbilities";
import { useEffect, useState } from "react";

/**
 * The switches of the computer that runs the first mate, as its row shows them
 * when the first mate's computer cannot say: both on, each fixed by what it is.
 */
export const HOME_ABILITIES: DeviceAbilities = {
  control: { on: true, fixed: "runs-first-mate" },
  work: { on: true, fixed: "runner-work" },
};

/**
 * The switches of the computer that runs the first mate (docs/devices.md, "The
 * first mate's own computer"), read again whenever the device list changes,
 * which it does as one turns. A first mate's computer without them refuses the
 * read, and its row then shows `HOME_ABILITIES`.
 */
export function useHomeAbilities(): DeviceAbilities {
  const [abilities, setAbilities] = useState<DeviceAbilities>(HOME_ABILITIES);
  useEffect(() => {
    let live = true;
    const read = () =>
      void window.infinitary.devices
        .homeAbilities()
        .then((next) => live && setAbilities(next))
        .catch(() => live && setAbilities(HOME_ABILITIES));
    read();
    const off = window.infinitary.devices.onDevices(read);
    return () => {
      live = false;
      off();
    };
  }, []);
  return abilities;
}

/** Whether the computer these switches belong to takes new work. */
export function takesWork(abilities: DeviceAbilities): boolean {
  return abilities.work.on;
}
