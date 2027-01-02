import type { ExecutionConnector } from "./execution-connector.js";
import { resolve } from "node:path";
import {
  copyPersonaEndpoints, DEV_OWNER, identityFromCreds, inspectCredHealth, ownedLaunchArtifactDirs, principalKey, rejectionText, SpawnRefused,
  type CotalEndpoint, type LaunchSpec, type LifecycleStateTransport, type StaticManagedSlotRow,
} from "@cotal-ai/core";
import { EndingNote } from "@cotal-ai/seat";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, appStartRefusal, resumeAgentSchema, retainConnectorSeat, windowsAgentPath } from "@cotal-ai/workspace";
import { triggerLiveConnectorMove } from "./connector-live-move.js";
import { adoptRetainedControlEndpoint } from "./control-custody.js";
import { isCustodialRuntime, removeOwned, requireRuntimeReap, RuntimeReapUnproven, watchProvedExit, type AgentHandle, type ExecutionRuntime } from "./runtime/index.js";
import type { RuntimeReference } from "@cotal-ai/core";
import type { ManagedAgent, ManagerResumeAgent, SupervisedRestart } from "./manager.js";
import type { FailedReplacement } from "./sleep.js";
import { checkV2SeatRecordLaunch, HeldSeatRecordError, readSeatRecord, removeAsleepSeatRecord, removeReleasedSeatReference, removeSeatRecord, reportHeldSeatRecord, seatRecordPath, writeSeatRecord, type SeatRecord } from "./resume.js";
import { recordedKeptLaunch } from "./kept-launch-options.js";
import { optInLaunchFields } from "./harness-resolution.js";
import { beforeRecoverySpawn, bindSeatEnding, matchingSeatEnding, retireSeatEndings, runEnding, seatEndingOf, stopSeatRun, trackSeatEnding, type EndingLaunch } from "./seat-ending.js";
import { casStaticSlot, readStaticSlot } from "./static-lifecycle.js";
import { RESTART_WORK_EXIT_MS, withTimeout } from "./manager-timeout.js";
import { pinsSession, recordLaunchPin } from "./launch-pin.js";
import { HostedPtyRuntime, type NotCarried } from "./runtime/hosted-pty.js";
import { custodyStopWasRequested, observedCustodyExit } from "./runtime/custodial-pty.js";
import { launchEvidence, processHostRefusal } from "./runtime/stopped-processes.js";
import { workLaunchReady, type WorkLaunchHandle } from "./runtime/work-scope.js";
import type { Manager } from "./manager.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";

/** Whether this Manager can start a stopped run of this harness and runtime again in its conversation. */
export function reopensStoppedRun(
  config: Pick<ManagerConfig, "remoteAuthority">, state: Pick<ManagerStartState, "auth">,
  connector: ExecutionConnector, runtime: ExecutionRuntime,
): boolean {
  return Boolean(state.auth || config.remoteAuthority) && runtime.sleepPolicy === "stop" &&
    Boolean(connector.supportsSleep && connector.supportsSessionReopen && connector.supportsSessionContinuation);
}

/** Why a hosted runtime starts this launch in the Manager's process: a once task, whose startup
 *  outcome only the in-process runtime reports. Undefined for every other runtime and launch. */
function inProcessSeat(runtime: ExecutionRuntime, spec: LaunchSpec, once: boolean): NotCarried | undefined {
  if (!(runtime instanceof HostedPtyRuntime)) return undefined;
  return once && !spec.headless ? "once" : undefined;
}

/** Use the copied environment's spelling so Windows receives only one PATH entry. */
function withLaunchPath(spec: LaunchSpec, path: string | undefined): LaunchSpec {
  if (!spec.env) return spec;
  const key = Object.keys(spec.env).find(name => name.toLowerCase() === "path" && spec.env?.[name] !== undefined);
  if (key === undefined) return spec;
  const value = spec.env[key]!;
  const launch = windowsAgentPath(path ?? value);
  return launch === value ? spec : { ...spec, env: { ...spec.env, [key]: launch } };
}

/** Keep launch provenance independent of status and runtime wire contracts. */
export function watchConnectorHolder(handle: AgentHandle, holder: Awaited<ReturnType<typeof retainConnectorSeat>>): void {
  if (!holder.active) return;
  holder.launched(handle.pid);
  // A released handle may outlive its Manager. Only an authoritative exit removes
  // identity-less holders, never a release or a failed stop request.
  watchProvedExit(handle, () => holder.ended(), () => true);
}

