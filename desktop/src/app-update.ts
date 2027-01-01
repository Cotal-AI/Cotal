import { agentInventory } from "./agents";
import { appsNeeded, launchReady, networkState, TEMPORARY_COPY, type ComputerAccount } from "./model";

export type LinuxUpdatePolicy = "on" | "off" | "unknown";
export type LinuxUpdateSchedule = "scheduled" | "not-scheduled" | "unread";
export interface LinuxUpdatePolicyResult {
  policy: LinuxUpdatePolicy;
  schedule: LinuxUpdateSchedule;
  notify?: boolean;
}

export type AppUpdatePhase =
  | "unconfigured"
  | "idle"
  | "checking"
  | "current"
  | "available"
  | "downloading"
  | "download-failed"
  | "ready"
  | "preparing"
  | "failed"
  | "installing"
  | "unsupported"
  | "unconfirmed"
  | "setup-incomplete"
  | "setup-unreadable";
export interface AppUpdate {
  phase: AppUpdatePhase;
  version?: string;
  checkedAt?: number;
  downloaded?: number;
  total?: number;
  reason?: string;
  reasonCode?: "status-timeout" | "agents-running";
  moveRequired?: boolean;
  policy?: LinuxUpdatePolicy;
  /** Linux: whether the package worker pauses installs, independently of the last run's result. */
  installPause?: "clear" | "running" | "paused" | "unknown";
}

const LINUX_PHASES = new Set<string>([
  "unconfigured",
  "unsupported",
  "idle",
  "current",
  "available",
  "installing",
  "ready",
  "failed",
  "unconfirmed",
  "setup-incomplete",
  "setup-unreadable",
]);
const NON_LINUX_PHASES = new Set<string>([
  "unconfigured",
  "idle",
  "checking",
  "current",
  "available",
  "downloading",
  "download-failed",
  "ready",
  "preparing",
  "failed",
  "installing",
]);
/** What this computer lacks for the updater, and what the person can do about it. The keys are the only words native sends. */
const LINUX_UNSUPPORTED_SENTENCES: Record<string, string> = {
  "image-based": "This Linux system is updated as one image, so Cotal can’t update itself. Update it with your system’s own update tool.",
  "no-systemd": "Cotal needs systemd and its systemctl tool to update itself, but couldn’t find both on this computer. To update, install the newest Cotal package.",
  "no-polkit": "Cotal needs polkit to update itself, and didn’t find it on this computer. An administrator can install it.",
  "no-apt": "Cotal needs APT to update itself, and didn’t find it on this computer. An administrator can install it.",
  "no-dnf": "Cotal needs DNF 4.20 or newer to update itself, and this computer doesn’t have it. To update, install the newest Cotal package.",
  "unknown-format": "Cotal couldn’t tell how it was installed, so it can’t update itself. Install the newest Cotal package for this system.",
};
const LINUX_UNSUPPORTED_REASONS = new Set<string>(Object.keys(LINUX_UNSUPPORTED_SENTENCES));
const LINUX_FAILURE_REASONS = new Set<string>([
  "signature",
  "network",
  "metadata",
  "install",
  "busy",
  "unsupported",
  "opted-out",
  "held",
  "unresolved",
  "locked",
  "interrupted",
  "unreadable-result",
  "lock-wait",
  "stopped",
  "check-incomplete",
]);
const LINUX_POLICIES = new Set<string>(["on", "off", "unknown"]);
const LINUX_SCHEDULES = new Set<string>(["scheduled", "not-scheduled", "unread"]);

