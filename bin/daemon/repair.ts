/**
 * Repair: check this computer's background service and fix what can be fixed from here, in order.
 *
 * `planRepair` reads and changes nothing. It returns each step with what it found and what it would
 * change, plus a digest of the plan. `applyRepair` takes that digest and refuses `PLAN_CHANGED` when
 * the computer does not match it, so a person always approves what runs and nothing else. A stopped space
 * that the background service has started again meanwhile is no such change (`probeAsApproved`).
 *
 * A step needs consent when it stops something the person may be using: moving the background
 * service from another Cotal installation, which stops every agent it runs, and starting a
 * service the person stopped. Every other step is safe to run without asking.
 *
 * Moving the service keeps every record in the daemon home: sign-in, this computer's identity and
 * each space's service records. Only the native registration changes (see `applyMove`).
 */
import { createHash } from "node:crypto";
import { lstatSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, homeCotalDir, isCommandFailure, recordEnvironmentOptOut, windowsHomeWriteProblem } from "@cotal-ai/workspace";
import type { DaemonPaths, PeerPid, PeerUid } from "./endpoint.js";
import { EndpointRefusal } from "./endpoint.js";
import { managerViaDaemon, queryDaemon, registerViaDaemon, serviceViaDaemon } from "./client.js";
import { SERVICE_REGISTRATION_ACTIVE, SERVICE_REGISTRATION_UNCONFIRMED } from "@cotal-ai/auth";
import { canFinishSpaceWithdrawal } from "./account-state.js";
import { refuseTemporaryEntry, thisCopyTemporary, temporaryCopy } from "./temporary-copy.js";
import { answeringAt, applyInstall, applyMove, installationOwner, installedDaemonIdentity, lifetimeRepairReceipt, personStopped, planInterruptedRemoval, planServiceReceiptRecovery, preflightInstalledDaemon, restartInstalled, restoreServiceReceipt, resumeInterruptedServiceChange, resumeSourceEdit, startInstalled } from "./install.js";
import { compareVersions, packageVersion } from "./installation-version.js";
import { recordedPackageRemoved } from "./recorded-program.js";
import { repairLinuxLifetime } from "./install-linux-repair.js";
import { readSourceEdit, sourceEditKey } from "./install-source-edit.js";
import { heldMoveSpaces, movesInPlace, planRetainedMove, resumeRetainedServiceMove, type RetainedMoveReview } from "./retained-service-move.js";
import { pendingNativeInstall } from "./install-native-intent.js";
import { InvalidServiceReceipt, readReceipt, unitReceiptFile } from "./install-receipt.js";
import { brokenServiceNode } from "./install-service-node.js";
import { discoverDesktopApplicationPath } from "./desktop-path.js";
import { pickUpAgentApps } from "./desktop-app-routing.js";
import type { AgentAppResult } from "./desktop-agent-apps.js";
import type { DaemonStatus, HostedAgents, HostedManager } from "./protocol.js";
import { repairLockHeld, withServiceChange } from "./agent-app-admission.js";
import { StaleCleanupRefusal, type AfterRemoval, type StaleCleanupOutcome, type StaleCleanupReason } from "./manager-stale-cleanup.js";
import { finishLogoutCleanup, pendingLogoutCleanups, planLogoutCleanupAccess } from "./logout-cleanup.js";
import type { FileAccessTarget, PlannedFileAccess } from "./logout-entry-permissions.js";
import { readDesktopHandover } from "./desktop-handover.js";

/** Which Cotal copy runs the background service. Only its kind is public, never its path. */
export type ServiceOwner = ReturnType<typeof installationOwner>;

export type RepairStepName = "service-owner" | "service-running" | "agent-apps" | "connectors" | "spaces" | "stale-registration" | "service-registration" | "sign-out-cleanup" | "space-reconnect" | "account" | "cotal-home";
export const REPAIR_CONSENTS = ["takeover", "start-stopped", "remove-old-registration", "replace-service-registration", "fix-file-access"] as const;
const cleanupAccess = new WeakMap<RepairStep, { planned: PlannedFileAccess; changed: boolean }>();
export type RepairConsent = (typeof REPAIR_CONSENTS)[number];
export type RepairOutcome = "ok" | "fix" | "needs-you" | "cannot" | "unchecked";

export interface RepairStep {
  readonly keepsAgents?: true;
  readonly resumesMove?: true;
  /** The package the service is registered with was removed, and the folder that held it is still there (`recordedPackageRemoved`). */
  readonly removed?: true;
  readonly step: RepairStepName;
  readonly outcome: RepairOutcome;
  /** What the step found, in plain words. */
  readonly found: string;
  /** What applying the plan would change. Present only when `outcome` is "fix". */
  readonly change?: string;
  /** A fix that stops something the person may be using or removes a registration. Apply must name it in `consent`. */
  readonly consent?: RepairConsent;
  readonly access?: FileAccessTarget;
  /** The space a per-space step acts on. */
  readonly space?: string;
  /** The state the daemon reported for the hosted Manager of `space`, on a spaces row that only reports it. */
  readonly managerState?: HostedManager["state"];
  /** Agents the change stops, by space, name and agent app. */
  readonly agents?: readonly { readonly space: string; readonly name: string; readonly application: string }[];
  /** The agents could not be read, so `agents` may be incomplete: any agent the service runs stops. */
  readonly agentsUnknown?: true;
  /** The spaces the spaces step starts. It starts these and no others. */
  readonly spaces?: readonly string[];
  /** The one thing in the app that fixes a "cannot" step. */
  readonly action?: "update" | "reinstall" | "move";
  /** A stale-registration step for a space the person disconnected: it stays disconnected. */
  readonly disconnected?: true;
  readonly finishDisconnect?: true;
  readonly damagedServiceIdentity?: true;
  /** The registration is the one of this computer's agent host in `space`, which the space refused without a reason. */
  readonly refusedHost?: true;
  /** The connectors step, narrowed to one account: one of that account's own spaces stopped on connector setup,
   *  so a request from it may run the step. Present only in a plan narrowed by `scopePlan`. */
  readonly ownFailure?: true;
  readonly owner?: ServiceOwner;
}

/** A step as applied: what changed, or why it stopped. */
export type AppliedStep = RepairStep & {
  readonly changed?: string;
  /** The step did not finish, in plain words. Steps after it did not run. */
  readonly failed?: string;
  readonly failureReason?: StaleCleanupReason;
  /** The old registration was removed, and this is what didn't finish after it. */
  readonly afterRemoval?: AfterRemoval;
  /** What the service said about it. */
  readonly detail?: string;
};

export interface RepairPlan {
  readonly digest: string;
  readonly steps: readonly RepairStep[];
}

export interface RepairResult {
  readonly steps: readonly AppliedStep[];
  readonly repaired: boolean;
  /** What a new check finds still needs fixing, when it could be read. */
  readonly remaining?: readonly RepairStep[];
  /** The new check finds hosted Managers the background service is still starting: see `waitsOnManagers`. */
  readonly waiting?: true;
}

export interface RepairOptions {
  readonly paths: DaemonPaths;
  readonly daemonHome: string | undefined;
  readonly version: string;
  readonly peerUid?: PeerUid;
  readonly peerPid?: PeerPid;
  readonly report?: (line: string) => void;
  readonly onlyHostedRegistrations?: boolean;
  readonly repairSpace?: string;
  /** The app's report that an installed update is handing the service over: the version, and the deadline (epoch ms) its native code set. */
  readonly handover?: RepairHandover;
}

export interface RepairHandover { readonly target: string; readonly until: number }
export const HANDOVER_PENDING_WORDS = "Cotal is finishing an update and restarts the background service itself. Nothing else changes it until the update is done.";

export const SERVICE_CHANGE_WORDS = "Another change to the background service is still running. Nothing else changes it until that finishes.";
const SERVICE_CHANGE_WAIT_MS = 10_000;

/** Whether Repair must leave the service alone: the app reported a hand-over to this version, its deadline has not
 *  come, and the service does not yet answer on that version. The deadline is the app's; no number is kept here. A
 *  missing or unusable deadline never holds Repair back. */
