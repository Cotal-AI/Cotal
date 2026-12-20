import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mintCreds, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  BOUNDARY_HOLD_LOG,
  createBoundaryHoldLoop,
  isMaintenanceError,
  readMaintenanceJournal,
  releaseMaintenanceLock,
  type BoundaryHoldHandle,
  type BoundaryHoldReleaseResult,
  type MaintenanceLock,
  type ServiceAdapterAttempt,
} from "@cotal-ai/workspace";
import { shellWord } from "../lib/endpoint-errors.js";
import { seedInstallationCurrent } from "../seed/reconcile.js";
import { verifyGlobalEntry } from "./update-process.js";

/** Chosen convergence cap for pre-prepare turn-boundary holds (10 minutes). */
export const LEGACY_BOUNDARY_CUTOVER_CAP_MS = 600_000;

/** Maximum per-slice NATS consumer pause duration so a crashed caller leaves at most 30 s paused. */
export const MAX_PAUSE_SLICE_MS = 30_000;

const MAX_BOUNDARY_PAUSER_TTL_SEC = 600;
const IDLE_POLL_MS = 50;
const NON_CARRYABLE_CONNECTORS = new Set(["hermes", "jcode"]);

/** Seat metadata evaluated for a local legacy-Manager cutover attempt. */
export interface LocalLegacyCutoverSeat {
  readonly name: string;
  readonly principal: string;
  readonly lifecycleUid: string;
  readonly sessionId: string;
  readonly connector: string;
  readonly handedOff?: boolean;
  readonly seatHome?: boolean;
  readonly once?: boolean;
  readonly unresolvedLaunchOptions?: boolean;
}

/** What releasing the delivery fence actually achieved. `running` is the daemon PROCESS;
 *  `responderBound` is the `ctl.delivery` responder. They are separate questions, and the candidate
 *  Manager's registration barrier needs the daemon reachable on `ctl.delivery-admin`, so a release
 *  that reports `running: false` is a failure the cut must see rather than a step it may assume. */
export interface DeliveryRestore {
  readonly running: boolean;
  readonly responderBound?: boolean;
}

/** What the updater's own recovery achieved after a cut that had already stopped the agent host.
 *  `detail` carries the reason when a step did not succeed, so a recovery that ran is reported
 *  rather than folded into a bare false.
 *
 *  `managerServing` says only that SOME Manager answered for this instance. The version and epoch
 *  it answered at are separate facts and are reported separately, because a retained older CLI
 *  started by an operator or a supervisor for the same root answers that probe too. A recovery that
 *  cannot read both may not be described as the installed release. */
export interface HostRecovery {
  readonly delivery: boolean;
  readonly managerServing: boolean;
  readonly managerVersion?: string;
  readonly managerEpoch?: number;
  readonly detail?: string;
}

