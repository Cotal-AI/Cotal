import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { JetStreamApiCodes, JetStreamApiError, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import {
  deprovisionTargetPrincipal,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  type SpaceAuth,
} from "@cotal-ai/core";
import {
  assertRecordIdentity,
  authDir,
  BOUNDARY_HOLD_LOG,
  brokerAddressKey,
  CommandFailure,
  createBoundaryHoldLoop,
  DELIVERY_PROCESS,
  findMesh,
  identityRecord,
  loadSpaceAuth,
  loopbackListeners,
  NATS_PIDFILE,
  readMaintenanceJournal,
  readNatsInfoGreeting,
  readPidfile,
  readProcessRecord,
  resolveControlTarget,
  verifyIdentityPin,
  localProcessPath,
  type BoundaryHoldHandle,
  type BoundaryHoldReleaseResult,
  type BoundaryHoldResumeFailure,
  type BoundaryHoldSeat,
  type ControlTarget,
  type ServiceAdapterPreservedStop,
} from "@cotal-ai/workspace";
import { askManager, type ManagerReply } from "@cotal-ai/workspace/control";
import { cliControl } from "../lib/control.js";
import { ensureDelivery } from "../lib/delivery-proc.js";
import { processRecorded, stopLocalProcess } from "../lib/local-process-stop.js";
import { clearManagerArtifacts, MANAGER_PROCESS, startManagerDetached } from "../lib/manager-proc.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { observeServiceProcess, serviceInstances, serviceInstanceStore, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { prepareNativeServiceStop, startProcessService, stopProcessService } from "../lib/service-process.js";
import { readStackJournal, STACK_DEFINITION } from "../lib/stack-journal.js";
import { localUpdateManagers, type OwnUpdateManager, type UpdateManager } from "../lib/update-managers.js";
import { seedInstallationCurrent } from "../seed/reconcile.js";
import {
  LEGACY_BOUNDARY_CUTOVER_CAP_MS,
  legacyStayLine,
  MAX_PAUSE_SLICE_MS,
  runLocalLegacyBoundaryCutover,
  type LocalLegacyCutoverDeps,
  type LocalLegacyCutoverSeat,
} from "./update-legacy-cutover.js";
import { verifyGlobalEntry } from "./update-process.js";

function isOwnManager(manager: UpdateManager): manager is OwnUpdateManager {
  return manager.ownership !== "foreign";
}

function selectOwnManagers(target: Record<string, unknown>): OwnUpdateManager[] {
  let observed: UpdateManager[];
  try {
    observed = localUpdateManagers(target);
  } catch {
    return [];
  }
  return observed.filter((m): m is OwnUpdateManager => {
    if (!isOwnManager(m)) return false;
    if (typeof target.space === "string" && m.space !== target.space) return false;
    if (typeof target.server === "string" && brokerAddressKey(m.server) !== brokerAddressKey(target.server)) return false;
    if (typeof target.on === "string" && m.instanceId !== target.on) return false;
    return true;
  });
}

/** Whether at least one same-home local legacy Manager is registered and eligible for CLI cutover. */
export async function hasEligibleLocalLegacyCutover(target: Record<string, unknown>): Promise<boolean> {
  if (typeof target.creds === "string") return false;
  const own = selectOwnManagers(target);
  for (const m of own) {
    try {
      if (readMaintenanceJournal(m.root) !== undefined) continue;
    } catch {
      continue;
    }
    const mesh = findMesh(m.space);
    if (mesh?.mode === "user" && mesh.userAuth?.remote === true) continue;
    return true;
  }
  return false;
}

function isOwnedLoopbackBroker(root: string, space: string, servers: string): boolean {
  if (process.platform !== "linux") return false;
  const holders = loopbackListeners(servers);
  if (holders.length !== 1) return false;
  const listenerPid = holders[0]!;
  const snapshot = readStackJournal(root);
  if (snapshot) {
    const broker = snapshot.journal.members.find((m) => m.role === "broker");
    if (broker?.process && assertRecordIdentity(broker.process).kind === "match" && broker.process.pid === listenerPid) {
      return true;
    }
  }
  const pidPath = localProcessPath(NATS_PIDFILE, { root, space });
  const pin = verifyIdentityPin(pidPath);
  return pin.kind === "match" && pin.record.pid === listenerPid;
}

function createOpenModeHoldLoop(
  space: string,
  servers: string,
  capMs: number,
  pauseSliceMs: number,
  log: (line: string) => void,
): BoundaryHoldHandle {
  const dmS = dmStream(space);
  const dlvS = dlvStream(space);
  const capAtMs = Date.now() + Math.max(1, Math.floor(capMs));
  const sliceMs = Math.min(Math.max(100, Math.floor(pauseSliceMs)), MAX_PAUSE_SLICE_MS);
  const heldNames = new Set<string>();
  const heldDurables: { dm: string; dlv: string }[] = [];
  let nc: NatsConnection | undefined;
  let jsm: JetStreamManager | undefined;
  let closed = false;
  let capReached = false;

  const ensureClient = async (): Promise<JetStreamManager> => {
    if (jsm) return jsm;
    nc = await connect({ servers, maxReconnectAttempts: 0 });
    jsm = await jetstreamManager(nc);
    return jsm;
  };

  const releaseAll = async (okLog: string, failLog: string): Promise<BoundaryHoldReleaseResult> => {
    closed = true;
    const failed: BoundaryHoldResumeFailure[] = [];
    if (jsm) {
      for (const pair of heldDurables) {
        for (const [stream, durable] of [[dmS, pair.dm], [dlvS, pair.dlv]] as const) {
          try {
            await jsm.consumers.resume(stream, durable);
          } catch (error) {
            if (!(error instanceof JetStreamApiError && error.code === JetStreamApiCodes.ConsumerNotFound)) {
              failed.push({ stream, durable, reason: error instanceof Error ? error.message : String(error) });
            }
          }
        }
      }
    }
    heldDurables.length = 0;
    heldNames.clear();
    await nc?.close().catch(() => {});
    nc = undefined;
    jsm = undefined;
    const ok = failed.length === 0;
    log(ok ? okLog : failLog);
    return { ok, failed };
  };

  return {
    get capAtMs() { return capAtMs; },
    get capReached() { return capReached || Date.now() >= capAtMs; },
    get heldSeats(): ReadonlySet<string> { return heldNames; },
    async holdSeat(seat: BoundaryHoldSeat) {
      if (closed || Date.now() >= capAtMs) { capReached = true; return { paused: false, pauseUntilMs: capAtMs }; }
      const mgr = await ensureClient();
      const target = deprovisionTargetPrincipal({ principal: seat.principal, lifecycleUid: seat.lifecycleUid });
      const dm = dmDurable(target.owner, target.actor, target.lifecycleUid);
      const dlv = dlvDurable(target.owner, target.actor, target.lifecycleUid);
      const untilMs = Math.min(Date.now() + sliceMs, capAtMs);
      const until = new Date(untilMs);
      const [dmRes, dlvRes] = await Promise.all([
        mgr.consumers.pause(dmS, dm, until),
        mgr.consumers.pause(dlvS, dlv, until),
      ]);
      const paused = dmRes.paused && dlvRes.paused;
      if (paused) {
        heldNames.add(seat.name);
        heldDurables.push({ dm, dlv });
        log(BOUNDARY_HOLD_LOG.placed);
      }
      return { paused, pauseUntilMs: untilMs };
    },
    async liftAll() { return await releaseAll(BOUNDARY_HOLD_LOG.lifted, BOUNDARY_HOLD_LOG.liftFailed); },
    async abandon() { return await releaseAll(BOUNDARY_HOLD_LOG.abandoned, BOUNDARY_HOLD_LOG.abandonFailed); },
    async close() { closed = true; await nc?.close().catch(() => {}); nc = undefined; jsm = undefined; },
  };
}

function parseSeatsFromPs(data: unknown): LocalLegacyCutoverSeat[] {
  if (!Array.isArray(data)) return [];
  const seats: LocalLegacyCutoverSeat[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (typeof r.name !== "string" || typeof r.lifecycleUid !== "string") continue;
    const principal = typeof r.principal === "string"
      ? r.principal
      : typeof r.id === "string"
        ? (r.id.includes(".") ? r.id : `local.${r.id}`)
        : `local.${r.name}`;
    seats.push({
      name: r.name,
      principal,
      lifecycleUid: r.lifecycleUid,
      sessionId: typeof r.sessionId === "string" ? r.sessionId : "",
      connector: typeof r.agent === "string" ? r.agent : typeof r.connector === "string" ? r.connector : "unknown",
      handedOff: r.handedOff === true,
      seatHome: r.seatHome === true,
      once: r.once === true,
    });
  }
  return seats;
}

async function stopControllerManager(
  space: string,
  attemptId: string,
  preparedInventory: unknown,
): Promise<string> {
  const rows = serviceInstances(space, STACK_DEFINITION.manager);
  const inst = rows[0];
  if (!inst) throw new Error("controller manager instance missing");
  const def = serviceDefinitionStore(space).read(inst.record.value.definition);
  if (!def) throw new Error("controller manager definition missing");
  const preserved: ServiceAdapterPreservedStop = {
    attemptId,
    inventorySha256: createHash("sha256").update(JSON.stringify(preparedInventory ?? {})).digest("hex"),
  };
  const plan = await prepareNativeServiceStop(def, inst, false, preserved);
  if (!plan) throw new Error("controller manager preserved-exit stop plan unavailable");
  const self = identityRecord(process.pid);
  if (!("token" in self)) throw new Error("process creation identity unavailable");
  const requestId = randomUUID();
  const stopped = await stopProcessService(def, serviceInstanceStore(space).read(inst.name)!, undefined, {
    plan,
    withAgents: false,
    preserved,
    requestId,
  });
  const native = stopped.instance.record.value.nativeStop;
  if (!native || native.nativeStop !== "preserved-exit-returned" || native.requestId !== requestId) {
    throw new Error("controller manager stop did not confirm preserved-exit-returned");
  }
  return stopped.instance.name;
}

function verifyAttemptReply(
  res: ManagerReply,
  expectedInstanceId: string,
  expectedEpoch: number,
  expectedAttemptId: string,
  verb: string,
): void {
  if (!res.ok) throw new Error(`${verb} refused by candidate manager`);
  if (res.managerInstanceId !== expectedInstanceId) {
    throw new Error(`${verb} answered by an unexpected manager instance`);
  }
  if (res.managerEpoch !== expectedEpoch) {
    throw new Error(`${verb} answered at an unexpected manager epoch`);
  }
  const replyAttemptId = (res.data as { attemptId?: unknown } | undefined)?.attemptId;
  if (replyAttemptId !== expectedAttemptId) {
    throw new Error(`${verb} answered for an unexpected resume attempt`);
  }
}

async function waitForCandidateManagerReady(
  manager: OwnUpdateManager,
  sourceEpoch: number,
  timeoutMs = 20_000,
): Promise<{ target: ControlTarget; epoch: number }> {
  const pin = { instanceId: manager.instanceId, minEpoch: sourceEpoch + 1 };
  const deadline = Date.now() + timeoutMs;
  let lastError = "replacement manager did not answer within readiness deadline";
  for (;;) {
    try {
      const target = await resolveControlTarget(
        { space: manager.space, server: manager.server },
        "control-caller-admin",
        manager.instanceId,
        { onRefusal: "throw", readOnly: true },
      );
      const ready = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "owner", 2_000, pin);
      if (ready.ok) {
        const resumeRequired = (ready.data as { stopImpact?: { resumeRequired?: unknown } } | undefined)?.stopImpact?.resumeRequired === true;
        if (
          ready.managerInstanceId === manager.instanceId &&
          typeof ready.managerEpoch === "number" &&
          ready.managerEpoch > sourceEpoch &&
          resumeRequired
        ) {
          return { target, epoch: ready.managerEpoch };
        }
      }
      if (ready.error) lastError = "replacement manager status rejected";
    } catch {
      lastError = "replacement manager readiness poll failed";
    }
    if (Date.now() >= deadline) throw new Error(lastError);
    await new Promise((done) => setTimeout(done, 150));
  }
}

