/**
 * The session's bounds (review D8) on `openSession`, over a fake transport:
 *
 *  - the transcript keeps at most `FRAME_LOG_MAX` (2000) event frames, the oldest dropped first, and
 *    the dropped head then shows as a gap; a dropped frame read again from history is not taken back;
 *  - at most `PAYLOADS_WAITING_MAX` (256) payload frames wait for an event frame;
 *  - at most `SENT_ITEMS_MAX` (256) sent items are kept, the oldest final ones dropped and one still
 *    waiting never, and a turn's label keeps at most `SENT_LABEL_MAX` (2000) code points;
 *  - a read the host never settles is given up at the session's deadline, so the list shows stale and
 *    the next presence event reads again;
 *  - a presence event that changes nothing the state shows notifies no subscriber, and the
 *    transcript array is the same object until a frame changes it.
 *
 * Imports only `session.js` and `transport.js`, so it runs against a source tree without the change.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UID = "u".repeat(26);
type History = { events: RailRead; payloads: RailRead };

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence;
  calls: string[] = [];
  answers = new Map<string, (args: Record<string, unknown>) => unknown>();
  historyRead: () => Promise<History> = async () => ({ events: { frames: [] }, payloads: { frames: [] } });
  private presenceListeners = new Set<() => void>();
  private frameListeners = new Set<(f: SessionFrame) => void>();
  constructor(extra: Partial<SeatPresence> = {}) {
    this.presenceNow = { status: "idle", lifecycleUid: UID, runtime: { id: "rt1" }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false }, ...extra };
  }
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push(command);
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  frames(onFrame: (f: SessionFrame) => void) { this.frameListeners.add(onFrame); return () => void this.frameListeners.delete(onFrame); }
  history() { return this.historyRead(); }
  setPresence(p: SeatPresence) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  emit(f: SessionFrame) { for (const l of this.frameListeners) l(f); }
  count(command: string) { return this.calls.filter((c) => c === command).length; }
}
const f = (seq: number, plane: SessionFrame["plane"] = "events", epoch = "e1"): SessionFrame =>
  ({ plane, owner: "u_alice", actor: "coder", threadId: "t", runId: "r", epoch, seq, events: [{ type: "CUSTOM" }], ts: seq });

// ── the transcript ──
{
  const seat = new FakeSeat();
  let release!: (h: History) => void;
  seat.historyRead = () => new Promise((r) => { release = r; });
  const s = openSession(seat);
  await settle();
  for (let seq = 1; seq <= 2500; seq++) seat.emit(f(seq));
  const st = s.state();
  check("2500 live frames keep the newest 2000 in the transcript", st.frames.length === 2000 && st.frames[0]!.seq === 501 && st.frames.at(-1)!.seq === 2500, { length: st.frames.length, first: st.frames[0]?.seq });
  check("...and the dropped head shows as a gap from 1 to 500", JSON.stringify(st.gaps) === JSON.stringify([{ epoch: "e1", from: 1, to: 500 }]), st.gaps);
  release({ events: { frames: [f(1), f(2), f(3)] }, payloads: { frames: [] } });
  await settle();
  check("frames the bound dropped, read again from history, are not taken back", s.state().frames.length === 2000 && s.state().frames[0]!.seq === 501, { length: s.state().frames.length, first: s.state().frames[0]?.seq });
  s.close();
}
{
  const seat = new FakeSeat();
  const s = openSession(seat);
  await settle();
  for (let seq = 1; seq <= 300; seq++) seat.emit(f(10_000 + seq, "payloads"));
  const waiting = (s.state() as unknown as { payloadsWaiting?: number }).payloadsWaiting;
  check("300 payload frames with no event frame keep at most 256 waiting", waiting === 256, waiting);
  s.close();
}

// ── what the owner sent ──
{
  const seat = new FakeSeat();
  let n = 0;
  seat.answers.set("turn", () => ({ id: `t${String(++n).padStart(25, "0")}` }));
  seat.answers.set("command-state", () => ({ state: { kind: "started" } }));
  const s = openSession(seat);
  await settle();
  const first = await s.turn("the first turn, still waiting");
  for (let i = 0; i < 300; i++) {
    const item = await s.turn(`turn ${i}`);
    await s.follow(item.id);
  }
  const sent = s.state().sent;
  check("300 final turns and one waiting keep at most 256 items", sent.length === 256, sent.length);
  check("...and the turn still waiting is kept, the oldest final ones dropped", sent[0]?.id === first.id && sent[0]!.state.kind === "queued" && sent.at(-1)!.label === "turn 299", { first: sent[0], last: sent.at(-1)?.label });
  const long = await s.turn("x".repeat(300_000));
  check("a 300,000 character turn keeps a label of at most 2001 code points", Array.from(long.label).length <= 2001, Array.from(long.label).length);
  s.close();
}

// ── a read the host never settles ──
{
  const seat = new FakeSeat({ prompts: { open: 0, seq: 1 } });
  let hang = true;
  seat.answers.set("prompts", () => (hang ? new Promise(() => {}) : { runtime: { id: "rt1", startedAt: 1 }, seq: 2, open: [], closed: [] }));
  // The deadline option is new; the cast lets the same file run against a tree without it.
  const s = openSession(seat, { readDeadlineMs: 50 } as Parameters<typeof openSession>[1]);
  await sleep(120);
  check("a prompts read that never settles is given up at the deadline: the list shows stale", typeof s.state().promptsStale === "string" && /within/.test(s.state().promptsStale!), s.state().promptsStale);
  hang = false;
  seat.setPresence({ ...seat.presenceNow, prompts: { open: 0, seq: 2 } });
  await settle();
  check("...and the next presence event reads again and takes the list", seat.count("prompts") === 2 && s.state().promptsStale === undefined, { reads: seat.count("prompts"), stale: s.state().promptsStale });
  s.close();
}

// ── turns the seat never answers for, one at a time ──
{
  const seat = new FakeSeat();
  let n = 0;
  seat.answers.set("turn", () => ({ id: `t${String(++n).padStart(25, "0")}` }));
  const s = openSession(seat);
  await settle();
  for (let i = 0; i < 280; i++) await s.turn(`turn ${i}`);
  const sent = s.state().sent;
  check("280 acknowledged turns no one follows keep at most 256 items", sent.length === 256, sent.length);
  check("...the newest kept", sent.at(-1)?.label === "turn 279", sent.at(-1)?.label);
  s.close();
}
{
  // The seat's own read-back list says those turns ended: the tracker takes that, so the bound drops ended ones first.
  const seat = new FakeSeat({ agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true }, sent: { waiting: 0, seq: 1 } } as Partial<SeatPresence>);
  let n = 0;
  const ids: string[] = [];
  seat.answers.set("turn", () => { const id = `t${String(++n).padStart(25, "0")}`; ids.push(id); return { id }; });
  let listSeq = 1;
  seat.answers.set("sent", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: listSeq, accepted: ids.length, dropped: 0,
    items: ids.map((id, i) => ({ id, n: i + 1, kind: "turn", status: "started", at: "2026-11-30T00:00:00.000Z", preview: "x" })) }));
  const s = openSession(seat);
  await settle();
  await s.turn("a turn the seat then reports started");
  listSeq = 2;
  seat.setPresence({ ...seat.presenceNow, sent: { waiting: 0, seq: 2 } } as SeatPresence);
  await settle();
  check("a turn the seat's read-back list shows started is started in sent too", s.state().sent[0]?.state.kind === "started", s.state().sent[0]);
  s.close();
}

// ── a presence event that changes nothing ──
{
  const seat = new FakeSeat();
  const s = openSession(seat);
  await settle();
  for (let seq = 1; seq <= 50; seq++) seat.emit(f(seq));
  let notified = 0;
  s.subscribe(() => notified++);
  const before = s.state().frames;
  for (let i = 0; i < 20; i++) seat.setPresence({ ...seat.presenceNow });
  await settle();
  check("20 presence events that change nothing shown notify no subscriber", notified === 0, notified);
  check("...and the transcript is the same array, not rebuilt", s.state().frames === before);
  seat.emit(f(51));
  check("a new frame notifies once and gives a new transcript", notified === 1 && s.state().frames !== before && s.state().frames.length === 51, { notified, length: s.state().frames.length });
  s.close();
}

finish();
