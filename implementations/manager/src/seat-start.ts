import { buildManagedLaunch, launchOptionsRefusal, type ExecutionConnector } from "./execution-connector.js";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { CLAUDE_FIRST_RUN_NOTICE, agentEnrollmentLabel, agentFilePath, controlReplyFromThrown, copyPersonaEndpoints, describeCleanupFailures, DEV_OWNER, EpEnvelopeError, EventStateConflictError, grantOverreach, lifecycleBlocked, loadCotalConfig, lowerPersonaEndpoints, managedRetirementOpId, mintAcceptedToken, mintGeneration, mintLifecycleUid, modelPolicyEnv, modelPolicyRefusal, newIdentity, parsePrincipalKey, principalKey, provisionAgent, rejectionText, renderLifecycleBlocked, resolveReadAcl, saveAgentFile, STANDING_RENEWABLE_TTL_SEC as MANAGED_STATIC_TTL_SEC, STATIC_GENERATION_HORIZON_SEC, mayFetchArtifacts, takesStarterFiles, withCapabilities, type AgentDef, type CleanupFailure, type ControlReply, type CotalConfig, type CotalEndpoint, type EpCaller, type EpCapability, type GoalRef, type IssuedStore, type LaunchChoice, type LaunchOpts, type LaunchSkills, type LaunchSpec, type LifecycleStateTransport, type PersonaEndpoint, type StartupOutcome, type UserAuthLaunch } from "@cotal-ai/core";
import { keepLaunchOptions } from "./kept-launch-options.js";
import { checkEventStartupName, LegacyEventCountPermissionError } from "./event-startup-name.js";
import { agentLifecycleSecretFilePaths, agentSecretKeyForFile, isTrustedProject, materializeSecretToFile, mergeLaunchOptions, personaSkillChoice, prepareSeatSkills, previewSeatSkills, type SkillChoice, retainConnectorSeat, decideLaunchConsent } from "@cotal-ai/workspace";
import type { KV } from "@nats-io/kv";
import { CHAT_ALIAS_PREFIX } from "./chat-session.js";
import type { LaunchCaller } from "./full-access.js";
import { attestLaunchOwner } from "./launch-owner-match.js";
import { otherPerson } from "./other-person.js";
import { writeRetainedControlRecord } from "./control-custody.js";
import { seatLifeEnded } from "./seat-life-end.js";
import { awaitControlWakeStatus, awaitSeatOver, CLAUDE_WAKE_PROOF_FROM_LAUNCH_MS, claudeWakeRemedy, controlWakeStatus, reconcileControlWakeChannel } from "./control-wake-status.js";
import { isSessionHandle } from "./harness-sessions.js";
import { readContinuityAssignment, writeInlineSnapshot } from "./launch.js";
import { inlineOpenCodePermissionForLaunch } from "./inline-opencode-permission.js";
import { clearSupersededHostRestartDrop } from "./host-restart-drops.js";
import { beginSeatEnding, bindSeatEnding, runEnding, trackSeatEnding, type EndingLaunch } from "./seat-ending.js";
import type { Manager } from "./manager.js";
import type { ManagerParts } from "./manager-parts.js";
import { enrolledAcl } from "./remote-authority.js";
import { checkSeatRecordLaunch, HeldSeatRecordError, reportHeldSeatRecord, supervisePolicy } from "./resume.js";
import type { TeardownTarget } from "./retirement.js";
import { saysExited, type AgentHandle, type ExecutionRuntime } from "./runtime/index.js";
import { beforeWorkScopeLaunch, type ScopedLaunchSpec } from "./runtime/work-scope.js";
import { reopensStoppedRun, watchConnectorHolder } from "./seat-custody.js";
import { endFailedStart, startupFailureDetail } from "./start-failure.js";
import { hostOnlyChoice, resumeRefusal } from "./start-refusals.js";
import { goneAppCopy, launchFixedOptions, optInLaunchFields } from "./harness-resolution.js";
import { readChannelMode } from "./plugin-channel-mode.js";
import { resolveSeatChannels } from "./starter-channel-access.js";
import { foreignEventChannels, ownLists, ownPersona, userMeshEndpointsRefusal, type SeatLaunch, type SeatLaunchDeps } from "./seat-launch.js";
import type { ManagedAgent, SpawnHooks, StartAgentOpts } from "./seat-types.js";
import { activateStaticLifecycle, takeStaticSlot } from "./static-lifecycle.js";
import type { TranscriptClaim } from "./transcript-receive.js";
import type { ProvisionedUserAgent } from "./user-provision.js";
import type { ManagerConfig } from "./manager-config.js";
import type { ManagerStartState } from "./manager-start-state.js";


function clearStagedForkSource(launchOpts: LaunchOpts, hostFields: Pick<LaunchOpts, "resumeSource">, opts: StartAgentOpts): void {
  if (launchOpts.resumeSource?.snapshot !== undefined || launchOpts.resumeSource?.snapshotFile !== undefined) {
    // The connector has staged its one-shot launch artifact. Recovery reopens the new native
    // session using the destination checkpoint; it must never replay or retain the source.
    launchOpts.resumeSource.snapshotFile?.close();
    delete launchOpts.resumeSource;
    delete launchOpts.resumeFromHandle;
    delete launchOpts.resume;
    delete hostFields.resumeSource;
    delete opts.resume;
  }
}

type PersonaGrant = Pick<AgentDef, "subscribe" | "allowSubscribe" | "allowPublish" | "endpoints">;

function makeCatalogCopy(def: AgentDef | undefined, fields: AgentDef, grant: PersonaGrant): AgentDef {
  return {
    ...fields,
    description: def?.description,
    tags: def?.tags,
    persona: def?.persona,
    stacks: def?.stacks,
    skills: def?.skills,
    operatingModel: def?.operatingModel,
    subscribe: [...(grant.subscribe ?? [])],
    allowSubscribe: [...(grant.allowSubscribe ?? [])],
    allowPublish: [...(grant.allowPublish ?? [])],
    capabilities: def?.capabilities && [...def.capabilities],
    endpoints: copyPersonaEndpoints(grant.endpoints?.length ? grant.endpoints : undefined),
  };
}

/** The {@link SeatLaunch} methods {@link SeatStart.startActive} calls. Each is read at call time. */
export interface SeatStartLaunch {
  sessionChoice: (...args: Parameters<SeatLaunch["sessionChoice"]>) => ReturnType<SeatLaunch["sessionChoice"]>;
  checkSpawnCwd: (...args: Parameters<SeatLaunch["checkSpawnCwd"]>) => ReturnType<SeatLaunch["checkSpawnCwd"]>;
  harnessUnavailableError: (...args: Parameters<SeatLaunch["harnessUnavailableError"]>) => ReturnType<SeatLaunch["harnessUnavailableError"]>;
  onceRefusal: (...args: Parameters<SeatLaunch["onceRefusal"]>) => ReturnType<SeatLaunch["onceRefusal"]>;
  spawnerName: (...args: Parameters<SeatLaunch["spawnerName"]>) => ReturnType<SeatLaunch["spawnerName"]>;
  spawnPersona: (...args: Parameters<SeatLaunch["spawnPersona"]>) => ReturnType<SeatLaunch["spawnPersona"]>;
  spawnRun: (...args: Parameters<SeatLaunch["spawnRun"]>) => ReturnType<SeatLaunch["spawnRun"]>;
  staticSpawnBound: (...args: Parameters<SeatLaunch["staticSpawnBound"]>) => ReturnType<SeatLaunch["staticSpawnBound"]>;
  spawnBoundRefusal: (...args: Parameters<SeatLaunch["spawnBoundRefusal"]>) => ReturnType<SeatLaunch["spawnBoundRefusal"]>;
  managedStaticInstanceReads: (...args: Parameters<SeatLaunch["managedStaticInstanceReads"]>) => ReturnType<SeatLaunch["managedStaticInstanceReads"]>;
  defaultCapabilities: (...args: Parameters<SeatLaunch["defaultCapabilities"]>) => ReturnType<SeatLaunch["defaultCapabilities"]>;
  runFileCapability: (...args: Parameters<SeatLaunch["runFileCapability"]>) => ReturnType<SeatLaunch["runFileCapability"]>;
  teamCapabilities: (...args: Parameters<SeatLaunch["teamCapabilities"]>) => Promise<string[] | undefined>;
}

/** The agent-start path: admission, grant, launch, readiness and the rollback of a failed start. */
export class SeatStart {
  constructor(private readonly config: Readonly<ManagerConfig>, private readonly deps: SeatLaunchDeps, private readonly parts: Pick<ManagerParts, "brokerTransport" | "connectorInventory" | "harnessResolution" | "namesCapacity" | "personaCatalog">, private readonly launch: SeatStartLaunch, private readonly state: ManagerStartState) {}

  // The Manager members startActive reads, under their Manager names. Each reads through its dep
  // at use, so a field the Manager assigns later is current and a method a test replaces on the
  // Manager is the one that runs.
  private get auth() { return this.state.auth; }

  /** Arm a spawned seat's restart, binding a continuation seat to the host session it proves. A
   *  launch whose spec names no state file cannot prove a session (a Claude Code seat opened at its
   *  session picker), so it is armed as a connector without continuation is. Returns why the session
   *  could not be bound, and the caller stops the seat. */
  private async armSpawnedSeat(managed: ManagedAgent, connector: { supportsSessionContinuation?: boolean }, exact: boolean, reopenSession: string | undefined, cwd: string): Promise<string | undefined> {
    const restart = managed.restart;
    if (restart === undefined) return undefined;
    if (!connector.supportsSessionContinuation || restart.sessionStatePath === undefined) {
      restart.armed = true;
      return undefined;
    }
    try {
      const proved = await this.sessionRecovery.armAtSpawn(managed);
      // The capability flags are only a claim. An exact seat is recorded once the connector
      // has proved its session over its authenticated control endpoint, never before.
      if (exact && !restart.armed)
        throw new Error("continuity: exact needs the connector to prove its session over an authenticated control endpoint, and it supplied none");
      if (proved) managed.launch.sessionId = this.sessionRecovery.readManagedSession(managed);
      if (reopenSession !== undefined && managed.launch.sessionId !== reopenSession)
        throw new Error(`continuity: exact asked for session ${reopenSession}, the connector bound ${managed.launch.sessionId}`);
      if (exact) {
        const sessionId = managed.launch.sessionId;
        if (sessionId === undefined) throw new Error("continuity: exact needs the connector to prove its session, and it has not");
        managed.continuity = { space: this.config.space, name: managed.name, connector: managed.agent, cwd };
        this.sessionRecovery.recordContinuity(managed, sessionId);
      }
      return undefined;
    } catch (error) {
      return `${managed.name} joined, but its exact host session could not be bound for supervised recovery: ${rejectionText(error)}`;
    }
  }

  private async recordReadySeat(
    managed: ManagedAgent, connector: ExecutionConnector, exact: boolean, reopenSession: string | undefined, hooks?: SpawnHooks,
  ): Promise<ControlReply | undefined> {
    if (managed.restart) {
      const unbound = await this.armSpawnedSeat(managed, connector, exact, reopenSession, managed.launch.cwd);
      if (unbound !== undefined) {
        this.stopAndTrack(managed, "session-bind-failed");
        await hooks?.onOutcome?.({ kind: "failed", cause: "session-not-proven", data: { error: unbound } });
        return { ok: false, error: unbound };
      }
    }
    if (managed.restart?.policy) {
      try {
        this.seatCustody.recordSeat(managed);
      } catch (error) {
        if (error instanceof HeldSeatRecordError) reportHeldSeatRecord(this.state, error);
        else return await this.failSuperviseRecord(managed, error, hooks);
      }
    } else this.seatCustody.refreshSeatRecord(managed);
    this.sessionRecovery.confirmRecordedRun(managed);
    return undefined;
  }

  private journalNewRun(spec: ScopedLaunchSpec & EndingLaunch, seat: Omit<ManagedAgent, "handle">, once: boolean, placed: () => void): void {
    const { workspaceRoot: root, space } = this.config;
    const ending = this.meshMode === "open" ? undefined : beginSeatEnding(root, space, this.managerInstanceId, seat.lifecycleUid, once);
    spec[runEnding] = ending;
    spec[beforeWorkScopeLaunch] = (reference, pid) => {
      placed();
      this.seatCustody.recordStartingWork(seat, reference, pid);
      if (seat.keepAfterHostRestart) bindSeatEnding(ending, root, space, seat.name, seat.lifecycleUid);
    };
  }

