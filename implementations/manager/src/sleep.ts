import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DEV_OWNER, parsePrincipalKey, rejectionText, type Connector, type ControlReply, type EpCaller } from "@cotal-ai/core";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";
import { withTimeout } from "./manager-timeout.js";
import type { ManagedAgent, Manager, ManagerResumeAgent } from "./manager.js";
import {
  PresenceKeeper, USER_SLEEP_WAKE_BY_MARGIN_MS, buildKeeperAuthorityDeps, buildKeeperTarget,
  callControlQuiesce, callControlUnquiesce, checkUserSleepExpiry, fencePresenceKeepers, type KeeperAuthorityDeps,
} from "./presence-keeper.js";
import {
  HeldSeatRecordError, clearAsleepSeatRecordToLive, readSeatRecord, removeAsleepSeatRecord,
  reportHeldSeatRecord, writeAsleepSeatRecord, type AsleepSeatRecord, type PersistedKeeperEntry,
} from "./resume.js";
import {
  authorizeSleepTarget, buildAsleepPsRow, preValidateWakeAuthority, relaunchSleepingSeat,
  retireFencedSleepingSeat, seatActorOf, seatIdOf, seatOwnerOf, sha256File, type AsleepPsRow,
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
  paused?: { agent: ManagedAgent };
}

