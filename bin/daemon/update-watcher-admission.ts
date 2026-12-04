import { deferredUpdateActivation, recordUpdateActivation } from "@cotal-ai/workspace";

export const waitForLegacySeats = "The background service will switch to the new version after the running agents finish.";
export const waitForHostedHandoff = "The background service will activate the installed version safely.";

/** Old publishing parents persist a deferral to avoid requesting stop. The verified target
 * reconcile releases only these watcher-owned reasons, so released watchers can do their job. */
export function releaseWatcherActivation(entry: string, version: string): void {
  const reason = deferredUpdateActivation(entry, version);
  // The released parent can see an empty census and then lose the race to a new seat at its fence.
  const releasedSeatRace = /^restart preparation was not confirmed: the daemon refused managers-prepare-restart: SEATS_ACTIVE hosted Manager for \S+ holds [1-9]\d* active seat\(s\)(?:$|: |\. Its detailed inventory could not be read\.$)/;
  if (reason === waitForLegacySeats || reason === waitForHostedHandoff || (reason && releasedSeatRace.test(reason))) recordUpdateActivation(entry, version);
}
