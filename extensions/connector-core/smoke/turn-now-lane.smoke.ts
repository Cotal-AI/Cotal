/**
 * `turn-now` on the command lane (SPEC 13.22), with a fake dispatcher and fake
 * timers. Each block is one rule: nothing starts until the stop has answered, so a stop that names no
 * turn can at worst find the turn already ended and stop nothing; the words go ahead of every queued
 * command and turn; a stop that did not take leaves the words queued, and `command-cancel` removes
 * them like any queued turn; the agent replies within its one 10 s harness bound, so a caller's
 * deadline of 11 s is enough and the 20 s a page uses is served; a key answers its first answer; and
 * every answer says how the harness takes the words. No broker and no harness.
 *
 * Run: pnpm smoke:turn-now-lane
 */
import { mock } from "node:test";
import { performance } from "node:perf_hooks";
import { AGENT_COMMAND_STATE_DETAIL, type CommandState } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { CommandRefused, createCommandLane, servedCommands, type AgentTurn, type CommandDispatcher, type CommandLane } from "../src/agent-commands.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** What `turn-now` answers when it does not refuse. */
interface TurnNowAnswer { id: string; stopped: "interrupted" | "idle" | "refused" | "unknown"; where: "started" | "taken" | "queued"; ahead?: number; as: "user" | "note" }
/** A refusal as the handler throws it. */
interface Thrown { code: string; outcome?: string; details?: unknown[] }
type Result = { ok: true; data: TurnNowAnswer } | { ok: false; error: Thrown };

let envSeq = 0;
let keySeq = 0;
const KEY = () => `now-key-${String(++keySeq).padStart(10, "0")}`;
const ctx = (args: Record<string, unknown>, o: { deadlineMs?: number; id?: string; self?: boolean } = {}) => ({
  endpoint: "agent",
  request: { id: o.id ?? `env${++envSeq}`, args, ...(o.deadlineMs !== undefined ? { deadlineMs: o.deadlineMs } : {}) },
  principal: { owner: "u_a", actor: "agent" },
  caller: o.self ? { owner: "u_a", actor: "agent", uid: "u0" } : { owner: "u_a", actor: "web", uid: "u1" },
  authority: "owner",
  receivedAtMonotonicMs: performance.now(),
  replyFits: () => true,
  signal: new AbortController().signal,
}) as never;

/** Call one handler; a lane that serves no `turn-now` is a failed cell, not a crash. */
async function call(lane: CommandLane, command: string, args: Record<string, unknown>, o?: Parameters<typeof ctx>[1]): Promise<Result> {
  const h = lane.handlers.find((x) => x.command === command);
  if (!h) return { ok: false, error: { code: `no ${command} handler` } };
  try { return { ok: true, data: (await h.handler(ctx(args, o))) as TurnNowAnswer }; } catch (e) { return { ok: false, error: e as Thrown }; }
}
const stateOf = async (lane: CommandLane, id: string): Promise<CommandState | undefined> => {
  const r = await call(lane, "command-state", { id });
  return r.ok ? (r.data as unknown as { state: CommandState }).state : undefined;
};
const now = (lane: CommandLane, text: string, o: { key?: string; deadlineMs?: number; id?: string; self?: boolean } = {}) =>
  call(lane, "turn-now", { text, key: o.key ?? KEY() }, { deadlineMs: o.deadlineMs ?? 20_000, ...(o.id ? { id: o.id } : {}), ...(o.self ? { self: true } : {}) });

type Stop = { handle: unknown; answer: (s: "interrupted" | "idle") => void; fail: (e: unknown) => void };

/** A harness with one turn running (`running` names it) and a stop the cell answers by hand. */
function harness() {
  const log: string[] = [];
  const stops: Stop[] = [];
  let running: string | undefined = "turn-1";
  const d = {
    targets: new Set(["command"]),
    async list() { return []; },
    async dispatch(c: { name: string }) { log.push(`command:${c.name}`); },
    async turn(t: AgentTurn) { log.push(`turn:${t.text}`); running = `turn-${t.text}`; },
    running: () => running,
    interrupt: (handle?: unknown) => new Promise<"interrupted" | "idle">((answer, fail) => {
      log.push(`stop:${String(handle)}`);
      stops.push({ handle, answer: (s) => { log.push(`stopped:${s}`); answer(s); }, fail });
    }),
  };
  const end = () => { log.push(`ended:${running}`); running = undefined; };
  return { d: d as unknown as CommandDispatcher, log, stops, end, setRunning: (r: string | undefined) => { running = r; } };
}

