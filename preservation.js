import { copyPersonaEndpoints, describeCleanupFailures, EpEnvelopeError, principalKey, realDirNoSymlink, rejectionText, removeSeatStore, STANDING_RENEWABLE_TTL_SEC } from "@cotal-ai/core";
import { bootToken, custodianElsewhere, EndingNote, identityVerdict, parseSeatRecord, readRecord, recordPath, socketPath } from "@cotal-ai/seat";
import { agentLifecycleSecretFilePaths, isBootIdentity, LEGACY_MANAGER_RESUME_MAX_AGENTS, shippedPersonaReplaced } from "@cotal-ai/workspace";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { keepsLaunchFile, readClaudePermissionMode, usesClaudePermissionMode } from "./claude-permission-mode.js";
import { recordedKeptLaunch, recordsLaunchOptions, withoutKeptOptions } from "./kept-launch-options.js";
import { triggerLiveConnectorMove } from "./connector-live-move.js";
import { adoptRetainedControlEndpoint } from "./control-custody.js";
import { credRenewIntervalMs } from "./credential-renewal.js";
import { resumesRefusedFullAccess } from "./full-access.js";
import { optInLaunchFields } from "./harness-resolution.js";
import { inlineSnapshotPath } from "./launch.js";
import { readInlineOpenCodePermission, usesInlineOpenCodePermission } from "./inline-opencode-permission.js";
import { withTimeout } from "./manager-timeout.js";
import { RELEASED_LIMIT_STEPS_MS, RELEASED_REFUSAL_STEPS_MS, RELEASED_RETRY_STEPS_MS, retainedRetry, retryDelay } from "./released-adoption-retry.js";
import { checkSeatRecordLaunch, checkV2SeatRecordLaunch, HeldSeatRecordError, parseResumeControlArgs, parseSeatRecordText, readOwnedPrivateFile, readPrivateSeatRecord, readReleasedSeatReference, releasedSeatNames, releasedSeatReferencePath, removeProvedReleasedSeatReference, reportHeldSeatRecord, seatRecordPath, writeReleasedSeatReference, writeSeatRecord } from "./resume.js";
import { custodyRoot, custodyStopWasRequested, observedCustodyExit } from "./runtime/custodial-pty.js";
import { launchEvidence, processHost, processHostRefusal, recordedProcessExited, stoppedProcessRefusal } from "./runtime/stopped-processes.js";
import { RetainedAgentRefusalError } from "./remote-authority.js";
import { HostedPtyRuntime } from "./runtime/hosted-pty.js";
import { runningCustody } from "./running-custody.js";
import { beginSeatEnding, bindSeatEnding, matchingSeatEnding, reopenSeatEnding, seatEndingOf, stoppedForGood, stopSeatRun, trackSeatEnding, UNSAVED_STOP } from "./seat-ending.js";
import { requireRuntimeReap } from "./runtime/index.js";
import { recordsItsStop, unendedRecorded } from "./runtime/linux-stop.js";
import { retainedAccess } from "./retained-access.js";
function wideCutRefusal(count, acceptsWideResume) {
  if (!acceptsWideResume && count > LEGACY_MANAGER_RESUME_MAX_AGENTS)
    return `this preserving command did not declare support for inventories over ${LEGACY_MANAGER_RESUME_MAX_AGENTS} seats. No seats were stopped. Run \`cotal down --preserve-state\` with a release that supports wide inventories.`;
}
const SEAT_DIR_ID = /^[0-9a-f]{32}$/;
const MAX_TIMER_MS = 2 ** 31 - 1;
function custodyBySeatName(space, managerInstanceId) {
  const byName = /* @__PURE__ */ new Map();
  if (process.platform !== "linux") return byName;
  const root = custodyRoot();
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return byName;
  }
  for (const dirId of entries) {
    if (!SEAT_DIR_ID.test(dirId)) continue;
    let file;
    try {
      if (!realDirNoSymlink(root, dirId)) continue;
      file = recordPath(root, dirId);
    } catch {
      continue;
    }
    const rawText = readOwnedPrivateFile(file);
    if (rawText === void 0) continue;
    try {
      const rec = parseSeatRecord(rawText);
      if (rec.id !== dirId || rec.socket !== socketPath(root, dirId)) continue;
      if (rec.space !== space || rec.managerInstanceId !== managerInstanceId) continue;
      const list = byName.get(rec.name) ?? [];
      list.push(rec);
      byName.set(rec.name, list);
    } catch {
      continue;
    }
  }
  return byName;
}
async function custodianProvedGoneOrExited(reference) {
  if (reference.kind !== "pty") return true;
  if (process.platform !== "linux") return false;
  let file;
  try {
    file = recordPath(custodyRoot(), reference.id);
  } catch {
    return false;
  }
  if (existsSync(join(dirname(file), "exit.json"))) return true;
  let rec;
  try {
    rec = readRecord(file);
  } catch {
    return false;
  }
  const boot = bootToken();
  if (!isBootIdentity(rec.bootId) || !isBootIdentity(boot) || rec.custodianStart === void 0) return false;
  if (rec.bootId.toLowerCase() !== boot.toLowerCase()) return true;
  return identityVerdict(rec.custodianPid, rec.custodianStart) === "gone" && !await custodianElsewhere(custodyRoot(), rec);
}
function releasedCustodyRefusal(reference, record) {
  if (process.platform !== "linux" || reference.kind !== "pty") return `runtime ${reference.kind} cannot prove released custody here`;
  const { space, name } = record.agent;
  const root = custodyRoot();
  const path = recordPath(root, reference.id);
  const text = readOwnedPrivateFile(path);
  if (text === void 0) return "its custody record is not a readable owner-private file";
  const custody = parseSeatRecord(text);
  if (custody.id !== reference.id || custody.name !== name || custody.space !== space || custody.managerInstanceId !== record.instanceId || custody.socket !== socketPath(root, reference.id))
    return "its custody record describes a different seat or Manager";
  const boot = bootToken();
  if (!isBootIdentity(boot) || !isBootIdentity(custody.bootId)) return "its custody boot could not be verified";
  if (boot.toLowerCase() !== custody.bootId.toLowerCase())
    return record.launchHost !== void 0 && record.launchHost === processHost() ? void 0 : "its custody boot changed and the earlier computer could not be verified";
  const { custodianPid, childPid, custodianStart, childStart } = custody;
  if (!Number.isSafeInteger(custodianPid) || custodianPid < 2 || !Number.isSafeInteger(childPid) || childPid < 2 || !custodianStart || !/^\d+$/.test(custodianStart) || !childStart || !/^\d+$/.test(childStart))
    return "its custody process identities could not be verified";
  if (!recordedProcessExited({ pid: custodianPid, start: custodianStart }) || !recordedProcessExited({ pid: childPid, start: childStart }))
    return "its custodian or child has not been proved to exit";
  return stoppedProcessRefusal({ group: childPid });
}
function preservationDeps(m) {
  return {
    owner: m,
    agents: () => m["agents"],
    credRenewTimer: () => m["credRenewTimer"],
    setCredRenewTimer: (value) => {
      m["credRenewTimer"] = value;
    },
    ep: () => m["ep"],
    lifecycleInFlight: () => m["lifecycleInFlight"],
    maintenanceState: () => m["maintenanceState"],
    setMaintenanceState: (value) => {
      m["maintenanceState"] = value;
    },
    meshMode: () => m["meshMode"],
    preservationAttemptId: () => m["preservationAttemptId"],
    setPreservationAttemptId: (value) => {
      m["preservationAttemptId"] = value;
    },
    preservationGeneration: () => m["preservationGeneration"],
    setPreservationGeneration: (value) => {
      m["preservationGeneration"] = value;
    },
    preservationInventory: () => m["preservationInventory"],
    setPreservationInventory: (value) => {
      m["preservationInventory"] = value;
    },
    resumeCredRenewal: () => m["resumeCredRenewal"],
    unverifiedStops: () => m["unverifiedStops"],
    setUnverifiedStops: (value) => {
      m["unverifiedStops"] = value;
    },
    awaitLifecycleDrain: (...args) => m["awaitLifecycleDrain"](...args),
    deprovision: (...args) => m["deprovision"](...args),
    dropInlineSnapshot: (...args) => m["dropInlineSnapshot"](...args),
    dropSeatRecord: (...args) => m["dropSeatRecord"](...args),
    recordPendingRetirement: (...args) => m["retirement"].pending.record(...args),
    retirementPending: (lifecycleUid) => m["retirement"].pending.has(lifecycleUid),
    seatExited: (a) => m["retirement"].seatExited(a),
    executionRefusal: (...args) => m["executionRefusal"](...args),
    fileDigest: (...args) => m["fileDigest"](...args),
    logSeatReaped: (...args) => m["logSeatReaped"](...args),
    onAgentExit: (...args) => m["onAgentExit"](...args),
    recordContinuityAtStop: (...args) => m["recordContinuityAtStop"](...args),
    recordedRuntime: (...args) => m["recordedRuntime"](...args),
    runtimeFor: (...args) => m["runtimeFor"](...args),
    renewDaemonCreds: (...args) => m["renewDaemonCreds"](...args),
    resumeEntry: (...args) => m["resumeEntry"](...args),
    resumeEntryOf: (...args) => m["resumeEntryOf"](...args),
    resumesRefusedFullAccess: (entries) => resumesRefusedFullAccess(m, entries),
    serveBound: () => m.serveBound(),
    shredUserSecrets: (...args) => m["shredUserSecrets"](...args),
    startupRecovery: () => m["staticLifecycle"].startupRecovery,
    stopHandle: (...args) => m["stopHandle"](...args),
    validateRetainedAuthority: (...args) => m["validateRetainedAuthority"](...args),
    recoverStoppedLaunch: (record) => m["sleepComponent"].recoverStoppedLaunch(record),
    keepAdoptedExit: (record, handle) => m["sleepComponent"].keepAdoptedExit(record, handle),
    watchAdoptedExit: (agent, record) => m["sleepComponent"].watchAdoptedExit(agent, record),
    watchExit: (...args) => m["watchExit"](...args),
    withProvisioner: (fn) => m["withProvisioner"](fn)
  };
}
const managerPreservation = /* @__PURE__ */ new WeakMap();
function preservationOf(m) {
  return managerPreservation.get(m);
}
class Preservation {
  constructor(config, deps, state, parts) {
    this.config = config;
    this.deps = deps;
    this.state = state;
    this.parts = parts;
    if (deps.owner) managerPreservation.set(deps.owner, this);
  }
  config;
  deps;
  state;
  parts;
  /** The last normal stop's release report. Read it in the same tick as the awaited releaseManagedAgents
   *  call, since the next release replaces it. */
  lastRelease;
  /** The attempts whose fence waits for the startup sweep. An aborted one is taken out. */
  waitingForRecovery = /* @__PURE__ */ new Map();
  // The Manager members these bodies read, under their Manager names. Each reads through its dep at
  // use, so a field the Manager assigns later is current and a method a test replaces on the Manager
  // is the one that runs.
  get agents() {
    return this.deps.agents();
  }
  get auth() {
    return this.state.auth;
  }
  get credRenewTimer() {
    return this.deps.credRenewTimer();
  }
  set credRenewTimer(value) {
    this.deps.setCredRenewTimer(value);
  }
  get ep() {
    return this.deps.ep();
  }
  get lifecycleInFlight() {
    return this.deps.lifecycleInFlight();
  }
  get maintenanceState() {
    return this.deps.maintenanceState();
  }
  set maintenanceState(value) {
    this.deps.setMaintenanceState(value);
  }
  get managerInstanceId() {
    return this.state.managerInstanceId;
  }
  get meshMode() {
    return this.deps.meshMode();
  }
  get preservationAttemptId() {
    return this.deps.preservationAttemptId();
  }
  set preservationAttemptId(value) {
    this.deps.setPreservationAttemptId(value);
  }
  get preservationGeneration() {
    return this.deps.preservationGeneration();
  }
  set preservationGeneration(value) {
    this.deps.setPreservationGeneration(value);
  }
  get preservationInventory() {
    return this.deps.preservationInventory();
  }
  set preservationInventory(value) {
    this.deps.setPreservationInventory(value);
  }
  get resumeCredRenewal() {
    return this.deps.resumeCredRenewal();
  }
  get unverifiedStops() {
    return this.deps.unverifiedStops();
  }
  set unverifiedStops(value) {
    this.deps.setUnverifiedStops(value);
  }
  get userMode() {
    return this.state.userMode;
  }
  awaitLifecycleDrain(...args) {
    return this.deps.awaitLifecycleDrain(...args);
  }
  deprovision(...args) {
    return this.deps.deprovision(...args);
  }
  dropInlineSnapshot(...args) {
    return this.deps.dropInlineSnapshot(...args);
  }
  dropSeatRecord(...args) {
    return this.deps.dropSeatRecord(...args);
  }
  executionRefusal(...args) {
    return this.deps.executionRefusal(...args);
  }
  fileDigest(...args) {
    return this.deps.fileDigest(...args);
  }
  logSeatReaped(...args) {
    return this.deps.logSeatReaped(...args);
  }
  onAgentExit(...args) {
    return this.deps.onAgentExit(...args);
  }
  recordContinuityAtStop(...args) {
    return this.deps.recordContinuityAtStop(...args);
  }
  renewDaemonCreds(...args) {
    return this.deps.renewDaemonCreds(...args);
  }
  resumeEntry(...args) {
    return this.deps.resumeEntry(...args);
  }
  resumeEntryOf(...args) {
    return this.deps.resumeEntryOf(...args);
  }
  stopHandle(...args) {
    return this.deps.stopHandle(...args);
  }
  validateRetainedAuthority(...args) {
    return this.deps.validateRetainedAuthority(...args);
  }
  watchExit(...args) {
    return this.deps.watchExit(...args);
  }
  withProvisioner(fn) {
    return this.deps.withProvisioner(fn);
  }
  preparationTask;
  preservationFailures = [];
  preservationTask;
  preservationStarted = false;
  adoptionRetryTimer;
  adoptionScan;
  adoptionRescan = false;
  releasedAdoptions = /* @__PURE__ */ new Map();
  adoptionLimitUntil = 0;
  adoptionLimitFailures = 0;
  adoptionLimitedAt;
  adoptionRetryStopped = false;
  /** Stop any scheduled post-boot released-seat adoption retry. */
  stopReleasedAdoptionRetry() {
    this.adoptionRetryStopped = true;
    if (this.adoptionRetryTimer) {
      clearTimeout(this.adoptionRetryTimer);
      this.adoptionRetryTimer = void 0;
    }
  }
  /** The CHAT stream frontier at a preservation cut (issue #545), read through whichever local
   *  authority this mesh mode holds: open mode's own endpoint already has `$JS.API.STREAM.INFO`
   *  on the CHAT stream. Local and remote supervisor credentials also hold this metadata grant
   *  for transcript startup checks, but this preservation path retains its existing local-authority
   *  boundary. Static/user modes borrow the ephemeral `provisioner` profile the manager already
   *  mints per spawn. A remote-authority manager (`this.auth`
   *  undefined in static/user mode) has no local space authority to mint that provisioner with, so
   *  it prints one line and returns no floor — the inventory then carries none and resumed seats
   *  behave exactly as before this fix, not a silent partial degrade. */
  async chatFrontierForPreservation() {
    switch (this.meshMode) {
      case "open":
        return this.ep.chatFrontier();
      case "static":
      case "user":
        if (!this.auth) {
          console.error(
            "! preservation: this manager holds no local space authority to read the chat frontier; retained seats replay their channel windows on resume"
          );
          return void 0;
        }
        return this.withProvisioner((prov) => prov.chatFrontier());
    }
  }
  /** Fence and build the inventory without stopping a child. The coordinator must durably persist
   * this exact plan before calling commitPreservation with the same attempt id. */
  preparePreservation(attemptId, acceptsWideResume = false) {
    if (this.config.execution === "none") return Promise.reject(new EpEnvelopeError("unimplemented", this.executionRefusal()));
    if (!attemptId.trim()) return Promise.reject(new Error("preservation attemptId is required"));
    if (this.preservationAttemptId && this.preservationAttemptId !== attemptId)
      return Promise.reject(new Error(`manager is fenced for preservation attempt ${this.preservationAttemptId}; refusing different attempt ${attemptId}`));
    const refusal = wideCutRefusal(this.preservationInventory?.agents.length ?? this.agents.size, acceptsWideResume);
    if (refusal) return Promise.reject(new EpEnvelopeError("failed-precondition", refusal));
    if (this.maintenanceState === "preserved" && this.preservationInventory)
      return Promise.resolve({ ok: true, attemptId, state: "preserved", inventory: this.preservationInventory, failures: [] });
    if (this.preparationTask) return this.preparationTask;
    const recovery = this.deps.startupRecovery();
    if (recovery && this.maintenanceState === "active") return this.prepareAfterRecovery(recovery, attemptId, acceptsWideResume);
    if (this.maintenanceState === "active") {
      this.maintenanceState = "preserving";
      this.preservationAttemptId = attemptId;
      this.preservationGeneration++;
      if (this.credRenewTimer) {
        clearInterval(this.credRenewTimer);
        this.credRenewTimer = void 0;
      }
    }
    const generation = this.preservationGeneration;
    const task = this.runPreparation(attemptId, generation, acceptsWideResume);
    let wrapped;
    wrapped = task.finally(() => {
      if (this.preservationGeneration === generation && this.preparationTask === wrapped)
        this.preparationTask = void 0;
    });
    this.preparationTask = wrapped;
    return wrapped;
  }
  /** The fence refuses every start, and the startup sweep retires a seat it could not start. So the fence
   * waits until the sweep has brought back the seats a crashed manager left. If the sweep ends before that,
   * the waiting attempt is refused with the fence still open: its plan would miss seats without a word. A
   * later attempt does not wait and saves the seats this manager has. */
  prepareAfterRecovery(recovery, attemptId, acceptsWideResume) {
    const earlier = this.waitingForRecovery.get(attemptId);
    if (earlier) return earlier;
    const waiting = recovery.then(() => {
      if (this.waitingForRecovery.get(attemptId) !== waiting) throw new Error(`preservation attempt ${attemptId} was abandoned before preparation completed`);
      this.waitingForRecovery.delete(attemptId);
      return this.preparePreservation(attemptId, acceptsWideResume);
    }, (error) => {
      if (this.waitingForRecovery.get(attemptId) === waiting) this.waitingForRecovery.delete(attemptId);
      throw new Error(`this manager did not bring back every agent the previous one left (${rejectionText(error)}), so it cannot save them all. It stopped none of them.`);
    });
    this.waitingForRecovery.set(attemptId, waiting);
    return waiting;
  }
  assertPreservationGeneration(attemptId, generation) {
    if (this.preservationAttemptId !== attemptId || this.preservationGeneration !== generation)
      throw new Error(`preservation attempt ${attemptId} was abandoned before preparation completed`);
  }
  async runPreparation(attemptId, generation, acceptsWideResume) {
    await this.awaitLifecycleDrain();
    this.assertPreservationGeneration(attemptId, generation);
    const backfillFloor = await this.chatFrontierForPreservation();
    const passed = this.preservationInventory !== void 0 && this.preservationFailures.length === 0;
    const inventory = this.preservationInventory ?? {
      version: this.agents.size > LEGACY_MANAGER_RESUME_MAX_AGENTS ? "cotal-manager-resume/v3" : "cotal-manager-resume/v2",
      space: this.config.space,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      agents: [...this.agents.values()].map((a) => this.resumeEntry(a, backfillFloor))
    };
    const failures = [];
    const refusal = wideCutRefusal(inventory.agents.length, acceptsWideResume);
    if (refusal) failures.push({ name: "<inventory>", id: attemptId, error: refusal });
    for (const entry of inventory.agents) {
      const error = this.inventoryReferenceError(entry);
      if (error) failures.push({
        name: entry.name,
        id: entry.identity.mode === "user" ? principalKey(entry.identity.owner, entry.identity.actor).key : entry.identity.id,
        error
      });
    }
    for (const a of this.agents.values()) {
      if (a.handedOff) failures.push({ name: a.name, id: a.id, error: "a delegated seat is not resumed by a later manager; stop it before preserving" });
      if (a.seatHome) failures.push({ name: a.name, id: a.id, error: "a carried resume seat's private home is not kept for a later manager; stop it before preserving" });
      if (a.once) failures.push({ name: a.name, id: a.id, error: "a once seat runs its one task in this process, and a later manager would start it again; let its task end or stop it before preserving" });
    }
    if (!passed) failures.push(...await this.fullAccessFailures(inventory, failures));
    const unverifiedStops = this.unverifiedStops.filter((stopped) => {
      try {
        if (!stopped.authoritative && stopped.handle.status() === "exited") return false;
      } catch {
      }
      failures.push({
        name: stopped.name,
        id: stopped.id,
        error: stopped.error ?? `an earlier stop on runtime "${stopped.handle.kind}" cannot prove the child is gone`
      });
      return true;
    });
    this.assertPreservationGeneration(attemptId, generation);
    try {
      parseResumeControlArgs({ attemptId, inventory });
    } catch (e) {
      failures.push({ name: "<inventory>", id: attemptId, error: `prepared inventory would be rejected at resume: ${rejectionText(e)}` });
    }
    this.preservationInventory = inventory;
    this.preservationFailures = failures;
    this.unverifiedStops = unverifiedStops;
    return {
      ok: failures.length === 0,
      attemptId,
      state: "prepared",
      inventory,
      failures: [...failures]
    };
  }
  /** The running seats that a later manager could not start again, because this computer doesn't allow
   *  Full access. A seat that has a refusal in the plan already gets no second one. */
  async fullAccessFailures(inventory, already) {
    const named = new Set(already.map(({ name }) => name));
    const seats = new Map([...this.agents.values()].filter((a) => !named.has(a.name)).map((a) => [a.name, a.id]));
    const refused = await this.deps.resumesRefusedFullAccess(inventory.agents.filter(({ name }) => seats.has(name)));
    return [...refused].map(([name, why]) => ({ name, id: seats.get(name), error: `${why}, and a later manager starts an agent with Full access again only where this computer allows that. Run \`cotal host full-access allow\` there, or stop the agent before preserving` }));
  }
  /** Stop children only after the coordinator has persisted the prepared inventory. Same-attempt
   * retries are idempotent; a different attempt is refused. */
  commitPreservation(attemptId) {
    if (this.config.execution === "none") return Promise.reject(new EpEnvelopeError("unimplemented", this.executionRefusal()));
    if (!this.preservationAttemptId || this.preservationAttemptId !== attemptId)
      return Promise.reject(new Error(`preservation attempt ${attemptId} was not prepared by this manager`));
    if (!this.preservationInventory)
      return Promise.reject(new Error(`preservation attempt ${attemptId} has no prepared inventory`));
    if (this.preservationFailures.length)
      return Promise.resolve({
        ok: false,
        attemptId,
        state: "preserving",
        inventory: this.preservationInventory,
        failures: [...this.preservationFailures]
      });
    if (this.maintenanceState === "preserved")
      return Promise.resolve({ ok: true, attemptId, state: "preserved", inventory: this.preservationInventory, failures: [] });
    if (this.preservationTask) return this.preservationTask;
    this.preservationStarted = true;
    this.preservationTask = this.runPreservation(attemptId).finally(() => {
      this.preservationTask = void 0;
    });
    return this.preservationTask;
  }
  /** Recover an abandoned prepare before any child stop. Once commit begins, preservation is
   * irreversible and remains fenced until the coordinator records failure/recourse. */
  abortPreservation(attemptId) {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    if (this.waitingForRecovery.delete(attemptId)) return;
    if (this.preservationAttemptId !== attemptId)
      throw new Error(`preservation attempt ${attemptId} is not the active manager attempt`);
    if (this.preparationTask || this.lifecycleInFlight > 0)
      throw new Error(`preservation attempt ${attemptId} is still preparing or draining accepted lifecycle work and cannot be aborted`);
    if (this.preservationStarted || this.preservationTask || this.maintenanceState === "preserved")
      throw new Error(`preservation attempt ${attemptId} has begun stopping children and cannot return to active mode`);
    this.preservationGeneration++;
    this.maintenanceState = "active";
    this.preservationAttemptId = void 0;
    this.preservationInventory = void 0;
    this.preservationFailures = [];
    if (this.auth && !this.credRenewTimer) {
      this.credRenewTimer = setInterval(() => {
        void this.renewDaemonCreds();
      }, credRenewIntervalMs(STANDING_RENEWABLE_TTL_SEC));
      this.credRenewTimer.unref?.();
    }
    this.resumeCredRenewal?.();
    for (const agent of [...this.agents.values()]) {
      try {
        if (agent.handle.status() === "exited") this.onAgentExit(agent);
      } catch {
      }
    }
  }
  /** In-process convenience that preserves the crash barrier by awaiting durable persistence between
   * prepare and commit. Wire callers use the explicit two-phase admin operations. */
  async preserveState(opts) {
    const plan = await this.preparePreservation(opts.attemptId, true);
    if (!plan.ok)
      return { ok: false, attemptId: opts.attemptId, state: "preserving", inventory: plan.inventory, failures: plan.failures };
    await opts.persistInventory(plan.inventory);
    return this.commitPreservation(opts.attemptId);
  }
  async runPreservation(attemptId) {
    const failures = [];
    for (const a of [...this.agents.values()]) a.suppressCleanup = true;
    await Promise.all(
      [...this.agents.values()].map(async (a) => {
        const ending = seatEndingOf(a.handle);
        const note = EndingNote.requested(ending, "preservation");
        try {
          stopSeatRun(a.handle, note, false);
        } catch (e) {
          failures.push({ name: a.name, id: a.id, error: `stop failed: ${rejectionText(e)}` });
          return;
        }
        try {
          await this.awaitHandleExit(a.handle);
          if (this.agents.get(a.name) === a) this.agents.delete(a.name);
          if (ending && !note.confirmed) failures.push({ name: a.name, id: a.id, error: "the agent ended, but its ending could not be saved and it may start again after a computer restart" });
        } catch (e) {
          failures.push({ name: a.name, id: a.id, error: rejectionText(e) });
        }
      })
    );
    if (failures.length === 0) this.maintenanceState = "preserved";
    return {
      ok: failures.length === 0,
      attemptId,
      state: this.maintenanceState === "preserved" ? "preserved" : "preserving",
      inventory: this.preservationInventory,
      failures
    };
  }
  async awaitHandleExit(handle) {
    if (!handle.waitForExit)
      throw new Error(`runtime "${handle.kind}" cannot prove child exit (AgentHandle.waitForExit is not implemented)`);
    await withTimeout(
      handle.waitForExit(),
      this.config.preserveStopTimeoutMs,
      `child did not exit within ${this.config.preserveStopTimeoutMs}ms`
    );
    if (handle.status() !== "exited")
      throw new Error(`runtime "${handle.kind}" reported exit completion but status is still running`);
  }
  inventoryRelaunchError(entry) {
    if (entry.launch.unresolvedLaunchOptionKeys?.length)
      return `imperative launch options have no non-secret durable source (${entry.launch.unresolvedLaunchOptionKeys.join(", ")})`;
    return void 0;
  }
  /** With `keeping` an agent that ends keeps its conversation whatever became of its persona file since the start. A wake checks
   *  that file. */
  inventoryIntegrityError(entry, keeping = false) {
    const anyPersona = keeping && entry.launch.source.kind !== "inline";
    if (entry.launch.source.kind === "manifest" && !entry.launch.source.runId)
      return "resolved manifest launch has no retained runId";
    if (!entry.dependencies.some((path) => resolve(path) === resolve(entry.launch.source.configPath)))
      return `launch config is not declared as a retained dependency: ${entry.launch.source.configPath}`;
    if (entry.launch.source.kind === "inline" && resolve(entry.launch.source.configPath) !== resolve(inlineSnapshotPath(this.config.workspaceRoot, entry.identity.lifecycleUid)))
      return `inline persona snapshot ${entry.launch.source.configPath} is not this lifecycle's snapshot path`;
    if (entry.launch.source.kind === "manifest" && entry.launch.source.runId) {
      const specPath = join(this.config.workspaceRoot, ".cotal", "run", `${entry.launch.source.runId}.json`);
      if (!entry.dependencies.some((path) => resolve(path) === resolve(specPath)))
        return `manifest source is not declared as a retained dependency: ${specPath}`;
    }
    const required = entry.dependencies.filter((path) => !anyPersona || resolve(path) !== resolve(entry.launch.source.configPath));
    if (entry.identity.mode === "static") required.push(entry.identity.credential.path);
    if (entry.identity.mode === "user") {
      required.push(entry.identity.actorToken.path, entry.identity.sentinelCredential.path);
    }
    for (const path of required) {
      try {
        const st = lstatSync(path);
        if (!st.isFile() || st.isSymbolicLink()) return `retained reference is not a regular non-symlink file: ${path}`;
      } catch (e) {
        return `retained reference unavailable: ${path} (${rejectionText(e)})`;
      }
    }
    if (process.platform !== "win32") {
      const secrets = entry.identity.mode === "static" ? [entry.identity.credential.path] : entry.identity.mode === "user" ? [entry.identity.actorToken.path, entry.identity.sentinelCredential.path] : [];
      for (const path of secrets)
        if ((lstatSync(path).mode & 63) !== 0) return `retained identity file is not private (expected 0600): ${path}`;
    }
    try {
      const started = entry.launch.source.configSha256, now = anyPersona ? started : this.fileDigest(entry.launch.source.configPath);
      if (now !== started && !shippedPersonaReplaced(started, now))
        return `launch config changed since it became effective: ${entry.launch.source.configPath}`;
      if (entry.identity.mode === "static" && this.fileDigest(entry.identity.credential.path) !== entry.identity.credential.sha256)
        return `retained credential changed after the cut: ${entry.identity.credential.path}`;
      if (entry.identity.mode === "user" && (this.fileDigest(entry.identity.actorToken.path) !== entry.identity.actorToken.sha256 || this.fileDigest(entry.identity.sentinelCredential.path) !== entry.identity.sentinelCredential.sha256))
        return `retained user identity files changed after the cut for ${entry.name}`;
      if (entry.launch.source.kind === "manifest" && entry.launch.source.runId) {
        const specPath = join(this.config.workspaceRoot, ".cotal", "run", `${entry.launch.source.runId}.json`);
        if (!entry.launch.source.manifestSha256 || this.fileDigest(specPath) !== entry.launch.source.manifestSha256)
          return `manifest source changed since it became effective: ${specPath}`;
      }
    } catch (e) {
      return `retained reference cannot be hashed: ${rejectionText(e)}`;
    }
    return void 0;
  }
  inventoryReferenceError(entry, forWake = false, keeping = false) {
    if (forWake && recordsLaunchOptions(this.config.workspaceRoot, this.managerInstanceId, entry))
      return this.inventoryIntegrityError(withoutKeptOptions(this.config.workspaceRoot, entry), keeping);
    const readSaved = usesInlineOpenCodePermission(entry) ? readInlineOpenCodePermission : usesClaudePermissionMode(entry) ? readClaudePermissionMode : void 0;
    if (forWake && readSaved) {
      try {
        readSaved(this.config.workspaceRoot, entry);
      } catch (error) {
        return rejectionText(error);
      }
      return this.inventoryIntegrityError(entry, keeping);
    }
    return this.inventoryRelaunchError(entry) ?? this.inventoryIntegrityError(entry, keeping);
  }
  fileDigestOrEmpty(path) {
    try {
      return this.fileDigest(path);
    } catch {
      return "";
    }
  }
  /** Tear down every managed agent's footprint on an explicit destructive {@link stop}, or only the
   *  in-process seats a default stop cannot detach. A manager exit is
   *  a mass agent-exit, and without this its agents' footprints (creds files + `dm_`/`dlv_` durables + ACL
   *  rows) would orphan exactly as the per-agent exit path prevents. Stop each child gracefully, so its
   *  own shutdown runs before the runtime escalates, and AWAIT its deprovision — bounded per agent (`withTimeout`) and
   *  best-effort (`allSettled` + a loud log), so one slow/failed teardown can neither hang nor abort exit.
   *  The creds file is dropped even if the broker teardown fails (see {@link deprovision}). Deliberately
   *  touches NEITHER the lease NOR the endpoints — the caller owns those. */
  async teardownManagedAgents(managed = [...this.agents.values()]) {
    const failures = [];
    const stopped = [];
    const mayGo = /* @__PURE__ */ new Set();
    for (const a of managed) {
      this.recordContinuityAtStop(a, "shutdown");
      if (a.suppressCleanup || this.deps.recordPendingRetirement(this.parts.seatStop.teardownTarget(a), false, a.handle, true)) mayGo.add(a);
      if ((process.platform !== "win32" || a.handle.kind !== "pty") && !recordsItsStop(a.handle)) {
        this.agents.delete(a.name);
      }
      const refused = this.stopHandle(a, true, { kind: "stopped-shutdown" });
      if (refused === void 0 || refused === UNSAVED_STOP) stopped.push(a);
      if (refused !== void 0) failures.push(`${a.name}: ${refused === UNSAVED_STOP ? refused : `stop failed: ${refused}`}`);
    }
    await Promise.all(stopped.map(async (a) => {
      try {
        await this.awaitHandleExit(a.handle);
        if (process.platform === "win32" && a.handle.kind === "pty" || recordsItsStop(a.handle)) {
          this.agents.delete(a.name);
        }
        if (mayGo.has(a)) this.dropSeatRecord(a);
        this.deps.seatExited(a);
        this.logSeatReaped(a, { kind: "stopped-shutdown" });
      } catch (e) {
        failures.push(`${a.name}: ${recordsItsStop(a.handle) ? this.recordedShutdownRefusal(a, e) : rejectionText(e)}`);
      }
    }));
    await Promise.allSettled(
      managed.filter((a) => !a.suppressCleanup).map((a) => {
        const settled = !keepsLaunchFile(a.launch) || this.dropInlineSnapshot(a.name, a.lifecycleUid, a.launch);
        removeSeatStore(this.config.workspaceRoot, a.lifecycleUid);
        return this.deprovision({ ...this.parts.seatStop.teardownTarget(a), ...settled ? { snapshotSettled: true } : {} }).catch((e) => console.error(`deprovision ${a.name} (${a.id}) on shutdown: ${rejectionText(e)}`));
      })
    );
    if (failures.length)
      throw new Error(`manager shutdown could not prove every seat exited: ${failures.join("; ")}`);
  }
  /** A shutdown's refusal for a seat whose recorded processes had not ended: the count and the bound
   *  in the error, and the pids in this manager's own log, which are the seat's own processes. */
  recordedShutdownRefusal(a, error) {
    const pids = unendedRecorded(a.handle) ?? [];
    if (pids.length === 0) return rejectionText(error);
    console.error(`stop ${a.name} (${a.id}): ${pids.length} recorded processes had not ended: ${pids.join(" ")}`);
    return `${pids.length} of its recorded processes had not ended within ${Math.round(this.config.preserveStopTimeoutMs / 1e3)} s`;
  }
  isProcessBoundSeat(agent) {
    return agent.handle.kind === "pty" && typeof agent.handle.release !== "function";
  }
  hasHeldSeatRecord(a) {
    try {
      checkSeatRecordLaunch(this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
      return false;
    } catch (error) {
      if (!(error instanceof HeldSeatRecordError)) throw error;
      reportHeldSeatRecord(this.state, error);
      return true;
    }
  }
  /** Drop local custody of every seat that can outlive this process, and leave it running. A seat
   *  with a runtime reference is recorded first, so the next manager on this workspace adopts it, or
   *  retires it once its runtime proves it gone. The stopping manager keeps no watch on a released
   *  seat: its endpoint is closing, and a retirement it drove afterwards would run over a dead
   *  connection and race the next manager's. `stop` is every seat left for the caller to stop and
   *  retire now: an in-process seat, a seat the runtime already reports gone, and a seat whose record
   *  could not be written, because a released seat nobody can find again is the leak this stop must
   *  not create. `seats` says, per released seat, whether its custodian confirmed it holds the seat for
   *  the next claim. The confirmations are awaited together, so one that never answers costs its
   *  bound once per stop, and a seat that is not held is still released. */
  async releaseManagedAgents() {
    const failures = [];
    const stop = [];
    const seats = {};
    const confirmations = [];
    for (const a of [...this.agents.values()]) {
      if (this.hasHeldSeatRecord(a)) continue;
      if (this.isProcessBoundSeat(a)) {
        stop.push(a);
        continue;
      }
      let exited = false;
      try {
        exited = a.handle.status() === "exited";
      } catch {
      }
      if (exited) {
        stop.push(a);
        continue;
      }
      const reference = a.handle.reference;
      if (reference) {
        try {
          if (this.userMode) {
            writeSeatRecord(this.config.workspaceRoot, { version: "cotal-seat-record/v1", instanceId: this.managerInstanceId, crashes: a.restart?.crashes ?? [], lastStoppedAt: a.lastStoppedAt, ...a.handle.workReference ? launchEvidence(a.handle) : {}, agent: this.resumeEntryOf(a) });
            bindSeatEnding(seatEndingOf(a.handle), this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
          }
          writeReleasedSeatReference(this.config.workspaceRoot, this.config.space, a.name, { version: "cotal-released-seat/v1", lifecycleUid: a.lifecycleUid, kind: reference.kind, id: reference.id });
        } catch (e) {
          if (e instanceof HeldSeatRecordError) {
            reportHeldSeatRecord(this.state, e);
            continue;
          }
          console.error(`! ${a.name}: the released seat could not be recorded (${rejectionText(e)}); this stop retires it instead`);
          stop.push(a);
          continue;
        }
      }
      try {
        const confirm = a.handle.releaseConfirmed;
        if (typeof confirm === "function") {
          const name = a.name;
          confirmations.push(confirm.call(a.handle).then(
            (outcome) => {
              seats[name] = outcome.state === "held" ? "held" : outcome.state === "no-reply" ? "no reply" : "not held";
            },
            () => {
              seats[name] = "no reply";
            }
          ));
        } else {
          a.handle.release?.();
          seats[a.name] = "not held";
        }
        a.suppressCleanup = true;
        this.agents.delete(a.name);
      } catch (e) {
        failures.push(`${a.name}: ${rejectionText(e)}`);
      }
    }
    await Promise.all(confirmations);
    const words = Object.values(seats);
    if (words.length) {
      const count = (word) => words.filter((w) => w === word).length;
      console.error(`\u2022 manager: released ${words.length} seats: ${count("held")} held, ${count("not held")} not held, ${count("no reply")} no reply`);
    }
    this.lastRelease = { failures, stop, seats };
    return this.lastRelease;
  }
  /** Pre-check every live seat, release through {@link releaseManagedAgents}, and confirm every
   *  custodian answered `held`. On any other outcome, take released seats back under this Manager
   *  by the same per-seat claim adoption uses and answer `ok: false`. */
  async releaseCustodiedSeats() {
    const snapshot = [...this.agents.values()];
    if (snapshot.length === 0) {
      return { ok: true, counts: { held: 0, notHeld: 0, noReply: 0 }, words: [] };
    }
    for (const a of snapshot) {
      let exited = false;
      try {
        exited = a.handle.status() === "exited";
      } catch {
      }
      if (this.hasHeldSeatRecord(a) || this.isProcessBoundSeat(a) || a.handle.reference === void 0 || exited) {
        return {
          ok: false,
          counts: { held: 0, notHeld: snapshot.length, noReply: 0 },
          words: snapshot.map(() => "not held")
        };
      }
    }
    const report = await this.releaseManagedAgents();
    const words = Object.values(report.seats);
    const held = words.filter((w) => w === "held").length;
    const notHeld = words.filter((w) => w === "not held").length;
    const noReply = words.filter((w) => w === "no reply").length;
    const ok = report.failures.length === 0 && report.stop.length === 0 && words.length === snapshot.length && held === snapshot.length && notHeld === 0 && noReply === 0;
    if (!ok) await this.adoptReleasedSeats();
    return { ok, counts: { held, notHeld, noReply }, words };
  }
  /** Take back user-mode seats that outlived their Manager. A seat
   *  the runtime adopts is watched, and retired when that watch proves it gone. A seat the runtime
   *  has already reaped is retired now. Every other seat has its own backoff, which is slower after the
   *  service refused to validate it. A call during a scan joins it, and the directory is read once more after
   *  the call, except while a rate limit pauses every check. */
  adoptReleasedSeats(retrying = false) {
    if (this.adoptionScan) {
      this.adoptionRescan = true;
      return this.adoptionScan;
    }
    clearTimeout(this.adoptionRetryTimer);
    this.adoptionRetryTimer = void 0;
    this.adoptionScan = Promise.resolve().then(async () => {
      try {
        let next = await this.scanReleasedSeats(retrying);
        while (this.adoptionRescan) {
          this.adoptionRescan = false;
          next = await this.scanReleasedSeats(true);
        }
        if (Number.isFinite(next) && !this.adoptionRetryStopped) {
          this.adoptionRetryTimer = setTimeout(() => {
            this.adoptionRetryTimer = void 0;
            void this.adoptReleasedSeats(true).catch((e) => console.error(`! Released seat adoption: ${rejectionText(e)}`));
          }, Math.min(MAX_TIMER_MS, Math.max(1, next - Date.now())));
          this.adoptionRetryTimer.unref?.();
        }
      } finally {
        this.adoptionScan = void 0;
        this.adoptionRescan = false;
      }
    });
    return this.adoptionScan;
  }
  /** Try each released seat that is due. Returns when the next one is, or Infinity. */
  async scanReleasedSeats(quiet) {
    if (Date.now() < this.adoptionLimitUntil) return this.adoptionLimitUntil;
    let names, custody;
    try {
      names = releasedSeatNames(this.config.workspaceRoot, this.config.space);
      const hosted = this.runningTakeoverAvailable();
      custody = names.length || hosted ? custodyBySeatName(this.config.space, this.managerInstanceId) : /* @__PURE__ */ new Map();
      if (hosted) names = [.../* @__PURE__ */ new Set([...names, ...custody.keys()])].sort();
    } catch (e) {
      return this.failedAdoption("", "the released seats could not be listed", e);
    }
    for (const name of this.releasedAdoptions.keys()) {
      if (!names.includes(name)) this.releasedAdoptions.delete(name);
    }
    if (!names.length) {
      this.clearAdoptionLimit();
      return Infinity;
    }
    let next = Infinity;
    const start = this.adoptionLimitedAt === void 0 ? 0 : names.indexOf(this.adoptionLimitedAt) + 1;
    this.adoptionLimitedAt = void 0;
    for (const name of [...names.slice(start), ...names.slice(0, start)]) {
      try {
        const candidate = this.adoptionCandidate(name, custody.get(name) ?? []);
        if (!candidate) continue;
        if (this.deps.retirementPending(candidate.lifecycleUid)) {
          if (!candidate.running) next = Math.min(next, Date.now() + RELEASED_RETRY_STEPS_MS[0]);
          continue;
        }
        const key = JSON.stringify([candidate.lifecycleUid, candidate.reference.kind, candidate.reference.id]);
        let attempt = this.releasedAdoptions.get(name);
        if (attempt?.key !== key) {
          attempt = { key, retryAt: 0, failures: 0, refused: false };
          this.releasedAdoptions.set(name, attempt);
        }
        if (attempt.retryAt <= Date.now()) {
          const outcome = await this.adoptReleasedSeat(name, candidate, quiet);
          if (outcome === "done") {
            this.releasedAdoptions.delete(name);
            continue;
          }
          if (typeof outcome === "object") {
            const delay = retryDelay(RELEASED_LIMIT_STEPS_MS, this.adoptionLimitFailures++);
            this.adoptionLimitedAt = name;
            this.adoptionLimitUntil = Date.now() + Math.max(delay, outcome.limitedMs);
            return this.adoptionLimitUntil;
          }
          this.delayReleasedSeat(name, attempt, outcome !== "retry", outcome === "unknown");
        }
        next = Math.min(next, attempt.retryAt);
      } catch (e) {
        if (e instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, e);
        else next = Math.min(next, this.failedAdoption(name, `${name}: the released seat was not adopted`, e));
      }
    }
    this.clearAdoptionLimit();
    return next;
  }
  clearAdoptionLimit() {
    this.adoptionLimitFailures = 0;
    this.adoptionLimitUntil = 0;
    this.adoptionLimitedAt = void 0;
  }
  /** An unexpected error is tried again as an unanswered check is. Returns when. No seat has an empty name, so
   *  that one stands for the listing. */
  failedAdoption(name, what, e) {
    const attempt = this.releasedAdoptions.get(name) ?? { key: "", retryAt: 0, failures: 0, refused: false };
    this.releasedAdoptions.set(name, attempt);
    const error = rejectionText(e);
    if (attempt.error !== error) console.error(`! ${what}: ${error}`);
    attempt.error = error;
    if (attempt.retryAt <= Date.now()) this.delayReleasedSeat(name, attempt, false);
    return attempt.retryAt;
  }
  delayReleasedSeat(name, attempt, refused, unknown = false) {
    if (refused && !attempt.warned) {
      console.error(unknown ? `! ${name}: the space does not know this agent. The Manager left its process and record untouched and will check again less often. \`cotal spawn\` starts the agent again. \`cotal manager seats\` lists the earlier process, and \`cotal manager seats --stop-held <seat-id>\` ends it.` : `! ${name}: the service refused to validate the released agent. The Manager left its process and record untouched and will check again less often. Check this computer's sign-in and ask your space operator to check the agent's grant, then respawn it with \`cotal spawn\` if needed.`);
      attempt.warned = true;
    }
    if (attempt.refused !== refused) attempt.failures = 0;
    attempt.refused = refused;
    attempt.retryAt = Date.now() + retryDelay(refused ? RELEASED_REFUSAL_STEPS_MS : RELEASED_RETRY_STEPS_MS, attempt.failures++);
  }
  adoptionCandidate(name, custody) {
    const root = this.config.workspaceRoot, space = this.config.space;
    const released = readReleasedSeatReference(root, space, name, true);
    if (released) return { reference: { kind: released.kind, id: released.id }, lifecycleUid: released.lifecycleUid, custody };
    if (!this.runningTakeoverAvailable() || !custody.some((seat) => seat.lifecycleUid)) return;
    const record = readPrivateSeatRecord(root, space, name);
    if (!record || record.agent.name !== name || record.agent.space !== space || record.instanceId !== this.managerInstanceId) return;
    const running = runningCustody(record, custody);
    if (running) return { reference: { kind: "pty", id: running.id }, lifecycleUid: record.agent.identity.lifecycleUid, custody, running };
  }
  runningTakeoverAvailable() {
    return this.config.remoteAuthority !== void 0 && this.config.execution === "runtime" && this.deps.runtimeFor(void 0) instanceof HostedPtyRuntime;
  }
  async adoptReleasedSeat(name, candidate, quiet) {
    const { reference, running } = candidate;
    const { workspaceRoot: root, space } = this.config;
    if (running && !this.runningTakeoverAllowed()) return "done";
    const pointerRef = readReleasedSeatReference(root, space, name, true);
    if (!running && !pointerRef) return "done";
    if (pointerRef && (running || pointerRef.lifecycleUid !== candidate.lifecycleUid || pointerRef.kind !== reference.kind || pointerRef.id !== reference.id)) return "retry";
    if (this.deps.retirementPending(candidate.lifecycleUid)) return "retry";
    for (const seat of candidate.custody) {
      if (seat.id === reference.id) continue;
      reportHeldSeatRecord(this.state, new HeldSeatRecordError(recordPath(custodyRoot(), seat.id), "a stale custody record matches this seat name"));
    }
    const seatPath = seatRecordPath(root, space, name);
    const text = readOwnedPrivateFile(seatPath);
    if (text === void 0) {
      reportHeldSeatRecord(this.state, new HeldSeatRecordError(seatPath, "the seat record could not be read as an owner-private regular file"));
      return "retry";
    }
    const record = parseSeatRecordText(seatPath, space, name, text);
    const identity = record.agent.identity;
    if (identity.mode !== "user") return "done";
    if (identity.lifecycleUid !== candidate.lifecycleUid) {
      if (!quiet) console.error(`! ${name}: custody record and seat record disagree on space, instance, or lifecycle; leaving the seat untouched`);
      return "done";
    }
    if (record.instanceId !== this.managerInstanceId || record.agent.space !== this.config.space || record.agent.name !== name) {
      if (!quiet) console.error(`! ${name}: custody record and seat record disagree on space, instance, or lifecycle; leaving the seat untouched`);
      return "done";
    }
    if (record.state === "asleep" || record.state === "waking") return "done";
    const hostRefusal = processHostRefusal({ host: record.launchHost });
    if (hostRefusal) {
      reportHeldSeatRecord(this.state, new HeldSeatRecordError(seatPath, hostRefusal));
      return record.state === "ended" ? "retry" : "done";
    }
    if (record.state === "ended") return pointerRef ? this.retireEndedRelease(record, identity, pointerRef, seatPath) : "done";
    return this.adoptLiveReleasedSeat(record, identity, reference, seatPath, quiet, running, text);
  }
  async adoptLiveReleasedSeat(record, identity, reference, seatPath, quiet, running, text) {
    const { name } = record.agent;
    if (record.version === "cotal-seat-record/v2")
      checkV2SeatRecordLaunch(seatPath, record, identity.lifecycleUid);
    const integrityError = this.inventoryIntegrityError(record.agent);
    if (integrityError) {
      if (!quiet) console.error(`! ${name}: the released seat's record was not adopted: ${integrityError}`);
      return "retry";
    }
    let refused;
    let current = record;
    try {
      const { access, role } = await (running ? withTimeout(
        this.validateRetainedAuthority(record.agent, "adopt-running"),
        8e3,
        "the sign-in service did not confirm the retained agent"
      ) : this.validateRetainedAuthority(record.agent, "adopt-running"));
      current = { ...record, agent: { ...record.agent, role: role || void 0, launch: { ...record.agent.launch, ...access } } };
    } catch (e) {
      const answer = e instanceof Error && e.cause instanceof RetainedAgentRefusalError ? e.cause : e;
      if (!(answer instanceof RetainedAgentRefusalError)) return retainedRetry(e, this.config.space);
      if (answer.reason === "unknown-lifecycle") return "unknown";
      refused = answer;
      if (!this.deps.serveBound()) return "retry";
      console.error(`! ${name}: the released seat's lifecycle was refused (${refused.reason}); stopping it`);
    }
    const held = this.agents.get(name);
    if (held && !(refused && held.lifecycleUid !== identity.lifecycleUid)) return "done";
    const runtime = await this.deps.recordedRuntime(reference.kind);
    if (typeof runtime.adopt !== "function" || reference.kind !== runtime.kind) return "done";
    if (running) return this.takeBackRunningSeat(runtime, current, identity, running, text, refused?.reason);
    const stop = refused ? "none" : this.recordedStop(name, identity.lifecycleUid, reference);
    if (stop === "unsettled") return "retry";
    const end = refused?.reason ?? (stop === "final" ? "stop-asked" : void 0);
    let handle;
    try {
      handle = await runtime.adopt(reference);
    } catch (e) {
      if (!await custodianProvedGoneOrExited(reference)) {
        if (!quiet) console.error(`! ${name}: the released seat was not adopted (${rejectionText(e)}); leaving its record for a later start`);
        return "retry";
      }
      const exited = observedCustodyExit(reference, { name, space: this.config.space, instanceId: this.managerInstanceId });
      if (!end && current.launchBoot && await (exited ? this.deps.keepAdoptedExit(current, exited) : this.deps.recoverStoppedLaunch(current))) return "done";
      try {
        const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, name, this.managerInstanceId, identity.lifecycleUid);
        const note = exited ? EndingNote.alreadyEnded() : ending ? EndingNote.requested(ending.target, "released-custody-reap") : EndingNote.unrecordedRequest();
        await requireRuntimeReap(runtime, reference, note);
      } catch {
        return "retry";
      }
      console.error(`! ${name}: the released seat is gone (${rejectionText(e)}); retiring its lifecycle`);
      handle = {
        name,
        kind: runtime.kind,
        reference: { kind: runtime.kind, id: reference.id },
        status: () => "exited",
        stop: () => {
        },
        interrupt: () => {
        },
        waitForExit: () => Promise.resolve(),
        attach: () => {
          throw new Error(`released seat ${name} has exited`);
        }
      };
    }
    if (!end && current.launchBoot && handle.status() === "exited" && await this.deps.keepAdoptedExit(current, handle)) return "done";
    return this.finishReleasedSeatAdoption(current, identity, handle, end);
  }
  /** Whether a seat's stop was meant for good. It is asked before the seat is claimed. The note of any other stop, such as
   *  a sleep that did not complete, is reopened, so its agent is taken back like one that nobody stopped. */
  recordedStop(name, lifecycleUid, reference) {
    const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, name, this.managerInstanceId, lifecycleUid);
    if (custodyStopWasRequested(reference) || ending && stoppedForGood(ending.row)) return "final";
    if (ending?.row.state !== "requested") return "none";
    return reopenSeatEnding(ending.target) ? "none" : "unsettled";
  }
  retireEndedRelease(record, identity, pointer, seatPath) {
    const { workspaceRoot, space } = this.config;
    const { name } = record.agent;
    const refusal = releasedCustodyRefusal(pointer, record);
    if (refusal) {
      reportHeldSeatRecord(this.state, new HeldSeatRecordError(seatPath, refusal));
      return "retry";
    }
    const target = {
      name,
      id: principalKey(identity.owner, identity.actor).key,
      lifecycleUid: identity.lifecycleUid,
      userOwner: identity.owner,
      provedReleasedSeat: pointer,
      launch: { allowSubscribe: record.agent.launch.allowSubscribe }
    };
    if (!this.deps.recordPendingRetirement(target, true)) return "retry";
    removeProvedReleasedSeatReference(workspaceRoot, space, name, pointer);
    return "done";
  }
  async takeBackRunningSeat(runtime, current, identity, running, text, refused) {
    if (!(runtime instanceof HostedPtyRuntime) || !this.runningTakeoverAllowed()) return "done";
    const { workspaceRoot: root, space } = this.config;
    const { name } = current.agent;
    if (!realDirNoSymlink(root, ".cotal", "seat-records", space)) return "done";
    const path = seatRecordPath(root, space, name);
    const pointer = releasedSeatReferencePath(root, space, name);
    const pointerStillAbsent = () => lstatSync(pointer, { throwIfNoEntry: false }) === void 0;
    const exactCustody = () => {
      const observed = runningCustody(current, custodyBySeatName(space, this.managerInstanceId).get(name) ?? []);
      return observed?.id === running.id && observed.custodianPid === running.custodianPid && observed.custodianStart === running.custodianStart && observed.token === running.token;
    };
    if (readOwnedPrivateFile(path) !== text || this.deps.retirementPending(identity.lifecycleUid) || !exactCustody() || !pointerStillAbsent()) return "retry";
    if (!refused && this.recordedStop(name, identity.lifecycleUid, { kind: "pty", id: running.id }) === "unsettled") return "retry";
    const handle = await runtime.claimRunning(running);
    let superseded = false;
    const unsubscribe = handle.onSuperseded(() => {
      superseded = true;
    });
    try {
      return await this.finishReleasedSeatAdoption(current, identity, handle, refused, () => {
        if (superseded || !this.runningTakeoverAllowed() || this.deps.retirementPending(identity.lifecycleUid) || this.agents.has(name)) return false;
        return handle.status() === "running" && exactCustody() && Boolean(realDirNoSymlink(root, ".cotal", "seat-records", space)) && pointerStillAbsent() && readOwnedPrivateFile(path) === text;
      });
    } finally {
      unsubscribe();
      if (this.agents.get(name)?.handle !== handle) handle.close();
    }
  }
  runningTakeoverAllowed() {
    return !this.adoptionRetryStopped && !this.config.shutdownReadiness.signal.aborted && this.maintenanceState === "active";
  }
  async finishReleasedSeatAdoption(record, identity, handle, end, canPlace) {
    const { name, launch } = record.agent;
    const root = this.config.workspaceRoot, space = this.config.space;
    const adoptedControl = end ? void 0 : await adoptRetainedControlEndpoint({
      root: this.config.workspaceRoot,
      space: this.config.space,
      name,
      lifecycleUid: identity.lifecycleUid,
      instanceId: this.managerInstanceId,
      expectedSessionId: launch.sessionId
    });
    if (canPlace && !canPlace()) return "done";
    const currentEnding = matchingSeatEnding(root, space, name, this.managerInstanceId, identity.lifecycleUid);
    const stopNoted = currentEnding?.row.state === "requested";
    if (stopNoted && canPlace) {
      stopSeatRun(handle, EndingNote.requested(currentEnding.target, "takeover-stop"), true);
      await this.awaitHandleExit(handle);
      return "done";
    }
    if (canPlace && currentEnding && currentEnding.row.state !== "running") return "done";
    const controlPath = agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, name, identity.lifecycleUid).control;
    const agent = {
      name,
      ...record.agent.displayName !== void 0 ? { displayName: record.agent.displayName } : {},
      role: record.agent.role,
      agent: launch.connector,
      id: principalKey(identity.owner, identity.actor).key,
      lifecycleUid: identity.lifecycleUid,
      userOwner: identity.owner,
      secretPaths: {
        actorToken: identity.actorToken.path,
        sentinelCreds: identity.sentinelCredential.path,
        control: controlPath,
        health: identity.health.path
      },
      spawner: record.agent.spawner,
      spawnerLifecycleUid: record.agent.spawnerLifecycleUid,
      authorityParent: record.agent.authorityParent,
      startedAt: Date.parse(record.agent.startedAt) || Date.now(),
      lastStoppedAt: record.lastStoppedAt,
      handle,
      ...adoptedControl ? { control: adoptedControl.control } : {},
      ...adoptedControl && launch.sessionId && launch.sessionStatePath ? { adoptedSessionStatePath: launch.sessionStatePath } : {},
      launch: {
        source: launch.source,
        runtime: launch.runtime,
        ...launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true } : {},
        cwd: launch.cwd,
        model: launch.model,
        variant: launch.variant,
        modes: launch.modes,
        prompt: launch.prompt,
        ...retainedAccess(launch),
        ...launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(launch.endpoints) } : {},
        events: launch.events,
        eventPayloads: this.config.eventPayloadsWithheld ? false : launch.eventPayloads,
        ...optInLaunchFields(launch),
        shareTools: launch.shareTools,
        forkSource: launch.forkSource,
        ...launch.resumed ? { resumed: launch.resumed } : {},
        sessionId: launch.sessionId,
        seatMode: launch.seatMode,
        unresolvedLaunchOptionKeys: launch.unresolvedLaunchOptionKeys,
        ...recordedKeptLaunch(this.config.workspaceRoot, this.managerInstanceId, record.agent)
      }
    };
    const ending = stopNoted || currentEnding?.row.state === "running" ? currentEnding?.target : handle.status() === "running" && !currentEnding ? beginSeatEnding(root, space, this.managerInstanceId, identity.lifecycleUid, false) : void 0;
    trackSeatEnding(handle, ending);
    if (end) return this.endSeatForGood(agent, end);
    this.agents.set(name, agent);
    const { state: _state, ...live } = record;
    try {
      writeSeatRecord(root, { ...live, version: "cotal-seat-record/v1" });
      bindSeatEnding(ending, root, space, name, identity.lifecycleUid);
    } catch (error) {
      if (error instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, error);
      else console.error(`! ${name}: its adopted seat record could not be refreshed (${rejectionText(error)})`);
    }
    if (record.launchBoot) this.deps.watchAdoptedExit(agent, record);
    else this.watchExit(agent);
    if (agent.control) {
      void triggerLiveConnectorMove({
        ep: this.ep,
        agents: this.agents,
        managerInstanceId: this.managerInstanceId,
        expectedGeneration: this.config.expectedConnectorGeneration,
        agent
      });
    }
    return "done";
  }
  /** End a released seat whose lifecycle the service refused for good, or whose stop was asked for while no Manager
   *  held it. It is never listed as an agent of this Manager. Until its exit is proved both of its records stay, so
   *  the next check finds the same seat again. After that nothing is left to check. */
  async endSeatForGood(a, reason) {
    const seat = reason === "stop-asked" ? "stopped seat" : "refused seat";
    const unstopped = this.stopHandle(a, true, { kind: "stopped-shutdown" });
    try {
      if (unstopped !== void 0) throw new Error(unstopped);
      await this.awaitHandleExit(a.handle);
    } catch (e) {
      a.handle.release?.();
      console.error(`! ${a.name}: the ${seat}'s exit is not proved (${rejectionText(e)}); its record stays and the Manager tries again`);
      return "retry";
    }
    const target = this.parts.seatStop.teardownTarget(a);
    const owed = reason === "stop-asked" || reason === "revoked";
    if (!owed || this.deps.recordPendingRetirement(target, true)) this.dropSeatRecord(a);
    this.logSeatReaped(a, { kind: "stopped-shutdown" });
    if (keepsLaunchFile(a.launch)) this.dropInlineSnapshot(a.name, a.lifecycleUid, a.launch);
    removeSeatStore(this.config.workspaceRoot, a.lifecycleUid);
    const unshredded = [];
    await this.deps.shredUserSecrets(unshredded, a.secretPaths ?? {});
    const failure = await this.deprovision(target).then(() => void 0, rejectionText);
    const left = [unshredded.length ? describeCleanupFailures(unshredded) : void 0, failure].filter(Boolean).join("; ");
    if (left)
      console.error(`! ${a.name}: the ${seat} ended, but the cleanup of its lifecycle ${a.lifecycleUid} did not finish (${left}); it is ${owed ? "" : "not "}tried again`);
    return "done";
  }
}
export {
  Preservation,
  preservationDeps,
  preservationOf
};
