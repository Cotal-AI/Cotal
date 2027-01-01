/** The desktop shell's bounded stdio adapter. It holds no login session or broker credentials. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { defaultComputerName } from "./computer-name.js";
import { computerName } from "./name-validation.js";
import { arch, homedir, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { CommandFailure, computerRecordNotice, homeCotalDir, isDiskFull, lookBeforeHardening, readLocalRecordSource, readMeshRegistry, readUpdateChoices, writeUpdateChoices, type UpdateChoices } from "@cotal-ai/workspace";
import { isUpdateSettingsRefusalSentence, updateSettingsRefusalSentence } from "./update-settings-refusals.js";
import { loadIdpSession, normalizeIdpUrl, signedInMachineAccounts } from "@cotal-ai/auth";
import { daemonAnswers, daemonConnectionLost, loginViaDaemon, logoutRepairViaDaemon, logoutReviewViaDaemon, updateViaDaemon, openVerified, queryDaemon, readLine, type QueryOptions } from "./client.js";
import { signOutTargets, type AppSignOutRequest } from "./agent-app-sign-out.js";
import { inAgentSession } from "./agent-session.js";
import { DAEMON_PROTOCOL_VERSION, MAX_LINE_BYTES, EndpointRefusal } from "./endpoint.js";
import { applyInstall, installationOwner, installedDaemonIdentity, nativeDaemonPresence, personStopped, planUninstall, resumeInterruptedServiceChange, startInstalled, stopInstalled } from "./install.js";
import { answersAsLeftover } from "./install-leftover.js";
import { InvalidServiceReceipt, readReceipt, unitReceiptFile } from "./install-receipt.js";
import { recordedPackageRemoved } from "./recorded-program.js";
import { startupRecoveryParkedReceiptFile } from "./startup-recovery.js";
import { isServiceRun, manageDesktopService, runningAgentNames, type ServiceLine, type ServiceRun } from "./service-manage.js";
import { heldAgentsForDisplay } from "./held-display.js";
import { otherRuntimeRefusal } from "./guidance.js";
import { canFixOwnedEntryModeOnPlatform, logoutConsentRefusal, readStoppedDaemonLogoutReview, repairStoppedLogoutAccess, runStoppedDaemonLogout, type LogoutErrorEnvelope, type LogoutLocalStateDetail, type LogoutLocalStateFile } from "./logout-computer.js";
import { isFileAccessTargets, type FileAccessResult, type FileAccessTarget } from "./logout-entry-permissions.js";
import { INCOMPATIBLE_SIGN_IN, SIGN_IN_FILE_KEPT, readSignInFileStatus, signInFileRefusal } from "./logout-session-cache.js";
import { validSignInDeletion } from "./protocol.js";
import { logTimePrefix, nativeDaemonLog, nativeDaemonLogBytes, previousNativeDaemonLog } from "./native-log.js";
import { redactConsoleLinks } from "./manager-unit-log.js";
import { DAEMON_MANAGER_START_READ_TIMEOUT_MS, encode, isAgentLifecycleUid, isDaemonSpaceName, isReviewedLogout, LOGOUT_REVIEW_CHANGED, LOGOUT_REVIEW_MISSING, type AgentRowRequest, type DaemonGenerationState, type DaemonResponse, type LogoutReview, type ReviewedLogout } from "./protocol.js";
import { DISCONNECT_REVIEW_OLD_SERVICE, DISCONNECT_REVIEW_UNREADABLE, isReviewedServiceDisconnect, readServiceDisconnectReview, type ReviewedServiceDisconnect, type ServiceDisconnectReview } from "./protocol.js";
import { daemonManagerRoot } from "./manager-root.js";
import { pickUpOlderService, runSetup } from "./setup.js";
import { applyRepair, FOLDER_REFUSED, planRepair, REPAIR_CONSENTS, type RepairConsent, type RepairHandover } from "./repair.js";
import type { ServiceOwner } from "./repair.js";
import { discoverDesktopApplicationPath } from "./desktop-path.js";
import { assertDesktopSetupComplete } from "./desktop-setup.js";
import { readLatestRelease } from "./desktop-latest.js";
import { adoptInstallerCommands, adoptNativeInstallerCommands, linuxAppCommand, observeService } from "./desktop-command-line.js";
import type { AgentAppRequest } from "./desktop-agent-apps.js";
import { cancelServiceChange, desktopAppRequest } from "./desktop-app-routing.js";
import { fullAccessFrame, parseFullAccessRequest, type FullAccessRequest } from "./desktop-full-access.js";
import { withServiceChange } from "./agent-app-admission.js";
import { cancelled, isCancelled, pause, stopIfCancelled } from "./cancelled.js";
import { desktopFolderPermissions } from "./folder-permissions.js";

export type DesktopRequest =
  | AppSignOutRequest
  | AgentRowRequest
  | { readonly op: "update-policy"; readonly auto?: boolean; readonly notify?: boolean }
  | { readonly op: "update-settings"; readonly auto?: boolean; readonly notify?: boolean }
  | { readonly op: "update-latest" }
  | { readonly op: "update-release"; readonly version: string }
  | { readonly op: "about"; readonly ownership?: boolean }
  | { [K in "command-line" | "status" | "status-watch" | "service" | "start"]: { readonly op: K } }["command-line" | "status" | "status-watch" | "service" | "start"]
  /** The end of the background service's own log, or of one space's agent host. */
  | { readonly op: "log"; readonly space?: string }
  | { readonly op: "install"; readonly acceptsPending?: true }
  | { readonly op: "stop"; readonly confirm?: boolean; readonly agents?: readonly string[] }
  /** `run`: the run of the service that the person was asked about, or "none" where none answered then. Stop takes whatever runs. */
  | { readonly op: "restart"; readonly confirm?: boolean; readonly agents?: readonly string[]; readonly run?: ServiceRun | "none" }
  | { readonly op: "remove-service"; readonly confirm?: boolean; readonly agents?: readonly string[]; readonly run?: ServiceRun | "none" }
  | { readonly op: "space-recover"; readonly space: string; readonly candidate: string; readonly holder: string }
  | { readonly op: "space-intent"; readonly space: string; readonly enabled: boolean }
  /** Let a listed space have the name of an entry added by hand. The digests and the id name what the person was shown. */
  | { readonly op: "space-replace"; readonly space: string; readonly owner: string; readonly id: string; readonly entry: string }
  | { readonly op: "name"; readonly name?: string }
  | { readonly op: "spaces"; readonly refresh?: boolean }
  | { readonly op: "login"; readonly idp: string }
  | { readonly op: "logout-review"; readonly idp: string; readonly localOnly?: boolean }
  | { readonly op: "logout-repair"; readonly idp: string; readonly targets: readonly FileAccessTarget[] }
  | { readonly op: "logout"; readonly idp: string; readonly stopAgents?: boolean; readonly fixPermissions?: boolean; readonly localOnly?: boolean; readonly reviewed?: ReviewedLogout; readonly deleteDamagedSession?: string }
  | { readonly op: "setup"; readonly space: string; readonly idp: string }
  | { readonly op: "connect-check" | "register" | "register-again" | "service-connect" | "service-status" | "manager-start"; readonly space: string }
  | { readonly op: "service-disconnect-review"; readonly space: string }
  | { readonly op: "service-disconnect"; readonly space: string; readonly reviewed?: ReviewedServiceDisconnect; readonly provider?: string }
  | { readonly op: "repair-plan"; readonly space?: string; readonly handover?: RepairHandover }
  | { readonly op: "repair-apply"; readonly digest: string; readonly consent: readonly RepairConsent[]; readonly space?: string; readonly handover?: RepairHandover }
  | { readonly op: "agent-app-sign-in-cancel"; readonly attempt: string }
  | FullAccessRequest
  | AgentAppRequest;

/** The app's report of an update handing the service over: the version and the deadline (epoch ms) its native code set. */
function parseHandover(value: unknown): { handover?: RepairHandover } {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid update hand-over");
  const h = value as Record<string, unknown>;
  if (Object.keys(h).some(key => !["until", "target"].includes(key)) || typeof h.until !== "number" || !Number.isSafeInteger(h.until) || h.until < 0 || typeof h.target !== "string" || !/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,40})?$/.test(h.target)) throw new Error("invalid update hand-over");
  return { handover: { target: h.target, until: h.until } };
}

/** No renderer-supplied command, path, credentials or arbitrary arguments cross this boundary. */
function parseAppSignOutRequest(o: Record<string, unknown>): AppSignOutRequest {
  const { name, check, stop } = o;
  if ((name !== "claude" && name !== "codex") || Object.keys(o).length !== 3) throw new Error("invalid application sign-out");
  if (check === true && stop === undefined) return { op: "agent-app-sign-out", name, check };
  if (check === undefined && signOutTargets(stop)) return { op: "agent-app-sign-out", name, stop };
  throw new Error("invalid sign-out confirmation");
}