// ── T1 exactness: nothing starts until the stop has answered ──
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const p = now(lane, "mine");
  await flush();
  check("T1 the stop names the running turn's handle", h.stops.length === 1 && h.stops[0]!.handle === "turn-1", h.log);
  // The running turn ends inside the window, and the connector's idle path asks for the next item.
  h.end();
  const during = await Promise.race([lane.dispatchNext(), flush().then(() => "pending")]);
  check("T1 a take asked for while the stop is in flight starts nothing", during !== "dispatched" && !h.log.includes("turn:mine"), { during, log: h.log });
  // A stop that carries no turn id lands on nothing: the turn ended, and the owner's words never ran.
  h.stops[0]?.answer("idle");
  const r = await p;
  check("T1 the reply follows the stop's answer: stopped idle", r.ok && r.data.stopped === "idle", r);
  await lane.dispatchNext();
  const at = (s: string) => h.log.indexOf(s);
  check("T1 the words start only after the stop answered, never under it", at("stopped:idle") >= 0 && at("turn:mine") > at("stopped:idle"), h.log);
  check("T1 the stop was asked once, before the words started", h.log.filter((l) => l.startsWith("stop:")).length === 1, h.log);
}
{
  const h = harness();
  h.setRunning(undefined);
  const lane = createCommandLane(h.d, () => {});
  const r = await now(lane, "idle-words");
  await lane.dispatchNext();
  check("T1 with no turn running nothing is stopped and the answer says idle", r.ok && r.data.stopped === "idle" && h.stops.length === 0, { r, log: h.log });
  check("T1 the words start", h.log.includes("turn:idle-words") && r.ok && (await stateOf(lane, r.data.id))?.kind === "started", h.log);
}

// ── ahead of every queued command and turn ──
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  await call(lane, "turn", { text: "older" });
  await call(lane, "command", { target: "command", name: "queued-cmd" });
  const p = now(lane, "first");
  await flush();
  h.stops[0]?.answer("interrupted");
  const r = await p;
  check("ahead: an interrupted turn answers interrupted, with nothing ahead of the words", r.ok && r.data.stopped === "interrupted" && (r.data.where !== "queued" || r.data.ahead === 0), r);
  h.end();
  await lane.dispatchNext();
  check("ahead: the words start before the older turn and command", h.log.filter((l) => l.startsWith("turn:") || l.startsWith("command:"))[0] === "turn:first", h.log);
}

// ── T2 a stop that did not take: queued, and command-cancel removes it ──
const settles: [string, (s: Stop) => void][] = [
  ["refused", (s) => s.fail(new CommandRefused("failed-precondition", "the harness would not stop"))],
  ["unknown", (s) => s.fail(new Error("socket closed"))],
];
for (const [name, settle] of settles) {
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const key = KEY();
  const p = now(lane, "keep", { key });
  await flush();
  if (h.stops[0]) settle(h.stops[0]);
  const r = await p;
  check(`T2 ${name}: the answer is stopped ${name}, where queued, one ahead (the running turn)`, r.ok && r.data.stopped === name && r.data.where === "queued" && r.data.ahead === 1, r);
  if (!r.ok) continue;
  const c = await call(lane, "command-cancel", { id: r.data.id });
  check(`T2 ${name}: command-cancel removes it like any queued turn`, c.ok && same((c.data as unknown as { state: CommandState }).state, { kind: "cancelled" }), c);
  check(`T2 ${name}: command-state reads cancelled`, (await stateOf(lane, r.data.id))?.kind === "cancelled");
  h.end();
  const next = await lane.dispatchNext();
  check(`T2 ${name}: the running turn's end starts nothing of it`, next === "empty" && !h.log.includes("turn:keep"), { next, log: h.log });
  const again = await now(lane, "keep", { key });
  check(`T2 ${name}: the same key and words answer the first answer and queue nothing`, again.ok && same(again.data, r.data) && lane.queued === 0 && h.stops.length === 1, again);
}

