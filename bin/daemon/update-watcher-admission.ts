import { deferredUpdateActivation, recordUpdateActivation } from "@cotal-ai/workspace";

export const waitForLegacySeats = "The background service will switch to the new version after the running agents finish.";
export const waitForHostedHandoff = "The background service will activate the installed version safely.";
export const legacyStopConsentHint = "To switch the background service now instead of waiting for agents to finish, run `cotal update --self --stop-agents` with the installed CLI.";

export function linuxUpdateStopConsent(value: unknown): boolean {
  return process.platform === "linux" && value === true;
}

/** Whether the background service moves to the new version by itself once the update is done. On Windows it does so only when the new version lies
 *  `beside` the one it runs from: an update that replaces the files in place has to stop the service first. */
export function usesHostedGenerationWatcher(beside: boolean): boolean {
  return process.platform === "linux" || process.platform === "darwin" || (process.platform === "win32" && beside);
}

/** Old publishing parents persist a deferral to avoid requesting stop. The verified target
 * reconcile releases only these watcher-owned reasons, so released watchers can do their job. */
export function releaseWatcherActivation(entry: string, version: string): void {
  const reason = deferredUpdateActivation(entry, version);
  // The released parent can see an empty census and then lose the race to a new seat at its fence.
  const releasedSeatRace = /^restart preparation was not confirmed: the daemon refused managers-prepare-restart: SEATS_ACTIVE hosted Manager for \S+ holds [1-9]\d* active seat\(s\)(?:$|: |\. Its detailed inventory could not be read\.$)/;
  // npm 0.192.0: manager-children.js:59 and server.js:64–72 emit this refusal.
  // Its activation callback (command.js:907–911) checks occupancy and then takes a new idle fence before exit.
  const releasedUnconfirmedFence = "restart preparation was not confirmed: the daemon refused managers-prepare-restart: MANAGER_UNAVAILABLE the daemon could not complete managers-prepare-restart: hosted Manager still holds seats or cannot confirm an idle preservation fence";
  if (reason === waitForLegacySeats || reason === waitForHostedHandoff || reason === releasedUnconfirmedFence ||
      (reason && releasedSeatRace.test(reason))) recordUpdateActivation(entry, version);
}
