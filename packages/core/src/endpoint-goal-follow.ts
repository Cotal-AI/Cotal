/** The goal follow (SPEC 13.6) with no Node built-in, shared by the root's `submitAndFollowGoal` and
 *  the browser Manager caller. The host passes how a goal-result fact is verified, because the
 *  outcome digest is hashed synchronously in Node and through Web Crypto in a browser. */
import type { NatsConnection, Subscription } from "@nats-io/nats-core";
import { EpEnvelopeError, renderLifecycleBlocked, lifecycleBlockedFrom, unansweredRequest } from "./endpoint-envelope.js";
import type { GoalResultFact, GoalRef } from "./endpoint-action.js";
import type { EpAttributedReply } from "./endpoint-call.js";
import { callerTokens, endpointToken, epGoalProgressGrantRow, type EpCaller } from "./endpoint-subjects.js";
import { isPermissionViolation } from "./endpoint-publish-denial.js";
import { spacePrefix } from "./subjects.js";
import { GOAL_FOLLOW_MARGIN_MS, dec } from "./endpoint-caller.js";

/** How soon a result read that no responder received is sent again. Same pace as the describe
 *  re-publish: the accepting instance can be back within moments, for example after its serve
 *  connection reconnects in place. */
const UNANSWERED_READ_RETRY_MS = 250;

export interface SubmitAndFollowGoalOptions {
  /** Read through the current authorized transport. Cancellation owns this read, not the goal. A read
   *  that throws the broker's no-responder refusal (unanswered, `not-executed`) did not run, and one that
   *  throws `deadline-exceeded` drew no answer in its time. Both are read again until the deadline. Any
   *  other failure ends the observation with an unknown outcome. */
  reconcile?: (goalId: string, attributed: EpAttributedReply, context: {
    caller: EpCaller; signal: AbortSignal; deadlineMs: number;
  }) => Promise<{ goalId: string; result?: GoalResultFact } | undefined>;
  currentNc?: () => NatsConnection | undefined;
  onReconnect?: (handler: (newNc: NatsConnection) => void) => () => void;
  signal?: AbortSignal;
  /** Work that must finish before the submission and cannot itself carry out the command, such as
   *  resolving the endpoint. It is given the follow's deadline as an epoch-ms time to spend, and its
   *  failures surface unchanged. At the deadline its signal aborts with a `TimeoutError`, and only a
   *  describe that drew no reply keeps its own error then. A stop, or the deadline otherwise, reports
   *  `not-executed`. */
  prepare?: (signal: AbortSignal, deadline: number) => Promise<void>;
}

/** Who published a per-goal progress event, read off its subject
 *  `epe.<endpoint>.<instanceId>.<epoch>.goal.<cO>.<cA>.<cUid>.<goalId>.progress`. A serving instance
 *  may publish only under its own instance and epoch, so the broker vouches for both tokens. Anything
 *  that is not that exact shape for this caller is `undefined`. */
function goalProgressOrigin(space: string, endpoint: string, caller: EpCaller, subject: string): { instanceId: string; epoch: string; goalId: string } | undefined {
  const head = `${spacePrefix(space)}.epe.${endpointToken(endpoint)}.`;
  if (!subject.startsWith(head)) return undefined;
  const [instanceId, epoch, ...tail] = subject.slice(head.length).split(".");
  const triple = callerTokens(caller);
  if (tail.length !== 6 || tail[0] !== "goal" || tail[1] !== triple[0] || tail[2] !== triple[1] || tail[3] !== triple[2] || tail[5] !== "progress") return undefined;
  if (!instanceId || !epoch || !tail[4]) return undefined;
  return { instanceId, epoch, goalId: tail[4] };
}

/** How a host verifies a goal-result fact: the same closed shape checks and outcome digest check as
 *  `parseGoalResultFact`, returned synchronously or as a promise. */
export type GoalResultFactVerifier = (raw: unknown, subject: string, ref: GoalRef) => GoalResultFact | Promise<GoalResultFact>;

/** The steps a start reports on its way to the launch. */
const LAUNCH_STEPS: ReadonlySet<string> = new Set(["registered", "launched"]);