const LINUX_UNPACKAGED_SENTENCE = "This Linux build cannot update itself because installing a deb or rpm requires administrator rights. Use the matching package installer.";
const LINUX_UNCONFIRMED_FINISH = "Cotal couldn’t confirm whether the update finished. It may have changed the installed Cotal.";
/** Installs are paused in every setting. Only with automatic installs on is it the automatic ones the person is waiting for. */
const LINUX_PAUSED: Record<LinuxUpdatePolicy, string> = {
  on: "Automatic updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue.",
  off: "Updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue.",
  unknown: "Updates are paused because Cotal couldn’t confirm whether the last update finished. An administrator can install the update to continue.",
};
const LINUX_OFF_PRECLICK = "Updating now requires administrator approval. Automatic updates will stay off.";
const LINUX_FAILURE_SENTENCES: Record<string, string> = {
  signature: "Cotal couldn’t verify the update.",
  network: "Cotal couldn’t reach the update service.",
  metadata: "Cotal couldn’t read the update information.",
  install: "Cotal couldn’t install the update.",
  busy: "Another software update was running, so Cotal didn’t update.",
  unsupported: "The update didn’t start.",
  // A refusal changed nothing. These sentences don’t name Check now, because that button can read Check again.
  "opted-out": "Automatic updates were off, so Cotal didn’t update. To update now, check for updates, then choose Update.",
  held: "This computer’s package settings blocked this version of Cotal. An administrator has to change those settings before Cotal can install it.",
  unresolved: "The update didn’t start because Cotal couldn’t confirm the result of an earlier update. Check for updates to try again.",
  locked: LINUX_UNCONFIRMED_FINISH,
  interrupted: LINUX_UNCONFIRMED_FINISH,
  "unreadable-result": "Cotal couldn’t check the updater.",
  // A run that recorded its own end before stage install: its lock wait ran out, or it stopped. A check that did either is
  // check-incomplete.
  "lock-wait": "The update didn’t start: the updater’s lock stayed held.",
  stopped: "The update stopped before installing. It didn’t change the installed Cotal.",
  "check-incomplete": "Cotal couldn’t check for updates.",
  // The app's own state for a view it refused at the boundary: never a native reason (it is not in LINUX_FAILURE_REASONS), so it
  // says nothing about the updater's record and offers no administrator install. The words are the unreadable result's.
  "rejected-view": "Cotal couldn’t check the updater.",
};
const LINUX_REQUEST_UNCONFIRMED: Record<"install" | "switch" | "check", string> = {
  install: "Cotal couldn’t confirm whether the update started.",
  switch: "Cotal couldn’t confirm whether automatic updates are on.",
  check: "Cotal couldn’t check for updates.",
};
/** The system didn't take this start. Mostly nobody entered an administrator's password, but a start during a shutdown, or beside another
 *  run of the same unit, can end the same way. So the sentence names no cause, and says nothing about what that other run changes. */
const LINUX_REQUEST_REFUSED: Record<"install" | "switch" | "check", string> = {
  install: "The update didn’t start. If the system asks for a password, it needs an administrator’s.",
  switch: "This change to automatic updates didn’t start. If the system asks for a password, it needs an administrator’s.",
  check: LINUX_REQUEST_UNCONFIRMED.check,
};
const LINUX_SCHEDULE_SENTENCES: Record<LinuxUpdateSchedule, string> = {
  scheduled: "Cotal checks for updates automatically.",
  "not-scheduled": "Automatic update checks aren’t scheduled.",
  unread: "Cotal couldn’t check the update schedule.",
};

/** Validates a native update view at the ingest boundary before any consumer reads it. */
export function parseAppUpdate(value: unknown, platform: string): AppUpdate | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { phase, version, reason, checkedAt, downloaded, total, moveRequired, policy, reasonCode, installPause } = value as Record<string, unknown>;
  if (typeof phase !== "string") return undefined;
  if (version !== undefined && typeof version !== "string") return undefined;
  if (reason !== undefined && typeof reason !== "string") return undefined;
  if (checkedAt !== undefined && (typeof checkedAt !== "number" || !Number.isFinite(checkedAt))) return undefined;
  if (downloaded !== undefined && (typeof downloaded !== "number" || !Number.isFinite(downloaded) || downloaded < 0)) return undefined;
  if (total !== undefined && (typeof total !== "number" || !Number.isFinite(total) || total < 0)) return undefined;
  if (moveRequired !== undefined && typeof moveRequired !== "boolean") return undefined;

  if (platform === "linux") {
    if (!LINUX_PHASES.has(phase)) return undefined;
    if (policy !== undefined && (typeof policy !== "string" || !LINUX_POLICIES.has(policy))) return undefined;
    if (installPause !== undefined && installPause !== "clear" && installPause !== "running" && installPause !== "paused" && installPause !== "unknown") return undefined;
    if ((phase === "available" || phase === "ready") && !version) return undefined;
    // The package worker can be running before the check has selected a candidate.
    if (phase === "installing" && version === "") return undefined;
    if (phase === "unsupported" && (typeof reason !== "string" || !LINUX_UNSUPPORTED_REASONS.has(reason))) return undefined;
    if (phase === "failed" && (typeof reason !== "string" || !LINUX_FAILURE_REASONS.has(reason))) return undefined;
    const parsed: AppUpdate = { phase: phase as AppUpdatePhase };
    if (version !== undefined) parsed.version = version;
    if (checkedAt !== undefined) parsed.checkedAt = checkedAt;
    if (downloaded !== undefined) parsed.downloaded = downloaded;
    if (total !== undefined) parsed.total = total;
    if (reason !== undefined) parsed.reason = reason;
    if (moveRequired !== undefined) parsed.moveRequired = moveRequired;
    if (policy !== undefined) parsed.policy = policy as LinuxUpdatePolicy;
    if (installPause !== undefined) parsed.installPause = installPause;
    return parsed;
  }

  if (!NON_LINUX_PHASES.has(phase)) return undefined;
  if (reasonCode !== undefined && reasonCode !== "status-timeout" && reasonCode !== "agents-running") return undefined;
  const parsed: AppUpdate = { phase: phase as AppUpdatePhase };
  if (version !== undefined) parsed.version = version;
  if (checkedAt !== undefined) parsed.checkedAt = checkedAt;
  if (downloaded !== undefined) parsed.downloaded = downloaded;
  if (total !== undefined) parsed.total = total;
  if (reason !== undefined) parsed.reason = reason;
  if (reasonCode !== undefined) parsed.reasonCode = reasonCode;
  if (moveRequired !== undefined) parsed.moveRequired = moveRequired;
  return parsed;
}

