import * as m from "@shared/i18n/messages.generated";
import { PLACED_EVENTS_MAX_PER_REQUEST, type PlacedEventRecord } from "@shared/work";

/** The part of a held conversation that carries its event outbox. */
export type PendingEvents = {
  state: { kept: number };
  through: number;
  outbox: readonly PlacedEventRecord[];
};

export function pendingEvents({ outbox, through, state }: PendingEvents): PlacedEventRecord[] {
  return outbox.filter((record) => record.seq > Math.max(through, state.kept));
}

/** Whether a record carries the end state of a conversation on `backend`. */
export function comesFromBackend({ event }: PlacedEventRecord, backend: string): boolean {
  return event.type === "turn_ended" && event.state?.backend === backend;
}

/** The next events to send, only those on disk here (`synced`). An older home
 * can keep the compatible prefix, but cannot acknowledge across a gap. */
export function eventsForHome(
  queue: PendingEvents & { synced: number },
  withheld: (record: PlacedEventRecord) => boolean,
): PlacedEventRecord[] {
  const batch = pendingEvents(queue)
    .filter((record) => record.seq <= queue.synced)
    .slice(0, PLACED_EVENTS_MAX_PER_REQUEST);
  const firstUnknown = batch.findIndex(withheld);
  return firstUnknown === -1 ? batch : batch.slice(0, firstUnknown);
}

/** A save waits for every event, including the end it asks a running turn to send. */
export function checkBackendSave(
  held: Iterable<
    PendingEvents & { backend: string | null; state: { running?: unknown }; removed: boolean }
  >,
  backend: string,
  withheld: (record: PlacedEventRecord) => boolean,
): void {
  for (const each of held) {
    if (each.removed) continue;
    if ((each.backend === backend && each.state.running) || pendingEvents(each).some(withheld)) {
      throw new Error(m.commandHomeUpdate());
    }
  }
}
