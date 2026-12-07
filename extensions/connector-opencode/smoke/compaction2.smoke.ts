/**
 * OpenCode 2.x context compaction on the event plane.
 *
 * The cells drive the shipped follower (`compaction2.ts`) over the session's own event stream, the
 * delta journal and merged source that carry its records, the 2.x mapper, and the real `AguiEmitter`
 * over a fake endpoint, and grade what was published: a compaction inside a run publishes `started`
 * then its terminal with one attempt id, in order with the turn's other events; a failed one publishes
 * `failed`; one outside a run publishes nothing and opens no run; the summary of the fixture is in no
 * serialized frame. The event shapes are those of OpenCode 2.3.2's `session.compaction.*` schemas.
 *
 * Ids are fixed-width and increase with the order things happen, so no cell passes through the
 * lexicographic order of ids of different widths. `interrupt()` is the holder's out-of-band close.
 *
 * Run: pnpm smoke:opencode2-compaction
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import {
  AguiEmitter, AguiEmitterHolder, BoundStartSource, DeltaMergedSource, EventWal, streamSeed, type AguiEvent, type EmitterEndpoint, type Merged,
} from "@cotal-ai/connector-core";
import { createSuite, memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import { OpenCode2SessionSource, type OpenCode2Message, type OpenCode2Record } from "../src/agui-source2.js";
import { createOpenCode2Mapper } from "../src/agui-map2.js";
import { OpenCode2Compaction, afterCompaction, newestCompaction } from "../src/compaction2.js";
import type { OpenCodeApi } from "../src/opencode2-http.js";
import { OpenCode2DeltaStream } from "../src/stream2.js";

const { check, finish, passed, failed } = createSuite();
const SUMMARY = "SYNTHETIC-COMPACTION-SUMMARY-TEXT-NOT-A-SECRET";
const S = "ses_compaction";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One seat: the session list, the journal, the follower, and the holder, wired as `plugin2.ts` wires
 * them (a mapper built per start and seeded from the log, `sourceEnd`, `onRunClosed`), over a fake
 * endpoint. `restart()` builds a second holder over the same write-ahead log and journal, which is
 * what a seat restart does. `interrupt()` is `closeRunOutOfBand`: flush, then the holder's close.
 */
