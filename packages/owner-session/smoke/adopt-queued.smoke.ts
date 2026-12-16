/**
 * A reloaded owner session can still cancel a queued item (SPEC 13.22 "Sent": the read-back list
 * exists so a reload shows the owner's own words and commands, and `command-cancel` takes a `queued`
 * item out of the queue). A reload is a new session over the same seat: its tracker is empty, and
 * the seat's read-back list shows the item the earlier session queued.
 *
 * Imports only `session.js` and `transport.js`, so it runs against a source tree without the change.
 *
 * Run: tsx packages/owner-session/smoke/adopt-queued.smoke.ts
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const UID = "u".repeat(26);
const ts = "2026-12-16T05:00:00.000Z";
const A = "a".repeat(26);

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin?: ProcessPin, args?: Record<string, unknown>) => unknown>();
  private presenceListeners = new Set<() => void>();
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(pin, args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  sentTo(command: string) { return this.calls.filter((c) => c.command === command); }
}
const at = (runtime: string, seq: number, uid = UID): SeatPresence => ({
  status: "busy", lifecycleUid: uid, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true },
  sent: { waiting: 1, seq },
} as SeatPresence);
const turnRow = (id: string, n: number, status: string) => ({ id, n, kind: "turn", status, at: ts, preview: `words ${n}` });
const list = (runtime: string, seq: number, items: unknown[]) => ({ runtime: { id: runtime, startedAt: 1 }, seq, accepted: items.length, dropped: 0, items });

// ── a reload: the seat's list shows a queued turn the earlier session sent ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("sent", (pin) => list(pin!.runtimeId, 1, [turnRow(A, 1, "queued")]));
  seat.answers.set("command-cancel", () => ({ state: { kind: "cancelled" } }));
  const s = openSession(seat);
  await settle();
  const item = await s.cancel(A);
  const cancels = seat.sentTo("command-cancel");
  check("after a reload, cancelling the queued turn the read-back list shows sends one command-cancel", cancels.length === 1, seat.calls);
  check("...for that item, at the process that answered the list", cancels[0]?.args.id === A && cancels[0]?.pin?.runtimeId === "rt1" && cancels[0]?.pin?.uid === UID, cancels[0]);
  check("...and the item ends cancelled", item?.state.kind === "cancelled", item);
  s.close();
}

finish();
