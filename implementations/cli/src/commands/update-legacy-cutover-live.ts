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
  canonicalRoot,
  createBoundaryHoldLoop,
  DELIVERY_PROCESS,
  findMesh,
  identityRecord,
  loadSpaceAuth,
  loopbackListeners,
  NATS_PIDFILE,
  oneLine,
  readMaintenanceJournal,
  readNatsInfoGreeting,
  readPidfile,
  recordedLocalProcessPaths,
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
import { askManager, managerAsker, type ManagerAsker, type ManagerReply } from "@cotal-ai/workspace/control";
import { cliControl } from "../lib/control.js";
import { ensureDelivery } from "../lib/delivery-proc.js";
import { processRecorded, stopLocalProcess } from "../lib/local-process-stop.js";
import { clearManagerArtifacts, MANAGER_PROCESS, startManagerDetached } from "../lib/manager-proc.js";
import { rosterOf } from "../lib/manager-choice.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { serviceInstances, serviceInstanceStore, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { prepareNativeServiceStop, startProcessService, stopProcessService } from "../lib/service-process.js";
import { readStackJournal, STACK_DEFINITION } from "../lib/stack-journal.js";
import { type OwnUpdateManager } from "../lib/update-managers.js";
import { desktopRuntimeRoot } from "./update-desktop-app.js";
import { selectUpdateManagers } from "./update-target.js";
import { seedInstallationCurrent } from "../seed/reconcile.js";
import { stackDeliveryMember } from "./update-delivery-repair.js";
import { unusableTempFolder } from "./update-services.js";
import { readRestRecord, reopensAfterSleep, REST_RECORD, restAgents, restingLines, restStayLines, serviceMovesLine, wakeRested, wokenLines, type RestHost, type WakeDeps } from "./update-rest.js";
import { finishLaterLines, keepsVersionLine, listedAgents, managerStack, moveRight, noMoveLines, runningAgentsLines, silentManagerLine, uncheckedAgentsLine, type ListedAgents, type StayingManager } from "./update-stay.js";
import {
  cutoverRefusal,
  LEGACY_BOUNDARY_CUTOVER_CAP_MS,
  legacyStayLine,
  MAX_PAUSE_SLICE_MS,
  runLocalLegacyBoundaryCutover,
  type LocalLegacyCutoverDeps,
  type LocalLegacyCutoverOptions,
  type LocalLegacyCutoverSeat,
} from "./update-legacy-cutover.js";
import { verifyGlobalEntry } from "./update-process.js";

/** How long one sign-in is used. It lasts five minutes, and the longest request below may take two of them. */
const SIGN_IN_USED_MS = 120_000;
const LONGEST_REQUEST_MS = 120_000;
/** How long the new Manager may take to bring the agents back. It starts them one after the other. */
const RESUME_MS = 600_000;

/** A sign-in for this one Manager. */
export const signIn = (manager: OwnUpdateManager): Promise<ControlTarget> =>
  resolveControlTarget({ space: manager.space, server: manager.server }, "control-caller-admin", manager.instanceId, { onRefusal: "throw", readOnly: true });

type AskManager = (command: Parameters<typeof askManager>[3], args: Parameters<typeof askManager>[4], timeoutMs: number) => Promise<ManagerReply>;

/** Ask this Manager over longer than one sign-in lasts, which is renewed on the way. When that fails, the present one
 *  is used and the next request tries again. */
function askerFor(manager: OwnUpdateManager, first: ControlTarget, pin: Parameters<typeof askManager>[8]): AskManager {
  let signedIn = first;
  let signedInAt = Date.now();
  return async (command, args, timeoutMs) => {
    if (Date.now() - signedInAt >= SIGN_IN_USED_MS) {
      const renewed = await signIn(manager).catch(() => undefined);
      if (renewed) [signedIn, signedInAt] = [renewed, Date.now()];
    }
    return await askManager(cliControl, signedIn.space, signedIn.server, command, args, signedIn.auth, signedIn.auth.bearer ? "owner" : "any", timeoutMs, pin);
  };
}

