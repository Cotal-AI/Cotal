import { WITHDRAWAL_NEEDED } from "../../bin/daemon/account-state.js";
import { CONNECTION_COPY, ROW_COPY, ROW_STATE, SILENCE_FIX, SURFACE_COPY, spacesNeedYouTitle, surfaceOf, type SurfaceCause } from "./surface-copy.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Request = { op: string; candidate?: string; holder?: string; space?: string; idp?: string; stopAgents?: boolean; fixPermissions?: boolean; localOnly?: boolean; refresh?: boolean; enabled?: boolean; name?: string; auto?: boolean; notify?: boolean; version?: string; lifecycleUid?: string; digest?: string; consent?: string[]; confirm?: true; agents?: readonly string[]; handover?: { target: string; until: number } };
export const COTAL_CLOUD_IDP = "https://cotal.cloud/api/auth";
/** One sentence family for a Mac copy that runs from a temporary place: setup's refusal and the update
 *  path both name the same place and the same fix, the one Move to Applications command. */
export const TEMPORARY_COPY = "This copy is running from a disk image or a temporary App Translocation folder.";
export function isCotalCloudIdp(provider: string | undefined): boolean {
  return provider === COTAL_CLOUD_IDP || provider === "https://cloud.cotal.ai/api/auth";
}
export interface SetupProgress { step: "install" | "sign-in" | "discover" | "manager" | "applications" | "register" | "connect"; outcome: string; detail: string; applications?: readonly string[] }
export interface Frame { v: 1; event: "result" | "login-prompt" | "setup-progress" | "repair-progress" | "logout-cleanup" | "status"; watchMode?: string; progress?: SetupProgress; line?: string; ok?: boolean; result?: Record<string, unknown>; prompt?: Record<string, unknown>; error?: { code: string; message?: string; remedy?: string; changed?: readonly { kind: string; idp: string; cleared?: boolean; revoked?: boolean }[]; agents?: readonly { space: string; name: string; application: string }[]; native?: { code: string; detail?: Record<string, unknown> }; detail?: Record<string, unknown> }; code?: string; message?: string }

export class DaemonRefusal extends Error {
  constructor(readonly code: string, message: string, readonly native?: string, readonly remedy?: string, readonly detail?: Record<string, unknown>, readonly result?: Record<string, unknown>, readonly agents?: readonly { space: string; name: string; application: string }[], readonly changed?: NonNullable<Frame["error"]>["changed"]) { super(message); }
}

export function reportReadFailure<T>(error: unknown, report: (error: unknown) => T): T | undefined {
  if (!(error instanceof DaemonRefusal && error.code === "APP_READ_CANCELLED")) return report(error);
}

export function cancelledWatchRecovery(restart: () => void) {
  let cancelled = false;
  const resume = (applying: boolean) => {
    if (!cancelled || applying) return;
    cancelled = false;
    restart();
  };
  return {
    cancelled(applying: boolean) { cancelled = true; resume(applying); },
    applyFinished() { resume(false); },
  };
}

export function launchReady(manager: unknown): boolean {
  if (!manager || typeof manager !== "object") return false;
  const m = manager as Record<string, unknown>;
  return m.state === "answering" && m.connection === undefined && typeof m.instanceId === "string" && Array.isArray(m.connectors) && m.connectors.some((c) => c?.state === "available");
}

/** The reason code the background service gives a Manager that could not start because this computer's service manager did not answer. */
export const SERVICE_MANAGER_SILENT = "service-manager-silent";

/** The refusal the window shows for such a Manager. Its own sentence stands in for the service's text. */
export function silentManagerRefusal(manager: unknown): DaemonRefusal | undefined {
  if (!manager || typeof manager !== "object") return undefined;
  const m = manager as Record<string, unknown>;
  if (m.state !== "refused" || m.startupFailure !== SERVICE_MANAGER_SILENT) return undefined;
  return new DaemonRefusal("SERVICE_MANAGER_SILENT", refusalView("SERVICE_MANAGER_SILENT").description);
}

export function machinesUrl(provider: string, spaceId: string, instanceId: string): string {
  const url = new URL("/machines", approvalUrl(provider));
  url.searchParams.set("space", spaceId); url.searchParams.set("machine", instanceId);
  return url.href;
}

