/** Per-space stock Manager children. Only an answered instance records a hosting intent. */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { launchManagerUnit, ManagerUnit, ManagerUnitIdentityTimeout, type ManagerChild, type ManagerControl } from "./manager-unit.js";
import { mayLaunch } from "./hosting.js";
import { accessUnconfirmed, beforeLaunch, childIsLive, endHostedStart, hostedManagerStatus, nothingLaunched, ownStart, startWaitingHost, takeBackUnlaunched } from "./manager-status.js";
import { hostedMovePorts } from "./manager-move-custodied.js";
import { launchPinned, supervisorLaunchArgs } from "./manager-supervisor.js";
import { linuxSupervisorPins } from "./manager-host-linux.js";
import { ManagerStartProgress, managerStartupSilenceMs } from "./manager-start-progress.js";
import { firstStart, managerProgram, named, programCopies } from "./manager-program.js";
import { abortMoveHold, attachHostedManagerUnit, attachHostedManagerUnits, SEAT_HOLD_UNCONFIRMED, settleAdoptedExit, verifyHostedHandoff } from "./manager-adoption.js";
import { HostedManagerRefusal, hostedAgentInventory, hostedProcesses, preparedEvidence, prepareHostedHandoff, prepareHostedManagerCleanup, prepareHostedManagerRoot, recoverHostedManagerCleanup, repairHostedManagerCleanup, refreshHostedApplications, refreshHostedConnectors, retainedManagerSpaces, retryHostedManagerAdoption } from "./manager-hosted-ops.js";
import { clearWithdrawal, daemonManagerIntentFile, managerLogin, within, writeManagerWithdrawal, withdrawalFile } from "./manager-withdrawal.js";
import { readSavedSpaces } from "./account-reconcile.js";
import { SPACE_ACCESS_ACTION_REFUSAL } from "./account-state.js";
import type { DaemonPaths } from "./endpoint.js";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  assertLifecycleToken, BASELINE_LIFECYCLE_ENDPOINT, controlReplyFrom, dialerFor, drainAndClose,
  EpEnvelopeError, invokeRepairingSplit, issuedUserCaller, jwtFromCreds, mkSecretDir, parseRemoteEndpointDeregisterResult,
  registry, resolveService, standaloneConnectOpts, unansweredRequest, writeSecretFileAtomic,
  type AuthProvider, type EpCaller,
} from "@cotal-ai/core";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { fetchIdpJwt, IdpSessionRejectedError, loadIdpSession, managerAuthorityDenialKind, preflightManagerAuthorityRoute, withIdpSessionDir, type ManagerAuthorityDenialKind } from "@cotal-ai/auth";
import { loadRemoteManagerInstanceId } from "@cotal-ai/manager/remote-authority";
import { CommandFailure, controlCaller, COTAL_CLOUD_IDP, findMesh, homeCotalDir, isCommandFailure, isConnectRefusal, isDiskFull, isWorkflowUpdateWait, liveUpdateClosureOwner, loginRecoveryCommand, readUpdateRecovery, resolveControlTarget, spaceFromSegment, spaceSegment, updateActivationBlocked, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { DIAL_TIMEOUT_MS, DialNotAdmitted, askManager, dialWithRetry, epRailFailure, managerFailure, notAdmittedRefusal } from "@cotal-ai/workspace/control";
import { deferredWindowsManagerStart, hostedAppConnectorMismatch, installedGenerationVersion, reconcileHostedConnectors, repairInstalledConnectors, ReplacedDaemonGeneration } from "./generation.js";
import { connectorWriter, ConnectorRepairRefusal, type ConnectorWriter } from "./connector-writer.js";
import { daemonPaths, daemonPathsFor } from "./endpoint.js";
import { daemonStartedByOwnedService, installedDaemonIdentity, unitReceiptFile } from "./install.js";
import { CONNECTOR_SETUP_REFUSAL, type HostedManager, type HostedAgents, type ManagerConnection } from "./protocol.js";
import { needsNetworkStop, readHostedAgents, readServeBound, stopHostedAgent } from "./agents.js";
import { lastLook, ManagerSilent, type StopOrder } from "./agent-stops.js";
import { lostConnection } from "./lost-connection.js";
import { brokerUnavailable } from "./broker-reachability.js";
import { readManagerCleanup, writeManagerCleanup, validateManagerCleanupAuthority, managerCleanupFile, STALE_MANAGER_CLEANUP } from "./manager-cleanup.js";
import { CLEANUP_REPAIR, readStaleManagerCleanup } from "./manager-cleanup-recovery.js";
import { type StaleCleanup, type StaleCleanupOutcome } from "./manager-stale-cleanup.js";
import { observeWrite, writeDirectory, type ObserveWrite } from "./write-observation.js";
import { plainManagerReason } from "./manager-reason.js";
import { hostedManagerChildren, hostToWithdraw, HostedWorkflowsActive } from "./manager-children.js";
import { generationRetries } from "./generation-retry.js";
import { appendManagerLog, managerExitReason, managerLogLines, managerStartupLine, managerStderrTail, observeChildExit, redactConsoleLinks, safeDiagnostic } from "./manager-unit-log.js";
import { nextExitRun, type ExitRun } from "./manager-exits.js";
import { authorityRefusalNext, connectorRefusal, isManagerStartFailureCode, isManagerStatusScopeRefused, ManagerStartupError, managerStartupCode, managerStatusScopeRefusal, repairConnectorGeneration, type ManagerStartFailureCode } from "./manager-start-failure.js";
import {
  appSignOutManagers, observeGenerationWork,
  holdGenerationWorkflows,
  assertNoHostedWorkflows,
  holdHostedServiceAdmission,
  holdRetainedSeats,
  releaseRetainedSeats,
  acquireManagerAdmission,
  managerAdmissionFree,
  beginHostedServiceAdmission,
  reapGenerationOwners,
} from "./manager-admission.js";
import { daemonManagerRoot } from "./manager-root.js";
import { agentsLeftIn, endAgentsLeftIn, leftUnfinished, reopenCleanup, stayHosted } from "./left-agents.js";
import { awaitMove, createIdleMover, MOVE_NEXT, MOVE_REASON, movePrerequisites, singleFlight, type QuietPeriod } from "./manager-move.js";
import { clearMoveNote, moveNote, type MoveNote } from "./manager-move-note.js";

const diskFullRestartReason = "The disk is full. Free up space on this computer so Cotal can restart the hosted Manager.";

export { daemonManagerRoot } from "./manager-root.js";
export { daemonManagerIntentFile } from "./manager-withdrawal.js";

/** Forget only the daemon's per-space hosting records after its owned service was removed. */
export function forgetHostedManagerIntents(home: string): void {
  let entries: string[];
  try { entries = readdirSync(join(home, "daemon")); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (spaceFromSegment(entry) === undefined || !lstatSync(join(home, "daemon", entry)).isDirectory()) continue;
    for (const name of ["manager-host.json", "manager-refusal.json"]) rmSync(join(home, "daemon", entry, name), { force: true });
  }
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const controlClient = { versionSkew: (detail: string) => detail, roster: async () => [] };
export { HostedManagerRefusal } from "./manager-hosted-ops.js";

/** One account's connector repair. Refused only while an update is in progress. Running agent hosts, this
 *  account's or another's, keep the connector copy they run from: the repair writes a new one beside it. */
function accountConnectorRepair(writer: ConnectorWriter, spaces: readonly string[]): Promise<void> {
  return writer.repairFor(spaces, updateActivationBlocked)
    .catch((error: unknown) => { throw error instanceof ConnectorRepairRefusal ? new HostedManagerRefusal(error.code, error.message, "try again once the update is done") : error; });
}

async function assertRestartIdle(live: Iterable<Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"], command: (text: string) => string): Promise<void> {
  const rows = await observeGenerationWork(live, generationCall);
  assertNoHostedWorkflows(rows);
  for (const { l, child, work } of rows) {
    await assertHostedGenerationEmpty(work.seats, l.view.space,
      command(`check the seats through Manager ${l.view.instanceId} in space ${l.view.space}, then run \`cotal daemon setup --space ${l.view.space}\``), () => readHostedAgents(child));
  }
}

async function generationSeats(live: Map<string, Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"]): Promise<{ space: string; seats: number }[]> {
  const rows = await observeGenerationWork(live.values(), generationCall);
  assertNoHostedWorkflows(rows);
  return rows.map(({ l, work }) => ({ space: l.view.space, seats: work.seats }));
}

const connectors = (data: unknown): HostedManager["connectors"] => (data as { connectors?: HostedManager["connectors"] } | undefined)?.connectors;

async function awaitRestartReadiness(l: Live, child: ManagerChild, deadline: number, probe: (l: Live, instance: string) => Promise<{ ok: boolean; data?: unknown; error?: string }>, closed: () => boolean, command: (text: string) => string): Promise<void> {
  const selected = l.view.instanceId, current = () => l.child === child && !closed() && !l.stopping;
  let reason = l.view.reason ?? `last observed state is ${l.view.state}`;
  while (l.view.state !== "answering" && current() && selected && Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([probe(l, selected), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the pinned Manager status probe did not answer")), Math.min(3500, deadline - Date.now()));
      })]);
      if (!reply.ok) throw new Error(reply.error ?? "the hosted Manager refused status");
      if (!current()) break;
      l.unitUnconfirmedSince = undefined;
      l.accessObservation = undefined; l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, next: undefined, observedAt: new Date().toISOString() };
    } catch (error) { reason = safeDiagnostic(error instanceof Error ? error.message : String(error)).slice(0, 1000); }
    finally { if (timer) clearTimeout(timer); }
    if (l.view.state !== "answering") await pause(Math.min(250, Math.max(0, deadline - Date.now())));
  }
  if (!current() || l.view.state !== "answering") throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", `hosted Manager for ${l.view.space} could not confirm readiness for restart within 15s: ${reason}; no service restart was authorized`, command(`run \`cotal daemon status --space ${l.view.space}\`; restore its connection if needed, then run the same setup command again`));
}

/** An authoritative positive count blocks generation replacement even if details do not fit.
 * `generationCall` reports no count only for an already exited child. A live IPC failure rejects. */
export async function assertHostedGenerationEmpty(seats: number | undefined, space: string, remedy: string, inventory: () => ReturnType<typeof readHostedAgents>): Promise<void> {
  if (seats === undefined || seats === 0) return;
  let detail = "";
  try {
    const agents = await inventory();
    const names = agents.slice(0, 8).map(agent => agent.name).join(", ");
    if (names) detail = `: ${names}${agents.length > 8 ? ", …" : ""}`;
  } catch { detail = ". Its detailed inventory could not be read."; }
  throw new HostedManagerRefusal("SEATS_ACTIVE", `hosted Manager for ${space} holds ${seats} active seat(s)${detail}`, remedy);
}
export interface ProbeSession {
  readonly child: ManagerChild;
  readonly instanceId: string;
  readonly nc: Awaited<ReturnType<ReturnType<typeof dialerFor>>>;
  readonly caller: EpCaller;
  readonly expiresAtMs: number;
}
export interface Live {
  seatHoldUnconfirmed?: true;
  view: HostedManager;
  startupFailure?: ManagerStartFailureCode;
  deferredWindowsTarget?: string;
  agents?: HostedAgents;
  child?: ManagerChild;
  exited?: Promise<void>;
  starting?: Promise<HostedManager>;
  launched?: boolean; // whether a Manager was launched since the space was off; unset while nobody can say
  launchedAt?: number; // when this service last launched one
  takingBack?: Promise<void>; // ends once a Cancel has asked the account to turn the space off again
  startup?: ManagerStartProgress;
  refreshing?: Promise<HostedManager>;
  refreshingApplications?: Promise<HostedManager>;
  refreshingConnectors?: Promise<boolean>;
  probeSession?: ProbeSession;
  probeOpening?: Promise<ProbeSession>;
  /** The daemon's status request to this Manager that is in flight, for which child and instance. A caller that arrives meanwhile joins it. */
  statusFlight?: { child: unknown; instanceId: string; request: Promise<unknown> };
  exchangeFailedUntil?: number;
  lastExchangeError?: unknown;
  accessObservation?: { child: ManagerChild; observedAt: string };
  timer?: ReturnType<typeof setTimeout>;
  retryAt?: number; // when `timer` starts this Manager again
  registersAgain?: string; // the refused instance that the person chose to replace, for the next launch
  asking?: AbortController; // while a start asks whether this is still the same space
  healthTimer?: ReturnType<typeof setTimeout>;
  healthTask?: Promise<void>;
  stopping: boolean;
  stopTask?: Promise<string | undefined>;
  leaveFailed?: true; // the stop for a removal of the space has not ended its Manager
  failures: number;
  /** The exits at start since this Manager last answered. Connector setup retries are not exits and do not count. */
  exits?: ExitRun;
  /** First failed unit identity confirmation in the current startup. */
  unitUnconfirmedSince?: number;
  healthFailures?: number;
  /** Consecutive health checks in which the Manager graded its serve connection unbound. */
  unboundSamples?: number;
  /** The wait before the next re-read of a connected Manager left `starting`, and when it ends. */
  rereadWait?: number;
  rereadAt?: number;
  /** A kept older Manager's idle move: the unbroken empty observations, their last time, the next allowed attempt, and why it did not move. */
  quiet?: QuietPeriod;
  quietAt?: number;
  moveRetryAt?: number;
  moveBlock?: MoveNote;
  /** Held by the idle mover from the fence until its Manager answers again or the move is given up. A start request waits for it. */
  moving?: Promise<void>;
}