/** Collaborators driving broker holds, Manager preservation, stop/start, and resume. */
export interface LocalLegacyCutoverDeps {
  readonly openHoldLoop?: (opts: {
    space: string;
    servers: string;
    auth?: SpaceAuth;
    capMs: number;
    pauseSliceMs: number;
    log: (line: string) => void;
  }) => Promise<BoundaryHoldHandle>;
  readonly readBrokerGreeting?: (servers: string) => Promise<{ jetstream: boolean; authRequired: boolean; serverName?: string }>;
  readonly isOwnedBroker?: (root: string, space: string, servers: string) => boolean;
  readonly verifyEntry?: (root: string, targetVersion: string) => void;
  readonly isSeedCurrent?: () => boolean;
  readonly hasMaintenanceJournal?: (root: string) => boolean;
  readonly checkSeatIdle: (seat: LocalLegacyCutoverSeat) => Promise<boolean>;
  readonly preparePreservation: (attemptId: string) => Promise<{ ok: boolean; reason?: string }>;
  readonly abortPreservation: (attemptId: string) => Promise<void>;
  readonly commitPreservation: (attemptId: string) => Promise<{ ok: boolean; reason?: string }>;
  readonly fenceDelivery: () => Promise<() => Promise<DeliveryRestore>>;
  readonly stopSourceManager: (attemptId: string) => Promise<void>;
  /** Bring the agent host back after a cut that stopped it, in the order `cotal up` uses: the
   *  delivery daemon first, then a Manager at the installed version, then confirm one is serving. */
  readonly recoverHost: () => Promise<HostRecovery>;
  readonly startCandidateManager: (attempt: ServiceAdapterAttempt | { resumeAttempt: string }) => Promise<void>;
  readonly resumeCandidate: (attemptId: string) => Promise<{ resumedLifecycleUids: readonly string[]; resumedSessions: readonly string[] }>;
  readonly commitResume: (attemptId: string) => Promise<void>;
  readonly finalizeResume: (attemptId: string) => Promise<void>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Options driving one local CLI legacy-Manager boundary-hold cutover attempt. */
export interface LocalLegacyCutoverOptions {
  readonly space: string;
  readonly root: string;
  readonly servers: string;
  readonly mode: "auth" | "open" | "user";
  readonly oldVersion: string;
  readonly targetVersion: string;
  readonly capMs?: number;
  readonly stackKind: "controller" | "pidfile";
  readonly seats: readonly LocalLegacyCutoverSeat[];
  readonly auth?: SpaceAuth;
  readonly custody?: "legacy" | "custodied" | "none";
  readonly remoteAuthority?: boolean;
  readonly moverSurface?: "legacy-cli" | "custodied";
  readonly recordedServerName?: string;
  readonly sourceEpoch?: number;
  readonly seededViaReconcile?: boolean;
  readonly log?: (line: string) => void;
  readonly deps: LocalLegacyCutoverDeps;
}

/** Closed outcome of a local CLI legacy-Manager boundary-hold cutover attempt.
 *
 *  `interrupted` is the kind for a failure AFTER {@link LocalLegacyCutoverDeps.stopSourceManager}
 *  succeeded. The source Manager is gone by then, so the attempt neither moved nor stayed, and
 *  reporting it as a stay is the thing this kind exists to make impossible: {@link legacyStayLine}
 *  is unreachable from there. {@link LocalLegacyCutoverOutcome.hostRecovery} says what the
 *  updater's own recovery achieved, and `hostRecovery.managerServing` is the fact a caller turns
 *  into an exit code. */
export interface LocalLegacyCutoverOutcome {
  readonly kind: "moved" | "stayed" | "skipped" | "interrupted";
  readonly reason?: "cap-reached" | "aborted-post-prepare" | "refused" | "custodied" | "outside-custody" | "post-stop-failure";
  readonly detail?: string;
  /** The fence was released and the daemon did not come back. A stay that leaves Plane 3 without
   *  its daemon is a half-restored host, so this travels as its own fact rather than inside
   *  `detail`: a caller turns it into a user line and a non-zero exit. It is absent, not false,
   *  on an outcome that never took the fence. */
  readonly deliveryDown?: boolean;
  readonly hostRecovery?: HostRecovery;
  readonly userLine?: string;
  readonly attemptId?: string;
  readonly newVersion?: string;
  readonly resumedLifecycleUids?: readonly string[];
  readonly resumedSessions?: readonly string[];
  readonly seededViaReconcile?: boolean;
  readonly holdsPlaced: number;
  readonly stops: number;
  readonly prepareCalls: number;
  readonly abortCalls: number;
  readonly deliveryRestarted: boolean;
  readonly lift?: BoundaryHoldReleaseResult;
  readonly logs: readonly string[];
}

/** Exact user-facing CLI line emitted when a legacy Manager stays on its earlier version. Only a
 *  cut that stopped nothing may print it. */
export function legacyStayLine(space: string, oldVersion: string): string {
  return `The agent host for ${space} stays on ${oldVersion}.`;
}

/** Exact user-facing CLI line for a cut that stopped the agent host, could not finish, and then
 *  restarted the host itself with no seat resumed. It says what did not happen rather than implying
 *  the move completed. Only a cut that OBSERVED zero resumes may print it; see
 *  {@link hostRestartedWithResumedLine} for the other case. */
export function hostRestartedLine(space: string, targetVersion: string): string {
  return `The agent host for ${space} was stopped to move it, did not finish, and was restarted on ${targetVersion}. No agent it held was resumed.`;
}

/** Exact user-facing CLI line for a cut whose seats had ALREADY resumed when a later step refused.
 *  The zero-resume sentence would be false here, and "resumed" without "not committed" would claim
 *  a move that did not finish, so this line carries the count and the uncommitted state. */
export function hostRestartedWithResumedLine(space: string, targetVersion: string, resumedCount: number): string {
  return `The agent host for ${space} was stopped to move it and was restarted on ${targetVersion}, but the move did not finish after ${resumedCount} agent${resumedCount === 1 ? "" : "s"} it held had resumed. That resume was not committed.`;
}

/** Exact user-facing CLI line for a cut that stopped the agent host and then found a Manager
 *  answering that is not the installed release of this cut's own generation. A retained older CLI
 *  started for the same root answers the recovery probe, so the version that actually answered is
 *  named and the installed release is not claimed. */
export function hostRecoveredOtherVersionLine(space: string, observedVersion: string): string {
  return `The agent host for ${space} was stopped to move it and did not finish. A Manager answering for it reports ${observedVersion}, which is not the release this update installs, so the move is not complete.`;
}

/** Exact user-facing CLI line for a cut that stopped the agent host and could not bring it back.
 *  It names the one command that works from that state: `cotal down --with-agents` refuses here,
 *  because that option needs the live Manager this cut already stopped. The folder and the space
 *  are printed as shell WORDS, because a recorded root may legitimately hold a space or a quote and
 *  an unquoted one turns `cd` into a two-argument call that never enters the folder. */
export function hostStoppedLine(space: string, root: string): string {
  return `The agent host for ${space} is stopped: the update stopped it to move it and could not start it again. Start it with \`cd ${shellWord(root)} && cotal up --space ${shellWord(space)}\`.`;
}

/** Mint one ephemeral in-memory `boundary-pauser` creds block capped at `min(600 s, remainingMs)`. */
export async function mintBoundedBoundaryPauserCreds(
  auth: SpaceAuth,
  seat: LocalLegacyCutoverSeat,
  remainingMs: number,
): Promise<string> {
  const ttlSec = Math.max(1, Math.min(MAX_BOUNDARY_PAUSER_TTL_SEC, Math.ceil(remainingMs / 1000)));
  return await mintCreds(auth, newIdentity(), "boundary-pauser", {
    boundaryTarget: { principal: seat.principal, lifecycleUid: seat.lifecycleUid },
    expiresInSeconds: ttlSec,
  });
}

function isLoopbackServer(servers: string): boolean {
  try {
    const parsed = new URL(servers.includes("://") ? servers : `nats://${servers}`);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  } catch {
    return false;
  }
}

async function verifyOpenModeBroker(opts: LocalLegacyCutoverOptions): Promise<string | undefined> {
  if (process.platform !== "linux") return "open-mode-requires-linux-loopback";
  if (!isLoopbackServer(opts.servers)) return "open-mode-requires-loopback-address";
  if (opts.deps.isOwnedBroker && !opts.deps.isOwnedBroker(opts.root, opts.space, opts.servers)) {
    return "open-mode-broker-not-owned";
  }
  if (!opts.deps.readBrokerGreeting) return "open-mode-greeting-unavailable";
  let greeting: { jetstream: boolean; authRequired: boolean; serverName?: string };
  try {
    greeting = await opts.deps.readBrokerGreeting(opts.servers);
  } catch {
    return "open-mode-greeting-failed";
  }
  if (!greeting.jetstream || greeting.authRequired) return "open-mode-greeting-invalid";
  if (opts.recordedServerName !== undefined && greeting.serverName !== opts.recordedServerName) {
    return "open-mode-server-name-mismatch";
  }
  return undefined;
}

function defaultHasMaintenanceJournal(root: string): boolean {
  try {
    if (readMaintenanceJournal(root) !== undefined) return true;
  } catch {
    return true;
  }
  return existsSync(join(root, ".cotal", "maintenance-journal.json"));
}

function checkCandidateInstallGate(opts: LocalLegacyCutoverOptions): string | undefined {
  const hasJournal = opts.deps.hasMaintenanceJournal
    ? opts.deps.hasMaintenanceJournal(opts.root)
    : defaultHasMaintenanceJournal(opts.root);
  if (hasJournal) return "maintenance-journal-present";
  try {
    if (opts.deps.verifyEntry) opts.deps.verifyEntry(opts.root, opts.targetVersion);
    else verifyGlobalEntry(opts.root, opts.targetVersion);
  } catch {
    return "candidate-entry-unverified";
  }
  const seedOk = opts.deps.isSeedCurrent ? opts.deps.isSeedCurrent() : seedInstallationCurrent();
  if (!seedOk) return "seed-not-current";
  return undefined;
}

async function checkPreHoldGates(
  opts: LocalLegacyCutoverOptions,
  logs: readonly string[],
): Promise<LocalLegacyCutoverOutcome | undefined> {
  const custody = opts.custody ?? "legacy";
  if (opts.moverSurface === "custodied" && custody === "legacy") {
    return { kind: "skipped", reason: "outside-custody", holdsPlaced: 0, stops: 0, prepareCalls: 0, abortCalls: 0, deliveryRestarted: false, logs };
  }
  if (custody === "custodied") {
    return { kind: "skipped", reason: "custodied", holdsPlaced: 0, stops: 0, prepareCalls: 0, abortCalls: 0, deliveryRestarted: false, logs };
  }
  const refuse = (detail: string): LocalLegacyCutoverOutcome => ({
    kind: "stayed",
    reason: "refused",
    detail,
    userLine: legacyStayLine(opts.space, opts.oldVersion),
    holdsPlaced: 0,
    stops: 0,
    prepareCalls: 0,
    abortCalls: 0,
    deliveryRestarted: false,
    logs,
  });
  if ("sourceEpoch" in opts && (typeof opts.sourceEpoch !== "number" || !Number.isInteger(opts.sourceEpoch) || opts.sourceEpoch < 0)) {
    return refuse("source-epoch-missing");
  }
  if (opts.remoteAuthority || (opts.mode === "user" && !opts.auth)) {
    return refuse("remote-authority-no-local-spaceauth");
  }
  const installErr = checkCandidateInstallGate(opts);
  if (installErr) return refuse(installErr);
  if (opts.mode === "open") {
    const brokerErr = await verifyOpenModeBroker(opts);
    if (brokerErr) return refuse(brokerErr);
  }
  for (const seat of opts.seats) {
    if (
      NON_CARRYABLE_CONNECTORS.has(seat.connector) ||
      seat.handedOff ||
      seat.seatHome ||
      seat.once ||
      seat.unresolvedLaunchOptions
    ) {
      return refuse(`non-carryable-seat:${seat.connector}`);
    }
  }
  return undefined;
}

async function holdAllSeatsWithinCap(
  opts: LocalLegacyCutoverOptions,
  holdLoop: BoundaryHoldHandle,
  capAtMs: number,
  clock: () => number,
  pause: (ms: number) => Promise<void>,
): Promise<{ converged: boolean; holdsPlaced: number }> {
  const held = new Set<string>();
  while (held.size < opts.seats.length) {
    for (const seat of opts.seats) {
      if (held.has(seat.name)) continue;
      if (clock() >= capAtMs || holdLoop.capReached) {
        return { converged: false, holdsPlaced: held.size };
      }
      if (await opts.deps.checkSeatIdle(seat)) {
        const res = await holdLoop.holdSeat({
          name: seat.name,
          principal: seat.principal,
          lifecycleUid: seat.lifecycleUid,
        });
        if (!res.paused) return { converged: false, holdsPlaced: held.size };
        held.add(seat.name);
      }
    }
    if (held.size >= opts.seats.length) break;
    const remaining = capAtMs - clock();
    if (remaining <= 0 || holdLoop.capReached) return { converged: false, holdsPlaced: held.size };
    await pause(Math.min(IDLE_POLL_MS, remaining));
  }
  return { converged: true, holdsPlaced: held.size };
}

/** Whether the Manager that answered recovery is this cut's own replacement generation: the
 *  installed release, at an epoch past the source Manager's. Both facts are required and neither is
 *  assumed. An unreadable version or a cut with no recorded source epoch is NOT the target, because
 *  the question this answers is whether the installed release is what is serving, and an unknown
 *  answer to that is not a yes. */
function recoveredOnTarget(opts: LocalLegacyCutoverOptions, recovery: HostRecovery): boolean {
  return recovery.managerServing &&
    recovery.managerVersion === opts.targetVersion &&
    typeof recovery.managerEpoch === "number" &&
    typeof opts.sourceEpoch === "number" &&
    recovery.managerEpoch > opts.sourceEpoch;
}

/** The cut stopped the agent host and then failed. Bring the host back the way `cotal up` does and
 *  report both the original failure and what the recovery achieved.
 *
 *  `resumed` is what the candidate reported BEFORE the failing step, carried in rather than
 *  discarded: a commit or finalize refusal after seats have already resumed is not a cut in which
 *  no agent was resumed, and printing the zero-resume line over it is a false statement about the
 *  operator's own agents. */
async function interruptedCut(
  opts: LocalLegacyCutoverOptions,
  attemptId: string,
  holdsPlaced: number,
  prepareCalls: number,
  detail: string,
  deliveryRestarted: boolean,
  finishLift: () => Promise<BoundaryHoldReleaseResult>,
  logs: readonly string[],
  resumed?: { resumedLifecycleUids: readonly string[]; resumedSessions: readonly string[] },
): Promise<LocalLegacyCutoverOutcome> {
  const hostRecovery = await opts.deps.recoverHost();
  const resumedUids = resumed?.resumedLifecycleUids ?? [];
  const onTarget = recoveredOnTarget(opts, hostRecovery);
  const userLine = !hostRecovery.managerServing
    ? hostStoppedLine(opts.space, opts.root)
    : !onTarget
      ? hostRecoveredOtherVersionLine(opts.space, hostRecovery.managerVersion ?? "no version")
      : resumedUids.length > 0
        ? hostRestartedWithResumedLine(opts.space, opts.targetVersion, resumedUids.length)
        : hostRestartedLine(opts.space, opts.targetVersion);
  return {
    kind: "interrupted",
    reason: "post-stop-failure",
    detail,
    hostRecovery,
    userLine,
    attemptId,
    ...(resumed ? { resumedLifecycleUids: resumed.resumedLifecycleUids, resumedSessions: resumed.resumedSessions } : {}),
    holdsPlaced,
    stops: 1,
    prepareCalls,
    abortCalls: 0,
    deliveryRestarted: deliveryRestarted || hostRecovery.delivery,
    lift: await finishLift(),
    logs,
  };
}

async function executeCommittedCut(
  opts: LocalLegacyCutoverOptions,
  attemptId: string,
  holdsPlaced: number,
  prepareCalls: number,
  finishLift: () => Promise<BoundaryHoldReleaseResult>,
  releaseDelivery: () => Promise<DeliveryRestore>,
  logs: readonly string[],
): Promise<LocalLegacyCutoverOutcome> {
  // Both refusals below happen while the source Manager is still running, so they are real stays.
  // They still release the fence: the cut stopped the delivery daemon before preparing, and a stay
  // that leaves Plane 3 without its daemon is the half-moved host this path must not produce.
  const stayed = async (detail: string): Promise<LocalLegacyCutoverOutcome> => {
    const restored = await releaseDelivery();
    return {
      kind: "stayed",
      reason: "refused",
      detail: restored.running ? detail : `${detail}; the delivery daemon did not start again`,
      ...(restored.running ? {} : { deliveryDown: true }),
      userLine: legacyStayLine(opts.space, opts.oldVersion),
      attemptId,
      holdsPlaced,
      stops: 0,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted: restored.running,
      lift: await finishLift(),
      logs,
    };
  };
  const committed = await opts.deps.commitPreservation(attemptId);
  if (!committed.ok) {
    const rawReason = committed.reason ?? "commit-preservation-failed";
    return await stayed(rawReason.includes(attemptId) ? "commit-preservation-refused" : rawReason);
  }
  const preLaunchErr = checkCandidateInstallGate(opts);
  if (preLaunchErr) return await stayed(preLaunchErr);
  const startAttempt: ServiceAdapterAttempt | { resumeAttempt: string } = opts.stackKind === "controller"
    ? { kind: "maintenance-resume", attemptId }
    : { resumeAttempt: attemptId };
  // THE STOP ITSELF IS INSIDE THIS SCOPE, and the boundary is what has ALREADY HAPPENED rather than
  // which statement threw. `stopSourceManager` kills the process and then does its own bookkeeping
  // (a pidfile stop clears the Manager's artifacts), so a throw from it can land with the Manager
  // already dead. Reporting that as a stay is the same false statement as reporting a later failure
  // as one, and the caller's catch cannot tell the two apart from outside. Releasing the fence is
  // in here for the same reason: it runs after the stop, so a throw out of `ensureDelivery` is also
  // a post-stop failure.
  //
  // The delivery daemon comes back BEFORE the candidate Manager, which is the order `cotal up`
  // uses and the order the daemon's own bootstrap requires: the registration barrier the candidate
  // runs verify-evicts the superseded serve family over `ctl.delivery-admin`, and only the daemon
  // answers that rail. Starting the Manager first left it waiting out that rail while this waited
  // out the Manager, and the daemon could not start beside the half-booted Manager it was waiting
  // for. The source Manager is already gone here, so the daemon's old-Manager preflight has no live
  // record to refuse.
  let deliveryBack = false;
  // Hoisted out of the try on purpose: a commit or finalize refusal AFTER this is set has to report
  // the seats that did resume, and a `resumed` scoped to the try would be discarded by the catch.
  let resumed: { resumedLifecycleUids: readonly string[]; resumedSessions: readonly string[] } | undefined;
  try {
    await opts.deps.stopSourceManager(attemptId);
    const restored = await releaseDelivery();
    deliveryBack = restored.running;
    if (!restored.running) {
      return await interruptedCut(
        opts, attemptId, holdsPlaced, prepareCalls,
        "the delivery daemon did not start again, so the replacement Manager would have no eviction oracle to register against",
        false, finishLift, logs,
      );
    }
    await opts.deps.startCandidateManager(startAttempt);
    resumed = await opts.deps.resumeCandidate(attemptId);
    await opts.deps.commitResume(attemptId);
    await opts.deps.finalizeResume(attemptId);
  } catch (error) {
    // Caught HERE, not by the caller's catch, because only this scope knows the source Manager's
    // stop has already been entered. The caller's catch still reports a stay, and from here that
    // would be the lie this kind exists to prevent.
    const raw = error instanceof Error ? error.message : String(error);
    return await interruptedCut(
      opts, attemptId, holdsPlaced, prepareCalls,
      raw.includes(attemptId) ? "cutover-step-refused" : raw,
      deliveryBack, finishLift, logs, resumed,
    );
  }
  const finalLift = await finishLift();
  return {
    kind: "moved",
    attemptId,
    newVersion: opts.targetVersion,
    resumedLifecycleUids: resumed.resumedLifecycleUids,
    resumedSessions: resumed.resumedSessions,
    seededViaReconcile: opts.seededViaReconcile ?? true,
    holdsPlaced,
    stops: 1,
    prepareCalls,
    abortCalls: 0,
    deliveryRestarted: deliveryBack,
    lift: finalLift,
    logs,
  };
}

function acquireCutLock(root: string): { kind: "locked"; lock: MaintenanceLock } | { kind: "held" } {
  try {
    return { kind: "locked", lock: acquireMaintenanceLock(root, { operation: "legacy-manager-cutover" }) };
  } catch (error) {
    if (isMaintenanceError(error) && error.code === "lock-held") return { kind: "held" };
    throw error;
  }
}

async function allSeatsStillIdle(opts: LocalLegacyCutoverOptions): Promise<boolean> {
  for (const seat of opts.seats) {
    if (!(await opts.deps.checkSeatIdle(seat))) return false;
  }
  return true;
}

/** Run one bounded turn-boundary cutover for a local legacy Manager on the CLI update path. */
export async function runLocalLegacyBoundaryCutover(
  opts: LocalLegacyCutoverOptions,
): Promise<LocalLegacyCutoverOutcome> {
  const logs: string[] = [];
  const emit = (line: string): void => {
    logs.push(line);
    opts.log?.(line);
  };
  const gateRefusal = await checkPreHoldGates(opts, logs);
  if (gateRefusal) return gateRefusal;

  const clock = opts.deps.now ?? Date.now;
  const pause = opts.deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const capMs = Math.max(1, Math.min(LEGACY_BOUNDARY_CUTOVER_CAP_MS, Math.floor(opts.capMs ?? LEGACY_BOUNDARY_CUTOVER_CAP_MS)));
  const capAtMs = clock() + capMs;

  const holdLoop = opts.deps.openHoldLoop
    ? await opts.deps.openHoldLoop({
        space: opts.space,
        servers: opts.servers,
        ...(opts.auth ? { auth: opts.auth } : {}),
        capMs,
        pauseSliceMs: MAX_PAUSE_SLICE_MS,
        log: emit,
      })
    : createBoundaryHoldLoop({
        space: opts.space,
        servers: opts.servers,
        auth: opts.auth!,
        capMs,
        pauseSliceMs: MAX_PAUSE_SLICE_MS,
        log: emit,
      });

  let holdsPlaced = 0;
  let prepareCalls = 0;
  let abortCalls = 0;
  let deliveryRestarted = false;
  let releaseDelivery: (() => Promise<DeliveryRestore>) | undefined;
  let lastRestore: DeliveryRestore | undefined;
  let cutLock: MaintenanceLock | undefined;
  let lift: BoundaryHoldReleaseResult | undefined;
  let currentAttemptId: string | undefined;

  const finishLift = async (): Promise<BoundaryHoldReleaseResult> => {
    if (!lift) lift = await holdLoop.liftAll();
    await holdLoop.close();
    return lift;
  };
  const stayed = (
    reason: "cap-reached" | "aborted-post-prepare" | "refused",
    resolvedLift: BoundaryHoldReleaseResult,
    extra: { detail?: string; attemptId?: string; deliveryDown?: boolean } = {},
  ): LocalLegacyCutoverOutcome => ({
    kind: "stayed",
    reason,
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.deliveryDown ? { deliveryDown: true } : {}),
    userLine: legacyStayLine(opts.space, opts.oldVersion),
    ...(extra.attemptId ? { attemptId: extra.attemptId } : {}),
    holdsPlaced,
    stops: 0,
    prepareCalls,
    abortCalls,
    deliveryRestarted,
    lift: resolvedLift,
    logs,
  });