async function seat(opts: { newest?: () => Promise<string | undefined>; httpMs?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cotal-oc2-compaction-"));
  mkdirSync(join(root, "thread"));
  const list: OpenCode2Message[] = [];
  const frames: AguiEvent[][] = [];
  const ep: EmitterEndpoint = {
    principal: { owner: "local", actor: "seat" }, actorIsEphemeral: false, maxPayload: 1_000_000,
    assertExpectationSemantics: async () => {}, eventPayloadLimit: async () => 1_000_000,
    encodedSize: (o) => Buffer.byteLength(JSON.stringify(o)) + 100,
    multicastExpecting: async (o) => {
      frames.push(o.parts.flatMap((p: Part) => (p as unknown as { events?: AguiEvent[] }).events ?? []));
      return { ack: { seq: frames.length, duplicate: false } };
    },
    publishEventPayload: async () => ({ ack: { seq: 0, duplicate: false } }),
  };
  const session = new OpenCode2SessionSource({
    page: async () => ({ data: [...list].sort((a, b) => (a.id < b.id ? 1 : -1)), cursor: { next: null } }),
  });
  const journalPath = join(root, "thread", "deltas.jsonl");
  const walPath = join(root, "thread", "wal.json");
  const stream = new OpenCode2DeltaStream(false);
  let wake = (): void => {};
  stream.open(S, { path: journalPath, onWrite: () => wake(), onError: (e) => { throw e; } });
  const merged = new DeltaMergedSource(session, journalPath);
  const bound = new BoundStartSource(merged, merged.start(""));
  let mapper: ReturnType<typeof createOpenCode2Mapper> | undefined;
  let minted = 0;
  const holderOver = (): AguiEmitterHolder<Merged<OpenCode2Record>> => {
    const holder: AguiEmitterHolder<Merged<OpenCode2Record>> = new AguiEmitterHolder<Merged<OpenCode2Record>>(
      async () => {
        const wal = await EventWal.open(walPath, { space: "oc", threadId: S, principal: "local.seat", subjectMayExist: frames.length > 0 });
        const brackets = wal.pending === null ? wal.brackets : wal.pending.brackets;
        // A restarted plane starts with the log's run open and the stream state the journal and the log give, as plugin2 builds it.
        const seed = await streamSeed(journalPath, wal.pending === null ? wal.frontier.sourceCursor : wal.pending.sourceCursor, brackets);
        mapper = createOpenCode2Mapper({ threadId: S, mintRunId: () => `run-${++minted}`, resumeRunId: brackets?.run, seed, lostCompactionEnd: (id) => follower.lost(id), compactionCloses: () => follower.closed });
        return AguiEmitter.start<Merged<OpenCode2Record>>({
          endpoint: ep, wal, subjectFrontier: memorySubjectFrontier(frames.length), source: afterCompaction(bound, () => follower.settle()), map: mapper.mapMerged,
        });
      },
      {
        onError: (e) => { throw e; },
        sourceEnd: async () => merged.start(await session.end()),
        onRunClosed: (runId) => {
          mapper?.forgetOpenRun(runId);
          follower.runClosed();
        },
        endOpen: (runId, timestamp) => mapper?.pendingEnds(runId, timestamp) ?? [],
      },
    );
    return holder;
  };
  let holder = holderOver();
  const warnings: string[] = [];
  const makeFollower = () => new OpenCode2Compaction({
    session: () => stream.session, since: () => 0,
    write: (record, anchor) => (refusing ? false : stream.record(record, anchor)),
    // The real lookup is an HTTP read of the session's messages, so it answers after the flush queued before it has read.
    newest: opts.newest ?? (async () => { await sleep(opts.httpMs ?? 0); return [...list].reverse().find((m) => m.type === "compaction")?.id; }),
    warn: (l) => warnings.push(l),
  });
  let refusing = false;
  let follower = makeFollower();
  let n = 0;
  // The first flush of a holder adopts the session's end; the plugin flushes on every stream event.
  const flush = async (): Promise<void> => { for (let i = 0; i < 3; i++) { holder.flush(S); await holder.settled(); } };
  return {
    list, frames, warnings,
    raw: (ev: Parameters<typeof follower.event>[0]) => follower.event(ev),
    pump: async () => { await follower.settle(); await flush(); },
    /** Text the model is streaming: the stream the plugin hands every event to, which journals the delta after a short delay. */
    streamText: (assistantMessageID: string, ordinal: number, delta: string): void => {
      const base = { sessionID: S, assistantMessageID, ordinal };
      stream.event({ type: "session.text.started", created: Date.now(), data: base });
      stream.event({ type: "session.text.delta", created: Date.now(), data: { ...base, delta } });
    },
    /** The follower has journaled everything handed to it. */
    followerSettled: (): Promise<void> => follower.settle(),
    /** The execution event after idle, as `completeTurn` handles it: the out-of-band close only on an interrupt. */
    turnEnded: async (type: string): Promise<void> => {
      holder.flush(S);
      if (type === "session.execution.interrupted") { await follower.settle(); holder.flush(S); await holder.closeRun(Date.now()); }
    },
    /** A follower that restarted between the start and the end: it holds no running start, so the end is attributed by the lookup. */
    forgetRunning: (): void => { follower = makeFollower(); },
    /** Only the holder's queued work: what the plugin's loop leaves running between two events. */
    quiet: async (): Promise<void> => { await holder.settled(); await follower.settle(); await holder.settled(); },
    /** One durable event of the session, as the bus delivers it to a subscriber. */
    feed: (type: string, data: Record<string, unknown> = {}, at: number = ++n, listed = true) => {
      n = Math.max(n, at);
      const id = `evt_${String(at).padStart(4, "0")}`;
      // OpenCode's projector writes the compaction's message when it projects the start.
      const message = typeof data.inputID === "string" ? data.inputID : `msg_${String(at).padStart(4, "0")}`;
      if (listed && type === "session.compaction.started" && data.sessionID === undefined && !list.some((m) => m.id === message))
        list.push({ id: message, type: "compaction", status: "running", reason: data.reason, summary: "", time: { created: at } } as unknown as OpenCode2Message);
      // plugin2's order for every durable event: the flush is queued first, then the follower is handed the event.
      holder.flush(S);
      follower.event({ id, type, created: Date.now(), durable: { aggregateID: S, seq: at }, data: { sessionID: S, ...data } });
      return message;
    },
    /** The compaction's message, listed by the app after its event, as a session read shows it from then on. */
    list_compaction: (id: string): void => { list.push({ id, type: "compaction", status: "running", reason: "auto", summary: "", time: { created: 50 } } as unknown as OpenCode2Message); },
    /** The next id of a message in the session's list: fixed width, in the order things happen. */
    id: (): string => `msg_${String(++n).padStart(4, "0")}`,
    /** `closeRunOutOfBand`: the interrupted execution records no `idle`, so the holder closes the run. */
    interrupt: async (): Promise<void> => {
      await follower.settle();
      holder.flush(S);
      await holder.closeRun(Date.now());
      await holder.settled();
    },
    /** A restarted seat: a new holder and follower over the same log and journal. */
    restart: async (): Promise<void> => {
      await follower.settle();
      await holder.settled();
      await holder.close();
      holder = holderOver();
      follower = makeFollower();
    },
    /** The journal refuses lines while set, as a full disk would. */
    refuseJournal: (on: boolean): void => { refusing = on; },
    close: () => { stream.close(); rmSync(root, { recursive: true, force: true }); },
    wake: (fn: () => void) => { wake = fn; },
  };
}

const flat = (frames: AguiEvent[][]): AguiEvent[] => frames.flat();
const label = (e: AguiEvent): string => {
  if (e.type !== "CUSTOM") return e.type;
  const v = (e as { value: { phase: string; attemptId: string } }).value;
  return `${v.phase}:${v.attemptId}`;
};
type Seat = Awaited<ReturnType<typeof seat>>;
const user = (s: Seat, at: number): OpenCode2Message => ({ id: s.id(), type: "user", time: { created: at } });
const step = (s: Seat, at: number, text: string): OpenCode2Message =>
  ({ id: s.id(), type: "assistant", time: { created: at, streamed: at, completed: at }, content: [{ type: "text", text }] });
const idle = (s: Seat, outcome = "succeeded"): OpenCode2Message =>
  ({ id: s.id(), type: "idle", time: { created: 99 }, outcome, ...(outcome === "failed" ? { error: { type: "x", message: "m" } } : {}) }) as unknown as OpenCode2Message;
const compaction = (id: string, status = "running"): OpenCode2Message =>
  ({ id, type: "compaction", status, reason: "auto", summary: "", time: { created: 50 } }) as unknown as OpenCode2Message;
const markers = (s: Seat) => flat(s.frames).filter((e) => e.type === "CUSTOM").map(label);
const ends = (labels: string[], id: string) => labels.filter((l) => l.endsWith(`:${id}`) && !l.startsWith("started:")).length;
/** A turn with its first step saved, so a compaction has a run to sit in. */
async function inTurn(): Promise<Seat> {
  const s = await seat();
  s.list.push(user(s, 1), step(s, 2, "before"));
  await s.pump();
  return s;
}

// ---- A compaction in the middle of a turn: started, then ended, with the turn's own events around it.
{
  const s = await inTurn();
  const at = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.delta", { text: SUMMARY });
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY, tokens: { input: 90_000 }, cost: 0.4 });
  s.list.push(step(s, 4, "after"), idle(s));
  await s.pump();
  const seen = flat(s.frames).filter((e) => e.type !== "TEXT_MESSAGE_CONTENT").map(label);
  check("auto, in a run: started then completed with one attempt id, between the turn's own events",
    JSON.stringify(seen) === JSON.stringify([
      "RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", `started:${at}`, `completed:${at}`,
      "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", "RUN_FINISHED",
    ]), seen);
  const m = flat(s.frames).filter((e) => e.type === "CUSTOM") as unknown as Array<{ value: Record<string, unknown> }>;
  check("the markers carry the reason and exactly the three closed keys",
    m.length === 2 && m.every((x) => x.value.reason === "auto" && Object.keys(x.value).sort().join() === "attemptId,phase,reason"), m);
  check("the attempt id is OpenCode's own message id for the compaction, taken from the event id when the start names no input", /^msg_\d{4}$/.test(at), at);
  const wire = JSON.stringify(s.frames);
  check("the summary, the token numbers and the cost appear nowhere in the serialized frames",
    !wire.includes(SUMMARY) && !wire.includes("90000") && !wire.includes("0.4") && !wire.includes("compaction.delta"), wire.length);
  check("no warning", s.warnings.length === 0, s.warnings);
  s.close();
}