export function handoverPending(handover: RepairHandover | undefined, version: string, status: DaemonStatus | undefined, now: number): boolean {
  if (!handover || handover.target !== version || !Number.isSafeInteger(handover.until) || handover.until <= 0) return false;
  return status?.version !== version && now < handover.until;
}

/** Apply refuses on the same fact the plan shows. */
export function handoverRefusal(probe: RepairProbe): "HANDOVER_PENDING" | undefined {
  return probe.handoverPending ? "HANDOVER_PENDING" : undefined;
}

const APPLICATIONS: Record<string, string> = { claude: "Claude Code", codex: "Codex", hermes: "Hermes", jcode: "Jcode", opencode: "OpenCode", pi: "pi" };

/** What planning reads. `planFrom` turns it into steps without reading anything else. */
export interface RepairProbe {
  readonly retainedMove?: RetainedMoveReview;
  readonly retainedMoveBusy?: string;
  readonly status: DaemonStatus | undefined;
  /** null means the offline inventory itself could not be read. */
  readonly offlineAgents?: readonly HostedAgents[] | null;
  /** A service may be running but its status could not be read, so the agents it runs are unknown. */
  readonly statusUnknown: boolean;
  /** An installed update is handing the service over to this version; see `handoverPending`. */
  readonly handoverPending?: true;
  /** Why the recorded service can't start with its own copy of Node, and what helps. */
  readonly brokenNode?: string;
  /** Another process was still changing the service, so its record could not be read. */
  readonly changeRunning?: true;
  readonly service:
    | { readonly kind: "none" }
    | { readonly kind: "this" }
    | { readonly kind: "lifetime"; readonly digest: string }
    | { readonly kind: "socket-in-use"; readonly foreignOwner?: true }
    | { readonly kind: "record"; readonly digest: string }
    | { readonly kind: "source-edit"; readonly digest: string; readonly retained?: true }
    | { readonly kind: "service-removal"; readonly digest: string }
    | { readonly kind: "service-install"; readonly digest: string }
    /** `temporary`: the other copy is under App Translocation or on a read-only volume (`temporaryCopy`). */
    | { readonly kind: "other"; readonly installed: string; readonly entry: string; readonly version?: string; readonly missing?: boolean; readonly removed?: boolean; readonly temporary?: boolean }
    /** The service record could not be verified, so nothing about it can be changed safely. */
    | { readonly kind: "unverified"; /** Others can change a folder that leads to it: the refusal, with what puts it right. */ readonly refused?: string };
  /** This app itself runs from a disk image or App Translocation, so it can't take a service over. */
  readonly thisTemporary?: boolean;
}

async function readStatus(opts: RepairOptions): Promise<{ readonly status?: DaemonStatus; readonly unknown: boolean; readonly lifetimeLost?: boolean; readonly socketUse?: "foreign-owner" | "unverified-listener" }> {
  try {
    const reply = await queryDaemon({ paths: opts.paths, peerUid: opts.peerUid, peerPid: opts.peerPid });
    return reply.ok ? { status: reply.result, unknown: false } : { unknown: true };
  } catch (error) {
    if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") return { unknown: false };
    if (opts.paths.dir !== undefined && error instanceof EndpointRefusal && ["SOCKET_WRONG_OWNER", "PEER_UID_MISMATCH"].includes(error.code))
      return { unknown: true, socketUse: "foreign-owner" };
    if (error instanceof EndpointRefusal && error.code === "PEER_NOT_LOCK_OWNER")
      return process.platform === "linux" ? { unknown: true, lifetimeLost: true }
        : { unknown: true, ...(opts.paths.dir !== undefined ? { socketUse: "unverified-listener" } : {}) };
    throw error;
  }
}

/** A refusal while reading the service record becomes a plan that says so, never a thrown error the
 *  window would answer with the same Repair. Anything else is not a refusal and still throws. */
export function probeFailure(error: unknown): RepairProbe | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  const refused = isCommandFailure(error) && error.code === "PERMISSION_DENIED" ? `${error.message}.${error.remedy ? ` To put it right: ${error.remedy}` : ""}` : undefined;
  return refused || code === "CONFLICT" || code === "TARGET_NOT_FOUND" ? { status: undefined, statusUnknown: true, service: { kind: "unverified", ...(refused ? { refused } : {}) } } : undefined;
}

/** The record reads as unfinished while another process changes the service. Wait for that change and read again, so
 *  only a record that fails twice with no change running is one Cotal can't verify. */
async function readSettledProbe(opts: RepairOptions): Promise<RepairProbe> {
  const deadline = performance.now() + SERVICE_CHANGE_WAIT_MS;
  for (let first = true; ; first = false) {
    try { return await readProbe(opts); }
    catch (error) {
      const failure = probeFailure(error);
      if (!failure) throw error;
      const changing = repairLockHeld(opts.paths);
      while (repairLockHeld(opts.paths)) {
        if (performance.now() >= deadline) return { ...failure, changeRunning: true };
        await delay(250);
      }
      if ((!first && !changing) || performance.now() >= deadline) return failure;
    }
  }
}

/** Read this computer for planning. Changes nothing. */
export async function probeRepair(opts: RepairOptions): Promise<RepairProbe> {
  const probe = await readSettledProbe(opts);
  const now = Date.now();
  const disk = opts.daemonHome === undefined ? readDesktopHandover(now) : undefined;
  if ([opts.handover, disk].some(fact => handoverPending(fact, opts.version, probe.status, now))) return { ...probe, handoverPending: true };
  if (opts.repairSpace !== undefined || probe.statusUnknown || probe.changeRunning || ownerStep(probe, opts.version).consent !== "takeover") return probe;
  if (probe.status) {
    if (!movesInPlace || probe.service.kind !== "other" || probe.service.missing || probe.service.temporary) return probe;
    const retainedMove = await planRetainedMove(opts.paths, opts.daemonHome);
    return retainedMove && "busy" in retainedMove ? { ...probe, retainedMoveBusy: retainedMove.busy } : retainedMove ? { ...probe, retainedMove } : probe;
  }
  const { offlineManagerInventory } = await import("./manager-unit-offline.js");
  const inventory = await offlineManagerInventory(opts.paths, opts.daemonHome ?? homeCotalDir(), true).catch(() => null);
  return { ...probe, offlineAgents: inventory?.map(row => row.agents) ?? null };
}

async function readProbe(opts: RepairOptions): Promise<RepairProbe> {
  const { status, unknown, lifetimeLost, socketUse } = await readStatus(opts);
  const here = thisCopyTemporary() ? { thisTemporary: true as const } : {};
  if (lifetimeLost) {
    const receipt = await readLifetimeRepairReceipt(opts).catch(() => undefined);
    return { statusUnknown: true, status: undefined, ...here, service: receipt ? { kind: "lifetime", digest: receipt.unitSha256 } : { kind: "socket-in-use" } };
  }
  if (socketUse) return { status, statusUnknown: unknown, service: { kind: "socket-in-use", ...(socketUse === "foreign-owner" ? { foreignOwner: true } : {}) } };
  const edit = readSourceEdit(opts.paths.state);
  if (edit) return { status, statusUnknown: unknown, service: { kind: "source-edit", digest: sourceEditKey(edit), ...(edit.retainedMove ? { retained: true as const } : {}) }, ...here };
  const removal = planInterruptedRemoval(opts.paths, opts.daemonHome);
  if (removal && !status && !unknown) return { status, statusUnknown: false, service: { kind: "service-removal", digest: removal.digest }, ...here };
  const install = pendingNativeInstall(opts.paths);
  if (install && !unknown) return { status, statusUnknown: false, service: { kind: "service-install", digest: install.key }, ...here };
  try {
    if (!preflightInstalledDaemon(opts.paths, opts.daemonHome)) return { status, statusUnknown: unknown, service: { kind: "none" }, ...here };
  } catch (error) {
    if (!(error instanceof InvalidServiceReceipt)) throw error;
    const application = process.platform === "linux" ? await discoverDesktopApplicationPath() : undefined;
    const receipt = planServiceReceiptRecovery(opts.paths, opts.daemonHome, application?.path);
    if (!receipt) throw error;
    return { status, statusUnknown: unknown, service: { kind: "record", digest: receipt.unitSha256 }, ...here };
  }
  const identity = installedDaemonIdentity(opts.paths, opts.daemonHome);
  if (identity.same) {
    const broken = status || unknown ? undefined : brokenServiceNode(opts.paths.state, readReceipt(opts.paths), opts.daemonHome);
    return { status, statusUnknown: unknown, service: { kind: "this" }, ...(broken ? { brokenNode: `${broken.message} ${broken.remedy}` } : {}), ...here };
  }
  const removed = !status && !unknown && !personStopped(opts.paths) && recordedPackageRemoved(opts.paths);
  return { status, statusUnknown: unknown, ...here, service: { kind: "other", installed: identity.installed, entry: identity.installedEntry, version: status?.version ?? packageVersion(identity.installedEntry), ...(existsSync(identity.installedEntry) ? {} : { missing: true }), ...(removed ? { removed: true } : {}), ...(temporaryCopy(identity.installedEntry) ? { temporary: true } : {}) } };
}

