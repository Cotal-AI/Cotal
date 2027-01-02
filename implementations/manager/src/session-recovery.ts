import { buildExecutionLaunch, type ExecutionConnector } from "./execution-connector.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  discardLaunchArtifacts, EpEnvelopeError, loadCotalConfig, modelPolicyEnv, rejectionText, SpawnRefused,
  type AttachSession, type CotalEndpoint, type LaunchOpts, type LaunchSpec, type RuntimeReference,
} from "@cotal-ai/core";
import type { ControlEndpoint } from "@cotal-ai/core";
import { decideLaunchConsent, isTrustedProject, prepareSeatSkills } from "@cotal-ai/workspace";
import type { ForkProvenance, FreeSlotCause, ManagedAgent, ManagerResumeAgent } from "./manager.js";
import type { AgentHandle, ExecutionRuntime } from "./runtime/index.js";
import { beforeWorkScopeLaunch, type ScopedLaunchSpec } from "./runtime/work-scope.js";
import { EndingNote } from "@cotal-ai/seat";
import { beginSeatEnding, bindSeatEnding, observedSeatEndAt, runEnding, seatEndingOf, stopSeatRun, type EndingLaunch } from "./seat-ending.js";
import { launchEvidence } from "./runtime/stopped-processes.js";
import { confirmReadyRun, type SessionObservation } from "./confirmed-run.js";
import { writeSeatRecord } from "./resume.js";
import { writeContinuityAssignment } from "./launch.js";
import { formatRecoveryOutcome, recoverPreContinuationSession, type LegacyRecoveryContext, type RetainedSessionResult } from "./legacy-session-recovery.js";
import { controlSession, controlSessionBy } from "./control-session.js";
import { decideFullAccess } from "./full-access.js";
import { launchPinOf, pinsSession } from "./launch-pin.js";
import { attestLaunchOwner } from "./launch-owner-match.js";
import { otherPerson } from "./other-person.js";
import type { RetainedAccess } from "./retained-access.js";
import { RESTART_WORK_EXIT_MS, withTimeout } from "./manager-timeout.js";
import type { Manager } from "./manager.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerParts } from "./manager-parts.js";
import type { ManagerStartState } from "./manager-start-state.js";

const SESSION_RESTART_LIMIT = 3;
/** How long a session proof waits after readiness: on its own, or as the floor a wake keeps when its
 *  readiness ended late in its budget. */
export const SESSION_PROOF_MS = 15_000;
const SESSION_RESTART_WINDOW_MS = 120_000;

type Readiness = { ok: true; operator?: string } | { ok: false; uncertain?: boolean; running?: boolean; deliberate?: boolean; detail: string };

/** Lifecycle and runtime operations used to prove and recover one managed host session. */
export interface SessionRecoveryDeps {
  executionRefusal: () => string;
  endpoint: () => CotalEndpoint;
  beginLifecycle: () => (() => void) | undefined;
  managedPrincipal: (agent: ManagedAgent) => string;
  /** {@link decideFullAccess}, for a recovery, which nobody asks for. */
  fullAccess: (connector: ExecutionConnector, launch: LaunchOpts) => Promise<true | undefined>;
  inlineSnapshotChange: (agent: ManagedAgent) => string | undefined;
  agentFor: (name: string) => ManagedAgent | undefined;
  recoveryHost: () => Manager["sleepComponent"]["recoveryHost"];
  maintenanceState: () => "active" | "preserving" | "preserved";
  resolveConnector: (name: string) => Promise<ExecutionConnector>;
  runtimeFor: (kind?: string) => ExecutionRuntime;
  reserveCustody: (runtime: ExecutionRuntime) => RuntimeReference | Promise<RuntimeReference> | undefined;
  recordSlotCustody: (agent: { name: string; id: string; lifecycleUid: string }, reference: RuntimeReference) => Promise<void>;
  restoreRefusedCustody: (agent: ManagedAgent, reserved: RuntimeReference, previous?: RuntimeReference) => Promise<void>;
  spawnCustodied: (runtime: ExecutionRuntime, name: string, spec: LaunchSpec, cwd: string, reserved: RuntimeReference | undefined, connector: string) => Promise<AgentHandle>;
  awaitReadiness: (agent: ManagedAgent, timeoutMs: number, opts: { reapOnExit?: boolean; joinedAfter?: number }) => Promise<Readiness>;
  recordSlotRuntime: (agent: ManagedAgent) => Promise<void>;
  refreshSeatRecord: (agent: ManagedAgent) => void;
  resumeEntryOf: (...args: Parameters<Manager["resumeEntryOf"]>) => ReturnType<Manager["resumeEntryOf"]>;
  validateRetainedAuthority: (...args: Parameters<Manager["validateRetainedAuthority"]>) => ReturnType<Manager["validateRetainedAuthority"]>;
  watchExit: (agent: ManagedAgent) => void;
  tail: (session: AttachSession) => Promise<string>;
  stopHandle: (agent: ManagedAgent, graceful: boolean, cause: FreeSlotCause) => void;
}

