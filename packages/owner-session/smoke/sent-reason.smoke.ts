/**
 * The reason a seat gave for refusing a queued turn survives, whichever of the two reads reaches the
 * session first (SPEC 13.22): the read-back list (`sent`), whose rows carry a status and a code and no
 * message, and the seat's own state for the item (`command-state`, `sent-item`), which carries the
 * message. Over a fake transport and the real `openSession`.
 *
 * What it asks of the session:
 *  - state first: a final `command-state` read before the list ends the item shows at once, with the
 *    seat's reason, and the list ending it later changes nothing and needs no detail read. Nothing is
 *    deferred until a list arrives;
 *  - list first: the list ends the item with the generic text, and the session makes exactly one
 *    bounded `sent-item` read for it, shows it as `detail: "pending"` while that read is out and
 *    `"loaded"` once it answered, and refines the message only when the detail names the same final
 *    kind and code. A failed read ends as `"unavailable"`, which is final: it is not repeated, and
 *    nothing says another read will come. A second list or a reconnect does not read again, and an
 *    item the list ends `started` is not read at all and carries no `detail`;
 *  - a state that contradicts the outcome the list gave, from the detail or from a late
 *    `command-state`, is `detail: "conflict"`. It never changes the outcome, and the item reaches its
 *    final outcome once, so one notice is all a page has to show. A contradiction never reads
 *    `"pending"` and never reads `"loaded"` on the way.
 *
 *  - a subscriber is told when the reason is refined, every notification names the same item with the
 *    same kind and code, and a contradicting detail never reaches one: its message and its code are
 *    withheld, and the item never shows another kind;
 *  - pending is bounded: a read that never answers ends `"unavailable"` at the session's own
 *    `readDeadlineMs`, and an answer that arrives after that changes nothing;
 *  - a steer and a command the seat refused take the same path as a turn: list first makes one read
 *    for that item's id and shows the seat's reason, and a command whose `command-state` came first
 *    shows its reason at once and makes no read. A steer has no state-first case here: the seat's
 *    `command-state` looks an id up in its command queue, which does not hold a steer's id (read in
 *    cc/agent-commands.ts, not run), so a steer's state comes from the list and from `sent-item`.
 *
 * The one field is `SentItem.detail`, which is absent or exactly one of `"pending"`, `"loaded"`,
 * `"conflict"` and `"unavailable"`, so the states cannot be set together. The field name and the
 * four words are proposed, to be confirmed before product; `DETAIL` and `detailState` below are the
 * only places that name them. It is read through a cast, as steer-options.smoke.ts reads a method a
 * session may lack, so a session without it fails the cell and not the typecheck.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 16; i++) await tick(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UID = "u".repeat(26);
const Q = "q".repeat(26);
const ts = "2026-12-15T00:00:00.000Z";
const WORDS = "a valid message from the owner";
const GENERIC = "the agent refused it";
const GENERIC_UNKNOWN = "the agent does not know whether it ran";
type Any = Record<string, unknown>;

const PRECISE = { kind: "refused", code: "failed-precondition", message: "Claude Code is not ready for a turn." } as const;
const PRECISE_UNKNOWN = { kind: "unknown", code: "internal", message: "the harness failed, so the turn may have started: no answer in 30 s" } as const;

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined = at(1);
  generation = 0;
  credentialGeneration() { return this.generation; }
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (args: Record<string, unknown>) => unknown | Promise<unknown>>();
  private presenceListeners = new Set<() => void>();
  private reconnectListeners = new Set<() => void>();
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  watchReconnect(onReconnect: () => void) { this.reconnectListeners.add(onReconnect); return () => void this.reconnectListeners.delete(onReconnect); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  reconnect() { for (const l of this.reconnectListeners) l(); }
  count(command: string) { return this.calls.filter((c) => c.command === command).length; }
}

/** Presence of a seat that serves turn and the read-back list, at read-back counter `seq`. */
function at(seq: number): SeatPresence {
  return {
    status: "idle", lifecycleUid: UID, runtime: { id: "rt1" },
    agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true, steer: true },
    sent: { waiting: 0, seq },
  } as SeatPresence;
}

