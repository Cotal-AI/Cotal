/**
 * What a steer leaves in the read-back store (SPEC 13.22 `sent`, `sent-item`), over the real steer lane
 * and the real store, with the real pinned output contracts and no broker. The lane tells the store
 * each steer it handed over and each state it settled into, as the command lane does for a turn.
 *
 * Covered: a steer handed over is a row at once, kind steer, status taken and never queued, with its
 * words as the preview, its key and its run, and the list validates against the pinned contract; the
 * row's id is the one the lane answered; a settle moves the row (appended to started, dropped to
 * refused with failed-precondition, a lost connector to unknown) and moves `seq` once, which is what a
 * page watches; `sent-item` still returns the words of a dropped steer; a repeat and a second delivery
 * add no row and no step; a steer refused before its hand-over leaves no row; at most 5 steers wait at
 * once, as many as the reserve holds steps for, and the sixth is refused without binding its key; an
 * unauthenticated mesh keeps no row and the steer still answers pending; and admission stops, with
 * every admitted steer settled, before the reserve is touched. Words the connector names when they
 * are appended give the row's `run` that `messageId`, early or late, and the row takes no other run:
 * not another run's, not one without a message, and not a second message. Steers still waiting when
 * admission stops each settle and take their message inside the bound.
 *
 * Run: pnpm smoke:steer-sent
 */
