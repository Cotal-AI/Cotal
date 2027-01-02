/**
 * The effect bridge: a run in the worker, its effects and its durable journal in the host.
 *
 * The module-named handler in `worker.ts` builds the whole effect path inside the thread, which is
 * right when a handler CAN be built from cloneable config. A driver's handler cannot: it is a live
 * object holding sockets, a mesh client and a lease-bound journal appender, and shipping any of
 * that into the isolate that also holds the hostile program would put credentials one Compartment
 * escape away from the code they exist to confine. This module is the other route: the handler and
 * the durable store STAY IN THE HOST, and the thread forwards the seam over a MessagePort.
 *
 * WHY THIS IS SOUND, measured against the contracts rather than assumed: the durable half of the
 * journal is `JournalStore.append(entry): Promise<void>`, awaited by `Journal.persist` before a
 * key joins `order` and before any effect fires — an async contract, which a port hop preserves
 * with the awaits lining up exactly as they line up over a PubAck today. Every `EffectHandler`
 * member except `now()` is async for the same reason. What is genuinely synchronous is `now()`
 * (a journal stamp), the host's `beforeEffect` policy and the stop flag, and they go over shared
 * memory: the stop buffer as it always has, the clock and the policy's answer over a dedicated
 * SharedArrayBuffer this module owns — post the request, `Atomics.wait`, read the answer. The
 * handler's clock is injectable, so the bridge may not
 * shortcut it with the thread's own `Date.now()`: a simulated clock bridged that way would run a
 * program under two disagreeing times.
 *
 * WHAT CROSSES, and why every crossing is already fenced: effect requests, effect results, journal
 * entries, a failure's `code`/`kind`/`message`/`detail`, and a bind's `external` — exactly the
 * values the journal records, which the crossing rule (values.ts) fences at their write sites.
 * Errors cross with their CLASS, because perform.ts grades a failure by class: the host side
 * names the class it caught and carries that class's own fields, and the thread rehydrates the
 * real class from them so a bridged failure journals byte-for-byte as an in-process one.
 *
 * TWO CALLS RUN AGAINST THE ARROW, and both are part of the handler's contract rather than
 * optional extras: `ctx.bind(external)` (the handler declaring the resource it just created —
 * host → thread, because the journal it must reach lives in the thread; its durable append then
 * comes straight back out to the host's store) and `signal.onCancel` (a race loser's cancellation
 * — thread → host, fired at the mirror the host handler was given). The host never blocks its
 * loop, which is what makes the one blocking wait in the thread safe: a `now()` posted while the
 * host is mid-effect is answered by the port handler immediately, from a synchronous clock.
 */

import type { MessagePort } from "node:worker_threads";
import type { EffectContext, EffectHandler } from "../effects.js";
import { Cancelled, EffectError, EffectRefused, RunReleased } from "../effects.js";
import type { EntryState, JournalEntry, JournalStore } from "../journal.js";
import { EffectResultTooLarge, JournalAppendRejected } from "../journal.js";
import type { StepKey } from "../keys.js";
import { messageOf, nameOf } from "../errors.js";
import { EFFECT_KINDS, type EffectKind } from "../primitives.js";
import type { RunOptions } from "../interpret.js";
import { policyReason } from "../perform.js";

/** Room for a policy's reason, as for a stop's: a longer one is cut between characters. */
const REASON_CAPACITY = 512;
/** The answers the thread waits for: an Int32 answer flag at 0, the Float64 clock value at 8, and a
 *  policy's reason from 16 with its byte length at 4, which is -1 for no reason. */
export const CLOCK_BYTES = 16 + REASON_CAPACITY;

/** The async members of {@link EffectHandler}, the only methods the bridge will forward. */
const METHODS = [
  "spawn",
  "participant",
  "turn",
  "ask",
  "checkpoint",
  "sleep",
  "wait",
  "observe",
  "notify",
  "monitor",
  "openConclave",
  "closeConclave",
] as const;
type Method = (typeof METHODS)[number];

/**
 * An error, flattened for the port as the class the thread rebuilds.
 *
 * `flatten` picks the variant by `instanceof`, and each variant requires its class's own
 * constructor fields, so the thread rebuilds the class with nothing to default.
 */
