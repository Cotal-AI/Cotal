import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DEV_OWNER, parsePrincipalKey, rejectionText, type Connector, type ControlReply, type EpCaller } from "@cotal-ai/core";
import { bootToken, processStartToken, processStatFields } from "@cotal-ai/seat";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";
import { withTimeout } from "./manager-timeout.js";
import type { FreeSlotCause, ManagedAgent, Manager, ManagerResumeAgent } from "./manager.js";
import {
  PresenceKeeper, buildKeeperAuthorityDeps, buildKeeperTarget,
  callControlQuiesce, callControlUnquiesce, checkUserSleepExpiry, fencePresenceKeepers, type KeeperAuthorityDeps,
} from "./presence-keeper.js";
import {
  HeldSeatRecordError, clearAsleepSeatRecordToLive, readSeatRecord, removeAsleepSeatRecord,
  reportHeldSeatRecord, writeAsleepSeatRecord, type AsleepSeatRecord,
} from "./resume.js";
import {
  authorizeSleepTarget, buildAsleepPsRow, preValidateWakeAuthority, relaunchSleepingSeat,
  retireFencedSleepingSeat, seatActorOf, seatIdOf, seatOwnerOf, sha256File, type AsleepPsRow,
  renewSleepingStaticCredIfNeeded,
} from "./sleep-relaunch.js";

export interface SleepCaller {
  caller: string;
  admin: boolean;
  epCaller?: EpCaller;
}

export interface AsleepSeatEntry {
  name: string;
  record: AsleepSeatRecord;
  keeper?: PresenceKeeper;
  sessionFile?: string;
  interruptedSleep?: boolean;
}

/** Coordinates `sleep`, `wake`, boot recovery of sleeping seats, and despawn of sleeping seats. */
export class ManagerSleep {
  readonly asleep = new Map<string, AsleepSeatEntry>();
  private readonly seatLocks = new Map<string, Promise<void>>();
  private readonly stopping = new Set<ManagedAgent>();
  private readonly unconfirmedSleepStops = new WeakMap<ManagedAgent, ManagedAgent["handle"]>();

  ownsSleepExit(agent: ManagedAgent): boolean {
    const entry = this.asleep.get(agent.name);
    return this.stopping.has(agent) || (entry?.interruptedSleep === true && entry.record.agent.identity.lifecycleUid === agent.lifecycleUid);
  }

  needsStopProof(agent: ManagedAgent): boolean {
    return this.unconfirmedSleepStops.get(agent) === agent.handle;
  }

  orderDespawn(name: string, run: () => ControlReply | Promise<ControlReply>): ControlReply | Promise<ControlReply> {
    return this.seatLocks.has(name) || this.asleep.has(name) ? this.serializeSeat(name, async () => run()) : run();
  }

  constructor(
    private readonly m: Manager,
    private readonly config: Readonly<ManagerConfig>,
    private readonly state: ManagerStartState,
    private readonly parts: ManagerParts,
  ) {}