import { mock } from "node:test";
import { AGENT_CONTRACTS, type EpPrincipalServeContext, type SentItemOutput, type SentOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { SENT_SEQ_RESERVE, createSentStore } from "../src/sent-store.js";
import { STEER_HANDOVER_MS, SteerLane, type DisplayedRun, type SteerAnswer } from "../src/steer-lane.js";
import { isPending, pendingFake, pendingId } from "./_steer-pending.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const now = () => Date.now();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const RUN: DisplayedRun = { threadId: "t", runId: "run-a" };
const BAD: DisplayedRun = { threadId: "t", runId: "run-b" };
let seq = 0;
const KEY = () => `sent-key-${String(++seq).padStart(12, "0")}`;
const ENV = () => `env-${++seq}`;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
let ids = 0;
/** 26 base32 characters, a different one for each of the first 17,576 calls. */
const mint = () => {
  const n = ++ids;
  return `${"a".repeat(23)}${LETTERS[Math.floor(n / 676) % 26]}${LETTERS[Math.floor(n / 26) % 26]}${LETTERS[n % 26]}`;
};
const enc = new TextEncoder();
const ECHO = "E".repeat(64);
const encoded = (data: unknown): number => enc.encode(JSON.stringify({ v: 1, id: ECHO, ok: true, data })).length;
const ctx = (args: Record<string, unknown>) => ({
  request: { args, id: ECHO }, principal: { owner: "u_a", actor: "agent", uid: "u0000000000000000000000000", runtimeId: "rt1" }, caller: { owner: "u_a", actor: "web", uid: "u1" },
  replyFits: (data: unknown, c: number) => encoded(data) <= c,
}) as unknown as EpPrincipalServeContext;
const handler = (handlers: { command: string; handler: (c: EpPrincipalServeContext) => unknown }[], name: string) => handlers.find((h) => h.command === name)!.handler;
const valid = (command: "sent" | "sent-item", data: unknown): boolean => AGENT_CONTRACTS[command].output.validate(JSON.parse(JSON.stringify(data)));
const code = (a: SteerAnswer): string => (a.ok ? `ok/${a.delivered}` : `${a.code}/${a.outcome}`);

/** A store, and a lane that tells it through `observer`, over a dispatcher that holds each steer's
 *  words as pending. */
function seat(o: { authed?: boolean; seqMax?: number; slow?: boolean } = {}) {
  const changes: number[] = [];
  const store = createSentStore({ authed: o.authed ?? true, seqMax: o.seqMax, changed: (n) => changes.push(n.seq) });
  const raw = new SteerLane<string>({ now, mintId: mint, observer: store } as ConstructorParameters<typeof SteerLane<string>>[0]);
  const fake = pendingFake("run-a", o.slow);
  const l = raw.attach(fake.dispatcher);
  const steer = (key: string, text: string, run: DisplayedRun = RUN, envelopeId = ENV()) => l.steer({ key, text, run, envelopeId }, { deadlineMs: 25_000, receivedAt: now() });
  const list = async () => (await handler(store.handlers, "sent")(ctx({}))) as SentOutput;
  /** The detail of `id`, or undefined when the store keeps no such item. */
  const detail = async (id: string | undefined): Promise<SentItemOutput | undefined> => {
    try { return (await handler(store.handlers, "sent-item")(ctx({ id }))) as SentItemOutput; } catch { return undefined; }
  };
  return { ...fake, store, changes, steer, list, detail };
}
type Seat = ReturnType<typeof seat>;
type Row = { id: string; kind: string; status: string; code?: string; preview?: string; key?: string; run?: unknown };
const rows = async (s: Seat): Promise<Row[]> => (await s.list()).items as unknown as Row[];

// ── admitted at the hand-over ──
{
  const s = seat();
  const key = KEY();
  const first = await s.steer(key, "use tabs");
  const [row] = await rows(s);
  check("a steer handed over is a row at once: kind steer, status taken, never queued", row?.kind === "steer" && row.status === "taken", row);
  check("the row carries the words as its preview, the key and the run", row?.preview === "use tabs" && row.key === key && JSON.stringify(row.run) === JSON.stringify(RUN), row);
  check("the row's id is the id the lane answered", row?.id === pendingId(first) && isPending(first), { row, first });
  check("the list validates against the pinned sent contract", valid("sent", await s.list()), AGENT_CONTRACTS.sent.output.validate.errors);
  check("a steer never counts as waiting, only the seq moves", s.store.presence().waiting === 0 && s.store.presence().seq >= 1, s.store.presence());
}

// ── what a settle changes ──
{
  const s = seat();
  await s.steer(KEY(), "use tabs");
  const before = s.store.presence().seq;
  const changed = s.changes.length;
  s.gates[0]!.settle("appended");
  await flush();
  const [row] = await rows(s);
  check("appended: the row reads started", row?.status === "started" && row.code === undefined, row);
  check("a settle moves seq once and tells the watcher once: the revision a page watches", s.store.presence().seq === before + 1 && s.changes.length === changed + 1, { before, now: s.store.presence().seq, changes: s.changes });
  check("the list still validates", valid("sent", await s.list()));
}
{
  const s = seat();
  await s.steer(KEY(), "use tabs");
  const before = s.store.presence().seq;
  s.gates[0]!.settle("appended", "row-1#0");
  await flush();
  const [row] = await rows(s);
  check("appended with the words' message: the row reads started and its run names that message", row?.status === "started" && JSON.stringify(row.run) === JSON.stringify({ ...RUN, messageId: "row-1#0" }), row);
  check("the message and the settle are two steps", s.store.presence().seq === before + 2, { before, now: s.store.presence().seq });
  check("the list validates with the message", valid("sent", await s.list()), AGENT_CONTRACTS.sent.output.validate.errors);
  const at = s.store.presence().seq;
  s.store.run(row!.id, { ...RUN, messageId: "row-2#0" });
  s.store.run(row!.id, { ...BAD, messageId: "row-1#0" });
  s.store.run(row!.id, RUN);
  const [again] = await rows(s);
  check("the row takes no second message, no other run and no run without a message", JSON.stringify(again?.run) === JSON.stringify({ ...RUN, messageId: "row-1#0" }) && s.store.presence().seq === at, { run: again?.run, at, now: s.store.presence().seq });
}
{
  const s = seat();
  await s.steer(KEY(), "use tabs");
  const [row] = await rows(s);
  s.store.run(row!.id, { ...BAD, messageId: "row-1#0" });
  s.store.run(row!.id, RUN);
  const [after] = await rows(s);
  check("a waiting steer's row takes no other run and no run without a message", JSON.stringify(after?.run) === JSON.stringify(RUN), after);
}
{
  const s = seat();
  const first = await s.steer(KEY(), "use tabs, not spaces");
  s.gates[0]!.settle("dropped");
  await flush();
  const [row] = await rows(s);
  check("dropped: the row reads refused with failed-precondition", row?.status === "refused" && row.code === "failed-precondition", row);
  const d = await s.detail(pendingId(first));
  check("sent-item returns the words of the dropped steer, so the owner can send them again", d !== undefined && d.text === "use tabs, not spaces" && d.state.kind === "refused" && valid("sent-item", d), d);
}
{
  const s = seat();
  await s.steer(KEY(), "use tabs");
  s.gates[0]!.fail(new Error("the reader left"));
  await flush();
  const [row] = await rows(s);
  check("a connector that lost its way to the harness: the row reads unknown, code internal", row?.status === "unknown" && row.code === "internal", row);
}

// ── a settle that comes after the lane already answered unknown ──
// The connector takes its time to say its words are in its list, so the 10 s bound answers unknown first.
// The key keeps that first answer, but the store's row is the owner's record of what became of the
// words, so it follows what the connector learns afterwards.
for (const [settle, status, refusal] of [["appended", "started", undefined], ["dropped", "refused", "failed-precondition"]] as const) {
  const s = seat({ slow: true });
  const key = KEY();
  const first = s.steer(key, "use tabs");
  mock.timers.tick(STEER_HANDOVER_MS);
  await flush();
  const answered = await first;
  const [early] = await rows(s);
  check(`late ${settle}: the bound answers internal/unknown and the row reads unknown`, code(answered) === "internal/unknown" && early?.status === "unknown", { answered, early });
  s.releases[0]!();
  await flush();
  const seq = (await s.list()).seq;
  s.gates[0]!.settle(settle);
  await flush();
  const [late] = await rows(s);
  check(`late ${settle}: the row follows what the connector learned, ${status}${refusal ? ` with ${refusal}` : ""}`, late?.status === status && late.code === refusal, late);
  check(`late ${settle}: the store's seq moves once, so a page reads the list again`, (await s.list()).seq === seq + 1, { before: seq, after: (await s.list()).seq });
  const repeat = await s.steer(key, "use tabs");
  check(`late ${settle}: the key keeps its first answer, unknown`, !repeat.ok && code(repeat) === "internal/not-executed" && (repeat.detail as { state?: string } | undefined)?.state === "unknown", repeat);
  check(`late ${settle}: the words stay readable`, (await s.detail(late?.id))?.text === "use tabs");
}
{
  const s = seat({ slow: true });
  const first = s.steer(KEY(), "use tabs");
  mock.timers.tick(STEER_HANDOVER_MS);
  await flush();
  await first;
  s.releases[0]!();
  await flush();
  s.gates[0]!.settle("appended", "row-9#0");
  await flush();
  const [row] = await rows(s);
  check("late appended with the words' message: the row reads started and names that message", row?.status === "started" && JSON.stringify(row.run) === JSON.stringify({ ...RUN, messageId: "row-9#0" }), row);
}
{
  const s = seat({ slow: true });
  const first = s.steer(KEY(), "use tabs");
  mock.timers.tick(STEER_HANDOVER_MS);
  await flush();
  await first;
  s.releases[0]!();
  await flush();
  const seq = (await s.list()).seq;
  s.gates[0]!.fail(new Error("the reader left"));
  await flush();
  const [row] = await rows(s);
  check("late and failed: a connector that cannot tell leaves the row unknown and moves nothing", row?.status === "unknown" && (await s.list()).seq === seq, { row, seq });
}

// ── repeats and refusals ──
{
  const s = seat();
  const key = KEY();
  await s.steer(key, "use tabs", RUN, "env-first");
  const at = await s.list();
  await s.steer(key, "use tabs");
  await s.steer(key, "use tabs", RUN, "env-first");
  const after = await s.list();
  check("a repeat and a second delivery add no row and no step", after.items.length === 1 && after.seq === at.seq && after.accepted === at.accepted, { at: at.seq, after: after.seq });
  await s.steer(KEY(), "words", BAD);
  check("a steer refused before its hand-over leaves no row", (await s.list()).accepted === at.accepted);
}

// ── the room waiting steers may take ──
// The reserve (SENT_SEQ_RESERVE) already holds two steps for each of 5 steers, so 5 is the number of
// steers that may wait in the store at once. A sixth is refused before its key is bound.
const PENDING_MAX = 5;
{
  const s = seat();
  const answers: SteerAnswer[] = [];
  for (let i = 0; i < PENDING_MAX; i++) answers.push(await s.steer(KEY(), `w${i}`));
  check(`${PENDING_MAX} steers may wait at once`, answers.every((a) => isPending(a)) && (await s.list()).items.length === PENDING_MAX, answers.map(code));
  const key = KEY();
  const over = await s.steer(key, "one too many");
  check("the next is refused resource-exhausted, not executed, and leaves no row", code(over) === "resource-exhausted/not-executed" && (await s.list()).items.length === PENDING_MAX && s.calls.length === PENDING_MAX, over);
  s.gates[0]!.settle("appended");
  await flush();
  const later = await s.steer(key, "one too many");
  check("that refusal bound no key: once a steer settled, the same key is handed over", isPending(later), later);
  check("settled rows are not waiting: the store holds 6 rows, 1 started", (await rows(s)).filter((r) => r.status === "started").length === 1 && (await s.list()).items.length === PENDING_MAX + 1);
}

// ── an unauthenticated mesh ──
{
  const s = seat({ authed: false });
  const first = await s.steer(KEY(), "use tabs");
  check("an unauthenticated mesh keeps no row, and the steer still answers pending", isPending(first) && !s.store.serves, first);
  let refused = "";
  try { await handler(s.store.handlers, "sent")(ctx({})); } catch (e) { refused = `${(e as { code?: string }).code}/${(e as { outcome?: string }).outcome}`; }
  check("and sent answers unimplemented, not executed", refused === "unimplemented/not-executed", refused);
}

// ── the reserve ──
{
  const SEQ_MAX = SENT_SEQ_RESERVE + 40;
  const s = seat({ seqMax: SEQ_MAX });
  let refused: SteerAnswer | undefined;
  // Each steer settles before the next, so the number waiting is never what refuses one.
  for (let i = 0; i < 100 && !refused; i++) {
    const a = await s.steer(KEY(), `w${i}`);
    if (!isPending(a)) { refused = a; break; }
    s.gates[i]!.settle("appended");
    await flush();
  }
  const end = await s.list();
  check("admission stops before the reserve is touched: the next steer is refused resource-exhausted, not executed", refused !== undefined && code(refused) === "resource-exhausted/not-executed" && end.seq + SENT_SEQ_RESERVE <= SEQ_MAX + 1, { refused, seq: end.seq });
  check("every steer admitted before it settled inside the bound", end.items.length > 0 && end.items.every((x) => x.status === "started") && end.seq <= SEQ_MAX, { seq: end.seq, rows: end.items.length });
  check("the refused steer was never handed over", s.calls.length === end.items.length, { calls: s.calls.length, rows: end.items.length });
}
{
  // Steers still wait when admission stops. Each still settles and takes its message, inside the two
  // steps the reserve keeps for each of them.
  const SEQ_MAX = SENT_SEQ_RESERVE + 40;
  const s = seat({ seqMax: SEQ_MAX });
  const waiting: number[] = [];
  let refused: SteerAnswer | undefined;
  for (let i = 0; i < 100 && !refused; i++) {
    if (waiting.length === PENDING_MAX) { const g = waiting.shift()!; s.gates[g]!.settle("appended", `row-${g}#0`); await flush(); }
    const a = await s.steer(KEY(), `w${i}`);
    if (isPending(a)) waiting.push(i);
    else refused = a;
  }
  const left = waiting.length;
  for (const g of waiting) s.gates[g]!.settle("appended", `row-${g}#0`);
  await flush();
  const end = await s.list();
  const items = end.items as unknown as Row[];
  check("the store stopped admission with steers still waiting", refused !== undefined && code(refused) === "resource-exhausted/not-executed" && left > 0, { refused, left });
  check("in the reserve, every waiting steer settles and names its message, inside the bound", items.every((x) => x.status === "started" && (x.run as { messageId?: string } | undefined)?.messageId !== undefined) && end.seq <= SEQ_MAX, { seq: end.seq, rows: items.length });
}

finish();
