/**
 * Presence-driven reads on `openSession` (review-2 D6 and D9), over a fake transport:
 *
 *  - presence that moves to another runtime at the same `seq` while a read is out is read again,
 *    for the prompt list, the read-back list and the settings: the counter is `(runtime, seq)`;
 *  - presence that shows no prompts, as an offline process does, takes the prompt list with it;
 *  - a payload history read that fails with an empty reason still says the payloads are unread.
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
const settle = async () => { for (let i = 0; i < 8; i++) await tick(); };
const UID = "u".repeat(26);
const ts = "2026-11-30T00:00:00.000Z";
const P1 = "p".repeat(26);

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin?: ProcessPin) => unknown>();
  historyRead: () => Promise<{ events: RailRead; payloads: RailRead }> = async () => ({ events: { frames: [] }, payloads: { frames: [] } });
  private presenceListeners = new Set<() => void>();
  async call(command: string, _args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(pin), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  history() { return this.historyRead(); }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  reads(command: string) { return this.calls.filter((c) => c.command === command); }
}
const at = (runtime: string, seq: number): SeatPresence => ({
  status: "idle", lifecycleUid: UID, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true, options: true },
  prompts: { open: 1, seq }, sent: { waiting: 0, seq }, options: { seq },
} as SeatPresence);
const summary = (id: string) => ({ id, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state: { kind: "open" }, kind: "permission", title: "Allow?", contentBytes: 10 });
const lists = {
  prompts: (rt: string, seq: number) => ({ runtime: { id: rt, startedAt: 1 }, seq, open: [summary(P1)], closed: [] }),
  sent: (rt: string, seq: number) => ({ runtime: { id: rt, startedAt: 1 }, seq, accepted: 0, dropped: 0, items: [] }),
  options: (rt: string, seq: number) => ({ supported: true, runtime: { id: rt, startedAt: 1 }, seq, options: [] }),
} as const;

// ── a move to another runtime at the same seq while a read is out ──
for (const command of ["prompts", "sent", "options"] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let first = true;
  seat.answers.set(command, async (pin) => {
    if (first) { first = false; await gate; }
    return lists[command](pin!.runtimeId, 1);
  });
  for (const other of ["prompts", "sent", "options"] as const) if (other !== command) seat.answers.set(other, (pin) => lists[other](pin!.runtimeId, 1));
  const s = openSession(seat);
  await settle();
  // The agent restarts while the first read is out: a new runtime, its counter again at 1.
  seat.presenceNow = at("rt2", 1);
  release();
  await settle();
  const reads = seat.reads(command).map((c) => c.pin?.runtimeId);
  check(`${command}: presence that moved to another runtime at the same seq during a read is read again, at the new runtime`, reads.at(-1) === "rt2", reads);
  s.close();
}

// ── presence that shows no prompts ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("prompts", (pin) => lists.prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => lists.sent(pin!.runtimeId, 1));
  seat.answers.set("options", (pin) => lists.options(pin!.runtimeId, 1));
  const s = openSession(seat);
  await settle();
  check("the open prompt shows while its process is there (control)", s.state().prompts.length === 1, s.state().prompts);
  seat.setPresence({ status: "offline", lifecycleUid: UID });
  await settle();
  check("presence that shows the process gone takes its prompts with it", s.state().prompts.length === 0, s.state().prompts);
  s.close();
}

// ── a payload history read that fails with no reason ──
{
  const seat = new FakeSeat();
  seat.presenceNow = { status: "idle" };
  const frame: SessionFrame = { plane: "events", owner: "u_alice", actor: "coder", threadId: "t", runId: "r", epoch: "e", seq: 1, events: [{ type: "CUSTOM" }], ts: 1 };
  seat.historyRead = async () => ({ events: { frames: [frame] }, payloads: { error: "" } });
  const s = openSession(seat);
  await settle();
  const note = s.state().payloadsUnread;
  check("a payload history read that fails with an empty reason still says the payloads are unread", typeof note === "string" && note.trim().length > 0 && s.state().frames.length === 1, { note, frames: s.state().frames.length });
  s.close();
}

finish();