/** Ask this Manager about many agents, over one connection. */
export const askerOver = (manager: OwnUpdateManager, first: ControlTarget): ManagerAsker =>
  managerAsker(cliControl, { instanceId: manager.instanceId }, () => signIn(manager), first);

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** The wait for busy agents. A person at a terminal can end it with Ctrl-C. */
export function waitForAgents(): { watched: boolean; pause: (ms: number) => Promise<boolean>; close: () => void } {
  const watched = process.stdin.isTTY === true && process.stdout.isTTY === true;
  let ended = false, wakeUp = (): void => {};
  const end = (): void => { ended = true; wakeUp(); };
  if (watched) process.on("SIGINT", end);
  return {
    watched,
    pause: async (ms) => {
      if (!ended) await new Promise<void>((done) => { const timer = setTimeout(done, ms); wakeUp = () => { clearTimeout(timer); done(); }; });
      return ended;
    },
    close: () => { process.off("SIGINT", end); },
  };
}

/** Put the running agents of a Manager to sleep, so that it can move, and check the sleeps an earlier update left.
 *  Undefined when all sleep, else what a person reads. */
async function restForMove(cut: LocalLegacyCutoverOptions, staying: StayingManager, agents: ListedAgents, { ask, end }: ManagerAsker, out: (line: string) => void): Promise<string[] | undefined> {
  // Nobody is put to sleep for a move that is refused.
  if (agents.running.length > 0 && await cutoverRefusal(cut) !== undefined) return runningAgentsLines(staying, agents.running);
  const wait = waitForAgents();
  try {
    const rest = await restAgents(staying, {
      ask, watched: wait.watched, pause: wait.pause, out, self: process.env.COTAL_LIFECYCLE_UID,
      reopens: reopensAfterSleep,
    });
    if (rest.kind === "asleep") return undefined;
    return rest.kind === "older" ? runningAgentsLines(staying, agents.running) : restStayLines(staying, rest, readRestRecord(staying));
  } finally { wait.close(); end(); }
}

/** Wake what an update or a stop put to sleep on this Manager, which serves the stack now. True when every agent is awake. */
async function wakeOnNewVersion(manager: OwnUpdateManager, targetVersion: string, out: (line: string) => void, more: Pick<WakeDeps, "sleepStart" | "stopped"> = {}): Promise<boolean> {
  const host: RestHost = { space: manager.space, root: manager.root, targetVersion };
  const record = readRestRecord(host);
  if (!record) return true;
  const { ask, end } = askerOver(manager, await signIn(manager));
  const woken = await wakeRested(host, { ask, pause, ...more }).finally(end);
  for (const line of wokenLines(manager.space, woken, record.by)) out(line);
  return woken.asleep.length === 0;
}

/** When the present sleep of an agent began, as its presence says. */
const shownSleepStart = (manager: OwnUpdateManager): WakeDeps["sleepStart"] => async (lifecycleUid) =>
  (await rosterOf({ space: manager.space, server: manager.server })).find((seen) => seen.lifecycleUid === lifecycleUid && seen.status === "asleep")?.sleep?.at;

/** `cotal up` goes on from an update that ended while agents were asleep: it wakes them once the Manager has the installed
 *  version. Agents that `cotal down --keep-agents` put to sleep wake on whatever version serves the stack. The stack is up by then, so what goes wrong here is said and does not change the result of `up`.
 *  Once `stopped` says that the stack is to stop, no further agent wakes and the rest stay in the record. */