/** Validates the packaged Linux update-policy result without requiring the legacy boolean auto field. */
export function parseLinuxUpdatePolicy(value: unknown): LinuxUpdatePolicyResult | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { policy, schedule, notify } = value as Record<string, unknown>;
  if (typeof policy !== "string" || !LINUX_POLICIES.has(policy)) return undefined;
  if (typeof schedule !== "string" || !LINUX_SCHEDULES.has(schedule)) return undefined;
  if (notify !== undefined && typeof notify !== "boolean") return undefined;
  const parsed: LinuxUpdatePolicyResult = {
    policy: policy as LinuxUpdatePolicy,
    schedule: schedule as LinuxUpdateSchedule,
  };
  if (notify !== undefined) parsed.notify = notify;
  return parsed;
}

/** Maps a closed Linux request error word to its sentence by initiating action. Unmapped words read as unconfirmed. */
export function linuxRequestMessage(word: unknown, action: "install" | "switch" | "check"): string {
  const value = typeof word === "string" ? word : word instanceof Error ? word.message : "";
  if (value === "unsupported:unpackaged") return LINUX_UNPACKAGED_SENTENCE;
  const unsupported = value.startsWith("unsupported:") ? value.slice("unsupported:".length) : "";
  if (LINUX_UNSUPPORTED_REASONS.has(unsupported)) return LINUX_UNSUPPORTED_SENTENCES[unsupported]!;
  return (value === "request-refused" ? LINUX_REQUEST_REFUSED : LINUX_REQUEST_UNCONFIRMED)[action];
}

/** An administrator can ask the worker to recover a pause, an unreadable run result, or an unconfirmed run with an unknown pause answer. */
export function linuxResolveAction(state: AppUpdate): { label: string; mode: "admin-install" } | undefined {
  const offered = state.installPause === "paused"
    || state.phase === "failed" && state.reason === "unreadable-result"
    || state.phase === "unconfirmed" && state.installPause === "unknown";
  return offered ? { label: "Install as administrator", mode: "admin-install" } : undefined;
}

export function linuxScheduleDescription(schedule: LinuxUpdateSchedule | undefined): string {
  return LINUX_SCHEDULE_SENTENCES[schedule ?? "unread"];
}

export function linuxNeedsCheckAgain(state: AppUpdate | undefined, policy: LinuxUpdatePolicy | undefined, requestUnconfirmed: boolean): boolean {
  if (requestUnconfirmed || policy === "unknown") return true;
  if (!state) return false;
  if (state.phase === "setup-unreadable" || state.phase === "unconfirmed") return true;
  return state.phase === "failed"
    && (state.reason === "unreadable-result" || state.reason === "rejected-view" || state.reason === "interrupted" || state.reason === "locked");
}