type WireError = { readonly name: string; readonly message: string } & (
  | { readonly class: "effect"; readonly code: string; readonly kind: string; readonly detail?: Readonly<Record<string, unknown>> }
  // A capability refusal: the thread must rebuild the class, not a plain Error.
  | { readonly class: "refused"; readonly code: string }
  // A branch cancellation: graded on class by perform.ts, which settles the entry `cancelled`.
  // Flattened to a plain Error it would settle `failed` for a branch that lost a race, which is the
  // journal recording a failure the program never had.
  | { readonly class: "cancelled"; readonly reason: string }
  // A host release raised from the effect host (dispatch gate or post-release pause guard):
  // graded on class by perform.ts, which settles unattempted entries `refused` and leaves armed
  // pending entries untouched instead of settling `failed` with L5012.
  | { readonly class: "released"; readonly reason: string; readonly pending: boolean; readonly handover: boolean }
  // The durability failures: graded on class by perform.ts, which lets them leave uncatchable with
  // nothing settled. Flattened to a plain Error, a host handler rethrowing its refused `ctx.bind`
  // would settle the step `failed`, recording an outcome for an append the store refused.
  | { readonly class: "too-large"; readonly stepKey: string; readonly bytes: number; readonly bound: number }
  // `indeterminate` is read off the store's throw by `JournalAppendRejected`, so it crosses on the cause.
  // `append` is the number of the append the store refused.
  | { readonly class: "rejected"; readonly stepKey: string; readonly state: EntryState; readonly reason: string; readonly indeterminate?: true; readonly append?: number }
  // Graded on shape, not class: the identifying fields cross, and `indeterminate` must survive for
  // the journal's L5010 text to say the honest thing about an append nobody saw land.
  | { readonly class: "error"; readonly code?: string; readonly indeterminate?: true }
);

/** The plain-data half of an {@link EffectContext}; `signal` and `bind` are rebuilt per side. */
interface WireCtx {
  readonly key: StepKey;
  readonly requestId: string;
  readonly attempt: number;
  readonly resume?: Readonly<Record<string, unknown>>;
}

type ToHost =
  | { readonly kind: "before-effect"; readonly effectKind: EffectKind }
  | { readonly kind: "effect"; readonly seq: number; readonly method: Method; readonly req: unknown; readonly ctx: WireCtx }
  | { readonly kind: "append"; readonly seq: number; readonly entry: JournalEntry }
  | { readonly kind: "cancel"; readonly seq: number; readonly reason: string }
  | { readonly kind: "bind-answer"; readonly bseq: number; readonly error?: WireError }
  | { readonly kind: "now" }
  /** The thread has reacted to the first `seen` messages and is parked on effects alone. */
  | { readonly kind: "idle"; readonly seen: number };

type ToThread =
  | { readonly kind: "answer"; readonly seq: number; readonly ok: true; readonly value: unknown }
  | { readonly kind: "answer"; readonly seq: number; readonly ok: false; readonly error: WireError }
  | { readonly kind: "bind"; readonly bseq: number; readonly seq: number; readonly external: Readonly<Record<string, unknown>> };

/**
 * The number of the append each store refusal answered, on either side of the port. One step can lose several
 * appends in the same state, so only the number tells a host which of the refusals it saw ended the run.
 */
const refusedAppends = new WeakMap<Error, number>();
export const refusedAppendOf = (e: JournalAppendRejected): number | undefined => refusedAppends.get(e.reason);

function flatten(e: unknown): WireError {
  if (e instanceof EffectError) {
    return {
      class: "effect",
      name: e.name,
      message: e.message,
      code: e.code,
      kind: e.kind,
      ...(e.detail !== undefined ? { detail: e.detail } : {}),
    };
  }
  // A refusal is graded on CLASS by perform.ts (it settles the entry `refused` and holds the
  // run). The subclass name is carried for the message; the rebuilt class is the base, which is
  // all the grading reads.
  if (e instanceof EffectRefused) return { class: "refused", name: e.name, message: e.message, code: e.code };
  // A cancellation is graded on class the same way (perform.ts settles it `cancelled`), and a
  // handler that observes its signal throws one from the host side of this port (#532).
  if (e instanceof Cancelled) return { class: "cancelled", name: e.name, message: e.message, reason: e.reason };
  if (e instanceof RunReleased) return { class: "released", name: e.name, message: e.message, reason: e.reason, pending: e.pending, handover: e.handover };
  // Ahead of `JournalAppendRejected`, which it extends.
  if (e instanceof EffectResultTooLarge) {
    return { class: "too-large", name: e.name, message: e.message, stepKey: e.stepKey, bytes: e.bytes, bound: e.bound };
  }
  if (e instanceof JournalAppendRejected) {
    const append = refusedAppendOf(e);
    return {
      class: "rejected",
      name: e.name,
      message: e.message,
      stepKey: e.stepKey,
      state: e.state,
      reason: e.reason.message,
      ...(e.indeterminate ? { indeterminate: true } : {}),
      ...(append !== undefined ? { append } : {}),
    };
  }
  const err = e as { code?: unknown; indeterminate?: unknown };
  return {
    class: "error",
    name: nameOf(e),
    message: messageOf(e),
    ...(typeof err?.code === "string" ? { code: err.code } : {}),
    ...(err?.indeterminate === true ? { indeterminate: true } : {}),
  };
}

