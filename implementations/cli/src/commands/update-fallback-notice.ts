import { fallbackOf, isDamagedUpdateRecord, readAutomaticUpdateNotice, readUpdateRecoveryState, readUpdateSettings, readWindowsUpdatePause } from "@cotal-ai/workspace";

/** A check may explain the last attempt without promising a retry while recovery is paused. */
export function updateCheckAttemptNotice(current: string, latest: string | undefined, desktop: boolean, env: NodeJS.ProcessEnv) {
  if (desktop || env.COTAL_NO_UPDATE_CHECK === "1" || !readUpdateSettings().auto) return;
  let canRetry = false;
  try {
    const recovery = readUpdateRecoveryState();
    canRetry = !isDamagedUpdateRecord(recovery) && (recovery.kind !== "valid" || recovery.record.phase !== "paused")
      && (process.platform !== "win32" || !readWindowsUpdatePause());
  } catch { /* An unreadable pause cannot promise a retry. */ }
  return readAutomaticUpdateNotice(current, latest, true, undefined, canRetry);
}

/** A manual update of a release that did not start on this computer says so first, then goes on: the person asked. */
export function reportEarlierFallback(version: string, rt: { env: NodeJS.ProcessEnv; out(line: string): void }): void {
  if (rt.env.COTAL_AUTO_UPDATE === "1") return;
  const earlier = fallbackOf(version);
  if (!earlier) return;
  rt.out(`Cotal ${earlier.version} did not start on this computer before (${earlier.reason}). Installing it again; if it still cannot start, Cotal goes back to ${earlier.to ?? "the previous version"} again.`);
}
