/**
 * The session-steer lane against a fake dispatcher, with fake timers. Each cell is a rule of the lane
 * and carries its own control in the same run: a refusal before dispatch keeps nothing, a key binds
 * at dispatch and replays its answer, a repeat before the answer waits and never dispatches, a key
 * bound otherwise is a conflict, the slot is the lane's own and frees at the answer, `handed-over`
 * needs a positive signal, an error is unknown unless the connector proves it came first, records are
 * kept 15 minutes and reclaimed oldest first at 256. No broker and no harness.
 *
 * Run: tsx extensions/connector-core/smoke/session-steer-lane.smoke.ts
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  SESSION_STEER_KEEP_MS, SESSION_STEER_KEYS_MAX, SESSION_STEER_SIGNAL_MS, SessionSteerLane, SessionSteerRefused,
  type SessionSteerAnswer, type SessionSteerDispatcher, type SessionSteerRequest, type SessionSteerSignal,
} from "../src/session-steer-lane.js";
import { steerLaneFor } from "../src/agent-steer.js";
import { sessionSteerLaneFor } from "../src/agent-session-steer.js";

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

mock.timers.reset();
finish();