  private awaitReadiness(...args: Parameters<Manager["awaitReadiness"]>): ReturnType<Manager["awaitReadiness"]> { return this.deps.awaitReadiness(...args); }
  private awaitStartupOutcome(...args: Parameters<Manager["awaitStartupOutcome"]>): ReturnType<Manager["awaitStartupOutcome"]> { return this.deps.awaitStartupOutcome(...args); }
  private capabilityRefusal(...args: Parameters<Manager["capabilityRefusal"]>): ReturnType<Manager["capabilityRefusal"]> { return this.deps.capabilityRefusal(...args); }
  private get delegatedLaunched() { return this.deps.delegatedLaunched(); }
  private dropInlineSnapshot(...args: Parameters<Manager["dropInlineSnapshot"]>): ReturnType<Manager["dropInlineSnapshot"]> { return this.deps.dropInlineSnapshot(...args); }
  private endOnceBeforeServe(...args: Parameters<Manager["endOnceBeforeServe"]>): ReturnType<Manager["endOnceBeforeServe"]> { return this.deps.endOnceBeforeServe(...args); }
  private get ep() { return this.deps.ep(); }
  private eventsRefusal(...args: Parameters<Manager["eventsRefusal"]>): ReturnType<Manager["eventsRefusal"]> { return this.deps.eventsRefusal(...args); }
  private fileDigest(...args: Parameters<Manager["fileDigest"]>): ReturnType<Manager["fileDigest"]> { return this.deps.fileDigest(...args); }
  private hostLaunchFields(...args: Parameters<Manager["hostLaunchFields"]>): ReturnType<Manager["hostLaunchFields"]> { return this.deps.hostLaunchFields(...args); }
  private launchOwner(...args: Parameters<Manager["launchOwner"]>): ReturnType<Manager["launchOwner"]> { return this.deps.launchOwner(...args); }
  private get leaseStopping() { return this.deps.leaseStopping(); }
  private loadSeatRuntime(...args: Parameters<Manager["loadSeatRuntime"]>): ReturnType<Manager["loadSeatRuntime"]> { return this.deps.loadSeatRuntime(...args); }
  private get managerInstanceId() { return this.state.managerInstanceId!; }
  private get meshMode() { return this.deps.meshMode(); }
  private get namesCapacity() { return this.deps.namesCapacity(); }
  private openOnceDelivery(...args: Parameters<Manager["openOnceDelivery"]>): ReturnType<Manager["openOnceDelivery"]> { return this.deps.openOnceDelivery(...args); }
  private place(...args: Parameters<Manager["place"]>): ReturnType<Manager["place"]> { return this.deps.place(...args); }
  private provisionUserAgent(...args: Parameters<Manager["provisionUserAgent"]>): ReturnType<Manager["provisionUserAgent"]> { return this.deps.provisionUserAgent(...args); }
  private readerRemedy(...args: Parameters<Manager["readerRemedy"]>): ReturnType<Manager["readerRemedy"]> { return this.deps.readerRemedy(...args); }
  private get remoteAuthority() { return this.config.remoteAuthority; }
  private resolveConnector(...args: Parameters<Manager["resolveConnector"]>): ReturnType<Manager["resolveConnector"]> { return this.deps.resolveConnector(...args); }
  private get retirement() { return this.deps.retirement(); }
  private get runHosting() { return this.deps.runHosting(); }
  private runtimeFor(...args: Parameters<Manager["runtimeFor"]>): ReturnType<Manager["runtimeFor"]> { return this.deps.runtimeFor(...args); }
  private get seatCustody() { return this.deps.seatCustody(); }
  private get sessionRecovery() { return this.deps.sessionRecovery(); }
  private shredUserSecrets(...args: Parameters<Manager["shredUserSecrets"]>): ReturnType<Manager["shredUserSecrets"]> { return this.deps.shredUserSecrets(...args); }
  private get staticLifecycle() { return this.deps.staticLifecycle(); }
  private stopAndTrack(...args: Parameters<Manager["stopAndTrack"]>): ReturnType<Manager["stopAndTrack"]> { return this.deps.stopAndTrack(...args); }
  private trackDeprovision(...args: Parameters<Manager["trackDeprovision"]>): ReturnType<Manager["trackDeprovision"]> { return this.deps.trackDeprovision(...args); }
  private get transcripts() { return this.deps.transcripts(); }
  private get userMode() { return this.state.userMode; }
  private get userProvision() { return this.deps.userProvision(); }
  private watchExit(...args: Parameters<Manager["watchExit"]>): ReturnType<Manager["watchExit"]> { return this.deps.watchExit(...args); }
  private watchOnceExit(...args: Parameters<Manager["watchOnceExit"]>): ReturnType<Manager["watchOnceExit"]> { return this.deps.watchOnceExit(...args); }
  private withIssuer<T>(fn: (i: { store: IssuedStore; accepted: KV }) => Promise<T>): Promise<T> { return this.deps.withIssuer(fn); }
  private withLifecycleExecutor<T>(pin: { owner: string; actor: string; lifecycleUid: string; alias: string }, fn: (t: LifecycleStateTransport) => Promise<T>): Promise<T> { return this.deps.withLifecycleExecutor(pin, fn); }
  private withProvisioner<T>(fn: (prov: CotalEndpoint) => Promise<T>): Promise<T> { return this.deps.withProvisioner(fn); }

  private startupDiagnostics(startup: StartupOutcome, wake: Awaited<ReturnType<typeof controlWakeStatus>> | undefined) {
    return {
      connectorVersion: wake?.connectorVersion ?? "unknown",
      startupOutcome: startup,
      promptMatched: startup === "confirmed",
      commandReaderAttached: wake?.commandReaderAttached === true,
      ...(wake?.claudeVersion ? { harnessVersion: wake.claudeVersion } : {}),
      ...(wake?.commandReaderReason ? { commandReaderReason: wake.commandReaderReason } : {}),
    };
  }

  private async recordIdleWake(managed: ManagedAgent, startup: StartupOutcome, launchedAt: number, readinessTimeoutMs: number, hooks?: SpawnHooks): Promise<ControlReply | undefined> {
    const stopped = (): boolean => managed.terminalizing === true || this.leaseStopping;
    const ended = (): boolean => saysExited(managed.handle);
    let channelUpdate = managed.control && (startup === "ready" || startup === "confirmed")
      ? await reconcileControlWakeChannel(managed.control, startup === "confirmed").then(
          (status) => ({ status }), (error) => ({ error: rejectionText(error) }))
      : undefined;
    const reconciled = channelUpdate && "status" in channelUpdate ? channelUpdate.status : undefined;
    let wake = managed.control && startup === "ready" && reconciled && !reconciled.commandReaderAttached
      ? await awaitControlWakeStatus(managed.control, launchedAt + Math.max(readinessTimeoutMs, CLAUDE_WAKE_PROOF_FROM_LAUNCH_MS), () => stopped() || ended())
      : reconciled ?? (managed.control ? await controlWakeStatus(managed.control).catch(() => undefined) : undefined);
    if (channelUpdate && !("error" in channelUpdate)) {
      const expected = startup === "confirmed";
      if (managed.control) try { wake = await controlWakeStatus(managed.control); }
      catch (error) { channelUpdate = { error: `the final Channel state could not be read: ${rejectionText(error)}` }; }
      if (wake?.channelActive !== expected) channelUpdate = { error: wake
        ? `Channel state became ${wake.channelActive ? "active" : "off"} after startup established ${expected ? "active" : "off"}`
        : "the final Channel state could not be proved" };
    }
    const updateError = channelUpdate && "error" in channelUpdate ? channelUpdate.error : undefined;
    if (updateError) await awaitSeatOver(() => stopped() || ended());
    // A stop during these reads has its own terminal: neither a success nor a wake failure is said over it.
    if (stopped()) { hooks?.onTerminalDeferred?.(); return { ok: false, error: `${managed.name} was stopped before its startup ended` }; }
    managed.startupDiagnostics = this.startupDiagnostics(startup, wake);
    if (updateError) managed.startupDiagnostics.commandReaderReason = updateError;
    if (startup === "pending") {
      managed.startupDiagnostics.commandReaderReason = "startup outcome is pending, so idle-wake startup proof was not taken";
      return undefined;
    }
    if (!updateError && (startup !== "ready" || wake?.commandReaderAttached)) return undefined;
    // An agent whose program has ended is not one that merely can't be woken.
    if (ended()) return this.refuseEndedStart(managed, "exited", hooks);
    const reason = updateError ? `the connector did not accept the startup Channel state: ${updateError}`
      : wake?.commandReaderReason ?? "the command reader did not attach before the startup bound ended";
    const error = `${managed.name} joined, but it has no proven idle wake: channels were not confirmed and ${claudeWakeRemedy(reason)}`;
    this.watchExit(managed);
    if (managed.once) this.endOnceBeforeServe(managed, "launch-failed", "launch-failed");
    else this.stopAndTrack(managed, "idle-wake-unavailable");
    // A reader that is attached, or a Channel that a confirmed startup leaves active, can wake the agent. The failed check then has no cause of its own.
    const wakes = wake?.commandReaderAttached || (startup === "confirmed" && wake?.channelActive);
    await hooks?.onOutcome?.({ kind: "failed", ...(wakes ? {} : { cause: "wake-not-proven" }), data: { error } });
    return { ok: false, error };
  }

  /** Refuse a start whose program ended, or was stopped by its startup watch, after the agent joined, with what the program said last. */
  private async refuseEndedStart(managed: ManagedAgent, startup: "failed" | "exited", hooks?: SpawnHooks): Promise<ControlReply> {
    const error = await startupFailureDetail(managed, startup);
    if (managed.terminalizing || this.leaseStopping) { hooks?.onTerminalDeferred?.(); return { ok: false, error }; }
    this.watchExit(managed);
    if (managed.once) this.endOnceBeforeServe(managed, "launch-failed", "launch-failed");
    await hooks?.onOutcome?.({ kind: "failed", cause: "startup-not-confirmed", data: { error } });
    return { ok: false, error };
  }

  /** The legacy declaration reports the unavailable idle wake but preserves the successful launch.
   *  A connector with another path can instead require that the ready launch prove that path. */
  private async applyIdleWakeRequirement(connector: ExecutionConnector, managed: ManagedAgent, startup: StartupOutcome, launchedAt: number, readinessTimeoutMs: number, hooks?: SpawnHooks): Promise<ControlReply | undefined> {
    if (connector.idleWakeNeedsConfirmed !== undefined && startup === "ready") {
      managed.startupNotice = connector.idleWakeNeedsConfirmed;
      console.error(`! ${managed.name}: ${connector.idleWakeNeedsConfirmed}`);
    }
    if (connector.idleWakeNeedsConfirmed === undefined) return this.recordIdleWake(managed, startup, launchedAt, readinessTimeoutMs, hooks);
    return undefined;
  }

  /** A once seat whose connector needs a confirmed startup is served on that outcome. A seat that
   *  opened its input screen has no channel; its task can still wake it where the connector has
   *  another route, which it then proves as a standing seat does. Any other outcome ends it like a
   *  seat that never joined: stopped before the failed terminal, and its task, never served,
   *  cancelled with the verdict. */
  private async onceStartupRefusal(connector: ExecutionConnector, managed: ManagedAgent, launchedAt: number, readinessTimeoutMs: number, hooks?: SpawnHooks): Promise<ControlReply | undefined> {
    const startup = await this.awaitStartupOutcome(managed, launchedAt, readinessTimeoutMs);
    if (managed.terminalizing || this.leaseStopping) { hooks?.onTerminalDeferred?.(); return { ok: false, error: `${managed.name} was stopped before its startup ended` }; }
    if (startup === "confirmed") return undefined;
    if (startup === "ready" && connector.idleWakeNeedsConfirmed === undefined && connector.idleWakeProofRequired !== undefined) return this.recordIdleWake(managed, startup, launchedAt, readinessTimeoutMs, hooks);
    const watch = { ready: "opened its input screen without the prompt", failed: "failed", exited: "saw the seat exit", pending: "had not ended" }[startup];
    const error = `${managed.name} joined, but ${connector.onceNeedsConfirmed}: its startup watch ${watch}, so it cannot take a once task and does not keep running`;
    this.watchExit(managed);
    this.endOnceBeforeServe(managed, "launch-failed", "launch-failed");
    await hooks?.onOutcome?.({ kind: "failed", cause: "startup-not-confirmed", data: { error } });
    return { ok: false, error };
  }

  // The SeatLaunch methods startActive calls, under their SeatLaunch names.
  private checkSpawnCwd(...args: Parameters<SeatLaunch["checkSpawnCwd"]>): ReturnType<SeatLaunch["checkSpawnCwd"]> { return this.launch.checkSpawnCwd(...args); }
  private harnessUnavailableError(...args: Parameters<SeatLaunch["harnessUnavailableError"]>): ReturnType<SeatLaunch["harnessUnavailableError"]> { return this.launch.harnessUnavailableError(...args); }
  private onceRefusal(...args: Parameters<SeatLaunch["onceRefusal"]>): ReturnType<SeatLaunch["onceRefusal"]> { return this.launch.onceRefusal(...args); }