// ---- Records the reader has not passed yet: the anchor, not the arrival order, places the markers.
{
  const s = await seat();
  s.list.push(user(s, 1), step(s, 2, "first"));
  const at = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY });
  s.list.push(step(s, 4, "second"), idle(s));
  await s.pump();
  const seen = flat(s.frames).filter((e) => e.type !== "TEXT_MESSAGE_CONTENT").map(label);
  check("unread records: the markers sit after the step saved before the compaction and before the step saved after it",
    JSON.stringify(seen) === JSON.stringify([
      "RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", `started:${at}`, `completed:${at}`,
      "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", "RUN_FINISHED",
    ]), seen);
  s.close();
}

// ---- A manual compaction names its inbox item, and a terminal that lacks it ends the running one.
{
  const s = await inTurn();
  const item = s.id();
  s.feed("session.compaction.started", { reason: "manual", inputID: item });
  s.feed("session.compaction.ended", { reason: "manual", text: SUMMARY });
  s.list.push(idle(s));
  await s.pump();
  check("manual, in a run: the end takes the attempt its start opened, though the end names no input",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${item}`, `completed:${item}`]), markers(s));
  s.close();
}

// ---- A failed compaction.
{
  const s = await inTurn();
  s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.failed", { reason: "auto", error: { type: "compaction.failed", message: `upstream said ${SUMMARY}` } });
  s.list.push(idle(s));
  await s.pump();
  const m = flat(s.frames).filter((e) => e.type === "CUSTOM") as unknown as Array<{ value: { phase: string; attemptId: string } }>;
  check("failed: started then failed with the same attempt id",
    m.map((x) => x.value.phase).join() === "started,failed" && m[0]!.value.attemptId === m[1]!.value.attemptId, m);
  check("the native error text is in no serialized frame", !JSON.stringify(s.frames).includes(SUMMARY));
  s.close();
}
{
  const s = await inTurn();
  const item = s.id();
  s.feed("session.compaction.started", { reason: "manual", inputID: item });
  s.feed("session.compaction.failed", { reason: "manual", inputID: item, error: { type: "aborted", message: "Compaction cancelled" } });
  s.list.push(idle(s, "interrupted"));
  await s.pump();
  check("manual failure: failed carries the start's attempt id", JSON.stringify(markers(s)) === JSON.stringify([`started:${item}`, `failed:${item}`]), markers(s));
  s.close();
}

// ---- Two compactions in one run keep their own ids.
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.ended", { reason: "auto", text: "one" });
  const b = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.ended", { reason: "auto", text: "two" });
  s.list.push(idle(s));
  await s.pump();
  check("two compactions in one run: each end carries its own start's id",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`, `completed:${a}`, `started:${b}`, `completed:${b}`]), markers(s));
  s.close();
}