function localServiceStatus({ live, status, refresh, describeLoss, generationPending }: {
  live: ReadonlyMap<string, Live>;
  status: (space: string) => HostedManager;
  refresh: (space: string) => Promise<HostedManager>;
  describeLoss: (space: string) => Promise<ManagerConnection>;
  generationPending: () => boolean;
}) {
  return async (space: string): Promise<HostedManager> => {
    const l = live.get(space), child = l?.child;
    if (!l || !child || l.view.state !== "answering" || generationPending() || l.stopping || l.starting) return refresh(space);
    const bound = await readServeBound(child).catch(() => undefined);
    const view = status(space);
    // An older child does not answer this question. A pinned probe still tests its readiness.
    if (bound === undefined || child !== l.child || view.state !== "answering" || generationPending() || l.stopping) return refresh(space);
    return { ...view, connection: bound ? undefined : view.connection ?? await describeLoss(space) };
  };
}

function ordinaryStarting(l: Live, reason: string, next: string): void {
  l.accessObservation = undefined;
  l.view = { ...l.view, state: "starting", reason, next, observedAt: new Date().toISOString() };
}

function refreshFailed(l: Live, child: ManagerChild, error: unknown, space: string, beforeAccess: boolean, rateLimited: boolean): void {
  const accessRefused = !rateLimited && !l.healthFailures && childIsLive(child) && isConnectRefusal(error) && error.code === "PERMISSION_DENIED";
  const reason = plainManagerReason(safeDiagnostic(error instanceof Error ? error.message : String(error)), "the hosted Manager did not answer status").slice(0, 1500);
  if (accessRefused) {
    const observedAt = new Date().toISOString(); l.accessObservation = { child, observedAt };
    l.view = { ...l.view, state: "starting", reason, observedAt, next: undefined };
    if (!beforeAccess) console.log(`daemon: could not confirm this computer's access for ${space}; retrying`);
  } else if (!rateLimited) {
    ordinaryStarting(l, reason, `inspect \`cotal daemon status --space ${space}\`; restore its connection, then run \`cotal daemon setup --space ${space}\``);
  } else if (l.view.observedAt === undefined) {
    l.view = { ...l.view, state: "starting", reason, next: `wait for the CLI connect limit to refill, then run \`cotal daemon status --space ${space}\` again` };
  }
}

/** Local actions select from the running Manager’s own inventory. The Manager verifies the action. */
async function selectRunningAgent(local: Live | undefined, lifecycleUid: string, order?: StopOrder) {
  const child = local?.child;
  const instanceId = local?.view.instanceId;
  const silent = () => new ManagerSilent("refused", "TARGET_UNAVAILABLE", "The Manager for this local agent is not answering.");
  if (!local || !child || !instanceId || local.stopping) throw silent();
  const selected = (await readHostedAgents(child, true).catch(() => { throw silent(); })).find(agent => agent.lifecycleUid === lifecycleUid && (!order || Date.parse(agent.startedAt) === Date.parse(order.startedAt)));
  if (!selected?.id || selected.state !== "running") throw new CommandFailure("refused", "TARGET_NOT_FOUND", "The selected local agent is no longer running.");
  if (local.child !== child || local.stopping || local.view.instanceId !== instanceId) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager changed before the action could start.");
  order?.current();
  return { local, child, instanceId, networkStop: needsNetworkStop(selected, local.view.retained), name: selected.name, terminal: selected.terminal, target: { instanceId, id: selected.id, lifecycleUid, startedAt: selected.startedAt } };
}

export function hostedAgentActions(home: string, live: ReadonlyMap<string, Live>, held: (child: ManagerChild) => boolean = () => false) {
  return {
    async terminalAgent(space: string, lifecycleUid: string): Promise<{ argv: string[] }> {
      const { name, instanceId, terminal } = await selectRunningAgent(live.get(space), lifecycleUid);
      if (terminal === false) throw new CommandFailure("refused", "UNSUPPORTED", `${name} runs without a terminal, so there is none to open. Work with it in the dashboard.`);
      const argv = daemonArgv();
      return { argv: [argv[0]!, argv.at(-1)!, "attach", name, "--on", instanceId, "--space", space] };
    },
    async stopAgent(space: string, lifecycleUid: string, order?: StopOrder): Promise<void> {
      const select = () => selectRunningAgent(live.get(space), lifecycleUid, order), look = order && lastLook(select);
      const { local, child, target: selected, name, instanceId, networkStop } = await select();
      if (accessUnconfirmed(local)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", SPACE_ACCESS_ACTION_REFUSAL, { native: { code: "SPACE_ACCESS_UNCONFIRMED" } });
      if (live.get(space) !== local || local.child !== child || local.stopping || local.view.instanceId !== selected.instanceId || held(child) || !childIsLive(child)) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager changed before Stop was sent.");
      // Retained Managers and agents outside local custody use the original route. Never replay an unanswered request.
      if (networkStop) return withIdpSessionDir(home, async () => {
        const target = await resolveControlTarget({ space }, "control-caller-admin", instanceId, { onRefusal: "throw" });
        if (live.get(space) !== local || local.child !== child || local.stopping || held(child) || accessUnconfirmed(local) || local.view.instanceId !== instanceId)
          throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager changed before Stop was sent.");
        const reply = await askManager({ versionSkew: text => text, roster: async () => [] }, space, target.server, "stop", { name, graceful: true }, target.auth, target.auth.bearer ? "owner" : "any", undefined, { instanceId, expectedTarget: { id: selected.id, lifecycleUid }, ...(look && { journal: look.journal }) });
        if (!reply.ok) throw look?.found() ?? managerFailure(reply, "agent stop", { space, managerInstanceId: instanceId, agent: name });
        if ((reply.data as { stopped?: boolean } | undefined)?.stopped !== true)
          throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The Manager did not confirm that it stopped the agent. Check the agent list before trying again.");
      });
      const stopped = await stopHostedAgent(child, selected).catch(() => {
        throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The Manager did not confirm that it stopped the agent. Check the agent list before trying again.");
      });
      if (!stopped) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager could not verify the selected running agent and its sign-in.");
      if (local.child === child) local.agents = undefined;
    },
  };
}

type ManagerWriteObserver = { failed: ObserveWrite; wrote?: (folder: string) => void };

function observedCleanupWrites(home: string, space: string, observe?: ObserveWrite) {
  const file = managerCleanupFile(home, space);
  return {
    file,
    saveCleanup: (record: Parameters<typeof writeManagerCleanup>[1]) =>
      observeWrite(observe, dirname(file), () => writeManagerCleanup(home, record)),
    remove: (path: string) => observeWrite(observe, dirname(path), () => rmSync(path, { force: true })),
  };
}

function hostedLogWriter(l: Live, root: string, append: (text: string) => void, notify: () => void, writes?: ManagerWriteObserver) {
  return (text: string) => {
    const previous = l.view.logError;
    let message: string | undefined;
    let failed = false;
    let failure: unknown;
    try { append(text); }
    catch (error) {
      failed = true;
      failure = error;
      message = isDiskFull(error)
        ? "the hosted Manager log could not be written because the disk is full; free space and it is written again"
        : "the hosted Manager log could not be written; inspect its private state directory";
    }
    if (message !== previous) l.view = { ...l.view, logError: message };
    if (failed) writes?.failed(failure, root);
    else if (previous !== undefined) writes?.wrote?.(root);
    if (message !== previous) notify();
  };
}

function managerLaunchEnv(version: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") || ["COTAL_HOME", "COTAL_SKIP_CONNECTOR_SEED", "COTAL_TELEMETRY"].includes(key)));
  // The native service does not inherit the updater's environment. Delegate only from the
  // verified journal for this generation, so boot can materialize connectors under its closure.
  const recovery = readUpdateRecovery();
  if (recovery?.phase === "verified-ready" && recovery.installed === version && recovery.owner && liveUpdateClosureOwner(recovery)) {
    env.COTAL_UPDATE_CLOSURE_OWNER = String(recovery.owner.pid);
    env.COTAL_UPDATE_CLOSURE_NONCE = recovery.owner.nonce;
    env.COTAL_UPDATE_CLOSURE_START = recovery.owner.start;
    env.COTAL_UPDATE_CLOSURE_TRANSACTION = "1";
  }
  return env;
}

/** False while the saved sign-ins can't be read: nobody knows then that one is missing. */
function signInMissing(home: string, idpUrl: string): boolean {
  try { return !loadIdpSession(home, idpUrl); } catch { return false; }
}

function cleanupRemedyForSpace(home: string, space: string, instanceId: string | undefined, idpUrl?: string): string {
  const entry = findMesh(space);
  const idp = idpUrl ?? entry?.userAuth?.idp.url;
  if (idp && signInMissing(home, idp)) {
    return `run \`${loginRecoveryCommand(idp)}\`, then retry \`cotal daemon service-disconnect --space ${space}\``;
  }
  if (!entry) {
    return `sign in and run \`cotal sync\` to restore ${space}'s registration, then retry \`cotal daemon service-disconnect --space ${space}\``;
  }
  return instanceId
    ? `inspect the registration, then run \`cotal endpoint deregister manager ${instanceId} --space ${space} --yes\``
    : `inspect the recorded Manager identity for ${space}, then remove its registration with \`cotal endpoint deregister manager <instance-id> --space ${space} --yes\``;
}

function logoutSessionRemedy(idpUrl: string): string {
  const localCmd = idpUrl === COTAL_CLOUD_IDP ? "cotal logout --local" : `cotal logout --idp ${idpUrl} --local`;
  const retryCmd = idpUrl === COTAL_CLOUD_IDP ? "cotal logout" : `cotal logout --idp ${idpUrl}`;
  return `run \`${localCmd}\` to stop local hosting and clear this computer's login (remote Manager registrations stay until removed in the dashboard), or run \`${loginRecoveryCommand(idpUrl)}\` and retry \`${retryCmd}\``;
}

async function preflightHostedDisconnect(input: {
  home: string;
  space: string;
  local?: boolean;
  live: ReadonlyMap<string, Live>;
  recordError: (space: string) => string | undefined;
  status: (space: string) => HostedManager;
  command: (text: string) => string;
}): Promise<void> {
  const { home, space, local = false, live, recordError, status, command } = input;
  const invalid = recordError(space);
  if (invalid) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", invalid, command(`run \`cotal daemon setup --space ${space}\` to repair its hosting records`));
  const l = live.get(space);
  if (l?.starting) await l.starting;
  const view = status(space);
  let cleanup = readManagerCleanup(home, space);
  let instanceId = view.instanceId ?? cleanup?.instanceId;
  try {
    instanceId = loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space) ?? instanceId;
  } catch {
    throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "the recorded Manager identity could not be read; its registration may be left behind", command(cleanupRemedyForSpace(home, space, instanceId)));
  }
  if (local || view.agentsLeft) return;
  if (view.registrationCleanup === "unknown" || cleanup?.phase === "unknown") {
    throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager registration removal is unconfirmed; no automatic request was repeated", command(cleanupRemedyForSpace(home, space, view.instanceId ?? cleanup?.instanceId)));
  }
  if (!instanceId) return;
  if (!cleanup) {
    const entry = findMesh(space);
    if (!entry || entry.mode !== "user" || !entry.userAuth) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager registration is left behind; its original cleanup authority is unavailable", command(cleanupRemedyForSpace(home, space, instanceId)));
    const storeIdentity = workspaceSecretStore(entry.root).identity;
    if (storeIdentity.kind !== "fs") throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager cleanup requires its original filesystem store identity", command(cleanupRemedyForSpace(home, space, instanceId, entry.userAuth.idp.url)));
    cleanup = { version: 1, space, root: entry.root, provider: entry.userAuth.provider, storeIdentity, instanceId, phase: "pending" };
  }
  if (cleanup.instanceId && cleanup.instanceId !== instanceId) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager cleanup identity differs from its recorded instance", command(cleanupRemedyForSpace(home, space, instanceId)));
  try { validateManagerCleanupAuthority(cleanup); }
  catch { throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager registration cleanup is pending; its original authority is unavailable or changed", command(cleanupRemedyForSpace(home, space, instanceId))); }
  const provider = registry.has("auth-provider", cleanup.provider) ? registry.resolve<AuthProvider>("auth-provider", cleanup.provider) : undefined;
  if (!provider?.deregisterEndpoint) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager registration cleanup is pending; guarded removal is unsupported for its recorded provider", command(cleanupRemedyForSpace(home, space, instanceId)));
  let resolvedIdp: string | undefined;
  try {
    const { idpUrl } = await preflightManagerAuthorityRoute(workspaceSecretStore(cleanup.root), userAuthStateDir(cleanup.root, space, { readOnly: true }), space);
    resolvedIdp = idpUrl;
    const session = loadIdpSession(home, idpUrl);
    if (!session) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", `not signed in to ${idpUrl}; Manager registration cleanup requires an active sign-in`, command(logoutSessionRemedy(idpUrl)));
    await fetchIdpJwt(idpUrl, session.token);
  } catch (error) {
    if (error instanceof HostedManagerRefusal) throw error;
    if (error instanceof IdpSessionRejectedError && resolvedIdp) {
      throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", `your session at ${resolvedIdp} has expired or been revoked; Manager registration cleanup requires an active sign-in`, command(logoutSessionRemedy(resolvedIdp)));
    }
    if (resolvedIdp) {
      const localCmd = resolvedIdp === COTAL_CLOUD_IDP ? "cotal logout --local" : `cotal logout --idp ${resolvedIdp} --local`;
      throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", `could not reach ${resolvedIdp} to verify your session for Manager registration cleanup`, command(`check connectivity and retry, or run \`${localCmd}\` to stop local hosting and clear this computer's login without contacting the provider`));
    }
    throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "Manager registration cleanup authority could not be verified before sign-out", command(cleanupRemedyForSpace(home, space, instanceId)));
  }
}