// ── T3 the caller's deadline ──
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const r = await now(lane, "short", { deadlineMs: 10_999 });
  check("T3 under 11 s of the request's time: unavailable, not-executed", !r.ok && r.error.code === "unavailable" && r.error.outcome === "not-executed", r);
  check("T3 and nothing changed: nothing queued, no stop sent", lane.queued === 0 && h.stops.length === 0, h.log);
}
for (const deadlineMs of [11_000, 20_000, undefined]) {
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const p = call(lane, "turn-now", { text: "w", key: KEY() }, deadlineMs === undefined ? {} : { deadlineMs });
  await flush();
  await tick(9_900);
  h.stops[0]?.answer("interrupted");
  let settled = false;
  void p.then(() => { settled = true; });
  await flush();
  const r = await p;
  check(`T3 ${deadlineMs ?? "no"} ms deadline is served, and a 9.9 s stop is answered at once`, settled && r.ok && r.data.stopped === "interrupted", r);
}
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const p = now(lane, "silent", { deadlineMs: 11_000 });
  await flush();
  let settled = false;
  void p.then(() => { settled = true; });
  await tick(9_999);
  check("T3 a stop that does not answer holds the reply to the 10 s bound", h.stops.length === 1 && !settled, h.log);
  await tick(1);
  const r = await p;
  check("T3 at 10 s the answer is stopped unknown, queued, inside an 11 s deadline", r.ok && r.data.stopped === "unknown" && r.data.where === "queued", r);
}

// ── T4 `as`, the key, refusals, presence ──
{
  const h = harness();
  h.setRunning(undefined);
  const lane = createCommandLane(h.d, () => {});
  const key = KEY();
  const r = await now(lane, "said", { key });
  check("T4 every answer carries as, and it is user", r.ok && r.data.as === "user", r);
  const other = await now(lane, "other words", { key });
  check("T4 the key held for other words is refused bad-request with one key-conflict detail", !other.ok && other.error.code === "bad-request" && Array.isArray(other.error.details) && other.error.details.length === 1, other);
  const env = `env-dup-${++envSeq}`;
  const first = await now(lane, "dup", { id: env });
  const second = await now(lane, "dup", { id: env });
  check("T4 a second delivery of one envelope answers the first answer", first.ok && second.ok && same(first.data, second.data) && h.log.filter((l) => l === "turn:dup").length <= 1, { first, second });
  const self = await now(lane, "me", { self: true });
  check("T4 the agent itself is refused permission-denied", !self.ok && self.error.code === "permission-denied", self);
  const empty = await call(lane, "turn-now", { text: "", key: KEY() }, { deadlineMs: 20_000 });
  check("T4 no text and no images: bad-request", !empty.ok && empty.error.code === "bad-request", empty);
  check("T4 presence shows turnNow for a connector that names its running turn and stops it", (servedCommands(h.d) as unknown as { turnNow?: boolean }).turnNow === true, servedCommands(h.d));
  const { running: _running, ...noHandle } = h.d as unknown as Record<string, unknown>;
  check("T4 without a handle of the running turn, presence shows no turnNow", (servedCommands(noHandle as unknown as CommandDispatcher) as unknown as { turnNow?: boolean }).turnNow !== true);
  const bare = createCommandLane(noHandle as unknown as CommandDispatcher, () => {});
  const u = await now(bare, "x");
  check("T4 and turn-now is unimplemented", !u.ok && u.error.code === "unimplemented", u);
}

// ── promote an existing turn in place ──
const promote = (lane: CommandLane, id: string, key = KEY(), envelopeId?: string) =>
  call(lane, "turn-now", { id, key }, { deadlineMs: 20_000, id: envelopeId });
