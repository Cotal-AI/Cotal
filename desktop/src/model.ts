import { agentAppFailure, otherSpace, SPACE_ACCESS_UNCONFIRMED } from "../../bin/daemon/account-state.js";
import { computerRecordNotice } from "../../packages/workspace/src/computer-record.js";
import { connectingCopy, ROW_COPY, type SurfaceCause } from "./surface-copy.js";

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
export type Request = { op: string; acceptsPending?: true; replace?: true; candidate?: string; holder?: string; space?: string; owner?: string; id?: string; entry?: string; idp?: string; provider?: string; stopAgents?: boolean; reviewed?: ReviewedLogout | ReviewedDisconnect; targets?: readonly AccessTarget[]; localOnly?: boolean; deleteDamagedSession?: string; refresh?: boolean; enabled?: boolean; name?: string; auto?: boolean; notify?: boolean; version?: string; lifecycleUid?: string; digest?: string; consent?: string[]; confirm?: true; agents?: readonly string[]; run?: AskedRun; choice?: "never" | "undecided"; record?: string; handover?: { target: string; until: number }; check?: true; stop?: readonly { space: string; lifecycleUid: string }[] };
/** An installed app is changed by name; the window never supplies a path or command. */
export type AppMaintenanceRequest = Request & { op: "agent-app-update" | "agent-app-remove"; name: string };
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

export interface ComputerSpace { space: string; provider?: string | null; desired: boolean; observed: string; lastRefusal?: string; removal?: { state: "running" | "failed" }; removalNeedsRepair?: true; withdrawalNeeded?: true; windowsActivationDeferred?: true; custodyRecovery?: { holder: string; candidate: string } }
export const SPAWN_SCOPE_REFUSAL = "The broker refused the Manager status request. This account can host the Manager, but the space owner must grant its CLI actor the spawn scope to read status.";
export function networkState(observed: string): "offline" | "unreachable" | undefined {
  return observed === "offline" || observed === "unreachable" ? observed : undefined;
}
export interface SpaceRowRefusal { text: string; action: "recover" | "sign-in" | "apps" | "check" | "remove" | "restart-service" | "fix" | "connectors" | "start"; label: string }
/** What the service says of the agent host of one space. An older one says less. */
export type Host = Readonly<Record<string, unknown>>;
/** How a space stands: its word, its sentence, the one thing that helps, and what a clock beside the sentence counts from or to. */
export interface SpaceView { word?: SurfaceWord; text: string; fix?: SpaceRowRefusal; network?: "offline" | "unreachable"; /** When this attempt to connect began. */ since?: number; /** When the service tries again by itself. */ retryAt?: number }
const REMOVAL_COPY = {
  running: "Turning this space off…",
  failed: { text: "Turning this space off didn't finish.", action: "fix", label: "Finish turning it off" },
} as const;
const TAKEN = "This space is set up under another sign-in on this computer.";
/** A start would only run agents in a space that this computer doesn't know, so none is offered. */
function otherSpaceFix(refusal: unknown): SpaceRowRefusal | undefined {
  const which = otherSpace(refusal);
  return which && { text: which === "account-mismatch" ? ROW_COPY.otherSpace : ROW_COPY.unnamedSpace, action: "remove", label: "Turn off" };
}
/** What stands between this computer and the space, whatever its agent host does. The service's own sentence is never shown: it can name a
 *  sign-in address or a command. */