export function parseDesktopRequest(value: unknown): DesktopRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("request must be an object");
  const o = value as Record<string, unknown>;
  if (o.op === "logout" && o.deleteDamagedSession !== undefined) {
    if (typeof o.idp !== "string" || o.idp.length > 2048 || !validSignInDeletion(o.deleteDamagedSession) || Object.keys(o).some(key => !["op", "idp", "deleteDamagedSession"].includes(key))) throw new Error("invalid damaged sign-in deletion request");
    return { op: "logout", idp: normalizeIdpUrl(o.idp), deleteDamagedSession: o.deleteDamagedSession };
  }
  if (o.op === "service-disconnect" || o.op === "service-disconnect-review") {
    if (!isDaemonSpaceName(o.space) || Object.keys(o).some(key => key !== "op" && key !== "space" && !(o.op === "service-disconnect" && (key === "reviewed" || key === "provider")))) throw new Error("invalid space removal request");
    if (o.op === "service-disconnect-review") return { op: o.op, space: o.space };
    if (o.reviewed !== undefined && !isReviewedServiceDisconnect(o.reviewed)) throw new Error("invalid space removal review");
    if (o.provider !== undefined && (typeof o.provider !== "string" || o.provider.length > 2048)) throw new Error("invalid disconnect provider");
    return { op: o.op, space: o.space, ...(o.reviewed !== undefined ? { reviewed: o.reviewed } : {}), ...(o.provider !== undefined ? { provider: normalizeIdpUrl(o.provider) } : {}) };
  }
  if (o.op === "logout-repair") {
    if (Object.keys(o).length !== 3 || typeof o.idp !== "string" || o.idp.length > 2048 || !isFileAccessTargets(o.targets)) throw new Error("invalid file access repair");
    return { op: o.op, idp: normalizeIdpUrl(o.idp), targets: o.targets };
  }
  if (o.op === "full-access") return parseFullAccessRequest(o);
  if (o.op === "space-replace") {
    const { space, owner, id, entry } = o, digest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
    if (Object.keys(o).length !== 5 || !isDaemonSpaceName(space) || !digest(owner) || !digest(entry) || typeof id !== "string" || !id || id.length > 256) throw new Error("invalid space replacement");
    return { op: o.op, space, owner, id, entry };
  }
  if (o.op === "about") {
    if (Object.keys(o).some(key => !["op", "ownership"].includes(key)) || (o.ownership !== undefined && typeof o.ownership !== "boolean")) throw new Error("invalid about request");
    return { op: "about", ...(o.ownership === true ? { ownership: true } : {}) };
  }
  if (o.op === "agent-stop" || o.op === "agent-terminal") {
    if (Object.keys(o).some(key => !["op", "space", "lifecycleUid"].includes(key)) || !isDaemonSpaceName(o.space) || !isAgentLifecycleUid(o.lifecycleUid)) throw new Error("invalid local agent selection");
    return { op: o.op, space: o.space, lifecycleUid: o.lifecycleUid };
  }
  if (o.op === "repair-plan") {
    if (Object.keys(o).some(key => !["op", "space", "handover"].includes(key)) || (o.space !== undefined && !isDaemonSpaceName(o.space))) throw new Error("invalid repair scope");
    return { op: "repair-plan", ...(o.space !== undefined ? { space: o.space } : {}), ...parseHandover(o.handover) };
  }
  if (o.op === "repair-apply") {
    if (Object.keys(o).some(key => !["op", "digest", "consent", "space", "handover"].includes(key)) || (o.space !== undefined && !isDaemonSpaceName(o.space)) || typeof o.digest !== "string" || !/^[0-9a-f]{64}$/.test(o.digest)
      || !Array.isArray(o.consent) || o.consent.length > REPAIR_CONSENTS.length || !o.consent.every(item => (REPAIR_CONSENTS as readonly unknown[]).includes(item))) throw new Error("invalid repair approval");
    return { op: "repair-apply", digest: o.digest, consent: [...new Set(o.consent as RepairConsent[])], ...(o.space !== undefined ? { space: o.space } : {}), ...parseHandover(o.handover) };
  }
  if (o.op === "agent-app-sign-out") return parseAppSignOutRequest(o);
  if (o.op === "agent-app-sign-in-cancel") {
    if (Object.keys(o).some(key => !["op", "attempt"].includes(key))) throw new Error("unknown operation or field");
    if (typeof o.attempt !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(o.attempt)) throw new Error("invalid sign-in attempt");
    return { op: o.op, attempt: o.attempt };
  }
  if (o.op === "agent-app-install" || o.op === "agent-app-update" || o.op === "agent-app-remove") {
    const fields = o.op === "agent-app-install" ? ["op", "name", "replace"] : ["op", "name"];
    if (Object.keys(o).some(key => !fields.includes(key))) throw new Error("unknown operation or field");
    if (typeof o.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.name)) throw new Error("invalid application name");
    if (o.replace !== undefined && (o.op !== "agent-app-install" || o.replace !== true || o.name !== "codex")) throw new Error("invalid Codex replacement consent");
    return o.op === "agent-app-install" ? { op: o.op, name: o.name, ...(o.replace === true ? { replace: true } : {}) }
      : { op: o.op, name: o.name };
  }
  if (o.op === "log") {
    if (Object.keys(o).some(key => !["op", "space"].includes(key)) || (o.space !== undefined && !isDaemonSpaceName(o.space))) throw new Error("invalid log request");
    return { op: "log", ...(o.space !== undefined ? { space: o.space as string } : {}) };
  }
  const simple = ["command-line", "status", "status-watch", "service", "update-latest", "start"].includes(String(o.op));
  const scoped = ["connect-check", "register", "register-again", "service-connect", "service-status", "manager-start"].includes(String(o.op));
  const confirmed = o.op === "stop" || o.op === "restart" || o.op === "remove-service";
  const fields = confirmed ? ["op", "confirm", "agents", ...(o.op === "stop" ? [] : ["run"])] : o.op === "install" ? ["op", "acceptsPending"] : o.op === "update-release" ? ["op", "version"] : o.op === "update-settings" || o.op === "update-policy" ? ["op", "auto", "notify"] : o.op === "name" ? ["op", "name"] : o.op === "space-recover" ? ["op", "space", "candidate", "holder"] : o.op === "space-intent" ? ["op", "space", "enabled"] : simple ? ["op"] : scoped ? ["op", "space"] : o.op === "setup" ? ["op", "space", "idp"] : o.op === "login" ? ["op", "idp"] : o.op === "logout-review" ? ["op", "idp", "localOnly"] : o.op === "logout" ? ["op", "idp", "stopAgents", "fixPermissions", "localOnly", "reviewed"] : o.op === "spaces" || o.op === "agent-apps" ? ["op", "refresh"] : o.op === "agent-app-sign-in" ? ["op", "name", "elsewhere"] : o.op === "agent-app-setup" ? ["op", "name", "space"] : [];
  if (!fields.length || Object.keys(o).some((key) => !fields.includes(key))) throw new Error("unknown operation or field");
  if (o.op === "update-release") {
    if (typeof o.version !== "string" || !/^\d+\.\d+\.\d+$/.test(o.version)) throw new Error("invalid release version");
    return { op: "update-release", version: o.version };
  }
  if (o.op === "update-settings" || o.op === "update-policy") {
    if ([o.auto, o.notify].some(value => value !== undefined && typeof value !== "boolean")) throw new Error("invalid update setting");
    if (o.op === "update-policy" && o.auto !== undefined && o.notify !== undefined) throw new Error("update one preference at a time");
    return { op: o.op, ...(o.auto !== undefined ? { auto: o.auto as boolean } : {}), ...(o.notify !== undefined ? { notify: o.notify as boolean } : {}) };
  }
  if (o.op === "space-recover") {
    if (!isDaemonSpaceName(o.space) || typeof o.candidate !== "string" || !/^[0-9a-f]{64}$/.test(o.candidate) || typeof o.holder !== "string" || o.holder.length > 2048) throw new Error("invalid custody recovery");
    return { op: "space-recover", space: o.space, candidate: o.candidate, holder: normalizeIdpUrl(o.holder) };
  }
  if (o.op === "space-intent") {
    if (!isDaemonSpaceName(o.space) || typeof o.enabled !== "boolean") throw new Error("invalid space intent");
    return { op: "space-intent", space: o.space, enabled: o.enabled };
  }
  if (o.op === "name") return { op: "name", ...(o.name !== undefined ? { name: computerName(o.name) } : {}) };
  if (o.op === "agent-apps") {
    if (o.refresh !== undefined && typeof o.refresh !== "boolean") throw new Error("invalid refresh");
    return { op: "agent-apps", ...(o.refresh ? { refresh: true } : {}) };
  }
  if (o.op === "agent-app-sign-in") {
    if (typeof o.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.name)) throw new Error("invalid application name");
    if (o.elsewhere !== undefined && o.elsewhere !== true) throw new Error("invalid sign-in mode");
    return { op: o.op, name: o.name, ...(o.elsewhere === true ? { elsewhere: true } : {}) };
  }
  if (o.op === "agent-app-setup") {
    if (typeof o.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.name)) throw new Error("invalid application name");
    const space = o.space === undefined ? undefined : isDaemonSpaceName(o.space) ? o.space : null;
    if (space === null) throw new Error("invalid space");
    return { op: o.op, name: o.name, ...(space !== undefined ? { space } : {}) };
  }
  if (o.op === "stop" || o.op === "restart" || o.op === "remove-service") {
    if (o.confirm === undefined && o.agents === undefined && o.run === undefined) return { op: o.op };
    if (o.confirm !== true || !Array.isArray(o.agents) || o.agents.some((id) => typeof id !== "string" || id.length === 0 || id.length > 512)) throw new Error("invalid service confirmation");
    if (o.run !== undefined && o.run !== "none" && !isServiceRun(o.run)) throw new Error("invalid service confirmation");
    return { op: o.op, confirm: true, agents: o.agents as string[], ...(o.run !== undefined ? { run: o.run } : {}) };
  }
  if (o.op === "install") {
    if (Object.hasOwn(o, "acceptsPending") && o.acceptsPending !== true) throw new Error("invalid install request");
    return o.acceptsPending === true ? { op: "install", acceptsPending: true } : { op: "install" };
  }
  if (simple) return { op: o.op as "command-line" | "status" | "status-watch" | "service" | "update-latest" | "start" };
  if (scoped) {
    if (!isDaemonSpaceName(o.space)) throw new Error("invalid space");
    return { op: o.op as "connect-check" | "register" | "register-again" | "service-connect" | "service-status" | "manager-start", space: o.space };
  }
  if (o.op === "spaces") {
    if (o.refresh !== undefined && typeof o.refresh !== "boolean") throw new Error("invalid refresh");
    return { op: "spaces", ...(o.refresh !== undefined ? { refresh: o.refresh } : {}) };
  }
  if (typeof o.idp !== "string" || o.idp.length > 2048) throw new Error("invalid provider");
  if (o.op === "setup") {
    if (!isDaemonSpaceName(o.space)) throw new Error("invalid space");
    return { op: "setup", space: o.space, idp: normalizeIdpUrl(o.idp) };
  }
  if (o.op === "logout-review") {
    if (o.localOnly !== undefined && typeof o.localOnly !== "boolean") throw new Error("invalid logout option");
    return { op: o.op, idp: normalizeIdpUrl(o.idp), ...(o.localOnly !== undefined ? { localOnly: o.localOnly } : {}) };
  }
  if (o.op === "logout") {
    if (o.fixPermissions === true) return { op: o.op, idp: normalizeIdpUrl(o.idp), fixPermissions: true };
    if ([o.stopAgents, o.fixPermissions, o.localOnly].some(value => value !== undefined && typeof value !== "boolean")) throw new Error("invalid logout option");
    let reviewed: ReviewedLogout | undefined;
    if (o.reviewed !== undefined) {
      if (o.stopAgents !== true || !isReviewedLogout(o.reviewed)) throw new Error("invalid logout review");
      reviewed = o.reviewed;
    }
    return {
      op: "logout",
      idp: normalizeIdpUrl(o.idp),
      ...(o.stopAgents !== undefined ? { stopAgents: o.stopAgents as boolean } : {}),
      ...(o.fixPermissions !== undefined ? { fixPermissions: o.fixPermissions as boolean } : {}),
      ...(o.localOnly !== undefined ? { localOnly: o.localOnly as boolean } : {}),
      ...(reviewed ? { reviewed } : {}),
    };
  }
  return { op: "login", idp: normalizeIdpUrl(o.idp) };
}

/** The one line the app may send after its request: stop it. The end of the input is not a stop. */
const CANCEL_LINE = JSON.stringify({ cancel: true });

/** Reads that line from chunks split anywhere. It keeps no more text than the line has: `other` is anything that isn't it. */
function stopLine(): (chunk: string) => "part" | "stop" | "other" {
  let line = "";
  return chunk => {
    line += chunk;
    const end = line.indexOf("\n");
    const said = (end < 0 ? line : line.slice(0, end)).replace(/\r$/, "");
    if (end < 0 && CANCEL_LINE.startsWith(said)) return "part";
    return end >= 0 && said === CANCEL_LINE ? "stop" : "other";
  };
}

/** Read the one request. `onCancel` keeps the input open after it and is called once if the app then asks to stop. The app keeps one bridge
 *  loaded for its next request and says so with an empty first line. Then only the end of the input ends the wait. */