export interface ComputerSpace { space: string; desired: boolean; observed: string; machineService?: string; lastRefusal?: string; removal?: { state: "running" | "failed" }; removalNeedsRepair?: true; withdrawalNeeded?: true; hostingNeedsRepair?: true; serviceIdentityNeedsRepair?: "lost" | "damaged" | "unconfirmed"; windowsActivationDeferred?: true; custodyRecovery?: { holder: string; candidate: string }; exitsInARow?: number }
const SPAWN_SCOPE_REFUSAL = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";
const OWN_SPACE_STATE = ["connected", "approval-pending", "removed on this computer"];
export { CONNECTION_COPY };
/** States a space passes through without anyone acting. A space that was just turned on reports `not-requested` while its Manager boots. */
const PASSING_SPACE_STATE = ["not-requested", "connecting", "starting", "registering", "restarting"];
/** States only Remove helps with. */
const REMOVE_ONLY_STATE = ["ended", "disconnected", "stopped", "unsupported"];
export function networkState(observed: string): "offline" | "unreachable" | undefined {
  return observed === "offline" || observed === "unreachable" ? observed : undefined;
}
/** Whether this app has decided what to show for a state the daemon reports. */
export function spaceStateKnown(observed: string): boolean {
  return OWN_SPACE_STATE.includes(observed) || Object.hasOwn(ROW_STATE, observed);
}
export interface SpaceRowRefusal { text: string; action: "ask-again" | "recover" | "sign-in" | "apps" | "check" | "remove" | "restart-service" | "repair" | "repair-removal" | "retry-manager"; label: string }
const APPROVAL_EXPIRED = "The request to approve this computer's background service expired.";
const APPROVAL_DECLINED = "The space owner declined the request to approve this computer's background service.";
const AGENTS_KEEP_RUNNING = "Your agents in this space keep running.";
const ASK_AGAIN = "Ask again";
const REPAIR_LABEL = "Repair";
const APPROVAL_REQUEST_FAILED = "The approval request could not be sent.";
const APPROVAL_FAILURES: Record<string, SpaceRowRefusal> = {
  unconfirmed: { text: "The space did not confirm the request.", action: "ask-again", label: ASK_AGAIN },
  "not-signed-in": { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" },
  "not-registered": { text: "This space is not registered on this computer.", action: "repair", label: REPAIR_LABEL },
  "local-state-error": { text: "The background service could not save its request.", action: "repair", label: REPAIR_LABEL },
  "unsupported-by-space": { text: "This space does not support background service approval.", action: "remove", label: "Remove" },
  conflict: { text: "This computer's registration in this space doesn't match this account.", action: "repair", label: REPAIR_LABEL },
  "permission-denied": { text: "This account cannot request approval in this space.", action: "ask-again", label: ASK_AGAIN },
  "rate-limited": { text: "Try again in a few minutes.", action: "ask-again", label: ASK_AGAIN },
};
export function approvalFailure(row: ComputerSpace, code: string): SpaceRowRefusal {
  const key = code === "credential-expired" || code === "not-user-auth" ? "not-signed-in" : code === "account-mismatch" ? "conflict" : code;
  const failure = Object.hasOwn(APPROVAL_FAILURES, key) ? APPROVAL_FAILURES[key]! : { text: "", action: "ask-again" as const, label: ASK_AGAIN };
  return { ...failure, text: [row.observed === "connected" ? AGENTS_KEEP_RUNNING : "", APPROVAL_REQUEST_FAILED, failure.text].filter(Boolean).join(" ") };
}
export function closedApproval(row: ComputerSpace): boolean {
  return row.lastRefusal === "proposal-expired" || row.lastRefusal === "proposal-refused";
}
export function spaceConnectionRefused(row: ComputerSpace | undefined): boolean {
  return Boolean(row?.lastRefusal) && row !== undefined && !(row.observed === "connected" && closedApproval(row));
}
/** The service is already trying again, so this row offers nothing to check. A lost connection names itself instead. */
function keepsStopping(row: ComputerSpace): boolean {
  return (row.exitsInARow ?? 0) >= 2 && row.desired && row.observed !== "removed on this computer" && !networkState(row.observed);
}
const REMOVAL_COPY = {
  running: "Removing this space…",
  failed: { text: "Removing this space from this computer didn't finish. Choose Repair to finish it.", action: "repair", label: "Repair" },
} as const;
/** What a space row says about the refusal the background service saved, and the one action for it.
 *  The service's own sentence is never shown: it can name a sign-in address or a command. */
export function spaceRowRefusal(row: ComputerSpace): SpaceRowRefusal {
  const saved = row.lastRefusal ?? "";
  const check = (text: string): SpaceRowRefusal => ({ text, action: "check", label: "Check again" });
  if (row.removalNeedsRepair || row.removal?.state === "failed") return REMOVAL_COPY.failed;
  if (row.withdrawalNeeded) return { text: WITHDRAWAL_NEEDED, action: "remove", label: "Remove" };
  if (row.observed === "local-state-error" && !row.desired) return { ...REMOVAL_COPY.failed, action: "repair-removal" };
  if (saved === SPAWN_SCOPE_REFUSAL) return { text: ROW_COPY.spaceOwnerMustAllow, action: "retry-manager", label: "Check again" };
  if (row.hostingNeedsRepair) return { text: "This space's agent host can't start until Repair removes an old registration.", action: "repair", label: "Repair" };
  if (row.serviceIdentityNeedsRepair) return { text: row.serviceIdentityNeedsRepair === "unconfirmed"
    ? "The space couldn't confirm the old registration is closed, so nothing changed."
    : row.serviceIdentityNeedsRepair === "damaged" ? "This computer's registration in this space is damaged. Repair registers it again."
    : "This computer's registration in this space was lost. Repair registers it again.", action: "repair", label: "Repair" };
  if (row.observed === "reconnect-not-saved") return { text: ROW_STATE["reconnect-not-saved"]!.text, action: "repair", label: "Repair" };
  if (row.custodyRecovery) return { text: "This space is set up under another sign-in on this computer.", action: "recover", label: "Move to this account" };
  if (row.windowsActivationDeferred === true) return { text: "The installed release takes effect the next time the background service starts.", action: "restart-service", label: "Restart background service" };
  if (saved.startsWith("The local space connection is held by ")) return { text: "This space is set up under another sign-in on this computer.", action: "remove", label: "Remove" };
  if (saved === "no available application") return { text: "No agent app is installed.", action: "apps", label: "Set up agent apps" };
  if (["not-signed-in", "credential-expired", "not-user-auth"].includes(saved)) return { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" };
  if (saved === "Manager is not answering") return keepsStopping(row) ? { text: ROW_COPY.keepsStopping, action: "remove", label: "Remove" } : check(ROW_COPY.starting);
  if (["unreachable", "account space is currently unavailable"].includes(saved)) return check(ROW_COPY.unreachable);
  if (saved.startsWith("disconnect refused")) return check(ROW_COPY.removeRefused);
  if (saved.startsWith("local removal could not stop")) return check(ROW_COPY.removeStopFailed);
  if (closedApproval(row)) return { text: `${row.observed === "connected" ? `${AGENTS_KEEP_RUNNING} ` : ""}${saved === "proposal-expired" ? APPROVAL_EXPIRED : APPROVAL_DECLINED}`, action: "ask-again", label: ASK_AGAIN };
  return { text: "Can't connect this space.", action: "repair", label: REPAIR_LABEL };
}
/** Whether a row shows a fix of its own: the saved refusal or the flag the service reports for it. */
function hasFix(row: ComputerSpace): boolean {
  return Boolean(row.lastRefusal || row.observed === "reconnect-not-saved" || row.removalNeedsRepair || row.withdrawalNeeded || row.hostingNeedsRepair || row.serviceIdentityNeedsRepair || row.removal?.state === "failed" || row.windowsActivationDeferred === true || row.custodyRecovery || (row.observed === "local-state-error" && !row.desired));
}
function fixWord(view: SpaceRowRefusal): SurfaceWord {
  if (view.text === ROW_COPY.keepsStopping) return "Reconnecting";
  if (view.action === "check") return view.text === ROW_COPY.removeStopFailed ? "Needs you" : "Reconnecting";
  return "Needs you";
}
/** A space the space owner has to allow turns the computer to Needs you only when no row is Working or Reconnecting, like a row only Remove can fix. */
function onlyByTheGeneralRule(row: ComputerSpace): boolean {
  return hasFix(row) ? spaceRowRefusal(row).action === "retry-manager" : REMOVE_ONLY_STATE.includes(row.observed);
}
/** A start that has lasted this long is a failure, not a start. The daemon stops the child after the same bound. */
const START_BOUND_MS = 90_000;
/** What a Manager that is starting is: Reconnecting inside its 90 second bound, or while the network is the reason it is slow, and
 *  Needs you with Repair once it has outlasted the bound for any other reason. The only evidence of a network cause is the
 *  Manager's own `connection` field. */
export function startOutcome(manager: { state: string; observedAt?: unknown; connection?: unknown }, now: number): { word: SurfaceWord; fix?: "Repair" } {
  if (manager.state !== "starting" || manager.connection !== undefined) return { word: "Reconnecting" };
  const startedAt = typeof manager.observedAt === "string" ? Date.parse(manager.observedAt) : Number.NaN;
  return Number.isFinite(startedAt) && now - startedAt >= START_BOUND_MS ? { word: "Needs you", fix: "Repair" } : { word: "Reconnecting" };
}
/** The one button a row offers. A Reconnecting row offers none: Remove stays as the row's constant action. */
export function rowFix(row: ComputerSpace, ready = false, updating = false): SpaceRowRefusal | undefined {
  if (!hasFix(row)) return undefined;
  const view = spaceRowRefusal(row);
  return view.action === "restart-service" || spaceWord(row, ready, updating) === "Reconnecting" ? undefined : view;
}
/** The word a space row shows. `ready` says its Manager is launch-ready; `updating` says the service is moving to a new version.
 *  A state this app has no decision for is never Working. A space taken off this computer has no word. */
export function spaceWord(row: ComputerSpace, ready = false, updating = false): SurfaceWord | undefined {
  if (row.removal?.state === "running") return "Reconnecting";
  if (hasFix(row)) {
    const view = spaceRowRefusal(row);
    // A release that waits for a restart is Working only while the Manager serving the space is confirmed now. The marker alone proves nothing.
    return view.action === "restart-service" ? (ready ? "Working" : "Reconnecting") : fixWord(view);
  }
  if (row.observed === "removed on this computer") return undefined;
  if (keepsStopping(row)) return "Reconnecting";
  if (row.observed === "connected") return ready || updating ? "Working" : "Reconnecting";
  if (row.observed === "approval-pending" || row.machineService === "approval-pending") return "Reconnecting";
  if (updating && PASSING_SPACE_STATE.includes(row.observed)) return "Working";
  return ROW_STATE[row.observed]?.word ?? "Reconnecting";
}
/** The sentence a space row shows under its word. */
export function computerSpaceState(row: ComputerSpace, ready = false, updating = false): string {
  if (row.removal?.state === "running") return REMOVAL_COPY.running;
  if (hasFix(row)) {
    const view = spaceRowRefusal(row);
    return view.action === "restart-service" ? (ready ? ROW_COPY.updatingConnected : ROW_COPY.updatingSpace) : view.text;
  }
  if (keepsStopping(row)) return ROW_COPY.keepsStopping;
  if (row.observed === "connected" && row.machineService === "approval-pending") return `${AGENTS_KEEP_RUNNING} ${ROW_COPY.ownerWaiting}`;
  if (row.observed === "approval-pending" || row.machineService === "approval-pending") return ROW_COPY.ownerWaiting;
  if (row.observed === "connected") return ready ? ROW_COPY.connected : updating ? ROW_COPY.updatingSpace : ROW_COPY.starting;
  if (row.observed === "removed on this computer") return ROW_COPY.removed;
  if (updating && PASSING_SPACE_STATE.includes(row.observed)) return ROW_COPY.updatingSpace;
  return ROW_STATE[row.observed]?.text ?? ROW_COPY.starting;
}
/** Whether a failed status read is the local background service being silent: it did not answer, was lost, or is not running
 *  although it is installed and the person did not stop it. */
export function serviceSilence(error: { code?: string; native?: string; detail?: Record<string, unknown> } | undefined): boolean {
  const code = error?.native ?? error?.code;
  if (code === "NOT_ANSWERING" || code === "DAEMON_LOST") return true;
  return code === "NOT_RUNNING" && error?.detail?.installed === true && error.detail.stopped !== "by-you";
}
/** The word for a silent service: Reconnecting with no button, and Needs you with Repair once it has been silent for 2 minutes. */
export function serviceSilenceSurface(expired: boolean): SurfaceState & { fix?: typeof SILENCE_FIX } {
  return expired ? { ...surfaceOf("service-silent"), fix: SILENCE_FIX } : surfaceOf("service-unreachable");
}
export type ComputerSummary = "connected" | "offline" | "unreachable" | "attention" | "starting" | "idle";
export function computerSummary(rows: readonly ComputerSpace[], anyConnected: boolean): ComputerSummary {
  if (anyConnected) return "connected";
  const desired = rows.filter(row => row.desired && row.observed !== "removed on this computer");
  if (desired.some(row => networkState(row.observed) === "offline")) return "offline";
  if (desired.some(row => networkState(row.observed) === "unreachable")) return "unreachable";
  if (!desired.length) return "idle";
  return desired.every(row => Boolean(row.lastRefusal) || ROW_STATE[row.observed]?.word === "Needs you") ? "attention" : "starting";
}

/** The three words the window, tray, tooltip and every space row share. The dot follows the word, so the two cannot disagree. */
export type SurfaceWord = "Working" | "Reconnecting" | "Needs you";
/** The one Start the stopped card and the tray send. It asks the service to start; it does not install it. */
export const SERVICE_START: { op: "start" } = { op: "start" };
/** `cause` says which case the word is in. `openRow` is the space the one button opens, when the computer needs the person because of a space. */
export interface SurfaceState { word: SurfaceWord; dot: "ok" | "waiting" | "problem"; title: string; description: string; cause: SurfaceCause; openRow?: string }
/** The fields the window reads off one status frame. `diskFull` is the frame's own flag. `generation`
 *  present means an update is in progress. `recovery` is the repair #10913 reports; nothing else is. */
export interface SurfaceFrame { diskFull?: unknown; generation?: unknown; recovery?: unknown; account?: { mode?: unknown; reason?: unknown; idpUrl?: unknown; spaces?: readonly ComputerSpace[] } }
export function surfaceInputs(frame: SurfaceFrame | undefined, rows: readonly ComputerSpace[], anyConnected: boolean, accountKnown = false, managerStarting = false, verified = false): { rows: ComputerSpace[]; anyConnected: boolean; verified: boolean; accountKnown: boolean; managerStarting: boolean; signedOut: boolean; signInRequired: boolean; computerRemoved: boolean; service?: "stopped" | "not-set-up"; updating: boolean; diskFull: boolean; repairNeeded: boolean } {
  const account = frame?.account;
  return {
    rows: rows.map(row => ({ ...row })),
    // A row that remembers a refusal is not connected, even when its Manager answers.
    anyConnected: anyConnected && rows.some(row => !spaceConnectionRefused(row) && row.observed === "connected"),
    // A Manager can be launch-ready with no account rows. Only that verified one is Connected.
    verified,
    // An account on this computer means it was set up. A daemon that merely answers does not.
    accountKnown,
    // A Manager that has begun but is not launch-ready yet.
    managerStarting,
    signedOut: account?.mode === "signed-out" && typeof account?.idpUrl === "string" && account.idpUrl.length > 0,
    signInRequired: account?.mode === "sign-in-required",
    computerRemoved: account?.mode === "sign-in-required" && account?.reason === "computer-removed",
    updating: frame?.generation !== undefined && frame?.generation !== null,
    diskFull: frame?.diskFull === true,
    repairNeeded: frame?.recovery !== undefined && frame?.recovery !== null,
  };
}
/** Points the headline's description at the rows below that ask for a registration repair. Only a row with no saved refusal counts: one with a refusal has its own word. */
function repairRowsNote(rows: readonly ComputerSpace[]): string | undefined {
  const count = rows.filter(row => row.serviceIdentityNeedsRepair && !spaceConnectionRefused(row)).length;
  return count === 0 ? undefined : count === 1 ? "One space below needs a repair." : `${count} spaces below need a repair.`;
}
type SurfaceInput = { rows: readonly ComputerSpace[]; anyConnected: boolean; readySpaces?: ReadonlySet<string>; verified?: boolean; accountKnown?: boolean; managerStarting?: boolean; signedOut?: boolean; signInRequired?: boolean; computerRemoved?: boolean; service?: "stopped" | "not-set-up"; updating?: boolean; diskFull?: boolean; repairNeeded?: boolean };
/** A row whose Manager is confirmed: connected, not refused, launch-ready. Anything else is not a working Manager. */
function confirmed(input: SurfaceInput, row: ComputerSpace): boolean {
  return row.observed === "connected" && !spaceConnectionRefused(row) && input.anyConnected && input.readySpaces?.has(row.space) !== false;
}
/** A space that needs the person and has no working Manager turns the computer to Needs you. A space that only Remove helps stays on its
 *  row while another space works, and turns the computer to Needs you when no row is Working or Reconnecting. The button opens the first such row. */
function spacesNeedYou(input: SurfaceInput): SurfaceState | undefined {
  const rows = input.rows.filter(row => row.desired && (row.observed !== "removed on this computer" || row.lastRefusal || row.custodyRecovery));
  const words = rows.map(row => ({ row, word: spaceWord(row, confirmed(input, row)), working: confirmed(input, row) }));
  const unattended = words.filter(item => item.word === "Needs you" && !item.working);
  const fixable = unattended.some(item => !onlyByTheGeneralRule(item.row));
  if (!fixable && unattended.length !== words.length) return undefined;
  if (!unattended.length) return undefined;
  return { ...surfaceOf("spaces-need-you"), title: spacesNeedYouTitle(unattended.length, words.some(item => item.word === "Working")), openRow: unattended[0]!.row.space };
}
export function surfaceState(input: SurfaceInput): SurfaceState {
  const desired = input.rows.filter(row => row.desired && row.observed !== "removed on this computer");
  if (desired.some(row => row.observed === "offline")) return surfaceOf("offline");
  if (desired.some(row => row.observed === "unreachable")) return surfaceOf("unreachable");
  if (input.diskFull) return surfaceOf("disk-full");
  if (input.signInRequired) return surfaceOf(input.computerRemoved ? "computer-removed" : "sign-in");
  if (input.service === "stopped") return surfaceOf("stopped");
  if (input.service === "not-set-up") return surfaceOf("not-set-up");
  if (input.updating) return surfaceOf("updating");
  if (input.repairNeeded) return surfaceOf("repair");
  const needed = spacesNeedYou(input);
  if (needed) return needed;
  const words = desired.map(row => spaceWord(row, confirmed(input, row)));
  if (words.includes("Reconnecting")) return surfaceOf("starting");
  if (words.includes("Working") || input.anyConnected) return { ...surfaceOf("connected"), description: repairRowsNote(desired) ?? SURFACE_COPY.connected.description };
  if (input.signedOut && !input.verified) return surfaceOf("signed-out");
  // No account and no verified Manager. A Manager that is starting is starting. Anything else was never set up.
  if (!input.verified && !input.accountKnown && !input.rows.length) return surfaceOf(input.managerStarting ? "starting" : "not-set-up");
  return surfaceOf(input.verified ? "connected" : input.rows.length ? "no-space" : "account-only");
}
/** The row with the count of exits at start in a row that the service reports for that space's agent host, when it reports one. */
export function withExitsInARow(row: ComputerSpace, managers: readonly { space?: unknown; exitsInARow?: unknown }[]): ComputerSpace {
  const exitsInARow = managers.find(manager => manager.space === row.space)?.exitsInARow;
  return typeof exitsInARow === "number" ? { ...row, exitsInARow } : row;
}
/** The row with the registration repair that the window found for it. The headline reads the service's own rows, which do not carry it. */
export function withRepairFlag(row: ComputerSpace, shown: ReadonlyMap<string, ComputerSpace>): ComputerSpace {
  const serviceIdentityNeedsRepair = shown.get(row.space)?.serviceIdentityNeedsRepair;
  return serviceIdentityNeedsRepair ? { ...row, serviceIdentityNeedsRepair } : row;
}
export function computerSpaces(account: { spaces: ComputerSpace[] }): ComputerSpace[] {
  return account.spaces.filter(row => row.desired || row.removal || row.removalNeedsRepair || row.observed === "connected" || row.observed === "removed on this computer");
}

export function canonicalProvider(value: string): string {
  const url = new URL(approvalUrl(value));
  if (url.search || url.hash) throw new Error("The provider URL must not contain a query or fragment.");
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + (path || "/api/auth");
}

export function sameProvider(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  try { return canonicalProvider(left) === canonicalProvider(right); } catch { return false; }
}

export function disconnectSpacesForProvider(
  provider: string | undefined,
  account: ComputerAccount | undefined,
  connections: ReadonlyMap<string, string>,
  providers: ReadonlyMap<string, string>,
): string[] {
  if (!provider) return [];
  const names = new Set<string>();
  if (sameProvider(account?.idpUrl, provider)) for (const row of account?.spaces ?? []) {
    if (row.desired || (row.observed !== "removed on this computer" && row.observed !== "disconnected")) names.add(row.space);
  }
  for (const [space, state] of connections) if (sameProvider(providers.get(space), provider) && state !== "disconnected" && state !== "removed on this computer") names.add(space);
  return [...names];
}

export interface ComputerAccount { idpUrl?: string; sub?: string; label?: string; mode: string; hostSupport: string; spaces: ComputerSpace[] }

/** The name the settings account line shows beside the host. A missing or whitespace-only label is not
 *  one, so the line uses the subject. Both blank leaves the host by itself. */
export function shownAccountLabel(label: string | undefined, sub: string | undefined): string | undefined {
  if (label && label.trim()) return label;
  if (sub && sub.trim()) return sub;
  return undefined;
}

export function accountPickerLabels(accounts: readonly { provider: string; host: string; label?: string }[]): string[] {
  const labels = accounts.map(({ host, label }) => [host, label?.trim()].filter(Boolean).join(" · "));
  return accounts.map(({ provider }, index) => labels.indexOf(labels[index]!) === labels.lastIndexOf(labels[index]!)
    ? labels[index]! : canonicalProvider(provider));
}
export function activeComputerAccount(account: ComputerAccount & { accounts?: ComputerAccount[] } | undefined, provider?: string): ComputerAccount | undefined {
  if (!account?.accounts) return account;
  if (provider) return account.accounts.find(item => item.idpUrl !== undefined && canonicalProvider(item.idpUrl) === canonicalProvider(provider))
    ?? (account.mode === "signed-out" && account.idpUrl !== undefined && canonicalProvider(account.idpUrl) === canonicalProvider(provider) ? account : undefined);
  const supported = account.accounts.filter(item => item.hostSupport === "supported");
  if (supported.length === 1) return supported[0];
  if (!account.accounts.length && account.mode === "signed-out") return account;
  return undefined;
}

export function isSignedOutComputerAccount(account: ComputerAccount | undefined): account is ComputerAccount {
  return account?.mode === "signed-out" && typeof account.idpUrl === "string" && account.idpUrl.length > 0;
}

export function logoutConfirmationCopy(agents: readonly string[]): string {
  if (agents.length > 0) {
    const list = new Intl.ListFormat("en", { type: "conjunction" }).format(agents);
    return `Signing out stops ${agents.length === 1 ? `1 running agent (${list})` : `${agents.length} running agents (${list})`} and disconnects this computer from your spaces. Your spaces come back automatically when you sign in again.`;
  }
  return "Signing out disconnects this computer from your spaces and ends your sign-in here. Your spaces come back automatically when you sign in again.";
}

export type LogoutRecoveryAction =
  | { readonly kind: "retry"; readonly label: "Try again" }
  | { readonly kind: "sign-out"; readonly label: "Sign out" }
  | { readonly kind: "repair"; readonly label: "Repair" }
  | { readonly kind: "fix-permissions"; readonly label: "Fix and sign out" }
  | { readonly kind: "local-only"; readonly label: "Sign out on this computer only"; readonly file: "account-spaces" | "meshes" | "daemon" | "session" }
  | { readonly kind: "none" };

export function localOnlyLogoutConfirmationCopy(provider: string | undefined, file: "account-spaces" | "meshes" | "daemon" | "session"): string {
  const hostName = isCotalCloudIdp(provider) ? "Cotal Cloud" : provider ? new URL(provider).host : "your account";
  const local = "This disconnects your spaces on this computer and stops any agents running in them.";
  const remote = `It does not revoke your sign-in at ${hostName}.`;
  return file === "session" ? `${local} ${remote}` : `${local} Those spaces stay listed at ${hostName} until you remove this computer there. ${remote}`;
}

export function localOnlyLogoutNotice(result: Record<string, unknown>): string {
  const uncertain = result.conversationCheck === "unavailable" || (typeof result.unconfirmedConversationCount === "number" && result.unconfirmedConversationCount > 0);
  return `Signed out on this computer. Your provider session was not revoked.${uncertain ? " Cotal couldn't confirm that all saved conversations ended." : ""}`;
}

export function conversationLogoutNotice(result: Record<string, unknown>, provider?: string): string {
  const count = result.unconfirmedConversationCount;
  const ownersCanHelp = result.unconfirmedConversationsAllMemberSpaces === true;
  const knownCount = typeof count === "number" && Number.isSafeInteger(count) && count > 0;
  const left = knownCount && provider && result.conversationCleanupRetried === true
    ? `Cotal couldn't confirm yet that ${count} saved conversation${count === 1 ? "" : "s"} ended. It checks again the next time you sign in to ${provider}.${ownersCanHelp ? count === 1 ? " Its space owner can end it." : " Their space owners can end them." : ""}`
    : knownCount
    ? count === 1
      ? `Cotal couldn't confirm that a saved conversation ended, so it may still be able to use its space.${ownersCanHelp ? " Its space owner can end it." : ""}`
      : `Cotal couldn't confirm that ${count} saved conversations ended, so they may still be able to use their spaces.${ownersCanHelp ? " Their space owners can end them." : ""}`
    : "";
  const unavailable = result.conversationCheck === "unavailable"
    ? "Cotal couldn't check all saved conversations, so some may still be able to use their spaces."
    : "";
  return [left, unavailable].filter(Boolean).join(" ");
}

function cleanDetailText(text: string): string {
  return text
    .replace(/\n*Next:\s*[\s\S]*$/i, "")
    .replace(/`[^`]*`/g, "")
    .replace(/\b(?:cotal|chmod|mv|pnpm|npm|journalctl|systemctl|launchctl|schtasks)\s+[^\n.]*/g, "")
    .replace(/https?:\/\/\S+/gi, "the account provider")
    .replace(/(^|[\s(])(?:"(?:\/|~\/|[A-Za-z]:\\)[^"\n]*"|'(?:\/|~\/|[A-Za-z]:\\)[^'\n]*'|(?:\/|~\/|[A-Za-z]:\\)[^\n]*)/g, "$1")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function canFixLocalPermissions(platform: string | undefined): boolean {
  return platform === "linux" || platform === "darwin";
}

export function logoutFailureOutcome(
  error: unknown,
  spaceLabel: (space: string) => string,
  agentLabel: (agent: { name: string; application: string }) => string,
  platform: string | undefined = typeof process !== "undefined" ? process.platform : undefined,
): { summary: string; detail: string; action: LogoutRecoveryAction } {
  const raw = error instanceof Error ? error.message : String(error);
  const detailObj = error instanceof DaemonRefusal ? error.detail : undefined;
  const file = detailObj?.file;
  if (detailObj?.stateChanged === true && !("fix" in detailObj) && !("fixFailed" in detailObj) && !("localOnlyFailed" in detailObj)
    && (file === undefined || file === "account-spaces" || file === "meshes" || file === "daemon" || file === "session")) {
    const cleanMsg = cleanDetailText(raw);
    return {
      summary: cleanMsg || "The local files can now be read, so nothing was changed. Sign out again if you still want to sign out.",
      detail: "",
      action: { kind: "sign-out", label: "Sign out" },
    };
  }
  if (file === "account-spaces" || file === "meshes" || file === "daemon" || file === "session") {
    const cleanMsg = cleanDetailText(raw);
    if (detailObj?.localOnlyFailed === true) {
      const disconnected = Array.isArray(detailObj.disconnectedSpaces)
        ? detailObj.disconnectedSpaces.filter((s): s is string => typeof s === "string").map(spaceLabel)
        : [];
      const fallback = disconnected.length > 0
        ? `Cotal disconnected ${disconnected.join(", ")}, though it couldn't clear your saved sign-in on this computer, so you're still signed in.`
        : "Cotal couldn't clear its saved sign-in on this computer, so you're still signed in.";
      return {
        summary: cleanMsg || fallback,
        detail: "",
        action: { kind: "none" },
      };
    }
    if (detailObj?.fixFailed === true) {
      return {
        summary: cleanMsg || "Cotal couldn't restore access to its files on this computer, so you're still signed in.",
        detail: "",
        action: { kind: "none" },
      };
    }
    if (detailObj?.fix === "permissions") {
      const canFix = detailObj.canFixPermissions !== false && canFixLocalPermissions(platform);
      return {
        summary: cleanMsg || (file === "account-spaces"
          ? "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out."
          : file === "meshes"
          ? "Cotal can't read Cotal's saved space records on this computer, so it couldn't sign out."
          : file === "daemon"
          ? "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out."
          : "Cotal can't read Cotal's saved sign-in on this computer, so it couldn't sign out."),
        detail: "",
        action: canFix
          ? { kind: "fix-permissions", label: "Fix and sign out" }
          : { kind: "local-only", label: "Sign out on this computer only", file },
      };
    }
    if (detailObj?.fix === "damaged") {
      return {
        summary: cleanMsg || (file === "session"
          ? "Cotal's saved sign-in on this computer is damaged, so it can't sign you out of your account."
          : file === "daemon"
          ? "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces."
          : "Cotal's list of your spaces on this computer is damaged, so it can't disconnect them."),
        detail: "",
        action: { kind: "local-only", label: "Sign out on this computer only", file },
      };
    }
    return {
      summary: "Cotal received an unsupported local-state recovery response, so you're still signed in.",
      detail: "",
      action: { kind: "none" },
    };
  }
  if (detailObj && ("file" in detailObj || "fix" in detailObj) || (error instanceof DaemonRefusal && error.code === "UNSUPPORTED")) {
    return {
      summary: cleanDetailText(raw) || "Cotal received an unsupported local-state recovery response, so you're still signed in.",
      detail: "",
      action: { kind: "none" },
    };
  }
  const failedSpace = typeof detailObj?.failedSpace === "string" ? detailObj.failedSpace : undefined;
  if (failedSpace) {
    const stillConnected = Array.isArray(detailObj?.stillConnectedSpaces)
      ? detailObj.stillConnectedSpaces.filter((s): s is string => typeof s === "string").map(spaceLabel)
      : [spaceLabel(failedSpace)];
    const stopped = Array.isArray(detailObj?.stoppedAgents)
      ? detailObj.stoppedAgents.filter((a): a is { name: string; application: string } => Boolean(a && typeof a === "object" && typeof a.name === "string" && typeof a.application === "string")).map(agentLabel)
      : [];
    const lines = [
      `You're still signed in. Cotal couldn't disconnect ${spaceLabel(failedSpace)}, so it stopped signing out.`,
      ...(stillConnected.length ? [`Still connected: ${stillConnected.join(", ")}.`] : []),
      ...(stopped.length ? [`These agents were stopped: ${stopped.join(", ")}.`] : []),
    ];
    const detailReason = typeof detailObj?.rawReason === "string" ? detailObj.rawReason : raw;
    return { summary: lines.join("\n"), detail: cleanDetailText(detailReason), action: { kind: "retry", label: "Try again" } };
  }
  return {
    summary: "You're still signed in. Cotal couldn't finish signing out.",
    detail: cleanDetailText(raw),
    action: { kind: "retry", label: "Try again" },
  };
}

/** The notice for listed spaces this computer already holds under another registration. The refresh
 *  worked and nothing was replaced, so this never blocks the window. It names each space and says it
 *  was kept as it is. The window has no step that frees the name yet (known gap: the other
 *  registration can only be removed outside this app), so it offers no button that can't do that. */
export function collisionNotice(result: Record<string, unknown>): string {
  const count = Number(result.collisions);
  if (!(count > 0)) return "";
  const names = Array.isArray(result.collisionSpaces) && result.collisionSpaces.every(item => typeof item === "string") ? result.collisionSpaces as string[] : [];
  if (!names.length) return "Some of your spaces use a name another registration on this computer already has, so they were not added. Your other spaces are up to date.";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list} ${names.length === 1 ? "uses a name" : "use names"} another registration on this computer already has, so ${names.length === 1 ? "it was" : "they were"} not added. Your other spaces are up to date.`;
}

/** Return a non-blocking notice only when the active provider refreshed successfully. */
export function catalogRefreshNotice(result: Record<string, unknown>, provider?: string): string {
  const failed = Array.isArray(result.failedProviders) && result.failedProviders.every(item => typeof item === "string") ? result.failedProviders as string[] : undefined;
  // A refresh is partial when an account failed or when a listed name is already taken here. Only
  // the first stops the window; a taken name is reported as a notice below.
  const collided = Number(result.collisions) > 0;
  const partial = result.refresh === "failed" || (result.refresh === "partial" && !collided);
  if (partial && !failed) throw new Error("Some space catalogs could not be refreshed. Saved entries may be out of date.");
  if (failed?.length && (!provider || failed.some(item => canonicalProvider(item) === canonicalProvider(provider)))) {
    const host = provider ? new URL(provider).host : failed.map(url => new URL(url).host).join(", ");
    throw new Error(`Spaces from ${host} could not be refreshed. Saved entries from that host may be out of date.`);
  }
  if (Number(result.unreadable) > 0) throw new Error("Some local space registrations could not be read. They were not changed.");
  const notices = [
    failed?.length ? `Spaces from ${[...new Set(failed.map(url => new URL(url).host))].join(", ")} could not be refreshed. Saved entries from that host may be out of date.` : "",
    collisionNotice(result),
  ].filter(Boolean);
  return notices.join(" ");
}

/** Report files left after a successful account switch without exposing local file details. */
export function keptCredentialsNotice(result: Record<string, unknown>): string {
  const kept = Array.isArray(result.credentialsKept) && result.credentialsKept.some(item =>
    typeof item === "object" && item !== null && typeof item.space === "string" && typeof item.path === "string" && typeof item.reason === "string");
  return kept ? "Cotal left a few files from your previous account in place, because it couldn't confirm they were its own." : "";
}

export interface AccountSpace { space: string; label: string; catalogId?: string; kind?: string; role?: string }

/** The name a space row shows. A missing or whitespace-only label is not one, so the row uses the space id. */
export function shownSpaceLabel(label: string | undefined, space: string): string {
  return label && label.trim() ? label : space;
}

/** Human-readable kind beside the space name. */
export function shownSpaceKind(kind: string | undefined): string {
  const value = kind?.trim();
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "Space";
}

/** Discovery selects a target, but never grants consent to connect. */
export function initialSpace(spaces: readonly AccountSpace[], requested?: string): string | undefined {
  const linked = requested && spaces.find(item => item.space === requested || item.catalogId === requested);
  if (linked) return linked.space;
  return spaces.find(item => item.kind === "personal")?.space ?? (spaces.length === 1 ? spaces[0].space : undefined);
}

/** What a link to a space this account cannot reach says. With another space selected it names that space.
 *  Where the space list cannot be refreshed from the screen, the sentence ends with opening the link again. */
export function unavailableLinkNotice(spaces: readonly AccountSpace[], requested: string | undefined, selected: AccountSpace | undefined, refreshable = true): string | undefined {
  if (!requested || spaces.some(item => item.space === requested || item.catalogId === requested)) return undefined;
  if (!refreshable) return "The requested space is not available to this account. Ask its owner for access, then open the link again.";
  if (!selected) return "The requested space is not available to this account. Ask its owner for access, then refresh spaces.";
  return `The requested space is not available to this account, so ${shownSpaceLabel(selected.label, selected.space)} is selected instead. Ask the requested space's owner for access, then open the link again.`;
}

export function connectionView(state: string): { title: string; description: string; connected: boolean } {
  switch (state) {
    case "launch-ready": return { title: "This computer is connected", description: "Manage the spaces that can launch agent applications on this computer.", connected: true };
    case "no-application": return { title: "No agent app is installed", description: "Set up an agent app. Cotal checks again when you return.", connected: false };
    case "connected": return { title: "Not connected", description: "The connection is not yet ready to launch agent applications.", connected: false };
    case "approval-pending": return { title: "Waiting for owner approval", description: "The space owner must approve this computer. No connection is claimed yet.", connected: false };
    case "connecting": return { title: "Connecting this computer", description: "Checking that this computer can launch agent applications.", connected: false };
    case "disconnected": return { title: "Computer disconnected", description: "The background service is still running. Disconnecting does not revoke remote permissions.", connected: false };
    case "ready": return { title: "Background service is ready", description: "Connect this computer to your account.", connected: false };
    default: return { title: "Not connected", description: "No verified connection to the selected space is available.", connected: false };
  }
}

/** The codes `move_to_applications` refuses with, as `CODE: sentence`. */
export const MOVE_FAILURES = ["MOVE_DESTINATION_EXISTS", "MOVE_NOT_PERMITTED", "MOVE_COPY_FAILED", "MOVE_COPY_INCOMPLETE", "MOVE_REOPEN_FAILED", "MOVE_NOT_NEEDED", "MOVE_INSTALLED_MISSING", "MOVE_OPEN_FAILED", "MOVE_QUARANTINE_KEPT"] as const;
/** A move refusal becomes a coded DaemonRefusal, so it gets its own RefusalView rather than the generic retry. */
export function moveFailure(error: unknown, previous?: string): unknown {
  const message = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z_]+): (.*)$/s.exec(message);
  if (!match || !(MOVE_FAILURES as readonly string[]).includes(match[1]!)) return error;
  // A second confirmation failure in a row is not passing: it gets its own step instead of the same move.
  const code = match[1] === "MOVE_QUARANTINE_KEPT" && previous === "MOVE_QUARANTINE_KEPT" ? "MOVE_QUARANTINE_REPEATED" : match[1]!;
  return new DaemonRefusal(code, match[2]!, code);
}