const STEER_ID = "s".repeat(26);
const CMD_ID = "c".repeat(26);
const RUN = { threadId: "t1", runId: "r7" };
type Kind = "turn" | "steer" | "command";
/** One list row. A row names its own kind and fields; with none it is a turn with its preview. */
const list = (seq: number, row?: Any) => ({
  runtime: { id: "rt1", startedAt: 1 }, seq, accepted: row ? 1 : 0, dropped: 0,
  items: row ? [{ id: Q, n: 1, at: ts, ...("kind" in row ? {} : { kind: "turn", preview: WORDS }), ...row }] : [],
});
const refusedRow = { status: "refused", code: "failed-precondition" };
const unknownRow = { status: "unknown" };
const startedRow = { status: "started" };
const steerRow = (seat: FakeSeat) => ({ id: STEER_ID, kind: "steer", preview: WORDS, run: RUN, key: seat.calls.find(c => c.command === "steer")!.args.key });
const commandRow = (id: string) => ({ id, kind: "command", target: "command", name: "review" });
const detailOf = (state: Any, id = Q) => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 2, id, state, text: WORDS });

interface Rig { seat: FakeSeat; s: ReturnType<typeof openSession>; emitted: Any[]; id: string; item(): Any | undefined }

/** A session over a seat that has one queued turn, `Q`, and has not listed it as ended yet. With
 *  `kind` "steer" the item is a steer the seat took and is holding (`taken`); with "command" a queued
 *  command. `deadlineMs` is the session's read deadline. */
async function rig(opts: { detail?: () => unknown; state?: Any; kind?: Kind; deadlineMs?: number } = {}): Promise<Rig> {
  const kind = opts.kind ?? "turn";
  const id = kind === "steer" ? STEER_ID : kind === "command" ? CMD_ID : Q;
  const seat = new FakeSeat();
  seat.answers.set("sent", () => list(1));
  seat.answers.set("turn", () => ({ id: Q }));
  seat.answers.set("command", () => ({ id: CMD_ID }));
  seat.answers.set("steer", () => { throw new CallRefused("the words are accepted and wait for their turn", "unavailable", "unknown", undefined, [{ kind: "ai.cotal.agent.steer-state", id: STEER_ID, state: "pending" }]); });
  if (opts.state) seat.answers.set("command-state", () => ({ state: opts.state }));
  if (opts.detail) seat.answers.set("sent-item", opts.detail);
  const s = openSession(seat, opts.deadlineMs !== undefined ? { readDeadlineMs: opts.deadlineMs } : {});
  await settle();
  if (kind === "turn") await s.turn(WORDS);
  else if (kind === "command") await s.run({ target: "command", name: "review" });
  else await s.steer(WORDS, RUN).catch(() => undefined);
  const emitted: Any[] = [];
  s.subscribe((st) => { const i = st.sent.find((x) => x.id === id); if (i) emitted.push(structuredClone(i) as unknown as Any); });
  const item = () => s.state().sent.find((x) => x.id === id) as unknown as Any | undefined;
  return { seat, s, emitted, id, item };
}

/** The seat lists the item as ended: the list moves to the next counter and is read. */
async function listEnds(r: Rig, seq: number, row: Any): Promise<void> {
  r.seat.answers.set("sent", () => list(seq, row));
  r.seat.setPresence(at(seq));
  await settle();
}

/** The proposed words of `SentItem.detail`, the one place they are named. */
const DETAIL = { pending: "pending", loaded: "loaded", conflict: "conflict", unavailable: "unavailable" } as const;
const detailState = (i: Any | undefined): unknown => i?.detail;
/** Each distinct `detail` the item showed, in order. */
const detailsSeen = (emitted: Any[]): unknown[] => {
  const out: unknown[] = [];
  for (const i of emitted) if (i.detail !== undefined && out.at(-1) !== i.detail) out.push(i.detail);
  return out;
};
/** A handler whose first call waits for `release`. */
const gated = <T>(answer: () => T) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  return { release: () => release(), answer: async () => { await gate; return answer(); } };
};