export async function readDesktopRequest(input: Readable, onCancel?: () => void): Promise<DesktopRequest> {
  let bytes = Buffer.alloc(0), comesLater = false;
  const timer = setTimeout(() => input.destroy(new Error("request timed out")), 10_000);
  try {
    for await (const chunk of onCancel ? input.iterator({ destroyOnReturn: false }) : input) {
      bytes = Buffer.concat([bytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      if (!comesLater && bytes[0] === 10) { comesLater = true; clearTimeout(timer); bytes = bytes.subarray(1); }
      if (bytes.length > MAX_LINE_BYTES) throw new Error("request too large");
      const newline = bytes.indexOf(10);
      if (newline < 0) continue;
      const rest = bytes.subarray(newline + 1).toString();
      const after = stopLine();
      const read = onCancel ? after(rest) : "other";
      if (read === "other" && rest.trim()) throw new Error("only one request is accepted");
      const request = parseDesktopRequest(JSON.parse(bytes.subarray(0, newline).toString("utf8")));
      if (read === "stop") onCancel!(); else if (read === "part") watchForCancel(input, after, onCancel!);
      return request;
    }
    throw new Error("incomplete request");
  } finally { clearTimeout(timer); }
}

/** Go on reading the line after the request. Once that is something else, nothing more is read: the request runs to its end. */
function watchForCancel(input: Readable, after: ReturnType<typeof stopLine>, onCancel: () => void): void {
  const take = (chunk: Buffer | string) => {
    const read = after(chunk.toString());
    if (read === "part") return;
    input.off("data", take);
    if (read === "stop") onCancel();
  };
  input.on("error", () => {}).on("data", take);
}

interface DesktopBridgeOptions extends Pick<QueryOptions, "peerUid" | "peerPid"> {
  readonly version: string;
  /** Resolve only for a valid request that needs the daemon, inside the framed error boundary. */
  readonly resolveTarget: () => { readonly paths: QueryOptions["paths"]; readonly home?: string };
  /** The daemon that was named in the call, as it was written. */
  readonly daemonHome?: string;
  readonly input?: Readable;
  readonly output?: Writable;
  /** Test hook: how often a watch asks whether the service still answers, and how long it waits for that answer. */
  readonly watchCheck?: { readonly everyMs: number; readonly replyMs: number };
}

const WATCH_CHECK = { everyMs: 30_000, replyMs: 20_000 };

function serviceInstallation(target: ReturnType<DesktopBridgeOptions["resolveTarget"]>, statusRead: boolean): boolean | InvalidServiceReceipt {
  try {
    // Status only reports the local record. Service actions verify the native job themselves.
    if (statusRead) return readReceipt(target.paths) !== undefined;
    planUninstall(target.paths, target.home);
    return true;
  }
  catch (error) { return error instanceof InvalidServiceReceipt ? error : false; }
}

/**
 * Whether nativeDaemonPresence (install.ts), in its observe mode, finds no service. It takes no lock. Each of its two rounds asks
 * systemd or launchd first and then reads the service's locks, recorded intents, receipt and unit file, so a service that Cotal sets
 * up, or is setting up, before those reads is not missed; a unit only the service manager knows, learned after its last read, is not
 * seen. Linux and macOS only; any other answer, a throw included, shows nothing. On a status read with no receipt this asks systemd
 * up to three times: once for its unit directory (2 s bound), and once per round for the unit's LoadState (3 s bound each). On macOS
 * it asks launchd for the job once per round.
 */
function noServiceShown(target: ReturnType<DesktopBridgeOptions["resolveTarget"]>): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  try { return nativeDaemonPresence(target.paths, target.home, true) === "absent"; }
  catch { return false; }
}

/** True only when the person stopped the service. A disabled unit on its own is not enough. */
function intentionalStop(target: ReturnType<DesktopBridgeOptions["resolveTarget"]>): boolean {
  return personStopped(target.paths);
}

/** Read only a startup refusal line written during this install attempt, never an earlier launch's log. */
function attemptStartupRefusal(state: string, attemptStartedAt: number): { message: string; reason?: "SOCKET_IN_USE" } | undefined {
  let bytes: Buffer | undefined;
  try { bytes = readLocalRecordSource(nativeDaemonLog(state), nativeDaemonLogBytes, true); }
  catch { return undefined; }
  if (!bytes) return undefined;
  const lines = bytes.toString("utf8")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>")
    .split(/\r?\n/);
  let launchIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const match = /^daemon service launch (\S+)$/.exec(lines[i]!);
    if (!match) continue;
    const launchedAt = Date.parse(match[1]!);
    launchIndex = Number.isFinite(launchedAt) && launchedAt >= attemptStartedAt ? i : -1;
  }
  if (launchIndex < 0) return undefined;
  let refusal: { message: string; reason?: "SOCKET_IN_USE" } | undefined;
  for (let i = launchIndex + 1; i < lines.length; i++) {
    // One log holds lines written before and after an update, so a line is read with or without its time.
    const line = lines[i]!.replace(logTimePrefix, "");
    if (refusal && line === "daemon startup refusal code: SOCKET_IN_USE") refusal.reason = "SOCKET_IN_USE";
    if (!line.startsWith("daemon startup refused:")) continue;
    const reason = line.slice("daemon startup refused:".length).trim().slice(0, 500);
    if (reason) refusal = { message: reason };
  }
  return refusal;
}

/** The start of a tail of `limit` bytes. A credential or console link that the cut would split is left out in full. */
function tailStart(bytes: Buffer, limit: number): number {
  const from = Math.max(0, bytes.length - limit);
  for (const secret of bytes.toString("latin1").matchAll(/eyJ[A-Za-z0-9_.-]*|https?:\/\/[^\s]+\/#t=\S+/g)) {
    if (secret.index >= from) break;
    if (secret.index + secret[0].length > from) return secret.index + secret[0].length;
  }
  return from;
}

/** Read a bounded tail without requiring an active writer to stop appending. */
function logTail(file: string, limit = 8192): { text: string; truncated: boolean } {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { text: "", truncated: false };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || process.platform !== "win32" && (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0)) throw new Error("The log is not a private regular file.");
    const room = limit + 4096, start = Math.max(0, stat.size - room);
    const bytes = Buffer.alloc(Math.min(room, stat.size));
    let length = 0;
    while (length < bytes.length) { const count = readSync(fd, bytes, length, bytes.length - length, start + length); if (!count) break; length += count; }
    const read = bytes.subarray(0, length), from = tailStart(read, limit);
    const text = redactConsoleLinks(read.subarray(from).toString("utf8")
      .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      .replace(/eyJ[A-Za-z0-9_.-]*/g, "<redacted>"));
    return { text, truncated: start + from > 0 };
  } finally { closeSync(fd); }
}

/** The end of a text in at most `room` bytes, never beginning inside a character. */
function newestBytes(text: string, room: number): string {
  const bytes = Buffer.from(text);
  let from = Math.max(0, bytes.length - room);
  while (from > 0 && from < bytes.length && (bytes[from]! & 0xc0) === 0x80) from++;
  return from ? bytes.subarray(from).toString("utf8") : text;
}

const SERVICE_LOG_VIEW = 8192, PREVIOUS_LAUNCH = "Previous launch:\n", CURRENT_LAUNCH = "\n\nCurrent launch:\n";

/** The newest 8 KB of what the service wrote in its previous and its current launch together. Each launch has half of the room, and
 *  what one of them leaves goes to the other. */
function readServiceLogTail(state: string): { text: string; truncated: boolean } {
  const current = logTail(nativeDaemonLog(state));
  let previous = { text: "", truncated: false };
  if (process.platform !== "darwin") {
    try { previous = logTail(previousNativeDaemonLog(state)); }
    catch { previous.text = "This log couldn't be read."; }
  }
  const heads = previous.text ? PREVIOUS_LAUNCH + (current.text ? CURRENT_LAUNCH : "") : "", room = SERVICE_LOG_VIEW - heads.length;
  const before = newestBytes(previous.text, Math.max(Math.floor(room / 2), room - Buffer.byteLength(current.text)));
  const now = newestBytes(current.text, room - Buffer.byteLength(before));
  return {
    text: before ? PREVIOUS_LAUNCH + before + (now ? CURRENT_LAUNCH + now : "") : now,
    truncated: previous.truncated || current.truncated || before !== previous.text || now !== current.text,
  };
}

/** The end of what one space's agent host wrote, without credentials and console links. */
function readSpaceLogTail(space: string, home: string | undefined): { text: string; truncated: boolean } {
  return logTail(join(daemonManagerRoot(space, home ?? homeCotalDir()), "manager.log"), 24 * 1024);
}

/** The app reads one reply line up to 64 KB. A log grows on the way there, by what stands for a hidden credential and by the escapes
 *  of the line, so its newest part is kept to what fits. */
function fittingLog({ text, truncated }: { text: string; truncated: boolean }): { text: string; truncated: boolean } {
  const limit = 60 * 1024;
  let newest = text;
  for (let size; (size = Buffer.byteLength(JSON.stringify(newest))) > limit;) newest = newest.slice(Math.ceil(newest.length * (1 - limit / size)) || 1);
  return { text: newest, truncated: truncated || newest !== text };
}

/** An app-relative display observation. An interrupted Linux recovery must finish before it can answer. */
function observeDesktopOwnership({ paths, home }: ReturnType<DesktopBridgeOptions["resolveTarget"]>):
  { state: "not-recorded" | "same-installation" } | { state: "another-installation"; owner: ServiceOwner } {
  if (!lstatSync(unitReceiptFile(paths), { throwIfNoEntry: false }) &&
      !(process.platform === "linux" && lstatSync(startupRecoveryParkedReceiptFile(paths), { throwIfNoEntry: false }))) return { state: "not-recorded" };
  const identity = installedDaemonIdentity(paths, home, undefined, "observe");
  return identity.same ? { state: "same-installation" } : { state: "another-installation", owner: installationOwner(identity.installedEntry) };
}

/**
 * One request each way for the app. A plain `stop` changes nothing: it names the agents that will stop, or says that they could
 * not be read. With `confirm` it stops the service whatever runs by then. `start` turns automatic start back on and starts it.
 * Neither removes the installation.
 */
async function servicePower(req: Extract<DesktopRequest, { op: "stop" | "start" }>, paths: QueryOptions["paths"], home: string | undefined, opts: Pick<DesktopBridgeOptions, "peerUid" | "peerPid">) {
  if (req.op === "start") {
    const started = await startInstalled(paths, home, undefined, undefined, true, undefined, undefined, true);
    return { state: "start-requested", unit: started.unit };
  }
  if (req.confirm !== true) {
    const asked = await runningAgentNames(paths, opts, home);
    return asked ? confirmLines(asked.lines, asked.running, home) : { state: "needs-confirm", agents: [], lines: [], unread: true };
  }
  const { unit, autostart, unconfirmed } = await stopInstalled(paths, home);
  return { state: "stopped", unit, ...(autostart === "off" ? {} : { autostart }), ...(unconfirmed.length ? { unconfirmed } : {}) };
}

async function confirmLines(lines: readonly ServiceLine[], running: boolean, home: string | undefined) {
  return { state: "needs-confirm", agents: lines.map(line => line.label), lines: [...lines],
    ...(running ? { heldAgents: await heldAgentsForDisplay(home) } : {}) };
}

function stoppedServiceAccountDetail(home: string | undefined): { readonly idpUrl: string; readonly label?: string } | undefined {
  try {
    const resolved = home ?? homeCotalDir();
    const accounts = signedInMachineAccounts(resolved);
    if (accounts.length !== 1) return undefined;
    const idpUrl = accounts[0]!.idpUrl;
    const label = loadIdpSession(resolved, idpUrl)?.label;
    return { idpUrl, ...(label && label.trim() ? { label: label.trim() } : {}) };
  } catch { return undefined; }
}