/** How long the outcome of an accepted goal is waited for. Over a slow line to the broker the setup before a start's
 *  launch can take longer than that. So for a goal with a readiness window the first report of each of
 *  {@link LAUNCH_STEPS} starts the wait again. */
class AcceptedWait {
  readonly ms: number;
  private readonly windowed: boolean;
  private from = Date.now();

  constructor(private readonly deadlineMs: number, readinessDeadlineMs: unknown) {
    this.windowed = typeof readinessDeadlineMs === "number" && Number.isSafeInteger(readinessDeadlineMs) && readinessDeadlineMs >= 0;
    this.ms = this.windowed ? Math.max(deadlineMs, readinessDeadlineMs as number + GOAL_FOLLOW_MARGIN_MS) : deadlineMs;
  }

  get until(): number { return this.from + this.ms; }

  /** When the goal's record is read once before the wait ends. */
  get readAt(): number { return this.until - Math.min(this.deadlineMs, this.ms / 2); }

  /** Whether a step reported `at` started the wait again. One that came after its end does not. */
  step(at: number): boolean {
    if (!this.windowed || at <= this.from || at >= this.until) return false;
    this.from = at;
    return true;
  }
}

/** Subscribe before a single submission, then observe its accepted goal through live progress and
 *  mediated canonical reads. Local failures before an attributed reply throw; they never invent a
 *  responder. Once accepted, observation failures retain that responder and never authorize retry.
 *  A terminal other than `succeeded` keeps the acceptance as its data, so the caller still holds the
 *  allocated identity of a goal that settled `uncertain` and may yet converge. */