/** The delivery member of this folder's stack, when its journal names one for `space`.
 *
 *  WHO OWNS DELIVERY IS READ FROM THE JOURNAL ALONE, never from whether the member happens to be
 *  running. A member whose daemon crashed, or one an earlier release's cut stopped and replaced with
 *  an unrecorded plain daemon, is still the controller's: reading ownership from the observation
 *  instead would hand those stacks to the plain path, which stops whatever pid record it finds and
 *  starts a daemon the stack records nothing about. That is the disagreement between the two status
 *  surfaces this branch exists to remove, and the state a cut now heals rather than repeats.
 *
 *  Undefined means the journal names no delivery member, so the controller owns no daemon here and
 *  the plain local-process path is the right one. A named member whose instance record or definition
 *  is missing refuses instead: its controller stop and restart cannot be established, and nothing
 *  has been stopped at that point. Neither refusal names a command, because no single command
 *  recovers a stack member from a missing record today, and a stack member's record refusal names
 *  no command (`service-process.ts` staleRevisionInstance). */
function stackDeliveryMember(
  root: string,
  space: string,
): { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } | undefined {
  const journal = readStackJournal(root)?.journal;
  const instanceId = journal?.space === space ? journal.members.find((row) => row.role === "delivery")?.instanceId : undefined;
  if (!instanceId) return undefined;
  const instance = serviceInstances(space, STACK_DEFINITION.delivery).find((row) => row.name === instanceId);
  if (!instance)
    throw new CommandFailure("refused", "CONFLICT", `the stack's delivery member ${instanceId} has no instance record, so its controller stop and restart could not be established and nothing was stopped`, {
      target: { space, definition: STACK_DEFINITION.delivery, instance: instanceId },
    });
  const definition = serviceDefinitionStore(space).read(instance.record.value.definition);
  if (!definition)
    throw new CommandFailure("refused", "CONFLICT", `the stack's delivery member ${instance.name} has no readable definition, so its controller stop and restart could not be established and nothing was stopped`, {
      target: { space, definition: instance.record.value.definition, instance: instance.name },
    });
  return { definition, instance };
}

