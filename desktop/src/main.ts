import { activationSummary, renderAppUpdate, appUpdateFailure, appUpdateNotice, appUpdateSummary, homeAppUpdateSummary, appliedUpdateSummary, appliedUpdateProgress, appOnlyUpdate, continuityLoss, handoverFact, restartWaitProgress, serviceNotConfirmed, withServiceRecord, connectorRepairProgress, updateStillClosing, updateStoppedPartway, stoppedPartwayRecovery, hasReadableEmptyInventory, occupiedUpdateReceipt, parseAppUpdate, parseLinuxUpdatePolicy, linuxRequestMessage, linuxResolveAction, linuxScheduleDescription, linuxNeedsCheckAgain, type AppUpdate, type AppUpdateReceipt, type AutomaticUpdatePreference, type LinuxUpdatePolicy, type LinuxUpdateSchedule, type ServiceRecord } from "./app-update";
import { listen } from "@tauri-apps/api/event";
import { runningAgentNamesInSpaces } from "./agents";
import { pendingAdds, removalPending, spaceItem, spaceSummary } from "./space-list";
import { pickerScope, spacePicker } from "./space-picker";
import { runningView } from "./running";
import { AgentApps } from "./agent-apps";
import { revealInScroller } from "./reveal";
import { computerName } from "./computer-name";
import { prepareCommandLine, renderCommandLineNote } from "./command-line";
import { updateNotice, updatePolicy, updateSummary, daemonInstallResult, releaseUpdateRow, newerVersion, releaseUrl, latestReleaseUrl, installerLink, lastChecked, accountHost, type ReleaseCheck, type UpdateStatus } from "./updates";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { refreshPresence, setLoginPreference, startPresence } from "./presence";
import { preferenceRetry } from "./preference-retry";
import { forTerminal, setupDetailLine, unavailableLinkNotice, canonicalProvider, sameProvider, disconnectSpacesForProvider, activeComputerAccount, isSignedOutComputerAccount, localOnlyLogoutNotice, conversationLogoutNotice, type LogoutRecoveryAction, catalogRefreshNotice, keptCredentialsNotice, type ComputerAccount, approvalUrl, connectionView, refusalView, moveFailure, requireResult, onboardingLink, launchReady, machinesUrl, COTAL_CLOUD_IDP, isCotalCloudIdp, DaemonRefusal, initialSpace, computerSpaces, withHostStartup, withRepairFlag, startOutcome, serviceSilence, serviceSilenceSurface, computerSummary, spaceConnectionRefused, closedApproval, networkState, surfaceState, surfaceInputs, SERVICE_START, type SurfaceFrame, shownSpaceLabel, shownSpaceKind, shownAccountLabel, accountPickerLabels, type ComputerSpace, type AccountSpace, type Frame, type Request, type SurfaceState, type AccessTarget, type LogoutFile, type ReviewedLogout } from "./model";
import { accessChanged, accessFailureCopy, accessMore, accessRestored, accessResultCopy, accessTargetCopy, accessTargets, bindLocalAccessRecovery, openAccessQuestion, renderLocalAccessRecovery, changedLogoutAccount, logoutOutcome, openLogoutQuestion, renderAccountConfirmation, logoutRequest, logoutReviewCopy, logoutReviewRequest, reviewedLogout, reviewFor } from "./logout-review";
import { icon, type Icon } from "./icons";
import { approvedAlready, consentCopy, consents, failedDetail, moveNeeded, readPlan, readResult, reinstallNeeded, renderRepair, renderRepairResult, repairApplyRequest, repairPlanRequest, resultScreen, signInStep, updateNeeded, type RepairPlanView, type RepairRowAction } from "./repair";
import { reportFirstPaint } from "./first-paint";
import { announceIn } from "./announcer";
import { sayLiveRegions } from "./linux-announcements";
import { cancelledWatchRecovery, noServiceSetUp, reportReadFailure, servicePowerUnconfirmed, silentManagerRefusal, stopOutcomeView } from "./model";
import { holdSurface, holdDueAt, observeSilence, silenceDueAt, type Held, type Silence } from "./surface-hold";
import { OPEN_ROW_LABEL, ROW_COPY, SURFACE_COPY, SURFACE_DOT, removeConfirmationCopy, surfaceOf, type SurfaceCause } from "./surface-copy";
import { cancelRemoval, changedDisconnect, confirmRemoval, disconnectAgentsCopy, disconnectReviewFailure, keepRemovalConfirmation, readDisconnectReview, removalHasFocus, reviewedDisconnect, type DisconnectReview } from "./remove-confirmation";
import type { ReviewedDisconnect } from "./model";
import { bindServiceManagement, clearServiceReview, describeWarning, readServiceLines, renderServiceManagement, servicePowerShown, stoppedNotice, stopPreviewCopy, warnsOfHistory, type ServiceLine } from "./service-manage";
import "./style.css";
import "./components.css";
import { beginActionProgress, hasPressedControl, progressCopy, showActionProgress, trackActionControls, waitForAction } from "./action-progress";
import { desktopOwnershipReader } from "./desktop-ownership";
import { daemonRequests, type RequestOrigin } from "./daemon-requests";

trackActionControls();

const el = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element ${id}`);
  return node as T;
};
const text = (id: string, value: string) => {
  const node = el(id);
  if (node.textContent === value) return;
  node.textContent = value;
};
function setIcon(node: Element, name: Icon): void {
  if (node.getAttribute("data-icon") === name) return;
  node.setAttribute("data-icon", name); node.replaceChildren(icon(name));
}
const statusMark = el("sidebar-status-dot");
const statusIcons = { ok: "check", waiting: "clock", problem: "warning" } as const;
setIcon(statusMark, statusIcons.waiting);
setIcon(el("machine-icon"), "computer");
setIcon(el("loading-icon"), "spinner");
el("dashboard").append(icon("external"));
type Stage = "welcome" | "sign-in" | "connect" | "finished";
let savedComputerName = "This computer";
function renderComputerName(value: string): void {
  savedComputerName = value; text("machine-name", value); el("machine-name").title = value;
  text("settings-computer", value);
  el("connection-status").title = `${el("sidebar-status-word").textContent} · ${value}`;
}
function closeNameEditor(): void {
  el("computer-name-form").hidden = true;
  el("settings-computer").hidden = false; el("settings-name").hidden = false;
  el("settings-name").focus();
}
el("settings-name").addEventListener("click", () => {
  el("settings-computer").hidden = true; el("settings-name").hidden = true;
  el("computer-name-form").hidden = false; text("computer-name-error", "");
  el<HTMLInputElement>("computer-name-input").value = savedComputerName; el("computer-name-input").focus();
});
el("cancel-computer-name").addEventListener("click", closeNameEditor);
el("computer-name-form").addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeNameEditor(); } });
el("computer-name-form").addEventListener("submit", event => {
  event.preventDefault();
  let name: string;
  try { name = computerName(el<HTMLInputElement>("computer-name-input").value); }
  catch (error) { text("computer-name-error", (error as Error).message); return; }
  void action(progressCopy.renameComputer, async () => {
    try { const result = await request({ op: "name", name }); renderComputerName(String(result.computer)); closeNameEditor(); }
    catch (error) { text("computer-name-error", (error as Error).message); }
  });
});
let initialized = false;
let retrySignIn = false;
let approvalExpires = 0;
let countdown: ReturnType<typeof setInterval> | undefined;
let stage: Stage = "welcome";
let ready = false;
let appVersion: string | undefined;
let nativeAppVersion: string | undefined;
const viewTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#desktop-views [role="tab"]'));
let activeView = "view-connection";
let appsLoadedAt = 0;
let appsOwnerRetry: ReturnType<typeof setTimeout> | undefined;
const daemon = daemonRequests(() => appPlatform);
const agentApps = new AgentApps({
  platform: () => appPlatform,
  request: daemon.send,
  announce: (message, options) => announce(message, options),
  openUrl: url => void openBrowser(url).catch(refusal),
  space: () => selectedSpace() || undefined,
  changed: () => {
    appsLoadedAt = Date.now();
    // A list accepted after the press that no longer gives the card's reason retires it; a failed read, an action's refusal or an
    // owner change does not.
    const retired = appsServiceCard !== undefined && agentApps.listsAccepted !== appsServiceCardList
      && agentApps.management !== (appsServiceCard === "AGENT_APPS_OLDER_SERVICE" ? "older-service" : "version-conflict");
    if (retired) appsServiceCard = undefined;
    const ownerRetired = appsOwnerUnconfirmed && agentApps.listsAccepted !== appsOwnerUnconfirmedList && agentApps.management !== "other-copy";
    if (ownerRetired) appsOwnerUnconfirmed = false;
    // Retired while Connection shows it: repaint Connection, which renders Settings too.
    if ((retired || ownerRetired) && activeView === "view-connection") showStage(stage); else renderSettings();
  },
});
let updateStatus: UpdateStatus | undefined;
let appUpdate: AppUpdate | undefined;
let autoUpdates: AutomaticUpdatePreference;
let linuxPolicy: LinuxUpdatePolicy | undefined;
// Counts the automatic-updates switches the Linux updater confirmed. A read records it when it starts; a policy word from a read
// that started before the last confirmed switch is older than that switch and is not taken.
let linuxPolicySwitches = 0;
let linuxSchedule: LinuxUpdateSchedule | undefined;
let linuxRequestUnconfirmed = false;
let notifyUpdates: boolean | undefined;
const APP_CHECK_INTERVAL = 60 * 60_000;
const APP_CHECK_RETRY = 5 * 60_000;
let nextAppCheck = 0;
let appCheckRunning = false;
let manualCheckRunning = false;
let acknowledgedCheck = false;
let appApplyRunning = false;
let appRetryRunning = false;
let downloadProgress: ReturnType<typeof beginActionProgress> | undefined;
// Install again after setup stopped partway: it may check first, so the card stays on its progress.
let reinstallRunning = false;
// The code-25 receipt this session started with. Applying clears appliedUpdate, and the card must keep
// its Install again until the update replaces this app, so the card reads this copy.
let stoppedUpdate: AppUpdateReceipt | undefined;
let appMoveRunning = false;
// Try again and Install again are named by the refusal record, which an explicit apply clears before it redraws.
// The button keeps the name the person pressed until the apply answers.
let pressedLabel: string | undefined;
/** After a move for an update fails, the one step Settings and the banner offer: Move again, Open the
 *  copy in Applications, Check again, Download installer, or nothing when only the person or an
 *  administrator can fix it. Its reason stays on the banner while the move is still required, and the
 *  next completed update check starts over at Move. */
let moveNext: "move" | "open" | "refresh" | "installer" | "none" = "move";
let moveReason = "";
/** The last move refusal's code, so a second confirmation failure in a row gets its own step. */
let lastMoveFailure: string | undefined;
const MOVE_LABELS = { move: "Move to Applications", open: "Open Cotal from Applications", refresh: "Check again", installer: "Download installer", none: "" } as const;
/** The code a failed move or open answered with, read before it becomes a view. */
const movedCode = (error: unknown): string | undefined => /^([A-Z_]+):/.exec(error instanceof Error ? error.message : String(error))?.[1];
/** A move or open from setup or Repair failed: its own screen, with a repeated confirmation failure named. */
function setupMoveFailed(error: unknown): void {
  const failure = moveFailure(error, lastMoveFailure);
  lastMoveFailure = movedCode(error);
  refusal(failure);
}
/** A Move to Applications started from the main-screen banner is still copying. */
let bannerMoving = false;
const busyCheckMessage = "Finish the current operation, then check for updates again.";
const updatingCheckMessage = "An app update or move is already in progress.";
let nextAppApplyTick = 0;
let appliedUpdate: AppUpdateReceipt | undefined;
/** The update result as the app hands it to this window: deferred while a setup holds its mutex ("held") or the app
 *  cannot tell ("unknown", never completion), else one outcome taken once and kept for this app process. An outcome
 *  taken when the app opened is "startup"; any other is "late", and a late outcome is shown but never acted on. */
type ResultOutcome = { attempt?: string; taken: "startup" | "late"; result: AppUpdateReceipt | null | { unreadable: true } };
type ResultAnswer = { deferred: "held" | "unknown" } | ResultOutcome;
/** Consecutive unknown answers or failed asks. Held answers are a setup that runs and never count. */
let resultMisses = 0;
/** The last answer said a setup holds its mutex: the update is in progress until an outcome or the bound says otherwise. */
let resultHeld = false;
/** The card for a result the window could not learn: after three misses ("bound", with Check again) or an unreadable
 *  record (a final answer). */
let resultCard: "bound" | "unreadable" | undefined;
let resultChecking = false;
let resultAsking = false;
/** An app that hands over the bare record it took when it opened does so once; later bare answers say nothing new. */
let bareResultSeen = false;
/** Linux bare receipt history is tracked by content so live-window changes surface without replaying unchanged reads. */
let linuxBareReceiptSeen = false;
let linuxBareReceiptKey: string | undefined;
function bareReceiptKey(receipt: AppUpdateReceipt | null | undefined): string {
  return receipt ? JSON.stringify([receipt.phase, receipt.from, receipt.target, receipt.reopen, receipt.reason ?? "", receipt.code ?? null, receipt.outcome ?? ""]) : "null";
}
/** The about answer was refused while setup ran, so version, platform and computer details wait for the bridge. */
let aboutMissing = false;
/** The attempt this window last showed. Kept in session storage too, for presentation only: a reload does not show the
 *  same attempt twice. Nothing is dispatched from it, and nothing is removed because of it. */
let shownAttempt: string | undefined;
const SHOWN_RESULT = "shown-update-result";
let retriedOccupiedUpdate: AppUpdateReceipt | undefined;
let automaticAgentWait: { version: string; afterFrame: number; retried: boolean } | undefined;
let statusFrameNumber = 0;
const statusFrameNumbers = new WeakMap<Record<string, unknown>, number>();
let serviceStatus: Record<string, unknown> | undefined;
const running = runningView({ status: () => serviceStatus, request, refresh, refusalText });
/** One status read has completed, answered or failed, which includes the app's own cut-off of a read that never returned. */
let statusReadDone = false;
let serviceAvailability: "stopped" | "not-set-up" | undefined;
let stageBeforeService: Stage | undefined;
let trayWord: SurfaceState["word"] | undefined;
/** What the main screen last showed, so a drop shows only after 60 seconds. A Check the person asked for shows the current state at once. */
let surfaceMemory: Held<SurfaceState> | undefined;
let manualCheck = false;
/** Since when the background service has been silent, or undefined while it answers. A manual check does not restart it. */
let silenceMemory: Silence | undefined;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
interface RowWord { word: SurfaceState["word"]; text: string }
const rowMemory = new Map<string, Held<RowWord>>();
let updateServiceWaitSince: number | undefined;
let updateWaitStarted: number | undefined;
let verifiedUpdate: AppUpdateReceipt | undefined;
/** The target version of the applied update the latest status read found with no service set up, so there is no service to
 *  restart. It records only that latest read: observeNoServiceMark clears it on a refused status read without the mark, or made
 *  during the window's own setup or action, and a read that answers clears it when it arrives, in showStatus and in the watch
 *  before a busy window defers the frame. */
let noServiceTarget: string | undefined;
/** A refused status read without the no-service mark, or one made during the window's own setup or action, ends that mark. */
function observeNoServiceMark(error: unknown): void {
  if (!noServiceSetUp(error) || setupActive || busy) noServiceTarget = undefined;
}
/** Whether `receipt` needs no more waiting: a ready service at its target verified it, or the latest read found no service for
 *  an installed update of the running version with no continuity loss. The mark names the target, so a receipt the updater's
 *  service record replaced for the same target stays done, whatever that record says. */
const updateDone = (receipt: AppUpdateReceipt | undefined) => !!receipt && (receipt === verifiedUpdate
  || receipt.phase === "installed" && (receipt.target === noServiceTarget || appOnlyUpdate(receipt)) && receipt.target === appVersion && !continuityLoss(receipt));
/** A service reply belongs beside the connection, not in place of its controls. */
function activationLine(): string | undefined {
  if (continuityLoss(appliedUpdate) || appliedUpdate?.phase === "failed" || setupActive) return;
  const receipt = appVersion === appliedUpdate?.target ? appliedUpdate : undefined;
  if (serviceStatus?.state === "ready" && serviceStatus.generation == null && receipt?.phase === "installed" && !serviceNotConfirmed(receipt)
    && upgradeNeeded && Date.now() < nextServiceUpdate && runningAgents() === 0) return progressCopy.readService;
  const phase = activationSummary(serviceStatus, receipt);
  if (phase || !receipt || updateDone(receipt) || serviceStatus?.state !== "ready") return phase;
  const step = appliedUpdateProgress(receipt, serviceStatus);
  return step?.failed ? undefined : step?.text;
}
function updateProgress(): { text: string; failed?: true; startedAt?: number } | undefined {
  if (continuityLoss(appliedUpdate)) return;
  const installed = appliedUpdate?.phase === "installed" && !updateDone(appliedUpdate) && appVersion === appliedUpdate.target;
  if (installed && setupActive && upgradeNeeded) return { text: "Restarting the background service…" };
  const failedConnector = Array.isArray(serviceStatus?.managers) && serviceStatus.managers.find(manager => manager?.hostingIntent !== false && manager?.state === "refused" && manager.startupFailure === "connector-generation-mismatch");
  if (failedConnector) return { text: `Couldn't update agent app connectors for ${failedConnector.space}.`, failed: true };
  const repair = connectorRepairProgress(serviceStatus);
  if (repair) return repair;
  if (appUpdate?.phase === "installing") return { text: appUpdateSummary(appUpdate, autoUpdates, appPlatform) };
  if (appliedUpdate?.phase === "installing" || problem === "SETUP_RUNNING") return { text: "Installing Cotal…" };
  if (appApplyRunning && autoUpdates === true && appUpdate?.phase === "downloading") return { text: appUpdateSummary(appUpdate, autoUpdates) };
  if (!installed || serviceAvailability === "stopped") return;
  if (problem && ["DISK_FULL", "ANOTHER_INSTALLATION", "SETUP_INTERRUPTED"].includes(problem)) return;
  if (activationLine()) return;
  return restartWaitProgress(appliedUpdate, serviceStatus, updateServiceWaitSince === undefined ? undefined : Date.now() - updateServiceWaitSince, statusReadDone);
}
/** The refusal the computer card shows, if any. The card and the word both read it, so they cannot disagree. A service older than the app
 *  is not one: the main screen never asks a person to act for an update, and the card is in Settings. */
function cardIssue(cause: SurfaceCause): string | undefined {
  if (problem === "SETUP_RUNNING" || problem === "VERSION_MISMATCH") return undefined;
  if (problem === "NOT_ANSWERING") return problem;
  if (cause === "disk-full") return "DISK_FULL";
  if (serviceAvailability === "stopped" && !problem) return "SERVICE_STOPPED";
  return problem ?? (cause === "start-stuck" ? "MANAGER_UNAVAILABLE" : !setupActive && applicationRefusals.get(selectedSpace()) === "missing" ? "NO_AVAILABLE_CONNECTOR" : undefined);
}
/** The service is older than the app: its card, for Settings. */
function versionMismatch(finished: boolean): boolean {
  if (problem === "VERSION_MISMATCH") return true;
  return !setupActive && upgradeNeeded && !(finished && runningAgents() !== undefined) && Boolean(selectedSpace() || computerAccount?.hostSupport === "supported" || watchMode === "refused-unknown-op" || watchMode === "version-mismatch");
}
/** A card with a button is a fix only a person can make, so the word is Needs you. A lost connection has no card, and neither has the
 *  service's own silence before its 2 minutes are up. */
function cardNeedsYou(cause: SurfaceCause): boolean {
  if (silenceMemory !== undefined) return false;
  const issue = cardIssue(cause);
  return issue !== undefined && !["UNREACHABLE", "OFFLINE", "SPACE_UNREACHABLE", "RETRY"].includes(issue) && refusalView(issue, applications).action !== "none";
}
/** One reading of the status frame for the sidebar word, its dot, and the tray. */
function readSurface(anyConnected: boolean): SurfaceState {
  const base = unguardedSurface(anyConnected);
  return base.word === "Reconnecting" && cardNeedsYou(base.cause) ? surfaceOf("repair") : base;
}
function unguardedSurface(anyConnected: boolean): SurfaceState {
  const progress = updateProgress();
  if (progress && !progress.failed) {
    const checking = !statusReadDone && !serviceStatus && appliedUpdate?.phase === "installed";
    return { ...surfaceOf("updating"), ...(checking ? { word: "Reconnecting" as const, dot: "waiting" as const } : {}), description: progress.text };
  }
  if (progress?.failed) return { ...surfaceOf("update-failed"), description: progress.text };
  if (initialized && serviceAvailability === "stopped") return surfaceState({ rows: [], anyConnected: false, service: serviceAvailability });
  const frame = serviceStatus as (SurfaceFrame & { account?: ComputerAccount & { accounts?: ComputerAccount[] } }) | undefined;
  const account = computerAccount ?? (frame?.account?.accounts ? undefined : frame?.account);
  const unsaved = [...computerRows.values()].filter(row => row.observed === "reconnect-not-saved");
  const accountRows = frame?.account?.accounts?.flatMap(computerSpaces) ?? (account ? computerSpaces(account) : []);
  const rows = [...accountRows.filter(row => !unsaved.some(item => item.space === row.space)).map(row => withRepairFlag(row, computerRows)), ...unsaved];
  const refused = new Set(rows.filter(row => spaceConnectionRefused(row) || row.observed === "reconnect-not-saved").map(row => row.space));
  const managers = Array.isArray(serviceStatus?.managers) ? serviceStatus.managers : [];
  const readySpaces = new Set<string>(frame?.account?.accounts
    ? managers.filter(manager => typeof manager?.space === "string" && launchReady(manager) && !refused.has(manager.space)).map(manager => manager.space)
    : [...connections].filter(([space, value]) => value === "launch-ready" && !refused.has(space)).map(([space]) => space));
  const verified = ready && readySpaces.size > 0;
  const registered = account?.mode === "account" || account?.mode === "sign-in-required";
  if (initialized && !ready && registered && !serviceAvailability && account?.mode !== "sign-in-required") {
    // The local service is Reconnecting while it is silent and needs the person once it has been silent for 2 minutes.
    if (silenceMemory !== undefined) return serviceSilenceSurface(observeSilence(silenceMemory, true, Date.now()).expired);
    return surfaceOf("service-unreachable");
  }
  const starting = !initialized || managers.some(item => (item.state === "starting" && startOutcome(item, Date.now()).word === "Reconnecting") || item.state === "restarting");
  const base = surfaceState({ ...surfaceInputs((frame || account) ? { ...frame, account } : undefined, rows, (anyConnected || readySpaces.size > 0) && verified, registered, starting, verified), readySpaces, service: !initialized ? undefined : serviceAvailability });
  // A start that has outlasted its bound needs the person, unless the network is the reason it is slow.
  const stuck = base.cause === "starting" && managers.some(item => item.hostingIntent !== false && startOutcome(item, Date.now()).word === "Needs you");
  return stuck ? surfaceOf("start-stuck") : base;
}
/** What the main screen shows now: the current state, held back while a drop to Reconnecting is shorter than 60 seconds. */
function shownSurface(anyConnected: boolean): SurfaceState {
  const current = readSurface(anyConnected);
  const shown = holdSurface(surfaceMemory, current, Date.now(), manualCheck || current.cause === "starting");
  surfaceMemory = shown.memory;
  return shown.surface;
}
/** Shows a held word at the moment it is due, with nothing else asking for a new reading. */
function scheduleHold(): void {
  if (holdTimer !== undefined) clearTimeout(holdTimer);
  holdTimer = undefined;
  const due = [holdDueAt(surfaceMemory), silenceDueAt(silenceMemory), ...[...rowMemory.values()].map(holdDueAt)].filter((at): at is number => at !== undefined);
  if (due.length) holdTimer = setTimeout(() => { holdTimer = undefined; showStage(stage); }, Math.max(0, Math.min(...due) - Date.now()));
}
/** The person asked: Refresh status, or Check again on a space or on the recovery card. */
async function checkNow(): Promise<void> {
  manualCheck = true;
  try { await refresh(); } finally { manualCheck = false; }
}
function renderSurface(surface: SurfaceState): void {
  text("sidebar-status-word", surface.word);
  statusMark.dataset.tone = surface.dot;
  setIcon(statusMark, statusIcons[surface.dot]);
  el("connection-status").title = `${surface.word} · ${savedComputerName}`;
  if (!isTauri() || trayWord === surface.word) return;
  trayWord = surface.word;
  void invoke("set_connection_state", { connected: surface.word === "Working", label: surface.word }).catch(() => {
    if (trayWord === surface.word) trayWord = undefined;
  });
}
function renderConnectionTitle(title: string, surface: SurfaceState): void {
  const node = el("connection-title");
  const phrase = title === surface.title ? (SURFACE_COPY[surface.cause].mark ?? "").toLowerCase() : "";
  const rendered = `${title}:${phrase}`;
  if (node.dataset.rendered === rendered) return;
  node.dataset.rendered = rendered;
  const start = phrase ? title.toLowerCase().indexOf(phrase) : -1;
  if (start === -1) { node.textContent = title; return; }
  const mark = document.createElement("span"); mark.className = "status-highlight";
  mark.textContent = title.slice(start, start + phrase.length);
  node.replaceChildren(title.slice(0, start), mark, title.slice(start + phrase.length));
}
function occupiedUpdateReadyToRetry(): AppUpdateReceipt | string | undefined {
  if (appPlatform !== "win32" || !windowHidden) return;
  const inventory = deferredStatus ?? serviceStatus;
  if (automaticAgentWait && !automaticAgentWait.retried && automaticAgentWait.version === appUpdate?.version &&
      inventory && (statusFrameNumbers.get(inventory) ?? 0) > automaticAgentWait.afterFrame &&
      hasReadableEmptyInventory(inventory)) return automaticAgentWait.version;
  if (deferredStatus !== undefined || !hasReadableEmptyInventory(serviceStatus)) return;
  return occupiedUpdateReceipt(appliedUpdate, retriedOccupiedUpdate, appUpdate?.version);
}
function linuxManagedUpdater(): boolean {
  return appPlatform === "linux" && appUpdaterConfigured();
}
/** `switches` is linuxPolicySwitches when the request for this view started. A view pushed by the native side, not asked for,
 *  has none, and its policy is taken as it comes: nothing in it orders it against a switch. */
