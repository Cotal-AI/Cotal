import type { RunHostPlanes, RunAdmissionView } from "@cotal-ai/core";
import { Cancelled, RunReleased, digest, type EffectContext, type EffectHandler, type JournalEntry } from "@cotal-ai/lang";
import { throughOutages } from "./broker-away.js";
import { loopLag, servedDespiteStarvation } from "./host-starvation.js";
import { EpfSettleWatcher, MeshHandler, type MeshHandlerBinding } from "./mesh-handler.js";
import type { SeatEnd } from "./mesh-handler-support.js";
import { createRunPauseHost, type RunPauseHost } from "./run-pause-host.js";
import { createRunWaitHost } from "./run-wait-host.js";
import { RunScopeAuthority, isHold } from "./run-scope-authority.js";

export interface RunEffectHost extends EffectHandler {
  adopted(entries: readonly JournalEntry[]): Promise<string[]>;
  discharge(entries: readonly JournalEntry[], by: SeatEnd): Promise<void>;
  release(entries: readonly JournalEntry[], after?: "completed" | "failed"): Promise<string[]>;
  restoreMigratedSeats(entries: readonly JournalEntry[]): Promise<void>;
  effectInFlight(): boolean;
  gateEffects(gated: boolean, attemptId?: string): void;
  handoverArmedAttempt(): string | undefined;
  releaseForHandover(reason: string, attemptId: string): boolean;
  onEffectsIdle(fn: () => void): () => void;
}

function createEffectGate(pause?: { readonly reason: string | undefined }) {
  let activeEffects = 0;
  let effectsGated = false;
  let armedAttempt: string | undefined;
  let handoverReason: string | undefined;
  const gateWaiters = new Set<() => void>();
  const idleListeners = new Set<() => void>();
  const parkableTokens = new Set<string>();
  const parkedTokens = new Set<string>();

  const decActive = (): void => {
    if (activeEffects > 0) activeEffects--;
    if (activeEffects === 0) {
      for (const fn of [...idleListeners]) {
        try { fn(); } catch { /* listener errors never affect dispatch */ }
      }
    }
  };

  const awaitGate = (signal?: EffectContext["signal"], pending = false): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.cancelled) { reject(new Cancelled(signal.reason ?? "cancelled")); return; }
      let done = false;
      const onUnblock = () => {
        if (done) return;
        done = true;
        gateWaiters.delete(onUnblock);
        if (handoverReason !== undefined) reject(new RunReleased(handoverReason, pending, true));
        else if (pause?.reason !== undefined) reject(new RunReleased(pause.reason, pending));
        else if (signal?.cancelled) reject(new Cancelled(signal.reason ?? "cancelled"));
        else resolve();
      };
      signal?.onCancel((reason) => {
        if (done) return;
        done = true;
        gateWaiters.delete(onUnblock);
        reject(new Cancelled(reason));
      });
      gateWaiters.add(onUnblock);
    });

  const waitUnlessReleased = async (signal?: EffectContext["signal"]): Promise<void> => {
    if (handoverReason !== undefined) throw new RunReleased(handoverReason, false, true);
    if (pause?.reason !== undefined) throw new RunReleased(pause.reason);
    while (effectsGated) {
      await awaitGate(signal, false);
      if (handoverReason !== undefined) throw new RunReleased(handoverReason, false, true);
      if (pause?.reason !== undefined) throw new RunReleased(pause.reason);
    }
  };

  const trackPauseWrite = async <T>(token: string, run: () => Promise<T>): Promise<T> => {
    const wasParked = parkedTokens.delete(token);
    if (wasParked) activeEffects++;
    try { return await run(); }
    finally {
      if (wasParked) {
        if (parkableTokens.has(token)) parkedTokens.add(token);
        decActive();
      }
    }
  };

  const guardConsumeWrite = async <T>(token: string, run: () => Promise<T>): Promise<T> => {
    if (handoverReason !== undefined) throw new RunReleased(handoverReason, true, true);
    if (parkedTokens.has(token)) {
      while (effectsGated) {
        await awaitGate(undefined, true);
        if (handoverReason !== undefined) throw new RunReleased(handoverReason, true, true);
      }
    }
    return trackPauseWrite(token, run);
  };

  return {
    enter: () => { activeEffects++; },
    leave: (token: string, parkable: boolean) => {
      if (parkable) parkableTokens.delete(token);
      if (!parkedTokens.delete(token)) decActive();
    },
    markParkable: (token: string) => { parkableTokens.add(token); },
    markParked: (token: string) => {
      if (parkableTokens.has(token) && !parkedTokens.has(token)) {
        parkedTokens.add(token);
        decActive();
      }
    },
    waitUnlessReleased,
    trackPauseWrite,
    guardConsumeWrite,
    effectInFlight: () => activeEffects > 0,
    handoverArmedAttempt: () => armedAttempt,
    gateEffects: (gated: boolean, attemptId?: string) => {
      if (gated) {
        if (armedAttempt !== undefined && attemptId !== undefined && armedAttempt !== attemptId) return;
        effectsGated = true;
        if (attemptId !== undefined) armedAttempt = attemptId;
        return;
      }
      effectsGated = false;
      armedAttempt = undefined;
      for (const wake of [...gateWaiters]) wake();
    },
    releaseForHandover: (reason: string, attemptId: string): boolean => {
      if (!attemptId || armedAttempt !== attemptId) return false;
      handoverReason ??= reason;
      effectsGated = false;
      armedAttempt = undefined;
      for (const wake of [...gateWaiters]) wake();
      return true;
    },
    onEffectsIdle: (fn: () => void) => {
      idleListeners.add(fn);
      return () => { idleListeners.delete(fn); };
    },
  };
}