export async function submitAndFollowGoalWith(
  verifyFact: GoalResultFactVerifier,
  nc: NatsConnection,
  space: string,
  endpoint: string,
  caller: EpCaller,
  deadlineMs: number,
  submit: (signal?: AbortSignal) => Promise<EpAttributedReply>,
  opts?: SubmitAndFollowGoalOptions,
): Promise<EpAttributedReply> {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0)
    throw new EpEnvelopeError("bad-request", "goal following requires a positive integer deadline", undefined, "not-executed");
  const acceptingCaller = { ...caller };
  // Terminals by goal AND publisher: only the instance and epoch that accepted the goal settle it
  // from live progress. A terminal from any other publisher settles nothing; the first terminal
  // seen prompts one read of the goal's own record through the caller's `reconcile`.
  const terminals = new Map<string, { state: string; data?: unknown }>();
  const terminalKey = (goalId: string, instanceId: string, epoch: string | number) => `${goalId}\0${instanceId}\0${epoch}`;
  let terminalPromptedRead = false;
  /** When each publisher first reported each of the {@link LAUNCH_STEPS}, by the same key. */
  const stepped = new Map<string, Map<string, number>>();
  const progressSubject = epGoalProgressGrantRow(space, endpoint, acceptingCaller);
  const work = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let activeNc = nc;
  let activeSub: Subscription | undefined;
  let generation = 0;
  let unbindReconnect: (() => void) | undefined;
  let completed = false;
  let stopped = opts?.signal?.aborted === true;
  let submitted = false;
  let subError: Error | undefined;
  let observationError: Error | undefined;
  let wake: (() => void) | undefined;
  let abortPhase: (() => void) | undefined;
  let needsReconcile = false;
  let reading = false;
  let readRetryAt: number | undefined;
  let unansweredRead: Error | undefined;
  let progressReady = false;
  const aborted = new Promise<void>((resolve) => { abortPhase = resolve; });
  const onAbort = () => {
    stopped = true;
    work.abort();
    abortPhase?.();
    wake?.();
  };
  const phaseError = (code: "unavailable" | "deadline-exceeded") => new EpEnvelopeError(code,
    submitted
      ? "the goal submission was interrupted while in flight; its outcome is unknown. It may have been accepted or executed; do NOT retry without first checking the goal's result or whether the requested change took effect (SPEC 13.6)"
      : "goal observation stopped or exceeded its deadline before submission; the manager request WAS NOT RUN",
    undefined, submitted ? "unknown" : "not-executed");
  let deadline = Date.now() + deadlineMs;
  const bounded = async <T>(operation: () => Promise<T>, until: number): Promise<T> => {
    if (stopped || completed) throw phaseError("unavailable");
    const remaining = until - Date.now();
    if (remaining <= 0) throw phaseError("deadline-exceeded");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation(),
        aborted.then(() => { throw phaseError("unavailable"); }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(phaseError("deadline-exceeded")), Math.min(remaining, 2_147_483_647));
          timers.add(timer);
        }),
      ]);
    } finally {
      if (timer !== undefined) { clearTimeout(timer); timers.delete(timer); }
    }
  };
  const subscribe = (next: NatsConnection) => {
    if (completed || stopped) return;
    const mine = ++generation;
    activeSub?.unsubscribe();
    activeNc = next;
    progressReady = false;
    subError = undefined;
    activeSub = next.subscribe(progressSubject, {
      callback: (err, msg) => {
        if (completed || stopped || mine !== generation) return;
        if (err) { subError ??= err; wake?.(); return; }
        const origin = goalProgressOrigin(space, endpoint, acceptingCaller, msg.subject);
        if (!origin) return;
        let ev: { goalId?: unknown; phase?: unknown; state?: unknown; data?: unknown };
        try { ev = JSON.parse(dec.decode(msg.data)); } catch { return; }
        // The body must name the goal its subject names; a disagreeing event is garbled.
        if (typeof ev?.phase !== "string" || ev.goalId !== origin.goalId) return;
        const key = terminalKey(origin.goalId, origin.instanceId, origin.epoch);
        if (ev.phase === "terminal") {
          terminals.set(key, { state: String(ev.state), data: ev.data });
          if (!terminalPromptedRead) { terminalPromptedRead = true; needsReconcile = true; }
        } else if (LAUNCH_STEPS.has(ev.phase)) {
          const steps = stepped.get(key) ?? new Map<string, number>();
          if (!steps.has(ev.phase)) stepped.set(key, steps.set(ev.phase, Date.now()));
        }
        wake?.();
      },
    });
  };
  const replaceConnection = (next: NatsConnection) => {
    if (completed || stopped) return;
    try { subscribe(next); }
    catch (err) { subError = err instanceof Error ? err : new Error(String(err)); wake?.(); return; }
    const mine = generation;
    // The wait below ends this too, and its end can still move.
    void bounded(() => next.flush(), Infinity).then(() => {
      if (completed || stopped || mine !== generation) return;
      progressReady = true;
      needsReconcile = true;
      wake?.();
    }, (err) => {
      if (completed || stopped || mine !== generation) return;
      subError = err instanceof Error ? err : new Error(String(err));
      wake?.();
    });
  };
  try {
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (stopped) throw phaseError("unavailable");
    if (opts?.prepare) {
      // The deadline first aborts the prepare's signal, so a describe the prepare started after other
      // steps reports that it drew no reply. A prepare that ignores its signal is cut off a turn later.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([opts.prepare(work.signal, deadline), aborted, new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            work.abort(new DOMException("the goal follow's deadline passed", "TimeoutError"));
            setTimeout(resolve, 0);
          }, Math.min(deadline - Date.now(), 2_147_483_647));
        })]);
        work.signal.throwIfAborted();
      } catch (err) {
        throw stopped ? phaseError("unavailable") : work.signal.aborted && !unansweredRequest(err) ? phaseError("deadline-exceeded") : err;
      } finally {
        clearTimeout(timer);
      }
    }
    subscribe(opts?.currentNc?.() ?? nc);
    unbindReconnect = opts?.onReconnect?.(replaceConnection);
    // A borrowed submit can publish on another connection. Confirm broker interest first,
    // including a replacement that arrived while the first connection's flush was pending.
    for (;;) {
      const preparing = activeNc;
      try { await bounded(() => preparing.flush(), deadline); }
      catch (err) { if (!stopped && preparing !== activeNc) continue; throw err; }
      if (stopped) throw phaseError("unavailable");
      const current = opts?.currentNc?.();
      if (current && current !== activeNc) subscribe(current);
      if (preparing === activeNc) { progressReady = true; break; }
    }
    if (stopped) throw phaseError("unavailable");
    submitted = true;
    let attributed: EpAttributedReply;
    let submission: Promise<EpAttributedReply> | undefined;
    try { attributed = await bounded(() => submission = submit(work.signal), deadline); }
    catch (err) {
      // The outer deadline/stop can beat epCall's own timer. Abort its observation and let a
      // cooperative submit settle before the next turn, retaining its published request id.
      // A borrowed submit that ignores cancellation must still remain bounded.
      work.abort();
      let turn: ReturnType<typeof setTimeout> | undefined;
      const cause = submission ? await Promise.race([
        submission.then(() => err, (failure: unknown) => failure),
        new Promise<unknown>(resolve => { turn = setTimeout(() => resolve(err), 0); }),
      ]).finally(() => clearTimeout(turn)) : err;
      if (cause instanceof EpEnvelopeError && cause.outcome === "not-executed") throw cause;
      const failure = stopped ? phaseError("unavailable") : err;
      const message = failure instanceof Error ? failure.message : String(failure);
      throw new EpEnvelopeError(failure instanceof EpEnvelopeError ? failure.code : "unavailable",
        failure instanceof EpEnvelopeError && failure.outcome === "unknown" && message.includes("do NOT retry") ? message
          : `${message}; the submission outcome is unknown. It may have been accepted or executed; do NOT retry without first checking the goal's result or whether the requested change took effect (SPEC 13.6)`, cause instanceof EpEnvelopeError ? cause.details : undefined, "unknown");
    }
    if (attributed.reply.ok !== true) return attributed;
    const acceptance = attributed.reply.data as { goalId?: unknown; fingerprint?: unknown; readinessDeadlineMs?: unknown } | undefined;
    const goalId = acceptance?.goalId;
    if (typeof goalId !== "string") return attributed;
    const acceptedFingerprint = typeof acceptance?.fingerprint === "string" ? acceptance.fingerprint : undefined;
    const acceptedBy = attributed.responder;
    const acceptedKey = terminalKey(goalId, acceptedBy.instanceId, acceptedBy.epoch);
    const wait = new AcceptedWait(deadlineMs, acceptance?.readinessDeadlineMs);
    deadline = wait.until;
    let finalReadRequested = false;
    /** Whether the wait has ended. A step that came in time counts, also when this loop gets to it late. */
    const over = (): boolean => {
      for (const at of stepped.get(acceptedKey)?.values() ?? []) if (wait.step(at)) { deadline = wait.until; finalReadRequested = false; }
      return Date.now() >= deadline;
    };
    const reconcile = async () => {
      if (!opts?.reconcile || completed || stopped || reading || !progressReady) return;
      reading = true;
      needsReconcile = false;
      try {
        const result = await opts.reconcile(goalId, attributed, {
          caller: { ...acceptingCaller }, signal: work.signal, deadlineMs: Math.max(1, deadline - Date.now()),
        });
        if (completed || stopped || over()) return;
        unansweredRead = undefined;
        if (!result || typeof result !== "object" || result.goalId !== goalId)
          throw new EpEnvelopeError("internal", "goal-result reply is malformed or names a different goal; it cannot authorize this outcome (SPEC 13.6)");
        if (result.result !== undefined) {
          const ref: GoalRef = { endpoint, caller: acceptingCaller, goalId };
          const fact = await verifyFact(result.result, "goal-result reply", ref);
          if (acceptedFingerprint !== undefined && fact.fingerprint !== acceptedFingerprint)
            throw new EpEnvelopeError("internal", "goal result fingerprint does not match the accepted goal (SPEC 13.6)");
          if (fact.committer !== undefined && fact.committer.instanceId !== acceptedBy.instanceId)
            throw new EpEnvelopeError("internal", `goal result fact was committed by instance ${fact.committer.instanceId}, not ${acceptedBy.instanceId}, which accepted the goal; it cannot authorize this outcome (SPEC 13.6)`);
          terminals.set(acceptedKey, { state: fact.state, data: fact.data });
        }
      } catch (err) {
        if (!completed && !stopped && !over()) {
          // No responder received this read, or none answered in its time, so nothing was learned.
          // Read again shortly; live progress and the deadline still decide the outcome.
          if (err instanceof EpEnvelopeError && (err.code === "deadline-exceeded" || (err.outcome === "not-executed" && unansweredRequest(err)))) {
            unansweredRead = err;
            readRetryAt = Date.now() + UNANSWERED_READ_RETRY_MS;
          } else observationError = err instanceof Error ? err : new Error(String(err));
        }
      } finally {
        reading = false;
        if (!completed && !stopped) wake?.();
      }
    };
    const current = opts?.currentNc?.();
    if (current && current !== activeNc && !stopped) replaceConnection(current);
    needsReconcile = true; // Also covers a terminal lost before the acceptance arrived.
    while (!terminals.has(acceptedKey) && !stopped && !observationError && !subError && !over()) {
      if (!finalReadRequested && Date.now() >= wait.readAt) {
        finalReadRequested = true;
        needsReconcile = true;
      }
      if (readRetryAt !== undefined && Date.now() >= readRetryAt) {
        readRetryAt = undefined;
        needsReconcile = true;
      }
      if (needsReconcile && !reading) void reconcile();
      if (terminals.has(acceptedKey) || stopped || observationError || subError) break;
      await new Promise<void>((resolve) => {
        const until = Math.min(finalReadRequested ? deadline : wait.readAt, readRetryAt ?? Infinity);
        const timer = setTimeout(() => { timers.delete(timer); wake = undefined; resolve(); }, Math.max(0, Math.min(until - Date.now(), 2_147_483_647)));
        timers.add(timer);
        wake = () => { clearTimeout(timer); timers.delete(timer); wake = undefined; resolve(); };
      });
    }
    const terminal = terminals.get(acceptedKey);
    const observationFailure = (code: "unavailable" | "permission-denied" | "deadline-exceeded", reason: string) => ({
      ...attributed,
      reply: { ...attributed.reply, ok: false as const, error: {
        code, outcome: "unknown" as const,
        message: `the goal "${goalId}" was accepted, but ${reason}. THE GOAL IS UNAFFECTED - it may already have succeeded; this is not evidence the goal failed. Do NOT retry: another submission could duplicate the effect. Check the goal's result (SPEC 13.6)`,
      } },
    });
    if (stopped) return observationFailure("unavailable", "the endpoint was stopped while awaiting its outcome");
    if (observationError) return observationFailure("unavailable", `following its outcome failed: ${observationError.message}`);
    if (!terminal && subError) return isPermissionViolation(subError)
      ? observationFailure("permission-denied", `this caller is NOT PERMITTED to hear its outcome: the broker refused the per-goal progress subscription \"${progressSubject}\" (${subError.message}); grant this caller the per-goal progress read row`)
      : observationFailure("unavailable", `the per-goal progress subscription \"${progressSubject}\" FAILED (${subError.name}: ${subError.message}); this is NOT a grant refusal, so changing ACLs is the wrong remedy`);
    if (!terminal) return observationFailure("deadline-exceeded", `no terminal arrived within ${wait.ms}ms; this is a timeout on the WAIT${unansweredRead ? `, and the last result read was not answered (${unansweredRead.message})` : ""}`);
    if (terminal.state === "succeeded")
      return { ...attributed, reply: { ...attributed.reply, ok: true, data: terminal.data, error: undefined } };
    const d = (terminal.data ?? {}) as { error?: unknown; reason?: unknown; details?: unknown };
    const raw = typeof d.error === "string" ? d.error : typeof d.reason === "string" ? d.reason : `the goal settled ${terminal.state}`;
    const details = Array.isArray(d.details) ? d.details as import("./endpoint-error.js").EpErrorDetail[] : undefined;
    const message = renderLifecycleBlocked(raw, details ? { details } : undefined);
    const fromAccept = lifecycleBlockedFrom(attributed.reply.error);
    const merged = details ?? (fromAccept ? [fromAccept] : undefined);
    return { ...attributed, reply: { ...attributed.reply, ok: false, error: { code: terminal.state, message, ...(merged ? { details: merged } : {}) } } };
  } finally {
    completed = true;
    opts?.signal?.removeEventListener("abort", onAbort);
    unbindReconnect?.();
    activeSub?.unsubscribe();
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    wake = undefined;
    work.abort();
    abortPhase?.();
  }
}