export interface AppUpdateReceipt {
  schema: 1;
  from: string;
  target: string;
  phase: "installing" | "installed" | "failed";
  reopen: boolean;
  reason?: string;
  code?: number;
  outcome?: string;
  blocking?: readonly { kind: string; name: string; space: string }[];
  continuity?: { state: "pending" | "preserved" | "unconfirmed" | "lost"; before?: unknown; lost?: readonly { kind: "agent" | "manager"; name: string; space: string; now: "absent" | "restarted" }[]; serviceStoppedAt?: number; serviceReadyAt?: number };
  /** Epoch ms until which an installed update may still be handing the service over; set by the native session, absent when its time was unusable. */
  handoverUntil?: number;
}

export function occupiedUpdateReceipt(receipt: AppUpdateReceipt | undefined, retried: AppUpdateReceipt | undefined, version: string | undefined): AppUpdateReceipt | undefined {
  if (receipt?.phase === "failed" && receipt.code === 20 && receipt !== retried && receipt.target === version) return receipt;
}

export function hasReadableEmptyInventory(status: Record<string, unknown> | undefined): boolean {
  const rows = status?.agents;
  // Match native admission: every listed seat counts, and unreadable inventory is not empty.
  return status?.state === "ready" && Array.isArray(rows) && rows.every(row => row?.state === "read" && Array.isArray(row.agents) && row.agents.length === 0);
}

/** What the native update session recorded about the service it started: the target and the two fields the window keys on. */
export interface ServiceRecord { target: string; outcome: string; code: number }

/** The receipt with the updater's record on it. The record belongs to one target; another version's is ignored, and the receipt is returned as it is. */
export function withServiceRecord(receipt: AppUpdateReceipt | undefined, record: ServiceRecord | undefined | null): AppUpdateReceipt | undefined {
  if (!receipt || !record || receipt.phase !== "installed" || record.target !== receipt.target) return receipt;
  return { ...receipt, outcome: record.outcome, code: record.code };
}

const SERVICE_NOT_CONFIRMED = { outcome: "started-unconfirmed", code: 23 } as const;
/** The updater started the new background service and recorded that it did not answer. Both fields say so; neither alone does. */
export function serviceNotConfirmed(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "installed" && receipt.outcome === SERVICE_NOT_CONFIRMED.outcome && receipt.code === SERVICE_NOT_CONFIRMED.code;
}

/** Windows setup updated the app and found no background service, so there is none to wait for. */
export function appOnlyUpdate(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "installed" && receipt.code === 0 && receipt.outcome === "updated-app-only";
}

export function continuityLoss(receipt: AppUpdateReceipt | undefined): string | undefined {
  if (receipt?.phase !== "installed" || receipt.outcome !== "updated-with-loss" || receipt.continuity?.state !== "lost") return;
  const lost = receipt.continuity.lost ?? [];
  const agents = lost.filter(item => item.kind === "agent");
  const managers = lost.filter(item => item.kind === "manager");
  const prefix = `Cotal ${receipt.target} is installed, but `;
  if (managers.length === 1 && agents.every(item => item.space === managers[0]!.space && item.now === "absent")) {
    const manager = managers[0]!;
    const tail = agents.length === 1 ? `, and ${agents[0]!.name} stopped with it` : agents.length > 1 ? `, and ${agents.length} agents (${agents.map(item => item.name).join(", ")}) stopped with it` : "";
    return `${prefix}${manager.space} ${manager.now === "restarted" ? "had to connect again" : "was disconnected"} while it was installing${tail}.`;
  }
  if (managers.length) return `${prefix}these stopped or were restarted while it was installing: ${lost.map(item => item.kind === "manager" ? `the connection to ${item.space}` : item.name).join(", ")}.`;
  if (agents.length === 1) return `${prefix}${agents[0]!.name} ${agents[0]!.now === "restarted" ? "was restarted" : "stopped"} while it was installing.`;
  if (agents.length > 1) {
    const states = new Set(agents.map(item => item.now));
    return `${prefix}${agents.length} agents (${agents.map(item => item.name).join(", ")}) ${states.size > 1 ? "stopped or were restarted" : states.has("restarted") ? "were restarted" : "stopped"} while it was installing.`;
  }
}

/** What a fix is told while an installed update may still be handing the service over, or nothing. */
export function handoverFact(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, now: number): { target: string; until: number } | undefined {
  if (receipt?.phase !== "installed" || receipt.target !== appVersion || typeof receipt.handoverUntil !== "number" || !Number.isSafeInteger(receipt.handoverUntil) || receipt.handoverUntil <= now) return undefined;
  return { target: receipt.target, until: receipt.handoverUntil };
}

