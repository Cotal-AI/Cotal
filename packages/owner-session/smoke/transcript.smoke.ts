/**
 * The transcript's order and completeness on `openSession` (review D7), over a fake transport:
 *
 *  - a new epoch seen live before the history read returns is drawn after the older epoch history
 *    lists, as the writer wrote them, and history's order holds for two epochs it lists;
 *  - a history cut at the front (frames from 5) shows a gap from 1, so a truncated transcript says so;
 *  - a payload frame whose event frame never arrives is counted as waiting;
 *  - a failed history read is read again on reconnect, and a read that works clears the note.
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
type History = { events: RailRead; payloads: RailRead };

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  historyRead: () => Promise<History> = async () => ({ events: { frames: [] }, payloads: { frames: [] } });
  historyReads = 0;
  private frameListeners = new Set<(f: SessionFrame) => void>();
  readonly reconnectListeners = new Set<() => void>();
  async call(command: string, _args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> { throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin); }
  presence(): SeatPresence { return { status: "idle" }; }
  watchPresence() { return () => {}; }
  watchReconnect(onReconnect: () => void) { this.reconnectListeners.add(onReconnect); return () => void this.reconnectListeners.delete(onReconnect); }
  frames(onFrame: (f: SessionFrame) => void) { this.frameListeners.add(onFrame); return () => void this.frameListeners.delete(onFrame); }
  history() { this.historyReads++; return this.historyRead(); }
  emit(f: SessionFrame) { for (const l of this.frameListeners) l(f); }
  reconnect() { for (const l of this.reconnectListeners) l(); }
}

const f = (epoch: string, seq: number, plane: SessionFrame["plane"] = "events"): SessionFrame =>
  ({ plane, owner: "u_alice", actor: "coder", threadId: "t", runId: "r", epoch, seq, events: [{ type: "CUSTOM" }], ts: seq });
const order = (frames: readonly SessionFrame[]) => frames.map((x) => `${x.plane[0]}${x.epoch}:${x.seq}`).join(",");

// ── an epoch seen live before history returns ──
{
  const seat = new FakeSeat();
  let release!: (h: History) => void;
  seat.historyRead = () => new Promise((r) => { release = r; });
  const s = openSession(seat);
  await settle();
  // The writer abandoned e1 and writes e2; the live tap shows e2 before the history read returns.
  seat.emit(f("e2", 1));
  release({ events: { frames: [f("e1", 1), f("e1", 2), f("e1", 3)] }, payloads: { frames: [] } });
  await settle();
  check("a new epoch seen live before history returns is drawn after the older epoch history lists",
    order(s.state().frames) === "ee1:1,ee1:2,ee1:3,ee2:1", order(s.state().frames));
  s.close();
}
{
  const seat = new FakeSeat();
  let release!: (h: History) => void;
  seat.historyRead = () => new Promise((r) => { release = r; });
  const s = openSession(seat);
  await settle();
  seat.emit(f("e3", 1));
  seat.emit(f("e2", 2));
  release({ events: { frames: [f("e1", 1), f("e2", 1), f("e2", 2)] }, payloads: { frames: [] } });
  await settle();
  check("history's order of epochs holds over live arrival, and an epoch only seen live follows them",
    order(s.state().frames) === "ee1:1,ee2:1,ee2:2,ee3:1", order(s.state().frames));
  s.close();
}

// ── a history cut at the front ──
{
  const seat = new FakeSeat();
  seat.historyRead = async () => ({ events: { frames: [f("e1", 5), f("e1", 6), f("e1", 7)] }, payloads: { frames: [] } });
  const s = openSession(seat);
  await settle();
  check("a history whose first frame is seq 5 shows a gap from 1 to 4", JSON.stringify(s.state().gaps) === JSON.stringify([{ epoch: "e1", from: 1, to: 4 }]), s.state().gaps);
  s.close();
}
{
  const seat = new FakeSeat();
  seat.historyRead = async () => ({ events: { frames: [f("e1", 1), f("e1", 2)] }, payloads: { frames: [] } });
  const s = openSession(seat);
  await settle();
  check("a history from seq 1 shows no gap (control)", s.state().gaps.length === 0, s.state().gaps);
  s.close();
}

// ── a payload frame whose event frame never arrives ──
{
  const seat = new FakeSeat();
  seat.historyRead = async () => ({ events: { frames: [f("e1", 1)] }, payloads: { frames: [f("e1", 1, "payloads"), f("e1", 9, "payloads")] } });
  const s = openSession(seat);
  await settle();
  const st = s.state() as unknown as Record<string, unknown>;
  check("a payload frame whose event frame the session does not hold is counted as waiting", st.payloadsWaiting === 1, st.payloadsWaiting);
  seat.emit(f("e1", 9));
  await settle();
  check("...and stops waiting once its event frame arrives", (s.state() as unknown as Record<string, unknown>).payloadsWaiting === undefined && order(s.state().frames) === "pe1:1,ee1:1,pe1:9,ee1:9", order(s.state().frames));
  s.close();
}

// ── a failed history read and a reconnect ──
{
  const seat = new FakeSeat();
  let fail = true;
  seat.historyRead = async () => {
    if (fail) throw new Error("the space did not answer");
    return { events: { frames: [f("e1", 1), f("e1", 2)] }, payloads: { frames: [] } };
  };
  const s = openSession(seat);
  await settle();
  check("a failed history read says why", s.state().historyUnread === "the space did not answer", s.state().historyUnread);
  fail = false;
  seat.reconnect();
  await settle();
  check("a reconnect reads the history again, and a read that works clears the note and shows the frames",
    seat.historyReads === 2 && s.state().historyUnread === undefined && order(s.state().frames) === "ee1:1,ee1:2", { reads: seat.historyReads, note: s.state().historyUnread, frames: order(s.state().frames) });
  s.close();
}

// ── a reconnect whose history returns only a suffix ──
{
  const seat = new FakeSeat();
  let read = 0;
  seat.historyRead = async () => {
    read++;
    // First read: the old epoch then the new one. Later reads: the space has dropped the old one.
    return read === 1
      ? { events: { frames: [f("old", 1), f("old", 2), f("new", 1)] }, payloads: { frames: [] } }
      : { events: { frames: [f("new", 1), f("new", 2)] }, payloads: { frames: [] } };
  };
  const s = openSession(seat);
  await settle();
  seat.reconnect();
  await settle();
  check("a reconnect whose history lists only the newer epoch keeps the older one first",
    order(s.state().frames) === "eold:1,eold:2,enew:1,enew:2", order(s.state().frames));
  s.close();
}

// ── a reconnect while a history read is out ──
{
  const seat = new FakeSeat();
  let release!: (h: History) => void;
  let read = 0;
  seat.historyRead = () => {
    read++;
    if (read === 1) return new Promise((_, reject) => { release = () => reject(new Error("the space did not answer")); });
    return Promise.resolve({ events: { frames: [f("e1", 1)] }, payloads: { frames: [] } });
  };
  const s = openSession(seat);
  await settle();
  seat.reconnect();
  await settle();
  release(undefined as unknown as History);
  await settle();
  check("a reconnect while a history read is out reads the history again once that read ends",
    seat.historyReads === 2 && s.state().historyUnread === undefined && order(s.state().frames) === "ee1:1", { reads: seat.historyReads, note: s.state().historyUnread, frames: order(s.state().frames) });
  s.close();
}

finish();
