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
  createBoundaryHoldLoop,
  DELIVERY_PROCESS,
  findMesh,
  identityRecord,
  loadSpaceAuth,
  loopbackListeners,
  NATS_PIDFILE,
  readMaintenanceJournal,
  readNatsInfoGreeting,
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
import { serviceDefinitionStore } from "../lib/service-definitions.js";
import { serviceInstances, serviceInstanceStore } from "../lib/service-instances.js";
import { prepareNativeServiceStop, startProcessService, stopProcessService } from "../lib/service-process.js";
import { readStackJournal, STACK_DEFINITION } from "../lib/stack-journal.js";
import { localUpdateManagers, type OwnUpdateManager, type UpdateManager } from "../lib/update-managers.js";
import { seedInstallationCurrent } from "../seed/reconcile.js";
import {
  deliveryDownLine,
  gradeDelivery,
  LEGACY_BOUNDARY_CUTOVER_CAP_MS,
  legacyStayLine,
  MAX_PAUSE_SLICE_MS,
  runLocalLegacyBoundaryCutover,
  type DeliveryState,
  type HostRecovery,
  type LocalLegacyCutoverDeps,
  type LocalLegacyCutoverOutcome,
  type LocalLegacyCutoverSeat,
} from "./update-legacy-cutover.js";
import { verifyGlobalEntry } from "./update-process.js";

/** How long the recovery waits for a Manager that is already starting to answer once the delivery
 *  daemon is back, before it starts one itself. A candidate inside its own delivery-admin boot wait
 *  retries at one-second intervals, so it finishes within a few seconds of the rail answering. */
const RECOVERY_SETTLE_MS = 10_000;

/** How long the recovery waits for the Manager IT started to answer. */
const RECOVERY_MANAGER_READY_MS = 60_000;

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

/** Poll `managerStatus` until SOME Manager answers for this instance, with no epoch floor, and
 *  report WHAT answered: its reported version and the epoch it answered at.
 *
 *  The poll deliberately has no floor, because the recovery asks whether a Manager is serving again
 *  and a predecessor that survived its own stop answers that honestly. The version and epoch are
 *  returned rather than graded here so one rule decides what they mean: an operator or a supervisor
 *  can start a retained OLDER CLI for this root and instance while recovery is running, and that
 *  Manager answers this probe too. Reporting it as the installed release would be a claim this
 *  function has no evidence for. */
async function waitForAnyManagerServing(
  manager: OwnUpdateManager,
  timeoutMs: number,
): Promise<{ serving: boolean; version?: string; epoch?: number }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const target = await resolveControlTarget(
        { space: manager.space, server: manager.server },
        "control-caller-admin",
        manager.instanceId,
        { onRefusal: "throw", readOnly: true },
      );
      const ready = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "owner", 2_000, { instanceId: manager.instanceId });
      if (ready.ok) {
        const version = (ready.data as { version?: unknown } | undefined)?.version;
        return {
          serving: true,
          ...(typeof version === "string" && version.length > 0 ? { version } : {}),
          ...(typeof ready.managerEpoch === "number" ? { epoch: ready.managerEpoch } : {}),
        };
      }
    } catch { /* keep polling until the deadline; the caller reports the verdict, not each miss */ }
    if (Date.now() >= deadline) return { serving: false };
    await new Promise((done) => setTimeout(done, 250));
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

/** Whether ONE cutover outcome leaves the update successful.
 *
 *  Two observations fail it, and neither is an inference. An interrupted cut did not finish its
 *  move, and nothing seen afterwards turns that into a success: a Manager answering says the host
 *  is reachable again, not that the seats it held were moved, so the exit code does not depend on
 *  which version answered or on any parsed reply. Delivery observed down fails it wherever that was
 *  observed, because the host may still run its old Manager while Plane 3 has lost the backstop
 *  spawn, retirement and the boot joins wait on. */
export function cutoverOutcomeOk(outcome: LocalLegacyCutoverOutcome): boolean {
  return outcome.kind !== "interrupted" && outcome.deliveryDown !== true;
}

/** Bring a stopped agent host back in `cotal up`'s order, for the reason `cotal up` has it: the
 *  daemon binds Plane 3 and the `ctl.delivery-admin` rail first, and only then can a Manager's
 *  registration barrier reach its eviction oracle. A candidate still inside its own boot wait
 *  finishes on its own once the daemon answers, so ask before starting anything over it. Every
 *  failure is carried in `detail` rather than thrown, so the cut reports both the move's failure
 *  and the recovery's. */