/** Setup found a program from this installation still running that it neither started nor may end, such
 *  as a cotal command left running in a terminal: code 24 once the wait ran out, or code 21 when setup
 *  is run again while that program still runs. The previous version keeps running. The one fix is to
 *  close that program, then run the update again. */
export function updateStillClosing(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "failed" && /^Setup code (24|21: Close programs using this installation)/.test(receipt.reason ?? "");
}
/** Whether setup confirmed that nothing changed: the rollback after code 24 named the restored service, or
 *  the code-21 refusal at prepare's census carried no unconfirmed recovery. */
function rollbackConfirmed(receipt: AppUpdateReceipt): boolean {
  const reason = receipt.reason ?? "";
  if (/^Setup code 21:/.test(reason)) return !/Recovery was not confirmed|An earlier setup did not finish/.test(reason);
  return /background service is running again|was not running before the update/.test(reason);
}

/** Setup stopped partway through replacing files. Its executable is written last, so this app is still
 *  the previous version and its updater offers the same signed update again: running it is the fix. */
export function updateStoppedPartway(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "failed" && /^Setup code 25:/.test(receipt.reason ?? "");
}

/** The new version's background service didn't come up, so setup put the version before back. */
export function updateWentBack(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "failed" && /^Setup code 26:/.test(receipt.reason ?? "");
}

/** Whether the desktop update button downloads the release or starts installing it. */
export function updateNeedsDownload(app: AppUpdate, receipt: AppUpdateReceipt | undefined): boolean {
  return app.phase === "download-failed" || app.phase === "available" && !updateStillClosing(receipt) && !updateStoppedPartway(receipt) && !(updateWentBack(receipt) && receipt!.target === app.version);
}

/** The try after setup stopped partway met a program of this installation. Setup names it, and Details shows that. */
const PROGRAM_IN_THE_WAY = /Close programs using this installation|Programs from this installation were still running|Close it before running setup again/;

const stoppedPartwaySentence = ({ target, reason }: AppUpdateReceipt): string =>
  `Cotal ${target} stopped partway through installing, so its background service is off. ${PROGRAM_IN_THE_WAY.test(reason ?? "")
    ? "A Cotal command or program was still running from this installation. Close it, then choose Install again." : "Install again finishes the update."}`;

/** The interrupted-setup card after setup stopped partway: one in-app button, Install again, which
 *  checks for an update if the updater holds none, then downloads, verifies and applies the verified
 *  version it offers (the stopped one or a newer one). While that runs the card shows its progress with
 *  the same button, disabled. Two cases have no in-app path, so the card offers the installer download:
 *  a check that finished and offers no version for this build (the stopped release was withdrawn),
 *  named in its own sentence, and a build whose updater is not configured (undefined: the card keeps
 *  the general interrupted-setup view). A check that failed is not "nothing found" and keeps Install again. */
export function stoppedPartwayRecovery(receipt: AppUpdateReceipt | undefined, update: AppUpdate | undefined, running = false): { title: string; description: string; action: "reinstall" | "installer"; label: string; busy: boolean } | undefined {
  if (!updateStoppedPartway(receipt) || update?.phase === "unconfigured") return undefined;
  const title = "Cotal didn't finish updating";
  if (update?.phase === "current" && !running) return { title, description: `Cotal ${receipt!.target} is no longer offered as an update. Download the installer to finish installing Cotal.`, action: "installer", label: "Download installer", busy: false };
  const working = running || ["checking", "downloading", "installing"].includes(update?.phase ?? "");
  const progress = update && ["checking", "downloading", "installing"].includes(update.phase) ? appUpdateSummary(update, true) : "Checking for the update…";
  return {
    title,
    description: working ? progress : stoppedPartwaySentence(receipt!),
    action: "reinstall", label: "Install again", busy: working,
  };
}