// ---- A terminal with no start seen reads the durable record, through the shipped lookup and its request.
{
  const asked: string[] = [];
  const api: OpenCodeApi = async <T>(path: string): Promise<T> => {
    asked.push(path);
    return { data: [{ id: "msg_0030", type: "idle" }, { id: "msg_0020", type: "compaction" }, { id: "msg_0010", type: "compaction" }] } as T;
  };
  const found = await newestCompaction(api, S);
  check("newestCompaction asks for the session's messages newest first and answers the newest compaction message",
    found === "msg_0020" && asked.length === 1 && asked[0] === `/api/session/${S}/message?limit=200&order=desc`, { found, asked });
  check("newestCompaction answers nothing for a session that is not bound", (await newestCompaction(api, undefined)) === undefined && asked.length === 1);
  const s = await seat({ newest: () => newestCompaction(api, S) });
  s.list.push(user(s, 1), step(s, 2, "working"), compaction("msg_0020", "completed"));
  await s.pump();
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY }, 21);
  s.list.push({ id: "msg_0022", type: "idle", time: { created: 99 }, outcome: "succeeded" } as unknown as OpenCode2Message);
  await s.pump();
  check("a terminal with no start seen takes the id the lookup found, not a clock",
    JSON.stringify(markers(s)) === JSON.stringify(["completed:msg_0020"]) && asked.length === 2, markers(s));
  s.close();
}

