/** Per-space stock Manager children. Only an answered instance records a hosting intent. */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { launchManagerUnit, ManagerUnit, ManagerUnitIdentityTimeout, type ManagerChild, type ManagerControl } from "./manager-unit.js";
import { ManagerStartProgress, managerStartupSilenceMs } from "./manager-start-progress.js";
import { retainedManagerRuntime } from "./manager-runtime-node.js";
import { attachHostedManagerUnit, attachHostedManagerUnits, verifyHostedHandoff } from "./manager-adoption.js";
import { daemonManagerIntentFile, managerLogin, writeManagerWithdrawal, withdrawalFile } from "./manager-withdrawal.js";
import { readSavedSpaces } from "./account-reconcile.js";
import type { DaemonPaths } from "./endpoint.js";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  assertLifecycleToken, BASELINE_LIFECYCLE_ENDPOINT, controlReplyFrom, dialerFor, drainAndClose,
  EpEnvelopeError, invokeRepairingSplit, issuedUserCaller, jwtFromCreds, mkSecretDir, parseRemoteEndpointDeregisterResult,
  registry, resolveService, standaloneConnectOpts, unansweredRequest, writeSecretFileAtomic,
  type AuthProvider, type EpCaller,
} from "@cotal-ai/core";
import { daemonArgv } from "@cotal-ai/cli/self-exec";
import { writeDefaultPersonaForLaunch } from "@cotal-ai/cli/default-persona";
import { fetchIdpJwt, IdpSessionRejectedError, loadIdpSession, preflightManagerAuthorityRoute, retainManagerAuthorityRoute, withIdpSessionDir } from "@cotal-ai/auth";
import { remoteManagerClient } from "@cotal-ai/manager";
import { CommandFailure, controlCaller, COTAL_CLOUD_IDP, executionIdentity, findMesh, homeCotalDir, isCommandFailure, isDiskFull, isWorkflowUpdateWait, liveUpdateClosureOwner, loginRecoveryCommand, readUpdateRecovery, resolveControlTarget, spaceFromSegment, spaceSegment, updateActivationBlocked, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { DIAL_TIMEOUT_MS, DialNotAdmitted, askManager, dialWithRetry, epRailFailure, managerFailure, notAdmittedRefusal } from "@cotal-ai/workspace/control";
import { deferredWindowsManagerStart, hasDeferredWindowsManagerStart, hostedAppConnectorMismatch, installedGenerationVersion, reconcileHostedConnectors, repairInstalledConnectors, ReplacedDaemonGeneration } from "./generation.js";
import { connectorWriter, ConnectorRepairRefusal, type ConnectorWriter } from "./connector-writer.js";
import { daemonPaths, daemonPathsFor } from "./endpoint.js";
import { daemonStartedByOwnedService, installedDaemonIdentity, unitReceiptFile } from "./install.js";
import { CONNECTOR_SETUP_REFUSAL, type HostedManager, type HostedAgents, type ManagerConnection } from "./protocol.js";
import { HOSTED_AGENT_INVENTORY_BYTES, readHostedAgents, readHostedConnectors, readServeBound } from "./agents.js";
import { lostConnection } from "./lost-connection.js";
import { brokerUnavailable } from "./broker-reachability.js";
import { readManagerCleanup, writeManagerCleanup, validateManagerCleanupAuthority, managerCleanupFile, rebindRemovedManagerCleanup } from "./manager-cleanup.js";
import { repairStaleCleanup, type StaleCleanup, type StaleCleanupDeps, type StaleCleanupOutcome } from "./manager-stale-cleanup.js";
import { observeWrite, writeDirectory, type ObserveWrite } from "./write-observation.js";
import { plainManagerReason } from "./manager-reason.js";
import { hostedManagerChildren, HostedWorkflowsActive } from "./manager-children.js";
import { appendManagerLog, managerExitReason, managerLogLines, managerStartupLine, managerStderrTail, observeChildExit, safeDiagnostic } from "./manager-unit-log.js";
import { isManagerStartFailureCode, isManagerStatusScopeRefused, ManagerStartupError, managerStartupCode, managerStatusScopeRefusal, repairConnectorGeneration, type ManagerStartFailureCode } from "./manager-start-failure.js";
import {
  observeGenerationWork,
  holdGenerationWorkflows,
  assertNoHostedWorkflows,
  holdHostedServiceAdmission,
  acquireManagerAdmission,
  managerAdmissionFree,
  beginHostedServiceAdmission,
  reapGenerationOwners,
} from "./manager-admission.js";
import { daemonManagerRoot } from "./manager-root.js";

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
export class HostedManagerRefusal extends Error {
  constructor(readonly code: "SEATS_ACTIVE" | "GENERATION_PENDING" | "MANAGER_UNAVAILABLE", message: string, readonly remedy: string) { super(message); }
}

/** One account's connector repair. Refused only while an update is in progress. Running agent hosts, this
 *  account's or another's, keep the connector copy they run from: the repair writes a new one beside it. */
function accountConnectorRepair(writer: ConnectorWriter, spaces: readonly string[]): Promise<void> {
  return writer.repairFor(spaces, updateActivationBlocked)
    .catch((error: unknown) => { throw error instanceof ConnectorRepairRefusal ? new HostedManagerRefusal(error.code, error.message, "choose Repair on this computer") : error; });
}

async function assertRestartIdle(live: Iterable<Live>, generationCall: ReturnType<typeof hostedManagerChildren>["generationCall"], command: (text: string) => string): Promise<void> {
  const rows = await observeGenerationWork(live, generationCall);
  assertNoHostedWorkflows(rows);
  for (const { l, child, work } of rows) {
    await assertHostedGenerationEmpty(work.seats, l.view.space,
      command(`check the seats through Manager ${l.view.instanceId} in space ${l.view.space}, then run \`cotal daemon setup --space ${l.view.space}\``), () => readHostedAgents(child));
  }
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
      l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, next: undefined, observedAt: new Date().toISOString() };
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
  view: HostedManager;
  startupFailure?: ManagerStartFailureCode;
  deferredWindowsTarget?: string;
  agents?: HostedAgents;
  child?: ManagerChild;
  exited?: Promise<void>;
  starting?: Promise<HostedManager>;
  startup?: ManagerStartProgress;
  refreshing?: Promise<HostedManager>;
  refreshingConnectors?: Promise<boolean>;
  probeSession?: ProbeSession;
  probeOpening?: Promise<ProbeSession>;
  exchangeFailedUntil?: number;
  lastExchangeError?: unknown;
  timer?: ReturnType<typeof setTimeout>;
  healthTimer?: ReturnType<typeof setTimeout>;
  healthTask?: Promise<void>;
  stopping: boolean;
  stopTask?: Promise<string | undefined>;
  failures: number;
  healthFailures?: number;
  /** Consecutive health checks in which the Manager graded its serve connection unbound. */
  unboundSamples?: number;
  /** The wait before the next re-read of a connected Manager left `starting`, and when it ends. */
  rereadWait?: number;
  rereadAt?: number;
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

async function selectRunningAgent(local: Live | undefined, lifecycleUid: string) {
  const child = local?.child;
  const instanceId = local?.view.instanceId;
  if (!local || !child || !instanceId || local.stopping || local.view.state !== "answering")
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The Manager for this local agent is not answering.");
  const selected = (await readHostedAgents(child)).find(agent => agent.lifecycleUid === lifecycleUid);
  if (!selected?.id || selected.state !== "running")
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "The selected local agent is no longer running.");
  if (local.child !== child || local.stopping || local.view.instanceId !== instanceId)
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager changed before the action could start.");
  return { local, child, instanceId, name: selected.name, expectedTarget: { id: selected.id, lifecycleUid } };
}