/** What the plain delivery pid record beside a journal member shows, read the way the delivery
 *  adapter's own launch reads it: the same `readPidfile` plus `readProcessRecord` pair, and the same
 *  treatment of an empty record, which `readProcessRecord` calls `absent` while the launch refuses
 *  it. One read, taken before anything is stopped, decides both whether a daemon was serving and
 *  whether the fence may touch this stack at all.
 *
 *  `ours` is `alive`: a live pid whose command line read as this component's, or one whose command
 *  line could not be read at all, which `pid.ts` keeps trusted rather than demoting on a failed
 *  read. Here that means a live pid we cannot identify counts as a serving daemon, so the fence
 *  starts delivery again afterwards rather than leaving the stack without one.
 *
 *  `dead` keeps its record: there is a file to clear once the member is stopped. `absent` has
 *  nothing behind it and nothing to clear. Anything else is a record the member could not be
 *  launched over either, because the adapter's own launch refuses exactly these. */
function readPlainDelivery(ctx: { root: string; space: string }): { kind: "absent" | "dead" | "ours" | "blocked"; path: string; state: string } {
  const path = localProcessPath(DELIVERY_PROCESS.pidFile, ctx);
  const raw = readPidfile(path);
  const state = readProcessRecord(path, DELIVERY_PROCESS.isOwnCommand!).state;
  if (raw === "") return { kind: "blocked", path, state: "empty" };
  if (state === "absent" || state === "dead") return { kind: state, path, state };
  return { kind: state === "alive" ? "ours" : "blocked", path, state };
}