/** Manager-owned authority and lifecycle operations used while recording and recovering seats. */
export interface SeatCustodyDeps {
  /** The PATH a resolved program runs with: the connector inventory's `launchPath`. */
  launchPath: () => string | undefined;
  placementRefusal: () => string | undefined;
  staticAuth: () => boolean;
  endpoint: () => CotalEndpoint;
  runtimeFor: (kind: string) => ExecutionRuntime;
  recordedRuntime: (kind: string) => Promise<ExecutionRuntime>;
  requiredRuntime: () => ExecutionRuntime;
  recoverStoppedLaunch: (record: SeatRecord, attempt?: FailedReplacement) => Promise<boolean>;
  keepAdoptedExit: (record: SeatRecord, handle: AgentHandle) => Promise<boolean>;
  watchAdoptedExit: (agent: ManagedAgent, record: SeatRecord) => void;
  withLifecycleExecutor: <T>(pin: { owner: string; actor: string; lifecycleUid: string; alias: string }, fn: (t: LifecycleStateTransport) => Promise<T>) => Promise<T>;
  watchConnectorHolder: typeof watchConnectorHolder;
  resumeEntryOf: (agent: ManagedAgent) => ManagerResumeAgent;
  inventoryReferenceError: (entry: ManagerResumeAgent) => string | undefined;
  registerAgent: (name: string, agent: ManagedAgent) => void;
  agents: () => Map<string, ManagedAgent>;
  agentFor: (name: string) => ManagedAgent | undefined;
  watchExit: (agent: ManagedAgent) => void;
  bindOnceSeat: (agent: ManagedAgent) => Promise<void>;
  renewManagedStaticCred: (agent: ManagedAgent) => Promise<void>;
  resumeSupervisedAgent: (entry: ManagerResumeAgent, supervised: SupervisedRestart) => Promise<import("@cotal-ai/core").ControlReply>;
}

/** Builds the {@link SeatCustodyDeps} for a Manager. It reads Manager members by name at each use, so a
 *  field the Manager assigns later is current and a member a test replaces on the instance is the one that runs. */
export function seatCustodyDeps(m: Manager): SeatCustodyDeps {
  return {
    launchPath: () => m["parts"].connectorInventory.launchPath,
    placementRefusal: () => m["leaseStopping"] || m["maintenanceState"] !== "active" ? m["maintenanceError"]() : undefined,
    staticAuth: () => !!m["auth"] && !m["userMode"],
    endpoint: () => m["ep"],
    runtimeFor: (kind) => m["runtimeFor"](kind),
    recordedRuntime: (kind) => m["recordedRuntime"](kind),
    requiredRuntime: () => m["requiredRuntime"],
    recoverStoppedLaunch: (record, attempt) => m["sleepComponent"].recoverStoppedLaunch(record, attempt),
    keepAdoptedExit: (record, handle) => m["sleepComponent"].keepAdoptedExit(record, handle),
    watchAdoptedExit: (agent, record) => m["sleepComponent"].watchAdoptedExit(agent, record),
    withLifecycleExecutor: (pin, fn) => m["withLifecycleExecutor"](pin, fn),
    watchConnectorHolder: (handle, holder) => m["watchConnectorHolder"](handle, holder),
    resumeEntryOf: (agent) => m["resumeEntryOf"](agent),
    inventoryReferenceError: (entry) => m["inventoryReferenceError"](entry),
    registerAgent: (name, agent) => { m["agents"].set(name, agent); },
    agents: () => m["agents"],
    agentFor: (name) => m["agents"].get(name),
    watchExit: (agent) => m["watchExit"](agent),
    bindOnceSeat: (agent) => m["bindOnceSeat"](agent),
    renewManagedStaticCred: (agent) => m["renewManagedStaticCred"](agent),
    resumeSupervisedAgent: (entry, supervised) => m["resumePreservedAgent"](entry, false, false, undefined, supervised),
  };
}