function hostedAgentActions(home: string, live: ReadonlyMap<string, Live>) {
  return {
    async terminalAgent(space: string, lifecycleUid: string): Promise<{ argv: string[] }> {
      const { name, instanceId } = await selectRunningAgent(live.get(space), lifecycleUid);
      const argv = daemonArgv();
      return { argv: [argv[0]!, argv.at(-1)!, "attach", name, "--on", instanceId, "--space", space] };
    },
    async stopAgent(space: string, lifecycleUid: string): Promise<void> {
      const { local, child, instanceId, name, expectedTarget } = await selectRunningAgent(live.get(space), lifecycleUid);
      await withIdpSessionDir(home, async () => {
        const target = await resolveControlTarget({ space }, "control-caller-admin", instanceId, { onRefusal: "throw" });
        if (local.child !== child || local.stopping || local.view.instanceId !== instanceId)
          throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The local Manager changed before Stop was sent.");
        const reply = await askManager({ versionSkew: text => text, roster: async () => [] }, space, target.server, "stop", { name, graceful: true }, target.auth, target.auth.bearer ? "owner" : "any", undefined, { instanceId, expectedTarget });
        if (!reply.ok) throw managerFailure(reply, "agent stop", { space, managerInstanceId: instanceId, agent: name });
        if ((reply.data as { stopped?: boolean } | undefined)?.stopped !== true)
          throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "The Manager did not confirm that it stopped the agent. Check the agent list before trying again.");
      });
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

function cleanupRemedyForSpace(home: string, space: string, instanceId: string | undefined, idpUrl?: string): string {
  const entry = findMesh(space);
  const idp = idpUrl ?? entry?.userAuth?.idp.url;
  if (idp && !loadIdpSession(home, idp)) {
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
    instanceId = remoteManagerClient.loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space) ?? instanceId;
  } catch {
    throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "the recorded Manager identity could not be read; its registration may be left behind", command(cleanupRemedyForSpace(home, space, instanceId)));
  }
  if (local) return;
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

async function deregisterHostedManagerInstance(input: {
  home: string;
  space: string;
  instanceId: string;
  held: Live;
  incomplete: (reason: string) => never;
  refuse: (held: Live, reason: string, next: string) => void;
  remedy: () => string;
  markAuthMissing: (idpUrl: string | undefined) => void;
  saveCleanup: (record: Parameters<typeof writeManagerCleanup>[1]) => void;
  removeCleanup: () => void;
}): Promise<void> {
  const { home, space, instanceId, held, incomplete, refuse, remedy, markAuthMissing, saveCleanup, removeCleanup } = input;
  held.view = { ...held.view, instanceId };
  let cleanup = readManagerCleanup(home, space);
  if (!cleanup) {
    const entry = findMesh(space);
    if (!entry || entry.mode !== "user" || !entry.userAuth) return incomplete("Manager registration is left behind; its original cleanup authority is unavailable");
    const storeIdentity = workspaceSecretStore(entry.root).identity;
    if (storeIdentity.kind !== "fs") return incomplete("Manager cleanup requires its original filesystem store identity");
    cleanup = { version: 1, space, root: entry.root, provider: entry.userAuth.provider, storeIdentity, instanceId, phase: "pending" };
  }
  if (cleanup.instanceId !== instanceId) return incomplete("Manager cleanup identity differs from its recorded instance");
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
    result = parseRemoteEndpointDeregisterResult(await withIdpSessionDir(home, () => deregister({
      store: workspaceSecretStore(cleanup.root), dir: userAuthStateDir(cleanup.root, space, { readOnly: true }), request,
    })), request);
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

/** The stale-cleanup steps that read records and ask the space, for `repairStaleCleanup`. The
 *  caller supplies the steps that change the live Manager table. */
async function staleCleanupDeps(home: string, space: string, live: {
  readonly rebind: (cleanup: NonNullable<ReturnType<typeof readManagerCleanup>>, current: string) => void;
  readonly start: () => Promise<void>;
  readonly finishDisconnect: () => Promise<void>;
}): Promise<StaleCleanupDeps> {
  const read = (): StaleCleanup | undefined => {
    const cleanup = readManagerCleanup(home, space);
    const recorded = cleanup?.instanceId;
    if (!cleanup || !recorded) return undefined;
    let current: string | undefined;
    try { current = remoteManagerClient.loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space); }
    catch { return undefined; }
    return current && current !== recorded ? { space, recorded, current } : undefined;
  };
  const cleanup = readManagerCleanup(home, space);
  return {
    intended: () => existsSync(daemonManagerIntentFile(space, home)),
    read,
    verifyAuthority: () => {
      if (!cleanup) throw new Error("the Manager cleanup record is gone; nothing was changed");
      validateManagerCleanupAuthority(cleanup);
      const entry = findMesh(space);
      if (!entry || entry.mode !== "user" || !entry.userAuth || entry.root !== cleanup.root || entry.userAuth.provider !== cleanup.provider)
        throw new Error("the Manager cleanup authority no longer matches this space; nothing was changed");
    },
    deregister: async (request) => {
      const provider = registry.has("auth-provider", cleanup!.provider) ? registry.resolve<AuthProvider>("auth-provider", cleanup!.provider) : undefined;
      if (!provider?.deregisterEndpoint) throw new Error("guarded removal is unsupported for this space's provider; nothing was changed");
      const deregister = provider.deregisterEndpoint.bind(provider);
      return parseRemoteEndpointDeregisterResult(await withIdpSessionDir(home, () => deregister({
        store: workspaceSecretStore(cleanup!.root), dir: userAuthStateDir(cleanup!.root, space, { readOnly: true }), request,
      })), request);
    },
    rebind: (current) => live.rebind(cleanup!, current),
    start: live.start,
    finishDisconnect: live.finishDisconnect,
  };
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
  const { generationCall, isRateLimited, closeProbeSession, stopChild, spaces } = hostedManagerChildren({ home, notify });
  const homeArg = daemonHome === undefined ? undefined : /^[A-Za-z0-9_./-]+$/.test(daemonHome) ? daemonHome : JSON.stringify(daemonHome);
  const command = (text: string) => homeArg === undefined ? text : text.replace(/cotal daemon (setup|status|login|serve|service-disconnect)\b(?! --daemon-home)/g, (match) => `${match} --daemon-home ${homeArg}`);
  // One connector writer at a time: a repair waits for a running reconcile, and a start waits for the repair.
  // An account's repair holds back only its own spaces' starts (`connector-writer.ts`).
  const writer = connectorWriter({ reconcile: () => reconcileHostedConnectors(version), repair: () => repairInstalledConnectors(version) });
  const repairMismatch = connectorMismatchRepair(version, writer);
  const repairConnectors = (): Promise<void> => writer.repair();
  const repairConnectorsFor = (spaces: readonly string[]): Promise<void> => accountConnectorRepair(writer, spaces);
  let runtimeTask: Promise<string> | undefined;
  const retainAppRuntime = (source: string, logicalEntry?: string): Promise<string> => runtimeTask ??= new Promise<string>((resolve, reject) => {
    const worker = new Worker(new URL("./manager-runtime-worker.js", import.meta.url), { workerData: { home, source, logicalEntry, retainedPnpmRoot: executionIdentity()?.retainedPnpmRoot }, execArgv: [] });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`desktop Manager runtime worker exited without a result (${code})`)));
  }).finally(() => { runtimeTask = undefined; });
  const live = new Map<string, Live>();
  const blockedUnits = new Map<string, string>();
  let attachingUnits: Promise<void> | undefined;
  let adoptionRetry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let generationPending = false;
  let handoffPending = false;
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
  const resumeGenerationActivity = () => {
    generationPending = handoffPending || generationAttempts.size !== 0 || generationAcquisitions !== 0 || serviceHoldOwner !== undefined;
    if (!generationPending) for (const l of live.values()) {
      if (!l.child && !l.starting && !l.timer && l.view.state === "restarting") schedule(l);
      else if (l.child) observe(l);
    }
  };
  const abortGenerationRestart = (owner: string): Promise<void> => queueGeneration(async () => {
    if (!generationOwners.delete(owner) && !generationReleases.has(owner)) return;
    if (generationOwners.size !== 0) return;
    generationReleases.add(owner);
    generationPrepared = false;
    for (const [child, attemptId] of generationAttempts) {
      await generationCall(child, attemptId, "abort");
      generationAttempts.delete(child);
    }
    generationReleases.clear();
    workflowHoldOwner = undefined;
    serviceHoldOwner = undefined;
    resumeGenerationActivity();
  });
  const rollbackGeneration = async (owner: string, error: unknown): Promise<never> => {
    for (const [child, attemptId] of generationAttempts) {
      try { await generationCall(child, attemptId, "abort"); generationAttempts.delete(child); }
      catch { /* Retain the exact attempt for rollback on the next retry. */ }
    }
    if (generationAttempts.size === 0) generationOwners.delete(owner);
    workflowHoldOwner = undefined;
    serviceHoldOwner = undefined;
    resumeGenerationActivity();
    if (error instanceof HostedWorkflowsActive) throw new HostedManagerRefusal("GENERATION_PENDING", error.message, error.message);
    throw error;
  };
  const generationReaper = reapGenerationOwners(() => new Set([...generationOwners, ...generationReleases]), abortGenerationRestart,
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
    l.deferredWindowsTarget = deferredWindowsTarget;
    l.view = { ...l.view, state: "refused", startupPhase: undefined, connection: undefined, reason, lastRefusal: reason, next };
    persistRefusal(l);
    notify();
    return l.view;
  };
  const status = (space: string): HostedManager => {
    const view = rawStatus(space);
    const code = view.state === "refused" ? startupFailure(space) : undefined;
    const target = code === "update-pending" ? live.get(space)?.deferredWindowsTarget : undefined;
    return { ...view, hostingIntent: existsSync(daemonManagerIntentFile(space, home)), ...(code ? { startupFailure: code } : {}), ...(target && hasDeferredWindowsManagerStart(target) ? { windowsActivationDeferred: true } : {}), ...(view.next ? { next: command(view.next) } : {}), ...(view.reason ? { reason: command(view.reason) } : {}), ...(view.lastRefusal ? { lastRefusal: command(view.lastRefusal) } : {}) };
  };
  const cleanupRemedy = (space: string, instanceId: string | undefined, idpUrl?: string): string => cleanupRemedyForSpace(home, space, instanceId, idpUrl);
  const rawStatus = (space: string): HostedManager => {
    const current = live.get(space);
    const invalid = recordError(space);
    if (invalid) return { ...(current?.view ?? { space, restarts: 0 }), pid: current?.child?.pid, state: "refused", startupPhase: undefined, reason: invalid, lastRefusal: invalid, next: `run \`cotal daemon setup --space ${space}\` to repair its hosting records` };
    if (current) return { ...current.view, startupPhase: current.stopping || closed || generationPending || current.view.state === "refused" ? undefined : current.view.startupPhase, pid: current.child?.pid, startup: current.view.state === "starting" ? current.startup?.status() : undefined };
    const cleanup = readManagerCleanup(home, space);
    if (cleanup && cleanup.phase !== "hosted") return {
      space, restarts: 0, instanceId: cleanup.instanceId,
      state: cleanup.phase === "unknown" ? "refused" : "stopped", registrationCleanup: cleanup.phase,
      reason: cleanup.phase === "unknown" ? "Manager registration removal is unconfirmed; no automatic request will be repeated" : "Manager stopped here; registration cleanup pending",
      next: cleanupRemedy(space, cleanup.instanceId),
    };
    if (existsSync(refusalFile(space))) {
      const { startupFailure: _, ...saved } = readRefusal(space);
      if (saved.space === space && saved.state === "refused") return { ...saved, pid: undefined };
      throw new Error("invalid hosted Manager refusal record");
    }
    return { space, state: "stopped", restarts: 0 };
  };
  const readRefusal = (space: string) => JSON.parse(readFileSync(refusalFile(space), "utf8")) as HostedManager & { startupFailure?: unknown };
  const startupFailure = (space: string): ManagerStartFailureCode | undefined => {
    if (recordError(space)) return "local-state-error";
    const current = live.get(space);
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
      l.exchangeFailedUntil = undefined;
      l.lastExchangeError = undefined;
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
  const probe = async (l: Live, selected: string) => {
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
  const refresh = async (space: string): Promise<HostedManager> => {
    const l = live.get(space);
    if (generationPending && l?.child) return { ...status(space), state: "starting", reason: "an installed generation transition is pending", next: command(`wait for activation or read \`cotal daemon status --space ${space}\``) };
    if (!l?.child || !l.view.instanceId || l.stopping || l.starting || recordError(space)) return status(space);
    return l.refreshing ??= (async () => {
      const child = l.child!, selected = l.view.instanceId!, before = l.view.state;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        // This includes caller issuance, broker admission and contract resolution, not only status.
        const reply = await Promise.race([probe(l, selected), new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("the pinned Manager status observation did not complete within 15000ms")), 15_000); })]);
        if (!reply.ok) throw new Error(reply.error ?? "the hosted Manager did not answer status");
        if (l.child === child && !l.stopping && !closed && !generationPending) {
          l.startupFailure = undefined;
          l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
        }
      } catch (error) {
        if (l.child === child && !l.stopping && !closed && !generationPending) {
          const reason = plainManagerReason(safeDiagnostic(error instanceof Error ? error.message : String(error)), "the hosted Manager did not answer status").slice(0, 1500);
          if (!isRateLimited(error)) {
            l.view = { ...l.view, state: "starting", reason, observedAt: new Date().toISOString(), next: `inspect \`cotal daemon status --space ${space}\`; restore its connection, then run \`cotal daemon setup --space ${space}\`` };
          } else if (l.view.observedAt === undefined) {
            l.view = { ...l.view, state: "starting", reason, next: `wait for the CLI connect limit to refill, then run \`cotal daemon status --space ${space}\` again` };
          }
        }
      } finally { if (deadline) clearTimeout(deadline); }
      // A status read that changed what this Manager reports reaches the live feed too.
      if (l.view.state !== before) notify();
      return status(space);
    })().finally(() => { l.refreshing = undefined; });
  };
  const observe = (l: Live) => {
    if (l.healthTimer) clearTimeout(l.healthTimer);
    if (closed || generationPending || l.stopping || !l.child) return;
    l.healthTimer = setTimeout(() => {
      l.healthTimer = undefined;
      const child = l.child;
      if (!child || l.starting || closed || generationPending || l.stopping) { observe(l); return; }
      const current = () => !closed && !generationPending && !l.stopping && l.child === child;
      l.healthTask = (async () => {
        try {
          const pending = generationAttempts.get(child);
          if (pending) {
            try { await generationCall(child, pending, "abort"); generationAttempts.delete(child); }
            catch { return; }
          }
          // Parent IPC proves child responsiveness without the daemon obtaining mesh credentials.
          await generationCall(child, randomUUID(), "inspect");
          if (current()) {
            l.healthFailures = 0;
            try {
              const agents = await readHostedAgents(child);
              if (current()) {
                const prevKey = l.agents?.state === "read" ? JSON.stringify(l.agents.agents) : l.agents?.state;
                const nextKey = JSON.stringify(agents);
                l.agents = { space: l.view.space, observedAt: new Date().toISOString(), state: "read", agents };
                if (prevKey !== nextKey) notify();
              }
            } catch {
              if (current()) {
                const prevState = l.agents?.state;
                l.agents = { space: l.view.space, observedAt: new Date().toISOString(), state: "unreadable", message: "Could not read agents for this space." };
                if (prevState !== "unreadable") notify();
              }
            }
            await observeConnection(l, child, current, describeLoss, refresh, notify);
          }
        } catch (error) {
          if (!current()) return;
          l.healthFailures = (l.healthFailures ?? 0) + 1;
          l.view = { ...l.view, state: "starting", reason: "the hosted Manager parent IPC probe did not answer", observedAt: new Date().toISOString(), next: `inspect \`cotal daemon status --space ${l.view.space}\`; restore the Manager connection or stop its seats before running \`cotal daemon setup --space ${l.view.space}\`` };
          notify();
          if (l.healthFailures < 3) return;
          const attempt = randomUUID();
          try {
            // The native parent fence confirms no seats and blocks new admission. A failed or
            // unknown inventory never authorizes killing an occupied or unresponsive Manager.
            generationAttempts.set(child, attempt);
            const prepared = await generationCall(child, attempt, "prepare");
            if (prepared?.workflowsActive || !current()) return;
            l.view = { ...l.view, state: "restarting" };
            await stopChild(l);
            if (!closed && !generationPending && !l.stopping) schedule(l);
          } catch { /* retain the child and report the failed observation */ }
          finally {
            if (l.child === child) {
              try { await generationCall(child, attempt, "abort"); generationAttempts.delete(child); }
              catch { /* Keep the exact attempt for rollback before the next health probe. */ }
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
    notify();
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(l.failures++, 5));
    l.timer = setTimeout(() => {
      l.timer = undefined;
      l.starting = tryLaunch(l);
      void l.starting.catch(() => {});
    }, delay);
  };
  const tryLaunch = (l: Live): Promise<HostedManager> => launch(l).catch((error: unknown) => {
    const { space } = l.view;
    if (error instanceof ManagerUnitIdentityTimeout) {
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
  }).finally(() => { l.starting = undefined; });
  async function launch(l: Live): Promise<HostedManager> {
    const space = l.view.space;
    if (closed || generationPending || l.stopping) return l.view;
    if (independentUnits && await attachUnit(space, l)) return l.view;
    const entry = findMesh(space);
    if (!entry) return refuse(l, "this space is no longer registered on this machine", `run \`cotal daemon setup --space ${space} --idp <url>\` to discover it again`, "space-unavailable");
    if (entry.mode !== "user" || entry.userAuth?.remote !== true) return refuse(l, "hosted Managers require a registered user-auth participant space", "use `cotal manager start` from the folder that hosts the space", "space-unavailable");
    if (!loadIdpSession(home, entry.userAuth.idp.url)) return refuse(l, "the daemon has no sign-in for this space's provider", `run \`cotal daemon login --idp ${entry.userAuth.idp.url}\`, then \`cotal daemon setup --space ${space}\``, "sign-in-required");
    try { await writer.reconcile(space); }
    catch (error) {
      const reason = `${CONNECTOR_SETUP_REFUSAL}: ${error instanceof Error ? error.message : String(error)}`;
      if (error instanceof ReplacedDaemonGeneration) {
        const deferred = deferredWindowsManagerStart(error.installed, daemonHome);
        if (deferred) return refuse(l, deferred.reason, deferred.next, "update-pending", error.installed);
        const paths = daemonHome === undefined ? daemonPaths(process.env, home) : daemonPathsFor(daemonHome);
        let next: string;
        if (daemonStartedByOwnedService(paths, daemonHome).state === "owned") {
          next = `the verified recorded native service will activate installed CLI ${error.installed} automatically after all hosted seats stop; read \`cotal daemon status --space ${space}\``;
        } else if (existsSync(unitReceiptFile(paths))) {
          let evidence: string;
          try {
            const identity = installedDaemonIdentity(paths, daemonHome);
            evidence = identity.same ? "the recorded service has no verified native launch marker" : "the recorded service points to another installation";
          } catch {
            evidence = "the recorded service source could not be verified";
          }
          next = `${evidence}, so this daemon cannot activate itself; run \`cotal daemon setup --space ${space}\` from the installed CLI to verify the recorded service and restart it`;
        } else {
          next = `no recorded native service can activate this foreground daemon; explicitly stop the running foreground daemon, then run \`cotal daemon serve\` from the installed CLI`;
        }
        return refuse(l, reason, next, "update-pending");
      }
      refuse(l, reason, "correct the connector failure and retry setup; the daemon will also retry automatically", managerStartupCode(error, "connector-setup-failed"));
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
    if (closed || generationPending || l.stopping) return l.view;
    const savedCleanup = readManagerCleanup(home, space);
    const storeIdentity = workspaceSecretStore(entry.root).identity;
    if (storeIdentity.kind !== "fs") throw new ManagerStartupError("local-state-error", "hosted Manager cleanup requires the original filesystem store identity");
    if (savedCleanup) {
      try { validateManagerCleanupAuthority(savedCleanup); } catch (error) { throw new ManagerStartupError("local-state-error", error instanceof Error ? error.message : String(error)); }
      if (savedCleanup.root !== entry.root || savedCleanup.provider !== entry.userAuth.provider || JSON.stringify(savedCleanup.storeIdentity) !== JSON.stringify(storeIdentity))
        throw new ManagerStartupError("local-state-error", "the hosted Manager cleanup coordinates do not match this space's authority");
    } else {
      writeManagerCleanup(home, { version: 1, space, root: entry.root, provider: entry.userAuth.provider, storeIdentity, phase: "hosted" });
    }
    if (entry.userAuth.provider === "cotal") await retainManagerAuthorityRoute(workspaceSecretStore(entry.root), userAuthStateDir(entry.root, space, { readOnly: true }), space);
    const root = daemonManagerRoot(space, home);
    mkSecretDir(root); mkSecretDir(join(root, ".cotal"));
    writeDefaultPersonaForLaunch(root);
    const logFile = join(root, "manager.log");
    const append = (text: string) => appendManagerLog(logFile, safeDiagnostic(text));
    let [node, ...argv] = daemonArgv();
    const identity = executionIdentity();
    const source = dirname(dirname(identity?.loadedEntry ?? argv.at(-1)!));
    const appRuntime = existsSync(join(source, "desktop-runtime.json"));
    const repair = repairMismatch();
    if (repair) {
      l.view = { ...l.view, state: "starting", lastRefusal: undefined, reason: undefined, next: undefined, startupPhase: { kind: "connector-repair", startedAt: new Date().toISOString() } };
      notify();
      const mismatch = await repair.finally(() => { l.view = { ...l.view, startupPhase: undefined }; });
      if (!closed && !generationPending && !l.stopping && mismatch) return refuse(l, mismatch, repairConnectorGeneration, "connector-generation-mismatch");
      notify();
    }
    if (closed || generationPending || l.stopping) return l.view;
    const retaining = retainedManagerRuntime(source, argv.at(-1)!, identity?.logicalEntry, !!independentUnits, appRuntime, retainAppRuntime);
    if (retaining) {
      const retained = await retaining;
      if (closed || generationPending || l.stopping) return l.view;
      node = retained.node;
      argv[argv.length - 1] = retained.entry;
    }
    closeProbeSession(l);
    l.exchangeFailedUntil = undefined;
    l.lastExchangeError = undefined;
    l.view = { ...l.view, state: "starting", connection: undefined, reason: "waiting for the hosted Manager to initialize and register", next: undefined, observedAt: undefined };
    let nativeReason: string | undefined, nativeCode: ManagerStartFailureCode | undefined;
    let authorityTerminal = false;
    let authorityStatus: number | undefined;
    const stderr = managerStderrTail();
    const env = managerLaunchEnv(version);
    const args = [...argv, "__machine-manager", "--space", space, "--runtime", "pty", "--console-port", "0", "--session-directory", home, "--expected-connector-generation", version];
    const session = independentUnits ? loadIdpSession(home, entry.userAuth.idp.url) : undefined;
    const login = session?.sub ? managerLogin(entry.userAuth.idp.url, session.sub, session.token) : undefined;
    const savedBinding = login ? readSavedSpaces(join(home, "daemon", "account-spaces.json")).spaces[space] : undefined;
    const binding = login && { ...login, id: entry.catalogId ?? space, revision: savedBinding?.owner === login.owner ? savedBinding.revision : 0 };
    if (closed || generationPending || l.stopping) return l.view;
    const releaseAdmission = acquireManagerAdmission(home, daemonHome);
    if (!releaseAdmission) { schedule(l); return l.view; }
    let child: ManagerChild;
    try {
      if (independentUnits) writeSecretFileAtomic(daemonManagerIntentFile(space, home), JSON.stringify({ v: 1, space }));
      child = independentUnits ? await launchManagerUnit(home, space, independentUnits, version, node!, [...args, ...(daemonHome !== undefined ? ["--explicit-daemon-home"] : [])], root, { ...env, COTAL_SKIP_CONNECTOR_SEED: "1" }, binding, undefined, control) : spawn(node!, args, {
        cwd: root, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "1" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
    } finally { releaseAdmission(); }
    l.child = child;
    const startup = l.startup = new ManagerStartProgress();
    const startupLine = (line: string) => { const clean = managerStartupLine(line); if (clean && startup.line(clean)) notify(); };
    l.view = { ...l.view, pid: child.pid, retained: undefined, managerVersion: child instanceof ManagerUnit ? child.version : undefined };
    let instanceId: string | undefined;
    let ready = false;
    const report = (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const frame = message as { kind?: unknown; instanceId?: unknown; reason?: unknown; terminal?: unknown; status?: unknown; code?: unknown; line?: unknown };
      if (frame.kind === "manager-startup-line" && typeof frame.line === "string") startupLine(frame.line);
      if ((frame.kind === "manager-refusal" || frame.kind === "manager-start-failure") && isManagerStartFailureCode(frame.code)) nativeCode = frame.code;
      if (frame.kind === "manager-refusal" && typeof frame.reason === "string") {
        nativeReason = safeDiagnostic(frame.reason).slice(0, 1500);
        authorityTerminal = frame.terminal === true;
        authorityStatus = typeof frame.status === "number" ? frame.status : undefined;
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
        generationAttempts.delete(child);
        if (l.child === child) l.child = undefined;
        resolve();
        const tail = code !== 0 ? unitStderr ?? stderr.read() : "";
        const exitReason = managerExitReason(code, signal);
        l.unboundSamples = 0;
        const lastExit = l.stopping && code === 0 ? undefined : tail ? `${exitReason}: ${tail}` : exitReason;
        l.view = { ...l.view, pid: undefined, connection: undefined, lastExit };
        if (!nativeReason) nativeReason = exitReason;
        if (!l.stopping && !closed && (l.view.state === "answering" || (l.view.state === "starting" && !l.starting))) {
          l.view = { ...l.view, reason: exitReason };
          schedule(l);
        }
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
            l.view = { ...l.view, state: "answering", registrationCleanup: undefined, connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
            l.failures = 0; l.startupFailure = undefined; l.startup = undefined; startup.seal();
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
    if (authorityTerminal) return refuse(l, reason, authorityStatus === 403
      ? `ask the space owner to grant your cli actor the supervise scope, then run \`cotal daemon setup --space ${space}\``
      : `run \`cotal daemon login --idp ${entry.userAuth.idp.url}\`, correct the reported cause, then run \`cotal daemon setup --space ${space}\``, l.startupFailure);
    const connection = nativeCode === "space-unavailable" && !ready && child.exitCode === 1 && child.signalCode === null &&
      await brokerUnavailable(entry.server, entry.tlsRequired === true) ? await describeLoss(space) : undefined;
    if (closed || l.stopping || l.child) return l.view;
    l.view = { ...l.view, reason, connection, next: `read \`cotal daemon status --space ${space}\`; the daemon will retry` };
    schedule(l);
    return { ...l.view };
  }
  const start = async (space: string): Promise<HostedManager> => {
    const started = await startRaw(space);
    return isWorkflowUpdateWait(started.reason) ? { ...status(space), reason: started.reason } : status(space);
  };
  const startRaw = async (space: string): Promise<HostedManager> => {
    if (attachingUnits) await attachingUnits;
    if (blockedUnits.has(space)) await retryAdoption();
    if (blockedUnits.has(space)) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", blockedUnits.get(space)!, "The background service will keep the existing Manager registration.");
    if (closed || generationPending) throw new HostedManagerRefusal("GENERATION_PENDING", "the daemon is stopping or preparing an installed generation transition", command(`wait for the installed generation transition, then run \`cotal daemon setup --space ${space}\``));
    let l = live.get(space);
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
    if (l.starting) return l.starting;
    if (l.child && l.view.instanceId) {
      try {
        const reply = await probe(l, l.view.instanceId);
        if (!reply.ok) throw new Error(reply.error ?? "the hosted Manager did not answer status");
        if (closed || l.stopping || !l.child) throw new Error("the hosted Manager is stopping");
        writeSecretFileAtomic(daemonManagerIntentFile(space, home), JSON.stringify({ v: 1, space }));
        rmSync(refusalFile(space), { force: true });
        l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
        l.startupFailure = undefined;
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
        if (retryClaudeSetup || !l.view.connectors?.some(connector => connector.state === "available")) {
          const child = l.child;
          const work = await generationCall(child, randomUUID(), "inspect");
          if (work === undefined || l.child !== child) throw new Error("the hosted Manager changed before its applications could be refreshed");
          if (work.workflowsActive) return { ...l.view, reason: new HostedWorkflowsActive(space, work.runId).message };
          if (work.seats > 0) throw new HostedManagerRefusal("SEATS_ACTIVE", `hosted Manager for ${space} holds ${work.seats} active seat(s); its applications cannot be refreshed`, command(`stop the seats through Manager ${l.view.instanceId} in space ${space}, then run \`cotal daemon setup --space ${space}\``));
          const attempt = randomUUID();
          generationAttempts.set(child, attempt);
          l.stopping = true;
          if (l.healthTimer) { clearTimeout(l.healthTimer); l.healthTimer = undefined; }
          try {
            await l.healthTask;
            const prepared = await generationCall(child, attempt, "prepare");
            if (prepared?.workflowsActive) return { ...l.view, reason: new HostedWorkflowsActive(space, prepared.runId).message };
            if (closed || generationPending || l.child !== child) throw new Error("the hosted Manager changed before its applications could be refreshed");
            await stopChild(l);
            generationAttempts.delete(child);
            l.stopping = false;
            l.view = { ...l.view, state: "starting", restarts: l.view.restarts + 1 };
            l.starting = launch(l).catch((error) => { l!.startupFailure = managerStartupCode(error); throw error; }).finally(() => { l!.starting = undefined; });
            return await l.starting;
          } finally {
            l.stopping = false;
            if (l.child === child) {
              try { await generationCall(child, attempt, "abort"); generationAttempts.delete(child); }
              finally { observe(l); }
            }
          }
        }
      } catch (error) {
        if (error instanceof HostedManagerRefusal || isDiskFull(error)) throw error;
        const reason = error instanceof Error ? safeDiagnostic(error.message).slice(0, 1500) : "the hosted Manager did not answer status";
        if (!isRateLimited(error)) {
          l.view = { ...l.view, state: "starting", reason, next: `read \`cotal daemon status --space ${space}\`; correct its connection or restart the daemon`, observedAt: new Date().toISOString() };
        } else if (l.view.observedAt === undefined) {
          l.view = { ...l.view, state: "starting", reason, next: `wait for the CLI connect limit to refill, then run \`cotal daemon status --space ${space}\` again` };
        }
      }
      return { ...l.view };
    }
    if (l.timer) { clearTimeout(l.timer); l.timer = undefined; }
    if (l.healthTask) await l.healthTask;
    l.stopping = false;
    l.starting = tryLaunch(l);
    return l.starting;
  };
  async function attachUnit(space: string, existing?: Live): Promise<boolean> {
    return attachHostedManagerUnit({ home, version, paths: independentUnits!, control, live, intent: space => daemonManagerIntentFile(space, home),
      exited(l) { blockedUnits.delete(space); closeProbeSession(l); l.child = undefined; if (!closed && !l.stopping) schedule(l); },
      async ready(l, instanceId) {
        const selected = l.child;
        const reply = await probe(l, instanceId);
        if (l.child !== selected || l.stopping || closed) return;
        if (reply.ok) {
          rmSync(refusalFile(l.view.space), { force: true });
          l.startupFailure = undefined;
          l.view = { ...l.view, state: "answering", connectors: connectors(reply.data), reason: undefined, lastRefusal: undefined, next: undefined, observedAt: new Date().toISOString() };
        }
        observe(l);
      },
    }, space, existing);
  }
  function scheduleAdoptionRetry() {
    if (closed || !blockedUnits.size || adoptionRetry !== undefined) return;
    adoptionRetry = setTimeout(() => { adoptionRetry = undefined; void retryAdoption(); }, 5000).unref();
  }
  function retryAdoption(initial = false): Promise<void> {
    if (!independentUnits || closed) return Promise.resolve();
    return attachingUnits ??= attachHostedManagerUnits(initial ? spaces(true) : [...blockedUnits.keys()], async space => {
      const attached = await attachUnit(space);
      blockedUnits.delete(space);
      if (!attached && !initial && startupFailure(space) !== "connector-generation-mismatch" && existsSync(daemonManagerIntentFile(space, home)))
        setImmediate(() => void start(space).catch(() => {}));
      return attached;
    }, blockedUnits).finally(() => {
      attachingUnits = undefined;
      scheduleAdoptionRetry();
    });
  }
  const api = {
    async managerSpaces(login: { owner: string } | undefined): Promise<string[]> {
      await attachingUnits;
      if (blockedUnits.size) throw new Error("Cannot verify the retained Managers' sign-ins");
      const spaces: string[] = [];
      for (const [space, row] of live) {
        if (!(row.child instanceof ManagerUnit)) continue;
        const target = await row.child.withdrawalTarget();
        if (!target || !login) throw new Error("Cannot verify the retained Managers' sign-ins");
        if (target.binding.owner === login.owner) spaces.push(space);
      }
      return spaces;
    },
    attachUnits() {
      return retryAdoption(true);
    },
    async prepareHandoff(): Promise<boolean> {
      if (!independentUnits || (await import("./runtime-layout.js")).linkedLinuxRuntime()) return false;
      if (generationPending) throw new Error("another generation transition is in progress");
      handoffPending = generationPending = true;
      try {
        if (await verifyHostedHandoff(live, blockedUnits)) return true;
      } catch (error) { handoffPending = false; resumeGenerationActivity(); throw error; }
      handoffPending = false; resumeGenerationActivity(); return false;
    },
    abortHandoff() { handoffPending = false; resumeGenerationActivity(); },
    start, status, refresh, repairConnectors, repairConnectorsFor, startupFailure, hasLiveChild: (space: string) => { const child = live.get(space)?.child; return !!child?.pid && (child instanceof ManagerUnit ? child.connected : child.exitCode === null && child.signalCode === null); },
    serviceStatus: localServiceStatus({ live, status, refresh, describeLoss, generationPending: () => generationPending }), ...hostedAgentActions(home, live),
    async refreshConnectors(): Promise<void> {
      if (closed || generationPending) return;
      const changed = await Promise.all([...live.values()].map(l => {
        const child = l.child, instance = l.view.instanceId;
        if (!child || l.stopping || l.starting || l.view.state !== "answering") return false;
        return l.refreshingConnectors ??= readHostedConnectors(child).then(connectors => {
          if (l.child !== child || l.view.instanceId !== instance || l.stopping || l.view.state !== "answering" || closed || generationPending) return false;
          const old = l.view.connectors?.map(({ agent, state, reason }) => ({ agent, state, ...(reason === undefined ? {} : { reason }) }));
          if (JSON.stringify(old) === JSON.stringify(connectors)) return false;
          l.view = { ...l.view, connectors };
          return true;
        }, () => false).finally(() => { l.refreshingConnectors = undefined; });
      }));
      if (changed.some(Boolean)) notify();
    },
    async agents(cachedOnly = false): Promise<HostedAgents[]> {
      if (attachingUnits) await attachingUnits;
      const observations = await Promise.all([...live.values()].filter(l => l.view.state !== "stopped").map(async l => {
        if (cachedOnly && l.agents && l.child && !l.stopping) return l.agents;
        const child = l.child;
        const space = l.view.space;
        try {
          // The launch already reads inventory after readiness. A booting child does not
          // answer this IPC, so status must not wait for its inventory timeout.
          if (!child || (l.starting && l.view.state !== "answering")) throw new Error("Manager unavailable");
          const agents = await readHostedAgents(child);
          if (l.child !== child || l.stopping) throw new Error("Manager changed");
          const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "read" as const, agents };
          l.agents = row;
          return row;
        } catch {
          const row: HostedAgents = { space, observedAt: new Date().toISOString(), state: "unreadable" as const, message: "Could not read agents for this space." };
          l.agents = row;
          return row;
        }
      }));
      for (const space of blockedUnits.keys()) if (!observations.some(row => row.space === space)) observations.push({ space, observedAt: new Date().toISOString(), state: "unreadable", message: "Could not verify the retained Manager for this space." });
      let bytes = 0;
      return observations.map(row => {
        bytes += Buffer.byteLength(JSON.stringify(row));
        return bytes <= HOSTED_AGENT_INVENTORY_BYTES ? row : { space: row.space, observedAt: row.observedAt, state: "unreadable" as const, message: "Could not read agents within the local response limit." };
      });
    },
    async preparedGenerationEvidence(): Promise<{ prepared: boolean; managers: { space: string; seats: number; fenced: boolean }[] }> {
      // Only a prepared restart has evidence to give. An ordinary status asks no Manager anything.
      if (!generationPrepared) return { prepared: false, managers: [] };
      const rows = await Promise.all([...live.values()].filter(l => l.child).map(async l => {
        const child = l.child!;
        const work = await generationCall(child, randomUUID(), "inspect");
        if (work === undefined || l.child !== child) throw new Error(`hosted Manager for ${l.view.space} changed during prepared observation`);
        return { space: l.view.space, seats: work.seats, fenced: generationPrepared && generationAttempts.has(child) && !work.workflowsActive };
      }));
      return { prepared: generationPrepared, managers: rows };
    },
    async generationSeats(): Promise<{ space: string; seats: number }[]> {
      const rows = await observeGenerationWork(live.values(), generationCall);
      assertNoHostedWorkflows(rows);
      return rows.map(({ l, work }) => ({ space: l.view.space, seats: work.seats }));
    },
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
        await Promise.all([...live.values()].map((l) => l.healthTask));
        // A timed-out prepare can still have landed. Roll back every retained attempt before retrying.
        if (!workflowHoldOwner) for (const [child, attemptId] of generationAttempts) {
          await generationCall(child, attemptId, "abort");
          generationAttempts.delete(child);
        }
        await Promise.all([...live.values()].map((l) => l.starting));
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
    async repairCleanup(space: string): Promise<HostedManager & { readonly repair: StaleCleanupOutcome }> {
      await attachingUnits;
      if (blockedUnits.has(space) || live.get(space)?.child instanceof ManagerUnit) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "The hosted Manager's unit must be verified dead before repairing its registration", "The background service kept the Manager registration.");
      const outcome = await repairStaleCleanup(await staleCleanupDeps(home, space, {
        rebind: (cleanup, current) => {
          rebindRemovedManagerCleanup(home, cleanup, current);
          rmSync(refusalFile(space), { force: true });
          live.delete(space);
        },
        start: async () => { await start(space); },
        finishDisconnect: async () => { await this.disconnect(space); },
      }));
      notify();
      return { ...status(space), repair: outcome };
    },
    async disconnect(space: string, options?: { account?: boolean; local?: boolean }): Promise<{ skippedRemoteInstanceId?: string } | undefined> {
      await attachingUnits;
      if (blockedUnits.has(space)) throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", "The retained Manager could not be verified; its registration and hosting intent were kept", "The background service kept the Manager registration.");
      // A crash during child shutdown must not restore a withdrawn hosting intent.
      const intent = daemonManagerIntentFile(space, home);
      const { file: cleanupFile, saveCleanup, remove } = observedCleanupWrites(home, space, writes?.failed);
      const hadIntent = existsSync(intent);
      const l = live.get(space);
      const target = l?.child instanceof ManagerUnit ? await l.child.withdrawalTarget() : undefined;
      if (l?.child instanceof ManagerUnit && !target && options?.local) throw new Error("Cannot verify the retained Manager's sign-in");
      if (target) writeManagerWithdrawal(home, space, target, options?.local === true);
      remove(intent);
      if (l) {
        l.stopping = true;
        if (l.timer) clearTimeout(l.timer);
        if (l.healthTimer) clearTimeout(l.healthTimer);
        await stopChild(l);
        await l.healthTask;
        await l.starting;
      }
      const held = l ?? { view: status(space), stopping: true, failures: 0 };
      let instanceId = held.view.instanceId ?? (!options?.local ? readManagerCleanup(home, space)?.instanceId : undefined);
      if (options?.local && !instanceId) {
        try { instanceId = readManagerCleanup(home, space)?.instanceId; } catch {}
      }
      let knownIdpUrl: string | undefined;
      let authMissing = false;
      const remedy = () => authMissing && knownIdpUrl
        ? `run \`${loginRecoveryCommand(knownIdpUrl)}\`, then retry \`cotal daemon service-disconnect --space ${space}\``
        : cleanupRemedy(space, instanceId, knownIdpUrl);
      const incomplete = (reason: string): never => {
        live.set(space, held);
        refuse(held, reason, remedy());
        if (held.view.registrationCleanup === "pending") {
          held.view = { ...held.view, state: "stopped", pid: undefined };
          remove(refusalFile(space));
        }
        throw new HostedManagerRefusal("MANAGER_UNAVAILABLE", reason, command(remedy()));
      };
      if (!options?.local && held.view.registrationCleanup === "unknown") incomplete("Manager registration removal is unconfirmed; no automatic request was repeated");
      try {
        instanceId = remoteManagerClient.loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space) ?? instanceId;
      }
      catch { incomplete("the recorded Manager identity could not be read; its registration may be left behind"); }
      if (!l && !hadIntent && !instanceId && !existsSync(refusalFile(space)) && !existsSync(managerCleanupFile(home, space))) {
        if (!options?.local) remove(withdrawalFile(intent));
        return undefined;
      }
      live.set(space, held);
      let skippedRemoteInstanceId: string | undefined;
      if (options?.local) {
        remove(cleanupFile);
        held.view = { ...held.view, registrationCleanup: undefined };
        skippedRemoteInstanceId = instanceId;
      } else if (instanceId) {
        await deregisterHostedManagerInstance({
          home, space, instanceId, held, incomplete, refuse, remedy,
          markAuthMissing: (idpUrl) => { authMissing = true; knownIdpUrl = idpUrl; },
          saveCleanup,
          removeCleanup: () => remove(cleanupFile),
        });
      }
      held.view = { ...held.view, state: "stopped", pid: undefined, reason: undefined, lastRefusal: undefined, next: options?.account ? "enable this space for this computer in the dashboard to host its Manager again" : `run \`cotal daemon setup --space ${space}\` to host its Manager again` };
      held.agents = undefined; held.startupFailure = undefined;
      if (target && options?.local) writeManagerWithdrawal(home, space, target, true, true);
      else if (!options?.local) remove(withdrawalFile(intent));
      remove(refusalFile(space));
      notify();
      return skippedRemoteInstanceId ? { skippedRemoteInstanceId } : undefined;
    },
    async resume(remoteWithdrawals: string[] = []) {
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
    async close(retain = () => false) {
      closed = true;
      clearTimeout(adoptionRetry);
      clearInterval(generationReaper);
      await Promise.all([...live.values()].map(async (l) => {
        l.stopping = true;
        closeProbeSession(l);
        if (l.timer) clearTimeout(l.timer);
        if (l.healthTimer) clearTimeout(l.healthTimer);
        if (retain() && l.child instanceof ManagerUnit) l.child.release();
        else await stopChild(l);
        await l.healthTask;
        await l.starting?.catch(() => {});
        await l.refreshing;
      }));
    },
  };
  return api;
}
