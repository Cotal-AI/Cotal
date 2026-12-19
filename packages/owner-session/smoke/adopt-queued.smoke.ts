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
import { isDeepStrictEqual } from "node:util";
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
  generation = 0;
  credentialGeneration() { return this.generation; }
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin?: ProcessPin, args?: Record<string, unknown>) => unknown>();
  private presenceListeners = new Set<() => void>();
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    const generation = this.generation;
    return { data: await answer(pin, args), process: pin!, generation };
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

// A late cancel can be the last reply from the process. A separate state read would find nobody.
for (const state of [
  { kind: "started" },
  { kind: "refused", code: "failed-precondition", message: "this model takes no images" },
  { kind: "unknown", code: "internal", message: "handover uncertain" },
]) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("sent", () => list("rt1", 1, [turnRow(A, 1, "queued")]));
  seat.answers.set("command-cancel", (pin) => {
    seat.setPresence(undefined);
    throw new CallRefused("too late", "conflict", "not-executed", pin, [{ kind: "ai.cotal.agent.command-state", state }]);
  });
  seat.answers.set("command-state", (pin) => { throw new CallRefused("gone", "unavailable", "not-executed", pin); });
  const s = openSession(seat);
  await settle();
  const item = await s.cancel(A);
  check(`${state.kind}: the cancel reply keeps the final state and reason after exit`, item?.id === A && isDeepStrictEqual(item.state, state) && isDeepStrictEqual(s.state().sent, [item]));
  check(`${state.kind}: one cancel and no second read`, seat.sentTo("command-cancel").length === 1 && seat.sentTo("command-state").length === 0);
  s.close();
}

// Without a usable terminal detail, follow the original id as before.
for (const test of ["taken", "cancelled", "malformed", "wrong id", "duplicate", "process", "credential", "outcome"]) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("sent", () => list("rt1", 1, [turnRow(A, 1, "queued")]));
  seat.answers.set("command-cancel", (pin) => {
    const state = test === "malformed" ? { kind: "refused", code: "internal", message: "wrong code" }
      : { kind: test === "taken" || test === "cancelled" ? test : "started" };
    const detail = { kind: "ai.cotal.agent.command-state", state, ...(test === "wrong id" ? { id: "other" } : {}) };
    if (test === "credential") seat.generation++;
    throw new CallRefused("too late", "conflict", test === "outcome" ? "unknown" : "not-executed",
      test === "process" ? { uid: UID, runtimeId: "rt2" } : pin, test === "duplicate" ? [detail, detail] : [detail]);
  });
  seat.answers.set("command-state", () => ({ state: { kind: "taken" } }));
  const s = openSession(seat);
  await settle();
  const item = await s.cancel(A);
  const reads = seat.sentTo("command-state");
  check(`${test}: follow the pinned id once`, item?.state.kind === "taken" && reads.length === 1 && reads[0]?.args.id === A && reads[0]?.pin?.runtimeId === "rt1");
  s.close();
}

// An interrupted observation and an absent process both report unavailable, with different outcomes.
for (const command of ["command-cancel", "command-state"]) {
  for (const outcome of ["unknown", "not-executed"] as const) {
    const seat = new FakeSeat();
    seat.presenceNow = at("rt1", 1);
    seat.answers.set("sent", () => list("rt1", 1, [turnRow(A, 1, "queued")]));
    const failure = new CallRefused("no reply", "unavailable", outcome, { uid: UID, runtimeId: "rt1" });
    seat.answers.set(command, () => { throw failure; });
    const s = openSession(seat);
    await settle();
    const answer = await (command === "command-cancel" ? s.cancel(A) : s.follow(A)).catch((e: unknown) => e);
    if (outcome === "not-executed") {
      check(`${command}: no responder leaves the unfinished item lost`, s.state().sent[0]?.state.kind === "lost");
    } else {
      check(`${command}: an interrupted call rejects without losing the queued id`, answer === failure && s.state().sent[0]?.state.kind === "queued");
      const status = command === "command-cancel" ? "cancelled" : "started";
      seat.answers.set("sent", () => list("rt1", 2, [turnRow(A, 1, status)]));
      seat.setPresence({ ...at("rt1", 2), sent: { seq: 2, waiting: 0 } });
      await settle();
      check(`${command}: the later list settles the original item`, s.state().sent.length === 1 && s.state().sent[0]?.id === A && s.state().sent[0]?.state.kind === status);
    }
    check(`${command} ${outcome}: no retry or resubmission`, seat.sentTo(command).length === 1 && seat.sentTo("turn").length === 0);
    s.close();
  }
}

// ── the process that queued it was replaced: the cancel is refused here, with no call ──
for (const [what, next] of [["runtime", at("rt2", 2)], ["lifecycle", at("rt1", 2, "v".repeat(26))]] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("sent", (pin) => list(pin!.runtimeId, pin!.runtimeId === "rt1" && pin!.uid === UID ? 1 : 2, [turnRow(A, 1, "queued")]));
  seat.answers.set("command-cancel", () => ({ state: { kind: "cancelled" } }));
  const s = openSession(seat);
  await settle();
  seat.setPresence(next);
  let refused: unknown;
  try { await s.cancel(A); } catch (e) { refused = e; }
  check(`a replaced process (${what} changed) refuses the cancel of an adopted item`, refused instanceof Error && /another process now serves the agent/.test((refused as Error).message), refused);
  check(`...and sends no command-cancel (${what})`, seat.sentTo("command-cancel").length === 0, seat.calls);
  s.close();
}

