/** What the window says about the app's own updates, and the one thing the person can do next. No window needed. */
import { activationSummary, appliedUpdateSummary, appUpdateFailure, appUpdateNotice, appUpdateSummary, connectorRepairProgress, continuityLoss, linuxNeedsCheckAgain, linuxResolveAction, linuxScheduleDescription, restartWaitProgress, serviceNotConfirmed, stoppedPartwayRecovery, updateNeedsDownload, updateStillClosing, updateStoppedPartway, updateWentBack, type AppUpdate, type AppUpdateReceipt } from "./app-update";
import type { Failure } from "./failures";
import type { Facts } from "./state/context";
import { anotherVersion, unsureOf, type ServiceState } from "./state/service";
import type { UpdatesState } from "./state/updates";
import { lastChecked, newerVersion, newestKnown, releaseUpdateRow, serviceInstall, serviceUpdates, serviceUpdateSummary, type UpdateStatus } from "./updates";

export type UpdateStep = "update" | "reinstall" | "resolve" | "installer" | "release" | "move" | "open" | "restart-service" | "start-service" | "take-over" | "connectors" | "finish-setup" | "result" | "check";
export interface UpdateButton { readonly step: UpdateStep; readonly label: string; readonly intent?: "download" | "restart" }

export interface UpdateView {
  readonly summary: string;
  /** The updater's phase, for a row that colours itself and for the native checks. */
  readonly state?: string;
  readonly action?: UpdateButton;
  /** A second way on, where the first one failed before. */
  readonly fallback?: UpdateButton;
  /** The label of the check, where checking again helps. */
  readonly check?: string;
  readonly lastCheck?: string;
  /** How the last install failed, beside what `summary` says about the version that is offered now. */
  readonly before?: string;
  /** The installer's own words. */
  readonly detail?: string;
  readonly policy: { readonly label: string; readonly description: string; readonly on: boolean; readonly known: boolean; /** The choice was lost and can be made again. */ readonly lost: boolean };
  /** What Home says once about a new version. */
  readonly offer?: { readonly version: string; readonly text: string; readonly action?: UpdateButton; readonly fallback?: UpdateButton };
  /** How the last update ended, for Home. */
  readonly ended?: { readonly text: string; readonly problem: boolean; /** It isn't over yet. */ readonly waits?: true; readonly action?: UpdateButton };
  /** An update that is being put in place now, or one that can't go on without `action`. */
  readonly progress?: { readonly text: string; readonly failed?: true; readonly action?: UpdateButton };
  /** Setup stopped partway: the card that finishes it. */
  readonly finish?: { readonly title: string; readonly text: string; readonly action: UpdateButton; readonly busy: boolean };
  /** The background service runs another version than this app. */
  readonly older?: { readonly text: string; readonly action?: UpdateButton };
}

export interface UpdateInput {
  readonly updates: UpdatesState;
  readonly facts: Facts;
  readonly service: ServiceState;
  /** An update step runs now. */
  readonly busy: boolean;
  /** Why the last move to Applications that was started from an update row failed. */
  readonly moveFailure?: Failure;
}

const RESTART: UpdateButton = { step: "restart-service", label: "Restart background service" }, START: UpdateButton = { step: "start-service", label: "Start background service" };
const INSTALLER: UpdateButton = { step: "installer", label: "Download installer" }, AGAIN: UpdateButton = { step: "result", label: "Check again" };

const occupied = (receipt: AppUpdateReceipt | undefined): boolean => receipt?.phase === "failed" && (receipt.code === 20 || /^Setup code 20:/.test(receipt.reason ?? ""));
/** Nothing restarts the service by itself here: it was stopped on purpose, or it needs something else first. */
const RESTS: readonly ServiceState["phase"][] = ["stopped", "problem", "setup-interrupted", "setup-running"];
const answering = (service: ServiceState): ServiceState["status"] => service.phase === "ready" ? service.status : undefined;

/** Setup took back the very version that is offered. Trying it once more is one press, and a newer version is an offer like any other. */
const tookBack = (receipt: AppUpdateReceipt | undefined, app: AppUpdate | undefined): boolean => updateWentBack(receipt) && receipt!.target === app?.version;

/** The updater recorded that the service it started never answered, and the new version has not answered since. */
const unconfirmed = ({ updates: { receipt, finished }, service }: Pick<UpdateInput, "updates" | "service">): boolean =>
  serviceNotConfirmed(receipt) && !finished && answering(service)?.version !== receipt!.target;