  /** Why this manager cannot hand a seat a first command, or undefined when it can. The agent runs it
   *  on its `agent` endpoint, which it serves on every mesh mode, as its first turn. */
  private firstCommandRefusal(runtime: ExecutionRuntime, launch: { prompt?: string; once: boolean }): string | undefined {
    if (runtime.spawnDelegated) return `runtime "${runtime.kind}" starts seats outside this host and carries no first command (firstCommand)`;
    if (launch.prompt !== undefined) return "a spawn's first turn is its prompt or its first command, not both (prompt, firstCommand)";
    if (launch.once) return "a once seat's first turn is its task, so it takes no first command (once, firstCommand)";
    return undefined;
  }
  /** Why this launch cannot run its model, variant or modes: a runtime that starts seats elsewhere
   *  carries no modes, and the connector's catalog, read with the harness files and spawn.env names the
   *  launch receives, must list the model, and the variant and modes for it. */
  private choiceRefusal(connector: ExecutionConnector, runtime: ExecutionRuntime, launch: Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath" | "envAllow">, choice: LaunchChoice): string | Promise<string | undefined> {
    if (choice.modes && runtime.spawnDelegated) return `runtime "${runtime.kind}" starts seats outside this host and carries no modes (modes)`;
    return this.parts.harnessResolution.catalogRefusal(connector, launch.resolvedBinaries, launch.envAllow, choice, launch.resolvedPath);
  }
  private spawnerName(...args: Parameters<SeatLaunch["spawnerName"]>): ReturnType<SeatLaunch["spawnerName"]> { return this.launch.spawnerName(...args); }
  private spawnPersona(...args: Parameters<SeatLaunch["spawnPersona"]>): ReturnType<SeatLaunch["spawnPersona"]> { return this.launch.spawnPersona(...args); }
  private spawnRun(...args: Parameters<SeatLaunch["spawnRun"]>): ReturnType<SeatLaunch["spawnRun"]> { return this.launch.spawnRun(...args); }
  private staticSpawnBound(...args: Parameters<SeatLaunch["staticSpawnBound"]>): ReturnType<SeatLaunch["staticSpawnBound"]> { return this.launch.staticSpawnBound(...args); }
  private spawnBoundRefusal(...args: Parameters<SeatLaunch["spawnBoundRefusal"]>): ReturnType<SeatLaunch["spawnBoundRefusal"]> { return this.launch.spawnBoundRefusal(...args); }
  private managedStaticInstanceReads(...args: Parameters<SeatLaunch["managedStaticInstanceReads"]>): ReturnType<SeatLaunch["managedStaticInstanceReads"]> { return this.launch.managedStaticInstanceReads(...args); }

  /** Why a delegated runtime cannot start this spawn, or undefined when it can. A delegated seat
   *  starts outside this host from values alone, so a choice only this host can honour is refused
   *  before enrollment, and named rather than dropped. */
  private delegatedRefusal(runtime: ExecutionRuntime, opts: StartAgentOpts, hostFields: ReturnType<Manager["hostLaunchFields"]>): string | undefined {
    const delegatedBy = `runtime "${runtime.kind}" starts seats outside this host`;
    if (!this.remoteAuthority?.enrollManagedAgent)
      return `${delegatedBy}, which needs a host that enrolls managed agents (remoteAuthority.enrollManagedAgent); a delegated seat has no local grant path`;
    try {
      this.userProvision.delegatedMeshRecord();
    } catch (e) {
      return rejectionText(e);
    }
    const hostOnly = hostOnlyChoice(opts, delegatedBy);
    if (hostOnly) return hostOnly;
    if (opts.askPermissions || opts.reasoningEvents)
      return `${delegatedBy}, and its child launch takes neither askPermissions nor reasoningEvents`;
    // The child launch has no launch material to carry the map, so its seat keeps every widening
    // setting locked; a spawn that names fixed options is refused rather than run without them.
    if (opts.fixedOptions && Object.keys(opts.fixedOptions).length)
      return `${delegatedBy}, and its child launch cannot carry fixedOptions; its seat keeps every widening setting as launched`;
    const shared = Object.keys(hostFields.mcpServers!);
    if (shared.length)
      return `${delegatedBy}, so it cannot share MCP servers that run on this host (${shared.join(", ")}); pass --share-tools none`;
    return undefined;
  }

  private async prepareResume(connector: ExecutionConnector, agent: string, launch: LaunchOpts & { cwd: string }, exact: boolean, resumeFromHandle: boolean,
    start: Pick<LaunchCaller, "caller"> & { runtime: ExecutionRuntime; carried: TranscriptClaim | undefined }): Promise<string | undefined> {
    const reopenSession = exact ? readContinuityAssignment(this.config.workspaceRoot, {
      space: this.config.space, name: launch.name, connector: agent, cwd: launch.cwd,
    }) : undefined;
    if (start.runtime.spawnDelegated) {
      // Such a runtime runs `cotal spawn` on another computer. That names no managed folder and doesn't ask for that computer's choice,
      // so a seat that needs it can't start there. It is refused here, before anything is provisioned.
      if (await connector.needsFullAccess?.({ ...launch, cwd: undefined }) === true)
        throw new Error(`runtime "${start.runtime.kind}" starts agents on another computer, where an agent with Full access needs a terminal. Leave out seat-mode, or choose another runtime.`);
    } else {
      // Asked here so that a launch this computer refuses provisions nothing, and once more as it starts. The connector hears of a carried
      // conversation both times, because that can decide whether the seat may have it.
      launch.fullAccess = await this.deps.fullAccess(connector,
        { ...launch, ...(start.carried && { carried: { transcript: start.carried.path, cwd: launch.cwd } }) }, { caller: start.caller, preflight: true });
    }
    const checked = { ...launch, ...(resumeFromHandle && { resumeFromHandle: true as const }), reopenSession,
      prompt: reopenSession === undefined && launch.once !== true ? launch.prompt : undefined };
    const validates = (resumeFromHandle || launch.resumeSource?.snapshot !== undefined) && connector.supportsLaunchValidation;
    if (validates) await buildManagedLaunch(connector, { ...checked, validateOnly: true });
    if (connector.preflightLaunch && !start.runtime.spawnDelegated) await connector.preflightLaunch(checked, launch.cwd);
    // Both looks take a moment, in which the placement can have changed.
    if (validates || connector.preflightLaunch) this.seatCustody.assertPlacementAllowed();
    return reopenSession;
  }

  /** Whether a launch is a local one, which passes another installation's proven abandoned update.
   *  Its runtime load, connector load and seat reservation all take this one decision. */
  private get localLaunch(): boolean { return !this.userMode && !this.remoteAuthority; }