/** The thread's side of a flattened error, as the class the grading site expects. */
function rehydrate(w: WireError): Error {
  switch (w.class) {
    case "effect":
      return new EffectError(w.code, w.kind, w.message, w.detail);
    case "refused":
      return new EffectRefused(w.code, w.message);
    case "cancelled":
      return new Cancelled(w.reason);
    case "released":
      return new RunReleased(w.reason, w.pending, w.handover);
    case "too-large":
      return new EffectResultTooLarge(w.stepKey, w.bytes, w.bound);
    case "rejected": {
      const cause = new Error(w.reason);
      if (w.indeterminate === true) (cause as Error & { indeterminate?: boolean }).indeterminate = true;
      if (w.append !== undefined) refusedAppends.set(cause, w.append);
      return new JournalAppendRejected(w.stepKey, w.state, cause);
    }
    case "error": {
      const e = new Error(w.message);
      e.name = w.name;
      if (w.code !== undefined) (e as Error & { code?: string }).code = w.code;
      if (w.indeterminate === true) (e as Error & { indeterminate?: boolean }).indeterminate = true;
      return e;
    }
    default: {
      const fallback = w as { message?: unknown };
      return new Error(typeof fallback?.message === "string" ? fallback.message : "unknown worker error");
    }
  }
}

/**
 * THE THREAD'S HALF: an {@link EffectHandler} and a {@link JournalStore} over the port.
 *
 * Owned by the worker entry. The live `EffectContext` of every in-flight effect is kept by `seq`
 * so a host-initiated `bind` reaches the real context (and through it, the real journal), and so
 * a cancellation fires at the host the moment the thread's signal fires.
 */
export function bridgedSeam(port: MessagePort, clock: SharedArrayBuffer): {
  handler: EffectHandler;
  store: JournalStore;
  beforeEffect: NonNullable<RunOptions["beforeEffect"]>;
} {
  const flag = new Int32Array(clock, 0, 1);
  const value = new Float64Array(clock, 8, 1);
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const live = new Map<number, EffectContext>();
  // QUIESCENCE, for a handler that paces its own deliveries (#2240). Once this thread's microtasks
  // drain with no append in flight, everything it will do in reply to the messages it has seen
  // has reached the host, so it says so. The host's simulator waits for that before delivering
  // its next wake, which is the invariant an in-process run gets from one shared microtask queue.
  let seen = 0;
  let appending = 0;
  let check = false;
  const reportIdle = (): void => {
    if (check) return;
    check = true;
    setImmediate(() => {
      check = false;
      if (appending === 0) port.postMessage({ kind: "idle", seen } satisfies ToHost);
    });
  };
  reportIdle();

  port.on("message", (m: ToThread) => {
    seen++;
    reportIdle();
    if (m.kind === "answer") {
      const p = pending.get(m.seq);
      // An answer nobody is waiting for is a protocol disagreement, not a value to drop quietly.
      if (p === undefined) throw new Error(`cotal-lang effect bridge: the host answered seq ${m.seq}, which this thread never asked`);
      pending.delete(m.seq);
      live.delete(m.seq);
      if (m.ok) p.resolve(m.value);
      else p.reject(rehydrate(m.error));
      return;
    }
    if (m.kind === "bind") {
      const ctx = live.get(m.seq);
      if (ctx === undefined) {
        // The effect settled between the handler's bind and this message arriving. The handler's
        // own await of `bind` is what carries the refusal; answering is all this side can do.
        port.postMessage({ kind: "bind-answer", bseq: m.bseq, error: { class: "error", name: "Error", message: `effect ${m.seq} is no longer in flight; its bind cannot reach the journal` } } satisfies ToHost);
        return;
      }
      void ctx.bind(m.external).then(
        () => port.postMessage({ kind: "bind-answer", bseq: m.bseq } satisfies ToHost),
        (e: unknown) => port.postMessage({ kind: "bind-answer", bseq: m.bseq, error: flatten(e) } satisfies ToHost),
      );
      return;
    }
    throw new Error(`cotal-lang effect bridge: the host sent a message kind this thread does not know (${String((m as { kind?: unknown }).kind)})`);
  });

  const call = (method: Method, req: unknown, ctx: EffectContext): Promise<unknown> => {
    const s = seq++;
    live.set(s, ctx);
    ctx.signal.onCancel((reason) => port.postMessage({ kind: "cancel", seq: s, reason } satisfies ToHost));
    const answer = new Promise<unknown>((resolve, reject) => pending.set(s, { resolve, reject }));
    port.postMessage({
      kind: "effect",
      seq: s,
      method,
      req,
      ctx: {
        key: ctx.key,
        requestId: ctx.requestId,
        attempt: ctx.attempt,
        ...(ctx.resume !== undefined ? { resume: ctx.resume } : {}),
      },
    } satisfies ToHost);
    return answer;
  };

  const handler = {
    // The flag is cleared BEFORE the request is posted, so a host that answers before this thread
    // reaches the wait leaves the flag already flipped and the wait returns "not-equal" at once.
    now(): number {
      Atomics.store(flag, 0, 0);
      port.postMessage({ kind: "now" } satisfies ToHost);
      Atomics.wait(flag, 0, 0);
      return value[0] as number;
    },
  } as EffectHandler;
  for (const m of METHODS) {
    (handler as Record<Method, (req: unknown, ctx: EffectContext) => Promise<unknown>>)[m] = (req, ctx) => call(m, req, ctx);
  }

  const store: JournalStore = {
    append(entry: JournalEntry): Promise<void> {
      const s = seq++;
      appending++;
      const answer = new Promise<void>((resolve, reject) =>
        pending.set(s, {
          resolve: () => {
            appending--;
            resolve();
          },
          reject: (e) => {
            appending--;
            refusedAppends.set(e, s);
            reject(e);
          },
        }),
      );
      port.postMessage({ kind: "append", seq: s, entry } satisfies ToHost);
      return answer;
    },
  };

  return {
    handler,
    store,
    // Asked as the clock is above.
    beforeEffect: (effectKind) => {
      Atomics.store(flag, 0, 0);
      port.postMessage({ kind: "before-effect", effectKind } satisfies ToHost);
      Atomics.wait(flag, 0, 0);
      const length = new Int32Array(clock, 4, 1)[0] as number;
      return length < 0 ? undefined : new TextDecoder("utf-8", { ignoreBOM: true }).decode(new Uint8Array(clock, 16).slice(0, length));
    },
  };
}