/** The line an update shows while it is put in place, from the installer to the last space that comes back. A service that answers and only
 *  changes over by itself leaves the rest of the page as it is, so that is not said here. */
export function updateProgress({ updates, facts, service }: Pick<UpdateInput, "updates" | "facts" | "service">): UpdateView["progress"] {
  const { app, receipt, finished, noService, slow, result, auto } = updates;
  if (continuityLoss(receipt)) return undefined;
  const status = answering(service);
  const refused = Array.isArray(status?.managers) ? status.managers.find(manager => manager?.hostingIntent !== false && manager?.state === "refused" && manager.startupFailure === "connector-generation-mismatch") : undefined;
  if (refused) return { text: `Couldn't update the connections to your agent apps for ${refused.space}.`, failed: true, action: { step: "connectors", label: "Set up agent apps again" } };
  const connectors = connectorRepairProgress(status);
  if (connectors) return { text: `${connectors.text}…` };
  if (app?.phase === "installing") return { text: appUpdateSummary(app, auto, facts.platform) };
  // Once Cotal gave up waiting for the result, nothing says any more that a setup still runs.
  if (result === "held" || result === undefined && service.phase === "setup-running" || receipt?.phase === "installing") return { text: "Installing Cotal…" };
  if (receipt?.phase !== "installed" || finished || noService || receipt.target !== facts.version || RESTS.includes(service.phase)) return undefined;
  if (status && activationSummary(status, receipt)) return undefined;
  const waiting = restartWaitProgress(receipt, status, slow ? 30_000 : undefined, service.phase !== "checking");
  return waiting?.failed ? { ...waiting, action: RESTART } : waiting;
}

/** What puts a move that failed right, on the update row that asked for it. Where moving isn't needed, only a new check says what is. */
function moveButton(failure: Failure | undefined): UpdateButton | undefined {
  if (!failure) return { step: "move", label: "Move to Applications" };
  return failure.next === "move" || failure.next === "open" || failure.next === "installer" || failure.next === "check" ? { step: failure.next, label: failure.label } : undefined;
}

function installButton(app: AppUpdate, receipt: AppUpdateReceipt | undefined, linux: boolean, version: string | undefined): UpdateButton | undefined {
  if (!app.version) return undefined;
  if (linux) return app.phase === "available" && app.installPause !== "paused" && app.installPause !== "running" ? { step: "update", label: "Update" } : undefined;
  // The release isn't ready for the updater yet. The version found before still has its installer.
  if (app.phase === "preparing") return newerVersion(app.version, version ?? "") ? INSTALLER : undefined;
  if (!["available", "ready", "failed", "download-failed"].includes(app.phase)) return undefined;
  const label = app.phase === "download-failed" ? "Retry download" : updateStillClosing(receipt) || tookBack(receipt, app) || app.phase === "failed" ? "Try again"
    : updateStoppedPartway(receipt) ? "Install again" : app.phase === "ready" ? "Restart to update" : "Download update";
  return { step: "update", label, intent: updateIntent(app, receipt) };
}

/** Which of its two actions the update button does now. */
const updateIntent = (app: AppUpdate, receipt: AppUpdateReceipt | undefined): UpdateButton["intent"] => updateNeedsDownload(app, receipt) ? "download" : "restart";

function policyView({ updates, facts }: UpdateInput, managed: boolean, known: UpdateStatus | undefined): UpdateView["policy"] {
  const { auto, policy, schedule } = updates, label = "Install updates automatically";
  if (!managed) {
    if (facts.platform === "linux" && known?.channel === "npm") return { label, description: "The background service updates itself. The app updates through the installer.", on: known.automatic === true, known: typeof known.automatic === "boolean", lost: false };
    const notify = notifies(updates, facts, known);
    return { label: "Notify me about updates", description: "Cotal tells you here when a new version is out. This build updates through the installer.", on: notify === true, known: notify !== undefined, lost: false };
  }
  if (facts.platform === "linux") return { label, description: linuxScheduleDescription(schedule), on: policy === "on", known: policy === "on" || policy === "off", lost: false };
  if (auto === "unknown") return { label, description: "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself.", on: false, known: false, lost: true };
  return { label, description: "Cotal installs new versions while this window is closed. It never stops your agents for that.", on: auto === true, known: typeof auto === "boolean", lost: false };
}