/** Coordinates `sleep`, `wake`, boot recovery of sleeping seats, and despawn of sleeping seats. */
export class ManagerSleep {
  readonly asleep = new Map<string, AsleepSeatEntry>();
  private readonly seatLocks = new Map<string, Promise<void>>();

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
      if (!record || record.version !== "cotal-seat-record/v2" || record.state !== "asleep" || !record.sleep) continue;
      if (record.instanceId !== this.state.managerInstanceId) continue;
      const entry: AsleepSeatEntry = { name, record: record as AsleepSeatRecord };
      this.asleep.set(name, entry);
      await this.restoreBootKeeper(entry);
    }
  }

  private async restoreBootKeeper(entry: AsleepSeatEntry): Promise<void> {
    const sleep = entry.record.sleep;
    if (sleep.wakeBy !== undefined && Date.now() >= sleep.wakeBy) return;
    const prior = sleep.keepers ?? [];
    const deps = this.keeperDeps(entry.name, () => entry.record);
    if (prior.length > 0) {
      const fenced = await fencePresenceKeepers(deps, prior);
      if (!fenced.ok) {
        entry.record = { ...entry.record, sleep: { ...sleep, keepers: fenced.remaining } };
        writeAsleepSeatRecord(this.config.workspaceRoot, entry.record);
        console.error(`! ${entry.name}: prior presence-keeper could not be verified evicted at boot: ${fenced.error}`);
        return;
      }
      entry.record = { ...entry.record, sleep: { ...sleep, keepers: [] } };
      writeAsleepSeatRecord(this.config.workspaceRoot, entry.record);
    }
    try {
      const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId!, entry.record), []);
      await keeper.prepare();
      await keeper.startHeartbeat();
      entry.keeper = keeper;
    } catch (error) {
      console.error(`! ${entry.name}: could not start presence-keeper at boot: ${rejectionText(error)}`);
    }
  }

  /** Close keeper connections on Manager `stop()`, or despawn sleeping seats when `withAgents: true`. */
  async stopKeepersForShutdown(withAgents: boolean): Promise<void> {
    const entries = [...this.asleep.values()];
    if (!withAgents) {
      await Promise.allSettled(entries.map(async (e) => {
        if (e.paused) {
          e.paused.agent.suppressCleanup = true;
          e.paused.agent.handle.release?.();
        }
        await e.keeper?.closeConnection();
      }));
      return;
    }
    await Promise.allSettled(entries.map((entry) => this.despawnSleepingEntry(entry, false, "manager-stop")));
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

  /** Despawn a sleeping seat: fence keepers (Addendum 1), retire auth/broker footprint, and clear seat record. */
  async despawnAsleepAuthorized(entry: AsleepSeatEntry, trackNonAdmin: boolean, caller: string): Promise<ControlReply> {
    return this.serializeSeat(entry.name, () => this.despawnSleepingEntry(entry, trackNonAdmin, caller));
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
      return { ok: false, code: "ALREADY_EXISTS", error: `${name} is already asleep.`, outcome: "not-executed" };
    }
    const a = this.m["agents"].get(name);
    if (!a) return { ok: false, code: "NOT_FOUND", error: `no agent "${name}"`, outcome: "not-executed" };
    const denied = await this.authorizeSeatTarget(a, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
    if (this.m["agents"].get(name) !== a || a.terminalizing || a.handle.status() !== "running") {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `agent "${name}" is not running`, outcome: "not-executed" };
    }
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
    if (sleepPolicy !== "stop" && sleepPolicy !== "pause") {
      return { ok: false, code: "UNSUPPORTED", error: `runtime "${runtime.kind}" cannot stop or pause a seat for sleep`, outcome: "not-executed" };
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
    let wakeBy: number | undefined;
    if (this.state.userMode) {
      const checked = await checkUserSleepExpiry(this.m, this.config, a);
      if (!checked.ok) return checked.reply;
      wakeBy = checked.wakeBy;
    }
    if (!a.control) {
      return { ok: false, code: "UNSUPPORTED", error: `${name} has no authenticated control socket for cooperative sleep`, outcome: "not-executed" };
    }
    let quiesced: { sessionId: string; sessionFile?: string };
    try {
      const q = await callControlQuiesce(a.control);
      if (!q.ok) {
        const turnBusy = /turn|batch|take|command/i.test(q.reason);
        const workflowHold = q.reason.startsWith("holds workflow turn");
        const msg = workflowHold
          ? `${name} ${q.reason}; it can sleep after it yields the turn`
          : turnBusy
            ? `${name} is in a turn (${q.reason}); wait for the turn to finish or interrupt it before sleeping`
            : `${name} could not quiesce for sleep: ${q.reason}`;
        return { ok: false, code: "LIFECYCLE_BLOCKED", error: msg, outcome: "not-executed" };
      }
      quiesced = q;
    } catch (error) {
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not quiesce ${name}: ${rejectionText(error)}`, outcome: "not-executed" };
    }
    return this.commitQuiescedSleep(a, sleepPolicy, quiesced, wakeBy);
  }

  private async commitQuiescedSleep(
    a: ManagedAgent,
    sleepPolicy: "stop" | "pause",
    quiesced: { sessionId: string; sessionFile?: string },
    wakeBy: number | undefined,
  ): Promise<ControlReply> {
    const asleepAt = Date.now();
    const baseEntry = this.m["resumeEntryOf"](a);
    const resumeAgent: ManagerResumeAgent = { ...baseEntry, launch: { ...baseEntry.launch, sessionId: quiesced.sessionId } };
    const sessionFile = quiesced.sessionFile && existsSync(quiesced.sessionFile) ? quiesced.sessionFile : undefined;
    const sessionDigest = sessionFile ? sha256File(sessionFile) : undefined;
    let currentRecord: AsleepSeatRecord = {
      version: "cotal-seat-record/v2",
      state: "asleep",
      instanceId: this.state.managerInstanceId!,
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
    const deps = this.keeperDeps(a.name, () => currentRecord, (keepers) => {
      currentRecord = { ...currentRecord, sleep: { ...currentRecord.sleep, keepers } };
    });
    const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId!, currentRecord), []);
    try {
      await keeper.prepare();
    } catch (error) {
      await keeper.closeAndFence().catch(() => {});
      this.restoreLiveRecordAfterAbortedSleep(a);
      if (a.control) await callControlUnquiesce(a.control);
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not prepare presence-keeper for ${a.name}: ${rejectionText(error)}`, outcome: "not-executed" };
    }

    if (sleepPolicy === "pause") {
      try {
        await a.handle.pause!();
      } catch (error) {
        await keeper.closeAndFence().catch(() => {});
        this.restoreLiveRecordAfterAbortedSleep(a);
        if (a.control) await callControlUnquiesce(a.control);
        return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not pause ${a.name}: ${rejectionText(error)}` };
      }
      this.m["servePlane"].sessionPlane?.endForTarget(a.name, a.lifecycleUid, "process-exit");
      this.m["agents"].delete(a.name);
      await keeper.startHeartbeat();
      this.asleep.set(a.name, { name: a.name, record: currentRecord, keeper, sessionFile, paused: { agent: a } });
      return { ok: true, data: { name: a.name, lifecycleUid: a.lifecycleUid, sessionId: quiesced.sessionId, asleepAt, ...(wakeBy !== undefined ? { wakeBy } : {}) } };
    }

    const prevTerminalizing = a.terminalizing;
    const prevSuppressCleanup = a.suppressCleanup;
    const prevArmed = a.restart?.armed;
    a.terminalizing = true;
    a.suppressCleanup = true;
    if (a.restart) a.restart.armed = false;
    this.m["servePlane"].sessionPlane?.endForTarget(a.name, a.lifecycleUid, "process-exit");

    const stopTimeoutMs = (this.config as { sleepStopTimeoutMs?: number }).sleepStopTimeoutMs ?? this.config.preserveStopTimeoutMs;
    try {
      a.handle.stop({ graceful: true });
      if (!a.handle.waitForExit) throw new Error(`runtime "${a.handle.kind}" does not implement waitForExit`);
      await withTimeout(a.handle.waitForExit(), stopTimeoutMs, `${a.name} did not exit within ${stopTimeoutMs}ms`);
    } catch (error) {
      await keeper.closeAndFence().catch(() => {});
      a.terminalizing = prevTerminalizing;
      a.suppressCleanup = prevSuppressCleanup;
      if (a.restart && prevArmed !== undefined) a.restart.armed = prevArmed;
      this.restoreLiveRecordAfterAbortedSleep(a, true);
      if (a.control && a.handle.status() === "running") await callControlUnquiesce(a.control);
      return {
        ok: false,
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "unknown",
        error: `${a.name}'s stop did not confirm within ${stopTimeoutMs}ms, so sleep did not complete; custody was kept (${rejectionText(error)})`,
      };
    }

    this.m["agents"].delete(a.name);
    writeAsleepSeatRecord(this.config.workspaceRoot, currentRecord);
    await keeper.startHeartbeat().catch((err) => console.error(`! ${a.name}: presence-keeper initial heartbeat failed: ${rejectionText(err)}`));
    this.asleep.set(a.name, { name: a.name, record: currentRecord, keeper, sessionFile });
    return {
      ok: true,
      data: { name: a.name, lifecycleUid: a.lifecycleUid, sessionId: quiesced.sessionId, asleepAt, ...(wakeBy !== undefined ? { wakeBy } : {}) },
    };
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
    if (this.m["agents"].has(name)) {
      const denied = await this.authorizeSeatTarget(this.m["agents"].get(name)!, callerOpts);
      if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
      return { ok: false, code: "ALREADY_EXISTS", error: `${name} is already awake.`, outcome: "not-executed" };
    }
    const entry = this.asleep.get(name);
    if (!entry) return { ok: false, code: "NOT_FOUND", error: `no agent "${name}"`, outcome: "not-executed" };
    const userOwner = entry.record.agent.identity.mode === "user" ? entry.record.agent.identity.owner : undefined;
    const denied = await this.authorizeSeatTarget({ name, spawner: entry.record.agent.spawner, userOwner }, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };

    const sleepInfo = entry.record.sleep;
    const now = Date.now();
    if (sleepInfo.wakeBy !== undefined && now >= sleepInfo.wakeBy) {
      const expIso = new Date(sleepInfo.wakeBy + USER_SLEEP_WAKE_BY_MARGIN_MS).toISOString();
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} slept past its credential's expiry at ${expIso}; stop it and spawn a new seat after signing in`,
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

    const preAuth = await preValidateWakeAuthority(this.m, this.config, this.state, name, entry.record);
    if (!preAuth.ok) return preAuth.reply;
    entry.record = preAuth.record;

    const fenced = await this.fenceEntryKeepers(entry, false);
    if (!fenced.ok) {
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not fence presence-keeper for ${name} before wake (${fenced.error}); ${name} stays asleep` };
    }

    if (entry.paused) {
      return this.wakePausedEntry(entry, now);
    }
    const relaunched = await relaunchSleepingSeat(
      { m: this.m, config: this.config, state: this.state, parts: this.parts },
      entry.record,
      entry.sessionFile,
      now,
    );
    if (!relaunched.ok) {
      await this.restartKeeperAfterFailedWake(entry);
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: relaunched.error };
    }
    const managed = this.m["agents"].get(name)!;
    this.asleep.delete(name);
    this.restoreLiveRecordAfterAbortedSleep(managed);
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
    const sleepInfo = entry.record.sleep;
    const deps = this.keeperDeps(entry.name, () => entry.record);
    if (entry.keeper) {
      const res = await entry.keeper.closeAndFence({ deleteKey });
      entry.keeper = undefined;
      if (!res.ok) {
        entry.record = { ...entry.record, sleep: { ...sleepInfo, keepers: res.remaining } };
        writeAsleepSeatRecord(this.config.workspaceRoot, entry.record);
        return { ok: false, error: res.error };
      }
    } else if ((sleepInfo.keepers?.length ?? 0) > 0) {
      const res = await fencePresenceKeepers(deps, sleepInfo.keepers!);
      if (!res.ok) {
        entry.record = { ...entry.record, sleep: { ...sleepInfo, keepers: res.remaining } };
        writeAsleepSeatRecord(this.config.workspaceRoot, entry.record);
        return { ok: false, error: res.error };
      }
    }
    entry.record = { ...entry.record, sleep: { ...sleepInfo, keepers: [] } };
    writeAsleepSeatRecord(this.config.workspaceRoot, entry.record);
    return { ok: true };
  }

  private async wakePausedEntry(entry: AsleepSeatEntry, wokeAt: number): Promise<ControlReply> {
    const a = entry.paused!.agent;
    const sleepInfo = entry.record.sleep;
    try {
      await a.handle.resume!();
      if (a.control) await callControlUnquiesce(a.control);
    } catch (error) {
      await this.restartKeeperAfterFailedWake(entry);
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not resume ${entry.name}: ${rejectionText(error)}` };
    }
    this.asleep.delete(entry.name);
    this.m["agents"].set(entry.name, a);
    this.restoreLiveRecordAfterAbortedSleep(a);
    return {
      ok: true,
      data: { name: entry.name, lifecycleUid: a.lifecycleUid, sessionId: sleepInfo.sessionId, conversation: "same", asleepForMs: Math.max(0, wokeAt - sleepInfo.at) },
    };
  }

  private async restartKeeperAfterFailedWake(entry: AsleepSeatEntry): Promise<void> {
    try {
      const deps = this.keeperDeps(entry.name, () => entry.record);
      const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId!, entry.record), entry.record.sleep.keepers ?? []);
      await keeper.prepare();
      await keeper.startHeartbeat();
      entry.keeper = keeper;
    } catch (error) {
      console.error(`! ${entry.name}: could not restart presence-keeper after failed wake: ${rejectionText(error)}`);
    }
  }

  private async despawnSleepingEntry(entry: AsleepSeatEntry, _trackNonAdmin: boolean, _caller: string): Promise<ControlReply> {
    if (entry.paused) {
      const p = entry.paused.agent;
      p.terminalizing = true;
      p.suppressCleanup = true;
      try {
        p.handle.stop({ graceful: false });
        if (p.handle.waitForExit) await this.m["awaitHandleExit"](p.handle);
      } catch (error) {
        return { ok: false, code: "unavailable", error: `could not stop paused seat "${entry.name}": ${rejectionText(error)}` };
      }
      entry.paused = undefined;
    }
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
    return { ok: true, data: { name: entry.name, stopped: true, graceful: true } };
  }

  private keeperDeps(
    name: string,
    getRecord: () => AsleepSeatRecord,
    onPersist?: (keepers: PersistedKeeperEntry[]) => void,
  ): KeeperAuthorityDeps {
    return buildKeeperAuthorityDeps(this.m, this.config, this.state, getRecord, (keepers, updated) => {
      if (onPersist) { onPersist(keepers); return; }
      const existing = this.asleep.get(name);
      if (existing && updated) existing.record = updated;
    });
  }
}
