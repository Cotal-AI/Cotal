import { progressCopy } from "./action-progress";
import { agentInventory } from "./agents";
import { launchReady, networkState, TEMPORARY_COPY, type ComputerAccount } from "./model";

export type AppUpdatePhase = "unconfigured" | "idle" | "checking" | "current" | "available" | "downloading" | "download-failed" | "ready" | "preparing" | "failed" | "installing";
export interface AppUpdate {
  phase: AppUpdatePhase;
  version?: string;
  checkedAt?: number;
  downloaded?: number;
  total?: number;
  reason?: string;
  reasonCode?: "status-timeout" | "agents-running";
  moveRequired?: boolean;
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

export function continuityLoss(receipt: AppUpdateReceipt | undefined): string | undefined {
  if (receipt?.phase !== "installed" || receipt.outcome !== "updated-with-loss" || receipt.continuity?.state !== "lost") return;
  const lost = receipt.continuity.lost ?? [];
  const agents = lost.filter(item => item.kind === "agent");
  const managers = lost.filter(item => item.kind === "manager");
  const prefix = `Cotal ${receipt.target} is installed, but `;
  if (managers.length === 1 && agents.every(item => item.space === managers[0]!.space && item.now === "absent")) {
    const manager = managers[0]!;
    const tail = agents.length === 1 ? `, and ${agents[0]!.name} stopped with it` : agents.length > 1 ? `, and ${agents.length} agents (${agents.map(item => item.name).join(", ")}) stopped with it` : "";
    return `${prefix}the agent host for ${manager.space} ${manager.now === "restarted" ? "was restarted" : "stopped"} while it was installing${tail}.`;
  }
  if (managers.length) return `${prefix}these stopped or were restarted while it was installing: ${lost.map(item => item.kind === "manager" ? `the agent host for ${item.space}` : item.name).join(", ")}.`;
  if (agents.length === 1) return `${prefix}${agents[0]!.name} ${agents[0]!.now === "restarted" ? "was restarted" : "stopped"} while it was installing.`;
  if (agents.length > 1) {
    const states = new Set(agents.map(item => item.now));
    return `${prefix}${agents.length} agents (${agents.map(item => item.name).join(", ")}) ${states.size > 1 ? "stopped or were restarted" : states.has("restarted") ? "were restarted" : "stopped"} while it was installing.`;
  }
}

/** What Repair is told while an installed update may still be handing the service over, or nothing. */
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
  if (/^Setup code 21:/.test(reason)) return !/Recovery was not confirmed/.test(reason);
  return /background service is running again|was not running before the update/.test(reason);
}

/** Setup stopped partway through replacing files. Its executable is written last, so this app is still
 *  the previous version and its updater offers the same signed update again: running it is the fix. */
export function updateStoppedPartway(receipt: AppUpdateReceipt | undefined): boolean {
  return receipt?.phase === "failed" && /^Setup code 25:/.test(receipt.reason ?? "");
}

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
    description: working ? progress : `Cotal ${receipt!.target} stopped partway through installing, so its background service is off. Install again finishes the update.`,
    action: "reinstall", label: "Install again", busy: working,
  };
}

