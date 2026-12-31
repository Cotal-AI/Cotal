/**
 * A steer whose words wait in the connector's own list (SPEC 13.22 `steer`), against a fake dispatcher
 * with fake timers and no broker. The dispatcher's `steer` resolves `{ pending }` when the words are in
 * its list and not yet in the harness's turn, and `pending` settles `appended` (the harness has the row)
 * or `dropped` (the turn ended first), or rejects (the connector lost its way to the harness).
 *
 * Covered: the first request answers `pending` and frees the one hand-over slot, so a second steer is
 * handed over while the first waits; a repeat under the key, a second delivery of the first envelope and
 * other words under the key read the state the steer is in; `appended` reads delivered, `dropped` reads
 * refused with failed-precondition, a settle that fails reads unknown and never delivered; at most 5
 * steers wait at once, the sixth is refused before it is handed over, and each way a waiting steer
 * ends (the turn ends, the words are accepted, the reader leaves, the feed closes) frees its place;
 * and a key whose words are pending is never dropped, and is held for its tail from the moment it settles.
 *
 * Run: pnpm smoke:steer-pending
 */
import { mock } from "node:test";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  STEER_KEY_CONFLICT_DETAIL, STEER_KEY_TAIL_MS, STEER_PENDING_MAX, SteerLane, type DisplayedRun, type SteerAnswer, type SteerAttachment,
} from "../src/steer-lane.js";
import { isPending, pendingFake, pendingId } from "./_steer-pending.js";

const { check, finish } = createSuite();
mock.timers.enable({ apis: ["setTimeout", "Date"] });
const now = () => Date.now();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tick = async (ms: number) => { mock.timers.tick(ms); await flush(); };

const RUN: DisplayedRun = { threadId: "t", runId: "run-a" };
let seq = 0;
const KEY = () => `pend-key-${String(++seq).padStart(12, "0")}`;
const ENV = () => `env${++seq}`;
const budget = () => ({ deadlineMs: 25_000, receivedAt: now() });
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
let ids = 0;
const mint = () => `id${"a".repeat(22)}${LETTERS[Math.floor(++ids / 26) % 26]}${LETTERS[ids % 26]}`;

const open = (d: ReturnType<typeof pendingFake>["dispatcher"]) => {
  const raw = new SteerLane<string>({ now, mintId: mint });
  const l: SteerAttachment<string> = raw.attach(d);
  return { l, raw };
};
const steer = (l: SteerAttachment<string>, key: string, text = "words", envelopeId = ENV()): Promise<SteerAnswer> =>
  l.steer({ key, text, run: RUN, envelopeId }, budget());
const code = (a: SteerAnswer): string => (a.ok ? `ok/${a.delivered}` : `${a.code}/${a.outcome}`);
const stateOf = (a: SteerAnswer): string | undefined => (!a.ok ? (a.detail as { state?: string } | undefined)?.state : undefined);

// ── the first request ──
{
  const { dispatcher, calls } = pendingFake();
  const { l, raw } = open(dispatcher);
  const first = await steer(l, KEY());
  check("words in the connector's list answer pending: unavailable, outcome unknown, one steer-state pending", isPending(first), first);
  check("the answer names the steer's id", /^[a-z2-7]{26}$/.test(pendingId(first) ?? ""), first);
  check("the one hand-over slot is free again", raw.busy === false);
  const second = await steer(l, KEY(), "more words");
  check("a second steer is handed over while the first waits, and is pending too", isPending(second) && calls.length === 2 && pendingId(second) !== pendingId(first), { second, calls });
}