function acceptAppUpdate(raw: unknown, switches?: number): AppUpdate | undefined {
  const parsed = parseAppUpdate(raw, appPlatform);
  if (!parsed) {
    // A view the app could not parse says nothing about the updater's record: only the native side reports an unreadable record.
    if (appPlatform === "linux") appUpdate = { phase: "failed", reason: "rejected-view" };
    return undefined;
  }
  // A view read before the last confirmed switch is taken with the window's own policy in place of its own.
  if (appPlatform === "linux" && switches !== undefined && switches !== linuxPolicySwitches) parsed.policy = linuxPolicy;
  appUpdate = parsed;
  if (appPlatform === "linux" && parsed.policy) {
    linuxPolicy = parsed.policy;
    autoUpdates = parsed.policy === "on" ? true : parsed.policy === "off" ? false : "unreadable";
  }
  return parsed;
}
async function applyAppUpdate(explicit = false, tick = false, pressed = false): Promise<void> {
  const earlyRetry = explicit ? undefined : occupiedUpdateReadyToRetry();
  if ((tick || !explicit && automaticAgentWait && automaticAgentWait.version === appUpdate?.version) && !earlyRetry && Date.now() < nextAppApplyTick) return;
  const linux = appPlatform === "linux";
  if (linux && (!explicit || appUpdate?.phase !== "available")) return;
  if (appApplyRunning || appCheckRunning || manualCheckRunning || appMoveRunning || busy || loginActive || setupActive || !["darwin", "win32", "linux"].includes(appPlatform) || (!explicit && autoUpdates !== true) || !appUpdate?.version || appUpdate.moveRequired) return;
  const previous = appUpdate;
  if (linux) {
    const effectivePolicy = previous.policy ?? linuxPolicy;
    if (effectivePolicy === "unknown" || (effectivePolicy === undefined && autoUpdates === "unreadable")) {
      linuxRequestUnconfirmed = true;
      const message = linuxRequestMessage("request-unconfirmed", "switch");
      text("settings-message", message);
      if (activeView !== "view-settings") notice(message, true);
      renderSettings();
      return;
    }
  }
  const retry = !explicit && tick && windowHidden && previous.phase === "failed" && previous.reasonCode === "status-timeout";
  if (!explicit && !retry && !["available", "ready"].includes(previous.phase)) return;
  const holdsLabel = explicit && !linux && (updateStillClosing(appliedUpdate) || updateStoppedPartway(appliedUpdate));
  const endProgress = explicit && hasPressedControl() ? beginActionProgress(progressCopy.applyUpdate, holdsLabel ? "settings-update-summary" : undefined) : undefined;
  if (endProgress && holdsLabel) pressedLabel = el("restart-update").textContent ?? undefined;
  appApplyRunning = true; appRetryRunning = retry;
  const waitForRequests = pressed && appPlatform === "win32";
  let requests: ReturnType<typeof daemon.holdBackground> | undefined;
  // A choice made from the main-screen banner (Settings closed) gets its refusal on the main screen too.
  const fromBanner = explicit && activeView !== "view-settings";
  try {
    if (explicit) { if (!linux) appliedUpdate = undefined; text("settings-message", ""); }
    renderSettings(waitForRequests);
    if (waitForRequests) requests = daemon.holdBackground();
    if (earlyRetry && typeof earlyRetry !== "string") retriedOccupiedUpdate = earlyRetry;
    automaticAgentWait = typeof earlyRetry === "string" && automaticAgentWait ? { ...automaticAgentWait, retried: true } : undefined;
    if (requests?.settled) await requests.settled;
    const switches = linuxPolicySwitches;
    const applied = acceptAppUpdate(await invoke<unknown>("app_update_apply", { explicit }), switches);
    if (!applied) return;
    if (linux) linuxRequestUnconfirmed = false;
    if (!explicit && !earlyRetry && appPlatform === "win32" && applied.reasonCode === "agents-running" && applied.version) {
      automaticAgentWait = { version: applied.version, afterFrame: statusFrameNumber, retried: false };
    }
    if (!linux && fromBanner && applied.reason && ["available", "ready", "failed"].includes(applied.phase)) notice(applied.phase === "failed" ? `${appUpdateFailure(applied.reason)} Choose Try again.` : applied.reason, true);
  } catch (error) {
    if (linux) {
      linuxRequestUnconfirmed = true;
      const message = linuxRequestMessage(error, "install");
      text("settings-message", message);
      if (fromBanner) notice(message, true);
      const rawWord = typeof error === "string" ? error : error instanceof Error ? error.message : "";
      if (!rawWord.startsWith("unsupported:")) {
        const switches = linuxPolicySwitches;
        const snapshot = await invoke<unknown>("app_update_check", { manual: false }).catch(() => undefined);
        if (snapshot !== undefined) acceptAppUpdate(snapshot, switches);
      }
    } else {
      const message = error instanceof Error ? error.message : String(error);
      if (previous.reasonCode === "status-timeout" && appUpdate === previous) appUpdate = { ...previous, reason: message, reasonCode: undefined };
      text("settings-message", message); if (fromBanner) notice(message, true);
    }
  } finally {
    requests?.release();
    endProgress?.();
    pressedLabel = undefined;
    if (!explicit) nextAppApplyTick = Date.now() + 600_000;
    appApplyRunning = false; appRetryRunning = false;
    watchRecovery.applyFinished();
    showStage(stage);
  }
}
/** Try again after a failure checks first, in the same press. The check's answer decides: a confirmed or newer candidate installs,
 *  "current" installs nothing, and a check that fails again installs the verified candidate the updater still holds. */
async function checkBeforeRetry(): Promise<boolean> {
  if (appApplyRunning || appCheckRunning || manualCheckRunning || appMoveRunning || busy || loginActive || setupActive) return false;
  const endProgress = beginActionProgress(progressCopy.checkUpdates, "settings-update-summary");
  manualCheckRunning = true;
  renderSettings();
  try { await checkAppUpdates(true); }
  catch { /* The held candidate is still verified, so a second failure does not trap the person. */ }
  finally { endProgress(); manualCheckRunning = false; acknowledgedCheck = false; renderSettings(); }
  return appUpdate?.phase !== "current";
}
async function retryAppUpdate(): Promise<void> {
  if (appUpdate?.phase === "failed" && !await checkBeforeRetry()) return;
  await applyAppUpdate(true, false, true);
}
/** Ask the system updater for the administrator install that ends a paused update. The system asks for an administrator. */
async function resolvePausedUpdate(): Promise<void> {
  if (appApplyRunning || !appUpdate || !linuxResolveAction(appUpdate)) return;
  const endProgress = hasPressedControl() ? beginActionProgress(progressCopy.resolveUpdate) : undefined;
  appApplyRunning = true;
  text("settings-message", "");
  renderSettings();
  try {
    const switches = linuxPolicySwitches;
    const after = acceptAppUpdate(await invoke<unknown>("app_update_resolve"), switches);
    if (after) linuxRequestUnconfirmed = false;
  } catch (error) {
    linuxRequestUnconfirmed = true;
    text("settings-message", linuxRequestMessage(error, "install"));
  } finally {
    endProgress?.();
    appApplyRunning = false;
    renderSettings();
  }
}

async function chooseAppUpdate(): Promise<void> {
  if (linuxManagedUpdater()) {
    if (appUpdate?.phase === "available") await applyAppUpdate(true, false, true);
    return;
  }
  if (appUpdate?.phase !== "download-failed" && (appUpdate?.phase !== "available" || updateStillClosing(appliedUpdate) || updateStoppedPartway(appliedUpdate))) {
    await retryAppUpdate();
    return;
  }
  if (appApplyRunning || appCheckRunning || manualCheckRunning || appMoveRunning || busy || loginActive || setupActive || !appUpdate.version || appUpdate.moveRequired) return;
  const endProgress = downloadProgress = beginActionProgress(progressCopy.downloadUpdate());
  appApplyRunning = true;
  installerMessage = undefined;
  text("settings-message", "");
  renderSettings();
  const switches = linuxPolicySwitches;
  try { acceptAppUpdate(await invoke<unknown>("app_update_download"), switches); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (activeView === "view-settings") text("settings-message", message); else notice(message, true);
  } finally { endProgress(); downloadProgress = undefined; appApplyRunning = false; renderSettings(); }
}
/** Install again after setup stopped partway. Checks for an update when the updater holds none (right
 *  after launch, or before the first check), then applies whatever verified version it offers: the
 *  stopped one or a newer one. The card shows the progress until the app is replaced. */
async function reinstallAfterStop(pressed = false): Promise<void> {
  if (reinstallRunning) return;
  const endProgress = beginActionProgress(progressCopy.applyUpdate);
  reinstallRunning = true;
  showStage(stage);
  try {
    // A check or another app operation already running answers first; starting now would be refused.
    for (let waited = 0; (appCheckRunning || manualCheckRunning || appApplyRunning || busy || !appPlatform) && waited < 60_000; waited += 250) await new Promise(resolve => setTimeout(resolve, 250));
    // After a failure the check runs first; if it fails again or the release is between publications, the held candidate is used.
    const failed = appUpdate?.phase === "failed";
    if (!appUpdate?.version || !["available", "ready"].includes(appUpdate.phase)) {
      const switches = linuxPolicySwitches;
      acceptAppUpdate(await invoke<unknown>("app_update_check", { manual: true }), switches);
      showStage(stage);
    }
    if (appUpdate?.version && ["available", "ready", "failed", ...(failed ? ["preparing"] : [])].includes(appUpdate.phase)) {
      // The check may have overlapped a status read that holds `busy`; wait it out again before applying.
      for (let waited = 0; (appCheckRunning || manualCheckRunning || appApplyRunning || busy || loginActive || setupActive) && waited < 60_000; waited += 250) await new Promise(resolve => setTimeout(resolve, 250));
      await applyAppUpdate(true, false, pressed);
      // Still here with nothing installing: the apply did not start or was refused. Say so; never a silent press.
      if (!["installing"].includes(appUpdate?.phase ?? "")) notice(appUpdate?.reason ?? "The update could not start. Choose Install again.", true);
    }
    // Nothing offered: the card turns into the installer download by itself. A failed check keeps Install again.
    else if (appUpdate?.phase !== "current") notice("The update could not be checked. Try again.", true);
  } catch (error) { notice(error instanceof Error ? error.message : String(error), true); }
  finally { endProgress(); reinstallRunning = false; showStage(stage); }
}
async function readUpdatePolicy(background = false): Promise<void> {
  const switches = linuxPolicySwitches;
  try {
    const policy = await request({ op: "update-policy" }, background);
    if (linuxManagedUpdater()) {
      // A read that started before the last confirmed switch is older than it: its answer is dropped here, its failure below.
      if (switches !== linuxPolicySwitches) return;
      const parsed = parseLinuxUpdatePolicy(policy);
      if (!parsed) throw new Error("request-unconfirmed");
      linuxPolicy = parsed.policy;
      linuxSchedule = parsed.schedule;
      autoUpdates = parsed.policy === "on" ? true : parsed.policy === "off" ? false : "unreadable";
      notifyUpdates = parsed.notify;
      return;
    }
    if (typeof policy.auto !== "boolean" && policy.auto !== "unknown") throw new Error("The automatic update preference is unavailable.");
    autoUpdates = policy.auto;
    notifyUpdates = typeof policy.notify === "boolean" ? policy.notify : undefined;
  } catch {
    if (linuxManagedUpdater()) {
      if (switches !== linuxPolicySwitches) return;
      linuxPolicy = "unknown";
      linuxSchedule = "unread";
    }
    autoUpdates = "unreadable";
  }
}
function appUpdaterConfigured(): boolean { return appUpdate !== undefined && appUpdate.phase !== "unconfigured"; }
const retryUnreadablePreference = preferenceRetry({ preference: () => autoUpdates, update: () => appUpdate, occupied: () => !appUpdaterConfigured() || appCheckRunning || manualCheckRunning || appApplyRunning || appMoveRunning,
  read: () => readUpdatePolicy(true).then(() => renderSettings()), apply: () => applyAppUpdate(false, true) });
function installerOnly(): boolean { return appUpdate?.phase === "unconfigured" && ["darwin", "win32"].includes(appPlatform); }
async function checkAppUpdates(manual = false): Promise<void> {
  if (appCheckRunning || appApplyRunning || appMoveRunning || (!manual && (manualCheckRunning || Date.now() < nextAppCheck))) return;
  appCheckRunning = true;
  renderSettings();
  let interval = APP_CHECK_RETRY;
  try {
    const switches = linuxPolicySwitches;
    const checked = acceptAppUpdate(await invoke<unknown>("app_update_check", { manual }), switches);
    if (!checked) return;
    // A completed check starts the move over: whatever stopped the last one may be fixed now.
    moveNext = "move"; moveReason = "";
    if (installerOnly() && appVersion) {
      await checkRelease();
      if (!releaseCheck?.failure) interval = APP_CHECK_INTERVAL;
    } else if (checked.phase === "unconfigured") interval = 86_400_000;
    else if (["current", "available", "ready"].includes(checked.phase)) interval = APP_CHECK_INTERVAL;
    if (checked.phase === "current" && (appliedUpdate?.phase === "failed" || appPlatform !== "linux" && appliedUpdate?.target !== appVersion)) appliedUpdate = undefined;
  } catch (error) {
    if (manual) throw error;
    if (linuxManagedUpdater()) {
      linuxRequestUnconfirmed = true;
      text("settings-message", linuxRequestMessage(error, "check"));
    } else text("settings-message", error instanceof Error ? error.message : String(error));
    return;
  } finally {
    nextAppCheck = Date.now() + interval;
    appCheckRunning = false;
    if (!manual) acknowledgedCheck = false;
    renderSettings();
  }
  // The preference read may wait for a request slot behind a long operation. It is not a check, so it must not make Check now
  // answer that one is already running; the automatic apply below still waits for it.
  if ((installerOnly() && appVersion) || appUpdaterConfigured()) { await readUpdatePolicy(); renderSettings(); }
  if (!manual && (appUpdate?.phase === "available" || occupiedUpdateReadyToRetry())) await applyAppUpdate(false, appliedUpdate?.phase === "failed");
}
let daemonVersion = "Unavailable";
let appPlatform = "";
let appArch = "";
let releaseAssets: { name: string; url: string }[] = [];
let releaseVersion: string | undefined;
let releaseLoading: string | undefined;
let releaseFailed: string | undefined;
let installerMessage: string | undefined;
let releaseCheck: ReleaseCheck | undefined;
/** How this Linux copy was installed, from the marker its own package carries, read once at startup. Undefined
 *  when it can't be told; linuxPackageRead says the read has happened. */