// ── only `queued` is adopted ──
{
  const T = "t".repeat(26);
  const S = "s".repeat(26);
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("sent", (pin) => list(pin!.runtimeId, 1, [turnRow(T, 1, "taken"), turnRow(S, 2, "started")]));
  seat.answers.set("command-cancel", () => ({ state: { kind: "cancelled" } }));
  const s = openSession(seat);
  await settle();
  check("taken and started rows are not adopted", s.state().sent.length === 0, s.state().sent);
  const a = await s.cancel(T);
  const b = await s.cancel(S);
  check("...so cancelling them sends nothing", a === undefined && b === undefined && seat.sentTo("command-cancel").length === 0, seat.calls);
  s.close();
}

// ── nothing the earlier session sent is ever sent again ──
{
  const C = "c".repeat(26);
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  const command = { id: C, n: 2, kind: "command", status: "queued", at: ts, target: "command", name: "review" };
  seat.answers.set("sent", (pin) => list(pin!.runtimeId, (seat.presenceNow as { sent: { seq: number } }).sent.seq, [turnRow(A, 1, "queued"), command]));
  seat.answers.set("command-cancel", () => ({ state: { kind: "cancelled" } }));
  seat.answers.set("command-state", () => ({ state: { kind: "queued" } }));
  const s = openSession(seat);
  await settle();
  seat.setPresence(at("rt1", 2));
  await settle();
  await s.follow(C);
  await s.cancel(A);
  const sends = seat.calls.filter((c) => ["turn", "command", "turn-now", "steer"].includes(c.command));
  check("an adopted turn and command show once each, as queued", s.state().sent.length === 2 && s.state().sent.every((i) => i.state.kind === "queued" || i.state.kind === "cancelled"), s.state().sent);
  check("no turn, command or steer is ever sent again", sends.length === 0, sends);
  s.close();
}

// A fresh list can show the accepted write before the reply names its id.
for (const kind of ["turn", "command"] as const) {
  for (const order of ["queued", "started", "refused", "cancelled", "prior", "concurrent", "lost", "other kind", "other runtime", "other lifecycle", "credential"] as const) {
    const seat = new FakeSeat();
    const rowKind = order === "other kind" ? (kind === "turn" ? "command" : "turn") : kind;
    const row = (status: string) => rowKind === "turn" ? turnRow(A, 1, status)
      : { id: A, n: 1, kind: "command", status, at: ts, target: "command", name: "review" };
    seat.presenceNow = at("rt1", 1);
    seat.answers.set("sent", () => list("rt1", 1, order === "prior" ? [row("queued")] : []));
    let resolve!: (out: { id: string }) => void, reject!: (e: Error) => void;
    const reply = new Promise<{ id: string }>((ok, fail) => { resolve = ok; reject = fail; });
    seat.answers.set(kind, () => reply);
    seat.answers.set("command-cancel", () => ({ state: { kind: "cancelled" } }));
    const s = openSession(seat, { now: () => 1 });
    await settle();
    const send = () => kind === "turn" ? s.turn("words 1") : s.run({ target: "command", name: "review" });
    const writes = order === "concurrent" ? [send(), send()] : [send()];
    if (order !== "prior") {
      const runtime = order === "other runtime" ? "rt2" : "rt1";
      seat.presenceNow = at(runtime, 2, order === "other lifecycle" ? "v".repeat(26) : UID);
      seat.answers.set("sent", () => list(runtime, 2, [row("queued")]));
      await s.refreshSent();
    }
    if (order === "started" || order === "refused") {
      seat.presenceNow = at("rt1", 3);
      const final = order === "started" ? row(order) : { ...row(order), code: "failed-precondition" };
      seat.answers.set("sent", () => list("rt1", 3, [final]));
      await s.refreshSent();
    }
    if (order === "cancelled") await s.cancel(A);
    const status = order === "started" || order === "refused" || order === "cancelled" ? order : "queued";
    check(`${kind} ${order}: the list got there first`, s.state().sent[0]?.state.kind === status, s.state().sent);
    if (order === "credential") seat.generation++;
    if (order === "lost") reject(new Error("no reply"));
    else resolve({ id: A });
    const results = await Promise.allSettled(writes);
    const accepted = results.filter((r) => r.status === "fulfilled");
    const expected = order === "queued" || status !== "queued" || order === "concurrent" ? 1 : 0;
    const items = s.state().sent;
    check(`${kind} ${order}: only one matching reply can claim the new row, without replay or regression`,
      accepted.length === expected && accepted.every(({ value }) => value.id === A && value.state.kind === status) &&
      items.length === 1 + writes.length - expected && items.filter((i) => i.state.kind === "lost").length === writes.length - expected &&
      seat.sentTo(kind).length === writes.length, { results, items });
    if (order === "queued") {
      await s.cancel(A);
      const cancels = seat.sentTo("command-cancel");
      check(`${kind}: the original queued id still cancels once`, cancels.length === 1 && cancels[0]?.args.id === A && cancels[0]?.pin?.runtimeId === "rt1", cancels);
    }
    s.close();
  }
}

finish();
