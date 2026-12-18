import assert from "node:assert/strict";
import type { QueueEntry, QueueOutput, SentOutput } from "@cotal-ai/core/agent-contract";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type SeatPresence, type SessionTransport } from "../src/transport.js";

const first = "a".repeat(26), last = "b".repeat(26);
const runtime = { id: "process", startedAt: 1 };
const pin = { uid: "process-uid", runtimeId: runtime.id };
const entry = (id: string): QueueEntry => ({ id, kind: "turn" });

class Seat implements SessionTransport {
  readonly seat = { owner: "owner", actor: "agent" };
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];
  seq = 2;
  generation = 0;
  turn = true;
  answerOrder: QueueEntry[] = [entry(first), entry(last)];
  readOrder = (): QueueOutput => ({ runtime, seq: this.seq, order: this.answerOrder });
  move: (args: Record<string, unknown>) => unknown = () => { throw new Error("move answer lost"); };
  private presenceChanged = () => {};
  private credentialChanged = (_generation: number) => {};

  async call(name: string, args: Record<string, unknown>, process?: ProcessPin): Promise<CallAnswer> {
    assert.deepEqual(process, pin);
    this.calls.push({ name, args });
    const generation = this.generation;
    let data: unknown;
    if (name === "sent") {
      const out: SentOutput = { runtime, seq: this.seq, accepted: 2, dropped: 0, items: [first, last].map((id, i) => ({
        id, n: i + 1, kind: "turn", status: "queued", at: "2026-12-16T00:00:00.000Z", preview: `turn ${i}`,
      })) };
      data = out;
    } else if (name === "queue") data = this.readOrder();
    else if (name === "queue-move") data = await this.move(args);
    else throw new Error(`unexpected command ${name}`);
    return { data, process: pin, generation: name === "queue-move" ? this.generation : generation };
  }

  presence(): SeatPresence {
    return { status: "busy", lifecycleUid: pin.uid, runtime, sent: { seq: this.seq, waiting: 2 }, agentEndpoint: { interrupt: false, turn: this.turn, images: false, usage: false, sent: true } };
  }
  watchPresence(listener: () => void) { this.presenceChanged = listener; return () => {}; }
  watchCredential(listener: (generation: number) => void) { this.credentialChanged = listener; return () => {}; }
  credentialGeneration() { return this.generation; }
  frames() { return () => {}; }
  async history() { return { events: { frames: [] }, payloads: { frames: [] } }; }
  publish() { this.presenceChanged(); }
  replaceCredential() { this.credentialChanged(++this.generation); }
}

const settle = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

{
  const seat = new Seat();
  let mismatches = 0;
  seat.readOrder = () => ({ runtime, seq: seat.seq, order: ++mismatches === 1 ? [entry(first)] : seat.answerOrder });
  const session = openSession(seat);
  await session.queueOrder();
  assert.equal(mismatches, 2);
  assert.equal(session.state().queue.stale, undefined);
  assert.deepEqual(session.state().queue.order, seat.answerOrder);
  seat.move = () => {
    seat.seq++;
    seat.answerOrder = [entry(last), entry(first)];
    return { id: last, runtime, seq: seat.seq, order: seat.answerOrder };
  };
  await session.queueMove(last, { before: first });
  await settle();
  assert.equal(session.state().queue.attempt?.status, "done");
  assert.deepEqual(session.state().queue.order, seat.answerOrder);
  assert.equal(session.state().queue.seq, 3);

  seat.move = () => { throw new CallRefused("prepare failed", "internal", "not-executed", pin); };
  await session.queueMove(last, { to: "back" }).catch(() => {});
  await settle();
  assert.equal(session.state().queue.attempt?.status, "refused");
  seat.move = () => { throw new Error("reply lost"); };
  await session.queueMove(last, { to: "back" }).catch(() => {});
  await settle();
  assert.equal(session.state().queue.attempt?.status, "unknown");
  const moves = seat.calls.filter((call) => call.name === "queue-move");
  assert.equal(moves.length, 3);
  assert.equal(new Set(moves.map((call) => call.args.key)).size, 3);

  let answer!: (value: unknown) => void;
  seat.move = () => new Promise((resolve) => { answer = resolve; });
  const pending = session.queueMove(last, { to: "front" }).catch(() => {});
  await settle();
  assert.equal(session.state().readBackFresh, true);
  seat.replaceCredential();
  assert.equal(session.state().readBackFresh, undefined);
  await settle();
  assert.equal(session.state().readBackFresh, true);
  assert.equal(session.state().queue.attempt?.status, "unknown");
  answer({ id: last, runtime, seq: seat.seq, order: seat.answerOrder });
  await pending;
  assert.equal(session.state().queue.attempt?.status, "unknown");
  session.close();
}

for (const code of ["unimplemented", "permission-denied"]) {
  const seat = new Seat();
  seat.readOrder = () => { throw new CallRefused(code, code, "not-executed", code === "unimplemented" ? pin : undefined); };
  const session = openSession(seat);
  await session.queueOrder();
  if (code === "unimplemented") assert.equal(session.state().queue.read, "unserved");
  else assert.equal(session.state().queue.edit, "denied");
  await session.queueMove(last, { to: "front" }).catch(() => {});
  assert.equal(seat.calls.filter((call) => call.name === "queue-move" || call.name === "describe").length, 0);
  if (code === "permission-denied") {
    seat.readOrder = () => ({ runtime, seq: seat.seq, order: seat.answerOrder });
    seat.replaceCredential();
    await settle();
    assert.equal(session.state().queue.edit, "ready");
  }
  session.close();
}

{
  const seat = new Seat();
  const session = openSession(seat);
  await session.queueOrder();
  seat.move = () => { throw new CallRefused("harness offline", "unimplemented", "not-executed", pin); };
  await session.queueMove(last, { to: "front" }).catch(() => {});
  await settle();
  assert.equal(session.state().queue.edit, "not-now");
  seat.turn = false;
  seat.publish();
  seat.turn = true;
  seat.publish();
  await settle();
  assert.equal(session.state().queue.edit, "ready");
  session.close();
}

console.log("owner queue refreshes, move outcomes and credential changes passed");