/** The Plane-3 fence for a stack whose journal names a delivery member. `ensureDelivery` is never
 *  called here: the controller owns this daemon, so the controller stops and starts it.
 *
 *  The plain record beside the member is read FIRST, before anything stops. A record that is
 *  neither absent, nor a dead record, nor this folder's own running daemon refuses here: the member
 *  could not be launched over it afterwards either, so stopping the member first would leave
 *  delivery down with no way to bring it back.
 *
 *  Only two things count as a daemon that was serving: the member's process observed running, or
 *  that plain record read as our own live daemon. The existence of a record counts for nothing; a
 *  dead pidfile beside a dead member is a husk, and treating it as evidence would have a cut start
 *  a daemon the folder was not running.
 *
 *  The member's stop runs whatever its process shows. For a process observed gone it returns and
 *  settles the record to `stopped`; for a foreign or unreadable one, or an exit it cannot establish,
 *  it throws, and those throws escape before the second stop. The plain record is then cleared
 *  through the local stop: that record is the daemon an earlier release's cut started outside the
 *  controller, or a husk its crash left. After the preflight, a throw from that second stop means
 *  the record changed underneath the fence, and by then the member IS stopped, so the error says so
 *  instead of reading as a cut where nothing happened. No restart is attempted there: it would be
 *  refused over the same record.
 *
 *  The release starts the member's own instance again, so the record names the process that serves
 *  and the daemon keeps the credential its recorded definition names. A fence that found nothing
 *  serving hands back a no-op release: a cut does not start a daemon this folder was not running. */