function desktopLocalStateNoun(file: LogoutLocalStateFile): string {
  switch (file) {
    case "account-spaces": return "Cotal's list of your spaces on this computer";
    case "meshes": return "Cotal's saved space records on this computer";
    case "daemon": return "Cotal's background service folder on this computer";
    case "session": return "Cotal's saved sign-in on this computer";
  }
}

function stripDesktopSensitiveText(text: string): string {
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

export function sanitizeDesktopLogoutResult(raw: unknown, memberSpaces?: ReadonlySet<string>): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "logout" };
  const r = raw as Record<string, unknown>;
  if (r.damagedSession === "deleted" || r.damagedSession === "readable") return { kind: "logout", damagedSession: r.damagedSession, serverRevoked: false };
  const disconnectedSpaces = Array.isArray(r.disconnectedSpaces)
    ? r.disconnectedSpaces.filter((s): s is string => typeof s === "string")
    : undefined;
  const removedRegistrations = Array.isArray(r.removedRegistrations)
    ? r.removedRegistrations.filter((s): s is string => typeof s === "string")
    : undefined;
  if (r.localLogin === "absent") {
    return {
      kind: "logout",
      localLogin: "absent",
      serverRevoked: null,
      ...(disconnectedSpaces?.length ? { disconnectedSpaces } : {}),
    };
  }
  return {
    kind: "logout",
    ...(typeof r.serverRevoked === "boolean" || r.serverRevoked === null ? { serverRevoked: r.serverRevoked } : {}),
    ...(typeof r.localLoginCleared === "boolean" ? { localLoginCleared: r.localLoginCleared } : {}),
    removedRegistrations: removedRegistrations ?? [],
    ...(disconnectedSpaces?.length ? { disconnectedSpaces } : {}),
    ...(computerRecordNotice(r.computerRecord) ? { computerRecord: r.computerRecord } : {}),
    ...leftOpen(r, memberSpaces),
  };
}

/** The spaces and conversations that didn't confirm a sign-out, in the fields that the window knows. */
function leftOpen(r: Record<string, unknown>, memberSpaces?: ReadonlySet<string>): Record<string, unknown> {
  const unconfirmedSpaces = Array.isArray(r.unconfirmedSpaces) ? r.unconfirmedSpaces.filter((s): s is string => typeof s === "string") : [];
  const unconfirmed: unknown[] = Array.isArray(r.unconfirmedConversations) ? r.unconfirmedConversations : [];
  const allMemberSpaces = unconfirmed.length > 0 && memberSpaces
    && unconfirmed.every(item => item && typeof item === "object" && "space" in item && typeof item.space === "string" && memberSpaces.has(item.space));
  return {
    ...(unconfirmedSpaces.length ? { unconfirmedSpaces } : {}),
    ...(r.conversationCheck === "unavailable" ? { conversationCheck: "unavailable" } : {}),
    ...(unconfirmed.length ? { unconfirmedConversationCount: unconfirmed.length } : {}),
    ...(r.conversationCleanupRetried === true ? { conversationCleanupRetried: true } : {}),
    ...(allMemberSpaces ? { unconfirmedConversationsAllMemberSpaces: true } : {}),
  };
}

function logoutMemberSpaces(home: string, idp: string): ReadonlySet<string> {
  try {
    const normalized = normalizeIdpUrl(idp);
    const sub = loadIdpSession(home, normalized)?.sub;
    if (!sub) return new Set();
    const owner = createHash("sha256").update(`${new URL(normalized).origin}\0${sub}`).digest("hex");
    return new Set(readMeshRegistry().entries.filter(entry => entry.catalogOwner === owner && entry.catalogRole === "member"
      && entry.userAuth && normalizeIdpUrl(entry.userAuth.idp.url) === normalized).map(entry => entry.space));
  } catch { return new Set(); }
}

