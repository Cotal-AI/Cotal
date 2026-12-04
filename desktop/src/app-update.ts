import { agentInventory } from "./agents";
import { launchReady, TEMPORARY_COPY } from "./model";

export type AppUpdatePhase = "unconfigured" | "idle" | "checking" | "current" | "available" | "downloading" | "download-failed" | "ready" | "preparing" | "failed" | "installing";
export interface AppUpdate {
  phase: AppUpdatePhase;
  version?: string;
  checkedAt?: number;
  downloaded?: number;
  total?: number;
  reason?: string;
  moveRequired?: boolean;
}

export interface AppUpdateReceipt {
  schema: 1;
  from: string;
  target: string;
  phase: "installing" | "installed" | "failed";
  reopen: boolean;
  reason?: string;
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
export function appliedUpdateSummary(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined): string | undefined {
  if (!receipt) return undefined;
  // The helper's own message names processes, which belong in Details, not on this row (rule 0).
  if (updateStillClosing(receipt)) return `Cotal ${receipt.target} wasn't installed because a Cotal command or program is still running from this installation.${rollbackConfirmed(receipt) ? " Nothing changed." : ""} Close it, then choose Try again.`;
  if (updateStoppedPartway(receipt)) return `Cotal ${receipt.target} stopped partway through installing, so its background service is off. Choose Install again to finish.`;
  if (receipt.phase === "failed") return `Desktop update failed: ${receipt.reason ?? "Installation did not complete"}. Run the installer or try again.`;
  if (appVersion !== receipt.target) return `Cotal ${receipt.target} has not been confirmed. Run the installer or check again.`;
  const generation = status?.generation as { waiting?: string; reason?: string } | undefined;
  if (generation?.waiting) return /^The new Cotal version is waiting for /.test(generation.waiting) ? generation.waiting : `Cotal ${receipt.target} is installed. Background service activation: ${generation.waiting}`;
  if (generation?.reason) return `Cotal ${receipt.target} is installed. Background service activation is unavailable: ${generation.reason}`;
  if (!status || status.state !== "ready" || status.version !== receipt.target) return `Cotal ${receipt.target} is installed. Waiting for the background service at this version.`;
  const inventory = agentInventory(status);
  if (!inventory.available || inventory.unreadable.length) return `Cotal ${receipt.target} is installed. Waiting for readable agent inventory.`;
  if (inventory.agents.some(agent => !Array.isArray(status.managers) || !status.managers.some(manager => manager?.space === agent.space && launchReady(manager)))) return `Cotal ${receipt.target} is installed. Waiting for its agent Managers to be ready.`;
  if (!Array.isArray(status.managers) || !status.managers.every(launchReady)) return `Cotal ${receipt.target} is installed. Waiting for agent applications to be ready.`;
  return `Updated to Cotal ${receipt.target}.`;
}

export type AutomaticUpdatePreference = boolean | "unreadable" | undefined;

/** Only native manifest results supply a candidate. Registry availability cannot authorize installation. */
export function appUpdateSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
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
function updatePhaseSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  switch (state.phase) {
    case "unconfigured": return state.reason ?? "This build cannot update itself. Use the installer to update Cotal.";
    case "idle": return "Updates have not been checked yet.";
    case "checking": return "Checking for desktop updates…";
    case "current": return automatic === false ? "Automatic updates are off. You are up to date." : "You are up to date.";
    case "installing": return `Installing Cotal ${state.version} and restarting…`;
    case "available": return `Version ${state.version} is available.${state.reason ? "" : automatic === true ? " Download update, or close the window to update automatically." : `${automatic === false ? " Automatic updates are off." : ""} Choose Download update.`}`;
    case "downloading": return `Downloading Cotal ${state.version}${state.total ? ` (${Math.min(100, Math.floor((state.downloaded ?? 0) / state.total * 100))}%)` : ""}…`;
    case "download-failed": return state.reason ?? "The download was interrupted.";
    case "ready": return `Cotal ${state.version} is downloaded and verified.${state.reason ? "" : automatic === true ? " Restart to update, or close the window to update automatically." : " Choose Restart to update."}`;
    case "preparing": return "The newest release is still being prepared.";
    case "failed": return `Desktop update failed: ${state.reason ?? "Unknown failure"}. It will retry at the next check.`;
  }
}

/** A publication gap retains the previous candidate without adding a new main-view notice. */
export function appUpdateNotice(state: AppUpdate, dismissed?: string): string | undefined {
  return state.version && state.version !== dismissed && ["available", "downloading", "download-failed", "ready", "preparing", "failed"].includes(state.phase) ? state.version : undefined;
}

export function renderAppUpdate(node: HTMLElement, state: AppUpdate, automatic: AutomaticUpdatePreference): void {
  const message = appUpdateSummary(state, automatic);
  if (node.textContent !== message) node.textContent = message;
  node.dataset.updateState = state.phase;
}