async function fenceControllerDelivery(
  root: string,
  space: string,
  member: { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot },
): Promise<() => Promise<void>> {
  const ctx = { root, space };
  const plain = readPlainDelivery(ctx);
  if (plain.kind === "blocked")
    throw new CommandFailure("refused", "CONFLICT", `the plain delivery record at ${plain.path} is ${plain.state}, so it is neither absent, a dead record nor this folder's own delivery daemon, and the stack's delivery member ${member.instance.name} could not be started again over it; nothing was stopped`, {
      target: { space, definition: STACK_DEFINITION.delivery, instance: member.instance.name, path: plain.path, state: plain.state },
    });
  const wasServing = observeServiceProcess(member.instance.record.value) === "running" || plain.kind === "ours";
  await stopProcessService(member.definition, member.instance);
  try {
    if (processRecorded(DELIVERY_PROCESS, ctx)) await stopLocalProcess(DELIVERY_PROCESS, ctx);
  } catch (error) {
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the stack's delivery member ${member.instance.name} was stopped and is not running, and the plain delivery record at ${plain.path} beside it could not be cleared: ${error instanceof Error ? error.message : String(error)}`, {
      target: { space, definition: STACK_DEFINITION.delivery, instance: member.instance.name, path: plain.path },
    });
  }
  if (!wasServing) return async () => {};
  return async () => { await startProcessService(member.definition, { instance: member.instance.name }); };
}