async function readLifetimeRepairReceipt(opts: RepairOptions) {
  if (existsSync(unitReceiptFile(opts.paths))) return lifetimeRepairReceipt(opts.paths, opts.daemonHome);
  const { path } = await discoverDesktopApplicationPath();
  return lifetimeRepairReceipt(opts.paths, opts.daemonHome, path);
}

/** The service's agents cannot be listed: its status or one of its agent rows could not be read. */
function agentsUnknown(probe: RepairProbe): boolean {
  if (probe.statusUnknown) return true;
  if (probe.offlineAgents !== undefined) return probe.offlineAgents === null || probe.offlineAgents.some(row => row.state !== "read");
  if (!probe.status) return false;
  return !probe.status.agents || probe.status.agents.some(row => row.state !== "read");
}

function runningAgents(rows: readonly HostedAgents[] | null | undefined): NonNullable<RepairStep["agents"]> {
  return (rows ?? []).flatMap(row => row.state === "read"
    ? row.agents.filter(agent => agent.state === "running").map(agent => ({ space: row.space, name: agent.name, application: Object.hasOwn(APPLICATIONS, agent.application) ? APPLICATIONS[agent.application]! : agent.application }))
    : []);
}

/** This app runs from a disk image or App Translocation, so its service would stop working once the
 *  copy is gone. Moving the app is the fix; Repair changes nothing. */
const temporaryHere: RepairStep = { step: "service-owner", outcome: "cannot", action: "move", found: "This copy is running from a disk image or a temporary App Translocation folder, so Cotal won't set up its background service here. Move Cotal to Applications, then open it from there." };

/** The service step: is the background service installed by this installation? */
function ownerStep(probe: RepairProbe, version: string): RepairStep {
  const { status, service } = probe;
  if (service.kind === "lifetime") return { step: "service-owner", outcome: "fix", found: "The running background service lost its local record.", change: "Restore the record without stopping the background service or its agents." };
  if (service.kind === "socket-in-use") return { step: "service-owner", outcome: "cannot", found: service.foreignOwner ? "Another user account owns the background service's place on this computer. Cotal leaves it in place." : "A program answers where the background service should run, but Cotal can't verify it, so it leaves it running." };
  if (service.kind === "source-edit") return { step: "service-owner", outcome: "fix", found: "A change to the background service did not finish.",
    ...(service.retained ? { consent: "takeover" as const, keepsAgents: true as const, resumesMove: true as const } : {}),
    change: service.retained ? "Check which installation runs the background service. Finish or undo the move without stopping agents." : "Finish the change without stopping the background service." };
  if (service.kind === "service-removal") return probe.thisTemporary ? temporaryHere : { step: "service-owner", outcome: "fix", found: "Removal of the background service did not finish.", change: "Finish removing it and set up the background service again." };
  if (service.kind === "service-install") return probe.thisTemporary ? temporaryHere : { step: "service-owner", outcome: "fix", found: "Setup of the background service did not finish.", change: "Finish setting up the background service." };
  if (service.kind === "record") return { step: "service-owner", outcome: "fix", found: "Cotal couldn't read its background service record.", change: "Restore the record without stopping the background service." };
  if (service.kind === "unverified" && service.refused) return { step: "service-owner", outcome: "needs-you", found: `Cotal leaves its background service as it is: ${service.refused}` };
  if (service.kind === "unverified") return { step: "service-owner", outcome: "cannot", action: "reinstall", found: "Cotal can't confirm the background service on this computer is the one it set up, so it won't change it. Download Cotal and install it again to replace the service." };
  if (service.kind === "none") {
    // Started by hand or by a container, with no unit to stop: nothing here can stop it safely.
    if (status) return { step: "service-owner", outcome: "cannot", found: "A background service is running that Cotal did not set up, so Cotal can't change it. Restart this computer to stop it, then check again." };
    if (probe.thisTemporary) return temporaryHere;
    return { step: "service-owner", outcome: "fix", found: "The background service is not set up.", change: "Set up the background service." };
  }
  if (service.kind === "this") return { step: "service-owner", outcome: "ok", found: "This copy of Cotal runs the background service." };
  // A move to this copy would stop a working service, then be refused: refuse before anything stops.
  if (probe.thisTemporary) return temporaryHere;
  const owner = installationOwner(service.entry);
  // A copy that is gone, or sits under App Translocation or on a read-only volume such as a disk image,
  // can't keep running, so Repair moves the service to this app whatever its version. A copy in Downloads
  // or on a writable external disk is an ordinary copy and keeps the version guard.
  const stranded = service.missing === true || service.temporary === true;
  // A move never replaces a newer service with this older app, nor one whose version it can't tell.
  const order = stranded ? -1 : service.version === undefined ? undefined : compareVersions(service.version, version);
  if (order === undefined) return { step: "service-owner", outcome: "cannot", owner, action: "update", found: "Cotal can't tell which version the other copy is, so it won't replace it with this one. Update this app, then check again." };
  if (order > 0)
    return { step: "service-owner", outcome: "cannot", owner, action: "update", found: "A newer copy of Cotal runs the background service. Update this app, then check again." };
  const agents = runningAgents(status?.agents ?? probe.offlineAgents);
  const unknown = agentsUnknown(probe);
  return {
    step: "service-owner", outcome: "fix", consent: "takeover", owner, ...(!status && !probe.statusUnknown && service.removed === true ? { removed: true as const } : {}), agents: probe.retainedMove ? [] : agents, ...(unknown && !probe.retainedMove ? { agentsUnknown: true as const } : {}),
    ...(probe.retainedMove ? { keepsAgents: true as const } : {}),
    found: stranded ? "The background service points at a copy of Cotal that can't run from where it is now."
      : owner.kind === "app" ? "Another copy of the Cotal app runs the background service." : "A command-line install of Cotal runs the background service.",
    change: probe.retainedMove ? "Use this app for the background service. Running agents keep running."
      : unknown ? "Use this app for the background service. Any agents it runs stop."
      : agents.length ? `Use this app for the background service. ${agents.length === 1 ? "1 agent stops" : `${agents.length} agents stop`}.` : "Use this app for the background service.",
  };
}

/** What the person reads after the move. Where the copy was removed it says what was done, that their choices stayed, and the way back: Remove in
 *  Settings takes the service away and keeps the sign-in and the spaces. The number is what the service named before it stopped: one that didn't
 *  answer named none, and its spaces are kept all the same. */
export function movedSaid(removed: boolean, spaces: number, held = ""): string {
  const kept = `${spaces === 0 ? "Your spaces were" : spaces === 1 ? "1 space was" : `${spaces} spaces were`} kept.${held}`;
  return removed ? `The copy of Cotal that ran the background service was removed, so this app runs it now. ${kept} Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings.`
    : `This app now runs the background service. ${kept}`;
}

/** A step that could not be checked yet, because an earlier one must be fixed first. Not fine, not broken. */
const unchecked = (step: RepairStepName, found: string): RepairStep => ({ step, outcome: "unchecked", found });

