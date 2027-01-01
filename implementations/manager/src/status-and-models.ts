import { EpEnvelopeError, loadCotalConfig, rejectionText, resolveAuthProvider, spawnEnvAllow } from "@cotal-ai/core";
import type { ConnectorModelCatalog, ControlReply, EpCaller } from "@cotal-ai/core";
import { agentAuthState, agentLifecycleSecretFilePaths, bootIdentity, ExtensionLoadError, isTrustedProject, managerMachineId, userAuthStateDir } from "@cotal-ai/workspace";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { servedConnectorStatuses } from "./connector-inventory.js";
import { ConnectorNotInstalled, type ExecutionConnector } from "./execution-connector.js";
import { observeSeat } from "./runtime/seat-observation.js";
import { HostedPtyRuntime } from "./runtime/hosted-pty.js";
import type { ManagerStatus, ManagerStopImpact } from "./manager-service-contract.js";
import type { Manager } from "./manager.js";
import type { EndedAccess } from "./ended-access.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";

// Capture the loaded package version before an installation can replace its files.
export const MANAGER_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** The version that is installed now where this Manager was loaded from, when it is another one. */
export function replacedByVersion(): string | undefined {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof version === "string" && version !== MANAGER_VERSION ? version : undefined;
  } catch { return undefined; }
}

let machineRead: { machine?: string } | undefined;

/** This machine as status and presence name it (`machine`), or undefined when its OS identity
 *  cannot be read, as in a container without `/etc/machine-id`. Read once and said once. */
export function hostMachine(): string | undefined {
  if (!machineRead) {
    try { machineRead = { machine: managerMachineId() }; }
    catch (e) {
      machineRead = {};
      console.error(`! manager: this machine's identity could not be read, so status and presence name no machine: ${(e as Error).message}`);
    }
  }
  return machineRead.machine;
}

/** Sentinel owner-filter value that matches NO agent's `userOwner` (owner tokens never contain a
 *  dash) — what {@link Manager.psOwnerFilter} returns for an unparseable caller so a malformed
 *  principal fail-closes to an empty `ps` instead of an unbounded one. */
const NO_OWNER_MATCHES = "-no-owner-";

import { endedAgent, type AsleepPsRow, type EndedAgent } from "./sleep-relaunch.js";
import type { RecoveryResult } from "./restart-recovery.js";

/** A catalog probe that ran out of the read's budget. */
class ProbeBudgetSpent extends Error {}

/** The answer a spawn gets while the Manager starts, given to a models read for the same reason. */
const bootRefusal = (): EpEnvelopeError =>
  new EpEnvelopeError("unavailable", "the manager is still reconciling accepted goals at boot; retry shortly (SPEC 13.6)", undefined, "not-executed");

/** What {@link StatusAndModels} reads from the Manager. Every entry is read at use, so a field the Manager
 *  assigns after construction is always current, and a Manager method a test replaces is the one that runs. */
export interface StatusAndModelsDeps {
  accessReason: (...args: Parameters<EndedAccess["reason"]>) => ReturnType<EndedAccess["reason"]>;
  agents: () => Manager["agents"];
  asleepRows: (ownerFilter?: string) => AsleepPsRow[];
  endedAgents: () => EndedAgent[];
  takingBack: () => boolean;
  recoveryFor: (uid: string) => RecoveryResult | { state: "waiting" } | undefined;
  ep: () => Manager["ep"];
  leaseStopping: () => Manager["leaseStopping"];
  maintenanceState: () => Manager["maintenanceState"];
  pendingWork: (...args: Parameters<Manager["pendingWork"]>) => ReturnType<Manager["pendingWork"]>;
  preservationAttemptId: () => Manager["preservationAttemptId"];
  preservationInventory: () => Manager["preservationInventory"];
  requiredRuntime: () => Manager["requiredRuntime"];
  resumeRequired: () => Manager["resumeRequired"];
  runtimeKind: () => Manager["runtimeKind"];
  classSpawnEnabled: (...args: Parameters<Manager["classSpawnEnabled"]>) => ReturnType<Manager["classSpawnEnabled"]>;
  epAdminReach: (...args: Parameters<Manager["epAdminReach"]>) => ReturnType<Manager["epAdminReach"]>;
  executionRefusal: (...args: Parameters<Manager["executionRefusal"]>) => ReturnType<Manager["executionRefusal"]>;
  forkProvenance: (...args: Parameters<Manager["forkProvenance"]>) => ReturnType<Manager["forkProvenance"]>;
  isProcessBoundSeat: (...args: Parameters<Manager["isProcessBoundSeat"]>) => ReturnType<Manager["isProcessBoundSeat"]>;
  resolveConnector: (...args: Parameters<Manager["resolveConnector"]>) => ReturnType<Manager["resolveConnector"]>;
  staticReconciliationStatus: (...args: Parameters<Manager["staticReconciliationStatus"]>) => ReturnType<Manager["staticReconciliationStatus"]>;
  /** The Manager's start while it runs; undefined once it has settled. */
  starting: () => Promise<void> | undefined;
}