/** Installed app bytes alone do not prove that the service has activated the target. */
export function appliedUpdateSummary(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined, automatic?: AutomaticUpdatePreference, statusRead = true, platform?: string): string | undefined {
  if (!receipt) return undefined;
  // The helper's own message names processes, which belong in Details, not on this row (rule 0).
  if (updateStillClosing(receipt)) return `Cotal ${receipt.target} wasn't installed because a Cotal command or program is still running from this installation.${rollbackConfirmed(receipt) ? " Nothing changed." : ""} Close it, then choose Try again.`;
  if (updateStoppedPartway(receipt)) return stoppedPartwaySentence(receipt);
  if (updateWentBack(receipt)) return `The update to Cotal ${receipt.target} didn't work, so Cotal went back to ${receipt.from}.`;
  if (receipt.phase === "failed" && (receipt.code === 20 || receipt.code === undefined && /^Setup code 20:/.test(receipt.reason ?? ""))) {
    if (receipt.outcome === "agents-unreadable") return "This update is waiting because Cotal couldn't check which agents are running. Nothing is stopped.";
    if (receipt.outcome === "agents-not-kept") return `Cotal ${receipt.target} wasn't installed because the update couldn't keep your running agents going. ${automatic === true ? "Cotal installs it by itself once no agent is running and this window is closed." : "Try again once no agent is running."}`;
    const names = receipt.blocking?.filter(item => item.kind === "agent").map(item => item.name) ?? [];
    const cause = names.length === 1 ? `${names[0]} was` : names.length > 1 ? `${names.length} agents (${names.join(", ")}) were` : "an agent was";
    return `Cotal ${receipt.target} wasn't installed because ${cause} using files it replaces. Nothing changed. ${automatic === true ? "Cotal installs it by itself once no agent is running and this window is closed." : "Try again once no agent is running."}`;
  }
  if (receipt.phase === "failed") return `Cotal ${receipt.target} couldn't finish installing.`;
  if (receipt.phase === "installing") return `Installing Cotal ${receipt.target}…`;
  if (appVersion !== receipt.target) return platform === "linux" ? `Cotal ${receipt.target} is installed.` : `Cotal ${receipt.target} has not been confirmed. Download the installer to finish updating.`;
  const loss = continuityLoss(receipt);
  if (loss) return loss;
  return restartWaitProgress(receipt, status, undefined, statusRead)?.text ?? `Updated to Cotal ${receipt.target}.`;
}

export function connectorRepairProgress(status: Record<string, unknown> | undefined): { text: string; startedAt: number } | undefined {
  const managers = Array.isArray(status?.managers) ? status.managers : [];
  if (managers.some(manager => manager?.state === "refused" && manager.hostingIntent !== false)) return;
  const manager = managers.find(item => item?.hostingIntent !== false && item?.startupPhase?.kind === "connector-repair" && typeof item.space === "string" && Number.isFinite(Date.parse(item.startupPhase.startedAt)));
  if (manager) return { text: `Updating the connections to your agent apps for ${manager.space}`, startedAt: Date.parse(manager.startupPhase.startedAt) };
}

const RESTARTING = "Restarting the background service…";
const RESTARTING_KEPT = "Restarting the background service… Your agents keep running.";
const RESTARTING_SLOWLY = "Restarting the background service is taking longer than usual.";
const RESTARTING_KEPT_SLOWLY = "Restarting the background service is taking longer than usual. Your agents keep running.";

const UNCONFIRMED = "Cotal couldn't confirm the new version is running.";

const CHANGING = new Set<unknown>(["preparing", "switching", "worker-restarting"]);
/** The service says that it changes over to the installed version by itself just now. */
export const changesOver = (status: Record<string, unknown> | undefined): boolean => CHANGING.has((status?.generation as { state?: unknown } | undefined)?.state);

/** Only an explicit phase describes activation. Neither a diagnostic nor an inventory proves continuity. */
export function activationSummary(status: Record<string, unknown> | undefined, receipt?: AppUpdateReceipt): string | undefined {
  const generation = status?.generation as { state?: unknown } | undefined;
  if (generation == null) {
    if (receipt?.phase === "installed" && status?.state === "ready" && status.version !== receipt.target) return UNCONFIRMED;
    return;
  }
  switch (generation.state) {
    case "preparing": return "Preparing the Cotal update…";
    case "switching": return "Switching to the new version of Cotal…";
    case "worker-restarting": return RESTARTING;
    case "retry-pending": return "Cotal will try switching versions again.";
    case "attempt-failed": return "Cotal couldn't switch to the new version.";
    default: return UNCONFIRMED;
  }
}

/** The agent host of a space runs again. That no agent app is ready on this computer is no step of the update: the space's own row says it. */
const runsAgain = (manager: unknown): boolean => launchReady(manager) || appsNeeded(manager)?.word === "Needs you";