/** An append the live store refused, as this host saw it. */
export interface RefusedAppend {
  readonly entry: JournalEntry;
  readonly reason: Error;
}

export interface BridgeHost {
  /** The buffer the thread's `now()` and its policy question block on; hand it to the worker beside the port. */
  readonly clock: SharedArrayBuffer;
  /** The refused append with this number. */
  refused(append: number): RefusedAppend | undefined;
  /** Stop servicing. Called once the run has answered; a message after that has no run behind it. */
  close(): void;
}

/**
 * THE HOST'S HALF: service the thread's seam from a live handler and a live store.
 *
 * The context handed to the handler is rebuilt around the wire's plain data: `bind` forwards to
 * the thread (where the journal lives) and its durable append comes back through `store.append`
 * on this side; `signal` is a mirror the thread's cancellations flip. The host never blocks —
 * every branch here either answers from a synchronous clock or awaits work it already owns.
 *
 * A thread that disagrees with this host about the protocol is reported to `disagree`, never
 * thrown: the listener runs on the host's own stack, where a throw is uncaught and ends the whole
 * process with every run on it (#3216). The caller fails the one run whose thread spoke it.
 */
export function serviceBridge(
  port: MessagePort,
  seam: { readonly handler: EffectHandler; readonly store: JournalStore; readonly beforeEffect?: RunOptions["beforeEffect"] },
  disagree: (e: Error) => void,
): BridgeHost {
  const clock = new SharedArrayBuffer(CLOCK_BYTES);
  const flag = new Int32Array(clock, 0, 1);
  const value = new Float64Array(clock, 8, 1);
  let bseq = 0;
  const binds = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
  const cancels = new Map<number, { fire: (reason: string) => void }>();
  const refused = new Map<number, RefusedAppend>();
  // Every message posted to the thread is counted, so an `idle` names which of them it covers.
  let sent = 0;
  let idleAt = -1;
  const waiters: (() => void)[] = [];
  const wake = (): void => { for (const w of waiters.splice(0)) w(); };
  const toThread = (m: ToThread): void => {
    sent++;
    port.postMessage(m);
  };
  // A closed seam has no thread left to report, so it settles at once and hands the hook back:
  // the handler may outlive this run and be used again (#2240).
  let closed = false;
  const release = seam.handler.useQuiescence?.(() =>
    closed || idleAt === sent ? Promise.resolve() : new Promise<void>((resolve) => waiters.push(resolve)),
  );

  port.on("message", (m: ToHost) => {
    if (m.kind === "idle") {
      idleAt = m.seen;
      if (idleAt === sent) wake();
      return;
    }
    if (m.kind === "now") {
      value[0] = seam.handler.now();
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      return;
    }
    if (m.kind === "before-effect") {
      if (seam.beforeEffect === undefined || !EFFECT_KINDS.includes(m.effectKind)) {
        disagree(new Error("cotal-lang effect bridge: the thread asked the before-effect policy about an unknown kind, or this host has no policy; the thread and the host disagree about the boundary"));
        return;
      }
      const reason = policyReason(seam.beforeEffect, m.effectKind);
      new Int32Array(clock, 4, 1)[0] = reason === undefined ? -1 : new TextEncoder().encodeInto(reason, new Uint8Array(clock, 16)).written;
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      return;
    }
    if (m.kind === "append") {
      void seam.store.append(m.entry).then(
        () => toThread({ kind: "answer", seq: m.seq, ok: true, value: undefined } satisfies ToThread),
        (e: unknown) => {
          refused.set(m.seq, { entry: m.entry, reason: e as Error });
          toThread({ kind: "answer", seq: m.seq, ok: false, error: flatten(e) } satisfies ToThread);
        },
      );
      return;
    }
    if (m.kind === "effect") {
      const seqHere = m.seq;
      let cancelled = false;
      let reason: string | undefined;
      const listeners: ((reason: string) => void)[] = [];
      cancels.set(seqHere, {
        fire: (r) => {
          cancelled = true;
          reason = r;
          for (const fn of listeners) fn(r);
        },
      });
      const ctx: EffectContext = {
        key: m.ctx.key,
        requestId: m.ctx.requestId,
        attempt: m.ctx.attempt,
        ...(m.ctx.resume !== undefined ? { resume: m.ctx.resume } : {}),
        signal: {
          get cancelled() {
            return cancelled;
          },
          get reason() {
            return reason;
          },
          onCancel(fn: (reason: string) => void) {
            listeners.push(fn);
          },
        },
        bind: (external) => {
          const b = bseq++;
          const answer = new Promise<void>((resolve, reject) => binds.set(b, { resolve, reject }));
          toThread({ kind: "bind", bseq: b, seq: seqHere, external } satisfies ToThread);
          return answer;
        },
      };
      const method = seam.handler[m.method];
      // The method set is this module's own constant, so an unknown name is the two sides
      // disagreeing about the protocol — refused as an answer, never dispatched dynamically.
      if (!METHODS.includes(m.method) || typeof method !== "function") {
        toThread({ kind: "answer", seq: seqHere, ok: false, error: { class: "error", name: "Error", message: `the effect bridge does not forward "${String(m.method)}"` } } satisfies ToThread);
        cancels.delete(seqHere);
        return;
      }
      void (method as (req: unknown, ctx: EffectContext) => Promise<unknown>).call(seam.handler, m.req, ctx).then(
        (v: unknown) => {
          cancels.delete(seqHere);
          toThread({ kind: "answer", seq: seqHere, ok: true, value: v } satisfies ToThread);
        },
        (e: unknown) => {
          cancels.delete(seqHere);
          toThread({ kind: "answer", seq: seqHere, ok: false, error: flatten(e) } satisfies ToThread);
        },
      );
      return;
    }
    if (m.kind === "cancel") {
      // A cancel finds its mirror only while the effect is in flight: the answer deletes the
      // mirror, so the walker's post-settle blanket cancellations (aimed at arms that already
      // returned) do not cross. Deliberate, and pinned by the engine suite's parked-loser cells:
      // the host handler hears a cancel exactly when its effect is still open, which is the only
      // time it can act on one.
      cancels.get(m.seq)?.fire(m.reason);
      return;
    }
    if (m.kind === "bind-answer") {
      const b = binds.get(m.bseq);
      if (b === undefined) {
        disagree(new Error(`cotal-lang effect bridge: the thread answered bind ${m.bseq}, which this host never asked; the thread and the host disagree about the boundary`));
        return;
      }
      binds.delete(m.bseq);
      if (m.error === undefined) b.resolve();
      else b.reject(rehydrate(m.error));
      return;
    }
    disagree(new Error(`cotal-lang effect bridge: the thread sent a message kind this host does not know (${String((m as { kind?: unknown }).kind)}); the thread and the host disagree about the boundary`));
  });

  return {
    clock,
    refused: (append) => refused.get(append),
    close: () => {
      closed = true;
      release?.();
      wake();
      port.close();
    },
  };
}
