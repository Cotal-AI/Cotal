import { agentAppFailure, SPACE_ACCESS_UNCONFIRMED, WITHDRAWAL_NEEDED } from "../../bin/daemon/account-state.js";
import { ROW_COPY, ROW_STATE, sharingCopy, type SurfaceCause } from "./surface-copy.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type LogoutMode = "ordinary" | "local" | "local-only";
export type LogoutAccount = { kind: "signed-in"; owner: string } | { kind: "absent" };
export type LogoutFile = "account-spaces" | "meshes" | "daemon" | "session";
export type ReviewedLogout = {
  idp: string; mode: LogoutMode; account: LogoutAccount;
  spaces: { space: string; agents: string[] | null }[];
};
export type AccessTarget = { path: string; kind: "file" | "folder"; from: string; to: string };
export type ReviewedDisconnect = { agents: readonly string[] | null; custody?: string };
/** The run of the service that a yes is for, or "none" where none had answered. The service itself compares it before anything stops. */
export type AskedRun = { readonly version: string; readonly pid: number; readonly startedAt: string } | "none";
export type Request = { op: string; acceptsPending?: true; replace?: true; candidate?: string; holder?: string; space?: string; idp?: string; provider?: string; stopAgents?: boolean; reviewed?: ReviewedLogout | ReviewedDisconnect; targets?: readonly AccessTarget[]; localOnly?: boolean; refresh?: boolean; enabled?: boolean; name?: string; auto?: boolean; notify?: boolean; version?: string; lifecycleUid?: string; digest?: string; consent?: string[]; confirm?: true; agents?: readonly string[]; run?: AskedRun; handover?: { target: string; until: number } };
export const COTAL_CLOUD_IDP = "https://cotal.cloud/api/auth";
/** One sentence family for a Mac copy that runs from a temporary place: setup's refusal and the update
 *  path both name the same place and the same fix, the one Move to Applications command. */
export const TEMPORARY_COPY = "This copy is running from a disk image or a temporary App Translocation folder.";
export function isCotalCloudIdp(provider: string | undefined): boolean {
  return provider === COTAL_CLOUD_IDP || provider === "https://cloud.cotal.ai/api/auth";
}
export interface SetupProgress { step: "install" | "sign-in" | "discover" | "manager" | "applications" | "register" | "connect"; outcome: string; detail: string; applications?: readonly string[] }
export interface Frame { v: 1; event: "result" | "login-prompt" | "setup-progress" | "agent-app-progress" | "repair-progress" | "logout-cleanup" | "status"; watchMode?: string; progress?: SetupProgress; line?: string; attempt?: string; ok?: boolean; result?: Record<string, unknown>; prompt?: Record<string, unknown>; error?: { code: string; message?: string; remedy?: string; changed?: readonly { kind: string; idp: string; cleared?: boolean; revoked?: boolean }[]; agents?: readonly { space: string; name: string; application: string }[]; native?: { code: string; detail?: Record<string, unknown> }; detail?: Record<string, unknown>; review?: unknown; repair?: unknown }; code?: string; message?: string }

export class DaemonRefusal extends Error {
  constructor(readonly code: string, message: string, readonly native?: string, readonly remedy?: string, readonly detail?: Record<string, unknown>, readonly result?: Record<string, unknown>, readonly agents?: readonly { space: string; name: string; application: string }[], readonly changed?: NonNullable<Frame["error"]>["changed"], readonly review?: unknown, readonly repair?: unknown) { super(message); }
}

/** The agent apps a running agent host found here, or nothing while it doesn't run or hasn't said. */
function appsFound(manager: unknown): number | undefined {
  if (!manager || typeof manager !== "object") return undefined;
  const m = manager as Record<string, unknown>;
  return m.state === "answering" && m.connection === undefined && Array.isArray(m.connectors) ? m.connectors.filter((c) => c?.state === "available").length : undefined;
}
export function launchReady(manager: unknown): boolean {
  return Boolean(appsFound(manager)) && typeof (manager as Record<string, unknown>).instanceId === "string";
}
/** What a connected space's row says while no agent can run: no agent app is installed here, one is just being set up, or the ones that
 *  are installed couldn't be made ready. */