const queueTurn = async (lane: CommandLane, text: string) => {
  const r = await call(lane, "turn", { text });
  if (!r.ok) throw new Error(`could not queue ${text}: ${r.error.code}`);
  return r.data.id;
};
{
  const h = harness();
  h.setRunning(undefined);
  const delivered: AgentTurn[] = [];
  const admissions: string[] = [];
  let promotions = 0;
  const lane = createCommandLane({ ...h.d, images: true, turn: async (t) => { delivered.push(t); } }, () => {}, undefined, {
    admit: ({ id }) => { admissions.push(id); return true; }, state: () => {},
    reordered: () => { promotions++; }, reorderPublish: () => {}, cursor: () => promotions, canReorder: () => true,
  });
  const images = [{ mimeType: "image/png", data: "iVBORw0KGgo=" }];
  const queued = await call(lane, "turn", { text: "promote me", images });
  if (!queued.ok) throw new Error("could not queue the turn with an image");
  const id = queued.data.id;
  await queueTurn(lane, "ordinary");
  const earlier = await now(lane, "earlier turn-now");
  for (let i = 0; i < 5; i++) await queueTurn(lane, `waiting ${i}`);
  h.setRunning("turn-1");
  const pending = promote(lane, id);
  const take = lane.dispatchNext();
  const held = delivered.length === 0;
  h.stops[0]?.answer("interrupted");
  const r = await pending;
  await take;
  h.setRunning(undefined);
  const already = await promote(lane, id);
  while (lane.queued) await lane.dispatchNext();
  check("queued id: promotion at capacity keeps the id, image and read-back admission, stays behind earlier turn-now work, and stops once before dispatch",
    held && h.stops.length === 1 && h.stops[0]?.handle === "turn-1" && earlier.ok
    && r.ok && same(r.data, { id, stopped: "interrupted", where: "queued", ahead: 1, as: "user" })
    && already.ok && already.data.ahead === 1 && delivered[0]?.id === earlier.data.id
    && delivered[1]?.id === id && delivered[1].text === "promote me" && same(delivered[1].images, images)
    && delivered[2]?.text === "ordinary" && delivered.filter((t) => t.id === id).length === 1
    && admissions.length === 8 && admissions.filter((x) => x === id).length === 1 && promotions === 1,
    { r, already, delivered, admissions, log: h.log });
}
{
  const h = harness();
  let accept!: () => void;
  const dispatched: (string | undefined)[] = [];
  const lane = createCommandLane({ ...h.d, turn: (t) => {
    dispatched.push(t.id);
    return dispatched.length === 1 ? new Promise<void>((resolve) => { accept = resolve; }) : Promise.resolve();
  } }, () => {});
  const id = await queueTurn(lane, "dispatching");
  const first = await queueTurn(lane, "first waiting");
  const second = await queueTurn(lane, "second waiting");
  const cancelled = await queueTurn(lane, "cancelled");
  await call(lane, "command-cancel", { id: cancelled });
  const taking = lane.dispatchNext();
  const taken = await promote(lane, id);
  accept();
  await taking;
  const started = await promote(lane, id);
  const ended = await promote(lane, cancelled);
  const command = await call(lane, "command", { target: "command", name: "review" });
  if (!command.ok) throw new Error("could not queue a command");
  const notTurn = await promote(lane, command.data.id);
  await lane.dispatchNext();
  await lane.dispatchNext();
  check("queued id: taken, started and cancelled report their state without moving work or stopping the harness; a queued command is refused",
    ([[taken, "taken"], [started, "started"], [ended, "cancelled"]] as const).every(([r, kind]) =>
      !r.ok && r.error.code === "conflict" && r.error.outcome === "not-executed"
      && same(r.error.details, [{ kind: AGENT_COMMAND_STATE_DETAIL, state: { kind } }]))
    && !notTurn.ok && notTurn.error.code === "failed-precondition" && notTurn.error.outcome === "not-executed"
    && h.stops.length === 0 && !lane.ownerFirst && same(dispatched, [id, first, second]), { taken, started, ended, notTurn, dispatched, log: h.log });
}
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  await queueTurn(lane, "untouched");
  const r = await promote(lane, "a".repeat(26));
  check("queued id: an unknown id is not-found and not-executed", !r.ok && r.error.code === "not-found" && r.error.outcome === "not-executed"
    && h.stops.length === 0 && lane.queued === 1 && !lane.ownerFirst, r);
}
{
  const h = harness();
  const lane = createCommandLane(h.d, () => {});
  const id = await queueTurn(lane, "once");
  const other = await queueTurn(lane, "other");
  const key = KEY();
  const pending = promote(lane, id, key, "promote-replay");
  const inFlight = promote(lane, id, key);
  h.stops[0]?.answer("interrupted");
  const first = await pending;
  const concurrent = await inFlight;
  await lane.dispatchNext();
  const repeated = await promote(lane, id, key);
  const replayed = await promote(lane, other, KEY(), "promote-replay");
  const otherId = await promote(lane, other, key);
  const text = await now(lane, "once", { key });
  check("queued id: a matching key or envelope replay returns the first receipt; another item or input form cannot reuse the key",
    first.ok && [concurrent, repeated, replayed].every((r) => r.ok && same(r.data, first.data)) && h.stops.length === 1 && lane.queued === 1
    && [otherId, text].every((r) => !r.ok && r.error.code === "bad-request" && r.error.outcome === "not-executed"
      && same(r.error.details, [{ kind: "ai.cotal.agent.turn-now-key-conflict", heldId: id }])), { first, concurrent, repeated, replayed, otherId, text });
}
{
  const h = harness();
  h.setRunning(undefined);
  const lane = createCommandLane(h.d, () => {});
  const id = await queueTurn(lane, "original");
  const r = await call(lane, "turn-now", { id, text: "other words", key: KEY() });
  check("queued id: id with text is bad-request and not-executed", !r.ok && r.error.code === "bad-request" && r.error.outcome === "not-executed"
    && lane.queued === 1 && !lane.ownerFirst && h.stops.length === 0, r);
}