export async function wakeAfterUp(root: string, version: string, out: (line: string) => void, stopped: () => boolean = () => false): Promise<void> {
  for (const { space } of recordedLocalProcessPaths(REST_RECORD, root)) {
    if (space === undefined) continue;
    let by: "stop" | undefined;
    try {
      const record = readRestRecord({ root, space });
      by = record?.by;
      const manager = (await selectUpdateManagers({ space })).managers.find((own) => canonicalRoot(own.root) === canonicalRoot(root));
      if (manager && (by === "stop" || await managerToMove(manager, version) === "current")) await wakeOnNewVersion(manager, version, out, { sleepStart: shownSleepStart(manager), stopped });
      else for (const line of restingLines(record, root)) out(line);
    } catch (error) {
      out(`The space ${space} is up. The agents ${by ? "the stop" : "an update"} had put to sleep there could not be woken: ${oneLine(error instanceof Error ? error.message : String(error))}. Run \`${by ? "cotal up" : "cotal update"}\` to wake them.`);
    }
  }
}

/** Whether at least one same-home local legacy Manager is registered and eligible for CLI cutover. */
export async function hasEligibleLocalLegacyCutover(target: Record<string, unknown>): Promise<boolean> {
  if (typeof target.creds === "string") return false;
  const own = (await selectUpdateManagers(target)).managers;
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

/** The Managers a person was told about before the connectors were updated. Each gets an answer later. */
const announced = new Set<string>();

/** A Manager this update has to move, as it answered. `silent` when it gave no answer, `current` when it
 *  has the version already, undefined when it is held elsewhere. */
async function managerToMove(
  manager: OwnUpdateManager,
  targetVersion: string,
): Promise<{ controlTarget: ControlTarget; oldVersion: string; sourceEpoch: number | undefined } | "silent" | "current" | undefined> {
  const controlTarget = await signIn(manager);
  const reply = await askManager(cliControl, controlTarget.space, controlTarget.server, "managerStatus", undefined, controlTarget.auth, "owner", 10_000, { instanceId: manager.instanceId });
  if (!reply.ok) return "silent";
  const status = (reply.data ?? {}) as { version?: unknown; custody?: unknown };
  const oldVersion = typeof status.version === "string" ? status.version : "unknown";
  if (oldVersion === targetVersion) return "current";
  if (status.custody === "custodied") return undefined;
  return { controlTarget, oldVersion, sourceEpoch: reply.managerEpoch };
}

/** Why a person needs no restart command for this Manager before the update goes on. `answered-later`:
 *  {@link cutoverLocalLegacyManagers} is going to move it or say why it stays, which no update does on
 *  Windows. `current`: it has the version already. Undefined when neither is known. */
export async function noRestartNeededYet(manager: OwnUpdateManager, target: Record<string, unknown>, targetVersion: string, platform: NodeJS.Platform = process.platform): Promise<"answered-later" | "current" | undefined> {
  try {
    if (!await hasEligibleLocalLegacyCutover(target)) return undefined;
    const own = (await selectUpdateManagers(target)).managers;
    if (!own.some(m => m.instanceId === manager.instanceId)) return undefined;
    const found = await managerToMove(manager, targetVersion);
    if (!found || found === "silent") return undefined;
    if (found === "current") return found;
    if (platform === "win32") return undefined;
    announced.add(manager.instanceId);
    return "answered-later";
  } catch { return undefined; }
}

/** What a person reads about the Managers of this computer that a self-update on Windows leaves on their version. */
export async function olderManagerLines(target: Record<string, unknown>, targetVersion: string): Promise<string[]> {
  const lines: string[] = [];
  for (const manager of (await selectUpdateManagers(target)).managers) {
    const found = await managerToMove(manager, targetVersion).catch(() => undefined);
    if (typeof found === "object") lines.push(keepsVersionLine(manager));
  }
  return lines;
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

/** The names in a Manager's prepared inventory, or undefined when it does not list them. */
function inventoryAgents(inventory: unknown): string[] | undefined {
  const agents = (inventory as { agents?: unknown } | null | undefined)?.agents;
  return Array.isArray(agents) ? agents.map((agent: { name?: unknown } | null) => String(agent?.name)) : undefined;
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
      const target = await signIn(manager);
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

/** The stack's delivery member, when this folder is in the one state the controller stop and start
 *  handle: {@link stackDeliveryMember} accepts it with its process observed running, and the plain
 *  delivery record is absent or names that same process. Undefined in every other state, which
 *  keeps the local-process path unchanged. It throws nothing of its own.
 *
 *  The definition check inside `stackDeliveryMember` is what keeps a definition that merely sits
 *  under the stack-delivery name from being stopped and started as this stack's daemon.
 *
 *  This builds no refusal of its own. It does read records, and a read that cannot be decoded
 *  throws: the cut's caller already reads this folder's journal before the cut starts, so an
 *  unreadable one has failed before the fence is reached, and nothing here catches that. */
function healthyDeliveryMember(
  root: string,
  space: string,
): { definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot } | undefined {
  const member = stackDeliveryMember(root, space, (state) => state === "running");
  if (!member) return undefined;
  const recorded = readPidfile(localProcessPath(DELIVERY_PROCESS.pidFile, { root, space }));
  if (recorded !== undefined && recorded !== String(member.instance.record.value.process?.pid)) return undefined;
  return member;
}

/** Build live cutover collaborators for one local legacy Manager instance. */
export function buildLiveCutoverDeps(
  manager: OwnUpdateManager,
  controlTarget: ControlTarget,
  stackKind: "controller" | "pidfile",
  spaceAuth: SpaceAuth | undefined,
  sourceEpoch: number,
  longestRequestMs = LONGEST_REQUEST_MS,
): LocalLegacyCutoverDeps {
  const pin = { instanceId: manager.instanceId };
  const candidatePin = { instanceId: manager.instanceId, minEpoch: sourceEpoch + 1 };
  let preparedInventory: unknown;
  let stoppedInstanceName: string | undefined;
  let durableCommitToken: string | undefined;
  let candidate: { ask: AskManager; epoch: number } | undefined;
  /** The new Manager, once it answers. */
  const candidateManager = async (): Promise<{ ask: AskManager; epoch: number }> => {
    if (!candidate) {
      const { target, epoch } = await waitForCandidateManagerReady(manager, sourceEpoch);
      candidate = { ask: askerFor(manager, target, candidatePin), epoch };
    }
    return candidate;
  };
  /** The wait for busy agents can take ten minutes. */
  const ask = askerFor(manager, controlTarget, pin);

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
      const reply = await ask("ps", undefined, 8_000);
      if (!reply.ok || !Array.isArray(reply.data)) return false;
      const found = reply.data.find((row) => row && typeof row === "object" && (row as { name?: unknown }).name === seat.name) as { status?: unknown; state?: unknown } | undefined;
      if (!found) return true;
      const state = typeof found.status === "string" ? found.status : typeof found.state === "string" ? found.state : "idle";
      return state === "idle" || state === "ready" || state === "exited";
    },
    fenceDelivery: async () => {
      // The stack's delivery member is stopped and started through the service controller, so its
      // record keeps naming the process that serves. Every other state takes the path below.
      const member = healthyDeliveryMember(manager.root, manager.space);
      if (member) {
        await stopProcessService(member.definition, member.instance);
        return async () => { await startProcessService(member.definition, { instance: member.instance.name }); };
      }
      const ctx = { root: manager.root, space: manager.space };
      if (!processRecorded(DELIVERY_PROCESS, ctx)) return async () => {};
      await stopLocalProcess(DELIVERY_PROCESS, ctx);
      return async () => {
        await ensureDelivery({ space: manager.space, server: manager.server, open: !spaceAuth });
      };
    },
    preparePreservation: async (attemptId) => {
      const res = await ask("preparePreservation", { attemptId }, 10_000);
      if (!res.ok) return { ok: false, reason: "prepare-preservation-refused" };
      preparedInventory = (res.data as { inventory?: unknown } | undefined)?.inventory;
      const agents = inventoryAgents(preparedInventory);
      return agents ? { ok: true, agents } : { ok: false, reason: "prepared-agents-unreadable" };
    },
    abortPreservation: async (attemptId) => {
      const reply = await ask("abortPreservation", { attemptId }, 10_000).catch(() => undefined);
      return reply?.ok === true || (reply?.answered === true && reply.error === `preservation attempt ${attemptId} is not the active manager attempt`);
    },
    commitPreservation: async (attemptId) => {
      const res = await ask("commitPreservation", { attemptId }, longestRequestMs);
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
      candidate = undefined;
      const { ask, epoch } = await candidateManager();
      const deadline = Date.now() + RESUME_MS;
      // The resume goes on when a request for it runs out of time, and the next one joins it. So no request outlasts its sign-in.
      let res: ManagerReply;
      do res = await ask("resumePreserved", { attemptId, inventory: preparedInventory }, longestRequestMs);
      while (res.unanswered && res.code === "deadline-exceeded" && Date.now() < deadline);
      verifyAttemptReply(res, manager.instanceId, epoch, attemptId, "resume-preserved");
      const agents = Array.isArray((res.data as { agents?: unknown } | undefined)?.agents)
        ? ((res.data as { agents: Record<string, unknown>[] }).agents)
        : [];
      return {
        resumedLifecycleUids: agents.map((a) => String(a.lifecycleUid ?? "")).filter(Boolean),
        resumedSessions: agents.map((a) => String(a.sessionId ?? "")).filter(Boolean),
      };
    },
    commitResume: async (attemptId) => {
      const { ask, epoch } = await candidateManager();
      const res = await ask("commitResume", { attemptId }, 40_000);
      verifyAttemptReply(res, manager.instanceId, epoch, attemptId, "commit-resume");
      const token = (res.data as { durableCommitToken?: unknown } | undefined)?.durableCommitToken;
      if (typeof token === "string" && token.length > 0) durableCommitToken = token;
    },
    finalizeResume: async (attemptId) => {
      const { ask, epoch } = await candidateManager();
      const res = await ask("finalizeResume", durableCommitToken ? { attemptId, durableCommitToken } : { attemptId }, 40_000);
      verifyAttemptReply(res, manager.instanceId, epoch, attemptId, "finalize-resume");
    },
  };
}

/** Run local CLI boundary-hold cutovers for all eligible same-home legacy Managers matching `target`. */
export async function cutoverLocalLegacyManagers(
  target: Record<string, unknown>,
  targetVersion: string,
  out: (line: string) => void = console.log,
  /** False for a self-update: it puts no agent to sleep, and a Manager with running agents stays. */
  rest = true,
): Promise<{ ok: boolean; stayed: boolean; userLines: string[] }> {
  const userLines: string[] = [];
  // An interrupted cut reached the call that stops the source Manager and did not finish the move.
  // Whether that Manager died is not known here, which is why the cut reports no state it did not
  // observe, and why the update is not a success whatever else it did.
  let ok = true;
  // A Manager left on its earlier version, or an agent that did not wake after the move. Nothing
  // failed, but the update a person asked for is not finished.
  let stayed = false;
  const own = (await selectUpdateManagers(target)).managers;
  for (const manager of own) {
    const told = announced.has(manager.instanceId);
    let failure: string | undefined;
    const found = await managerToMove(manager, targetVersion).catch((error: unknown) => {
      if (!told) throw error;
      failure = oneLine(error instanceof Error ? error.message : String(error));
      return "silent" as const;
    });
    if (found === "silent" && told) {
      userLines.push(silentManagerLine(manager, failure));
      stayed = true;
      continue;
    }
    const moving = found && found !== "silent" ? serviceMovesLine({ space: manager.space, root: manager.root, targetVersion }) : undefined;
    if (moving) {
      userLines.push(moving);
      stayed = true;
      continue;
    }
    if (found === "current" && !await wakeOnNewVersion(manager, targetVersion, out, { sleepStart: shownSleepStart(manager) })) stayed = true;
    if (!found || typeof found === "string") continue;
    const { controlTarget, oldVersion, sourceEpoch } = found;
    const temp = unusableTempFolder();
    if (temp) {
      userLines.push(`${legacyStayLine(manager.space, oldVersion)} ${temp.problem}. ${temp.remedy}`);
      stayed = true;
      continue;
    }
    if (typeof sourceEpoch !== "number" || !Number.isInteger(sourceEpoch) || sourceEpoch < 0) {
      userLines.push(legacyStayLine(manager.space, oldVersion));
      stayed = true;
      continue;
    }

    const ask = askerFor(manager, controlTarget, { instanceId: manager.instanceId });
    const list = async (): Promise<ListedAgents | undefined> => { const reply = await ask("ps", undefined, 10_000); return reply.ok ? listedAgents(reply.data) : undefined; };
    let agents = await list();
    const mesh = findMesh(manager.space);
    const remoteAuthority = mesh?.mode === "user" && mesh.userAuth?.remote === true;
    const staying: StayingManager = {
      space: manager.space, root: manager.root, oldVersion, targetVersion,
      stack: managerStack(manager), localKey: mesh?.mode === "auth", packaged: desktopRuntimeRoot() !== undefined,
    };
    const spaceAuth = remoteAuthority ? undefined : loadSpaceAuth(authDir(manager.root), manager.space);
    const stackKind = serviceInstances(manager.space, STACK_DEFINITION.manager).length > 0 ? "controller" : "pidfile";
    const recordedServerName = (readStackJournal(manager.root)?.journal as { serverName?: unknown } | undefined)?.serverName;
    const cut = (ended: readonly unknown[]): LocalLegacyCutoverOptions => ({
      space: manager.space,
      root: manager.root,
      servers: manager.server,
      mode: remoteAuthority ? "user" : spaceAuth ? "auth" : "open",
      ...(spaceAuth ? { auth: spaceAuth } : {}),
      custody: "legacy",
      remoteAuthority,
      oldVersion,
      targetVersion,
      capMs: LEGACY_BOUNDARY_CUTOVER_CAP_MS,
      stackKind,
      seats: parseSeatsFromPs(ended),
      sourceEpoch,
      ...(typeof recordedServerName === "string" ? { recordedServerName } : {}),
      seededViaReconcile: true,
      deps: buildLiveCutoverDeps(manager, controlTarget, stackKind, spaceAuth, sourceEpoch),
    });
    // No agent sleeps for a move before the Manager's own answer shows that this sign-in may make it.
    const right = agents && (rest || agents.running.length === 0) ? await moveRight(ask) : "may";
    // The Manager is asked to prepare its move only when no agent runs on it any more.
    let left: string[] | undefined;
    if (right !== "may") left = [...noMoveLines(staying, right, !rest, readRestRecord(manager) !== undefined), ...restingLines(readRestRecord(manager), manager.root, right === "unknown")];
    else if (agents && !rest && agents.running.length > 0) left = [...finishLaterLines(staying, agents.running), ...restingLines(readRestRecord(manager), manager.root)];
    else if (agents && (agents.running.length > 0 || readRestRecord(manager))) {
      left = await restForMove(cut(agents.ended), staying, agents, askerOver(manager, controlTarget), out);
      if (!left) agents = await list();
    }
    if (!agents || left) {
      userLines.push(...(left ?? [uncheckedAgentsLine(staying), ...restingLines(readRestRecord(manager), manager.root)]));
      stayed = true;
      continue;
    }

    const outcome = await runLocalLegacyBoundaryCutover(cut(agents.ended));
    if (outcome.userLine) userLines.push(outcome.userLine);
    if (outcome.kind === "interrupted") ok = false;
    if (outcome.kind === "stayed") stayed = true;
    if (outcome.kind !== "moved") userLines.push(...restingLines(readRestRecord(manager), manager.root));
    else if (!await wakeOnNewVersion(manager, targetVersion, out)) stayed = true;
  }
  return { ok, stayed, userLines };
}