function runningStep(status: DaemonStatus | undefined, version: string, owner: RepairStep, brokenNode?: string): RepairStep {
  if (owner.outcome !== "ok") return unchecked("service-running", "Not checked yet: the background service must be set up first.");
  if (!status && brokenNode) return { step: "service-running", outcome: "cannot", found: brokenNode };
  // The person may have stopped it, so starting it asks first.
  if (!status) return { step: "service-running", outcome: "fix", consent: "start-stopped", found: "The background service is not running.", change: "Start the background service." };
  if ((compareVersions(status.version, version) ?? 0) > 0) return { step: "service-running", outcome: "ok", found: "The background service runs a newer version than this app." };
  if (status.version !== version) return { step: "service-running", outcome: "fix", found: "The background service runs a different version than this app.", change: "Restart the background service when no agent is running." };
  return { step: "service-running", outcome: "ok", found: "The background service is running." };
}

function appsStep(status: DaemonStatus | undefined): RepairStep {
  const missing = (status?.managers ?? []).filter(manager => manager.state === "answering" && !manager.connectors?.some(connector => connector.state === "available"));
  if (!status) return unchecked("agent-apps", "Not checked yet: the background service must be running first.");
  if (missing.length) return { step: "agent-apps", outcome: "fix", found: "The background service has not found your agent apps.", change: "Let the background service find your agent apps." };
  return { step: "agent-apps", outcome: "ok", found: "The background service finds your agent apps." };
}

/** A hosted Manager refused because this home's agent app connectors could not be set up, as the
 *  service classifies it (`connector-setup-failed`, the code the account report carries too). The
 *  wording is never read: a replaced installation is `update-pending`, which the service-running step owns. */
export const connectorSetupFailed = (manager: HostedManager): boolean =>
  manager.state === "refused" && (manager.startupFailure === "connector-setup-failed" || manager.startupFailure === "connector-generation-mismatch");

export const FOLDER_REFUSED = "Cotal can't use a folder it needs on this computer.";

/** The connectors step: set up the agent app connectors again when a space this computer still hosts
 *  stopped on them. The spaces step after it starts those spaces again. It stops nothing, so it asks nothing.
 *  What `scopePlan` needs to narrow it is kept beside the plan (`connectorFailures`), never on the step. */
function connectorsStep(status: DaemonStatus | undefined): RepairStep {
  if (!status) return unchecked("connectors", "Not checked yet: the background service must be running first.");
  if ((status.managers ?? []).some(manager => restartable(manager, status.account) && connectorSetupFailed(manager)))
    return { step: "connectors", outcome: "fix", found: "Cotal couldn't set up the connections to your agent apps on this computer.", change: "Set up the connections to your agent apps again." };
  // Only the person can close the folder. Its path stays out of here, since a plan can be read from another computer.
  if ((status.managers ?? []).some(manager => manager.state === "refused" && manager.startupFailure === "folder-protection" && (manager.hostingIntent === true || wantedByAccount(manager, status.account))))
    return { step: "connectors", outcome: "cannot", found: FOLDER_REFUSED };
  return { step: "connectors", outcome: "ok", found: "The connections to your agent apps are set up." };
}

/** For each plan with a connectors fix: the spaces that stopped on connector setup. Kept out of the plan, so no
 *  output (local or remote) carries it; the plan object is the key, so it is dropped with the plan. */
const connectorFailures = new WeakMap<RepairPlan, readonly string[]>();

function recordConnectorFailures(plan: RepairPlan, status: DaemonStatus | undefined): RepairPlan {
  if (status?.managers && plan.steps.some(step => step.step === "connectors" && step.outcome === "fix"))
    connectorFailures.set(plan, status.managers.filter(manager => restartable(manager, status.account) && connectorSetupFailed(manager)).map(manager => manager.space));
  return plan;
}

/** Account intent can name a space whose Manager has never answered and saved a hosting record. */
const wantedByAccount = (manager: HostedManager, account: DaemonStatus["account"]): boolean =>
  account?.spaces.some(row => row.space === manager.space && row.desired && row.observed !== "removed on this computer") === true;

function restartable(manager: HostedManager, account: DaemonStatus["account"]): boolean {
  if (manager.state !== "refused" || manager.registrationCleanup !== undefined || staleCleanup(manager)) return false;
  if (manager.hostingIntent === true) return true;
  if (!connectorSetupFailed(manager) && manager.startupFailure !== "start-failed") return false;
  return wantedByAccount(manager, account);
}

/** The row for a space whose Manager has not answered yet. Repair changes nothing for it: the background service handles it. */
const stateRow = (step: RepairStep): boolean => step.step === "spaces" && step.outcome === "unchecked" && step.managerState !== undefined;

/** The plan has a row that reports a Manager's state, so asking again once the spaces answer is the way forward. */
export const waitsOnManagers = (steps: readonly RepairStep[]): boolean => steps.some(stateRow);

/** What Repair says of a hosted Manager that has not answered, or undefined for one it has nothing to say about.
 *  A stopping or stopped Manager counts only while this computer still means to host the space: a disconnect removes
 *  that intent before it stops the Manager, and the space is then leaving. */
function notAnswering(manager: HostedManager): string | undefined {
  const { space, state } = manager;
  const times = (count: number) => `${count} ${count === 1 ? "time" : "times"}`;
  if (state === "starting") return `${space} is still starting. The background service is waiting for it to answer.`;
  if (state === "restarting" && (manager.exitsInARow ?? 0) >= 1) return `${space} stopped ${times(manager.exitsInARow!)} in a row while starting. The background service is starting it again.`;
  if (state === "restarting") return `${space} is being restarted by the background service.`;
  if (manager.hostingIntent !== true) return undefined;
  if (state === "stopping") return `${space} is being restarted by the background service.`;
  if (state === "stopped") return `${space} is waiting for the background service to start it.`;
  return undefined;
}

function spacesStep(status: DaemonStatus | undefined): RepairStep[] {
  if (!status) return [unchecked("spaces", "Not checked yet: the background service must be running first.")];
  const managers = status.managers ?? [];
  const refused = managers.filter(manager => restartable(manager, status.account));
  const waiting = managers.flatMap((manager): RepairStep[] => {
    const found = notAnswering(manager);
    return found === undefined ? [] : [{ step: "spaces", outcome: "unchecked", space: manager.space, managerState: manager.state, found }];
  });
  if (refused.length) return [{ step: "spaces", outcome: "fix", spaces: refused.map(manager => manager.space), found: `${refused.length === 1 ? "1 space has" : `${refused.length} spaces have`} stopped on this computer.`, change: "Start those spaces again." }, ...waiting];
  return waiting.length ? waiting : [{ step: "spaces", outcome: "ok", found: "Every space on this computer is running." }];
}

/** One step for each space that refused this computer's agent host without a reason. It asks with the registration there is first, so it does
 *  what a start does too, and it comes before the starts. A space of `others` has a registration to repair before that. */
const refusedHostSteps = (status: DaemonStatus | undefined, others: ReadonlySet<string>): RepairStep[] => (status?.managers ?? [])
  .filter(manager => manager.state === "refused" && manager.refusedInstance !== undefined && manager.registrationCleanup === undefined && !others.has(manager.space)
    && (manager.hostingIntent === true || wantedByAccount(manager, status!.account)))
  .map(({ space }) => ({ step: "service-registration", outcome: "fix", consent: "replace-service-registration", refusedHost: true, space,
    found: `${space} refused this computer's registration.`,
    change: "Register this computer again. If the space accepts it, agents that still run from the old registration stop." }));

/** Disconnect's refusal when the cleanup record names an older instance than the current one. */
const staleCleanup = (manager: HostedManager): boolean => manager.startupFailure === "manager-cleanup-repair-required"
  || /Manager cleanup identity differs from its recorded instance/.test(`${manager.reason ?? ""} ${manager.lastRefusal ?? ""}`);