/** Whether the person wants to hear of new versions, or nothing while nobody could say. On Linux without a package the service keeps it. */
const notifies = (updates: UpdatesState, facts: Facts, known: UpdateStatus | undefined): boolean | undefined => facts.platform === "linux" ? known?.notify : updates.notify ?? known?.notify;

/** Linux: the service went over to a newer version than this window's. The window compares the service with itself, so it reads that as not confirmed. */
const overtook = (status: ServiceState["status"], facts: Facts): boolean => facts.platform === "linux"
  && (status?.generation as { state?: unknown } | undefined)?.state === "not-confirmed" && newerVersion(String(status!.version), facts.version ?? "");

function olderView({ updates: { app }, service, facts, busy }: UpdateInput): UpdateView["older"] {
  const status = answering(service), { pickup, portrait } = service;
  if (!status || !anotherVersion(status, facts)) return undefined;
  // Once the updater has that version in place, the update row says what to do.
  if (status.generation != null && (!overtook(status, facts) || app?.phase === "ready" && app.version === status.version)) return undefined;
  if (newerVersion(String(status.version), facts.version ?? "")) return { text: `The background service runs Cotal ${status.version}, which is newer than this app.`, ...(busy ? {} : { action: { step: "check", label: "Check for updates" } }) };
  const runs = `The background service still runs Cotal ${status.version}.`;
  if (pickup?.reason === "another-installation" || portrait?.identityKnown === true && portrait.availability !== "absent" && !portrait.own) return { text: `${runs} Another copy of Cotal set it up, so this app can't update it.`, action: { step: "take-over", label: "Use this app" } };
  if (pickup?.reason === "generation-pending") return { text: `${runs} It is changing over now.` };
  if (pickup?.reason === "unconfirmed") return { text: `${runs} Cotal couldn't confirm that it changed over.`, action: RESTART };
  return { text: `${runs} It changes over once no agent is running here.${facts.platform === "linux" ? "" : " Until then you can't change your spaces here."}`, action: RESTART };
}

/** A copy that can't update itself: what the app or the background service found, and the installer. */
function installerView(input: UpdateInput, view: Pick<UpdateView, "policy" | "progress" | "ended" | "older">, putting: string | undefined): UpdateView {
  const { updates, facts, service } = input, { app, checking, dismissed } = updates;
  const known = serviceUpdates(answering(service)), { release, version } = newestKnown(updates.release, known, facts.platform), install = serviceInstall(known);
  const newer = newerVersion(version, facts.version ?? "") ? version! : undefined;
  const action: UpdateButton | undefined = install?.kind === "stopped" ? { step: "release", label: "Open release page" } : install?.kind === "setup-incomplete" ? { step: "finish-setup", label: "Finish setup" } : newer && !install ? INSTALLER : undefined;
  const summary = install ? serviceUpdateSummary(known!, facts.version ?? "") : release ? releaseUpdateRow(release, facts.version ?? "", version).summary : known && facts.platform === "linux" ? serviceUpdateSummary(known, facts.version ?? "") : app?.reason ?? (facts.version ? `Version ${facts.version}` : "");
  return {
    ...view, summary: checking ? "Checking for updates…" : putting ?? summary, action,
    lastCheck: updates.opened ?? release?.failure ?? lastChecked(release ? new Date(release.checkedAt).toISOString() : install || facts.platform === "linux" ? known?.lastCheck : undefined),
    ...(install ? {} : { check: "Check now" }),
    ...(checking ? { state: "checking" } : {}),
    ...(install && known!.lastResult ? { detail: known!.lastResult } : {}),
    // Nobody is told of a version before it is known that they want to be.
    ...(newer && newer !== dismissed && notifies(updates, facts, known) === true && !view.progress ? { offer: { version: newer, text: `Cotal ${newer} is available.`, ...(install ? {} : { action: INSTALLER }) } } : {}),
  };
}

const REOPEN = "Quit and open this app again to use the new version.";