  try {
    const held = await holdAllSeatsWithinCap(opts, holdLoop, capAtMs, clock, pause);
    holdsPlaced = held.holdsPlaced;
    if (!held.converged) {
      const capLift = await finishLift();
      if (capLift.ok && !logs.includes(BOUNDARY_HOLD_LOG.capReached)) emit(BOUNDARY_HOLD_LOG.capReached);
      return stayed("cap-reached", capLift);
    }

    const acquired = acquireCutLock(opts.root);
    if (acquired.kind === "held") return stayed("refused", await finishLift(), { detail: "maintenance-lock-held" });
    cutLock = acquired.lock;

    const attemptId = randomUUID();
    currentAttemptId = attemptId;
    releaseDelivery = await opts.deps.fenceDelivery();
    prepareCalls = 1;
    const prepared = await opts.deps.preparePreservation(attemptId);
    if (!prepared.ok || !(await allSeatsStillIdle(opts))) {
      abortCalls = 1;
      await opts.deps.abortPreservation(attemptId);
      const restored = await releaseDelivery();
      releaseDelivery = undefined;
      deliveryRestarted = restored.running;
      const abandonLift = await holdLoop.abandon();
      await holdLoop.close();
      const rawReason = prepared.reason ?? "post-prepare-turn-opened";
      const base = rawReason.includes(attemptId) ? "prepare-preservation-refused" : rawReason;
      const detail = restored.running ? base : `${base}; the delivery daemon did not start again`;
      return stayed("aborted-post-prepare", abandonLift, { detail, attemptId, ...(restored.running ? {} : { deliveryDown: true }) });
    }

    // Idempotent, and it reports what the restart ACHIEVED. A release that cannot be observed is a
    // release the cut may assume succeeded, which is how a stopped daemon was reported restarted.
    const releaseOnce = async (): Promise<DeliveryRestore> => {
      if (!releaseDelivery) return lastRestore ?? { running: false };
      const fn = releaseDelivery;
      releaseDelivery = undefined;
      lastRestore = await fn();
      deliveryRestarted = lastRestore.running;
      return lastRestore;
    };
    return await executeCommittedCut(opts, attemptId, holdsPlaced, prepareCalls, finishLift, releaseOnce, logs);
  } catch (error) {
    // Only a failure BEFORE the source Manager was stopped reaches here: `executeCommittedCut`
    // catches everything after its own stop. So this is a real stay, and the fence still has to
    // come back - with its result read, not assumed.
    const rawDetail = error instanceof Error ? error.message : String(error);
    let detail = currentAttemptId && rawDetail.includes(currentAttemptId) ? "cutover-step-refused" : rawDetail;
    let deliveryDown = false;
    if (releaseDelivery) {
      const fn = releaseDelivery;
      releaseDelivery = undefined;
      let restored: DeliveryRestore;
      try {
        restored = await fn();
      } catch (releaseError) {
        restored = { running: false };
        detail = `${detail}; releasing the delivery fence threw: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`;
      }
      deliveryRestarted = restored.running;
      if (!restored.running) {
        detail = `${detail}; the delivery daemon did not start again`;
        deliveryDown = true;
      }
    }
    return stayed("refused", await finishLift(), { detail, ...(deliveryDown ? { deliveryDown: true } : {}) });
  } finally {
    if (cutLock) {
      try { releaseMaintenanceLock(cutLock); } catch { /* ignore */ }
    }
  }
}
