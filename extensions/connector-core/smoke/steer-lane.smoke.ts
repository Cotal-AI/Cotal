/**
 * The steer lane against a fake dispatcher, with fake timers. Each cell maps to a rule of the lane:
 * admission order, one steer in flight, a key keeps its first decision, repeats by state, a second
 * delivery of the same request, the nominal hand-over bound, late native answers, key expiry and the
 * cap, attachment, and the message bound. The last block runs the randomized lane model: random
 * requests, repeats, duplicate deliveries, attach and detach, native outcomes and stalls, checking
 * that every delivery of one request gets one reply, that a request hands over at most once, and that
 * outcomes say what happened. No broker and no harness.
 *
 * Run: tsx extensions/connector-core/smoke/steer-lane.smoke.ts
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  STEER_HANDOVER_MS, STEER_KEYS_MAX, STEER_KEY_CONFLICT_DETAIL, STEER_KEY_TAIL_MS, STEER_MESSAGE_MAX_BYTES, STEER_MIN_BUDGET_MS, STEER_STATE_DETAIL,
  SteerLane, SteerRefused, steerMessage, type DisplayedRun, type SteerAnswer, type SteerDispatcher,
} from "../src/steer-lane.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const now = () => Date.now();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };

const A: DisplayedRun = { threadId: "t", runId: "run-a" };
const B: DisplayedRun = { threadId: "t", runId: "run-b" };
let keySeq = 0;
const KEY = () => `key-${String(++keySeq).padStart(12, "0")}`;
let envSeq = 0;
const ENV = () => `env${++envSeq}`;
const budget = (deadlineMs = 25_000) => ({ deadlineMs, receivedAt: now() });

interface Fake extends SteerDispatcher<string> {
  open: DisplayedRun | undefined;
  calls: string[];
  targets: number;
  answer: (text: string) => Promise<void>;
  cause?: string;
}
function fake(answer: (text: string) => Promise<void> = async () => {}): Fake {
  const f: Fake = {
    open: A, calls: [], targets: 0, answer,
    steerTarget(run) {
      f.targets++;
      if (!f.open || f.open.runId !== run.runId) throw new SteerRefused("that run is not the open one");
      return `native-${run.runId}`;
    },
    steer(handle, words) { f.calls.push(`${handle}:${words.text}`); return f.answer(words.text); },
    unsupported() { return f.cause; },
  };
  return f;
}
let idSeq = 0;
const lane = (d?: Fake, attach = true) => {
  const l = new SteerLane<string>({ dispatcher: d, now, mintId: () => `id${String(++idSeq).padStart(24, "a")}`.slice(0, 26).replace(/[0-9]/g, "a") });
  const detach = attach ? l.attach() : () => {};
  return { l, detach };
};
const code = (a: SteerAnswer) => (a.ok ? "ok" : `${a.code}/${a.outcome}`);
const never = () => new Promise<void>(() => {});
const gate = () => { let open!: () => void; let shut!: (e: unknown) => void; const p = new Promise<void>((r, j) => { open = r; shut = j; }); return { p, open, shut }; };
const req = (key: string, text = "hello", run = A, envelopeId = ENV()) => ({ key, text, run, envelopeId });

// ── first call: success, typed refusal, failure, silence ──
{
  const f = fake();
  const { l } = lane(f);
  const a = await l.steer(req(KEY()), budget());
  check("a delivered steer answers { id, delivered: \"running-turn\" }", a.ok && a.delivered === "running-turn" && /^[a-z2-7]{26}$/.test(a.id), a);
  check("the harness got the words on the run's native turn", f.calls.join() === "native-run-a:hello", f.calls);
}
{
  const f = fake(async () => { throw new SteerRefused("turn guard"); });
  const { l } = lane(f);
  const a = await l.steer(req(KEY()), budget());
  check("a typed native refusal: failed-precondition/not-executed with one steer-state refused", !a.ok && code(a) === "failed-precondition/not-executed" && a.detail?.kind === STEER_STATE_DETAIL && (a.detail as { state: string; code?: string }).state === "refused" && (a.detail as { code?: string }).code === "failed-precondition", a);
}
{
  const f = fake(async () => { throw new Error("socket closed"); });
  const { l } = lane(f);
  const a = await l.steer(req(KEY()), budget());
  check("any other harness error: internal/unknown with one steer-state unknown", !a.ok && code(a) === "internal/unknown" && (a.detail as { state: string }).state === "unknown", a);
}
{
  const f = fake(never);
  const { l } = lane(f);
  const p = l.steer(req(KEY()), budget());
  await tick(STEER_HANDOVER_MS - 1);
  let settled = false; void p.then(() => (settled = true)); await flush();
  check("silence: nothing settles before the hand-over bound", !settled);
  await tick(1);
  const a = await p;
  check("silence: internal/unknown at the bound", !a.ok && code(a) === "internal/unknown", a);
}
{
  const f = fake(() => { throw new Error("sync throw"); });
  const { l } = lane(f);
  const a = await l.steer(req(KEY()), budget());
  check("a synchronous throw from steer(): internal/unknown (not proof that nothing was sent)", !a.ok && code(a) === "internal/unknown", a);
}

// ── admission order ──
{
  const f = fake();
  const { l } = lane(f);
  check("1 self: permission-denied", code(await l.steer({ ...req(KEY()), self: true }, budget())) === "permission-denied/not-executed");
  check("2 lone surrogate: bad-request", code(await l.steer(req(KEY(), "a\uD800b"), budget())) === "bad-request/not-executed");
  const noD = lane(undefined).l;
  check("4 not served (no dispatcher): unimplemented", code(await noD.steer(req(KEY()), budget())) === "unimplemented/not-executed");
  f.cause = "the harness restarted";
  const u = await l.steer(req(KEY()), budget());
  check("4 not served (a cause named): unimplemented, with the cause", !u.ok && code(u) === "unimplemented/not-executed" && u.message.includes("restarted"), u);
  check("served() is false while a cause is named", l.served() === false);
  f.cause = undefined;
  check("served() is true again", l.served() === true);
  const closedLane = lane(f, false).l;
  check("5 nothing attached: unavailable", code(await closedLane.steer(req(KEY()), budget())) === "unavailable/not-executed");
  const t0 = f.targets;
  check("7 a run that is not open: failed-precondition", code(await l.steer(req(KEY(), "x", B), budget())) === "failed-precondition/not-executed");
  check("7 steerTarget is called once for that request", f.targets === t0 + 1);
  check("9 under 11 s of budget: unavailable", code(await l.steer(req(KEY()), budget(STEER_MIN_BUDGET_MS - 1))) === "unavailable/not-executed");
  check("9 exactly 11 s: admitted", (await l.steer(req(KEY()), budget(STEER_MIN_BUDGET_MS))).ok);
  // Two conditions at once: the lower step answers.
  const both = await closedLane.steer({ ...req(KEY(), "a\uD800"), self: true }, budget());
  check("two conditions at once (self and surrogate, nothing attached): the lower step answers", code(both) === "permission-denied/not-executed", both);
  const pre = await l.steer(req(KEY()), budget(10));
  check("pre-admission refusals carry no detail", !pre.ok && pre.detail === undefined, pre);
}

// ── one steer in flight ──
{
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const first = l.steer(req(KEY()), budget());
  const second = await l.steer(req(KEY(), "again"), budget());
  check("8 a second steer while one is with the harness: unavailable/not-executed at once", code(second) === "unavailable/not-executed", second);
  check("8 the second one never reached the harness", f.calls.length === 1);
  g.open();
  check("the first then delivers", (await first).ok);
  check("after it settles, a new key is admitted", (await l.steer(req(KEY(), "third"), budget())).ok);
}

// ── a key keeps its first decision; repeats by state ──
{
  const f = fake();
  const { l } = lane(f);
  const k = KEY();
  const a = await l.steer(req(k, "go", B), budget()); // run B is not open: pre-refused
  f.open = B;
  const again = await l.steer(req(k, "go", B), budget());
  check("a pre-refused key answers its first refusal again, even when it would now be admitted", code(a) === "failed-precondition/not-executed" && JSON.stringify(again) === JSON.stringify(a), { a, again });
  check("and hands nothing over", f.calls.length === 0);
  check("a new key is admitted", (await l.steer(req(KEY(), "go", B), budget())).ok);
}
{
  const f = fake();
  const { l } = lane(f);
  const k = KEY();
  const a = await l.steer(req(k), budget());
  const r = await l.steer(req(k), budget());
  check("repeat of delivered: the same success, same id", a.ok && r.ok && r.id === a.id && r.delivered === "running-turn", { a, r });
  check("repeat hands nothing over", f.calls.length === 1);
  const c = await l.steer(req(k, "other words"), budget());
  check("key conflict (other text): bad-request with exactly one steer-key-conflict", !c.ok && code(c) === "bad-request/not-executed" && c.detail?.kind === STEER_KEY_CONFLICT_DETAIL && (c.detail as { heldState: string }).heldState === "delivered", c);
  const c2 = await l.steer(req(k, "hello", B), budget());
  check("key conflict (other run): bad-request", !c2.ok && c2.code === "bad-request", c2);
}
{
  const f = fake(async () => { throw new SteerRefused("guard"); });
  const { l } = lane(f);
  const k = KEY();
  await l.steer(req(k), budget());
  const r = await l.steer(req(k), budget());
  check("repeat of refused: failed-precondition/not-executed, steer-state refused", !r.ok && code(r) === "failed-precondition/not-executed" && (r.detail as { state: string }).state === "refused", r);
}
{
  const f = fake(async () => { throw new Error("boom"); });
  const { l } = lane(f);
  const k = KEY();
  await l.steer(req(k), budget());
  const r = await l.steer(req(k), budget());
  check("repeat of unknown: internal/not-executed (this request did nothing), steer-state unknown", !r.ok && code(r) === "internal/not-executed" && (r.detail as { state: string }).state === "unknown", r);
}
{
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const k = KEY();
  const first = l.steer(req(k), budget());
  const r = await l.steer(req(k), budget());
  check("repeat of handed-over: unavailable/not-executed at once, steer-state handed-over", !r.ok && code(r) === "unavailable/not-executed" && (r.detail as { state: string }).state === "handed-over", r);
  g.open(); await first;
}

// ── a second delivery of the same request joins the first ──
{
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const one = req(KEY());
  const p1 = l.steer(one, budget());
  const p2 = l.steer({ ...one }, budget());
  g.open();
  const [a, b] = await Promise.all([p1, p2]);
  check("two deliveries of one envelope: identical replies", JSON.stringify(a) === JSON.stringify(b) && a.ok, { a, b });
  check("two deliveries of one envelope: one native call", f.calls.length === 1, f.calls);
}
{
  const f = fake();
  const { l } = lane(f);
  const one = req(KEY(), "z", B);
  const a = await l.steer(one, budget());
  const b = await l.steer({ ...one }, budget());
  check("two deliveries of a pre-refused request: identical replies", JSON.stringify(a) === JSON.stringify(b), { a, b });
}

// ── nominal bound and late answers ──
{
  const warned: string[] = [];
  const g = gate();
  const f = fake(() => g.p);
  const l = new SteerLane<string>({ dispatcher: f, now, warn: (m) => warned.push(m) });
  l.attach();
  const k = KEY();
  const p = l.steer(req(k), budget());
  await tick(STEER_HANDOVER_MS);
  const a = await p;
  g.open(); await flush();
  const r = await l.steer(req(k), budget());
  check("a late native success after unknown changes nothing: the repeat still says unknown", !a.ok && a.code === "internal" && !r.ok && (r.detail as { state: string }).state === "unknown", { a, r });
  check("the late answer is logged", warned.some((m) => m.includes("late")), warned);
}
{
  // A native result whose callback has run before the bound's timer callback decides, even when the
  // bound is checked right after; the timer then finds the steer settled and changes nothing.
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const p = l.steer(req(KEY()), budget());
  await tick(STEER_HANDOVER_MS - 1);
  g.open(); await flush();
  await tick(5);
  check("a native result whose callback ran before the bound's timer decides; the timer changes nothing", (await p).ok);
}

// ── expiry and the cap ──
{
  const f = fake();
  const { l } = lane(f);
  const k = KEY();
  await l.steer(req(k), budget(20_000));
  await tick(20_000 + STEER_KEY_TAIL_MS - 1);
  check("a settled key is still held 1 ms before its tail ends", (await l.steer(req(k, "new words"), budget())).ok === false);
  await tick(1);
  const fresh = await l.steer(req(k, "new words"), budget());
  check("past max(deadline, settle) + 60 s the key is free again", fresh.ok, fresh);
}
{
  // A silent hand-over: handed over until the bound, unknown at 10 s, and its key held until
  // max(deadline, settle) + 60 s.
  const f = fake(never);
  const { l } = lane(f);
  const k = KEY();
  void l.steer(req(k), budget(20_000));
  await tick(STEER_HANDOVER_MS - 1);
  const during = await l.steer(req(k), budget());
  check("while handed over, a repeat answers handed-over", !during.ok && (during.detail as { state?: string } | undefined)?.state === "handed-over", during);
  await tick(1); // the bound fires at 10 s: unknown, settled now
  await tick(20_000 - STEER_HANDOVER_MS + STEER_KEY_TAIL_MS - 1);
  const held = await l.steer(req(k), budget());
  check("its key is held until max(deadline, settle) + 60 s", !held.ok && (held.detail as { state?: string } | undefined)?.state === "unknown", held);
  await tick(1);
  f.answer = async () => {};
  const fresh = await l.steer(req(k, "fresh"), budget());
  check("then the key is free: other words under it are a new steer, not a conflict", fresh.ok, fresh);
}
{
  const f = fake();
  const { l } = lane(f);
  for (let i = 0; i < STEER_KEYS_MAX; i++) await l.steer(req(KEY(), "w", B), budget()); // pre-refused, recorded
  check(`the lane holds ${STEER_KEYS_MAX} keys`, l.held === STEER_KEYS_MAX, l.held);
  const over = await l.steer(req(KEY()), budget());
  check("the next new key: resource-exhausted/unknown, not recorded", !over.ok && code(over) === "resource-exhausted/unknown" && l.held === STEER_KEYS_MAX, over);
  check("a held key still answers at the cap", (await l.steer(req(`key-${String(keySeq - 1).padStart(12, "0")}`, "w", B), budget())).ok === false);
}

// ── attachment ──
{
  const g = gate();
  const f = fake(() => g.p);
  const { l, detach } = lane(f);
  const k = KEY();
  const p = l.steer(req(k), budget());
  const second = l.attach();
  detach();
  check("one of two endpoints detached: still admitting", code(await l.steer(req(KEY()), budget())) === "unavailable/not-executed"); // busy, not closed
  second();
  const closed = await l.steer(req(KEY(), "later"), budget());
  check("the last detach closes admission: unavailable", !closed.ok && closed.code === "unavailable" && closed.message.includes("closing"), closed);
  g.open();
  check("a steer handed over before the close still settles", (await p).ok);
  check("a repeat after the close answers from the entry", (await l.steer(req(k), budget())).ok);
}

// ── message bound ──
{
  const long = "é".repeat(1000);
  const m = steerMessage(long);
  check(`a refusal message is at most ${STEER_MESSAGE_MAX_BYTES} UTF-8 bytes, cut at a code point`, new TextEncoder().encode(m).byteLength <= STEER_MESSAGE_MAX_BYTES && !m.includes("\uFFFD"), new TextEncoder().encode(m).byteLength);
  const f = fake();
  f.cause = "x".repeat(2000);
  const { l } = lane(f);
  const u = await l.steer(req(KEY()), budget());
  check("a cause longer than the bound is cut in the reply", !u.ok && new TextEncoder().encode(u.message).byteLength <= STEER_MESSAGE_MAX_BYTES, u);
}

// ── the randomized lane model ──
{
  mock.timers.reset();
  let seed = 4242;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;
  let violations = 0;
  const RUNS = 400;
  for (let run = 0; run < RUNS; run++) {
    let clock = 0;
    const callbacks: { due: number; fn: () => void }[] = [];
    const later = (due: number, fn: () => void) => callbacks.push({ due, fn });
    const opened = { run: pick([A, B]) };
    const enqueued = new Map<string, boolean>();
    const callsByEnv = new Map<string, number>();
    let current = "";
    const f: SteerDispatcher<string> = {
      steerTarget(r) { if (r.runId !== opened.run.runId) throw new SteerRefused("not open"); return r.runId; },
      steer(_h, words) {
        callsByEnv.set(current, (callsByEnv.get(current) ?? 0) + 1);
        const kind = pick(["ack", "ack", "refuse", "err", "silent", "late"]);
        enqueued.set(words.id, kind === "ack" || kind === "late" || (kind === "err" && rnd() < 0.5));
        return new Promise<void>((res, rej) => {
          const d = Math.floor(rnd() * 9000);
          if (kind === "ack") later(clock + d, res);
          if (kind === "late") later(clock + STEER_HANDOVER_MS + 1 + d, res);
          if (kind === "refuse") later(clock + d, () => rej(new SteerRefused("guard")));
          if (kind === "err") later(clock + d, () => rej(new Error("transport")));
        });
      },
    };
    // A lane whose bound timer runs on this model's clock.
    const l = new SteerLane<string>({ dispatcher: f, now: () => clock });
    const origSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => { later(clock + ms, fn); return { unref() {} }; }) as unknown;
    let detachers = [l.attach()];
    const replies = new Map<string, SteerAnswer[]>();
    const sent: { env: string; key: string; text: string; run: DisplayedRun }[] = [];
    const steps = 10 + Math.floor(rnd() * 30);
    for (let i = 0; i < steps; i++) {
      const t = Math.floor(rnd() * 40_000), r = rnd();
      if (r < 0.06) later(t, () => { opened.run = opened.run === A ? B : A; });
      else if (r < 0.1) later(t, () => { detachers.push(l.attach()); });
      else if (r < 0.14) later(t, () => { detachers.shift()?.(); });
      else {
        const prev = sent.length && rnd() < 0.35 ? pick(sent) : undefined;
        const q = { env: `e${run}-${i}`, key: prev ? prev.key : `k${Math.floor(rnd() * 6)}`.padEnd(16, "x"), text: prev ? (rnd() < 0.8 ? prev.text : "other") : pick(["a", "b"]), run: prev ? prev.run : pick([A, B]) };
        sent.push(q);
        const deadline = 1_500 + Math.floor(rnd() * 28_500);
        const deliveries = 1 + (rnd() < 0.3 ? 1 : 0);
        for (let k = 0; k < deliveries; k++) later(t + Math.floor(rnd() * 30), () => {
          current = q.env;
          void l.steer({ key: q.key, text: q.text, run: q.run, envelopeId: q.env }, { deadlineMs: deadline, receivedAt: t }).then((a) => {
            const list = replies.get(q.env) ?? []; list.push(a); replies.set(q.env, list);
          });
        });
      }
    }
    let guard = 0;
    while (callbacks.length && guard++ < 50_000) {
      callbacks.sort((x, y) => x.due - y.due);
      if (callbacks[0]!.due > clock) clock = callbacks[0]!.due;
      const ready = callbacks.filter((c) => c.due <= clock);
      for (const c of ready) callbacks.splice(callbacks.indexOf(c), 1);
      for (let i = ready.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [ready[i], ready[j]] = [ready[j]!, ready[i]!]; }
      for (const c of ready) { c.fn(); await flush(); }
    }
    (globalThis as { setTimeout: unknown }).setTimeout = origSetTimeout;
    for (const [env, list] of replies) {
      const distinct = new Set(list.map((a) => JSON.stringify(a)));
      const capped = list.some((a) => !a.ok && a.code === "resource-exhausted");
      if (distinct.size > 1 && !capped) violations++;                       // every delivery, one reply
      if ((callsByEnv.get(env) ?? 0) > 1) violations++;                     // one hand-over per request
      const a = list[0]!;
      if (a.ok && enqueued.get(a.id) !== true) violations++;                // success only after enqueue
      if (!a.ok && a.code === "failed-precondition" && a.detail && (a.detail as { state?: string }).state === "refused" && enqueued.get((a.detail as { id: string }).id) === true) violations++;
      if (!a.ok && a.detail !== undefined && Object.keys(a).filter((x) => x === "detail").length > 1) violations++;
    }
  }
  check(`the randomized lane model: ${RUNS} runs, no invariant broken`, violations === 0, violations);
}

finish();