export function updateView(input: UpdateInput): UpdateView {
  const { updates, facts, service, busy } = input;
  const { app, receipt, stopped, checking, auto, finished, noService, dismissed, result } = updates;
  const linux = facts.platform === "linux", managed = app !== undefined && app.phase !== "unconfigured";
  const status = answering(service);
  const policy = policyView(input, managed, serviceUpdates(status));
  const progress = updateProgress(input), older = olderView(input);

  // The update stopped partway and took the service with it. Installing it again is the one thing that helps.
  const recovery = service.phase === "setup-interrupted" ? stoppedPartwayRecovery(stopped, app, busy) : undefined;
  if (recovery) {
    const action: UpdateButton = { step: recovery.action, label: recovery.label };
    return { policy, summary: recovery.description, action, detail: stopped?.reason, finish: { title: recovery.title, text: recovery.description, action, busy: recovery.busy } };
  }

  // Nobody could say how the update ended. Reading the result again is what helps, and a check for a newer version is not.
  if (result === "unknown" || result === "unreadable") {
    const text = result === "unknown" ? "Cotal couldn't read how the last update ended." : "Cotal couldn't read the update result.", action = result === "unknown" ? AGAIN : undefined;
    return { policy, older, summary: text, state: `result-${result}`, action, ended: { text, problem: true, ...(action ? { action } : {}) }, ...(result === "unreadable" ? { check: "Check now" } : {}) };
  }

  // The new service was started and never answered. It is a problem until it does, whatever else the service says meanwhile.
  if (unconfirmed(input) && !(progress && !progress.failed)) {
    const text = restartWaitProgress(receipt, status, undefined, true)?.text ?? `Cotal ${receipt!.target} is installed, but its background service has not answered.`;
    const action = service.phase === "stopped" ? START : RESTART;
    // Setup names what kept it from going back to the version before.
    const detail = receipt?.reason?.includes("Going back to Cotal") ? receipt.reason : undefined;
    return { policy, progress, summary: text, state: "service-not-confirmed", action, ...(detail ? { detail } : {}), ...(progress ? {} : { ended: { text, problem: true, action } }) };
  }

  // An offer can outlive a rollback, but a check unavailable without polkit cannot corroborate the receipt.
  if (linux && !progress && !result && !updates.unconfirmed && !updates.failed && !updates.retrying
      && receipt?.phase === "installed" && app && linuxResolveAction(app) === undefined && app.installPause !== "running"
      && (app.phase === "unsupported" && !newerVersion(app.version, receipt.target)
        || app.phase === "ready" && app.version === receipt.target)
      && (status ? status.version === receipt.target : service.phase === "not-set-up" && !unsureOf(service) || service.phase === "stopped") && newerVersion(receipt.target, facts.version ?? "")) {
    const text = `${appliedUpdateSummary(receipt, facts.version, status, auto, true, facts.platform)} ${REOPEN}`;
    return { policy, summary: text, state: "reopen-app", ended: { text, problem: false } };
  }

  // What a service that rests needs has a row of its own. This one says only what is known about the update.
  const rests = receipt?.phase === "installed" && receipt.target === facts.version && !continuityLoss(receipt) && RESTS.includes(service.phase);
  const said = receipt && (finished || noService || rests && service.phase === "stopped" ? `Updated to Cotal ${receipt.target}.` : rests ? `Cotal ${receipt.target} is installed.` : appliedUpdateSummary(receipt, facts.version, status, auto, service.phase !== "checking", facts.platform));
  const wrong = receipt?.phase === "failed" || receipt?.phase === "installed" && (!linux && receipt.target !== facts.version || !!continuityLoss(receipt));
  const again = Boolean(app?.version) && ["available", "ready", "failed"].includes(app!.phase);
  // A service of another version has a row of its own, which says when it changes over.
  const switched = overtook(status, facts) || linux && app?.phase === "ready" && status?.version === app.version && newerVersion(app.version, facts.version ?? "");
  const activation = status && !switched && (status.generation != null || !older) ? activationSummary(status, receipt) : undefined;
  const ended: UpdateView["ended"] = progress || older && !wrong && receipt?.phase === "installed" ? undefined : activation ? { text: activation, ...((status?.generation as { state?: unknown } | undefined)?.state === "attempt-failed" ? { problem: true } : { problem: false, waits: true }) }
    : said ? { text: updates.retrying && receipt?.phase === "failed" ? RETRYING : said, problem: wrong, ...(wrong && !continuityLoss(receipt) && !updates.retrying && (!updateWentBack(receipt) || tookBack(receipt, app)) ? { action: again ? { step: "update", label: "Try again", ...(linux ? {} : { intent: updateIntent(app!, receipt) }) } as const : INSTALLER } : {}) } : undefined;
  const putting = progress ? !progress.failed && receipt?.phase === "installed" && app?.phase !== "installing" && app?.phase !== "downloading" ? progress.text : undefined : activation;
  const failedBefore = facts.platform === "win32" && !progress && !updates.retrying && receipt?.phase === "failed" ? said : undefined, detail = facts.platform === "win32" && !finished ? receipt?.reason : undefined;
  if (!managed) return { ...installerView(input, { policy, ended, progress, older }, putting), ...(failedBefore ? { before: failedBefore } : {}), ...(detail ? { detail } : {}) };
  const checkedAt = app.checkedAt, lastCheck = updates.opened ?? lastChecked(checkedAt === undefined ? undefined : new Date(checkedAt).toISOString());
  if (progress?.action?.step === "connectors") return { policy, progress, lastCheck, summary: progress.text, state: "connectors-not-updated", action: progress.action, check: "Check now" };

  const stuck = facts.platform === "darwin" && app.moveRequired === true;
  const resolve = linux ? linuxResolveAction(app) : undefined;
  const action = stuck ? moveButton(input.moveFailure) : resolve ? { step: "resolve", label: resolve.label } as const : installButton(app, receipt, linux, facts.version);
  const fallback = !stuck && !linux && (app.phase === "failed" || app.phase === "download-failed") && newerVersion(app.version, facts.version ?? "") ? INSTALLER : undefined;
  // What happened to the last attempt says more than that the version is still there.
  // Before the first check it is all there is to say. After one, what the check found comes first where there is nothing to install.
  const inUse = occupied(receipt), found = ["preparing", "failed", "download-failed"].includes(app.phase);
  const refused = action !== undefined && (updateStillClosing(receipt) || updateStoppedPartway(receipt) && app.phase !== "failed" || (inUse || tookBack(receipt, app)) && !found) || inUse && ["idle", "checking"].includes(app.phase);
  const refusal = !linux && !progress && refused ? said : undefined;
  const moved = stuck && input.moveFailure ? `${app.version ? `Cotal ${app.version} is available. ` : ""}${input.moveFailure.text}` : undefined;
  // The package is in place as soon as the updater says so, and this window keeps running the version before until it is opened again.
  const reopen = linux && app.phase === "ready" && app.installPause !== "paused" && app.installPause !== "running" && newerVersion(app.version, facts.version ?? "") ? ` ${REOPEN}` : "";
  const plain = `${updates.failed ? `${appUpdateFailure(updates.failed)} ` : ""}${appUpdateSummary(app, auto, facts.platform)}${reopen}`;
  const summary = updates.retrying ? RETRYING : updates.unconfirmed ?? (checking ? "Checking for updates…" : putting ?? refusal ?? moved ?? plain);
  // A failure that names no version, such as a check that couldn't run, doesn't explain why the install before it failed. Neither does
  // any later one where that install stopped because an agent was using the files.
  const before = summary === refusal || app.phase === "failed" && app.version !== undefined && !inUse ? undefined : failedBefore;
  const version = appUpdateNotice(app, dismissed, facts.platform);
  // Linux: an install the person chose here and that didn't work stays on Home, also once there is nothing to offer any more.
  const tried = linux && updates.tried && !progress && !version && !["current", "ready", "installing", "idle"].includes(app.phase);
  return {
    policy, progress, lastCheck, summary, action, older, ...(fallback ? { fallback } : {}),
    ended: tried ? { text: updates.unconfirmed ?? appUpdateSummary(app, auto, facts.platform), problem: true, action: action ?? { step: "check", label: "Check again" } } : ended,
    ...(checking ? { state: "checking" } : putting ? {} : { state: app.phase }),
    ...(app.phase === "download-failed" && action ? {} : { check: linux ? linuxNeedsCheckAgain(app, updates.policy, updates.unconfirmed !== undefined) ? "Check again" : "Check now" : auto === "unreadable" ? "Check again" : "Check now" }),
    ...(before ? { before } : {}),
    ...(detail ? { detail } : {}),
    ...(version && !progress && !updateStillClosing(receipt) && !(tookBack(receipt, app) && !found) ? { offer: { version, text: updates.retrying ? RETRYING : linux && updates.tried && updates.unconfirmed || moved || offerText(input, app, version), ...(action ? { action } : {}), ...(fallback ? { fallback } : {}) } } : {}),
  };
}

const RETRYING = "Trying the update again…";

/** What Home says is what Settings says, so the person reads there what the button does. */
function offerText({ updates, facts }: UpdateInput, app: AppUpdate, version: string): string {
  if (app.phase === "downloading") return `Cotal ${version} is downloading.`;
  if (app.moveRequired) return `Cotal ${version} is available. Move Cotal to Applications to update it.`;
  return appUpdateSummary(app, updates.auto, facts.platform);
}