/** One step per space with an old registration of this computer's agent host left in it. */
function staleCleanupSteps(status: DaemonStatus | undefined, onlyHosted: boolean): RepairStep[] {
  const accountSpaces = status?.account?.spaces ?? [];
  const pendingRemovals = new Set(accountSpaces
    .filter(row => row.observed === "removed on this computer" || (row.desired === false && row.lastRefusal === "disconnect refused; inspect daemon status before retrying"))
    .map(row => row.space));
  const accountRows = new Map(accountSpaces.map(row => [row.space, row]));
  const automatic = new Map(accountSpaces.filter(row => !row.desired).map(row => [row.space, row.removal?.state]));
  const eligible = (manager: HostedManager) => {
    const removal = automatic.get(manager.space);
    const row = accountRows.get(manager.space);
    const hosting = manager.hostingIntent === true;
    if (removal === "running" || (!hosting && !canFinishSpaceWithdrawal(hosting, row?.desired === true, row?.observed === "removed on this computer"))) return false;
    if (manager.registrationCleanup === "pending" && !manager.hostingIntent && pendingRemovals.has(manager.space)) return true;
    return staleCleanup(manager) && (!onlyHosted || manager.hostingIntent === true || pendingRemovals.has(manager.space));
  };
  const candidates = new Map<string, HostedManager | undefined>((status?.managers ?? []).filter(eligible).map(manager => [manager.space, manager]));
  for (const [space, removal] of automatic) if (removal === "failed" && !candidates.has(space)
    && canFinishSpaceWithdrawal(status?.managers?.find(manager => manager.space === space)?.hostingIntent === true, false, false)) candidates.set(space, undefined);
  return [...candidates].map(([space, manager]) => ({
    step: "stale-registration", outcome: "fix", consent: "remove-old-registration", space,
    found: manager?.registrationCleanup === "pending" ? `Removing ${space} from this computer didn't finish.` : `This computer still has an old registration in ${space}.`,
    ...(manager?.hostingIntent === true
      ? { change: "Remove the old registration and start the space again." }
      : manager?.registrationCleanup === "pending"
        ? { finishDisconnect: true as const, change: "Finish disconnecting this space from this computer.", disconnected: true as const }
        : { change: "Remove the old registration. This space stays disconnected from this computer.", disconnected: true as const }),
  }));
}

/** Each signed-in account that needs the person to sign in again. A short Cloud outage (`cloud.state` retrying)
 *  is not one: the service retries by itself, so Repair leaves it alone. A removed computer or an expired
 *  sign-in needs the person to sign in again, which Repair cannot do for them. Saved accounts that can't be read are the
 *  only row then: a sign-in could not be saved either. */
export function accountSteps(status: DaemonStatus | undefined): RepairStep[] {
  const account = status?.account;
  const accounts = account?.accounts ?? (account ? [account] : []);
  if (account?.unread) return [{ step: "account", outcome: "cannot", found: account.unread }];
  return accounts.filter(item => item.mode === "sign-in-required").map((item): RepairStep => {
    const removed = (item as { reason?: unknown }).reason === "computer-removed";
    let host = "your account";
    try { if (item.idpUrl) host = new URL(item.idpUrl).host; } catch { /* keep the generic name */ }
    // Name the provider when it is known, the host otherwise.
    if (host === "cotal.cloud" || host === "cloud.cotal.ai") host = "Cotal Cloud";
    return {
      step: "account", outcome: "needs-you", space: item.idpUrl,
      found: removed ? "This computer was removed from your account. Sign in to add it back." : `Sign in to ${host} again to keep using this computer from your spaces.`,
    };
  });
}

/** A Manager's state moves by itself and nothing is applied for it, so its rows stand in the digest as the all-running row:
 *  a plan is not refused as changed because a Manager finished starting. */
function digestRows(steps: readonly RepairStep[]): readonly RepairStep[] {
  const rows = steps.filter(step => !stateRow(step));
  if (rows.length === steps.length || rows.some(step => step.step === "spaces")) return rows;
  const at = steps.findIndex(stateRow);
  return [...rows.slice(0, at), { step: "spaces", outcome: "ok", found: "" }, ...rows.slice(at)];
}

function digestOf(steps: readonly RepairStep[], recordDigest?: string): string {
  return createHash("sha256").update(JSON.stringify(digestRows(steps).map(row => {
    const { step, outcome, consent, owner, agents, agentsUnknown, space, spaces, disconnected, ownFailure, finishDisconnect, damagedServiceIdentity, refusedHost, access } = row;
    return { step, outcome, consent, owner, removed: row.removed, agents, agentsUnknown, keepsAgents: row.keepsAgents, resumesMove: row.resumesMove, space, spaces, disconnected, ownFailure, finishDisconnect, damagedServiceIdentity, refusedHost, access, accessIdentity: cleanupAccess.get(row)?.planned.identity };
  }))).update(recordDigest ?? "").digest("hex");
}

/** The spaces and the account one request may act on. */
export interface RepairScope { readonly spaces: ReadonlySet<string>; readonly idpUrl?: string }

/** The spaces rows of a plan that carries a stopped or not-answering space, narrowed to the scope's own spaces. */
function scopeSpaces(all: readonly RepairStep[], scope: RepairScope): RepairStep[] {
  const fix = all.find(step => step.step === "spaces" && step.spaces);
  const own = fix?.spaces?.filter(space => scope.spaces.has(space)) ?? [];
  const waiting = all.filter(step => stateRow(step) && scope.spaces.has(step.space!));
  const headline: RepairStep[] = own.length ? [{ ...fix!, spaces: own, found: `${own.length === 1 ? "1 space has" : `${own.length} spaces have`} stopped on this computer.` }]
    : waiting.length ? [] : [{ step: "spaces", outcome: "ok", found: "Every space on this computer is running." }];
  return [...headline, ...waiting];
}

/** The plan narrowed to one account: its own spaces and its own sign-in. Steps about the service
 *  itself stay, since there is one service for every account on this computer. The connectors step is the
 *  account's (`ownFailure`) when one of its own spaces stopped on connector setup. Running agent hosts never
 *  hold it back: a connector repair writes a new copy beside the one they run from. */
export function scopePlan(plan: RepairPlan, scope: RepairScope): RepairPlan {
  const failed = connectorFailures.get(plan);
  // The finding about the Cotal home is no account's, and no digest covers it.
  const all = plan.steps.filter(step => step.step !== "cotal-home");
  const firstSpaces = all.findIndex(step => step.step === "spaces" && (step.spaces || stateRow(step)));
  const steps = all.flatMap((step, index): RepairStep[] => {
    if (step.step === "service-registration" || step.step === "sign-out-cleanup") return [];
    if (step.step === "spaces" && (step.spaces || stateRow(step))) return index === firstSpaces ? scopeSpaces(all, scope) : [];
    if (step.step === "stale-registration" || step.step === "space-reconnect") return step.space !== undefined && scope.spaces.has(step.space) ? [step] : [];
    if (step.step === "account") return step.space === scope.idpUrl || step.outcome === "cannot" ? [step] : [];
    if (step.step === "connectors" && step.outcome === "fix") {
      const own = failed?.some(space => scope.spaces.has(space)) === true;
      return [own ? { ...step, ownFailure: true } : step];
    }
    return [step];
  });
  const narrowed = steps.length !== all.length || steps.some((step, index) => step !== all[index]);
  return { digest: narrowed ? digestOf(steps, steps.some(step => step.keepsAgents) ? plan.digest : undefined) : plan.digest, steps };
}