export function sanitizeDesktopLogoutError(
  err: LogoutErrorEnvelope | Extract<DaemonResponse, { readonly ok: false }>["error"],
  targetPlatform: NodeJS.Platform = process.platform,
  memberSpaces?: ReadonlySet<string>,
): Record<string, unknown> {
  const repair = isFileAccessTargets(err.repair?.targets) ? { targets: err.repair.targets.map(copyAccessTarget) } : undefined;
  if (err.code === "REVIEW_REQUIRED" && repair) return { code: err.code, outcome: "refused", message: "Review which files need access restored before making changes.", repair };
  if (err.code === "REVIEW_REQUIRED") return {
    code: err.code, outcome: "refused", message: err.review ? LOGOUT_REVIEW_CHANGED : LOGOUT_REVIEW_MISSING,
    ...(err.review?.kind === "logout-review" ? { review: desktopLogoutReviewResult(err.review) } : {}),
  };
  const detailRaw = "detail" in err && err.detail && typeof err.detail === "object" ? err.detail as Record<string, unknown> : undefined;
  if (detailRaw?.damagedSessionKept === true) return { code: err.code, outcome: "refused", message: SIGN_IN_FILE_KEPT, detail: { damagedSessionKept: true } };
  if (detailRaw?.file === "session" && detailRaw.signInFile && typeof detailRaw.signInFile === "object") {
    const issue = detailRaw.signInFile as Record<string, unknown>;
    if (issue.kind === "incompatible") return { code: err.code, outcome: "refused", message: INCOMPATIBLE_SIGN_IN, detail: { signInFile: { kind: "incompatible" } } };
    if (issue.kind === "damaged" && validSignInDeletion(issue.digest)) {
      const names = Array.isArray(issue.names) ? issue.names.filter((name): name is string => typeof name === "string" && /^[\p{L}\p{M}\p{N} .@_'’+-]{1,96}$/u.test(name)).slice(0, 20) : [];
      return { code: err.code, outcome: "refused", message: "Cotal can't sign you out, because your saved sign-in is damaged.", detail: { signInFile: { kind: "damaged", digest: issue.digest, names } } };
    }
  }
  if (detailRaw?.stateChanged === true && !("fix" in detailRaw) && !("fixFailed" in detailRaw) && !("localOnlyFailed" in detailRaw)) {
    const optFile = detailRaw.file;
    if (optFile !== undefined && optFile !== "account-spaces" && optFile !== "meshes" && optFile !== "daemon" && optFile !== "session") {
      return {
        code: "UNSUPPORTED",
        outcome: "refused",
        message: "Cotal received an unsupported local-state recovery response, so you're still signed in.",
      };
    }
    return {
      code: err.code,
      ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
      message: "The local files can now be read, so nothing was changed. Sign out again if you still want to sign out.",
      detail: { ...(optFile ? { file: optFile } : {}), stateChanged: true },
    };
  }
  const file = detailRaw?.file;
  if (file === "account-spaces" || file === "meshes" || file === "daemon" || file === "session") {
    const noun = desktopLocalStateNoun(file);
    if (detailRaw?.localOnlyFailed === true) {
      const disconnectedSpaces = Array.isArray(detailRaw.disconnectedSpaces)
        ? detailRaw.disconnectedSpaces.filter((s): s is string => typeof s === "string")
        : [];
      const message = stripDesktopSensitiveText(err.message) || "Cotal couldn't finish signing out on this computer.";
      return {
        code: err.code,
        ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
        message,
        detail: {
          file,
          localOnlyFailed: true,
          ...(disconnectedSpaces.length ? { disconnectedSpaces } : {}),
        } satisfies LogoutLocalStateDetail,
      };
    }
    if (detailRaw?.fixFailed === true) {
      return {
        code: err.code,
        ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
        message: detailRaw.permissionsChanged === true
          ? `Cotal changed permissions for ${noun}, but still couldn't confirm access. You're still signed in.`
          : `Cotal couldn't restore access to ${noun}, so you're still signed in.`,
        detail: { file, fixFailed: true } satisfies LogoutLocalStateDetail,
      };
    }
    const fix = detailRaw?.fix;
    if (fix !== "permissions" && fix !== "damaged") {
      return {
        code: "UNSUPPORTED",
        outcome: "refused",
        message: "Cotal received an unsupported local-state recovery response, so you're still signed in.",
      };
    }
    const message = fix === "permissions"
      ? `Cotal can't read ${noun}, so it couldn't sign out.`
      : file === "session"
      ? "Cotal's saved sign-in on this computer is damaged, so it can't sign you out of your account."
      : file === "daemon"
      ? "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces."
      : "Cotal's list of your spaces on this computer is damaged, so it can't disconnect them.";
    const canFix = fix === "permissions" ? canFixOwnedEntryModeOnPlatform(targetPlatform) : undefined;
    return {
      code: err.code,
      ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
      message,
      ...(fix === "permissions" && repair ? { repair } : {}),
      detail: {
        file,
        fix,
        ...(canFix === false ? { canFixPermissions: false } : {}),
      } satisfies LogoutLocalStateDetail,
    };
  }
  if (detailRaw && ("file" in detailRaw || "fix" in detailRaw)) {
    return {
      code: "UNSUPPORTED",
      outcome: "refused",
      message: "Cotal received an unsupported local-state recovery response, so you're still signed in.",
    };
  }
  if (typeof detailRaw?.failedSpace === "string") {
    const stillConnectedSpaces = Array.isArray(detailRaw.stillConnectedSpaces)
      ? detailRaw.stillConnectedSpaces.filter((s): s is string => typeof s === "string")
      : [];
    const stoppedAgents = Array.isArray(detailRaw.stoppedAgents)
      ? detailRaw.stoppedAgents.filter((a): a is { space: string; name: string; application: string } => Boolean(a && typeof a === "object" && typeof (a as { name?: unknown }).name === "string" && typeof (a as { application?: unknown }).application === "string"))
      : [];
    const rawReason = typeof detailRaw.rawReason === "string" ? stripDesktopSensitiveText(detailRaw.rawReason) : "";
    return {
      code: err.code,
      ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
      message: `Cotal couldn't disconnect ${detailRaw.failedSpace}, so it stopped signing out.`,
      detail: {
        failedSpace: detailRaw.failedSpace,
        stillConnectedSpaces,
        stoppedAgents,
        ...(rawReason ? { rawReason } : {}),
      },
    };
  }
  if (err.code === "AGENTS_RUNNING" && "agents" in err && Array.isArray(err.agents)) {
    return {
      code: err.code,
      ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
      message: "Agents are running on this computer, so sign-out stopped before changing anything.",
      agents: err.agents,
    };
  }
  const plainMessage = err.code === "LOGIN_IN_PROGRESS"
    ? "Another sign-in or sign-out is already in progress. Wait for it to finish, then try again."
    : err.code === "OPERATION_UNKNOWN"
    ? "Cotal couldn't confirm whether sign-out finished, so your sign-in was kept."
    : err.code === "OPERATION_PARTIAL"
    ? "Cotal signed out on this computer, though part of the cleanup could not be confirmed."
    : stripDesktopSensitiveText(err.message) || "Cotal couldn't finish signing out.";
  return {
    code: err.code,
    ...("outcome" in err && err.outcome ? { outcome: err.outcome } : {}),
    message: plainMessage,
    ...("changed" in err && err.changed ? { changed: err.changed } : {}),
    ...(err.code === "OPERATION_PARTIAL" && detailRaw ? { detail: leftOpen(detailRaw, memberSpaces) } : {}),
  };
}

async function desktopLogout(
  req: Extract<DesktopRequest, { op: "logout" }>,
  client: Pick<QueryOptions, "paths" | "peerUid" | "peerPid">,
  home: string | undefined,
  version: string,
  onConversationCleanup: () => void,
): Promise<unknown> {
  const missing = logoutConsentRefusal(req);
  if (missing) return { v: 1, event: "result", ok: false, error: sanitizeDesktopLogoutError(missing) };
  const memberSpaces = req.deleteDamagedSession === undefined && (home === undefined || home === homeCotalDir()) ? logoutMemberSpaces(homeCotalDir(), req.idp) : undefined;
  let status: Awaited<ReturnType<typeof queryDaemon>>;
  try {
    status = await queryDaemon(client);
  } catch (rawError) {
    const mapped = otherRuntimeRefusal(rawError, client.paths, home);
    if (mapped === rawError && rawError instanceof EndpointRefusal && rawError.code === "NOT_RUNNING") {
      if (req.deleteDamagedSession !== undefined) throw rawError;
      const outcome = await runStoppedDaemonLogout({
        paths: client.paths,
        home: home ?? homeCotalDir(),
        daemonHome: home,
        version,
        idp: req.idp,
        stopAgents: req.stopAgents,
        fixPermissions: req.fixPermissions,
        localOnly: req.localOnly,
        finishHere: true,
        reviewed: req.reviewed,
        onConversationCleanup,
      });
      return outcome.ok
        ? { v: 1, event: "result", ok: true, result: sanitizeDesktopLogoutResult(outcome.result, memberSpaces) }
        : { v: 1, event: "result", ok: false, error: sanitizeDesktopLogoutError(outcome.error, undefined, memberSpaces) };
    }
    throw mapped;
  }
  if (!status.ok) return { ...status, event: "result" };
  if (!desktopProtocolMatches(status.result, version)) {
    return { v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions. Update them together before making changes." } };
  }
  const damaged = req.deleteDamagedSession !== undefined;
  const progress = status.result.logoutCleanupProgress && !damaged ? onConversationCleanup : undefined;
  let reply = await exchangeDesktopRequest(client, damaged ? req : { ...req, finishHere: true }, progress);
  // A service from before `finishHere` refuses the field and has done nothing. It signs out as it always did.
  if (!damaged && !reply.ok && reply.error.code === "UNKNOWN_FIELD") reply = await exchangeDesktopRequest(client, req, progress);
  if (!reply.ok) {
    if (((req.reviewed || req.deleteDamagedSession !== undefined) && ["UNKNOWN_OP", "UNKNOWN_FIELD"].includes(reply.error.code)) || unsupportedDesktopRequest(reply.error.code)) return desktopUnsupported();
    return { v: 1, event: "result", ok: false, error: sanitizeDesktopLogoutError(reply.error, undefined, memberSpaces) };
  }
  return "result" in reply
    ? { v: 1, event: "result", ok: true, result: sanitizeDesktopLogoutResult(reply.result, memberSpaces) }
    : { ...reply, event: "result" };
}

function desktopLogoutReviewResult({ idp, mode, account, spaces }: LogoutReview): LogoutReview {
  return {
    kind: "logout-review", idp, mode,
    account: account.kind === "signed-in" ? { kind: account.kind, owner: account.owner } : { kind: account.kind },
    spaces: spaces.map(({ space, agents }) => ({ space, agents: agents?.map(({ id, name, application }) => ({ id, name, application })) ?? null })),
  };
}

function copyAccessTarget({ path, kind, from, to }: FileAccessTarget): FileAccessTarget {
  return { path, kind, from, to };
}

async function desktopLogoutRepair(req: Extract<DesktopRequest, { op: "logout-repair" }>, client: Pick<QueryOptions, "paths" | "peerUid" | "peerPid">, home: string | undefined) {
  const base = { v: 1, event: "result" } as const;
  let reply: Awaited<ReturnType<typeof logoutRepairViaDaemon>>;
  try { reply = await logoutRepairViaDaemon({ ...client, ...req }); }
  catch (error) {
    const mapped = otherRuntimeRefusal(error, client.paths, home);
    if (mapped !== error || !(error instanceof EndpointRefusal) || error.code !== "NOT_RUNNING") throw mapped;
    const stopped = await repairStoppedLogoutAccess({ ...req, paths: client.paths, home: home ?? homeCotalDir(), daemonHome: home });
    reply = stopped.ok ? stopped : { ok: false, ...stopped.error };
  }
  if (!reply.ok) return { ...base, ok: false, error: sanitizeDesktopLogoutError(reply as LogoutErrorEnvelope) };
  const targets = reply.result.targets.map(row => ({ ...copyAccessTarget(row), outcome: row.outcome }));
  if (!isFileAccessTargets(targets.map(copyAccessTarget)) || targets.some(row => !["changed", "changed-not-confirmed", "not-changed"].includes(row.outcome))) throw new Error("invalid file access result");
  return { ...base, ok: true, result: { kind: "logout-repair", targets } satisfies FileAccessResult };
}

async function desktopLogoutReview(req: Extract<DesktopRequest, { op: "logout-review" }>, client: Pick<QueryOptions, "paths" | "peerUid" | "peerPid">, home: string | undefined, version: string) {
  const base = { v: 1, event: "result" } as const;
  try {
    const reply = await logoutReviewViaDaemon({ ...client, ...req });
    if (reply.ok) return { ...base, ok: true, result: desktopLogoutReviewResult(reply.result) };
    if (["UNKNOWN_OP", "UNKNOWN_FIELD"].includes(reply.code)) return desktopUnsupported();
    return { ...base, ok: false, error: sanitizeDesktopLogoutError(reply as LogoutErrorEnvelope) };
  } catch (rawError) {
    const mapped = otherRuntimeRefusal(rawError, client.paths, home);
    if (mapped !== rawError || !(rawError instanceof EndpointRefusal) || rawError.code !== "NOT_RUNNING") throw mapped;
    const reply = await readStoppedDaemonLogoutReview({ ...req, paths: client.paths, home: home ?? homeCotalDir(), daemonHome: home, version });
    return reply.ok ? { ...base, ok: true, result: desktopLogoutReviewResult(reply.result) }
      : { ...base, ok: false, error: sanitizeDesktopLogoutError(reply.error) };
  }
}

function desktopProtocolMatches(status: import("./protocol.js").DaemonStatus, version: string): boolean {
  return process.platform === "linux" || status.version === version;
}

function desktopUnsupported() {
  return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", message: "The running background service does not support this action." } };
}

const unsupportedDesktopRequest = (code?: string): boolean => process.platform === "linux" && code !== undefined && ["UNKNOWN_OP", "UNKNOWN_FIELD", "BAD_FIELD", "BAD_VERSION"].includes(code);

function desktopReply(reply: DaemonResponse, version: string, home: string) {
  if (reply.ok && "result" in reply && "version" in reply.result && "protocol" in reply.result) return { ...reply, event: "result", result: desktopStatus(reply.result as import("./protocol.js").DaemonStatus, version, home) };
  return !reply.ok && unsupportedDesktopRequest(reply.error.code) ? desktopUnsupported() : { ...reply, event: "result" };
}

function desktopDisconnectReply({ op, space }: { op: "service-disconnect" | "service-disconnect-review"; space: string }, reply: DaemonResponse, version: string, home: string) {
  if (reply.ok && op === "service-disconnect-review") {
    const result = readServiceDisconnectReview("result" in reply ? reply.result : undefined, space);
    return result ? { v: 1, event: "result", ok: true, result }
      : { v: 1, event: "result", ok: false, error: { code: "BAD_REPLY", outcome: "refused", message: DISCONNECT_REVIEW_UNREADABLE } };
  }
  if (!reply.ok && reply.error.code === "REVIEW_REQUIRED") {
    // Without a complete list the window reads it again before it asks.
    const { code, message } = reply.error, review = readServiceDisconnectReview(reply.error.review, space);
    return { v: 1, event: "result", ok: false, error: { code, message, outcome: "refused", ...(review ? { review } : {}) } };
  }
  if (!reply.ok && ["UNKNOWN_OP", "UNKNOWN_FIELD"].includes(reply.error.code))
    return { v: 1, event: "result", ok: false, error: { code: "UNKNOWN_OP", outcome: "refused", message: DISCONNECT_REVIEW_OLD_SERVICE } };
  return desktopReply(reply, version, home);
}

function desktopStatus(status: import("./protocol.js").DaemonStatus, version: string, home: string) {
  const { generation: _rawGeneration, ...rest } = status;
  const file = readSignInFileStatus(home);
  return { ...rest, ...desktopActivation(status, version), ...(file === null ? { signInFileReadable: true } : file ? { signInFile: file } : {}) };
}

const AGENTS_WAIT_PREFIX = /^(?:waiting for \d+ seat\(s\) on |The new Cotal version is waiting for the running agents to finish\.|The background service will switch to the new version after the running agents finish\.)/;
const VALID_DAEMON_STATES = new Set<DaemonGenerationState>(["preparing", "switching", "retry-pending", "attempt-failed", "worker-restarting"]);
type DesktopGenerationState = DaemonGenerationState | "not-confirmed";

const ATTEMPT_FAILED_WAITING = "activation failed: Cotal could not switch to the new version.";

function bridgeGenerationWaiting(state: DesktopGenerationState | undefined, pending: boolean): string {
  if (pending) return "The background service will switch to the new version after the running agents finish.";
  switch (state) {
    case "preparing": return "The background service is preparing the installed version.";
    case "switching": return "The background service is switching to the installed version.";
    case "retry-pending": return "The background service will retry activating the installed version.";
    case "attempt-failed": return ATTEMPT_FAILED_WAITING;
    case "worker-restarting": return "The background service worker is restarting.";
    case "not-confirmed": return "The background service version is not confirmed.";
    default: return "The background service is checking the installed version.";
  }
}

function desktopActivation(status: import("./protocol.js").DaemonStatus, version: string) {
  const generation = status.generation;
  const linux = process.platform === "linux";
  const mismatch = status.version !== version;
  const compatible = linux && mismatch && status.state === "ready" && typeof status.pid === "number" && typeof status.startedAt === "string";
  const pending = generation?.installed === version && (generation.agentsWaiting === true || AGENTS_WAIT_PREFIX.test(generation.waiting));
  const hostState = generation?.state && VALID_DAEMON_STATES.has(generation.state) ? generation.state : undefined;
  const state: DesktopGenerationState | undefined = hostState ?? (linux && mismatch ? "not-confirmed" : undefined);
  const projectedGeneration = generation
    ? {
        installed: generation.installed,
        running: generation.running,
        ...(state ? { state } : {}),
        waiting: bridgeGenerationWaiting(state, pending),
      }
    : linux && state === "not-confirmed"
      ? {
          installed: version,
          running: status.version,
          state,
          waiting: bridgeGenerationWaiting(state, false),
        }
      : undefined;
  return {
    ...(compatible ? { compatibleServiceVersion: true } : {}),
    ...(projectedGeneration ? { generation: projectedGeneration } : {}),
    ...(pending ? { serviceActivationPending: true } : {}),
  };
}

/** Only fixed text belongs in a window. Native diagnostics can contain commands, paths and task IDs. */
function servicePowerRefusal(op: "stop" | "start", code: string, error: unknown) {
  if (!(error instanceof CommandFailure)) return { code };
  const native = error.native ? { code: error.native.code } : undefined;
  const safeText = op === "stop" && native?.code === "STOP_END_UNCONFIRMED" ? "the background service is still running. Cotal asked it to stop and then could not end its process"
    : op === "start" && code === "CONFLICT" && (
      error.message === "the owned task is disabled; startup did not enable it" ||
      error.message === "the disabled owned task still has native instances; startup was refused" ||
      error.message === "the native daemon source names another installation; startup refused"
    ) ? error.message : undefined;
  const message = safeText && safeText[0]!.toUpperCase() + safeText.slice(1) + (safeText.endsWith(".") ? "" : ".");
  return { code, ...(native ? { native } : {}), ...(message ? { message } : {}) };
}

/** The named release's downloadable files, read from the public release record with a bounded time and size. */
async function readReleaseAssets(version: string): Promise<{ name: string; url: string }[]> {
  const response = await fetch(`https://api.github.com/repos/Cotal-AI/Cotal/releases/tags/v${version}`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "Cotal-desktop" }, signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!response.ok) throw new Error("The release could not be read.");
  const length = Number(response.headers.get("content-length"));
  if (length > 256 * 1024) throw new Error("The release response is too large.");
  let body = "";
  if (!response.body) throw new Error("The release response is empty.");
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  try { for (;;) { const { done, value } = await reader.read(); if (done) break; body += decoder.decode(value, { stream: true }); if (body.length > 256 * 1024) throw new Error("The release response is too large."); } }
  finally { await reader.cancel(); }
  const release = JSON.parse(body);
  if (release.tag_name !== `v${version}` || !Array.isArray(release.assets)) throw new Error("The release response is unsupported.");
  const assets = release.assets.filter((asset: { name?: unknown; browser_download_url?: unknown }) => typeof asset.name === "string" && typeof asset.browser_download_url === "string").map((asset: { name: string; browser_download_url: string }) => ({ name: asset.name, url: asset.browser_download_url }));
  return assets;
}

async function watchDesktopStatus(client: Pick<QueryOptions, "paths" | "peerUid" | "peerPid">, version: string, emit: (frame: unknown) => void, home: string, check = WATCH_CHECK): Promise<void> {
  const sock = await openVerified({ ...client, timeoutMs: 5000 });
  type WatchOutcome =
    | { readonly kind: "closed" }
    | { readonly kind: "unknown-op" }
    | { readonly kind: "refused"; readonly frame: Extract<DaemonResponse, { readonly ok: false }> }
    | { readonly kind: "version-mismatch"; readonly status: import("./protocol.js").DaemonStatus };
  let outcome: WatchOutcome;
  try {
    const id = randomUUID().replaceAll("-", "");
    outcome = await new Promise<WatchOutcome>((resolve, reject) => {
      let buf = "";
      let seenFirst = false;
      let settled = false;
      const finish = (err?: Error, value?: WatchOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(initialTimer);
        clearTimeout(checkTimer);
        sock.removeAllListeners("data");
        sock.removeAllListeners("end");
        sock.removeAllListeners("close");
        sock.removeAllListeners("error");
        if (err) reject(err);
        else resolve(value!);
      };
      const initialTimer = setTimeout(() => finish(new Error("timed out waiting for the daemon's reply")), 20_000);
      // A service that hangs keeps this connection open and says nothing, so it is asked now and then.
      let checkTimer: ReturnType<typeof setTimeout> | undefined;
      const checkLater = () => { checkTimer = setTimeout(() => void daemonAnswers(client, check.replyMs).then(() => { if (!settled) checkLater(); }, finish), check.everyMs); };
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) {
            if (Buffer.byteLength(buf, "utf8") > MAX_LINE_BYTES) finish(new Error("daemon reply exceeds the line limit"));
            return;
          }
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (Buffer.byteLength(line, "utf8") + 1 > MAX_LINE_BYTES) {
            finish(new Error("daemon reply exceeds the line limit"));
            return;
          }
          let frame: DaemonResponse;
          try { frame = JSON.parse(line) as DaemonResponse; }
          catch (err) { finish(err as Error); return; }
          if (frame.v !== DAEMON_PROTOCOL_VERSION || frame.id !== id) {
            finish(new Error("mismatched daemon reply"));
            return;
          }
          if (!seenFirst) {
            seenFirst = true;
            clearTimeout(initialTimer);
            checkLater();
            if (!frame.ok) {
              if (frame.error.code === "UNKNOWN_OP" || unsupportedDesktopRequest(frame.error.code)) finish(undefined, { kind: "unknown-op" });
              else finish(undefined, { kind: "refused", frame });
              return;
            }
          }
          if (!frame.ok || !("event" in frame) || frame.event !== "status") {
            finish(new Error("mismatched daemon status-watch event"));
            return;
          }
          if (!desktopProtocolMatches(frame.result, version)) {
            finish(undefined, { kind: "version-mismatch", status: frame.result });
            return;
          }
          emit({ v: 1, event: "status", ok: true, watchMode: "push", result: desktopStatus(frame.result, version, home) });
        }
      });
      sock.once("end", () => finish(seenFirst ? undefined : new Error("daemon closed the connection without a reply"), { kind: "closed" }));
      sock.once("close", () => finish(seenFirst ? undefined : new Error("daemon closed the connection without a reply"), { kind: "closed" }));
      sock.once("error", (err) => finish(err));
      sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "status-watch" }));
    });
  } finally {
    sock.destroy();
  }
  if (outcome.kind === "unknown-op") {
    if (process.platform === "linux") { emit(desktopUnsupported()); return; }
    let currentStatus: Awaited<ReturnType<typeof queryDaemon>> | undefined;
    try { currentStatus = await queryDaemon(client); } catch {}
    const daemonVersion = currentStatus?.ok ? currentStatus.result.version : undefined;
    emit({
      v: 1,
      event: "result",
      ok: false,
      error: {
        code: "VERSION_MISMATCH",
        message: "The running daemon and this app have different versions. Update them together before making changes.",
        native: {
          code: "UNKNOWN_OP",
          detail: {
            watchMode: "refused-unknown-op",
            appVersion: version,
            ...(daemonVersion !== undefined ? { daemonVersion } : {}),
          },
        },
      },
      ...(currentStatus?.ok ? { result: { status: desktopStatus(currentStatus.result, version, home) } } : {}),
    });
    return;
  }
  if (outcome.kind === "refused") {
    emit({ ...outcome.frame, event: "result" });
    return;
  }
  if (outcome.kind === "version-mismatch") {
    emit({
      v: 1,
      event: "result",
      ok: false,
      error: {
        code: "VERSION_MISMATCH",
        message: "The running daemon and this app have different versions. Update them together before making changes.",
        native: {
          code: "VERSION_MISMATCH",
          detail: {
            watchMode: "version-mismatch",
            appVersion: version,
            daemonVersion: outcome.status.version,
          },
        },
      },
      result: { status: desktopStatus(outcome.status, version, home) },
    });
    return;
  }
  emit({ v: 1, event: "result", ok: true, result: { closed: true, watchMode: "push" } });
  return;
}