const sent = (h: ReturnType<typeof harness>) => h.log.filter((line) => line.startsWith("turn:"));

// What a harness has to do before a turn, such as taking a changed skill list, happens while the next
// entry is still queued: a Stop finds no turn, and the sender can take the entry back.
{
  const h = harness();
  h.setRunning(undefined);
  let ready!: () => void;
  let asked = 0;
  const lane = createCommandLane({ ...h.d, prepare: () => { asked++; return new Promise<void>((resolve) => { ready = resolve; }); } }, () => {});
  const first = await queueTurn(lane, "first");
  const second = await queueTurn(lane, "second");
  const taking = lane.dispatchNext();
  await flush();
  check("prepare: the entry stays queued and nothing is handed over while the harness gets ready",
    asked === 1 && sent(h).length === 0 && (await stateOf(lane, first))?.kind === "queued");
  const stopping = call(lane, "interrupt", {});
  await flush();
  h.stops.at(-1)?.answer("idle");
  const stopped = await stopping;
  check("prepare: a Stop answers idle and leaves the entry queued", stopped.ok && (stopped.data as unknown as { state: string }).state === "idle"
    && (await stateOf(lane, first))?.kind === "queued", stopped);
  const cancelled = await call(lane, "command-cancel", { id: first });
  ready();
  const outcome = await taking;
  check("prepare: an entry cancelled meanwhile is never handed over, and the lane says look again", cancelled.ok && outcome === "busy" && sent(h).length === 0, { outcome, log: h.log });
  const next = lane.dispatchNext();
  await flush();
  ready();
  await next;
  check("prepare: the next entry then goes out as usual", asked === 2 && sent(h).length === 1 && (await stateOf(lane, second))?.kind === "started", h.log);
}
{
  const h = harness();
  h.setRunning(undefined);
  const lane = createCommandLane({ ...h.d, prepare: () => undefined }, () => {});
  const id = await queueTurn(lane, "at once");
  const taking = lane.dispatchNext();
  check("prepare: with nothing to wait for, the entry is taken before the call returns", lane.queued === 0);
  await taking;
  check("prepare: and it goes out", sent(h).length === 1 && (await stateOf(lane, id))?.kind === "started", h.log);
}

// ── an agent that agreed to sleep: a repeat is answered, new words are not taken ──
{
  const h = harness();
  h.setRunning(undefined);
  let asleep = false;
  const lane = createCommandLane(h.d, () => {}, undefined, undefined, () => asleep);
  const key = KEY();
  const first = await now(lane, "before", { key });
  const waiting = await queueTurn(lane, "waiting");
  asleep = true;
  const again = await now(lane, "before", { key });
  const otherWords = await now(lane, "changed", { key });
  const fresh = await now(lane, "late");
  const moved = await promote(lane, waiting);
  check("asleep: the same key and words answer the first receipt, and other words cannot reuse the key",
    first.ok && again.ok && same(again.data, first.data) && !otherWords.ok && otherWords.error.code === "bad-request", { first, again, otherWords });
  check("asleep: new words and a queued turn are refused unavailable, not executed, and nothing moves or stops",
    [fresh, moved].every((r) => !r.ok && r.error.code === "unavailable" && r.error.outcome === "not-executed") && lane.queued === 2 && h.stops.length === 0, { fresh, moved, queued: lane.queued });
  asleep = false;
  const drain = async () => { while (lane.queued) { await lane.dispatchNext(); h.setRunning(undefined); } };
  await drain();
  // Each call holds two records, and its turn leaves the queue at once, so only the keys fill up.
  let taken = 0;
  for (; taken < 200; taken++) {
    const r = await now(lane, `fill ${taken}`);
    if (!r.ok) break;
    await drain();
  }
  const full = await now(lane, "full");
  asleep = true;
  const asleepFull = await now(lane, "full");
  check("asleep: the reason is the sleep, also where awake the held keys are the reason",
    taken > 100 && taken < 200 && lane.queued === 0 && !full.ok && full.error.code === "resource-exhausted" && String((full.error as { message?: string }).message).includes("too many turn-now keys")
    && !asleepFull.ok && asleepFull.error.code === "unavailable", { taken, queued: lane.queued, full, asleepFull });
}

finish();