/** Builds the {@link SessionRecoveryDeps} for a Manager. It reads Manager members by name at each use, so a
 *  field the Manager assigns later is current and a member a test replaces on the instance is the one that runs. */
export function sessionRecoveryDeps(m: Manager): SessionRecoveryDeps {
  return {
    executionRefusal: () => m["executionRefusal"](),
    endpoint: () => m["ep"],
    beginLifecycle: () => m["beginLifecycle"](),
    managedPrincipal: (agent) => m["managedPrincipal"](agent),
    fullAccess: (connector, launch) => decideFullAccess(m, connector, launch),
    inlineSnapshotChange: (agent) => m["inlineSnapshotChange"](agent),
    agentFor: (name) => m["agents"].get(name),
    recoveryHost: () => m["sleepComponent"]["recoveryHost"],
    maintenanceState: () => m["maintenanceState"],
    resolveConnector: (name) => m["resolveConnector"](name),
    runtimeFor: (kind) => m["runtimeFor"](kind),
    reserveCustody: (runtime) => m["reserveCustody"](runtime),
    recordSlotCustody: (agent, reference) => m["recordSlotCustody"](agent, reference),
    restoreRefusedCustody: (agent, reserved, previous) => m["seatCustody"].restoreRefusedCustody(agent, reserved, previous),
    spawnCustodied: (runtime, name, spec, cwd, reserved, connector) => m["spawnCustodied"](runtime, name, spec, cwd, reserved, connector),
    awaitReadiness: (agent, timeoutMs, opts) => m["awaitReadiness"](agent, timeoutMs, opts),
    recordSlotRuntime: (agent) => m["recordSlotRuntime"](agent),
    refreshSeatRecord: (agent) => m["refreshSeatRecord"](agent),
    resumeEntryOf: (...args) => m["resumeEntryOf"](...args),
    validateRetainedAuthority: (...args) => m["validateRetainedAuthority"](...args),
    watchExit: (agent) => m["watchExit"](agent),
    tail: (session) => m["tail"](session),
    stopHandle: (agent, graceful, cause) => m["stopHandle"](agent, graceful, cause),
  };
}

