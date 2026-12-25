/** What the window says about the app's own updates, and the one thing the person can do next. No window needed. */
import { activationSummary, appliedUpdateSummary, appUpdateNotice, appUpdateSummary, connectorRepairProgress, continuityLoss, linuxNeedsCheckAgain, linuxResolveAction, linuxScheduleDescription, restartWaitProgress, serviceNotConfirmed, stoppedPartwayRecovery, updateStillClosing, updateStoppedPartway, type AppUpdate, type AppUpdateReceipt } from "./app-update";
import type { Failure } from "./failures";
import type { Facts } from "./state/context";
import type { ServiceState } from "./state/service";
import type { UpdatesState } from "./state/updates";
import { lastChecked, newerVersion, releaseUpdateRow } from "./updates";

export type UpdateStep = "update" | "reinstall" | "resolve" | "installer" | "move" | "open" | "restart-service" | "check";
export interface UpdateButton { readonly step: UpdateStep; readonly label: string }

export interface UpdateView {
  readonly summary: string;
  /** The updater's phase, for a row that colours itself and for the native checks. */
  readonly state?: string;
  readonly action?: UpdateButton;
  /** The label of the check, where checking again helps. */
  readonly check?: string;
  readonly lastCheck?: string;
  /** The installer's own words. */
  readonly detail?: string;
  readonly policy: { readonly label: string; readonly description: string; readonly on: boolean; readonly known: boolean; /** The choice was lost and can be made again. */ readonly lost: boolean };
  /** What Home says once about a new version. */
  readonly offer?: { readonly version: string; readonly text: string; readonly action?: UpdateButton };
  /** How the last update ended, for Home. */
  readonly ended?: { readonly text: string; readonly problem: boolean; readonly action?: UpdateButton };
  /** An update that is being put in place now. */
  readonly progress?: { readonly text: string; readonly failed?: true };
  /** Setup stopped partway: the card that finishes it. */
  readonly finish?: { readonly title: string; readonly text: string; readonly action: UpdateButton; readonly busy: boolean };
}

export interface UpdateInput {
  readonly updates: UpdatesState;
  readonly facts: Facts;
  readonly service: ServiceState;
  /** An update step runs now. */
  readonly busy: boolean;
  /** Why the last move to Applications failed. */
  readonly moveFailure?: Failure;
}

const occupied = (receipt: AppUpdateReceipt | undefined): boolean => receipt?.phase === "failed" && (receipt.code === 20 || /^Setup code 20:/.test(receipt.reason ?? ""));

/** The line an update shows while it is put in place, from the installer to the last space that comes back. */
export function updateProgress({ updates, facts, service }: Pick<UpdateInput, "updates" | "facts" | "service">): UpdateView["progress"] {
  const { app, receipt, finished, slow, result, auto } = updates;
  if (continuityLoss(receipt)) return undefined;
  const status = service.phase === "ready" ? service.status : undefined;
  const refused = Array.isArray(status?.managers) ? status.managers.find(manager => manager?.hostingIntent !== false && manager?.state === "refused" && manager.startupFailure === "connector-generation-mismatch") : undefined;
  if (refused) return { text: `Couldn't update agent app connectors for ${refused.space}.`, failed: true };
  const connectors = connectorRepairProgress(status);
  if (connectors) return { text: `${connectors.text}…` };
  if (app?.phase === "installing") return { text: appUpdateSummary(app, auto, facts.platform) };
  if (result === "held" || service.phase === "setup-running" || receipt?.phase === "installing") return { text: "Installing Cotal…" };
  if (receipt?.phase !== "installed" || finished || receipt.target !== facts.version || ["stopped", "problem", "setup-interrupted"].includes(service.phase)) return undefined;
  return restartWaitProgress(receipt, status, slow ? 30_000 : undefined, service.phase !== "checking");
}

function moveButton(failure: Failure | undefined): UpdateButton | undefined {
  if (!failure) return { step: "move", label: "Move to Applications" };
  return failure.next === "move" || failure.next === "open" || failure.next === "installer" ? { step: failure.next, label: failure.label } : undefined;
}

function installButton(app: AppUpdate, receipt: AppUpdateReceipt | undefined, linux: boolean): UpdateButton | undefined {
  if (!app.version) return undefined;
  if (linux) return app.phase === "available" ? { step: "update", label: "Update" } : undefined;
  if (!["available", "ready", "failed", "download-failed"].includes(app.phase)) return undefined;
  const label = app.phase === "download-failed" ? "Retry download" : updateStillClosing(receipt) || app.phase === "failed" ? "Try again"
    : updateStoppedPartway(receipt) ? "Install again" : app.phase === "ready" ? "Restart to update" : "Download update";
  return { step: "update", label };
}

function policyView({ updates, facts }: UpdateInput, managed: boolean): UpdateView["policy"] {
  const { auto, policy, schedule, notify } = updates;
  if (!managed) return { label: "Notify me about updates", description: "Cotal tells you here when a new version is out. This build updates through the installer.", on: notify !== false, known: notify !== undefined, lost: false };
  const label = "Install updates automatically";
  if (facts.platform === "linux") return { label, description: linuxScheduleDescription(schedule), on: policy === "on", known: policy === "on" || policy === "off", lost: false };
  if (auto === "unknown") return { label, description: "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself.", on: false, known: false, lost: true };
  return { label, description: "Cotal installs new versions while this window is closed. It never stops your agents for that.", on: auto === true, known: typeof auto === "boolean", lost: false };
}