/** The plan for what `probeRepair` read, for `version`, this installation's version. */
export function planFrom(probe: RepairProbe, version: string, onlyHostedRegistrations = false): RepairPlan {
  if (probe.handoverPending || probe.changeRunning || probe.retainedMoveBusy) {
    const waiting: RepairStep = { step: "service-running", outcome: "unchecked", found: probe.retainedMoveBusy ?? (probe.handoverPending ? HANDOVER_PENDING_WORDS : SERVICE_CHANGE_WORDS) };
    return { digest: digestOf([waiting]), steps: [waiting] };
  }
  const { status } = probe;
  const owner = ownerStep(probe, version);
  if (probe.service.kind === "record" || probe.service.kind === "source-edit" || probe.service.kind === "lifetime" || probe.service.kind === "service-removal" || probe.service.kind === "service-install") return { digest: digestOf([owner], probe.service.digest), steps: [owner] };
  if (probe.service.kind === "socket-in-use") return { digest: digestOf([owner]), steps: [owner] };
  if (probe.retainedMove) return { digest: digestOf([owner], JSON.stringify(probe.retainedMove)), steps: [owner] };
  const reconnect = (status?.reconnectNotSaved ?? []).map((space): RepairStep => ({
    step: "space-reconnect", outcome: "fix", space,
    found: "This space won't reconnect by itself after a restart, because Cotal couldn't save that.", change: "Make this space reconnect after a restart.",
  }));
  const services = owner.consent === "takeover" ? [] : status?.serviceIdentityRepair ?? [];
  const steps = [owner, runningStep(status, version, owner, probe.brokenNode), appsStep(status), connectorsStep(status), ...owner.consent === "takeover" ? [] : refusedHostSteps(status, new Set(services.map(({ space }) => space))), ...spacesStep(status), ...staleCleanupSteps(status, onlyHostedRegistrations), ...reconnect, ...accountSteps(status)];
  for (const { space, damaged } of services) {
    if (status?.account?.spaces.some(row => row.space === space && (row.observed === "removed on this computer" || (!row.desired && status.account?.mode === "account")))) continue;
    steps.push({ step: "service-registration", outcome: "fix", consent: "replace-service-registration", space,
      ...(damaged ? { damagedServiceIdentity: true as const } : {}),
      found: damaged ? "This computer's registration in this space is damaged. Cotal can register it again." : `This computer needs a new registration in ${space}.`,
      change: "Close the old request and send a new one. The space owner will be asked to approve this computer again." });
  }
  return recordConnectorFailures({ digest: digestOf(steps), steps }, status);
}

/** A plan that a person approved: its digest, and the part of the computer it was made for. */
export interface ApprovedRepair { readonly digest: string; readonly scope?: RepairScope }

/** Read this computer and say what Repair would do. Changes nothing. With `approved` it is that plan, if it still holds. */
export async function planRepair(opts: RepairOptions, approved?: ApprovedRepair): Promise<RepairPlan> {
  return repairPlanFor(opts, await probeRepair(opts), approved);
}

/** A space the background service is starting again, or has started. One that is stopping or has just stopped is not looked at, so an approved
 *  plan is still refused in that short moment. */
const GOING: readonly HostedManager["state"][] = ["starting", "restarting", "answering"];
/** How many plans are compared with the approved one before it counts as changed. Of 30 spaces that go, this covers each one and every two. */
const COMPARED_PLANS = 1000;

/** Every group of `size` of `items`, in their order. */
function* groupsOf<T>(items: readonly T[], size: number, from = 0): Generator<readonly T[]> {
  if (size === 0) { yield []; return; }
  for (let at = from; at <= items.length - size; at++) for (const rest of groupsOf(items, size - 1, at + 1)) yield [items[at]!, ...rest];
}

/** The background service starts a stopped space again by itself. A plan approved before that still holds, and `startSpaces` leaves the space
 *  alone. Only the digest of the approved plan comes back, so this looks for the spaces that were stopped then: the group of those that go by
 *  now which makes today's plan the approved one. Small groups come first, and in them the spaces that are still starting. With any other
 *  difference there is no such group, and `probe` stays as it was read. */
export function probeAsApproved(probe: RepairProbe, { digest, scope }: ApprovedRepair, planOf: (probe: RepairProbe) => RepairPlan): RepairProbe {
  const holds = (item: RepairProbe) => (scope ? scopePlan(planOf(item), scope) : planOf(item)).digest === digest;
  const { status } = probe, managers = status?.managers;
  if (!status || !managers || holds(probe)) return probe;
  const going = GOING.flatMap(state => managers.filter(manager => manager.state === state && (!scope || scope.spaces.has(manager.space))));
  // The plan says of a stopped space only whether its connectors stopped it.
  const stopped = (["start-failed", "connector-setup-failed"] as const).map(startupFailure =>
    going.map((manager): HostedManager => ({ ...manager, state: "refused", startupFailure })).filter(manager => restartable(manager, status.account)));
  let compared = 0;
  for (let size = 1; size <= going.length; size++) for (const spaces of stopped) for (const group of groupsOf(spaces, size)) {
    if (compared++ === COMPARED_PLANS) return probe;
    const then = new Map(group.map(manager => [manager.space, manager]));
    const item = { ...probe, status: { ...status, managers: managers.map(manager => then.get(manager.space) ?? manager) } };
    if (holds(item)) return item;
  }
  return probe;
}

/** The plan and what it finds about the Cotal home. That finding has no repair action, so it does not change the digest of the actions the person approved. */
function repairPlanFor(opts: RepairOptions, read: RepairProbe, approved?: ApprovedRepair): RepairPlan {
  const probe = approved ? probeAsApproved(read, approved, item => actionsFor(opts, item)) : read;
  const plan = actionsFor(opts, probe);
  const home = opts.repairSpace === undefined && windowsHomeWriteProblem(homeCotalDir());
  return home ? recordConnectorFailures({ ...plan, steps: [...plan.steps, { step: "cotal-home", outcome: "needs-you", found: home.message }] }, probe.status) : plan;
}

function actionsFor(opts: RepairOptions, probe: RepairProbe): RepairPlan {
  const plan = planFrom(probe, opts.version, opts.onlyHostedRegistrations);
  if (probe.handoverPending || probe.changeRunning || probe.retainedMoveBusy) return plan;
  if (opts.repairSpace === undefined) {
    const home = opts.daemonHome ?? homeCotalDir();
    const pending = pendingLogoutCleanups(home);
    const planned = pending.length ? planLogoutCleanupAccess(home) : undefined;
    const access = planned ? { planned, changed: false } : undefined;
    const cleanup = pending.map((space): RepairStep => {
      const step: RepairStep = { step: "sign-out-cleanup", outcome: "fix", space,
        found: "Some of your spaces still need cleaning up after you signed out.", change: "Finish cleaning up after sign-out.",
        ...(access ? { consent: "fix-file-access", access: access.planned.target } : {}),
      };
      if (access) cleanupAccess.set(step, access);
      return step;
    });
    if (!cleanup.length) return plan;
    const steps = [...plan.steps, ...cleanup];
    return recordConnectorFailures({ steps, digest: digestOf(steps, plan.digest) }, probe.status);
  }
  const steps = plan.steps.filter(step => (step.step === "stale-registration" || step.step === "service-registration" || step.step === "space-reconnect") && step.space === opts.repairSpace);
  return { steps, digest: digestOf(steps, opts.repairSpace) };
}

/** Why a step did not finish, in words the window can show, and what the person can do next. */
export function failedCopy(error: unknown, step?: RepairStepName): string {
  if (step === "sign-out-cleanup") return "Cotal couldn't clean up after some of your spaces.";
  const code = (error as { native?: { code?: unknown } } | undefined)?.native?.code;
  if (code === "MOVE_ROLLED_BACK") return "This app's service didn't start, so the other copy of Cotal runs the background service again. The agents it ran stopped and don't start again by themselves. Keep using the other copy for now, and update this app before trying again.";
  if (code === "MOVE_RESTORE_FAILED") return "This app's service didn't start, and the other copy's service didn't start again either, so no background service runs on this computer. This app's service can be set up again.";
  if (code === "MOVE_UNCONFIRMED") return "Cotal couldn't confirm that the other copy's service stopped. Check this computer again.";
  if (code === "HANDOFF_BUSY" || code === "RETAINED_MOVE_RESTORED" || code === "RETAINED_MOVE_UNCONFIRMED" || code === "RETAINED_MOVE_INCOMPLETE") return (error as Error).message;
  if (code === "SPACE_NOT_STARTED") return "A space didn't start. If its message names a permission, ask the space owner.";
  if (error instanceof StaleCleanupRefusal) return error.reason === "unfinished" ? "Cotal couldn't finish this step." : "Cotal couldn't remove the old registration.";
  if (step === "stale-registration" && code === "MANAGER_UNAVAILABLE") return "Cotal couldn't remove the old registration.";
  if (code === "SERVICE_REGISTRATION_REPAIR") return (error as Error).message;
  if (code === "LIFETIME_RESTORE_UNAVAILABLE") return "Cotal couldn't verify the running background service again. The service and its agents were left running.";
  // The daemon's own refusal of a connector repair carries its code; only a bare lifecycle block is another change.
  if (step === "connectors" && code !== undefined) return "Cotal couldn't set up the connections to your agent apps.";
  if ((error as { code?: unknown } | undefined)?.code === "LIFECYCLE_BLOCKED") return "Another change is running on this computer. Wait for it to finish, then try again.";
  return "Cotal couldn't finish this step.";
}