/** Session-state proof, transcript provenance, continuity assignments and bounded crash recovery. */
export class SessionRecovery {
  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: SessionRecoveryDeps, private readonly state: ManagerStartState, private readonly parts: Pick<ManagerParts, "connectorInventory" | "harnessResolution" | "seatStop">) {}
  private get managerInstanceId(): string { return this.state.managerInstanceId!; }

  readSessionStatePath(path: string):
    | { sessionId: string; status: "running" | "quit" }
    | { connector: string; status: "prompt"; prompt: string; cwd: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error("the connector session state is malformed");
      throw new Error(`cannot read connector session state ${path}: ${rejectionText(error)}`);
    }
    const state = parsed as { version?: unknown; sessionId?: unknown; status?: unknown; connector?: unknown; prompt?: unknown; cwd?: unknown };
    if (state.version === 1 && typeof state.sessionId === "string" && state.sessionId.trim() && state.sessionId.length <= 4096 &&
        (state.status === "running" || state.status === "quit"))
      return { sessionId: state.sessionId, status: state.status };
    if (state.version === 2 && state.status === "prompt" && typeof state.connector === "string" && /^[a-z0-9-]{1,64}$/.test(state.connector) &&
        typeof state.prompt === "string" && state.prompt.trim() && state.prompt.length <= 1024 &&
        typeof state.cwd === "string" && state.cwd.trim() && state.cwd.length <= 4096)
      return { connector: state.connector, status: "prompt", prompt: state.prompt, cwd: state.cwd };
    throw new Error(`connector session state ${path} is malformed`);
  }

  readManagedSessionState(a: ManagedAgent):
    | { sessionId: string; status: "running" | "quit" }
    | { connector: string; status: "prompt"; prompt: string; cwd: string } {
    const path = a.restart?.sessionStatePath ?? a.adoptedSessionStatePath;
    if (!path) throw new Error("connector supplied no session state path");
    return this.readSessionStatePath(path);
  }

  /** Resolve a retained seat's session binding from the inventory, pointer file, registered
   *  pre-continuation recoverer, or Pi upgrade bridge. Returns a closed typed result so callers
   *  distinguish a provable binding from a no-binding outcome without inspecting a session id. */
  async retainedSessionId(
    entry: ManagerResumeAgent,
    connector: ExecutionConnector,
    context: LegacyRecoveryContext,
  ): Promise<RetainedSessionResult> {
    if (entry.launch.sessionId) return { kind: "bound", sessionId: entry.launch.sessionId };
    if (!connector.supportsSessionContinuation) return { kind: "not-applicable" };
    const statePath = entry.launch.sessionStatePath;
    if (statePath) {
      try {
        const state = this.readSessionStatePath(statePath);
        if (state.status === "prompt")
          throw new Error(`${state.connector} is waiting at prompt ${JSON.stringify(state.prompt)} for directory ${JSON.stringify(state.cwd)}`);
        return { kind: "bound", sessionId: state.sessionId };
      } catch (error) {
        throw new Error(
          `retained ${connector.name} agent ${entry.name} recorded session state ${statePath} that cannot be read ` +
            `(${rejectionText(error)}); refusing to resume fresh and lose its context`,
        );
      }
    }
    // Older Jcode inventories have no binding. Leave the launch untargeted so Jcode can
    // use its private home and the same session selection or fork it used before the upgrade.
    if (connector.name === "jcode") return { kind: "not-applicable" };
    const recovered = recoverPreContinuationSession({ workspaceRoot: this.config.workspaceRoot, entry, connector, context });
    if (recovered !== undefined) {
      const result = await recovered;
      if (connector.name === "claude" && result.kind === "no-binding") {
        console.error(`legacy claude recovery: ${formatRecoveryOutcome(result)}; resuming in a new conversation`);
        return { kind: "not-applicable" };
      }
      return result;
    }
    if (connector.name !== "pi" && connector.name !== "smoke-pi-recovery")
      throw new Error(
        `retained ${connector.name} agent ${entry.name} has no sessionId in its older inventory; refusing to resume fresh and lose its context`,
      );
    const path = join(this.config.workspaceRoot, ".cotal", "pi-sessions", `${entry.name}-${entry.identity.lifecycleUid}.json`);
    try {
      const state = this.readSessionStatePath(path);
      if (state.status === "prompt")
        throw new Error(`${state.connector} is waiting at prompt ${JSON.stringify(state.prompt)} for directory ${JSON.stringify(state.cwd)}`);
      return { kind: "bound", sessionId: state.sessionId };
    } catch (error) {
      throw new Error(
        `retained ${connector.name} agent ${entry.name} has no sessionId in its older inventory and no usable upgrade state at ${path} ` +
          `(${rejectionText(error)}). Reload the live Pi seat before the preservation cut; refusing to resume fresh and lose its context.`,
      );
    }
  }

  /** A resumed seat's fork provenance (#1500). The seat forks after it launches, so this reads the
   *  record its connector named once the seat has written it, and keeps it on the launch so the
   *  resume document carries it across a manager restart. Until the seat has written it, or when the
   *  record cannot be read or does not name this seat's source, it is absent: `ps` then shows the
   *  source id alone rather than failing the listing for every other seat. */
  forkProvenance(a: ManagedAgent): ForkProvenance | undefined {
    // A carried seat's provenance is set only by refuseCarriedFork, once its record names the claim.
    if (a.launch.resumed || a.launch.carried) return a.launch.resumed;
    a.launch.resumed = this.readForkRecord(a);
    return a.launch.resumed;
  }

  readForkRecord(a: ManagedAgent): ForkProvenance | undefined {
    if (!a.launch.resumeRecordPath || !a.launch.forkSource) return undefined;
    let record: unknown;
    try {
      record = JSON.parse(readFileSync(a.launch.resumeRecordPath, "utf8"));
    } catch {
      return undefined;
    }
    const r = (typeof record === "object" && record !== null ? record : {}) as Record<string, unknown>;
    if (r.source !== a.launch.forkSource || typeof r.transcriptSha256 !== "string" || !/^[a-f0-9]{64}$/.test(r.transcriptSha256) ||
        !(r.title === undefined || r.title === null || (typeof r.title === "string" && r.title.length <= 1024)))
      return undefined;
    return { source: r.source, ...(typeof r.title === "string" && r.title ? { title: r.title } : {}), transcriptSha256: r.transcriptSha256 };
  }

  /** Design section 9: a carried seat must fork the bytes the operator carried. Wait for its fork
   *  record and hold it to the claim; on a match it becomes the seat's provenance, otherwise the
   *  refusal is returned. A seat that writes no record cannot be shown to have forked the claim. */
  async refuseCarriedFork(a: ManagedAgent, timeoutMs: number): Promise<string | undefined> {
    const claim = a.launch.carried!;
    const deadline = Date.now() + timeoutMs;
    let record: ForkProvenance | undefined;
    while (!(record = this.readForkRecord(a))) {
      if (a.terminalizing || a.handle.status() === "exited") return `${a.name} stopped before it wrote a fork record`;
      if (Date.now() >= deadline) return `${a.name} wrote no fork record within ${timeoutMs} ms, so it cannot be shown to have forked the carried transcript`;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (record.transcriptSha256 !== claim.transcriptSha256)
      return `${a.name} forked a transcript with sha256:${record.transcriptSha256}, not the carried sha256:${claim.transcriptSha256}`;
    a.launch.resumed = { ...record, host: claim.host, transferredAt: claim.transferredAt };
    return undefined;
  }

  /** A carried seat whose launch was uncertain is held to the claim once it joins, as a started one
   *  is; the wait ends when the seat stops or exits, which its exit watcher reaps. */
  async refuseLateCarriedFork(a: ManagedAgent, timeoutMs: number): Promise<void> {
    for (;;) {
      const late = await this.deps.awaitReadiness(a, timeoutMs, { reapOnExit: false });
      if (late.ok) break;
      if (!late.uncertain || a.terminalizing) return;
    }
    const refused = await this.refuseCarriedFork(a, timeoutMs);
    if (refused === undefined || a.terminalizing || a.handle.status() === "exited") return;
    console.error(`! ${refused}; stopping it`);
    this.deps.stopHandle(a, false, "carried-fork-refused");
    this.parts.seatStop.trackStoppedHandle(a, true, "carried-fork-refused");
  }

  readManagedSession(a: ManagedAgent): string {
    const state = this.readManagedSessionState(a);
    if (state.status === "prompt")
      throw new Error(`${a.name} is waiting at a startup prompt and has no conversation to keep`);
    if (a.adoptedSessionStatePath && state.sessionId !== a.launch.sessionId)
      throw new Error(`${a.name}'s recorded conversation does not match the one proved during takeover`);
    if (a.agent === "hermes" && a.launch.sessionId !== undefined && state.sessionId !== a.launch.sessionId)
      throw new Error(`${a.name}'s recorded Hermes profile does not match the conversation it started with`);
    // A Claude Code seat is held to the session its launch pinned and its host proved. Its state file
    // is writable by any process of the account and follows /clear and /resume, so a change there is
    // refused, not followed, and a seat with no captured pin has no session to hold it to.
    if (!pinsSession(a.agent)) return state.sessionId;
    const pinned = a.adoptedSessionStatePath ? a.launch.sessionId : launchPinOf(a.control);
    if (pinned === undefined)
      throw new Error(`${a.name}'s session was not recorded before it started, so a Claude Code seat cannot be held to it`);
    if (state.sessionId !== pinned) {
      console.error(`! ${a.name}: recorded session changed from ${pinned} to ${state.sessionId}`);
      throw new Error(`${a.name} has moved to another conversation than the one it started with, so it cannot be kept`);
    }
    return state.sessionId;
  }

  /** Re-record an exact seat's assignment at a proven session, so crash recovery, a preserved resume
   *  and the next manifest launch never pick different sessions. */
  recordContinuity(a: ManagedAgent, sessionId: string): void {
    if (a.continuity) writeContinuityAssignment(this.config.workspaceRoot, { ...a.continuity, sessionId });
  }

  /** At a stop boundary the connector's session record is the last proof of the session an exact
   *  seat ran, including one it switched to itself. A failed write is logged; the stop goes on. */
  recordContinuityAtStop(a: ManagedAgent, boundary: string): void {
    if (!a.continuity || !a.restart?.armed) return;
    try {
      this.recordContinuity(a, this.readManagedSession(a));
    } catch (error) {
      console.error(`! ${a.name}: continuity: exact assignment not updated at ${boundary}: ${rejectionText(error)}`);
    }
  }

  async awaitManagedSessionState(a: ManagedAgent, deadline = performance.now() + SESSION_PROOF_MS): Promise<{ sessionId: string; status: "running" | "quit" }> {
    let last = "session state not written yet";
    let prompt: { connector: string; prompt: string; cwd: string } | undefined;
    const promptFailure = (): string | undefined => prompt
      ? `${prompt.connector} is waiting at prompt ${JSON.stringify(prompt.prompt)} for directory ${JSON.stringify(prompt.cwd)}`
      : undefined;
    while (performance.now() < deadline) {
      try {
        const state = this.readManagedSessionState(a);
        if (state.status === "prompt") prompt = state;
        else return state;
      } catch (error) {
        last = rejectionText(error);
      }
      if (a.handle.status() === "exited") throw new Error(promptFailure() ?? "process exited before writing session state");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(promptFailure() ?? `connector did not write session state (${last})`);
  }

  /** Bind a continuation-capable connector only after its process is ready. The file proves the
   *  latest in-process session (including Pi /resume); the authenticated socket proves this process
   *  owns that session now. Presence may lead session_start by milliseconds, so both proofs are
   *  awaited within a bounded readiness window rather than read once. `deadline`, on the monotonic
   *  clock (`performance.now()`), is when a wake's proofs must arrive by, when the caller has one: the
   *  end of its readiness budget or 15 s after readiness ended, whichever is later. Both proofs share
   *  what is left of it, and a reply after it proves nothing. */
  async armSessionRecovery(a: ManagedAgent, deadline?: number): Promise<void> {
    if (!a.restart || !a.control) return;
    const state = await this.awaitManagedSessionState(a, deadline);
    if (state.status !== "running") throw new Error("connector reported a deliberate quit before readiness completed");
    // A Claude Code seat proves its session through its host's own SessionStart, which must name the
    // session the launch pinned; the state file alone is not that proof, and no pin is no proof.
    if (!pinsSession(a.agent)) {
      await this.awaitRecoveredSession(a, state.sessionId, a.handle, a.control, deadline);
      a.restart.armed = true;
      return;
    }
    const pinned = launchPinOf(a.control);
    if (pinned === undefined) throw new Error("its launch's session was not recorded before it started");
    await this.awaitRecoveredSession(a, pinned, a.handle, a.control, deadline);
    a.restart.armed = true;
  }

  /** Arm a freshly spawned seat. A launch whose spec names no state file never gets here (a Claude
   *  Code seat opened at its session picker), so it is armed as a connector without continuation is.
   *  A Claude Code seat whose host has not proved its session, because it sits at a screen before its
   *  first SessionStart or started another session, keeps running unarmed: it refuses sleep and is
   *  retired rather than restarted if it exits. Any other failure stops the seat, as before. */
  async armAtSpawn(a: ManagedAgent): Promise<boolean> {
    try {
      await this.armSessionRecovery(a);
      return true;
    } catch (error) {
      if (!pinsSession(a.agent)) throw error;
      console.error(`! ${a.name}: its Claude Code session is not proved (${rejectionText(error)}); it keeps running, cannot sleep, and is retired rather than restarted if it exits`);
      return false;
    }
  }

  private readonly sessionProofs = new WeakMap<AgentHandle, SessionObservation>();

  /** A proof is consumed once, after the matching live record has been written. */
  confirmRecordedRun(agent: ManagedAgent): void {
    const proof = this.sessionProofs.get(agent.handle);
    if (!proof) return;
    this.sessionProofs.delete(agent.handle);
    try {
      if (this.deps.agentFor(agent.name) !== agent || this.deps.recoveryHost()?.soleManager(this.managerInstanceId) !== true) return;
      confirmReadyRun(this.config.workspaceRoot, this.config.space, this.managerInstanceId, agent, proof);
    } catch { /* The running seat stays usable. An uncertain observation gives no restart evidence. */ }
  }

  async awaitRecoveredSession(
    a: ManagedAgent,
    expected: string,
    handle: AgentHandle = a.handle,
    control: ControlEndpoint | undefined = a.control,
    budget?: number,
  ): Promise<void> {
    // A caller's budget is a hard end: a reply after it proves nothing. With none, the 15 s bounds only
    // when a new query may start, as it always has.
    const deadline = budget ?? performance.now() + SESSION_PROOF_MS;
    let last = "control endpoint not ready";
    const execution = this.deps.recoveryHost?.() && handle.workReference ? launchEvidence(handle) : undefined;
    while (performance.now() < deadline) {
      if (handle.status() === "exited") throw new Error("replacement process exited before reporting its session");
      if (control) {
        try {
          const reported = budget === undefined ? await controlSession(control) : await controlSessionBy(control, budget);
          if (reported !== expected) throw new Error(`replacement reported session ${reported}, expected ${expected}`);
          if (execution) this.sessionProofs.set(handle, { sessionId: expected, execution });
          return;
        } catch (error) {
          last = rejectionText(error);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`replacement did not prove session ${expected} (${last})`);
  }

  /** Restart one managed process in place. Identity, lifecycle, credentials, durables, children,
   *  and the manager row remain owned; only the process handle/control endpoint change. Budget
   *  comes from `restart.policy` when spawn carried `supervise`; otherwise the session-recovery
   *  constants. Spending the budget falls through to normal retirement. */
  recoverManagedSession(a: ManagedAgent): void {
    if (this.config.execution === "none") throw new EpEnvelopeError("unimplemented", this.deps.executionRefusal());
    const restart = a.restart;
    if (!restart || !restart.armed || restart.recovering || a.terminalizing) return;
    const release = this.deps.beginLifecycle();
    if (!release) return; // preservation owns the cut once the lifecycle fence closes
    const now = Date.now();
    const limit = restart.policy?.restarts ?? SESSION_RESTART_LIMIT;
    const windowMs = restart.policy?.windowMs ?? SESSION_RESTART_WINDOW_MS;
    const supervised = restart.policy !== undefined;
    restart.crashes = restart.crashes.filter((at) => now - at < windowMs);
    restart.crashes.push(now);
    if (restart.crashes.length > limit) {
      console.error(`! ${a.name}: ${supervised ? "supervised " : ""}crash loop (${restart.crashes.length} crashes in ${windowMs / 1000}s)`);
      this.parts.seatStop.retireAfterExit(a, supervised ? "supervise-crash-loop" : "pi-crash-loop");
      release();
      return;
    }
    // An inline seat relaunches from its snapshot, so one that changed after launch, or a recorded
    // path that names another file, would start a session its spawn never accepted. Every in-place
    // restart passes here; the resume cut and a successor's restart make the same two checks in
    // inventoryReferenceError.
    const changed = this.deps.inlineSnapshotChange(a);
    if (changed) {
      console.error(`! ${a.name}: ${changed} - the managed seat cannot restart`);
      this.parts.seatStop.retireAfterExit(a, "inline-snapshot-changed");
      release();
      return;
    }
    restart.recovering = true;
    this.restartAfterExit(a, restart, limit, release);
  }

  private restartAfterExit(a: ManagedAgent, restart: NonNullable<ManagedAgent["restart"]>, limit: number, release: () => void): void {
    const supervised = restart.policy !== undefined;
    const fenced = () => this.config.shutdownReadiness.signal.aborted || this.deps.maintenanceState() !== "active";
    const stillWanted = () => this.deps.agentFor(a.name) === a && !a.terminalizing && !fenced();
    void (async () => {
      const predecessor = a.handle;
      const firstEndAt = observedSeatEndAt(predecessor, Date.now());
      const previousControl = a.control;
      const previousStatePath = restart.sessionStatePath;
      let replacement: AgentHandle | undefined;
      let stoppedSessionId: string | undefined;
      let launchingReplacement = false;
      let replacementWork: RuntimeReference | undefined;
      let claimedCustody: RuntimeReference | undefined;
      try {
        try { if (previousStatePath && this.readManagedSessionState(a).status === "running") stoppedSessionId = this.readManagedSession(a); }
        catch { /* The restart and stopped record still require their own session proof. */ }
        // A dead PTY leader may have left tool processes in other sessions. Never build or launch
        // a replacement until the runtime proves the whole prior execution closed.
        if (!predecessor.waitForWorkExit)
          throw new Error(`runtime "${a.handle.kind}" cannot prove prior local work ended; automatic restart refused`);
        await withTimeout(predecessor.waitForWorkExit(), RESTART_WORK_EXIT_MS,
          `prior local work was not proved ended within ${RESTART_WORK_EXIT_MS}ms; automatic restart refused`);
        if (!stillWanted()) return;
        const connector = await this.deps.resolveConnector(a.agent);
        if (!stillWanted()) return;
        const unavailable = await connector.launchUnavailable?.({ cwd: a.launch.cwd, seat: this.parts.harnessResolution.launchSeat(a.name, a.lifecycleUid) });
        if (unavailable !== undefined) throw new Error(unavailable);
        await this.parts.connectorInventory.refreshConnectors(connector.name, true);
        if (!stillWanted()) return;
        const { opts, spec, continueSession, authority } = await this.buildRestart(a, restart, connector, stoppedSessionId);
        if (!stillWanted()) {
          discardLaunchArtifacts(spec.artifacts);
          return;
        }
        const wanted = this.deps.managedPrincipal(a);
        const joinedAfter = this.deps.endpoint().getRoster()
          .filter((p) => p.card.id === wanted && p.lifecycleUid === a.lifecycleUid)
          .reduce((max, p) => Math.max(max, p.ts), 0) + 1;
        // Same ordering as the spawn path: the replacement seat's reference is recorded on the
        // still-active slot before its processes exist, so a crash here never strands it.
        const runtime = this.deps.runtimeFor(a.launch.runtime);
        const custody = await this.deps.reserveCustody(runtime);
        if (!stillWanted()) { discardLaunchArtifacts(spec.artifacts); return; }
        if (custody) {
          claimedCustody = custody;
          await this.deps.recordSlotCustody(a, custody);
        }
        if (!stillWanted()) {
          discardLaunchArtifacts(spec.artifacts); // No spawn was attempted, so no child can use them.
          if (fenced()) await this.restorePredecessorCustody(a, predecessor, claimedCustody);
          return;
        }
        launchingReplacement = true;
        const ending = beginSeatEnding(this.config.workspaceRoot, this.config.space, this.managerInstanceId, a.lifecycleUid, false);
        const endingLaunch: EndingLaunch = spec;
        endingLaunch[runEnding] = ending;
        spec[beforeWorkScopeLaunch] = (reference, pid) => {
          replacementWork = reference;
          if (a.keepAfterHostRestart) {
            this.recordReplacement(a, reference, pid, continueSession, authority);
            bindSeatEnding(ending, this.config.workspaceRoot, this.config.space, a.name, a.lifecycleUid);
          }
        };
        const handle = await this.deps.spawnCustodied(runtime, a.name, spec, a.launch.cwd, custody, a.agent);
        if (spec.startupNotice) console.warn(spec.startupNotice);
        replacement = handle;
        launchingReplacement = false;
        // Jcode proves the session only after its provider-backed readiness check, which can take
        // longer than SESSION_PROOF_MS even when the requested conversation is healthy.
        if (continueSession === undefined || connector.name === "jcode") {
          const previousHandle = a.handle;
          a.handle = handle;
          a.control = spec.control;
          try {
            const readiness = await this.deps.awaitReadiness(a, connector.readinessTimeoutMs ?? this.config.readinessTimeoutMs, {
              reapOnExit: false,
              joinedAfter,
            });
            if (!readiness.ok) throw new Error(readiness.detail);
          } catch (error) {
            a.handle = previousHandle;
            a.control = previousControl;
            throw error;
          }
        }
        if (continueSession !== undefined) {
          await this.awaitRecoveredSession(a, continueSession, handle, spec.control);
          this.recordContinuity(a, continueSession);
        }
        if (this.deps.agentFor(a.name) !== a || a.terminalizing) {
          const note = EndingNote.unasked(seatEndingOf(handle), "unexplained", "failed-replacement", firstEndAt);
          try { stopSeatRun(handle, note, false); } catch { /* terminal path owns cleanup */ }
          return;
        }
        a.handle = handle;
        a.control = spec.control;
        if (spec.startupNotice) a.startupNotice = spec.startupNotice;
        await this.deps.recordSlotRuntime(a);
        replacement = undefined;
        restart.sessionStatePath = spec.sessionStatePath ?? restart.sessionStatePath;
        restart.opts = opts;
        if (authority) a.role = authority.role || undefined;
        Object.assign(a.launch, authority?.access);
        restart.recovering = false;
        this.deps.refreshSeatRecord(a);
        this.confirmRecordedRun(a);
        if (continueSession !== undefined)
          console.error(`! ${a.name}: recovered session ${continueSession} after crash (${restart.crashes.length}/${limit})`);
        else
          console.error(`! ${a.name}: restarted under the same lifecycle after crash (${restart.crashes.length}/${limit})`);
        this.deps.watchExit(a);
      } catch (error) {
        // A fenced refusal with no replacement is owned by stop or preservation, not crash retirement.
        if (fenced() && !replacement && (!launchingReplacement || error instanceof SpawnRefused)) {
          await this.restorePredecessorCustody(a, predecessor, claimedCustody);
          return;
        }
        let unconfirmedReplacement: true | undefined = launchingReplacement && !(error instanceof SpawnRefused) ? true : undefined;
        if (replacement) {
          try {
            const note = EndingNote.unasked(seatEndingOf(replacement), "unexplained", "failed-replacement", firstEndAt);
            stopSeatRun(replacement, note, false);
            if (!replacement.waitForWorkExit) throw new Error("the replacement has no work exit proof");
            await withTimeout(replacement.waitForWorkExit(), RESTART_WORK_EXIT_MS, "the replacement did not prove exit");
          } catch { unconfirmedReplacement = true; }
        }
        let tail = "";
        try { tail = await this.deps.tail((replacement ?? predecessor).attach()); }
        catch (error) { console.error(`! ${a.name}: last output unavailable: ${rejectionText(error)}`); }
        restart.recovering = false;
        const recovery = supervised ? "supervised restart" : "session recovery";
        console.error(`! ${a.name}: ${recovery} failed: ${rejectionText(error)}${tail ? ` - last output: ${tail}` : ""}`);
        if (this.deps.agentFor(a.name) !== a || a.terminalizing) return;
        a.handle = predecessor;
        a.control = previousControl;
        restart.sessionStatePath = previousStatePath;
        this.parts.seatStop.retireAfterExit(a, supervised ? "supervise-recovery-failed" : "pi-recovery-failed",
          replacement || launchingReplacement && !(error instanceof SpawnRefused)
            ? { handle: replacement, workReference: replacementWork, unconfirmed: unconfirmedReplacement } : undefined, stoppedSessionId);
      } finally {
        restart.recovering = false;
        release();
      }
    })();
  }

  private async restorePredecessorCustody(a: ManagedAgent, predecessor: AgentHandle, reserved: RuntimeReference | undefined): Promise<void> {
    if (!reserved) return;
    try { await this.deps.restoreRefusedCustody(a, reserved, predecessor.reference); }
    catch (error) { console.error(`! ${a.name}: could not restore predecessor custody: ${rejectionText(error)}`); }
  }

  private async buildRestart(a: ManagedAgent, restart: NonNullable<ManagedAgent["restart"]>, connector: ExecutionConnector, stoppedSessionId: string | undefined) {
    const harness = this.parts.harnessResolution.launchHarness(connector);
    if ("refusal" in harness) throw new Error(harness.refusal);
    if (a.agent === "hermes" && restart.sessionStatePath && !connector.supportsSessionContinuation)
      throw new Error("Hermes cannot continue its recorded profile in the current launch mode");
    const continueSession = connector.supportsSessionContinuation && restart.sessionStatePath !== undefined ? this.readManagedSession(a) : undefined;
    // Keep the seat's current name, model and skills, and replace the old host fields with this read's.
    const skills = prepareSeatSkills({ workspaceRoot: this.config.workspaceRoot, lifecycleUid: a.lifecycleUid, agent: a.name, space: this.config.space, choice: {} });
    const named = { ...restart.opts, skills, resolvedBinaries: harness.binaries, resolvedPath: harness.path, displayName: a.displayName, model: a.launch.model, variant: a.launch.variant, resume: undefined, reopenSession: undefined, prompt: undefined, firstCommand: undefined, autoName: undefined };
    const opts: LaunchOpts = {
      ...named,
      ...(named.userAuth && { userAuth: attestLaunchOwner(named.userAuth, this.config.remoteAuthority) }),
      ...(a.seed !== undefined && a.launch.staticManagerInstanceRoutes === true ? { managerInstanceId: this.managerInstanceId } : {}),
      ...(continueSession !== undefined && { continueSession }),
    };
    const consent = decideLaunchConsent(opts, otherPerson(this.config.remoteAuthority));
    consent.opts.fullAccess = await this.deps.fullAccess(connector, consent.opts);
    const authority = await this.refreshRestartAccess(a, stoppedSessionId);
    if (authority) opts.role = consent.opts.role = authority.role;
    const policyEnv = modelPolicyEnv(loadCotalConfig(this.config.workspaceRoot, isTrustedProject), opts.role || undefined);
    Object.assign(opts, authority?.access);
    Object.assign(consent.opts, authority?.access);
    const spec: ScopedLaunchSpec = await buildExecutionLaunch(connector, { ...consent.opts, cwd: a.launch.cwd });
    spec.env = { ...spec.env, COTAL_MANAGER_INSTANCE: this.managerInstanceId, ...policyEnv, ...consent.env };
    return { spec, opts, continueSession, authority };
  }

  private async refreshRestartAccess(a: ManagedAgent, sessionId: string | undefined) {
    if (a.userOwner === undefined) return undefined;
    const entry = this.deps.resumeEntryOf(a, undefined, sessionId ?? a.launch.sessionId);
    return this.deps.validateRetainedAuthority(entry, "restart-in-process");
  }

  private recordReplacement(a: ManagedAgent, reference: RuntimeReference, pid: number | undefined, sessionId: string | undefined, authority: { access: RetainedAccess; role?: string } | undefined): void {
    const entry = this.deps.resumeEntryOf(a, undefined, sessionId);
    writeSeatRecord(this.config.workspaceRoot, {
      version: "cotal-seat-record/v1", instanceId: this.managerInstanceId,
      agent: authority === undefined ? entry : { ...entry, role: authority.role || undefined, launch: { ...entry.launch, ...authority.access } },
      crashes: a.restart?.crashes ?? [], supervise: a.restart?.policy,
      ...launchEvidence({ pid, workReference: reference }),
    });
  }
}