export function spaceRowRefusal(row: ComputerSpace): (SpaceRowRefusal & { retrying?: true }) | undefined {
  const saved = row.lastRefusal ?? "";
  if (row.removalNeedsRepair || row.removal?.state === "failed") return REMOVAL_COPY.failed;
  if (row.withdrawalNeeded) return { text: ROW_COPY.oldRegistration, action: "remove", label: "Turn off" };
  if (row.observed === "local-state-error" && !row.desired) return { ...REMOVAL_COPY.failed, action: "remove" };
  if (row.observed === "reconnect-not-saved") return { text: ROW_COPY.notSaved, action: "fix", label: "Try again" };
  if (row.custodyRecovery) return { text: TAKEN, action: "recover", label: "Move to this account" };
  // It stands however the agent host does.
  const other = row.observed === "removed on this computer" ? undefined : otherSpaceFix(saved);
  if (other) return other;
  if (row.windowsActivationDeferred === true) return { text: "The installed release takes effect the next time the background service starts.", action: "restart-service", label: "Restart background service" };
  if (saved.startsWith("The local space connection is held by ")) return { text: `${TAKEN} Turn it off to use it with this one.`, action: "remove", label: "Turn off" };
  if (saved.startsWith("disconnect refused")) return { text: ROW_COPY.removeRefused, action: "check", label: "Check again", retrying: true };
  if (saved.startsWith("local removal could not stop")) return { text: ROW_COPY.removeStopFailed, action: "check", label: "Check again" };
}
/** Why a space could not even begin to connect here. The approval that an older service asked the space's owner for says nothing about it. */
function notBegun({ lastRefusal = "" }: ComputerSpace): SpaceView | undefined {
  const needs = (action: SpaceRowRefusal["action"], label: string, text: string): SpaceView => ({ word: "Needs you", text, fix: { action, label, text } });
  if (["not-signed-in", "credential-expired", "not-user-auth"].includes(lastRefusal)) return needs("sign-in", "Sign in", ROW_COPY.signIn);
  if (["unreachable", "account space is currently unavailable"].includes(lastRefusal)) return { word: "Reconnecting", text: ROW_COPY.unreachable };
  // A service from before this version doesn't connect a space while no agent app is installed.
  if (lastRefusal === "no available application") return needs("apps", "Set up agent apps", "No agent app is installed.");
  if (["", "Manager is not answering", SPACE_ACCESS_UNCONFIRMED, "proposal-expired", "proposal-refused"].includes(lastRefusal)) return undefined;
  return needs("start", "Try again", lastRefusal === "local-state-error" ? ROW_COPY.savedUnusable : "Can't connect to this space.");
}
const TRY_NOW: SpaceRowRefusal = { action: "start", label: "Try now", text: "" };
const time = (value: unknown): number | undefined => { const at = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN; return Number.isFinite(at) ? at : undefined; };
/** A start that says nothing for this long is a failure, not a start. The service ends one of its own after the same bound. */
const START_BOUND_MS = 90_000;
/** How long the system may take to confirm a start before the row says so. */
const SLOW_SYSTEM_MS = 120_000;
/** How the agent host of a space stands. This alone says whether agents can run there. */
export function hostView(host: Host, now: number): SpaceView {
  const needs = (action: SpaceRowRefusal["action"], label: string, text: string): SpaceView => ({ word: "Needs you", text, fix: { action, label, text } });
  if (launchReady(host)) return { word: "Working", text: ROW_COPY.connected };
  if (host.startupFailure === "manager-cleanup-repair-required") return needs("fix", "Remove old registration", "This space can't connect while an old registration of this computer is in the way.");
  const { state, startupFailure } = host, retryAt = state === "restarting" ? time(host.nextTryAt) : undefined, waits = retryAt === undefined ? {} : { retryAt, fix: TRY_NOW };
  const lost = (host.connection as { state?: unknown } | undefined)?.state;
  if (lost === "offline") return { word: "Reconnecting", text: retryAt === undefined ? ROW_COPY.offline : "No internet connection.", network: "offline", ...waits };
  if (lost !== undefined) return { word: "Reconnecting", text: retryAt === undefined ? ROW_COPY.unreachable : "Can't reach this space.", network: "unreachable", ...waits };
  const apps = appsNeeded(host);
  if (apps) return apps;
  if (state === "starting" || state === "restarting") {
    const failed = Number(host.exitsInARow) || 0, startup = host.startup as { step?: unknown; done?: unknown; total?: unknown; startedAt?: unknown } | undefined, repair = host.startupPhase as { kind?: unknown; startedAt?: unknown } | undefined;
    if (retryAt !== undefined) return { word: "Reconnecting", text: startupFailure === "space-unavailable" ? "The space didn't answer." : failed >= 2 ? `It didn't connect ${failed} times in a row.` : "It didn't connect.", ...waits };
    if (host.accessObservation === SPACE_ACCESS_UNCONFIRMED) return { word: "Reconnecting", text: ROW_COPY.spaceAccessUnconfirmed };
    const slow = time(host.unitUnconfirmedSince), quiet = time(host.observedAt);
    if (slow !== undefined && now - slow >= SLOW_SYSTEM_MS) return { word: "Reconnecting", text: ROW_COPY.slowSystem, since: slow };
    if (state === "starting" && startup === undefined && repair === undefined && quiet !== undefined && now - quiet >= START_BOUND_MS) return needs("start", "Try again", ROW_COPY.silent);
    const since = time(repair?.startedAt) ?? time(startup?.startedAt);
    return { word: "Reconnecting", text: connectingCopy(repair ? repair.kind === "program" ? "program" : "apps" : startup?.step, startup?.done, startup?.total, failed > 0), ...(since === undefined ? {} : { since }) };
  }
  // It runs. What it leaves out only keeps this window from saying that agents can start.
  if (state === "answering") { const text = Array.isArray(host.connectors) ? ROW_COPY.unnamedHost : ROW_COPY.unsaidApps; return { word: "Reconnecting", text, fix: { action: "check", label: "Check again", text } }; }
  if (state === "stopping") return { word: "Reconnecting", text: ROW_COPY.stopping };
  // The agent host says it itself, and where no account lists the space here nothing else does.
  const other = state === "refused" ? otherSpaceFix(host.lastRefusal) : undefined;
  if (other) return needs(other.action, other.label, other.text);
  if (host.lastRefusal === SPAWN_SCOPE_REFUSAL) return needs("start", "Check again", ROW_COPY.spaceOwnerMustAllow);
  if (state === "refused" && typeof host.refusedInstance === "string") return needs("fix", "Register again", ROW_COPY.registrationRefused);
  switch (startupFailure) {
    case "sign-in-required": return needs("sign-in", "Sign in", ROW_COPY.signIn);
    case "connector-setup-failed": case "connector-generation-mismatch": return needs("connectors", "Set up agent apps again", "Cotal couldn't set up the connections to your agent apps.");
    // Home names the folder. Once it is closed to others, this starts the space again.
    case "folder-protection": return needs("start", "Try again", ROW_COPY.folderRefused);
    case "service-manager-silent": return needs("start", "Try again", ROW_COPY.systemSilent);
    case "local-state-error": return needs("start", "Try again", ROW_COPY.savedUnusable);
  }
  return needs("start", "Try again", ROW_COPY.stopped);
}
const SET_UP_APPS: SpaceRowRefusal = { action: "apps", label: "Set up agent apps", text: ROW_COPY.noApp };
/** Starting the space's agent host again is what sets the apps up again. */
export const APPS_FAILED: SpaceRowRefusal = { action: "start", label: "Try again", text: ROW_COPY.appsFailed };
/** One decision for the word, the sentence and what helps. `host` is the space's agent host where the service names one. */
export function spacePresentation(row: ComputerSpace, host: Host | undefined, now: number): SpaceView {
  if (row.removal?.state === "running") return { word: "Reconnecting", text: REMOVAL_COPY.running };
  const fix = spaceRowRefusal(row);
  // A restart belongs in Settings. An update that waits for one says nothing about whether agents can run.
  if (fix?.action === "restart-service") return launchReady(host) ? { word: "Working", text: ROW_COPY.updatingConnected } : { word: "Reconnecting", text: ROW_COPY.updatingSpace };
  if (fix) return fix.retrying ? { word: "Reconnecting", text: fix.text } : { word: "Needs you", text: fix.text, fix };
  if (row.observed === "removed on this computer") return { text: ROW_COPY.removed };
  // A host that was never meant to run, or not yet, says nothing about why.
  if (host && !(host.state === "stopped" && host.hostingIntent !== true)) return hostView(host, now);
  if (row.observed === "offline") return { word: "Reconnecting", text: ROW_COPY.offline, network: "offline" };
  if (row.observed === "unreachable") return { word: "Reconnecting", text: ROW_COPY.unreachable, network: "unreachable" };
  return notBegun(row) ?? { word: "Reconnecting", text: connectingCopy() };
}
/** The three words the window, tray, tooltip and every space row share. The dot follows the word, so the two cannot disagree. */
export type SurfaceWord = "Working" | "Reconnecting" | "Needs you";
/** `cause` says which case the word is in. `openRow` is the space the one button opens, when the computer needs the person because of a space. */
export interface SurfaceState { word: SurfaceWord; dot: "ok" | "waiting" | "problem"; title: string; description: string; cause: SurfaceCause; openRow?: string }
export function computerSpaces(account: { spaces: ComputerSpace[] }): ComputerSpace[] {
  return account.spaces.filter(row => row.desired || row.removal || row.removalNeedsRepair || row.observed === "connected" || row.observed === "removed on this computer");
}