const stateOf = (i: Any | undefined): Any | undefined => i?.state as Any | undefined;
const kindCode = (st: Any | undefined) => `${String(st?.kind)}/${String(st?.code)}`;
/** Each distinct final outcome the item showed, in order: a page raises one notice per entry. */
const finals = (emitted: Any[]): string[] => {
  const out: string[] = [];
  for (const i of emitted) {
    const st = stateOf(i);
    if (st?.kind !== "refused" && st?.kind !== "unknown") continue;
    const k = kindCode(st);
    if (out.at(-1) !== k) out.push(k);
  }
  return out;
};

// ── state first: the seat's final state is visible at once, with no list ──
{
  const r = await rig({ state: PRECISE });
  await r.s.follow(Q);
  await settle();
  check("state first: a final command-state read shows at once, with no list: refused, failed-precondition, with the seat's own reason",
    kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === PRECISE.message, stateOf(r.item()));
  await listEnds(r, 2, refusedRow);
  check("state first: once the list ends it too, the item still reads the seat's own reason",
    kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === PRECISE.message, stateOf(r.item()));
  check("state first: the held reason needs no detail read", r.seat.count("sent-item") === 0, r.seat.count("sent-item"));
  check("state first: the item reaches its final outcome once", JSON.stringify(finals(r.emitted)) === JSON.stringify(["refused/failed-precondition"]), finals(r.emitted));
  r.s.close();
}