/** Builds the {@link StatusAndModelsDeps} for a Manager. It reads Manager members by name at each use, so a
 *  field the Manager assigns later is current and a member a test replaces on the instance is the one that runs. */
export function statusAndModelsDeps(m: Manager): StatusAndModelsDeps {
  return {
    accessReason: (...args) => m["endedAccess"].reason(...args),
    agents: () => m["agents"],
    asleepRows: (ownerFilter) => m["sleepComponent"].listRows(ownerFilter),
    endedAgents: () => [...m["sleepComponent"].asleep.values()].flatMap(({ name, record }) => m["agents"].has(name) ? [] : endedAgent(name, record) ?? []),
    takingBack: () => m["preservationComponent"].takingBack(),
    recoveryFor: uid => m["sleepComponent"]["recoveryResults"].get(uid),
    ep: () => m["ep"],
    leaseStopping: () => m["leaseStopping"],
    maintenanceState: () => m["maintenanceState"],
    pendingWork: (...args) => m["pendingWork"](...args),
    preservationAttemptId: () => m["preservationAttemptId"],
    preservationInventory: () => m["preservationInventory"],
    requiredRuntime: () => m["requiredRuntime"],
    resumeRequired: () => m["resumeRequired"],
    runtimeKind: () => m["runtimeKind"],
    classSpawnEnabled: (...args) => m["classSpawnEnabled"](...args),
    epAdminReach: (...args) => m["epAdminReach"](...args),
    executionRefusal: (...args) => m["executionRefusal"](...args),
    forkProvenance: (...args) => m["forkProvenance"](...args),
    isProcessBoundSeat: (...args) => m["isProcessBoundSeat"](...args),
    resolveConnector: (...args) => m["resolveConnector"](...args),
    staticReconciliationStatus: (...args) => m["staticReconciliationStatus"](...args),
    starting: () => m["startTask"],
  };
}