/** Run each fix step of an approved plan in order. A step that fails ends the run: it and the steps
 *  before it are returned as they are, and `onError` receives the failure. `gate` wraps each run of
 *  steps that change the service; a step `outside` the gate runs between those runs. */
export async function runSteps(steps: readonly RepairStep[], fix: (step: RepairStep) => Promise<string>, report?: (line: string) => void, onError?: (error: unknown) => void,
  gate: <T>(run: () => Promise<T>) => Promise<T> = run => run(), outside: (step: RepairStep) => boolean = () => false): Promise<AppliedStep[]> {
  const done: AppliedStep[] = [];
  let stopped = false;
  const one = async (step: RepairStep) => {
    if (stopped || step.outcome !== "fix") { done.push(step); return; }
    report?.(step.change!);
    try { done.push({ ...step, changed: await fix(step) }); }
    catch (error) {
      stopped = true;
      onError?.(error);
      done.push({ ...step, failed: failedCopy(error, step.step), ...(error instanceof StaleCleanupRefusal ? { failureReason: error.reason, ...(error.left ? { afterRemoval: error.left } : {}) } : {}), detail: (error instanceof Error ? error.message : String(error)).slice(0, 1500) });
    }
  };
  for (let i = 0; i < steps.length;) {
    if (outside(steps[i]!)) { await one(steps[i++]!); continue; }
    let end = i;
    while (end < steps.length && !outside(steps[end]!)) end++;
    const run = steps.slice(i, end);
    const work = async () => { for (const step of run) await one(step); };
    // A gate refusal before any step ran is that run's first fix step failing; nothing changed.
    if (!stopped && run.some(step => step.outcome === "fix")) {
      try { await gate(work); }
      catch (error) {
        stopped = true; onError?.(error);
        const first = run.findIndex(step => step.outcome === "fix");
        run.forEach((step, index) => done.push(index === first ? { ...step, failed: failedCopy(error, step.step), detail: (error as Error).message.slice(0, 1500) } : step));
      }
    } else await work();
    i = end;
  }
  return done;
}

const listed = (items: readonly string[]): string => new Intl.ListFormat("en", { type: "conjunction" }).format(items);
/** The spaces fix: start the spaces the plan named that still need it, and report each one's real result.
 *  A space that stays stopped fails the step, naming what the agent host said. */
export async function startSpaces(step: RepairStep, read: () => Promise<DaemonStatus | undefined>, start: (space: string) => Promise<HostedManager | DaemonStatus>): Promise<string> {
  const status = await read();
  const named = new Set(step.spaces ?? []);
  const started: string[] = [], starting: string[] = [], stopped: { space: string; reason: string }[] = [];
  for (const manager of (status?.managers ?? []).filter(item => named.has(item.space) && restartable(item, status?.account))) {
    const view = await start(manager.space) as HostedManager;
    if (view.state === "answering") started.push(manager.space);
    else if (view.state === "starting") starting.push(manager.space);
    else stopped.push({ space: manager.space, reason: whyStopped(view) });
  }
  const done = [
    started.length ? `${listed(started)} ${started.length === 1 ? "was" : "were"} started again.` : "",
    starting.length ? `${listed(starting)} ${starting.length === 1 ? "is" : "are"} starting again.` : "",
  ].filter(Boolean).join(" ");
  if (!stopped.length) return done || "Nothing needed to start.";
  throw notStarted(stopped, done);
}

const notStarted = (stopped: readonly { space: string; reason: string }[], done = ""): CommandFailure => new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE",
  `${done ? `${done} ` : ""}${listed(stopped.map(item => item.space))} did not start: ${stopped.map(item => item.reason).join("; ")}`.slice(0, 1500), { native: { code: "SPACE_NOT_STARTED", detail: { spaces: stopped.map(item => item.space) } } });
const whyStopped = (manager: HostedManager): string => manager.reason ?? manager.lastRefusal ?? "it did not answer";

