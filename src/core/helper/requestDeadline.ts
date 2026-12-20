import { HOME } from "@shared/deviceNames";
import { invokeContract, type WorkInvokeChannel } from "@shared/ipc";
import { HomeLinkStoppedError, WorkRequestAbortedError } from "../devices/homeLink";
import { OutcomeUnknownError } from "../session/tools";
import { changeRecoveryCheck } from "../session/workRecovery";
import { PLACED_REQUEST_WAIT_MS } from "./toolWait";

/**
 * One deadline spans all requests in a callback, including its asset transfers.
 * The tool's own cancellation, when it passed one, ends them too.
 */
export async function withRequestDeadline<T>(
  channel: WorkInvokeChannel,
  run: (signal: AbortSignal) => Promise<T>,
  toolSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLACED_REQUEST_WAIT_MS);
  const signal = toolSignal ? AbortSignal.any([controller.signal, toolSignal]) : controller.signal;
  try {
    return await run(signal);
  } catch (error) {
    const stopped = error instanceof HomeLinkStoppedError;
    if (!signal.aborted && !stopped) throw error;
    const days = PLACED_REQUEST_WAIT_MS / (24 * 60 * 60 * 1000);
    const ended = stopped
      ? // i18n-exempt: the crewmate's tool answer, served only to a model
        `This computer stopped before ${HOME.the} answered`
      : controller.signal.aborted
        ? // i18n-exempt: the crewmate's tool answer, served only to a model
          `The request waited ${days} days for ${HOME.the}`
        : // i18n-exempt: the crewmate's tool answer, served only to a model
          `The conversation stopped waiting for ${HOME.the}`;
    const sent =
      (error instanceof WorkRequestAbortedError || error instanceof HomeLinkStoppedError) &&
      error.everSent;
    if (invokeContract[channel].effect === "read")
      throw new Error(
        sent
          ? `${ended}; the request was sent, but its answer did not arrive. You can ask for the read again.`
          : `${ended}; the request was not sent. It will not be sent when ${HOME.the} returns. You can ask again.`,
      );
    throw sent
      ? new OutcomeUnknownError(
          `${ended}; the change may already be done. ${changeRecoveryCheck(channel)}`,
        )
      : new Error(
          `${ended}; the change was not sent. It will not be sent when ${HOME.the} returns. You can ask again.`,
        );
  } finally {
    clearTimeout(timer);
  }
}