export function canonicalProvider(value: string): string {
  const url = new URL(approvalUrl(value));
  if (url.search || url.hash) throw new Error("The provider URL must not contain a query or fragment.");
  const path = url.pathname.replace(/\/+$/, "");
  return url.origin + (path || "/api/auth");
}

/** An address that begins with its server. A URL parser also takes "https:/name" and "/name", and makes "https" or "name" the server. */
const WITH_SCHEME = /^[a-z][a-z\d+.-]*:\/\/[^/\\?#]/i;
const SERVER_FIRST = /^(?!https?:)(?:\[[\da-f:.]+\]|[^\s:/\\?#[\]]+)(?::\d+)?(?:[/?#]|$)/i;

/** The sign-in address for what a person types: a server with or without https://, or any of its pages as the browser shows it. An address
 *  that ends in "/auth" is the sign-in address itself. */
export function typedProvider(value: string): string {
  const text = value.trim();
  if (!text) throw new Error("Enter a web address, such as cotal.example.com.");
  let url: URL;
  try { url = new URL(SERVER_FIRST.test(text) ? `https://${text}` : WITH_SCHEME.test(text) ? text : ""); }
  catch { throw new Error("That isn't a web address. It should look like cotal.example.com."); }
  url.search = url.hash = "";
  if (!/\/auth\/*$/.test(url.pathname)) url.pathname = "/";
  try { return canonicalProvider(url.href); }
  catch { throw new Error("Use an address that starts with https:// and has no name or password in it."); }
}

/** The shortest text that a person can type under **Add account** to come back to this server. Cotal Cloud is offered there by itself. */
export const addressToType = (provider: string): string | undefined => isCotalCloudIdp(provider) ? undefined : [new URL(provider).host, new URL(provider).origin, provider].find(text => {
  try { return sameProvider(typedProvider(text), provider); } catch { return false; }
});

export function sameProvider(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  try { return canonicalProvider(left) === canonicalProvider(right); } catch { return false; }
}

/** One text for the different ways to write the same web address: scheme and host in lower case, without the default port and the slash at the end,
 *  and with the service's default path. An address with a user name, a password, a query or a fragment, or one that is not http or https, stays as
 *  it is written. */
export const plain = (address: string): string => {
  try {
    const { protocol, origin, pathname, username, password, search, hash } = new URL(address);
    return /^https?:$/.test(protocol) && !(username || password || search || hash) ? origin + (pathname.replace(/\/+$/, "") || "/api/auth") : address;
  } catch { return address; }
};
/** The sign-in service behind an address. Cotal Cloud has two addresses for one. */
export const signInService = (address: string): string => { const written = plain(address); return isCotalCloudIdp(written) ? COTAL_CLOUD_IDP : written; };

/** What a person calls the place they sign in to. */
export const hostOf = (provider: string): string => isCotalCloudIdp(provider) ? "Cotal Cloud" : new URL(provider).host;
/** The same for what may be no address, which has none. */
const placeOf = (provider: unknown): string => { try { return typeof provider === "string" ? hostOf(provider) : ""; } catch { return ""; } };

export interface ComputerAccount { idpUrl?: string; sub?: string; machineId?: string; label?: string; mode: string; hostSupport: string; message?: string; /** Why the account can't be used, where the service names it. */ reason?: string; cloud?: { state: string; notice?: string }; desiredRevision?: number; spaces: ComputerSpace[] }

/** The service tries to reach the account's host again. */
export const isAway = ({ cloud }: Pick<ComputerAccount, "cloud">): boolean => cloud?.state === "retrying";

/** The name the settings account line shows beside the host. A missing or whitespace-only label is not
 *  one, and leaves the host by itself. */
export function shownAccountLabel(label: string | undefined): string | undefined {
  return label?.trim() ? label : undefined;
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

/** What a sign-out left open: where the account's server or a space didn't confirm it, conversations nobody saw the end of, and this computer's
 *  record where Cotal couldn't read it. A server that didn't confirm it leaves the list of accounts, so `address` is what brings it back. With
 *  `unfinished`, something is left on this computer. With `back`, it is what still holds once the person is signed in there again. */
export function conversationLogoutNotice(result: Record<string, unknown>, provider?: string, label: (space: string) => string = space => space, { address, unfinished = false, back = false }: { address?: string; unfinished?: boolean; back?: boolean } = {}): string {
  const away = result.serverRevoked === false && provider !== undefined;
  const names = Array.isArray(result.unconfirmedSpaces) ? result.unconfirmedSpaces.map(space => label(String(space))) : [];
  const spaces = names.length
    ? ` The space${names.length === 1 ? "" : "s"} ${new Intl.ListFormat("en", { type: "conjunction" }).format(names)} didn't confirm it${away ? " either" : ""}, so ${names.length === 1 ? "it" : "they"} may still list this computer.`
    : "";
  const unconfirmed = away || unfinished
    ? `You're signed out on this computer.${away ? ` ${provider} didn't confirm it, so this sign-in may stay valid there until it expires.` : ""}${spaces}${unfinished ? " Cotal still has to clean up after some of your spaces." : ""}`
    : spaces && `You're signed out.${spaces}`;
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
  // That sign-in checked the saved conversations again where the sign-out said that it would.
  if (back) return [result.conversationCleanupRetried === true ? "" : left, unavailable].filter(Boolean).join(" ");
  const record = computerRecordNotice(result.computerRecord), again = away && address ? `To sign in there again, choose Add account in Settings and enter ${address}.` : "";
  return [unconfirmed || (record && "You're signed out."), left, unavailable, record, again].filter(Boolean).join(" ");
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

/** A space of an account whose name another space on this computer already has. `held` says who added that one. `permit` is there where the
 *  account's space can have the name, and holds for exactly what this row says. */
export interface TakenSpace {
  readonly space: string;
  readonly label: string;
  readonly provider: string;
  readonly held: "by-hand" | "here" | "account";
  /** Where the one added by hand points. */
  readonly server?: string;
  /** It is the space that commands in a terminal use. */
  readonly selected?: true;
  readonly permit?: { readonly owner: string; readonly id: string; readonly entry: string };
}

export function takenSpaces(result: Record<string, unknown>): TakenSpace[] {
  return (Array.isArray(result.taken) ? result.taken as unknown[] : []).flatMap(item => {
    const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>, { space, label, provider, held, server, selected } = row, permit = (row.permit ?? {}) as Record<string, unknown>, { owner, id, entry } = permit;
    if (typeof space !== "string" || !space || typeof provider !== "string" || held !== "by-hand" && held !== "here" && held !== "account") return [];
    return [{
      space, provider, held, label: typeof label === "string" && label.trim() ? label : space,
      ...(typeof server === "string" ? { server } : {}), ...(selected === true ? { selected } : {}),
      ...(held === "by-hand" && typeof owner === "string" && typeof id === "string" && typeof entry === "string" ? { permit: { owner, id, entry } } : {}),
    }];
  });
}

/** The notice for listed spaces this computer already holds under another registration, where the service doesn't say which one holds the
 *  name. A space that it does say that of has a row of its own. The refresh worked and nothing was replaced, so this never blocks the window. */
export function collisionNotice(result: Record<string, unknown>): string {
  const count = Number(result.collisions), rows = takenSpaces(result);
  if (!(count > 0)) return "";
  const names = (Array.isArray(result.collisionSpaces) && result.collisionSpaces.every(item => typeof item === "string") ? result.collisionSpaces as string[] : []).filter(name => !rows.some(({ space }) => space === name));
  if (!names.length && rows.length) return "";
  if (!names.length) return "Some of your spaces use a name that another space on this computer already has, so they were not added. Your other spaces are up to date.";
  const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list} ${names.length === 1 ? "uses a name" : "use names"} that another space on this computer already has, so ${names.length === 1 ? "it was" : "they were"} not added. Your other spaces are up to date.`;
}

/** Whether the accounts were asked and every one of them gave its list, with all of it listed here. A space whose name is taken on this
 *  computer is left out. */
export const everyAccountAnswered = (result: Record<string, unknown>): boolean => !(Array.isArray(result.failedProviders) && result.failedProviders.length) && result.refresh === "complete";

/** Whose lists a refresh of the accounts couldn't read, by the address of their sign-in. "" stands for somebody that nobody can name. */
export function unreadLists(result: Record<string, unknown>): string[] {
  const failed = (Array.isArray(result.failedProviders) ? result.failedProviders : []).map(provider => placeOf(provider) ? provider as string : "");
  // Something wasn't refreshed and nobody can say whose. A space whose name is taken here makes a refresh partial as well, and has its own sentence.
  const unnamed = !failed.length && (result.refresh === "failed" || result.refresh === "partial" && !(Number(result.collisions) > 0));
  return unnamed ? [""] : failed;
}

/** What is said about those lists. It names the places that the person signed in to. */
export function unreadNotice(whose: readonly string[]): string {
  const places = new Set(whose.map(placeOf).filter(Boolean));
  const spaces = places.size ? `Your spaces from ${new Intl.ListFormat("en", { type: "conjunction" }).format(places)}` : "Some of your spaces";
  return whose.length ? `${spaces} couldn't be refreshed. The list may be out of date.` : "";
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
  if (url.username || url.password || (url.protocol !== "https:" && !(url.protocol === "http:" && /^(?:127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname)))) throw new Error("The approval page must use HTTPS or a loopback address.");
  return url.href;
}

/** A daemon message or remedy that names a command, a path, a file or a web address is for a terminal, not a window. */
export function forTerminal(text: string): boolean {
  return /`|\bcotal\s|systemctl|loginctl|launchctl|schtasks|https?:\/\/|(?:^|[\s(])(?:\/|~\/|[A-Za-z]:\\)\S/.test(text);
}

export const SERVICE_START_SOCKET_IN_USE = "Another program is already using the background service's place on this computer, so the service can't start.";

const REFUSED = "The background service refused this request.";
export function requireResult(frame: Frame, power = false): Record<string, unknown> {
  if (frame.v !== 1 || frame.event !== "result" || frame.ok !== true) {
    if (power && (frame.v !== 1 || frame.event !== "result" || frame.ok !== false || !frame.error?.code)) throw new Error("The service did not return a result.");
    const message = frame.error?.message ?? frame.message ?? (power ? "" : frame.error?.code === "PERMISSION_DENIED" ? REFUSED : "The background service didn't confirm this.");
    const remedy = frame.error?.remedy && !forTerminal(frame.error.remedy) && !/[`]|\/|\\/.test(frame.error.remedy) ? frame.error.remedy : undefined;
    const native = frame.error?.native;
    const socketInUse = native?.code === "SOCKET_IN_USE" || native?.code === "NOT_ANSWERING" && native.detail?.startupReason === "SOCKET_IN_USE";
    const shown = socketInUse ? SERVICE_START_SOCKET_IN_USE : forTerminal(message) ? power ? "" : REFUSED : message;
    throw new DaemonRefusal(frame.error?.code ?? frame.code ?? "OPERATION_FAILED", [shown, remedy ? `Next: ${remedy}` : ""].filter(Boolean).join("\n"), frame.error?.native?.code, remedy, frame.error?.native?.detail ?? frame.error?.detail, frame.result, frame.error?.agents, frame.error?.changed, frame.error?.review, frame.error?.repair);
  }
  if (!frame.result || typeof frame.result !== "object" || Array.isArray(frame.result)) throw new Error("The background service gave an answer that this app doesn't know.");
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