function desktopCommandLine(opts: DesktopBridgeOptions) {
  if (process.platform !== "linux") return adoptNativeInstallerCommands(homedir(), () => opts.resolveTarget().paths);
  const app = linuxAppCommand();
  return app ? adoptInstallerCommands(homedir(), app, observeService(opts.resolveTarget().paths), process.env.PATH ?? "") : { state: "app" };
}

/** Run one app operation through the stock local client. Closing the UI never stops the service. `true`: the person stopped it. */
export async function runDesktopBridge(opts: DesktopBridgeOptions): Promise<boolean> {
  lookBeforeHardening();
  const output = opts.output ?? process.stdout;
  const emit = (frame: unknown) => output.write(`${JSON.stringify(frame)}\n`);
  const input = opts.input ?? process.stdin;
  const stop = new AbortController();
  let req: DesktopRequest;
  try { req = await readDesktopRequest(input, () => stop.abort()); }
  catch {
    input.destroy();
    emit({ v: 1, event: "result", ok: false, error: { code: "BAD_REQUEST", message: "The app request was incomplete, oversized or unsupported." } });
    return false;
  }
  try { await answerDesktopRequest(req, opts, emit, stop.signal); }
  finally { input.destroy(); }
  return stop.signal.aborted;
}

async function desktopRepair(req: Extract<DesktopRequest, { op: "repair-plan" | "repair-apply" }>, opts: DesktopBridgeOptions,
  { paths, home }: ReturnType<DesktopBridgeOptions["resolveTarget"]>, emit: (frame: unknown) => void, signal: AbortSignal) {
  const repair = { paths, daemonHome: home, version: opts.version, peerUid: opts.peerUid, peerPid: opts.peerPid, onlyHostedRegistrations: true, repairSpace: req.space, handover: req.handover, report: (line: string) => emit({ v: 1, event: "repair-progress", line }) };
  if (req.op === "repair-plan") {
    // A lock or a review that can't be opened costs only this question. The rest of the plan still comes.
    const folder = opts.daemonHome === undefined ? await desktopFolderPermissions(req, signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return undefined;
    }) : undefined;
    if (!folder || !("alone" in folder)) return planRepair(repair);
    const found = "digest" in folder ? { ...folder.steps[0], digest: folder.digest } : folder.steps[0];
    if (folder.alone) return { digest: folder.alone, steps: [found] };
    const plan = await planRepair(repair);
    // The review of Cotal's own folder replaces the plan's word on it, and a folder that is named replaces the word that there is one.
    const steps = found.step === "cotal-home" ? plan.steps.filter(step => step.found !== FOLDER_REFUSED)
      : process.platform === "win32" ? plan.steps.filter(step => step.step !== "cotal-home") : plan.steps;
    return { ...plan, steps: [...steps, found] };
  }
  const folder = opts.daemonHome === undefined ? await desktopFolderPermissions(req, signal) : undefined;
  if (!folder || !("repaired" in folder)) return applyRepair({ ...repair, digest: req.digest, consent: req.consent });
  if (!folder.repaired) return folder;
  const current = await planRepair(repair).catch(() => undefined);
  const remaining = current?.steps.filter(step => step.outcome !== "ok");
  return { ...folder, repaired: remaining?.length === 0, ...(remaining ? { remaining } : {}) };
}