  async startActive(opts: StartAgentOpts, spawner?: string, hooks?: SpawnHooks, authenticatedCaller?: EpCaller): Promise<ControlReply> {
    // Before the first await, so the grant, the launch, the retained form and the restart slot all read
    // the lists and the restart policy as admitted.
    opts = ownLists(opts);
    if (opts.resolved) opts.resolved = ownLists(opts.resolved);
    if (opts.persona !== undefined) opts.persona = ownPersona(opts.persona);
    if (opts.supervise) {
      opts.supervise = { restarts: opts.supervise.restarts, windowMs: opts.supervise.windowMs };
      // The budget is checked here, where it is held, not only at the wire: an in-process caller of
      // this export is refused before anything launches, rather than getting a seat that joins and is
      // torn down when its seat record will not take the policy (#3298).
      const policy = supervisePolicy.safeParse(opts.supervise);
      if (!policy.success) return { ok: false, error: `supervise.${policy.error.issues[0]?.path.join(".")}: expected a positive integer` };
    }
    if (opts.once) opts.once = { deadlineMs: opts.once.deadlineMs };
    const localLaunch = this.localLaunch;
    let runtime: ExecutionRuntime;
    try {
      await this.loadSeatRuntime(opts.runtime, localLaunch);
      runtime = this.runtimeFor(opts.runtime);
    } catch (e) {
      return { ok: false, error: rejectionText(e) };
    }
    if (opts.delegatedIntent) {
      if (!this.remoteAuthority?.executeDelegatedUserIntent)
        return { ok: false, error: `"${opts.name}" names a delegated user intent, and this manager has no host execution for one` };
      if (opts.supervise) return { ok: false, error: `"${opts.name}" names a delegated user intent, and a delegated agent is never restarted (SPEC 13.16)` };
      // A delegated launch's spawner is the user's principal, never the composition root's call.
      spawner = opts.delegatedIntent.parent;
    }
    const persona = await this.spawnPersona(opts, spawner, authenticatedCaller, true);
    if ("error" in persona) return { ok: false, error: persona.error, ...(persona.code ? { code: persona.code } : {}) };
    const { ref, def, agent, inline } = persona;
    // An inline persona's file is its snapshot, written once the lifecycle uid is final; until then
    // a refusal names the persona instead of a path.
    let configPath = persona.configPath;
    const where = configPath ?? `inline persona "${ref}"`;

    // Materialize the requested connector before the capacity/reserve span so its lazy import
    // cannot interleave that synchronous allocation. On the manifest binary this also honors a
    // live `cotal ext remove`: a removed connector is rejected here even if an earlier spawn already
    // imported it. A broken/missing connector fails loud here with a clear name + install hint.
    let connector: ExecutionConnector;
    try {
      connector = await this.resolveConnector(agent, localLaunch);
    } catch (e) {
      const error = rejectionText(e);
      // An action refusal here precedes capacity, allocation and onAccepted. Preserve that proof
      // through serveSpawnGoal without changing the direct startAgent ControlReply contract.
      if (hooks?.onAccepted) throw new EpEnvelopeError("failed-precondition", error, undefined, "not-executed");
      return { ok: false, error };
    }
    // The connector speaks of this computer. Where the runtime starts the agent on another one, that one asks its own.
    const connectorLaunchRestriction = runtime.spawnDelegated ? undefined : await connector.launchUnavailable?.({ cwd: this.config.workspaceRoot, resume: opts.resume, seat: opts.identity === undefined ? undefined : this.parts.harnessResolution.launchSeat(opts.identity) });
    if (connectorLaunchRestriction) {
      if (hooks?.onAccepted) throw new EpEnvelopeError("failed-precondition", connectorLaunchRestriction, undefined, "not-executed");
      return { ok: false, error: connectorLaunchRestriction };
    }
    // Resolve the run binding before launch preflight. The host checks here are fail-fast;
    // the check beside the reservation is binding.
    const run = await this.spawnRun(authenticatedCaller, opts.runId);
    if (run !== undefined && "refused" in run) return { ok: false, error: `spawn: ${run.refused}` };
    const bound = await this.staticSpawnBound(authenticatedCaller, run, hooks?.beforeEffect !== undefined);

    const readinessTimeoutMs = connector.readinessTimeoutMs ?? this.config.readinessTimeoutMs;
    if (!Number.isSafeInteger(readinessTimeoutMs) || readinessTimeoutMs <= 0)
      return { ok: false, error: `connector ${connector.name} declares invalid readinessTimeoutMs ${JSON.stringify(connector.readinessTimeoutMs)}; expected a positive safe integer` };

    // Fail fast when full. If hosted Claude has to await wake setup, resample capacity after it.
    // The final capacity check and the reserve below stay in the same tick or two concurrent
    // spawns could overshoot the ceiling or pick the same name.
    let occupancy = this.namesCapacity.occupancy(); // prunes expired cooling stamps; counts each name once
    if (this.namesCapacity.exceedsCapacity(occupancy)) return { ok: false, error: this.namesCapacity.capacityRefusal(occupancy) };
    const recheck = this.parts.connectorInventory.refreshConnectors(connector.name, true);
    if (recheck) {
      await recheck;
      occupancy = this.namesCapacity.occupancy();
      if (this.namesCapacity.exceedsCapacity(occupancy)) return { ok: false, error: this.namesCapacity.capacityRefusal(occupancy) };
    }

    // Check the harness before reserving a slot or minting. A missing `claude` or `opencode`
    // binary is named here rather than discovered at process spawn. There is no fallback.
    const harness = this.parts.harnessResolution.launchHarness(connector, runtime.spawnDelegated !== undefined);
    if ("refusal" in harness) return { ok: false, error: this.harnessUnavailableError(harness.refusal, opts.route) };
    const refusedResume = resumeRefusal(connector, agent, opts.resume);
    if (refusedResume) return refusedResume;
    // A carried resume (#1499) is checked here too, before anything is minted. The claim is only
    // looked at: the connector may still refuse the launch, and a refused launch leaves it unspent.
    let carried: TranscriptClaim | undefined;
    if (opts.resumeClaim !== undefined) {
      if (opts.resume === undefined) return { ok: false, error: "resumeClaim: names carried bytes of a resume; the launch carries no resume" };
      if (!connector.resumeTranscript) return { ok: false, error: `${agent} connector does not take a carried transcript (resumeClaim)` };
      if (opts.resumeAgent !== agent)
        return { ok: false, error: `resumeClaim: the session was carried for agent "${opts.resumeAgent ?? "<none>"}", and this launch resolves agent "${agent}"` };
      if (!this.transcripts) return { ok: false, error: "resumeClaim: this manager does not receive carried transcripts" };
      try {
        carried = this.transcripts.peek(opts.resumeClaim, opts.resume);
      } catch (e) {
        return { ok: false, error: rejectionText(e) };
      }
    }
    // A restart policy this host cannot honour is refused at accept, never accepted and ignored.
    // External runtimes (tmux/cmux/orca/herdr) attach to a process they do not own and stream no
    // exit, so a name cannot be respawned in place. User-mode seats have no static slot that
    // keeps the incarnation owned across a process death, so the same refusal applies there.
    if (opts.supervise !== undefined) {
      if (runtime.kind !== "pty")
        return { ok: false, error: `supervise is a restart policy this host cannot enforce: runtime "${runtime.kind}" cannot respawn a name in place` };
      if (this.userMode)
        return { ok: false, error: "supervise is a restart policy this host cannot enforce: a user-mode seat has no static slot to keep the incarnation owned across a process death" };
      if (runtime.supportsWorkClosure !== true)
        return { ok: false, error: `supervise is a restart policy this host cannot enforce: runtime "${runtime.kind}" cannot prove prior local work ended` };
    }
    // One read of the cotal config per spawn: the delegated refusal, the model policy and the launch
    // fields below all take this value, so the awaits between the policy check and the launch cannot
    // admit the seat under one file and launch it with another's servers and env allowlist. Read per
    // spawn, so a policy edit reaches the next spawn without a restart. The launch fields are resolved
    // here too, before the spawn is accepted, so a sharing selection that names an undeclared server
    // is refused while there is nothing to roll back.
    let cotalConfig: CotalConfig;
    let hostFields: ReturnType<Manager["hostLaunchFields"]> & Pick<LaunchOpts, "resumeSource">;
    try {
      cotalConfig = loadCotalConfig(this.config.workspaceRoot, isTrustedProject);
      hostFields = this.hostLaunchFields(cotalConfig, agent, opts.shareTools, harness);
    } catch (e) {
      const error = rejectionText(e);
      // An input refusal here precedes allocation and onAccepted, like a connector refusal above:
      // a hosted run proves it not-executed instead of binding a goal to a spawn that never starts.
      if (hooks?.onAccepted) throw new EpEnvelopeError("failed-precondition", error, undefined, "not-executed");
      return { ok: false, error };
    }
    using _liveFork = { [Symbol.dispose]: () => hostFields.resumeSource?.snapshotFile?.close() };
    const delegatedRefused = runtime.spawnDelegated ? this.delegatedRefusal(runtime, opts, hostFields) : undefined;
    if (delegatedRefused) return { ok: false, error: delegatedRefused };

    // A placed spawn's cwd is checked on this host BEFORE anything is minted or reserved: an absolute
    // path this manager cannot realpath, or one that is not a directory, is refused here with the
    // asked path, the reason and this host, so a misplaced spawn in a multi-manager space is
    // diagnosable at the moment it happens (#385 item 2) instead of failing inside the pty launch.
    // The resolved realpath is threaded to the launch cwd below (`resolvedCwd`) so it is computed once.
    let resolvedCwd: string | undefined;
    if (typeof opts.cwd === "string" && opts.cwd !== "") {
      const asked = opts.cwd;
      const target = resolve(this.config.workspaceRoot, asked);
      const checked = this.checkSpawnCwd(target);
      if ("refusal" in checked)
        return { ok: false, error: `spawn: cwd does not resolve on this host (${hostname()}): ${JSON.stringify(asked)} (${checked.refusal}); the seat was not launched` };
      resolvedCwd = checked.cwd;
    }

    const channelMode = await readChannelMode(this.config.space, this.config.servers, this.auth);
    if ("refusal" in channelMode) return { ok: false, code: "unavailable", outcome: "not-executed", error: channelMode.refusal };
    // Resolve the launch profile: IDENTITY (free-form `name:`) + role + read/post ACL + capabilities
    // + model/variant. Either from a fully-resolved manifest launch object (`opts.resolved`, whose `config`
    // is a materialized transient persona — the file is NOT the access authority), or from the
    // persona file. The number rides the IDENTITY (socrates → socrates_2), not the file ref — a
    // Redelivery of an identical spawn yields a fresh numbered agent, subject to the host ceiling.
    let identityName: string;
    let role: string | undefined;
    let subscribe: string[] | undefined;
    let allowSubscribe: string[];
    let allowPublish: string[] | undefined;
    let capabilities: string[] | undefined;
    // The endpoint commands the persona hands on (SPEC 13.15), as the persona names them and as the
    // mint grants them. A manifest launch carries none: its schema has no slot for them.
    let personaEndpoints: PersonaEndpoint[] | undefined;
    let endpoints: EpCapability[] = [];
    let model = opts.model;
    let variant = opts.variant;
    let skillChoice: SkillChoice = {};
    let launchOptions = opts.launchOptions;
    let prompt = opts.prompt;
    // The read set the persona and the overrides name, before `join` adds to it: what a saved copy keeps.
    let ownSubscribe: string[] | undefined;
    let mayDelegateEvents = true;
    let requestedEnrollmentChannels: { allowSubscribe: string[]; allowPublish?: string[] } | undefined;
    if (opts.resolved) {
      // A manifest launch is the access + identity authority: imperative overrides arriving
      // alongside `resolved` are a caller contract error, not something to merge (no fallbacks).
      if (opts.subscribe || opts.allowSubscribe || opts.allowPublish || opts.join || opts.callerAcl || opts.callerCapabilities || opts.files !== undefined || opts.prompt || opts.shareTools || opts.identity)
        return { ok: false, error: "a manifest launch (resolved) rejects imperative overrides (identity/subscribe/allow*/join/callerAcl/callerCapabilities/files/prompt/shareTools)" };
      const r = opts.resolved;
      skillChoice = personaSkillChoice(r);
      identityName = r.name;
      role = opts.role ?? r.role;
      subscribe = r.subscribe;
      allowSubscribe = r.allowSubscribe;
      allowPublish = r.allowPublish;
      capabilities = r.capabilities;
      model = opts.model ?? r.model;
      variant = opts.variant ?? r.variant;
      launchOptions = mergeLaunchOptions(r.launchOptions, opts.launchOptions);
      prompt = r.prompt; // the guard above rejected an imperative prompt — one source

    } else {
      // `def` was loaded once above the connector resolution (#869 ordering); consume it here.
      // `resolved` is the only path that skips the load, and this is its opposite branch.
      if (!def) return { ok: false, error: "internal: persona definition missing at launch profile" };
      // Identity: the `--name` override wins over the file's `name:` — foreground parity (there,
      // `requested = values.name ?? def.name`). The override is minted into the creds and rides
      // COTAL_NAME below, so the presence identity and its credential can't diverge.
      identityName = opts.identity ?? def.name;
      role = opts.role ?? def.role;
      try {
        ({ ownSubscribe, subscribe, allowSubscribe, allowPublish, mayDelegateEvents } = await resolveSeatChannels(def, opts, {
          userMode: this.userMode, hosted: this.remoteAuthority,
          root: this.config.workspaceRoot, space: this.config.space, spawner,
          admission: run?.admission, bound, pluginChannelsEnabled: channelMode.enabled,
          caller: authenticatedCaller, adminReach: this.deps.epAdminReach,
        }));
      } catch (e) {
        if (def.channelAccess === "starter" && e instanceof EpEnvelopeError) return controlReplyFromThrown(e, rejectionText(e));
        return def.channelAccess === "starter"
          ? { ok: false, error: rejectionText(e), code: "permission-denied", outcome: "not-executed" }
          : { ok: false, error: `callerAcl: ${rejectionText(e)}` };
      }
      capabilities = def.capabilities;
      personaEndpoints = copyPersonaEndpoints(def.endpoints);
      // A user-auth mesh grants endpoint access through the service owner's records, which a spawn
      // cannot write (SPEC 13.15), so a persona that names the field is refused there, `[]` included,
      // before any bound or exemption reads it.
      if (personaEndpoints !== undefined && this.meshMode === "user")
        return { ok: false, error: userMeshEndpointsRefusal("spawn") };
      endpoints = lowerPersonaEndpoints(personaEndpoints);
      // #651: fold the persona's model into the launch record, mirroring the variant line below
      // and the manifest branch above. Without this, a persona-file model (the common pin source)
      // never reaches `launch.model`, so the connector runs the seat on it while `ps --wide`/`--json`
      // reports the model ABSENT - a false "no model pinned" for a seat that has one.
      model = opts.model ?? def.model;
      variant = opts.variant ?? def.variant;
      skillChoice = personaSkillChoice(def);
      launchOptions = mergeLaunchOptions(def.launchOptions, opts.launchOptions);
    }
    const optionRefusal = launchOptionsRefusal(connector, { name: ref, configPath: opts.resolved ? opts.resolved.personaPath : configPath, launchOptions });
    if (optionRefusal) return optionRefusal;
    // Check before writing anything. Save the seat's skill list once its lifecycle is known.
    let skills: LaunchSkills;
    try { skills = previewSeatSkills(identityName, skillChoice); }
    catch (error) { return { ok: false, error: rejectionText(error) }; }
    // Resolved once for both branches, because this one list is granted, minted, recorded on the
    // launch and forwarded to the session, and each of those must read the list the provisioner does.
    try {
      allowSubscribe = resolveReadAcl(subscribe ?? [], allowSubscribe, channelMode.enabled);
    } catch (e) {
      return { ok: false, error: opts.resolved ? `launch agent: ${rejectionText(e)}` : `persona ${where}: ${rejectionText(e)}` };
    }
    try {
      capabilities = await this.withFilePermission(capabilities, def, opts, run, opts.callerCapabilities, bound, spawner, channelMode, authenticatedCaller);
    } catch (e) {
      return { ok: false, code: "unavailable", outcome: "not-executed", error: `spawn: the spawner's grant could not be read: ${rejectionText(e)}` };
    }
    // Default events on where the connector supports them, unless the launch explicitly opts out.
    if (!mayDelegateEvents && (this.config.eventsRequired || opts.events === true))
      return { ok: false, error: "channelAccess: starter cannot arm events because the starter cannot post its own events.", code: "permission-denied", outcome: "not-executed" };
    if (!mayDelegateEvents && opts.events === undefined && connector.eventChannel)
      opts.eventsNotice = "Event streaming is off because the starter cannot post its own events.";
    const events = mayDelegateEvents && (this.config.eventsRequired || opts.events === true || (opts.events !== false && !!connector.eventChannel));
    if (this.config.eventPayloadsWithheld && opts.eventPayloads === true)
      return { ok: false, error: "space policy withholds event payloads" };
    const eventPayloads = !this.config.eventPayloadsWithheld && (opts.eventPayloads ?? def?.eventPayloads) !== false;
    if (run === undefined) {
      const reads = this.managedStaticInstanceReads(capabilities);
      if (bound.kind === "exempt" || (bound.kind === "bounded" && !grantOverreach(this.config.space, bound.caller, bound.ceiling, { endpoints: reads }, channelMode.enabled).length))
        endpoints.push(...reads);
    }
    // THE DELEGATION BOUND, on the grant as it will be minted: every channel and capability the
    // helper gets, from the persona, the raw overrides and the `callerAcl` default alike, and its own
    // event plane, so no door reaches the mint around it. Before any reserve or mint, so a refusal
    // leaves nothing. It is an authority refusal, as `define-persona` reports the same bound.
    const boundRefusal = this.spawnBoundRefusal(bound, {
      allowSubscribe,
      ...(allowPublish !== undefined ? { allowPublish } : {}),
      ...(role !== undefined ? { role } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(endpoints.length ? { endpoints } : {}),
    }, events, channelMode);
    if (boundRefusal) return { ok: false, code: "permission-denied", outcome: "not-executed", error: boundRefusal };
    // A run saves for the caller it was admitted for, whose catalog reads then find the copy.
    const savedBy = authenticatedCaller === undefined ? undefined : this.runHosting?.admittedCaller(authenticatedCaller);
    // What a saved copy keeps: the grant just checked, without the helper's own event row, which each
    // later spawn derives for its own helper. The file names every channel field, so no later caller's
    // default fills one, and each later spawn of it is still bounded against that caller. Its capabilities are the
    // persona's own words, so a later spawn takes the default from its own spawner.
    const catalogCopy: AgentDef | undefined = inline?.save
      ? makeCatalogCopy(def, {
          name: ref,
          owner: savedBy !== undefined ? this.parts.personaCatalog.personaOwner(principalKey(savedBy.owner, savedBy.actor).key) : spawner === undefined ? undefined : this.parts.personaCatalog.personaOwner(spawner),
          role, model, variant,
        }, { subscribe: ownSubscribe, allowSubscribe, allowPublish, endpoints: personaEndpoints })
      : undefined;
    // Checked after every path has resolved its selectors: a direct `startAgent` call skips the
    // `start` op's checks, and no connector may receive a blank one (#2862).
    if (model !== undefined && !model.trim()) return { ok: false, error: "model: must not be empty" };
    if (variant !== undefined && !variant.trim()) return { ok: false, error: "variant: must not be empty" };
    const idErr = this.namesCapacity.nameError(identityName);
    if (idErr) return { ok: false, error: opts.resolved ? `launch agent: ${idErr}` : `persona ${where}: ${idErr}` };
    // #966: a seat labelled `manager` that cannot spawn is a worker wearing a label, and the label
    // is what other agents ROUTE on (role is the anycast address). The gap is silent today because
    // the mismatch is only discovered minutes in, when the seat first reaches for a worker. Refuse
    // at accept, before any reserve/mint, naming the remediation for each author: an operator edits
    // the file to add the grant, and the persona's owner may redefine it with the grant only if the
    // owner holds spawn, because define-persona bounds capabilities against the definer. The
    // check keys on the EFFECTIVE role (a spawn-time role: override wins
    // over the file, mirroring the resolution above), not the file's, so the label other agents
    // will actually see is the label that is held to account. `manager` is the label that MEANS
    // spawn-holding: naming it literally keeps this the narrow guard for the observed harm, not a
    // vocabulary any caller can trigger with a synonym (roles are free-form and mostly
    // non-manager: this workspace's own catalog carries worker/reviewer/orchestrator seats with no
    // spawn grant, all legitimate).
    if (role === "manager" && !capabilities?.includes("spawn") && inline)
      return {
        ok: false,
        error:
          `inline persona "${ref}" would join with role "manager" but no spawn capability: it presents as a manager ` +
          `while being unable to seat workers. Add \`capabilities: [spawn]\` to the inline persona (a spawner hands on only what it holds), or give it another role.`,
      };
    if (role === "manager" && !capabilities?.includes("spawn"))
      return {
        ok: false,
        error:
          `persona "${ref}" would join with role "manager" but no spawn capability: it presents as a manager ` +
          `while being unable to seat workers, and it would discover that only on first use. ` +
          `An operator adds \`capabilities: [spawn]\` to ${configPath}, or the persona's owner redefines it ` +
          `with \`capabilities: [spawn]\` (cotal_persona) if the owner holds spawn.`,
      };
    // #581: the operator's per-role model allowlist, judged on the EFFECTIVE role and model resolved
    // above, before any reserve or mint. This is where the launch is performed, so no caller can
    // skip it, and a definition pinned to a stale model (or to none) is refused here instead of
    // serving on it.
    const policyRefusal = modelPolicyRefusal(cotalConfig, {
      persona: opts.resolved ? `manifest agent "${ref}"` : configPath ? `persona "${ref}" (${configPath})` : where,
      role, model, variant,
      // A manifest launch carries its own declared model/variant in these options
      // (launchAgentToStartOpts), so there they are the definition's field, never a flag.
      modelFlag: !opts.resolved && opts.model !== undefined,
      variantFlag: !opts.resolved && opts.variant !== undefined,
      launchOptions,
    });
    if (policyRefusal) return { ok: false, error: policyRefusal };
    // The alias-reuse gate: a name whose previous agent is still retiring REFUSES
    // legibly (never a silent suffix), and the refusal re-drives the FULL durable teardown so
    // "retry the spawn" is also the nudge. It routes through `deprovision` (not `requestRetirement`
    // alone) so a retry re-drives the standing-authority revoke (INT-2) AND the broker cleanup before
    // any hold-clear (C): the alias must not free while the durable teardown or the revoke is still
    // outstanding. All the teardown ops are idempotent, and the rail request is single-flighted.
    if (this.staticLifecycle.isReconciling(identityName))
      return { ok: false, error: `the name "${identityName}" is still reconciling at manager startup; its prior lifecycle terminal owns this alias until it completes. Retry shortly.` };
    if (this.namesCapacity.hasAsleep(identityName))
      return { ok: false, code: "already-exists", error: `${identityName} is asleep on this Manager; wake it or stop it first` };
    const held = this.retirement.held(identityName);
    if (held !== undefined) {
      if (hooks?.beforeEffect) await hooks.beforeEffect();
      const redrive = () => this.retirement.redrive(held.target);
      if (hooks?.onRetirementRefusal) hooks.onRetirementRefusal(redrive);
      else { hooks?.onEffect?.(); redrive(); }
      const err = lifecycleBlocked("failed-precondition",
        `the name "${identityName}" is reserved pending retirement: its previous agent's despawn started that lifecycle's teardown (footprint + standing-authority revoke + auth-side retirement), and the name frees only when all of it completes${held.lastError !== undefined ? ` (last attempt: ${held.lastError})` : ""}. NEXT: wait a moment and retry this spawn (retrying re-drives the whole teardown), or pick another name.`,
        { blockedOp: "retirement", opId: held.opId, remedy: "retry" });
      return { ok: false, error: renderLifecycleBlocked(err.message, err), details: err.details, data: { heldName: identityName } };
    }
    // A manifest `continuity: exact` agent reopens the session this manager last bound to its
    // declared name. Refused before any reserve or mint when the connector cannot reopen an exact
    // session or the recorded assignment does not match this declaration.
    const exact = opts.resolved?.continuity === "exact";
    const resumeFromHandle = isSessionHandle(opts.resume);
    const unsupported = this.capabilityRefusal(connector, { variant, modes: opts.modes, prompt, firstCommand: opts.firstCommand, exact, askPermissions: opts.askPermissions, reasoningEvents: opts.reasoningEvents, fixedOptions: opts.fixedOptions, events })
      ?? (opts.firstCommand && this.firstCommandRefusal(runtime, { prompt, once: opts.once !== undefined }))
      ?? await this.choiceRefusal(connector, runtime, hostFields, { model, variant, modes: opts.modes })
      ?? await this.launch.sessionChoice(connector, runtime, opts, launchOptions, resolvedCwd ?? this.config.workspaceRoot, hostFields, authenticatedCaller);
    if (unsupported) return { ok: false, error: unsupported };
    const onceRefused = opts.once && await this.onceRefusal(connector, runtime, { ...opts, launchOptions, prompt }, spawner, hooks);
    if (onceRefused) return { ok: false, error: onceRefused };
    let reopenSession: string | undefined;
    try {
      reopenSession = await this.prepareResume(connector, agent, { name: identityName, role, configPath, model, variant, skills,
        modes: opts.modes, launchOptions, resume: opts.resume, cwd: resolvedCwd ?? this.config.workspaceRoot, events,
        eventPayloads, prompt, ...(opts.once !== undefined ? { once: true } : {}), ...optInLaunchFields(opts), ...launchFixedOptions(opts),
        ...hostFields,
      }, exact, resumeFromHandle, { caller: authenticatedCaller, runtime, carried });
    } catch (error) { return error instanceof EpEnvelopeError ? controlReplyFromThrown(error, rejectionText(error)) : { ok: false, error: rejectionText(error) }; }
    // The child takes launch options as `--opt k=v`, so only string values can cross to it.
    const unportable = runtime.spawnDelegated ? Object.keys(launchOptions ?? {}).filter((k) => typeof launchOptions![k] !== "string") : [];
    if (unportable.length)
      return { ok: false, error: `runtime "${runtime.kind}" starts seats outside this host, so it cannot pass non-string launch options (${unportable.join(", ")})` };
    // An event plane the connector cannot emit is refused HERE, before anything is minted: a
    // connector that cannot emit must fail before provisioning rather than after, as an
    // unsupported `resume` does.
    // The GRANT itself cannot be derived yet. It is keyed on the agent's PRINCIPAL, and in user mode
    // the principal's owner is resolved further down, so deriving it from anything in scope here
    // would mean guessing at the identity the child will actually connect as. It is added at the
    // accept seam below, where the allocated triple exists.
    const eventsRefused = this.eventsRefusal(connector, opts.events);
    if (eventsRefused) return { ok: false, error: eventsRefused };

    // The roster the allocation consults must reflect the initial presence snapshot,
    // or a spawn immediately after manager boot races an already-live unmanaged peer and re-opens the
    // very collision black-hole this closes. Await the snapshot (bounded internally, fail-safe on an
    // empty mesh) before allocating; the broker/auth remain the authority downstream. Deliberately
    // unconditional: a half-wired endpoint without the seam must fail loud here, not silently
    // allocate off a pre-snapshot roster.
    await this.ep.waitForPresenceSnapshot();
    // Spawn-as-action: a HARD-PINNED name — an imperative `--name`/identity override
    // or a manifest-declared name (opts.resolved) — that collides with a LIVE/provisioning/reserved
    // incarnation REFUSES loud at accept, BEFORE any reserve/mint/bind, never a silent `_2`
    // suffix (so an address-by-triple caller's pinned name can't be re-pointed). A PERSONA-DERIVED
    // base name (no pin) keeps uniqueName's collision numbering, so multi-peer `spawn reviewer` twice
    // still yields reviewer + reviewer_2. The alias-reuse gate above is orthogonal and already fired.
    const hardPinned = opts.identity !== undefined || opts.resolved !== undefined;
    const owner = this.launchOwner(opts, spawner);
    const unavailable = new Set<string>();
    let name: string;
    for (;;) {
      if (hardPinned) {
        if (this.namesCapacity.nameInUse(identityName)) {
          hooks?.onNameHeld?.(this.namesCapacity.liveHolder(identityName, owner));
          return { ok: false, code: "already-exists", error: `the name "${identityName}" is hard-pinned (${opts.resolved ? "manifest-declared" : "--name/identity override"}) but is already held by a live incarnation (managed here, an unmanaged foreground/connector session, or another manager's agent); a pinned same-name collision refuses at accept - pick another name or despawn the existing one` };
        }
        name = identityName;
      } else {
        try {
          name = this.namesCapacity.uniqueName(identityName, unavailable);
        } catch (e) {
          return { ok: false, error: rejectionText(e) };
        }
      }
      try {
        checkSeatRecordLaunch(this.config.workspaceRoot, this.config.space, name);
      } catch (error) {
        if (!(error instanceof HeldSeatRecordError)) throw error;
        reportHeldSeatRecord(this.state, error);
        if (hardPinned) return { ok: false, code: "already-exists", error: error.message };
        unavailable.add(name);
        continue;
      }
      // In user mode the name is the principal's actor. A fresh nkey in static/open mode
      // cannot collide with an earlier transcript. Use the connector's own startup proof.
      const eventOwner = opts.owner ?? (spawner === undefined ? undefined : parsePrincipalKey(spawner)?.owner);
      if (events && this.userMode && !runtime.spawnDelegated && eventOwner?.startsWith("u_")) {
        try {
          await checkEventStartupName(this.ep, this.config.workspaceRoot, this.config.space, { owner: eventOwner, actor: name });
        } catch (e) {
          if (e instanceof EventStateConflictError && !hardPinned) {
            unavailable.add(name);
            continue;
          }
          if (!(e instanceof LegacyEventCountPermissionError))
            return { ok: false, code: "failed-precondition", error: `cannot check event startup for ${eventOwner}.${name}: ${rejectionText(e)}` };
        }
        // Another spawn may have reserved the candidate while the disk/broker proof awaited.
        // Recheck in the same synchronous window as the cap and reservation below.
        if (this.namesCapacity.nameInUse(name) || (!hardPinned && name !== identityName && this.namesCapacity.numberedIssued(name))) {
          if (!hardPinned) continue;
          return { ok: false, code: "already-exists", error: `the hard-pinned name "${name}" became occupied while checking event startup; pick another name` };
        }
      }
      break;
    }
    // The `chat_` prefix belongs to static chat sessions, whose aliases only `chat-session-open`
    // draws. Checked once the name is fixed by either branch above, so a persona name, a numbered
    // collision, a manifest name and a `--name` override all meet it, and before the reservation.
    if (name.startsWith(CHAT_ALIAS_PREFIX))
      return { ok: false, error: `the name "${name}" starts with "${CHAT_ALIAS_PREFIX}", which is reserved for chat sessions; pick another name` };
    // Read both limits after the preflight awaits and in the same synchronous window as the
    // reservation. Refuse before `onEffect` so the launch leaves no name or provisioned state.
    if (hooks?.beforeEffect) {
      await hooks.beforeEffect();
      if (this.namesCapacity.nameInUse(name) || this.retirement.held(name) || this.namesCapacity.hasAsleep(name) ||
          (!hardPinned && name !== identityName && this.namesCapacity.numberedIssued(name)))
        return { ok: false, code: "already-exists", error: `the name "${name}" became occupied during live authorization; retry the spawn` };
    }
    occupancy = this.namesCapacity.occupancy();
    if (this.namesCapacity.exceedsCapacity(occupancy)) return { ok: false, error: this.namesCapacity.capacityRefusal(occupancy) };
    const overCap = this.parts.namesCapacity.seatCapRefusal(owner);
    if (overCap) return { ok: false, code: overCap.code, error: overCap.message, ...(overCap.details ? { details: overCap.details } : {}) };
    // Set once the agent's footprint (durables + creds, or the user-mode grant + secret files)
    // exists; cleared when a live slot takes ownership. If it survives to `finally`, the spawn threw
    // AFTER provisioning (buildLaunch / runtime.spawn) — the orphan-rollback tears it down. Carries
    // `userOwner` for a user-mode spawn so that rollback runs the revoke+shred branch, not just the
    // static durable teardown, which would leak the managed grant + files.
    // The RESERVED custody reference rides the rollback object: a spawn that launched the seat and
    // then threw (the activation CAS refuses a slot that is not this spawn's intent) reaches the
    // `finally` with the handle only in a local, so without this the terminal has nothing to reap
    // and retires over a live process. The slot row holds the same reference; this is the copy the
    // in-process rollback can actually read.
    let provisioned: TeardownTarget | undefined;
    // A carried resume's seat-private home, removed by the finally unless a live seat took it.
    let seatHome: string | undefined;
    // The lifecycle whose inline snapshot this spawn wrote: removed by the finally unless a live seat
    // took it. A write that failed sets nothing, so the finally never removes a file it did not make.
    let snapshotUid: string | undefined;
    let unresolvedLaunchOptionKeys: string[] = [];
    let skillStoreUid: string | undefined;
    // The start record of a run that no live seat took yet.
    let unplaced: { name: string; lifecycleUid: string } | undefined;
    // Its process, when this Manager holds it.
    let launched: { handle: AgentHandle; lifecycleUid: string } | undefined;
    let buildingLaunch = false;
    // Taken right before the try so its finally is the only release; a refusal belongs above the
    // allocation, where there is no name to give back.
    hooks?.onEffect?.();
    if (!hardPinned && name !== identityName) this.namesCapacity.rememberNumbered(name);
    this.namesCapacity.reserve(name, owner);
    try {
      // A stable nkey identity assigned at spawn: the public key is the agent's card.id (threaded via
      // COTAL_ID); the seed is retained to mint matching creds later.
      const identity = newIdentity();
      // The incarnation's lifecycle UID (SPEC 13.1), minted ONCE per spawn: every lifecycle-keyed
      // broker resource (dm_/dlv_/chathist_ durables, ACL row, memberships) and the teardown
      // credential carry it, so a same-name successor's footprint is name-disjoint by construction.
      //
      // On the HOSTED enrollment arm (#1972) this value is PROVISIONAL. The host selects the
      // authoritative uid, because it alone reads the retirement tombstones that make a uid
      // permanently unusable, and the enrollment below rebinds this binding to what the host
      // returned before anything durable is keyed by it.
      let lifecycleUid = mintLifecycleUid();
      // Reserve the seat's custody reference NOW, before any durable row and long before the
      // launch. Minting it inside `runtime.spawn` (as it used to be) put the processes on disk
      // before anything recorded how to address them, so a crash in that window left a live seat
      // outside every manager and the successor retired the slot over it.
      const custody = await this.seatCustody.reserveCustody(runtime);
      // ACCEPT SEAM (spawn-as-action): the incarnation identity is minted and NOTHING has
      // been provisioned yet — the action serve path binds the goal + replies the acceptance HERE. A
      // throw (bind conflict / duplicate goalId) aborts the spawn before provisioning: the catch below
      // returns the failure and the finally releases the reserve, so a refused accept leaves zero
      // footprint. The hosted enrollment arm is the exception, below. Blocking callers
      // (roster boot) pass no hooks and this is a no-op.
      // The ALLOCATED agent's addressing triple (the acceptance floor names what was actually
      // allocated, never the requested-but-unallocated name). Static/open key on DEV_OWNER + the
      // freshly-minted nkey; user mode keys on the derived owner (opts.owner, else a u_-owner spawner)
      // + the alias — derived HERE where the mode and owner source are in scope.
      const agentTriple = this.userMode
        ? { owner, actor: name, uid: lifecycleUid }
        : { owner, actor: identity.id, uid: lifecycleUid };
      // THE EVENT GRANT, derived from the principal that was actually ALLOCATED and never from the
      // display name. A display name is UI convenience: this mesh permits two live agents to carry
      // one, so a name-keyed channel fuses two principals onto one subject and, in auth mode,
      // authorizes both onto it from the same name-only value. `agentTriple` is the triple the child
      // will connect as in both modes, so the grant and the subject the session derives from its own
      // endpoint are the same derivation. Placed here rather than beside the refusal above
      // because this is the first point at which that triple exists, and still before every
      // provisioning call that consumes `allowPublish`.
      // THE OWN-CHANNEL RULE FOR THE EVENT PLANE, and it is the first thing this seam does.
      //
      // An event channel carries a session's tool inputs and outputs, which makes it the most
      // valuable read on the mesh, and `subscribe` / `allowSubscribe` / `allowPublish` are
      // caller-supplied on every spawn door. On a per-user-auth mesh the ledger's spawner envelope
      // already refuses a delegation wider than the spawner's own grant. On a STATIC mesh there is
      // no ledger, so nothing attenuates a caller-supplied ACL at all, and a caller that may spawn
      // may mint its child a read on any subject.
      //
      // What this rule asks is NOT who the caller is. That question has no answer on a static mesh:
      // an untargeted spawn carries no authorization mode, and the admin reach a static caller
      // holds is true by construction for everyone who can reach the handler. It asks whether the
      // event channel being minted BELONGS TO THE AGENT BEING CREATED, which the manager knows
      // because it has just allocated the principal.
      //
      // STATED LIMIT, because a fence whose gap is discovered later is worse than one whose gap is
      // written down. `eventChannelPrincipal` decodes a principal and refuses anything that is not exactly
      // two principal tokens, so a WILDCARD is not an event channel to it: `events.<owner>.>` and
      // `events.>` pass this rule untouched and are governed by ordinary ACL authority, which on a
      // user mesh is the envelope and on a static mesh is the spawn credential itself. So this
      // closes the concrete form and not the wildcard form. It is worth having anyway: it is the
      // form a caller writes when it knows which agent it wants to read, and the wildcard form is
      // the one an operator writes deliberately for an observer.
      const foreign = foreignEventChannels([...allowSubscribe, ...(allowPublish ?? [])], agentTriple.owner, agentTriple.actor);
      if (foreign.length) {
        // Throws rather than returning, because this seam is inside the accept body: the throw
        // unwinds before `onAccepted`, so no goal is bound and no identity is minted, and the
        // enclosing `finally` releases the reserved name. Returning here would be a value nobody
        // reads.
        throw new Error(
          `this spawn asks for another agent's event channel: ${foreign.join(", ")}. An ` +
            `agent may be granted its OWN event plane and no other, because that plane carries the ` +
            `session's tool inputs and outputs. Grant a reader out of band rather than through a ` +
            `spawn: ${this.readerRemedy(agentTriple.owner, foreign[0]!)}`,
        );
      }
      if (events) allowPublish = [...(allowPublish ?? []), await connector.eventChannel!({ owner: agentTriple.owner, actor: agentTriple.actor })];
      await hooks?.onReadinessWindow?.(readinessTimeoutMs);
      // The hosted enrollment arm accepts only once the host has answered: the floor names the uid
      // the agent runs at, and before the host picks it there is no such uid to name.
      const hostedEnrollment = this.userMode && (opts.delegatedIntent !== undefined || this.remoteAuthority?.enrollManagedAgent !== undefined);
      // A once spawn's task is accepted with the spawn, before anything launches.
      let onceTask: { ref: GoalRef; deadlineAt?: number } | undefined;
      const acceptOnce = async (seat: { owner: string; actor: string; uid: string }): Promise<void> => {
        if (opts.once === undefined) return;
        onceTask = await hooks!.onOnce!({
          seat: { name, ...seat }, prompt: prompt!, spawner: this.spawnerName(spawner), deadlineMs: opts.once.deadlineMs, readinessDeadlineMs: readinessTimeoutMs,
          ...(connector.retireAfterExit ? { retire: connector.name } : {}),
        });
      };
      if (!hostedEnrollment) {
        await hooks?.onAccepted?.({ name, identity, lifecycleUid, agentTriple });
        await acceptOnce(agentTriple);
      }
      // In auth mode, mint the agent's creds from the space signing key and write them where the
      // spawned session reads them (COTAL_CREDS path). Open mesh → no creds. Scope = the resolved
      // subscribe/allowSubscribe (read) + allowPublish (post, default-deny).
      let credsPath: string | undefined;
      let issued: ManagedAgent["issued"];
      let userLaunch: UserAuthLaunch | undefined;
      let userOwner: string | undefined;
      let enrolled: ProvisionedUserAgent["enrolled"];
      if (this.userMode) {
        const prep = await this.provisionUserAgent(name, {
          eventPayloads, channelMode,
          spawner,
          specOwner: opts.owner,
          subscribe,
          allowSubscribe,
          allowPublish,
          role,
          capabilities,
          label: configPath === undefined ? ref : agentEnrollmentLabel(this.config.workspaceRoot, configPath, name),
          lifecycleUid,
          caller: authenticatedCaller,
          delegatedIntent: opts.delegatedIntent,
          ...(opts.served !== undefined ? { spawnRequest: this.userProvision.servedSpawnRequest(opts.served, authenticatedCaller) } : {}),
          // Hold the name at the UID the host enrolled for the intent's user before any later local
          // step runs, so no later failure, its refusal included, releases a lifecycle that only that
          // user's retirement intent retires.
          onEnrolled: opts.delegatedIntent
            ? (enrolled) => {
                provisioned = { id: principalKey(enrolled.owner, name).key, name, lifecycleUid: enrolled.lifecycleUid, userOwner: enrolled.owner, delegated: true, secretPaths: enrolled.files };
              }
            : undefined,
        });
        if ("error" in prep) {
          if (prep.refused !== undefined) hooks?.onUndone?.(prep.refused);
          return { ok: false, error: prep.error, ...(prep.refused !== undefined ? { code: prep.refused } : {}), ...(prep.details ? { details: prep.details } : {}) };
        }
        // THE HOST'S UID WINS (#1972). On the local arm this is the value passed in, unchanged. On
        // the hosted enrollment arm the host selected it, and from here every lifecycle-keyed thing
        // this spawn records — the slot, the launch, the managed row, the teardown credential — must
        // carry that value and not the provisional one, or the manager would address a footprint the
        // host never created.
        lifecycleUid = prep.lifecycleUid;
        userLaunch = prep.launch;
        userOwner = prep.owner;
        enrolled = prep.enrolled;
        provisioned = { id: principalKey(prep.owner, name).key, name, lifecycleUid, userOwner: prep.owner, ...(opts.delegatedIntent ? { delegated: true as const } : {}), secretPaths: prep.files, ...(custody ? { runtime: custody } : {}) };
        if (hostedEnrollment) {
          try {
            if (enrolled && def?.channelAccess === "starter") {
              requestedEnrollmentChannels = { allowSubscribe, allowPublish };
              if (enrolled.material.subscribe.some(channel => !subscribe?.includes(channel))) {
                this.retirement.hold(name, { opId: managedRetirementOpId(lifecycleUid), owner: prep.owner, actor: name, target: provisioned, startedAt: Date.now() });
                throw new Error("channelAccess: starter does not inherit subscriptions; the host enrolled this agent with unexpected subscriptions.");
              }
              ({ subscribe, allowSubscribe, allowPublish } = enrolled.material);
            }
            await hooks?.onAccepted?.({ name, identity, lifecycleUid, agentTriple: { owner: prep.owner, actor: name, uid: lifecycleUid } });
            await acceptOnce({ owner: prep.owner, actor: name, uid: lifecycleUid });
          } catch (e) {
            // A refused hosted launch rolls the enrollment back: the host's grant through `provisioned`, and
            // this participant's secret family here, before the refusal returns. The hosted retirement
            // removes it too, but only once the host's release completes.
            const unshredded: CleanupFailure[] = [];
            await this.shredUserSecrets(unshredded, prep.files);
            if (unshredded.length) throw new Error(`${rejectionText(e)}; cleanup failed: ${describeCleanupFailures(unshredded)}`, { cause: e });
            throw e;
          }
        }
      } else if (this.auth) {
        // §13.1: reserve + activate this incarnation's DURABLE identity BEFORE any
        // broker footprint — the outer spawn intent first (slot row, phase `provisioning`),
        // then the SHARED core activation saga (reserve uid -> gate frozen -> head CAS -> reopen
        // LAST) over the key-pinned executor. The wire AUTHORITY principal is the incarnation-
        // unique nkey; the alias is protected by the name-keyed slot + freeSlot hold.
        await this.withLifecycleExecutor({ owner: DEV_OWNER, actor: identity.id, lifecycleUid, alias: name }, (t) =>
          activateStaticLifecycle(t, { owner: DEV_OWNER, alias: name, actor: identity.id, lifecycleUid, managerInstance: this.config.managerLifecycleUid, ownerInstanceId: this.managerInstanceId, runtime: custody }),
        );
        // From here the DURABLE registration exists: arm the rollback BEFORE minting, so a throw
        // between activation and provisioning still drives the exact-op static terminal (the
        // finally's deprovision tolerates absent files; the broker teardown is idempotent).
        provisioned = { id: identity.id, name, lifecycleUid, ...(custody ? { runtime: custody } : {}) };
        hooks?.onRegistered?.();
        // Pre-create the agent's bind-only chat (+ DM + role TASK) durables and mint its scoped creds
        // — the shared onboarding step (provisionAgent). It runs on a short-lived PROVISIONER connection
        // (NOT the supervisor's long-lived endpoint), so the DM/DLV consumer-create surface exists only
        // for the provisioning window, never as a standing grant on the always-on daemon (residual 2).
        // The credential is BOUNDED (`expiresAt`) — the manager push-renews it ahead of expiry.
        const now = Math.floor(Date.now() / 1000);
        const exp = now + MANAGED_STATIC_TTL_SEC;
        // The credential is an ISSUANCE (SPEC 13.15): its caller rails carry a fresh generation
        // and its ceiling is recorded as evidence bound to this incarnation's ledger family. The
        // §13.1 ledger append (ledger BEFORE materialization) is the release's finalizer, so the
        // evidence activates only once the row exists, and the row exists only after the evidence
        // was staged. The agent learns the generation by reading the accepted row under its token.
        // The generation's horizon bounds every renewal of this incarnation's credential.
        issued = { generation: mintGeneration(now + STATIC_GENERATION_HORIZON_SEC), acceptedToken: mintAcceptedToken(), listing: true };
        const issuedAgent = { name, id: identity.id, lifecycleUid };
        const creds = await this.withIssuer((i) =>
          this.withProvisioner((prov) =>
            provisionAgent(prov, this.auth!, identity, {
              eventPayloads, pluginChannelsEnabled: channelMode.enabled,
              subscribe,
              allowSubscribe,
              allowPublish,
              role,
              capabilities,
              ...(endpoints.length ? { endpointCapabilities: endpoints } : {}),
              ...(connector.staticManagerInstanceRoutes === true && this.meshMode === "static" ? { managerInstanceId: this.managerInstanceId } : {}),
              lifecycleUid,
              expiresAt: exp,
              issued,
              issuance: this.parts.brokerTransport.issuanceSeam(i, "issue", issuedAgent, exp),
            }),
          ),
        );
        // Store first (the source of truth), then materialize: `buildLaunch` hands the CHILD this
        // file path, so the cred must exist as a file regardless of the store behind the seam. The
        // manager's ONE store (injected for hosted, workstation FS locally).
        const secrets = this.config.secrets;
        // LIFECYCLE-KEYED (SPEC 13.1 on the FS): the incarnation's cred file embeds its uid, so a
        // replayed/stale teardown can never address a same-name successor's credential.
        credsPath = agentLifecycleSecretFilePaths(this.config.workspaceRoot, this.config.space, name, lifecycleUid).creds;
        await secrets.put(agentSecretKeyForFile(credsPath, this.config.space), creds);
        await materializeSecretToFile(secrets, agentSecretKeyForFile(credsPath, this.config.space), credsPath);
        provisioned = { id: identity.id, name, lifecycleUid, secretPaths: { creds: credsPath }, ...(custody ? { runtime: custody } : {}) }; // footprint now exists — the finally rolls it back if the spawn throws
      }
      // Per-agent cwd overrides the manager's shared workspace root, so agents can be rooted at
      // arbitrary folders/repos. A relative path resolves against the workspace root; omitted → the
      // agent shares the workspace root (the prior, unchanged behavior).
      // The realpath the admission check above already resolved (#385 item 2) — never re-resolved here,
      // so the admission refusal and the launch cwd can never disagree on the same request.
      const cwd = resolvedCwd ?? this.config.workspaceRoot;
      // An inline persona's snapshot, and its catalog copy when saved, are written here: after the
      // grant (the static issuance, the user-auth ledger, a hosted enrollment that may replace the
      // uid) and before launch, so a refused grant leaves neither file and the snapshot carries the
      // final uid. A copy that loses a create race throws, and the finally rolls the grant back.
      let inlineSha256: string | undefined;
      if (inline) {
        const permission = runtime.spawnDelegated ? undefined : inlineOpenCodePermissionForLaunch(agent, launchOptions);
        if (permission) launchOptions = { permission };
        ({ path: configPath, sha256: inlineSha256 } = writeInlineSnapshot(this.config.workspaceRoot, lifecycleUid, {
          name, role, model, variant, description: def.description, tags: def.tags, body: def.persona, permission,
        }));
        snapshotUid = lifecycleUid;
        if (catalogCopy) saveAgentFile(agentFilePath(this.config.workspaceRoot, ref), catalogCopy, { createOnly: true });
      }
      if (configPath === undefined) throw new Error("internal: the persona file is missing at launch");
      const configSha256 = inlineSha256 ?? this.fileDigest(configPath);
      const manifestPath = opts.launchRef
        ? join(this.config.workspaceRoot, ".cotal", "run", `${opts.launchRef.runId}.json`)
        : undefined;
      const manifestSha256 = manifestPath ? this.fileDigest(manifestPath) : undefined;
      // A delegated seat runs where this computer's files do not reach, so it gets no list here.
      if (!runtime.spawnDelegated) skillStoreUid = lifecycleUid;
      const launchOpts: LaunchOpts = {
        name,
        role,
        // User mode: the principal IS the identity (the endpoint derives card.id from owner+actor);
        // no nkey id, no static creds.
        id: userLaunch ? undefined : identity.id,
        creds: credsPath,
        userAuth: userLaunch && attestLaunchOwner(userLaunch, this.config.remoteAuthority),
        // The incarnation's lifecycle UID: the agent endpoint binds its lifecycle-keyed dm/dlv/
        // chathist durables by this exact value (its creds pin the same names, so a mismatch fails
        // at the broker, never silently).
        lifecycleUid,
        acceptedToken: issued?.acceptedToken,
        ...(connector.staticManagerInstanceRoutes === true && this.meshMode === "static" ? { managerInstanceId: this.managerInstanceId } : {}),
        configPath,
        model,
        variant, modes: opts.modes,
        // From here on the seat's own list decides. A restart, a resume and a wake read that list and
        // never the persona again, so a skill that was switched off stays off.
        ...(skillStoreUid ? { skills: prepareSeatSkills({ workspaceRoot: this.config.workspaceRoot, lifecycleUid, agent: name, space: this.config.space, choice: skillChoice }) } : {}),
        launchOptions,
        // Fork an existing session into the mesh. Taken straight from `opts.resume` (the imperative
        // control arg), never from `opts.resolved` — so the manifest launch path carries no resume by
        // construction. An unsupported connector throws here before any process is spawned.
        resume: opts.resume,
        ...(resumeFromHandle ? { resumeFromHandle: true } : {}),
        reopenSession,
        // Initial prompt: the `--prompt` flag, or the manifest entry's `prompt:` on a resolved launch.
        // A reopened session already had its kickoff turn, so it is not submitted again. A once
        // seat gets its prompt as its one relayed task instead.
        prompt: reopenSession === undefined && opts.once === undefined ? prompt : undefined,
        // Never recorded on the launch, so no restart or resume runs it again.
        firstCommand: opts.firstCommand,
        ...(opts.autoName === true ? { autoName: true } : {}),
        ...(opts.once !== undefined ? { once: true } : {}),
        // The same minted access set is forwarded so the session's runtime matches its credentials.
        // A materialized manifest persona has no access frontmatter and otherwise joins
        // nothing, even though its creds authorize the manifest's channels.
        subscribe,
        allowSubscribe,
        allowPublish,
        capabilities,
        // Always the list the launch resolved, `[]` included, so the session never reads a persona
        // file that may have changed since.
        endpoints: copyPersonaEndpoints(personaEndpoints) ?? [],
        events,
        eventPayloads,
        ...optInLaunchFields(opts),
        ...launchFixedOptions(opts),
        cwd,
        // The host fields come last, so nothing a request, persona or record carries can stand in for them.
        ...hostFields,
      };
      // A delegated seat gets no local launch at all: no launch-material file, control token or
      // manager path is produced for it, only the handoff its runtime writes into the child.
      let spec: ScopedLaunchSpec | undefined;
      let handle: AgentHandle | undefined;
      if (runtime.spawnDelegated) {
        const handoff = this.userProvision.composeManagedHandoff(enrolled!.material, enrolled!.actorToken);
        if (this.delegatedLaunched.has(lifecycleUid))
          throw new Error(`lifecycle ${lifecycleUid} was already handed to runtime "${runtime.kind}"; a lifecycle is handed off at most once`);
        this.delegatedLaunched.add(lifecycleUid);
        const holder = await retainConnectorSeat(this.managerInstanceId, name);
        // The child offers its tools from the text it gets, so the text carries the list that was granted.
        const personaText = readFileSync(configPath, "utf8");
        const ending = beginSeatEnding(this.config.workspaceRoot, this.config.space, this.managerInstanceId, lifecycleUid, opts.once !== undefined);
        handle = await runtime.spawnDelegated(
          { agent, persona: capabilities ? withCapabilities(personaText, configPath, capabilities) : personaText, managerInstanceId: this.managerInstanceId, role, model, variant, prompt, launchOptions: launchOptions as Record<string, string> | undefined, events, eventPayloads },
          handoff,
        );
        trackSeatEnding(handle, ending);
        watchConnectorHolder(handle, holder);
      } else {
        if (carried) {
          seatHome = join(this.config.workspaceRoot, ".cotal", "seat-homes", lifecycleUid);
          mkdirSync(seatHome, { recursive: true, mode: 0o700 });
          launchOpts.carried = { home: seatHome, transcript: carried.path, cwd };
        }
        // One consent decision feeds both the launch copy of saved servers and the seat's env pin.
        const consent = decideLaunchConsent(launchOpts, otherPerson(this.config.remoteAuthority));
        launchOpts.mcpFromCloud = consent.opts.mcpFromCloud;
        if (connector.chooseClaudeSeatMode && runtime.kind === "pty" && !reopenSession && !opts.resume && !carried) {
          launchOpts.claudeSeatMode = connector.chooseClaudeSeatMode({ ...launchOpts, claudeSeatMode: "choose-first-run" });
        }
        launchOpts.fullAccess = await this.deps.fullAccess(connector, launchOpts, { caller: authenticatedCaller });
        buildingLaunch = true;
        spec = await buildManagedLaunch(connector, launchOpts);
        buildingLaunch = false;
        this.finishBuiltLaunch(name, spec, launchOpts, hostFields, opts);
        if (carried) this.transcripts!.consume(opts.resumeClaim!, opts.resume!);
        spec.env = { ...spec.env, COTAL_MANAGER_INSTANCE: this.managerInstanceId, ...modelPolicyEnv(cotalConfig, role), ...consent.env };
      }
      const controlPath = this.retainControlRecord(name, lifecycleUid, spec?.control, provisioned);
      // Keep only this known non-secret selector. Other imperative options remain opaque.
      const structuredClaude = connector.name === "claude" && opts.launchOptions?.["seat-mode"] === "structured";
      unresolvedLaunchOptionKeys = Object.keys(opts.launchOptions ?? {}).filter(key => !structuredClaude || key !== "seat-mode").sort();
      if (unresolvedLaunchOptionKeys.length) snapshotUid = lifecycleUid;
      const keptLaunch = spec && connector.supportsSleep ? await keepLaunchOptions(this.config, this.managerInstanceId, { name, lifecycleUid, connector: agent, unresolved: unresolvedLaunchOptionKeys, options: opts.launchOptions, inline: inline ? launchOptions : undefined }) : {};
      const starting: Omit<ManagedAgent, "handle"> = {
        name,
        role,
        agent,
        ...(seatHome ? { seatHome } : {}),
        id: userLaunch ? principalKey(userLaunch.owner, name).key : identity.id,
        lifecycleUid,
        // The lifecycle-keyed family this spawn just materialized (absent on an open mesh) — the
        // recorded truth teardown/preservation/health consume, never re-derived by name.
        secretPaths: provisioned?.secretPaths ?? (controlPath ? { control: controlPath } : undefined),
        ...(userLaunch ? { userOwner } : { seed: identity.seed }),
        ...(opts.delegatedIntent ? { delegated: true as const } : {}),
        ...(issued ? { issued } : {}),
        spawner: spawner ?? this.ep.ref().id,
        ...(authenticatedCaller ? { spawnerLifecycleUid: authenticatedCaller.uid } : {}),
        authorityParent: enrolled ? enrolled.starter : userLaunch && spawner && parsePrincipalKey(spawner) ? spawner : undefined,
        startedAt: Date.now(),
        control: spec?.control,
        ...(spec ? {} : { handedOff: true as const }),
        launch: {
          runtime: runtime.kind,
          ...(connector.staticManagerInstanceRoutes === true && this.meshMode === "static" ? { staticManagerInstanceRoutes: true as const } : {}),
          source: opts.resolved
            ? {
                kind: "manifest",
                runId: opts.launchRef?.runId,
                requested: opts.launchRef?.requested ?? opts.resolved.name,
                hash: opts.launchRef?.hash ?? opts.resolved.hash,
                configPath,
                configSha256,
                manifestSha256,
              }
            : inline
              ? { kind: "inline", ref, configPath, configSha256 }
              : { kind: "persona", ref: opts.config ? identityName : ref, configPath, configSha256 },
          cwd,
          model,
          // Claude omits the variant from its launch when a native effort option takes precedence.
          variant: connector.name === "claude" && spec ? spec.env?.COTAL_VARIANT : variant,
          modes: opts.modes,
          // The kickoff prompt is part of the launch form: a stale-restart re-submits it, so the
          // recorded launch must carry it for the restart gate (and preserve) to see it. A once
          // seat's prompt is its task, which no relaunch may submit again.
          prompt: onceTask ? undefined : prompt,
          subscribe,
          allowSubscribe,
          allowPublish,
          capabilities,
          ...(personaEndpoints?.length ? { endpoints: copyPersonaEndpoints(personaEndpoints) } : {}),
          events,
          eventPayloads,
          ...optInLaunchFields(opts),
          shareTools: opts.shareTools,
          forkSource: opts.resume === undefined ? undefined : spec?.resumeRecordSource ?? opts.resume,
          ...(opts.resume !== undefined && spec?.resumeRecordPath ? { resumeRecordPath: spec.resumeRecordPath } : {}),
          ...(carried ? { carried: { transcriptSha256: carried.sha256, host: carried.sourceHost, transferredAt: carried.stagedAt } } : {}),
          ...(spec?.claudeSeatMode === "first-run-structured" ? { seatMode: "first-run-structured" as const } : structuredClaude ? { seatMode: "structured" as const } : {}),
          unresolvedLaunchOptionKeys: unresolvedLaunchOptionKeys.length ? unresolvedLaunchOptionKeys : undefined,
          ...keptLaunch,
        },
        // A delegated agent is never restarted (SPEC 13.16), and a once seat never runs its task
        // twice, so neither slot arms recovery.
        ...(onceTask ? { once: { ref: onceTask.ref, ...(connector.retireAfterExit ? { retire: connector.name } : {}) } } : {}),
        ...(spec && (connector.supportsSessionContinuation || opts.supervise !== undefined) && !opts.delegatedIntent && !onceTask
          ? {
              restart: {
                opts: launchOpts,
                sessionStatePath: spec.sessionStatePath,
                crashes: [],
                recovering: false,
                armed: false,
                ...(opts.supervise !== undefined ? { policy: opts.supervise } : {}),
              },
            }
          : {}),
      };
      if (starting.restart?.sessionStatePath && reopensStoppedRun(this.config, this.state, connector, runtime)) starting.keepAfterHostRestart = true;
      if (spec) {
        this.journalNewRun(spec, starting, onceTask !== undefined, () => { unplaced = { name, lifecycleUid }; });
        handle = await this.seatCustody.spawnCustodied(runtime, name, spec, cwd, custody, localLaunch, agent, opts.once !== undefined);
        launched = { handle, lifecycleUid };
      }
      const managed: ManagedAgent = { ...starting, handle: handle! };
      if (onceTask && !managed.handle.waitForExit)
        throw new Error(`once: runtime "${managed.handle.kind}" cannot prove the seat's exit, which is what ends its task when the seat goes first`);
      const launchedAt = Date.now();
      managed.startedAt = launchedAt;
      hooks?.onLaunched?.();
      // The DURABLE slot takes the `active` phase before the in-memory row takes the
      // name — a crash between the two leaves an active-but-unadopted slot the boot sweep
      // terminalizes (never an untracked orphan). Static auth only; a failed CAS fails the spawn
      // (the finally's rollback then drives the exact-op terminal).
      if (this.auth && !this.userMode) {
        await takeStaticSlot((take) => this.withLifecycleExecutor({ owner: DEV_OWNER, actor: managed.id, lifecycleUid, alias: name }, take), name, lifecycleUid, managed.handle.reference);
      }
      this.place(name, managed);
      unplaced = launched = undefined;
      if (managed.handle.workReference) this.seatCustody.refreshSeatRecord(managed);
      if (managed.once) this.watchOnceExit(managed);
      // The live slot now owns teardown — freeSlot deprovisions this identity on exit — so the
      // orphan-rollback in `finally` no longer applies to it.
      provisioned = undefined;
      skillStoreUid = undefined;
      seatHome = undefined;
      snapshotUid = undefined;
      // #159 B1: reply on a REAL outcome, not a timer. Wait for the agent to actually join the mesh
      // (presence) → started, the child to exit → failed (with its last output; already reaped), or
      // neither in time → uncertain. `✓ started` therefore means "it joined", never just "a process
      // launched", except for a launch whose options make the harness wait for the operator first: that
      // one is ready once its process runs, and its reply names the screen it waits at.
      const operator = await connector.waitsForOperator?.(launchOptions);
      const readiness = await this.awaitReadiness(managed, readinessTimeoutMs, { operator, appCopy: harness.appCopy });
      // Deliberately stopped mid-launch: reaped by onExit, and the despawn/stop path owns the
      // goal terminal. Return BEFORE the failed/uncertain arms so this emits no competing
      // outcome and does not re-arm an exit watcher on an agent already gone.
      if (!readiness.ok && readiness.deliberate) { hooks?.onTerminalDeferred?.(); return { ok: false, error: readiness.detail }; }
      if (!readiness.ok && !readiness.uncertain) { // failed → already reaped
        // A reopen fails before readiness when the host no longer has the recorded session, which
        // is refused rather than replaced by an empty one; name the record that pins it.
        const error = reopenSession === undefined ? readiness.detail
          : `${readiness.detail} (continuity: exact was reopening recorded session ${reopenSession}; if the harness no longer has it, ` +
            `remove ${join(this.config.workspaceRoot, ".cotal", "continuity", `${name}.json`)} to start a new session)`;
        if (managed.once) managed.once.stopReason ??= "launch-failed";
        await hooks?.onOutcome?.({ kind: "failed", cause: "ended-in-start", data: { error } });
        return { ok: false, error };
      }
      // Started OR uncertain: the agent stays managed, so wire the ongoing exit reaper (it reaps a later
      // death — including one that follows an `uncertain` verdict, which deliberately does NOT deprovision).
      if (!readiness.ok) {
        this.watchExit(managed);
        if (managed.launch.carried) void this.sessionRecovery.refuseLateCarriedFork(managed, readinessTimeoutMs);
        // A once seat is never left running with nothing to do, and its stop does not wait on the
        // spawn's terminal, whose write can stall. The spawn keeps that terminal: the stop lets go
        // of the spawn goal first. Its task was never served and is cancelled with the verdict.
        if (managed.once) {
          this.endOnceBeforeServe(managed, "readiness-timeout");
        }
        await hooks?.onOutcome?.({ kind: "uncertain", data: { reason: readiness.detail, ...(readiness.running ? { running: true } : {}) } });
        return { ok: false, error: readiness.detail };
      }
      // A headless seat draws no startup screen: it takes its turns itself and joins only once its
      // harness answers, so its presence is the proof.
      if (onceTask && !managed.handle.headless && connector.onceNeedsConfirmed !== undefined) {
        const refused = await this.onceStartupRefusal(connector, managed, launchedAt, readinessTimeoutMs, hooks);
        if (refused) return refused;
      }
      if (!onceTask && !managed.handle.headless && (connector.idleWakeNeedsConfirmed ?? connector.idleWakeProofRequired) !== undefined && runtime.reportsStartupOutcome) {
        const startup = await this.awaitStartupOutcome(managed, launchedAt, readinessTimeoutMs);
        if (managed.terminalizing || this.leaseStopping) { hooks?.onTerminalDeferred?.(); return { ok: false, error: `${name} was stopped before its startup ended` }; }
        if (startup === "failed" || startup === "exited") return this.refuseEndedStart(managed, startup, hooks);
        const wakeRefusal = await this.applyIdleWakeRequirement(connector, managed, startup, launchedAt, readinessTimeoutMs, hooks);
        if (wakeRefusal) return wakeRefusal;
      }
      if (managed.launch.carried) {
        const refused = await this.sessionRecovery.refuseCarriedFork(managed, readinessTimeoutMs);
        if (refused !== undefined && managed.terminalizing) { hooks?.onTerminalDeferred?.(); return { ok: false, error: refused }; }
        if (refused !== undefined) {
          this.stopAndTrack(managed, "carried-fork-refused");
          await hooks?.onOutcome?.({ kind: "failed", cause: "session-not-proven", data: { error: refused } });
          return { ok: false, error: refused };
        }
      }
      const recordRefusal = await this.recordReadySeat(managed, connector, exact, reopenSession, hooks);
      if (recordRefusal) return recordRefusal;
      // Some connectors start without a recoverable seat record, but still replace the old name.
      if (this.userMode)
        clearSupersededHostRestartDrop(this.config.workspaceRoot, this.config.space, this.managerInstanceId, name, lifecycleUid);
      this.watchExit(managed);
      // Reply with the id the slot actually carries (user-mode: the owner.actor principal —
      // presence, ps, and the manifest ownership ledger all key on it; the throwaway static nkey
      // would never match and down -f would treat the agent as foreign).
      // `lifecycleUid` rides the reply so callers that record this spawn (the manifest ledger) can
      // later address the incarnation's lifecycle-keyed artifacts without re-deriving by name.
      // OMIT an absent role: the goal terminal commits this data through the strict
      // canonicalJson (undefined never coerces to null, SPEC 13.6), so a role-less spawn would
      // otherwise fail its succeeded terminal. The CLI/connector already render an absent role as
      // "no role", so dropping the key preserves the reply (surfaced by readiness:live).
      // A host that granted other channels than this spawn asked for: the receipt carries both.
      const acl = enrolled ? enrolledAcl(requestedEnrollmentChannels ?? { allowSubscribe, allowPublish }, enrolled.material) : undefined;
      const okData = { ...(managed.launch.seatMode === "first-run-structured" ? { terminalNotice: CLAUDE_FIRST_RUN_NOTICE } : {}), name, agent, id: managed.id, mode: managed.handle.kind, streamsTerminal: managed.handle.headless ? false : runtime.streamsTerminal, lifecycleUid, ...(role !== undefined ? { role } : {}), ...(opts.eventsNotice !== undefined ? { eventsNotice: opts.eventsNotice } : {}), ...(managed.startupNotice !== undefined ? { startupNotice: managed.startupNotice } : {}), ...(managed.startupDiagnostics !== undefined ? { startupDiagnostics: managed.startupDiagnostics } : {}), ...(acl ? { acl } : {}), ...(readiness.operator !== undefined ? { waitingFor: readiness.operator } : {}), ...(onceTask ? { once: { goalId: onceTask.ref.goalId, ...(onceTask.deadlineAt !== undefined ? { deadlineAt: onceTask.deadlineAt } : {}) } } : {}) };
      // The task is served once the succeeded terminal is written, so a served task always has it
      // and a successor reads it as the readiness verdict. Every failure arm above ran before it. A
      // terminal this call did not commit never served the task: the seat is stopped, which cancels it.
      const committed = await hooks?.onOutcome?.({ kind: "succeeded", data: okData });
      if (onceTask && committed === true) this.openOnceDelivery(onceTask.ref);
      else if (onceTask) {
        this.endOnceBeforeServe(managed, "launch-failed", "launch-failed");
      }
      return { ok: true, data: okData };
    } catch (e) {
      // Failure after reserve (provision / launch threw): the slot was never live, so no cold-start
      // was paid — the reserved rollback (finally) is enough, no cooling stamp.
      // Keep the envelope's code and lifecycle details on the ControlReply so the serve boundary
      // can carry the refusal's classification and barrier to the caller. An extension can throw
      // any value, and an envelope's `message` is only typed as a string, so the refusal text always
      // comes from rejectionText; telling an envelope apart is guarded because a thrown Proxy can
      // throw from `instanceof` or from its own fields.
      let error = goneAppCopy(harness.appCopy) + rejectionText(e);
      if (buildingLaunch && agent === "hermes" && reopenSession !== undefined)
        error += ` (if the saved conversation is missing, remove ${join(this.config.workspaceRoot, ".cotal", "continuity", `${name}.json`)} to start a new session)`;
      if (launched) console.error(`! ${name}: the start failed after its process was launched and is rolled back (lifecycle ${launched.lifecycleUid}): ${error}`);
      try {
        if (e instanceof EpEnvelopeError)
          return controlReplyFromThrown(e, error);
      } catch { /* not a readable envelope */ }
      return { ok: false, error };
    } finally {
      if (launched) await endFailedStart(name, launched, this.deps.awaitHandleExit);
      this.namesCapacity.release(name);
      if (unplaced) this.seatCustody.dropSeatRecord(unplaced);
      if (seatHome) rmSync(seatHome, { recursive: true, force: true });
      // A failed removal is logged, never thrown, so the grant's teardown below is still scheduled.
      const snapshotGone = snapshotUid === undefined || this.dropInlineSnapshot(name, snapshotUid, { unresolvedLaunchOptionKeys });
      if (skillStoreUid) seatLifeEnded(this.config.workspaceRoot, skillStoreUid, this.parts);
      // Minted but never handed to a live slot (buildLaunch / runtime.spawn threw after mint) → tear the
      // orphan down (detached, fail-loud) so a failed spawn leaves no creds/durables behind (#159 B).
      if (provisioned) {
        // Settled when this spawn wrote no snapshot or removed the one it wrote. A file its write
        // refused is not this lifecycle's, so the terminal leaves the uid's path alone; a removal
        // that failed is the terminal's to retry and report.
        const orphan: TeardownTarget = { ...provisioned, ...(snapshotGone ? { snapshotSettled: true as const } : {}) };
        // The host enrolled this UID for the intent's user, so only that user's retirement intent
        // retires it, and its name stays held for retireDelegatedAgent.
        const p = orphan.delegated ? parsePrincipalKey(orphan.id) : null;
        if (p) this.retirement.hold(orphan.name, { opId: managedRetirementOpId(orphan.lifecycleUid), owner: p.owner, actor: p.actor, target: orphan, startedAt: Date.now() });
        this.trackDeprovision(orphan, "(orphaned spawn)");
      }
    }
  }

  private finishBuiltLaunch(name: string, spec: LaunchSpec, launch: LaunchOpts, hostFields: Pick<LaunchOpts, "resumeSource">, opts: StartAgentOpts): void {
    this.seatCustody.assertPlacementAllowed({ name, spec });
    clearStagedForkSource(launch, hostFields, opts);
  }

  private retainControlRecord(name: string, lifecycleUid: string, control: LaunchSpec["control"], provisioned?: TeardownTarget): string | undefined {
    if (!control) return undefined;
    const controlPath = writeRetainedControlRecord(this.config.workspaceRoot, {
      version: 1, space: this.config.space, name, lifecycleUid, instanceId: this.managerInstanceId, control,
    });
    if (provisioned) provisioned.secretPaths = { ...provisioned.secretPaths, control: controlPath };
    return controlPath;
  }

  /** The capabilities of a new agent once the file permission is settled. A persona that names none, or asks with
   *  `fileAccess: starter`, gets its starter's (a workflow helper: the run's). A list it does name, `[]` included, otherwise stands.
   *  A manifest is its own authority, except for a permission it took from who started the team. `files: false` takes it away. */
  private async withFilePermission(
    capabilities: string[] | undefined, def: AgentDef | undefined, opts: StartAgentOpts,
    run: Extract<Awaited<ReturnType<SeatStartLaunch["spawnRun"]>>, { admission: unknown }> | undefined,
    ...starter: Parameters<SeatStartLaunch["defaultCapabilities"]>
  ): Promise<string[] | undefined> {
    // A list even when it is empty: a hosted space may fill in defaults of its own, files included, for a missing one.
    if (opts.files === false) return (capabilities ?? []).filter((c) => !mayFetchArtifacts([c]));
    const [asked, bound, , channelMode] = starter;
    if (opts.resolved) return await this.launch.teamCapabilities(opts.resolved, opts.owner, channelMode);
    if (def === undefined || !takesStarterFiles(def)) return capabilities;
    const files = run === undefined ? await this.launch.defaultCapabilities(...starter)
      : [await this.launch.runFileCapability(run.admission, bound, channelMode, asked)].filter((token) => token !== undefined);
    return files?.length ? [...new Set([...(capabilities ?? []), ...files])] : capabilities;
  }

  private async failSuperviseRecord(managed: ManagedAgent, error: unknown, hooks?: SpawnHooks): Promise<ControlReply> {
    const detail = `${managed.name} joined, but supervise cannot cover a manager restart for it: ${rejectionText(error)}`;
    this.stopAndTrack(managed, "supervise-record-failed");
    await hooks?.onOutcome?.({ kind: "failed", cause: "session-not-proven", data: { error: detail } });
    return { ok: false, error: detail };
  }
}
