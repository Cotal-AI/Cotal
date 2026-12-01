import { agentInventory } from "./agents";
import { launchReady, TEMPORARY_COPY } from "./model";

export type AppUpdatePhase = "unconfigured" | "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "preparing" | "failed" | "installing";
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

type Generation = { installed?: unknown; running?: unknown; waiting?: unknown; heldByAgents?: unknown; reason?: string };

/** The service verified the installed release and holds it only for running agents. Only that structured field,
 *  sent from the first service release that has it, proves a restart loads it. Prose and versions alone never do. */
export function releaseHeld(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined): boolean {
  const generation = status?.generation as Generation | undefined;
  return receipt?.phase === "installed" && appVersion === receipt.target && generation?.heldByAgents === true
    && generation.installed === receipt.target && typeof generation.running === "string" && generation.running === status!.version && generation.running !== receipt.target;
}

/** Installed app bytes alone do not prove that the service has activated the target. */
export function appliedUpdateSummary(receipt: AppUpdateReceipt | undefined, appVersion: string | undefined, status: Record<string, unknown> | undefined, spaceName: (space: string) => string | undefined = () => undefined): string | undefined {
  if (!receipt) return undefined;
  if (receipt.phase === "failed") return `Desktop update failed: ${receipt.reason ?? "Installation did not complete"}. Run the installer or try again.`;
  if (appVersion !== receipt.target) return `Cotal ${receipt.target} has not been confirmed. Run the installer or check again.`;
  const generation = status?.generation as Generation | undefined;
  if (releaseHeld(receipt, appVersion, status)) return `Cotal ${receipt.target} is installed. It takes effect when the background service restarts.${waitedFor(status!, spaceName)}`;
  if (typeof generation?.waiting === "string" && /^The new Cotal version is waiting for /.test(generation.waiting)) return generation.waiting;
  if (typeof generation?.running === "string" && /^\d+\.\d+\.\d+$/.test(generation.running) && generation.running !== receipt.target) return `Cotal ${receipt.target} is installed. The background service is still running Cotal ${generation.running}.`;
  if (generation?.reason) return `Cotal ${receipt.target} is installed. Background service activation is unavailable: ${generation.reason}`;
  if (!status || status.state !== "ready" || status.version !== receipt.target) return `Cotal ${receipt.target} is installed. Waiting for the background service at this version.`;
  const inventory = agentInventory(status);
  if (!inventory.available || inventory.unreadable.length) return `Cotal ${receipt.target} is installed. Waiting for readable agent inventory.`;
  if (inventory.agents.some(agent => !Array.isArray(status.managers) || !status.managers.some(manager => manager?.space === agent.space && launchReady(manager)))) return `Cotal ${receipt.target} is installed. Waiting for its agent Managers to be ready.`;
  if (!Array.isArray(status.managers) || !status.managers.every(launchReady)) return `Cotal ${receipt.target} is installed. Waiting for agent applications to be ready.`;
  return `Updated to Cotal ${receipt.target}.`;
}

/** The agents the service waits for: every agent row is one seat, a finished one included until it is reaped.
 *  Spaces are named only from the app's own labels; a space without one is "another space", never its id. */
function waitedFor(status: Record<string, unknown>, spaceName: (space: string) => string | undefined): string {
  const { agents, available, unreadable } = agentInventory(status);
  if (!available) return "";
  const running = agents.filter(agent => agent.state === "running").length, finished = agents.length - running;
  const list = (items: string[]) => new Intl.ListFormat("en", { type: "conjunction" }).format(items);
  const places = (spaces: string[]) => {
    const named = [...new Set(spaces.map(spaceName).filter((name): name is string => Boolean(name)))].sort((a, b) => a.localeCompare(b));
    const others = new Set(spaces.filter(space => !spaceName(space))).size;
    return list([...named, ...(others ? [others === 1 && named.length ? "another space" : others === 1 ? "one space" : `${others} other spaces`] : [])]);
  };
  const counts = [running && `${running} ${running === 1 ? "agent is" : "agents are"} running`, finished && `${finished} ${finished === 1 ? "agent has" : "agents have"} finished`].filter(Boolean) as string[];
  const held = agents.length ? ` ${list(counts)} in ${places(agents.map(agent => agent.space))}.` : "";
  return held + (unreadable.length ? ` The agents in ${places(unreadable)} could not be read.` : "");
}

export type AutomaticUpdatePreference = boolean | "unreadable" | undefined;

/** Only native manifest results supply a candidate. Registry availability cannot authorize installation. */
export function appUpdateSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  const summary = appUpdateResult(state, automatic);
  return automatic === "unreadable" && !["checking", "downloading", "installing", "unconfigured"].includes(state.phase)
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
  return state.reason && state.phase !== "failed" && state.phase !== "unconfigured" ? `${message} ${state.reason}` : message;
}
function updatePhaseSummary(state: AppUpdate, automatic: AutomaticUpdatePreference): string {
  switch (state.phase) {
    case "unconfigured": return state.reason ?? "This build cannot update itself. Use the installer to update Cotal.";
    case "idle": return "Updates have not been checked yet.";
    case "checking": return "Checking for desktop updates…";
    case "current": return automatic === false ? "Automatic updates are off. You are up to date." : "You are up to date.";
    case "installing": return `Installing Cotal ${state.version} and restarting…`;
    case "available": return `Version ${state.version} is available.${state.reason ? "" : automatic === true ? " Restart to update, or close the window to update automatically." : `${automatic === false ? " Automatic updates are off." : ""} Choose Restart to update.`}`;
    case "downloading": return `Downloading Cotal ${state.version}${state.total ? ` (${Math.min(100, Math.floor((state.downloaded ?? 0) / state.total * 100))}%)` : ""}…`;
    case "ready": return `Cotal ${state.version} is downloaded and verified.${state.reason ? "" : automatic === true ? " Restart to update, or close the window to update automatically." : " Choose Restart to update."}`;
    case "preparing": return "The newest release is still being prepared.";
    case "failed": return `Desktop update failed: ${state.reason ?? "Unknown failure"}. It will retry at the next check.`;
  }
}

/** A publication gap retains the previous candidate without adding a new main-view notice. */
export function appUpdateNotice(state: AppUpdate, dismissed?: string): string | undefined {
  return state.version && state.version !== dismissed && ["available", "downloading", "ready", "preparing", "failed"].includes(state.phase) ? state.version : undefined;
}

export function renderAppUpdate(node: HTMLElement, state: AppUpdate, automatic: AutomaticUpdatePreference): void {
  const message = appUpdateSummary(state, automatic);
  if (node.textContent !== message) node.textContent = message;
  node.dataset.updateState = state.phase;
}