// ── repeats while pending, then settled ──
{
  const { dispatcher, gates, calls } = pendingFake();
  const { l } = open(dispatcher);
  const k = KEY();
  const env = ENV();
  const first = await steer(l, k, "words", env);
  const repeat = await steer(l, k);
  check("a repeat under the key while it waits reads pending, not executed, and hands nothing over", isPending(repeat, "not-executed") && pendingId(repeat) === pendingId(first) && calls.length === 1, repeat);
  const again = await steer(l, k, "words", env);
  check("a second delivery of the first request answers what the first answered", JSON.stringify(again) === JSON.stringify(first), { first, again });
  const other = await steer(l, k, "other words");
  check("other words under a pending key are a key conflict naming the pending state", !other.ok && other.detail?.kind === STEER_KEY_CONFLICT_DETAIL && (other.detail as { heldState?: string }).heldState === "pending", other);
  gates[0]!.settle("appended");
  await flush();
  const settled = await steer(l, k);
  check("once the harness has the row, a repeat reads delivered, with the same id", settled.ok && settled.id === pendingId(first) && settled.delivered === "running-turn" && calls.length === 1, settled);
  check("a second delivery of the first request still answers its first answer", JSON.stringify(await steer(l, k, "words", env)) === JSON.stringify(first));
}
{
  const { dispatcher, gates, calls } = pendingFake();
  const { l } = open(dispatcher);
  const k = KEY();
  const first = await steer(l, k);
  gates[0]!.settle("dropped");
  await flush();
  const r = await steer(l, k);
  check("when the turn ended first, a repeat reads refused: failed-precondition, not executed, steer-state refused", !r.ok && code(r) === "failed-precondition/not-executed" && stateOf(r) === "refused" && (r.detail as { code?: string }).code === "failed-precondition" && pendingId(first) === (r.detail as { id?: string }).id, r);
  check("and nothing was handed over again", calls.length === 1);
}
{
  const { dispatcher, gates } = pendingFake();
  const { l } = open(dispatcher);
  const k = KEY();
  await steer(l, k);
  gates[0]!.fail(new Error("the reader left"));
  await flush();
  const r = await steer(l, k);
  check("when the connector lost its way to the harness, a repeat reads unknown and never delivered", !r.ok && code(r) === "internal/not-executed" && stateOf(r) === "unknown", r);
}

// ── a pending slot is taken until the steer ends, and every ending frees it ──
// The lane holds at most 5 steers whose words wait in a connector's list. The lane sees only what the
// connector's promise does: the turn ending is the mod settling dropped, and the reader leaving or the
// feed closing is the promise rejecting. The Claude Code smokes pin that the feed rejects a parked
// request in both cases (command-dispatcher: the reader leaving; command-socket: the feed closing). So
// each ending below is the settle the suite makes, with the message the feed gives for it.
type Gate = { settle(o: "appended" | "dropped"): void; fail(e: unknown): void };
for (const [ending, end] of [
  ["the turn ends and the connector settles dropped", (g: Gate) => g.settle("dropped")],
  ["the words are accepted and the connector settles appended", (g: Gate) => g.settle("appended")],
  ["the reader leaves, so the connector's promise rejects", (g: Gate) => g.fail(new Error("the command mod's reader disconnected before it answered"))],
  ["the feed closes, so the connector's promise rejects", (g: Gate) => g.fail(new Error("the command feed closed"))],
] as const) {
  const { dispatcher, gates, calls } = pendingFake();
  const { l } = open(dispatcher);
  for (let i = 0; i < STEER_PENDING_MAX; i++) await steer(l, KEY(), `w${i}`);
  const full = await steer(l, KEY(), "one too many");
  check(`${ending}: with ${STEER_PENDING_MAX} steers waiting, the next is refused resource-exhausted, not executed, and handed to nobody`, code(full) === "resource-exhausted/not-executed" && calls.length === STEER_PENDING_MAX, { full, calls: calls.length });
  end(gates[0]!);
  await flush();
  const after = await steer(l, KEY(), "now there is room");
  check(`${ending}: the slot is free, and the next steer waits in it`, isPending(after) && calls.length === STEER_PENDING_MAX + 1, { after, calls: calls.length });
}

// ── the key's hold ──
{
  const { dispatcher, gates } = pendingFake();
  const { l, raw } = open(dispatcher);
  await steer(l, KEY());
  await tick(STEER_KEY_TAIL_MS * 3);
  check("a key whose words are pending is held however long it waits", raw.held === 1, raw.held);
  gates[0]!.settle("appended");
  await flush();
  await tick(STEER_KEY_TAIL_MS - 1);
  check("a settled key is held until 60 s after it settled", raw.held === 1, raw.held);
  await tick(1);
  check("and then dropped", raw.held === 0, raw.held);
}

finish();