/** Installed app bytes alone do not prove that the service has activated the target. */
export function appliedUpdateSummary(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined, automatic?: AutomaticUpdatePreference, statusRead = true): string | undefined {
  if (!receipt) return undefined;
  // The helper's own message names processes, which belong in Details, not on this row (rule 0).
  if (updateStillClosing(receipt)) return `Cotal ${receipt.target} wasn't installed because a Cotal command or program is still running from this installation.${rollbackConfirmed(receipt) ? " Nothing changed." : ""} Close it, then choose Try again.`;
  if (updateStoppedPartway(receipt)) return `Cotal ${receipt.target} stopped partway through installing, so its background service is off. Choose Install again to finish.`;
  if (receipt.phase === "failed" && (receipt.code === 20 || receipt.code === undefined && /^Setup code 20:/.test(receipt.reason ?? ""))) {
    if (receipt.outcome === "agents-unreadable") return "This update is waiting because Cotal couldn't check which agents are running. Nothing is stopped.";
    const names = receipt.blocking?.filter(item => item.kind === "agent").map(item => item.name) ?? [];
    const cause = names.length === 1 ? `${names[0]} was` : names.length > 1 ? `${names.length} agents (${names.join(", ")}) were` : "an agent was";
    return `Cotal ${receipt.target} wasn't installed because ${cause} using files it replaces. Nothing changed. ${automatic === true ? "Cotal installs it by itself once no agent is running and this window is closed." : "Try again once no agent is running."}`;
  }
  if (receipt.phase === "failed") return `Cotal ${receipt.target} couldn't finish installing.`;
  if (receipt.phase === "installing") return `Installing Cotal ${receipt.target}…`;
  if (appVersion !== receipt.target) return `Cotal ${receipt.target} has not been confirmed. Download the installer to finish updating.`;
  const loss = continuityLoss(receipt);
  if (loss) return loss;
  // The updater's own record shows the one sentence Home shows, never the ordinary restarting line beside Repair needed.
  const notConfirmed = restartWaitProgress(receipt, status, undefined, statusRead);
  if (notConfirmed?.failed && serviceNotConfirmed(receipt)) return notConfirmed.text;
  return appliedUpdateProgress(receipt, status)?.text ?? `Updated to Cotal ${receipt.target}.`;
}

export function connectorRepairProgress(status: Record<string, unknown> | undefined): { text: string; startedAt: number } | undefined {
  const managers = Array.isArray(status?.managers) ? status.managers : [];
  if (managers.some(manager => manager?.state === "refused" && manager.hostingIntent !== false)) return;
  const manager = managers.find(item => item?.hostingIntent !== false && item?.startupPhase?.kind === "connector-repair" && typeof item.space === "string" && Number.isFinite(Date.parse(item.startupPhase.startedAt)));
  if (manager) return { text: `Updating agent app connectors for ${manager.space}`, startedAt: Date.parse(manager.startupPhase.startedAt) };
}

const RESTARTING = "Restarting the background service…";
const RESTARTING_KEPT = "Restarting the background service… Your agents keep running.";
const RESTARTING_SLOWLY = "Restarting the background service is taking longer than usual.";
const RESTARTING_KEPT_SLOWLY = "Restarting the background service is taking longer than usual. Your agents keep running.";

/** Whether a space whose agents were read has one running. Other spaces may be unreadable; the idle restart reads its own count. */
function knownRunningAgents(status: Record<string, unknown>): boolean {
  try { return agentInventory(status).agents.some(agent => agent.state === "running"); } catch { return false; }
}

export function appliedUpdateProgress(receipt: AppUpdateReceipt | undefined, status: Record<string, unknown> | undefined): { text: string; failed?: true; agentsKeepRunning?: true } | undefined {
  if (receipt?.phase !== "installed") return;
  if (continuityLoss(receipt)) return;
  const generation = status?.generation as { waiting?: string; reason?: string } | undefined;
  if (generation?.reason || generation?.waiting?.startsWith("activation failed:")) return { text: "Couldn't restart the background service.", failed: true };
  // A restart held back by running agents or a workflow is the plain restart step; the agents keep running, and the window says so.
  if (generation?.waiting && /workflow run|running agents|seat\(s\)/.test(generation.waiting)) return { text: RESTARTING, agentsKeepRunning: true };
  // A service that has not moved to the update while agents run keeps them running; a running agent read from any space shows it.
  if ((generation?.waiting || status?.version !== receipt.target) && status && knownRunningAgents(status)) return { text: RESTARTING, agentsKeepRunning: true };
  if (generation?.waiting || status?.state !== "ready" || status.version !== receipt.target) return { text: receipt.continuity?.state === "pending" ? RESTARTING_KEPT : RESTARTING };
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
  const ready = (space: string) => unreachable(space) || managers.some(manager => manager.space === space && launchReady(manager));
  const next = names.find(space => !ready(space));
  if (next) {
    const steps = names.filter(space => !unreachable(space));
    const position = steps.length > 1 ? ` (${steps.filter(ready).length + 1} of ${steps.length})` : "";
    return { text: `Starting ${next}${position}…` };
  }
  const inventory = agentInventory(status);
  const inUse = (space: string) => names.length === 0 || names.includes(space);
  const outageExplains = (space: string) => unreachable(space) && inventory.starting.includes(space);
  if (!inventory.available || inventory.unreadable.some(space => inUse(space) && !outageExplains(space)) || inventory.agents.some(agent => inUse(agent.space) && !ready(agent.space)) || !Array.isArray(status.managers) || (names.length === 0 && !managers.every(launchReady))) return { text: "Checking agent apps…" };
}