// ── list first: one bounded detail read, refined only on the same final kind and code ──
{
  const r = await rig({ detail: () => detailOf(PRECISE) });
  await listEnds(r, 2, refusedRow);
  check("list first: the item ends refused, failed-precondition", kindCode(stateOf(r.item())) === "refused/failed-precondition", stateOf(r.item()));
  check("list first: exactly one sent-item read, for that item", r.seat.count("sent-item") === 1 && r.seat.calls.find((c) => c.command === "sent-item")?.args.id === Q,
    r.seat.calls.filter((c) => c.command === "sent-item"));
  check("list first: the item carries the seat's own reason, not the generic text", stateOf(r.item())?.message === PRECISE.message, stateOf(r.item())?.message);
  check("list first: detail says the detail was read: loaded", detailState(r.item()) === DETAIL.loaded, r.item());
  check("list first: the outcome never changed and was reached once", JSON.stringify(finals(r.emitted)) === JSON.stringify(["refused/failed-precondition"]), finals(r.emitted));
  check("list first: a detail that agrees is never shown as a conflict", !detailsSeen(r.emitted).includes(DETAIL.conflict), detailsSeen(r.emitted));
  // Bounded: a second list at a later counter, a reconnect and a late command-state read it no more.
  await listEnds(r, 3, refusedRow);
  r.seat.reconnect();
  await settle();
  r.seat.answers.set("command-state", () => ({ state: PRECISE }));
  await r.s.follow(Q);
  await settle();
  check("list first: a second list, a reconnect and a late agreeing command-state make no second detail read", r.seat.count("sent-item") === 1, r.seat.count("sent-item"));
  r.s.close();
}
{
  const r = await rig({ detail: () => detailOf(PRECISE_UNKNOWN) });
  await listEnds(r, 2, unknownRow);
  check("list first, unknown: the item ends unknown and is refined to the seat's reason, once",
    kindCode(stateOf(r.item())) === "unknown/internal" && stateOf(r.item())?.message === PRECISE_UNKNOWN.message && r.seat.count("sent-item") === 1,
    { state: stateOf(r.item()), reads: r.seat.count("sent-item"), generic: GENERIC_UNKNOWN });
  r.s.close();
}
{
  const r = await rig({ detail: () => { throw new CallRefused("nothing serves that process", "unavailable", "not-executed"); } });
  await listEnds(r, 2, refusedRow);
  await listEnds(r, 3, refusedRow);
  r.seat.reconnect();
  await settle();
  check("a detail read that fails is made once and not repeated", r.seat.count("sent-item") === 1, r.seat.count("sent-item"));
  check("...and the outcome and the generic text stay", kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === GENERIC, r.item());
  check("...and detail ends unavailable, which is final: it never shows loaded", detailState(r.item()) === DETAIL.unavailable && !detailsSeen(r.emitted).includes(DETAIL.loaded), detailsSeen(r.emitted));
  check("...and unavailable implies no retry: after more lists and a reconnect it is still unavailable and was read once",
    detailState(r.item()) === DETAIL.unavailable && r.seat.count("sent-item") === 1, { detail: detailState(r.item()), reads: r.seat.count("sent-item") });
  r.s.close();
}
{
  // While the one read is out the item says pending, and a late answer then makes it loaded.
  const g = gated(() => detailOf(PRECISE));
  const r = await rig({ detail: g.answer });
  await listEnds(r, 2, refusedRow);
  check("a detail read that is out shows detail pending, with the outcome and the generic text already final",
    detailState(r.item()) === DETAIL.pending && kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === GENERIC, r.item());
  g.release();
  await settle();
  check("...and its answer makes it loaded, with the seat's reason, after pending and not before",
    JSON.stringify(detailsSeen(r.emitted)) === JSON.stringify([DETAIL.pending, DETAIL.loaded]) && stateOf(r.item())?.message === PRECISE.message, { seen: detailsSeen(r.emitted), state: stateOf(r.item()) });
  r.s.close();
}
{
  const r = await rig({ detail: () => detailOf(PRECISE) });
  await listEnds(r, 2, startedRow);
  check("an item the list ends started has no detail", detailState(r.item()) === undefined && detailsSeen(r.emitted).length === 0, detailsSeen(r.emitted));
  r.s.close();
}
{
  // Before the list or any state ends the item there is nothing to read and nothing to say.
  const r = await rig({ detail: () => detailOf(PRECISE) });
  check("a queued item shows no detail", detailState(r.item()) === undefined, r.item());
  r.s.close();
}
{
  const r = await rig({ detail: () => detailOf({ kind: "started" }) });
  await listEnds(r, 2, startedRow);
  check("an item the list ends started has no reason to read: no detail read", r.seat.count("sent-item") === 0 && stateOf(r.item())?.kind === "started", { reads: r.seat.count("sent-item"), state: stateOf(r.item()) });
  r.s.close();
}

// ── a state that contradicts the list's outcome is a conflict, never a change of outcome ──
for (const [label, wrong] of [
  ["another code", { kind: "refused", code: "not-found", message: "no command named x" }],
  ["another kind", { kind: "started" }],
] as const) {
  const r = await rig({ detail: () => detailOf(wrong) });
  await listEnds(r, 2, refusedRow);
  check(`a detail with ${label} leaves the outcome as the list gave it, refused, failed-precondition, with the generic text`,
    kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === GENERIC, stateOf(r.item()));
  check(`a detail with ${label} is shown as conflict`, detailState(r.item()) === DETAIL.conflict, r.item());
  check(`a detail with ${label} never reads loaded: it goes pending, if at all, and then conflict, never conflict then pending`,
    !detailsSeen(r.emitted).includes(DETAIL.loaded) && detailsSeen(r.emitted).at(-1) === DETAIL.conflict && detailsSeen(r.emitted).indexOf(DETAIL.pending) <= detailsSeen(r.emitted).indexOf(DETAIL.conflict),
    detailsSeen(r.emitted));
  check(`a detail with ${label} raises no second notice: one final outcome only`, JSON.stringify(finals(r.emitted)) === JSON.stringify(["refused/failed-precondition"]), finals(r.emitted));
  check(`a detail with ${label} is read once`, r.seat.count("sent-item") === 1, r.seat.count("sent-item"));
  r.s.close();
}
{
  const r = await rig({ detail: () => detailOf(PRECISE) });
  await listEnds(r, 2, refusedRow);
  r.seat.answers.set("command-state", () => ({ state: { kind: "started" } }));
  await r.s.follow(Q);
  await settle();
  check("a late command-state that contradicts the ended item changes nothing", kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === PRECISE.message, stateOf(r.item()));
  check("...and is shown as conflict, replacing loaded, and the item does not go back to pending", detailState(r.item()) === DETAIL.conflict && detailsSeen(r.emitted).at(-1) === DETAIL.conflict
    && detailsSeen(r.emitted).indexOf(DETAIL.pending) < detailsSeen(r.emitted).indexOf(DETAIL.conflict), detailsSeen(r.emitted));
  check("...and raises no second notice", JSON.stringify(finals(r.emitted)) === JSON.stringify(["refused/failed-precondition"]), finals(r.emitted));
  r.s.close();
}