  private serializeSeat<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.seatLocks.get(name) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.seatLocks.set(name, tail);
    void tail.finally(() => {
      if (this.seatLocks.get(name) === tail) this.seatLocks.delete(name);
    });
    return run;
  }

  hasAny(): boolean {
    return this.asleep.size > 0;
  }

  hasAsleep(name: string): boolean {
    return this.asleep.has(name);
  }

  asleepEntry(name: string): AsleepSeatEntry | undefined {
    return this.asleep.get(name);
  }

  findAsleepByActor(t: { owner: string; actor: string }): AsleepSeatEntry | undefined {
    for (const entry of this.asleep.values()) {
      if (seatOwnerOf(entry.record) === t.owner && seatActorOf(entry.record) === t.actor) return entry;
    }
    return undefined;
  }

  findAsleepByTarget(t: { owner: string; actor: string; lifecycleUid: string }): AsleepSeatEntry | undefined {
    for (const entry of this.asleep.values()) {
      if (seatOwnerOf(entry.record) === t.owner && seatActorOf(entry.record) === t.actor && entry.record.agent.identity.lifecycleUid === t.lifecycleUid) {
        return entry;
      }
    }
    return undefined;
  }

  /** Synthesize a stub `ManagedAgent` view for a sleeping seat so targeted dispatch (`despawn`, `attach`, `input`, `interrupt`, `turn`) can authorize and route cleanly. */
  asleepTargetAgent(entry: AsleepSeatEntry): ManagedAgent {
    const rec = entry.record.agent;
    return {
      name: entry.name,
      ...(rec.displayName !== undefined ? { displayName: rec.displayName } : {}),
      role: rec.role, agent: rec.launch.connector, id: seatIdOf(entry.record),
      lifecycleUid: rec.identity.lifecycleUid,
      userOwner: rec.identity.mode === "user" ? rec.identity.owner : undefined,
      spawner: rec.spawner, authorityParent: rec.authorityParent,
      startedAt: Date.parse(rec.startedAt) || entry.record.sleep.at,
      handle: { kind: rec.launch.runtime, name: entry.name, status: () => "exited", stop: () => {}, interrupt: () => {}, attach: () => { throw new Error(`${entry.name} is asleep`); } },
      launch: { runtime: rec.launch.runtime, source: rec.launch.source, cwd: rec.launch.cwd, allowSubscribe: rec.launch.allowSubscribe, allowPublish: rec.launch.allowPublish, events: rec.launch.events },
    };
  }

  /** Build `ps` / `inspect` rows for sleeping seats matching `ownerFilter`. */
  listRows(ownerFilter?: string): AsleepPsRow[] {
    const records = this.m["ep"]?.getRoster() ?? [];
    const observedAt = Date.now();
    const view = typeof this.m["ep"]?.presenceView === "function" ? this.m["ep"].presenceView() : { state: "current" as const };
    return [...this.asleep.values()]
      .filter((e) => !this.m["agents"].has(e.name))
      .filter((e) => ownerFilter === undefined || (e.record.agent.identity.mode === "user" ? e.record.agent.identity.owner : undefined) === ownerFilter)
      .map((e) => buildAsleepPsRow(this.config, this.state.managerInstanceId!, records, view.state, observedAt, e.name, e.record));
  }

  /** Recover `state: "asleep"` `SeatRecordV2` entries on boot and restore their presence keepers. */
  async recoverBootSleepers(): Promise<void> {
    if (this.config.execution === "none") return;
    const dir = join(this.config.workspaceRoot, ".cotal", "seat-records", this.config.space);
    if (!existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const name = file.slice(0, -".json".length);
      if (this.asleep.has(name) || this.m["agents"].has(name)) continue;
      let record;
      try {
        record = readSeatRecord(this.config.workspaceRoot, this.config.space, name);
      } catch (error) {
        if (error instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, error);
        else console.error(`! ${name}: sleeping seat record could not be read: ${rejectionText(error)}`);
        continue;
      }
      if (!record || record.version !== "cotal-seat-record/v2" || (record.state !== "asleep" && record.state !== "waking") || !record.sleep) continue;
      if (record.instanceId !== this.state.managerInstanceId) continue;
      if (record.agent.identity.mode === "static") {
        const slot = await this.m["staticLifecycle"].readStaticReconcileSlot(name);
        if (slot?.phase !== "active" || slot.actor !== record.agent.identity.id || slot.lifecycleUid !== record.agent.identity.lifecycleUid) continue;
      }
      const entry: AsleepSeatEntry = { name, record: record as AsleepSeatRecord };
      this.asleep.set(name, entry);
      if (entry.record.state === "waking" && !this.restoreInterruptedWake(entry)) continue;
      await this.restoreBootKeeper(entry);
    }
  }

  private restoreInterruptedWake(entry: AsleepSeatEntry): boolean {
    if (!wakeProcessProvedGone(entry.record)) {
      console.error(`! ${entry.name}: sleep or wake was interrupted and its process is not proved gone; keeping custody without a presence keeper`);
      return false;
    }
    this.markAsleep(entry);
    return true;
  }

  private markAsleep(entry: AsleepSeatEntry): void {
    const { wakeProcess: _process, ...retained } = entry.record;
    const record = { ...retained, state: "asleep" } as const;
    writeAsleepSeatRecord(this.config.workspaceRoot, record);
    entry.record = record;
  }

  private async restoreBootKeeper(entry: AsleepSeatEntry): Promise<void> {
    if (entry.record.sleep.keepers?.length) {
      const fenced = await this.fenceEntryKeepers(entry, false);
      if (!fenced.ok) {
        console.error(`! ${entry.name}: prior presence-keeper could not be verified evicted at boot: ${fenced.error}`);
        return;
      }
    }
    try {
      await this.startKeeper(entry);
    } catch (error) {
      console.error(`! ${entry.name}: could not start presence-keeper at boot: ${rejectionText(error)}`);
    }
  }

  /** Close keeper connections on Manager `stop()`, or despawn sleeping seats when `withAgents: true`. */
  async stopKeepersForShutdown(withAgents: boolean): Promise<void> {
    const entries = [...this.asleep.values()];
    const results = await Promise.allSettled(entries.map(async (entry) => {
      if (withAgents) {
        const reply = await this.despawnAsleepAuthorized(entry);
        if (!reply.ok) throw new Error(reply.error);
      } else {
        await entry.keeper?.closeConnection();
        const live = this.m["agents"].get(entry.name);
        if (entry.interruptedSleep && live && live.handle.status() !== "exited") {
          await this.stopHeldSleepProcess(live, true, { kind: "stopped-shutdown" });
        }
      }
    }));
    const failures = results.flatMap((result) => result.status === "rejected" ? [rejectionText(result.reason)] : []);
    if (failures.length > 0) throw new Error(failures.join("; "));
  }

  async renewStaticCredentials(nextPassSec: number): Promise<void> {
    for (const entry of this.asleep.values()) {
      await this.serializeSeat(entry.name, async () => {
        if (this.asleep.get(entry.name) !== entry || entry.record.state !== "asleep" || this.m["retirement"].hasHold(entry.name)) return;
        try {
          entry.record = await renewSleepingStaticCredIfNeeded(this.m, this.config, this.state, entry.name, entry.record, nextPassSec);
        } catch (error) {
          console.error(`! managed cred renewal ${entry.name}: ${rejectionText(error)}`);
        }
      });
    }
  }

  /** Put one running managed seat to sleep. */
  async sleep(rawName: string, callerOpts?: SleepCaller): Promise<ControlReply> {
    const name = rawName.trim();
    if (!name) return { ok: false, code: "BAD_REQUEST", error: "name required" };
    if (this.config.execution === "none") return { ok: false, code: "UNSUPPORTED", error: this.m["executionRefusal"]() };
    const release = this.m["beginLifecycle"]();
    if (!release) return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: this.m["maintenanceError"]() };
    try {
      return await this.serializeSeat(name, () => this.sleepSerialized(name, callerOpts));
    } finally {
      release();
    }
  }

  /** Wake one sleeping managed seat. */
  async wake(rawName: string, callerOpts?: SleepCaller): Promise<ControlReply> {
    const name = rawName.trim();
    if (!name) return { ok: false, code: "BAD_REQUEST", error: "name required" };
    if (this.config.execution === "none") return { ok: false, code: "UNSUPPORTED", error: this.m["executionRefusal"]() };
    const release = this.m["beginLifecycle"]();
    if (!release) return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: this.m["maintenanceError"]() };
    try {
      return await this.serializeSeat(name, () => this.wakeSerialized(name, callerOpts));
    } finally {
      release();
    }
  }

  private authorizeSeatTarget(
    target: { name: string; spawner: string; userOwner?: string },
    callerOpts: SleepCaller | undefined,
  ): Promise<string | undefined> {
    return authorizeSleepTarget(this.m, this.config, this.state, target, callerOpts);
  }

  private async sleepSerialized(name: string, callerOpts?: SleepCaller): Promise<ControlReply> {
    const sleeping = this.asleep.get(name);
    if (sleeping) {
      const denied = await this.authorizeSeatTarget({
        name,
        spawner: sleeping.record.agent.spawner,
        userOwner: sleeping.record.agent.identity.mode === "user" ? sleeping.record.agent.identity.owner : undefined,
      }, callerOpts);
      if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
      if (sleeping.record.state === "waking") return this.sleepTransitionHeld(name);
      const { at, sessionId, wakeBy } = sleeping.record.sleep;
      return { ok: true, data: { name, lifecycleUid: sleeping.record.agent.identity.lifecycleUid, sessionId, asleepAt: at, ...(wakeBy !== undefined ? { wakeBy } : {}) } };
    }
    const a = this.m["agents"].get(name);
    if (!a) return { ok: false, code: "TARGET_NOT_FOUND", error: `no agent ${name} on this Manager`, outcome: "not-executed" };
    const denied = await this.authorizeSeatTarget(a, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
    if (this.m["agents"].get(name) !== a || a.terminalizing || a.restart?.recovering || a.handle.status() !== "running") {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is not running, so there is nothing to put to sleep`, outcome: "not-executed" };
    }
    const refusal = await this.checkSleepEligibility(a);
    if (refusal) return refusal;
    let wakeBy: number | undefined;
    if (this.state.userMode) {
      const checked = await checkUserSleepExpiry(this.m, this.config, a);
      if (!checked.ok) return checked.reply;
      wakeBy = checked.wakeBy;
    }
    if (!a.control) {
      return { ok: false, code: "UNSUPPORTED", error: `${name} has no authenticated control socket for cooperative sleep`, outcome: "not-executed" };
    }
    const handle = a.handle;
    const control = a.control;
    let q: Awaited<ReturnType<typeof callControlQuiesce>>;
    try {
      q = await callControlQuiesce(control);
    } catch (error) {
      const detail = `could not quiesce ${name}: ${rejectionText(error)}`;
      return this.abortBeforeSleepStop(name, control, detail);
    }
    if (!q.ok) {
      const msg = q.reason.startsWith("holds workflow turn")
        ? `${name} ${q.reason}; it can sleep after it yields the turn`
        : `${name} is in a turn (${q.reason}); it can sleep when the turn ends`;
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: msg, outcome: "not-executed" };
    }
    if (this.m["agents"].get(name) !== a || a.handle !== handle || a.terminalizing || handle.status() !== "running") {
      const error = `${name} is not running, so there is nothing to put to sleep`;
      if (handle.status() === "running") return this.abortBeforeSleepStop(name, control, error, "LIFECYCLE_BLOCKED");
      return { ok: false, code: "LIFECYCLE_BLOCKED", error, outcome: "not-executed" };
    }
    return this.commitQuiescedSleep(a, control, q, wakeBy);
  }

  private async checkSleepEligibility(a: ManagedAgent): Promise<ControlReply | undefined> {
    const { name } = a;
    if (!this.state.auth && !this.config.remoteAuthority) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        error: `${name} cannot sleep on an open mesh: its direct messages would be lost after ten minutes asleep; stop it instead, or run the mesh with authentication`,
        outcome: "not-executed",
      };
    }
    if (a.once) {
      return { ok: false, code: "UNSUPPORTED", error: `${name} is a once seat and cannot sleep; let its task finish or stop it instead`, outcome: "not-executed" };
    }
    if (a.handedOff || a.delegated) {
      return { ok: false, code: "UNSUPPORTED", error: `${name} runs under delegated execution and cannot sleep`, outcome: "not-executed" };
    }
    let connector: Connector;
    try {
      connector = await this.m["resolveConnector"](a.agent);
    } catch (error) {
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: rejectionText(error), outcome: "not-executed" };
    }
    if (!connector.supportsSleep || !connector.supportsSessionReopen) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        error: `${connector.name} cannot continue the same conversation after a restart, so ${name} cannot sleep; stop it instead if it should end`,
        outcome: "not-executed",
      };
    }
    const runtime = this.m["runtimeFor"](a.launch.runtime);
    const sleepPolicy = runtime.sleepPolicy;
    if (sleepPolicy !== "stop" || !a.handle.waitForExit) {
      return { ok: false, code: "UNSUPPORTED", error: `runtime ${runtime.kind} does not support sleep in this release, so ${name} cannot sleep; stop it instead if it should end`, outcome: "not-executed" };
    }
    const parentPrincipal = this.m["managedPrincipal"](a);
    const liveChildren = [...this.m["agents"].values()].filter((c) => c.spawner === parentPrincipal).map((c) => c.name);
    if (liveChildren.length > 0) {
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} has running agents it started (${liveChildren.join(", ")}); put them to sleep or stop them first`,
        outcome: "not-executed",
      };
    }
    const callerCoordinate = a.userOwner
      ? (() => { const p = parsePrincipalKey(a.id)!; return { owner: p.owner, actor: p.actor, uid: a.lifecycleUid }; })()
      : { owner: DEV_OWNER, actor: a.id, uid: a.lifecycleUid };
    const heldTurn = this.m["turnRelay"].pendingForSeat(callerCoordinate);
    if (heldTurn) {
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} holds workflow turn ${heldTurn.goalId}; it can sleep after it yields the turn`,
        outcome: "not-executed",
      };
    }
    if (this.m["agentGoals"].has(name)) {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is still starting; it can sleep once it is ready`, outcome: "not-executed" };
    }
    return undefined;
  }

  private async commitQuiescedSleep(
    a: ManagedAgent,
    control: NonNullable<ManagedAgent["control"]>,
    quiesced: { sessionId: string; sessionFile?: string },
    wakeBy: number | undefined,
  ): Promise<ControlReply> {
    const asleepAt = Date.now();
    let baseEntry: ManagerResumeAgent;
    let sessionFile: string | undefined;
    let sessionDigest: string | undefined;
    try {
      if (this.m["readManagedSession"](a) !== quiesced.sessionId) throw new Error("quiesce returned a different session");
      baseEntry = this.m["resumeEntryOf"](a);
      const referenceError = this.m["inventoryReferenceError"](baseEntry);
      if (referenceError) throw new Error(referenceError);
      sessionFile = quiesced.sessionFile && existsSync(quiesced.sessionFile) ? quiesced.sessionFile : undefined;
      sessionDigest = sessionFile ? sha256File(sessionFile) : undefined;
    } catch (error) {
      return this.abortBeforeSleepStop(a.name, control, `could not record ${a.name}'s conversation: ${rejectionText(error)}`);
    }
    const resumeAgent: ManagerResumeAgent = { ...baseEntry, launch: { ...baseEntry.launch, sessionId: quiesced.sessionId } };
    const currentRecord: AsleepSeatRecord = {
      version: "cotal-seat-record/v2",
      // The process may still write presence until stop is confirmed, including after a crash.
      state: "waking",
      instanceId: this.state.managerInstanceId!,
      wakeProcess: recordProcess(a.handle.pid),
      ...(a.restart?.policy ? { supervise: a.restart.policy } : {}),
      crashes: a.restart?.crashes ?? [],
      sleep: {
        at: asleepAt,
        sessionId: quiesced.sessionId,
        reopen: true,
        ...(sessionDigest ? { sessionDigest } : {}),
        ...(wakeBy !== undefined ? { wakeBy } : {}),
        keepers: [],
      },
      agent: resumeAgent,
    };
    const entry: AsleepSeatEntry = { name: a.name, record: currentRecord, sessionFile, interruptedSleep: true };
    try {
      writeAsleepSeatRecord(this.config.workspaceRoot, currentRecord);
    } catch (error) {
      return this.abortBeforeSleepStop(a.name, control, `could not stage sleep for ${a.name}: ${rejectionText(error)}`);
    }
    const keeper = new PresenceKeeper(this.keeperDeps(entry), buildKeeperTarget(this.state.managerInstanceId!, currentRecord));
    entry.keeper = keeper;
    this.stopping.add(a);
    try {
      try {
        await keeper.prepare();
        if (a.terminalizing || a.handle.status() !== "running") throw new Error(`${a.name} began stopping before sleep could complete`);
      } catch (error) {
        const detail = `could not prepare presence-keeper for ${a.name}: ${rejectionText(error)}`;
        return await this.rollbackSleep(a, control, entry, detail);
      }
      return await this.stopForSleep(a, control, entry, keeper);
    } finally {
      this.stopping.delete(a);
      if (!a.terminalizing && a.handle.status() === "exited") this.m["onAgentExit"](a);
    }
  }

  private async stopForSleep(
    a: ManagedAgent,
    control: NonNullable<ManagedAgent["control"]>,
    entry: AsleepSeatEntry,
    keeper: PresenceKeeper,
  ): Promise<ControlReply> {
    const prevTerminalizing = a.terminalizing;
    const prevSuppressCleanup = a.suppressCleanup;
    const prevArmed = a.restart?.armed;
    a.terminalizing = true;
    a.suppressCleanup = true;
    if (a.restart) a.restart.armed = false;

    const stopTimeoutMs = this.config.sleepStopTimeoutMs ?? this.config.preserveStopTimeoutMs;
    try {
      a.handle.stop({ graceful: true });
      if (!a.handle.waitForExit) throw new Error(`runtime "${a.handle.kind}" does not implement waitForExit`);
      await withTimeout(a.handle.waitForExit(), stopTimeoutMs, `${a.name} did not exit within ${stopTimeoutMs}ms`);
      if (a.handle.status() !== "exited") throw new Error(`${a.name} has not reported exit`);
    } catch (error) {
      this.unconfirmedSleepStops.set(a, a.handle);
      try {
        const detail = `${a.name}'s stop did not confirm within ${stopTimeoutMs}ms, so sleep did not complete; custody was kept (${rejectionText(error)})`;
        const rollback = await this.rollbackSleep(a, control, entry, detail, true);
        return { ...rollback, code: "OPERATION_UNKNOWN", outcome: "unknown" };
      } finally {
        a.terminalizing = prevTerminalizing;
        a.suppressCleanup = prevSuppressCleanup;
        if (a.restart && prevArmed !== undefined) a.restart.armed = prevArmed;
      }
    }

    this.asleep.set(a.name, entry);
    try {
      this.markAsleep(entry);
    } catch (error) {
      await keeper.closeConnection();
      entry.keeper = undefined;
      return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `could not record ${a.name} as asleep after stop: ${rejectionText(error)}; custody was kept` };
    }
    entry.interruptedSleep = false;
    this.m["agents"].delete(a.name);
    this.m["servePlane"].sessionPlane?.endForTarget(a.name, a.lifecycleUid, "process-exit");
    await keeper.startHeartbeat().catch((err) => console.error(`! ${a.name}: presence-keeper initial heartbeat failed: ${rejectionText(err)}`));
    const { at, sessionId, wakeBy } = entry.record.sleep;
    return {
      ok: true,
      data: { name: a.name, lifecycleUid: a.lifecycleUid, sessionId, asleepAt: at, ...(wakeBy !== undefined ? { wakeBy } : {}) },
    };
  }

  private async abortBeforeSleepStop(name: string, control: NonNullable<ManagedAgent["control"]>, detail: string, code = "DEPENDENCY_UNAVAILABLE"): Promise<ControlReply> {
    try {
      await callControlUnquiesce(control);
      return { ok: false, code, error: detail, outcome: "not-executed" };
    } catch (error) {
      return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `${detail}; could not confirm ${name} resumed delivery: ${rejectionText(error)}` };
    }
  }

  private async rollbackSleep(
    a: ManagedAgent,
    control: NonNullable<ManagedAgent["control"]>,
    entry: AsleepSeatEntry,
    detail: string,
    keepLiveRecord = false,
  ): Promise<ControlReply> {
    const failures = await this.restoreAfterSleepRollback(a, control, entry, keepLiveRecord);
    if (!failures.length) return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: detail, outcome: "not-executed" };
    this.asleep.set(a.name, entry);
    return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `${detail}; ${failures.join("; ")}; custody was kept` };
  }

  private async restoreAfterSleepRollback(
    a: ManagedAgent,
    control: NonNullable<ManagedAgent["control"]>,
    entry: AsleepSeatEntry,
    keepLiveRecord: boolean,
  ): Promise<string[]> {
    const failures: string[] = [];
    try {
      const fenced = await this.fenceEntryKeepers(entry, false);
      if (!fenced.ok) failures.push(`could not fence presence-keeper: ${fenced.error}`);
    } catch (error) {
      failures.push(`could not finish presence-keeper cleanup: ${rejectionText(error)}`);
    }
    if (a.handle.status() !== "exited") {
      try {
        await callControlUnquiesce(control);
      } catch (error) {
        if (a.handle.status() !== "exited") failures.push(`could not confirm ${a.name} resumed delivery: ${rejectionText(error)}`);
      }
    }
    if (!failures.length) {
      try {
        this.restoreLiveRecordAfterAbortedSleep(a, keepLiveRecord);
      } catch (error) {
        failures.push(`could not restore the live record: ${rejectionText(error)}`);
      }
    }
    return failures;
  }

  private restoreLiveRecordAfterAbortedSleep(a: ManagedAgent, forceLiveRecord = false): void {
    const staticAuth = Boolean(this.state.auth) && !this.state.userMode;
    const runtime = this.m["runtimeFor"](a.handle.kind);
    const normallyRecorded = staticAuth && Boolean(a.restart?.policy || (a.handle.reference !== undefined && typeof runtime.adopt === "function"));
    if (forceLiveRecord || normallyRecorded) {
      clearAsleepSeatRecordToLive(this.config.workspaceRoot, {
        version: "cotal-seat-record/v1",
        instanceId: this.state.managerInstanceId!,
        ...(a.restart?.policy ? { supervise: a.restart.policy } : {}),
        crashes: a.restart?.crashes ?? [],
        agent: this.m["resumeEntryOf"](a),
      });
    } else {
      removeAsleepSeatRecord(this.config.workspaceRoot, this.config.space, a.name, this.state.managerInstanceId!, a.lifecycleUid);
    }
  }

  private async wakeSerialized(name: string, callerOpts?: SleepCaller): Promise<ControlReply> {
    const live = this.m["agents"].get(name);
    const entry = this.asleep.get(name);
    if (live && !entry) {
      const denied = await this.authorizeSeatTarget(live, callerOpts);
      if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
      if (this.m["agents"].get(name) === live && live.launch.sessionId && live.handle.status() === "running" && !live.terminalizing) {
        return liveWakeReply(live, live.launch.sessionId);
      }
    }
    if (!entry) return { ok: false, code: "TARGET_NOT_FOUND", error: `no sleeping agent ${name} on this Manager`, outcome: "not-executed" };
    const userOwner = entry.record.agent.identity.mode === "user" ? entry.record.agent.identity.owner : undefined;
    const denied = await this.authorizeSeatTarget({ name, spawner: entry.record.agent.spawner, userOwner }, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
    if (entry.interruptedSleep && live && !this.needsStopProof(live) && !live.terminalizing && live.handle.status() === "running" && live.control) {
      const failures = await this.restoreAfterSleepRollback(live, live.control, entry, false);
      if (failures.length) return { ...this.sleepTransitionHeld(name), error: `could not finish ${name}'s sleep rollback: ${failures.join("; ")}; custody was kept` };
      this.asleep.delete(name);
      if (live.handle.status() === "exited") {
        this.m["onAgentExit"](live);
        return { ok: false, code: "OPERATION_FAILED", error: `${name} exited during sleep rollback` };
      }
      live.launch.sessionId = entry.record.sleep.sessionId;
      return liveWakeReply(live, entry.record.sleep.sessionId);
    }
    if (!this.settleInterruptedWake(entry, live)) return this.sleepTransitionHeld(name);

    const sleepInfo = entry.record.sleep;
    const now = Date.now();
    if (sleepInfo.wakeBy !== undefined && now >= sleepInfo.wakeBy) {
      const wakeByIso = new Date(sleepInfo.wakeBy).toISOString();
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} slept past its wake deadline at ${wakeByIso}, so it cannot wake without a new grant; stop it and start a new agent. Its waiting messages stay with the old agent and are not carried over`,
        outcome: "not-executed",
      };
    }

    const owner = seatOwnerOf(entry.record);
    const occupancy = this.parts.namesCapacity.occupancy();
    if (this.parts.namesCapacity.exceedsCapacity(occupancy)) {
      return { ok: false, code: "CONFLICT", error: `${this.parts.namesCapacity.capacityRefusal(occupancy)}; ${name} stays asleep and its messages stay kept`, outcome: "not-executed" };
    }
    const overCap = this.parts.namesCapacity.seatCapRefusal(owner);
    if (overCap) {
      return { ok: false, code: "CONFLICT", error: `${overCap.message}; ${name} stays asleep and its messages stay kept`, details: overCap.details, outcome: "not-executed" };
    }

    this.parts.namesCapacity.reserve(name, owner);
    try {
      return await this.wakeReserved(entry, now);
    } finally {
      this.parts.namesCapacity.release(name);
    }
  }

  private async wakeReserved(entry: AsleepSeatEntry, now: number): Promise<ControlReply> {
    const { name } = entry;
    const sleepInfo = entry.record.sleep;
    const preAuth = await preValidateWakeAuthority(this.m, this.config, this.state, name, entry.record);
    if (!preAuth.ok) return preAuth.reply;
    entry.record = preAuth.record;

    const fenced = await this.fenceEntryKeepers(entry, false);
    if (!fenced.ok) {
      return this.refuseWakeWithKeeper(entry, "DEPENDENCY_UNAVAILABLE", `could not fence presence-keeper for ${name} before wake (${fenced.error})`);
    }

    const relaunched = await relaunchSleepingSeat(
      { m: this.m, config: this.config, state: this.state, parts: this.parts, recordPlacement: (wakeProcess) => {
        const record = { ...entry.record, state: "waking" as const, wakeProcess };
        writeAsleepSeatRecord(this.config.workspaceRoot, record);
        entry.record = record;
      } },
      entry.record,
      entry.sessionFile,
      now,
    );
    if (!relaunched.ok) {
      const code = relaunched.code ?? "DEPENDENCY_UNAVAILABLE";
      if (!this.m["agents"].has(name) && code !== "OPERATION_UNKNOWN") return this.refuseWakeWithKeeper(entry, code, relaunched.error);
      return { ok: false, code, outcome: relaunched.outcome, error: relaunched.error };
    }
    const managed = this.m["agents"].get(name)!;
    try {
      this.restoreLiveRecordAfterAbortedSleep(managed, true);
    } catch (error) {
      managed.terminalizing = true;
      managed.suppressCleanup = true;
      try {
        managed.handle.stop({ graceful: false });
        await this.m["awaitHandleExit"](managed.handle);
        this.m["agents"].delete(name);
        return this.refuseWakeWithKeeper(entry, "OPERATION_FAILED", `could not record ${name} as live: ${rejectionText(error)}`);
      } catch (stopError) {
        return { ok: false, code: "OPERATION_UNKNOWN", error: `could not record ${name} as live or confirm its exit: ${rejectionText(stopError)}` };
      }
    }
    this.asleep.delete(name);
    managed.suppressCleanup = false;
    this.m["watchExit"](managed);
    return {
      ok: true,
      data: {
        name,
        lifecycleUid: relaunched.lifecycleUid,
        sessionId: relaunched.sessionId,
        conversation: relaunched.conversation,
        asleepForMs: Math.max(0, now - sleepInfo.at),
      },
    };
  }

  private async fenceEntryKeepers(entry: AsleepSeatEntry, deleteKey: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
    const deps = this.keeperDeps(entry);
    const result = entry.keeper
      ? await entry.keeper.closeAndFence({ deleteKey })
      : await fencePresenceKeepers(deps, entry.record.sleep.keepers ?? []);
    // The closed keeper still owns any minted entries whose record write failed.
    deps.persistKeepers(result.ok ? [] : result.remaining);
    entry.keeper = undefined;
    return result;
  }

  private async refuseWakeWithKeeper(entry: AsleepSeatEntry, code: string, error: string): Promise<ControlReply> {
    try {
      if (entry.record.state !== "asleep") this.markAsleep(entry);
      await this.startKeeper(entry);
    } catch (keeperError) {
      return { ok: false, code, error: `${error}; could not restore asleep presence: ${rejectionText(keeperError)}` };
    }
    return { ok: false, code, error };
  }

  private async startKeeper(entry: AsleepSeatEntry): Promise<void> {
    const keeper = new PresenceKeeper(this.keeperDeps(entry), buildKeeperTarget(this.state.managerInstanceId!, entry.record), entry.record.sleep.keepers);
    await keeper.prepare();
    entry.keeper = keeper;
    await keeper.startHeartbeat();
  }

  /** Called after the named stop has joined the seat's sleep or wake transition. */
  async despawnAsleepAuthorized(entry: AsleepSeatEntry, graceful = true, requester?: string): Promise<ControlReply> {
    if (this.asleep.get(entry.name) !== entry) {
      return { ok: false, code: "TARGET_NOT_FOUND", error: `no sleeping agent ${entry.name} on this Manager` };
    }
    const live = this.m["agents"].get(entry.name);
    if (live && entry.interruptedSleep && live.handle.status() !== "exited") {
      try {
        const cause = requester === undefined ? { kind: "stopped-shutdown" as const } : { kind: "stopped-requested" as const, requester };
        await this.stopHeldSleepProcess(live, graceful, cause);
      } catch (error) {
        return { ...this.sleepTransitionHeld(entry.name), error: `could not stop ${entry.name}; custody was kept: ${rejectionText(error)}` };
      }
    }
    if (!this.settleInterruptedWake(entry, live)) return this.sleepTransitionHeld(entry.name);
    const fenced = await this.fenceEntryKeepers(entry, true);
    if (!fenced.ok) {
      return {
        ok: false,
        code: "unavailable",
        error: `could not verify presence-keeper eviction for "${entry.name}" (${fenced.error}); "${entry.name}" remains held until a retry completes`,
      };
    }
    this.asleep.delete(entry.name);
    await retireFencedSleepingSeat(this.m, this.config, this.state, entry.name, entry.record);
    return { ok: true, data: { name: entry.name, stopped: true, graceful } };
  }

  private settleInterruptedWake(entry: AsleepSeatEntry, agent: ManagedAgent | undefined): boolean {
    if (agent) {
      if ((!agent.terminalizing && !entry.interruptedSleep) || agent.handle.status() !== "exited") return false;
      // Keep the handle until both the process proof and the durable transition have settled.
      if (entry.record.state === "waking") this.markAsleep(entry);
      this.m["agents"].delete(agent.name);
    } else if (entry.record.state === "waking") {
      if (!wakeProcessProvedGone(entry.record)) return false;
      this.markAsleep(entry);
    }
    return true;
  }

  private async stopHeldSleepProcess(a: ManagedAgent, graceful: boolean, cause: FreeSlotCause): Promise<void> {
    const failure = this.m["stopHandle"](a, graceful, cause);
    if (failure !== undefined) throw new Error(failure);
    await this.m["awaitHandleExit"](a.handle);
    this.m["logSeatReaped"](a, cause);
  }

  private sleepTransitionHeld(name: string): ControlReply {
    return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `could not confirm ${name}'s sleep or wake transition; custody was kept` };
  }

  private keeperDeps(entry: AsleepSeatEntry): KeeperAuthorityDeps {
    return buildKeeperAuthorityDeps(this.m, this.config, this.state, () => entry.record, (updated) => {
      entry.record = updated;
    });
  }
}

function liveWakeReply(live: ManagedAgent, sessionId: string): ControlReply {
  return { ok: true, data: { name: live.name, lifecycleUid: live.lifecycleUid, sessionId, asleepForMs: 0, conversation: "same" } };
}

function recordProcess(pid: number | undefined): AsleepSeatRecord["wakeProcess"] {
  if (pid === undefined) return undefined;
  const boot = bootToken();
  const start = processStartToken(pid);
  return boot && start ? { boot, pid, start } : undefined;
}

function wakeProcessProvedGone(record: AsleepSeatRecord): boolean {
  const identity = record.wakeProcess;
  const boot = bootToken();
  if (!identity || !boot) return false;
  if (identity.boot !== boot) return true;
  const fields = processStatFields(identity.pid);
  if (fields) return fields[19] !== identity.start || fields[0] === "Z" || fields[0] === "X";
  try {
    process.kill(identity.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