/** Seat custody references, successor records, and identity-checked recovery for one manager. */
export class SeatCustody {
  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: SeatCustodyDeps, private readonly state: ManagerStartState) {}
  private get managerInstanceId(): string { return this.state.managerInstanceId!; }

  /** Re-record the custody reference of a managed agent's CURRENT handle on its active slot: a
   *  same-lifecycle restart or a resume binds a new custody under the old uid, and the successor's
   *  reap must address the live one. Static auth only; a runtime without durable custody records
   *  nothing (there is nothing to reap by reference). */
  async recordSlotRuntime(a: ManagedAgent): Promise<void> {
    if (a.handle.reference === undefined) return;
    await this.recordSlotCustody(a, a.handle.reference);
  }

  /** Record one custody reference on an agent's ACTIVE slot. Split from {@link recordSlotRuntime}
   *  so a restart or a resume can record the reference it RESERVED before spawning, while no
   *  handle exists yet. Static auth only; a runtime without durable custody reserves nothing.
   *  Throws when the slot does not take the reference: a slot left on the previous one reaps that
   *  seat, already gone, so a successor would retire the lifecycle over the new one. */
  async recordSlotCustody(a: { name: string; id: string; lifecycleUid: string }, runtime: RuntimeReference): Promise<void> {
    if (!this.deps.staticAuth()) return;
    try {
      await this.deps.withLifecycleExecutor({ owner: DEV_OWNER, actor: a.id, lifecycleUid: a.lifecycleUid, alias: a.name }, async (t) => {
        const slot = await readStaticSlot(t, DEV_OWNER, a.name);
        if (slot === undefined || slot.row.lifecycleUid !== a.lifecycleUid || slot.row.phase !== "active")
          throw new Error(`the slot is ${slot === undefined ? "absent" : `${slot.row.phase} at uid ${slot.row.lifecycleUid}`}`);
        if (slot.row.runtime?.kind === runtime.kind && slot.row.runtime.id === runtime.id) return;
        await casStaticSlot(t, { ...slot.row, runtime }, slot.revision);
      });
    } catch (e) {
      throw new Error(`could not record the custody reference ${runtime.kind}:${runtime.id} on the static slot of "${a.name}": ${rejectionText(e)}`);
    }
  }

  /** Clear just the reservation from a wake proved not to have started a process. */
  async clearRefusedWakeCustody(a: { name: string; id: string; lifecycleUid: string }, reserved: RuntimeReference): Promise<void> {
    return this.restoreRefusedCustody(a, reserved);
  }

  /** Restore the predecessor only if the active slot still holds this unlaunched reservation. */
  async restoreRefusedCustody(a: { name: string; id: string; lifecycleUid: string }, reserved: RuntimeReference, previous?: RuntimeReference): Promise<void> {
    if (!this.deps.staticAuth()) return;
    const pin = { owner: DEV_OWNER, actor: a.id, lifecycleUid: a.lifecycleUid, alias: a.name };
    const clear = async (t: LifecycleStateTransport) => {
      const slot = await readStaticSlot(t, DEV_OWNER, a.name);
      const ref = slot?.row.runtime;
      if (!slot || slot.row.lifecycleUid !== a.lifecycleUid || ref?.kind !== reserved.kind || ref.id !== reserved.id) return;
      if (slot.row.phase !== "active") throw new Error(`the static slot for ${a.name} is ${slot.row.phase}`);
      await casStaticSlot(t, { ...slot.row, runtime: previous }, slot.revision);
    };
    try {
      await this.deps.withLifecycleExecutor(pin, clear);
    } catch {
      // Re-read with a fresh connection: the CAS could have lost its revision or committed without an acknowledgement.
      await this.deps.withLifecycleExecutor(pin, clear);
    }
  }

  /** Mint the custody reference for a seat this manager is about to spawn, BEFORE the processes
   *  exist. Absent for a runtime with no durable custody (there is nothing a successor could reap
   *  by reference), which is the only case that still spawns unreserved. */
  reserveCustody(runtime: ExecutionRuntime): RuntimeReference | Promise<RuntimeReference> | undefined {
    return isCustodialRuntime(runtime) ? runtime.reserve() : undefined;
  }

  assertPlacementAllowed(launch?: { name: string; spec: LaunchSpec }): void {
    const refusal = this.deps.placementRefusal();
    if (refusal !== undefined) {
      if (launch) removeOwned(launch.name, ownedLaunchArtifactDirs(launch.spec.artifacts));
      throw new SpawnRefused(refusal);
    }
  }

  /** Spawn under a reserved reference and prove the runtime honoured it. A runtime that minted its
   *  own id instead would leave every durable record addressing a seat that does not exist, so the
   *  mismatch tears the new seat down and throws rather than returning an unaddressable handle. */
  async spawnCustodied(runtime: ExecutionRuntime, name: string, spec: EndingLaunch, cwd: string, reserved: RuntimeReference | undefined, localLaunch = false, connector?: string, once = false): Promise<AgentHandle> {
    let holder: Awaited<ReturnType<typeof retainConnectorSeat>> | undefined;
    const assertStartAllowed = () => {
      this.assertPlacementAllowed();
      const refusal = connector && appStartRefusal(connector);
      if (refusal) throw new SpawnRefused(refusal);
    };
    try {
      assertStartAllowed();
      holder = await retainConnectorSeat(this.managerInstanceId, name, localLaunch);
      const recovery = spec[beforeRecoverySpawn];
      if (recovery) delete spec[beforeRecoverySpawn];
      const commit = recovery && await recovery();
      assertStartAllowed();
      commit?.();
    } catch (error) {
      holder?.ended();
      removeOwned(name, ownedLaunchArtifactDirs(spec.artifacts));
      throw new SpawnRefused(rejectionText(error));
    }
    if (connector !== undefined && pinsSession(connector)) recordLaunchPin(spec);
    // A program runs with the PATH it was found on, so what it starts by name from its own folder is there too.
    const ending = spec[runEnding];
    spec = withLaunchPath(spec, this.deps.launchPath());
    let handle: AgentHandle;
    // A hosted runtime starts a seat it cannot hold in this process, as the built-in pty runtime does;
    // that handle has no custody reference, and the reservation names nothing.
    const inProcess = inProcessSeat(runtime, spec, once);
    try {
      handle = inProcess && runtime instanceof HostedPtyRuntime ? runtime.spawnInProcess(name, spec, cwd, inProcess) : await runtime.spawn(name, spec, cwd, reserved);
      trackSeatEnding(handle, ending);
      await (handle as WorkLaunchHandle)[workLaunchReady];
      await handle.referenceReady?.();
    } catch (error) {
      if (error instanceof SpawnRefused) holder.ended();
      throw error;
    }
    let got: RuntimeReference | undefined;
    try {
      this.deps.watchConnectorHolder(handle, holder);
      if (reserved === undefined) return handle;
      const reference = handle.reference;
      if (runtime instanceof HostedPtyRuntime && reference === undefined) return handle;
      got = reference === undefined ? undefined : { kind: reference.kind, id: reference.id };
      if (got?.kind === reserved.kind && got.id === reserved.id) return handle;
    } catch (error) {
      // The runtime has already returned a handle; none of its hooks can prove a refusal now.
      if (error instanceof SpawnRefused) throw new Error(rejectionText(error), { cause: error });
      throw error;
    }
    // A live seat now exists under a reference no durable row names, and the rollback will reap the
    // RESERVED one, which addresses nothing. `handle.stop` cannot close this: it is fire-and-forget
    // over the seat socket and swallows its own errors, so it proves nothing about the process. Reap
    // the reference the runtime ACTUALLY used - that path verifies identity and proves the exit -
    // and carry what the proof said into the throw, so a mismatch never reports a disposal it did
    // not make.
    let disposal: string;
    if (got === undefined) {
      try { stopSeatRun(handle, EndingNote.requested(ending, "custody-reference-mismatch"), false); } catch { /* reported below */ }
      disposal = "the handle carries no reference, so nothing could reap it by identity and only a best-effort stop was issued";
    } else {
      try {
        const note = ending ? EndingNote.requested(ending, "custody-reference-mismatch") : EndingNote.unrecordedRequest();
        const evidence = await requireRuntimeReap(runtime, got, note);
        disposal = `the spawned seat was reaped (${evidence.detail})`;
      } catch (e) {
        // Two unrelated failures used to share one sentence here, and the difference is the part the
        // reader has to act on. A runtime that cannot reap at all left nothing behind to find. An
        // UNPROVEN reap may have left a live seat under a reference no durable row names, which is
        // the one case where somebody has to go looking, so it says so and names what to look for.
        disposal =
          e instanceof RuntimeReapUnproven
            ? `the spawned seat was NOT proved gone and may still be running as ${e.reference.kind}:${e.reference.id} (${e.message})`
            : `the spawned seat could NOT be reaped: ${rejectionText(e)}`;
      }
    }
    throw new Error(
      `runtime "${runtime.kind}" reserved custody ${reserved.kind}:${reserved.id} for "${name}" but spawned ` +
        `${got ? `${got.kind}:${got.id}` : "a handle with no reference"}; the recorded reference would address no seat, so ${disposal}`,
    );
  }

  /** Link the run's proof to its lifecycle before releasing the start gate. A launch the record cannot
   *  hold still starts: it only cannot be started again after it stops. */
  recordStartingWork(a: Omit<ManagedAgent, "handle">, reference: RuntimeReference, pid?: number): void {
    if (!a.keepAfterHostRestart) return;
    const handle = { kind: a.launch.runtime, pid, workReference: reference } as AgentHandle;
    const agent = this.deps.resumeEntryOf({ ...a, handle });
    const recordable = resumeAgentSchema.safeParse(agent);
    if (!recordable.success) {
      const issue = recordable.error.issues[0];
      console.error(`! ${a.name}: it starts, but it cannot be started again after it stops: its launch cannot be recorded (${issue?.path.join(".")}: ${issue?.message})`);
      a.keepAfterHostRestart = undefined;
      return;
    }
    try {
      writeSeatRecord(this.config.workspaceRoot, {
        version: "cotal-seat-record/v1", instanceId: this.managerInstanceId, crashes: a.restart?.crashes ?? [],
        ...(a.restart?.policy ? { supervise: a.restart.policy } : {}), ...launchEvidence(handle), agent,
      });
    } catch (error) {
      if (!(error instanceof HeldSeatRecordError)) throw error;
      reportHeldSeatRecord(this.state, error);
      a.keepAfterHostRestart = undefined;
    }
  }

  /** Persist what a successor needs to recover or adopt the running seat. */
  recordSeat(a: ManagedAgent): void {
    const runtime = this.deps.runtimeFor(a.handle.kind);
    // A hosted Manager keeps no slot row, so a seat held by a custodian outside it is recorded here
    // at launch: a successor of the same instance finds it only through this record.
    const custodyReference = a.handle.reference;
    const hostedCustody = runtime instanceof HostedPtyRuntime && custodyReference !== undefined;
    // The sign-in service keeps an agent's name until somebody retires the agent. Where its program ends with this Manager, only a record
    // leads the next one to it. The service of a hosted Manager gives the name to the next start. Only its user retires a delegated agent.
    const endsHere = this.state.userMode && !this.config.remoteAuthority && !a.delegated && a.handle.kind === "pty" && typeof a.handle.release !== "function";
    const execution = (hostedCustody || a.keepAfterHostRestart || endsHere) && !a.terminalizing ? launchEvidence(a.handle) : undefined;
    if (!this.deps.staticAuth() && !hostedCustody && !execution) return;
    const policy = a.restart?.policy;
    const adoptable = custodyReference !== undefined && typeof runtime.adopt === "function";
    if (!policy && !adoptable && !execution) return;
    const agent = this.deps.resumeEntryOf(a);
    if (policy) {
      const unresumable = this.deps.inventoryReferenceError(agent);
      if (unresumable) throw new Error(`a successor manager could not restart it: ${unresumable}`);
    }
    writeSeatRecord(this.config.workspaceRoot, { version: "cotal-seat-record/v1", instanceId: this.managerInstanceId, ...(policy ? { supervise: policy } : {}), crashes: a.restart?.crashes ?? [], lastStoppedAt: a.lastStoppedAt, ...execution, agent });
    bindSeatEnding(seatEndingOf(a.handle), this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
  }

  /** Bring a running seat's record up to date after its credential or restart count changed. A
   *  record that cannot be rewritten is removed, so a successor retires the seat rather than taking
   *  it back from a stale one. */
  refreshSeatRecord(a: ManagedAgent): void {
    try {
      this.recordSeat(a);
    } catch (error) {
      if (error instanceof HeldSeatRecordError) {
        reportHeldSeatRecord(this.state, error);
        return;
      }
      console.error(`! ${a.name}: its seat record could not be updated (${rejectionText(error)}); a manager restart now retires it`);
      this.dropSeatRecord(a, false, false);
    }
  }

  /** Remove the record of an agent that ran. With `asleep` also the one of an agent that was ended in its sleep. */
  dropSeatRecord(a: { name: string; lifecycleUid: string }, asleep = false, final = true): void {
    try {
      removeSeatRecord(this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
      if (asleep) removeAsleepSeatRecord(this.config.workspaceRoot, this.config.space, a.name, this.managerInstanceId, a.lifecycleUid);
      removeReleasedSeatReference(this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
      if (final && readSeatRecord(this.config.workspaceRoot, this.config.space, a.name)?.agent.identity.lifecycleUid !== a.lifecycleUid)
        retireSeatEndings(this.config.workspaceRoot, this.config.space, this.managerInstanceId, a.lifecycleUid);
    } catch (error) {
      if (error instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, error);
      else console.error(`! ${a.name}: its seat record could not be removed: ${rejectionText(error)}`);
    }
  }

  /** An exact asleep record keeps its active slot; contradictory/unsupported records suspend reconciliation. Only an unlinked live record can authorize recovery. */
  seatRecordFor(row: StaticManagedSlotRow, recoverLive: boolean): SeatRecord | "asleep" | "held" | undefined {
    let record: SeatRecord | undefined;
    try {
      record = readSeatRecord(this.config.workspaceRoot, this.config.space, row.alias);
    } catch (error) {
      if (error instanceof HeldSeatRecordError) {
        reportHeldSeatRecord(this.state, error);
        return "held";
      }
      if (recoverLive) console.error(`! ${row.alias}: ${rejectionText(error)}; the lifecycle is retired, not restarted`);
      return undefined;
    }
    if (record === undefined) return undefined;
    const identity = record.agent.identity;
    if (identity.mode !== "static" || identity.id !== row.actor || identity.lifecycleUid !== row.lifecycleUid) return undefined;
    if (record.instanceId !== this.managerInstanceId || record.agent.space !== this.config.space) return undefined;
    if (record.state === "waking") return "held";
    if (record.state === "asleep" && row.phase === "active") {
      return "asleep";
    }
    if (record.state !== "asleep" || row.phase === "active") {
      try {
        if (record.state !== "ended" || record.agentUid !== undefined)
          checkV2SeatRecordLaunch(seatRecordPath(this.config.workspaceRoot, this.config.space, row.alias), record, row.lifecycleUid);
      } catch (error) {
        if (!(error instanceof HeldSeatRecordError)) throw error;
        reportHeldSeatRecord(this.state, error);
        return "held";
      }
    }
    if (!recoverLive || record.state !== "live") return undefined;
    if (processHostRefusal({ host: record.launchHost })) return "held";
    let runtimeMatches = record.agent.launch.runtime === row.runtime?.kind;
    if (row.runtime === undefined) {
      // Non-custodial backends such as pty record no slot reference. A custodial backend still
      // requires one, and an unavailable backend must refuse rather than select a replacement.
      const runtime = this.deps.runtimeFor(record.agent.launch.runtime);
      runtimeMatches = runtime.kind === record.agent.launch.runtime && !isCustodialRuntime(runtime);
    }
    if (!runtimeMatches) {
      console.error(`! ${row.alias}: its seat ran on runtime "${record.agent.launch.runtime}" and its slot names "${row.runtime?.kind ?? "none"}"; the lifecycle is retired, not restarted`);
      return undefined;
    }
    return record;
  }

  /** Take back a seat that outlived its manager (#4095): the runtime reattaches to the exact seat
   *  the slot names, and this manager holds it under the record's identity and launch, with no
   *  relaunch. Returns why it could not, and the caller then retires the lifecycle, which reaps the
   *  seat by the same reference. */
  async adoptSeat(row: StaticManagedSlotRow, record: SeatRecord): Promise<string | undefined> {
    const entry = record.agent;
    if (entry.identity.mode !== "static") return "its record is not a static identity";
    const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, entry.name, record.instanceId, entry.identity.lifecycleUid);
    if (ending?.row.state === "requested") return "its last run has a recorded stop request";
    // The custodian knows how the process ended. Its record comes before what the process table shows.
    const ended = row.runtime && observedCustodyExit(row.runtime, { name: entry.name, space: entry.space, instanceId: this.managerInstanceId });
    if (record.launchBoot && !custodyStopWasRequested(row.runtime) &&
        await (ended ? this.deps.keepAdoptedExit(record, ended) : this.deps.recoverStoppedLaunch(record))) return undefined;
    if (row.runtime === undefined) return "its slot names no seat";
    let runtime: ExecutionRuntime;
    try {
      runtime = await this.deps.recordedRuntime(row.runtime.kind);
    } catch (error) {
      return `its runtime "${row.runtime.kind}" could not be loaded: ${rejectionText(error)}`;
    }
    if (typeof runtime.adopt !== "function") return `runtime "${runtime.kind}" cannot adopt a seat`;
    // The credential is the manager's own lifecycle-keyed file, and its seed renews it.
    const credsPath = resolve(entry.identity.credential.path);
    if (credsPath !== resolve(agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid).creds))
      return `its credential reference ${credsPath} is not this lifecycle's manager-owned path`;
    const stored = await this.config.secrets.get(agentSecretKeyForFile(credsPath, this.config.space));
    if (stored === undefined) return "its credential is not in the secret store";
    let seed: string;
    try {
      const identity = identityFromCreds(stored);
      if (identity.id !== entry.identity.id) return `its credential is identity ${identity.id}, not ${entry.identity.id}`;
      seed = identity.seed;
    } catch (error) {
      return `its credential is unreadable: ${rejectionText(error)}`;
    }
    let adopted: AgentHandle;
    try {
      adopted = await runtime.adopt(row.runtime);
    } catch (error) {
      const exited = ended ? undefined : observedCustodyExit(row.runtime, { name: entry.name, space: entry.space, instanceId: this.managerInstanceId });
      if (record.launchBoot && exited && await this.deps.keepAdoptedExit(record, exited)) return undefined;
      return `the seat ${row.runtime.kind}:${row.runtime.id} could not be adopted: ${rejectionText(error)}`;
    }
    if (record.launchBoot && adopted.status() === "exited" && await this.deps.keepAdoptedExit(record, adopted)) return undefined;
    const adoptedControl = await adoptRetainedControlEndpoint({
      root: this.config.workspaceRoot,
      space: this.config.space,
      name: entry.name,
      lifecycleUid: entry.identity.lifecycleUid,
      instanceId: this.managerInstanceId,
      expectedSessionId: entry.launch.sessionId,
    });
    const controlPath = agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid).control;
    const managed: ManagedAgent = {
      name: entry.name,
      ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
      role: entry.role,
      agent: entry.launch.connector,
      id: entry.identity.id,
      seed,
      ...(entry.identity.issued ? { issued: entry.identity.issued } : {}),
      lifecycleUid: entry.identity.lifecycleUid,
      secretPaths: { creds: entry.identity.credential.path, control: controlPath },
      spawner: entry.spawner,
      spawnerLifecycleUid: entry.spawnerLifecycleUid,
      authorityParent: entry.authorityParent,
      startedAt: Date.parse(entry.startedAt),
      lastStoppedAt: record.lastStoppedAt,
      // The runtime names an adopted handle by what it holds; the record names the seat.
      handle: { ...adopted, name: entry.name },
      ...(adoptedControl ? { control: adoptedControl.control } : {}),
      launch: {
        runtime: entry.launch.runtime,
        ...(entry.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true as const } : {}),
        source: entry.launch.source,
        cwd: entry.launch.cwd,
        model: entry.launch.model,
        variant: entry.launch.variant,
        modes: entry.launch.modes,
        subscribe: entry.launch.subscribe,
        allowSubscribe: entry.launch.allowSubscribe,
        allowPublish: entry.launch.allowPublish,
        capabilities: entry.launch.capabilities,
        ...(entry.launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(entry.launch.endpoints) } : {}),
        events: entry.launch.events,
        eventPayloads: this.config.eventPayloadsWithheld ? false : entry.launch.eventPayloads,
        ...optInLaunchFields(entry.launch),
        shareTools: entry.launch.shareTools,
        forkSource: entry.launch.forkSource,
        ...(entry.launch.resumed ? { resumed: entry.launch.resumed } : {}),
        sessionId: entry.launch.sessionId,
        seatMode: entry.launch.seatMode,
        unresolvedLaunchOptionKeys: entry.launch.unresolvedLaunchOptionKeys,
        ...recordedKeptLaunch(this.config.workspaceRoot, this.managerInstanceId, entry),
      },
    };
    trackSeatEnding(managed.handle, ending?.target);
    this.deps.registerAgent(entry.name, managed);
    if (record.launchBoot) this.deps.watchAdoptedExit(managed, record);
    else this.deps.watchExit(managed);
    if (record.version === "cotal-seat-record/v2") {
      const { instanceId, supervise, crashes, lastStoppedAt, launchBoot, launchHost, launchProcess, launchWorkReference, agent } = record;
      try {
        writeSeatRecord(this.config.workspaceRoot, { version: "cotal-seat-record/v1", instanceId, supervise, crashes, lastStoppedAt, launchBoot, launchHost, launchProcess, launchWorkReference, agent });
        bindSeatEnding(ending?.target, this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid);
      } catch (error) {
        if (error instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, error);
        else console.error(`! ${entry.name}: its adopted seat record could not be refreshed: ${rejectionText(error)}`);
      }
    }
    console.error(`! ${entry.name}: adopted the seat its previous manager left (${row.runtime.kind}:${row.runtime.id})`);
    await this.deps.bindOnceSeat(managed);
    if (managed.control) {
      void triggerLiveConnectorMove({
        ep: this.deps.endpoint(),
        agents: this.deps.agents(),
        managerInstanceId: this.managerInstanceId,
        expectedGeneration: this.config.expectedConnectorGeneration,
        agent: managed,
      });
    }
    // A credential that came close to its expiry while no manager ran is renewed now, not at the
    // next pass.
    const health = inspectCredHealth(stored).state;
    if (health === "near-expiry" || health === "expired")
      await this.deps.renewManagedStaticCred(managed).catch((error) => console.error(`! managed cred renewal ${entry.name}: ${rejectionText(error)} - the agent dies loud at this cred's expiry unless it is reminted`));
    return undefined;
  }

  /** Restart a supervised seat whose manager ended without stopping it (#4094), as one restart of
   *  its own policy. It goes through the resume launch, so the seat comes back under the same name,
   *  lifecycle uid, credential, persona and cwd, and a pending turn addressed to it is served to it.
   *  A seat that could not be restarted is kept stopped when its conversation can be opened again.
   *  Returns why neither was possible, and the caller then retires the lifecycle. */
  async restartSupervisedSeat(row: StaticManagedSlotRow, record: SeatRecord): Promise<string | undefined> {
    const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, row.alias, record.instanceId, row.lifecycleUid);
    if (ending?.row.state === "requested") return "its last run has a recorded stop request";
    const failed: Pick<SupervisedRestart, "attempt"> = {};
    const refusal = await this.launchSupervisedRestart(row, record, failed);
    if (refusal === undefined || !record.launchBoot || custodyStopWasRequested(row.runtime)) return refusal;
    return await this.deps.recoverStoppedLaunch(record, failed.attempt) ? undefined : refusal;
  }

  private async launchSupervisedRestart(row: StaticManagedSlotRow, record: SeatRecord, failed: Pick<SupervisedRestart, "attempt">): Promise<string | undefined> {
    const policy = record.supervise;
    if (policy === undefined) return "its spawn carried no restart policy";
    if (custodyStopWasRequested(row.runtime)) return "its former process was stopped on request";
    const now = Date.now();
    const crashes = [...record.crashes.filter((at) => now - at < policy.windowMs), now];
    if (crashes.length > policy.restarts)
      return `its supervise restart budget is spent (${crashes.length} deaths in ${policy.windowMs / 1000}s, ${policy.restarts} allowed)`;
    // Ordinary reap proves only the runtime's seat process/window gone. A durable work-closure
    // proof must also cover detached tools. No reference means unknown, not an empty execution.
    if (row.runtime === undefined) return "prior local work has no durable custody reference; automatic restart refused";
    let runtime: ExecutionRuntime;
    try {
      runtime = await this.deps.recordedRuntime(row.runtime.kind);
    } catch (error) {
      return `its runtime "${row.runtime.kind}" could not be loaded; automatic restart refused: ${rejectionText(error)}`;
    }
    if (!runtime.reapWork) return `runtime "${runtime.kind}" cannot prove prior local work ended after a manager crash; automatic restart refused`;
    try {
      await withTimeout(runtime.reapWork(row.runtime), RESTART_WORK_EXIT_MS,
        `prior local work was not proved ended within ${RESTART_WORK_EXIT_MS}ms`);
    } catch (error) {
      return `prior local work could not be closed; automatic restart refused: ${rejectionText(error)}`;
    }
    await this.deps.endpoint().waitForPresenceSnapshot();
    // Readiness counts only a heartbeat newer than any the dead seat left, as an in-place restart does.
    const principal = principalKey(DEV_OWNER, row.actor).key;
    const joinedAfter = this.deps.endpoint().getRoster()
      .filter((p) => p.card.id === principal && p.lifecycleUid === row.lifecycleUid)
      .reduce((max, p) => Math.max(max, p.ts), 0) + 1;
    const supervised: SupervisedRestart = { policy, crashes, joinedAfter };
    const reply = await this.deps.resumeSupervisedAgent(record.agent, supervised);
    failed.attempt = supervised.attempt;
    const live = this.deps.agentFor(row.alias);
    if (reply.ok) {
      console.error(`! ${row.alias}: restarted under the same lifecycle after its manager stopped (${crashes.length}/${policy.restarts})`);
      return undefined;
    }
    // An uncertain readiness keeps the seat managed and watched, as any launch does.
    if (live?.lifecycleUid === row.lifecycleUid) {
      console.error(`! ${row.alias}: restarted after its manager stopped, but readiness is uncertain: ${reply.error}`);
      return undefined;
    }
    return `its restart failed: ${reply.error}`;
  }

  /** The terminal's process step: an orphan (no live handle in THIS process) is reaped by the custody
   *  reference the slot recorded, before its footprint goes. A successor must never retire a
   *  lifecycle and free its alias while the predecessor's seat process is still running outside
   *  every manager. The runtime verifies the process identity against its own record and proves the
   *  exit; a runtime that cannot reap refuses by name and the lifecycle stays terminalizing. A row
   *  with no recorded reference has nothing this manager can address. */
  async reapOrphanSeat(a: { name: string; lifecycleUid?: string; runtime?: RuntimeReference }): Promise<void> {
    if (a.runtime === undefined) {
      // No reference reached this terminal. Under a custodying runtime that is either a row written
      // before the reservation existed, or a caller that dropped the reference on the way here.
      // Do not name the slot row: the row may well hold a reference this caller never read, and
      // a diagnostic that guesses which is which sends the reader the wrong way.
      if (isCustodialRuntime(this.deps.requiredRuntime()))
        console.error(`static retirement ${a.name}: no custody reference reached this terminal, though runtime "${this.deps.requiredRuntime().kind}" custodies its seats; any seat it launched is not addressable from here`);
      return;
    }
    // An unproven reap throws from here rather than printing, so it propagates into
    // driveStaticRetirement's catch, which records the failure and HOLDS the name. That is the whole
    // point of refusing: the alias must not be freed while a seat nobody proved gone may still run.
    const runtime = await this.deps.recordedRuntime(a.runtime.kind);
    const ending = a.lifecycleUid && matchingSeatEnding(this.config.workspaceRoot, this.config.space, a.name, this.managerInstanceId, a.lifecycleUid);
    const note = ending ? EndingNote.requested(ending.target, "orphan-custody-reap") : EndingNote.unrecordedRequest();
    const evidence = await requireRuntimeReap(runtime, a.runtime, note);
    console.error(`static retirement ${a.name}: orphan seat process ${evidence.detail}`);
  }
}