// ── what a subscriber is told: the refinement is observable, the id and code never move, a contradiction is withheld ──
{
  const r = await rig({ detail: () => detailOf(PRECISE) });
  await listEnds(r, 2, refusedRow);
  const notified = r.emitted;
  const messages = notified.map((i) => stateOf(i)?.message).filter((m) => m !== undefined);
  check("a subscriber is told when the reason is refined: it saw the generic text, then the seat's reason, in that order",
    messages.indexOf(GENERIC) >= 0 && messages.indexOf(PRECISE.message) > messages.indexOf(GENERIC), messages);
  check("...and every notification names the same item with the same code and kind, so only the message and detail changed",
    notified.length > 0 && notified.every((i) => i.id === Q && i.kind === "turn" && (stateOf(i)?.kind !== "refused" || stateOf(i)?.code === "failed-precondition")),
    notified.map((i) => [i.id, i.kind, kindCode(stateOf(i))]));
  check("...and the refinement is its own notification: detail changes with the message, not before it",
    notified.every((i) => stateOf(i)?.message !== PRECISE.message || i.detail === DETAIL.loaded), notified.map((i) => [i.detail, stateOf(i)?.message]));
  r.s.close();
}
for (const [label, wrong] of [
  ["another code", { kind: "refused", code: "not-found", message: "no command named x" }],
  ["another kind", { kind: "started" }],
] as const) {
  const r = await rig({ detail: () => detailOf(wrong) });
  await listEnds(r, 2, refusedRow);
  const notified = r.emitted;
  // Every notification after the list ended the item says refused, failed-precondition and the generic text:
  // nothing of the contradicting detail (its code, its message or its kind) is in any of them.
  const ended = notified.filter((i) => stateOf(i)?.kind !== "queued");
  check(`a detail with ${label} is withheld: after the list ended the item, every notification says refused, failed-precondition, with the generic text`,
    ended.length > 0 && ended.every((i) => kindCode(stateOf(i)) === "refused/failed-precondition" && stateOf(i)?.message === GENERIC),
    ended.map((i) => [i.detail, kindCode(stateOf(i)), stateOf(i)?.message]));
  check(`a detail with ${label}: no notification shows the started kind either`, notified.every((i) => stateOf(i)?.kind !== "started"), notified.map((i) => kindCode(stateOf(i))));
  check(`a detail with ${label}: the item keeps its id and kind in every notification`, notified.every((i) => i.id === Q && i.kind === "turn"), notified.map((i) => [i.id, i.kind]));
  r.s.close();
}

