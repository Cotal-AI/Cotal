/**
 * The session-steer lane against a fake dispatcher, with fake timers. Each cell is a rule of the lane
 * and carries its own control in the same run: a refusal before dispatch keeps nothing, a key binds
 * at dispatch and replays its answer, a repeat before the answer waits and never dispatches, a key
 * bound otherwise is a conflict, the slot is the lane's own and frees at the answer, `handed-over`
 * needs a positive signal, an error is unknown unless the connector proves it came first, records are
 * kept 15 minutes and reclaimed oldest first at 256, only for a call that dispatches, at most eight
 * repeats wait for one key, a connector's refusal before dispatch binds nothing, and a finished call
 * leaves no listener on the serve's stop signal. No broker and no harness.
 *
 * Run: tsx extensions/connector-core/smoke/session-steer-lane.smoke.ts
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  SESSION_STEER_KEEP_MS, SESSION_STEER_KEYS_MAX, SESSION_STEER_SIGNAL_MS, SESSION_STEER_WAITERS_MAX, SessionSteerLane, SessionSteerRefused, SessionSteerUnserved,
  type SessionSteerAnswer, type SessionSteerDispatcher, type SessionSteerRequest, type SessionSteerSignal,
} from "../src/session-steer-lane.js";
import { steerLaneFor } from "../src/agent-steer.js";
import { sessionSteerHandler, sessionSteerLaneFor } from "../src/agent-session-steer.js";
import type { EpPrincipalServeContext } from "@cotal-ai/core";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const now = () => Date.now();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };

let keySeq = 0;
const KEY = () => `key-${String(++keySeq).padStart(12, "0")}`;
let idSeq = 0;
const mintId = () => String(++idSeq).padStart(26, "a").replace(/[0-9]/g, (d) => "bcdefghijk"[Number(d)]);
const req = (over: Partial<SessionSteerRequest> = {}): SessionSteerRequest => ({
  text: "look at the tests too", key: KEY(), caller: "u_alice.web", lifecycle: "life1", runtime: "rt1", self: false,
  deadlineMs: 15_000, receivedAt: now(), ...over,
});

interface Fake extends SessionSteerDispatcher {
  sends: string[];
  cause?: string;
  next: (handedOver: () => void) => Promise<SessionSteerSignal>;
}
function fake(): Fake {
  const f: Fake = {
    sends: [],
    next: async () => ({ state: "queued" }),
    unsupported: () => f.cause,
    reach: () => "next-request",
    send(words, handedOver) { f.sends.push(words.text); return f.next(handedOver); },
  };
  return f;
}
const lane = () => new SessionSteerLane({ now, mintId });
const settle = async (p: Promise<SessionSteerAnswer>) => { await flush(); return p; };

// ── 1. served only where the mesh authenticates the owner, and the connector serves now ──
{
  const l = lane(), f = fake();
  const open = l.attach(f, false);
  const a = await settle(open.send(req()));
  check("an open mesh: unimplemented, not-executed, nothing dispatched", !a.ok && a.code === "unimplemented" && a.outcome === "not-executed" && f.sends.length === 0 && !open.served(), a);
  f.cause = "the OpenCode session is not attached yet";
  const at = l.attach(f, true);
  const b = await settle(at.send(req()));
  check("a connector that does not serve now: unimplemented with its cause, and presence shows it off", !b.ok && b.code === "unimplemented" && b.message.includes("not attached") && !at.served(), b);
  f.cause = undefined;
  check("control: the same connector once attached is served", at.served() && at.reach() === "next-request");
}

// ── 2. self, schema, before any binding ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  const self = await settle(a.send(req({ self: true })));
  check("the agent's own principal: permission-denied, not-executed", !self.ok && self.code === "permission-denied" && self.outcome === "not-executed", self);
  const lone = await settle(a.send(req({ text: "a\ud800b" })));
  check("a lone surrogate: bad-request, not-executed", !lone.ok && lone.code === "bad-request", lone);
  const long = await settle(a.send(req({ text: "😀".repeat(16385) })));
  const fits = await settle(a.send(req({ text: "😀".repeat(16384) })));
  check("over 16,384 code points is refused; 16,384 astral code points (32,768 UTF-16 units) is sent", !long.ok && long.code === "bad-request" && fits.ok, { long, fits });
  check("none of the refusals bound a key", l.held === 1 && f.sends.length === 1, l.held);
}

// ── 3. a refusal before dispatch keeps nothing; the key can be used again (D1) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  const key = KEY();
  const short = await settle(a.send(req({ key, deadlineMs: 10_999 })));
  check("under 11 s of request time: unavailable, not-executed, and nothing bound", !short.ok && short.code === "unavailable" && short.outcome === "not-executed" && l.held === 0, short);
  const again = await settle(a.send(req({ key })));
  check("control: the same key later is a new send, dispatched once", again.ok && again.output.state === "queued" && f.sends.length === 1, again);
}

// ── 4. replay by key: the stored answer, a conflict, never a second dispatch (D1, B1) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  f.next = async () => ({ state: "queued", changed: true });
  const r = req();
  const first = await settle(a.send(r));
  const repeat = await settle(a.send({ ...r, receivedAt: now() }));
  check("a repeat with the same caller, lifecycle, runtime and text gets the stored answer, changed included",
    first.ok && repeat.ok && JSON.stringify(first.output) === JSON.stringify(repeat.output) && first.output.changed === true && f.sends.length === 1, { first, repeat });
  for (const [what, over] of [["text", { text: "other words" }], ["caller", { caller: "u_alice.cli" }], ["lifecycle", { lifecycle: "life2" }], ["runtime", { runtime: "rt2" }]] as const) {
    const c = await settle(a.send({ ...r, ...over, receivedAt: now() }));
    check(`another ${what} under a bound key: bad-request, not-executed, with the held id, and no dispatch`,
      !c.ok && c.code === "bad-request" && c.outcome === "not-executed" && c.heldId === (first.ok ? first.output.id : "") && f.sends.length === 1, c);
  }
}

// ── 5. a repeat before the answer waits for it, never dispatches, and is bounded by its own time ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  let fire!: (s: SessionSteerSignal) => void;
  f.next = () => new Promise((r) => (fire = r));
  const r = req({ deadlineMs: 30_000 });
  const first = a.send(r);
  await flush();
  const waiting = a.send({ ...r, receivedAt: now() });
  const shortWait = a.send({ ...r, receivedAt: now(), deadlineMs: 3_000 });
  await tick(2_500);
  const short = await shortWait;
  check("a repeat whose own time runs out first: unavailable, unknown, and no dispatch", !short.ok && short.code === "unavailable" && short.outcome === "unknown" && f.sends.length === 1, short);
  fire({ state: "queued" });
  const [x, y] = [await first, await waiting];
  check("control: a repeat with time left gets the first answer when it comes, with one dispatch in all",
    x.ok && y.ok && x.output.id === y.output.id && f.sends.length === 1, { x, y });
}

// ── 6. handed-over needs a positive signal (D2, B5) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  f.next = () => new Promise(() => {});
  const silent = a.send(req());
  await tick(SESSION_STEER_SIGNAL_MS);
  const s = await silent;
  check("no signal and no positive hand-over in 10 s: unavailable, unknown (OpenCode has no handed-over)", !s.ok && s.code === "unavailable" && s.outcome === "unknown", s);
  f.next = (handedOver) => { handedOver(); return new Promise(() => {}); };
  const handed = a.send(req());
  await tick(SESSION_STEER_SIGNAL_MS);
  const h = await handed;
  check("control: a connector that reported the bridge's reply answers handed-over at 10 s", h.ok && h.output.state === "handed-over", h);
}

// ── 7. errors: definite refusals only when the connector proves them ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  f.next = async () => { throw new SessionSteerRefused("session closed"); };
  const refused = await settle(a.send(req()));
  check("a refusal the connector identifies as before any effect: failed-precondition, not-executed", !refused.ok && refused.code === "failed-precondition" && refused.outcome === "not-executed", refused);
  f.next = async () => { throw new Error("HTTP 500"); };
  const other = await settle(a.send(req()));
  check("control: any other error is unavailable, unknown", !other.ok && other.code === "unavailable" && other.outcome === "unknown", other);
}

// ── 8. the slot is the lane's own, taken at dispatch and freed at the answer ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  let fire!: (s: SessionSteerSignal) => void;
  f.next = () => new Promise((r) => (fire = r));
  const first = a.send(req());
  await flush();
  const second = await settle(a.send(req()));
  check("a second key while the first is with the harness: unavailable, not-executed, nothing bound", !second.ok && second.code === "unavailable" && second.outcome === "not-executed" && l.held === 1, second);
  fire({ state: "inserted" });
  await first;
  f.next = async () => ({ state: "queued" });
  const third = await settle(a.send(req()));
  check("control: once answered the slot is free", !l.busy && third.ok, third);
  check("a throw from send frees the slot too", await (async () => {
    f.next = () => { throw new Error("boom"); };
    await settle(a.send(req()));
    return !l.busy;
  })());
  check("the steer lane and the session-steer lane of one runtime are different objects",
    (steerLaneFor("rt-x", () => {}) as unknown) !== (sessionSteerLaneFor("rt-x", () => {}) as unknown) && sessionSteerLaneFor("rt-x", () => {}) === sessionSteerLaneFor("rt-x", () => {}));
}

// ── 9. detach and stop: nothing dispatched through a detached serve ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  a.detach();
  const r = await settle(a.send(req()));
  check("a detached serve: unimplemented or unavailable, and no dispatch", !r.ok && r.outcome === "not-executed" && f.sends.length === 0, r);
  const ctrl = new AbortController();
  const b = l.attach(f, true);
  ctrl.abort();
  const stopped = await settle(b.send(req(), ctrl.signal));
  const live = await settle(b.send(req()));
  check("a serve whose signal aborted: unavailable, not-executed; control: the live one sends", !stopped.ok && stopped.code === "unavailable" && live.ok && f.sends.length === 1, { stopped, live });
}

// ── 10. retention: 256 records, each kept 15 minutes after its answer, oldest reclaimed first ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  const firstKey = KEY();
  await settle(a.send(req({ key: firstKey })));
  for (let i = 1; i < SESSION_STEER_KEYS_MAX; i++) await settle(a.send(req()));
  const full = await settle(a.send(req()));
  check("256 records all younger than 15 minutes: resource-exhausted, not-executed", !full.ok && full.code === "resource-exhausted" && full.outcome === "not-executed" && l.held === SESSION_STEER_KEYS_MAX, full);
  await tick(SESSION_STEER_KEEP_MS);
  const replay = await settle(a.send(req({ key: firstKey })));
  check("control: a record past 15 minutes still answers while it is kept", replay.ok && f.sends.length === SESSION_STEER_KEYS_MAX, replay);
  const room = await settle(a.send(req()));
  check("a new key past 15 minutes reclaims the oldest record and is sent", room.ok && l.held === SESSION_STEER_KEYS_MAX && f.sends.length === SESSION_STEER_KEYS_MAX + 1, room);
  const forgotten = await settle(a.send(req({ key: firstKey })));
  check("the reclaimed key is forgotten: a repeat is a new send", forgotten.ok && f.sends.length === SESSION_STEER_KEYS_MAX + 2, forgotten);
}

// ── 11. a refused call never reclaims a record; a call that dispatches reclaims one ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  for (let i = 0; i < SESSION_STEER_KEYS_MAX; i++) await settle(a.send(req()));
  await tick(SESSION_STEER_KEEP_MS);
  const short = await settle(a.send(req({ deadlineMs: 10_999 })));
  check("at 256 records past 15 minutes, a call short of time is refused and all 256 are kept", !short.ok && short.code === "unavailable" && l.held === SESSION_STEER_KEYS_MAX, { short, held: l.held });
  let fire!: (s: SessionSteerSignal) => void;
  f.next = () => new Promise((r) => (fire = r));
  const holding = a.send(req());
  await flush();
  check("control: a call that dispatches reclaims one and binds its own, so 256 are held", l.held === SESSION_STEER_KEYS_MAX && f.sends.length === SESSION_STEER_KEYS_MAX + 1, l.held);
  // 255 records past their keep time remain, so a reclaim before the busy check would show here.
  const busy = await settle(a.send(req()));
  check("a call refused busy keeps all 256", !busy.ok && busy.code === "unavailable" && busy.outcome === "not-executed" && l.held === SESSION_STEER_KEYS_MAX, { busy, held: l.held });
  fire({ state: "queued" });
  await holding;
  f.next = async () => ({ state: "queued" });
}

// ── 12. at most eight repeats wait for one key ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  let fire!: (s: SessionSteerSignal) => void;
  f.next = () => new Promise((r) => (fire = r));
  const r = req({ deadlineMs: 30_000 });
  const first = a.send(r);
  await flush();
  const waiters = Array.from({ length: SESSION_STEER_WAITERS_MAX }, () => a.send({ ...r, receivedAt: now() }));
  const ninth = await settle(a.send({ ...r, receivedAt: now() }));
  check("the ninth waiter answers unavailable, unknown at once", !ninth.ok && ninth.code === "unavailable" && ninth.outcome === "unknown", ninth);
  fire({ state: "queued" });
  const answers = await Promise.all([first, ...waiters]);
  const id = answers[0]!.ok ? answers[0]!.output.id : "";
  check("control: all eight waiters, the eighth included, get the first answer, with one dispatch",
    answers.every((x) => x.ok && x.output.id === id) && answers.length === SESSION_STEER_WAITERS_MAX + 1 && f.sends.length === 1, answers.length);
}

// ── 13. a connector's refusal before dispatch (a stopping or asleep seat) binds nothing ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  let asleep: string | undefined = "this agent is about to sleep";
  f.refuseNow = () => asleep;
  const key = KEY();
  const r1 = await settle(a.send(req({ key })));
  check("a send while quiesced: unavailable, not-executed, no write, nothing bound", !r1.ok && r1.code === "unavailable" && r1.outcome === "not-executed" && f.sends.length === 0 && l.held === 0, r1);
  asleep = undefined;
  const r2 = await settle(a.send(req({ key })));
  check("control: awake, the same key is sent once", r2.ok && f.sends.length === 1, r2);
}

// ── 14. a finished call leaves no listener on the serve's stop signal ──
{
  const l = lane(), f = fake();
  let listeners = 0;
  const stop = {
    aborted: false,
    addEventListener: (type: string) => { if (type === "abort") listeners++; },
    removeEventListener: (type: string) => { if (type === "abort") listeners--; },
  } as unknown as AbortSignal;
  const att = l.attach(f, true);
  const handler = sessionSteerHandler(() => att).handler as (ctx: EpPrincipalServeContext) => Promise<unknown>;
  const ctx = (key: string, self = false) => ({
    request: { args: { text: "look at the tests too", key }, deadlineMs: 15_000 },
    principal: { owner: "u_bob", actor: "agent", uid: "life1", runtimeId: "rt1" },
    caller: self ? { owner: "u_bob", actor: "agent" } : { owner: "u_alice", actor: "web" },
    signal: stop,
    receivedAtMonotonicMs: now(),
  }) as unknown as EpPrincipalServeContext;
  const key = KEY();
  let ok = 0, refused = 0;
  for (let i = 0; i < 24; i++) {
    const c = i % 4 === 3 ? ctx(KEY(), true) : ctx(key);
    await handler(c).then(() => ok++, () => refused++);
  }
  check("24 completed calls, cached replies and refusals included, leave no listener", listeners === 0 && f.sends.length === 1 && ok === 18 && refused === 6, { listeners, ok, refused, sends: f.sends.length });
}

// ── 15. a lookup never dispatches (E1) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  const unknown = await settle(a.send(req({ lookup: true })));
  check("a lookup for an unknown key: not-found, not-executed, nothing bound and nothing sent",
    !unknown.ok && unknown.code === "not-found" && unknown.outcome === "not-executed" && l.held === 0 && f.sends.length === 0, unknown);
  const r = req();
  const first = await settle(a.send(r));
  const looked = await settle(a.send({ ...r, receivedAt: now(), lookup: true }));
  check("a lookup for a bound key replays the first id, with one dispatch", first.ok && looked.ok && looked.output.id === first.output.id && f.sends.length === 1, { first, looked });
  const fresh = await settle(a.send(req()));
  check("control: a fresh send under a new key dispatches", fresh.ok && f.sends.length === 2, fresh);
}
{
  // A delayed lookup that arrives after its record was reclaimed: not-found, and zero dispatches.
  const l = lane(), f = fake(), a = l.attach(f, true);
  const oldKey = KEY();
  const r = req({ key: oldKey });
  await settle(a.send(r));
  for (let i = 1; i < SESSION_STEER_KEYS_MAX; i++) await settle(a.send(req()));
  await tick(SESSION_STEER_KEEP_MS);
  await settle(a.send(req()));
  const sends = f.sends.length;
  const late = await settle(a.send({ ...r, receivedAt: now(), lookup: true }));
  check("a lookup arriving after its record was reclaimed: not-found, zero dispatches", !late.ok && late.code === "not-found" && f.sends.length === sends, late);
  const plain = await settle(a.send({ ...r, receivedAt: now() }));
  check("control: the same key without lookup is a new send", plain.ok && f.sends.length === sends + 1, plain);
}
{
  // A lookup before the original: not-found, then the original dispatches once.
  const l = lane(), f = fake(), a = l.attach(f, true);
  const r = req();
  const early = await settle(a.send({ ...r, lookup: true }));
  const original = await settle(a.send({ ...r, receivedAt: now() }));
  check("a lookup that arrives before the original is not-found, and the original then dispatches once, one dispatch in all",
    !early.ok && early.code === "not-found" && original.ok && f.sends.length === 1, { early, original });
}

// ── 16. a bound key replays after the connector stops serving or the agent stops (E3) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  const r = req();
  const first = await settle(a.send(r));
  f.cause = "the OpenCode session was deleted";
  const after = await settle(a.send({ ...r, receivedAt: now(), lookup: true }));
  check("a retained queued key still replays after the connector stops serving", first.ok && after.ok && after.output.id === first.output.id && f.sends.length === 1, after);
  const fresh = await settle(a.send(req()));
  check("control: a new key is refused unimplemented while it does not serve", !fresh.ok && fresh.code === "unimplemented" && fresh.outcome === "not-executed", fresh);
  a.detach();
  const stopped = await settle(a.send({ ...r, receivedAt: now() }));
  check("a bound key still replays once the serve has stopped", stopped.ok && stopped.output.id === (first.ok ? first.output.id : ""), stopped);
}

// ── 17. presence steerAs comes from the dispatcher (R2) ──
{
  const l = lane(), f = fake();
  const a = l.attach(f, true);
  check("a dispatcher that says nothing about steerAs shows none", a.as() === undefined);
  f.as = () => "user";
  check("control: a dispatcher that says user shows user", a.as() === "user");
  f.cause = "off";
  check("an unserved dispatcher shows none", a.as() === undefined);
}

// ── 18. a connector that finds at the send that it does not serve answers the SPEC's code (R4) ──
{
  const l = lane(), f = fake(), a = l.attach(f, true);
  f.next = async () => { throw new SessionSteerUnserved("the OpenCode session is not attached"); };
  const r1 = await settle(a.send(req()));
  check("a connector unserved at the send: unimplemented, not-executed", !r1.ok && r1.code === "unimplemented" && r1.outcome === "not-executed", r1);
  f.next = async () => { throw new SessionSteerRefused("closed"); };
  const r2 = await settle(a.send(req()));
  check("control: a harness refusal is failed-precondition", !r2.ok && r2.code === "failed-precondition", r2);
}

mock.timers.reset();
finish();
