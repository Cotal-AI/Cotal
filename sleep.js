import { existsSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DEV_OWNER, EpEnvelopeError, freshRelaySleepRefusal, parsePrincipalKey, presenceText, principalKey, registry, rejectionText } from "@cotal-ai/core";
import { bootIdentity, isBootIdentity, previewSeatSkills } from "@cotal-ai/workspace";
import { launchOptionsLost } from "./kept-launch-options.js";
import { readWakeSource } from "./retained-source.js";
import { withTimeout } from "./manager-timeout.js";
import {
  PresenceKeeper,
  buildKeeperAuthorityDeps,
  buildKeeperTarget,
  callControlQuiesce,
  callControlSleepCheck,
  callControlUnquiesce,
  checkUserSleepExpiry,
  fencePresenceKeepers,
  USER_SLEEP_WAKE_BY_MARGIN_MS
} from "./presence-keeper.js";
import {
  HeldSeatRecordError,
  clearAsleepSeatRecordToLive,
  readSeatRecord,
  removeAsleepSeatRecord,
  readReleasedSeatReference,
  removeReleasedSeatReference,
  reportHeldSeatRecord,
  writeAsleepSeatRecord
} from "./resume.js";
import {
  authorizeSleepTarget,
  buildAsleepPsRow,
  preValidateWakeAuthority,
  relaunchSleepingSeat,
  wakeDidNotStart,
  retireFencedSleepingSeat,
  seatActorOf,
  seatIdOf,
  seatOwnerOf,
  renewSleepingStaticCredIfNeeded
} from "./sleep-relaunch.js";
import { canonicalSleepSessionFile, claudeSleepFolderRefusal, inspectSleepSessionFile } from "./sleep-session-file.js";
import { launchEvidence, originalProcessGroup, processHost, recordedProcessExited, stoppedOnEarlierBoot, stoppedProcessRefusal, stoppedScopeRefusal, UNRECORDED_SCOPE_END } from "./runtime/stopped-processes.js";
import { EndingNote } from "@cotal-ai/seat";
import { bindSeatEnding, matchingSeatEnding, requestStop, seatEndingOf, stopSeatRun, UNSAVED_STOP } from "./seat-ending.js";
import { trackHeadlessGroup, UnverifiedHeadlessGroup } from "./runtime/headless-group-stop.js";
import { custodyStopWasRequested } from "./runtime/custodial-pty.js";
import { ChangedRetainedAuthority } from "./preserved-resume.js";
import { RetainedAgentRefusalError } from "./remote-authority.js";
import { watchProvedExit } from "./runtime/index.js";
import { reopensStoppedRun } from "./seat-custody.js";
import { recoverAfterRestart, recoverSeats, stopWaitingRecovery } from "./restart-recovery.js";
import { hostRestartDropText, readHostRestartDrop, rememberHostRestartDrop } from "./host-restart-drops.js";
import { INLINE_OPENCODE_PERMISSION_MISSING, usesInlineOpenCodePermission } from "./inline-opencode-permission.js";
class ManagerSleep {
  constructor(m, config, state, parts, claimWake, recoveryHost) {
    this.m = m;
    this.config = config;
    this.state = state;
    this.parts = parts;
    this.claimWake = claimWake;
    this.recoveryHost = recoveryHost;
  }
  m;
  config;
  state;
  parts;
  claimWake;
  recoveryHost;
  asleep = /* @__PURE__ */ new Map();
  seatLocks = /* @__PURE__ */ new Map();
  stopping = /* @__PURE__ */ new Set();
  /** Agents whose stop for an ordered sleep has begun. `stopping` also holds one that exited by itself and is being kept. */
  fallingAsleep = /* @__PURE__ */ new Set();
  unconfirmedSleepStops = /* @__PURE__ */ new WeakMap();
  headlessStopHandles = /* @__PURE__ */ new WeakMap();
  bootObservedAt = Date.now();
  /** False until the service endpoint is registered. No presence keeper can get its credential before that. */
  keepersCanStart = false;
  keepAfterExit(agent, retire, replacement, stoppedSessionId) {
    if (this.stopping.has(agent)) return true;
    if (agent.terminalizing || agent.stopCause || this.needsStopProof(agent)) return false;
    const refusable = this.sleepIdentityRefusal(agent);
    if (refusable || !agent.restart?.armed || !agent.restart.sessionStatePath) {
      retire(refusable ?? "the process did not prove a resumable conversation");
      return true;
    }
    const release = this.m["beginLifecycle"]();
    if (!release) return false;
    const stopped = observedStop(agent.handle);
    this.stopping.add(agent);
    void this.serializeSeat(agent.name, async () => {
      if (this.m["agents"].get(agent.name) !== agent || agent.terminalizing) return;
      const refusal = await this.checkSleepEligibility(agent, true);
      if (refusal && !refusal.ok) throw new Error(refusal.error);
      try {
        await this.m["awaitHandleExit"](agent.handle);
      } catch (error) {
        this.holdUnprovedExit(agent, error);
        return;
      }
      const record = await this.prepareStoppedRecord(agent, stopped, replacement, stoppedSessionId);
      if (this.m["agents"].get(agent.name) !== agent || agent.terminalizing) return;
      await this.commitStoppedRecord(record, agent);
    }).catch((error) => {
      if (this.m["agents"].get(agent.name) === agent && !agent.terminalizing) retire(rejectionText(error));
    }).finally(() => {
      this.stopping.delete(agent);
      release();
    });
    return true;
  }
  holdUnprovedExit(agent, error) {
    agent.terminalizing = true;
    this.unconfirmedSleepStops.set(agent, agent.handle);
    console.error(`! ${agent.name}: process exit is unconfirmed; custody was kept (${rejectionText(error)})`);
  }
  async prepareStoppedRecord(a, stopped, replacement, stoppedSessionId, wakeBy) {
    if (!stoppedSessionId && this.m["readManagedSessionState"](a).status !== "running")
      throw new Error("the connector did not record an interrupted running session");
    const sessionId = stoppedSessionId ?? this.m["readManagedSession"](a);
    const base = this.m["resumeEntryOf"](a, void 0, sessionId);
    const group = originalProcessGroup(a.handle);
    const live = readSeatRecord(this.config.workspaceRoot, this.config.space, a.name);
    const attempted = replacement?.workReference ?? replacement?.handle?.workReference;
    const execution = live?.state === "live" && live.agent.identity.lifecycleUid === a.lifecycleUid && !(attempted && live.launchWorkReference?.id === attempted.id) ? live : void 0;
    return this.stoppedRecord({ ...base, launch: { ...base.launch, sessionId } }, stopped, {
      ...a.restart?.policy ? { supervise: a.restart.policy } : {},
      crashes: a.restart?.crashes ?? [],
      lastStoppedAt: a.lastStoppedAt,
      priorProcesses: {
        boot: execution?.launchBoot ?? bootIdentity(),
        host: execution?.launchHost ?? processHost(),
        group,
        workReference: a.handle.workReference ?? execution?.launchWorkReference
      },
      ...replacement ? { replacementProcesses: [replacementExecution(replacement)] } : {}
    }, wakeBy);
  }
  async stoppedRecord(agent, stopped, history, wakeBy) {
    const sessionId = agent.launch.sessionId;
    if (!sessionId) throw new NotStartableAgain("there is no proved conversation to keep");
    const integrity = this.m["inventoryReferenceError"](agent, true, true);
    if (integrity) throw new NotStartableAgain(
      integrity,
      usesInlineOpenCodePermission(agent) && integrity === INLINE_OPENCODE_PERMISSION_MISSING ? "permission-map-missing" : "launch-unavailable"
    );
    try {
      const authority = await withTimeout(this.m["validateRetainedAuthority"](agent, stopped.reason === "requested" ? "stop" : "keep"), 8e3, "the authority did not answer");
      agent = { ...agent, role: (authority.role || void 0) === agent.role ? agent.role : void 0, launch: { ...agent.launch, ...authority.access } };
      const expiry = authority.rootExpiresAt;
      if (agent.identity.mode === "user" && expiry !== void 0 && Number.isSafeInteger(expiry)) {
        const deadline = Math.min(stopped.at + this.config.sleepMaxDurationMs, expiry - USER_SLEEP_WAKE_BY_MARGIN_MS);
        if (wakeBy !== void 0) wakeBy = Math.min(wakeBy, deadline);
        else if (deadline > Date.now()) wakeBy = deadline;
      }
    } catch (error) {
      if (retainedAuthorityChanged(error) || agent.identity.mode === "user" && stopped.reason === "requested") throw error;
      console.error(`! ${agent.name}: wake must verify retained authority (${rejectionText(error)})`);
    }
    return {
      version: "cotal-seat-record/v2",
      state: "asleep",
      instanceId: this.state.managerInstanceId,
      ...history,
      stopped,
      agent,
      sleep: { at: stopped.at, sessionId, reopen: true, wakeBy, keepers: [] }
    };
  }
  async commitStoppedRecord(record, agent) {
    const { name, identity } = record.agent;
    const root = this.config.workspaceRoot, space = this.config.space;
    const ending = (agent && seatEndingOf(agent.handle)) ?? matchingSeatEnding(root, space, name, record.instanceId, identity.lifecycleUid)?.target;
    const refusal = stoppedProcessRefusal(record.priorProcesses);
    if (refusal) console.error(`! ${name}: ${refusal}; a wake must check again`);
    writeAsleepSeatRecord(root, record);
    bindSeatEnding(
      ending,
      root,
      space,
      name,
      identity.lifecycleUid,
      void 0,
      this.recoveryHost && this.claimWake && record.stopped?.reason === "host-restarted" ? bootIdentity() : void 0
    );
    this.m["turnRelay"].failSeatTurns(name, identity.lifecycleUid, record.stopped.at);
    if (agent) {
      this.m["agents"].delete(name);
      this.m["servePlane"].sessionPlane?.endForTarget(name, identity.lifecycleUid, "process-exit");
    }
    const entry = { name, record };
    this.asleep.set(name, entry);
    if (agent?.handle.headless && record.priorProcesses?.group !== void 0) {
      this.headlessStopHandles.set(entry, agent.handle);
      entry.stopTrackingGroup = trackHeadlessGroup(agent.handle);
    }
    if (agent) {
      try {
        this.m["reapChildrenOf"](this.m["managedPrincipal"](agent));
      } catch (error) {
        console.error(`! ${name}: could not finish stopping its managed children (${rejectionText(error)})`);
      }
    }
    if (this.keepersCanStart) await this.startStoppedKeeper(entry);
  }
  async startStoppedKeeper(entry) {
    await this.restoreBootKeeper(entry).catch((error) => console.error(`! ${entry.name}: could not start the presence keeper (${rejectionText(error)})`));
  }
  /** `attempt` is a restart that this Manager launched after the recorded run and that failed. */
  async recoverStoppedLaunch(record, attempt) {
    if (record.state !== "live" || record.instanceId !== this.state.managerInstanceId || !record.launchBoot || record.agent.space !== this.config.space || record.agent.identity.mode === "open") return false;
    const bootChanged = stoppedOnEarlierBoot({ boot: record.launchBoot, host: record.launchHost });
    if (!bootChanged && !(record.launchHost !== void 0 && record.launchHost === processHost() && record.launchBoot.toLowerCase() === bootIdentity()?.toLowerCase() && record.launchProcess && recordedProcessExited(record.launchProcess))) return false;
    const { agent } = record;
    return this.serializeSeat(agent.name, async () => {
      if (this.asleep.has(agent.name)) return true;
      if (this.m["agents"].has(agent.name)) return false;
      const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, agent.name, record.instanceId, agent.identity.lifecycleUid);
      if (ending?.row.state === "requested" && ending.row.cause !== "sleep") {
        if (this.state.userMode) this.m["dropSeatRecord"]({ name: agent.name, lifecycleUid: agent.identity.lifecycleUid });
        return this.state.userMode;
      }
      if (!bootChanged) EndingNote.unasked(ending?.target, "unexplained", "same-boot-observed-exit", this.bootObservedAt);
      try {
        const pinned = await this.stoppedLaunchEntry(agent);
        const { crashes, supervise, lastStoppedAt } = record;
        const kept = await this.stoppedRecord(pinned, { at: this.bootObservedAt, reason: bootChanged ? "host-restarted" : "exited" }, {
          crashes,
          supervise,
          lastStoppedAt,
          priorProcesses: {
            boot: record.launchBoot,
            host: record.launchHost,
            workReference: record.launchWorkReference
          },
          ...attempt ? { replacementProcesses: [replacementExecution(attempt)] } : {}
        });
        await this.commitStoppedRecord(kept);
        if (bootChanged) console.error(`! ${agent.name}: host restart: kept asleep; use cotal wake ${agent.name} to reopen it`);
        return true;
      } catch (error) {
        console.error(`! ${agent.name}: not kept after ${bootChanged ? "host restart" : "its process ended"}: ${rejectionText(error)}`);
        if (this.state.userMode && (error instanceof NotStartableAgain || retainedAuthorityEnded(error)) && readReleasedSeatReference(this.config.workspaceRoot, this.config.space, agent.name)?.lifecycleUid !== agent.identity.lifecycleUid) {
          if (bootChanged) this.recordHostRestartDrop(record, error instanceof NotStartableAgain ? error.dropReason : "authority-ended");
          this.m["dropSeatRecord"]({ name: agent.name, lifecycleUid: agent.identity.lifecycleUid });
        }
        return false;
      }
    });
  }
  watchAdoptedExit(agent, record) {
    const handle = agent.handle;
    const current = () => this.m["agents"].get(agent.name) === agent && agent.handle === handle;
    watchProvedExit(handle, () => {
      const ending = seatEndingOf(handle);
      const shutdown = !agent.terminalizing && this.m["hostShuttingDown"]();
      EndingNote.unasked(ending, shutdown ? "shutdown" : "unexplained", "manager-observed-exit", Date.now());
      if (shutdown) return;
      if (agent.terminalizing || this.ownsSleepExit(agent)) {
        this.m["onAgentExit"](agent);
        return;
      }
      const release = this.m["beginLifecycle"]();
      if (!release) return;
      this.stopping.add(agent);
      void this.keepAdoptedExit(record, handle, agent).then((kept) => {
        this.stopping.delete(agent);
        if (!kept && current()) this.parts.seatStop.retireAfterExit(agent, "process-exit");
      }).catch((error) => console.error(`! ${agent.name}: ${rejectionText(error)}`)).finally(() => {
        this.stopping.delete(agent);
        release();
      });
    }, current);
  }
  async keepAdoptedExit(record, handle, live) {
    if (record.state !== "live" || !record.launchBoot || record.instanceId !== this.state.managerInstanceId || record.agent.space !== this.config.space || record.agent.identity.mode === "open" || record.launchHost !== processHost() || handle.status() !== "exited" || custodyStopWasRequested(handle.reference)) return false;
    return this.serializeSeat(record.agent.name, async () => {
      if (this.asleep.has(record.agent.name)) return true;
      if (this.m["agents"].get(record.agent.name) !== live || live?.terminalizing) return false;
      try {
        const refreshed = live && readSeatRecord(this.config.workspaceRoot, this.config.space, live.name);
        const current = refreshed?.state === "live" && refreshed.instanceId === record.instanceId && refreshed.agent.identity.lifecycleUid === live?.lifecycleUid ? refreshed : record;
        const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, current.agent.name, current.instanceId, current.agent.identity.lifecycleUid);
        if (ending?.row.state === "requested") return false;
        EndingNote.unasked(ending?.target, "unexplained", "same-boot-observed-exit", this.bootObservedAt);
        const entry = live ? this.m["resumeEntryOf"](live, void 0, current.agent.launch.sessionId) : current.agent;
        if (live) entry.launch.sessionStatePath = current.agent.launch.sessionStatePath;
        const agent = await this.stoppedLaunchEntry(entry);
        const group = originalProcessGroup(handle);
        const kept = await this.stoppedRecord(agent, observedStop(handle), {
          crashes: current.crashes,
          supervise: current.supervise,
          lastStoppedAt: live?.lastStoppedAt ?? current.lastStoppedAt,
          priorProcesses: { boot: current.launchBoot, host: current.launchHost, group, workReference: current.launchWorkReference ?? handle.workReference }
        });
        if (live && (this.m["agents"].get(live.name) !== live || live.terminalizing)) return false;
        await this.commitStoppedRecord(kept, live);
        return true;
      } catch (error) {
        console.error(`! ${record.agent.name}: not kept after adoption: ${rejectionText(error)}`);
        return false;
      }
    });
  }
  async stoppedLaunchEntry(agent) {
    if (!agent.launch.sessionStatePath || !agent.launch.sessionId) throw new NotStartableAgain("the saved conversation was not proved");
    let state;
    try {
      state = this.m["sessionRecovery"].readSessionStatePath(agent.launch.sessionStatePath);
    } catch (error) {
      throw new NotStartableAgain(rejectionText(error));
    }
    const pinned = agent.launch.connector === "claude" || agent.launch.connector === "hermes";
    if (state.status !== "running" || pinned && state.sessionId !== agent.launch.sessionId)
      throw new NotStartableAgain("the connector did not record the same interrupted running session");
    const connector = await this.m["resolveConnector"](agent.launch.connector);
    await this.m["loadSeatRuntime"](agent.launch.runtime);
    if (!reopensStoppedRun(this.config, this.state, connector, this.m["runtimeFor"](agent.launch.runtime)))
      throw new NotStartableAgain("the configured connector or runtime does not support waking a stopped process");
    return { ...agent, launch: { ...agent.launch, sessionId: state.sessionId } };
  }
  ownsSleepExit(agent) {
    return this.stopping.has(agent);
  }
  needsStopProof(agent) {
    return this.unconfirmedSleepStops.get(agent) === agent.handle;
  }
  orderDespawn(name, run, serialize = false) {
    return serialize || this.seatLocks.has(name) || this.asleep.has(name) ? this.serializeSeat(name, async () => run()) : run();
  }
  recoveryResults = /* @__PURE__ */ new Map();
  /** Called after service and workflow startup. A missing host supplies no recovery authority. */
  recoverAfterBoot() {
    const host = this.recoveryHost;
    if (!host || !this.claimWake || this.config.execution === "none" || this.m["leaseStopping"]) return;
    const signal = this.config.shutdownReadiness.signal;
    const until = performance.now() + 15 * 6e4;
    const waiting = [];
    for (const entry of this.asleep.values()) {
      const { name, record } = entry;
      const uid = record.agent.identity.lifecycleUid;
      if (record.stopped?.reason !== "host-restarted" || this.recoveryResults.has(uid)) continue;
      if (entry.recovered && matchingSeatEnding(
        this.config.workspaceRoot,
        record.agent.space,
        name,
        record.instanceId,
        uid
      )?.row.recovery?.state !== "waiting") continue;
      this.recoveryResults.set(uid, { state: "waiting" });
      const current = () => this.asleep.get(name) === entry ? entry.record : void 0;
      const steps = recoverAfterRestart(this.config.workspaceRoot, record, host, signal, current, (attempt) => this.serializeSeat(name, async () => {
        if (!current() || this.m["agents"].has(name)) return wakeDidNotStart(name, "the retained seat changed");
        const release = this.m["beginLifecycle"]();
        if (!release) return wakeDidNotStart(name, "the Manager is not ready");
        try {
          return await this.wakeSerialized(name, void 0, attempt);
        } finally {
          release();
        }
      }), until);
      waiting.push({ steps, finish: (result) => this.recoveryResults.set(uid, result) });
    }
    void recoverSeats(waiting, signal, until);
  }
  serializeSeat(name, fn) {
    const prev = this.seatLocks.get(name) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(() => void 0, () => void 0);
    this.seatLocks.set(name, tail);
    void tail.finally(() => {
      if (this.seatLocks.get(name) === tail) this.seatLocks.delete(name);
    });
    return run;
  }
  hasAny() {
    return this.asleep.size > 0;
  }
  hasAsleep(name) {
    return this.asleep.has(name);
  }
  asleepEntry(name) {
    return this.asleep.get(name);
  }
  /** Why a seat takes no new turn now: it is asleep, or its stop for a sleep has begun. */
  turnRefusal(seat) {
    const asleep = this.asleep.get(seat.name)?.record;
    if (asleep?.agent.identity.lifecycleUid === seat.uid)
      return freshRelaySleepRefusal({ status: "asleep", sleep: { at: asleep.sleep.at } }, seat.name).message;
    const live = this.m["agents"].get(seat.name);
    if (live?.lifecycleUid !== seat.uid || !this.fallingAsleep.has(live)) return void 0;
    return `${presenceText(seat.name)} is being put to sleep. Ask the Manager that holds it to wake it.`;
  }
  lastStoppedAt(seat) {
    const live = this.m["agents"].get(seat.name);
    if (live?.lifecycleUid === seat.uid && live.lastStoppedAt !== void 0) return live.lastStoppedAt;
    const asleep = this.asleep.get(seat.name)?.record;
    if (asleep?.agent.identity.lifecycleUid === seat.uid) return asleep.stopped?.at ?? asleep.lastStoppedAt;
    try {
      const record = readSeatRecord(this.config.workspaceRoot, this.config.space, seat.name);
      if (record && record.instanceId === this.state.managerInstanceId && record.agent.identity.lifecycleUid === seat.uid) {
        const stoppedAt = (record.version === "cotal-seat-record/v2" ? record.stopped?.at : void 0) ?? record.lastStoppedAt;
        if (record.state === "live" && stoppedOnEarlierBoot({ boot: record.launchBoot, host: record.launchHost })) return this.bootObservedAt;
        return stoppedAt;
      }
    } catch {
    }
    return void 0;
  }
  findAsleepByActor(t) {
    for (const entry of this.asleep.values()) {
      if (seatOwnerOf(entry.record) === t.owner && seatActorOf(entry.record) === t.actor) return entry;
    }
    return void 0;
  }
  findAsleepByTarget(t) {
    for (const entry of this.asleep.values()) {
      if (seatOwnerOf(entry.record) === t.owner && seatActorOf(entry.record) === t.actor && entry.record.agent.identity.lifecycleUid === t.lifecycleUid) {
        return entry;
      }
    }
    return void 0;
  }
  /** Synthesize a stub `ManagedAgent` view for a sleeping seat so targeted dispatch (`despawn`, `attach`, `input`, `interrupt`, `turn`) can authorize and route cleanly. */
  asleepTargetAgent(entry) {
    const rec = entry.record.agent;
    return {
      name: entry.name,
      ...rec.displayName !== void 0 ? { displayName: rec.displayName } : {},
      role: rec.role,
      agent: rec.launch.connector,
      id: seatIdOf(entry.record),
      lifecycleUid: rec.identity.lifecycleUid,
      userOwner: rec.identity.mode === "user" ? rec.identity.owner : void 0,
      spawner: rec.spawner,
      spawnerLifecycleUid: rec.spawnerLifecycleUid,
      authorityParent: rec.authorityParent,
      startedAt: Date.parse(rec.startedAt) || entry.record.sleep.at,
      handle: { kind: rec.launch.runtime, name: entry.name, status: () => "exited", stop: () => {
      }, interrupt: () => {
      }, attach: () => {
        throw new Error(`${entry.name} is asleep`);
      } },
      launch: { runtime: rec.launch.runtime, source: rec.launch.source, cwd: rec.launch.cwd, allowSubscribe: rec.launch.allowSubscribe, allowPublish: rec.launch.allowPublish, events: rec.launch.events }
    };
  }
  /** The principals this Manager holds asleep, as presence names them. A seat whose wake did not end is not one. */
  heldPrincipals() {
    return [...this.asleep.values()].filter((e) => e.record.state === "asleep").map((e) => principalKey(seatOwnerOf(e.record), seatActorOf(e.record)).key);
  }
  /** Build `ps` / `inspect` rows for sleeping seats matching `ownerFilter`. */
  listRows(ownerFilter) {
    const records = this.m["ep"]?.getRoster() ?? [];
    const observedAt = Date.now();
    const view = typeof this.m["ep"]?.presenceView === "function" ? this.m["ep"].presenceView() : { state: "current" };
    return [...this.asleep.values()].filter((e) => !this.m["agents"].has(e.name)).filter((e) => ownerFilter === void 0 || (e.record.agent.identity.mode === "user" ? e.record.agent.identity.owner : void 0) === ownerFilter).map((e) => buildAsleepPsRow(this.config, this.state.managerInstanceId, records, view.state, observedAt, e.name, e.record));
  }
  /** Recover `state: "asleep"` `SeatRecordV2` entries on boot and restore their presence keepers. */
  async recoverBootSleepers() {
    const keptBefore = [...this.asleep.values()];
    this.keepersCanStart = true;
    for (const entry of keptBefore) await this.serializeSeat(entry.name, async () => {
      if (this.asleep.get(entry.name) === entry && entry.record.state === "asleep" && !entry.keeper) await this.startStoppedKeeper(entry);
    });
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
      if (record && this.m["retirement"].pending.has(record.agent.identity.lifecycleUid)) continue;
      if (record?.state === "live" && this.state.userMode && !this.m["resumeRequired"] && record.agent.identity.mode === "user") {
        try {
          const released = readReleasedSeatReference(this.config.workspaceRoot, this.config.space, name);
          if (released?.lifecycleUid !== record.agent.identity.lifecycleUid) await this.recoverStoppedLaunch(record);
        } catch (error) {
          console.error(`! ${name}: released seat record could not be read: ${rejectionText(error)}`);
        }
        continue;
      }
      if (!record || record.version !== "cotal-seat-record/v2" || record.state !== "asleep" && record.state !== "waking" || !record.sleep) continue;
      if (record.instanceId !== this.state.managerInstanceId) continue;
      if (record.agent.identity.mode === "static") {
        const slot = await this.m["staticLifecycle"].readStaticReconcileSlot(name);
        if (slot?.phase !== "active" || slot.actor !== record.agent.identity.id || slot.lifecycleUid !== record.agent.identity.lifecycleUid) continue;
      }
      const entry = { name, record, recovered: true };
      this.asleep.set(name, entry);
      await this.serializeSeat(name, async () => {
        if (entry.record.state === "waking" && !this.restoreInterruptedWake(entry)) return;
        await this.restoreBootKeeper(entry);
      });
    }
  }
  recordHostRestartDrop(record, reason) {
    const { name, identity } = record.agent;
    const { workspaceRoot, space } = this.config;
    if (identity.mode !== "user") return;
    try {
      rememberHostRestartDrop(workspaceRoot, space, record.instanceId, { name, owner: identity.owner, lifecycleUid: identity.lifecycleUid, reason });
    } catch (error) {
      const code = error instanceof Error ? error.code : void 0;
      console.error(`! ${name}: host-restart-drops: its wake refusal could not be written (${reason}, ${code ?? "write-failed"}): ${rejectionText(error)}`);
    }
  }
  confirmedRestartDrop(name) {
    const { managerInstanceId, userMode } = this.state;
    if (!managerInstanceId || !userMode || this.m["agents"].has(name) || this.asleep.has(name)) return;
    const { workspaceRoot, space } = this.config;
    try {
      if (!readSeatRecord(workspaceRoot, space, name)) return readHostRestartDrop(workspaceRoot, space, managerInstanceId, name);
    } catch {
      return void 0;
    }
  }
  restoreInterruptedWake(entry) {
    if (interruptedWakeState(entry.record) !== "ended") {
      console.error(`! ${entry.name}: its sleep or wake was interrupted and its process is not proved gone; keeping custody without a presence keeper`);
      return false;
    }
    this.settleFailedPlacement(entry);
    return true;
  }
  markAsleep(entry, previous = entry.record) {
    const { wakeProcess: _process, wakeBoot: _boot, wakeHost: _host, ...retained } = previous;
    const record = { ...retained, state: "asleep" };
    writeAsleepSeatRecord(this.config.workspaceRoot, record);
    entry.record = record;
  }
  async restoreBootKeeper(entry) {
    const sleep = entry.record.sleep;
    const prior = sleep.keepers ?? [];
    const deps = this.keeperDeps(entry);
    if (prior.length > 0) {
      const fenced = await fencePresenceKeepers(deps, prior);
      const previous = entry.record;
      entry.record = { ...previous, sleep: { ...sleep, keepers: fenced.ok ? [] : fenced.remaining } };
      writeAsleepSeatRecord(this.config.workspaceRoot, entry.record, this.claimWake ? previous : void 0);
      if (!fenced.ok) {
        console.error(`! ${entry.name}: prior presence-keeper could not be verified evicted at boot: ${fenced.error}`);
        return;
      }
    }
    try {
      const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId, entry.record), []);
      await keeper.prepare();
      entry.keeper = keeper;
      await keeper.startHeartbeat();
    } catch (error) {
      console.error(`! ${entry.name}: could not start presence-keeper at boot: ${rejectionText(error)}`);
    }
  }
  /** Close keeper connections on Manager `stop()`, or despawn sleeping seats when `withAgents: true`. */
  async stopKeepersForShutdown(withAgents) {
    const entries = [...this.asleep.values()];
    for (const entry of entries) entry.stopTrackingGroup?.();
    if (!withAgents) {
      await Promise.allSettled(entries.map((entry) => entry.keeper?.closeConnection()));
      return;
    }
    const results = await Promise.allSettled(entries.map(async (entry) => {
      const reply = await this.despawnAsleepAuthorized(entry);
      if (!reply.ok) throw new Error(reply.error);
    }));
    const failures = results.flatMap((result) => result.status === "rejected" ? [rejectionText(result.reason)] : []);
    if (failures.length > 0) throw new Error(failures.join("; "));
  }
  async renewStaticCredentials(nextPassSec) {
    for (const entry of this.asleep.values()) {
      await this.serializeSeat(entry.name, async () => {
        if (this.asleep.get(entry.name) !== entry || entry.record.state !== "asleep" || this.m["retirement"].hasHold(entry.name)) return;
        try {
          entry.record = await renewSleepingStaticCredIfNeeded(this.m, this.config, this.state, entry.name, entry.record, nextPassSec, !!this.claimWake);
        } catch (error) {
          console.error(`! managed cred renewal ${entry.name}: ${rejectionText(error)}`);
        }
      });
    }
  }
  /** Put one running managed seat to sleep. */
  async sleep(rawName, callerOpts, opts) {
    const name = rawName.trim();
    if (!name) return { ok: false, code: "BAD_REQUEST", error: "name required" };
    const now = opts?.now === true, check = opts?.check === true;
    if (now && check) return { ok: false, code: "BAD_REQUEST", error: "a check asks about plain sleep, so it can't be combined with now", outcome: "not-executed" };
    if (this.config.execution === "none") return { ok: false, code: "UNSUPPORTED", error: this.m["executionRefusal"]() };
    const release = this.m["beginLifecycle"]();
    if (!release) return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: this.m["maintenanceError"]() };
    try {
      return await this.serializeSeat(name, async () => {
        if (callerOpts?.confirmTarget) await callerOpts.confirmTarget();
        callerOpts?.recheckTarget?.();
        return this.sleepSerialized(name, callerOpts, now, check);
      });
    } finally {
      release();
    }
  }
  /** Wake one sleeping managed seat. */
  async wake(rawName, callerOpts) {
    const name = rawName.trim();
    if (!name) return { ok: false, code: "BAD_REQUEST", error: "name required" };
    if (this.config.execution === "none") return { ok: false, code: "UNSUPPORTED", error: this.m["executionRefusal"]() };
    const release = this.m["beginLifecycle"]();
    if (!release) return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: this.m["maintenanceError"]() };
    try {
      return await this.serializeSeat(name, async () => {
        if (callerOpts?.confirmTarget) await callerOpts.confirmTarget();
        callerOpts?.recheckTarget?.();
        return this.wakeSerialized(name, callerOpts);
      });
    } finally {
      release();
    }
  }
  authorizeSeatTarget(target, callerOpts) {
    return authorizeSleepTarget(this.m, this.config, this.state, target, callerOpts);
  }
  async sleepSerialized(name, callerOpts, now, check) {
    const sleeping = this.asleep.get(name);
    if (sleeping) {
      const denied2 = await this.authorizeSeatTarget({
        name,
        spawner: sleeping.record.agent.spawner,
        userOwner: sleeping.record.agent.identity.mode === "user" ? sleeping.record.agent.identity.owner : void 0
      }, callerOpts);
      if (denied2) return { ok: false, code: "PERMISSION_DENIED", error: denied2, outcome: "not-executed" };
      if (sleeping.record.state === "waking") return { ok: false, code: "OPERATION_UNKNOWN", error: heldProcessText(sleeping.record) };
      if (check) return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is asleep already`, outcome: "not-executed" };
      const { lifecycleUid } = sleeping.record.agent.identity;
      if (!stopWaitingRecovery(this.config.workspaceRoot, sleeping.record, this.recoveryResults.get(lifecycleUid)))
        return { ok: false, code: "unavailable", error: `could not confirm cancellation of restart recovery for ${name}` };
      const { at, sessionId, wakeBy: wakeBy2 } = sleeping.record.sleep;
      return { ok: true, data: { name, lifecycleUid, sessionId, asleepAt: at, ...wakeBy2 !== void 0 ? { wakeBy: wakeBy2 } : {} } };
    }
    const a = this.m["agents"].get(name);
    if (!a) return { ok: false, code: "TARGET_NOT_FOUND", error: `no agent ${name} on this Manager`, outcome: "not-executed" };
    const denied = await this.authorizeSeatTarget(a, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
    if (this.m["agents"].get(name) !== a || a.terminalizing || a.restart?.recovering || a.handle.status() !== "running") {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is not running, so there is nothing to put to sleep`, outcome: "not-executed" };
    }
    const refusal = await this.checkSleepEligibility(a, false, now, check);
    if (refusal) return refusal;
    let wakeBy;
    if (this.state.userMode) {
      const checked = await checkUserSleepExpiry(this.m, this.config, a);
      if (!checked.ok) return checked.reply;
      wakeBy = checked.wakeBy;
    }
    if (this.m["agents"].get(name) !== a || a.terminalizing || a.handle.status() !== "running") {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is not running, so there is nothing to put to sleep`, outcome: "not-executed" };
    }
    if (now && this.m["turnRelay"].turnForSeat(this.turnCoordinate(a))) return this.stopAndKeep(a, wakeBy);
    if (!a.control) {
      if (now) return this.stopAndKeep(a, wakeBy);
      return { ok: false, code: "UNSUPPORTED", error: `${name} has no authenticated control socket for cooperative sleep`, outcome: "not-executed" };
    }
    try {
      const q = check ? await callControlSleepCheck(a.control) : await callControlQuiesce(a.control);
      if (!q.ok) {
        if (now) return this.stopAndKeep(a, wakeBy);
        return { ok: false, code: "LIFECYCLE_BLOCKED", error: quiesceRefusedText(name, q.reason), outcome: "not-executed" };
      }
      if (this.m["agents"].get(name) !== a || a.terminalizing || a.handle.status() !== "running") {
        if (!check) await callControlUnquiesce(a.control);
        return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is not running, so there is nothing to put to sleep`, outcome: "not-executed" };
      }
      if ("background" in q) return await this.answerSleepCheck(a, q, callerOpts);
      return now && !beginsAnew(a, q) ? this.stopAndKeep(a, wakeBy) : this.commitQuiescedSleep(a, q, wakeBy);
    } catch (error) {
      if (now) return this.stopAndKeep(a, wakeBy);
      const reply = { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not quiesce ${name}: ${rejectionText(error)}`, outcome: "not-executed" };
      return check ? reply : this.refusedSleep(a, reply);
    }
  }
  /** Nothing stands against the sleep of this agent now. Name what the caller may want to know before it asks for one. */
  async answerSleepCheck(a, { background, conversation }, callerOpts) {
    const kept = conversation && await this.keepableConversation(a, conversation, false);
    if (kept && "refusal" in kept) return kept.refusal;
    const running = this.runningChildren(a), children = [];
    for (const child of running) {
      const may = callerOpts?.mayTarget ? await callerOpts.mayTarget(child) : !await this.authorizeSeatTarget(child, callerOpts);
      if (may) children.push(child.name);
    }
    const terminals = this.m["servePlane"].sessionPlane?.terminalsOf(a.name, a.lifecycleUid);
    return { ok: true, data: { name: a.name, lifecycleUid: a.lifecycleUid, check: {
      background,
      ...terminals === void 0 ? {} : { terminals },
      ...children.length > 0 ? { children } : {},
      ...children.length < running.length ? { moreChildren: true } : {}
    } } };
  }
  runningChildren(a) {
    const parentPrincipal = this.m["managedPrincipal"](a);
    return [...this.m["agents"].values()].filter((c) => c.spawner === parentPrincipal);
  }
  /** The reply to a sleep that did not happen, once the agent takes work again. An agent that does not confirm that may
   *  stay paused, so then the reply says so. */
  async refusedSleep(a, reply) {
    for (let left = 3; a.control && a.handle.status() === "running"; await new Promise((resolve) => setTimeout(resolve, 500))) {
      if (await callControlUnquiesce(a.control)) break;
      if (--left === 0)
        return { ...reply, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `${reply.error}; ${a.name} is still running but did not confirm that it takes work again, so stop it and start it again if it stays silent` };
    }
    return reply;
  }
  async checkSleepEligibility(a, exited = false, now = false, check = false) {
    const { name } = a;
    const identityRefusal = this.sleepIdentityRefusal(a);
    if (identityRefusal) return { ok: false, code: "UNSUPPORTED", error: identityRefusal, outcome: "not-executed" };
    let connector;
    try {
      connector = registry.has("connector", a.agent) ? registry.resolve("connector", a.agent) : await this.m["resolveConnector"](a.agent);
    } catch (error) {
      return { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: rejectionText(error), outcome: "not-executed" };
    }
    if (!connector.supportsSleep && connector.name === "claude" && process.platform === "win32") {
      return { ok: false, code: "UNSUPPORTED", error: `${name} cannot sleep on Windows; use cotal stop ${name} to end the agent`, outcome: "not-executed" };
    }
    const provedSession = a.restart?.armed && a.restart.sessionStatePath || a.adoptedSessionStatePath;
    if (!connector.supportsSleep || !connector.supportsSessionReopen || !provedSession) {
      return {
        ok: false,
        code: "UNSUPPORTED",
        error: `${connector.name} cannot continue the same conversation after a restart, so ${name} cannot sleep; stop it instead if it should end`,
        outcome: "not-executed"
      };
    }
    const runtime = this.m["runtimeFor"](a.launch.runtime);
    const sleepPolicy = runtime.sleepPolicy;
    if (sleepPolicy !== "stop" || !a.handle.waitForExit) {
      return { ok: false, code: "UNSUPPORTED", error: `runtime ${runtime.kind} does not support sleep in this release, so ${name} cannot sleep; stop it instead if it should end`, outcome: "not-executed" };
    }
    const lost = exited ? void 0 : await launchOptionsLost(this.config, this.state.managerInstanceId, a);
    if (lost) return { ok: false, code: lost.gone ? "UNSUPPORTED" : "DEPENDENCY_UNAVAILABLE", error: `${name} cannot sleep: ${lost.message}`, outcome: "not-executed" };
    const liveChildren = this.runningChildren(a).map((c) => c.name);
    if (!exited && !now && !check && liveChildren.length > 0) {
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} has running agents it started (${liveChildren.join(", ")}); put them to sleep or stop them first`,
        outcome: "not-executed"
      };
    }
    const heldTurn = exited || now ? void 0 : this.heldTurnRefusal(a);
    if (heldTurn) return heldTurn;
    if (this.m["agentGoals"].has(name)) {
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${name} is still starting; it can sleep once it is ready`, outcome: "not-executed" };
    }
    return void 0;
  }
  sleepIdentityRefusal(a) {
    if (!this.state.auth && !this.config.remoteAuthority)
      return `${a.name} cannot sleep on an open mesh: its direct messages would be lost after ten minutes asleep; stop it instead, or run the mesh with authentication`;
    if (a.once) return `${a.name} is a once seat and cannot sleep; let its task finish or stop it instead`;
    if (a.handedOff || a.delegated) return `${a.name} runs under delegated execution and cannot sleep`;
    return void 0;
  }
  heldTurnRefusal(a) {
    const goalId = this.m["turnRelay"].turnForSeat(this.turnCoordinate(a));
    return goalId === void 0 ? void 0 : { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} holds workflow turn ${goalId}; it can sleep after it yields the turn`, outcome: "not-executed" };
  }
  turnCoordinate(a) {
    const principal = a.userOwner ? parsePrincipalKey(a.id) : { owner: DEV_OWNER, actor: a.id };
    return { owner: principal.owner, actor: principal.actor, uid: a.lifecycleUid };
  }
  async stopAndKeep(a, wakeBy) {
    if (this.m["agents"].get(a.name) !== a || a.terminalizing || this.ownsSleepExit(a) || a.handle.status() !== "running")
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} is no longer running` };
    this.stopping.add(a);
    this.fallingAsleep.add(a);
    let sessionId;
    try {
      const record = await this.prepareStoppedRecord(a, { at: Date.now(), reason: "requested" }, void 0, void 0, wakeBy);
      sessionId = record.sleep.sessionId;
      if (this.m["agents"].get(a.name) !== a || a.terminalizing || a.handle.status() !== "running")
        throw new Error("the process ended before the requested stop");
      if (record.sleep.wakeBy !== void 0 && Date.now() >= record.sleep.wakeBy) {
        return this.refusedSleep(a, { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} cannot sleep: its credential expires too soon; try again or remove the agent`, outcome: "not-executed" });
      }
      const ending = seatEndingOf(a.handle);
      const note = ending ? EndingNote.requested(ending, "sleep") : EndingNote.unrecordedRequest();
      const failure = this.m["stopHandle"](a, false, "process-exit");
      const scoped = record.priorProcesses?.workReference ? record.priorProcesses : void 0;
      const scope = scoped ? await this.closeStoppedScope(record, scoped, note) : void 0;
      const scopeRefusal = scope === UNRECORDED_SCOPE_END ? void 0 : scope;
      if (failure !== void 0 && failure !== UNSAVED_STOP && (!scoped || scopeRefusal)) throw new Error(failure);
      await this.m["awaitHandleExit"](a.handle);
      const stopped = observedStop(a.handle, "requested");
      record.stopped = stopped;
      record.sleep.at = stopped.at;
      await this.commitStoppedRecord(record, a);
      if (scopeRefusal) return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `${a.name} was kept after Stop: ${scopeRefusal}` };
      return { ok: true, data: { name: a.name, lifecycleUid: a.lifecycleUid, sessionId: record.sleep.sessionId, asleepAt: stopped.at, ...record.sleep.wakeBy !== void 0 ? { wakeBy: record.sleep.wakeBy } : {} } };
    } catch (error) {
      const detail = privateSessionError(error, sessionId ?? a.launch.sessionId);
      if (a.terminalizing && a.stopCause === "process-exit") {
        this.holdUnprovedExit(a, error);
        return { ok: false, code: "OPERATION_UNKNOWN", outcome: "unknown", error: `could not keep ${a.name} after its stop: ${detail}` };
      }
      return this.refusedSleep(a, { ok: false, code: "LIFECYCLE_BLOCKED", error: `could not stop and keep ${a.name}: ${detail}` });
    } finally {
      this.stopping.delete(a);
      this.fallingAsleep.delete(a);
      if (!a.terminalizing && this.m["agents"].get(a.name) === a && a.handle.status() === "exited") this.m["watchExit"](a);
    }
  }
  async commitQuiescedSleep(a, quiesced, wakeBy) {
    const asleepAt = Date.now();
    const kept = await this.keepableConversation(a, quiesced, true);
    if ("refusal" in kept) return this.refusedSleep(a, kept.refusal);
    const { resumeAgent, sessionFile, sessionDigest } = kept;
    const running = launchEvidence(a.handle);
    const currentRecord = {
      version: "cotal-seat-record/v2",
      state: "waking",
      wakeProcess: { ...running.launchProcess, boot: running.launchBoot, host: running.launchHost, workReference: running.launchWorkReference },
      instanceId: this.state.managerInstanceId,
      ...a.restart?.policy ? { supervise: a.restart.policy } : {},
      crashes: a.restart?.crashes ?? [],
      lastStoppedAt: a.lastStoppedAt,
      sleep: {
        at: asleepAt,
        sessionId: quiesced.sessionId,
        reopen: true,
        ...sessionDigest ? { sessionDigest } : {},
        ...sessionFile === void 0 ? {} : { sessionFile },
        ...beginsAnew(a, quiesced) ? { unused: true } : {},
        ...wakeBy !== void 0 ? { wakeBy } : {},
        keepers: []
      },
      agent: resumeAgent
    };
    const entry = { name: a.name, record: currentRecord };
    const deps = this.keeperDeps(entry);
    const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId, currentRecord), []);
    entry.keeper = keeper;
    try {
      writeAsleepSeatRecord(this.config.workspaceRoot, currentRecord);
      await keeper.prepare();
    } catch (error) {
      await this.rollbackSleep(a, keeper);
      return this.refusedSleep(a, { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not prepare presence-keeper for ${a.name}: ${rejectionText(error)}`, outcome: "not-executed" });
    }
    if (this.m["agents"].get(a.name) !== a || a.terminalizing) {
      await keeper.closeAndFence();
      return { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} began stopping before sleep could complete` };
    }
    const heldTurn = this.heldTurnRefusal(a);
    if (heldTurn) {
      await this.rollbackSleep(a, keeper);
      return this.refusedSleep(a, heldTurn);
    }
    const ending = seatEndingOf(a.handle);
    const note = EndingNote.requested(ending, "sleep");
    if (ending && !note.confirmed) {
      await this.rollbackSleep(a, keeper);
      return this.refusedSleep(a, { ok: false, code: "DEPENDENCY_UNAVAILABLE", outcome: "not-executed", error: `could not save ${a.name}'s stop before sleep` });
    }
    bindSeatEnding(ending, this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
    const prevTerminalizing = a.terminalizing;
    const prevSuppressCleanup = a.suppressCleanup;
    const prevArmed = a.restart?.armed;
    a.terminalizing = true;
    a.suppressCleanup = true;
    this.stopping.add(a);
    this.fallingAsleep.add(a);
    if (a.restart) a.restart.armed = false;
    const stopTimeoutMs = this.config.sleepStopTimeoutMs ?? this.config.preserveStopTimeoutMs;
    try {
      stopSeatRun(a.handle, note, true);
      if (!a.handle.waitForExit) throw new Error(`runtime "${a.handle.kind}" does not implement waitForExit`);
      await withTimeout(a.handle.waitForExit(), stopTimeoutMs, `${a.name} did not exit within ${stopTimeoutMs}ms`);
      if (a.handle.status() !== "exited") throw new Error(`${a.name} has not reported exit`);
    } catch (error) {
      this.unconfirmedSleepStops.set(a, a.handle);
      try {
        await this.rollbackSleep(a, keeper, true);
      } catch (rollbackError) {
        console.error(`! ${a.name}: could not finish sleep rollback: ${rejectionText(rollbackError)}`);
      } finally {
        a.terminalizing = prevTerminalizing;
        a.suppressCleanup = prevSuppressCleanup;
        if (a.restart && prevArmed !== void 0) a.restart.armed = prevArmed;
      }
      return {
        ok: false,
        code: "OPERATION_UNKNOWN",
        outcome: "unknown",
        error: `${a.name}'s stop did not confirm within ${stopTimeoutMs}ms, so sleep did not complete; custody was kept (${rejectionText(error)})`
      };
    } finally {
      this.stopping.delete(a);
      this.fallingAsleep.delete(a);
      if (this.needsStopProof(a) && !a.terminalizing && a.handle.status() === "exited") this.m["watchExit"](a);
    }
    this.m["agents"].delete(a.name);
    this.asleep.set(a.name, entry);
    try {
      this.markAsleep(entry);
    } catch (error) {
      console.error(`! ${a.name}: could not record it as asleep: ${rejectionText(error)}`);
    }
    this.m["servePlane"].sessionPlane?.endForTarget(a.name, a.lifecycleUid, "process-exit");
    await keeper.startHeartbeat().catch((err) => console.error(`! ${a.name}: presence-keeper initial heartbeat failed: ${rejectionText(err)}`));
    return {
      ok: true,
      data: { name: a.name, lifecycleUid: a.lifecycleUid, sessionId: quiesced.sessionId, asleepAt, ...wakeBy !== void 0 ? { wakeBy } : {} }
    };
  }
  /** What plain sleep records of the agent and its conversation, or why it can't. It reads, and changes nothing. */
  async keepableConversation(a, quiesced, keeping) {
    if (a.agent === "claude" && !quiesced.sessionFile && !beginsAnew(a, quiesced)) {
      return { refusal: { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} has no saved Claude conversation to reopen; try sleep after its first turn`, outcome: "not-executed" } };
    }
    try {
      if (this.m["readManagedSession"](a) !== quiesced.sessionId) throw new Error("quiesce returned a different session");
      const baseEntry = this.m["resumeEntryOf"](a);
      let sessionFile;
      let sessionDigest;
      const referenceError = this.m["inventoryReferenceError"](baseEntry, true, keeping);
      if (referenceError) throw new Error(referenceError);
      if (baseEntry.identity.mode === "user") {
        const { access, role } = await withTimeout(this.m["validateRetainedAuthority"](baseEntry, "stop"), 8e3, "the authority did not answer");
        Object.assign(baseEntry.launch, access);
        if ((role || void 0) !== baseEntry.role) baseEntry.role = void 0;
      }
      if (!quiesced.sessionFile && a.agent === "pi") throw new Error("Pi did not report its conversation file");
      if (quiesced.sessionFile) {
        const path = canonicalSleepSessionFile(quiesced.sessionFile);
        if (a.agent === "claude") {
          const reason = claudeSleepFolderRefusal(path);
          if (reason) return { refusal: { ok: false, code: "LIFECYCLE_BLOCKED", error: `${a.name} cannot sleep: ${reason}`, outcome: "not-executed" } };
        }
        const file = path === void 0 ? void 0 : inspectSleepSessionFile(path, true);
        if (!file || file.state === "unknown") throw new Error("its conversation file could not be verified");
        if (file.state === "present") sessionDigest = file.digest;
        if (file.state === "present" || a.agent !== "codex") sessionFile = path;
      }
      return { resumeAgent: { ...baseEntry, launch: { ...baseEntry.launch, sessionId: quiesced.sessionId } }, sessionFile, sessionDigest };
    } catch (error) {
      return { refusal: { ok: false, code: "DEPENDENCY_UNAVAILABLE", error: `could not record ${a.name}'s conversation: ${privateSessionError(error, quiesced.sessionId)}`, outcome: "not-executed" } };
    }
  }
  async rollbackSleep(a, keeper, keepLiveRecord = false) {
    try {
      await keeper.closeAndFence();
      if (this.m["agents"].get(a.name) === a) this.restoreLiveRecordAfterAbortedSleep(a, keepLiveRecord);
    } finally {
      if (a.control) await callControlUnquiesce(a.control);
    }
  }
  restoreLiveRecordAfterAbortedSleep(a, forceLiveRecord = false) {
    const staticAuth = Boolean(this.state.auth) && !this.state.userMode;
    const runtime = this.m["runtimeFor"](a.handle.kind);
    const normallyRecorded = a.keepAfterHostRestart || staticAuth && Boolean(a.restart?.policy || a.handle.reference !== void 0 && typeof runtime.adopt === "function");
    if (forceLiveRecord || normallyRecorded) {
      clearAsleepSeatRecordToLive(this.config.workspaceRoot, {
        version: "cotal-seat-record/v1",
        instanceId: this.state.managerInstanceId,
        ...a.restart?.policy ? { supervise: a.restart.policy } : {},
        crashes: a.restart?.crashes ?? [],
        lastStoppedAt: a.lastStoppedAt,
        ...a.keepAfterHostRestart || a.handle.workReference ? launchEvidence(a.handle) : {},
        agent: this.m["resumeEntryOf"](a)
      });
      bindSeatEnding(seatEndingOf(a.handle), this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
    } else {
      removeAsleepSeatRecord(this.config.workspaceRoot, this.config.space, a.name, this.state.managerInstanceId, a.lifecycleUid);
    }
  }
  async wakeSerialized(name, callerOpts, automatic) {
    const live = this.m["agents"].get(name);
    const entry = this.asleep.get(name);
    if (live && !entry) {
      const denied2 = await this.authorizeSeatTarget(live, callerOpts);
      if (denied2) return { ok: false, code: "PERMISSION_DENIED", error: denied2, outcome: "not-executed" };
      if (this.m["agents"].get(name) === live && live.launch.sessionId && live.handle.status() === "running" && !live.terminalizing) {
        return { ok: true, data: { name, lifecycleUid: live.lifecycleUid, sessionId: live.launch.sessionId, asleepForMs: 0, conversation: "same" } };
      }
    }
    if (!entry) {
      const drop = callerOpts === void 0 ? this.confirmedRestartDrop(name) : void 0;
      if (drop) return { ok: false, code: "LIFECYCLE_BLOCKED", error: hostRestartDropText(drop), outcome: "not-executed" };
      return { ok: false, code: "TARGET_NOT_FOUND", error: `no sleeping agent ${name} on this Manager`, outcome: "not-executed" };
    }
    const userOwner = entry.record.agent.identity.mode === "user" ? entry.record.agent.identity.owner : void 0;
    const denied = await this.authorizeSeatTarget({ name, spawner: entry.record.agent.spawner, userOwner }, callerOpts);
    if (denied) return { ok: false, code: "PERMISSION_DENIED", error: denied, outcome: "not-executed" };
    let claim;
    try {
      claim = this.claimWake?.(this.config.workspaceRoot, entry.record, automatic);
    } catch {
      return wakeDidNotStart(name, "the exclusive wake claim could not be acquired");
    }
    if (automatic && !claim) return wakeDidNotStart(name, "restart recovery is unavailable");
    try {
      if (!entry.record.stopped && !await this.settleInterruptedWake(entry, live))
        return { ok: false, code: "OPERATION_UNKNOWN", error: heldProcessText(entry.record) };
      const reply = await this.wakeUnderClaim(entry, callerOpts, claim);
      if (claim?.pending && (reply.ok || reply.code !== "OPERATION_UNKNOWN" && !this.m["agents"].has(name))) {
        try {
          claim.finish(reply.ok);
        } catch {
          return { ok: false, code: "OPERATION_UNKNOWN", error: `could not confirm the saved wake outcome for ${name}` };
        }
      }
      return reply;
    } finally {
      claim?.release();
    }
  }
  async wakeUnderClaim(entry, callerOpts, claim) {
    const { name } = entry;
    const sleepInfo = entry.record.sleep;
    const now = Date.now();
    if (sleepInfo.wakeBy !== void 0 && now >= sleepInfo.wakeBy) {
      const wakeByIso = new Date(sleepInfo.wakeBy).toISOString();
      return {
        ok: false,
        code: "LIFECYCLE_BLOCKED",
        error: `${name} is past its wake deadline at ${wakeByIso} and cannot be started again. Start a new agent to go on. The waiting messages stay with ${name}`,
        outcome: "not-executed"
      };
    }
    const owner = seatOwnerOf(entry.record);
    const occupancy = this.parts.namesCapacity.occupancy();
    if (this.parts.namesCapacity.exceedsCapacity(occupancy)) {
      claim?.automatic?.refused("no-room");
      return { ok: false, code: "CONFLICT", error: `${this.parts.namesCapacity.capacityRefusal(occupancy)}; ${name} stays asleep and its messages stay kept`, outcome: "not-executed" };
    }
    const overCap = this.parts.namesCapacity.seatCapRefusal(owner);
    if (overCap) {
      claim?.automatic?.refused("no-room");
      return { ok: false, code: "CONFLICT", error: `${overCap.message}; ${name} stays asleep and its messages stay kept`, details: overCap.details, outcome: "not-executed" };
    }
    this.parts.namesCapacity.reserve(name, owner);
    const seen = { joined: false };
    try {
      const reply = await this.wakeReserved(entry, now, callerOpts?.epCaller, seen, claim);
      return reply.ok || !seen.joined ? reply : { ...reply, error: `${reply.error}; it had joined the mesh, so it may have read waiting messages and acted on them` };
    } finally {
      this.parts.namesCapacity.release(name);
    }
  }
  async wakeReserved(entry, now, caller, seen, claim) {
    const { name } = entry;
    const sleepInfo = entry.record.sleep;
    const retained = entry.record.agent;
    try {
      const source = await readWakeSource(this.config, this.state.managerInstanceId, retained);
      if ("refusal" in source) return wakeDidNotStart(name, source.refusal);
      previewSeatSkills(name, source.skillChoice, { workspaceRoot: this.config.workspaceRoot, lifecycleUid: retained.identity.lifecycleUid });
    } catch (error) {
      return wakeDidNotStart(name, error);
    }
    const preAuth = await preValidateWakeAuthority(this.m, this.config, this.state, name, entry.record, !!claim);
    if (!preAuth.ok) return preAuth.reply;
    entry.record = preAuth.record;
    if (entry.record.stopped) {
      const refusal = await this.proveStoppedExecutions(entry);
      if (refusal) {
        claim?.automatic?.refused("former-run-not-proved-ended");
        return stoppedWakeRefused(name, refusal);
      }
    }
    try {
      removeReleasedSeatReference(this.config.workspaceRoot, this.config.space, name, entry.record.agent.identity.lifecycleUid);
    } catch (error) {
      return wakeDidNotStart(name, `the record of its earlier process could not be removed (${rejectionText(error)})`);
    }
    const fenced = await this.fenceEntryKeepers(entry, false).catch((error) => ({ ok: false, cause: rejectionText(error) }));
    if (!fenced.ok) {
      return wakeDidNotStart(name, "cause" in fenced ? fenced.cause : `could not fence the presence keeper (${fenced.error})`);
    }
    const relaunched = await relaunchSleepingSeat(
      {
        m: this.m,
        caller,
        seen,
        config: this.config,
        state: this.state,
        parts: this.parts,
        claim,
        recordPlacement: (execution) => this.recordWakePlacement(entry, execution)
      },
      entry.record,
      entry.recovered === true,
      now
    );
    if (!relaunched.ok) {
      if (!this.m["agents"].has(name) && relaunched.code !== "OPERATION_UNKNOWN") {
        await this.restartKeeperAfterFailedWake(entry, relaunched.outcome !== "not-executed");
        if (entry.record.state !== "asleep") {
          return { ok: false, code: "OPERATION_UNKNOWN", error: `could not record ${name} as asleep after its failed wake; custody was kept` };
        }
      }
      return relaunched;
    }
    const managed = this.m["agents"].get(name);
    try {
      this.restoreLiveRecordAfterAbortedSleep(managed, true);
    } catch (error) {
      managed.terminalizing = true;
      managed.suppressCleanup = true;
      try {
        stopSeatRun(managed.handle, EndingNote.unasked(seatEndingOf(managed.handle), "unexplained", "failed-wake", Date.now()), false);
        await this.m["awaitHandleExit"](managed.handle);
        this.m["agents"].delete(name);
        await this.restartKeeperAfterFailedWake(entry, true);
        const cause = privateSessionError(error, relaunched.sessionId);
        if (entry.record.state !== "asleep") {
          return { ok: false, code: "OPERATION_UNKNOWN", error: `could not record ${name} as live, nor as asleep after its failed wake: ${cause}; custody was kept` };
        }
        return { ok: false, code: "OPERATION_FAILED", error: `could not record ${name} as live: ${cause}; its process has exited and it stays asleep` };
      } catch (stopError) {
        return { ok: false, code: "OPERATION_UNKNOWN", error: `could not record ${name} as live or confirm its exit: ${privateSessionError(stopError, relaunched.sessionId)}` };
      }
    }
    this.asleep.delete(name);
    entry.stopTrackingGroup?.();
    managed.suppressCleanup = false;
    this.m["watchExit"](managed);
    return {
      ok: true,
      data: {
        name,
        lifecycleUid: relaunched.lifecycleUid,
        sessionId: relaunched.sessionId,
        conversation: relaunched.conversation,
        asleepForMs: Math.max(0, now - sleepInfo.at)
      }
    };
  }
  recordWakePlacement(entry, execution) {
    const { record } = entry;
    const previous = record.stopped && execution ? record.wakeProcess : void 0;
    const wakeProcess = execution && {
      ...previous,
      ...execution,
      workReference: execution.workReference ?? previous?.workReference
    };
    const waking = {
      ...record,
      state: "waking",
      wakeProcess,
      wakeBoot: record.wakeBoot ?? bootIdentity(),
      wakeHost: record.wakeHost ?? processHost()
    };
    writeAsleepSeatRecord(this.config.workspaceRoot, waking);
    entry.record = waking;
    this.headlessStopHandles.delete(entry);
    entry.stopTrackingGroup?.();
  }
  /** Shut out every presence keeper of a sleeping seat before it wakes or is removed. When that or its record fails, the
   *  seat stays asleep: its record is unchanged and its keeper goes on, unless the Manager is ending. */
  async fenceEntryKeepers(entry, deleteKey) {
    const goOn = () => this.m["leaseStopping"] ? void 0 : entry.keeper?.resume().catch((error) => console.error(`! ${entry.name}: ${rejectionText(error)}`));
    const fenced = entry.keeper ? await entry.keeper.closeAndFence({ deleteKey }) : await fencePresenceKeepers(this.keeperDeps(entry), entry.record.sleep.keepers ?? []);
    if (!fenced.ok) {
      await goOn();
      return fenced;
    }
    const cleared = { ...entry.record, sleep: { ...entry.record.sleep, keepers: [] } };
    try {
      writeAsleepSeatRecord(this.config.workspaceRoot, cleared, this.claimWake && !deleteKey ? entry.record : void 0);
    } catch (error) {
      await goOn();
      throw new Error(`the presence-keeper fence completed but the seat record could not be updated (${rejectionText(error)})`, { cause: error });
    }
    entry.record = cleared;
    entry.keeper = void 0;
    return fenced;
  }
  async restartKeeperAfterFailedWake(entry, attempted) {
    try {
      if (entry.record.state === "waking" && (attempted || entry.record.wakeProcess?.workReference)) this.settleFailedPlacement(entry, true);
      else this.markAsleep(entry);
      const deps = this.keeperDeps(entry);
      const keeper = new PresenceKeeper(deps, buildKeeperTarget(this.state.managerInstanceId, entry.record), entry.record.sleep.keepers ?? []);
      await keeper.prepare();
      entry.keeper = keeper;
      await keeper.startHeartbeat();
    } catch (error) {
      console.error(`! ${entry.name}: could not restart presence-keeper after failed wake: ${rejectionText(error)}`);
    }
  }
  /** Called after the named stop has joined the seat's sleep or wake transition. */
  async despawnAsleepAuthorized(entry, graceful = true) {
    if (this.asleep.get(entry.name) !== entry) {
      return { ok: false, code: "TARGET_NOT_FOUND", error: `no sleeping agent ${entry.name} on this Manager` };
    }
    const live = this.m["agents"].get(entry.name);
    if (!entry.record.stopped && !await this.settleInterruptedWake(entry, live)) {
      return { ok: false, code: "OPERATION_UNKNOWN", error: heldProcessText(entry.record) };
    }
    const processRefusal = entry.record.stopped ? await this.proveStoppedExecutions(entry, "remove", graceful) : void 0;
    if (processRefusal) return { ok: false, code: "OPERATION_UNKNOWN", error: `${entry.name} remains held: ${processRefusal}` };
    const fenced = await this.fenceEntryKeepers(entry, true);
    if (!fenced.ok) {
      return {
        ok: false,
        code: "unavailable",
        error: `could not verify presence-keeper eviction for "${entry.name}" (${fenced.error}); "${entry.name}" remains held until a retry completes`
      };
    }
    this.asleep.delete(entry.name);
    entry.stopTrackingGroup?.();
    await retireFencedSleepingSeat(this.m, this.config, this.state, entry.name, entry.record);
    return { ok: true, data: { name: entry.name, stopped: true, graceful } };
  }
  async stopAsleepProcesses(entry, graceful) {
    const { priorProcesses, stopped } = entry.record;
    if (stopped?.reason === "requested" && priorProcesses?.unconfirmed && priorProcesses.group !== void 0) return void 0;
    const refusal = stoppedProcessRefusal(priorProcesses);
    const handle = this.headlessStopHandles.get(entry);
    if (!refusal) return void 0;
    if (!handle) return this.holdUnverifiedGroup(entry, refusal);
    const ending = seatEndingOf(handle);
    const note = requestStop(ending, "asleep-seat-stop");
    try {
      stopSeatRun(handle, note, graceful);
      await this.m["awaitHandleExit"](handle);
    } catch (error) {
      if (error instanceof UnverifiedHeadlessGroup && stopped && priorProcesses) {
        const remaining = stoppedProcessRefusal(priorProcesses);
        if (!remaining) return void 0;
        return this.holdUnverifiedGroup(entry, remaining);
      }
      return rejectionText(error);
    }
    if (ending && !note.confirmed) return "the agent ended, but its ending could not be saved and it may start again after a computer restart";
    return stoppedProcessRefusal(entry.record.priorProcesses);
  }
  holdUnverifiedGroup(entry, remaining) {
    const { stopped, priorProcesses } = entry.record;
    if (!stopped || priorProcesses?.group === void 0) return remaining;
    const record = { ...entry.record, stopped: { ...stopped, reason: "requested" }, priorProcesses: { ...priorProcesses, unconfirmed: true } };
    writeAsleepSeatRecord(this.config.workspaceRoot, record);
    entry.record = record;
    entry.stopTrackingGroup?.();
    return `it is stopped, but exit of its original process group could not be confirmed; ${remaining}`;
  }
  async closeStoppedScope(record, execution, ending) {
    const runtimeKind = record.agent.launch.runtime;
    try {
      await this.m["loadSeatRuntime"](runtimeKind);
      const refusal = await stoppedScopeRefusal(execution, this.m["runtimeFor"](runtimeKind), this.config.preserveStopTimeoutMs, ending);
      return refusal === UNRECORDED_SCOPE_END ? refusal : refusal && privateSessionError(refusal, record.sleep.sessionId);
    } catch {
      return `runtime ${runtimeKind} could not check what the earlier run started`;
    }
  }
  async proveStoppedExecutions(entry, operation = "wake", graceful = true) {
    const { record } = entry;
    const agent = this.m["agents"].get(entry.name);
    if (agent && (!agent.terminalizing || record.state !== "waking")) return "a replacement is still managed";
    const prior = record.priorProcesses ?? {};
    const replacements = [...record.replacementProcesses ?? []];
    if (record.state === "waking") replacements.push(interruptedExecution(record));
    if (operation === "wake") {
      const missingBoot = "a later boot of the same computer could not be verified";
      if (prior.boot !== void 0 && !isBootIdentity(prior.boot)) return `the former execution: ${missingBoot}`;
      const damaged = replacements.findIndex((execution) => execution.boot !== void 0 && !isBootIdentity(execution.boot));
      if (damaged !== -1) return `replacement ${damaged + 1}: ${missingBoot}`;
    }
    const original = stoppedOnEarlierBoot(prior) ? void 0 : operation === "remove" && !prior.workReference ? await this.stopAsleepProcesses(entry, graceful) : await this.closeStoppedScope(record, prior, EndingNote.alreadyEnded());
    if (original) return `the former execution: ${original}`;
    const seen = new Set(prior.workReference ? [prior.workReference.id] : []);
    for (const [index, execution] of replacements.entries()) {
      const id = execution.workReference?.id;
      const reused = id !== void 0 && seen.has(id);
      if (id !== void 0) seen.add(id);
      if (stoppedOnEarlierBoot(execution)) continue;
      const refusal = reused ? "the work record was already used for an earlier run" : operation === "remove" && !execution.workReference && !execution.unconfirmed ? stoppedProcessRefusal(execution) : await this.closeStoppedScope(record, execution, EndingNote.alreadyEnded());
      if (refusal) return `replacement ${index + 1}: ${refusal.replace(/\.$/, "")}. The earlier ${index === 0 ? "run was" : "runs were"} verified ended.`;
      if (operation === "remove" && execution.process && !await this.waitForRecordedExit(execution.process))
        return `replacement ${index + 1}: its launch process has not confirmed exit`;
    }
    if (agent && operation === "remove") {
      try {
        await this.m["awaitHandleExit"](agent.handle);
      } catch {
        return "a replacement process has not confirmed exit";
      }
    }
    if (record.state === "waking") this.settleFailedPlacement(entry, true);
    if (agent) this.m["agents"].delete(agent.name);
    return void 0;
  }
  async waitForRecordedExit(process2) {
    const deadline = performance.now() + this.config.preserveStopTimeoutMs;
    while (!recordedProcessExited(process2)) {
      if (performance.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  }
  async settleInterruptedWake(entry, agent) {
    if (agent) {
      if (!agent.terminalizing || agent.handle.status() !== "exited") return false;
      if (entry.record.state === "waking") this.settleFailedPlacement(entry);
      this.m["agents"].delete(agent.name);
    } else if (entry.record.state === "waking") {
      const state = interruptedWakeState(entry.record);
      if (state === "unknown" || state === "running") return false;
      if (state === "starter-ended" && await this.closeStoppedScope(entry.record, interruptedExecution(entry.record), EndingNote.alreadyEnded())) return false;
      this.settleFailedPlacement(entry);
    }
    return true;
  }
  settleFailedPlacement(entry, confirmedExit = false) {
    const record = entry.record.stopped ? {
      ...entry.record,
      replacementProcesses: [...entry.record.replacementProcesses ?? [], interruptedExecution(entry.record, confirmedExit)]
    } : entry.record;
    this.markAsleep(entry, record);
  }
  keeperDeps(entry) {
    return buildKeeperAuthorityDeps(this.m, this.config, this.state, () => entry.record, (updated) => {
      entry.record = updated;
    }, !!this.claimWake);
  }
}
const TURN_RUNS = /\bturn\b.*\b(?:active|running|in flight)\b|^driver is (?:dispatching|streaming)$/;
function quiesceRefusedText(name, reason) {
  if (reason === "holding workflow turn") return `${name} holds a workflow turn; it can sleep after it yields the turn`;
  if (reason === "turn pull in flight") return `${name} is asking whether a workflow turn is waiting for it; try again in a moment`;
  if (reason.startsWith("an owner's change") || /^(?:an )?owner command is in flight$/.test(reason)) return `${name} is taking a change from its owner; it can sleep once that is settled`;
  const background = /^a background (command|task) is running$/.exec(reason);
  if (background) return `${name} has a background ${background[1]} running. It can sleep when that has ended; \`cotal sleep ${name} --now\` ends it.`;
  if (reason === "a wake-up is scheduled") return `${name} has a scheduled wake-up, and sleep can drop it. It can sleep when that has run; \`cotal sleep ${name} --now\` puts it to sleep now.`;
  if (reason === "a repeating wake-up is scheduled") return `${name} has a repeating wake-up scheduled, and sleep can drop it. \`cotal sleep ${name} --now\` puts it to sleep now.`;
  if (TURN_RUNS.test(reason)) return `${name} is in a turn (${reason}); it can sleep when the turn ends`;
  return `${name} cannot sleep now: ${reason}`;
}
function interruptedExecution(record, confirmedExit = false) {
  const { wakeProcess, wakeBoot, wakeHost } = record;
  return {
    boot: wakeProcess?.boot ?? wakeBoot,
    host: wakeProcess?.host ?? wakeHost,
    group: wakeProcess?.group,
    workReference: wakeProcess?.workReference,
    process: wakeProcess?.pid !== void 0 && wakeProcess.start !== void 0 ? { pid: wakeProcess.pid, start: wakeProcess.start } : void 0,
    unconfirmed: !confirmedExit && interruptedWakeState(record) !== "ended" ? true : void 0
  };
}
function interruptedWakeState(record) {
  const { wakeProcess: identity, wakeBoot, wakeHost } = record;
  const host = identity?.host ?? wakeHost;
  if (stoppedOnEarlierBoot({ boot: identity?.boot ?? wakeBoot, host })) return "ended";
  if (host === void 0 || host !== processHost()) return "unknown";
  if (identity?.boot?.toLowerCase() !== bootIdentity()?.toLowerCase() || !identity?.boot || identity.pid === void 0 || identity.start === void 0) return "unknown";
  if (record.stopped && stoppedProcessRefusal(identity)) return "unknown";
  if (!recordedProcessExited({ pid: identity.pid, start: identity.start })) return "running";
  return identity.workReference ? "starter-ended" : "ended";
}
function heldProcessText(record) {
  const { wakeProcess, wakeBoot, wakeHost } = record;
  const held = `${record.agent.name}'s process has not confirmed exit; custody was kept`;
  if (interruptedWakeState(record) === "running")
    return `${held}. Process ${wakeProcess.pid} still runs on ${hostname()}: end it there, then try again`;
  const host = wakeProcess?.host ?? wakeHost;
  return host !== void 0 && host === processHost() && isBootIdentity(wakeProcess?.boot ?? wakeBoot) ? `${held}. It can be woken or stopped once ${hostname()} has been restarted` : held;
}
function replacementExecution(replacement) {
  return {
    boot: bootIdentity(),
    host: processHost(),
    workReference: replacement.workReference ?? replacement.handle?.workReference,
    group: replacement.handle && originalProcessGroup(replacement.handle),
    unconfirmed: replacement.unconfirmed
  };
}
function observedStop(handle, reason) {
  let info;
  try {
    info = handle.exitInfo?.();
  } catch {
    info = void 0;
  }
  const signal = info?.signal !== void 0 && Number.isInteger(info.signal) && info.signal > 0 ? info.signal : void 0;
  const exitCode = info?.code !== void 0 && Number.isInteger(info.code) ? info.code : void 0;
  return { at: Date.now(), reason: reason ?? (signal === void 0 ? "exited" : "killed"), exitCode, signal };
}
class NotStartableAgain extends Error {
  constructor(message, dropReason = "launch-unavailable") {
    super(message);
    this.dropReason = dropReason;
  }
  dropReason;
}
const withCause = (error) => [error, error instanceof Error ? error.cause : void 0];
function retainedAuthorityEnded(error) {
  return withCause(error).some((value) => value instanceof RetainedAgentRefusalError && value.reason !== "unknown-lifecycle" || value instanceof EpEnvelopeError && value.code === "expired" && value.outcome === "not-executed");
}
function retainedAuthorityChanged(error) {
  return retainedAuthorityEnded(error) || withCause(error).some((value) => value instanceof ChangedRetainedAuthority);
}
function stoppedWakeRefused(name, reason) {
  return { ok: false, code: "failed-precondition", outcome: "not-executed", error: `${name}'s wake did not start: ${reason}` };
}
function beginsAnew(a, { sessionId, unused }) {
  return unused === true && !(sessionId === (a.launch.sessionId ?? sessionId) && (a.launch.prompt !== void 0 || a.launch.forkSource !== void 0));
}
function privateSessionError(error, sessionId) {
  const detail = rejectionText(error);
  return sessionId ? detail.replaceAll(sessionId, "the recorded conversation") : detail;
}
export {
  ManagerSleep,
  quiesceRefusedText
};