/** What the manager reports about itself: status, the seat list and its owner filter, local seat facts, and the model catalog. */
export class StatusAndModels {
  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: StatusAndModelsDeps, private readonly parts: Pick<ManagerParts, "connectorInventory" | "harnessResolution" | "seatLaunch" | "seatStop">, private readonly state: ManagerStartState) {}

  // The Manager members these bodies read, under their Manager names. Each reads through its dep at
  // use, so a field the Manager assigns later is current and a method a test replaces on the Manager
  // is the one that runs.
  private get agents() { return this.deps.agents(); }
  private get auth() { return this.state.auth; }
  private get ep() { return this.deps.ep(); }
  private get leaseStopping() { return this.deps.leaseStopping(); }
  private get maintenanceState() { return this.deps.maintenanceState(); }
  private get managerInstanceId() { return this.state.managerInstanceId!; }
  private get preservationAttemptId() { return this.deps.preservationAttemptId(); }
  private get preservationInventory() { return this.deps.preservationInventory(); }
  private get remoteAuthority() { return this.config.remoteAuthority; }
  private get requiredRuntime() { return this.deps.requiredRuntime(); }
  private get resumeRequired() { return this.deps.resumeRequired(); }
  private get runtimeKind() { return this.deps.runtimeKind(); }
  private get userMode() { return this.state.userMode; }
  private classSpawnEnabled(...args: Parameters<Manager["classSpawnEnabled"]>): ReturnType<Manager["classSpawnEnabled"]> { return this.deps.classSpawnEnabled(...args); }
  private epAdminReach(...args: Parameters<Manager["epAdminReach"]>): ReturnType<Manager["epAdminReach"]> { return this.deps.epAdminReach(...args); }
  private executionRefusal(...args: Parameters<Manager["executionRefusal"]>): ReturnType<Manager["executionRefusal"]> { return this.deps.executionRefusal(...args); }
  private forkProvenance(...args: Parameters<Manager["forkProvenance"]>): ReturnType<Manager["forkProvenance"]> { return this.deps.forkProvenance(...args); }
  private isProcessBoundSeat(...args: Parameters<Manager["isProcessBoundSeat"]>): ReturnType<Manager["isProcessBoundSeat"]> { return this.deps.isProcessBoundSeat(...args); }
  private resolveConnector(...args: Parameters<Manager["resolveConnector"]>): ReturnType<Manager["resolveConnector"]> { return this.deps.resolveConnector(...args); }
  private staticReconciliationStatus(...args: Parameters<Manager["staticReconciliationStatus"]>): ReturnType<Manager["staticReconciliationStatus"]> { return this.deps.staticReconciliationStatus(...args); }

  /** Whether the Manager's start has settled, waiting for it until `endsAt` at most. A failed start counts as settled. */
  private async startSettledBy(endsAt: number): Promise<boolean> {
    const starting = this.deps.starting();
    if (!starting) return true;
    const remaining = endsAt - performance.now();
    if (remaining <= 0) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([starting.then(() => true, () => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), remaining); })]);
    } finally { clearTimeout(timer); }
  }

  /** Return connector-provided model catalogs for selector UIs. Optional by connector: a host with no
   *  local model-list API reports `supported:false` rather than blocking the manager. A connector that
   *  fails to import shows an `error:` row (from manifest enumeration) and never blocks the others. */
  async opModels(args: Record<string, unknown>, deadlineMs = 10_000, receivedAt = performance.now()): Promise<ControlReply> {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.executionRefusal());
    const requested = String(args.agent ?? "").trim();
    const refresh = args.refresh === true;
    // Reserve time for the response and for the caller to verify its responder.
    const replyMarginMs = 1_000;
    // A deadline at or below the reserve leaves no time to probe. Return error rows.
    const probeBudgetMs = Math.max(0, Math.min(2_147_483_647, deadlineMs - replyMarginMs));
    const probeEndsAt = receivedAt + probeBudgetMs;
    // A read served while start() still runs can find an application not yet readable and report it as
    // an error the started Manager would not show. Hold it until start settles, within the same budget.
    // A held read that wakes into a stop, or whose budget the start used up before every application
    // answered, is refused as a whole: no row blames an application for the time the start took.
    const held = this.deps.starting() !== undefined;
    if (!await this.startSettledBy(probeEndsAt) || (held && this.leaseStopping)) throw bootRefusal();
    const readWithinBudget = async <T>(name: string, read: () => Promise<T>): Promise<T> => {
      const remaining = probeEndsAt - performance.now();
      const expired = () => new ProbeBudgetSpent(`${name} did not list its models within ${probeBudgetMs / 1000}s`);
      if (remaining <= 0) throw expired();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([read(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(expired()), remaining);
        })]);
      } finally { clearTimeout(timer); }
    };
    // The spawn.env names a spawn would read now, so a catalog lists what a launch reaches. A config
    // that cannot be read fails the read, as it refuses a spawn.
    let envAllow: readonly string[] | undefined;
    try {
      envAllow = spawnEnvAllow(loadCotalConfig(this.config.workspaceRoot, isTrustedProject));
    } catch (e) {
      return { ok: false, error: rejectionText(e) };
    }
    // An application whose programs are not on PATH, or whose agents can't run on this system, has no catalog
    // to list. Across all applications it reads as unavailable; a read of that one application keeps the refusal.
    const one = async (connector: ExecutionConnector, all = false): Promise<ConnectorModelCatalog | { readError: string }> => {
      await this.parts.connectorInventory.refreshConnectors(connector.name, true);
      const harness = this.parts.harnessResolution.launchHarness(connector);
      if (!connector.listModels) return { agent: connector.name, supported: false, models: [] };
      if ("refusal" in harness && all && (harness.notInstalled || this.parts.connectorInventory.isUnmanaged(connector.name))) return { agent: connector.name, supported: false, models: [], unavailable: harness.refusal };
      if ("refusal" in harness) return { agent: connector.name, supported: true, models: [], error: harness.refusal };
      try {
        const catalog = await this.parts.harnessResolution.readCatalog(connector, harness.binaries, envAllow, refresh, held, harness.path);
        return { agent: connector.name, supported: catalog.unavailable === undefined, ...catalog };
      } catch (e) {
        return { readError: rejectionText(e) };
      }
    };

    if (requested) {
      let connector: ExecutionConnector;
      try { connector = await this.resolveConnector(requested); }
      catch (e) {
        if (e instanceof ConnectorNotInstalled)
          return { ok: false, code: "not-found", error: `On the machine running Manager ${this.managerInstanceId}: ${rejectionText(e)}` };
        if (e instanceof ExtensionLoadError) return { ok: false, code: "internal", error: e.message };
        return { ok: false, error: rejectionText(e) };
      }
      if (!connector.listModels) return { ok: true, data: { agent: connector.name, supported: false, models: [] } };
      try {
        const result = await readWithinBudget(requested, () => one(connector));
        if ("readError" in result) return { ok: false, code: "internal", error: result.readError };
        return result.error ? { ok: false, error: result.error } : { ok: true, data: result };
      } catch (e) {
        if (held && e instanceof ProbeBudgetSpent) throw bootRefusal();
        return { ok: false, code: "internal", error: rejectionText(e) };
      }
    }

    // Enumerate from the manifest (published binary) so a connector that fails to import still gets
    // a row — `registry.all` can't list one that never registered. Each resolves lazily; an import
    // failure becomes an `error:` catalog row and never blocks the healthy ones.
    let heldBudgetSpent = false;
    const catalogs = await Promise.all(
      this.parts.seatLaunch.connectorNames().map(async (name): Promise<ConnectorModelCatalog> => {
        // A probe timeout cannot determine whether an extension provides a model catalog.
        let connector: ExecutionConnector;
        try { connector = await this.resolveConnector(name); }
        catch (e) { return { agent: name, supported: false, models: [], error: rejectionText(e) }; }
        if (!connector.listModels) return { agent: connector.name, supported: false, models: [] };
        try {
          const result = await readWithinBudget(name, () => one(connector, true));
          return "readError" in result ? { agent: connector.name, supported: true, models: [], error: result.readError } : result;
        } catch (e) {
          if (held && e instanceof ProbeBudgetSpent) heldBudgetSpent = true;
          return { agent: connector.name, supported: true, models: [], error: rejectionText(e) };
        }
      }),
    );
    if (heldBudgetSpent) throw bootRefusal();
    return { ok: true, data: catalogs };
  }

  /** The owner-domain bound on `ps`/`status` metadata: on a USER mesh, a privileged-tier caller
   *  sees only agents under its OWN subject-pinned owner. Two ways to see ALL owners: the admin
   *  TIER (operator), or a fresh ledger `admin` SCOPE on the caller's row — the SAME authority that
   *  lets `stop`/`attach` reach cross-owner agents ({@link authorizeNamedControl}). Without this the
   *  two surfaces disagree: an admin operator could cross-owner stop an agent it could not list.
   *  Read fresh so a revoked admin loses visibility on its next call; a read failure and an
   *  unparseable caller both fall closed (own-owner / matches-nothing). Static meshes are unbounded. */
  async psOwnerFilter(caller: EpCaller, admin: boolean): Promise<string | undefined> {
    if (!this.userMode || admin) return undefined;
    if (this.remoteAuthority) return (await this.epAdminReach(caller)) ? undefined : caller.owner;
    try {
      const scope = await resolveAuthProvider().actorScope({
        dir: userAuthStateDir(this.config.workspaceRoot, this.config.space),
        owner: caller.owner,
        actor: caller.actor,
      });
      if (scope?.includes("admin")) return undefined;
    } catch {
      /* unreadable ledger authorizes nothing extra: fall through to the own-owner bound */
    }
    return caller.owner;
  }

  /** Parent-local inventory read. It does not enter maintenance or change admission. */
  hostedSeatCount(): number { return this.agents.size; }

  /** Public local-seat facts for the owning machine daemon. No mesh or secret reads. */
  hostedAgents(): { name: string; id: string; lifecycleUid: string; application: string; model?: string; cwd: string; startedAt: string; state: "running" | "exited"; terminal?: false; terminalReason?: "claude-first-run"; networkStop?: true }[] {
    return [...this.agents.values()].map(a => ({
      name: a.name, id: a.id, lifecycleUid: a.lifecycleUid, application: a.agent, ...(a.launch.model ? { model: a.launch.model } : {}),
      cwd: a.launch.cwd, startedAt: new Date(a.startedAt).toISOString(), state: a.handle.status(), ...(a.handle.headless ? { terminal: false as const } : {}),
      ...(a.handedOff || a.delegated ? { networkStop: true as const } : {}),
      ...(a.launch.seatMode === "first-run-structured" ? { terminalReason: "claude-first-run" as const } : {}),
    }));
  }

  /** The kept agents whose process ended, newest first, on the same channel as {@link hostedAgents}. With `takingBack` more agents
   *  may run here than that list has yet. */
  hostedEndings(): { ended: EndedAgent[]; takingBack?: true } {
    const ended = this.deps.endedAgents().sort((a, b) => b.endedAt.localeCompare(a.endedAt)).slice(0, 64);
    return { ended, ...(this.deps.takingBack() ? { takingBack: true as const } : {}) };
  }

  /** Return current connector observations and let admitted Claude wake setup continue in the background. */
  async hostedConnectors(): Promise<ManagerStatus["connectors"]> {
    const { connectorInventory } = this.parts;
    await connectorInventory.refreshConnectors(undefined, false, true);
    if (!this.resumeRequired) void connectorInventory.refreshConnectors("claude", true, false);
    return servedConnectorStatuses(connectorInventory.connectorStatuses);
  }

  /** `custodied` says every seat a stop would leave running is held outside this process. A hosted
   *  Manager holds only some of its seats, so it says so only while every live seat has a custody
   *  reference; with any seat in its process it reads `legacy`, which understates and never overstates. */
  private custodyReport(): ManagerStatus["custody"] {
    if (this.config.execution === "none") return "none";
    const runtime = this.requiredRuntime;
    if (runtime instanceof HostedPtyRuntime)
      return [...this.agents.values()].every((a) => a.handle.reference !== undefined) ? "custodied" : "legacy";
    return runtime.kind === "pty" && runtime.supportsRelease === true ? "custodied" : "legacy";
  }

  /** The served manager-level health summary. Given an owner, `agentCount` counts only that owner's
   *  seats, as `ps` lists them ({@link psOwnerFilter}), so a person reading a shared Manager does not
   *  learn how many seats other owners hold on it. */
  managerStatusData(ownerFilter: string | undefined, setupClaude = false): ManagerStatus {
    this.parts.connectorInventory.refreshConnectors(undefined, setupClaude, false);
    const machine = hostMachine();
    return {
      instanceId: this.managerInstanceId,
      lifecycleUid: this.config.managerLifecycleUid,
      host: hostname(),
      ...(machine ? { machine } : {}),
      version: MANAGER_VERSION,
      execution: this.config.execution,
      runtime: this.runtimeKind,
      custody: this.custodyReport(),
      runHosting: this.config.execution !== "none" && (this.remoteAuthority ? this.remoteAuthority.runHosting !== undefined : !this.userMode && this.auth !== undefined),
      terminalSessions: this.config.execution !== "none",
      agentCount: ownerFilter === undefined ? this.agents.size : [...this.agents.values()].filter((a) => a.userOwner === ownerFilter).length,
      ...(ownerFilter === undefined ? { slotLimit: {
        maxAgents: this.config.maxAgents,
        aboveLimit: this.agents.size > this.config.maxAgents,
        ...(this.config.maxAgentsWarning ? { warning: this.config.maxAgentsWarning } : {}),
      } } : {}),
      uptimeMs: Date.now() - this.config.startedAtMs,
      connectors: servedConnectorStatuses(this.parts.connectorInventory.connectorStatuses),
      classSpawn: this.classSpawnEnabled(),
      staticReconciliation: this.staticReconciliationStatus(),
      stopImpact: this.stopImpactData(ownerFilter),
    };
  }

  /** Native stop policy and pending-work snapshot without refreshing connector binaries. */
  stopImpactData(ownerFilter: string | undefined): ManagerStopImpact {
    return {
      agentScope: ownerFilter === undefined ? "manager" : "owner-filtered",
      observedAt: new Date().toISOString(),
      maintenance: this.maintenanceState,
      resumeRequired: this.resumeRequired,
      stopping: this.leaseStopping,
      ...this.deps.pendingWork(),
      agents: [...this.agents.values()]
        .filter((a) => ownerFilter === undefined || a.userOwner === ownerFilter)
        .map((a): ManagerStopImpact["agents"][number] => ({
          name: a.name,
          id: a.id,
          lifecycleUid: a.lifecycleUid,
          mode: a.handle.kind,
          defaultAction: this.maintenanceState !== "active" || this.resumeRequired
            ? "stop-retaining-state" : this.isProcessBoundSeat(a) ? "stop" : "release-custody",
          withAgentsAction: this.maintenanceState !== "active" || this.resumeRequired ? "stop-retaining-state" : "stop",
        })),
      // The same digest form `opResumePreserved` binds, so a preserved-exit stop and the later
      // resume name one inventory.
      ...(this.maintenanceState !== "active" && this.preservationAttemptId && this.preservationInventory
        ? { preservation: { attemptId: this.preservationAttemptId, inventorySha256: createHash("sha256").update(JSON.stringify(this.preservationInventory)).digest("hex") } }
        : {}),
    };
  }

  /** Managed agents cross-referenced with live presence (the manager sees the roster).
   *
   *  `ownerFilter`: restrict to agents whose spawn-time stored `userOwner` equals it (the ps/status
   *  owner-domain bound); undefined = unbounded. {@link NO_OWNER_MATCHES} matches nothing. */
  list(ownerFilter?: string, includeRecovery = false) {
    const records = this.ep.getRoster();
    const roster = new Map(records.map((p) => [p.card.name, p]));
    const observedAt = Date.now();
    // The roster is only evidence while THIS observer's presence watch is fresh. A stale view
    // (whole-bucket silence past TTL) or an unpopulated one (snapshot not yet replayed) cannot
    // support "offline" or "absent" for anyone: a live deployment on 2026-09-09 rendered every live seat as
    // one of those for hours after the presence stream was recreated under a still-open watch.
    // Carry the view state on the row so the renderer can say "unknown" instead of a verdict.
    // An endpoint that reports no view (test doubles built on `getRoster` alone) is read as
    // `current`: that is exactly what every row meant before the field existed.
    const view = typeof this.ep.presenceView === "function" ? this.ep.presenceView() : { state: "current" as const };
    const liveRows = [...this.agents.values()].filter((a) => ownerFilter === undefined || a.userOwner === ownerFilter).map((a) => {
      // USER MODE: a detached agent's bearer-refresh death is silent everywhere except here — its
      // bearer command writes each attempt's outcome to the health file, and `ps` renders it
      // FAIL-CLOSED: a failed record is the failure + repair sentence; a missing/malformed or
      // stale record on a live agent is auth-unknown/auth-stale, NEVER silently healthy.
      const health = a.userOwner
        ? agentAuthState(a.secretPaths?.health ?? agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid).health)
        : undefined;
      // The connector-reported provider from presence (#785): the live roster card's `meta.provider`,
      // when it is a non-empty string. Absent when the connector reported none — never fabricated.
      // The seat's own record first: `set-name` may have given it another display name than its alias.
      const seen = records.find((p) => this.parts.seatStop.isOwnPresence(a, p)) ?? roster.get(a.name);
      const presenceIdentityVerified = this.parts.seatStop.isOwnPresence(a, seen);
      const currentOwnPresence = view.state === "current" && presenceIdentityVerified ? seen : undefined;
      const providerMeta = seen?.card.meta?.provider;
      const provider = typeof providerMeta === "string" && providerMeta ? providerMeta : undefined;
      const wakeMeta = currentOwnPresence?.card.meta?.["ai.cotal.claude.idle-wake"];
      const wakeFields = wakeMeta && typeof wakeMeta === "object" && !Array.isArray(wakeMeta) ? wakeMeta as Record<string, unknown> : undefined;
      const connectorVersionMeta = wakeFields?.connectorVersion;
      const harnessVersionMeta = wakeFields?.harnessVersion;
      const commandReaderMeta = wakeFields?.commandReader;
      // The harness-reported condition beside the mesh status (#618): a turn that died upstream reads
      // `waiting` with `rate_limit` here, not a bare `waiting`. Absent when the connector reported none.
      // Projected field by field like `provider`: a malformed peer row must not fail this reply's schema.
      const reported = seen?.condition;
      const condition = (reported?.source !== "claude-idle-wake" || currentOwnPresence !== undefined) && typeof reported?.code === "string" && reported.code
          ? {
              code: reported.code,
              ...(typeof reported.source === "string" ? { source: reported.source } : {}),
              ...(typeof reported.message === "string" ? { message: reported.message } : {}),
              ...(typeof reported.since === "number" && Number.isFinite(reported.since) ? { since: reported.since } : {}),
            }
          : undefined;
      const liveWakeDiagnostics = currentOwnPresence?.condition?.source === "claude-idle-wake"
        ? { connectorVersion: typeof connectorVersionMeta === "string" ? connectorVersionMeta : a.startupDiagnostics?.connectorVersion ?? "unknown", commandReaderAttached: commandReaderMeta === "attached",
            ...(a.startupDiagnostics?.startupOutcome ? { startupOutcome: a.startupDiagnostics.startupOutcome } : {}),
            ...(a.startupDiagnostics?.promptMatched !== undefined ? { promptMatched: a.startupDiagnostics.promptMatched } : {}),
            ...(typeof harnessVersionMeta === "string" ? { harnessVersion: harnessVersionMeta } : {}),
            ...(typeof currentOwnPresence.condition.message === "string" && currentOwnPresence.condition.message ? { commandReaderReason: currentOwnPresence.condition.message } : {}) }
        : undefined;
      const currentWakeDiagnostics = commandReaderMeta === "attached"
        ? { connectorVersion: typeof connectorVersionMeta === "string" ? connectorVersionMeta : a.startupDiagnostics?.connectorVersion ?? "unknown",
            commandReaderAttached: true,
            ...(a.startupDiagnostics?.startupOutcome ? { startupOutcome: a.startupDiagnostics.startupOutcome } : {}),
            ...(a.startupDiagnostics?.promptMatched !== undefined ? { promptMatched: a.startupDiagnostics.promptMatched } : {}),
            ...(typeof harnessVersionMeta === "string" ? { harnessVersion: harnessVersionMeta } : {}) }
        : liveWakeDiagnostics;
      const liveStartupNotice = currentOwnPresence?.condition?.source === "claude-idle-wake" && typeof currentOwnPresence.condition.message === "string"
        ? `no proven idle wake: ${currentOwnPresence.condition.message}` : undefined;
      // The seat's last harness-reported work progress (#618). `ts` is only its heartbeat, so a turn
      // that stopped advancing reads as an old `activeAt` beside a live process. Absent when none was reported.
      const activeAtReported = seen?.activeAt;
      const activeAt = typeof activeAtReported === "number" && Number.isFinite(activeAtReported) ? activeAtReported : undefined;
      // How long an offline verdict has stood (#1208): the seat's last heartbeat before it went
      // offline. Only beside a verdict, since a stale or unpopulated view dates nothing, only from the
      // seat's own record, since `seen` falls back to a name match and a same-named foreign peer or an older
      // incarnation must not date this seat, and only when the seat's unvalidated `ts` fits the row
      // schema, so one odd record cannot fail the reply.
      const offlineSince = view.state === "current" && this.parts.seatStop.isOwnPresence(a, seen) && seen.status === "offline" && Number.isSafeInteger(seen.ts) && seen.ts >= 0
        ? seen.ts
        : undefined;
      const { pid, status } = observeSeat(a.handle);
      return {
        name: a.name,
        // The spawned agent's id (nkey, or the user-mode principal) — lets an operator tool (e.g.
        // `cotal down -f`) match a ledger entry by name AND id before stopping, so it never stops a
        // same-named foreign agent.
        id: a.id,
        role: a.role,
        agent: a.agent,
        space: this.config.space,
        mode: a.handle.kind,
        status,
        uptimeMs: Date.now() - a.startedAt,
        mesh: seen?.status ?? "absent",
        ...(a.joinIssue ? { joinHealth: { state: "degraded" as const, reason: a.joinIssue } } : {}),
        ...(condition ? { condition } : {}),
        ...(liveStartupNotice ?? a.startupNotice ? { startupNotice: liveStartupNotice ?? a.startupNotice } : {}),
        ...(currentWakeDiagnostics ?? a.startupDiagnostics ? { startupDiagnostics: currentWakeDiagnostics ?? a.startupDiagnostics } : {}),
        ...(activeAt !== undefined ? { activeAt } : {}),
        // `current` is the only state in which `mesh` is a verdict; the other two are the
        // observer's own condition and travel on the row (older CLIs ignore the field).
        meshView: view.state,
        presenceIdentityVerified,
        ...(view.state === "current" && presenceIdentityVerified ? { presenceObservedAt: observedAt } : {}),
        ...(offlineSince !== undefined ? { offlineSince } : {}),
        // The incarnation coordinate (SPEC 13.1) — with `id`, exactly what a v0.4 caller needs to
        // build a targeted (`despawn`/`attach`) request against THIS incarnation.
        lifecycleUid: a.lifecycleUid,
        // #651 enrichment: per-seat facts the manager ALREADY holds, carried on the row so `ps
        // --wide`/`--json` can surface them without a new collection path. All optional in the row
        // schema: a fact this backend did not record serializes absent, never fabricated (the
        // pid is absent on runtimes that do not own a real process; a launch may pin no model).
        model: a.launch.model,
        variant: a.launch.variant,
        ...(provider ? { provider } : {}),
        cwd: a.launch.cwd,
        pid,
        spawner: a.spawner,
        instanceId: this.managerInstanceId,
        host: hostname(),
        // #1500: the session a `--resume` seat forked, with its title and transcript hash once the
        // seat has recorded them.
        ...(a.launch.forkSource ? { resume: this.forkProvenance(a) ?? { source: a.launch.forkSource } } : {}),
        ...(health && health.state !== "ok" ? { authHealth: health.state, authReason: this.deps.accessReason(a, health.reason) } : {}),
      };
    });
    type Detail = { boot: string } & (RecoveryResult | { state: "waiting" });
    const rows: ((typeof liveRows[number] | AsleepPsRow) & { recovery?: Detail })[] =
      [...liveRows, ...this.deps.asleepRows(ownerFilter)];
    const identity = includeRecovery && bootIdentity();
    if (!identity) return rows;
    // Only decorate visible lifecycles. Never expose the host's raw boot identifier.
    const boot = createHash("sha256").update(JSON.stringify([this.config.space, this.managerInstanceId, identity])).digest("hex");
    return rows.map(row => {
      const result = this.deps.recoveryFor(row.lifecycleUid);
      if (!result) return row;
      const recovery: Detail = result.state === "not-started" ? { boot, state: result.state, reason: result.reason } : { boot, state: result.state };
      return { ...row, recovery };
    });
  }
}