export interface RefusalView { title: string; description: string; action: "login" | "connect" | "apps" | "refresh" | "spaces" | "install" | "start" | "disk" | "repair" | "installer" | "move" | "open" | "none"; label: string }
/** Rule 0: every screen offers one button that fixes the cause here. A cause no button can fix
 *  directly gets Repair, which checks the background service and fixes what it finds. */
export function refusalView(code: string, applications: readonly string[] = []): RefusalView {
  const repair = (title: string, description: string): RefusalView => ({ title, description, action: "repair", label: "Repair" });
  switch (code) {
    case "SAVED_SERVICE_IDENTITY": return repair("This computer's saved registration for this space can't be used. Repair registers it again.", "");
    case "SAVED_SERVICE_REQUEST": return { title: "Cotal couldn't read this computer's earlier registration request for this space, so it can't safely make a new one.", description: "", action: "none", label: "" };
    case "SIGN_IN_UNREACHABLE": return { title: "The sign-in service isn't answering.", description: "Try signing in again.", action: "login", label: "Try again" };
    case "NO_AVAILABLE_CONNECTOR": return { title: "No agent app is installed", description: `Set up ${applications.length ? new Intl.ListFormat("en", { type: "disjunction" }).format(applications) : "an agent app"}. Cotal checks again when you return.`, action: "apps", label: "Set up agent apps" };
    case "SERVICE_MANAGER_SILENT": return { title: "The agent host can't start yet", description: "This computer's service manager didn't answer in time, so the agent host for this space can't start yet.", action: "refresh", label: "Check again" };
    // The daemon refused an explicit Manager start because Cotal was still starting up. The start never began, so nothing needs fixing.
    case "MANAGER_START_NOT_ADMITTED": return { title: "The agent host can't start yet", description: "Cotal was still starting up, so the agent host for this space was not started.", action: "refresh", label: "Check again" };
    case "SEATS_ACTIVE": return { title: "Agent sessions are still running", description: "The connection cannot be updated while agent applications are using it. Stop those sessions, then check again.", action: "connect", label: "Check again" };
    case "DENIED": return { title: "Sign-in was declined", description: "This computer was not approved in your browser. You can try again when you are ready.", action: "login", label: "Try sign-in again" };
    case "EXPIRED": return { title: "Your code has expired", description: "This code can no longer approve your sign-in. Get a new code to continue in your browser.", action: "login", label: "Get a new code" };
    case "CREDENTIAL_EXPIRED": return { title: "Sign in again", description: "Your saved sign-in has expired. Approve this computer in your browser to reconnect.", action: "login", label: "Sign in again" };
    case "AUTH_REQUIRED": case "NOT_SIGNED_IN": return { title: "Sign in to continue", description: "This computer is not signed in. Approve it in your browser to continue.", action: "login", label: "Sign in" };
    case "SETUP_INTERRUPTED": return { title: "Setup was interrupted", description: "This copy of Cotal did not finish installing. Download the installer and run it again.", action: "installer", label: "Download installer" };
    // Setup is running now (a window opened during an update): nothing is broken, and setup finishes by itself.
    case "SETUP_RUNNING": return { title: "Cotal is being updated", description: "Setup is still replacing Cotal's files. Check again once it finishes.", action: "refresh", label: "Check again" };
    // Repair was refused because an update is handing the service over: nothing is broken and nothing was changed.
    case "HANDOVER_PENDING": return { title: "Cotal is being updated", description: "Cotal is finishing an update and restarts the background service itself, so Repair changed nothing. Check again once the update is done.", action: "refresh", label: "Check again" };
    case "NOT_RUNNING": return { title: "The background service is not running", description: "Start it again to continue.", action: "install", label: "Start service" };
    case "SERVICE_STOPPED": return { title: "The background service is stopped", description: "You stopped the background service. Start it to run agents on this computer again.", action: "start", label: "Start service" };
    case "TASK_REGISTRATION_REFUSED": return { title: "The background service couldn't be set up again", description: "Its scheduled task is missing and Windows refused to add it back, so the service can't start. Nothing else was changed. If this keeps happening, something on this PC is stopping Cotal from adding scheduled tasks.", action: "start", label: "Try again" };
    case "DISK_FULL": return { title: "Your disk is full", description: "Free up space on this computer. Cotal continues by itself once there is room.", action: "disk", label: "Check again" };
    case "TRANSIENT_LOCATION": return { title: "Move Cotal to Applications", description: `${TEMPORARY_COPY} Move it to Applications to set it up. Its background service was not registered.`, action: "move", label: "Move to Applications" };
    // The move's own failures. Each offers the one step this app can take, or none when only the
    // person or an administrator can fix it.
    case "MOVE_DESTINATION_EXISTS": return { title: "Cotal is already in Applications", description: "Open Cotal from Applications. The copy there was not replaced, and this copy quits.", action: "open", label: "Open Cotal from Applications" };
    case "MOVE_NOT_PERMITTED": return { title: "This account can't add apps to Applications", description: "Ask an administrator to install Cotal in Applications, then open it from there.", action: "none", label: "" };
    case "MOVE_COPY_FAILED": return { title: "Cotal could not be copied", description: "Nothing was added to Applications. Try the move again.", action: "move", label: "Try again" };
    case "MOVE_COPY_INCOMPLETE": return { title: "Cotal couldn't finish moving", description: "A copy remains in Applications that may be incomplete. Remove it in Finder, then move Cotal again.", action: "move", label: "Move to Applications" };
    // The move removed the copy it had just made, so moving again starts clean.
    case "MOVE_QUARANTINE_KEPT": return { title: "Cotal could not finish moving", description: "The copy in Applications could not be confirmed as this app and opened from there, so Cotal removed it again. Nothing else was changed. Try the move again.", action: "move", label: "Try again" };
    // The window's own name for a second MOVE_QUARANTINE_KEPT in a row: moving this copy again won't help,
    // so the one step is a fresh copy from the installer.
    case "MOVE_QUARANTINE_REPEATED": return { title: "Cotal could not finish moving", description: "This copy could not be confirmed as Cotal in Applications twice, so moving it again won't help. Download the installer and open Cotal from the new copy.", action: "installer", label: "Download installer" };
    case "MOVE_REOPEN_FAILED": return { title: "Open Cotal from Applications", description: "Cotal was copied to Applications but could not reopen by itself. Open it from Applications to continue.", action: "open", label: "Open Cotal from Applications" };
    case "MOVE_OPEN_FAILED": return { title: "Open Cotal from Applications", description: "Cotal is in Applications but could not be opened from here. Open it from Applications in Finder.", action: "none", label: "" };
    case "MOVE_INSTALLED_MISSING": return { title: "Cotal isn't in Applications", description: "There is no copy of Cotal in Applications to open. Move this copy there first.", action: "move", label: "Move to Applications" };
    case "MOVE_NOT_NEEDED": return { title: "Cotal doesn't need moving", description: "This copy isn't on a disk image or in a temporary App Translocation folder. Check again to continue.", action: "refresh", label: "Check again" };
    case "DAEMON_LOST": return repair("The background service stopped", "The background service stopped before Cotal could confirm the result. Repair checks what changed and starts the service again if needed.");
    case "NOT_ANSWERING": return repair("The background service has not started", "Cotal asked the background service on this computer to start, and it has not answered. Repair checks why and fixes what it can.");
    case "SOCKET_IN_USE": return repair("The background service could not start", SERVICE_START_SOCKET_IN_USE);
    case "SERVICE_RECORD_UNREADABLE": return repair("The background service record couldn't be read", "Repair checks the existing service and restores its record if Cotal can verify it.");
    case "ANOTHER_INSTALLATION": return repair("Another copy of Cotal runs the background service", "Repair can move it to this app. Your spaces and sign-in stay as they are.");
    case "AGENT_APPS_OLDER_SERVICE": return repair("Cotal can’t manage agent apps with this background service", "Repair checks the service and shows you what you can change.");
    case "AGENT_APPS_VERSION_CONFLICT": return repair("The app and background service are different versions", "Repair checks the service and shows you what you can change.");
    case "APP_OWNER_UNCONFIRMED": return repair("Cotal couldn’t check which copy runs the background service", "Repair checks the service and shows you what you can change.");
    // A service started by hand or by a container has no unit Cotal can stop, so no button here can fix it.
    case "RUNNING_WITHOUT_UNIT": return { title: "A background service is already running", description: "Cotal did not set it up, so this app can't use it or stop it. Restarting this computer stops it.", action: "none", label: "" };
    case "MANAGER_UNAVAILABLE": return repair("The agent host for this space stopped", "Repair checks it and starts it again if it can.");
    case "PEER_NOT_LOCK_OWNER": case "LIFETIME_RESTORE_UNAVAILABLE": return repair("The background service can't be verified", "Repair checks whether it can reconnect to the running service without stopping it or its agents.");
    case "LOCK_HELD": return repair("The background service can't be checked", "Another program holds it, so this app cannot confirm it is Cotal's. Repair checks it and tells you what it found.");
    // Nothing in this app can stop another account's service, so the sentence says why and offers no button.
    case "PEER_UID_MISMATCH": return { title: "The background service on this computer belongs to another user account, so this app can't stop it.", description: "", action: "none", label: "" };
    case "OFFLINE": return { title: CONNECTION_COPY.offline.title, description: CONNECTION_COPY.offline.description, action: "refresh", label: "Check again" };
    case "SPACE_UNREACHABLE": return { title: CONNECTION_COPY.unreachable.title, description: `${CONNECTION_COPY.unreachable.description} Details shows the reason.`, action: "refresh", label: "Check again" };
    case "UNREACHABLE": return { title: "We cannot reach your connection", description: `${CONNECTION_COPY.unreachable.description} Details shows the reason.`, action: "refresh", label: "Try again" };
    case "NO_SPACES": return { title: "No spaces in this account", description: "Create a space in your Cotal host’s dashboard, or ask a space owner for access. Then refresh your spaces to continue.", action: "spaces", label: "Refresh spaces" };
    case "APPROVAL_PENDING": return { title: "Waiting for owner approval", description: "The space owner needs to approve this computer. Ask them to review the request, then check its status.", action: "refresh", label: "Check approval" };
    case "VERSION_MISMATCH": return { title: "Cotal was updated", description: "Restart the background service to finish the update.", action: "connect", label: "Restart background service" };
    // A failure inside this window, not on the computer: nothing changed, so trying again is the fix.
    case "RETRY": return { title: "That didn't finish", description: "Cotal couldn't confirm the result. Try again. Details shows what the background service said.", action: "refresh", label: "Try again" };
    default: return repair("Something on this computer needs fixing", "Repair checks the background service, your sign-in and your spaces, and fixes what it finds.");
  }
}

