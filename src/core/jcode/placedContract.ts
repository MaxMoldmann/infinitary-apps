import { contractChange } from "../connection/contractChanges";
import { checkBackendSave, comesFromBackend, type PendingEvents } from "../placed/backendContract";

export const JCODE_ON_COMPUTERS = contractChange("jcode-on-computers");

function comesFromJcode(record: Parameters<typeof comesFromBackend>[0]): boolean {
  return comesFromBackend(record, "jcode");
}

/** A save waits for every event, including the end it asks a running turn to send. */
export function checkJcodeSave(
  held: Iterable<
    PendingEvents & { backend: string | null; state: { running?: unknown }; removed: boolean }
  >,
): void {
  checkBackendSave(held, "jcode", comesFromJcode);
}