// ---- Outside a run: nothing is published and no run is opened.
{
  const s = await seat();
  s.list.push(user(s, 1), step(s, 2, "done"), idle(s));
  await s.pump();
  const before = flat(s.frames).length;
  s.feed("session.compaction.started", { reason: "manual", inputID: s.id() });
  s.feed("session.compaction.ended", { reason: "manual", text: SUMMARY });
  await s.pump();
  const after = flat(s.frames);
  check("between turns: a compaction publishes nothing and opens no run",
    after.length === before && !after.some((e) => e.type === "CUSTOM") && after.filter((e) => e.type === "RUN_STARTED").length === 1, after.map(label));
  s.list.push(user(s, 4), step(s, 5, "next"), idle(s));
  await s.pump();
  const later = flat(s.frames);
  check("the next turn opens its own run and carries no leftover compaction marker",
    later.filter((e) => e.type === "RUN_STARTED").length === 2 && !later.some((e) => e.type === "CUSTOM") && !JSON.stringify(later).includes(SUMMARY), later.map(label));
  s.close();
}

// ---- Events the follower must ignore.
{
  const s = await inTurn();
  s.feed("session.compaction.delta", { text: SUMMARY });
  s.feed("session.compaction.started", { reason: "auto", sessionID: "ses_other" });
  const at = s.feed("session.compaction.started", { reason: "auto" });
  s.raw({ id: "evt_0001", type: "session.compaction.started", created: Date.now(), durable: { aggregateID: S, seq: 1 }, data: { sessionID: S, reason: "auto" } });
  s.raw({ id: "evt_0002", type: "session.compaction.started", created: Date.now(), data: { sessionID: S, reason: "auto" } });
  s.feed("session.compaction.ended", { reason: "auto", text: "x" });
  s.list.push(idle(s));
  await s.pump();
  check("a delta, another session's event, a replayed position and an event with no position publish nothing",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${at}`, `completed:${at}`]) && !JSON.stringify(s.frames).includes(SUMMARY), markers(s));
  s.close();
}

// ---- A start always gets exactly one end, whichever way the turn goes. Each ending drives its real path.
{
  const cases: Array<[string, (s: Seat) => Promise<string[]>]> = [
    ["completed", async (s) => { const a = s.feed("session.compaction.started", { reason: "auto" }); s.feed("session.compaction.ended", { reason: "auto" }); return [a]; }],
    ["failed", async (s) => { const a = s.feed("session.compaction.started", { reason: "auto" }); s.feed("session.compaction.failed", { reason: "auto" }); return [a]; }],
    ["open at success", async (s) => [s.feed("session.compaction.started", { reason: "auto" })]],
    ["open at failure", async (s) => [s.feed("session.compaction.started", { reason: "auto" })]],
    ["open at interrupt", async (s) => [s.feed("session.compaction.started", { reason: "auto" })]],
  ];
  const rows: Array<[string, string[]]> = [];
  for (const [name, drive] of cases) {
    const s = await inTurn();
    const ids = await drive(s);
    if (name === "open at interrupt") {
      await s.interrupt();
    } else {
      s.list.push(idle(s, name === "open at failure" ? "failed" : "succeeded"));
      await s.pump();
    }
    rows.push([name, ids.map((id) => `${markers(s).filter((l) => l === `started:${id}`).length}/${ends(markers(s), id)}`)]);
    s.close();
  }
  check("OpenCode: every started is followed by exactly one of completed, failed or skipped across the five ways a turn ends (5 cases, each through its real close)",
    rows.length === 5 && rows.every(([, r]) => r.every((x) => x === "1/1")), rows);
}

// ---- An interrupt drives the holder's out-of-band close, not a synthetic idle record.
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.interrupt();
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY });
  await s.pump();
  const seen = flat(s.frames).filter((e) => e.type === "CUSTOM" || e.type === "RUN_FINISHED").map(label);
  check("an interrupted turn closed out of band: skipped goes in the closing frame before RUN_FINISHED, and the end that arrives afterwards finds no run and publishes nothing",
    JSON.stringify(seen) === JSON.stringify([`started:${a}`, `skipped:${a}`, "RUN_FINISHED"]) && !JSON.stringify(s.frames).includes(SUMMARY), seen);
  s.close();
}
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.ended", { reason: "auto", text: "one" });
  await s.interrupt();
  check("an interrupt after a finished compaction adds no second end", JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`, `completed:${a}`]), markers(s));
  s.close();
}