/** The view a disconnect holds for a space with no live entry. The instance a saved refusal names is not a source of one: only the
 *  identity file, a Manager that reported ready, or the cleanup record's own instance may name the registration to remove. */
function withoutInstance({ instanceId: _, ...view }: HostedManager): HostedManager {
  return view;
}

/** What a local disconnect left at the space: the instance when it is known, or only that a registration may exist. */
type SkippedRegistration = { skippedRemoteInstanceId?: string; registrationMayStay?: true };

function skippedRegistration(instanceId: string | undefined, recorded: boolean): SkippedRegistration | undefined {
  if (instanceId) return { skippedRemoteInstanceId: instanceId };
  return recorded ? { registrationMayStay: true } : undefined;
}

async function deregisterHostedManagerInstance(input: {
  home: string;
  space: string;
  instanceId: string;
  held: Live;
  limit?: AbortSignal;
  incomplete: (reason: string) => never;
  refuse: (held: Live, reason: string, next: string) => void;
  remedy: () => string;
  markAuthMissing: (idpUrl: string | undefined) => void;
  saveCleanup: (record: Parameters<typeof writeManagerCleanup>[1]) => void;
  removeCleanup: () => void;
}): Promise<void> {
  const { home, space, instanceId, held, limit, incomplete, refuse, remedy, markAuthMissing, saveCleanup, removeCleanup } = input;
  held.view = { ...held.view, instanceId };
  let cleanup = readManagerCleanup(home, space);
  if (!cleanup) {
    const entry = findMesh(space);
    if (!entry || entry.mode !== "user" || !entry.userAuth) return incomplete("Manager registration is left behind; its original cleanup authority is unavailable");
    const storeIdentity = workspaceSecretStore(entry.root).identity;
    if (storeIdentity.kind !== "fs") return incomplete("Manager cleanup requires its original filesystem store identity");
    cleanup = { version: 1, space, root: entry.root, provider: entry.userAuth.provider, storeIdentity, instanceId, phase: "pending" };
  }
  if (cleanup.instanceId === undefined) cleanup = { ...cleanup, instanceId };
  if (cleanup.instanceId !== instanceId) return incomplete(STALE_MANAGER_CLEANUP);
  if (cleanup.phase === "unknown") return incomplete("Manager registration removal is unconfirmed; no automatic request was repeated");
  cleanup = { ...cleanup, phase: "pending" };
  saveCleanup(cleanup);
  held.view = { ...held.view, state: "stopped", registrationCleanup: "pending" };
  try { validateManagerCleanupAuthority(cleanup); }
  catch { return incomplete("Manager registration cleanup is pending; its original authority is unavailable or changed"); }
  const provider = registry.has("auth-provider", cleanup.provider) ? registry.resolve<AuthProvider>("auth-provider", cleanup.provider) : undefined;
  if (!provider?.deregisterEndpoint) return incomplete("Manager registration cleanup is pending; guarded removal is unsupported for its recorded provider");
  const deregister = provider.deregisterEndpoint.bind(provider);
  const request = { v: 1, kind: "endpoint-deregister", space, endpoint: "manager", instanceId } as const;
  // A process death or lost response after this write is an unknown outcome on restart.
  saveCleanup({ ...cleanup, phase: "unknown" });
  held.view = { ...held.view, registrationCleanup: "unknown" };
  refuse(held, "Manager registration removal is unconfirmed", remedy());
  let result;
  try {
    result = parseRemoteEndpointDeregisterResult(await within(limit, () => withIdpSessionDir(home, () => deregister({
      store: workspaceSecretStore(cleanup.root), dir: userAuthStateDir(cleanup.root, space, { readOnly: true }), request,
    }))), request);
  } catch (error) {
    if (isCommandFailure(error) && error.outcome === "refused") {
      saveCleanup({ ...cleanup, phase: "pending" });
      held.view = { ...held.view, registrationCleanup: "pending" };
      if (error.code === "AUTH_REQUIRED") {
        let knownIdpUrl: string | undefined;
        try {
          knownIdpUrl = (await preflightManagerAuthorityRoute(workspaceSecretStore(cleanup.root), userAuthStateDir(cleanup.root, space, { readOnly: true }), space)).idpUrl;
        } catch { knownIdpUrl = findMesh(space)?.userAuth?.idp.url; }
        markAuthMissing(knownIdpUrl);
      }
    }
    return incomplete(`Manager registration is left behind; guarded removal did not confirm its deletion: ${safeDiagnostic(error instanceof Error ? error.message : String(error)).slice(0, 400)}`);
  }
  if (result.state === "unknown") return incomplete(`Manager registration removal is unconfirmed: ${result.condition}; no automatic request will be repeated`);
  if (result.state !== "removed" && result.condition !== "not-registered") {
    saveCleanup({ ...cleanup, phase: "pending" });
    held.view = { ...held.view, registrationCleanup: "pending" };
    incomplete(`Manager registration is left behind; guarded removal refused: ${result.condition}`);
  }
  removeCleanup();
  held.view = { ...held.view, registrationCleanup: undefined };
}

/** Why `space` cannot be reached. The loss itself is the Manager's own grade; the mesh record only
 *  tells no internet from a space that is not answering, so a record that cannot be read still
 *  leaves the loss to report, with the reason it could not be told apart. */
async function describeLoss(space: string): Promise<ManagerConnection> {
  try {
    const server = findMesh(space)?.server;
    if (!server) throw new Error("no mesh record names its server");
    return await lostConnection(server);
  } catch (error) {
    return { state: "unreachable", reason: `the space is not answering, and its address could not be checked: ${safeDiagnostic(error instanceof Error ? error.message : String(error)).slice(0, 300)}` };
  }
}

/** The Manager's own grade of its serve connection. A Manager that came up and then lost it reports
 *  why. Once it reconnects the problem clears, and a Manager a failed status probe left `starting`
 *  is read again until it answers. */
async function observeConnection(l: Live, child: ManagerChild, current: () => boolean, describeLoss: (space: string) => Promise<ManagerConnection>, refresh: (space: string) => Promise<HostedManager>, notify: () => void): Promise<void> {
  if (l.starting || !l.view.instanceId) return;
  let bound: boolean;
  // A Manager built before this question does not answer it, which says nothing about its connection.
  try { bound = await readServeBound(child); } catch { return; }
  if (!current()) return;
  if (bound) {
    l.unboundSamples = 0;
    if (l.view.connection) {
      console.log(`machine daemon: the hosted Manager for ${l.view.space} is connected again`);
      l.view = { ...l.view, connection: undefined };
      notify();
    }
    // A status read that failed during a loss, or just after it while the space's exchange was not
    // back yet, leaves `starting`. While the app only watches, nothing else reads again. Each read
    // dials the space, so the first comes at once and later ones wait longer, up to 30 s.
    if (l.view.state !== "starting") { l.rereadWait = undefined; l.rereadAt = undefined; return; }
    if (Date.now() < (l.rereadAt ?? 0)) return;
    l.rereadWait = Math.min(30_000, (l.rereadWait ?? 2500) * 2);
    l.rereadAt = Date.now() + l.rereadWait;
    void refresh(l.view.space).catch(() => {});
    return;
  }
  l.rereadWait = undefined; l.rereadAt = undefined;
  // One unbound check can be a re-dial already under way; a loss is two checks in a row.
  l.unboundSamples = (l.unboundSamples ?? 0) + 1;
  if (l.unboundSamples < 2) return;
  const connection = await describeLoss(l.view.space);
  if (!current() || l.starting) return;
  const known = l.view.connection;
  if (known?.state === connection.state && known.reason === connection.reason) return;
  l.view = { ...l.view, connection };
  // The service's log is bounded. A lookup that fails with a different code each time changes only
  // the reason, which the feed carries, so the log gets one line per loss and per change of state.
  if (known?.state !== connection.state) console.log(`machine daemon: the hosted Manager for ${l.view.space} lost its connection (${connection.state}): ${connection.reason}`);
  notify();
}

function hostedRecordError(home: string, space: string, refusal: string): string | undefined {
  try { readManagerCleanup(home, space); } catch { return `invalid hosted Manager cleanup record: ${managerCleanupFile(home, space)}`; }
  for (const file of [daemonManagerIntentFile(space, home), refusal]) {
    if (!existsSync(file)) continue;
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { space?: unknown; v?: unknown; state?: unknown };
      if (!saved || saved.space !== space || (file === refusal ? saved.state !== "refused" : saved.v !== 1)) throw new Error("invalid record");
    } catch { return `invalid hosted Manager record: ${file}`; }
  }
}