/** Run the plan the person approved. Refuses when the computer changed since that plan. */
export async function applyRepair(opts: RepairOptions & { readonly digest: string; readonly consent: readonly RepairConsent[]; readonly throwOnFailure?: boolean; readonly onFailure?: (error: unknown) => void; readonly scope?: RepairScope }): Promise<RepairResult> {
  const scoped = (plan: RepairPlan) => opts.scope ? scopePlan(plan, opts.scope) : plan;
  let probe = await probeRepair(opts);
  const pending = probe.status?.account?.spaces.find(row => row.removal?.state === "running" && (!opts.repairSpace || row.space === opts.repairSpace)
    && (!opts.scope || opts.scope.spaces.has(row.space)));
  if (pending) {
    await managerViaDaemon(opts, { op: "manager-status", space: pending.space, afterRemoval: true });
    probe = await probeRepair(opts);
  }
  if (handoverRefusal(probe)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${HANDOVER_PENDING_WORDS} Nothing was changed.`, { native: { code: "HANDOVER_PENDING" } });
  if (probe.changeRunning) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${SERVICE_CHANGE_WORDS} Nothing was changed.`, { native: { code: "SERVICE_CHANGE_RUNNING" } });
  if (probe.retainedMoveBusy) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${probe.retainedMoveBusy} Nothing was changed.`, { native: { code: "HANDOFF_BUSY" } });
  const plan = scoped(repairPlanFor(opts, probe, opts));
  if (plan.digest !== opts.digest) throw new CommandFailure("refused", "CONFLICT", "this computer changed since it was checked; nothing was changed", { native: { code: "PLAN_CHANGED" } });
  const missing = plan.steps.find(step => step.outcome === "fix" && step.consent && !opts.consent.includes(step.consent));
  if (missing) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "this step needs your approval; nothing was changed", { native: { code: "CONSENT_REQUIRED", detail: { step: missing.step } } });
  // A repaired service starts with its unit's environment, so an opt-out here reaches it only through the file.
  recordEnvironmentOptOut(process.env);
  let failure: unknown;
  // The service-change lock covers every step that changes the service, so no other service change, agent-app pickup included,
  // and no new agent-app change starts across a set-up, start, restart, move or space start. The agent-apps step goes through
  // the agent-app routing, which takes the same lock itself, so it runs between them.
  const done = await runSteps(plan.steps, step => fix(opts, step, probe, opts.scope), opts.report, error => { failure = error; },
    run => withServiceChange(opts.paths, run), step => step.step === "agent-apps");
  // The command line reports a failed step as its refusal; the window reads the partial result.
  if (failure !== undefined) opts.onFailure?.(failure);
  if (failure !== undefined && opts.throwOnFailure) throw failure;
  let fresh: readonly RepairStep[] | undefined;
  try { fresh = scoped(await planRepair(opts)).steps; } catch { fresh = undefined; }
  return resultOf(done, fresh, failure !== undefined);
}

/** The result of an apply, from the steps it ran and the steps of a new check of the computer, when it could be read.
 *  A row that only reports a Manager's state was not repaired: it is not among what was done and not left to fix. */
export function resultOf(done: readonly AppliedStep[], fresh: readonly RepairStep[] | undefined, failed: boolean): RepairResult {
  const remaining = fresh?.filter(step => step.outcome !== "ok" && !stateRow(step));
  return {
    steps: done.filter(step => !stateRow(step)), repaired: !failed && remaining?.length === 0,
    ...(remaining ? { remaining } : {}), ...(fresh && waitsOnManagers(fresh) ? { waiting: true as const } : {}),
  };
}

/** What the agent-apps pickup answered, in plain words. A reply that does not confirm the service
 *  picked the apps up is a failed step; agents still running is waiting, not fixed. */
export function pickupOutcome(result: AgentAppResult): string {
  const refresh = result.serviceRefresh;
  if (refresh?.state === "refreshed") return "The background service looked for your agent apps again.";
  if (refresh?.state === "pending" && refresh.reason === "agents-running") return "The background service picks up your agent apps once the running agents finish.";
  throw new Error("the background service did not confirm it picked up your agent apps");
}

async function fix(opts: RepairOptions, step: RepairStep, probe: RepairProbe, scope?: RepairScope): Promise<string> {
  const { service, retainedMove: retain } = probe;
  if (step.step === "sign-out-cleanup") {
    const planned = cleanupAccess.get(step);
    if (step.access && !planned) throw new Error("Cotal couldn't verify the planned file access change.");
    finishLogoutCleanup(opts.daemonHome ?? homeCotalDir(), step.space!, planned);
    return "Cotal finished cleaning up after you signed out.";
  }
  if (step.step === "space-reconnect") {
    const result = await serviceViaDaemon({ ...opts, op: "service-connect", space: step.space! });
    if (!result.ok || result.result.state !== "connected") throw new Error(result.ok ? result.result.message : result.message);
    return "This space will reconnect after a restart.";
  }
  if (step.step === "service-owner" && service.kind === "lifetime") {
    await repairLinuxLifetime(opts.paths, service.digest, () => readLifetimeRepairReceipt(opts));
    return "The running background service's record was restored.";
  }
  if (step.step === "service-owner" && service.kind === "source-edit") {
    if (service.retained) {
      const move = await resumeRetainedServiceMove(opts.paths, opts.daemonHome, service.digest);
      if (!move) throw new Error("The background service move is no longer available.");
      const result = move.restored ? "The move was undone. The background service runs from the copy it used before." : "The move finished. The background service runs from the copy you chose.";
      return result + heldMoveSpaces(move.held);
    }
    await resumeSourceEdit(opts.paths, opts.daemonHome, service.digest);
    return "The background service record was checked after the interrupted change.";
  }
  if (step.step === "service-owner" && service.kind === "service-removal") {
    await resumeInterruptedServiceChange(opts.paths, opts.daemonHome, service.digest);
    await applyInstall(opts.paths, opts.daemonHome);
    if ((await readStatus(opts)).status === undefined) await startInstalled(opts.paths, opts.daemonHome, opts.version);
    await answeringAt(opts.paths, opts.version, 60_000);
    return "The background service was set up again.";
  }
  if (step.step === "service-owner" && service.kind === "service-install") {
    await resumeInterruptedServiceChange(opts.paths, opts.daemonHome, undefined, service.digest);
    if (!preflightInstalledDaemon(opts.paths, opts.daemonHome)) await applyInstall(opts.paths, opts.daemonHome);
    await answeringAt(opts.paths, opts.version, 60_000);
    return "The background service was set up.";
  }
  if (step.step === "service-owner" && service.kind === "record") {
    const application = process.platform === "linux" ? await discoverDesktopApplicationPath() : undefined;
    restoreServiceReceipt(opts.paths, opts.daemonHome, service.digest, application?.path);
    return "The background service record was restored.";
  }
  if (step.step === "service-owner" && step.consent === "takeover") {
    // The new service's startup never takes the admission gate, so waiting for it to answer cannot deadlock.
    const identity = installedDaemonIdentity(opts.paths, opts.daemonHome);
    refuseTemporaryEntry();
    if (step.keepsAgents && !retain) throw new CommandFailure("refused", "CONFLICT", "The move could no longer be verified. Review the new plan. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });
    let stopped = !probe.status && !probe.statusUnknown;
    if (!step.keepsAgents && movesInPlace && service.kind === "other" && !service.missing && !service.temporary) {
      const current = await planRetainedMove(opts.paths, opts.daemonHome);
      if (current && "busy" in current && !current.stopped) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${current.busy} Nothing was changed.`, { native: { code: "HANDOFF_BUSY" } });
      if (current && !("busy" in current)) throw new CommandFailure("refused", "CONFLICT", "Cotal can now keep running agents. Review the new plan. Nothing was changed.", { native: { code: "PLAN_CHANGED" } });
      stopped ||= current?.stopped === true;
    }
    const moved = await applyMove(opts.paths, opts.daemonHome, { from: identity.installed, version: opts.version, stopped, removed: step.removed, ...(step.keepsAgents ? { retain } : {}) }, line => opts.report?.(line));
    return movedSaid(step.removed === true, moved.spaces.length, heldMoveSpaces(moved.heldSpaces ?? []));
  }
  if (step.step === "service-owner") {
    await applyInstall(opts.paths, opts.daemonHome);
    return "The background service was set up.";
  }
  if (step.step === "service-running") {
    lstatSync(unitReceiptFile(opts.paths));
    const { status } = await readStatus(opts);
    if (!status) {
      await startInstalled(opts.paths, opts.daemonHome, opts.version, line => opts.report?.(line), step.consent === "start-stopped", undefined, undefined, step.consent === "start-stopped");
      await answeringAt(opts.paths, opts.version, 60_000);
      return "The background service was started.";
    }
    // An older service restarts only through the idle fence: running agents keep it waiting.
    const hosted = (status.managers ?? []).some(manager => manager.state !== "stopped");
    if (hosted) await managerViaDaemon(opts, { op: "managers-prepare-restart" });
    try { await restartInstalled(opts.paths, opts.daemonHome, false, opts.version, line => opts.report?.(line)); }
    catch (error) {
      if (hosted && process.platform !== "win32") await managerViaDaemon(opts, { op: "managers-abort-restart" }).catch(() => undefined);
      throw error;
    }
    return "The background service was restarted with this version.";
  }
  if (step.step === "agent-apps") {
    // The agent-app routing's pickup entry takes the agent-app admission itself, so no gate wraps it here.
    return pickupOutcome(await pickUpAgentApps({ paths: opts.paths, home: opts.daemonHome, version: opts.version, peerUid: opts.peerUid, peerPid: opts.peerPid }, line => opts.report?.(line)));
  }
  if (step.step === "connectors") {
    // For one account, the service repairs as one step with its launches: while it runs, that account's launches
    // wait for it and use its result, and other accounts' launches wait, then set up their own connectors.
    await managerViaDaemon(opts, scope ? { op: "connectors-repair", spaces: [...scope.spaces] } : { op: "connectors-repair" });
    return "The connections to your agent apps were set up again.";
  }
  if (step.step === "stale-registration") {
    const { repair } = await managerViaDaemon(opts, { op: "manager-repair-cleanup", space: step.space!, ...(step.disconnected ? { withdrawnOnly: true as const } : {}) }) as HostedManager & { repair?: StaleCleanupOutcome };
    if (!repair) throw new StaleCleanupRefusal("unconfirmed", "The background service did not confirm a removal result.");
    if (repair.state === "removed-unfinished") throw new StaleCleanupRefusal("unfinished", repair.detail, repair.left);
    if ("reason" in repair && repair.reason) throw new StaleCleanupRefusal(repair.reason, repair.message);
    return step.finishDisconnect && repair.state === "removed" ? `${step.space} is removed from this computer.` : repair.message;
  }
  if (step.refusedHost) {
    const host = await managerViaDaemon(opts, { op: "register", space: step.space!, repair: true }) as HostedManager;
    if (host.state === "answering") return `This computer is connected to ${step.space} again.`;
    if (host.state === "starting" || host.state === "restarting") return `This computer is still connecting to ${step.space}.`;
    throw notStarted([{ space: step.space!, reason: whyStopped(host) }]);
  }
  if (step.step === "service-registration") {
    const reply = await registerViaDaemon({ ...opts, space: step.space!, repair: true });
    const result = reply.ok ? reply.result : undefined;
    if (result?.outcome === "approval-required") return step.damagedServiceIdentity ? "Cotal set the damaged registration aside and asked the space owner to approve this computer again." : "A new registration request was sent. The space owner still needs to approve it.";
    if (result?.outcome === "registered" || result?.outcome === "pending") return "The space accepted the new registration request.";
    const reason = result?.message === SERVICE_REGISTRATION_ACTIVE ? "The old registration is still active, so nothing changed. Try again in a moment."
      : result?.message === SERVICE_REGISTRATION_UNCONFIRMED ? SERVICE_REGISTRATION_UNCONFIRMED
        : "The space couldn't confirm the new registration request.";
    throw Object.assign(new Error(reason), { native: { code: "SERVICE_REGISTRATION_REPAIR" } });
  }
  return startSpaces(step, async () => (await readStatus(opts)).status, space => managerViaDaemon(opts, { op: "manager-start", space }));
}
