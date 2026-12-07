import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AbilityAnswer, DeviceAbilities } from "@shared/deviceAbilities";
import { HOME_WORK_FILE, homeWorkFileSchema } from "./pairingRecords";

/**
 * Whether the computer that runs the first mate takes work itself
 * (docs/devices.md, "The first mate's own computer"), kept in
 * `home-work.json` beside the list. `DevicePairing` owns it and stays the one
 * writer of the devices folder: it hands its own write in, as it does for
 * `PairingAbilities`.
 */
export class PairingHomeWork {
  private work = true;
  /** That could not be read this run: it is never written over, and the switch does not turn. */
  private unreadableFile = false;

  constructor(
    private readonly dir: string,
    private readonly write: (file: string, value: unknown) => void,
    private readonly problem: (text: string) => void,
  ) {}

  /**
   * Reads the file. One that cannot be read reads on, as before the switch
   * existed, since every task would otherwise wait on a choice nobody can see.
   */
  load(): void {
    const path = join(this.dir, HOME_WORK_FILE);
    if (!existsSync(path)) return;
    try {
      this.work = homeWorkFileSchema.parse(JSON.parse(readFileSync(path, "utf8"))).work;
    } catch {
      this.unreadableFile = true;
      // i18n-exempt: a log line, never shown
      this.problem("Whether this computer takes work cannot be read; it takes work until it can.");
    }
  }

  takesWork(): boolean {
    return this.work;
  }

  /** Both switches of the first mate's own computer: control always on, take work as kept. */
  shown(): DeviceAbilities {
    return { control: { on: true, fixed: "runs-first-mate" }, work: { on: this.work } };
  }

  set(on: boolean): AbilityAnswer {
    if (this.unreadableFile) return { ok: false, refused: "unreadable" };
    if (on === this.work) return { ok: true };
    this.write(HOME_WORK_FILE, { version: 1, work: on });
    this.work = on;
    return { ok: true };
  }
}