/** Build live cutover collaborators for one local legacy Manager instance. */
export function buildLiveCutoverDeps(
  manager: OwnUpdateManager,
  controlTarget: ControlTarget,
  stackKind: "controller" | "pidfile",
  spaceAuth: SpaceAuth | undefined,
  sourceEpoch: number,
): LocalLegacyCutoverDeps {
  const pin = { instanceId: manager.instanceId };
  const candidatePin = { instanceId: manager.instanceId, minEpoch: sourceEpoch + 1 };
  let preparedInventory: unknown;
  let stoppedInstanceName: string | undefined;
  let durableCommitToken: string | undefined;
  let candidate: { target: ControlTarget; epoch: number } | undefined;

  return {
    openHoldLoop: async (opts) => (
      opts.auth
        ? createBoundaryHoldLoop({ space: opts.space, servers: opts.servers, auth: opts.auth, capMs: opts.capMs, pauseSliceMs: opts.pauseSliceMs, log: opts.log })
        : createOpenModeHoldLoop(opts.space, opts.servers, opts.capMs, opts.pauseSliceMs, opts.log)
    ),
    readBrokerGreeting: async (servers) => {
      const info = await readNatsInfoGreeting(servers);
      if (!info) throw new Error("broker greeting unavailable");
      return {
        jetstream: info.jetstream === true,
        authRequired: info.auth_required === true,
        ...(typeof info.server_name === "string" ? { serverName: info.server_name } : {}),
      };
    },
    isOwnedBroker: isOwnedLoopbackBroker,
    verifyEntry: (root, targetVersion) => {
      if (existsSync(join(root, "cotal-ai", "package.json"))) verifyGlobalEntry(root, targetVersion);
    },
    isSeedCurrent: () => seedInstallationCurrent(),
    hasMaintenanceJournal: (root) => readMaintenanceJournal(root) !== undefined,
    checkSeatIdle: async (seat) => {
      const reply = await askManager(cliControl, controlTarget.space, controlTarget.server, "ps", undefined, controlTarget.auth, "owner", 8_000, pin);
      if (!reply.ok || !Array.isArray(reply.data)) return false;
      const found = reply.data.find((row) => row && typeof row === "object" && (row as { name?: unknown }).name === seat.name) as { status?: unknown; state?: unknown } | undefined;
      if (!found) return true;
      const state = typeof found.status === "string" ? found.status : typeof found.state === "string" ? found.state : "idle";
      return state === "idle" || state === "ready" || state === "exited";
    },
    fenceDelivery: async () => {
      const member = stackDeliveryMember(manager.root, manager.space);
      if (member) return await fenceControllerDelivery(manager.root, manager.space, member);
      const ctx = { root: manager.root, space: manager.space };
      if (!processRecorded(DELIVERY_PROCESS, ctx)) return async () => {};
      await stopLocalProcess(DELIVERY_PROCESS, ctx);
      return async () => {
        await ensureDelivery({ space: manager.space, server: manager.server, open: !spaceAuth });
      };
    },
    preparePreservation: async (attemptId) => {
      const res = await askManager(cliControl, controlTarget.space, controlTarget.server, "preparePreservation", { attemptId }, controlTarget.auth, "owner", 10_000, pin);
      if (!res.ok) return { ok: false, reason: "prepare-preservation-refused" };
      preparedInventory = (res.data as { inventory?: unknown } | undefined)?.inventory;
      return { ok: true };
    },
    abortPreservation: async (attemptId) => {
      await askManager(cliControl, controlTarget.space, controlTarget.server, "abortPreservation", { attemptId }, controlTarget.auth, "owner", 10_000, pin).catch(() => {});
    },
    commitPreservation: async (attemptId) => {
      const res = await askManager(cliControl, controlTarget.space, controlTarget.server, "commitPreservation", { attemptId }, controlTarget.auth, "owner", 120_000, pin);
      if (!res.ok) return { ok: false, reason: "commit-preservation-refused" };
      const body = res.data as { state?: unknown; failures?: unknown[] } | undefined;
      if (body?.state !== "preserved" || (body.failures?.length ?? 0) !== 0) {
        return { ok: false, reason: "commit-preservation-incomplete" };
      }
      return { ok: true };
    },
    stopSourceManager: async (attemptId) => {
      if (stackKind === "controller") {
        stoppedInstanceName = await stopControllerManager(manager.space, attemptId, preparedInventory);
        return;
      }
      await stopLocalProcess(MANAGER_PROCESS, { root: manager.root, space: manager.space });
      clearManagerArtifacts(manager.space, manager.root);
    },
    startCandidateManager: async (attempt) => {
      if (stackKind === "controller") {
        const def = serviceDefinitionStore(manager.space).read(STACK_DEFINITION.manager);
        if (!def) throw new Error("controller manager definition missing");
        const adapterAttempt = "kind" in attempt ? attempt : { kind: "maintenance-resume" as const, attemptId: attempt.resumeAttempt };
        await startProcessService(def, {
          ...(stoppedInstanceName ? { instance: stoppedInstanceName } : {}),
          attempt: adapterAttempt,
        });
        return;
      }
      const resumeAttempt = "attemptId" in attempt ? attempt.attemptId : attempt.resumeAttempt;
      const prevCwd = process.cwd();
      try {
        if (prevCwd !== manager.root) process.chdir(manager.root);
        startManagerDetached({ space: manager.space, server: manager.server, runtime: "pty", resumeAttempt });
      } finally {
        if (process.cwd() !== prevCwd) process.chdir(prevCwd);
      }
    },
    resumeCandidate: async (attemptId) => {
      candidate = await waitForCandidateManagerReady(manager, sourceEpoch);
      const res = await askManager(cliControl, candidate.target.space, candidate.target.server, "resumePreserved", { attemptId, inventory: preparedInventory }, candidate.target.auth, "owner", 600_000, candidatePin);
      verifyAttemptReply(res, manager.instanceId, candidate.epoch, attemptId, "resume-preserved");
      const agents = Array.isArray((res.data as { agents?: unknown } | undefined)?.agents)
        ? ((res.data as { agents: Record<string, unknown>[] }).agents)
        : [];
      return {
        resumedLifecycleUids: agents.map((a) => String(a.lifecycleUid ?? "")).filter(Boolean),
        resumedSessions: agents.map((a) => String(a.sessionId ?? "")).filter(Boolean),
      };
    },
    commitResume: async (attemptId) => {
      const active = candidate ?? await waitForCandidateManagerReady(manager, sourceEpoch);
      candidate = active;
      const res = await askManager(cliControl, active.target.space, active.target.server, "commitResume", { attemptId }, active.target.auth, "owner", 40_000, candidatePin);
      verifyAttemptReply(res, manager.instanceId, active.epoch, attemptId, "commit-resume");
      const token = (res.data as { durableCommitToken?: unknown } | undefined)?.durableCommitToken;
      if (typeof token === "string" && token.length > 0) durableCommitToken = token;
    },
    finalizeResume: async (attemptId) => {
      const active = candidate ?? await waitForCandidateManagerReady(manager, sourceEpoch);
      const args = durableCommitToken ? { attemptId, durableCommitToken } : { attemptId };
      const res = await askManager(cliControl, active.target.space, active.target.server, "finalizeResume", args, active.target.auth, "owner", 40_000, candidatePin);
      verifyAttemptReply(res, manager.instanceId, active.epoch, attemptId, "finalize-resume");
    },
  };
}