async function answerDesktopRequest(req: DesktopRequest, opts: DesktopBridgeOptions, emit: (frame: unknown) => void, signal: AbortSignal): Promise<void> {
  let target: ReturnType<DesktopBridgeOptions["resolveTarget"]> | undefined;
  let startedAt: number | undefined;
  let omittedRelativePathEntries: readonly string[] = [];
  let pathNote: string | undefined;
  try {
    stopIfCancelled(signal);
    if (req.op === "agent-app-sign-out" || req.op === "space-replace") {
      const message = inAgentSession() ? "Cotal cannot do this from an agent's session. Nothing was changed."
        : process.env.COTAL_DESKTOP_MAIN_WINDOW !== "1" ? `Use ${req.op === "space-replace" ? "Home" : "Agent apps"} in Cotal's main window. Nothing was changed.` : undefined;
      if (message) {
        emit({ v: 1, event: "result", ok: false, error: { code: "USAGE_INVALID", message } });
        return;
      }
    }
    if (req.op === "update-policy") {
      emit(updatePolicyFrame(req));
      return;
    }
    if (req.op === "full-access") {
      emit(opts.daemonHome === undefined ? fullAccessFrame(req)
        : { v: 1, event: "result", ok: false, error: { code: "USAGE_INVALID", message: "This choice is kept in the Cotal folder and not by one background service, so it takes no --daemon-home." } });
      return;
    }
    if (req.op === "about") {
      const result = req.ownership ? { ownership: observeDesktopOwnership(opts.resolveTarget()) }
        : { version: opts.version, machine: defaultComputerName(), platform: platform(), arch: arch(), release: release(), memoryBytes: totalmem() };
      emit({ v: 1, event: "result", ok: true, result });
      return;
    }
    if (req.op === "command-line") { emit({ v: 1, event: "result", ok: true, result: await desktopCommandLine(opts) }); return; }
    // These reads work with the service stopped or absent.
    if (req.op === "update-latest") { emit({ v: 1, event: "result", ok: true, result: await readLatestRelease() }); return; }
    if (req.op === "update-release") { emit({ v: 1, event: "result", ok: true, result: { assets: await readReleaseAssets(req.version) } }); return; }
    if (req.op === "status" || req.op === "status-watch" || req.op === "install" || req.op === "setup") assertDesktopSetupComplete();
    target = opts.resolveTarget();
    const { paths, home } = target;
    const accountHome = home ?? homeCotalDir();
    if (req.op === "space-replace") {
      const { takeName } = await import("./taken-name.js"), { space, owner, id, entry } = req;
      emit({ v: 1, event: "result", ok: true, result: await takeName(accountHome, { space, owner, id, entry }) });
      return;
    }
    if (req.op === "log") { emit({ v: 1, event: "result", ok: true, result: fittingLog(req.space === undefined ? readServiceLogTail(paths.state) : readSpaceLogTail(req.space, home)) }); return; }
    if (req.op === "agent-app-sign-in-cancel") {
      emit({ v: 1, event: "result", ok: true, result: await cancelServiceChange({ paths, home, version: opts.version, peerUid: opts.peerUid, peerPid: opts.peerPid }, req.attempt) });
      return;
    }
    if (req.op === "agent-apps" || req.op === "agent-app-install" || req.op === "agent-app-update" || req.op === "agent-app-remove" || req.op === "agent-app-sign-in" || req.op === "agent-app-setup" || req.op === "agent-app-sign-out") {
      const result = await desktopAppRequest({ paths, home, version: opts.version, peerUid: opts.peerUid, peerPid: opts.peerPid }, req,
        (line, attempt, approval) => emit({ v: 1, event: "agent-app-progress", ...(req.op === "agent-apps" ? {} : { name: req.name }), line,
          ...(attempt ? { attempt } : {}), ...(approval ? { approval } : {}) }), signal);
      emit({ v: 1, event: "result", ok: true, result });
      return;
    }
    if (req.op === "service" || req.op === "restart" || req.op === "remove-service") { emit({ v: 1, event: "result", ok: true, result: await manageDesktopService(req, paths, home, opts) }); return; }
    if (req.op === "stop" || req.op === "start") { emit({ v: 1, event: "result", ok: true, result: await servicePower(req, paths, home, opts) }); return; }
    if (req.op === "repair-plan" || req.op === "repair-apply") {
      emit({ v: 1, event: "result", ok: true, result: await desktopRepair(req, opts, target, emit, signal) });
      return;
    }
    const client = { paths, peerUid: opts.peerUid, peerPid: opts.peerPid };
    if (req.op === "install" || req.op === "setup") {
      const discovered = await discoverDesktopApplicationPath();
      process.env.PATH = discovered.path;
      omittedRelativePathEntries = discovered.omittedRelativeEntries;
      pathNote = discovered.pathNote;
      if (pathNote) emit({ v: 1, event: "setup-progress", line: `service: ${pathNote}`, progress: { step: "install", outcome: "running", detail: pathNote } });
      if (omittedRelativePathEntries.length) {
        const detail = `left out relative PATH entries: ${omittedRelativePathEntries.join(", ")}`;
        emit({ v: 1, event: "setup-progress", line: `service: ${detail}`, progress: { step: "install", outcome: "running", detail } });
      }
    }
    const omittedResult = omittedRelativePathEntries.length ? { omittedRelativePathEntries } : {};
    if (req.op === "setup") {
      startedAt = Date.now();
      const result = await runSetup({ ...client, daemonHome: home, space: req.space, idp: req.idp, version: opts.version, waitSeconds: 0, signal, ...omittedResult,
        report: (line, progress) => emit({ v: 1, event: "setup-progress", line, progress }),
        onPrompt: (prompt) => emit({ v: 1, event: "login-prompt", prompt }),
      });
      emit({ v: 1, event: "result", ok: true, result: { ...result, ...omittedResult } });
      return;
    }
    if (req.op === "install") { const acceptsPending = req.acceptsPending === true; return await withServiceChange(paths, async () => {
      await resumeInterruptedServiceChange(paths, home);
      let existing = false;
      try { planUninstall(paths, home); existing = true; }
      catch (e) { if (!(e instanceof CommandFailure) || e.code !== "TARGET_NOT_FOUND") throw e; }
      let answering: Awaited<ReturnType<typeof queryDaemon>> | undefined;
      try { answering = await queryDaemon(client); }
      catch (e) { if (!(e instanceof EndpointRefusal) || e.code !== "NOT_RUNNING") throw e; }
      // A service that lost its record answers here too. The install below takes it over.
      if (answering !== undefined && (existing || !answersAsLeftover(paths, home, answering.ok ? answering.result.pid : undefined))) {
        if (!existing) throw new CommandFailure("refused", "CONFLICT", "an unowned daemon is already running; no service was installed");
        if (!answering.ok || (answering.result.version !== opts.version && !acceptsPending)) throw new CommandFailure("refused", "CONFLICT", "the installed daemon does not match this app; no service was started");
        if (answering.result.version === opts.version) {
          emit({ v: 1, event: "result", ok: true, result: { installed: true, status: desktopStatus(answering.result, opts.version, accountHome), ...omittedResult } });
          return;
        }
        stopIfCancelled(signal);
        const picked = await pickUpOlderService({ ...client, daemonHome: home, version: opts.version, report: () => {} });
        const read = await queryDaemon(client).catch(() => undefined);
        const status = read?.ok ? read.result : answering.result;
        const serviceRefresh = picked.state === "pending" ? { state: picked.state, reason: picked.reason } : picked;
        emit({ v: 1, event: "result", ok: true, result: { installed: true, status: desktopStatus(status, opts.version, accountHome), serviceRefresh, ...(picked.state === "pending" && picked.owner ? { serviceOwner: picked.owner } : {}), ...omittedResult } });
        return;
      }
      stopIfCancelled(signal);
      startedAt = Date.now();
      let started;
      if (existing) started = await startInstalled(paths, home, opts.version, detail => emit({ v: 1, event: "setup-progress", line: `service: ${detail}`, progress: { step: "install", outcome: "running", detail } }), true);
      else await applyInstall(paths, home, omittedRelativePathEntries);
      const expectedVersion = started?.recoveredVersion ?? opts.version;
      const deadline = Date.now() + 15_000;
      for (;;) {
        try {
          const status = await queryDaemon(client);
          if (!status.ok) throw new Error("daemon refused status");
          if (status.result.version !== expectedVersion) throw new Error("daemon version mismatch");
          emit({ v: 1, event: "result", ok: true, result: { installed: true, status: desktopStatus(status.result, opts.version, accountHome), ...omittedResult } });
          return;
        } catch (e) {
          if (!(e instanceof EndpointRefusal) || !["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(e.code)) throw e;
          if (Date.now() >= deadline) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the installed daemon did not answer within 15 seconds of being started", { native: { code: "NOT_ANSWERING", detail: { waitSeconds: 15 } } });
        }
        await pause(250, signal);
      }
    }, { signal }); }
    if (req.op === "status-watch") { await watchDesktopStatus(client, opts.version, emit, accountHome, opts.watchCheck); return; }
    if (req.op === "logout") { emit(await desktopLogout(req, client, home, opts.version, () => emit({ v: 1, event: "logout-cleanup" }))); return; }
    if (req.op === "logout-review") { emit(await desktopLogoutReview(req, client, home, opts.version)); return; }
    if (req.op === "logout-repair") { emit(await desktopLogoutRepair(req, client, home)); return; }
    const status = await queryDaemon(client);
    if (!status.ok) { emit({ ...status, event: "result" }); return; }
    if (req.op === "status") { emit({ ...status, event: "result", result: desktopStatus(status.result, opts.version, accountHome) }); return; }
    if (req.op === "spaces" && !req.refresh && status.result.protocol === DAEMON_PROTOCOL_VERSION) {
      emit(desktopReply(await exchangeDesktopRequest(client, req), opts.version, accountHome)); return;
    }
    if (!desktopProtocolMatches(status.result, opts.version)) {
      emit({ v: 1, event: "result", ok: false, error: { code: "VERSION_MISMATCH", message: "The running daemon and this app have different versions. Update them together before making changes." } });
      return;
    }
    if (req.op === "update-settings") {
      emit({ v: 1, event: "result", ok: true, result: desktopStatus(await updateViaDaemon(client, req), opts.version, accountHome) }); return;
    }
    if (req.op === "login") {
      const error = signInFileRefusal(home ?? homeCotalDir());
      if (error) { emit({ v: 1, event: "result", ok: false, error }); return; }
      const result = await loginViaDaemon({ ...client, idp: req.idp, signal, onPrompt: (prompt) => emit({ v: 1, event: "login-prompt", prompt }) });
      // Before the daemon named the attempt there was no page to approve, and closing the connection ended it.
      if (signal.aborted && (result.ok ? result.result.outcome === "cancelled" : result.code === "ABANDONED")) throw cancelled("You stopped the sign-in.");
      emit(!result.ok && unsupportedDesktopRequest(result.code) ? desktopUnsupported() : { v: 1, event: "result", ...result });
      return;
    }
    const reply = await exchangeDesktopRequest(client, req);
    emit(req.op === "service-disconnect" || req.op === "service-disconnect-review" ? desktopDisconnectReply(req, reply, opts.version, accountHome) : desktopReply(reply, opts.version, accountHome));
  } catch (e) {
    // Stopped, and its work has ended. Whatever else went wrong keeps its own answer, also after a stop.
    const stopped = isCancelled(e) ? e : signal.aborted && e instanceof CommandFailure && e.native?.code === "ABANDONED" ? cancelled() : undefined;
    if (stopped) {
      const { code, message, native } = stopped;
      emit({ v: 1, event: "result", ok: false, error: { code, message, native } });
      return;
    }
    if (e instanceof CommandFailure && e.native && unsupportedDesktopRequest(e.native.code)) { emit(desktopUnsupported()); return; }
    // The app's Disk full screen. A service that is not running yet cannot report it in its status.
    if (isDiskFull(e)) {
      emit({ v: 1, event: "result", ok: false, error: { code: "DISK_FULL", message: "This computer's disk is full, so Cotal could not save what it needs. Free up space, then check again." } });
      return;
    }
    const code = e instanceof EndpointRefusal || e instanceof CommandFailure ? e.code : daemonConnectionLost(e) ? "DAEMON_LOST" : "OPERATION_FAILED";
    if (req.op === "stop" || req.op === "start") {
      emit({ v: 1, event: "result", ok: false, error: servicePowerRefusal(req.op, code, e) });
      return;
    }
    // The app tells a stopped service (offer Start service) from one not set up yet (sign-in sets it up).
    const statusRead = req.op === "status" || req.op === "status-watch";
    const installation = e instanceof InvalidServiceReceipt ? e : code === "NOT_RUNNING" && target !== undefined && serviceInstallation(target, statusRead);
    if (installation instanceof InvalidServiceReceipt) {
      emit({ v: 1, event: "result", ok: false, error: { code: installation.code, message: installation.message, native: installation.native } });
      return;
    }
    const stoppedService = installation === true;
    // A status read marks installed false only with no service receipt, and nativeDaemonPresence (install.ts) finding no service.
    const noService = statusRead && code === "NOT_RUNNING" && target !== undefined && installation === false && noServiceShown(target);
    const stoppedByYou = stoppedService && statusRead && target !== undefined && intentionalStop(target);
    // Only a service that is down and that nobody stopped, whose package was removed from a folder that is still there.
    const packageRemoved = stoppedService && statusRead && !stoppedByYou && target !== undefined && recordedPackageRemoved(target.paths);
    // The sign-in stays on the computer when its service stops, and when it is removed.
    const savedAccount = statusRead && code === "NOT_RUNNING" && target !== undefined ? stoppedServiceAccountDetail(target.home) : undefined;
    const notAnswering = e instanceof CommandFailure && (req.op === "setup" || req.op === "install") && e.code === "DEPENDENCY_UNAVAILABLE" && e.native?.code === "NOT_ANSWERING";
    const endpointConflict = (req.op === "setup" || req.op === "install") && e instanceof EndpointRefusal && ["SOCKET_WRONG_OWNER", "PEER_UID_MISMATCH", "PEER_NOT_LOCK_OWNER"].includes(e.code);
    if (endpointConflict) {
      emit({ v: 1, event: "result", ok: false, error: { code: "CONFLICT", message: e.message, native: { code: "SOCKET_IN_USE" }, remedy: "restart this computer, then try again." } });
      return;
    }
    const refusal = notAnswering && target && startedAt !== undefined ? attemptStartupRefusal(target.paths.state, startedAt) : undefined;
    const rawWait = notAnswering && e.native?.detail && typeof e.native.detail === "object" ? (e.native.detail as { waitSeconds?: unknown }).waitSeconds : undefined;
    const waitSeconds = typeof rawWait === "number" && Number.isInteger(rawWait) && rawWait > 0 ? rawWait : undefined;
    const native = refusal?.reason ? { code: "NOT_ANSWERING", detail: { waitSeconds, startupReason: refusal.reason } } : e instanceof CommandFailure ? e.native : undefined;
    const baseMessage = notAnswering ? `Cotal asked the background service on this computer to start, and it ${waitSeconds !== undefined ? `did not answer within ${waitSeconds} seconds.` : "has not answered."}${refusal ? ` It refused to start: ${refusal.message}` : ""}`
      : e instanceof CommandFailure && (e.code === "CONFLICT" || req.op === "setup" || req.op === "install" || req.op === "remove-service" || req.op === "restart" || req.op === "service" || req.op === "space-replace" || req.op.startsWith("agent-app") || req.op.startsWith("repair-")) ? e.message
      : e instanceof CommandFailure && req.op === "update-settings" && (e.native?.code === "OPERATION_FAILED" || isUpdateSettingsRefusalSentence(e.message)) ? e.message
      : code === "NOT_RUNNING" ? (stoppedByYou
        ? "You stopped the background service. Start it to run agents on this computer again."
        : stoppedService
        ? "The background service is installed but stopped. Choose Start service to start it."
        : "The background service is not running on this computer. Choose Start service to set it up and start it.")
      : code === "NO_RUNTIME_DIR" ? "Cotal can't use the private folder this computer makes for your account when you sign in, so it can't reach its background service."
      : code === "UNSUPPORTED_PLATFORM" ? "This platform does not have the required native daemon support."
      : code === "PEER_UID_MISMATCH" || code === "PEER_NOT_LOCK_OWNER" ? "The local daemon identity could not be verified. The requested change was not sent."
      : code === "DAEMON_LOST" ? "The background service stopped before this could finish, so it did not complete. Try again when the service is running."
      : "Cotal couldn't finish this and can't tell why. The log of the background service, in Settings, may say more.";
    const pathNotes = [omittedRelativePathEntries.length ? `Left out relative PATH entries: ${omittedRelativePathEntries.join(", ")}.` : undefined, pathNote].filter(Boolean);
    const message = pathNotes.length ? `${baseMessage}${baseMessage.endsWith(".") ? "" : "."} ${pathNotes.join(" ")}` : baseMessage;
    emit({ v: 1, event: "result", ok: false, error: { code, message, ...(stoppedService ? { detail: { installed: true, ...(stoppedByYou ? { stopped: "by-you" } : {}), ...(packageRemoved ? { programRemoved: true } : {}), ...(savedAccount ? { account: savedAccount } : {}) } } : noService || savedAccount ? { detail: { ...(noService ? { installed: false } : {}), ...(savedAccount ? { account: savedAccount } : {}) } } : e instanceof EndpointRefusal && e.runtimeCause ? { detail: { runtimeCause: e.runtimeCause } } : {}),
      ...(e instanceof CommandFailure && (req.op === "setup" || req.op === "install" || req.op === "restart" || req.op === "remove-service" || req.op === "service" || req.op === "space-replace" || req.op.startsWith("agent-app") || req.op.startsWith("repair-")) ? { remedy: notAnswering ? "restart the background service." : e.remedy, native } : {}),
    } });
  }
}

/** Saved settings a new choice cannot be written over: a read of them fails, so the app offers no choice to save. */
const FIXED_SETTINGS: ReadonlySet<UpdateChoices["file"]> = new Set(["unreadable", "ambiguous", "unsupported"]);

/** The app's update preferences. A read names a choice the saved settings lost as "unknown", so the app never shows a
 *  choice the person did not make. It fails when the settings cannot be read at all or a new choice could not be saved
 *  over them. A set answers with the known choices, or names its refusal in a plain sentence. */
function updatePolicyFrame(req: Extract<DesktopRequest, { readonly op: "update-policy" }>): unknown {
  const known = (saved: UpdateChoices) => ({ v: 1, ...(saved.auto === "unknown" ? {} : { auto: saved.auto }), ...(saved.notify === "unknown" ? {} : { notify: saved.notify }) });
  if (req.auto === undefined && req.notify === undefined) {
    const saved = readUpdateChoices();
    if (FIXED_SETTINGS.has(saved.file)) throw new Error("update preferences could not be read");
    return { v: 1, event: "result", ok: true, result: { v: 1, auto: saved.auto, notify: saved.notify } };
  }
  try {
    return { v: 1, event: "result", ok: true, result: known(writeUpdateChoices({ auto: req.auto, notify: req.notify }).saved) };
  } catch (e) {
    const message = updateSettingsRefusalSentence(e);
    if (message === undefined || !(e instanceof CommandFailure)) throw e;
    return { v: 1, event: "result", ok: false, error: { code: e.code, message } };
  }
}

/** Shared by the app adapter and the ordinary daemon CLI commands. */
/** What only setup sends: take back what its own request turned on. */
type SwitchUndo = { readonly op: "space-intent"; readonly space: string; readonly enabled: false; readonly undoes: string };
/** What the bridge adds to the window's sign-out, which ends on this computer also where the account's server doesn't confirm it. */
type FinishedSignOut = Extract<DesktopRequest, { readonly op: "logout" }> & { readonly finishHere: true };
type DesktopExchangeRequest = SwitchUndo | FinishedSignOut | Exclude<Extract<DesktopRequest, { readonly op: "name" } | { readonly op: "update-settings" } | { readonly op: "spaces" } | { readonly op: "logout" | "logout-review" } | { readonly space: string }>, { readonly op: "setup" | "space-replace" }>;
type DesktopExchangeResponse = DaemonResponse extends infer Frame ? Frame extends { result: infer Result } ? Omit<Frame, "result"> & { result: Exclude<Result, LogoutReview | FileAccessResult | ServiceDisconnectReview> } : Frame : never;

/** `id` names a request that another one speaks of later. */
type ExchangeOptions = Pick<QueryOptions, "paths" | "peerUid" | "peerPid"> & { readonly id?: string };
export const requestId = (): string => randomUUID().replaceAll("-", "");

export function exchangeDesktopRequest(opts: ExchangeOptions, request: Exclude<DesktopExchangeRequest, { op: "logout-review" | "service-disconnect-review" }>, onConversationCleanup?: () => void): Promise<DesktopExchangeResponse>;
export function exchangeDesktopRequest(opts: ExchangeOptions, request: Extract<DesktopExchangeRequest, { op: "logout-review" | "service-disconnect-review" }>): Promise<DaemonResponse>;
export function exchangeDesktopRequest(opts: ExchangeOptions, request: DesktopExchangeRequest): Promise<DaemonResponse>;
export async function exchangeDesktopRequest(
  opts: ExchangeOptions,
  request: DesktopExchangeRequest,
  onConversationCleanup?: () => void,
): Promise<DaemonResponse> {
  const sock = await openVerified({ ...opts, timeoutMs: 5000 });
  try {
    const id = opts.id ?? requestId();
    if (request.op === "logout" && onConversationCleanup) {
      sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, ...request, cleanupProgress: true }));
      return await readLogoutReply(sock, id, onConversationCleanup);
    }
    sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, ...request }));
    // Service connection includes the same cold-readiness exchange as the ordinary CLI client.
    const reply = JSON.parse(await readLine(sock, request.op === "manager-start" ? DAEMON_MANAGER_START_READ_TIMEOUT_MS : 160_000)) as DaemonResponse;
    if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id || "event" in reply) throw new Error("mismatched daemon reply");
    return reply;
  } finally { sock.destroy(); }
}

async function readLogoutReply(sock: Awaited<ReturnType<typeof openVerified>>, id: string, onConversationCleanup: () => void): Promise<DaemonResponse> {
  const timer = setTimeout(() => sock.destroy(new Error("timed out waiting for the daemon's reply")), 160_000);
  try {
    sock.setEncoding("utf8");
    let buffer = "";
    for await (const chunk of sock) {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        if (Buffer.byteLength(buffer.slice(0, end)) > MAX_LINE_BYTES) throw new Error("daemon reply exceeds the line limit");
        const reply = JSON.parse(buffer.slice(0, end)) as DaemonResponse;
        buffer = buffer.slice(end + 1);
        if (reply.v !== DAEMON_PROTOCOL_VERSION || reply.id !== id) throw new Error("mismatched daemon reply");
        if (!("event" in reply)) return reply;
        if (reply.event !== "logout-cleanup") throw new Error("unexpected daemon reply");
        onConversationCleanup();
      }
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) throw new Error("daemon reply exceeds the line limit");
    }
    throw new Error("the daemon closed before confirming sign-out");
  } finally { clearTimeout(timer); }
}