export function approvalUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("No approval URL was provided.");
  const url = new URL(value);
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("The approval page must use HTTPS or a loopback address.");
  return url.href;
}

const WAITING_LINE = /^(?:discover: asking the sign-in provider for your spaces|(?:discover|sign-in): still waiting for the sign-in provider \(\d+ s\)|connect: still starting the agent host \(\d+ s\))$/;

/** A setup report line as the details list shows it. Only the lines setup prints while it waits lose their "step: " label and gain a capital and a full stop; every other line is shown as the daemon wrote it. */
export function setupDetailLine(line: string): string {
  if (!WAITING_LINE.test(line)) return line;
  const text = line.slice(line.indexOf(": ") + 2);
  return `${text[0]!.toUpperCase()}${text.slice(1)}.`;
}

/** A daemon message or remedy that names a command, a path, a file or a web address is for a terminal, not a window. */
export function forTerminal(text: string): boolean {
  return /`|\bcotal\s|systemctl|loginctl|launchctl|schtasks|https?:\/\/|(?:^|[\s(])(?:\/|~\/|[A-Za-z]:\\)\S/.test(text);
}

export const SERVICE_START_SOCKET_IN_USE = "Another program is already using the background service's place on this computer, so the service can't start.";

export function requireResult(frame: Frame, power = false): Record<string, unknown> {
  if (frame.v !== 1 || frame.event !== "result" || frame.ok !== true) {
    if (power && (frame.v !== 1 || frame.event !== "result" || frame.ok !== false || !frame.error?.code)) throw new Error("The service did not return a result.");
    const message = frame.error?.message ?? frame.message ?? (power ? "" : "The daemon did not confirm this operation.");
    const remedy = frame.error?.remedy && !forTerminal(frame.error.remedy) && !/[`]|\/|\\/.test(frame.error.remedy) ? frame.error.remedy : undefined;
    const native = frame.error?.native;
    const socketInUse = native?.code === "SOCKET_IN_USE" || native?.code === "NOT_ANSWERING" && native.detail?.startupReason === "SOCKET_IN_USE";
    const shown = socketInUse ? SERVICE_START_SOCKET_IN_USE : forTerminal(message) ? power ? "" : "The background service refused this request. Repair shows what it found." : message;
    throw new DaemonRefusal(frame.error?.code ?? "OPERATION_FAILED", [shown, remedy ? `Next: ${remedy}` : ""].filter(Boolean).join("\n"), frame.error?.native?.code, remedy, frame.error?.native?.detail ?? frame.error?.detail, frame.result, frame.error?.agents, frame.error?.changed);
  }
  if (!frame.result || typeof frame.result !== "object" || Array.isArray(frame.result)) throw new Error("The daemon returned an unsupported result.");
  return frame.result;
}

