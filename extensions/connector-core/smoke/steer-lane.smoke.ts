/**
 * The steer lane against a fake dispatcher, with fake timers. Each cell maps to a rule of the lane:
 * admission order, one steer with the harness from the hand-over to its native answer, a key binds only
 * when its words reach the harness, repeats by state, a second delivery of the same request, the
 * nominal reply bound, late native answers, key expiry and the record cap, per-serve attachment and
 * its fence, the runtime scope, and the message bound. The last block runs the randomized lane model:
 * random requests, repeats, duplicate deliveries, re-serves with fresh dispatcher wrappers, detaches,
 * native outcomes and stalls, checking that every delivery of one request gets one reply, that a
 * request hands over at most once, that the harness never holds two steers, that nothing is handed
 * over through a detached serve, that the records stay under the cap, and that outcomes say what
 * happened. No broker and no harness.
 *
 * Run: tsx extensions/connector-core/smoke/steer-lane.smoke.ts
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  STEER_HANDOVER_MS, STEER_KEYS_MAX, STEER_KEY_CONFLICT_DETAIL, STEER_KEY_TAIL_MS, STEER_MESSAGE_MAX_BYTES, STEER_MIN_BUDGET_MS, STEER_STATE_DETAIL,
  SteerLane, SteerRefused, steerMessage, type DisplayedRun, type SteerAnswer, type SteerAttachment, type SteerDispatcher,
} from "../src/steer-lane.js";
import { steerLaneFor } from "../src/agent-steer.js";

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
const mint = () => `id${String(++idSeq).padStart(24, "a")}`.slice(0, 26).replace(/[0-9]/g, "a");
/** A lane and one serve's attachment with dispatcher `d`. `l` steers through that serve; `held` and
 *  `busy` read the lane. With `attach` false the serve has already detached. */