async function recoverStoppedHost(
  manager: OwnUpdateManager,
  stackKind: "controller" | "pidfile",
  spaceAuth: SpaceAuth | undefined,
  stoppedInstanceName: string | undefined,
): Promise<HostRecovery> {
  // Graded by the SAME function every other delivery observation uses, so recovery cannot call a
  // live process with an unbound responder "restored" while the cut's own paths call it down. An
  // open mesh runs no delivery daemon, so it is graded `none` and never reported as down.
  let delivery: DeliveryState = "none";
  let detail: string | undefined;
  try {
    const state = spaceAuth
      ? await ensureDelivery({ space: manager.space, server: manager.server })
      : undefined;
    delivery = gradeDelivery(state, spaceAuth ? "auth" : "open");
    if (delivery === "down") detail = "delivery did not come back";
  } catch (e) {
    delivery = "down";
    detail = `starting the delivery daemon failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  const settled = await waitForAnyManagerServing(manager, RECOVERY_SETTLE_MS);
  if (settled.serving) {
    return {
      delivery,
      managerServing: true,
      ...(settled.version === undefined ? {} : { managerVersion: settled.version }),
      ...(settled.epoch === undefined ? {} : { managerEpoch: settled.epoch }),
      ...(detail ? { detail } : {}),
    };
  }
  try {
    if (stackKind === "controller") {
      const def = serviceDefinitionStore(manager.space).read(STACK_DEFINITION.manager);
      if (!def) throw new Error("controller manager definition missing");
      await startProcessService(def, { ...(stoppedInstanceName ? { instance: stoppedInstanceName } : {}) });
    } else {
      const prevCwd = process.cwd();
      try {
        if (prevCwd !== manager.root) process.chdir(manager.root);
        startManagerDetached({ space: manager.space, server: manager.server, runtime: "pty" });
      } finally {
        if (process.cwd() !== prevCwd) process.chdir(prevCwd);
      }
    }
  } catch (e) {
    const why = `restarting the Manager failed: ${e instanceof Error ? e.message : String(e)}`;
    return { delivery, managerServing: false, detail: detail ? `${detail}; ${why}` : why };
  }
  const answered = await waitForAnyManagerServing(manager, RECOVERY_MANAGER_READY_MS);
  const why = answered.serving ? detail : detail ? `${detail}; the restarted Manager did not answer` : "the restarted Manager did not answer";
  return {
    delivery,
    managerServing: answered.serving,
    ...(answered.version === undefined ? {} : { managerVersion: answered.version }),
    ...(answered.epoch === undefined ? {} : { managerEpoch: answered.epoch }),
    ...(why ? { detail: why } : {}),
  };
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
      const ctx = { root: manager.root, space: manager.space };
      // A space with no recorded delivery daemon has nothing to fence and nothing to restore, so the
      // restore reports no daemon rather than a healthy-looking one. A `running: true` here would be
      // read as an observation of a daemon serving, and on an authenticated space it would carry no
      // responder reading at all.
      if (!processRecorded(DELIVERY_PROCESS, ctx)) return async () => undefined;
      await stopLocalProcess(DELIVERY_PROCESS, ctx);
      return async () => {
        // `ensureDelivery` prints its own refusal and returns `running: false` rather than
        // throwing, so the result has to be read. It is the caller's only signal that the daemon
        // the candidate Manager is about to need is not there.
        const state = await ensureDelivery({ space: manager.space, server: manager.server, open: !spaceAuth });
        return { running: state.running, ...(state.responderBound === undefined ? {} : { responderBound: state.responderBound }) };
      };
    },
    // Asked only after `stopSourceManager` raised an error, and pinned to the SOURCE epoch: a
    // Manager answering at a later epoch is a successor, not the Manager the stop was aiming at.
    sourceManagerAnswers: async () => {
      const res = await askManager(cliControl, controlTarget.space, controlTarget.server, "managerStatus", undefined, controlTarget.auth, "owner", 5_000, pin);
      return res.ok && res.managerEpoch === sourceEpoch;
    },
    recoverHost: async () => await recoverStoppedHost(manager, stackKind, spaceAuth, stoppedInstanceName),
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
    // The reply's agent rows are NOT read. They were, to count the seats a failed cut had resumed,
    // and the rows a partial failure returns are not the shape that read assumed, so the count was
    // wrong exactly when it mattered. Nothing reports a seat count now, so there is nothing to
    // parse: `cotal status` is where an operator reads which agents are running.
    resumeCandidate: async (attemptId) => {
      candidate = await waitForCandidateManagerReady(manager, sourceEpoch);
      const res = await askManager(cliControl, candidate.target.space, candidate.target.server, "resumePreserved", { attemptId, inventory: preparedInventory }, candidate.target.auth, "owner", 600_000, candidatePin);
      verifyAttemptReply(res, manager.instanceId, candidate.epoch, attemptId, "resume-preserved");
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
    if (!cutoverOutcomeOk(outcome)) ok = false;
    if (outcome.deliveryDown) userLines.push(`  ${deliveryDownLine(manager.space, manager.root)}`);
    if (outcome.kind === "interrupted") {
      if (outcome.detail) userLines.push(`  The move stopped at: ${outcome.detail}`);
      if (outcome.hostRecovery?.detail) userLines.push(`  Recovery: ${outcome.hostRecovery.detail}`);
    }
  }
  return { ok, userLines };
}