export function servicePowerUnconfirmed(error: unknown): boolean {
  if (!(error instanceof DaemonRefusal)) return true;
  return error.code === "DAEMON_LOST" || error.code === "OPERATION_FAILED" || error.code === "OPERATION_UNKNOWN" && error.native !== "STOP_NOT_SENT";
}

export type StopRetryView = { description: string; action: "stop"; label: string };

/** Stop again only when another try can send the stop. Any other confirmed refusal keeps that code's own button. */
export function stopOutcomeView(error: unknown): StopRetryView | { description: string; action: "none"; label: "" } | undefined {
  if (!(error instanceof DaemonRefusal) || servicePowerUnconfirmed(error)) return undefined;
  const message = error.message.split("\n")[0]?.trim();
  if (error.native === "RESTART_ADMISSION_UNSUPPORTED") {
    return { description: message && !forTerminal(message) ? message : "The background service was not stopped.", action: "none", label: "" };
  }
  const retry = error.native === "STOP_NOT_SENT" || error.native === "AGENTS_UNREADABLE" || error.code === "TARGET_UNAVAILABLE" || error.code === "LOCK_HELD" || error.code === "LIFECYCLE_BLOCKED";
  if (!retry) return undefined;
  const fallback = error.native === "STOP_NOT_SENT" ? "The background service was not asked to stop."
    : error.code === "TARGET_UNAVAILABLE" ? "Cotal couldn't check the background service, so it wasn't stopped."
    : "Another operation is changing the background service. It wasn't stopped.";
  return { description: message && !message.startsWith("Next:") && !forTerminal(message) ? message : fallback, action: "stop", label: "Stop again" };
}