// ── pending is bounded: a read that never answers ends unavailable at the session's read deadline ──
{
  const DEADLINE = 200;
  const never = gated(() => detailOf(PRECISE));
  const r = await rig({ detail: never.answer, deadlineMs: DEADLINE });
  await listEnds(r, 2, refusedRow);
  check("a read that is out shows detail pending", detailState(r.item()) === DETAIL.pending, r.item());
  await sleep(DEADLINE + 300);
  await settle();
  check("a read that never answers ends unavailable once the session's read deadline has passed", detailState(r.item()) === DETAIL.unavailable, { seen: detailsSeen(r.emitted), item: r.item() });
  check("...with the outcome and the generic text as the list gave them, so the generic text is not shown as the reason",
    kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === GENERIC && detailState(r.item()) !== DETAIL.loaded, r.item());
  check("...and the one read was not repeated", r.seat.count("sent-item") === 1, r.seat.count("sent-item"));
  never.release();
  await settle();
  check("...and a late answer after that does not change it: still unavailable, never loaded",
    detailState(r.item()) === DETAIL.unavailable && !detailsSeen(r.emitted).includes(DETAIL.loaded) && stateOf(r.item())?.message === GENERIC, { seen: detailsSeen(r.emitted), item: r.item() });
  r.s.close();
}

// ── a steer the seat took and later refused: the same list-first path ──
{
  const SEATS = "the harness did not take these words into the turn";
  const r = await rig({ kind: "steer", detail: () => detailOf({ kind: "refused", code: "failed-precondition", message: SEATS }, STEER_ID) });
  await listEnds(r, 2, { ...refusedRow, ...steerRow(r.seat) });
  check("steer: the item ends refused, failed-precondition", r.id === STEER_ID && kindCode(stateOf(r.item())) === "refused/failed-precondition", r.item());
  check("steer: exactly one sent-item read, for the steer's id", r.seat.count("sent-item") === 1 && r.seat.calls.find((c) => c.command === "sent-item")?.args.id === STEER_ID,
    r.seat.calls.filter((c) => c.command === "sent-item"));
  check("steer: the item carries the seat's reason, not the generic text", stateOf(r.item())?.message === SEATS, stateOf(r.item())?.message);
  check("steer: detail is loaded", detailState(r.item()) === DETAIL.loaded, r.item());
  r.s.close();
}
{
  const r = await rig({ kind: "steer", detail: () => detailOf({ kind: "started" }, STEER_ID) });
  await listEnds(r, 2, { ...startedRow, ...steerRow(r.seat) });
  check("steer: an item the list ends started is not read and has no detail", r.seat.count("sent-item") === 0 && stateOf(r.item())?.kind === "started" && detailState(r.item()) === undefined,
    { reads: r.seat.count("sent-item"), item: r.item() });
  r.s.close();
}

// ── a command the seat refused: list first, and state first ──
{
  const SEATS = "the command mod does not serve this session now: the mod's reader left";
  const r = await rig({ kind: "command", detail: () => detailOf({ kind: "refused", code: "failed-precondition", message: SEATS }, CMD_ID) });
  await listEnds(r, 2, { ...refusedRow, ...commandRow(CMD_ID) });
  check("command, list first: the item ends refused, failed-precondition", r.id === CMD_ID && kindCode(stateOf(r.item())) === "refused/failed-precondition", r.item());
  check("command, list first: exactly one sent-item read, for the command's id", r.seat.count("sent-item") === 1 && r.seat.calls.find((c) => c.command === "sent-item")?.args.id === CMD_ID,
    r.seat.calls.filter((c) => c.command === "sent-item"));
  check("command, list first: the item carries the seat's reason, not the generic text", stateOf(r.item())?.message === SEATS, stateOf(r.item())?.message);
  check("command, list first: detail is loaded", detailState(r.item()) === DETAIL.loaded, r.item());
  r.s.close();
}
{
  const SEATS = "the command mod does not serve this session now: the mod's reader left";
  const r = await rig({ kind: "command", state: { kind: "refused", code: "failed-precondition", message: SEATS } });
  await r.s.follow(CMD_ID);
  await settle();
  check("command, state first: a final command-state shows at once with the seat's reason, with no list",
    kindCode(stateOf(r.item())) === "refused/failed-precondition" && stateOf(r.item())?.message === SEATS, r.item());
  await listEnds(r, 2, { ...refusedRow, ...commandRow(CMD_ID) });
  check("command, state first: the list ending it later changes nothing and makes no detail read",
    stateOf(r.item())?.message === SEATS && r.seat.count("sent-item") === 0 && detailState(r.item()) === undefined, { reads: r.seat.count("sent-item"), item: r.item() });
  check("command, state first: the item reaches its final outcome once", JSON.stringify(finals(r.emitted)) === JSON.stringify(["refused/failed-precondition"]), finals(r.emitted));
  r.s.close();
}