let linuxPackage: "deb" | "rpm" | undefined;
let linuxPackageRead = false;
async function readLinuxPackage(): Promise<void> {
  const format = await invoke<string | null>("linux_package_format").catch(() => null);
  linuxPackage = format === "deb" || format === "rpm" ? format : undefined;
  linuxPackageRead = true;
}
async function checkRelease(): Promise<void> {
  const result = await request({ op: "update-latest" }).catch((error: unknown) => ({ failure: `Cotal could not check for updates. ${error instanceof Error ? error.message : String(error)}`, checkedAt: Date.now() })) as ReleaseCheck;
  releaseCheck = result.failure && installerOnly() ? { ...result, version: releaseCheck?.version } : result;
  releaseFailed = undefined;
}
/** A Linux copy whose package format can't be told is never offered a guessed file. */
const UNKNOWN_INSTALL = "Cotal couldn't tell how it was installed";
function linuxFormatUnknown(): boolean { return appPlatform === "linux" && !appUpdaterConfigured() && linuxPackageRead && !linuxPackage; }
async function loadRelease(version: string): Promise<void> {
  if (releaseVersion === version || releaseLoading === version) return;
  releaseLoading = version;
  try { const result = await request({ op: "update-release", version }); releaseAssets = result.assets as { name: string; url: string }[]; releaseVersion = version; }
  catch (error) { releaseFailed = version; text("settings-message", error instanceof Error ? error.message : String(error)); }
  finally { releaseLoading = undefined; renderSettings(); }
}
function currentReleaseCheck(): ReleaseCheck | undefined {
  if (!releaseCheck || appUpdaterConfigured() || (appPlatform === "linux" && releaseCheck.checkedAt < Date.parse(updateStatus?.lastCheck ?? ""))) return;
  return releaseCheck;
}
function offeredVersion(): string | undefined { return appUpdaterConfigured() ? appUpdate?.version : currentReleaseCheck()?.version ?? updateStatus?.latest; }
async function openInstaller(): Promise<void> {
  const version = offeredVersion();
  if (!version) return;
  const endProgress = beginActionProgress(progressCopy.openBrowser);
  try {
    if (releaseVersion !== version && releaseFailed !== version) {
      const result = await request({ op: "update-release", version });
      releaseAssets = result.assets as { name: string; url: string }[];
      releaseVersion = version;
    }
    const link = installerLink(version, appPlatform, appArch, releaseVersion === version ? releaseAssets : [], linuxPackage);
    installerMessage = link.available ? "Opening the installer download in your browser." : linuxFormatUnknown() ? `${UNKNOWN_INSTALL}, so it opened the release page. Choose the .deb or .rpm there.` : releaseFailed === version ? "Cotal couldn't confirm the installer. Opening the release page." : "No installer for this platform is on this release. Opening its release page.";
    text("settings-last-check", installerMessage); announce(installerMessage, { again: true });
    await invoke("open_browser", { url: link.url });
  } catch (error) { installerMessage = error instanceof Error ? error.message : String(error); text("settings-last-check", installerMessage); announce(installerMessage, { again: true }); notice("The release could not be checked. Try again.", true); }
  finally { endProgress(); }
}
function openBrowser(url: string): Promise<void> {
  return showActionProgress(progressCopy.openBrowser, () => invoke("open_browser", { url }));
}
let dismissedUpdate = localStorage.getItem("dismissed-update") ?? undefined;
let trayUpdate: string | undefined;
let stopNames: ServiceLine[] | undefined;
let stopRefusal: ReturnType<typeof stopOutcomeView>;
let stopReviewGeneration = 0;
let servicePowerUnknown: "stop" | "start" | undefined;
function clearStopReview(): void {
  stopNames = undefined;
  stopRefusal = undefined;
  el("service-confirm-agents").replaceChildren();
}
/** A service that does not answer can still be stopped. */
function serviceStoppable(): boolean { return serviceStatus?.state === "ready" || servicePowerShown()?.stop === true; }
function renderServiceControls(): void {
  const canStop = serviceStoppable();
  const disabled = busy || loginActive || setupActive || appApplyRunning;
  const shown = servicePowerShown();
  const retry = stopRefusal?.action === "stop" ? stopRefusal : undefined;
  const reviewing = !!stopNames || !!retry;
  el("service-controls").hidden = servicePowerUnknown === "stop" || !reviewing;
  el("stop-service").hidden = servicePowerUnknown === "stop" || reviewing || (shown ? !shown.stop : !canStop);
  el("start-service").hidden = servicePowerUnknown !== undefined || reviewing || (shown ? !shown.start : true);
  el("service-stop-refusal").hidden = !retry;
  text("service-stop-refusal-copy", retry?.description ?? "");
  text("stop-service-retry", retry?.label ?? "");
  el<HTMLButtonElement>("stop-service-retry").disabled = disabled || !canStop;
  el("service-confirmation").hidden = !stopNames;
  el<HTMLButtonElement>("stop-service").disabled = disabled || !canStop;
  el<HTMLButtonElement>("start-service").disabled = disabled;
  el<HTMLButtonElement>("service-confirm").disabled = disabled;
  el<HTMLButtonElement>("service-cancel").disabled = disabled;
  el("service-stop-result").hidden = servicePowerUnknown !== "stop";
}
function renderSettings(skipPortraitLoad = false): void {
  void renderCommandLineNote(canShowCommandLineNote);
  const configured = stage === "finished" && !setupActive;
  syncViewTabs();
  if (!serviceStatus) running.render();
  renderApps();
  renderServiceControls();
  renderServiceManagement(activeView === "view-settings", serviceStatus, skipPortraitLoad, stopRefusal?.action === "none" ? stopRefusal.description : undefined);
  const offered = offeredVersion();
  const release = currentReleaseCheck();
  const notify = installerOnly() ? notifyUpdates ?? updateStatus?.notify ?? false : updateStatus?.notify;
  const channel = release?.version || installerOnly() ? "desktop" : updateStatus?.channel;
  const releaseRow = release && releaseUpdateRow(release, appVersion ?? "", offered);
  const serviceInstall = appUpdaterConfigured() ? undefined : daemonInstallResult(updateStatus);
  const latest = appVersion ? appUpdaterConfigured() ? appUpdateNotice(appUpdate!, dismissedUpdate, appPlatform) : updateNotice({ notify, channel, latest: offered }, appVersion, dismissedUpdate) : undefined;
  const noticeAllowed = configured || (initialized && installerOnly() && !setupActive && Boolean(release?.version));
  const nextTray = noticeAllowed ? latest : undefined;
  if (isTauri() && nextTray !== trayUpdate) { trayUpdate = nextTray; void invoke("set_update_notice", { version: nextTray ?? null }).catch(error => notice(String(error), true)); }
  const activation = activationLine(), progress = updateProgress();
  el("update-banner").hidden = !noticeAllowed || activeView === "view-settings" || !latest || !!activation || !!progress || updateStillClosing(appliedUpdate);
  text("settings-computer", savedComputerName);
  text("settings-versions", `App ${nativeAppVersion ?? "Unavailable"} · Service ${daemonVersion}`);
  el("release-notes").hidden = !nativeAppVersion;
  const applied = activation ?? continuityLoss(appliedUpdate) ?? (appliedUpdate && updateDone(appliedUpdate) ? `Updated to Cotal ${appliedUpdate.target}.` : appliedUpdateSummary(appliedUpdate, appVersion, serviceStatus, autoUpdates, statusReadDone, appPlatform));
  // While setup is interrupted after it stopped partway, the recovery card says this with its button.
  const onCard = problem === "SETUP_INTERRUPTED" && stoppedPartwayRecovery(stoppedUpdate, appUpdate, reinstallRunning) !== undefined;
  el("applied-update").hidden = !applied || onCard || !!progress;
  text("applied-update", applied ?? "");
  // The code-24 row carries its one action with it, on the screen that shows it (rule 0).
  const receiptFailed = appliedUpdate?.phase === "failed" || appliedUpdate?.phase === "installed" && appPlatform !== "linux" && appVersion !== appliedUpdate.target;
  const retryUpdate = receiptFailed && Boolean(appUpdate?.version && ["available", "ready", "failed"].includes(appUpdate.phase));
  // While setup runs the app's own version is not known yet, so a missing version is not a mismatch to repair.
  el("applied-update-retry").hidden = !applied || onCard || !receiptFailed || problem === "SETUP_RUNNING";
  text("applied-update-retry", retryUpdate ? "Try again" : "Download installer");
  el("applied-update-retry").dataset.action = retryUpdate ? "retry" : "installer";
  const checking = manualCheckRunning || (appCheckRunning && acknowledgedCheck);
  const moveRequired = appPlatform === "darwin" && appUpdaterConfigured() && appUpdate?.moveRequired === true;
  const linuxManaged = linuxManagedUpdater();
  const selfUpdating = appUpdaterConfigured() && ["darwin", "win32"].includes(appPlatform);
  const phase = appUpdate?.phase;
  const stoppedInSettings = appPlatform === "win32" && problem === "SETUP_INTERRUPTED" ? stoppedPartwayRecovery(stoppedUpdate, appUpdate, reinstallRunning) : undefined;
  // The Windows installer's own line names programs, processes and commands: it stands under Details only.
  const setupDetail = appPlatform === "win32" && !updateDone(appliedUpdate) ? appliedUpdate?.reason ?? (stoppedInSettings && stoppedUpdate?.reason) : undefined;
  const downloadFailure = appUpdate?.phase === "download-failed" ? appUpdateSummary(appUpdate, autoUpdates, appPlatform) : undefined;
  const downloadFailed = downloadFailure !== undefined;
  // The row carries its one action with it when the updater's record says the new service never answered: the Repair Home opens. Home shows no
  // banner in that state, so the row offers Repair only: the install and move buttons are hidden until the record clears, and Check now, which only
  // reads the update feed again and is not what is wrong, is hidden too. (A failed download hides it the same way.)
  const repairInRow = appUpdaterConfigured() && serviceNotConfirmed(appliedUpdate) && restartWaitProgress(appliedUpdate, serviceStatus, undefined, statusReadDone)?.failed === true;
  const canUpdate = !moveRequired && Boolean(appUpdate?.version) && (linuxManaged ? appUpdate!.phase === "available" : selfUpdating && ["available", "ready", "failed", "download-failed"].includes(appUpdate!.phase));
  el("restart-update").hidden = !stoppedInSettings && (!canUpdate || repairInRow);
  // The pause's one way out: an administrator's install, through its own request, never the Update button's apply.
  const resolve = linuxManaged && appUpdate ? linuxResolveAction(appUpdate) : undefined;
  el("resolve-update").hidden = !resolve || appApplyRunning;
  // After setup found Cotal still closing, or stopped partway, running the same update again is the one fix (rule 0).
  const restartLabel = linuxManaged ? "Update" : downloadFailed ? "Retry download" : updateStillClosing(appliedUpdate) || phase === "failed" ? "Try again" : updateStoppedPartway(appliedUpdate) ? "Install again" : phase === "ready" ? "Restart to update" : "Download update";
  for (const id of ["restart-update", "update-restart"]) text(id, pressedLabel ?? restartLabel);
  if (stoppedInSettings) text("restart-update", stoppedInSettings.label);
  // Settings and the banner offer the same move step: Move to Applications, then Open Cotal from Applications once
  // a copy is already there, Check again or Download installer when that is the step, and nothing when the refusal
  // has no step this window can take. Its reason stays on the banner in every case.
  const moveShown = moveRequired && moveNext !== "none";
  const moveLabel = MOVE_LABELS[moveNext];
  el("move-update").hidden = !moveShown || repairInRow;
  for (const id of ["move-update", "update-move"]) text(id, moveLabel);
  const preparing = selfUpdating && appUpdate?.phase === "preparing";
  const bannerAction = moveRequired ? moveShown ? "move" : undefined : canUpdate ? "restart" : (selfUpdating || linuxManaged) && !preparing ? undefined : "download";
  const receiptInRow = !linuxManaged && (canUpdate && (updateStillClosing(appliedUpdate) || updateStoppedPartway(appliedUpdate) && phase !== "failed") || appliedUpdate?.phase === "failed" && (appliedUpdate.code === 20 || /^Setup code 20:/.test(appliedUpdate.reason ?? "")));
  const unconfirmedService = serviceNotConfirmed(appliedUpdate) && serviceStatus?.version !== appliedUpdate?.target;
  const serviceLine = !progress ? activation : !progress.failed && !unconfirmedService && appliedUpdate?.phase === "installed"
    && appUpdate?.phase !== "installing" && appUpdate?.phase !== "downloading" ? progress.text : undefined;
  const homeSummary = bannerAction === "restart" && !receiptInRow && !unconfirmedService ? homeAppUpdateSummary(appUpdate!, autoUpdates, pressedLabel ?? restartLabel, appPlatform) : undefined;
  text("update-banner-copy", !latest ? "" : bannerMoving ? "Moving Cotal to Applications…" : preparing ? "The newest release is still being prepared." : downloadFailure ?? (selfUpdating && phase === "downloading" ? `Cotal ${latest} is downloading.` : moveRequired && moveReason ? `Cotal ${latest} is available. ${moveReason}` : moveShown ? `Cotal ${latest} is available. ${moveNext === "open" ? "Open Cotal from Applications" : "Move Cotal to Applications"} to update it.` : homeSummary ?? `Cotal ${latest} is available.`));
  el("update-restart").hidden = bannerAction !== "restart";
  el("update-move").hidden = bannerAction !== "move";
  el("update-download").hidden = bannerAction !== "download";
  const updateActionBusy = busy || loginActive || setupActive || appApplyRunning || appMoveRunning || appCheckRunning || manualCheckRunning;
  for (const id of ["restart-update", "move-update", "update-restart", "update-move", "applied-update-retry"]) el<HTMLButtonElement>(id).disabled = updateActionBusy;
  if (stoppedInSettings) {
    el<HTMLButtonElement>("restart-update").disabled ||= stoppedInSettings.busy;
    text("settings-update-summary", stoppedInSettings.description);
    delete el("settings-update-summary").dataset.updateState;
  } else if (checking) {
    text("settings-update-summary", acknowledgedCheck ? "Already checking for updates…" : "Checking for updates…");
    el("settings-update-summary").dataset.updateState = "checking";
  } else if (pressedLabel !== undefined && appUpdate?.phase !== "downloading" && appUpdate?.phase !== "installing") {
    text("settings-update-summary", progressCopy.applyUpdate);
    el("settings-update-summary").dataset.updateState = "installing";
  } else if (appRetryRunning) renderAppUpdate(el("settings-update-summary"), appUpdate!, autoUpdates, true, appPlatform);
  else if (serviceLine && !receiptInRow) {
    text("settings-update-summary", serviceLine);
    delete el("settings-update-summary").dataset.updateState;
  } else if (appUpdaterConfigured()) {
    // The updater started the new service and it never answered: Settings says what Home says, and the update view's own
    // message stays out of it.
    if (unconfirmedService) {
      text("settings-update-summary", restartWaitProgress(appliedUpdate, serviceStatus, undefined, statusReadDone)?.text ?? "");
      el("settings-update-summary").dataset.updateState = "service-not-confirmed";
    } else if (receiptInRow) {
      text("settings-update-summary", appliedUpdateSummary(appliedUpdate, appVersion, serviceStatus, autoUpdates, statusReadDone, appPlatform) ?? "");
      el("settings-update-summary").dataset.updateState = appUpdate!.phase;
    } else if (setupDetail && appliedUpdate?.phase === "failed" && ["idle", "available", "ready"].includes(phase ?? "")) {
      text("settings-update-summary", appliedUpdateSummary(appliedUpdate, appVersion, serviceStatus, autoUpdates, statusReadDone, appPlatform) ?? "");
      delete el("settings-update-summary").dataset.updateState;
    } else renderAppUpdate(el("settings-update-summary"), appUpdate!, autoUpdates, false, appPlatform);
  }
  else {
    text("settings-update-summary", serviceInstall ? updateSummary(updateStatus, appVersion ?? "")
      : releaseRow?.summary ?? (updateStatus ? updateSummary(updateStatus, appVersion ?? "") : appVersion ? `Version ${appVersion}` : ""));
    delete el("settings-update-summary").dataset.updateState;
  }
  const checkedAt = appUpdaterConfigured() ? appUpdate?.checkedAt === undefined ? undefined : new Date(appUpdate.checkedAt).toISOString() : updateStatus?.lastCheck;
  el("settings-last-check").hidden = !!stoppedInSettings && !installerMessage;
  text("settings-last-check", stoppedInSettings && !installerMessage ? "" : (downloadFailed ? undefined : installerMessage) ?? releaseRow?.lastCheck ?? lastChecked(checkedAt));
  const settingsMessage = el("settings-message").textContent;
  if ((!busy && !loginActive && !setupActive && settingsMessage === busyCheckMessage) ||
      (!appApplyRunning && !appMoveRunning && settingsMessage === updatingCheckMessage)) text("settings-message", "");
  const policy = updatePolicy(installerOnly() ? "desktop" : updateStatus?.channel, appPlatform, appUpdaterConfigured());
  text("update-preference-label", policy.label);
  const choiceLost = appUpdaterConfigured() && !linuxManaged && autoUpdates === "unknown";
  el("update-preference-on").hidden = !choiceLost;
  el<HTMLButtonElement>("update-preference-on").disabled = busy;
  text("update-policy", choiceLost ? "Cotal couldn't read your automatic update setting, so it isn't installing updates by itself." : linuxManaged
    ? linuxScheduleDescription(linuxSchedule)
    : appUpdate?.phase === "unconfigured" ? updateStatus?.channel === "npm" ? `${policy.description} This build updates through the installer.` : "Cotal tells you here when a new version is out. This build updates through the installer." : policy.description);
  const preference = el<HTMLInputElement>("update-preference");
  const notifyUnknown = installerOnly() && notifyUpdates === undefined && updateStatus?.notify === undefined;
  const effectiveLinuxPolicy: LinuxUpdatePolicy | undefined = linuxManaged ? (linuxPolicy ?? (autoUpdates === true ? "on" : autoUpdates === false ? "off" : "unknown")) : undefined;
  const unknownPreference = (appUpdaterConfigured() && (linuxManaged ? effectiveLinuxPolicy === "unknown" : typeof autoUpdates !== "boolean")) || notifyUnknown;
  preference.checked = appUpdaterConfigured() ? (linuxManaged ? effectiveLinuxPolicy === "on" : autoUpdates === true) : policy.label === "Install updates automatically" ? updateStatus?.automatic === true : notify !== false;
  preference.disabled = busy || unknownPreference || (installerOnly() && appCheckRunning);
  el("update-preference-switch").hidden = unknownPreference;
  el("update-repair").hidden = (!repairInRow && serviceInstall?.kind !== "setup-incomplete") || checking;
  el<HTMLButtonElement>("update-repair").disabled = busy;
  text("check-updates", linuxManaged
    ? linuxNeedsCheckAgain(appUpdate, effectiveLinuxPolicy, linuxRequestUnconfirmed) ? "Check again" : "Check now"
    : appUpdaterConfigured() && autoUpdates === "unreadable" ? "Check again" : "Check now");
  el("check-updates").hidden = !!serviceInstall || !!stoppedInSettings || (downloadFailed && Boolean(canUpdate)) || (repairInRow && !checking);
  el("update-release-page").hidden = serviceInstall?.kind !== "stopped";
  el<HTMLButtonElement>("update-release-page").disabled = updateActionBusy;
  const resultDetail = serviceInstall ? updateStatus?.lastResult : setupDetail;
  el("update-result-details").hidden = !resultDetail;
  if (!resultDetail) el<HTMLDetailsElement>("update-result-details").open = false;
  text("update-result-detail", resultDetail ?? "");
  const available = appVersion && newerVersion(offered, appVersion);
  // The installer list is read only where a download button can be shown.
  const showInstaller = !serviceInstall && !moveRequired && !linuxManaged && (!selfUpdating || preparing) && Boolean(available);
  if (showInstaller && offered && releaseVersion !== offered && !releaseLoading && releaseFailed !== offered) void loadRelease(offered);
  const download = offered && (releaseVersion === offered || releaseFailed === offered) ? installerLink(offered, appPlatform, appArch, releaseVersion === offered ? releaseAssets : [], linuxPackage) : undefined;
  for (const id of ["update-download", "settings-download"]) { text(id, download?.label ?? "Checking release…"); el<HTMLButtonElement>(id).disabled = !download; }
  el("settings-download-row").hidden = !showInstaller;
  text("settings-download-copy", !available ? "" : linuxFormatUnknown() ? `${UNKNOWN_INSTALL}, so the release page lists every download.` : `Version ${offered}. Installer availability is checked when opened.`);
  // Only a reason the person needs is shown beside the button; the version is already in the row above.
  el("settings-download-copy").toggleAttribute("data-reason", Boolean(available) && linuxFormatUnknown());
  renderAccountActions();
  const provider = accountProvider();
  const account = settingsAccount(provider);
  text("settings-account", [accountHost(provider), shownAccountLabel(account?.label, undefined)].filter(Boolean).join(" · "));
  el("settings-panel").classList.toggle("confirming-account", !!pendingAccountAction);
  el("settings-panel").classList.toggle("account-outcome-view", accountOutcomeOpen);
  const hasOutcomeAction = accountOutcomeOpen && !!accountOutcomeRetry && accountOutcomeAction.kind !== "none";
  el("account-outcome-retry").hidden = !hasOutcomeAction;
  renderLocalAccessRecovery(hasOutcomeAction && accountOutcomeAction.kind === "check-access" && !!accountOutcomeAction.localFile, busy || loginActive);
  if (accountOutcomeAction.kind !== "none") text("account-outcome-retry", accountOutcomeAction.label);
  el("account-outcome-back").hidden = !accountOutcomeOpen || hasOutcomeAction;
  text("account-outcome-back", accountOutcomeDoneLabel ? "Done" : "Back to Settings");
  el("account-outcome-details").hidden = !accountOutcomeOpen || !accountOutcomeDetail;
  text("account-outcome-detail", accountOutcomeDetail);
  el("account-outcome").hidden = !accountOutcomeOpen;
}
type LogoutAction = { kind: "logout"; provider: string; localFile?: LogoutFile; reviewed?: ReviewedLogout; accessFixed?: true };
type AccessAction = { kind: "fix-access"; provider: string; targets: readonly AccessTarget[]; localFile: LogoutFile };
type DisconnectAction = { kind: "disconnect"; provider: string; spaces: string[]; reviews?: DisconnectReview[] };
type AccountAction = LogoutAction | AccessAction | DisconnectAction;
let pendingAccountAction: AccountAction | undefined;
let accountOutcomeOpen = false, accountOutcomeDetail = "", accountOutcomeRetry: LogoutAction | undefined;
let accountOutcomeAction: LogoutRecoveryAction = { kind: "retry", label: "Try again" };
let accountOutcomeDoneLabel = false;
const signedOutProviders = new Set<string>();
let signedInProviders: string[] = [], signedInProvidersKnown = false;
let settingsProvider: string | undefined;
function accountProvider(): string | undefined { return settingsProvider ?? signedInProvider ?? providers.get(selectedSpace()) ?? computerAccount?.idpUrl ?? (signedInProviders.length === 1 ? signedInProviders[0] : undefined); }
function settingsAccount(provider: string | undefined): ComputerAccount | undefined {
  return (serviceStatus?.account as { accounts?: ComputerAccount[] } | undefined)?.accounts?.find(item => sameProvider(item.idpUrl, provider))
    ?? (sameProvider(computerAccount?.idpUrl, provider) ? computerAccount : undefined);
}
function disconnectSpaces(provider: string | undefined): string[] {
  const account = serviceStatus?.account as ComputerAccount | undefined;
  const identified = new Map<string, string | null>(providers);
  for (const row of account?.spaces ?? []) if (row.provider !== undefined) identified.set(row.space, row.provider);
  return disconnectSpacesForProvider(provider, settingsAccount(provider), connections, identified);
}
function signedInAccountProvider(): string | undefined {
  const provider = accountProvider();
  if (!provider || [...signedOutProviders].some(item => sameProvider(item, provider))) return undefined;
  if (signedInProvidersKnown) return signedInProviders.some(item => sameProvider(item, provider)) ? provider : undefined;
  return sameProvider(signedInProvider, provider) || (sameProvider(computerAccount?.idpUrl, provider) && computerAccount?.mode === "account") ? provider : undefined;
}
function renderAccountActions(): void {
  const blocked = busy || loginActive || !!pendingAccountAction;
  const candidates = signedInProviders.filter(provider => ![...signedOutProviders].some(item => sameProvider(item, provider)));
  const select = el<HTMLSelectElement>("settings-account-picker");
  const selected = accountProvider();
  select.parentElement!.hidden = candidates.length < 2;
  el("settings-account").hidden = candidates.length > 1;
  select.disabled = blocked;
  if (candidates.length > 1) {
    settingsProvider = candidates.find(provider => sameProvider(provider, selected)) ?? candidates[0];
    const labels = accountPickerLabels(candidates.map(provider => ({ provider, host: accountHost(provider), label: settingsAccount(provider)?.label })));
    const options = candidates.map((provider, index) => new Option(labels[index], provider));
    if (JSON.stringify(options.map(option => [option.value, option.text])) !== JSON.stringify([...select.options].map(option => [option.value, option.text]))) select.replaceChildren(...options);
    select.value = settingsProvider!;
  } else if (settingsProvider && !candidates.some(provider => sameProvider(provider, settingsProvider))) settingsProvider = candidates[0];
  const signedIn = !!signedInAccountProvider();
  const spaceCount = disconnectSpaces(accountProvider()).length;
  text("settings-spaces", signedIn ? (spaceCount ? `Signed in · ${spaceCount} ${spaceCount === 1 ? "space" : "spaces"}` : "Signed in") : "");
  el("settings-spaces").hidden = !signedIn;
  const account = settingsAccount(accountProvider());
  const message = account?.mode === "account" ? account.message : undefined;
  text("settings-account-message", message ?? "");
  el("settings-account-message").hidden = !message;
  el<HTMLButtonElement>("settings-signout").disabled = blocked || !signedIn;
  el<HTMLButtonElement>("settings-disconnect").disabled = blocked || !spaceCount;
  el<HTMLButtonElement>("settings-repair").disabled = busy;
  renderAccountConfirmation(pendingAccountAction, busy, loginActive);
}
async function adoptTerminalCommand(): Promise<void> {
  try {
    const result = await request({ op: "command-line" });
    const blocked = Array.isArray(result.launchers) && result.launchers.some(launcher => launcher?.state === "service-runs-from-copy");
    text("settings-repair-copy", blocked ? "Another Cotal installation on this computer runs the background service. Repair shows what stops before it moves the service and the cotal command to this app." : "Check the background service, your sign-in and your spaces, and fix what Repair can.");
  } catch (error) { console.warn("Desktop launcher adoption:", error); }
}
function closeAccountConfirmation(): void {
  if (busy) return;
  const pending = pendingAccountAction;
  if (pending?.kind === "logout" && pending.accessFixed) {
    finishLogoutRead(pending, { summary: accessRestored, detail: "", action: { kind: "none" } }); return;
  }
  const trigger = pendingAccountAction?.kind === "disconnect" ? "settings-disconnect" : "settings-signout";
  pendingAccountAction = undefined; renderSettings();
  if (!el<HTMLButtonElement>(trigger).disabled) el(trigger).focus();
  else el("settings-title").focus();
}
function clearAccountOutcomeState(): void {
  text("account-outcome", "");
  accountOutcomeOpen = false;
  accountOutcomeDetail = "";
  accountOutcomeRetry = undefined;
  accountOutcomeAction = { kind: "retry", label: "Try again" };
  accountOutcomeDoneLabel = false;
  el<HTMLDetailsElement>("account-outcome-details").open = false;
}
async function confirmDisconnect(previous?: DisconnectAction, fresh?: { space: string; refusal: DaemonRefusal }): Promise<void> {
  if (busy || loginActive) return;
  const provider = previous?.provider ?? accountProvider();
  if (!provider) return;
  const eligible = disconnectSpaces(provider);
  const spaces = previous ? previous.spaces.filter(space => eligible.includes(space)) : eligible;
  if (!spaces.length) return;
  clearAccountOutcomeState();
  const target: DisconnectAction = { kind: "disconnect", provider, spaces };
  pendingAccountAction = target;
  text("account-confirm-title", `Disconnect this computer from ${accountHost(provider)}?`);
  const copy = [fresh && changedDisconnect, "Disconnect these spaces from this computer, one at a time. You can connect them again later; the space owner will be asked to approve this computer again. This computer stays in your dashboard."].filter(Boolean).join(" ");
  text("account-confirm-copy", copy);
  el("account-confirm-spaces").setAttribute("aria-label", "Spaces to disconnect");
  const item = (space: string, stops = "") => {
    const label = spaceName(space);
    return Object.assign(document.createElement("li"), { textContent: [label !== space ? `${label} (${space})` : space, stops].filter(Boolean).join(": ") });
  };
  el("account-confirm-spaces").replaceChildren(...spaces.map(space => item(space)));
  text("account-confirm", "Disconnect listed spaces");
  renderSettings(); el(fresh ? "account-confirm-title" : "account-cancel").focus();
  try {
    const reviews = await Promise.all(spaces.map(async space => {
      const offered = space === fresh?.space ? fresh.refusal.review : undefined;
      return readDisconnectReview(offered ?? await request({ op: "service-disconnect-review", space }), space);
    }));
    if (pendingAccountAction !== target) return;
    target.reviews = reviews;
    const rows = reviews.map(review => item(review.space, disconnectAgentsCopy(review)));
    el("account-confirm-spaces").replaceChildren(...rows);
    renderSettings(); announce([copy, ...rows.map(row => row.textContent)].join(" "), { again: true });
  } catch (error) {
    if (pendingAccountAction !== target) return;
    pendingAccountAction = undefined; accountOutcomeOpen = true;
    text("account-outcome", disconnectReviewFailure(error)); renderSettings(); el("account-outcome").focus();
  }
}
function showLogoutOutcome(target: LogoutAction, out: ReturnType<typeof logoutOutcome>): void {
  accountOutcomeAction = out.action;
  accountOutcomeRetry = out.action.kind === "none" ? undefined : target;
  accountOutcomeDoneLabel = out.action.kind === "none";
  accountOutcomeDetail = out.detail;
  text("account-outcome", out.summary);
  accountOutcomeOpen = true;
}
async function confirmLogout(provider = signedInAccountProvider(), localFile?: LogoutFile, refused?: { reviewed: ReviewedLogout; review: unknown }, afterAccess = false): Promise<void> {
  if (!provider || busy || loginActive || activeView !== "view-settings") return;
  clearAccountOutcomeState();
  const target: LogoutAction = { kind: "logout", provider, localFile, ...(afterAccess ? { accessFixed: true } : {}) };
  pendingAccountAction = target;
  const warning = openLogoutQuestion(accountHost(provider), !!localFile, !!refused);
  renderSettings(); el(refused ? "account-confirm-title" : "account-cancel").focus();
  try {
    const raw = refused?.review ?? await request(logoutReviewRequest(target));
    if (pendingAccountAction !== target) return;
    const review = reviewFor(raw, target);
    const changed = refused && changedLogoutAccount(refused.reviewed, review);
    if (changed) {
      finishLogoutRead(target, { summary: changed, detail: "", action: { kind: "none" } });
      await spaces(false).catch(() => undefined); await refresh();
      return;
    }
    const copy = warning + logoutReviewCopy(review, localFile, spaceName);
    text("account-confirm-copy", copy);
    target.reviewed = reviewedLogout(review);
    renderSettings(); announce(copy, { again: true });
  } catch (error) {
    if (pendingAccountAction !== target) return;
    const outcome = logoutOutcome(error, spaceName, true, !!localFile);
    const targets = !localFile && accessTargets(error, appPlatform);
    if (targets && outcome.action.kind === "local-only") showAccessQuestion({ kind: "fix-access", provider, targets, localFile: outcome.action.file }, afterAccess ? accessMore : "");
    else finishLogoutRead(target, outcome);
  }
}
function finishLogoutRead(target: LogoutAction, outcome: ReturnType<typeof logoutOutcome>): void { pendingAccountAction = undefined; showLogoutOutcome(target, outcome); renderSettings(); el("account-outcome").focus(); }
function showAccessQuestion(target: AccessAction, lead: string): void {
  pendingAccountAction = target;
  const copy = openAccessQuestion(target.targets, lead);
  renderSettings(); el(lead ? "account-confirm-title" : "account-cancel").focus(); announce(copy, { again: true });
}
async function fixLogoutAccess(target: AccessAction): Promise<void> {
  const end = beginActionProgress("Fixing access…", "account-confirm-copy");
  busy = true; refreshGeneration++; buttons(); renderSettings(); el("account-confirm-title").focus();
  let summary: string | undefined, refusal: unknown;
  try { summary = accessResultCopy(await request({ op: "logout-repair", idp: target.provider, targets: target.targets }), target.targets); }
  catch (error) { refusal = error; summary = accessFailureCopy(error); }
  finally { end(); busy = false; refreshGeneration++; }
  if (activeView !== "view-settings") { pendingAccountAction = undefined; buttons(); return; }
  const fresh = refusal instanceof DaemonRefusal && refusal.code === "REVIEW_REQUIRED" && accessTargets(refusal, appPlatform);
  const logout: LogoutAction = { kind: "logout", provider: target.provider };
  if (fresh) showAccessQuestion({ ...target, targets: fresh }, accessChanged);
  else if (summary === undefined) void confirmLogout(target.provider, undefined, undefined, true);
  else if (refusal instanceof DaemonRefusal && refusal.code === "UNKNOWN_OP") finishLogoutRead(logout, logoutOutcome(refusal, spaceName, true, false));
  else finishLogoutRead(logout, { summary, detail: "", action: { kind: "check-access", label: "Check again", ...(refusal === undefined ? { localFile: target.localFile } : {}) } });
  buttons();
}
function recordSignedOut(target: AccountAction, spaces: readonly unknown[]): void {
  signedOutProviders.add(canonicalProvider(target.provider));
  if (sameProvider(signedInProvider, target.provider)) signedInProvider = undefined;
  for (const space of spaces) if (typeof space === "string") {
    connections.delete(space); instances.delete(space); applicationRefusals.delete(space);
  }
}
async function runAccountAction(): Promise<void> {
  const target = pendingAccountAction;
  const reviewed = target?.kind === "logout" ? target.reviewed : undefined;
  if (!target || busy || loginActive || target.kind === "logout" && !reviewed || target.kind === "disconnect" && !target.reviews) return;
  if (target.kind === "fix-access") { await fixLogoutAccess(target); return; }
  const endProgress = beginActionProgress(target.kind === "disconnect" ? progressCopy.disconnectAccount : target.localFile ? progressCopy.signOutLocal : progressCopy.signOut);
  busy = true; refreshGeneration++; buttons(); renderSettings();
  el("account-confirm-title").focus();
  const outcomes: string[] = [];
  const targetSpaces = target.kind === "disconnect" ? target.spaces : reviewed?.spaces.map(row => row.space) ?? [];
  const spaceLabels = new Map(targetSpaces.map(space => [space, spaceName(space)]));
  const spaceLabel = (space: string): string => spaceLabels.get(space) ?? space;
  const acknowledged = new Set<string>();
  let catalogRefreshed = false;
  let signedOutSuccess = false, logoutNotice = "", rereview: DaemonRefusal | undefined, failure: ReturnType<typeof logoutOutcome> | undefined;
  let changedSpace: string | undefined;
  try {
    if (target.kind === "logout" && reviewed) {
      try {
        const result = await request(logoutRequest(target, reviewed));
        if (result.localLoginCleared === false) outcomes.push("You're still signed in. Cotal kept the newer sign-in.");
        else {
          if (result.localLoginCleared !== true && result.localLogin !== "absent") throw new Error("Sign-out was not confirmed. Refresh and check before retrying.");
          logoutNotice = target.localFile ? localOnlyLogoutNotice(result) : conversationLogoutNotice(result, accountHost(target.provider));
          const signedOutSpaces = target.localFile && Array.isArray(result.disconnectedSpaces) ? result.disconnectedSpaces : targetSpaces;
          recordSignedOut(target, signedOutSpaces);
          signedOutSuccess = true;
        }
      } catch (error) {
        if (error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED") { rereview = error; return; }
        const partial = error instanceof DaemonRefusal && error.code === "OPERATION_PARTIAL" && Array.isArray(error.changed)
          && error.changed.some(change => change?.kind === "local-login" && change.cleared === true && sameProvider(change.idp, target.provider));
        if (partial) recordSignedOut(target, targetSpaces);
        failure = partial
          ? { summary: "You’re signed out on this computer. Cotal still has to clean up after some of your spaces.", detail: "", action: { kind: "repair", label: "Repair" } as const }
          : logoutOutcome(error, spaceName, false, !!target.localFile);
        outcomes.push(failure.summary);
      }
    } else if (target.kind === "disconnect" && target.reviews) {
      for (const review of target.reviews) {
        const { space } = review;
        if (!disconnectSpaces(target.provider).includes(space)) continue;
        try {
          const result = await request({ op: "service-disconnect", space, provider: target.provider, reviewed: reviewedDisconnect(review, true) });
          if (result.state !== "disconnected" || launchReady(result.manager)) throw new Error(typeof result.message === "string" ? result.message : `Disconnect not confirmed (${typeof result.state === "string" ? result.state : "unknown status"}).`);
          acknowledged.add(space);
          outcomes.push(`${spaceLabel(space)}: service reports disconnected; checking current status.`);
        } catch (error) {
          if (error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED") { rereview = error; changedSpace = space; break; }
          outcomes.push(`${spaceLabel(space)}: ${error instanceof Error ? error.message : String(error)}`);
            if (error instanceof DaemonRefusal && error.code === "DISCONNECT_ACCOUNT_CHANGED") break;
        }
        text("account-outcome", outcomes.join("\n"));
      }
    }
    endProgress();
    try { await spaces(false); catalogRefreshed = true; } catch (error) { if (target.kind !== "logout") outcomes.push(`Space refresh: ${error instanceof Error ? error.message : String(error)}`); }
    await refresh();
    // Replace progress-only rows with the final observation, keeping operation errors.
    for (const space of acknowledged) {
      const index = outcomes.indexOf(`${spaceLabel(space)}: service reports disconnected; checking current status.`);
      if (index >= 0) outcomes.splice(index, 1);
    }
    if (target.kind === "disconnect" && ready) {
      for (const space of target.spaces) {
        const row = settingsAccount(target.provider)?.spaces.find(item => item.space === space);
        try {
          const service = await request({ op: "service-status", space });
          if (!["disconnected", "not-requested"].includes(String(service.state)) || launchReady(service.manager) || (service.manager as { registrationCleanup?: unknown } | undefined)?.registrationCleanup || observedReadySpaces.includes(space) || row?.desired || (row && !["removed on this computer", "disconnected", "not-requested"].includes(row.observed))) {
            outcomes.push(`${spaceLabel(space)}: refreshed status does not confirm removal. Disconnect is incomplete.`);
          } else {
            connections.delete(space); instances.delete(space); applicationRefusals.delete(space);
            if (selectedSpace() === space) connection = { space, state: "disconnected" };
            if (acknowledged.has(space) && catalogRefreshed) outcomes.push(`${spaceLabel(space)}: disconnected.`);
            else if (!catalogRefreshed) outcomes.push(`${spaceLabel(space)}: service is disconnected, but account refresh failed. Full removal is not confirmed.`);
            else outcomes.push(`${spaceLabel(space)}: currently disconnected, but the requested operation was not confirmed.`);
          }
        } catch (error) { outcomes.push(`${spaceLabel(space)}: refresh could not confirm removal. ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    if (!ready && target.kind !== "logout") {
      for (const space of acknowledged) outcomes.push(`${spaceLabel(space)}: service reported disconnected, but current removal status is unverified.`);
      outcomes.push("Current status could not be refreshed. Check the connection before retrying.");
    }
  } catch (error) {
    outcomes.push(`The operation could not be fully verified. ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    endProgress();
    busy = false; refreshGeneration++; pendingAccountAction = undefined;
    if (rereview && target.kind === "logout" && reviewed) {
      selectView("view-settings");
      void confirmLogout(target.provider, target.localFile, { reviewed, review: rereview.review }, target.accessFixed);
    } else if (rereview && changedSpace && target.kind === "disconnect") {
      selectView("view-settings");
      void confirmDisconnect({ ...target, spaces: target.spaces.filter(space => !acknowledged.has(space)) }, { space: changedSpace, refusal: rereview });
    } else if (signedOutSuccess) {
      if (computerAccount?.mode !== "signed-out" && (!computerAccount?.idpUrl || sameProvider(computerAccount.idpUrl, target.provider))) {
        computerAccount = { idpUrl: target.provider, mode: "signed-out", hostSupport: "unknown", spaces: [] };
        running.observe(computerAccount, true);
        running.render();
      }
      clearAccountOutcomeState(); listOpened = true;
      selectView("view-connection"); buttons(); showStage("finished", true); el("connection-title").focus({ preventScroll: true });
      if (logoutNotice) notice(logoutNotice);
    } else {
      if (failure && target.kind === "logout") showLogoutOutcome(target, failure);
      text("account-outcome", outcomes.join("\n")); accountOutcomeOpen = true;
      buttons(); renderSettings(); el("account-outcome").focus();
    }
  }
}
let upgradeNeeded = false;
let nextServiceUpdate = 0;
let busy = false;
let rowOperation: { space: string; label: string } | undefined;
let loginActive = false;
let endSignInProgress: (() => void) | undefined;
let setupActive = false;
let approval: string | undefined;
let requestedSpace: string | undefined;
let linked = false;
let customHost = false;
let editing = false;
let completedSetup = false;
let observedReadySpaces: string[] = [];
/** Why each space's Manager lost its connection, in the plain words the daemon reports. */
const managerReasons = new Map<string, string>();
let poll: ReturnType<typeof setTimeout> | undefined;
let watchReconnect: ReturnType<typeof setTimeout> | undefined;
let windowHidden = false;
const canShowCommandLineNote = () => initialized && !windowHidden && activeView === "view-connection" && !updateProgress();
let tickRunning = false;
let lastTickAt = 0;
let watchActive = false;
let watchStarting = false;
let watchMode = "";
function setWatchMode(mode: string): void {
  watchMode = mode;
  document.documentElement.dataset.watchMode = mode;
}
let connection: { space: string; state: string } | undefined;
let refreshGeneration = 0;
const accountSpaces = new Map<string, AccountSpace>();
const spaceName = (id: string) => shownSpaceLabel(accountSpaces.get(id)?.label, id);
let signedInProvider: string | undefined;
let computerAccount: ComputerAccount | undefined;
const computerRows = new Map<string, ComputerSpace>();
const connections = new Map<string, string>();
let choosingSpace = false;
let addingSpace = false;
let addedManager: string | undefined;
let selectionPending = false;
let listOpened = false;
// Connected spaces retain a sign-in provider even when the latest catalog has no address for them.
const providers = new Map<string, string>();
const instances = new Map<string, string>();
// After a connector refusal, a Manager alone cannot confirm the machine connection.
const applicationRefusals = new Map<string, "missing" | "ready" | "approval-pending">(), incompleteRemovalRows = new Set<string>();
let applications: readonly string[] = [];
const selectedSpace = () => el<HTMLSelectElement>("space").value;
const connected = () => !upgradeNeeded && connection?.space === selectedSpace() && connection?.state === "launch-ready";
const welcome = "Connect this computer to your Cotal account. People authorized in a connected space can launch applications as your operating-system user, with your applications’ sign-in and file permissions.";
const progressNames = ["Background service", "Sign-in", "Space", "Agent apps", "Connect to the space"];
type ProgressState = "waiting" | "running" | "done" | "failed";
let problem: string | undefined;
/** Shown on Connection after Fix in Connection from an Agent apps panel that can't manage apps with this background service. Only that
 *  press sets it; leaving Connection, Repair, or a newer list that no longer gives this reason clears it. It never replaces `problem`. */
let appsServiceCard: "AGENT_APPS_OLDER_SERVICE" | "AGENT_APPS_VERSION_CONFLICT" | undefined;
/** Which Fix in Connection press an ownership check belongs to, so a later press supersedes an earlier check. */
let ownerCheck = 0;
/** Fix in Connection's ownership check came back unreadable while another copy was the reason. It stays while that is still the
 *  accepted reason, also when the person leaves Connection, and only a later accepted list with another reason retires it. */
let appsOwnerUnconfirmed = false;
let appsOwnerUnconfirmedList = 0;
/** The Agent apps list count when the card was set, so only a list accepted after the press can retire it. */
let appsServiceCardList = 0;
let statusProblem = false;
let progress: ProgressState[] = progressNames.map(() => "waiting");
const progressDetails = ["Starting your background service.", "Checking your sign-in.", "Finding your account’s spaces.", "Checking installed agent applications.", "Verifying your connection."];
let lastView = "";
function announce(message: string, options?: { again?: boolean }): void { announceIn(el("announcer"), message, options); }

function notice(message: string, error = false): void {
  text("notice", message);
  el("notice-wrap").classList.toggle("expanded", Boolean(message));
  el("notice").setAttribute("aria-hidden", String(!message));
  el("notice").hidden = !message;
  el("notice").classList.toggle("error", error);
  if (message) announce(message);
}
function clearDetails(): void {
  problem = undefined;
  statusProblem = false;
  text("refusal-detail", ""); el("setup-lines").replaceChildren(); el("details").hidden = true;
  el<HTMLDetailsElement>("details").open = false;
}
function refusalText(error: unknown): string {
  const exact = error instanceof Error ? error.message : String(error);
  return error instanceof DaemonRefusal ? `${error.code}${error.native ? ` (${error.native})` : ""}\n${exact}` : exact;
}
function showRefusalDetail(error: unknown): void {
  text("refusal-detail", refusalText(error));
  el("details").hidden = false;
  el<HTMLDetailsElement>("details").open = true;
}
/** `fromStatus` marks an error the background status check raised, which the next good check clears.
 *  Any other error stays until the person acts on it. */
function refusal(error: unknown, fromStatus = false): void {
  showRefusalDetail(error);
  problem = error instanceof DaemonRefusal
    ? error.native === "NOT_ANSWERING" && error.detail?.startupReason === "SOCKET_IN_USE" ? "SOCKET_IN_USE" : error.native ?? error.code
    : "RETRY";
  statusProblem = fromStatus;
  notice("", true);
  showStage(stage);
}
function renderProgress(): void {
  const list = el("setup-progress");
  progressNames.forEach((name, index) => {
    let li = list.children[index] as HTMLElement | undefined;
    if (!li) {
      li = document.createElement("li"); li.dataset.testid = `progress-${index}`;
      const mark = document.createElement("span"); mark.className = "progress-mark"; mark.setAttribute("aria-hidden", "true");
      const copy = document.createElement("span"); copy.className = "progress-copy";
      const label = document.createElement("span"); label.textContent = name;
      const detail = document.createElement("small"); detail.className = "progress-detail";
      copy.append(label, detail);
      const status = document.createElement("span"); status.className = "sr-only";
      li.append(mark, copy, status); list.append(li);
    }
    const detail = li.querySelector<HTMLElement>(".progress-detail")!;
    detail.textContent = progressDetails[index]; detail.hidden = progress[index] !== "running";
    if (li.dataset.state === progress[index]) return;
    li.dataset.state = progress[index];
    const mark = li.querySelector(".progress-mark")!;
    if (progress[index] === "waiting") { mark.removeAttribute("data-icon"); mark.textContent = String(index + 1); }
    else setIcon(mark, progress[index] === "done" ? "check" : progress[index] === "failed" ? "warning" : "spinner");
    li.querySelector(".sr-only")!.textContent = progress[index];
    if (progress[index] === "running") announce(progressDetails[index]);
  });
}
function setupProgress(frame: Frame): void {
  const shown = typeof frame.line === "string" && !forTerminal(frame.line) ? frame.line : "";
  if (shown) {
    const line = document.createElement("li"); line.textContent = setupDetailLine(shown);
    el("setup-lines").append(line); el("details").hidden = false;
  }
  const p = frame.progress;
  if (!p) return;
  if (p.applications) applications = p.applications;
  const startingSpace = p.step === "connect" && p.outcome === "running";
  const index = startingSpace ? 2 : ({ install: 0, "sign-in": 1, discover: 2, manager: 2, applications: 3, register: 4, connect: 4 } as const)[p.step];
  if (index === undefined) return;
  progressDetails[index] = startingSpace ? `Starting ${spaceName(selectedSpace())}…` : ["Starting the background service…", "Checking your sign-in…", "Starting your space…", "Checking agent apps…", "Connecting to your space…"][index]!;
  // Metadata names the actual step. Later events never imply that earlier work succeeded.
  const running = ["running", "waiting", "approval-required", "pending"].includes(p.outcome);
  const failed = ["failed", "unavailable", "refused", "stopped", "restarting"].includes(p.outcome);
  const successes: Record<string, readonly string[]> = {
    install: ["installed", "already-installed", "path-refreshed", "ready"],
    "sign-in": ["already-signed-in", "signed-in"], discover: ["registered"], applications: ["available"],
  };
  progress[index] = failed ? "failed" : successes[p.step]?.includes(p.outcome) || p.step === "manager" && p.outcome === "answering" || p.step === "connect" && p.outcome === "connected" ? "done" : running || p.step === "register" ? "running" : "waiting";
  if (p.step === "manager" && p.outcome === "answering") progress[3] = "running";
  renderProgress();
}
function showStage(next: Stage, focus = false): void {
  stage = next;
  if (addingSpace) picker.sync();
  else if (ready && !setupActive) picker.syncDefaults(canSelect);
  renderSettings();
  const anyConnected = [...connections].some(([space, value]) => value === "launch-ready" && !spaceConnectionRefused(computerRows.get(space)));
  const signedOutAccount = isSignedOutComputerAccount(computerAccount);
  const listed = listedConnections();
  const surface = spaceSummary(shownSurface(!upgradeNeeded && anyConnected), listed.review);
  renderSurface(surface);
  el("footer-note").hidden = surface.cause === "stopped";
  const needsSignIn = (surface.cause === "sign-in" || surface.cause === "computer-removed") && next !== "sign-in" && !setupActive;
  const finished = next === "finished" || needsSignIn;
  const pending = !anyConnected && [...connections].find(([, value]) => value === "approval-pending");
  const signIn = !needsSignIn && (next === "welcome" || next === "sign-in");
  document.querySelector(".app")!.classList.toggle("later-open", (finished || listOpened) && !completedSetup);
  el("link-context").hidden = !linked || next !== "welcome";
  text("refresh", pending ? "Check approval" : "Refresh status");
  el("custom-host").hidden = !customHost || loginActive;
  el("login-actions").hidden = loginActive;
  el("service-explanation").hidden = loginActive;
  if (finished && !problem && !el("refusal-detail").textContent) el("details").hidden = true;
  let title: string, description: string;
  if (needsSignIn) { title = surface.title; description = surface.description; }
  else if (next === "welcome") { title = "Welcome to Cotal"; description = loginActive ? "Your sign-in is still open in your browser." : setupActive ? "Cotal is still connecting this computer." : welcome; }
  else if (next === "sign-in") { title = loginActive ? approval ? "Approve sign-in in your browser" : "Preparing your sign-in" : "Sign in to Cotal"; description = "Approve this computer in your browser. We will continue here automatically."; }
  else if (finished && (computerAccount?.hostSupport === "supported" || signedOutAccount)) { title = surface.title; description = surface.description; }
  else if (finished && pending) { title = "Waiting for owner approval"; description = `The owner of ${spaceName(pending[0])} needs to approve this computer. It connects by itself once they do.`; }
  else if (finished) { title = surface.title; description = surface.description; }
  else if (setupActive) { title = "Connecting this computer"; description = "Keep this window open while we check your connection and agent applications."; }
  else if (connection?.space === selectedSpace() && connection.state !== "ready" && connection.state !== "disconnected") { const view = connection.state === "launch-ready" ? surface : connectionView(connection.state); title = view.title; description = view.description; }
  else { title = "Ready to connect"; description = "You are signed in. Choose Connect when you are ready."; }
  const updating = updateProgress();
  const activation = problem && ["DISK_FULL", "ANOTHER_INSTALLATION", "SETUP_INTERRUPTED"].includes(problem) ? undefined : activationLine();
  if (updating && !updating.failed) updateWaitStarted = updating.startedAt ?? updateWaitStarted ?? Date.now();
  else updateWaitStarted = undefined;
  // The Agent apps card only fills an empty card on a settled, ready Home; it never feeds the surface word (cardNeedsYou).
  const issue = cardIssue(surface.cause)
    ?? (surface.word !== "Reconnecting" && !setupActive && !loginActive && finished && ready && !problem ? appsServiceCard ?? (appsOwnerUnconfirmed ? "APP_OWNER_UNCONFIRMED" : undefined) : undefined);
  const networkLoss = surface.cause === "offline" || surface.cause === "unreachable";
  const silenceCard = silenceMemory !== undefined && (surface.cause === "service-silent" || surface.cause === "service-unreachable");
  // An update's own verdict is the answer for its state, so "That didn't finish" never replaces it.
  const resultView = resultCard === undefined ? undefined : {
    title: surface.title, description: "Cotal couldn't read the update result.",
    action: resultCard === "bound" ? "result" : "none", label: resultChecking ? "Checking the update result…" : "Check again", busy: resultChecking,
  };
  const fixCard = resultView ?? (updating ? updating.failed ? { title: surface.title, description: updating.text, action: "repair", label: "Repair" } : undefined
    : activation ? undefined
    : issue === "RETRY" ? refusalView(issue, applications)
    : silenceCard ? surface.cause === "service-silent" ? { title: surface.title, description: surface.description, action: "repair", label: "Repair" } : undefined
    : surface.cause === "start-stuck" && !problem ? { title: surface.title, description: surface.description, action: "repair", label: "Repair" }
    : issue && !networkLoss && !needsSignIn ? (issue === "SETUP_INTERRUPTED" ? stoppedPartwayRecovery(stoppedUpdate, appUpdate, reinstallRunning) : undefined) ?? refusalView(issue, applications) : undefined);
  // Reconnecting never shows a button on the computer card. The card for something the person just pressed shows under any word.
  const recovery = resultView ?? (surface.word === "Reconnecting" && issue !== "RETRY" ? undefined : fixCard);
  const repairing = !el("repair-panel").hidden;
  const showFlow = !repairing && !updating && !recovery;
  const showConnect = showFlow && !needsSignIn && !setupActive && (next === "connect" || finished && addingSpace);
  el("sign-in-panel").hidden = !showFlow || !signIn;
  el("connect-panel").hidden = !showConnect;
  el("space-panel").hidden = !showConnect || !choosingSpace;
  el("connected-panel").hidden = !showFlow || !finished;
  el("setup-progress").hidden = !showFlow || (finished || next === "welcome") && !progress.includes("running") || !setupActive && progress.every(value => value === "waiting");
  el("refresh").hidden = !showFlow || needsSignIn || signIn || busy || (finished && !pending);
  if (updating || recovery) ({ title, description } = recovery ?? surface);
  const hideRecovery = !recovery || repairPlan !== undefined || servicePowerUnknown === "start";
  el("recovery-panel").hidden = repairing || hideRecovery;
  el("service-start-result").hidden = servicePowerUnknown !== "start";
  if (recovery) {
    text("recover", recovery.label); el("recover").dataset.action = recovery.action;
    el("recover").hidden = recovery.action === "none";
    el<HTMLButtonElement>("recover").disabled = busy && issue !== "EXPIRED" || retrySignIn || ("busy" in recovery && recovery.busy === true);
    if (retrySignIn) text("recover", "Getting a new code…");
    if (!retrySignIn && issue === "EXPIRED" && !el("recover").querySelector(".icon-refresh")) el("recover").prepend(icon("refresh"));
  }
  // Settings says a stopped or missing service in plain words, with the same one button the main
  // window offers. The button runs it there, where its progress and result are shown.
  const serviceDown = !!recovery && (issue === "SERVICE_STOPPED" || issue === "NOT_RUNNING") && recovery.action !== "none";
  // A service older than the app has its card here and nowhere else. Its button restarts the service, which keeps the agents running.
  const olderService = !serviceDown && versionMismatch(finished) ? refusalView("VERSION_MISMATCH", applications) : undefined;
  el("settings-service-row").hidden = !serviceDown && !olderService;
  text("settings-service-copy", serviceDown ? issue === "SERVICE_STOPPED" ? `${recovery!.title}.` : `${recovery!.title}, so agents can't run on this computer.` : olderService ? `${olderService.title}. ${olderService.description}` : "");
  text("settings-service-fix", serviceDown ? recovery!.label : olderService ? olderService.label : "");
  el("settings-service-fix").dataset.action = olderService ? "connect" : "";
  el<HTMLButtonElement>("settings-service-fix").disabled = olderService ? busy : el<HTMLButtonElement>("recover").disabled || hideRecovery;
  if (repairing) { el("update-banner").hidden = true; el("applied-update-retry").hidden = true; }
  document.querySelector(".connection-card")!.classList.toggle("has-refusal", Boolean(recovery) && issue !== "APPROVAL_PENDING");
  renderConnectionTitle(title, surface);
  const target = accountSpaces.get(selectedSpace());
  const prompt = target ? `Connect this computer to ${target.kind === "personal" ? "your personal space, " : ""}${spaceName(target.space)}. You can add it to other spaces afterwards.` : "Choose which space can use this computer.";
  if (next === "connect" && !needsSignIn && !setupActive && !recovery) description = prompt;
  text("connection-description", description);
  renderWaitTime();
  el("selected-space").hidden = !addingSpace;
  text("selected-space", addingSpace && target ? `People authorized in ${spaceName(target.space)} will be able to launch agent applications on this computer as you.` : prompt);
  const formParent = addingSpace ? el("add-space-panel") : document.querySelector(".connection-card")!;
  if (el("space-panel").parentElement !== formParent) {
    if (addingSpace) formParent.append(el("space-panel"), el("connect-panel"));
    else el("setup-progress").before(el("space-panel"), el("connect-panel"));
  }
  const signInCard = needsSignIn || (finished && signedOutAccount);
  const hideActions = addingSpace || surface.cause === "starting";
  if (hideActions && [el("another-space"), el("dashboard")].includes(document.activeElement as HTMLElement)) el("connection-title").focus({ preventScroll: true });
  el("another-space").hidden = signInCard || hideActions;
  el("dashboard").hidden = signInCard || hideActions || !(anyConnected || computerAccount?.hostSupport === "supported");
  text("open-row", OPEN_ROW_LABEL);
  el("open-row").hidden = addingSpace || surface.openRow === undefined;
  el("open-row").dataset.space = surface.openRow ?? "";
  text("another-space", connections.size ? "Add to another space" : "Add a space");
  el("sign-in-again").hidden = addingSpace || !signInCard;
  el("connected-spaces").hidden = signInCard;
  el("retry-login").hidden = signInCard || addingSpace;
  el("sync").hidden = signInCard;
  el("spaces-heading").hidden = signInCard || (finished && computerAccount?.hostSupport === "supported" ? !anyConnected : listed.using.length === 0);
  document.querySelector<HTMLElement>(".connected-spaces-scroll")!.hidden = signInCard || listed.using.length === 0;
  el("other-spaces").hidden = signInCard || listed.removed.length === 0;
  el("dashboard-spaces-note").hidden = signInCard || !finished || addingSpace || computerAccount?.hostSupport !== "supported" || computerSpaces(computerAccount).length === 0;
  placeRefreshAction();
  document.querySelector(".connection-card")!.classList.toggle("adding-space", addingSpace);
  renderConnections(listed);
  text("login", linked || customHost || next === "sign-in" ? "Continue in browser" : "Continue with Cotal Cloud");
  el("other-host").hidden = customHost || linked;
  el("cloud-host").hidden = !customHost || linked || loginActive;
  el("change-space").hidden = !addingSpace;
  el("journey").hidden = finished || Boolean(updating);
  const stages: Stage[] = ["welcome", "sign-in", "connect", "finished"];
  for (const item of document.querySelectorAll<HTMLElement>("#journey li")) {
    const index = stages.indexOf(item.dataset.stage as Stage), active = stages.indexOf(next);
    const done = index < active || finished;
    item.dataset.state = done ? "done" : index === active ? "current" : "upcoming";
    if (index === active) item.setAttribute("aria-current", "step"); else item.removeAttribute("aria-current");
    const marker = item.querySelector(".step-marker")!;
    if (done) setIcon(marker, "check");
    else if (marker.textContent !== String(index + 1)) { marker.removeAttribute("data-icon"); marker.textContent = String(index + 1); }
  }
  const view = `${next}:${title}:${loginActive}:${setupActive}:${issue ?? ""}`;
  if (view !== lastView) {
    const changed = lastView !== "";
    lastView = view;
    // A status push does not take focus from an open Remove question, whose Escape works only while it has focus,
    // nor from an open Repair plan that holds it.
    if (activeView === "view-connection" && (focus || changed && initialized && !removalHasFocus() && !repairHasFocus())) el("connection-title").focus({ preventScroll: true });
    announce(title);
  }
  buttons();
}
function placeRefreshAction(): void {
  const refresh = el("refresh"), actions = el("connect-actions"), details = el("details");
  if (!el("connect-panel").hidden) {
    if (refresh.parentElement !== actions) el("connect").after(refresh);
  } else if (refresh.previousElementSibling !== details) details.after(refresh);
}
const removeAction = { action: "remove", label: removeConfirmationCopy.remove } as const;
const addAction = { action: "add", label: "Add" } as const;
const approvalFailures = new Map<string, string>();
function spaceRow({ space, state, accountRow, shown }: ReturnType<typeof listedRow>): HTMLLIElement {
  const row = document.createElement("li");
  row.dataset.testid = shown.group === "using" ? "connected-space-row" : shown.group === "review" ? "review-space-row" : "other-space-row";
  row.dataset.space = space;
  if (space === highlightedSpace) row.dataset.highlight = "";
  const copy = document.createElement("span");
  const display = spaceName(space);
  const name = document.createElement("strong"); name.textContent = display;
  const kind = document.createElement("span"); kind.className = "space-kind"; kind.textContent = shownSpaceKind(accountSpaces.get(space)?.kind);
  copy.append(name, kind);
  const detail = document.createElement("small"); detail.className = "space-state";
  const dot = document.createElement("span"); dot.setAttribute("aria-hidden", "true");
  dot.className = `dot ${shown.word === "Needs you" ? "error" : shown.word === "Working" ? "connected" : shown.word === "Reconnecting" ? "waiting" : ""}`;
  // A lost connection's reason is plain words; a Manager refusal's reason stays off the row (rule 0).
  const reason = accountRow && (accountRow.observed === "offline" || accountRow.observed === "unreachable") ? managerReasons.get(space) : undefined;
  const status = shown.text;
  if (accountRow?.removal?.state === "running") detail.setAttribute("role", "status"); else if (state === "approval-pending") detail.dataset.testid = "approval-pending";
  detail.append(dot, `${status}${reason ? `: ${reason}` : ""}`);
  if (shown.word) {
    const word = document.createElement("span"); word.className = "space-word"; word.dataset.tone = SURFACE_DOT[shown.word]; word.textContent = shown.word;
    copy.append(word);
  }
  if (rowOperation?.space === space) row.setAttribute("aria-busy", "true");
  row.append(copy, detail);
  if (accountRow?.removal?.state === "running") return row;
  const primary = shown.fix ?? (shown.group === "removed" ? addAction : removeAction);
  const choices = shown.group === "using" && primary.action !== "remove" ? [primary, removeAction] : [primary];
  const actions = document.createElement("div"); actions.className = "space-actions";
  const recovery = accountRow?.custodyRecovery;
  for (const { action: kind, label } of choices) {
    const button = document.createElement("button"); button.type = "button"; button.className = "text-button";
    button.dataset.action = kind; button.textContent = label; button.disabled = busy || !!rowOperation;
    button.setAttribute("aria-label", kind === "remove" || kind === "add" ? `${label} ${display}` : `${label} for ${display}`);
    button.addEventListener("click", () => {
      if (!button.isConnected || button.disabled || button.closest("[hidden]")) return;
      if (kind === "remove") void askToRemove(space, display);
      else if (kind === "add" || kind === "ask-again") void rowAction(space, kind);
      else if (kind === "recover" && recovery) { if (window.confirm(`Move ${display} to the account you're signed in with?`)) void rowAction(space, { move: recovery }); }
      else if (kind === "sign-in") { beginSignIn(space); el<HTMLFormElement>("login-form").requestSubmit(); }
      else if (kind === "apps") openApps();
      else if (kind === "repair") void action(progressCopy.planRepair, () => openRepair(space, accountRow?.serviceIdentityNeedsRepair === "unconfirmed"));
      else if (kind === "repair-removal") void askToRemove(space, display);
      else if (kind === "retry-manager") void action(progressCopy.startSpace(display), async () => { await request({ op: "manager-start", space }); refreshAfterAction = !watchActive; });
      else if (kind === "check") void action(progressCopy.checkConnection, adds.review(space) ? () => refresh("check-add") : checkNow);
    });
    actions.append(button);
  }
  row.append(actions);
  return row;
}
const adds = pendingAdds(() => computerAccount, accountSpaces);
const addReview = (space: string) => rowOperation?.space === space ? undefined : adds.review(space);
function spaceDecision(space: string) {
  const uncertain = addReview(space);
  const accountRow: ComputerSpace | undefined = uncertain ? undefined : incompleteRemovalRows.has(space) ? { space, desired: false, observed: "local-state-error" } : computerRows.get(space);
  const state = incompleteRemovalRows.has(space) || uncertain ? "local-state-error" : connections.get(space)!;
  const shown = uncertain ?? spaceItem(accountRow, state, serviceStatus?.managers, approvalFailures.get(space));
  return { space, state, accountRow, shown };
}
function standing(space: string) {
  if (connections.has(space) || incompleteRemovalRows.has(space) || computerRows.has(space) || addReview(space)) return spaceDecision(space).shown.group;
  return removalPending(space, serviceStatus?.managers) ? "unknown" : "new";
}
const canSelect = (space: string) => {
  const group = standing(space);
  if (group === "new" || group === "using") return true;
  // Without a row, only a Manager that is starting or answering for this space is a reason to keep it selected, so its reason shows.
  // A Manager list that is missing, or one that withdraws or cleans up the space, is not.
  const managers = serviceStatus?.managers;
  return group === "unknown" && !addingSpace && Array.isArray(managers)
    && !managers.some(host => host?.space === space && (host.hostingIntent === false || host.registrationCleanup));
};
const picker = spacePicker(el<HTMLSelectElement>("space"), () => computerAccount, space => {
  if (!ready || serviceStatus?.state !== "ready" || !serviceStatus.version || serviceStatus.account && !computerAccount) return;
  return { group: standing(space), entry: accountSpaces.get(space), refused: applicationRefusals.has(space) };
});
function listedRow(space: string) {
  const { state, accountRow, shown } = spaceDecision(space);
  // Hold a short network drop, never an explicit removal or a request for review.
  if (shown.group === "using" && shown.word) {
    const held = holdSurface(rowMemory.get(space), { word: shown.word, text: shown.text }, Date.now(), manualCheck || !networkState(state));
    rowMemory.set(space, held.memory);
    Object.assign(shown, held.surface);
  } else rowMemory.delete(space);
  return { space, state, accountRow, shown };
}
function listedConnections() {
  const all = [...new Set([...connections.keys(), ...incompleteRemovalRows, ...[...adds.spaces()].filter(space => rowOperation?.space !== space)])].map(listedRow);
  return { all, using: all.filter(item => item.shown.group === "using"), review: all.filter(item => item.shown.group === "review"), removed: all.filter(item => item.shown.group === "removed") };
}
let renderedRows: string | undefined;
function renderConnections({ all, using, review, removed } = listedConnections()): void {
  const list = el("connected-spaces");
  el("review-section").hidden = list.hidden || !review.length;
  text("spaces-heading", `Spaces using this computer (${using.length})`);
  text("other-spaces-summary", `Other spaces in your account (${removed.length})`);
  for (const space of rowMemory.keys()) if (!connections.has(space)) rowMemory.delete(space);
  const signature = JSON.stringify([busy, rowOperation, pickerScope(computerAccount), all.map(item => [item, accountSpaces.get(item.space), managerReasons.get(item.space)])]);
  scheduleHold();
  if (renderedRows === signature) return;
  renderedRows = signature;
  keepRemovalConfirmation(() => {
    list.replaceChildren(...using.map(spaceRow));
    el("review-spaces").replaceChildren(...review.map(spaceRow));
    el("other-spaces-list").replaceChildren(...removed.map(spaceRow));
  });
}
const rowProgress = {
  add: [progressCopy.addSpace, "Adding"], remove: [progressCopy.removeSpace, "Removing"],
  move: [progressCopy.moveSpace, "Moving"], "ask-again": [() => progressCopy.askAgain, "Requesting approval for"],
} as const;
function askToRemove(space: string, shown: string, changed?: DaemonRefusal): Promise<void> {
  return confirmRemoval(space, shown, () => changed?.review === undefined ? request({ op: "service-disconnect-review", space }) : Promise.resolve(changed.review),
    (target, reviewed) => void rowAction(target, { remove: reviewed }), message => announce(message, { again: true }), !!changed);
}
type SpaceChange = "add" | "ask-again" | { remove: ReviewedDisconnect } | { move: NonNullable<ComputerSpace["custodyRecovery"]> };
async function rowAction(space: string, change: SpaceChange): Promise<void> {
  const restore = change === "add";
  if (busy || rowOperation || restore && (!ready || standing(space) !== "removed")) return;
  const name = spaceName(space);
  const removing = typeof change !== "string" && "remove" in change;
  const [message, verb] = rowProgress[typeof change === "string" ? change : removing ? "remove" : "move"];
  const endProgress = beginActionProgress(message(name));
  const operation = { space, label: `${verb} ${name}` };
  rowOperation = operation; refreshGeneration++; renderConnections(); buttons();
  const hold = restore ? adds.begin(space) : undefined;
  let refreshAfterRow = false, rereview: DaemonRefusal | undefined;
  try {
    const timeout = `${operation.label} did not finish within 15 seconds. The background service may still complete the request. Check this space’s status before trying again.`;
    await waitForAction(15_000, timeout, async () => {
      if (typeof change !== "string" && "remove" in change) return removeSpace(space, change.remove, () => rowOperation === operation);
      if (change === "ask-again") {
        const result = await request({ op: "register-again", space });
        if (rowOperation !== operation) return;
        if (!["approval-required", "pending", "registered"].includes(String(result.outcome))) { approvalFailures.set(space, String(result.reason ?? result.outcome)); return; }
        approvalFailures.delete(space);
      } else {
        await request(restore ? { op: "space-intent", space, enabled: true } : { op: "space-recover", space, ...change.move });
        if (rowOperation !== operation) return;
        hold?.();
        if (restore && !deferredStatus) { await refresh("check-add"); return; }
      }
      refreshAfterRow = !watchActive;
    });
  } catch (error) {
    if (hold) hold();
    else if (change === "ask-again") approvalFailures.set(space, "unconfirmed");
    else if (removing && error instanceof DaemonRefusal && error.code === "REVIEW_REQUIRED") rereview = error;
    else refusal(error);
  } finally {
    endProgress(); rowOperation = undefined; refreshGeneration++;
    if (restore && addingSpace) closePicker(); else showStage(stage);
    applyPendingStatus(refreshAfterRow);
    if (rereview && activeView === "view-connection") void askToRemove(space, name, rereview);
    if (restore && activeView === "view-connection") el("another-space").focus();
  }
}
async function removeSpace(space: string, reviewed: ReviewedDisconnect, current: () => boolean): Promise<void> {
  const result = await request({ op: "service-disconnect", space, reviewed });
  if (!current()) return;
  if (result.state === "local-state-error") {
    incompleteRemovalRows.add(space);
    connections.delete(space); observedReadySpaces = observedReadySpaces.filter(name => name !== space); instances.delete(space);
    showStage("finished"); return;
  }
  if (result.state === "unavailable" || result.state === "refused") throw new Error(String(result.message ?? "The space could not be removed. Try again."));
  incompleteRemovalRows.delete(space);
  if (computerAccount?.hostSupport === "supported") { await refresh(); return; }
  connections.delete(space); instances.delete(space); applicationRefusals.delete(space);
  if (space === selectedSpace()) connection = { space, state: "disconnected" };
  progress = progressNames.map(() => "waiting"); clearDetails(); notice("");
  listOpened = true; state(connection?.state ?? "ready"); showStage("finished");
}
function buttons(): void {
  renderAccountActions();
  renderServiceControls();
  el<HTMLButtonElement>("login").disabled = busy || loginActive || !isTauri();
  el<HTMLButtonElement>("other-host").disabled = busy;
  const offline = networkState(computerSummary(computerAccount ? computerSpaces(computerAccount) : [], false)) === "offline";
  el<HTMLButtonElement>("connect").disabled = busy || !!rowOperation || !ready || !selectedSpace() || connected() || selectionPending || offline
    || (addingSpace ? !picker.selected() : !canSelect(selectedSpace()));
  const spaceLabel = spaceName(selectedSpace()) || "space";
  text("connect", selectionPending ? `Checking ${spaceLabel}…` : addingSpace ? `Add to ${spaceLabel}` : el("notice").classList.contains("error") ? "Check again" : "Connect this computer");
  el<HTMLButtonElement>("dashboard").disabled = busy || !(connected() || computerAccount?.hostSupport === "supported");
  el<HTMLButtonElement>("sync").disabled = busy || !!rowOperation || !ready;
  if (busy && problem !== "EXPIRED") el<HTMLButtonElement>("recover").disabled = true;
  for (const id of ["space", "change-space", "another-space"]) el<HTMLButtonElement>(id).disabled = busy || !!rowOperation;
  for (const id of ["sign-in-again", "retry-login", "refresh", "autostart"]) el<HTMLButtonElement>(id).disabled = busy;
}
function updateCountdown(): void {
  const remaining = Math.max(0, Math.ceil((approvalExpires - Date.now()) / 1000));
  text("approval-expiry", remaining ? `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")}` : "This code has expired.");
  el<HTMLButtonElement>("copy-code").disabled = remaining === 0;
  el<HTMLButtonElement>("open-approval").disabled = remaining === 0;
  el<HTMLButtonElement>("copy-link").disabled = remaining === 0;
  if (!remaining && problem !== "EXPIRED") {
    problem = "EXPIRED";
    text("refusal-detail", "The approval code expired before sign-in was confirmed."); el("details").hidden = false;
    showStage("sign-in", true);
    if (countdown) clearInterval(countdown);
  }
}
function showCopied(id: "copy-code" | "copy-link", write: () => Promise<void>, success: () => void, failure: () => void): void {
  const button = el<HTMLButtonElement>(id);
  if (button.textContent === "Copied") return;
  const label = [...button.childNodes];
  text(id, "Copied");
  const restore = () => { if (button.textContent === "Copied") button.replaceChildren(...label); };
  const timer = window.setTimeout(restore, 1500);
  void write().then(success, () => { window.clearTimeout(timer); restore(); failure(); });
}
el("copy-code").addEventListener("click", () => {
  showCopied("copy-code", () => navigator.clipboard.writeText(el("approval-code").textContent ?? ""), () => announce("Approval code copied.", { again: true }), () => notice("The code could not be copied. Select the code and copy it manually.", true));
});
async function openApprovalPage(clicked = false): Promise<void> {
  const url = approval, expires = approvalExpires, signingIn = loginActive;
  if (!url || expires <= Date.now()) {
    if (clicked) notice("This sign-in code has expired. Get a new code to continue.");
    if (signingIn) endSignInProgress?.();
    return;
  }
  try { await (clicked ? openBrowser(url) : invoke("open_browser", { url })); }
  catch (error) {
    if (approval !== url || approvalExpires !== expires || expires <= Date.now()) return;
    if (!signingIn) { refusal(error); return; }
    if (!loginActive) return;
    const help = el("approval-browser-help");
    if (help.hidden) {
      help.hidden = false;
      announce(el("approval-browser-message").textContent ?? "");
    }
  } finally { if (signingIn) endSignInProgress?.(); }
}
el("copy-link").addEventListener("click", () => {
  const url = approval, expires = approvalExpires;
  if (!loginActive || !url || expires <= Date.now() || el("approval-browser-help").hidden) return;
  const report = (message: string) => {
    if (loginActive && approval === url && approvalExpires === expires && expires > Date.now()) text("copy-link-status", message);
  };
  showCopied("copy-link", () => navigator.clipboard.writeText(url), () => report("Approval link copied."), () => report("The link could not be copied. Select the link and copy it manually."));
});
async function request(body: Request | { op: "about"; ownership: true }, origin: RequestOrigin = false): Promise<Record<string, unknown>> {
  const visit = homeVisit;
  const events = new Channel<Frame>();
  events.onmessage = (frame) => {
    if (visit !== homeVisit) return;
    if (frame.event === "logout-cleanup" && body.op === "logout") {
      const message = "Ending saved conversations…";
      text("account-confirm-copy", message); announce(message); return;
    }
    if (frame.event === "setup-progress") { setupProgress(frame); return; }
    if (frame.event === "repair-progress") { if (typeof frame.line === "string" && !forTerminal(frame.line)) { text("repair-progress", frame.line); announce(frame.line); } return; }
    if (frame.event !== "login-prompt" || !frame.prompt) return;
    try {
      approval = approvalUrl(frame.prompt.verificationUriComplete);
      text("approval-code", String(frame.prompt.userCode ?? ""));
      el("approval-browser-help").hidden = true;
      text("approval-link", loginActive ? approval : "");
      text("copy-link-status", "");
      const expiry = new Date(String(frame.prompt.expiresAt ?? ""));
      approvalExpires = expiry.valueOf();
      if (!Number.isFinite(approvalExpires)) throw new Error("The approval code has no valid expiry.");
      updateCountdown();
      if (countdown) clearInterval(countdown);
      if (approvalExpires > Date.now()) countdown = setInterval(updateCountdown, 1000);
      el("copy-code").replaceChildren(icon("copy"), document.createTextNode(" Copy"));
      el("approval").hidden = false;
      notice("");
      if (loginActive) showStage("sign-in");
      void openApprovalPage();
    } catch (error) { refusal(error); }
  };
  const result = requireResult(await daemon.send(body, events, origin), body.op === "start" || body.op === "stop");
  if (initialized && ["install", "setup", "repair-apply"].includes(body.op)) void refreshOwnership();
  if (body.op === "status" || body.op === "setup" || body.op === "repair-apply") void refreshPresence(connected()).catch(error => notice(String(error), true));
  return result;
}
const refreshOwnership = desktopOwnershipReader(() => request({ op: "about", ownership: true }), () => { showOwnership(); showStage(stage); }, ownershipSettled,
  // A valid ownership answer settles the question Fix in Connection's unknown-owner prompt asked; it starts nothing more.
  () => { if (appsOwnerUnconfirmed) { appsOwnerUnconfirmed = false; showStage(stage); } });
function showOwnership(): void {
  const anotherInstallation = refreshOwnership.anotherInstallation();
  if (ready && anotherInstallation === true && (!problem || statusProblem)) { problem = "ANOTHER_INSTALLATION"; statusProblem = true; }
  else if (anotherInstallation === false && problem === "ANOTHER_INSTALLATION") { problem = undefined; statusProblem = false; }
}
let repairPlan: RepairPlanView | undefined;
let repairSpace: string | undefined;
let repairDone = false;
/** Where the review on screen came from. Only an initial review, read but not applied, is the person's to leave by Fix in Connection;
 *  a follow-up (Repair again, a removal's Repair, a plan that changed), an apply in flight and an outcome stay. */
let repairOrigin: "initial" | "follow-up" | "apply" = "initial";
/** The plan the person last approved, so Repair again runs at once only on exactly that approval. */
let repairApproved: RepairPlanView | undefined;
/** The plan whose apply stopped at a failed step, so opening the same plan again says so. */
let repairFailedDigest: string | undefined;
let repairFailureDetail: DaemonRefusal | undefined;
let repairWaitStarted: number | undefined;
let setupWaitStarted: number | undefined;
let homeVisit = 0;
let deferredStatus: Record<string, unknown> | undefined;
let refreshAfterAction = false;
/** Open the Repair panel with a fresh plan. Nothing changes until the person chooses its button. */
async function openRepair(space?: string, retryRegistration = false, origin: "initial" | "follow-up" = "initial"): Promise<void> {
  const visit = homeVisit;
  repairOrigin = origin;
  repairSpace = space;
  repairDone = false;
  repairFailureDetail = undefined;
  repairPending(progressCopy.planRepair);
  let plan: RepairPlanView;
  try {
    const [result] = await Promise.all([request(repairPlanRequest(space, handoverFact(appliedUpdate, appVersion, Date.now()))), refreshOwnership()]);
    plan = readPlan(result, appPlatform);
  }
  catch (error) { if (visit === homeVisit) closeRepair(); throw error; }
  if (visit !== homeVisit) return;
  if (retryRegistration && plan.steps.some(step => step.step === "service-registration" && step.space === space)) repairFailedDigest = undefined;
  repairPlan = plan;
  repairWaitStarted = undefined;
  renderWaitTime();
  el("repair-progress").hidden = true;
  el("repair-steps").hidden = false;
  el("repair-apply").hidden = false;
  // The same plan already stopped at a step: say so, and don't offer its apply button again unchanged.
  const retried = repairFailedDigest === repairPlan.digest;
  renderRepair(el("repair-panel"), repairPlan, retried);
  el("repair-panel").hidden = false; el("recovery-panel").hidden = true; el("connection-description").hidden = false;
  el("repair-title").focus();
  const access = retried ? [] : plan.steps.flatMap(step => step.access ? [accessTargetCopy(step.access)] : []);
  if (access.length) announce([consentCopy(plan), ...access].join(" "), { again: true });
  if (retried) notice("Repair tried this and could not finish. Details shows what the background service said.");
}
function repairPending(message: string): void {
  repairWaitStarted = Date.now();
  text("repair-title", "Repair this computer");
  text("repair-progress", message);
  el("repair-progress").hidden = false;
  for (const id of ["repair-steps", "repair-cancel", "repair-apply", "repair-consent", "repair-agents", "recovery-panel", "connection-description"]) el(id).hidden = true;
  el("repair-panel").hidden = false;
  for (const id of ["sign-in-panel", "space-panel", "connect-panel", "setup-progress", "connected-panel", "refresh", "update-banner", "applied-update-retry"]) el(id).hidden = true;
  el("repair-title").focus();
  renderWaitTime();
}
/** Whether focus is inside the open Repair panel, where the person is reading or answering its plan. */
function repairHasFocus(): boolean {
  const panel = el("repair-panel");
  return !panel.hidden && panel.contains(document.activeElement);
}
function closeRepair(): void {
  repairWaitStarted = undefined;
  repairPlan = undefined; el("repair-panel").hidden = true; el("connection-description").hidden = false;
  showStage(stage);
}
/** A button that sends the person where only they can act: sign in, update, the installer, a move to
 *  Applications, or a fresh status read. */
function repairFollowUp(next: RepairRowAction | "refresh", provider?: string): void {
  closeRepair();
  if (next === "sign-in") { beginSignIn(undefined, provider); el<HTMLFormElement>("login-form").requestSubmit(); }
  else if (next === "update") { openSettings(); void manualUpdateCheck(); }
  else if (next === "reinstall") void openBrowser(latestReleaseUrl).catch(refusal);
  else if (next === "move") void showActionProgress(progressCopy.moveApp, () => invoke("move_to_applications")).then(() => { lastMoveFailure = undefined; }, error => setupMoveFailed(error));
  else {
    // A problem the last status read raised is read again from scratch, as the Try again button does.
    if (statusProblem) clearDetails();
    void action(progressCopy.checkConnection, refresh);
  }
}
/** Repair again: a fresh plan runs at once only when every change in it was approved exactly as it
 *  stands (the same steps, spaces and agents). Anything new or different is shown with its approval. */
async function repairAgain(): Promise<void> {
  await openRepair(repairSpace, false, "follow-up");
  const plan = repairPlan;
  if (plan && repairFailedDigest !== plan.digest && repairApproved && approvedAlready(plan, repairApproved)) await applyRepair(plan);
}
async function applyRepair(plan: RepairPlanView): Promise<void> {
  const visit = homeVisit;
  const space = repairSpace;
  try {
    repairOrigin = "apply";
    repairPending(progressCopy.applyRepair);
    const consent = consents(plan);
    const raw = await request(repairApplyRequest(plan.digest, consent, space, handoverFact(appliedUpdate, appVersion, Date.now())));
    const result = readResult(raw);
    repairDone = true; repairApproved = plan;
    if (consent.includes("takeover") && result.steps.some(step => step.step === "service-owner" && step.changed)) void adoptTerminalCommand();
    const failed = result.steps.find(step => step.failed);
    repairFailedDigest = failed ? plan.digest : undefined;
    problem = undefined; clearDetails();
    refreshAfterAction = true;
    if (visit !== homeVisit) return;
    // What the service said about a failed step goes to Details only, and never a command line (rule 0).
    repairFailureDetail = failed?.detail ? new DaemonRefusal("OPERATION_FAILED", failedDetail(failed)) : undefined;
    if (repairFailureDetail) showRefusalDetail(repairFailureDetail);
    // One line in the heading's place says what was fixed; no subtitle or boxed sentence repeats it.
    notice("");
    renderRepairResult(el("repair-panel"), resultScreen(result), (next, provider) => { if (busy) return; if (next === "finish-removal") void action(progressCopy.planRepair, () => openRepair(failed?.space, false, "follow-up")); else if (next === "repair") void action(progressCopy.planRepair, repairAgain); else repairFollowUp(next, provider); });
    repairWaitStarted = undefined;
    renderWaitTime();
    el("repair-progress").hidden = true; el("repair-steps").hidden = false; el("repair-apply").hidden = false;
    el("repair-panel").hidden = false; el("recovery-panel").hidden = true; el("connection-description").hidden = true;
    announce(el("repair-title").textContent ?? "");
    el("repair-title").focus();
  } catch (error) {
    // A plan that went stale is read again, so the person approves what is true now.
    if (visit !== homeVisit) return;
    if (error instanceof DaemonRefusal && error.native === "PLAN_CHANGED") { await openRepair(space, false, "follow-up"); notice("This computer changed since Repair checked it. Check the list again."); return; }
    closeRepair(); throw error;
  }
}
el("repair-cancel").addEventListener("click", () => { if (!busy) closeRepair(); });
el("repair-apply").addEventListener("click", () => {
  const plan = repairPlan;
  if (!plan || busy) return;
  if (repairDone) { goHome(); return; }
  if (repairFailedDigest === plan.digest || !plan.steps.some(step => step.outcome === "fix")) {
    const signIn = signInStep(plan);
    repairFollowUp(signIn ? "sign-in" : updateNeeded(plan) ? "update" : reinstallNeeded(plan) ? "reinstall" : moveNeeded(plan) ? "move" : "refresh", signIn?.space);
    return;
  }
  void action(progressCopy.applyRepair, () => applyRepair(plan));
});
function state(value: string, space = selectedSpace()): void {
  if (space !== selectedSpace()) return;
  connection = { space, state: value };
  if (value === "launch-ready" || value === "approval-pending") connections.set(space, value);
  else connections.delete(space);
  const verified = !upgradeNeeded && [...connections.values()].includes("launch-ready");
  // A connected space clears earlier errors, but not the offer to move the service to this app,
  // which only a status read that no longer reports another installation clears.
  if (connected() && problem !== "ANOTHER_INSTALLATION" && !(problem === "SETUP_RUNNING" && resultHeld)) problem = undefined;
  if (connected() && !editing) { listOpened = true; showStage("finished"); }
  else if ((value === "approval-pending" || listOpened) && !editing) { listOpened = true; showStage("finished"); }
  else if (stage === "finished" && !listOpened) showStage(selectedSpace() ? "connect" : "welcome");
  else showStage(stage);
  if (isTauri()) void refreshPresence(verified).catch(refusal);
}
async function applyStatus(status: Record<string, unknown>, current: () => boolean, background = false): Promise<void> {
  await showStatus(status, current, background);
  if (!current()) return;
  updateService();
  if (occupiedUpdateReadyToRetry()) void applyAppUpdate(false, true);
}
/** Agents running on this computer, named as the agent list names them, or undefined when the
 *  service does not report them. */
function runningAgentNames(): string[] | undefined { return runningAgentNamesInSpaces(serviceStatus ?? {}); }
function runningAgents(): number | undefined { return runningAgentNames()?.length; }
/** An updated app restarts the older background service into its own version, the daemon's idle
 *  restart, only while no agent runs on this computer and a settled ownership read says this copy runs
 *  the service. With `retry`, a status read may ask once more after an ownership read that failed. */
function updateService(retry = true): void {
  const running = runningAgents();
  if (stage === "finished" && serviceStatus?.serviceActivationPending === true && running !== undefined && running > 0) return;
  if (!upgradeNeeded || stage !== "finished" || running === undefined || running > 0) return;
  if (busy || setupActive || loginActive || Date.now() < nextServiceUpdate) return;
  if (!initialized || !el("repair-panel").hidden || !refreshOwnership.confirmed(retry)) return;
  // A click on a disabled Connect did nothing, before action() marks the window busy; the window's own setup keeps that.
  if (el<HTMLButtonElement>("connect").disabled) return;
  void connect("service");
  // One automatic setup per interval while the service stays older, counted from the attempt that went.
  if (setupActive) nextServiceUpdate = Date.now() + 600_000;
}
/** A settled ownership answer can be the last thing the automatic setup waits for. It never reads ownership again. */
function ownershipSettled(): void {
  if (!upgradeNeeded || !refreshOwnership.confirmed(false)) return;
  if (busy) refreshAfterAction = true;
  else updateService(false);
}
function statusAccount(status: Record<string, unknown>) {
  const provider = signedInProvider ?? providers.get(selectedSpace()) ?? (addingSpace ? computerAccount?.idpUrl : undefined);
  return activeComputerAccount(status.account as ComputerAccount & { accounts?: ComputerAccount[] } | undefined, provider);
}
async function showStatus(status: Record<string, unknown>, current: () => boolean, background: boolean): Promise<void> {
  if (!current()) return;
  selectionPending = false;
  serviceStatus = status;
  statusReadDone = true;
  noServiceTarget = undefined;
  if (appliedUpdate?.phase === "installed" && appVersion === appliedUpdate.target && !appliedUpdateProgress(appliedUpdate, status)) verifiedUpdate = appliedUpdate;
  updateServiceWaitSince = undefined;
  serviceAvailability = undefined;
  silenceMemory = undefined;
  if (stageBeforeService) { const back = stageBeforeService; stageBeforeService = undefined; if (!completedSetup) { listOpened = false; showStage(back); } }
  ready = status.state === "ready";
  daemonVersion = String(status.version);
  upgradeNeeded = appVersion !== undefined && status.version !== appVersion && status.compatibleServiceVersion !== true;
  if ((statusProblem && !upgradeNeeded) || (problem === "SETUP_RUNNING" && !resultHeld) || (ready && (problem === "NOT_ANSWERING" || problem === "DAEMON_LOST" || (!upgradeNeeded && el("refusal-detail").textContent?.startsWith("App version "))))) clearDetails();
  // A start inside its bound records its reason without becoming a problem. Only that sentence is cleared here,
  // so the next status writes it again while the read still reports it and leaves every other detail alone.
  if (!problem && el("refusal-detail").textContent?.includes("The agent host for this space is starting.")) clearDetails();
  showOwnership();
  if (isTauri()) {
    agentApps.observeRunningAgents(runningAgents());
    if (!agentApps.busy && Date.now() - appsLoadedAt > 30_000 && agentApps.apps === undefined) { appsLoadedAt = Date.now(); void agentApps.load(); }
  }
  updateStatus = status.update as UpdateStatus | undefined;
  if (installerOnly() && typeof updateStatus?.notify === "boolean") notifyUpdates = updateStatus.notify;
  renderSettings();
  if (typeof status.computer === "string") renderComputerName(status.computer);
  const space = selectedSpace();
  const frameAccount = statusAccount(status);
  if (addingSpace) picker.observe(frameAccount);
  running.observe(frameAccount, Object.hasOwn(status, "account"));
  running.render();
  const reconnect = Array.isArray(status.reconnectNotSaved) ? status.reconnectNotSaved.filter((name): name is string => typeof name === "string") : [];
  const refusedSpaces = new Set([...reconnect, ...(frameAccount ? computerSpaces(frameAccount) : []).filter(spaceConnectionRefused).map(row => row.space)]);
  const recovered = ready && !upgradeNeeded && !setupActive && !loginActive && !refusedSpaces.has(space) && applicationRefusals.has(space) ? await checkConnectorRecovery(space, current, background) : undefined;
  if (!current()) return;
  observedReadySpaces = Array.isArray(status.managers) ? status.managers.filter(launchReady).map(item => String(item.space)).filter(name => !applicationRefusals.has(name)) : [];
  if (recovered && !observedReadySpaces.includes(space)) observedReadySpaces.push(space);
  observedReadySpaces = observedReadySpaces.filter(name => !refusedSpaces.has(name));
  for (const name of observedReadySpaces) incompleteRemovalRows.delete(name);
  managerReasons.clear();
  if (Array.isArray(status.managers)) for (const item of status.managers) if (typeof item.connection?.reason === "string") managerReasons.set(String(item.space), item.connection.reason);
  computerAccount = frameAccount;
  if (computerAccount?.hostSupport === "supported" || isSignedOutComputerAccount(computerAccount)) {
    computerRows.clear(); connections.clear();
    for (const [space] of approvalFailures) if (!computerAccount.spaces.some(row => row.space === space && closedApproval(row))) approvalFailures.delete(space);
    const managers = Array.isArray(status.managers) ? status.managers : [];
    const serviceIdentityRepair = new Map((Array.isArray(status.serviceIdentityRepair) ? status.serviceIdentityRepair : []).map(row => [row.space, row.unconfirmed ? "unconfirmed" as const : row.damaged ? "damaged" as const : "lost" as const]));
    const stale = new Map(managers.filter(manager => manager.startupFailure === "manager-cleanup-repair-required" || manager.lastRefusal === "Manager cleanup identity differs from its recorded instance").map(manager => [manager.space, manager]));
    const spaces = computerAccount.spaces.map(row => withHostStartup(row, managers)).map(row => {
      const manager = stale.get(row.space);
      if (manager?.hostingIntent === false && (row.observed === "removed on this computer" || (!row.desired && row.lastRefusal === "disconnect refused; inspect daemon status before retrying")))
        return { ...row, removalNeedsRepair: true as const };
      if (row.desired && manager?.hostingIntent === false) return { ...row, withdrawalNeeded: true as const };
      if (row.desired && manager?.startupFailure === "manager-cleanup-repair-required") return { ...row, hostingNeedsRepair: true as const };
      const serviceIdentityNeedsRepair = serviceIdentityRepair.get(row.space);
      return row.desired && row.observed !== "removed on this computer" && serviceIdentityNeedsRepair ? { ...row, serviceIdentityNeedsRepair } : row;
    });
    const listed = new Set(computerSpaces({ spaces }));
    for (const row of spaces) {
      if (reconnect.includes(row.space) || (!listed.has(row) && row.observed !== "local-state-error" && row.machineService !== "local-state-error")) continue;
      computerRows.set(row.space, row);
      connections.set(row.space, !spaceConnectionRefused(row) && row.observed === "connected" && observedReadySpaces.includes(row.space) ? "launch-ready" : row.observed);
    }
    const manager = Array.isArray(status.managers) ? status.managers.find(item => item.space === space) : undefined;
    if (recovered && observedReadySpaces.includes(space)) { instances.set(space, recovered); }
    else if (launchReady(manager) && observedReadySpaces.includes(space)) { instances.set(space, manager.instanceId); }
    else instances.delete(space);
    if (applicationRefusals.get(space) === "approval-pending" && !refusedSpaces.has(space)) connections.set(space, "approval-pending");
    showUnsavedReconnects(reconnect);
    if (ready && status.version) adds.observe(computerRows, connections, managers);
    connection = { space, state: connections.get(space) ?? "ready" };
    if (computerAccount.mode === "account" || computerAccount.mode === "sign-in-required" || isSignedOutComputerAccount(computerAccount) || computerRows.size || listOpened) { listOpened = true; showStage("finished"); buttons(); return; }
  }
  showUnsavedReconnects(reconnect);
  for (const name of observedReadySpaces) connections.set(name, "launch-ready");
  for (const [name, value] of connections) if (value === "launch-ready" && !observedReadySpaces.includes(name)) connections.delete(name);
  const otherSpaces = [...accountSpaces.keys()].filter(name => name !== space && !reconnect.includes(name) && !observedReadySpaces.includes(name));
  if (otherSpaces.length) void checkOtherSpaces(otherSpaces, current, background);
  if (connections.size && !editing && !linked) listOpened = true;
  if (!space && !editing && !setupActive && Array.isArray(status.managers) && status.managers.some(item => item.state === "starting")) { listOpened = true; showStage("finished"); buttons(); return; }
  if (upgradeNeeded) {
    state("ready", space);
    showStage(stage);
    buttons(); return;
  }
  if (space && !editing && !setupActive && !choosingSpace) {
    const manager = Array.isArray(status.managers) ? status.managers.find((item) => item.space === space) : undefined;
    if (reconnect.includes(space)) { connection = { space, state: "reconnect-not-saved" }; buttons(); return; }
    if (recovered || launchReady(manager) && !applicationRefusals.has(space)) { instances.set(space, recovered ?? manager.instanceId); state("launch-ready", space); buttons(); return; }
    instances.delete(space);
    if (manager?.connection) {
      state("connected", space);
      refusal(new DaemonRefusal(manager.connection.state === "offline" ? "OFFLINE" : "SPACE_UNREACHABLE", String(manager.connection.reason)), true);
      buttons(); return;
    }
    const recoveryState = applicationRefusals.get(space);
    const service = recoveryState ? undefined : await request({ op: "service-status", space }, background);
    if (!current()) return;
    state(recoveryState === "missing" ? "no-application" : recoveryState ?? (service?.state === "connected" ? "ready" : String(service?.state)), space);
    // A Manager's reason and next step are written for a terminal: Details keeps the reason, the card says it plainly (rule 0).
    // It comes from this status read, so the next read that no longer reports it clears it.
    // A start still inside the daemon's own launch bound is Starting, the same word as the pill. The daemon gives a launch
    // 90 seconds before it stops the child and reports the failure, so only a start older than that, or a state other than
    // starting, is the failure card.
    const stillStarting = manager?.state === "starting" && startOutcome(manager, Date.now()).word === "Reconnecting";
    const silent = silentManagerRefusal(manager);
    if (silent) { refusal(silent, true); buttons(); return; }
    if (manager?.accessObservation === "space-access-unconfirmed") showRefusalDetail(new DaemonRefusal("MANAGER_UNAVAILABLE", ROW_COPY.spaceAccessUnconfirmed));
    else if (manager?.reason && stillStarting) showRefusalDetail(new DaemonRefusal("MANAGER_UNAVAILABLE", forTerminal(manager.reason) ? "The agent host for this space is starting." : `The agent host for this space is starting. The background service said: ${manager.reason}`));
    if (manager?.reason && !stillStarting) refusal(new DaemonRefusal("MANAGER_UNAVAILABLE", forTerminal(manager.reason) ? "The agent host for this space stopped." : `The agent host for this space stopped. The background service said: ${manager.reason}`), true);
  } else { state("ready", space); if (stage === "connect") showStage("connect"); }
  buttons();
}
function showUnsavedReconnects(spaces: readonly string[]): void {
  for (const [space, row] of computerRows) if (row.observed === "reconnect-not-saved" && !spaces.includes(space)) {
    computerRows.delete(space); connections.delete(space);
  }
  for (const space of spaces) showUnsavedReconnect(space);
}
function showUnsavedReconnect(space: string): void {
  computerRows.set(space, { space, desired: true, observed: "reconnect-not-saved" });
  connections.set(space, "reconnect-not-saved");
}
async function checkOtherSpaces(names: readonly string[], current: () => boolean, background: boolean): Promise<void> {
  for (const name of names) {
    if (!current()) return;
    const service = await request({ op: "service-status", space: name }, background).catch(() => undefined);
    if (!current()) return;
    if (service?.state === "approval-pending") connections.set(name, "approval-pending");
    else if (service) connections.delete(name);
    if (connections.size && !editing && !linked) listOpened = true;
    if (listOpened && !editing && !setupActive) showStage("finished");
  }
}
/** Only scoped service and Manager evidence clears a connector refusal. This never repeats Setup. */
async function checkConnectorRecovery(space: string, current: () => boolean, background: boolean): Promise<string | undefined> {
  const service = await request({ op: "service-status", space }, background).catch(() => undefined);
  if (!current() || service?.space !== space) return;
  const manager = service.manager as { space?: string; instanceId: string; state?: string; connectors?: unknown[] } | undefined;
  const previous = applicationRefusals.get(space);
  if (service.state === "approval-pending") applicationRefusals.set(space, "approval-pending");
  else if (manager?.space === space && launchReady(manager) && ["connected", "connecting", "disconnected", "not-requested"].includes(String(service.state))) {
    if (service.state === "connected") applicationRefusals.delete(space);
    else applicationRefusals.set(space, "ready");
  } else if (manager?.space === space && manager.state === "answering" && Array.isArray(manager.connectors) && !manager.connectors.some(item => (item as { state?: string } | null)?.state === "available")) {
    applicationRefusals.set(space, "missing");
    return;
  } else return;
  if (problem === "NO_AVAILABLE_CONNECTOR" || (!problem && previous !== applicationRefusals.get(space))) {
    clearDetails(); notice(""); progress = progressNames.map(() => "waiting"); renderProgress();
  }
  if (!applicationRefusals.has(space)) return manager?.instanceId;
}
/** Before the first sign-in no service is set up, which is not a problem; a stopped one is. */
function notSetUpYet(error: unknown): boolean {
  return !listOpened && error instanceof DaemonRefusal && error.code === "NOT_RUNNING" && error.detail?.installed !== true;
}
function observeMissingService(error: unknown): void {
  if (!(error instanceof DaemonRefusal) || error.code !== "NOT_RUNNING") { serviceAvailability = undefined; return; }
  serviceAvailability = error.detail?.installed === true && error.detail?.stopped === "by-you" ? "stopped" : error.detail?.installed !== true ? "not-set-up" : undefined;
  const detailAccount = error.detail?.account as { idpUrl?: unknown; label?: unknown } | undefined;
  const detailIdp = typeof detailAccount?.idpUrl === "string" ? detailAccount.idpUrl : undefined;
  const detailLabel = typeof detailAccount?.label === "string" && detailAccount.label.trim() ? detailAccount.label.trim() : undefined;
  if (!computerAccount && detailIdp
    && ![...signedOutProviders].some(item => sameProvider(item, detailIdp))) {
    computerAccount = { idpUrl: detailIdp, ...(detailLabel ? { label: detailLabel } : {}), mode: "account", hostSupport: "unknown", spaces: [] };
    running.observe(computerAccount, true);
    running.render();
  }
}

function observeUpdateServiceGap(error: unknown): boolean {
  statusReadDone = true;
  // With no service set up there is no service to restart, so the installed app is the whole update, for as long as reads keep
  // saying so (its callers have already run observeNoServiceMark). A read made during the window's own setup or action proves
  // nothing: setup can move the service and its receipt.
  const noService = noServiceSetUp(error) && !setupActive && !busy;
  if (appliedUpdate?.phase !== "installed" || appliedUpdate === verifiedUpdate || appVersion !== appliedUpdate.target || continuityLoss(appliedUpdate)) return false;
  if (noService) { noServiceTarget = appliedUpdate.target; updateServiceWaitSince = undefined; return false; }
  if (!(error instanceof DaemonRefusal) || !["NOT_RUNNING", "SERVICE_STOPPED", "NOT_ANSWERING", "DAEMON_LOST"].includes(error.native ?? error.code)) return false;
  updateServiceWaitSince ??= Date.now();
  serviceAvailability = undefined;
  ready = false;
  serviceStatus = undefined;
  clearDetails();
  notice("");
  showStage(stage);
  buttons();
  return true;
}
/** The window already knows a removed service is gone, so the pill says Not set up before the next status read. */
function markServiceRemoved(): void {
  serviceAvailability = "not-set-up";
  connections.clear();
  computerRows.clear();
  approvalFailures.clear();
  renderConnections();
  showStage(stage);
}
function showServiceWord(): boolean {
  if (problem === "NOT_ANSWERING" || problem && !statusProblem) return false;
  return Boolean(serviceAvailability && (serviceAvailability === "stopped" || listOpened));
}
const watchRecovery = cancelledWatchRecovery(() => {
  if (watchReconnect) clearTimeout(watchReconnect);
  watchReconnect = setTimeout(() => {
    watchReconnect = undefined;
    if (!appApplyRunning) startStatusWatch();
    else watchRecovery.cancelled(true);
  }, 1000);
});

function startStatusWatch(): void {
  if (!isTauri() || watchActive || watchStarting) return;
  watchStarting = true;
  const events = new Channel<Frame>();
  events.onmessage = (frame) => {
    if (frame.event !== "status" || !frame.result) return;
    if (appPlatform === "win32") statusFrameNumbers.set(frame.result, ++statusFrameNumber);
    watchStarting = false;
    watchActive = true;
    setWatchMode(typeof frame.watchMode === "string" ? frame.watchMode : "push");
    // The service answered, so no read now says no service is set up, even while the frame itself waits for the window.
    if (noServiceTarget !== undefined) { noServiceTarget = undefined; renderSettings(); showStage(stage); }
    if (busy || rowOperation || selectionPending || appApplyRunning) {
      if (addingSpace) picker.observe(statusAccount(frame.result));
      deferredStatus = frame.result; return;
    }
    deferredStatus = undefined;
    lastTickAt = Date.now();
    const space = selectedSpace();
    const generation = ++refreshGeneration;
    const current = () => generation === refreshGeneration && space === selectedSpace();
    void applyStatus(frame.result, current, true).then(async () => {
      if (!current()) return;
      void refreshPresence(connected()).catch(error => notice(String(error), true));
      void checkAppUpdates(); void applyAppUpdate(false, true);
    }).catch(error => { if (current()) refusal(error, true); });
  };
  void daemon.send({ op: "status-watch" }, events).then((frame) => {
    watchStarting = false;
    watchActive = false;
    const result = requireResult(frame);
    if (initialized && result.closed === true && !upgradeNeeded) {
      if (watchReconnect) clearTimeout(watchReconnect);
      watchReconnect = setTimeout(() => {
        watchReconnect = undefined;
        if (!watchActive && !watchStarting && !tickRunning && !busy && !rowOperation && !appApplyRunning) void refresh("background");
      }, 1000);
    }
  }).catch((error: unknown) => {
    watchStarting = false;
    watchActive = false;
    if (error instanceof DaemonRefusal && error.code === "APP_READ_CANCELLED") watchRecovery.cancelled(appApplyRunning);
    return reportReadFailure(error, statusWatchFailed);
  });
  async function statusWatchFailed(error: unknown): Promise<void> {
    observeNoServiceMark(error);
    if (error instanceof DaemonRefusal && error.code === "UNKNOWN_OP") {
      setWatchMode("poll");
      return;
    }
    if (error instanceof DaemonRefusal && error.code === "VERSION_MISMATCH") {
      const mode = typeof error.detail?.watchMode === "string" ? error.detail.watchMode : "version-mismatch";
      setWatchMode(mode);
      const statusObj = error.result?.status;
      if (statusObj && typeof statusObj === "object" && !Array.isArray(statusObj)) {
        const status = statusObj as Record<string, unknown>;
        if (appPlatform === "win32") statusFrameNumbers.set(status, ++statusFrameNumber);
        const space = selectedSpace();
        const generation = ++refreshGeneration;
        await applyStatus(status, () => generation === refreshGeneration && space === selectedSpace(), true);
      } else {
        upgradeNeeded = true;
        if (typeof error.detail?.daemonVersion === "string") daemonVersion = error.detail.daemonVersion;
      }
      statusProblem = true;
      showStage(stage);
      buttons();
      return;
    }
    if (!busy && !loginActive && !setupActive) {
      if (observeUpdateServiceGap(error)) return;
      observeMissingService(error);
      ready = false; serviceStatus = undefined; renderSettings();
      if (showServiceWord()) { statusProblem = false; problem = undefined; upgradeNeeded = false; if (!listOpened) stageBeforeService = stage; listOpened = true; showStage("finished"); buttons(); return; }
      state("unavailable");
      if (!(problem && !statusProblem)) {
        if (!(notSetUpYet(error) && (stage === "welcome" || stage === "sign-in"))) refusal(error, true);
      }
      if (listOpened) showStage("finished");
      buttons();
    }
  }
}
async function refresh(reason?: "power" | "background" | "check-add"): Promise<boolean | void> {
  const background = reason === "background", space = selectedSpace();
  const generation = ++refreshGeneration;
  const current = () => generation === refreshGeneration && space === selectedSpace();
  try {
    const status = await request({ op: "status" }, background);
    if (appPlatform === "win32") statusFrameNumbers.set(status, ++statusFrameNumber);
    if (current()) deferredStatus = undefined;
    if (reason === "check-add") return await showStatus(status, current, false);
    await applyStatus(status, current, background);
    if (!current()) return;
    if (initialized && ready && !upgradeNeeded && !watchActive && !watchStarting) startStatusWatch();
    buttons();
    return status.state === "ready";
  } catch (error) {
    if (!current()) return;
    observeNoServiceMark(error);
    if (reason === "check-add") { statusProblem = true; showRefusalDetail("Cotal couldn’t read the space’s status. Check again."); return; }
    if (error instanceof DaemonRefusal && error.code === "SETUP_RUNNING") { problem = "SETUP_RUNNING"; showStage(stage); return; }
    if (observeUpdateServiceGap(error)) return;
    observeMissingService(error);
    silenceMemory = observeSilence(silenceMemory, error instanceof DaemonRefusal && serviceSilence(error), Date.now()).memory;
    selectionPending = false;
    ready = false; serviceStatus = undefined; renderSettings();
    if (appliedUpdate?.phase === "installed" && !updateDone(appliedUpdate) && appVersion === appliedUpdate.target && serviceAvailability !== "stopped" && !noServiceSetUp(error) && error instanceof DaemonRefusal && ["NOT_RUNNING", "NOT_ANSWERING", "DAEMON_LOST"].includes(error.code)) {
      updateServiceWaitSince ??= Date.now();
      showStage(stage);
      return;
    }
    if (showServiceWord()) { statusProblem = false; problem = undefined; upgradeNeeded = false; if (!listOpened) stageBeforeService = stage; listOpened = true; showStage("finished"); buttons(); return; }
    state("unavailable");
    // An error from an action stays until the person acts on it; a background check never replaces it.
    if (problem && !statusProblem) { buttons(); return; }
    if (reason === "power" && !(error instanceof DaemonRefusal && error.code === "NOT_RUNNING")) {
      refusal(new DaemonRefusal("OPERATION_UNKNOWN", error instanceof Error ? error.message : String(error)), true);
    } else if (!(notSetUpYet(error) && (stage === "welcome" || stage === "sign-in") && !loginActive)) refusal(error, true);
    if (listOpened) showStage("finished");
  }
  buttons();
}
async function spaces(refreshCatalog: boolean): Promise<void> {
  const activeProvider = signedInProvider ?? providers.get(selectedSpace()) ?? computerAccount?.idpUrl;
  const result = await request({ op: "spaces", refresh: refreshCatalog });
  signedInProvidersKnown = Array.isArray(result.signedInProviders);
  signedInProviders = Array.isArray(result.signedInProviders) ? result.signedInProviders.filter((item): item is string => typeof item === "string") : [];
  const select = el<HTMLSelectElement>("space"); const previous = select.value;
  const connectedProviders = [...providers].filter(([space]) => connections.has(space));
  const retainedSpaces = [...accountSpaces].filter(([space]) => connections.has(space) || computerAccount?.spaces.some(row => row.space === space));
  select.replaceChildren(new Option("Choose a space", "")); providers.clear(); accountSpaces.clear();
  if (!Array.isArray(result.spaces)) throw new Error("The background service returned no space list.");
  for (const item of result.spaces) {
    if (!item || typeof item.space !== "string" || item.mode !== "user") continue;
    accountSpaces.set(item.space, { space: item.space, provider: typeof item.idp === "string" ? item.idp : undefined, label: String(item.label ?? item.space), ...(typeof item.catalogId === "string" ? { catalogId: item.catalogId } : {}), ...(typeof item.kind === "string" ? { kind: item.kind } : {}), ...(typeof item.role === "string" ? { role: item.role } : {}) });
    select.add(new Option(shownSpaceLabel(typeof item.label === "string" ? item.label : undefined, item.space), item.space));
    if (typeof item.idp === "string") providers.set(item.space, item.idp);
  }
  for (const [space, entry] of retainedSpaces) if (!accountSpaces.has(space)) accountSpaces.set(space, { space, label: entry.label });
  for (const [space, provider] of connectedProviders) {
    if (!providers.has(space)) providers.set(space, provider);
    if (![...select.options].some(option => option.value === space)) select.add(new Option(spaceName(space), space));
  }
  const initial = initialSpace([...accountSpaces.values()], requestedSpace);
  const preferred = addingSpace ? undefined : [connections.has(previous) ? previous : undefined, initial, previous, ...observedReadySpaces]
    .find(space => space && accountSpaces.has(space) && canSelect(space));
  if (preferred) select.value = preferred;
  choosingSpace = !preferred;
  const message = catalogRefreshNotice(result, activeProvider ?? providers.get(select.value));
  if (message) notice(message);
  buttons();
}
function applyPendingStatus(read: boolean, after?: () => void): void {
  const status = deferredStatus;
  if (!status && !read) return;
  deferredStatus = undefined;
  const generation = refreshGeneration;
  const space = selectedSpace();
  const current = () => generation === refreshGeneration && space === selectedSpace();
  const pending = read ? refresh() : applyStatus(status!, current, true);
  void pending.then(after).catch(error => { if (current()) refusal(error, true); });
}
async function action(message: string | undefined, fn: () => Promise<unknown>, anchor?: string, onProgress?: (end: () => void) => void): Promise<void> {
  if (busy) return; busy = true; refreshGeneration++; buttons();
  const endProgress = message === undefined ? () => {} : beginActionProgress(message, anchor);
  onProgress?.(endProgress);
  const visit = homeVisit;
  try { await fn(); } catch (error) { if (visit === homeVisit) refusal(error); }
  finally {
    endProgress();
    refreshGeneration++; busy = false; showStage(stage);
    const read = refreshAfterAction;
    refreshAfterAction = false;
    applyPendingStatus(read, () => { if (visit === homeVisit && repairDone && repairPlan && repairFailureDetail) showRefusalDetail(repairFailureDetail); });
    if (retrySignIn) { retrySignIn = false; beginSignIn(); el<HTMLFormElement>("login-form").requestSubmit(); }
  }
}
function nextAfterSignIn(): void {
  editing = false;
  connection = undefined;
  const unavailable = unavailableLinkNotice([...accountSpaces.values()], requestedSpace, accountSpaces.get(selectedSpace()));
  showStage("connect", true);
  if (unavailable) notice(unavailable);
  else if (!selectedSpace() && !el<HTMLSelectElement>("space").options[1]) { problem = "NO_SPACES"; showStage("connect", true); }
}
el<HTMLInputElement>("provider").value = COTAL_CLOUD_IDP;
el("other-host").addEventListener("click", () => { customHost = true; el<HTMLInputElement>("provider").value = ""; showStage(stage); el("provider").focus(); });
el("cloud-host").addEventListener("click", () => { customHost = false; el<HTMLInputElement>("provider").value = COTAL_CLOUD_IDP; showStage(stage); el("login").focus(); });
el("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void action(progressCopy.signIn, async () => {
    const visit = homeVisit;
    loginActive = true; editing = true; clearDetails(); notice(""); showStage("sign-in", true);
    try {
      const provider = canonicalProvider(el<HTMLInputElement>("provider").value.trim());
      if (!ready) { await startService(); await refresh(); if (!ready) throw new Error("The background service is not ready."); }
      const result = await request({ op: "login", idp: provider });
      problem = undefined;
      if (result.outcome !== "signed-in") {
        const reason = String(result.reason ?? "refused");
        const code = reason === "unreachable" ? "SIGN_IN_UNREACHABLE" : reason.toUpperCase().replaceAll("-", "_");
        const detail = reason === "authorization-refused" ? "The sign-in service refused the request." : String(result.message ?? "Sign-in was not completed.");
        throw new DaemonRefusal(code, detail);
      }
      signedInProvider = provider;
      for (const space of approvalFailures.keys()) if (sameProvider(providers.get(space) ?? computerAccount?.idpUrl, provider)) approvalFailures.delete(space);
      for (const item of signedOutProviders) if (sameProvider(item, provider)) signedOutProviders.delete(item);
      notice(""); await spaces(true); await refresh();
      if (visit !== homeVisit) return;
      if (computerAccount?.hostSupport === "supported" && computerAccount.mode === "account") {
        editing = false; completedSetup = true; listOpened = true; showStage("finished");
        const unavailable = unavailableLinkNotice([...accountSpaces.values()], requestedSpace, undefined, false);
        if (unavailable) notice(unavailable);
      } else nextAfterSignIn();
      const kept = keptCredentialsNotice(result);
      if (kept) notice([el("notice-wrap").classList.contains("expanded") ? el("notice").textContent : "", kept].filter(Boolean).join(" "));
    } finally {
      loginActive = false; approval = undefined;
      if (countdown) clearInterval(countdown);
      el("approval").hidden = true; el("approval-browser-help").hidden = true;
      text("approval-link", ""); text("copy-link-status", "");
    }
  }, undefined, end => { endSignInProgress = end; });
});
// The Settings copy of the service button runs the main window's recovery, then shows it there.
el("settings-service-fix").addEventListener("click", () => {
  if (el("settings-service-fix").dataset.action === "connect") { if (!busy) { selectView("view-connection"); connect("resume"); } return; }
  if (el<HTMLButtonElement>("recover").disabled || el("recovery-panel").hidden) return;
  selectView("view-connection");
  el("recover").click();
});
el("recover").addEventListener("click", () => {
  if (el("recover").dataset.action === "none") return;
  if (busy) { if (problem === "EXPIRED" && !retrySignIn) { retrySignIn = true; showStage(stage); } return; }
  const recovery = el("recover").dataset.action;
  if (recovery === "apps") { openApps(); return; }
  appsServiceCard = undefined; appsOwnerUnconfirmed = false;
  const keepNotAnswering = problem === "NOT_ANSWERING" && recovery === "refresh";
  // Setup stays interrupted until the reinstall replaces this app, so its card stays and shows the progress.
  const keepInterrupted = problem === "SETUP_INTERRUPTED" && recovery === "reinstall";
  const retryProvider = problem === "SIGN_IN_UNREACHABLE" ? el<HTMLInputElement>("provider").value : undefined;
  if (!keepNotAnswering && !keepInterrupted) problem = undefined;
  notice("");
  if (recovery === "login") { beginSignIn(); if (retryProvider) el<HTMLInputElement>("provider").value = retryProvider; el<HTMLFormElement>("login-form").requestSubmit(); }
  else if (recovery === "repair") void action(progressCopy.planRepair, () => openRepair(problem === "SAVED_SERVICE_IDENTITY" ? selectedSpace() : undefined));
  else if (recovery === "installer") void openBrowser(latestReleaseUrl).catch(refusal);
  // Asks for the update result once. It checks for no update and installs, applies or starts nothing.
  else if (recovery === "result") void checkUpdateResult();
  // Setup stopped partway: check for an update if none is held, then apply the verified version offered.
  else if (recovery === "reinstall") void reinstallAfterStop(true);
  else if (recovery === "connect") connect("resume");
  else if (recovery === "spaces") void action(progressCopy.refreshSpaces, async () => { await spaces(true); nextAfterSignIn(); });
  else if (recovery === "disk") void action(progressCopy.checkDisk, async () => { clearDetails(); await refresh(); });
  else if (recovery === "start") void action(progressCopy.startService, startStoppedService);
  else if (recovery === "install") void action(progressCopy.installService, async () => {
    clearDetails();
    await startService();
    await refresh();
    if (!ready) throw new Error("The background service is not ready.");
    notice("");
  });
  // The space rides along so the copy reopened from Applications continues the setup the person chose.
  else if (recovery === "move") void showActionProgress(progressCopy.moveApp, () => invoke("move_to_applications", { forSetup: selectedSpace() || undefined })).then(() => { lastMoveFailure = undefined; }, error => setupMoveFailed(error));
  // Opens the copy already in Applications and quits this one; that copy is never replaced.
  else if (recovery === "open") void showActionProgress(progressCopy.openApp, () => invoke("open_installed_app")).then(() => { lastMoveFailure = undefined; }, error => setupMoveFailed(error));
  else void action(progressCopy.checkConnection, async () => { if (!keepNotAnswering) clearDetails(); await checkNow(); });
});
async function startStoppedService(): Promise<void> {
  clearDetails();
  const result = await request(SERVICE_START).catch((error: unknown) => {
    if (error instanceof DaemonRefusal && !servicePowerUnconfirmed(error)) {
      if (error.message) throw error;
      const code = error.native ?? error.code;
      const message = code === "TARGET_NOT_FOUND" ? "Cotal couldn't find the installed background service to start it."
        : code === "TARGET_UNAVAILABLE" ? "Cotal couldn't verify that the background service could start."
        : code === "CONFLICT" ? "The recorded background service could not be started by this installation."
        : refusalView(code).description;
      throw new DaemonRefusal(error.code, message, error.native);
    }
    return undefined;
  });
  if (result?.state === "start-requested") {
    refreshAfterAction = !watchActive;
    return;
  }
  await recheckServicePower("start");
}
async function recheckServicePower(operation: "stop" | "start", review = stopReviewGeneration): Promise<void> {
  clearDetails();
  servicePowerUnknown = operation;
  showStage(stage);
  try {
    if (operation === "start") {
      await new Promise<void>(resolve => setTimeout(resolve, 2000));
      await refresh("power");
      return;
    }
    const deadline = Date.now() + 10_000;
    let observedReady = true;
    while (Date.now() < deadline) {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(1_000, deadline - Date.now())));
      if (activeView !== "view-settings" || review !== stopReviewGeneration) return;
      observedReady = (await refresh("power")) === true;
      if (!observedReady) break;
    }
    if (activeView === "view-settings" && review === stopReviewGeneration) {
      if (observedReady) {
        el<HTMLDetailsElement>("service-log").open = false;
        stopRefusal = { description: "The background service is still running. It wasn't stopped.", action: "stop", label: "Stop again" };
      } else selectView("view-connection");
    }
  } finally { servicePowerUnknown = undefined; }
}
/** The install request's progress lines all say "running"; only its result ends them, so the list resets. */
async function startService(): Promise<void> {
  try { await showActionProgress(progressCopy.installService, () => request({ op: "install" })); }
  finally { progress = progressNames.map(() => "waiting"); renderProgress(); }
}
el("open-approval").addEventListener("click", () => void openApprovalPage(true));
function beginSignIn(space = selectedSpace(), targetProvider?: string): void {
  if (busy) return;
  editing = true;
  const provider = targetProvider ?? providers.get(space) ?? (!customHost && !linked ? computerAccount?.idpUrl ?? COTAL_CLOUD_IDP : undefined);
  if (provider) el<HTMLInputElement>("provider").value = provider;
  customHost = !isCotalCloudIdp(el<HTMLInputElement>("provider").value);
  notice(""); clearDetails(); progress = progressNames.map(() => "waiting"); showStage("sign-in", true);
}
function closePicker(): void {
  picker.reset();
  addingSpace = choosingSpace = editing = false;
  showStage("finished");
  if (activeView === "view-connection") el("another-space").focus();
}
el("change-space").addEventListener("click", () => { if (!busy && !rowOperation) closePicker(); });
async function refreshAddSpacePicker(): Promise<void> {
  notice(""); clearDetails(); connection = undefined;
  const load = picker.refresh(() => spaces(true));
  showStage("finished");
  try { await load; } catch (error) { showRefusalDetail(error); }
}
async function openAddSpace(target?: string, provider?: string): Promise<void> {
  await action(progressCopy.loadSpaces, async () => {
    editing = addingSpace = choosingSpace = true;
    progress = progressNames.map(() => "waiting");
    await refreshAddSpacePicker();
    if (!target || !addingSpace) return;
    const entry = [...accountSpaces.values()].find(item => (item.space === target || item.catalogId === target) && sameProvider(item.provider, provider));
    if (!entry || !sameProvider(computerAccount?.idpUrl, provider) || computerAccount?.mode !== "account") {
      closePicker();
      notice(unavailableLinkNotice([], target, undefined, false) ?? "");
      return;
    }
    const select = el<HTMLSelectElement>("space");
    if (![...select.options].some(option => option.value === entry.space && !option.disabled)) {
      closePicker();
      notice(standing(entry.space) === "using" ? `${spaceName(entry.space)} is already on this computer.` : `Cotal can't add ${spaceName(entry.space)} right now. Check its status on Home.`);
      return;
    }
    select.value = entry.space;
    picker.choose();
  });
  if (addingSpace && activeView === "view-connection") el("space").focus();
}
el("another-space").addEventListener("click", () => void openAddSpace());
el("retry-login").addEventListener("click", () => beginSignIn());
el("sign-in-again").addEventListener("click", () => {
  if (busy) return;
  const recoverSignIn = !el("sign-in-again").hidden;
  customHost = false;
  beginSignIn();
  if (recoverSignIn) el<HTMLFormElement>("login-form").requestSubmit();
});
/** Set up the selected space. The person's Connect shows its progress; the window bringing an older service onto its
 *  version shows none, because Home's card already says what the service is doing. */
function connect(origin: "person" | "service" | "resume"): void {
  if (el<HTMLButtonElement>("connect").disabled || addingSpace && origin !== "person") return;
  void action(origin === "service" ? undefined : progressCopy.connect, connectSelectedSpace);
}
el("connect").addEventListener("click", event => {
  if (addingSpace && picker.selected() === "restore") {
    if (event.isTrusted && !el<HTMLButtonElement>("connect").disabled && !el("connect").closest("[hidden]")) void rowAction(selectedSpace(), "add");
  } else connect("person");
});
async function connectSelectedSpace(): Promise<void> {
  if (connected() || selectionPending || applicationRefusals.get(selectedSpace()) === "missing" || !ready || !selectedSpace()) return;
  if (addingSpace ? picker.selected() !== "setup" : !canSelect(selectedSpace())) return;
  if (networkState(computerSummary(computerAccount ? computerSpaces(computerAccount) : [], false)) === "offline") return;
  const space = selectedSpace(); const idp = providers.get(space) ?? el<HTMLInputElement>("provider").value.trim();
  const visit = homeVisit;
  setupActive = true; editing = false; applications = []; clearDetails(); notice("");
  setupWaitStarted = Date.now();
  progress = ["running", "waiting", "waiting", "waiting", "waiting"]; renderProgress(); showStage("connect", true);
  try {
    const result = await request({ op: "setup", space, idp });
    if (result.launchReady !== true || !launchReady(result.manager)) throw new Error("Setup did not confirm that this computer can launch agent applications.");
    // A watch frame received during setup can precede the confirmed Manager result.
    if (deferredStatus) refreshAfterAction = true;
    applicationRefusals.delete(space); upgradeNeeded = false;
    instances.set(space, (result.manager as { instanceId: string }).instanceId);
    progress = progressNames.map(() => "done"); renderProgress();
    addedManager = addingSpace ? instances.get(space) : undefined;
    completedSetup = true; addingSpace = false; choosingSpace = false; listOpened = true;
    if (result.state === "reconnect-not-saved") { showUnsavedReconnect(space); connection = { space, state: "reconnect-not-saved" }; }
    else state("launch-ready", space);
    notice(""); showStage("finished", true);
  } catch (error) {
    if (visit !== homeVisit) { refreshAfterAction = true; return; }
    const failed = progress.indexOf("failed");
    const active = progress.indexOf("running");
    if (failed < 0) progress[active < 0 ? 4 : active] = "failed"; renderProgress();
    if (upgradeNeeded && error instanceof DaemonRefusal && (error.native === "SEATS_ACTIVE" || error.code === "SEATS_ACTIVE")) {
      // An agent started after the last check. Keep waiting for it rather than taking over the window.
      nextServiceUpdate = Date.now() + 600_000;
      progress = progressNames.map(() => "waiting"); renderProgress();
      setupActive = false; state("launch-ready", space); showStage("finished");
      return;
    }
    if (error instanceof DaemonRefusal && error.native === "NO_AVAILABLE_CONNECTOR") { applicationRefusals.set(space, "missing"); state("no-application", space); }
    else if (error instanceof DaemonRefusal && (error.code === "APPROVAL_PENDING" || error.native === "APPROVAL_PENDING")) {
      addingSpace = false; choosingSpace = false; listOpened = true; problem = undefined; state("approval-pending", space); showStage("finished"); return;
    } else state("unavailable", space);
    throw error;
  } finally { setupActive = false; setupWaitStarted = undefined; }
}
el("sync").addEventListener("click", () => void action(progressCopy.refreshSpaces, async () => {
  if (addingSpace) return refreshAddSpacePicker();
  notice(""); await spaces(true);
}));
el("refresh").addEventListener("click", () => {
  if (busy) return;
  if (!refreshOwnership.pending()) void showActionProgress(progressCopy.checkConnection, refreshOwnership);
  void action(progressCopy.checkConnection, checkNow);
});
el("space").addEventListener("change", () => {
  signedInProvider = undefined; connection = undefined;
  const space = selectedSpace();
  if (addingSpace) picker.choose();
  selectionPending = Boolean(space) && !addingSpace;
  refreshGeneration++;
  progress = progressNames.map(() => "waiting"); clearDetails(); notice(""); showStage(stage); buttons();
  if (selectionPending) void showActionProgress(progressCopy.checkConnection, refresh);
});
function openDashboard(fromTray = false): void {
  const verified = (space: string) => !upgradeNeeded && connections.get(space) === "launch-ready" && !!instances.get(space) && !spaceConnectionRefused(computerRows.get(space));
  const selected = selectedSpace();
  const space = fromTray && !verified(selected) ? [...connections.keys()].find(name => verified(name) && providers.has(name) && accountSpaces.get(name)?.catalogId !== undefined) ?? selected : selected;
  const provider = providers.get(space) ?? (space === selected ? computerAccount?.idpUrl ?? el<HTMLInputElement>("provider").value.trim() : undefined);
  const spaceId = accountSpaces.get(space)?.catalogId, instanceId = instances.get(space);
  if (computerAccount?.hostSupport === "supported" && computerAccount.mode !== "sign-in-required" && provider) {
    const url = new URL("/machines", approvalUrl(provider));
    if (!fromTray && spaceId && addedManager && instanceId === addedManager && verified(space)) url.searchParams.set("space", spaceId);
    void showDashboardInBrowser(url.href);
  } else if (verified(space) && spaceId && instanceId && provider) void showDashboardInBrowser(machinesUrl(provider, spaceId, instanceId));
  else {
    selectView("view-connection");
    el("connection-title").focus();
    const hasSpace = space || listedConnections().all.length > 0;
    notice(!hasSpace ? "Connect this computer to a space first, then open the dashboard."
      : !verified(space) ? "Cotal can’t open the dashboard until this space is connected. Its row says what it’s waiting for."
        : "Cotal doesn’t know a dashboard page for this space.");
  }
}
async function showDashboardInBrowser(url: string): Promise<void> {
  try { await openBrowser(url); }
  catch (error) { refusal(error); }
}
el("dashboard").addEventListener("click", () => { if (!el<HTMLButtonElement>("dashboard").disabled) openDashboard(); });
async function readServiceLog(): Promise<void> {
  const button = el<HTMLButtonElement>("refresh-log");
  if (button.disabled) return;
  const endProgress = beginActionProgress(progressCopy.readLog, "service-log-status");
  button.disabled = true;
  try {
    const result = await request({ op: "log" });
    if (typeof result.text !== "string") throw new Error("The background service log reply is unsupported.");
    text("service-log-text", result.text);
    text("service-log-status", !result.text ? "No background service log has been recorded." : result.truncated ? "Showing recent output. Older lines were omitted." : "Recent background service output.");
  } catch (error) {
    text("service-log-text", "");
    text("service-log-status", error instanceof Error ? error.message : String(error));
  } finally { endProgress(); button.disabled = false; }
}
el("refresh-log").addEventListener("click", () => void readServiceLog());
el("service-log").querySelector("summary")!.addEventListener("click", () => {
  if (!el<HTMLDetailsElement>("service-log").open) void readServiceLog();
});
// The row "Show this space" names carries a mark for 1.5 s, because focus is invisible after a pointer click. A new press restarts it,
// and a list that is drawn again meanwhile keeps it.
const HIGHLIGHT_MS = 1500;
let highlightedSpace: string | undefined;
let highlightTimer: ReturnType<typeof setTimeout> | undefined;
const visibleSpaceRows = () => document.querySelectorAll<HTMLElement>("#connected-spaces > li, #review-spaces > li");
function highlightRow(space: string): void {
  if (highlightTimer) clearTimeout(highlightTimer);
  highlightedSpace = space;
  for (const item of visibleSpaceRows()) item.toggleAttribute("data-highlight", item.dataset.space === space);
  highlightTimer = setTimeout(() => {
    highlightTimer = undefined; highlightedSpace = undefined;
    for (const item of visibleSpaceRows()) item.removeAttribute("data-highlight");
  }, HIGHLIGHT_MS);
}
el("open-row").addEventListener("click", () => {
  const row = [...visibleSpaceRows()].find(item => item.dataset.space === el("open-row").dataset.space);
  if (!row) return;
  highlightRow(row.dataset.space!);
  row.tabIndex = -1; row.focus(); row.scrollIntoView({ block: "nearest" });
});
el("connection-status").addEventListener("click", () => {
  goHome();
  if (!el("details").hidden) {
    el<HTMLDetailsElement>("details").open = true;
    el("details").querySelector<HTMLElement>("summary")!.focus();
  } else {
    const row = [...visibleSpaceRows()].find(item => item.querySelector('.space-word[data-tone="problem"]'));
    if (row) row.tabIndex = -1;
    (row ?? el("connection-title")).focus();
    (row ?? el("connection-title")).scrollIntoView({ block: "nearest" });
  }
});
function renderApps(): void {
  agentApps.renderPanel(el("app-list"), el("apps-message"), el<HTMLButtonElement>("apps-refresh"),
    { root: el("app-detail"), logo: el("app-detail-logo"), title: el("app-detail-title"), body: el("app-detail-body") },
    ["apps-title", "apps-description", "apps-actions", "apps-group-heading", "app-list", "apps-footer"].map(id => el(id)));
  const management = agentApps.management;
  el("apps-local").hidden = management !== "local" || stage === "finished";
  const ownerMessage = agentApps.ownerMessage;
  el("apps-owner").hidden = !ownerMessage;
  el("apps-owner").classList.toggle("warning", !!ownerMessage && agentApps.management === "other-copy");
  el("apps-fix-connection").hidden = !agentApps.showFixConnection;
  text("apps-owner", ownerMessage);
  if (activeView === "view-apps" && agentApps.retryOwnerCheck) {
    appsOwnerRetry ??= setTimeout(() => { appsOwnerRetry = undefined; if (activeView === "view-apps" && agentApps.retryOwnerCheck) void agentApps.load(); }, 5000);
  } else if (appsOwnerRetry !== undefined) { clearTimeout(appsOwnerRetry); appsOwnerRetry = undefined; }
}
function openApps(): void {
  selectView("view-apps", true); el("apps-title").focus({ preventScroll: true });
}
function openSettings(): void {
  selectView("view-settings"); el("settings-title").focus({ preventScroll: true });
}
function goHome(): void {
  if (loginActive) { selectView("view-connection"); showStage("sign-in", true); return; }
  homeVisit++;
  retrySignIn = false;
  repairWaitStarted = undefined;
  if (addingSpace) picker.reset();
  addingSpace = false; choosingSpace = false; editing = false;
  progress = progressNames.map(() => "waiting"); renderProgress();
  repairPlan = undefined; el("repair-panel").hidden = true; el("connection-description").hidden = false; el("approval").hidden = true;
  const known = listOpened || Boolean(computerAccount) || connections.size > 0;
  showStage(known ? "finished" : activeView === "view-apps" && stage === "connect" && selectedSpace() ? "connect" : "welcome", true);
  selectView("view-connection");
}
let waitClock: ReturnType<typeof setTimeout> | undefined;
function renderWaitTime(): void {
  if (waitClock !== undefined) clearTimeout(waitClock);
  waitClock = undefined;
  const started = repairWaitStarted ?? updateWaitStarted ?? setupWaitStarted;
  const node = el("connection-wait-time");
  // A Working computer shows no elapsed time: that word says nothing is wrong, and a count would read like a wait.
  node.hidden = started === undefined || Date.now() - started < 1000 || el("sidebar-status-word").textContent === "Working";
  if (started === undefined) return;
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  text("connection-wait-time", seconds < 60 ? `Waiting for ${seconds} s` : `Waiting for ${Math.floor(seconds / 60)} min ${seconds % 60} s`);
  waitClock = setTimeout(renderWaitTime, 1000);
}
function syncViewTabs(): void {
  for (const tab of viewTabs) {
    const selected = tab.id === activeView;
    el(tab.getAttribute("aria-controls")!).hidden = !selected;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
}
function selectView(id: string, showAppsProgress = false): void {
  const changed = id !== activeView;
  if (changed && activeView === "view-connection") cancelRemoval(false);
  if (id !== "view-connection") appsServiceCard = undefined;
  if (id !== "view-apps") agentApps.leave();
  if (changed && activeView === "view-settings") { stopReviewGeneration++; clearStopReview(); clearServiceReview(); if (!busy) pendingAccountAction = undefined; }
  activeView = id;
  renderSettings();
  if (changed) document.querySelector("main")!.scrollTop = 0;
  if (activeView === "view-apps" && !agentApps.busy) void (showAppsProgress ? showActionProgress(progressCopy.readApps, () => agentApps.load()) : agentApps.load());
  if (changed && id === "view-connection" && !busy && (problem === "NO_AVAILABLE_CONNECTOR" || applicationRefusals.has(selectedSpace()))) void refresh("background");
  if (activeView === "view-settings" && appUpdaterConfigured()) void readUpdatePolicy(true).then(() => renderSettings());
}
async function stopBackgroundService(lines?: readonly ServiceLine[]): Promise<void> {
  if (busy || loginActive || setupActive || appApplyRunning || servicePowerUnknown === "stop" || !lines && !serviceStoppable()) return;
  clearServiceReview();
  selectView("view-settings");
  const review = stopReviewGeneration;
  let recheck = false;
  await action(lines ? progressCopy.stopAgents : progressCopy.reviewStop, async () => {
    const body: Request = lines ? { op: "stop", confirm: true, agents: lines.map((line) => line.id) } : { op: "stop" };
    clearStopReview();
    let result: Record<string, unknown> | undefined;
    try { result = await request(body); }
    catch (error) {
      const view = stopOutcomeView(error);
      if (view) {
        if (review === stopReviewGeneration) {
          stopRefusal = view;
          el<HTMLDetailsElement>("service-log").open = false;
        }
        return;
      }
      if (!servicePowerUnconfirmed(error)) {
        if (review === stopReviewGeneration) {
          selectView("view-connection");
          refusal(error);
        }
        return;
      }
    }
    const next = result?.state === "needs-confirm" ? readServiceLines(result.lines ?? result.agents) : undefined;
    if (next && result) {
      if (review !== stopReviewGeneration) return;
      stopNames = next;
      text("service-confirm-copy", stopPreviewCopy(result, next));
      describeWarning(el("service-confirm-title"), "service-confirm-copy", warnsOfHistory(next));
      el("service-confirm-agents").replaceChildren(...stopNames.map(line => Object.assign(document.createElement("li"), { textContent: line.label })));
      el<HTMLDetailsElement>("service-log").open = false;
      renderSettings(); el("service-confirm-title").focus(); revealInScroller(el("service-confirmation"));
      return;
    }
    clearStopReview();
    el<HTMLDetailsElement>("service-log").open = false;
    if (result?.state !== "stopped") {
      recheck = true;
      return;
    }
    if (review === stopReviewGeneration) selectView("view-connection");
    clearDetails(); notice(stoppedNotice(result));
    serviceAvailability = "stopped";
    refreshAfterAction = !watchActive;
  });
  if (recheck) { await recheckServicePower("stop", review); showStage(stage); }
  if (activeView === "view-settings" && stopRefusal?.action === "stop") el("stop-service-retry").focus();
}
el("stop-service").addEventListener("click", () => void stopBackgroundService());
el("stop-service-retry").addEventListener("click", () => { if (activeView === "view-settings" && stopRefusal?.action === "stop") void stopBackgroundService(); });
bindServiceManagement({
  request, action, busy: () => busy || loginActive || setupActive || appApplyRunning,
  start: startStoppedService,
  setup: startService, repair: async () => { selectView("view-connection"); await openRepair(); }, clearStop: clearStopReview,
  disconnected: markServiceRemoved,
});
el("service-confirm").addEventListener("click", () => { if (activeView === "view-settings" && stopNames) void stopBackgroundService(stopNames); });
el("service-cancel").addEventListener("click", () => {
  clearStopReview(); renderServiceControls(); el("stop-service").focus();
});
for (const [index, tab] of viewTabs.entries()) {
  tab.addEventListener("click", () => { if (tab.id === "view-connection") goHome(); else { if (tab.id === "view-apps" && agentApps.detailOpen) { agentApps.leave(); renderApps(); } selectView(tab.id); } tab.focus(); });
  tab.addEventListener("keydown", event => {
    const count = viewTabs.length;
    const target = event.key === "Home" ? 0 : event.key === "End" ? count - 1
      : ["ArrowDown", "ArrowRight"].includes(event.key) ? (index + 1) % count
      : ["ArrowUp", "ArrowLeft"].includes(event.key) ? (index + count - 1) % count : undefined;
    if (target === undefined) return;
    event.preventDefault();
    viewTabs[target]!.click();
  });
}
async function manualUpdateCheck(): Promise<void> {
  if (manualCheckRunning || appCheckRunning) {
    acknowledgedCheck = true;
    renderSettings();
    return;
  }
  if (busy || loginActive || setupActive) { text("settings-message", busyCheckMessage); return; }
  if (appApplyRunning || appMoveRunning) { text("settings-message", updatingCheckMessage); return; }
  const endProgress = beginActionProgress(progressCopy.checkUpdates, "settings-update-summary");
  manualCheckRunning = true;
  busy = true; refreshGeneration++;
  installerMessage = undefined;
  text("settings-message", "");
  renderSettings();
  let completed = false;
  try {
    if (appPlatform === "linux" && !appUpdaterConfigured()) await checkRelease();
    else await checkAppUpdates(true);
    completed = true;
    if (linuxManagedUpdater()) linuxRequestUnconfirmed = false;
  } catch (error) {
    if (linuxManagedUpdater()) {
      linuxRequestUnconfirmed = true;
      text("settings-message", linuxRequestMessage(error, "check"));
    } else text("settings-message", `Could not check for updates. ${error instanceof Error ? error.message : String(error)}`);
  }
  finally {
    endProgress();
    manualCheckRunning = false; acknowledgedCheck = false;
    busy = false; refreshGeneration++; renderSettings();
    if (completed && appUpdate && ["available", "ready"].includes(appUpdate.phase)) void applyAppUpdate();
  }
}
async function settingsAction(body: Request): Promise<void> {
  if (busy) return;
  const endProgress = beginActionProgress(progressCopy.saveUpdatePolicy, "update-preference-switch");
  busy = true; refreshGeneration++;
  installerMessage = undefined;
  el<HTMLInputElement>("update-preference").disabled = true;
  try {
    const result = await request(body);
    if (body.op === "update-policy") {
      if (linuxManagedUpdater()) {
        const parsed = parseLinuxUpdatePolicy(result);
        // Saved only when the updater answers the policy that was asked for; any other answer is unconfirmed.
        if (!parsed || parsed.policy !== (body.auto ? "on" : "off")) throw "request-unconfirmed";
        linuxPolicySwitches++;
        linuxPolicy = parsed.policy;
        linuxSchedule = parsed.schedule;
        autoUpdates = parsed.policy === "on";
        notifyUpdates = parsed.notify;
        linuxRequestUnconfirmed = false;
        // The summary reads the update view's own copy of the policy, so it is given the policy the updater has just confirmed.
        if (appUpdate) appUpdate = { ...appUpdate, policy: parsed.policy };
      } else if (body.notify !== undefined) {
        if (typeof result.notify !== "boolean") throw new Error("The update notification preference is unavailable.");
        notifyUpdates = result.notify;
      } else {
        if (typeof result.auto !== "boolean") throw new Error("The automatic update preference is unavailable.");
        autoUpdates = result.auto;
      }
    } else updateStatus = result.update as UpdateStatus | undefined;
    announce("Update preference saved.", { again: true });
    text("settings-message", "");
  } catch (error) {
    if (body.op === "update-policy" && linuxManagedUpdater()) {
      linuxRequestUnconfirmed = true;
      text("settings-message", linuxRequestMessage(error, "switch"));
    } else text("settings-message", error instanceof Error ? error.message : String(error));
  }
  finally { endProgress(); busy = false; refreshGeneration++; renderSettings(); }
}
async function turnOnAutomaticUpdates(): Promise<void> {
  const button = el<HTMLButtonElement>("update-preference-on");
  if (button.disabled) return;
  await settingsAction({ op: "update-policy", auto: true });
  // Once the choice is saved the switch takes the button's place, and the focus the button had.
  if (button.hidden && activeView === "view-settings" && [button, document.body].includes(document.activeElement as HTMLElement)) el("update-preference").focus();
}
async function moveForUpdate(button: string): Promise<void> {
  if (el<HTMLButtonElement>(button).disabled || !appUpdate?.moveRequired) return;
  if (moveNext === "refresh") { await manualUpdateCheck(); return; }
  if (moveNext === "installer") { await openInstaller(); return; }
  const endProgress = beginActionProgress(moveNext === "open" ? progressCopy.openApp : progressCopy.moveApp);
  const fromBanner = activeView !== "view-settings";
  appMoveRunning = true;
  // Copying the whole app takes a while: the person sees it where they pressed the button.
  bannerMoving = fromBanner;
  text("settings-message", "Moving Cotal to Applications…");
  renderSettings();
  try { await invoke(moveNext === "open" ? "open_installed_app" : "move_to_applications", moveNext === "open" ? {} : { forUpdate: true }); text("settings-message", ""); lastMoveFailure = undefined; }
  catch (error) {
    const failure = moveFailure(error, lastMoveFailure);
    let message: string;
    if (failure instanceof DaemonRefusal) {
      const view = refusalView(failure.code);
      lastMoveFailure = movedCode(error);
      moveNext = view.action === "open" || view.action === "move" || view.action === "refresh" || view.action === "installer" ? view.action : "none";
      message = moveReason = view.description;
    }
    else message = error instanceof Error ? error.message : String(error);
    text("settings-message", message);
    if (fromBanner) notice(message, true);
  }
  finally { endProgress(); appMoveRunning = false; bannerMoving = false; renderSettings(); }
}
el("restart-update").addEventListener("click", () => {
  const stopped = appPlatform === "win32" && problem === "SETUP_INTERRUPTED" ? stoppedPartwayRecovery(stoppedUpdate, appUpdate, reinstallRunning) : undefined;
  if (el<HTMLButtonElement>("restart-update").disabled) return;
  if (stopped?.action === "reinstall") void reinstallAfterStop(true);
  else if (stopped?.action === "installer") void openBrowser(latestReleaseUrl).catch(refusal);
  else void chooseAppUpdate();
});
el("resolve-update").addEventListener("click", () => void resolvePausedUpdate());
el("update-restart").addEventListener("click", () => void chooseAppUpdate());
el("applied-update-retry").addEventListener("click", () => {
  if (el<HTMLButtonElement>("applied-update-retry").disabled) return;
  if (el("applied-update-retry").dataset.action === "retry") void retryAppUpdate();
  else void openBrowser(latestReleaseUrl).catch(refusal);
});
el("move-update").addEventListener("click", () => void moveForUpdate("move-update"));
el("update-move").addEventListener("click", () => void moveForUpdate("update-move"));
el("update-repair").addEventListener("click", () => { if (!el<HTMLButtonElement>("update-repair").disabled) el("settings-repair").click(); });
el("check-updates").addEventListener("click", () => void manualUpdateCheck());
el("update-release-page").addEventListener("click", () => {
  const install = !appUpdaterConfigured() && daemonInstallResult(updateStatus);
  if (install && install.kind === "stopped" && !el<HTMLButtonElement>("update-release-page").disabled) void openBrowser(releaseUrl(install.version)).catch(refusal);
});
el("update-preference").addEventListener("change", () => {
  const preference = el<HTMLInputElement>("update-preference");
  if (preference.disabled) return;
  const enabled = preference.checked;
  const policy = updatePolicy(updateStatus?.channel, appPlatform, appUpdaterConfigured());
  void settingsAction(appUpdaterConfigured() ? { op: "update-policy", auto: enabled } : installerOnly() ? { op: "update-policy", notify: enabled } : { op: "update-settings", ...(policy.label === "Install updates automatically" ? { auto: enabled } : { notify: enabled }) });
});
el("update-preference-on").addEventListener("click", () => void turnOnAutomaticUpdates());
el("update-download").addEventListener("click", () => void openInstaller());
el("settings-download").addEventListener("click", () => void openInstaller());
el("apps-fix-connection").addEventListener("click", () => {
  const management = agentApps.management;
  // Only on a settled, ready Home, so a press before sign-in or setup finishes doesn't come back afterwards.
  appsServiceCard = !ready || stage !== "finished" ? undefined
    : management === "older-service" ? "AGENT_APPS_OLDER_SERVICE" : management === "version-conflict" ? "AGENT_APPS_VERSION_CONFLICT" : undefined;
  appsServiceCardList = agentApps.listsAccepted;
  // An initial review the person only read, or is still reading, is left by this press as by Home: its late reply is ignored.
  if (!el("repair-panel").hidden && repairOrigin === "initial" && !repairDone) { homeVisit++; repairWaitStarted = undefined; repairPlan = undefined; el("repair-panel").hidden = true; el("connection-description").hidden = false; }
  selectView("view-connection"); showStage(stage); el("connection-title").focus();
  const check = ++ownerCheck;
  // A read already out is the check: the press waits on it rather than sending another or changing what that read starts.
  if (management === "other-copy" && ready && stage === "finished") void showActionProgress(progressCopy.checkConnection, async () => {
    // Start a check only when none is out, then wait for whichever read is current when it ends: a newer read, such as Repair's,
    // decides, and a superseded reply is never waited for.
    if (!refreshOwnership.pending()) void refreshOwnership.inspect();
    await refreshOwnership.latest();
    // Only this press's check, on a ready Home whose accepted list still says another copy, and only when the answer is unreadable.
    if (check !== ownerCheck || !ready || !refreshOwnership.unknown() || agentApps.management !== "other-copy") return;
    appsOwnerUnconfirmed = true; appsOwnerUnconfirmedList = agentApps.listsAccepted;
    showStage(stage);
  });
});
el("apps-refresh").addEventListener("click", () => void showActionProgress(progressCopy.readApps, () => agentApps.load(true)));
el("app-detail-back").addEventListener("click", () => agentApps.close());
// Focus can rest on the page itself after an action replaces its button, so Escape is caught for the whole Agent apps view.
document.addEventListener("keydown", event => { if (event.key === "Escape" && activeView === "view-apps" && agentApps.detailOpen && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); agentApps.close(); } });
window.addEventListener("focus", () => { if (isTauri() && !agentApps.busy && (activeView === "view-apps" || agentApps.apps && Date.now() - appsLoadedAt > 30_000)) void agentApps.load(); });
el("account-outcome-back").addEventListener("click", () => { clearAccountOutcomeState(); renderSettings(); el("settings-title").focus(); });
bindLocalAccessRecovery(() => {
  if (accountOutcomeRetry && accountOutcomeAction.kind === "check-access" && accountOutcomeAction.localFile) void confirmLogout(accountOutcomeRetry.provider, accountOutcomeAction.localFile);
});
el("account-outcome-retry").addEventListener("click", () => {
  const target = accountOutcomeRetry;
  const act = accountOutcomeAction;
  if (!target || act.kind === "none" || busy || loginActive) return;
  if (act.kind === "restart-service") { clearAccountOutcomeState(); renderSettings(); el("settings-title").focus(); el("restart-service").click(); return; }
  if (act.kind === "repair") { el("settings-repair").click(); return; }
  if (act.kind === "local-only") { void confirmLogout(target.provider, act.file); return; }
  if (act.kind === "sign-out" || !target.reviewed) { void confirmLogout(target.provider, target.localFile, undefined, target.accessFixed); return; }
  clearAccountOutcomeState();
  pendingAccountAction = target;
  void runAccountAction();
});
el("settings-account-picker").addEventListener("change", () => { settingsProvider = el<HTMLSelectElement>("settings-account-picker").value; renderSettings(); });
el("settings-signout").addEventListener("click", () => void confirmLogout());
el("settings-disconnect").addEventListener("click", () => void confirmDisconnect());
el("settings-repair").addEventListener("click", () => { if (!busy) { selectView("view-connection"); void action(progressCopy.planRepair, openRepair); } });
el("account-cancel").addEventListener("click", closeAccountConfirmation);
el("account-confirm").addEventListener("click", () => void runAccountAction());
el("settings-panel").addEventListener("keydown", event => {
  if (event.key === "Escape" && pendingAccountAction) { event.preventDefault(); event.stopPropagation(); closeAccountConfirmation(); }
});
el("update-later").addEventListener("click", () => { dismissedUpdate = offeredVersion(); if (dismissedUpdate) localStorage.setItem("dismissed-update", dismissedUpdate); renderSettings(); });
el("release-notes").addEventListener("click", () => { if (nativeAppVersion) void openBrowser(releaseUrl(nativeAppVersion)).catch(refusal); });
el("autostart").addEventListener("change", () => void action(progressCopy.autostart, async () => {
  const checkbox = el<HTMLInputElement>("autostart");
  await setLoginPreference(checkbox.checked);
}, "preferences"));
function showSignedInLink(link: ReturnType<typeof onboardingLink>): boolean {
  if (!ready || !link.space || computerAccount?.mode !== "account" || computerAccount.hostSupport !== "supported"
    || !sameProvider(computerAccount.idpUrl, link.idp)) return false;
  requestedSpace = undefined;
  linked = false;
  selectView("view-connection");
  void openAddSpace(link.space, link.idp);
  return true;
}

function receiveLinks(urls: string[]): void {
  if (busy || loginActive) { refusal(new Error("Finish the current operation before opening another connection link.")); return; }
  if (urls.length !== 1) { refusal(new Error("Open one computer-connection link at a time.")); return; }
  try {
    const link = onboardingLink(urls[0]);
    if (showSignedInLink(link)) return;
    el<HTMLInputElement>("provider").value = link.idp;
    requestedSpace = link.space; linked = true; editing = true;
    text("link-context", `${link.space ? "Connecting your account at" : "Connecting with"} ${new URL(link.idp).host}. Sign in below to continue.`); el("link-context").hidden = false;
    notice(""); showStage("welcome");
  } catch (error) { refusal(error); }
}
/** The app's own facts from an about answer: version, platform and the computer details line. */
function showAbout(info: Record<string, unknown>): void {
  appVersion = String(info.version);
  appPlatform = String(info.platform); appArch = String(info.arch);
  renderComputerName(String(info.machine)); text("version", `v${String(info.version)}`);
  const os = ({ darwin: "macOS", win32: "Windows", linux: "Linux" } as Record<string, string>)[String(info.platform)] ?? String(info.platform);
  const arch = info.platform === "darwin" && info.arch === "arm64" ? "Apple silicon" : ({ x64: "64-bit Intel / AMD", arm64: "ARM64", ia32: "32-bit Intel" } as Record<string, string>)[String(info.arch)] ?? String(info.arch);
  text("machine-details", `${os} · ${arch} · ${Math.round(Number(info.memoryBytes) / 1024 ** 3)} GB`);
}
function readShownResult(): string | undefined {
  try { return sessionStorage.getItem(SHOWN_RESULT) ?? undefined; } catch { return undefined; }
}
/** Three consecutive answers that could not say end the wait: the window stops saying the update is installing. */
function missUpdateResult(): void {
  resultMisses++;
  if (resultMisses >= 3 && resultCard !== "unreadable") {
    resultCard = "bound";
    // The bound ends a held update in progress; the misses before it do not.
    resultHeld = false;
    if (problem === "SETUP_RUNNING") problem = undefined;
  }
}
/** One ask for the update result. Returns an outcome this window has not shown, or nothing. */
async function askUpdateResult(): Promise<ResultOutcome | undefined> {
  let answer: ResultAnswer | AppUpdateReceipt | null | undefined;
  try { answer = await invoke<ResultAnswer | AppUpdateReceipt | null | undefined>("app_update_receipt"); }
  catch { missUpdateResult(); return; }
  if (answer && "deferred" in answer) {
    if (answer.deferred === "unknown") missUpdateResult();
    else {
      resultMisses = 0; if (resultCard === "bound") resultCard = undefined;
      // A setup holds the mutex: the update is in progress, unless a problem of its own already stands on the card.
      resultHeld = true;
      if (!problem) problem = "SETUP_RUNNING";
    }
    return;
  }
  resultHeld = false;
  resultMisses = 0;
  if (resultCard === "bound") resultCard = undefined;
  // An app without the outcome envelope answers the bare record it took when it opened, once.
  // On Linux, applied.json can change while the window stays open; only a changed record is emitted as a late outcome.
  if (!(answer && "taken" in answer)) {
    if (appPlatform === "linux") {
      const key = bareReceiptKey(answer);
      if (!linuxBareReceiptSeen) {
        linuxBareReceiptSeen = true;
        linuxBareReceiptKey = key;
        return { taken: "startup", result: answer ?? null };
      }
      if (key === linuxBareReceiptKey) return;
      linuxBareReceiptKey = key;
      return { taken: "late", result: answer ?? null };
    }
    if (bareResultSeen) return;
    bareResultSeen = true;
    return { taken: "startup", result: answer ?? null };
  }
  const outcome: ResultOutcome = answer;
  if (outcome.attempt !== undefined && (outcome.attempt === shownAttempt || outcome.attempt === readShownResult())) return;
  return outcome;
}
/** After setup ended for a window that saw it run: read what was refused meanwhile, once, and the status again. */
async function recoverAfterSetup(): Promise<void> {
  if (problem === "SETUP_RUNNING") problem = undefined;
  if (aboutMissing) {
    try { showAbout(await request({ op: "about" })); aboutMissing = false; }
    catch { /* Still refused: the details keep saying setup is incomplete. */ }
  }
  void refreshOwnership();
  await refresh();
}
/** Shows an outcome once. `recover` re-reads what setup kept from this window first, so the result is read against the
 *  version the app reports. Nothing is applied here: only a start-up outcome may run the start-up finish, in start(). */
async function presentUpdateResult(outcome: ResultOutcome, recover: boolean): Promise<void> {
  if (recover) await recoverAfterSetup();
  if (outcome.attempt !== undefined) shownAttempt = outcome.attempt;
  const result = outcome.result;
  if (result && "unreadable" in result) { resultCard = "unreadable"; appliedUpdate = undefined; }
  else {
    resultCard = undefined;
    appliedUpdate = withServiceRecord(result ?? undefined, await invoke<ServiceRecord | null>("app_update_service_record").catch(() => null));
    if (updateStoppedPartway(appliedUpdate)) stoppedUpdate = appliedUpdate;
    if (appliedUpdate?.phase === "failed") nextAppApplyTick = Date.now() + 600_000;
  }
  renderSettings();
  showStage(stage);
  if (outcome.attempt !== undefined) try { sessionStorage.setItem(SHOWN_RESULT, outcome.attempt); } catch { /* Presentation only. */ }
}
/** The window's own ask on its tick and on Check again. Cheap once settled: the app hands back what it kept. */
async function learnUpdateResult(): Promise<void> {
  if (resultAsking) return;
  resultAsking = true;
  try {
    const outcome = await askUpdateResult();
    if (outcome) await presentUpdateResult(outcome, true);
    else showStage(stage);
  } finally { resultAsking = false; }
}
async function checkUpdateResult(): Promise<void> {
  if (resultChecking) return;
  resultChecking = true;
  showStage(stage);
  try { await learnUpdateResult(); } finally { resultChecking = false; showStage(stage); }
}
async function start(): Promise<void> {
  showStage("welcome");
  if (!isTauri()) {
    text("machine-details", "Computer information is unavailable in browser preview."); text("version", "Preview");
    notice("Browser preview only. Native controls are unavailable here. No connection is simulated.");
    el<HTMLInputElement>("autostart").disabled = true; document.querySelector(".app")!.classList.remove("loading"); return;
  }
  void invoke<string>("app_platform").then(platform => {
    if (platform === "linux") sayLiveRegions(document.body, message => { void invoke("say_to_screen_reader", { text: message }).catch(() => undefined); });
  }, () => undefined);
  const commandLinePrepared = prepareCommandLine().then(() => { void renderCommandLineNote(canShowCommandLineNote); });
  const schedulePoll = () => {
    if (poll) clearTimeout(poll);
    const delayMs = updateProgress() || appliedUpdate?.phase === "installed" && activationLine() || !upgradeNeeded && readSurface(true).cause === "starting" ? 1000 : 60_000;
    poll = setTimeout(() => void tick(), delayMs);
  };
  const tick = async () => {
    if (tickRunning) return;
    if (poll) { clearTimeout(poll); poll = undefined; }
    tickRunning = true;
    try {
      // Every tick asks for the update result, so a window that settled still sees a later setup and its end.
      await learnUpdateResult();
      if (!busy && !appApplyRunning) {
        lastTickAt = Date.now();
        if (!watchActive) await refresh("background");
        else if ([...computerRows.values()].some(row => row.unitUnconfirmedSince !== undefined && lastTickAt - row.unitUnconfirmedSince >= 120_000)) renderConnections();
        void checkAppUpdates(); void applyAppUpdate(false, true); void retryUnreadablePreference();
      }
    } finally {
      tickRunning = false;
      if (initialized) schedulePoll();
    }
  };
  let interrupted: DaemonRefusal | undefined;
  let recoverAtStart: ResultOutcome | undefined;
  try {
    await startPresence(notice, { settings: openSettings, dashboard: () => openDashboard(true), repair: () => { if (!busy) { selectView("view-connection"); void action(progressCopy.planRepair, openRepair); } } });
    await listen("desktop-stop-service", () => { if (!stopNames) void stopBackgroundService(); });
    // Set only when the person chose Connect, got TRANSIENT_LOCATION and chose Move to Applications. The
    // launch offer's move, or `--relocated` typed by hand, carries no record and continues nothing.
    const relocated = await invoke<string | null>("take_relocated_setup").catch(() => null) ?? undefined;
    await onOpenUrl(receiveLinks); const initialLinks = await getCurrent(); if (initialLinks?.length) receiveLinks(initialLinks);
    const version = await invoke<unknown>("app_version").catch(() => undefined);
    if (typeof version === "string" && version) nativeAppVersion = version;
    // While setup is incomplete every bridge request is refused, about included. The updater does not
    // use a bridge and is the fix there, so a refused about must not stop the update path below.
    let info: Record<string, unknown> | undefined;
    try { info = await request({ op: "about" }); }
    catch (error) {
      if (!(error instanceof DaemonRefusal && (error.code === "SETUP_INTERRUPTED" || error.code === "SETUP_RUNNING"))) throw error;
      interrupted = error;
      aboutMissing = true;
      text("machine-details", "Computer information is unavailable while setup is incomplete.");
      appPlatform = await invoke<string>("app_platform").catch(() => "");
    }
    if (info) {
    showAbout(info);
    // The download button names this copy's own package from the first render, not only after Check now.
    if (appPlatform === "linux") await readLinuxPackage();
    // One computer runs one Cotal: the terminal's cotal moves onto this app's command.
    if (["linux", "darwin", "win32"].includes(appPlatform)) void commandLinePrepared.then(adoptTerminalCommand);
    }
    // The updater's record that it started the new service and it never answered. An event reaches a window that is
    // listening; the read below reaches one that opened after the record was written, and one that was reloaded.
    await listen<ServiceRecord>("desktop-update-service", event => {
      appliedUpdate = withServiceRecord(appliedUpdate, event.payload);
      renderSettings();
      showStage(stage);
    });
    await listen<unknown>("desktop-update", event => {
      const wasInstalling = appUpdate?.phase === "installing";
      const accepted = acceptAppUpdate(event.payload);
      appRetryRunning = false;
      if (accepted) {
        if (accepted.phase === "downloading" && accepted.total) downloadProgress?.update(progressCopy.downloadUpdate(Math.min(100, Math.floor((accepted.downloaded ?? 0) / accepted.total * 100))));
        if (appPlatform !== "linux" && (accepted.phase === "downloading" || accepted.phase === "installing")) appliedUpdate = undefined;
        if (appPlatform === "linux") linuxRequestUnconfirmed = false;
      }
      renderSettings();
      // Install again shows the updater's progress on its card.
      if (reinstallRunning || appApplyRunning || wasInstalling || appUpdate?.phase === "installing") showStage(stage);
    });
    await listen("desktop-hidden", () => {
      windowHidden = true;
      void applyAppUpdate();
    });
    await listen("desktop-shown", () => {
      const wasHidden = windowHidden;
      windowHidden = false;
      void renderCommandLineNote(canShowCommandLineNote);
      if (wasHidden && initialized && !watchActive && !tickRunning) void tick();
    });
    await listen("desktop-tray-open", () => {
      if (windowHidden && initialized && !watchActive && !tickRunning && Date.now() - lastTickAt >= 1000) void tick();
    });
    try {
      const first = await askUpdateResult();
      // A result that setup finished between the refused about and this read is shown once the window has started,
      // with the about read again; it is late, so nothing is acted on.
      if (first && first.taken === "late" && aboutMissing) recoverAtStart = first;
      else if (first) await presentUpdateResult(first, false);
      // Setup stopped partway, so the background service is off: finish the update once by itself, with
      // the card showing its progress. Once per stopped version, so a second stop waits for the button. Only an
      // outcome the app took when it opened: a result learned later offers Install again and does nothing by itself.
      if (first?.taken === "startup" && stoppedUpdate && interrupted?.code === "SETUP_INTERRUPTED" && localStorage.getItem("finished-stopped-update") !== stoppedUpdate.target) {
        localStorage.setItem("finished-stopped-update", stoppedUpdate.target);
        void reinstallAfterStop();
      }
    }
    catch (error) { text("settings-message", error instanceof Error ? error.message : String(error)); }
    if (!reinstallRunning) void checkAppUpdates();
    if (interrupted) throw interrupted;
    if (updateProgress()) {
      document.querySelector(".app")!.classList.remove("loading");
      showStage(stage);
    }
    await refresh();
    // The move reopens this app from Applications before the service exists.
    if (relocated && !ready) {
      await startService();
      await refresh();
    }
    if (ready) {
      await spaces(false);
      if (selectedSpace()) { if (!linked && !isSignedOutComputerAccount(computerAccount)) showStage("connect"); await refresh(); }
      else if (!listOpened && !linked && !isSignedOutComputerAccount(computerAccount) && el<HTMLSelectElement>("space").options.length > 1) showStage("connect");
      if (relocated && !linked && !isSignedOutComputerAccount(computerAccount) && selectedSpace() === relocated && !connected()) connect("resume");
      if (linked && requestedSpace) showSignedInLink({ idp: el<HTMLInputElement>("provider").value, space: requestedSpace });
    }
  } catch (error) {
    if (error instanceof DaemonRefusal && (error.code === "SETUP_INTERRUPTED" || error.code === "SETUP_RUNNING")) text("machine-details", "Computer information is unavailable while setup is incomplete.");
    if (error instanceof DaemonRefusal && error.code === "SETUP_RUNNING") problem = "SETUP_RUNNING";
    else refusal(error);
  }
  initialized = true;
  lastTickAt = Date.now();
  document.querySelector(".app")!.classList.remove("loading");
  showStage(stage);
  if (!interrupted) void refreshOwnership();
  if (ready) startStatusWatch();
  schedulePoll();
  if (recoverAtStart) void presentUpdateResult(recoverAtStart, true);
}
const details = el<HTMLDetailsElement>("details");
const controlFeedback = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
document.addEventListener("click", event => {
  if (!(event.target instanceof Element)) return;
  const control = event.target.closest<HTMLElement>('button, a[href], summary, select, input:not([type="hidden"]), [role="button"], [role="tab"]');
  if (!control || control.matches(":disabled")) return;
  const previous = controlFeedback.get(control);
  if (previous !== undefined) clearTimeout(previous);
  control.setAttribute("data-click-feedback", "");
  controlFeedback.set(control, setTimeout(() => control.removeAttribute("data-click-feedback"), 180));
  // A control that announces its own reason (a blocked Agent apps action) is not given the generic sentence as well.
  if (control.getAttribute("aria-disabled") === "true" && !("reasonAnnounced" in control.dataset)) announce("This action is unavailable right now.", { again: true });
}, { capture: true });
document.addEventListener("keydown", event => {
  if (event.key === "," && !event.altKey && !event.shiftKey && (appPlatform === "darwin" ? event.metaKey : event.ctrlKey)) {
    event.preventDefault(); openSettings(); return;
  }
  if (event.key === "Escape" && details.open && activeView === "view-connection") {
    event.preventDefault(); details.open = false;
    details.querySelector<HTMLElement>("summary")!.focus();
  }
  if (event.key !== "Enter" || event.defaultPrevented || (event.target as Element).closest("button,input,select,summary")) return;
  const primary = [...document.querySelectorAll<HTMLButtonElement>(".connection-card .primary:not(:disabled):not([hidden])")].find(button => !button.closest("[hidden]"));
  if (primary) { event.preventDefault(); primary.click(); }
});
window.addEventListener("beforeunload", () => { if (poll) clearTimeout(poll); if (watchReconnect) clearTimeout(watchReconnect); if (countdown) clearInterval(countdown); if (waitClock) clearTimeout(waitClock); });
if (isTauri()) {
  void reportFirstPaint(document.querySelector<HTMLImageElement>(".brand-mark")!, document.querySelector<HTMLElement>(".sidebar")!, () => invoke<boolean | null>("first_paint"))
    .then(visible => { if (visible === false) windowHidden = true; return start(); }, error => { notice(String(error), true); return start(); });
} else void start();