export function appliedUpdateProgress(receipt: AppUpdateReceipt | undefined, status: Record<string, unknown> | undefined): { text: string; failed?: true } | undefined {
  if (receipt?.phase !== "installed" || continuityLoss(receipt)) return;
  const activation = activationSummary(status, receipt);
  if (activation) return { text: activation };
  if (status?.state !== "ready" || status.version !== receipt.target) return { text: receipt.continuity?.state === "pending" ? RESTARTING_KEPT : RESTARTING };
  if (receipt.continuity && receipt.continuity.state !== "preserved") return;
  const account = status.account as (ComputerAccount & { accounts?: ComputerAccount[] }) | undefined;
  const rows = (account?.accounts ?? (account ? [account] : [])).flatMap(item => item.spaces).filter(row => row.desired && row.observed !== "removed on this computer");
  const managers = (Array.isArray(status.managers) ? status.managers : []).filter(manager => manager?.hostingIntent !== false);
  const names = [...new Set([...rows.map(row => row.space), ...managers.filter(manager => manager.hostingIntent === true).map(manager => manager.space as string)])];
  const failed = names.find(space => {
    const manager = managers.find(item => item.space === space);
    return manager?.state !== "starting" && manager?.state !== "restarting" && (manager?.state === "refused" || rows.some(row => row.space === space && ["refused", "unavailable", "stopped"].includes(row.observed)));
  });
  if (failed) return { text: `Couldn't start ${failed}.`, failed: true };
  const unreachable = (space: string) => rows.some(row => row.space === space && networkState(row.observed));
  const ready = (space: string) => unreachable(space) || managers.some(manager => manager.space === space && runsAgain(manager));
  const next = names.find(space => !ready(space));
  if (next) {
    const steps = names.filter(space => !unreachable(space));
    const position = steps.length > 1 ? ` (${steps.filter(ready).length + 1} of ${steps.length})` : "";
    return { text: `Starting ${next}${position}…` };
  }
  const inventory = agentInventory(status);
  const inUse = (space: string) => names.length === 0 || names.includes(space);
  const outageExplains = (space: string) => unreachable(space) && inventory.starting.includes(space);
  if (!inventory.available || inventory.unreadable.some(space => inUse(space) && !outageExplains(space)) || inventory.agents.some(agent => inUse(agent.space) && !ready(agent.space)) || !Array.isArray(status.managers) || (names.length === 0 && !managers.every(runsAgain))) return { text: "Checking agent apps…" };
}

/** What the window says while an installed update waits for its background service. `waitedMs` is how long status requests
 *  have failed as the service not running, or undefined when none has. The wait alone never makes the restart failed:
 *  only an explicit updater outcome does. After 30 s the ordinary
 *  restarting line says it is taking longer; a more specific line from the daemon is kept as it is. */
export function restartWaitProgress(receipt: AppUpdateReceipt | undefined, status: Record<string, unknown> | undefined, waitedMs: number | undefined, statusRead = true): { text: string; failed?: true } | undefined {
  if (receipt?.phase !== "installed" || continuityLoss(receipt)) return;
  if (!statusRead && !status) return { text: "Checking the background service…" };
  if (serviceNotConfirmed(receipt) && !status) {
    return { text: `Cotal ${receipt.target} is installed, but its background service has not answered.`, failed: true };
  }
  const progress = appliedUpdateProgress(receipt, status);
  if (!status && progress && !progress.failed && waitedMs !== undefined && waitedMs >= 30_000) {
    if (progress.text === RESTARTING) return { ...progress, text: RESTARTING_SLOWLY };
    // The agents sentence stays only where the ordinary line already says it, from the same fact.
    if (progress.text === RESTARTING_KEPT) return { text: RESTARTING_KEPT_SLOWLY };
  }
  return progress;
}

/** "unreadable" is a read that failed. "unknown" is a read that answered: the saved settings lost the choice, and a new one can be saved. */
export type AutomaticUpdatePreference = boolean | "unreadable" | "unknown" | undefined;