/** Constructed by the trusted hosting process. The driver receives only the frozen effect
 *  methods below. The broker-backed handler and its connections remain inside the closure. */
export function createRunEffectHost(
  broker: RunHostPlanes,
  binding: MeshHandlerBinding,
  authority: RunScopeAuthority,
  admission: () => Promise<RunAdmissionView>,
  cancellationObserved?: () => string | undefined,
  pause?: { readonly reason: string | undefined },
  resuming = false,
): RunEffectHost {
  const pinned = structuredClone(binding);
  const rawPauses = createRunPauseHost(broker, pinned, authority);
  const waits = createRunWaitHost(broker, authority, admission, cancellationObserved);
  const gate = createEffectGate(pause);

  const pauses: RunPauseHost = Object.freeze<RunPauseHost>({
    async arm(token: string, deadline: number): Promise<void> {
      await rawPauses.arm(token, deadline);
      gate.markParked(token);
    },
    heartbeat: (token: string, deadline: number) => gate.trackPauseWrite(token, () => rawPauses.heartbeat(token, deadline)),
    readSettle: (token: string) => rawPauses.readSettle(token),
    readDeadline: (token: string) => rawPauses.readDeadline(token),
    pollSettle: (token: string) => rawPauses.pollSettle(token),
    readAnswer: (token: string) => gate.guardConsumeWrite(token, () => rawPauses.readAnswer(token)),
    takeFire: (token: string) => gate.guardConsumeWrite(token, () => rawPauses.takeFire(token)),
    claim: (token: string) => gate.guardConsumeWrite(token, () => rawPauses.claim(token)),
    rearm: () => rawPauses.rearm(),
  });

  const handler = new MeshHandler(broker.nc, broker.kv, broker.js, broker.jsm, pinned, new EpfSettleWatcher((ref) => pauses.pollSettle(ref.token)), Date.now, { pauses, waits, authority, admission, ...(cancellationObserved !== undefined ? { cancellationObserved } : {}) });
  const restore = <T>(operation: () => Promise<T>): Promise<T> => resuming ? authority.duringRestoration(operation) : operation();

  async function enter<R, T>(kind: string, req: R, ctx: EffectContext, call: (request: R, context: EffectContext) => Promise<T>): Promise<T> {
    const request = structuredClone(req);
    const key = structuredClone(ctx.key);
    const captured = { ...ctx, key };
    // A read and a comparison, nothing written, so reading again is safe. A reply that is merely
    // late is read again rather than recorded as the effect's failure, and the effect has not been
    // handed to a handler yet.
    const entry = await servedDespiteStarvation(
      () => authority.effect(kind, captured), loopLag(), `reading the run's journal before ${kind}`);
    const held = isHold(kind, entry, captured);
    // Before the hold's first bind, end the pause the held step's first dispatch armed, so the hold
    // is the step's only open pause. A crash before the bind leaves `hold` unset and claims again.
    if (held && entry.hold === undefined) await handler.endPause(entry);
    const context: EffectContext = {
      ...captured,
      resume: held ? entry.hold : entry.external,
      async bind(external) {
        const snapshot = structuredClone(external);
        await ctx.bind(snapshot);
        // The binding is already appended, and this is a read that writes nothing: a late reply is
        // read again, and the append above is never repeated.
        const recorded = await servedDespiteStarvation(
          () => authority.effect(kind, captured), loopLag(), `reading the run's journal back after binding ${kind}`);
        if (digest((held ? recorded.hold : recorded.external) ?? null) !== digest(snapshot))
          throw new Error(`run ${pinned.runId} did not persist the binding for ${captured.requestId}`);
      },
    };
    return await call(request, context);
  }

  async function dispatch<R, T>(kind: string, req: R, ctx: EffectContext, call: (request: R, context: EffectContext) => Promise<T>): Promise<T> {
    await gate.waitUnlessReleased(ctx.signal);
    gate.enter();
    const parkable = kind === "checkpoint" || kind === "sleep";
    if (parkable) gate.markParkable(ctx.requestId);
    try {
      // A broker that goes away under a step has said nothing about it. The step is entered again as a resumed
      // run enters it: under the same request id, with what the journal holds of it. It stays one dispatch
      // (spec/cotal-lang.md section 7.8).
      return await throughOutages(broker.nc, () => enter(kind, req, ctx, call));
    } finally {
      gate.leave(ctx.requestId, parkable);
    }
  }

  return Object.freeze({
    now: () => handler.now(),
    participant: (req, ctx) => dispatch("participant", req, ctx, (request, current) => handler.participant(request, current)),
    spawn: (req, ctx) => dispatch("spawn", req, ctx, (request, current) => handler.spawn(request, current)),
    turn: (req, ctx) => dispatch("turn", req, ctx, (request, current) => handler.turn(request, current)),
    ask: (req, ctx) => dispatch("ask", req, ctx, (request, current) => handler.ask(request, current)),
    checkpoint: (req, ctx) => dispatch("checkpoint", req, ctx, (request, current) => handler.checkpoint(request, current)),
    sleep: (req, ctx) => dispatch("sleep", req, ctx, (request, current) => handler.sleep(request, current)),
    wait: (req, ctx) => dispatch("wait", req, ctx, (request, current) => handler.wait(request, current)),
    // Through the same authority dispatch as every other effect: a cadence pause is world state
    // this driver arms under a lease, so it must re-read the entry it belongs to and re-assert the
    // lease at each observation, exactly as a `sleep` does. A `waitUntil` parks many times under
    // one step, so this is the one effect where that re-assertion happens repeatedly, which is a
    // stronger reason to route it here rather than a reason to shortcut it.
    observe: (req, ctx) => dispatch("waitUntil", req, ctx, (request, current) => handler.observe(request, current)),
    notify: (req, ctx) => dispatch("notify", req, ctx, (request, current) => handler.notify(request, current)),
    monitor: (req, ctx) => dispatch("monitor", req, ctx, (request, current) => handler.monitor(request, current)),
    openConclave: (req, ctx) => dispatch("conclave", req, ctx, (request, current) => handler.openConclave(request, current)),
    closeConclave: (req, ctx) => dispatch("conclave", req, ctx, (request, current) => handler.closeConclave(request, current)),
    adopted: (entries) => restore(() => handler.adopted(entries)),
    discharge: (entries, by) => handler.discharge(entries, by),
    release: (entries, after) => handler.release(entries, after),
    restoreMigratedSeats: (entries) => restore(() => handler.restoreMigratedSeats(entries)),
    effectInFlight: gate.effectInFlight,
    gateEffects: gate.gateEffects,
    handoverArmedAttempt: gate.handoverArmedAttempt,
    releaseForHandover: gate.releaseForHandover,
    onEffectsIdle: gate.onEffectsIdle,
  } satisfies RunEffectHost);
}
