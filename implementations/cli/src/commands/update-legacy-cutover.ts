import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { mintCreds, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import {
  acquireMaintenanceLock,
  BOUNDARY_HOLD_LOG,
  createBoundaryHoldLoop,
  isCommandFailure,
  isMaintenanceError,
  readMaintenanceJournal,
  releaseMaintenanceLock,
  type BoundaryHoldHandle,
  type BoundaryHoldReleaseResult,
  type MaintenanceLock,
  type ServiceAdapterAttempt,
} from "@cotal-ai/workspace";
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
  readonly fenceDelivery: () => Promise<() => Promise<void>>;
  readonly stopSourceManager: (attemptId: string) => Promise<void>;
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
 *  `interrupted` is every failure from the call that stops the source Manager onward. It is a
 *  separate kind because a stay says the agent host is still serving on its earlier release, and
 *  from that call on nothing here knows that. */
export interface LocalLegacyCutoverOutcome {
  readonly kind: "moved" | "stayed" | "skipped" | "interrupted";
  readonly reason?: "cap-reached" | "aborted-post-prepare" | "refused" | "custodied" | "outside-custody" | "post-stop-failure";
  readonly detail?: string;
  readonly userLine?: string;
  /** The message, and the remedy when the error carried one, of a step that THREW before the stop
   *  call. The stay line alone says the host did not move and not why, which leaves an operator
   *  whose stack records a cut cannot read with nothing to act on. It is set only in that catch, so
   *  a stay with a token reason of its own (`cap-reached`, `maintenance-lock-held`) carries none,
   *  and never for a message naming the attempt id. */
  readonly refusal?: { readonly message: string; readonly remedy?: string };
  readonly attemptId?: string;
  readonly newVersion?: string;
  readonly resumedLifecycleUids?: readonly string[];
  readonly resumedSessions?: readonly string[];
  readonly seededViaReconcile?: boolean;
  readonly holdsPlaced: number;
  /** How many calls to `stopSourceManager` RETURNED. A call that threw is not counted, because the
   *  throw does not say whether the Manager died: it is 0 when the stop threw and 1 once it
   *  returned. */
  readonly stops: number;
  readonly prepareCalls: number;
  readonly abortCalls: number;
  /** Whether the call that restarts the delivery daemon RETURNED. It records that call and nothing
   *  else: the update does not read the daemon's reply and does not confirm that the `ctl.delivery`
   *  responder is bound. A call that threw leaves it false. */
  readonly deliveryRestarted: boolean;
  readonly lift?: BoundaryHoldReleaseResult;
  readonly logs: readonly string[];
}

/** Exact user-facing CLI line emitted when a legacy Manager stays on its earlier version.
 *
 *  Unreachable from the call that stops the source Manager onward; {@link legacyInterruptedLine}
 *  covers every failure from there. */
export function legacyStayLine(space: string, oldVersion: string): string {
  return `The agent host for ${space} stays on ${oldVersion}.`;
}

/** Exact user-facing CLI line for a cutover that failed at or after the call that stops the source
 *  Manager.
 *
 *  It states only what this scope knows. Whether the source Manager died, whether the delivery
 *  daemon is serving, and which seats resumed are all unobserved here, so none of them is named,
 *  and the two commands carry no interpolated value. */
export function legacyInterruptedLine(space: string, oldVersion: string, targetVersion: string): string {
  return `The update began moving the agent host for ${space} from ${oldVersion} to ${targetVersion} and did not finish. Run \`cotal status\` to see what is running, and \`cotal up\` to start the agent host if it is not.`;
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

async function executeCommittedCut(
  opts: LocalLegacyCutoverOptions,
  attemptId: string,
  holdsPlaced: number,
  prepareCalls: number,
  finishLift: () => Promise<BoundaryHoldReleaseResult>,
  releaseDelivery: () => Promise<void>,
  logs: readonly string[],
): Promise<LocalLegacyCutoverOutcome> {
  const committed = await opts.deps.commitPreservation(attemptId);
  if (!committed.ok) {
    const rawReason = committed.reason ?? "commit-preservation-failed";
    return {
      kind: "stayed",
      reason: "refused",
      detail: rawReason.includes(attemptId) ? "commit-preservation-refused" : rawReason,
      userLine: legacyStayLine(opts.space, opts.oldVersion),
      attemptId,
      holdsPlaced,
      stops: 0,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted: false,
      lift: await finishLift(),
      logs,
    };
  }
  const preLaunchErr = checkCandidateInstallGate(opts);
  if (preLaunchErr) {
    return {
      kind: "stayed",
      reason: "refused",
      detail: preLaunchErr,
      userLine: legacyStayLine(opts.space, opts.oldVersion),
      attemptId,
      holdsPlaced,
      stops: 0,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted: false,
      lift: await finishLift(),
      logs,
    };
  }
  const startAttempt: ServiceAdapterAttempt | { resumeAttempt: string } = opts.stackKind === "controller"
    ? { kind: "maintenance-resume", attemptId }
    : { resumeAttempt: attemptId };

  // FROM THE STOP CALL ONWARD A FAILURE IS NEVER A STAY. A stay says the agent host is still
  // serving on its earlier release, and from this call on nothing here knows that: the stop may
  // have killed the Manager and then failed in its own bookkeeping, and a later step fails with the
  // host already gone. Each of these returns `interrupted` with one line that names no state it did
  // not observe.
  let stops = 0;
  let deliveryRestarted = false;
  // Whether the release handle has been CALLED, which is not the same as whether it succeeded. The
  // handle clears itself before it runs, so a second call after one that rejected returns quietly
  // and would look like a restart nobody saw. The catch below reads this rather than the field.
  let releaseAttempted = false;
  try {
    await opts.deps.stopSourceManager(attemptId);
    stops = 1;

    // The update starts the delivery daemon again BEFORE the replacement Manager, which is the
    // order `cotal up` uses. The replacement's own registration verify-evicts the superseded serve
    // family over `ctl.delivery-admin`, and only the daemon answers that rail, so a replacement
    // started while the daemon is stopped waits out that rail and fails. The update does not read
    // the daemon's reply and does not confirm that its `ctl.delivery` responder is bound: the
    // replacement's registration is what needs the responder, and what fails when it is not there.
    // The source Manager is already stopped here and no candidate has started, so the daemon's own
    // old-Manager preflight has no live record to refuse either.
    releaseAttempted = true;
    await releaseDelivery();
    deliveryRestarted = true;

    await opts.deps.startCandidateManager(startAttempt);
    const resumed = await opts.deps.resumeCandidate(attemptId);
    await opts.deps.commitResume(attemptId);
    await opts.deps.finalizeResume(attemptId);
    return {
      kind: "moved",
      attemptId,
      newVersion: opts.targetVersion,
      resumedLifecycleUids: resumed.resumedLifecycleUids,
      resumedSessions: resumed.resumedSessions,
      seededViaReconcile: opts.seededViaReconcile ?? true,
      holdsPlaced,
      stops,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted,
      lift: await finishLift(),
      logs,
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    // The fence still has to come back. A failure in the stop call itself leaves the delivery daemon
    // stopped with nothing having asked for it back, and the caller's catch cannot do it: this scope
    // returns rather than rethrows. The call runs ONCE, only when it has not run yet, and a release
    // that rejects here leaves `deliveryRestarted` false and still returns the interrupted cut.
    if (!releaseAttempted) {
      try {
        await releaseDelivery();
        deliveryRestarted = true;
      } catch { /* the release failed; the field stays false */ }
    }
    // The lift runs here too, and a lift that throws must not carry this failure back out to the
    // caller's catch, which reports a stay. The holds are reported as whatever the lift returned.
    const lift = await finishLift().catch(() => undefined);
    return {
      kind: "interrupted",
      reason: "post-stop-failure",
      detail: raw.includes(attemptId) ? "cutover-step-refused" : raw,
      userLine: legacyInterruptedLine(opts.space, opts.oldVersion, opts.targetVersion),
      attemptId,
      holdsPlaced,
      stops,
      prepareCalls,
      abortCalls: 0,
      deliveryRestarted,
      ...(lift ? { lift } : {}),
      logs,
    };
  }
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
  let releaseDelivery: (() => Promise<void>) | undefined;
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
    extra: { detail?: string; attemptId?: string; refusal?: { message: string; remedy?: string } } = {},
  ): LocalLegacyCutoverOutcome => ({
    kind: "stayed",
    reason,
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.refusal ? { refusal: extra.refusal } : {}),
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
      const abortRelease = releaseDelivery;
      releaseDelivery = undefined;
      await abortRelease();
      deliveryRestarted = true;
      const abandonLift = await holdLoop.abandon();
      await holdLoop.close();
      const rawReason = prepared.reason ?? "post-prepare-turn-opened";
      const detail = rawReason.includes(attemptId) ? "prepare-preservation-refused" : rawReason;
      return stayed("aborted-post-prepare", abandonLift, { detail, attemptId });
    }

    // The handle is cleared before the call so no path can run it twice, and `deliveryRestarted` is
    // set only once the call has RETURNED. A call that threw restarted nothing anyone here saw.
    const releaseOnce = async (): Promise<void> => {
      if (!releaseDelivery) return;
      const fn = releaseDelivery;
      releaseDelivery = undefined;
      await fn();
      deliveryRestarted = true;
    };
    return await executeCommittedCut(opts, attemptId, holdsPlaced, prepareCalls, finishLift, releaseOnce, logs);
  } catch (error) {
    // Only a failure BEFORE the stop call reaches here: `executeCommittedCut` owns everything from
    // that call on and returns its own outcome. The fence still has to come back, and a release
    // that throws leaves `deliveryRestarted` false rather than recording a restart nobody saw.
    if (releaseDelivery) {
      const fn = releaseDelivery;
      releaseDelivery = undefined;
      try {
        await fn();
        deliveryRestarted = true;
      } catch { /* the release failed; the field stays false */ }
    }
    const rawDetail = error instanceof Error ? error.message : String(error);
    const namesAttempt = Boolean(currentAttemptId && rawDetail.includes(currentAttemptId));
    const detail = namesAttempt ? "cutover-step-refused" : rawDetail;
    // A message naming the attempt id is not shown: the id belongs to this cut's bookkeeping and
    // says nothing an operator can act on.
    const refusal = namesAttempt
      ? undefined
      : { message: rawDetail, ...(isCommandFailure(error) && error.remedy ? { remedy: error.remedy } : {}) };
    return stayed("refused", await finishLift(), { detail, ...(refusal ? { refusal } : {}) });
  } finally {
    if (cutLock) {
      try { releaseMaintenanceLock(cutLock); } catch { /* ignore */ }
    }
  }
}
