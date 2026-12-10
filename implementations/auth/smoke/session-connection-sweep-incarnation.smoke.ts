/**
 * The session connection sweep against a synthetic auth stream: no broker, the real
 * `startSessionConnectionSweep` over a stubbed stream manager and key-value store. A receipt the
 * stub holds has a malformed key, so reading it makes the sweep quarantine it; a purge of that key
 * is the proof that the walk reached the receipt.
 *
 * Cells: a stream replaced, or its sequence moved backwards, while an earlier bounded page stopped
 * at a cursor beyond a receipt of the new stream; a failed position read, which neither stops the
 * ordinary walk nor counts as an empty pass; and unrelated writes in one stream, which must not
 * restart a scan that is still paging.
 *
 * Run: tsx implementations/auth/smoke/session-connection-sweep-incarnation.smoke.ts
 */
import { setTimeout as delay } from "node:timers/promises";
import type { JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import { epAuthBucket } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startSessionConnectionSweep } from "../src/session-connections.js";

const SPACE = "stub", SUBJECT_PREFIX = `$KV.${epAuthBucket(SPACE)}.`, RECEIPT = "sessionconn.receipt", PAGE = 64;
const { check, finish } = createSuite();

interface Msg { seq: number; key: string; marker: boolean }
interface Stream { created: string; lastSeq: number; msgs: Msg[] }

const markers = (n: number): Msg[] => Array.from({ length: n }, (_, i) => ({ seq: i + 1, key: `sessionconn.m${i + 1}`, marker: true }));

function fakeStream(initial: Stream) {
  const w = { stream: initial, failInfo: false, infos: 0, seqs: [] as number[], purged: [] as string[],
    afterRead: undefined as undefined | ((reads: number) => void), onInfo: undefined as undefined | (() => void) };
  const jsm = { streams: {
    info: async () => {
      w.infos++;
      w.onInfo?.();
      if (w.failInfo) throw new Error("stub: stream info unavailable");
      return { created: w.stream.created, state: { last_seq: w.stream.lastSeq } };
    },
    getMessage: async (_stream: string, query: { seq: number }) => {
      w.seqs.push(query.seq);
      const m = w.stream.msgs.filter((x) => x.seq >= query.seq).sort((a, b) => a.seq - b.seq)[0];
      const out = m && { seq: m.seq, subject: `${SUBJECT_PREFIX}${m.key}`,
        header: { get: (name: string) => (m.marker && name === "KV-Operation" ? "PURGE" : undefined) },
        json: () => { throw new Error("stub: not json"); } };
      w.afterRead?.(w.seqs.length);
      return out ?? null;
    },
  } } as unknown as JetStreamManager;
  const kv = { purge: async (key: string) => {
    w.purged.push(key);
    w.stream.msgs = w.stream.msgs.filter((m) => m.key !== key);
    w.stream.msgs.push({ seq: ++w.stream.lastSeq, key, marker: true });
  } } as unknown as KV;
  const stop = startSessionConnectionSweep({ jsm, kv, space: SPACE, secret: "stub", releaseWindowMs: 0,
    evict: async (principal) => ({ principal, kicked: 0, remaining: 0, verifiedGone: false, scanComplete: false }), canSweep: () => true, log: () => {} });
  return { w, stop };
}

async function until(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await delay(50);
  return cond();
}

const firstPageRead = (seqs: number[]) => seqs.length >= PAGE && seqs.slice(0, PAGE).every((s, i) => s === i + 1);

async function replacementWhilePaging(label: string, replacement: Stream, detail: string): Promise<void> {
  const { w, stop } = fakeStream({ created: "2026-01-01T00:00:00Z", lastSeq: PAGE, msgs: markers(PAGE) });
  let replaced = false;
  w.afterRead = (reads) => { if (reads === PAGE) { w.stream = replacement; replaced = true; } };
  try {
    const reached = await until(() => w.purged.includes(RECEIPT), 6_000);
    check(`${label} PRECONDITION: the first bounded page read only purge markers and the stream was replaced as it ended`, replaced && firstPageRead(w.seqs), { replaced, firstReads: w.seqs.slice(0, PAGE + 2) });
    check(`${label}: a receipt at the start of ${detail} is read although the old page stopped at a cursor beyond it`, reached, { purged: w.purged, nextReadAfterPage: w.seqs[PAGE], infos: w.infos });
  } finally { await stop(); }
}

async function failedPositionRead(): Promise<void> {
  const rest = fakeStream({ created: "2026-01-01T00:00:00Z", lastSeq: 3, msgs: [{ seq: 2, key: RECEIPT, marker: false }] });
  rest.w.failInfo = true;
  try {
    const reached = await until(() => rest.w.purged.includes(RECEIPT), 6_000);
    check("INFO FAILURE: with the position unreadable the ordinary walk still reaches a receipt", reached, { purged: rest.w.purged, infos: rest.w.infos, walks: rest.w.seqs.length });
  } finally { await rest.stop(); }

  const { w, stop } = fakeStream({ created: "2026-01-01T00:00:00Z", lastSeq: 5, msgs: [] });
  try {
    await until(() => w.infos >= 3, 6_000);
    const settledWalks = w.seqs.length;
    w.failInfo = true;
    const walkedWithoutPosition = await until(() => w.seqs.length > settledWalks, 4_000);
    check("INFO FAILURE: a pass whose position read failed still walks", walkedWithoutPosition, { settledWalks, walks: w.seqs.length });
    const afterFailure = w.seqs.length;
    w.failInfo = false;
    const walkedAfter = await until(() => w.seqs.length > afterFailure, 4_000);
    check("INFO FAILURE: the pass after a failed read walks again, because the failed pass proved nothing", walkedAfter, { afterFailure, walks: w.seqs.length });
    const settledAgain = w.seqs.length;
    const infos = w.infos;
    await delay(2_500);
    check("INFO FAILURE: once a full walk with a position read is empty, only the position is read again", w.seqs.length === settledAgain && w.infos > infos, { settledAgain, walks: w.seqs.length, infos: w.infos - infos });
  } finally { await stop(); }
}

async function unrelatedWritesDuringScan(): Promise<void> {
  const total = 2 * PAGE + 2;
  const { w, stop } = fakeStream({ created: "2026-01-01T00:00:00Z", lastSeq: total, msgs: markers(total) });
  w.onInfo = () => { if (w.infos > 1) w.stream.lastSeq++; };
  try {
    await until(() => w.seqs.length >= total + 1, 8_000);
    const cycle = w.seqs.slice(0, total + 1);
    check("SAME STREAM: writes that are not receipts do not restart a scan that is still paging", cycle.length === total + 1 && cycle.every((s, i) => s === i + 1), { reads: cycle.length, firstBreak: cycle.findIndex((s, i) => s !== i + 1) });
  } finally { await stop(); }
}

await replacementWhilePaging("REPLACED STREAM", { created: "2026-01-02T00:00:00Z", lastSeq: PAGE + 6, msgs: [{ seq: 3, key: RECEIPT, marker: false }] }, "a replaced stream");
await replacementWhilePaging("SEQUENCE REGRESSION", { created: "2026-01-01T00:00:00Z", lastSeq: 10, msgs: [{ seq: 3, key: RECEIPT, marker: false }] }, "a stream whose sequence went backwards");
await failedPositionRead();
await unrelatedWritesDuringScan();
finish();