export function updateView(input: UpdateInput): UpdateView {
  const { updates, facts, service, busy } = input;
  const { app, receipt, stopped, release, checking, auto, finished, dismissed } = updates;
  const linux = facts.platform === "linux", managed = app !== undefined && app.phase !== "unconfigured";
  const status = service.phase === "ready" ? service.status : undefined;
  const policy = policyView(input, managed), progress = updateProgress(input);
  const checkedAt = managed ? app.checkedAt : release?.checkedAt;
  const lastCheck = updates.opened ?? (!managed && release?.failure || lastChecked(checkedAt === undefined ? undefined : new Date(checkedAt).toISOString()));

  // The update stopped partway and took the service with it. Installing it again is the one thing that helps.
  const recovery = service.phase === "setup-interrupted" ? stoppedPartwayRecovery(stopped, app, busy) : undefined;
  if (recovery) {
    const action: UpdateButton = { step: recovery.action, label: recovery.label };
    return { policy, summary: recovery.description, action, detail: stopped?.reason, finish: { title: recovery.title, text: recovery.description, action, busy: recovery.busy } };
  }

  const said = receipt && (finished ? `Updated to Cotal ${receipt.target}.` : appliedUpdateSummary(receipt, facts.version, status, auto, service.phase !== "checking", facts.platform));
  const wrong = receipt?.phase === "failed" || receipt?.phase === "installed" && (!linux && receipt.target !== facts.version || !!continuityLoss(receipt));
  const again = Boolean(app?.version) && ["available", "ready", "failed"].includes(app!.phase);
  const activation = status?.generation == null ? undefined : activationSummary(status, receipt);
  const ended: UpdateView["ended"] = progress ? undefined : activation ? { text: activation, problem: false }
    : said ? { text: said, problem: wrong, ...(wrong && !continuityLoss(receipt) ? { action: again ? { step: "update", label: "Try again" } as const : { step: "installer", label: "Download installer" } as const } : {}) } : undefined;

  if (!managed) {
    const row = release && releaseUpdateRow(release, facts.version ?? "", release.version);
    const newer = newerVersion(release?.version, facts.version ?? "") ? release!.version! : undefined;
    const action: UpdateButton | undefined = newer ? { step: "installer", label: "Download installer" } : undefined;
    return {
      policy, ended, progress, lastCheck, action, check: "Check now",
      summary: checking ? "Checking for updates…" : row?.summary ?? app?.reason ?? (facts.version ? `Version ${facts.version}` : ""),
      ...(checking ? { state: "checking" } : {}),
      ...(newer && newer !== dismissed && updates.notify !== false ? { offer: { version: newer, text: `Cotal ${newer} is available.`, action } } : {}),
    };
  }

  // The new service was started and never answered. Checking the release feed again is not what helps.
  const silent = serviceNotConfirmed(receipt) && !finished && progress?.failed === true;
  if (silent) return { policy, progress, summary: progress!.text, state: "service-not-confirmed", action: { step: "restart-service", label: "Restart background service" } };

  const stuck = facts.platform === "darwin" && app.moveRequired === true;
  const resolve = linux ? linuxResolveAction(app) : undefined;
  const action = stuck ? moveButton(input.moveFailure) : resolve ? { step: "resolve", label: resolve.label } as const : installButton(app, receipt, linux);
  // What happened to the last attempt says more than that the version is still there.
  const refusal = !linux && !progress && (updateStillClosing(receipt) || updateStoppedPartway(receipt) && app.phase !== "failed" || occupied(receipt)) && action ? said : undefined;
  const putting = progress && !progress.failed && receipt?.phase === "installed" && app.phase !== "installing" && app.phase !== "downloading" ? progress.text : undefined;
  const summary = updates.unconfirmed ?? (checking ? "Checking for updates…" : putting ?? refusal ?? appUpdateSummary(app, auto, facts.platform));
  const version = appUpdateNotice(app, dismissed, facts.platform);
  return {
    policy, ended, progress, lastCheck, summary, action,
    ...(checking ? { state: "checking" } : putting ? {} : { state: app.phase }),
    ...(app.phase === "download-failed" && action ? {} : { check: linux ? linuxNeedsCheckAgain(app, updates.policy, updates.unconfirmed !== undefined) ? "Check again" : "Check now" : auto === "unreadable" ? "Check again" : "Check now" }),
    ...(facts.platform === "win32" && !finished && receipt?.reason ? { detail: receipt.reason } : {}),
    ...(version && !progress && !updateStillClosing(receipt) ? { offer: { version, text: offerText(app, version, input.moveFailure), ...(action ? { action } : {}) } } : {}),
  };
}

function offerText(app: AppUpdate, version: string, moveFailure: Failure | undefined): string {
  if (app.phase === "preparing") return "The newest release is still being prepared.";
  if (app.phase === "download-failed") return app.reason ?? "The download was interrupted.";
  if (app.phase === "downloading") return `Cotal ${version} is downloading.`;
  if (app.moveRequired) return `Cotal ${version} is available. ${moveFailure ? moveFailure.text : "Move Cotal to Applications to update it."}`;
  return app.phase === "ready" ? `Cotal ${version} is ready. Restart Cotal to finish.` : `Cotal ${version} is available.`;
}
