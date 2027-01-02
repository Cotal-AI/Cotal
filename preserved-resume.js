import { buildExecutionLaunch, buildManagedLaunch } from "./execution-connector.js";
import { copyPersonaEndpoints, DEV_OWNER, discardLaunchArtifacts, EpEnvelopeError, identityFromCreds, idFromCreds, intersectReadLists, isDelegableCapability, loadCotalConfig, modelPolicyEnv, parsePrincipalKey, principalKey, rejectionText, resolveAuthProvider, SpawnRefused } from "@cotal-ai/core";
import { agentCredsDir, agentLifecycleSecretFilePaths, agentSecretFilePaths, agentSecretKeyForFile, bearerEntryArgv, isTrustedProject, prepareSeatSkills, previewSeatSkills, userAuthStateDir, decideLaunchConsent } from "@cotal-ai/workspace";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { decideFullAccess } from "./full-access.js";
import { attestLaunchOwner } from "./launch-owner-match.js";
import { otherPerson } from "./other-person.js";
import { checkSeatRecordLaunch, HeldSeatRecordError, parseResumeCommitArgs, parseResumeControlArgs, parseResumeFinalizeArgs, reportHeldSeatRecord, writeSeatRecord } from "./resume.js";
import { beforeWorkScopeLaunch } from "./runtime/work-scope.js";
import { EndingNote } from "@cotal-ai/seat";
import { beginSeatEnding, bindSeatEnding, matchingSeatEnding, runEnding } from "./seat-ending.js";
import { launchEvidence } from "./runtime/stopped-processes.js";
import { seatModeRefusal } from "./harness-sessions.js";
import { reopensStoppedRun } from "./seat-custody.js";
import { requireRuntimeReap } from "./runtime/index.js";
import { launchFixedOptions, optInLaunchFields } from "./harness-resolution.js";
import { readRetainedSource } from "./retained-source.js";
import { keptOptionsFile, withoutKeptOptions } from "./kept-launch-options.js";
import { claudePermissionModePath } from "./launch.js";
import { retainedAccess } from "./retained-access.js";
import { foreignEventChannels } from "./seat-launch.js";
import { ownedBySibling } from "./static-lifecycle.js";
function localUserAgentScope(capabilities = []) {
  return capabilities.filter(isDelegableCapability);
}
class ChangedRetainedAuthority extends Error {
}
const LATE_JOIN_POLL_MS = 1e3;
const ORPHAN_PRESENCE_CLEAR_MS = 2e4;
function resumeOwner(entry) {
  return entry.identity.mode === "user" ? entry.identity.owner : DEV_OWNER;
}
function preservedResumeDeps(m) {
  return {
    agents: () => m["agents"],
    ep: () => m["ep"],
    namesCapacity: () => m["namesCapacity"],
    resumeDurableCommitToken: () => m["resumeDurableCommitToken"],
    setResumeDurableCommitToken: (value) => {
      m["resumeDurableCommitToken"] = value;
    },
    resumeRequired: () => m["resumeRequired"],
    setResumeRequired: (value) => {
      m["resumeRequired"] = value;
    },
    retirement: () => m["retirement"],
    sleep: () => m["sleepComponent"],
    abortPreservation: (...args) => m["abortPreservation"](...args),
    armSessionRecovery: (...args) => m["armSessionRecovery"](...args),
    awaitHandleExit: (...args) => m["awaitHandleExit"](...args),
    awaitReadiness: (...args) => m["awaitReadiness"](...args),
    beginLifecycle: (...args) => m["beginLifecycle"](...args),
    assertPlacementAllowed: (name, spec) => m["seatCustody"].assertPlacementAllowed({ name, spec }),
    capabilityRefusal: (...args) => m["capabilityRefusal"](...args),
    commitPreservation: (...args) => m["commitPreservation"](...args),
    eventsRefusal: (...args) => m["eventsRefusal"](...args),
    executionRefusal: (...args) => m["executionRefusal"](...args),
    forkProvenance: (...args) => m["forkProvenance"](...args),
    freeSlot: (...args) => m["freeSlot"](...args),
    hostLaunchFields: (...args) => m["hostLaunchFields"](...args),
    fullAccess: (connector, launch, preflight) => decideFullAccess(m, connector, launch, { caller: void 0, preflight }),
    inventoryReferenceError: (...args) => m["inventoryReferenceError"](...args),
    loadSeatRuntime: (...args) => m["loadSeatRuntime"](...args),
    maintenanceError: (...args) => m["maintenanceError"](...args),
    managedPrincipal: (...args) => m["managedPrincipal"](...args),
    nameError: (...args) => m["nameError"](...args),
    preparePreservation: (...args) => m["preparePreservation"](...args),
    probeStaticCredential: (...args) => m["probeStaticCredential"](...args),
    readManagedSession: (...args) => m["readManagedSession"](...args),
    readStaticReconcileSlot: (...args) => m["readStaticReconcileSlot"](...args),
    readerRemedy: (...args) => m["readerRemedy"](...args),
    reconcileStaticLifecycles: (...args) => m["reconcileStaticLifecycles"](...args),
    recordContinuity: (...args) => m["recordContinuity"](...args),
    recordContinuityAtStop: (...args) => m["recordContinuityAtStop"](...args),
    recordSlotCustody: (...args) => m["recordSlotCustody"](...args),
    recordedRuntime: (...args) => m["recordedRuntime"](...args),
    recordSlotRuntime: (...args) => m["recordSlotRuntime"](...args),
    dropSeatRecord: (...args) => m["dropSeatRecord"](...args),
    refreshSeatRecord: (...args) => m["refreshSeatRecord"](...args),
    reserveCustody: (...args) => m["reserveCustody"](...args),
    resolveConnector: (...args) => m["resolveConnector"](...args),
    retainedSessionId: (...args) => m["retainedSessionId"](...args),
    runtimeFor: (...args) => m["runtimeFor"](...args),
    spawnCustodied: (...args) => m["spawnCustodied"](...args),
    stopHandle: (...args) => m["stopHandle"](...args),
    watchExit: (...args) => m["watchExit"](...args)
  };
}
class PreservedResume {
  constructor(config, deps, parts, state) {
    this.config = config;
    this.deps = deps;
    this.parts = parts;
    this.state = state;
  }
  config;
  deps;
  parts;
  state;
  preservationExitProved = false;
  // The Manager members these bodies read, under their Manager names. Each reads through its dep at
  // use, so a field the Manager assigns later is current and a method a test replaces on the Manager
  // is the one that runs.
  get agents() {
    return this.deps.agents();
  }
  get auth() {
    return this.state.auth;
  }
  get ep() {
    return this.deps.ep();
  }
  get managerInstanceId() {
    return this.state.managerInstanceId;
  }
  get namesCapacity() {
    return this.deps.namesCapacity();
  }
  get remoteAuthority() {
    return this.config.remoteAuthority;
  }
  get resumeDurableCommitToken() {
    return this.deps.resumeDurableCommitToken();
  }
  set resumeDurableCommitToken(value) {
    this.deps.setResumeDurableCommitToken(value);
  }
  get resumeRequired() {
    return this.deps.resumeRequired();
  }
  set resumeRequired(value) {
    this.deps.setResumeRequired(value);
  }
  get retirement() {
    return this.deps.retirement();
  }
  get userMode() {
    return this.state.userMode;
  }
  abortPreservation(...args) {
    return this.deps.abortPreservation(...args);
  }
  armSessionRecovery(...args) {
    return this.deps.armSessionRecovery(...args);
  }
  awaitHandleExit(...args) {
    return this.deps.awaitHandleExit(...args);
  }
  awaitReadiness(...args) {
    return this.deps.awaitReadiness(...args);
  }
  beginLifecycle(...args) {
    return this.deps.beginLifecycle(...args);
  }
  capabilityRefusal(...args) {
    return this.deps.capabilityRefusal(...args);
  }
  commitPreservation(...args) {
    return this.deps.commitPreservation(...args);
  }
  eventsRefusal(...args) {
    return this.deps.eventsRefusal(...args);
  }
  executionRefusal(...args) {
    return this.deps.executionRefusal(...args);
  }
  forkProvenance(...args) {
    return this.deps.forkProvenance(...args);
  }
  freeSlot(...args) {
    return this.deps.freeSlot(...args);
  }
  hostLaunchFields(...args) {
    return this.deps.hostLaunchFields(...args);
  }
  inventoryReferenceError(...args) {
    return this.deps.inventoryReferenceError(...args);
  }
  loadSeatRuntime(...args) {
    return this.deps.loadSeatRuntime(...args);
  }
  maintenanceError(...args) {
    return this.deps.maintenanceError(...args);
  }
  managedPrincipal(...args) {
    return this.deps.managedPrincipal(...args);
  }
  nameError(...args) {
    return this.deps.nameError(...args);
  }
  preparePreservation(...args) {
    return this.deps.preparePreservation(...args);
  }
  probeStaticCredential(...args) {
    return this.deps.probeStaticCredential(...args);
  }
  readManagedSession(...args) {
    return this.deps.readManagedSession(...args);
  }
  readStaticReconcileSlot(...args) {
    return this.deps.readStaticReconcileSlot(...args);
  }
  readerRemedy(...args) {
    return this.deps.readerRemedy(...args);
  }
  reconcileStaticLifecycles(...args) {
    return this.deps.reconcileStaticLifecycles(...args);
  }
  recordContinuity(...args) {
    return this.deps.recordContinuity(...args);
  }
  recordContinuityAtStop(...args) {
    return this.deps.recordContinuityAtStop(...args);
  }
  recordSlotCustody(...args) {
    return this.deps.recordSlotCustody(...args);
  }
  recordSlotRuntime(...args) {
    return this.deps.recordSlotRuntime(...args);
  }
  dropSeatRecord(...args) {
    return this.deps.dropSeatRecord(...args);
  }
  refreshSeatRecord(...args) {
    return this.deps.refreshSeatRecord(...args);
  }
  reserveCustody(...args) {
    return this.deps.reserveCustody(...args);
  }
  resolveConnector(...args) {
    return this.deps.resolveConnector(...args);
  }
  retainedSessionId(...args) {
    return this.deps.retainedSessionId(...args);
  }
  runtimeFor(...args) {
    return this.deps.runtimeFor(...args);
  }
  spawnCustodied(...args) {
    return this.deps.spawnCustodied(...args);
  }
  stopHandle(...args) {
    return this.deps.stopHandle(...args);
  }
  watchExit(...args) {
    return this.deps.watchExit(...args);
  }
  resumeCommitted = false;
  resumeFinalized = false;
  resumeInventory;
  resumeCommitTask;
  resumeInventoryDigest;
  resumeTask;
  resumeResult;
  resumedAgentNames = /* @__PURE__ */ new Set();
  resumeAwaitingCommit = false;
  resumeEntry(a, backfillFloor) {
    this.recordContinuityAtStop(a, "preservation");
    return withoutKeptOptions(this.config.workspaceRoot, this.resumeEntryOf(a, backfillFloor));
  }
  /** The resume entry of one live seat, with no side effect: a preservation cut and a supervised
   *  seat's record both build it. The entry is its own copy, so a caller's write to the plan it was
   *  handed cannot change the launch the manager keeps supervising (#3241). */
  resumeEntryOf(a, backfillFloor, sessionId) {
    const sessionStatePath = a.restart?.sessionStatePath ?? a.adoptedSessionStatePath;
    const principal = a.userOwner ? parsePrincipalKey(a.id) : { owner: DEV_OWNER, actor: a.id };
    if (!principal) throw new Error(`managed agent ${a.name} has an invalid principal ${a.id}`);
    const files = a.secretPaths;
    const identity = a.userOwner ? (() => {
      if (!files?.actorToken || !files.sentinelCreds || !files.health)
        throw new Error(`managed agent ${a.name} is user-mode but its secret-family paths were not recorded`);
      return {
        mode: "user",
        owner: principal.owner,
        actor: principal.actor,
        lifecycleUid: a.lifecycleUid,
        actorToken: { kind: "file", path: files.actorToken, sha256: this.parts.preservation.fileDigestOrEmpty(files.actorToken) },
        sentinelCredential: { kind: "file", path: files.sentinelCreds, sha256: this.parts.preservation.fileDigestOrEmpty(files.sentinelCreds) },
        health: { kind: "file", path: files.health }
      };
    })() : this.auth ? (() => {
      if (!files?.creds)
        throw new Error(`managed agent ${a.name} is static-auth but its credential path was not recorded`);
      return { mode: "static", id: principal.actor, lifecycleUid: a.lifecycleUid, credential: { kind: "file", path: files.creds, sha256: this.parts.preservation.fileDigestOrEmpty(files.creds) }, ...a.issued ? { issued: a.issued } : {} };
    })() : { mode: "open", id: principal.actor, lifecycleUid: a.lifecycleUid };
    const dependencies = [a.launch.source.configPath];
    if (a.launch.source.kind === "manifest" && a.launch.source.runId)
      dependencies.unshift(join(this.config.workspaceRoot, ".cotal", "run", `${a.launch.source.runId}.json`));
    if (a.launch.claudePermissionMode) dependencies.push(claudePermissionModePath(this.config.workspaceRoot, a.lifecycleUid, a.launch.claudePermissionMode));
    dependencies.push(...keptOptionsFile(this.config.workspaceRoot, this.managerInstanceId, a));
    return structuredClone({
      space: this.config.space,
      name: a.name,
      ...a.displayName !== void 0 ? { displayName: a.displayName } : {},
      role: a.role,
      identity,
      launch: {
        connector: a.agent,
        ...a.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true } : {},
        runtime: a.handle.kind,
        cwd: a.launch.cwd,
        source: a.launch.source,
        model: a.launch.model,
        variant: a.launch.variant,
        ...a.launch.modes ? { modes: a.launch.modes } : {},
        subscribe: a.launch.subscribe,
        allowSubscribe: a.launch.allowSubscribe,
        allowPublish: a.launch.allowPublish,
        capabilities: a.launch.capabilities,
        ...a.launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(a.launch.endpoints) } : {},
        events: a.launch.events,
        eventPayloads: a.launch.eventPayloads,
        ...optInLaunchFields(a.launch),
        shareTools: a.launch.shareTools,
        forkSource: a.launch.forkSource,
        ...this.forkProvenance(a) ? { resumed: this.forkProvenance(a) } : {},
        // A supervised seat whose connector keeps no session state is armed with no state file to read.
        sessionId: sessionId ?? ((a.restart?.armed || a.adoptedSessionStatePath) && sessionStatePath ? this.readManagedSession(a) : a.launch.sessionId),
        // Additive and only when the connector supplied one. A seat with no pointer records no
        // field, which is what keeps an older inventory and a fresh one the same document shape.
        ...sessionStatePath ? { sessionStatePath } : {},
        seatMode: a.launch.seatMode,
        unresolvedLaunchOptionKeys: a.launch.unresolvedLaunchOptionKeys
      },
      dependencies,
      spawner: a.spawner,
      spawnerLifecycleUid: a.spawnerLifecycleUid,
      authorityParent: a.authorityParent,
      startedAt: new Date(a.startedAt).toISOString(),
      ...backfillFloor !== void 0 ? { backfillFloor } : {}
    });
  }
  async opFinalizeResume(rawArgs) {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    {
      let args;
      try {
        args = parseResumeFinalizeArgs(rawArgs);
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
      if (!this.config.resumeAttemptId || this.config.resumeAttemptId !== args.attemptId)
        return { ok: false, error: `manager expects resume attempt ${this.config.resumeAttemptId ?? "<none>"}, not ${args.attemptId}` };
      if (!this.resumeCommitted || !this.resumeDurableCommitToken)
        return { ok: false, error: `resume attempt ${args.attemptId} has no successful commit to finalize` };
      if (this.resumeDurableCommitToken !== args.durableCommitToken)
        return { ok: false, error: `resume attempt ${args.attemptId} durable commit token does not match` };
      if (this.resumeFinalized) return { ok: true, data: { attemptId: args.attemptId, state: "active" } };
      const inventory = this.resumeInventory;
      if (!inventory)
        return { ok: false, error: `resume attempt ${args.attemptId} has no bound inventory` };
      let inactive;
      try {
        inactive = this.resumeLivenessErrors(inventory, this.ep.getRoster());
      } catch (e) {
        return { ok: false, error: `resume attempt ${args.attemptId} cannot verify live principals at finalize: ${rejectionText(e)}` };
      }
      if (inactive.length)
        return { ok: false, error: `resume attempt ${args.attemptId} is not live at finalize: ${inactive.join("; ")}` };
      for (const entry of this.resumeInventory?.agents ?? []) {
        const managed = this.agents.get(entry.name);
        if (managed) managed.suppressCleanup = false;
      }
      if (this.auth && !this.userMode)
        await this.reconcileStaticLifecycles(true).catch((e) => console.error(`! post-resume static reconcile: ${rejectionText(e)} - no per-alias retry could be planned; a later manager start re-reads unfinished durable terminals`));
      this.resumeFinalized = true;
      this.resumeRequired = false;
      return { ok: true, data: { attemptId: args.attemptId, state: "active" } };
    }
  }
  async opCommitResume(rawArgs) {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    {
      let attemptId;
      try {
        attemptId = parseResumeCommitArgs(rawArgs).attemptId;
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
      if (!this.config.resumeAttemptId || this.config.resumeAttemptId !== attemptId)
        return { ok: false, error: `manager expects resume attempt ${this.config.resumeAttemptId ?? "<none>"}, not ${attemptId}` };
      if (this.resumeCommitted)
        return {
          ok: true,
          data: {
            attemptId,
            state: this.resumeFinalized ? "active" : "awaitingFinalize",
            durableCommitToken: this.resumeDurableCommitToken
          }
        };
      if (this.resumeCommitTask) return this.resumeCommitTask;
      const task = this.commitResumeActivation(attemptId);
      this.resumeCommitTask = task;
      try {
        return await task;
      } finally {
        if (this.resumeCommitTask === task) this.resumeCommitTask = void 0;
      }
    }
  }
  async opResumePreserved(rawArgs) {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    {
      try {
        const args = parseResumeControlArgs(rawArgs);
        const inventoryDigest = createHash("sha256").update(JSON.stringify(args.inventory)).digest("hex");
        if (!this.config.resumeAttemptId)
          return { ok: false, error: "resumePreserved requires a manager started with --resume-attempt" };
        if (this.config.resumeAttemptId !== args.attemptId)
          return { ok: false, error: `manager expects resume attempt ${this.config.resumeAttemptId}, not ${args.attemptId}` };
        if (this.resumeInventoryDigest && this.resumeInventoryDigest !== inventoryDigest)
          return { ok: false, error: `resume attempt ${args.attemptId} is already bound to a different inventory` };
        if (!this.resumeInventoryDigest) {
          this.resumeInventoryDigest = inventoryDigest;
          this.resumeInventory = args.inventory;
        }
        if (!this.resumeTask && !this.resumeResult) {
          this.resumeTask = this.resumePreserved(args.inventory).then((result2) => {
            if (result2.ok || this.resumedAgentNames.size > 0) this.resumeResult = result2;
            if (result2.ok) {
              const resumed = new Set(result2.agents.filter(({ reply }) => reply.ok).map(({ name }) => name));
              this.resumeInventory = { ...args.inventory, agents: args.inventory.agents.filter((entry) => resumed.has(entry.name)) };
            }
            return result2;
          }).finally(() => {
            this.resumeTask = void 0;
          });
        }
        const result = this.resumeResult ?? await this.resumeTask;
        const data = { attemptId: args.attemptId, state: result.ok ? "awaitingCommit" : "degraded", ...result };
        return result.ok ? { ok: true, data } : { ok: false, data, error: result.error ?? "retained-agent resume failed" };
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
    }
  }
  async opPreservationCtl(op, rawArgs) {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    if (this.resumeRequired) return { ok: false, error: this.maintenanceError() };
    const attemptId = String(rawArgs?.attemptId ?? "").trim();
    if (!attemptId) return { ok: false, error: `${op} requires attemptId` };
    try {
      if (op === "abortPreservation") {
        this.abortPreservation(attemptId);
        return { ok: true, data: { attemptId, state: "active" } };
      }
      const result = op === "preparePreservation" ? { ...await this.preparePreservation(attemptId, rawArgs.resumeVersion === 3), asleep: this.deps.sleep().heldPrincipals() } : await this.commitPreservation(attemptId);
      return result.ok ? { ok: true, data: result } : {
        ok: false,
        data: result,
        error: `preservation incomplete: ${result.failures.map((f) => `${f.name}: ${f.error}`).join("; ")}`
      };
    } catch (e) {
      return { ok: false, error: rejectionText(e) };
    }
  }
  async commitResumeActivation(attemptId) {
    if (!this.resumeAwaitingCommit || !this.resumeResult?.ok)
      return { ok: false, error: `resume attempt ${attemptId} has no successful activation to commit` };
    const inventory = this.resumeInventory;
    if (!inventory)
      return { ok: false, error: `resume attempt ${attemptId} has no bound inventory` };
    const authority = await Promise.all(inventory.agents.map(async (entry) => {
      try {
        await this.validateRetainedAuthority(entry);
        return void 0;
      } catch (e) {
        return `${entry.name}: ${rejectionText(e)}`;
      }
    }));
    const drift = authority.filter((error) => error !== void 0);
    if (drift.length)
      return { ok: false, error: `resume attempt ${attemptId} retained authority changed before commit: ${drift.join("; ")}` };
    let inactive;
    try {
      inactive = this.resumeLivenessErrors(inventory, this.ep.getRoster());
    } catch (e) {
      return { ok: false, error: `resume attempt ${attemptId} cannot verify live principals: ${rejectionText(e)}` };
    }
    if (inactive.length)
      return { ok: false, error: `resume attempt ${attemptId} is not live at commit: ${inactive.join("; ")}` };
    this.resumeAwaitingCommit = false;
    this.resumeCommitted = true;
    this.resumeDurableCommitToken ??= randomBytes(32).toString("hex");
    return {
      ok: true,
      data: { attemptId, state: "awaitingFinalize", durableCommitToken: this.resumeDurableCommitToken }
    };
  }
  resumeLivenessErrors(inventory, roster) {
    const inactive = [];
    const expectedNames = new Set(inventory.agents.map((entry) => entry.name));
    for (const name of this.resumedAgentNames)
      if (!expectedNames.has(name)) inactive.push(`${name} is not part of the bound inventory`);
    for (const entry of inventory.agents) {
      const managed = this.agents.get(entry.name);
      if (!managed) {
        inactive.push(`${entry.name} is no longer managed`);
        continue;
      }
      const expectedId = entry.identity.mode === "user" ? principalKey(entry.identity.owner, entry.identity.actor).key : entry.identity.id;
      const expectedPrincipal = entry.identity.mode === "user" ? expectedId : principalKey(DEV_OWNER, entry.identity.id).key;
      if (managed.id !== expectedId || this.managedPrincipal(managed) !== expectedPrincipal) {
        inactive.push(`${entry.name} no longer holds retained principal ${expectedPrincipal}`);
        continue;
      }
      if (managed.lifecycleUid !== entry.identity.lifecycleUid) {
        inactive.push(`${entry.name} manager metadata incarnation ${managed.lifecycleUid} drifted from the inventory's ${entry.identity.lifecycleUid}`);
        continue;
      }
      if (managed.handle.name !== entry.name || managed.handle.kind !== entry.launch.runtime) {
        inactive.push(`${entry.name} is not attached to its exact retained ${entry.launch.runtime} handle`);
        continue;
      }
      try {
        if (managed.handle.status() !== "running") {
          inactive.push(`${entry.name} runtime is not running`);
          continue;
        }
      } catch (e) {
        inactive.push(`${entry.name} runtime status failed: ${rejectionText(e)}`);
        continue;
      }
      if (!roster.some((presence) => presence.card.id === expectedPrincipal && presence.status !== "offline" && presence.status !== "asleep" && presence.lifecycleUid === entry.identity.lifecycleUid))
        inactive.push(`${entry.name} incarnation ${entry.identity.lifecycleUid} (principal ${expectedPrincipal}) is not exactly present`);
    }
    return inactive;
  }
  /** Preflight the whole inventory before launching its first process, then adopt each exact retained
   * principal without provisioning. A later runtime launch failure is reported per-agent, but malformed
   * or missing inventory material can never produce a partially resumed set. */
  async resumePreserved(inventory) {
    if (this.config.execution === "none")
      return { ok: false, agents: [], error: this.executionRefusal() };
    const release = this.beginLifecycle(true);
    if (!release) return { ok: false, agents: [], error: this.maintenanceError() };
    const batchReservations = [];
    const prepared = /* @__PURE__ */ new Map();
    try {
      if (inventory.version !== "cotal-manager-resume/v2" && inventory.version !== "cotal-manager-resume/v3")
        return { ok: false, agents: [], error: `unsupported manager resume inventory version ${String(inventory.version)}` };
      if (inventory.space !== this.config.space)
        return { ok: false, agents: [], error: `resume inventory belongs to space "${inventory.space}", not "${this.config.space}"` };
      const linked = inventory.agents.find((entry) => entry.agentUid !== void 0);
      if (linked)
        return { ok: false, agents: [], error: `retained agent "${linked.name}" is held: its agent ID cannot be verified. No retained agent was started.` };
      const original = structuredClone(inventory.agents);
      const { entries, heldReplies } = this.resumeSeatRecords(original);
      const duplicates = /* @__PURE__ */ new Set();
      const principals = /* @__PURE__ */ new Set();
      const orphans = [];
      await this.ep.waitForPresenceSnapshot();
      const roster = this.ep.getRoster();
      const liveRoster = roster.filter((presence) => presence.status !== "offline" && presence.status !== "asleep");
      for (const { name } of original) {
        if (duplicates.has(name)) return { ok: false, agents: [], error: `resume inventory contains duplicate agent name "${name}"` };
        duplicates.add(name);
      }
      for (const entry of entries) {
        const held = this.retirement.held(entry.name);
        if (held) {
          this.retirement.redrive(held.target);
          return {
            ok: false,
            agents: [],
            error: `retained agent "${entry.name}" is reserved pending retirement: its previous lifecycle ${held.target.lifecycleUid} still owns the alias${held.lastError ? ` (last attempt: ${held.lastError})` : ""}; retrying re-drives that exact teardown`
          };
        }
        let principal;
        try {
          principal = entry.identity.mode === "user" ? principalKey(entry.identity.owner, entry.identity.actor).key : principalKey(DEV_OWNER, entry.identity.id).key;
        } catch (e) {
          return { ok: false, agents: [], error: `invalid retained principal for ${entry.name}: ${rejectionText(e)}` };
        }
        if (principals.has(principal))
          return { ok: false, agents: [], error: `resume inventory contains duplicate principal "${principal}"` };
        principals.add(principal);
        if (roster.some((p) => p.status === "asleep" && p.card.id === principal))
          return { ok: false, agents: [], error: `retained agent "${entry.name}" is already managed or reserved` };
        const confirmedPredecessor = this.retirement.predecessor(entry.name);
        const principalIsLive = liveRoster.some((presence) => {
          if (presence.card.id !== principal) return false;
          return confirmedPredecessor === void 0 || confirmedPredecessor.principal !== principal || confirmedPredecessor.lifecycleUid !== presence.lifecycleUid || entry.identity.lifecycleUid === confirmedPredecessor.lifecycleUid;
        });
        if (principalIsLive) {
          const orphan = await this.orphanedResumeSeat(entry, principal, liveRoster);
          if (!orphan)
            return { ok: false, agents: [], error: `retained principal "${principal}" is already live and this runtime cannot authoritatively adopt it` };
          orphans.push({ entry, principal, reference: orphan });
        }
        if (this.agents.has(entry.name) || this.namesCapacity.isReserved(entry.name))
          return { ok: false, agents: [], error: `retained agent "${entry.name}" is already managed or reserved` };
      }
      for (const entry of entries) {
        this.namesCapacity.reserve(entry.name, resumeOwner(entry));
        batchReservations.push(entry.name);
      }
      const preflight = [];
      for (const entry of entries) {
        const reply = await this.resumePreservedAgent(entry, true, true, prepared);
        preflight.push({ name: entry.name, reply });
      }
      const preflightFailures = preflight.filter(({ reply }) => !reply.ok);
      if (preflightFailures.length)
        return {
          ok: false,
          agents: preflight,
          error: `${preflightFailures.length} retained agent${preflightFailures.length === 1 ? "" : "s"} failed preflight: ${preflightFailures.map(({ name, reply }) => `${name}: ${reply.error ?? "preflight failed"}`).join("; ")}`
        };
      for (const { entry, principal, reference } of orphans) {
        const refusal = await this.reapOrphanedResumeSeat(entry, principal, reference);
        if (refusal) return { ok: false, agents: [], error: refusal };
      }
      this.preservationExitProved = Boolean(this.config.resumeAttemptId);
      const agents = [...heldReplies];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const reply = await this.resumePreservedAgent(entry, false, true, prepared);
        agents.push({ name: entry.name, reply });
        if (!reply.ok) {
          for (const skipped of entries.slice(i + 1))
            agents.push({ name: skipped.name, reply: { ok: false, error: `not launched because ${entry.name} failed` } });
          return { ok: false, agents, error: reply.error };
        }
      }
      if (this.config.resumeAttemptId) this.resumeAwaitingCommit = true;
      const byName = new Map(agents.map((row) => [row.name, row]));
      return { ok: true, agents: original.map(({ name }) => byName.get(name)) };
    } finally {
      this.preservationExitProved = false;
      for (const name of batchReservations) {
        this.namesCapacity.release(name);
      }
      for (const { spec, spawned } of prepared.values()) {
        if (spawned || !spec) continue;
        try {
          discardLaunchArtifacts(spec.artifacts);
        } catch (e) {
          console.error(`! resume: ${rejectionText(e)}`);
        }
      }
      release();
    }
  }
  resumeSeatRecords(inventory) {
    const entries = [];
    const heldReplies = [];
    for (const entry of inventory) {
      try {
        checkSeatRecordLaunch(this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid);
        entries.push(entry);
      } catch (error) {
        if (!(error instanceof HeldSeatRecordError)) throw error;
        reportHeldSeatRecord(this.state, error);
        heldReplies.push({ name: entry.name, reply: { ok: false, error: error.message } });
      }
    }
    return { entries, heldReplies };
  }
  /** Re-read every retained identity input and its current authority without provisioning. This runs
   * during whole-inventory preflight, immediately before each individual spawn, and at commit. */
  async validateRetainedAuthority(entry, purpose = "relaunch") {
    const referenceError = purpose === "adopt-running" || purpose === "restart-in-process" ? void 0 : this.inventoryReferenceError(entry, purpose !== "relaunch", purpose === "keep" || purpose === "stop");
    if (referenceError) throw new Error(`retained agent ${entry.name}: ${referenceError}`);
    const access = retainedAccess(entry.launch);
    this.validateRetainedEventChannels(entry, access);
    if (entry.identity.mode === "open") {
      if (this.auth || this.userMode)
        throw new Error(`retained agent ${entry.name} is open-mode but the current manager is authenticated`);
      return { id: entry.identity.id, access, role: entry.role };
    }
    if (entry.identity.mode === "static")
      return { ...await this.validateRetainedStaticAuthority({ ...entry, identity: entry.identity }, purpose), access, role: entry.role };
    return this.validateRetainedUserAuthority({ ...entry, identity: entry.identity }, purpose);
  }
  validateRetainedEventChannels(entry, access) {
    const owner = entry.identity.mode === "user" ? entry.identity.owner : DEV_OWNER;
    const actor = entry.identity.mode === "user" ? entry.identity.actor : entry.identity.id;
    const foreign = foreignEventChannels(
      [...access.allowSubscribe, ...access.allowPublish ?? []],
      owner,
      actor
    );
    if (foreign.length)
      throw new Error(
        `retained agent ${entry.name}: its record claims another agent's event channel (${foreign.join(", ")}). An agent may hold its OWN event plane and no other, because that plane carries the session's tool inputs and outputs. Remove it from the inventory and grant the reader out of band instead: ${this.readerRemedy(owner, foreign[0])}`
      );
  }
  async validateRetainedStaticAuthority(entry, purpose) {
    if (!this.auth || this.userMode)
      throw new Error(`retained agent ${entry.name} is static-auth but the current manager is not`);
    const candidates = [
      resolve(agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid).creds),
      resolve(agentSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name).creds)
    ];
    const expected = resolve(entry.identity.credential.path);
    if (!candidates.includes(expected))
      throw new Error(`retained credential reference for ${entry.name} is not a manager-owned path (expected ${candidates.join(" or ")})`);
    if (purpose === "keep" || purpose === "keep-stopped" || purpose === "stop") await this.assertStoppedStaticAuthority(entry);
    let credentialText;
    try {
      const st = lstatSync(expected);
      if (!st.isFile() || st.isSymbolicLink()) throw new Error("not a regular non-symlink file");
      const stored = await this.config.secrets.get(agentSecretKeyForFile(expected, this.config.space));
      if (stored === void 0) throw new Error("the credential is not in the secret store");
      credentialText = stored;
      const actual = idFromCreds(credentialText);
      if (actual !== entry.identity.id)
        throw new Error(`retained credential identity ${actual} does not match inventory principal ${entry.identity.id}`);
    } catch (e) {
      throw new Error(`retained credential for ${entry.name} is unusable: ${rejectionText(e)}`);
    }
    const accepted = await this.probeStaticCredential(credentialText);
    if (!accepted.ok)
      throw new Error(`retained credential for ${entry.name} is not accepted by the current broker (${accepted.reason})`);
    return { id: entry.identity.id, creds: expected };
  }
  async assertStoppedStaticAuthority(entry) {
    if (entry.identity.mode !== "static") return;
    const slot = await this.readStaticReconcileSlot(entry.name);
    if (slot?.phase !== "active" || slot.actor !== entry.identity.id || slot.lifecycleUid !== entry.identity.lifecycleUid)
      throw new ChangedRetainedAuthority("the active lifecycle grant changed");
  }
  async validateRetainedUserAuthority(entry, purpose) {
    if (!this.userMode)
      throw new Error(`retained agent ${entry.name} is user-auth but the current manager is not`);
    try {
      const provider = resolveAuthProvider();
      const lifecycleFiles = agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid);
      const legacyFiles = agentSecretFilePaths(this.config.workspaceRoot, this.config.space, entry.name);
      const recordedToken = resolve(entry.identity.actorToken.path);
      const recordedSentinel = resolve(entry.identity.sentinelCredential.path);
      const recordedHealth = resolve(entry.identity.health.path);
      const matchesFamily = (f) => recordedToken === resolve(f.actorToken) && recordedSentinel === resolve(f.sentinelCreds) && recordedHealth === resolve(f.health);
      if (!matchesFamily(lifecycleFiles) && !matchesFamily(legacyFiles))
        throw new Error(`retained identity references for ${entry.name} are not one manager-owned secret family: all of actor-token, sentinel, and health must be the lifecycle-<uid> triple or the legacy name-keyed triple under ${agentCredsDir(this.config.workspaceRoot, this.config.space)} (no mixed families, no foreign health path)`);
      const secrets = this.config.secrets;
      const actorToken = await secrets.get(agentSecretKeyForFile(recordedToken, this.config.space));
      const sentinelCreds = await secrets.get(agentSecretKeyForFile(recordedSentinel, this.config.space));
      if (actorToken === void 0 || sentinelCreds === void 0)
        throw new Error("the retained actor token / sentinel credential is not in the secret store");
      const readExpiry = purpose === "keep" || purpose === "keep-stopped" || purpose === "stop";
      const adopted = this.remoteAuthority ? await this.remoteAuthority.validateRetainedAgent({
        owner: entry.identity.owner,
        actor: entry.identity.actor,
        lifecycleUid: entry.identity.lifecycleUid,
        actorToken,
        sentinelCreds,
        ...readExpiry ? { includeRootExpiresAt: true } : {}
      }) : await provider.validateRetainedAgent({
        store: secrets,
        dir: userAuthStateDir(this.config.workspaceRoot, this.config.space),
        space: this.config.space,
        owner: entry.identity.owner,
        actor: entry.identity.actor,
        lifecycleUid: entry.identity.lifecycleUid,
        actorToken,
        sentinelCreds,
        managerInstanceId: this.managerInstanceId,
        ...readExpiry ? { includeRootExpiry: true } : {}
      });
      if (adopted.owner !== entry.identity.owner || adopted.actor !== entry.identity.actor)
        throw new ChangedRetainedAuthority(`auth provider returned a replacement principal; expected ${entry.identity.owner}.${entry.identity.actor}`);
      if (adopted.lifecycleUid !== entry.identity.lifecycleUid)
        throw new ChangedRetainedAuthority(`retained user authority for ${entry.identity.owner}.${entry.identity.actor} is incarnation ${adopted.lifecycleUid}, not the inventory's ${entry.identity.lifecycleUid}; a resume binds the exact recovered uid before any spawn (SPEC 13.1)`);
      const principal = `${entry.identity.owner}.${entry.identity.actor}`;
      if (purpose !== "stop" && adopted.role !== void 0 && adopted.role !== entry.role)
        throw new ChangedRetainedAuthority(`retained user authority for ${principal} changed its role from ${entry.role ?? "none"} to ${adopted.role}`);
      if (adopted.parent !== entry.authorityParent)
        throw new ChangedRetainedAuthority(`retained user authority for ${principal} no longer matches the inventory's starter`);
      if (adopted.rootExpiresAt !== void 0 && adopted.rootExpiresAt <= Date.now())
        throw new EpEnvelopeError("expired", "the retained agent grant expired", void 0, "not-executed");
      const access = {
        capabilities: [...adopted.scope],
        allowSubscribe: [...adopted.allowSubscribe],
        allowPublish: [...adopted.allowPublish],
        subscribe: intersectReadLists(entry.launch.subscribe ?? [], adopted.allowSubscribe)
      };
      this.validateRetainedEventChannels(entry, access);
      return {
        access,
        role: adopted.role ?? "",
        rootExpiresAt: adopted.rootExpiresAt,
        userAuth: attestLaunchOwner({
          owner: entry.identity.owner,
          actor: entry.identity.actor,
          sentinelCredsPath: entry.identity.sentinelCredential.path,
          ...adopted.channelProfile === void 0 ? {} : { channelProfile: adopted.channelProfile },
          bearerCmd: [
            ...bearerEntryArgv(),
            provider.agentBearerCommand,
            ...this.remoteAuthority ? ["--exchange-url", this.remoteAuthority.agentBearerExchangeUrl] : ["--dir", userAuthStateDir(this.config.workspaceRoot, this.config.space)],
            "--space",
            this.config.space,
            "--owner",
            entry.identity.owner,
            "--actor",
            entry.identity.actor,
            "--token-file",
            entry.identity.actorToken.path,
            "--health-file",
            entry.identity.health.path,
            ...adopted.channelProfile === "service-checked" ? ["--service-checked-channels"] : []
          ]
        }, this.remoteAuthority)
      };
    } catch (e) {
      throw new Error(`retained user principal ${entry.identity.owner}.${entry.identity.actor} could not be reused: ${rejectionText(e)}`, { cause: e });
    }
  }
  /** The seat reference behind a live retained principal, when that seat is provably one a lost
   *  manager of this logical instance launched for this exact incarnation. The resume binds the
   *  launched handle's reference to the incarnation's active slot before it waits for readiness, and
   *  the coordinator journals `resume-active` only after that wait, so a coordinator crash between the
   *  two leaves `resume-intent` behind a live seat. Undefined for everything else, which stays refused:
   *  another incarnation's presence, a slot another instance owns, a runtime that cannot reap the
   *  reference, and user or open meshes, which keep no slot. */
  async orphanedResumeSeat(entry, principal, liveRoster) {
    if (!this.auth || this.userMode || entry.identity.mode !== "static") return void 0;
    const runtime = await this.deps.recordedRuntime(entry.launch.runtime);
    if (typeof runtime.reap !== "function") return void 0;
    if (liveRoster.some((p) => p.card.id === principal && p.lifecycleUid !== entry.identity.lifecycleUid)) return void 0;
    const slot = await this.readStaticReconcileSlot(entry.name);
    if (slot?.phase !== "active" || slot.actor !== entry.identity.id || slot.lifecycleUid !== entry.identity.lifecycleUid) return void 0;
    if (ownedBySibling(slot, this.managerInstanceId)) return void 0;
    return slot.runtime?.kind === runtime.kind ? slot.runtime : void 0;
  }
  /** Reap a seat {@link orphanedResumeSeat} found, then wait for its principal to leave presence so
   *  the relaunch's readiness cannot match the dead seat's row. Returns the refusal when the reap
   *  proves nothing or the principal stays live, which means another process holds it. */
  async reapOrphanedResumeSeat(entry, principal, reference) {
    try {
      const runtime = await this.deps.recordedRuntime(reference.kind);
      const ending = matchingSeatEnding(this.config.workspaceRoot, this.config.space, entry.name, this.managerInstanceId, entry.identity.lifecycleUid);
      const note = ending ? EndingNote.requested(ending.target, "orphan-resume-reap") : EndingNote.unrecordedRequest();
      const evidence = await requireRuntimeReap(runtime, reference, note);
      console.error(`resume: reaped orphaned seat ${reference.kind}:${reference.id} of retained principal "${principal}" (${evidence.detail})`);
    } catch (e) {
      return `retained principal "${principal}" is already live and its recorded seat ${reference.kind}:${reference.id} could not be reaped: ${rejectionText(e)}`;
    }
    const deadline = Date.now() + ORPHAN_PRESENCE_CLEAR_MS;
    while (this.ep.getRoster().some((p) => p.card.id === principal && p.status !== "offline" && p.status !== "asleep")) {
      if (Date.now() >= deadline)
        return `retained principal "${principal}" is still live after its recorded seat ${reference.kind}:${reference.id} was reaped, so another process holds it and this runtime cannot authoritatively adopt it`;
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    }
    return void 0;
  }
  /** Re-verify retained authority, connector executable availability and the seat mode against the
   *  connector and runtime as they are now, before launching a prepared batch entry across earlier
   *  seats' sequential readiness waits. */
  async recheckPreparedResume(entry, prepared) {
    let connector;
    try {
      connector = await this.resolveConnector(entry.launch.connector);
    } catch (e) {
      return rejectionText(e);
    }
    await this.parts.connectorInventory.refreshConnectors(connector.name, true);
    const harness = this.parts.harnessResolution.launchHarness(connector);
    if ("refusal" in harness) return harness.refusal;
    prepared.launchOpts.resolvedBinaries = harness.binaries;
    prepared.launchOpts.resolvedPath = harness.path;
    try {
      const refusal = await seatModeRefusal(connector, this.runtimeFor(entry.launch.runtime), prepared.launchOpts.launchOptions, harness.binaries, harness.path);
      if (refusal) return refusal;
      const { access, id, creds, userAuth, role } = await this.validateRetainedAuthority(entry);
      Object.assign(prepared.launchOpts, access, { id, creds, userAuth, role });
      return connector;
    } catch (e) {
      return rejectionText(e);
    }
  }
  async launchCachedResume(entry, cached, batchReserved, supervised) {
    try {
      const connector = await this.recheckPreparedResume(entry, cached);
      if (typeof connector === "string") return { ok: false, error: connector };
      const config = loadCotalConfig(this.config.workspaceRoot, isTrustedProject);
      const materialized = await this.materializeResume(
        entry,
        connector,
        cached,
        config,
        batchReserved && !supervised && this.preservationExitProved
      );
      return this.launchPreparedResume(entry, materialized, batchReserved, supervised);
    } catch (e) {
      return { ok: false, error: rejectionText(e) };
    }
  }
  async materializeResume(entry, connector, prepared, config, preservedExit = false) {
    prepared.launchOpts.fullAccess = await this.deps.fullAccess(connector, prepared.launchOpts);
    prepared.launchOpts.skills = prepareSeatSkills({ workspaceRoot: this.config.workspaceRoot, lifecycleUid: entry.identity.lifecycleUid, agent: entry.name, space: entry.space, choice: prepared.skillChoice });
    const opts = preservedExit ? { ...prepared.launchOpts, preservedExit: true } : prepared.launchOpts;
    const consent = decideLaunchConsent(opts, otherPerson(this.remoteAuthority));
    const spec = await buildExecutionLaunch(connector, { ...consent.opts, cwd: entry.launch.cwd });
    this.deps.assertPlacementAllowed(entry.name, spec);
    spec.env = { ...spec.env, COTAL_MANAGER_INSTANCE: this.managerInstanceId, ...modelPolicyEnv(config, prepared.launchOpts.role), ...consent.env };
    return Object.assign(prepared, { spec });
  }
  /** Validate/relaunch one retained inventory entry. Called through resumePreserved so all records
   * pass the same preflight before the first child is exposed, and through restartSupervisedSeat
   * with the one record a crashed manager left (`supervised`). */
  async resumePreservedAgent(entry, preflightOnly = false, batchReserved = false, prepared, supervised) {
    if (this.config.execution === "none") return { ok: false, error: this.executionRefusal() };
    const release = this.beginLifecycle(batchReserved);
    if (!release) return { ok: false, error: this.maintenanceError() };
    try {
      if (entry.space !== this.config.space)
        return { ok: false, error: `retained agent ${entry.name} belongs to space "${entry.space}", not "${this.config.space}"` };
      try {
        await this.loadSeatRuntime(entry.launch.runtime);
      } catch (e) {
        return { ok: false, error: `retained agent ${entry.name} requires runtime "${entry.launch.runtime}", which this manager cannot resolve: ${rejectionText(e)}` };
      }
      if (entry.launch.runtime !== this.runtimeFor(entry.launch.runtime).kind)
        return { ok: false, error: `retained agent ${entry.name} requires runtime "${entry.launch.runtime}", which this manager cannot resolve` };
      const nameErr = this.nameError(entry.name);
      if (nameErr) return { ok: false, error: nameErr };
      if (this.agents.has(entry.name) || !batchReserved && this.namesCapacity.isReserved(entry.name))
        return { ok: false, error: `retained agent "${entry.name}" is already managed or reserved; same-principal resume never auto-numbers` };
      const cached = prepared?.get(entry.name);
      if (!preflightOnly && cached) return this.launchCachedResume(entry, cached, batchReserved, supervised);
      try {
        const cwd = lstatSync(entry.launch.cwd);
        if (!cwd.isDirectory() || cwd.isSymbolicLink())
          return { ok: false, error: `retained cwd is not a real directory: ${entry.launch.cwd}` };
      } catch (e) {
        return { ok: false, error: `retained cwd unavailable: ${entry.launch.cwd} (${rejectionText(e)})` };
      }
      let connector;
      try {
        connector = await this.resolveConnector(entry.launch.connector);
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
      const unavailable = await connector.launchUnavailable?.({ cwd: entry.launch.cwd, resume: entry.launch.forkSource });
      if (unavailable !== void 0) return { ok: false, error: unavailable };
      await this.parts.connectorInventory.refreshConnectors(connector.name, true);
      const harness = this.parts.harnessResolution.launchHarness(connector);
      if ("refusal" in harness) return { ok: false, error: harness.refusal };
      const session = await this.resolveRetainedSession(entry, connector, preflightOnly, harness.binaries?.[connector.name]);
      if ("error" in session) return { ok: false, error: session.error };
      const retainedSession = session.sessionId;
      if (entry.launch.forkSource && !retainedSession && !connector.supportsResume)
        return { ok: false, error: `${connector.name} connector does not support session fork (resume)` };
      if (retainedSession && !connector.supportsSessionContinuation)
        return { ok: false, error: `${connector.name} connector does not support exact-session continuation` };
      const source = readRetainedSource(this.config.workspaceRoot, this.config.space, entry);
      if ("refusal" in source) return { ok: false, error: source.refusal };
      const { launchOptions, skillChoice, exact } = source;
      const unsupported = this.capabilityRefusal(connector, { ...entry.launch, exact }) ?? await seatModeRefusal(connector, this.runtimeFor(entry.launch.runtime), launchOptions, harness.binaries, harness.path);
      if (unsupported) return { ok: false, error: unsupported };
      const eventsRefused = this.eventsRefusal(connector, entry.launch.events);
      if (eventsRefused) return { ok: false, error: eventsRefused };
      try {
        const authority = await this.validateRetainedAuthority(entry);
        const config = loadCotalConfig(this.config.workspaceRoot, isTrustedProject);
        const launchOpts = {
          name: entry.name,
          displayName: entry.displayName,
          role: authority.role,
          id: authority.id,
          creds: authority.creds,
          userAuth: authority.userAuth,
          // Recover the ORIGINAL incarnation uid (never a fresh mint on resume): the child endpoint
          // binds its lifecycle-keyed dm/dlv/chathist durables by this exact value, and its creds pin
          // the same names. Omitting it here (as the pre-fix resume path did) leaves the resumed child
          // with no COTAL_LIFECYCLE_UID: static/user fail the connector auth gate and open self-mints a
          // fresh uid that orphans the preserved durables and never matches the readiness fence.
          lifecycleUid: entry.identity.lifecycleUid,
          backfillFloor: entry.backfillFloor,
          acceptedToken: entry.identity.mode === "static" ? entry.identity.issued?.acceptedToken : void 0,
          ...entry.identity.mode === "static" && entry.launch.staticManagerInstanceRoutes === true ? { managerInstanceId: this.managerInstanceId } : {},
          configPath: entry.launch.source.configPath,
          model: entry.launch.model,
          variant: entry.launch.variant,
          modes: entry.launch.modes,
          launchOptions,
          claudeSeatMode: entry.launch.seatMode,
          resume: retainedSession ? void 0 : entry.launch.forkSource,
          continueSession: exact ? void 0 : retainedSession,
          reopenSession: exact ? retainedSession : void 0,
          ...authority.access,
          endpoints: copyPersonaEndpoints(entry.launch.endpoints) ?? [],
          events: entry.launch.events,
          eventPayloads: this.config.eventPayloadsWithheld ? false : entry.launch.eventPayloads,
          ...optInLaunchFields(entry.launch),
          ...launchFixedOptions(entry.launch),
          cwd: entry.launch.cwd,
          // The host fields come last, so nothing a request, persona or record carries can stand in for them.
          ...this.hostLaunchFields(config, entry.launch.connector, entry.launch.shareTools, harness)
        };
        const value = { launchOpts, skillChoice, exact };
        if (preflightOnly) {
          launchOpts.skills = previewSeatSkills(entry.name, skillChoice, { workspaceRoot: this.config.workspaceRoot, lifecycleUid: entry.identity.lifecycleUid });
          launchOpts.fullAccess = await this.deps.fullAccess(connector, launchOpts, true);
          if (connector.supportsLaunchValidation) {
            const preflightSpec = await buildManagedLaunch(connector, { ...launchOpts, validateOnly: true });
            discardLaunchArtifacts(preflightSpec.artifacts);
            this.deps.assertPlacementAllowed(entry.name, preflightSpec);
          }
          if (!session.deferred) prepared?.set(entry.name, value);
          return { ok: true, data: { name: entry.name, preflight: true } };
        }
        return this.launchPreparedResume(entry, await this.materializeResume(entry, connector, value, config), batchReserved, supervised);
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
    } finally {
      release();
    }
  }
  async resolveRetainedSession(entry, connector, preflightOnly, resolvedBinary) {
    if (preflightOnly && connector.name === "opencode" && !entry.launch.sessionId && !entry.launch.sessionStatePath) {
      return { deferred: true };
    }
    try {
      const resolved = await this.retainedSessionId(entry, connector, {
        exitProved: this.preservationExitProved,
        ...resolvedBinary !== void 0 ? { resolvedBinary } : {}
      });
      if (resolved.kind === "bound") return { sessionId: resolved.sessionId };
      if (resolved.kind === "no-binding") {
        return {
          error: `the earlier conversation of retained ${connector.name} agent ${entry.name} could not be identified (${resolved.cause}); the agent was not resumed`
        };
      }
      return {};
    } catch (error) {
      return { error: rejectionText(error) };
    }
  }
  async launchPreparedResume(entry, prepared, batchReserved, supervised) {
    if (!batchReserved) this.namesCapacity.reserve(entry.name, resumeOwner(entry));
    let unplaced = false;
    try {
      let adoptedSeed;
      if (entry.identity.mode === "static") {
        const stored = await this.config.secrets.get(agentSecretKeyForFile(resolve(entry.identity.credential.path), this.config.space));
        try {
          adoptedSeed = stored === void 0 ? void 0 : identityFromCreds(stored).seed;
        } catch {
          adoptedSeed = void 0;
        }
        if (adoptedSeed === void 0)
          console.error(`! resume ${entry.name}: the adopted credential carries no readable nkey seed - the manager cannot renew it (it dies loud at its exp)`);
      }
      const connector = await this.resolveConnector(entry.launch.connector);
      const readinessTimeoutMs = connector.readinessTimeoutMs ?? this.config.readinessTimeoutMs;
      if (!Number.isSafeInteger(readinessTimeoutMs) || readinessTimeoutMs <= 0)
        return { ok: false, error: `connector ${connector.name} declares invalid readinessTimeoutMs ${JSON.stringify(connector.readinessTimeoutMs)}; expected a positive safe integer` };
      const resumeId = entry.identity.mode === "user" ? principalKey(entry.identity.owner, entry.identity.actor).key : entry.identity.id;
      const runtime = this.runtimeFor(entry.launch.runtime);
      const custody = await this.reserveCustody(runtime);
      if (custody) await this.recordSlotCustody({ name: entry.name, id: resumeId, lifecycleUid: entry.identity.lifecycleUid }, custody);
      prepared.spawned = true;
      const spec = prepared.spec;
      const ending = entry.identity.mode === "open" ? void 0 : beginSeatEnding(this.config.workspaceRoot, this.config.space, this.managerInstanceId, entry.identity.lifecycleUid, false);
      spec[runEnding] = ending;
      const keep = spec.sessionStatePath !== void 0 && reopensStoppedRun(this.config, this.state, connector, runtime);
      if (keep) spec[beforeWorkScopeLaunch] = (reference, pid) => {
        unplaced = supervised === void 0;
        if (supervised) supervised.attempt = { workReference: reference, unconfirmed: true };
        writeSeatRecord(this.config.workspaceRoot, {
          version: "cotal-seat-record/v1",
          instanceId: this.managerInstanceId,
          agent: { ...entry, role: prepared.launchOpts.role || void 0, launch: { ...entry.launch, ...retainedAccess(prepared.launchOpts) } },
          crashes: supervised?.crashes ?? [],
          supervise: supervised?.policy,
          ...launchEvidence({ pid, workReference: reference })
        });
        bindSeatEnding(ending, this.config.workspaceRoot, this.config.space, entry.name, entry.identity.lifecycleUid);
      };
      if (supervised) supervised.attempt = { unconfirmed: true };
      const handle = await this.spawnCustodied(runtime, entry.name, spec, entry.launch.cwd, custody, entry.launch.connector);
      const managed = {
        name: entry.name,
        ...entry.displayName !== void 0 ? { displayName: entry.displayName } : {},
        role: prepared.launchOpts.role || void 0,
        agent: entry.launch.connector,
        id: resumeId,
        seed: adoptedSeed,
        ...entry.identity.mode === "static" && entry.identity.issued ? { issued: entry.identity.issued } : {},
        // Recover the ORIGINAL incarnation uid the durables are keyed by (never a fresh mint on resume).
        lifecycleUid: entry.identity.lifecycleUid,
        // Adopt the INVENTORY's recorded family (possibly a pre-split name-keyed layout) — the
        // validated paths above, so this incarnation's later teardown addresses exactly what its
        // spawn materialized, never a re-derivation.
        secretPaths: entry.identity.mode === "user" ? { actorToken: entry.identity.actorToken.path, sentinelCreds: entry.identity.sentinelCredential.path, health: entry.identity.health.path } : entry.identity.mode === "static" ? { creds: entry.identity.credential.path } : void 0,
        userOwner: entry.identity.mode === "user" ? entry.identity.owner : void 0,
        spawner: entry.spawner,
        spawnerLifecycleUid: entry.spawnerLifecycleUid,
        authorityParent: entry.authorityParent,
        startedAt: Date.now(),
        ...keep ? { keepAfterHostRestart: true } : {},
        handle,
        control: prepared.spec.control,
        launch: {
          runtime: entry.launch.runtime,
          ...entry.launch.staticManagerInstanceRoutes === true ? { staticManagerInstanceRoutes: true } : {},
          source: entry.launch.source,
          cwd: entry.launch.cwd,
          model: entry.launch.model,
          variant: connector.name === "claude" ? prepared.spec.env?.COTAL_VARIANT : entry.launch.variant,
          modes: entry.launch.modes,
          ...retainedAccess(prepared.launchOpts),
          ...entry.launch.endpoints?.length ? { endpoints: copyPersonaEndpoints(entry.launch.endpoints) } : {},
          events: entry.launch.events,
          eventPayloads: this.config.eventPayloadsWithheld ? false : entry.launch.eventPayloads,
          ...optInLaunchFields(entry.launch),
          shareTools: entry.launch.shareTools,
          forkSource: entry.launch.forkSource,
          ...entry.launch.resumed ? { resumed: entry.launch.resumed } : {},
          ...prepared.launchOpts.resume !== void 0 && prepared.spec.resumeRecordPath ? { resumeRecordPath: prepared.spec.resumeRecordPath } : {},
          sessionId: entry.launch.sessionId,
          seatMode: entry.launch.seatMode
        },
        ...supervised ? { restart: { opts: prepared.launchOpts, sessionStatePath: prepared.spec.sessionStatePath, crashes: supervised.crashes, recovering: false, armed: false, policy: supervised.policy } } : prepared.spec.sessionStatePath ? { restart: { opts: prepared.launchOpts, sessionStatePath: prepared.spec.sessionStatePath, crashes: [], recovering: false, armed: false } } : {},
        suppressCleanup: true
      };
      this.agents.set(entry.name, managed);
      unplaced = false;
      if (supervised) supervised.attempt = { handle };
      if (handle.workReference) this.refreshSeatRecord(managed);
      this.namesCapacity.placed(entry.name);
      if (this.config.resumeAttemptId) this.resumedAgentNames.add(entry.name);
      try {
        await this.recordSlotRuntime(managed);
      } catch (error) {
        return await this.stopFailedResume(managed, "resume-custody-unrecorded", `${managed.name} resumed, but ${rejectionText(error)}`);
      }
      const readiness = await this.awaitReadiness(managed, readinessTimeoutMs, supervised ? { joinedAfter: supervised.joinedAfter } : {});
      if (!readiness.ok && !readiness.uncertain) return { ok: false, error: readiness.detail };
      if (!readiness.ok) {
        this.watchExit(managed);
        if (supervised) this.refreshSeatRecord(managed);
        this.watchResumeAdoption(managed, supervised?.joinedAfter, () => this.armLateResume(managed, connector, prepared, supervised));
        return { ok: false, error: readiness.detail };
      }
      const unbound = await this.armResumedSeat(managed, connector, prepared, supervised);
      if (unbound !== void 0) return await this.stopFailedResume(managed, "resume-session-rebind-failed", unbound);
      if (!this.config.resumeAttemptId) managed.suppressCleanup = false;
      if (supervised || managed.keepAfterHostRestart) this.refreshSeatRecord(managed);
      this.watchExit(managed);
      if (this.agents.get(managed.name) !== managed)
        return { ok: false, error: `${managed.name} exited immediately after same-principal readiness` };
      return {
        ok: true,
        data: { name: managed.name, role: managed.role, agent: managed.agent, id: managed.id, mode: handle.kind, resumed: true }
      };
    } catch (e) {
      if (supervised && e instanceof SpawnRefused) delete supervised.attempt;
      return { ok: false, error: rejectionText(e) };
    } finally {
      if (unplaced) this.dropSeatRecord({ name: entry.name, lifecycleUid: entry.identity.lifecycleUid });
      if (!batchReserved) {
        this.namesCapacity.release(entry.name);
      }
    }
  }
  /** Arm a resumed seat's restart once it is ready, whether it joined inside the readiness window or
   *  after it (#4144). A supervised restart arms the way its spawn did: a connector with no session
   *  continuation is armed at readiness, one with it once its session is proved. Returns why the
   *  session could not be rebound, and the caller stops the seat. */
  async armResumedSeat(managed, connector, prepared, supervised) {
    const continues = connector.supportsSessionContinuation && managed.restart?.sessionStatePath !== void 0;
    if (supervised && managed.restart && !continues && !prepared.exact) {
      managed.restart.armed = true;
      return void 0;
    }
    if (!managed.restart && !prepared.exact) return void 0;
    try {
      await this.armSessionRecovery(managed);
      if (prepared.exact && !managed.restart?.armed)
        throw new Error("continuity: exact needs the connector to prove its session over an authenticated control endpoint, and it supplied none");
      managed.launch.sessionId = this.readManagedSession(managed);
      const asked = prepared.launchOpts.reopenSession;
      if (asked !== void 0 && managed.launch.sessionId !== asked)
        throw new Error(`continuity: exact asked for session ${asked}, the connector bound ${managed.launch.sessionId}`);
      if (prepared.exact) {
        managed.continuity = { space: this.config.space, name: managed.name, connector: managed.agent, cwd: managed.launch.cwd };
        this.recordContinuity(managed, managed.launch.sessionId);
      }
      return void 0;
    } catch (error) {
      return `${managed.name} resumed, but its exact host session could not be rebound: ${rejectionText(error)}`;
    }
  }
  /** A resumed seat whose readiness was uncertain gets what a ready one gets once it joins: its
   *  restart is armed and its record rewritten. Without this, a supervised seat restarted after a
   *  manager crash that joined late was retired on its next exit instead of restarted. */
  async armLateResume(managed, connector, prepared, supervised) {
    const current = () => this.agents.get(managed.name) === managed && !managed.terminalizing;
    if (!current()) return;
    const unbound = await this.armResumedSeat(managed, connector, prepared, supervised);
    if (!current()) return;
    if (unbound !== void 0) {
      const stopped = await this.stopFailedResume(managed, "resume-session-rebind-failed", unbound);
      if (!stopped.ok) console.error(`! ${stopped.error}`);
      return;
    }
    if (supervised || managed.keepAfterHostRestart) this.refreshSeatRecord(managed);
  }
  /** A resumed seat keeps its retained credentials, so freeing it runs no deprovision and nothing
   *  would reap it: it is freed only once its exit is proved, and otherwise stays managed until it
   *  exits or the manager stops it. */
  async stopFailedResume(managed, cause, detail) {
    const refused = this.stopHandle(managed, false, cause);
    const unproven = refused === void 0 ? await this.awaitHandleExit(managed.handle).then(() => void 0, rejectionText) : `stop failed: ${refused}`;
    if (unproven !== void 0) {
      this.watchExit(managed);
      return { ok: false, error: `${detail}; it stays managed because its stop is unproven: ${unproven}` };
    }
    this.freeSlot(managed, true, cause, true);
    return { ok: false, error: detail };
  }
  /** An uncertain resume remains non-destructive until exact-principal AND exact-incarnation presence
   *  arrives later, and then `adopted` runs. Same predicate as the readiness fence: a principal-only
   *  match would let a wrong/absent-uid presence under the reused alias clear cleanup suppression on
   *  another incarnation. A supervised restart keeps its principal and uid, so it also carries the
   *  fence's `joinedAfter` bound: the row the dead seat left must not stand in for the new process.
   *  A heartbeat on that row moves only its time and emits no presence event, so the bound is polled. */
  watchResumeAdoption(a, joinedAfter, adopted) {
    const wanted = this.managedPrincipal(a);
    let poll;
    const done = () => {
      this.ep.off("presence", onPresence);
      if (poll !== void 0) clearInterval(poll);
    };
    const onPresence = () => {
      if (this.agents.get(a.name) !== a) {
        done();
        return;
      }
      if (!this.ep.getRoster().some((p) => p.card.id === wanted && p.status !== "offline" && p.status !== "asleep" && p.lifecycleUid === a.lifecycleUid && (joinedAfter === void 0 || p.ts >= joinedAfter))) return;
      if (!this.resumeRequired) a.suppressCleanup = false;
      done();
      adopted().catch((error) => console.error(`! ${a.name}: joined after its readiness window, but ${rejectionText(error)}`));
    };
    this.ep.on("presence", onPresence);
    if (joinedAfter !== void 0) {
      poll = setInterval(onPresence, LATE_JOIN_POLL_MS);
      poll.unref?.();
    }
    onPresence();
  }
}
export {
  ChangedRetainedAuthority,
  PreservedResume,
  localUserAgentScope,
  preservedResumeDeps
};