function linuxPhaseSummary(state: AppUpdate): string {
  switch (state.phase) {
    case "unconfigured": return state.reason ?? "This build cannot update itself. Use the installer to update Cotal.";
    case "idle": return "Updates have not been checked yet.";
    case "current": return "You are up to date.";
    case "available": {
      const base = `Cotal ${state.version} is available.`;
      return state.policy === "off" ? `${base} ${LINUX_OFF_PRECLICK}` : base;
    }
    case "installing": return state.version === undefined ? "Checking for updates…" : `Installing Cotal ${state.version}…`;
    case "ready": return `Cotal ${state.version} is installed.`;
    case "unsupported": return (state.reason && LINUX_UNSUPPORTED_SENTENCES[state.reason]) || "Cotal couldn’t check the updater.";
    case "unconfirmed": return LINUX_UNCONFIRMED_FINISH;
    case "setup-incomplete": return "Cotal’s updater isn’t set up.";
    case "setup-unreadable": return "Cotal couldn’t check the updater.";
    case "failed": return (state.reason && LINUX_FAILURE_SENTENCES[state.reason]) || "Cotal couldn’t check the updater.";
    default: return "Cotal couldn’t check the updater.";
  }
}

/** Only native manifest results supply a candidate. Registry availability cannot authorize installation. */
export function appUpdateSummary(state: AppUpdate, automatic: AutomaticUpdatePreference, platform?: string): string {
  if (platform === "linux") {
    if (state.installPause === "paused") return LINUX_PAUSED[state.policy ?? "unknown"];
    const text = linuxPhaseSummary(state);
    if (state.installPause === "unknown") return `${text} Cotal couldn’t read whether installs are paused.`;
    if (state.installPause === "running" && state.phase !== "installing") return LINUX_UNCONFIRMED_FINISH;
    return text;
  }
  const summary = appUpdateResult(state, automatic);
  return automatic === "unreadable" && !["checking", "downloading", "download-failed", "installing", "unconfigured"].includes(state.phase)
    ? `${summary} Could not read the automatic update preference.`
    : summary;
}

function appUpdateResult(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  if (state.moveRequired && state.phase !== "checking") {
    const message = `${TEMPORARY_COPY} Move it to Applications to update it.`;
    return state.version && ["available", "ready"].includes(state.phase)
      ? `Version ${state.version} is available. ${message}`
      : `${updatePhaseSummary(state, automatic)} ${message}`;
  }
  const message = updatePhaseSummary(state, automatic);
  return state.reason && !["failed", "download-failed", "unconfigured"].includes(state.phase) ? `${message} ${state.reason}` : message;
}
export function appUpdateFailure(reason: string): string {
  return `Desktop update failed: ${reason}${reason.endsWith(".") ? "" : "."}`;
}

function updatePhaseSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  switch (state.phase) {
    case "unconfigured": return state.reason ?? "This build cannot update itself. Use the installer to update Cotal.";
    case "idle": return "Updates have not been checked yet.";
    case "checking": return "Checking for desktop updates…";
    case "current": {
      // Up to date is a claim about a check. Without a check time there is none to name.
      const claim = state.checkedAt === undefined ? "Latest version unknown." : "You are up to date.";
      return automatic === false ? `Automatic updates are off. ${claim}` : claim;
    }
    case "installing": return `Installing Cotal ${state.version} and restarting…`;
    case "available": return `Version ${state.version} is available.${state.reason ? "" : automatic === true ? " Download update, or close the window to update automatically." : `${automatic === false ? " Automatic updates are off." : ""} Choose Download update.`}`;
    case "downloading": return `Downloading Cotal ${state.version}${state.total ? ` (${Math.min(100, Math.floor((state.downloaded ?? 0) / state.total * 100))}%)` : ""}…`;
    case "download-failed": return state.reason ?? "The download was interrupted.";
    case "ready": return `Cotal ${state.version} is downloaded and verified.${state.reason ? "" : automatic === true ? " Restart to update, or close the window to update automatically." : " Choose Restart to update."}`;
    case "preparing": return "The newest release is still being prepared.";
    case "unsupported":
    case "unconfirmed":
    case "setup-incomplete":
    case "setup-unreadable": return linuxPhaseSummary(state);
    case "failed": {
      const retry = state.reasonCode === "status-timeout" ? "It will retry in about ten minutes." : "It will retry at the next check.";
      return `${appUpdateFailure(state.reason ?? "Unknown failure")} ${retry}`;
    }
  }
}

/** A publication gap retains the previous candidate without adding a new main-view notice. */
export function appUpdateNotice(state: AppUpdate, dismissed?: string, platform?: string): string | undefined {
  if (platform === "linux") {
    return state.phase === "available" && state.version && state.version !== dismissed ? state.version : undefined;
  }
  return state.version && state.version !== dismissed && ["available", "downloading", "download-failed", "ready", "preparing", "failed"].includes(state.phase) ? state.version : undefined;
}