/** A dashboard link can prefill public onboarding coordinates, never authenticate or connect. */
export function onboardingLink(value: string): { idp: string; space?: string } {
  // Validate before a special-scheme parser can normalize authority, ports or paths.
  // Some WebViews treat custom schemes as opaque paths, so never parse cotal: itself.
  const prefix = /^cotal:\/\//i.exec(value);
  const remainder = prefix ? value.slice(prefix[0].length) : "";
  const route = remainder.split(/[?#]/, 1)[0];
  if (!prefix || !["connect", "connect/"].includes(route) || value.includes("#") || /[\u0000-\u0020\u007f]/.test(value)) throw new Error("Unsupported Cotal onboarding link.");
  const u = new URL(`https://${remainder}`);
  const keys = [...u.searchParams.keys()];
  if (keys.some((key) => key !== "idp" && key !== "space") || new Set(keys).size !== keys.length) throw new Error("The onboarding link contains unsupported fields.");
  const idp = approvalUrl(u.searchParams.get("idp"));
  const provider = new URL(idp);
  if (provider.search || provider.hash) throw new Error("A provider cannot contain a query or fragment.");
  const space = u.searchParams.get("space");
  if (space !== null && !/^[A-Za-z0-9_-]{1,64}$/.test(space)) throw new Error("Invalid onboarding space.");
  return { idp, ...(space ? { space } : {}) };
}