// No queued row was ever visible. Only the matching reply can start tracking this item.
for (const kind of ["turn", "command"] as const) {
  for (const test of ["taken", "started", "cancelled", "refused", "unknown", "prior", "other kind", "process", "credential", "stale", "evicted"] as const) {
    const seat = new FakeSeat();
    const reason = test === "unknown" ? PRECISE_UNKNOWN : PRECISE;
    const status = test === "taken" || test === "started" || test === "cancelled" ? { status: test }
      : { status: reason.kind, code: reason.code };
    const command = (kind === "command") !== (test === "other kind");
    const row = command ? { ...commandRow(Q), ...status } : status;
    seat.answers.set("sent", () => list(1, test === "prior" ? row : undefined));
    seat.answers.set("sent-item", () => detailOf(reason));
    const reply = gated(() => ({ id: Q }));
    seat.answers.set(kind, reply.answer);
    const s = openSession(seat);
    await settle();
    const observed: string[] = [];
    s.subscribe(({ sent }) => { if (sent[0]) observed.push(sent[0].state.kind); });
    const send = kind === "turn" ? s.turn(WORDS) : s.run({ target: "command", name: "review" });
    seat.presenceNow = test === "process" ? { ...at(2), lifecycleUid: "v".repeat(26) } : at(2);
    seat.answers.set("sent", () => list(2, row));
    await s.refreshSent();
    check(`${kind} ${test}: first status visible only in read-back`, s.state().readBack[0]?.item.status === status.status && !observed.length);
    if (test === "process") seat.presenceNow = at(2);
    if (test === "credential") seat.generation++;
    if (test === "stale" || test === "evicted") seat.presenceNow = at(3);
    if (test === "evicted") {
      seat.answers.set("sent", () => ({ ...list(3), accepted: 1, dropped: 1 }));
      await s.refreshSent();
    }
    reply.release();
    const [result] = await Promise.allSettled([send]);
    const expected = test === "prior" ? "lost" : test === "taken" || test === "started" || test === "cancelled" || test === "refused" || test === "unknown" ? test : "queued";
    const detail = expected === "refused" || expected === "unknown";
    await settle();
    const item = s.state().sent[0];
    check(`${kind} ${test}: the reply and first notification agree with the matching status`,
      (test === "prior" ? result.status === "rejected" : result.status === "fulfilled" && result.value.id === Q && result.value.state.kind === expected) &&
      observed[0] === expected && item?.state.kind === expected, { result, observed, item });
    check(`${kind} ${test}: one write and only the owed reason read`, seat.count(kind) === 1 && s.state().sent.length === 1 &&
      seat.count("sent-item") === (detail ? 1 : 0) && (!detail || (item?.detail === "loaded" && "message" in item.state && item.state.message === reason.message)), item);
    s.close();
  }
}

