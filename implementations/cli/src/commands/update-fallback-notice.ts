import { automaticUpdateNoticeLine, automaticUpdatePauseNotes, fallbackOf, isDamagedUpdateRecord, isWaitingRestore, readAutomaticUpdateNotice, readUpdateCheck, readUpdateRecoveryState, readUpdateSettings, recoveryDisposition } from "@cotal-ai/workspace";

/** A check may explain the last attempt, and promises a retry only where the background service makes one: with no interrupted update recorded, one
 *  that the next update retires, or a restore that waits for it. */
export function updateCheckAttemptNotice(current: string, latest: string | undefined, desktop: boolean, env: NodeJS.ProcessEnv) {
  if (desktop) return;
  const enabled = env.COTAL_NO_UPDATE_CHECK !== "1" && readUpdateSettings().auto;
  if (!enabled) return readAutomaticUpdateNotice(current, latest, false);
  let canRetry = false;
  try {
    const recovery = readUpdateRecoveryState();
    const action = recovery.kind === "valid" ? recoveryDisposition(recovery.record).action : "retire";
    canRetry = !isDamagedUpdateRecord(recovery) && (action === "retire" || action === "restore" && recovery.kind === "valid" && isWaitingRestore(recovery.record));
  } catch { /* What can't be read cannot promise a retry. */ }
  return readAutomaticUpdateNotice(current, latest, true, undefined, canRetry);
}

/** What `cotal status` says about the last automatic update: why it didn't go through and when the next try comes, as the update check does. The
 *  desktop app shows its own updates, so there only a pause on Windows is said. */
export function automaticUpdateNotes(current: string, desktop: boolean, env: NodeJS.ProcessEnv): string[] {
  const notice = updateCheckAttemptNotice(current, readUpdateCheck()?.latest, desktop, env);
  return notice ? [automaticUpdateNoticeLine(notice, false)] : automaticUpdatePauseNotes();
}

/** A manual update of a release that did not start on this computer says so first, then goes on: the person asked. */
export function reportEarlierFallback(version: string, rt: { env: NodeJS.ProcessEnv; out(line: string): void }): void {
  if (rt.env.COTAL_AUTO_UPDATE === "1") return;
  const earlier = fallbackOf(version);
  if (!earlier) return;
  rt.out(`Cotal ${earlier.version} did not start on this computer before (${earlier.reason}). Installing it again; if it still cannot start, Cotal goes back to ${earlier.to ?? "the previous version"} again.`);
}