// ---- HIGH 1a: two starts before any end. Each gets exactly one end, on an interrupt and at an idle.
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  const b = s.feed("session.compaction.started", { reason: "auto" });
  await s.interrupt();
  check("overlapping starts, out-of-band close: each attempt ends exactly once and the run closes",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`, `started:${b}`, `skipped:${a}`, `skipped:${b}`]) && flat(s.frames).at(-1)?.type === "RUN_FINISHED", markers(s));
  s.close();
}
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  const b = s.feed("session.compaction.started", { reason: "auto" });
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY });
  s.list.push(idle(s));
  await s.pump();
  check("overlapping starts, then one end that names no input: it settles the newest start, as OpenCode's projector does, and the first ends skipped at the run's close, nothing twice",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`, `started:${b}`, `completed:${b}`, `skipped:${a}`]), markers(s));
  s.close();
}

// ---- HIGH 1c: an end the journal refused is lost, and the close does not claim the conversation was unchanged.
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.pump();
  s.refuseJournal(true);
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY });
  await s.followerSettled();
  s.refuseJournal(false);
  s.list.push(idle(s));
  await s.pump();
  check("the journal refused the end of a compaction: the run closes without a skipped for it, and the loss is reported",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`]) && s.warnings.length === 1 && flat(s.frames).at(-1)?.type === "RUN_FINISHED", { markers: markers(s), warnings: s.warnings });
  s.close();
}

// ---- A real end must not lose to idle: the idle is already in the list when the end is handed over, and
// the end's journal write waits on an HTTP read, as the plugin's does. No sleep stands between them.
for (const [name, outcome, type, terminal] of [["failed", "failed", "session.compaction.failed", "RUN_ERROR"], ["completed", "succeeded", "session.compaction.ended", "RUN_FINISHED"]] as const) {
  const s = await seat({ httpMs: 40 });
  s.list.push(user(s, 1), step(s, 2, "before"));
  await s.pump();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.quiet();
  s.list.push(idle(s, outcome));
  // An end that names no input is attributed through the lookup. The plugin flushes, hands the event to the
  // follower, and its completeTurn runs for the execution event that follows at once.
  s.feed(type, { reason: "auto", text: SUMMARY, ...(outcome === "failed" ? { error: { type: "compaction.failed", message: SUMMARY } } : {}) });
  await s.turnEnded(outcome === "failed" ? "session.execution.failed" : "session.execution.succeeded");
  await s.quiet();
  const seen = flat(s.frames).filter((e) => e.type === "CUSTOM" || e.type === terminal).map(label);
  check(`idle (${outcome}) is in the list when the compaction's ${name} arrives, in the plugin's real order: ${name} is published before ${terminal}, and no skipped`,
    JSON.stringify(seen) === JSON.stringify([`started:${a}`, `${name}:${a}`, terminal]) && !JSON.stringify(s.frames).includes(SUMMARY), seen);
  s.close();
}

// ---- The follower's queue can lag the pump. The reader's input, with the lag a real attribution has: the
// start is published, idle (failed) is in the list, and `session.compaction.failed` and the execution's end
// follow in the plugin's order. The failed event names no input, and the running start is the lookup's
// answer, which is an HTTP read of the session: the end is journaled only after it returns.
{
  const s = await seat({ httpMs: 120 });
  s.list.push(user(s, 1), step(s, 2, "before"));
  await s.pump();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.quiet();
  s.forgetRunning();
  s.list.push(idle(s, "failed"));
  s.feed("session.compaction.failed", { reason: "auto", error: { type: "compaction.failed", message: SUMMARY } });
  await s.turnEnded("session.execution.failed");
  await s.quiet();
  const seen = markers(s);
  check("idle already in the list while the end waits on the lookup: the real failed is published before RUN_ERROR and no skipped is",
    JSON.stringify(seen) === JSON.stringify([`started:${a}`, `failed:${a}`]) && flat(s.frames).some((e) => e.type === "RUN_ERROR") && !JSON.stringify(s.frames).includes(SUMMARY), seen);
  s.close();
}

// ---- Fifth round, point 1: journaling a compaction edge must not carry text still pending under the compaction's anchor.
{
  const s = await seat();
  s.list.push(user(s, 1));
  const a = s.id();
  await s.pump();
  s.streamText(a, 0, "streamed words");
  // The edge arrives while the delta waits in the journal's 250 ms window; the app lists the compaction later.
  const c = s.feed("session.compaction.started", { reason: "auto" }, undefined, false);
  s.list.push({ id: a, type: "assistant", time: { created: 2, streamed: 2, completed: 2 }, content: [{ type: "text", text: "streamed words" }] });
  await s.pump();
  await s.restart();
  s.list_compaction(c);
  s.list.push(idle(s));
  await s.pump();
  const said = flat(s.frames).filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => (e as unknown as { delta: string }).delta);
  check("a delta pending when a compaction edge is journaled, then a plane restart before the edge's line is read: the words reach a reader once",
    said.filter((t) => t === "streamed words").length === 1, said);
  s.close();
}

// ---- Fifth round, point 2: a held compaction record never outlives its run.
{
  const s = await seat();
  s.list.push(user(s, 1), step(s, 2, "before"));
  await s.pump();
  // An interrupted turn writes no idle. The app's `started` arrives, and the compaction's message is listed after it.
  const c = s.feed("session.compaction.started", { reason: "auto" }, undefined, false);
  await s.quiet();
  await s.interrupt();
  s.list_compaction(c);
  s.list.push(user(s, 20), step(s, 21, "the next turn"), idle(s));
  await s.pump();
  const runs: string[][] = [];
  for (const e of flat(s.frames)) {
    if (e.type === "RUN_STARTED") runs.push([]);
    if (e.type === "CUSTOM") runs.at(-1)?.push(label(e));
  }
  check("an interrupted turn closed while the app's compaction row is not listed yet: nothing of that attempt appears in a later run",
    runs.length === 2 && runs[1]!.length === 0, runs);
  s.close();
}

// ---- Point 2, the reader's other input: the element before the compaction is still unsettled when the turn is
// interrupted, so the source's cursor has not reached the compaction's anchor and the held record waits there.
{
  const s = await seat();
  s.list.push(user(s, 1));
  const streaming = s.id();
  s.list.push({ id: streaming, type: "assistant", time: { created: 2 }, content: [{ type: "text", text: "still streaming" }] } as unknown as OpenCode2Message);
  await s.pump();
  const c = s.feed("session.compaction.started", { reason: "auto" }, undefined, false);
  await s.quiet();
  await s.interrupt();
  const afterInterrupt = flat(s.frames).filter((e) => e.type === "CUSTOM" || e.type === "RUN_STARTED" || e.type === "RUN_FINISHED").map((e) => e.type === "CUSTOM" ? label(e) : e.type);
  s.list_compaction(c);
  s.list.push({ id: streaming, type: "assistant", time: { created: 2, streamed: 2, completed: 2 }, content: [{ type: "text", text: "still streaming" }] } as unknown as OpenCode2Message);
  s.list.push(user(s, 20), step(s, 21, "the next turn"), idle(s));
  await s.pump();
  const runs: string[][] = [];
  for (const e of flat(s.frames)) {
    if (e.type === "RUN_STARTED") runs.push([]);
    if (e.type === "CUSTOM") runs.at(-1)?.push(label(e));
  }
  check("an interrupted turn with an element still unsettled before the compaction: a start the run closed without is not published in a later run",
    !runs.slice(1).some((r) => r.length > 0), { afterInterrupt, runs });
  s.close();
}

// ---- Point 2 across a restart: the interrupt closed run 1, the seat restarts, and the held record is still
// in the journal with its stamp. It must not be published in run 2 either.
{
  const s = await seat();
  s.list.push(user(s, 1), step(s, 2, "before"));
  await s.pump();
  const c = s.feed("session.compaction.started", { reason: "auto" }, undefined, false);
  await s.quiet();
  await s.interrupt();
  await s.restart();
  s.list_compaction(c);
  s.list.push(user(s, 20), step(s, 21, "the next turn"), idle(s));
  await s.pump();
  const runs: string[][] = [];
  for (const e of flat(s.frames)) {
    if (e.type === "RUN_STARTED") runs.push([]);
    if (e.type === "CUSTOM") runs.at(-1)?.push(label(e));
  }
  check("a held compaction record, the seat restarted after the run closed: the record is not published in the next run",
    !runs.slice(1).some((r) => r.length > 0), runs);
  s.close();
}

// ---- Across a restart nothing about compaction is stored, so the guarantee is the narrow one.
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.pump();
  await s.restart();
  s.list.push(idle(s));
  await s.pump();
  check("restart with a started in the log: the new emitter cannot know it, so the run closes validly with that start unended (the narrow rule's allowance)",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`]) && flat(s.frames).at(-1)?.type === "RUN_FINISHED", markers(s));
  s.close();
}
{
  const s = await inTurn();
  const a = s.feed("session.compaction.started", { reason: "auto" });
  await s.interrupt();
  await s.restart();
  s.list.push(user(s, 8), step(s, 9, "next turn"));
  await s.pump();
  s.feed("session.compaction.ended", { reason: "auto", text: SUMMARY });
  s.list.push(step(s, 10, "more"), idle(s));
  await s.pump();
  check("restart after a skipped was published, then the app's late end lands in the next run: it repeats the attempt's end (the narrow rule's allowance), and the stream stays valid",
    JSON.stringify(markers(s)) === JSON.stringify([`started:${a}`, `skipped:${a}`, `completed:${a}`]) && !JSON.stringify(s.frames).includes(SUMMARY), markers(s));
  s.close();
}

const EXPECTED = 32;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