function replacedGenerationNext(installed: string, space: string, home: string, daemonHome: string | undefined): string {
  const paths = daemonHome === undefined ? daemonPaths(process.env, home) : daemonPathsFor(daemonHome);
  if (daemonStartedByOwnedService(paths, daemonHome).state === "owned")
    return `the verified recorded native service will activate installed CLI ${installed} automatically after all hosted seats stop; read \`cotal daemon status --space ${space}\``;
  if (existsSync(unitReceiptFile(paths))) {
    let evidence: string;
    try {
      const identity = installedDaemonIdentity(paths, daemonHome);
      evidence = identity.same ? "the recorded service has no verified native launch marker" : "the recorded service points to another installation";
    } catch {
      evidence = "the recorded service source could not be verified";
    }
    return `${evidence}, so this daemon cannot activate itself; run \`cotal daemon setup --space ${space}\` from the installed CLI to verify the recorded service and restart it`;
  }
  return `no recorded native service can activate this foreground daemon; explicitly stop the running foreground daemon, then run \`cotal daemon serve\` from the installed CLI`;
}

async function observeAdoptedManager(l: Live, instanceId: string, probe: (l: Live, instanceId: string) => Promise<{ ok: boolean; data?: unknown }>, closed: () => boolean, refusalFile: (space: string) => string, observe: (l: Live) => void): Promise<void> {
  const selected = l.child;
  const reply = await probe(l, instanceId);
  if (l.child !== selected || l.stopping || closed()) return;
  if (reply.ok) {
    rmSync(refusalFile(l.view.space), { force: true });
    l.startupFailure = undefined; l.exits = undefined; l.unitUnconfirmedSince = undefined;
    l.accessObservation = undefined; l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
  }
  observe(l);
}

function connectorMismatchRepair(version: string, writer: ConnectorWriter) {
  let task: Promise<string | undefined> | undefined;
  return () => {
    if (task) return task;
    const mismatch = hostedAppConnectorMismatch(version);
    if (!mismatch) return;
    task = writer.repair(() => hostedAppConnectorMismatch(version) !== undefined)
      .then(() => hostedAppConnectorMismatch(version), error => {
        const remaining = hostedAppConnectorMismatch(version);
        if (remaining) return `${remaining} Automatic connector repair failed: ${error instanceof Error ? error.message : String(error)}`;
      })
      .finally(() => { task = undefined; });
    return task;
  };
}