/** Run local CLI boundary-hold cutovers for all eligible same-home legacy Managers matching `target`. */
export async function cutoverLocalLegacyManagers(
  target: Record<string, unknown>,
  targetVersion: string,
): Promise<{ ok: boolean; userLines: string[] }> {
  const userLines: string[] = [];
  // An interrupted cut reached the call that stops the source Manager and did not finish the move.
  // Whether that Manager died is not known here, which is why the cut reports no state it did not
  // observe, and why the update is not a success whatever else it did. Every other outcome keeps the
  // result this function had.
  let ok = true;
  const own = selectOwnManagers(target);
  for (const manager of own) {
    const controlTarget = await resolveControlTarget(
      { space: manager.space, server: manager.server },
      "control-caller-admin",
      manager.instanceId,
      { onRefusal: "throw", readOnly: true },
    );
    const pin = { instanceId: manager.instanceId };
    const statusRes = await askManager(cliControl, controlTarget.space, controlTarget.server, "managerStatus", undefined, controlTarget.auth, "owner", 10_000, pin);
    if (!statusRes.ok) continue;
    const statusData = (statusRes.data ?? {}) as { version?: unknown; custody?: unknown };
    const oldVersion = typeof statusData.version === "string" ? statusData.version : "unknown";
    const custody = statusData.custody === "custodied" ? "custodied" : "legacy";
    if (oldVersion === targetVersion || custody === "custodied") continue;
    const sourceEpoch = statusRes.managerEpoch;
    if (typeof sourceEpoch !== "number" || !Number.isInteger(sourceEpoch) || sourceEpoch < 0) {
      userLines.push(legacyStayLine(manager.space, oldVersion));
      continue;
    }

    const psRes = await askManager(cliControl, controlTarget.space, controlTarget.server, "ps", undefined, controlTarget.auth, "owner", 10_000, pin);
    const seats = psRes.ok ? parseSeatsFromPs(psRes.data) : [];
    const mesh = findMesh(manager.space);
    const remoteAuthority = mesh?.mode === "user" && mesh.userAuth?.remote === true;
    const spaceAuth = remoteAuthority ? undefined : loadSpaceAuth(authDir(manager.root), manager.space);
    const mode: "auth" | "open" | "user" = remoteAuthority ? "user" : spaceAuth ? "auth" : "open";
    const stackKind = serviceInstances(manager.space, STACK_DEFINITION.manager).length > 0 ? "controller" : "pidfile";
    const snapshot = readStackJournal(manager.root);
    const recordedServerName = typeof (snapshot?.journal as { serverName?: unknown } | undefined)?.serverName === "string"
      ? (snapshot!.journal as unknown as { serverName: string }).serverName
      : undefined;

    const outcome = await runLocalLegacyBoundaryCutover({
      space: manager.space,
      root: manager.root,
      servers: manager.server,
      mode,
      ...(spaceAuth ? { auth: spaceAuth } : {}),
      custody,
      remoteAuthority,
      oldVersion,
      targetVersion,
      capMs: LEGACY_BOUNDARY_CUTOVER_CAP_MS,
      stackKind,
      seats,
      sourceEpoch,
      ...(recordedServerName ? { recordedServerName } : {}),
      seededViaReconcile: true,
      deps: buildLiveCutoverDeps(manager, controlTarget, stackKind, spaceAuth, sourceEpoch),
    });
    if (outcome.userLine) userLines.push(outcome.userLine);
    // A stay that a throw caused says why, under the line that says the host did not move. Without
    // it the operator of a stack whose delivery records a cut cannot read is told only that nothing
    // happened.
    if (outcome.refusal)
      userLines.push(outcome.refusal.remedy ? `${outcome.refusal.message}. ${outcome.refusal.remedy}.` : `${outcome.refusal.message}.`);
    if (outcome.kind === "interrupted") ok = false;
  }
  return { ok, userLines };
}
