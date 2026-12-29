import { join } from "node:path";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { newerUpdate } from "./update-check.js";
import { readWindowsUpdatePause, UPDATE_HANDOFF_INTERRUPTED, WINDOWS_INTERRUPTED_UPDATE, WINDOWS_UPDATE_RESUME } from "./update-windows-state.js";

const reasons = {
  "the running Manager check": "Cotal couldn't confirm that your agents would keep running",
  "the service restart check": "the background service could not prepare to restart",
  "installed daemon preflight": "the installed background service failed its preflight check",
  "config folder protection": "the configuration folder could not be verified as private",
  "connector configuration preflight": "the connector configuration could not be prepared",
  "staged pre-install check": "the new installation failed its pre-install check",
  "update snapshot": "Cotal could not save its recovery snapshot",
  "update preflight": "Cotal could not complete its checks before installing the update",
} as const;

type WindowsPauseNotice = { readonly state: "paused"; readonly version?: string; readonly nextAttempt: null };

export type AutomaticUpdateNotice = { readonly state: "unreadable" } | WindowsPauseNotice | {
  readonly state: "check" | "network" | "agents" | "unknown";
  /** Missing where the updater had to wait before it knew which version it would install. */
  readonly version?: string;
  readonly check?: keyof typeof reasons | keyof typeof knownChecks;
  readonly code?: string;
  readonly nextAttempt: string | null;
};

const network = new Set(["waiting for registry access", "waiting for registry availability", "registry latest unavailable", "registry check unavailable"]);
const currentVersionDeferrals = new Set(["waiting for npm availability", "waiting for npm offline mode to be disabled", "waiting for registry availability"]);
const knownChecks = {
  "waiting for npm availability": "npm was not available",
  "waiting for npm offline mode to be disabled": "npm is in offline mode",
  "temporary filesystem is out of space": "the temporary filesystem ran out of space",
  "The automatic update could not start because the disk is full. Free up space on this computer.": "the disk is full",
  "release archive check timed out": "the release archive check timed out",
  "waiting for registry or extension closure availability": "the release or extension dependency check did not pass",
  "updater handoff": "the background service could not start the updater",
  "the time limit": "it took too long",
} as const;

type AttemptReason = Omit<Exclude<AutomaticUpdateNotice, { state: "unreadable" | "paused" }>, "version" | "nextAttempt">;

function describe(result: string, failures: number): AttemptReason | undefined {
  if (result === "waiting for agents to stop") return { state: "agents" };
  if (network.has(result)) return { state: "network" };
  if (Object.hasOwn(knownChecks, result)) return { state: "check", check: result as keyof typeof knownChecks };
  if (result.startsWith("waiting for idle Managers:")) return { state: "check", check: "the running Manager check" };
  if (/^(?:Windows|launchd|systemd) automatic update handoff refused:/.test(result)) return { state: "check", check: "updater handoff" };
  if (/^Automatic update timed out(?:;|$)/.test(result)) return { state: "check", check: "the time limit" };
  const stopped = /^(.+?) stopped the update(?: \(([A-Z][A-Z0-9_]{0,63})\))?; see update-attempt\.log$/.exec(result);
  const step = stopped?.[1] ?? result.split(":", 1)[0]!.replace(/ refused$/u, "");
  if (Object.hasOwn(reasons, step)) return { state: "check", check: step as keyof typeof reasons, ...(stopped?.[2] ? { code: stopped[2] } : {}) };
  if (failures > 0 && /^(?:Automatic updater ended before completing$|updater ended with |version \S+ failed twice; |global install failed:|update failed; restored and reconciled )/.test(result))
    return { state: "unknown" };
}

/** Read the matching attempt without presenting free text from an error or modifying updater state.
 * A Windows pause is reported even if new automatic attempts are disabled. */
