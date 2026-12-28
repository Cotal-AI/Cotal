import { join } from "node:path";
import { homeCotalDir } from "./cotal-home.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { newerUpdate } from "./update-check.js";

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

export type AutomaticUpdateNotice = { readonly state: "unreadable" } | {
  readonly state: "check" | "network" | "agents" | "unknown";
  readonly version: string;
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
} as const;

type AttemptReason = Omit<Exclude<AutomaticUpdateNotice, { state: "unreadable" }>, "version" | "nextAttempt">;

function describe(result: string, failures: number): AttemptReason | undefined {
  if (result === "waiting for agents to stop") return { state: "agents" };
  if (network.has(result)) return { state: "network" };
  if (Object.hasOwn(knownChecks, result)) return { state: "check", check: result as keyof typeof knownChecks };
  if (result.startsWith("waiting for idle Managers:")) return { state: "check", check: "the running Manager check" };
  if (/^(?:Windows|launchd|systemd) automatic update handoff refused:/.test(result)) return { state: "check", check: "updater handoff" };
  const stopped = /^(.+?) stopped the update(?: \(([A-Z][A-Z0-9_]{0,63})\))?; see update-attempt\.log$/.exec(result);
  const step = stopped?.[1] ?? result.split(":", 1)[0]!.replace(/ refused$/u, "");
  if (Object.hasOwn(reasons, step)) return { state: "check", check: step as keyof typeof reasons, ...(stopped?.[2] ? { code: stopped[2] } : {}) };
  if (failures > 0 && /^(?:Automatic updater ended before completing$|updater ended with |version \S+ failed twice; |global install failed:|update failed; restored and reconciled )/.test(result))
    return { state: "unknown" };
}

/** Read the matching attempt without presenting free text from an error or modifying updater state. */
export function readAutomaticUpdateNotice(current: string, latest: string | undefined, enabled: boolean, home = homeCotalDir(), canRetry = enabled): AutomaticUpdateNotice | undefined {
  if (!enabled) return;
  try {
    const source = readLocalRecordSource(join(home, "update-attempt.json"), 128 * 1024, true);
    if (!source) return;
    const { version, result, failures, next, checkRefusal } = JSON.parse(source.toString("utf8"));
    if ((version !== undefined && (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))) ||
        typeof result !== "string" || !Number.isSafeInteger(failures) || failures < 0 || !Number.isFinite(next) || next < 0) return { state: "unreadable" };
    if (!latest || !newerUpdate(latest, current) || version !== latest && !(version === current && currentVersionDeferrals.has(result))) return;
    const recordedCheck = typeof checkRefusal === "string" ? describe(checkRefusal, 0) : undefined;
    const reason = /^(?:up to date$|updated to |repaired and updated to |updating to |waiting for release hold$|waiting for update preflight$)/.test(result)
      ? undefined : recordedCheck ?? describe(result, failures);
    if (!reason) return;
    const nextAttempt = reason.state !== "unknown" && canRetry && failures < 2 && next > 0 && next <= 8_640_000_000_000_000 ? new Date(next).toISOString() : null;
    return { version: latest, ...reason, nextAttempt };
  } catch { return { state: "unreadable" }; }
}

/** `answering`: whether the background service, which makes the next try, is known to run. Otherwise the sentence says that the try needs it. */
export function automaticUpdateNoticeLine(notice: AutomaticUpdateNotice, answering: boolean, now = Date.now()): string {
  if (notice.state === "unreadable") return "The automatic update attempt record could not be read.";
  const prefix = `The automatic update to ${notice.version}`;
  const manual = "To update now, run `cotal update --self`.";
  if (notice.state === "unknown") return `${prefix} didn't finish, and Cotal has no record of why. ${manual}`;
  const time = notice.nextAttempt && Date.parse(notice.nextAttempt) > now ? `at ${notice.nextAttempt}` : "at its next check";
  const next = notice.nextAttempt ? `It ${notice.state === "agents" ? "looks" : "tries"} again ${time}${answering ? "" : ", if the background service is running"}.` : manual;
  if (notice.state === "network") return `${prefix} couldn't reach the npm registry. ${next}`;
  if (notice.state === "agents") return `${prefix} waits until your running agents have stopped. ${next}`;
  const check = notice.check;
  const reason = check && (reasons[check as keyof typeof reasons] ?? knownChecks[check as keyof typeof knownChecks]);
  return `${prefix} stopped: ${reason ?? "Cotal could not complete its checks"}. ${next}${notice.code ? ` (${notice.code})` : ""}`;
}