export function appsNeeded(manager: unknown): { word: SurfaceWord; text: string; fix?: SpaceRowRefusal } | undefined {
  if (appsFound(manager) !== 0) return undefined;
  const why = agentAppFailure((manager as Record<string, unknown>).connectors), fix = why === undefined ? SET_UP_APPS : APPS_FAILED;
  return why?.endsWith("Wake setup is running.") ? { word: "Reconnecting", text: ROW_COPY.appsStarting } : { word: "Needs you", text: fix.text, fix };
}

export function machinesUrl(provider: string, spaceId: string, instanceId: string): string {
  const url = new URL("/machines", approvalUrl(provider));
  url.searchParams.set("space", spaceId); url.searchParams.set("machine", instanceId);
  return url.href;
}

export interface ComputerSpace { space: string; provider?: string | null; desired: boolean; observed: string; machineService?: string; lastRefusal?: string; removal?: { state: "running" | "failed" }; removalNeedsRepair?: true; withdrawalNeeded?: true; hostingNeedsRepair?: true; serviceIdentityNeedsRepair?: "lost" | "damaged" | "unconfirmed"; windowsActivationDeferred?: true; custodyRecovery?: { holder: string; candidate: string }; exitsInARow?: number; unitUnconfirmedSince?: number }
export const SPAWN_SCOPE_REFUSAL = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";
export function networkState(observed: string): "offline" | "unreachable" | undefined {
  return observed === "offline" || observed === "unreachable" ? observed : undefined;
}
export interface SpaceRowRefusal { text: string; action: "ask-again" | "recover" | "sign-in" | "apps" | "check" | "remove" | "restart-service" | "fix" | "start"; label: string }
const APPROVAL_EXPIRED = "The request to approve this computer's background service expired.";
const APPROVAL_DECLINED = "The space owner declined the request to approve this computer's background service.";
const ASK_AGAIN = "Ask again";
const REGISTER_AGAIN = "Register again";
const APPROVAL_REQUEST_FAILED = "The approval request could not be sent.";
const APPROVAL_FAILURES: Record<string, SpaceRowRefusal> = {
  unconfirmed: { text: "The space did not confirm the request.", action: "ask-again", label: ASK_AGAIN },
  "not-signed-in": { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" },
  "not-registered": { text: "This space is not registered on this computer.", action: "fix", label: REGISTER_AGAIN },
  "local-state-error": { text: "The background service could not save its request.", action: "ask-again", label: ASK_AGAIN },
  "unsupported-by-space": { text: "This space does not support background service approval.", action: "remove", label: "Remove" },
  conflict: { text: "This computer's registration in this space doesn't match this account.", action: "fix", label: REGISTER_AGAIN },
  "permission-denied": { text: "This account cannot request approval in this space.", action: "ask-again", label: ASK_AGAIN },
  "rate-limited": { text: "Try again in a few minutes.", action: "ask-again", label: ASK_AGAIN },
};
export function approvalFailure(code: string): SpaceRowRefusal {
  const key = code === "credential-expired" || code === "not-user-auth" ? "not-signed-in" : code === "account-mismatch" ? "conflict" : code;
  const failure = Object.hasOwn(APPROVAL_FAILURES, key) ? APPROVAL_FAILURES[key]! : { text: "", action: "ask-again" as const, label: ASK_AGAIN };
  return { ...failure, text: [APPROVAL_REQUEST_FAILED, failure.text].filter(Boolean).join(" ") };
}
export function closedApproval(row: ComputerSpace): boolean {
  return row.lastRefusal === "proposal-expired" || row.lastRefusal === "proposal-refused";
}
/** A closed approval needs the person. The approval is optional, so beside a working agent host the row says the space is connected. */
export function closedApprovalView(row: ComputerSpace, ready: boolean, fix: SpaceRowRefusal): { word: SurfaceWord; text: string; fix: SpaceRowRefusal } {
  const works = ready && row.observed === "connected" && fix.action === "ask-again";
  return { word: "Needs you", text: works ? `Connected. ${fix.text}` : fix.text, fix };
}
export function spaceConnectionRefused(row: ComputerSpace | undefined): boolean {
  return Boolean(row?.lastRefusal) && row !== undefined && !(row.observed === "connected" && closedApproval(row));
}
/** The service is already trying again, so this row offers nothing to check. A lost connection names itself instead. */
function keepsStopping(row: ComputerSpace): boolean {
  return (row.exitsInARow ?? 0) >= 2 && row.desired && row.observed !== "removed on this computer" && !networkState(row.observed);
}
function startupRetryCopy(row: ComputerSpace): string | undefined {
  if (keepsStopping(row)) return ROW_COPY.keepsStopping;
  if (row.desired && (row.observed === "starting" || row.observed === "restarting")
    && row.unitUnconfirmedSince !== undefined && Date.now() - row.unitUnconfirmedSince >= 120_000) return ROW_COPY.cantStartYet;
}
const REMOVAL_COPY = {
  running: "Removing this space…",
  failed: { text: "Removing this space from this computer didn't finish.", action: "fix", label: "Finish removing" },
} as const;
export const OLD_REGISTRATION: SpaceRowRefusal = { text: "This space's agent host can't start while an old registration of this computer is in the way.", action: "fix", label: "Remove old registration" };
/** What a space row says about the refusal the background service saved, and the one action for it.
 *  The service's own sentence is never shown: it can name a sign-in address or a command. */
export function spaceRowRefusal(row: ComputerSpace): (SpaceRowRefusal & { retrying?: true }) | undefined {
  const saved = row.lastRefusal ?? "";
  const retrying = (text: string) => ({ text, action: "check", label: "Check again", retrying: true } as const);
  if (row.removalNeedsRepair || row.removal?.state === "failed") return REMOVAL_COPY.failed;
  if (row.withdrawalNeeded) return { text: WITHDRAWAL_NEEDED, action: "remove", label: "Remove" };
  if (row.observed === "local-state-error" && !row.desired) return { ...REMOVAL_COPY.failed, action: "remove" };
  if (saved === SPAWN_SCOPE_REFUSAL) return { text: ROW_COPY.spaceOwnerMustAllow, action: "start", label: "Check again" };
  if (row.hostingNeedsRepair) return OLD_REGISTRATION;
  if (row.serviceIdentityNeedsRepair) return { text: row.serviceIdentityNeedsRepair === "unconfirmed"
    ? "The space couldn't confirm the old registration is closed, so nothing changed."
    : row.serviceIdentityNeedsRepair === "damaged" ? "This computer's registration in this space is damaged."
    : "This computer's registration in this space was lost.", action: "fix", label: REGISTER_AGAIN };
  if (row.observed === "reconnect-not-saved") return { text: ROW_STATE["reconnect-not-saved"]!.text, action: "fix", label: "Try again" };
  if (row.custodyRecovery) return { text: "This space is set up under another sign-in on this computer.", action: "recover", label: "Move to this account" };
  if (row.windowsActivationDeferred === true) return { text: "The installed release takes effect the next time the background service starts.", action: "restart-service", label: "Restart background service" };
  if (!saved) return;
  if (saved.startsWith("The local space connection is held by ")) return { text: "This space is set up under another sign-in on this computer.", action: "remove", label: "Remove" };
  if (saved === SPACE_ACCESS_UNCONFIRMED) return retrying(ROW_COPY.spaceAccessUnconfirmed);
  if (["not-signed-in", "credential-expired", "not-user-auth"].includes(saved)) return { text: "Sign in again to use this space.", action: "sign-in", label: "Sign in" };
  if (saved === "Manager is not answering") {
    const text = startupRetryCopy(row);
    return text ? { text, action: "remove", label: "Remove", retrying: true } : retrying(ROW_COPY.starting);
  }
  if (["unreachable", "account space is currently unavailable"].includes(saved)) return retrying(ROW_COPY.unreachable);
  // A service from before this version doesn't connect a space while no agent app is installed.
  if (saved === "no available application") return { text: "No agent app is installed.", action: "apps", label: "Set up agent apps" };
  if (saved.startsWith("disconnect refused")) return retrying(ROW_COPY.removeRefused);
  if (saved.startsWith("local removal could not stop")) return { text: ROW_COPY.removeStopFailed, action: "check", label: "Check again" };
  if (closedApproval(row)) return { text: saved === "proposal-expired" ? APPROVAL_EXPIRED : APPROVAL_DECLINED, action: "ask-again", label: ASK_AGAIN };
  return { text: "Can't connect this space.", action: "start", label: "Try again" };
}
/** A start that has lasted this long is a failure, not a start. The daemon stops the child after the same bound. */
const START_BOUND_MS = 90_000;
/** Whether a Manager has outlasted the bound its start gets, for any reason but the network. The only evidence of a network
 *  cause is the Manager's own `connection` field. */
export function startStuck(manager: { state?: unknown; observedAt?: unknown; connection?: unknown; accessObservation?: unknown }, now: number): boolean {
  if (manager.state !== "starting" || manager.connection !== undefined || manager.accessObservation === SPACE_ACCESS_UNCONFIRMED) return false;
  const startedAt = typeof manager.observedAt === "string" ? Date.parse(manager.observedAt) : Number.NaN;
  return Number.isFinite(startedAt) && now - startedAt >= START_BOUND_MS;
}
const SET_UP_APPS: SpaceRowRefusal = { action: "apps", label: "Set up agent apps", text: ROW_COPY.noApp };
export const APPS_FAILED: SpaceRowRefusal = { action: "apps", label: "Open Agent apps", text: ROW_COPY.appsFailed };
/** The space said no to this computer's own registration there, which leaves the agent host as it is. */
const REGISTRATION_REFUSED = new Set(["refused", "account-mismatch", "conflict", "ended"]);
/** Decide the word, sentence and optional remedy together. Only a launch-ready Manager can be Working. */
export function spacePresentation(row: ComputerSpace, ready = false, apps?: ReturnType<typeof appsNeeded>): { word?: SurfaceWord; text: string; fix?: SpaceRowRefusal } {
  if (row.removal?.state === "running") return { word: "Reconnecting", text: REMOVAL_COPY.running };
  const fix = spaceRowRefusal(row);
  if (fix) {
    // Restart belongs in Settings. A deferred update alone says nothing about readiness.
    if (fix.action === "restart-service") return ready ? { word: "Working", text: ROW_COPY.updatingConnected }
      : { word: "Reconnecting", text: ROW_COPY.updatingSpace };
    if (fix.action === "ask-again") return closedApprovalView(row, ready, fix);
    return fix.retrying ? { word: "Reconnecting", text: fix.text } : { word: "Needs you", text: fix.text, fix };
  }
  const retryCopy = startupRetryCopy(row);
  if (retryCopy) return { word: "Reconnecting", text: retryCopy };
  const pending = row.machineService === "approval-pending", missing = pending || REGISTRATION_REFUSED.has(row.machineService ?? "") ? sharingCopy(row.machineService!) : "";
  if (row.observed === "removed on this computer") return { text: pending ? ROW_COPY.ownerWaiting : ROW_COPY.removed };
  if (row.observed === "connected" && ready) return { word: "Working", text: missing ? `Connected. ${missing}` : ROW_COPY.connected };
  if (row.observed === "connected" && apps) return { ...apps, text: missing ? `${apps.text} ${missing}` : apps.text };
  if (pending) return { word: "Reconnecting", text: ROW_COPY.ownerWaiting };
  return Object.hasOwn(ROW_STATE, row.observed) ? ROW_STATE[row.observed]! : { word: "Reconnecting", text: ROW_COPY.starting };
}
/** The three words the window, tray, tooltip and every space row share. The dot follows the word, so the two cannot disagree. */
export type SurfaceWord = "Working" | "Reconnecting" | "Needs you";
/** `cause` says which case the word is in. `openRow` is the space the one button opens, when the computer needs the person because of a space. */
export interface SurfaceState { word: SurfaceWord; dot: "ok" | "waiting" | "problem"; title: string; description: string; cause: SurfaceCause; openRow?: string }
/** Attach the optional startup evidence the service reports for this space's agent host. */
export function withHostStartup(row: ComputerSpace, managers: readonly { space?: unknown; exitsInARow?: unknown; unitUnconfirmedSince?: unknown }[]): ComputerSpace {
  const manager = managers.find(manager => manager.space === row.space);
  const count = manager?.exitsInARow, since = manager?.unitUnconfirmedSince;
  const exitsInARow = typeof count === "number" ? count : undefined;
  const unitUnconfirmedSince = typeof since === "number" && Number.isFinite(since) && since >= 0 ? since : undefined;
  if (exitsInARow === undefined && unitUnconfirmedSince === undefined) return row;
  return { ...row, ...(exitsInARow !== undefined ? { exitsInARow } : {}), ...(unitUnconfirmedSince !== undefined ? { unitUnconfirmedSince } : {}) };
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

/** What a person calls the place they sign in to. */
export const hostOf = (provider: string): string => isCotalCloudIdp(provider) ? "Cotal Cloud" : new URL(provider).host;

export interface ComputerAccount { idpUrl?: string; sub?: string; machineId?: string; label?: string; mode: string; hostSupport: string; message?: string; spaces: ComputerSpace[] }

/** The name the settings account line shows beside the host. A missing or whitespace-only label is not
 *  one, so the line uses the subject. Both blank leaves the host by itself. */
export function shownAccountLabel(label: string | undefined, sub: string | undefined): string | undefined {
  if (label && label.trim()) return label;
  if (sub && sub.trim()) return sub;
  return undefined;
}

/** The account's host knows its computers and has a page for them. */
export const hasDashboard = ({ mode, hostSupport }: Pick<ComputerAccount, "mode" | "hostSupport">): boolean => mode === "account" && hostSupport === "supported";

/** This computer holds a sign-in for the account, also where its host keeps no record of the computer. */
export const holdsSignIn = ({ mode }: Pick<ComputerAccount, "mode">): boolean => mode === "account" || mode === "per-space";

export function isSignedOutComputerAccount(account: ComputerAccount | undefined): account is ComputerAccount {
  return account?.mode === "signed-out" && typeof account.idpUrl === "string" && account.idpUrl.length > 0;
}

export type LogoutRecoveryAction =
  | { readonly kind: "retry"; readonly label: "Try again" }
  | { readonly kind: "check-access"; readonly label: "Check again"; readonly localFile?: LogoutFile }
  | { readonly kind: "sign-out"; readonly label: "Sign out" }
  | { readonly kind: "restart-service"; readonly label: "Restart background service" }
  | { readonly kind: "local-only"; readonly label: "Sign out on this computer only"; readonly file: LogoutFile }
  | { readonly kind: "none" };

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

export function logoutFailureOutcome(
  error: unknown,
  spaceLabel: (space: string) => string,
  agentLabel: (agent: { name: string; application: string }) => string,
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
      return {
        summary: cleanMsg || (file === "account-spaces"
          ? "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out."
          : file === "meshes"
          ? "Cotal can't read Cotal's saved space records on this computer, so it couldn't sign out."
          : file === "daemon"
          ? "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out."
          : "Cotal can't read Cotal's saved sign-in on this computer, so it couldn't sign out."),
        detail: "",
        action: { kind: "local-only", label: "Sign out on this computer only", file },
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

/** Whether every account that was asked gave its list. A name that is taken here already is no failure. */
export const everyAccountAnswered = (result: Record<string, unknown>): boolean => !(Array.isArray(result.failedProviders) && result.failedProviders.length || result.refresh === "failed" || result.refresh === "partial" && !(Number(result.collisions) > 0));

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

export interface AccountSpace { space: string; label: string; provider?: string; catalogId?: string; kind?: string; role?: string }

/** The name a space row shows. A missing or whitespace-only label is not one, so the row uses the space id. */
export function shownSpaceLabel(label: string | undefined, space: string): string {
  return label && label.trim() ? label : space;
}

/** Human-readable kind beside the space name. */
export function shownSpaceKind(kind: string | undefined): string {
  const value = kind?.trim();
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : "Space";
}

/** What a space row is called, from the saved space list when it is there. */
export function accountSpace(entry: AccountSpace | undefined, space: string): { space: string; label: string; kind: string; provider?: string; catalogId?: string } {
  return { space, label: shownSpaceLabel(entry?.label, space), kind: shownSpaceKind(entry?.kind), ...(entry?.provider ? { provider: entry.provider } : {}), ...(entry?.catalogId ? { catalogId: entry.catalogId } : {}) };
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

export function approvalUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("No approval URL was provided.");
  const url = new URL(value);
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) throw new Error("The approval page must use HTTPS or a loopback address.");
  return url.href;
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
    const shown = socketInUse ? SERVICE_START_SOCKET_IN_USE : forTerminal(message) ? power ? "" : "The background service refused this request." : message;
    throw new DaemonRefusal(frame.error?.code ?? frame.code ?? "OPERATION_FAILED", [shown, remedy ? `Next: ${remedy}` : ""].filter(Boolean).join("\n"), frame.error?.native?.code, remedy, frame.error?.native?.detail ?? frame.error?.detail, frame.result, frame.error?.agents, frame.error?.changed, frame.error?.review, frame.error?.repair);
  }
  if (!frame.result || typeof frame.result !== "object" || Array.isArray(frame.result)) throw new Error("The daemon returned an unsupported result.");
  return frame.result;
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