// A later list must name the same steer before it can settle the receipt or fetch a reason.
for (const test of ["key", "thread", "run", "kind", "lifecycle", "runtime"]) {
  const r = await rig({ kind: "steer", detail: () => detailOf(PRECISE, STEER_ID) });
  const row = steerRow(r.seat);
  const run = { threadId: test === "thread" ? "other" : RUN.threadId, runId: test === "run" ? "other" : RUN.runId };
  const other = test === "kind" ? { id: STEER_ID, kind: "turn", preview: WORDS }
    : { ...row, key: test === "key" ? "k".repeat(20) : row.key, run };
  const runtime = { id: test === "runtime" ? "rt2" : "rt1", startedAt: 1 };
  r.seat.answers.set("sent", () => ({ ...list(2, { ...other, ...refusedRow }), runtime }));
  r.seat.setPresence({ ...at(2), runtime, lifecycleUid: test === "lifecycle" ? "v".repeat(26) : UID });
  await settle();
  check(`${test}: the conflicting row arrived`, r.s.state().readBack.some(x => x.kept && x.item.id === STEER_ID && x.item.status === "refused"));
  check(`${test}: the original steer stays taken without a reason read or resend`, stateOf(r.item())?.kind === "taken" &&
    r.seat.count("sent-item") === 0 && r.seat.count("command-state") === 0 && r.seat.count("steer") === 1, r.item());
  r.s.close();
}

// The list can settle a steer before the call reports that it was pending.
for (const test of ["started", "refused", "unknown", "key", "thread", "run", "process", "credential", "stale", "evicted"] as const) {
  const seat = new FakeSeat();
  seat.answers.set("sent", () => list(1));
  let reject!: (e: Error) => void;
  const pending = new Promise<never>((_, fail) => { reject = fail; });
  seat.answers.set("steer", () => pending);
  const reason = test === "unknown" ? PRECISE_UNKNOWN : PRECISE;
  seat.answers.set("sent-item", () => detailOf(reason, STEER_ID));
  const s = openSession(seat);
  await settle();
  const send = s.steer(WORDS, RUN).catch((e: unknown) => e);
  const key = seat.calls.find((c) => c.command === "steer")!.args.key;
  const run = { threadId: test === "thread" ? "other" : RUN.threadId, runId: test === "run" ? "other" : RUN.runId };
  const state = test === "started" ? startedRow : test === "unknown" ? { ...unknownRow, code: "internal" } : refusedRow;
  seat.answers.set("sent", () => list(2, { ...steerRow(seat), key: test === "key" ? "k".repeat(20) : key, run, ...state }));
  seat.presenceNow = test === "process" ? { ...at(2), lifecycleUid: "v".repeat(26) } : at(2);
  await s.refreshSent();
  check(`${test}: a valid steer row arrived before the reply`, s.state().readBack.some((r) => r.kept && r.item.id === STEER_ID), s.state().readBack);
  if (test === "process") seat.presenceNow = at(2); // Only the list came from the other lifecycle.
  if (test === "credential") seat.generation++;
  if (test === "stale" || test === "evicted") {
    seat.presenceNow = at(3);
    seat.answers.set("sent", () => {
      if (test === "stale") throw new Error("offline");
      return { ...list(3), accepted: 1, dropped: 1 };
    });
    await s.refreshSent();
  }
  const refusal = new CallRefused("pending", "unavailable", "unknown", { uid: UID, runtimeId: "rt1" },
    [{ kind: "ai.cotal.agent.steer-state", id: STEER_ID, state: "pending" }]);
  reject(refusal);
  const error = await send;
  const expected = test === "started" || test === "refused" || test === "unknown" ? test : "taken";
  const receipt = s.state().sent[0];
  check(`${test}: the pending exception keeps the matching receipt at its latest state`, error === refusal &&
    receipt?.id === STEER_ID && receipt.steer?.key === key && receipt.state.kind === expected, receipt);
  await settle();
  const item = s.state().sent[0];
  const detail = expected === "refused" || expected === "unknown";
  check(`${test}: one write and only the owed reason read`, seat.count("steer") === 1 && s.state().sent.length === 1 &&
    seat.count("sent-item") === (detail ? 1 : 0) && (!detail || (item?.detail === "loaded" && "message" in item.state && item.state.message === reason.message)), item);
  s.close();
}

finish();
