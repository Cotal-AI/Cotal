import { deferredUpdateActivation, recordUpdateActivation } from "@cotal-ai/workspace";

export const waitForLegacySeats = "The background service will switch to the new version after the running agents finish.";
export const waitForHostedHandoff = "The background service will activate the installed version safely.";

/** Old publishing parents persist a deferral to avoid requesting stop. The verified target
 * reconcile releases only these watcher-owned reasons, so released watchers can do their job. */
export function releaseWatcherActivation(entry: string, version: string): void {
  const reason = deferredUpdateActivation(entry, version);
  if (reason === waitForLegacySeats || reason === waitForHostedHandoff) recordUpdateActivation(entry, version);
}