const lane = (d?: Fake, attach = true, warn?: (m: string) => void) => {
  const raw = new SteerLane<string>({ now, mintId: mint, warn });
  const s = raw.attach(d);
  if (!attach) s.detach();
  const l = { steer: s.steer, served: s.served, get held() { return raw.held; }, get busy() { return raw.busy; } };
  return { l, detach: s.detach, raw };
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
  check("5 a detached serve: unavailable", code(await closedLane.steer(req(KEY()), budget())) === "unavailable/not-executed");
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

// ── a key binds only when its words reach the harness ──
{
  const f = fake();
  const { l } = lane(f);
  const k = KEY();
  const one = req(k, "go", B);
  const a = await l.steer(one, budget()); // run B is not open: refused before the hand-over
  const t0 = f.targets;
  const again = await l.steer(req(k, "go", B), budget());
  check("a refusal before the hand-over binds no key: the same key in a new request is judged afresh", code(a) === "failed-precondition/not-executed" && code(again) === "failed-precondition/not-executed" && f.targets === t0 + 1, { a, again, targets: f.targets - t0 });
  check("neither refusal carries a detail, since no steer exists to name", !a.ok && a.detail === undefined && !again.ok && again.detail === undefined);
  check("other words under that key are no conflict either", code(await l.steer(req(k, "other", B), budget())) === "failed-precondition/not-executed");
  f.open = B;
  const later = await l.steer(req(k, "go", B), budget());
  check("once the run is open, the same key in a new request hands the words over", later.ok && f.calls.length === 1, { later, calls: f.calls });
  check("a second delivery of the first request still answers its own refusal", JSON.stringify(await l.steer({ ...one }, budget())) === JSON.stringify(a));
  check("and hands nothing more over", f.calls.length === 1);
  check("even though a later request has bound the key since", (await l.steer(req(k, "go", B), budget())).ok);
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
{
  // A second request B under a held key gets `handed-over` while A is with the harness. A second
  // delivery of B after A succeeded answers B's own first reply, not A's.
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const k = KEY();
  const pa = l.steer(req(k), budget());
  const B1 = req(k);
  const b1 = await l.steer(B1, budget());
  g.open();
  const a = await pa;
  const b2 = await l.steer({ ...B1 }, budget());
  check("a second delivery of a later request under a held key answers that request's own first reply", a.ok && !b1.ok && (b1.detail as { state: string }).state === "handed-over" && JSON.stringify(b2) === JSON.stringify(b1), { a, b1, b2 });
  const C = await l.steer(req(k), budget());
  check("a new request under that key, after it settled, gets the delivered success", C.ok && C.id === (a.ok ? a.id : ""), C);
  const conflict = req(k, "other words");
  const c1 = await l.steer(conflict, budget());
  const c2 = await l.steer({ ...conflict }, budget());
  check("a conflicting request's second delivery answers its own conflict again", JSON.stringify(c1) === JSON.stringify(c2) && !c1.ok && c1.detail?.kind === STEER_KEY_CONFLICT_DETAIL, { c1, c2 });
  check("one hand-over in all", f.calls.length === 1, f.calls);
}

// ── the reply bound, late answers, and the slot held until the harness answers ──
{
  const warned: string[] = [];
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f, true, (m) => warned.push(m));
  const k = KEY();
  const p = l.steer(req(k), budget());
  await tick(STEER_HANDOVER_MS);
  const a = await p;
  check("silence at the bound: the reply is internal/unknown", !a.ok && code(a) === "internal/unknown", a);
  check("after the bound replied, the words are still with the harness: the lane stays busy", l.busy);
  const fresh = await l.steer(req(KEY(), "meanwhile"), budget());
  check("a fresh key while the first hand-over is still pending at the harness: unavailable/not-executed, nothing handed over", code(fresh) === "unavailable/not-executed" && f.calls.length === 1, { fresh, calls: f.calls });
  check("the busy refusal tells the caller to use a new key", !fresh.ok && fresh.message.includes("new key"), fresh);
  g.open(); await flush();
  check("the harness's late answer frees the slot", !l.busy);
  const r = await l.steer(req(k), budget());
  check("a late native success after unknown changes nothing: the repeat still says unknown", !r.ok && (r.detail as { state: string }).state === "unknown", r);
  check("the late answer is logged", warned.some((m) => m.includes("after the lane replied")), warned);
  check("then a fresh key is handed over", (await l.steer(req(KEY(), "now"), budget())).ok && f.calls.length === 2);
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
  // Probe with the record count: a request would itself meet the key and move its hold.
  await tick(20_000 + STEER_KEY_TAIL_MS - 1);
  check("a settled key is still held 1 ms before its tail ends", l.held === 1, l.held);
  await tick(1);
  check("past max(deadline, settle) + 60 s the key is dropped", l.held === 0, l.held);
  const fresh = await l.steer(req(k, "new words"), budget());
  check("past max(deadline, settle) + 60 s the key is free again", fresh.ok, fresh);
}
{
  // A silent hand-over: handed over until the bound, `unknown` at 10 s, and its key held while the
  // harness has not answered, then until max(deadline, native answer) + 60 s.
  const g = gate();
  const f = fake(() => g.p);
  const { l } = lane(f);
  const k = KEY();
  void l.steer(req(k), budget(20_000));
  await tick(STEER_HANDOVER_MS - 1);
  const during = await l.steer(req(k), budget(10));
  check("while handed over, a repeat answers handed-over", !during.ok && (during.detail as { state?: string } | undefined)?.state === "handed-over", during);
  await tick(1); // the bound replies at 10 s: unknown, still with the harness
  await tick(STEER_KEY_TAIL_MS * 3);
  const stillHeld = await l.steer(req(k, "fresh"), budget(0)); // a deadline of now, so it moves no hold past the answer's tail
  check("a key whose words are still with the harness never expires, whatever its tail", !stillHeld.ok && stillHeld.detail?.kind === STEER_KEY_CONFLICT_DETAIL, stillHeld);
  g.open(); await flush(); // the harness answers late
  const answeredAt = now();
  const held = await l.steer(req(k), budget(0)); // a deadline already past, so the hold stays at the answer's tail
  check("after a late answer, a repeat still says unknown", !held.ok && (held.detail as { state?: string } | undefined)?.state === "unknown", held);
  await tick(STEER_KEY_TAIL_MS - 1);
  check("after the harness answers, its key is held until max(deadline, answer) + 60 s", l.held >= 1 && now() - answeredAt === STEER_KEY_TAIL_MS - 1, l.held);
  await tick(1);
  const fresh = await l.steer(req(k, "fresh"), budget());
  check("then the key is free: other words under it are a new steer, not a conflict", fresh.ok, fresh);
}
{
  // A repeat moves the hold: the key is held until 60 s past the latest deadline of a request that met it.
  const f = fake();
  const { l } = lane(f);
  const k = KEY();
  await l.steer(req(k), budget(1_000));
  await tick(30_000);
  await l.steer(req(k), budget(30_000)); // a repeat whose deadline ends 60 s from the start
  await tick(30_000 + STEER_KEY_TAIL_MS - 1);
  check("a later request's deadline extends the key's hold", l.held >= 1, l.held);
  await tick(1);
  check("until 60 s past that deadline", l.held === 0 && (await l.steer(req(k, "other"), budget())).ok);
}
{
  const f = fake();
  const { l } = lane(f);
  const keys: string[] = [];
  for (let i = 0; i < STEER_KEYS_MAX; i++) { const k = KEY(); keys.push(k); await l.steer(req(k, `w${i}`), budget()); } // delivered, bound
  check(`the lane holds ${STEER_KEYS_MAX} keys`, l.held === STEER_KEYS_MAX, l.held);
  const over = await l.steer(req(KEY()), budget());
  check("the next new key: resource-exhausted/unknown, not recorded", !over.ok && code(over) === "resource-exhausted/unknown" && l.held === STEER_KEYS_MAX, over);
  const again = await l.steer(req(keys[0]!, "w0"), budget());
  check("a bound key still answers at the cap, and its reply is not kept past the cap", again.ok && l.held === STEER_KEYS_MAX, { again, held: l.held });
  f.cause = "the harness restarted";
  const u = await l.steer(req(KEY()), budget());
  check("at the cap, a refusal that comes before the cap check (unsupported) answers and records nothing", code(u) === "unimplemented/not-executed" && l.held === STEER_KEYS_MAX, { u, held: l.held });
  f.cause = undefined;
}
{
  // Every kind of record counts toward the cap: bound keys, later replies, kept refusals.
  const f = fake();
  const { raw } = lane(f);
  const off = raw.attach(f); off.detach();
  const on = raw.attach(f);
  const k = KEY();
  await on.steer(req(k), budget());
  let n = 1;
  for (; raw.held < STEER_KEYS_MAX; n++) {
    const kind = n % 3;
    if (kind === 0) await on.steer(req(k), budget());                 // a later reply under the bound key
    else if (kind === 1) await off.steer(req(KEY()), budget());       // a closing refusal, kept for its envelope
    else await on.steer(req(KEY(), "x", B), budget());               // a not-open refusal, kept for its envelope
  }
  check(`mixed records stop at exactly ${STEER_KEYS_MAX}`, raw.held === STEER_KEYS_MAX, raw.held);
  await off.steer(req(KEY()), budget());
  await on.steer(req(KEY(), "x", B), budget());
  await on.steer(req(k), budget());
  check("refusals and repeats at the cap still answer and add nothing", raw.held === STEER_KEYS_MAX, raw.held);
}

// ── per-serve attachment and its fence ──
{
  const g = gate();
  const f = fake(() => g.p);
  const { raw } = lane(f);
  const first = raw.attach(f);
  const k = KEY();
  const p = first.steer(req(k), budget());
  const second = raw.attach(f);
  first.detach();
  check("a detached serve hands nothing over: unavailable, closing", (await first.steer(req(KEY()), budget())).ok === false && f.calls.length === 1);
  const busy = await second.steer(req(KEY()), budget());
  check("another serve still open is busy, not closing", !busy.ok && busy.code === "unavailable" && !busy.message.includes("closing"), busy);
  second.detach();
  const closed = await second.steer(req(KEY(), "later"), budget());
  check("after its own detach: unavailable, closing", !closed.ok && closed.code === "unavailable" && closed.message.includes("closing"), closed);
  g.open();
  check("a steer handed over before the close still settles", (await p).ok);
  check("a repeat after the close answers from the key", (await second.steer(req(k), budget())).ok);
}
{
  // The close starts inside the connector's own `steerTarget`: the fence is checked again in the
  // step that hands over, so the words never reach the harness.
  const f = fake();
  const { raw } = lane(f);
  let s!: SteerAttachment<string>;
  const target = f.steerTarget.bind(f);
  f.steerTarget = (run) => { s.detach(); return target(run); };
  s = raw.attach(f);
  const a = await s.steer(req(KEY()), budget());
  check("a close that starts during steerTarget: unavailable/not-executed, nothing handed over", code(a) === "unavailable/not-executed" && f.calls.length === 0, { a, calls: f.calls });
}
{
  const f = fake();
  const { l } = lane(f);
  const ac = new AbortController();
  ac.abort();
  const a = await l.steer(req(KEY()), budget(), ac.signal);
  check("a request whose serve signal already aborted: unavailable/not-executed, nothing handed over", code(a) === "unavailable/not-executed" && f.calls.length === 0, a);
  const ac2 = new AbortController();
  const target = f.steerTarget.bind(f);
  f.steerTarget = (run) => { ac2.abort(); return target(run); };
  const b = await l.steer(req(KEY()), budget(), ac2.signal);
  check("a serve signal that aborts during steerTarget: unavailable/not-executed, nothing handed over", code(b) === "unavailable/not-executed" && f.calls.length === 0, b);
}

// ── one lane per runtime, shared by its serves ──
{
  const wrapper = (inner: Fake): Fake => ({ ...inner, steerTarget: (r) => inner.steerTarget(r), steer: (h, w) => inner.steer(h, w), unsupported: () => inner.unsupported?.() }) as Fake;
  const harness = fake();
  const rt = `rt-${KEY()}`;
  const one = steerLaneFor(rt, () => {}).attach(wrapper(harness));
  const k = KEY();
  const a = await one.steer(req(k), budget());
  one.detach();
  const two = steerLaneFor(rt, () => {}).attach(wrapper(harness)); // a re-serve with a fresh wrapper
  const again = await two.steer(req(k), budget());
  check("a re-serve of one runtime with a fresh dispatcher wrapper keeps its keys: the same id, no second hand-over", a.ok && again.ok && again.id === a.id && harness.calls.length === 1, { a, again, calls: harness.calls });
  const plain = steerLaneFor(`rt-${KEY()}`, () => {}).attach(undefined);
  const other = steerLaneFor(`rt-${KEY()}`, () => {}).attach(fake());
  const k2 = KEY();
  const u = await plain.steer(req(k2), budget());
  const o = await other.steer(req(k2, "different words"), budget());
  check("two runtimes never share keys: one runtime's refusal is no conflict in another", code(u) === "unimplemented/not-executed" && o.ok, { u, o });
  check("steerLaneFor returns the one lane of a runtime", steerLaneFor(rt, () => {}) === steerLaneFor(rt, () => {}) && steerLaneFor(rt, () => {}) !== steerLaneFor(`${rt}-x`, () => {}));
  two.detach(); plain.detach(); other.detach();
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
    let viaClosed = false;
    let withHarness = 0;
    const f: SteerDispatcher<string> = {
      steerTarget(r) { if (r.runId !== opened.run.runId) throw new SteerRefused("not open"); return r.runId; },
      steer(_h, words) {
        callsByEnv.set(current, (callsByEnv.get(current) ?? 0) + 1);
        if (viaClosed) violations++;                                          // nothing through a detached serve
        if (++withHarness > 1) violations++;                                  // one steer with the harness
        const kind = pick(["ack", "ack", "refuse", "err", "silent", "late"]);
        enqueued.set(words.id, kind === "ack" || kind === "late" || (kind === "err" && rnd() < 0.5));
        const end = (fn: () => void) => () => { withHarness--; fn(); };
        return new Promise<void>((res, rej) => {
          const d = Math.floor(rnd() * 9000);
          if (kind === "ack") later(clock + d, end(res));
          if (kind === "late") later(clock + STEER_HANDOVER_MS + 1 + d, end(res));
          if (kind === "refuse") later(clock + d, end(() => rej(new SteerRefused("guard"))));
          if (kind === "err") later(clock + d, end(() => rej(new Error("transport"))));
          if (kind === "silent") later(clock + STEER_HANDOVER_MS * 2 + d, end(() => rej(new Error("gave up"))));
        });
      },
    };
    // A lane whose bound timer runs on this model's clock. Each serve attaches a fresh wrapper of the
    // one harness, as a re-serve does.
    const l = new SteerLane<string>({ now: () => clock });
    const wrap = (): SteerDispatcher<string> => ({ steerTarget: (r) => f.steerTarget(r), steer: (h, w) => f.steer(h, w) });
    const origSetTimeout = globalThis.setTimeout;
    (globalThis as { setTimeout: unknown }).setTimeout = ((fn: () => void, ms: number) => { later(clock + ms, fn); return { unref() {} }; }) as unknown;
    const serves: { s: SteerAttachment<string>; open: boolean }[] = [{ s: l.attach(wrap()), open: true }];
    const replies = new Map<string, SteerAnswer[]>();
    const sent: { env: string; key: string; text: string; run: DisplayedRun }[] = [];
    const steps = 10 + Math.floor(rnd() * 30);
    for (let i = 0; i < steps; i++) {
      const t = Math.floor(rnd() * 40_000), r = rnd();
      if (r < 0.06) later(t, () => { opened.run = opened.run === A ? B : A; });
      else if (r < 0.1) later(t, () => { serves.push({ s: l.attach(wrap()), open: true }); });
      else if (r < 0.14) later(t, () => { const v = serves.find((x) => x.open); if (v) { v.open = false; v.s.detach(); } });
      else {
        const prev = sent.length && rnd() < 0.35 ? pick(sent) : undefined;
        const q = { env: `e${run}-${i}`, key: prev ? prev.key : `k${Math.floor(rnd() * 6)}`.padEnd(16, "x"), text: prev ? (rnd() < 0.8 ? prev.text : "other") : pick(["a", "b"]), run: prev ? prev.run : pick([A, B]) };
        sent.push(q);
        const deadline = 1_500 + Math.floor(rnd() * 28_500);
        const deliveries = 1 + (rnd() < 0.3 ? 1 : 0);
        // A second delivery comes soon or long after the first, so it can meet the key in any state.
        for (let k = 0; k < deliveries; k++) later(t + (k === 0 ? Math.floor(rnd() * 30) : Math.floor(rnd() * 15_000)), () => {
          current = q.env;
          // A delivery reaches any serve, open or not: a closed one still has handlers draining.
          const via = pick(serves);
          viaClosed = !via.open;
          void via.s.steer({ key: q.key, text: q.text, run: q.run, envelopeId: q.env }, { deadlineMs: deadline, receivedAt: t }).then((a) => {
            const list = replies.get(q.env) ?? []; list.push(a); replies.set(q.env, list);
          });
          if (l.held > STEER_KEYS_MAX) violations++;                          // the record cap holds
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