export function createHostedManagers(home = homeCotalDir(), version = installedGenerationVersion(), daemonHome?: string, onChange?: () => void, writes?: ManagerWriteObserver, independentUnits?: DaemonPaths, control?: ManagerControl) {
  const notify = () => { try { onChange?.(); } catch {} };
  const { generationCall, isRateLimited, closeProbeSession, stopChild, stopChildCooperative, spaces } = hostedManagerChildren({ home, notify });
  const homeArg = daemonHome === undefined ? undefined : /^[A-Za-z0-9_./-]+$/.test(daemonHome) ? daemonHome : JSON.stringify(daemonHome);
  const command = (text: string) => homeArg === undefined ? text : text.replace(/cotal daemon (setup|status|login|serve|service-disconnect|repair)\b(?! --daemon-home)/g, (match) => `${match} --daemon-home ${homeArg}`);
  // One connector writer at a time: a repair waits for a running reconcile, and a start waits for the repair.
  // An account's repair holds back only its own spaces' starts (`connector-writer.ts`).
  const writer = connectorWriter({ reconcile: () => reconcileHostedConnectors(version), repair: () => repairInstalledConnectors(version) });
  const repairMismatch = connectorMismatchRepair(version, writer);
  const repairConnectors = (): Promise<void> => writer.repair();
  const repairConnectorsFor = (spaces: readonly string[]): Promise<void> => accountConnectorRepair(writer, spaces);
  const retainAppRuntime = programCopies(home);
  const live = new Map<string, Live>();
  const blockedUnits = new Map<string, string>();
  let attachingUnits: Promise<void> | undefined;
  let adoptionRetry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let generationPending = false;
  let handoffPending = false;
  const program = (): Promise<string[]> => managerProgram(!!independentUnits, retainAppRuntime);
  const ahead = firstStart(() => !closed && !generationPending && !live.size, () => writer.reconcile(), program);
  let generationPrepared = false;
  let workflowHoldOwner: string | undefined;
  let serviceHoldOwner: string | undefined;
  let generationTask = Promise.resolve();
  const generationOwners = new Set<string>();
  const generationReleases = new Set<string>();
  let generationAcquisitions = 0;
  const queueGeneration = (operation: () => Promise<void>): Promise<void> => {
    const task = generationTask.then(operation);
    generationTask = task.catch(() => {});
    return task;
  };
  const generationAttempts = new Map<ManagerChild, string>();
  // An attempt ended by its Manager's answer or its verified exit: recompute, keeping holds of live owners.
  const settleGeneration = (): void => {
    if (!retries.serviceWide() && generationOwners.size === 0) { generationReleases.clear(); workflowHoldOwner = serviceHoldOwner = undefined; }
    resumeGenerationActivity();
  };
  const retries = generationRetries(generationAttempts, generationCall, queueGeneration, child => [...live.values()].find(l => l.child === child)?.view.space,
    error => safeDiagnostic(error instanceof Error ? error.message : String(error)), () => settleGeneration());
  const resumeGenerationActivity = () => {
    // A live owner's restart, workflow hold or service hold holds starts until that owner releases it or
    // ends, whatever its attempts do. A released owner leaves this set; its unconfirmed rollbacks count
    // through the retries until they settle.
    generationPending = handoffPending || generationOwners.size !== 0 || generationPrepared || retries.serviceWide() || generationAcquisitions !== 0 || serviceHoldOwner !== undefined;
    if (!generationPending) for (const l of live.values()) {
      if (!l.child && !l.starting && !l.timer && l.view.state === "restarting") schedule(l);
      else if (l.child && !l.healthTimer && !l.healthTask) observe(l); // Another space's Manager settling must not put off a check that is due.
    }
  };
  const abortGenerationRestart = (owner: string): Promise<void> => queueGeneration(async () => {
    if (!generationOwners.delete(owner) && !generationReleases.has(owner)) return;
    if (generationOwners.size !== 0) return;
    generationReleases.add(owner);
    generationPrepared = false;
    let failed: unknown;
    for (const [child, attemptId] of generationAttempts) {
      try { await generationCall(child, attemptId, "abort"); retries.settle(child, attemptId); }
      catch (error) { retries.keep(child, attemptId, error); failed ??= error; }
    }
    if (failed !== undefined) throw failed;
    generationReleases.clear();
    workflowHoldOwner = undefined;
    serviceHoldOwner = undefined;
    resumeGenerationActivity();
  });
  const rollbackGeneration = async (owner: string, error: unknown): Promise<never> => {
    for (const [child, attemptId] of generationAttempts) {
      try { await generationCall(child, attemptId, "abort"); retries.settle(child, attemptId); }
      catch (failure) { retries.keep(child, attemptId, failure); }
    }
    // A kept rollback still holds the service; its retry ends the owner's part, as a later abort would.
    generationOwners.delete(owner);
    if (retries.serviceWide()) generationReleases.add(owner);
    workflowHoldOwner = undefined;
    serviceHoldOwner = undefined;
    resumeGenerationActivity();
    if (error instanceof HostedWorkflowsActive) throw new HostedManagerRefusal("GENERATION_PENDING", error.message, error.message);
    throw error;
  };
  // The last ended owner's release clears the prepared set before any rollback, so no surviving path
  // acts on it; its unconfirmed rollbacks then hold only their own Manager and are asked again.
  const releaseEndedOwner = (owner: string): Promise<void> => abortGenerationRestart(owner).catch(() => queueGeneration(async () => {
    generationReleases.delete(owner);
    if (generationOwners.size !== 0 || generationReleases.size !== 0) return;
    retries.release();
    workflowHoldOwner = serviceHoldOwner = undefined;
    resumeGenerationActivity();
  }));
  const generationReaper = reapGenerationOwners(() => new Set([...generationOwners, ...generationReleases]), releaseEndedOwner,
    owner => owner !== serviceHoldOwner || managerAdmissionFree(home, daemonHome), () => closed);
  const refusalFile = (space: string) => join(home, "daemon", spaceSegment(space), "manager-refusal.json");
  const recordError = (space: string) => hostedRecordError(home, space, refusalFile(space));
  const persistRefusal = (l: Live) => {
    const file = refusalFile(l.view.space), directory = dirname(file);
    observeWrite(writes?.failed, directory, () => { mkSecretDir(directory); writeSecretFileAtomic(file, JSON.stringify({ ...l.view, startupFailure: l.startupFailure })); });
  };
  const refuse = (l: Live, reason: string, next: string, code?: ManagerStartFailureCode, deferredWindowsTarget?: string) => {
    reason = safeDiagnostic(reason).slice(0, 1500);
    l.startupFailure = code;
    l.deferredWindowsTarget = deferredWindowsTarget; l.registersAgain = undefined;
    l.view = { ...l.view, state: "refused", startupPhase: undefined, connection: undefined, reason, lastRefusal: reason, next, refusedInstance: code === "permission-denied" ? l.view.refusedInstance : undefined };
    persistRefusal(l);
    notify();
    return l.view;
  };
  const status = (space: string): HostedManager => hostedManagerStatus(space, rawStatus(space), live.get(space), home, startupFailure, command, closed || generationPending);
  const cleanupRemedy = (space: string, instanceId: string | undefined, idpUrl?: string): string => cleanupRemedyForSpace(home, space, instanceId, idpUrl);
  const rawStatus = (space: string): HostedManager => {
    const current = live.get(space);
    const invalid = recordError(space);
    if (invalid) return { ...(current?.view ?? { space, restarts: 0 }), pid: current?.child?.pid, state: "refused", startupPhase: undefined, reason: invalid, lastRefusal: invalid, next: `run \`cotal daemon setup --space ${space}\` to repair its hosting records` };
    if (current) return { ...current.view, ...moveNote(current), ...(current.seatHoldUnconfirmed ? { reason: SEAT_HOLD_UNCONFIRMED } : {}), startupPhase: current.stopping || closed || generationPending || current.view.state === "refused" ? undefined : current.view.startupPhase, pid: current.child?.pid, startup: current.view.state === "starting" ? current.startup?.status() : undefined };
    const cleanup = readManagerCleanup(home, space);
    const savedRefusal = existsSync(refusalFile(space)) ? readRefusal(space) : undefined;
    if (savedRefusal?.startupFailure === "manager-cleanup-repair-required") return { ...savedRefusal, startupFailure: undefined, pid: undefined };
    if (cleanup && cleanup.phase !== "hosted") return {
      space, restarts: 0, instanceId: cleanup.instanceId,
      state: cleanup.phase === "unknown" ? "refused" : "stopped", registrationCleanup: cleanup.phase,
      reason: cleanup.phase === "unknown" ? "Manager registration removal is unconfirmed; no automatic request will be repeated" : "Manager stopped here; registration cleanup pending",
      next: cleanupRemedy(space, cleanup.instanceId),
    };
    if (savedRefusal) {
      const { startupFailure: _, ...saved } = savedRefusal;
      if (saved.space === space && saved.state === "refused") return { ...saved, pid: undefined };
      throw new Error("invalid hosted Manager refusal record");
    }
    return { space, state: "stopped", restarts: 0 };
  };
  const readRefusal = (space: string) => JSON.parse(readFileSync(refusalFile(space), "utf8")) as HostedManager & { startupFailure?: unknown };
  const startupFailure = (space: string): ManagerStartFailureCode | undefined => {
    if (recordError(space)) return "local-state-error";
    const current = live.get(space);
    if (current?.startupFailure === "manager-cleanup-repair-required") return current.startupFailure;
    if (current) return current.view.state === "answering" || current.stopping ? undefined : current.startupFailure;
    if (existsSync(refusalFile(space))) {
      const { startupFailure } = readRefusal(space);
      if (isManagerStartFailureCode(startupFailure)) return startupFailure;
    }
    if (readManagerCleanup(home, space)?.phase === "unknown") return "local-state-error";
  };
  const openProbeSession = async (l: Live, child: ManagerChild, selected: string): Promise<ProbeSession> => {
    if (l.exchangeFailedUntil !== undefined && Date.now() < l.exchangeFailedUntil) {
      throw l.lastExchangeError ?? new Error("hosted Manager status exchange failed recently; retrying after backoff");
    }
    let nc: Awaited<ReturnType<ReturnType<typeof dialerFor>>> | undefined;
    try {
      const target = await withIdpSessionDir(home, () => resolveControlTarget({ space: l.view.space }, "control-caller-privileged", selected, { onRefusal: "throw", readOnly: true }));
      const who = controlCaller(target.auth);
      if ("refusal" in who) throw new Error(who.refusal);
      let connectOpts: Record<string, unknown> = {};
      nc = await dialWithRetry(() => {
        connectOpts = standaloneConnectOpts(target.auth.creds ? { creds: target.auth.creds, tls: target.auth.tls === true } : target.auth.bearer ? { bearer: target.auth.bearer, sentinelCreds: target.auth.sentinelCreds, tls: target.auth.tls === true } : { tls: target.auth.tls === true });
        return dialerFor(target.server)({ servers: target.server, ...connectOpts, timeout: DIAL_TIMEOUT_MS, maxReconnectAttempts: 0 });
      }).catch((e: unknown) => {
        if (!(e instanceof DialNotAdmitted)) throw e;
        throw notAdmittedRefusal(e, `manager instance ${selected}`, "nothing was sent to the manager", { space: l.view.space, managerInstanceId: selected }, target.auth.bearer !== undefined);
      });
      const caller = target.auth.bearer !== undefined && target.auth.managerInstanceId !== undefined
        ? await issuedUserCaller(nc, l.view.space, String(connectOpts.name), who.caller)
        : who.caller;
      const token = target.auth.bearer ?? jwtFromCreds(target.auth.creds ?? "");
      let expiresAtMs = Date.now() + 300_000;
      if (token) {
        try {
          const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
          if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) expiresAtMs = payload.exp * 1000;
        } catch {}
      }
      if (closed || l.stopping || l.child !== child || (l.view.instanceId !== undefined && l.view.instanceId !== selected)) {
        void drainAndClose(nc, 2000).catch(() => {});
        throw new Error("the hosted Manager changed or stopped while opening its control session");
      }
      const session: ProbeSession = { child, instanceId: selected, nc, caller, expiresAtMs };
      l.exchangeFailedUntil = l.lastExchangeError = undefined;
      l.probeSession = session;
      void nc.closed().then(() => { if (l.probeSession === session) l.probeSession = undefined; });
      return session;
    } catch (error) {
      if (nc) void drainAndClose(nc, 2000).catch(() => {});
      l.exchangeFailedUntil = Date.now() + 5000;
      l.lastExchangeError = error;
      throw error;
    }
  };
  const probeOnce = async (l: Live, selected: string) => {
    const child = l.child;
    if (!child) return { ok: false as const, error: "the hosted Manager is not running" };
    let session = l.probeSession;
    if (session && (session.child !== child || session.instanceId !== selected || session.nc.isClosed() || Date.now() + 30_000 >= session.expiresAtMs)) {
      closeProbeSession(l, session);
      session = undefined;
    }
    if (!session) {
      session = await (l.probeOpening ??= openProbeSession(l, child, selected).finally(() => { l.probeOpening = undefined; }));
    }
    try {
      const service = await resolveService(session.nc, l.view.space, BASELINE_LIFECYCLE_ENDPOINT, session.caller, { deadlineMs: 10_000, commands: ["status"], instanceId: selected });
      const r = await invokeRepairingSplit(session.nc, l.view.space, service, "status", undefined, { deadlineMs: 3000, id: randomUUID() });
      if (r.reply.ok !== true) {
        closeProbeSession(l, session);
        return { ok: false as const, error: controlReplyFrom(r.reply).error ?? "the hosted Manager did not answer status" };
      }
      return { ok: true as const, data: r.reply.data };
    } catch (error) {
      if (!unansweredRequest(error) || session.nc.isClosed()) {
        closeProbeSession(l, session);
        l.exchangeFailedUntil = Date.now() + 5000;
        l.lastExchangeError = error;
      }
      const brokerStatusDenied = error instanceof EpEnvelopeError && error.code === "permission-denied" && error.outcome === "not-executed"
        && error.message.startsWith("the call for manager.status was REFUSED BY THE BROKER,");
      return { ok: false as const, brokerStatusDenied, error: epRailFailure(controlClient, error, { instanceId: selected }).error ?? (error instanceof Error ? error.message : String(error)) };
    }
  };
  /** Every status request this daemon sends one Manager goes through here, one at a time: the poll of the account, a start request and the idle mover share one request instead of counting twice at the Manager. */
  const probe = (l: Live, selected: string): ReturnType<typeof probeOnce> => {
    const child = l.child;
    return child ? singleFlight(l, child, selected, () => probeOnce(l, selected)) : probeOnce(l, selected);
  };
  const refresh = async (space: string): Promise<HostedManager> => {
    if (attachingUnits && !live.get(space)?.child) await attachingUnits; // An agent host that ran before this service is known only then.
    const l = live.get(space);
    if (handoffPending && l?.child) return { ...status(space), state: "starting", reason: "an installed generation transition is pending", next: command(`wait for activation or read \`cotal daemon status --space ${space}\``) };
    if (!l?.child || !l.view.instanceId || l.stopping || l.starting || recordError(space)) return status(space);
    return l.refreshing ??= (async () => {
      const child = l.child!, selected = l.view.instanceId!, before = l.view.state;
      const beforeAccess = accessUnconfirmed(l);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        // This includes caller issuance, broker admission and contract resolution, not only status.
        const reply = await Promise.race([probe(l, selected), new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("the pinned Manager status observation did not complete within 15000ms")), 15_000); })]);
        if (!reply.ok) throw new Error(reply.error ?? "the hosted Manager did not answer status");
        if (l.child === child && !l.stopping && !closed) {
          l.startupFailure = undefined; l.exits = undefined; l.unitUnconfirmedSince = undefined;
          l.accessObservation = undefined; l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
        }
      } catch (error) {
        if (l.child === child && !l.stopping && !closed) refreshFailed(l, child, error, space, beforeAccess, isRateLimited(error));
      } finally { if (deadline) clearTimeout(deadline); }
      // A status read that changed what this Manager reports reaches the live feed too.
      if (l.view.state !== before || accessUnconfirmed(l) !== beforeAccess) notify();
      return status(space);
    })().finally(() => { l.refreshing = undefined; });
  };
  const idleMover = createIdleMover({ version, enabled: independentUnits !== undefined, closed: () => closed, held: () => generationPending, probe, generationCall, attempts: generationAttempts, retries, resume: resumeGenerationActivity,
    stop: stopChild, stopCooperative: stopChildCooperative, launch: l => launch(l), failed: (l, error) => launchFailed(l, error), schedule: l => schedule(l), refresh, notify, root: space => daemonManagerRoot(space, home), intent: space => daemonManagerIntentFile(space, home),
    mismatch: () => repairMismatch(), prerequisites: space => movePrerequisites(home, writer, space), ...hostedMovePorts(home, version),
    reason: error => plainManagerReason(safeDiagnostic(error instanceof Error ? error.message : String(error)), "the replacement could not be prepared").slice(0, 1500) });
  const observe = (l: Live) => {
    if (l.healthTimer) { clearTimeout(l.healthTimer); l.healthTimer = undefined; }
    if (closed || handoffPending || l.stopping || !l.child) return;
    l.healthTimer = setTimeout(() => {
      l.healthTimer = undefined;
      const child = l.child;
      if (!child || l.starting || closed || handoffPending || l.stopping) { observe(l); return; }
      // Reads run under a pending transition. Recovery and the idle mover run only outside one, and not
      // while an attempt on this Manager stands: its rollback is retried on its own schedule.
      const readable = () => !closed && !handoffPending && !l.stopping && l.child === child;
      const current = () => readable() && !generationPending && !generationAttempts.has(child);
      l.healthTask = (async () => {
        try {
          // Parent IPC proves child responsiveness without the daemon obtaining mesh credentials.
          await generationCall(child, randomUUID(), "inspect");
          if (readable()) {
            l.healthFailures = 0;
            try {
              const agents = await readHostedAgents(child);
              if (readable()) {
                const prevKey = l.agents?.state === "read" ? JSON.stringify(l.agents.agents) : l.agents?.state;
                const nextKey = JSON.stringify(agents);
                l.agents = { space: l.view.space, observedAt: new Date().toISOString(), state: "read", agents };
                if (prevKey !== nextKey) notify();
              }
            } catch {
              if (readable()) {
                const prevState = l.agents?.state;
                l.agents = { space: l.view.space, observedAt: new Date().toISOString(), state: "unreadable", message: "Could not read agents for this space." };
                if (prevState !== "unreadable") notify();
              }
            }
            await idleMover(l, child, current);
            if (!readable()) return;
            await observeConnection(l, child, readable, describeLoss, refresh, notify);
          }
        } catch (error) {
          if (!current()) return;
          l.healthFailures = (l.healthFailures ?? 0) + 1;
          ordinaryStarting(l, "the hosted Manager parent IPC probe did not answer", `inspect \`cotal daemon status --space ${l.view.space}\`; restore the Manager connection or stop its seats before running \`cotal daemon setup --space ${l.view.space}\``);
          notify();
          if (l.healthFailures < 3) return;
          const attempt = randomUUID();
          try {
            // The native parent fence confirms no seats and blocks new admission. A failed or
            // unknown inventory never authorizes killing an occupied or unresponsive Manager.
            retries.local(attempt);
            generationAttempts.set(child, attempt);
            const prepared = await generationCall(child, attempt, "prepare");
            if (prepared?.workflowsActive || generationPending || !readable()) return;
            l.view = { ...l.view, state: "restarting" };
            await stopChild(l);
            if (!closed && !generationPending && !l.stopping) schedule(l);
          } catch { /* retain the child and report the failed observation */ }
          finally {
            if (l.child === child) {
              try { await generationCall(child, attempt, "abort"); retries.settle(child, attempt); }
              catch (error) { retries.keep(child, attempt, error); }
            }
          }
        }
      })().finally(() => { l.healthTask = undefined; observe(l); });
      void l.healthTask.catch(() => {});
    }, 5000 + Math.floor(Math.random() * 1000));
    l.healthTimer.unref();
  };
  const schedule = (l: Live) => {
    if (closed || l.stopping || l.view.state === "refused") return;
    l.view = { ...l.view, state: "restarting", pid: l.child?.pid };
    if (generationPending) { notify(); return; }
    l.view = { ...l.view, restarts: l.view.restarts + 1 };
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(l.failures++, 5));
    l.retryAt = Date.now() + delay;
    l.timer = setTimeout(() => {
      l.timer = undefined;
      l.starting = tryLaunch(l);
      void l.starting.catch(() => {});
    }, delay);
    notify();
  };
  const launchFailed = (l: Live, error: unknown): HostedManager => {
    const { space } = l.view;
    if (error instanceof ManagerUnitIdentityTimeout) {
      l.unitUnconfirmedSince ??= Date.now();
      blockedUnits.set(space, error.message);
      l.view = { ...l.view, state: "starting", reason: error.message, next: "The background service will check the same Manager unit again." };
      scheduleAdoptionRetry();
      notify();
      return l.view;
    }
    if (!isDiskFull(error)) return refuse(l, (error as Error).message, `correct the cause and run \`cotal daemon setup --space ${space}\``, managerStartupCode(error));
    l.view = { ...l.view, connection: undefined, reason: diskFullRestartReason };
    writes?.failed(error, writeDirectory(error, dirname(daemonManagerIntentFile(space, home))));
    if (l.view.state !== "refused" && !l.child) schedule(l);
    throw error;
  };
  /** A start that an update holds back goes on when the update lets go (`resumeGenerationActivity`). One that was refused doesn't. */
  const held = (l: Live): HostedManager => { if (l.view.state === "starting") schedule(l); return l.view; };
  const tryLaunch = (l: Live): Promise<HostedManager> => ownStart(l, launch(l).catch((error: unknown) => launchFailed(l, error)));
  async function launch(l: Live): Promise<HostedManager> {
    const space = l.view.space;
    if (closed || generationPending || l.stopping) return held(l);
    if (independentUnits && await attachUnit(space, l)) return l.view;
    l.launched ??= false;
    const entry = findMesh(space);
    if (!entry) return refuse(l, "this space is no longer registered on this machine", `run \`cotal daemon setup --space ${space} --idp <url>\` to discover it again`, "space-unavailable");
    if (entry.mode !== "user" || entry.userAuth?.remote !== true) return refuse(l, "hosted Managers require a registered user-auth participant space", "use `cotal manager start` from the folder that hosts the space", "space-unavailable");
    if (!loadIdpSession(home, entry.userAuth.idp.url)) return refuse(l, "the daemon has no sign-in for this space's provider", `run \`cotal daemon login --idp ${entry.userAuth.idp.url}\`, then \`cotal daemon setup --space ${space}\``, "sign-in-required");
    // However the space stood before, it is on its way from here on.
    l.view = { ...l.view, state: "starting", connection: undefined, reason: undefined, lastRefusal: undefined, refusedInstance: undefined, next: undefined, observedAt: undefined };
    try { await named(l, "connectors", writer.reconcile(space), notify); }
    catch (error) {
      const reason = `${CONNECTOR_SETUP_REFUSAL}: ${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof ReplacedDaemonGeneration) {
        const deferred = deferredWindowsManagerStart(error.installed, daemonHome);
        if (deferred) return refuse(l, deferred.reason, deferred.next, "update-pending", error.installed);
        return refuse(l, reason, replacedGenerationNext(error.installed, space, home, daemonHome), "update-pending");
      }
      refuse(l, ...connectorRefusal(error, reason));
      if (!closed && !l.stopping && !generationPending) {
        const delay = Math.min(300_000, 5000 * 2 ** Math.min(l.failures++, 6));
        l.timer = setTimeout(() => {
          l.timer = undefined;
          if (closed || l.stopping || generationPending) return;
          l.starting = launch(l).catch((cause) => refuse(l, String(cause), `correct the cause and run \`cotal daemon setup --space ${space}\``, managerStartupCode(cause))).finally(() => { l.starting = undefined; });
        }, delay);
        l.timer.unref();
      }
      return { ...l.view };
    }
    if (closed || generationPending || l.stopping) return held(l);
    const cleanupRecovery = recoverHostedManagerCleanup(home, space, l.startupFailure);
    const cleanupRefusal = cleanupRecovery === undefined ? undefined : await cleanupRecovery;
    if (cleanupRefusal !== undefined) return refuse(l, cleanupRefusal, CLEANUP_REPAIR, "manager-cleanup-repair-required");
    if (closed || generationPending || l.stopping) return held(l);
    const cleanupPreparation = prepareHostedManagerCleanup(home, space, entry.root, entry.userAuth.provider);
    if (cleanupPreparation) await cleanupPreparation;
    const root = prepareHostedManagerRoot(home, space);
    const logFile = join(root, "manager.log");
    const append = (text: string) => appendManagerLog(logFile, redactConsoleLinks(safeDiagnostic(text)));
    // Read beside the rest of the start, so a slow service manager is not in front of it.
    const pins = independentUnits && process.platform === "linux" ? linuxSupervisorPins(daemonHome).then(supervisorLaunchArgs) : Promise.resolve([]);
    const repair = repairMismatch();
    if (repair) {
      l.view = { ...l.view, state: "starting", lastRefusal: undefined, reason: undefined, next: undefined, startupPhase: { kind: "connector-repair", startedAt: new Date().toISOString() } };
      notify();
      const mismatch = await repair.finally(() => { l.view = { ...l.view, startupPhase: undefined }; });
      if (!closed && !generationPending && !l.stopping && mismatch) return refuse(l, mismatch, repairConnectorGeneration, "connector-generation-mismatch");
      notify();
    }
    if (closed || generationPending || l.stopping) return held(l);
    const [node, ...argv] = await named(l, "program", program(), notify);
    if (closed || generationPending || l.stopping) return held(l);
    if (!await mayLaunch(l, home, { ended: () => closed || generationPending || l.stopping, refuse, schedule })) return held(l);
    closeProbeSession(l);
    l.exchangeFailedUntil = l.lastExchangeError = undefined;
    l.view = { ...l.view, state: "starting", connection: undefined, agentsLeft: undefined, reason: "waiting for the hosted Manager to initialize and register", next: undefined, observedAt: undefined };
    let nativeReason: string | undefined, nativeCode: ManagerStartFailureCode | undefined;
    let authorityTerminal = false;
    let authorityStatus: number | undefined;
    let authorityDenial: ManagerAuthorityDenialKind | undefined, refusedInstance: string | undefined;
    const stderr = managerStderrTail();
    const env = managerLaunchEnv(version);
    const args = [...argv, "__machine-manager", "--space", space, "--runtime", "pty", "--console-port", "0", "--session-directory", home, "--expected-connector-generation", version, ...(daemonHome !== undefined ? ["--explicit-daemon-home"] : []), ...(l.registersAgain !== undefined ? ["--register-again", l.registersAgain] : [])];
    const session = independentUnits ? loadIdpSession(home, entry.userAuth.idp.url) : undefined;
    const login = session?.sub ? managerLogin(entry.userAuth.idp.url, session.sub, session.token) : undefined;
    const savedBinding = login ? readSavedSpaces(join(home, "daemon", "account-spaces.json")).spaces[space] : undefined;
    const binding = login && { ...login, id: entry.catalogId ?? space, revision: savedBinding?.owner === login.owner ? savedBinding.revision : 0 };
    if (closed || generationPending || l.stopping) return held(l);
    const launched = await launchPinned(beforeLaunch(l, pins), () => closed || generationPending || l.stopping || l.takingBack ? undefined : acquireManagerAdmission(home, daemonHome), (pinArgs): ManagerChild | Promise<ManagerChild> => {
      l.launched = true; l.launchedAt = performance.now(); l.registersAgain = undefined;
      if (independentUnits) writeSecretFileAtomic(daemonManagerIntentFile(space, home), JSON.stringify({ v: 1, space }));
      return independentUnits ? launchManagerUnit(home, space, independentUnits, version, node!, [...args, ...pinArgs], root, { ...env, COTAL_SKIP_CONNECTOR_SEED: "1" }, binding, undefined, control) : spawn(node!, args, {
        cwd: root, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
    });
    if (!launched) return held(l);
    const child: ManagerChild = launched;
    l.child = child;
    const startup = l.startup = new ManagerStartProgress();
    const startupLine = (line: string) => { const clean = managerStartupLine(line); if (clean && startup.line(clean)) notify(); };
    l.view = { ...l.view, pid: child.pid, retained: undefined, managerVersion: child instanceof ManagerUnit ? child.version : undefined };
    let instanceId: string | undefined;
    let ready = false;
    const report = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const frame = message as { kind?: unknown; instanceId?: unknown; reason?: unknown; terminal?: unknown; status?: unknown; code?: unknown; refusal?: unknown; line?: unknown };
      if (frame.kind === "manager-startup-line" && typeof frame.line === "string") startupLine(frame.line);
      if ((frame.kind === "manager-refusal" || frame.kind === "manager-start-failure") && isManagerStartFailureCode(frame.code)) nativeCode = frame.code;
      if (frame.kind === "manager-refusal" && typeof frame.reason === "string") {
        nativeReason = safeDiagnostic(frame.reason).slice(0, 1500);
        authorityTerminal = frame.terminal === true;
        authorityStatus = typeof frame.status === "number" ? frame.status : undefined;
        authorityDenial = managerAuthorityDenialKind(frame.refusal);
        refusedInstance = authorityStatus === 403 && typeof frame.instanceId === "string" ? frame.instanceId : undefined;
        return;
      }
      if (frame.kind === "manager-ready" && frame.instanceId === instanceId && instanceId !== undefined) {
        ready = true;
        if (startup.milestone("The Manager reported ready; verifying its pinned endpoint")) notify();
        l.view = { ...l.view, reason: "the hosted Manager initialized; verifying its pinned endpoint" };
        return;
      }
      if (frame.kind !== "manager-instance" || typeof frame.instanceId !== "string") return;
      try {
        const nextInstanceId = assertLifecycleToken(frame.instanceId, "instanceId");
        if (instanceId !== undefined && instanceId !== nextInstanceId) closeProbeSession(l);
        instanceId = nextInstanceId;
        if (startup.milestone("The Manager reported its instance identity")) notify();
      } catch { /* an invalid frame never selects another instance */ }
    };
    child.on("message", report);
    let ended = false;
    l.exited = new Promise<void>((resolve) => {
      child.once("error", (error) => { closeProbeSession(l); nativeReason = safeDiagnostic(error.message).slice(0, 1500); nativeCode = managerStartupCode(error); ended = true; resolve(); });
      const onExit = (code: number | null, signal: NodeJS.Signals | null, unitStderr?: string) => {
        closeProbeSession(l);
        stdoutLine("", true);
        stderrLine("", true);
        child.stdout?.destroy();
        child.stderr?.destroy();
        ended = true;
        // A verified exit ends this occurrence's attempt. The service recomputes only when that ends the
        // last service-wide attempt; a local attempt's caller schedules its own stopped Manager.
        const attempt = generationAttempts.get(child), wide = retries.serviceWide();
        if (attempt !== undefined) retries.settle(child, attempt, false);
        if (l.child === child) l.child = undefined;
        resolve();
        const tail = code !== 0 ? unitStderr ?? stderr.read() : "";
        const exitReason = managerExitReason(code, signal);
        l.unboundSamples = 0;
        const lastExit = l.stopping && code === 0 ? undefined : tail ? `${exitReason}: ${tail}` : exitReason;
        l.view = { ...l.view, pid: undefined, connection: undefined, lastExit };
        if (!l.child) clearMoveNote(l, notify);
        if (!nativeReason) nativeReason = exitReason;
        if (!l.stopping && !closed && (l.view.state === "answering" || (l.view.state === "starting" && !l.starting))) {
          l.view = { ...l.view, reason: exitReason };
          schedule(l);
        }
        if (wide && !retries.serviceWide()) settleGeneration();
      };
      if (child instanceof ManagerUnit) child.once("exit", onExit);
      else observeChildExit(child, onExit);
    });
    child.stderr?.setEncoding("utf8");
    const logged = hostedLogWriter(l, root, append, notify, writes);
    const stdoutLine = managerLogLines(logged);
    const stderrLine = managerLogLines((line) => {
      logged(line);
      stderr.add(line);
      startupLine(line);
      if (!authorityTerminal && /✗|remote supervision.*refused|the manager did not start/.test(line)) nativeReason = line.slice(0, 1500);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdoutLine(chunk));
    child.stderr?.on("data", (chunk: string) => stderrLine(chunk));
    let last: unknown;
    let statusScopeDenied = false;
    while (!ended && !closed && !l.stopping) {
      try {
        if (child instanceof ManagerUnit && !ready) for (const frame of await child.observations()) report(frame);
        if (instanceId && ready) {
          const selected = instanceId;
          l.view = { ...l.view, instanceId: selected };
          const reply = await probe(l, selected);
          if (reply.ok && !ended && !l.stopping && !closed) {
            const path = daemonManagerIntentFile(space, home);
            const cleanup = readManagerCleanup(home, space);
            if (!cleanup || cleanup.instanceId !== selected) throw new ManagerStartupError("local-state-error", "the answering Manager has no matching durable cleanup identity");
            writeManagerCleanup(home, { ...cleanup, phase: "hosted" });
            writeSecretFileAtomic(path, JSON.stringify({ v: 1, space }));
            rmSync(refusalFile(space), { force: true });
            l.accessObservation = undefined; l.view = { ...l.view, state: "answering", registrationCleanup: undefined, connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
            l.failures = 0; l.exits = undefined; l.unitUnconfirmedSince = undefined; l.startupFailure = undefined; l.startup = undefined; startup.seal();
            try { l.agents = { space, observedAt: new Date().toISOString(), state: "read", agents: await readHostedAgents(child) }; } catch {}
            notify();
            observe(l);
            return { ...l.view };
          }
          last = reply.error;
          if (!reply.ok && "brokerStatusDenied" in reply && reply.brokerStatusDenied) { statusScopeDenied = true; break; }
        }
      } catch (error) {
        last = error;
        if (isDiskFull(error)) writes?.failed(error, writeDirectory(error, dirname(daemonManagerIntentFile(space, home))));
        const reason = isDiskFull(error) ? diskFullRestartReason
          : plainManagerReason(safeDiagnostic(error instanceof Error ? error.message : String(error)), "the hosted Manager did not answer status").slice(0, 1500);
        l.view = isRateLimited(error)
          ? { ...l.view, state: "starting", reason, next: `wait for the CLI connect limit to refill, then run \`cotal daemon status --space ${space}\` again` }
          : { ...l.view, reason, observedAt: new Date().toISOString() };
      }
      if (startup.silent()) break;
      await pause(250);
    }
    startup.seal(); l.startup = undefined;
    if (closed && child instanceof ManagerUnit) return l.view;
    const expired = !statusScopeDenied && !ended && !closed && !l.stopping && startup.silent();
    const deadlineReason = await stopChild(l, expired ? { reason: `The background service stopped the Manager after no startup progress for ${managerStartupSilenceMs / 1000} seconds`, lastLine: startup.lastLine ?? startup.lastEvidence ?? "no startup evidence received", log: logged } : undefined);
    if (deadlineReason && !authorityTerminal) nativeReason = deadlineReason;
    if (closed || l.stopping) return l.view;
    // The pinned status read is in SPAWN_VIEW_READS in packages/core/src/provision-permission-builders.ts.
    if (statusScopeDenied) {
      logged(`${managerStatusScopeRefusal}\n`);
      return refuse(l, managerStatusScopeRefusal, `ask the space owner to grant your CLI actor the spawn scope, then run \`cotal daemon setup --space ${space}\``, "permission-denied");
    }
    const reason = plainManagerReason(safeDiagnostic(nativeReason ?? (last instanceof Error ? last.message : typeof last === "string" ? last : "the Manager exited before answering status")), "the Manager exited before answering status").slice(0, 1500);
    l.startupFailure = nativeCode ?? managerStartupCode(last);
    if (nativeCode === "manager-cleanup-repair-required") return refuse(l, reason, CLEANUP_REPAIR, nativeCode);
    if (authorityTerminal) {
      l.view = { ...l.view, refusedInstance };
      return refuse(l, reason, authorityRefusalNext(space, entry.userAuth.idp.url, { status: authorityStatus, denial: authorityDenial, refusedInstance }), l.startupFailure);
    }
    l.exits = nextExitRun(l.exits, l.startupFailure);
    const connection = nativeCode === "space-unavailable" && !ready && child.exitCode === 1 && child.signalCode === null &&
      await brokerUnavailable(entry.server, entry.tlsRequired === true) ? await describeLoss(space) : undefined;
    if (closed || l.stopping || l.child) return l.view;
    l.view = { ...l.view, reason, connection, next: `read \`cotal daemon status --space ${space}\`; the daemon will retry` };
    schedule(l);
    return { ...l.view };
  }
  /** A Manager looks for agent apps when it is launched. One that runs and found none is launched again, unless that was after `asked`. */
  const start = async (space: string, begun?: () => void, asked = performance.now(), again?: string): Promise<HostedManager> => {
    const started = await startRaw(space, asked, begun, again);
    return isWorkflowUpdateWait(started.reason) ? { ...status(space), reason: started.reason } : status(space);
  };
  const generationPendingRefusal = (space: string) => new HostedManagerRefusal("GENERATION_PENDING", "the daemon is stopping or preparing an installed generation transition", command(`wait for the installed generation transition, then run \`cotal daemon setup --space ${space}\``));
  /** `begun` is called once `disconnect` finds this start and can end it. */
  const startRaw = async (space: string, asked: number, begun: () => void = () => {}, again?: string): Promise<HostedManager> => {
    if (attachingUnits) await attachingUnits;
    if (blockedUnits.has(space)) await retryAdoption();
    if (blockedUnits.has(space)) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", blockedUnits.get(space)!, "The background service will keep the existing Manager registration.");
    if (closed || generationPending) throw generationPendingRefusal(space);
    let l = live.get(space);
    if (!l?.stopTask) clearWithdrawal(home, space, true);
    if (l?.leaveFailed && !l.stopTask) stayHosted(l, daemonManagerIntentFile(space, home), observe);
    if (!l) {
      const previous = status(space);
      // A start attempt does not supersede an unconfirmed deletion. Failed launches
      // must persist the same fence until a successor actually answers.
      l = { view: { space, state: "starting", restarts: 0,
        ...(previous.lastRefusal ? { lastRefusal: previous.lastRefusal } : {}),
        ...(previous.registrationCleanup === "unknown" ? { registrationCleanup: previous.registrationCleanup, instanceId: previous.instanceId } : {}),
      }, stopping: false, failures: 0, startupFailure: startupFailure(space) };
      live.set(space, l);
    }
    if (l.starting) { begun(); return l.starting; }
    if (l.moving && !await awaitMove(l)) {
      ordinaryStarting(l, MOVE_REASON, MOVE_NEXT);
      return { ...l.view };
    }
    if (l.starting) { begun(); return l.starting; }
    if (l.child && l.view.instanceId) {
      try {
        const reply = await probe(l, l.view.instanceId);
        if (!reply.ok) throw new Error(reply.error ?? "the hosted Manager did not answer status");
        if (closed || l.stopping || !l.child) throw new Error("the hosted Manager is stopping");
        writeSecretFileAtomic(daemonManagerIntentFile(space, home), JSON.stringify({ v: 1, space }));
        rmSync(refusalFile(space), { force: true });
        l.accessObservation = undefined; l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
        l.startupFailure = undefined; l.exits = undefined; l.unitUnconfirmedSince = undefined;
        const repair = repairMismatch();
        if (repair) {
          const child = l.child;
          const phase = l.view.startupPhase ?? { kind: "connector-repair" as const, startedAt: new Date().toISOString() };
          l.view = { ...l.view, startupPhase: phase };
          notify();
          const mismatch = await repair.finally(() => { l.view = { ...l.view, startupPhase: undefined }; notify(); });
          if (mismatch) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", safeDiagnostic(mismatch), repairConnectorGeneration);
          if (closed || l.stopping || l.child !== child) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "The hosted Manager changed during connector repair.", repairConnectorGeneration);
          return { ...l.view };
        }
        const retryClaudeSetup = l.view.connectors?.some(connector => connector.agent === "claude" && connector.state === "unavailable" && connector.reason?.startsWith("Claude wake channel setup failed:"));
        if ((l.launchedAt ?? -Infinity) < asked && (retryClaudeSetup || !l.view.connectors?.some(connector => connector.state === "available"))) {
          return await refreshHostedApplications(l, l.child, { command, generationCall, generationAttempts, retries, pending: () => closed || generationPending, refusal: generationPendingRefusal, stopChild, launch, schedule, hosted: () => existsSync(daemonManagerIntentFile(space, home)), observe, begun });
        }
      } catch (error) {
        if (error instanceof HostedManagerRefusal || isDiskFull(error)) throw error;
        if (accessUnconfirmed(l)) return status(space);
        const reason = error instanceof Error ? safeDiagnostic(error.message).slice(0, 1500) : "the hosted Manager did not answer status";
        if (!isRateLimited(error)) {
          ordinaryStarting(l, reason, `read \`cotal daemon status --space ${space}\`; correct its connection or restart the daemon`);
        } else if (l.view.observedAt === undefined) {
          l.view = { ...l.view, state: "starting", reason, next: `wait for the CLI connect limit to refill, then run \`cotal daemon status --space ${space}\` again` };
        }
      }
      return { ...l.view };
    }
    if (l.timer) { clearTimeout(l.timer); l.timer = undefined; }
    if (l.healthTask) await l.healthTask;
    l.stopping = false; l.registersAgain = again;
    l.starting = tryLaunch(l);
    begun();
    return l.starting;
  };
  async function attachUnit(space: string, existing?: Live): Promise<boolean> {
    return attachHostedManagerUnit({ home, version, paths: independentUnits!, control, live, intent: space => daemonManagerIntentFile(space, home),
      exited(l, child) { l.launched = true;
        if (l.child === child) {
          blockedUnits.delete(space);
          closeProbeSession(l);
          l.child = undefined;
          clearMoveNote(l, notify);
          if (!closed && !l.stopping) schedule(l);
        }
        if (settleAdoptedExit(child, generationAttempts, retries)) settleGeneration();
      },
      abortMoveHold: (l, child) => abortMoveHold(l, child, generationAttempts, retries, generationCall, notify),
      ready: (l, instanceId) => observeAdoptedManager(l, instanceId, probe, () => closed, refusalFile, observe),
    }, space, existing);
  }
  function scheduleAdoptionRetry() {
    if (closed || !blockedUnits.size || adoptionRetry !== undefined) return;
    adoptionRetry = setTimeout(() => { adoptionRetry = undefined; void retryAdoption(); }, 5000).unref();
  }
  function retryAdoption(initial = false): Promise<void> {
    if (!independentUnits || closed) return Promise.resolve();
    return attachingUnits ??= attachHostedManagerUnits(initial ? spaces(true) : [...blockedUnits.keys()],
      space => retryHostedManagerAdoption(space, initial, home, blockedUnits, attachUnit, startupFailure, start), blockedUnits).finally(() => {
      attachingUnits = undefined;
      scheduleAdoptionRetry();
    });
  }
  const api = {
    managerSpaces: (login: { owner: string } | undefined) => retainedManagerSpaces(login, attachingUnits, blockedUnits, live),
    attachUnits() {
      return retryAdoption(true);
    },
    prepareHandoff: () => prepareHostedHandoff(independentUnits, () => generationPending,
      () => { handoffPending = generationPending = true; }, () => { handoffPending = false; resumeGenerationActivity(); }, live, blockedUnits, ahead.running),
    abortHandoff() { handoffPending = false; resumeGenerationActivity(); },
    connectorWriteBusy: () => writer.busy() || ahead.running() !== undefined, prepare: ahead.prepare,
    verifyHandoff: () => verifyHostedHandoff(live, blockedUnits, ahead.running, process.platform === "linux" && independentUnits ? { paths: independentUnits, home } : undefined),
    holdHandoffSeats: () => holdRetainedSeats(live, generationAttempts, generationCall, retries),
    releaseHandoffSeats: () => releaseRetainedSeats(live, generationAttempts, generationCall, retries),
    startWaiting(space: string) { if (closed || generationPending) throw generationPendingRefusal(space); return startWaitingHost(live.get(space), tryLaunch)?.then(() => status(space)); },
    endStart: (space: string) => endHostedStart(live.get(space), stopChild), takeBack: (space: string, takeBack: (still: () => boolean) => Promise<void>) => takeBackUnlaunched(live.get(space), () => !attachingUnits && !blockedUnits.has(space) && nothingLaunched(status(space), live.get(space), home), takeBack), start, status, refresh, repairConnectors, repairConnectorsFor, startupFailure, hasLiveChild: (space: string) => childIsLive(live.get(space)?.child),
    serviceStatus: localServiceStatus({ live, status, refresh, describeLoss, generationPending: () => generationPending }), ...hostedAgentActions(home, live, child => closed || generationPending || generationAttempts.has(child)),
    refreshConnectors: () => refreshHostedConnectors(live, () => closed || generationPending, notify),
    agentsLeft: (space: string) => agentsLeftIn(home, space),
    agents: (cachedOnly = false) => hostedAgentInventory(home, cachedOnly, attachingUnits, live, blockedUnits), processes: () => hostedProcesses(home, attachingUnits, live, blockedUnits),
    preparedGenerationEvidence: () => preparedEvidence(() => generationPrepared, live, generationCall, generationAttempts),
    generationSeats: () => generationSeats(live, generationCall), appSignOutManagers: () => appSignOutManagers(live.values(), generationCall),
    holdServiceAdmission(owner: string): Promise<void> {
      generationPending = true;
      generationAcquisitions++;
      return beginHostedServiceAdmission(owner, {
        queue: queueGeneration, rollback: rollbackGeneration,
        hold: () => holdHostedServiceAdmission(live, generationAttempts, generationCall),
        claim: () => {
          generationAcquisitions--;
          if (closed || handoffPending || generationOwners.size || generationAttempts.size) {
            resumeGenerationActivity();
            throw new Error("another lifecycle operation is in progress");
          }
          serviceHoldOwner = owner;
          generationOwners.add(owner);
        },
      });
    },
    prepareGenerationRestart(owner: string, holdWorkflowsOnly = false): Promise<void> {
      if (handoffPending) return Promise.reject(new Error("the native daemon handoff is in progress"));
      generationPending = true;
      generationAcquisitions++;
      return queueGeneration(async () => {
      generationAcquisitions--;
      if (serviceHoldOwner) throw new Error("a background service operation holds Manager admission");
      if (workflowHoldOwner && workflowHoldOwner !== owner) throw new Error("another updater is checking hosted Manager work; retry after it finishes");
      if (holdWorkflowsOnly && generationPrepared) throw new Error("a restart is already prepared; no new stop was authorized");
      generationOwners.add(owner);
      if (generationPrepared || (holdWorkflowsOnly && workflowHoldOwner === owner)) return;
      try {
        await Promise.all([...live.values()].flatMap(l => [l.healthTask, l.refreshingApplications?.catch(() => {})]));
        // A timed-out prepare can still have landed. Roll back every retained attempt before retrying.
        if (!workflowHoldOwner) for (const [child, attemptId] of generationAttempts) {
          await generationCall(child, attemptId, "abort");
          retries.settle(child, attemptId);
        }
        await Promise.all([ahead.running(), ...[...live.values()].map((l) => l.starting)]);
        if (holdWorkflowsOnly) {
          await holdGenerationWorkflows(live.values(), generationCall, generationAttempts);
          workflowHoldOwner = owner;
          return;
        }
        await assertRestartIdle(live.values(), generationCall, command);
        const readinessDeadline = Date.now() + 15_000;
        for (const l of live.values()) {
          const child = l.child;
          if (!child) continue;
          if (l.view.state !== "answering") await awaitRestartReadiness(l, child, readinessDeadline, probe, () => closed, command);
          const attemptId = generationAttempts.get(child) ?? randomUUID();
          retries.shared(attemptId);
          generationAttempts.set(child, attemptId);
          const prepared = await generationCall(child, attemptId, "prepare");
          if (prepared?.workflowsActive) throw new HostedWorkflowsActive(l.view.space, prepared.runId);
        }
        // Keep empty-manager admission fences held through the caller's close.
        generationPrepared = true;
        workflowHoldOwner = undefined;
        generationOwners.add(owner);
        generationReleases.clear();
      } catch (error) { await rollbackGeneration(owner, error); }
      });
    },
    abortGenerationRestart,
    all: () => [...new Set([...spaces(true), ...live.keys()])].map(status),
    preflightDisconnect: (space: string, options?: { local?: boolean }) => preflightHostedDisconnect({ home, space, local: options?.local, live, recordError, status, command }),
    /** Remove this computer's own stale Manager registration that disconnect refuses ("cleanup
     *  identity differs"), then rebind the record to the current instance. A space with a hosting
     *  intent starts its Manager again; a disconnected space finishes its disconnect. */
    async repairCleanup(space: string, options?: { withdrawnOnly?: boolean; expected?: StaleCleanup }): Promise<HostedManager & { readonly repair: StaleCleanupOutcome }> {
      return repairHostedManagerCleanup({ home, space, options, attachingUnits, blockedUnits, live, status,
        disconnect: target => this.disconnect(target), refusalFile, start, notify, schedule });
    },
    /** With `limit`, a space that doesn't confirm the removal by then is left as `local` leaves it. */
    async disconnect(space: string, options?: { account?: boolean; local?: boolean; limit?: AbortSignal }): Promise<SkippedRegistration | undefined> {
      if (attachingUnits) await attachingUnits;
      if (blockedUnits.has(space)) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "The retained Manager could not be verified; its registration and hosting intent were kept", "The background service kept the Manager registration.");
      // A crash during child shutdown must not restore a withdrawn hosting intent.
      const intent = daemonManagerIntentFile(space, home);
      const { file: cleanupFile, saveCleanup, remove } = observedCleanupWrites(home, space, writes?.failed);
      const hadIntent = existsSync(intent);
      const l = live.get(space);
      const asked = hostToWithdraw(l), target = asked && await asked;
      if (asked && l?.child && !target && options?.local) throw new Error("Cannot verify the retained Manager's sign-in");
      if (target) writeManagerWithdrawal(home, space, target, options?.local === true);
      remove(intent);
      if (l) {
        l.stopping = true;
        if (l.timer) clearTimeout(l.timer);
        if (l.healthTimer) { clearTimeout(l.healthTimer); l.healthTimer = undefined; }
        l.leaveFailed = true; await stopChild(l); l.leaveFailed = undefined;
        await l.healthTask;
        await l.starting;
      }
      const held = l ?? { view: withoutInstance(status(space)), stopping: true, failures: 0 };
      let instanceId = held.view.instanceId ?? (!options?.local ? readManagerCleanup(home, space)?.instanceId : undefined);
      if (options?.local && !instanceId) {
        try { instanceId = readManagerCleanup(home, space)?.instanceId; } catch {}
      }
      let knownIdpUrl: string | undefined;
      let authMissing = false;
      let stale = false;
      const remedy = () => authMissing && knownIdpUrl
        ? `run \`${loginRecoveryCommand(knownIdpUrl)}\`, then retry \`cotal daemon service-disconnect --space ${space}\``
        : cleanupRemedy(space, instanceId, knownIdpUrl);
      const left = await endAgentsLeftIn(home, space, instanceId), unregistered = held.view.agentsLeft === true;
      const incomplete = (reason: string): never => {
        live.set(space, held);
        refuse(held, reason, stale ? CLEANUP_REPAIR : remedy(), stale ? "manager-cleanup-repair-required" : undefined);
        if (held.view.registrationCleanup === "pending" && !stale) {
          held.view = { ...held.view, state: "stopped", pid: undefined };
          remove(refusalFile(space));
        }
        throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", left ? `${left.reason}; ${reason}` : reason, command(stale ? CLEANUP_REPAIR : remedy()));
      };
      if (!options?.local && held.view.registrationCleanup === "unknown") incomplete("Manager registration removal is unconfirmed; no automatic request was repeated");
      try {
        stale = !options?.local && readStaleManagerCleanup(home, space) !== undefined;
        instanceId = loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space) ?? instanceId;
      }
      catch { incomplete("the recorded Manager identity could not be read; its registration may be left behind"); }
      if (!l && !hadIntent && !instanceId && !existsSync(refusalFile(space)) && !existsSync(managerCleanupFile(home, space))) {
        if (!options?.local) remove(withdrawalFile(intent));
        return undefined;
      }
      live.set(space, held);
      let skipped: SkippedRegistration | undefined, local = options?.local === true;
      if (!local && instanceId && !unregistered) try {
        await deregisterHostedManagerInstance({
          home, space, instanceId, held, limit: options?.limit, incomplete, refuse, remedy,
          markAuthMissing: (idpUrl) => { authMissing = true; knownIdpUrl = idpUrl; },
          saveCleanup,
          removeCleanup: () => remove(cleanupFile),
        });
      } catch (error) {
        if (!options?.limit) throw error;
        local = true;
      }
      if (local) {
        skipped = unregistered ? undefined : skippedRegistration(instanceId, existsSync(cleanupFile) || existsSync(refusalFile(space)));
        if (!left || !reopenCleanup(home, space, saveCleanup)) remove(cleanupFile);
        held.view = { ...held.view, registrationCleanup: undefined };
      }
      held.view = { ...held.view, ...(unregistered ? { registrationCleanup: undefined, agentsLeft: undefined } : {}), state: "stopped", pid: undefined, reason: undefined, lastRefusal: undefined, next: options?.account ? "enable this space for this computer in the dashboard to host its Manager again" : `run \`cotal daemon setup --space ${space}\` to host its Manager again` };
      held.agents = held.launched = undefined; held.startupFailure = undefined; held.exits = undefined; held.unitUnconfirmedSince = undefined;
      if (target && local) writeManagerWithdrawal(home, space, target, true, true);
      else if (!local) remove(withdrawalFile(intent));
      if (left) leftUnfinished(held, left, unregistered || !local, refuse, command);
      remove(refusalFile(space));
      notify();
      return skipped;
    },
    async resume(remoteWithdrawals: string[] = [], attemptedRemoval = (_space: string) => false) {
      const recordRefusal = (space: string, error: unknown, code = managerStartupCode(error)) => {
        if (isDiskFull(error)) return writes?.failed(error, writeDirectory(error, dirname(daemonManagerIntentFile(space, home))));
        const reason = safeDiagnostic(`could not resume hosted Manager: ${error instanceof Error ? error.message : String(error)}`).slice(0, 1500);
        // Keep the original records intact for diagnosis, and trust only the directory's identity.
        live.set(space, { view: { space, state: "refused", restarts: 0, reason, lastRefusal: reason, next: `inspect the hosted Manager records in ${join(home, "daemon", spaceSegment(space))}, then run \`cotal daemon setup --space ${space}\`` }, stopping: false, failures: 0, startupFailure: code });
      };
      const intended = spaces();
      await Promise.all(intended.map(async (space) => {
        if (isManagerStatusScopeRefused(status(space))) return;
        if (blockedUnits.has(space)) { if (!live.get(space)?.child) recordRefusal(space, blockedUnits.get(space)); return; }
        if (live.get(space)?.child instanceof ManagerUnit) return;
        const invalid = recordError(space);
        if (invalid) { recordRefusal(space, new Error(invalid), "local-state-error"); return; }
        if (startupFailure(space) === "connector-generation-mismatch") return;
        try { await start(space); } catch (error) { recordRefusal(space, error); }
      }));
      for (const space of spaces(true).filter(space => !intended.includes(space))) {
        try {
          if (attemptedRemoval(space)) continue;
          const cleanup = readManagerCleanup(home, space);
          const withdrawal = remoteWithdrawals.includes(space);
          if (!cleanup && !withdrawal) continue;
          if (cleanup?.phase === "unknown") { live.set(space, { view: status(space), stopping: true, failures: 0 }); continue; }
          // Hosted coordinates are retained before launch succeeds and before an intent exists.
          // Their presence alone proves neither withdrawal nor a cleanup request. Keep them
          // for an explicit disconnect, without fencing a machine connection being restored.
          if (cleanup?.phase === "hosted" && !withdrawal) continue;
          await this.disconnect(space);
        } catch (error) {
          if (!(error instanceof HostedManagerRefusal)) recordRefusal(space, error);
        }
      }
    },
    async close(retain = () => false, requested?: boolean) {
      closed = true;
      clearTimeout(adoptionRetry);
      clearInterval(generationReaper);
      retries.close();
      await Promise.all([ahead.running(), ...[...live.values()].map(async (l) => {
        l.stopping = true;
        closeProbeSession(l);
        if (l.timer) clearTimeout(l.timer);
        if (l.healthTimer) { clearTimeout(l.healthTimer); l.healthTimer = undefined; }
        if (retain() && l.child instanceof ManagerUnit) l.child.release();
        else await stopChild(l, undefined, requested === true);
        await l.healthTask;
        await l.starting?.catch(() => {});
        await l.refreshing;
      })]);
    },
  };
  return api;
}