/** What the window says while an installed update waits for its background service. `waitedMs` is how long status requests
 *  have failed as the service not running, or undefined when none has. The wait alone never makes the restart failed:
 *  only a fact from the updater does (a recorded activation failure, a generation reason). After 30 s the ordinary
 *  restarting line says it is taking longer; a more specific line from the daemon is kept as it is. */
export function restartWaitProgress(receipt: AppUpdateReceipt | undefined, status: Record<string, unknown> | undefined, waitedMs: number | undefined, statusRead = true): { text: string; failed?: true; agentsKeepRunning?: true } | undefined {
  if (receipt && serviceNotConfirmed(receipt) && status?.version !== receipt.target) {
    // No verdict from the record until one status read has completed, answered or ended by its own limit: the service may already be
    // answering on the target, and Repair needed must not be painted for a moment first.
    if (!statusRead) return { text: RESTARTING };
    return { text: `Cotal ${receipt.target} is installed, but its background service has not answered. Repair starts it.`, failed: true };
  }
  // Before the service has answered once there is nothing to say it is restarting: it is being checked.
  if (receipt?.phase === "installed" && !statusRead && status === undefined && !continuityLoss(receipt)) return { text: progressCopy.readService };
  const progress = appliedUpdateProgress(receipt, status);
  if (progress && !progress.failed && waitedMs !== undefined && waitedMs >= 30_000) {
    if (progress.text === RESTARTING) return { ...progress, text: RESTARTING_SLOWLY };
    // The agents sentence stays only where the ordinary line already says it, from the same fact.
    if (progress.text === RESTARTING_KEPT) return { text: RESTARTING_KEPT_SLOWLY };
  }
  return progress;
}

export type AutomaticUpdatePreference = boolean | "unreadable" | undefined;

/** Only native manifest results supply a candidate. Registry availability cannot authorize installation. */
export function appUpdateSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  const summary = appUpdateResult(state, automatic);
  return automatic === "unreadable" && !["checking", "downloading", "download-failed", "installing", "unconfigured"].includes(state.phase)
    ? `${summary} Could not read the automatic update preference.`
    : summary;
}

export function homeAppUpdateSummary(state: AppUpdate, automatic: AutomaticUpdatePreference, action: string): string | undefined {
  if (state.moveRequired || (state.phase !== "available" && state.phase !== "ready")) return;
  const expectedAction = state.phase === "available" ? "Download update" : "Restart to update";
  if (action !== expectedAction) return;
  const otherAction = state.phase === "available" ? /\bRestart to update\b/i : /\bDownload update\b/i;
  const reason = state.reason ?? "";
  // Native reasons can direct the person to actions outside the banner.
  if (otherAction.test(reason) || /\b(?:Settings|installer|Repair|Try again|Install again|Retry download|Check now|Check again|Move to Applications|Open Cotal from Applications|stop them|stop the seats|stop the agents)\b/i.test(reason)) return;
  return appUpdateSummary(state, automatic);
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
    case "failed": {
      const retry = state.reasonCode === "status-timeout" ? "It will retry in about ten minutes." : "It will retry at the next check.";
      return `${appUpdateFailure(state.reason ?? "Unknown failure")} ${retry}`;
    }
  }
}

/** A publication gap retains the previous candidate without adding a new main-view notice. */
export function appUpdateNotice(state: AppUpdate, dismissed?: string): string | undefined {
  return state.version && state.version !== dismissed && ["available", "downloading", "download-failed", "ready", "preparing", "failed"].includes(state.phase) ? state.version : undefined;
}

export function renderAppUpdate(node: HTMLElement, state: AppUpdate, automatic: AutomaticUpdatePreference, retrying = false): void {
  const message = retrying ? "Trying the update again…" : appUpdateSummary(state, automatic);
  if (node.textContent !== message) node.textContent = message;
  node.dataset.updateState = retrying ? "retrying" : state.phase;
}
