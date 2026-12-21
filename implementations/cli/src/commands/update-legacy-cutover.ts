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

/** What message delivery is for this space after a path that may have stopped its daemon.
 *
 *  `none` is a space that runs no delivery daemon at all, which is not a health state and is never
 *  reported as one. `restored` is an observation that it serves; `down` is every outcome that did
 *  not observe that, including a restore that threw. */
export type DeliveryState = "restored" | "down" | "none";

/** Grade one restore attempt. `undefined` is a space with no delivery daemon to restore, which is
 *  the only input that is not about a daemon's health.
 *
 *  On an authenticated space the responder is part of the question, and it has to be OBSERVED. The
 *  daemon PROCESS and the `ctl.delivery` responder are separate facts, spawn, retirement and the
 *  durable backstop wait on the second, and an absent `responderBound` is an unreadable reply rather
 *  than a bound responder (SPEC.md Plane 3 liveness: a caller must not report `unknown` as a health
 *  state). An open mesh runs no delivery daemon and reports no responder, so it is graded on the
 *  process alone. */
export function gradeDelivery(restore: DeliveryRestore | undefined, mode: "auth" | "open" | "user"): DeliveryState {
  if (restore === undefined) return "none";
  if (!restore.running) return "down";
  if (mode === "open") return "restored";
  return restore.responderBound === true ? "restored" : "down";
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
  readonly delivery: DeliveryState;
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
  /** Stops the delivery daemon and returns the call that brings it back. That call returns
   *  `undefined` for a space that runs no delivery daemon, so a cut that stopped nothing says
   *  nothing about delivery rather than inventing a healthy-looking restore for it. */
  readonly fenceDelivery: () => Promise<() => Promise<DeliveryRestore | undefined>>;
  readonly stopSourceManager: (attemptId: string) => Promise<void>;
  /** Whether the SOURCE Manager still answers at the epoch this cut recorded for it.
   *
   *  Asked only when {@link stopSourceManager} raised an error, because that error alone does not
   *  say whether the process died. The concrete controller stop can fail while reading an instance
   *  record or preparing the native stop plan, before anything is killed, and it can also fail
   *  after the kill while clearing artifacts. Nothing outside it can tell those apart, so the cut
   *  observes the Manager instead of inferring from the throw. */
  readonly sourceManagerAnswers: () => Promise<boolean>;
  /** Bring the agent host back after a cut that stopped it, in the order `cotal up` uses: the
   *  delivery daemon first, then a Manager at the installed version, then confirm one is serving. */
  readonly recoverHost: () => Promise<HostRecovery>;
  readonly startCandidateManager: (attempt: ServiceAdapterAttempt | { resumeAttempt: string }) => Promise<void>;
  /** Resumes the preserved seats. It returns NOTHING: no caller reports which seats resumed. The
   *  Manager's reply for a partial failure does not carry a row per resumed seat, so any sentence
   *  built from parsing that reply is a guess. `cotal status` is where the seats are read. */
  readonly resumeCandidate: (attemptId: string) => Promise<void>;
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

/** The command that starts a stopped stack again, rendered so a shell runs it for ANY recorded
 *  folder and space.
 *
 *  Three separate hazards, and quoting alone answers only the first. A folder or space may hold a
 *  space or a quote, so each is a shell WORD. A folder may begin with `-`, which `cd` reads as an
 *  option however it is quoted, so the operands come after `--`. A space may begin with `-`, which
 *  the CLI's own parser reads as an option however it is quoted, so the value is ATTACHED with
 *  `=` rather than passed as the next token. */
export function startStackCommand(space: string, root: string): string {
  return `cd -- ${shellWord(root)} && cotal up --space=${shellWord(space)}`;
}

/** Exact user-facing CLI line for a cut that did not finish and whose recovery found a Manager
 *  answering at the installed release of this cut's own generation.
 *
 *  It says what was OBSERVED and nothing else. A seat count and a "resume was not committed" clause
 *  would both be inferences: the count would come from parsing a reply the adapter does not always
 *  receive, and the committed state would be read off which step threw, which is wrong whenever the
 *  commit succeeded and finalization is what failed. Neither fact is knowable from here, so neither
 *  is claimed, and the operator is pointed at the command that observes them. */
export function hostRecoveredLine(space: string, targetVersion: string): string {
  return `The move of the agent host for ${space} did not finish. A Manager is answering for it on ${targetVersion}. Run \`cotal status --space=${shellWord(space)}\` to see which agents are running.`;
}

/** Exact user-facing CLI line for a cut that did not finish and whose recovery found a Manager it
 *  cannot confirm is the replacement it started.
 *
 *  Two observations end here and the line fits both, because it states only what was read: a
 *  version that is not the installed release, and the installed release at a generation no later
 *  than the one the cut stopped. Naming a version difference would be false in the second case, so
 *  the line names the version that answered and says what it could not confirm. */
export function hostRecoveredUnconfirmedLine(space: string, observedVersion: string): string {
  return `The move of the agent host for ${space} did not finish. A Manager answering for it reports ${observedVersion}, and this update did not confirm it as the replacement it started. Run \`cotal status --space=${shellWord(space)}\` to see which agents are running.`;
}

/** Exact user-facing CLI line for a cut that did not finish and whose recovery found no Manager
 *  answering. It names the one command that works from that state: `cotal down --with-agents`
 *  refuses here, because that option needs a live Manager. */
export function hostStoppedLine(space: string, root: string): string {
  return `The move of the agent host for ${space} did not finish and no Manager is answering for it. Start it with \`${startStackCommand(space, root)}\`.`;
}

/** Exact user-facing CLI line for a cut whose delivery daemon did not come back. Message delivery
 *  is named rather than the daemon, because that is the part an operator loses. */
export function deliveryDownLine(space: string, root: string): string {
  return `Message delivery for ${space} is down: the update stopped its delivery daemon and did not observe it serving again. Start it with \`${startStackCommand(space, root)}\`.`;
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

/** The cut's move did not finish and the source Manager is gone. Bring the host back the way
 *  `cotal up` does and report WHAT THE RECOVERY OBSERVED, nothing else.
 *
 *  The line is chosen from the recovery observation alone: a Manager answering at the installed
 *  release of this generation, a Manager it could not confirm as that replacement, or none
 *  answering. It never describes the seats, because this scope observes nothing about them. An
 *  interrupted cut is always a failed update, so no line here has to carry that distinction either.
 *
 *  Delivery is reported from the SAME final observation. An earlier release that failed is in
 *  `detail` and nowhere else: recovery starts the daemon again, so a failure before it says what
 *  happened on the way, not what message delivery is now. */
async function interruptedCut(
  opts: LocalLegacyCutoverOptions,
  attemptId: string,
  holdsPlaced: number,
  prepareCalls: number,
  detail: string,
  finishLift: () => Promise<BoundaryHoldReleaseResult>,
  logs: readonly string[],
): Promise<LocalLegacyCutoverOutcome> {
  const hostRecovery = await opts.deps.recoverHost();
  const onTarget = recoveredOnTarget(opts, hostRecovery);
  const userLine = !hostRecovery.managerServing
    ? hostStoppedLine(opts.space, opts.root)
    : !onTarget
      ? hostRecoveredUnconfirmedLine(opts.space, hostRecovery.managerVersion ?? "no version")
      : hostRecoveredLine(opts.space, opts.targetVersion);
  return {
    kind: "interrupted",
    reason: "post-stop-failure",
    detail,
    hostRecovery,
    userLine,
    attemptId,
    holdsPlaced,
    stops: 1,
    prepareCalls,
    abortCalls: 0,
    ...(hostRecovery.delivery === "down" ? { deliveryDown: true } : {}),
    deliveryRestarted: hostRecovery.delivery === "restored",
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
  releaseDelivery: () => Promise<DeliveryState>,
  logs: readonly string[],
): Promise<LocalLegacyCutoverOutcome> {
  // Every refusal below leaves the source Manager running, so each is a real stay. They still
  // release the fence: the cut stopped the delivery daemon before preparing, and a stay that leaves
  // Plane 3 without delivery is the half-moved host this path must not produce.
  const stayed = async (detail: string): Promise<LocalLegacyCutoverOutcome> => {
    const state = await releaseDelivery();
    return {
      kind: "stayed",
      reason: "refused",
      detail: state === "down" ? `${detail}; delivery did not come back` : detail,
      ...(state === "down" ? { deliveryDown: true } : {}),
      userLine: legacyStayLine(opts.space, opts.oldVersion),
      attemptId,
      holdsPlaced,
      stops: 0,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted: state === "restored",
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

  // WHETHER THE SOURCE MANAGER IS GONE IS OBSERVED, NOT READ OFF THE THROW. The concrete controller
  // stop can fail while reading an instance record or preparing the native stop plan, with nothing
  // killed, and it can fail after the kill while clearing artifacts. Both raise the same kind of
  // error here. So on an error the cut asks the Manager: still answering at the recorded epoch is a
  // stay that stopped nothing, and silence is a cut that has to recover.
  let stopError: string | undefined;
  try {
    await opts.deps.stopSourceManager(attemptId);
  } catch (error) {
    stopError = error instanceof Error ? error.message : String(error);
  }
  if (stopError !== undefined) {
    // A probe that itself fails answers nothing, and an unknown answer is not "still running": it
    // takes the recovery path, which always fails the update, rather than the stay path, which can
    // succeed.
    const stillAnswers = await opts.deps.sourceManagerAnswers().catch(() => false);
    if (stillAnswers) return await stayed(`stopping the Manager failed and it is still answering: ${stopError}`);
    // The release still runs, because the recovery below starts the daemon over whatever it leaves.
    // Its failure is carried as detail; what message delivery IS comes from the recovery.
    const afterStop = await releaseDelivery();
    return await interruptedCut(
      opts, attemptId, holdsPlaced, prepareCalls,
      afterStop === "down" ? `${stopError}; delivery did not come back` : stopError,
      finishLift, logs,
    );
  }

  // THE AGENT HOST IS GONE FROM HERE, and the delivery daemon comes back BEFORE the candidate
  // Manager. That is the order `cotal up` uses and the order the daemon's own bootstrap requires:
  // the registration barrier the candidate runs verify-evicts the superseded serve family over
  // `ctl.delivery-admin`, and only the daemon answers that rail. Starting the Manager first left it
  // waiting out that rail while this waited out the Manager, and the daemon could not start beside
  // the half-booted Manager it was waiting for. The source Manager is already gone here, so the
  // daemon's old-Manager preflight has no live record to refuse.
  const delivery = await releaseDelivery();
  if (delivery === "down") {
    return await interruptedCut(
      opts, attemptId, holdsPlaced, prepareCalls,
      "delivery did not come back, so the replacement Manager would have no eviction oracle to register against",
      finishLift, logs,
    );
  }
  try {
    await opts.deps.startCandidateManager(startAttempt);
    await opts.deps.resumeCandidate(attemptId);
    await opts.deps.commitResume(attemptId);
    await opts.deps.finalizeResume(attemptId);
  } catch (error) {
    // Caught HERE, not by the caller's catch, because only this scope knows the source Manager is
    // already gone. The caller's catch reports a stay, and from here that would be the false
    // statement this kind exists to prevent.
    const raw = error instanceof Error ? error.message : String(error);
    return await interruptedCut(
      opts, attemptId, holdsPlaced, prepareCalls,
      raw.includes(attemptId) ? "cutover-step-refused" : raw,
      finishLift, logs,
    );
  }
  return {
    kind: "moved",
    attemptId,
    newVersion: opts.targetVersion,
    seededViaReconcile: opts.seededViaReconcile ?? true,
    holdsPlaced,
    stops: 1,
    prepareCalls,
    abortCalls: 0,
    deliveryRestarted: delivery === "restored",
    lift: await finishLift(),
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
  let releaseDelivery: (() => Promise<DeliveryRestore | undefined>) | undefined;
  let lastState: DeliveryState = "none";
  let cutLock: MaintenanceLock | undefined;
  let lift: BoundaryHoldReleaseResult | undefined;
  let currentAttemptId: string | undefined;

  /** THE ONE PLACE A RELEASE IS GRADED, and the only one any path uses.
   *
   *  It is idempotent, it never throws, and it REMEMBERS. It clears its own handle before it awaits,
   *  so a restore that throws leaves the outer catch no handle to retry; remembering the graded state
   *  is what keeps that throw in the report instead of letting a silent stay carry it away. A throw
   *  grades the same as a daemon that did not come back, because neither observed delivery serving.
   *  Before any fence, and for a space that runs no delivery daemon, the state is `none`, which says
   *  nothing about delivery's health. */
  const releaseOnce = async (): Promise<DeliveryState> => {
    if (!releaseDelivery) return lastState;
    const fn = releaseDelivery;
    releaseDelivery = undefined;
    try {
      lastState = gradeDelivery(await fn(), opts.mode);
    } catch {
      lastState = "down";
    }
    deliveryRestarted = lastState === "restored";
    return lastState;
  };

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
      const state = await releaseOnce();
      const abandonLift = await holdLoop.abandon();
      await holdLoop.close();
      const rawReason = prepared.reason ?? "post-prepare-turn-opened";
      const base = rawReason.includes(attemptId) ? "prepare-preservation-refused" : rawReason;
      const detail = state === "down" ? `${base}; delivery did not come back` : base;
      return stayed("aborted-post-prepare", abandonLift, { detail, attemptId, ...(state === "down" ? { deliveryDown: true } : {}) });
    }

    return await executeCommittedCut(opts, attemptId, holdsPlaced, prepareCalls, finishLift, releaseOnce, logs);
  } catch (error) {
    // Only a failure BEFORE the source Manager was stopped reaches here: `executeCommittedCut`
    // observes the stop itself and owns everything from there. So this is a real stay, and the
    // fence still has to come back, through the one graded release.
    const rawDetail = error instanceof Error ? error.message : String(error);
    let detail = currentAttemptId && rawDetail.includes(currentAttemptId) ? "cutover-step-refused" : rawDetail;
    const state = await releaseOnce();
    if (state === "down") detail = `${detail}; delivery did not come back`;
    return stayed("refused", await finishLift(), { detail, ...(state === "down" ? { deliveryDown: true } : {}) });
  } finally {
    if (cutLock) {
      try { releaseMaintenanceLock(cutLock); } catch { /* ignore */ }
    }
  }
}