export function readAutomaticUpdateNotice(current: string, latest: string | undefined, enabled: boolean, home = homeCotalDir(), canRetry = enabled): AutomaticUpdateNotice | undefined {
  let paused: WindowsPauseNotice | undefined;
  try {
    if (process.platform === "win32" && readWindowsUpdatePause(home)) paused = { state: "paused", nextAttempt: null };
  } catch { return enabled ? { state: "unreadable" } : undefined; }
  if (!enabled && !paused) return;
  try {
    const source = readLocalRecordSource(join(home, "update-attempt.json"), 128 * 1024, true);
    if (!source) return paused;
    const { version, result, failures, next, checkRefusal } = JSON.parse(source.toString("utf8"));
    const validVersion = typeof version === "string" && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version);
    if (paused) return validVersion ? { ...paused, version } : paused;
    // The Windows record, not the attempt's old wording, determines whether the pause still holds.
    if (result === UPDATE_HANDOFF_INTERRUPTED || result === WINDOWS_INTERRUPTED_UPDATE) return;
    if ((version !== undefined && !validVersion) ||
        typeof result !== "string" || !Number.isSafeInteger(failures) || failures < 0 || !Number.isFinite(next) || next < 0) return { state: "unreadable" };
    if (!latest || !newerUpdate(latest, current) || version !== latest && !(version === current && currentVersionDeferrals.has(result))) return;
    const recordedCheck = typeof checkRefusal === "string" ? describe(checkRefusal, 0) : undefined;
    const reason = /^(?:up to date$|updated to |repaired and updated to |updating to |waiting for release hold$|waiting for update preflight$)/.test(result)
      ? undefined : recordedCheck ?? describe(result, failures);
    if (!reason) return;
    const nextAttempt = reason.state !== "unknown" && canRetry && failures < 2 && next > 0 && next <= 8_640_000_000_000_000 ? new Date(next).toISOString() : null;
    return { ...(version === latest ? { version } : {}), ...reason, nextAttempt };
  } catch { return paused ?? { state: "unreadable" }; }
}

/** The pause that an interrupted automatic update leaves on Windows, for a list of notes about this computer. Everywhere else there is none. */
export function automaticUpdatePauseNotes(): string[] {
  const notice = readAutomaticUpdateNotice("", undefined, false);
  return notice?.state === "paused" ? [automaticUpdateNoticeLine(notice, false)] : [];
}

/** `answering`: whether the background service, which makes the next try, is known to run. Otherwise the sentence says that the try needs it. */
export function automaticUpdateNoticeLine(notice: AutomaticUpdateNotice, answering: boolean, now = Date.now()): string {
  if (notice.state === "unreadable") return "The automatic update attempt record could not be read.";
  if (notice.state === "paused") {
    const interrupted = notice.version ? `The automatic update to ${notice.version} was interrupted.` : UPDATE_HANDOFF_INTERRUPTED;
    return `${interrupted} Automatic updates are paused. ${WINDOWS_UPDATE_RESUME}`;
  }
  const prefix = notice.version ? `The automatic update to ${notice.version}` : "The last automatic update";
  const manual = "To update now, run `cotal update --self`.";
  if (notice.state === "unknown") return `${prefix} didn't finish. ${manual}`;
  const time = notice.nextAttempt && Date.parse(notice.nextAttempt) > now ? `at ${notice.nextAttempt}` : "at its next check";
  const next = notice.nextAttempt ? `It ${notice.state === "agents" ? "looks" : "tries"} again ${time}${answering ? "" : ", if the background service is running"}.` : manual;
  if (notice.state === "network") return `${prefix} couldn't reach the npm registry. ${next}`;
  if (notice.state === "agents") return `${prefix} waits until your running agents have stopped. ${next}`;
  const check = notice.check;
  const reason = check && (reasons[check as keyof typeof reasons] ?? knownChecks[check as keyof typeof knownChecks]);
  return `${prefix} stopped: ${reason ?? "Cotal could not complete its checks"}. ${next}${notice.code ? ` (${notice.code})` : ""}`;
}
