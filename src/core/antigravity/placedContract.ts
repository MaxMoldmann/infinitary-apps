import { contractChange } from "../connection/contractChanges";
import {
  checkBackendSave,
  comesFromBackend,
  eventsForHome as eventsForHomeTaking,
  type PendingEvents,
} from "../placed/backendContract";

export const ANTIGRAVITY_ON_COMPUTERS = contractChange("antigravity-on-computers");

function comesFromAntigravity(record: Parameters<typeof comesFromBackend>[0]): boolean {
  return comesFromBackend(record, "antigravity");
}

/**
 * The next events to send, only those on disk here (`synced`). An older home
 * can keep the compatible prefix, but cannot acknowledge across a gap.
 */
export function eventsForHome(
  queue: PendingEvents & { synced: number },
  takesAntigravity: boolean,
): ReturnType<typeof eventsForHomeTaking> {
  return eventsForHomeTaking(queue, (record) => !takesAntigravity && comesFromAntigravity(record));
}

/** A save waits for every event, including the end it asks a running turn to send. */
export function checkAntigravitySave(
  held: Iterable<
    PendingEvents & { backend: string | null; state: { running?: unknown }; removed: boolean }
  >,
): void {
  checkBackendSave(held, "antigravity", comesFromAntigravity);
}
