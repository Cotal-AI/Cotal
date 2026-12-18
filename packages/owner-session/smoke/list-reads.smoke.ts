/**
 * The list reads of `openSession` under the reader rules of SPEC 13.22 (review-3 D6 and B2), over a
 * fake transport:
 *
 *  - a prompt list read whose reply lands after presence stopped showing prompts is dropped: no
 *    prompt of a process that is gone shows as open, and the list says it is stale;
 *  - a reconnect while a read is out, with presence unchanged, still reads the list again once that
 *    older read lands, for the prompt list, the read-back list and the settings;
 *  - presence that moves twice, once while the first read is out and once while its follow-up is
 *    out, is read up to the last move without a further presence event;
 *  - `prompt(id)` refused `failed-precondition` with the prompt's closed state takes that state;
 *  - `unavailable` from `prompt`, `prompt-answer` or `prompts` retires the prompts shown;
 *  - a read-back list at a `seq` already taken with other content keeps the first rows and is read
 *    again with presence quiet, a bounded number of times.
 *
 * Imports only `session.js` and `transport.js`, so it runs against a source tree without the change.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptContent } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const UID = "u".repeat(26);
const ts = "2026-11-30T00:00:00.000Z";
const P1 = "p".repeat(26);
const A = "a".repeat(26);
const B = "b".repeat(26);
type Command = "prompts" | "sent" | "options";

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin?: ProcessPin) => unknown>();
  private presenceListeners = new Set<() => void>();
  private reconnectListeners = new Set<() => void>();
  async call(command: string, _args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(pin), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  watchReconnect(onReconnect: () => void) { this.reconnectListeners.add(onReconnect); return () => void this.reconnectListeners.delete(onReconnect); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  reconnect() { for (const l of this.reconnectListeners) l(); }
  reads(command: string) { return this.calls.filter((c) => c.command === command).length; }
}
const at = (runtime: string, seq: number): SeatPresence => ({
  status: "idle", lifecycleUid: UID, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true, options: true },
  prompts: { open: 1, seq }, sent: { waiting: 0, seq }, options: { seq },
} as SeatPresence);
const summary = (id: string) => ({ id, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state: { kind: "open" }, kind: "permission", title: "Allow?", contentBytes: 10 });
const turnRow = (id: string, n: number) => ({ id, n, kind: "turn", status: "started", at: ts, preview: `words ${n}` });
const lists = {
  prompts: (rt: string, seq: number) => ({ runtime: { id: rt, startedAt: 1 }, seq, open: [summary(P1)], closed: [] }),
  sent: (rt: string, seq: number) => ({ runtime: { id: rt, startedAt: 1 }, seq, accepted: 1, dropped: 0, items: [turnRow(A, 1)] }),
  options: (rt: string, seq: number) => ({ supported: true, runtime: { id: rt, startedAt: 1 }, seq, options: [] }),
} as const;
const answerAll = (seat: FakeSeat, except?: Command) => {
  for (const c of ["prompts", "sent", "options"] as const) if (c !== except) seat.answers.set(c, (pin) => lists[c](pin!.runtimeId, (seat.presenceNow as { prompts?: { seq: number } } | undefined)?.prompts?.seq ?? 1));
};
/** A handler whose first call waits for `release`. */
const gated = <T>(answer: (pin?: ProcessPin) => T) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let first = true;
  return { release: () => release(), answer: async (pin?: ProcessPin) => { if (first) { first = false; await gate; } return answer(pin); } };
};
const content: PromptContent = { kind: "permission", title: "Allow?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const full = async (id: string): Promise<AgentPrompt> => ({ id, digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state: { kind: "open" }, content } as AgentPrompt);

// ── a prompts reply that lands after presence stopped showing prompts ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  const g = gated((pin) => lists.prompts(pin!.runtimeId, 1));
  seat.answers.set("prompts", g.answer);
  answerAll(seat, "prompts");
  const s = openSession(seat);
  await settle();
  // The process goes offline while the read is out; its reply then lands. Every state the session
  // shows from then on is recorded, so a prompt shown for a moment counts as shown.
  seat.setPresence({ status: "offline", lifecycleUid: UID });
  const shownAfter: number[] = [];
  const stop = s.subscribe((state) => shownAfter.push(state.prompts.length));
  g.release();
  await settle();
  stop();
  check("a prompts reply that lands after presence shows the process gone is dropped: no prompt shows", s.state().prompts.length === 0, s.state().prompts);
  check("...not even for one state between the reply and the next read", shownAfter.every((n) => n === 0), shownAfter);
  s.close();
}

// ── a reconnect while a read is out, presence unchanged ──
for (const command of ["prompts", "sent", "options"] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  const g = gated((pin) => lists[command](pin!.runtimeId, 1));
  seat.answers.set(command, g.answer);
  answerAll(seat, command);
  const s = openSession(seat);
  await settle();
  // The host reconnects while the first read is out: what that read answers may predate the drop.
  seat.reconnect();
  await settle();
  const before = seat.reads(command);
  g.release();
  await settle();
  check(`${command}: a reconnect while a read was out, presence unchanged, still reads the list again after that read`, seat.reads(command) > before, { before, after: seat.reads(command) });
  s.close();
}

// ── presence that moves during the read and again during its follow-up ──
for (const command of ["prompts", "sent", "options"] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  const gates: (() => void)[] = [];
  seat.answers.set(command, async (pin) => {
    const seq = (seat.presenceNow as { prompts: { seq: number } }).prompts.seq;
    if (gates.length < 2) await new Promise<void>((r) => gates.push(r));
    return lists[command](pin!.runtimeId, seq);
  });
  answerAll(seat, command);
  const s = openSession(seat);
  await settle();
  seat.setPresence(at("rt1", 2));
  await settle();
  gates[0]!();
  await settle();
  // The follow-up for seq 2 is out; presence moves once more with no event the session acts on.
  seat.presenceNow = at("rt1", 3);
  gates[1]!();
  await settle();
  const last = seat.calls.filter((c) => c.command === command).length;
  check(`${command}: presence that moved again while the follow-up read was out is read up to its last move`, last >= 3, { reads: last });
  s.close();
}

// ── prompt(id): a closed state in a refusal, and a process that is gone ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  answerAll(seat);
  const s = openSession(seat);
  await settle();
  const closed = { kind: "closed", at: ts, outcome: { kind: "expired" } };
  seat.answers.set("prompt", () => { throw new CallRefused(`prompt ${P1} is closed`, "failed-precondition", "not-executed", undefined, [{ kind: "ai.cotal.agent.prompt-state", state: closed }]); });
  await s.prompt(P1).catch(() => undefined);
  check("prompt(id) refused failed-precondition with the prompt's closed state takes it: the prompt no longer shows", s.state().prompts.length === 0, s.state().prompts);
  s.close();
}
for (const command of ["prompt", "prompt-answer", "prompts"] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  answerAll(seat);
  const s = openSession(seat);
  await settle();
  const shown = s.state().prompts.length;
  seat.answers.set(command, () => { throw new CallRefused("no process answered", "unavailable", "not-executed"); });
  if (command === "prompt") await s.prompt(P1).catch(() => undefined);
  else if (command === "prompt-answer") await s.answer(await full(P1), "allow").catch(() => undefined);
  else { s.reconnected(); await settle(); }
  check(`unavailable from ${command} retires the prompts shown, since their process is gone`, shown === 1 && s.state().prompts.length === 0, { shown, after: s.state().prompts });
  check(`...and the prompt list says it is stale, not empty (${command})`, typeof s.state().promptsStale === "string", s.state().promptsStale);
  s.close();
}

// ── a read-back list at an equal seq with other content ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 5);
  answerAll(seat, "sent");
  let reply: unknown = { runtime: { id: "rt1", startedAt: 1 }, seq: 5, accepted: 1, dropped: 0, items: [turnRow(A, 1)] };
  seat.answers.set("sent", () => reply);
  const s = openSession(seat);
  await settle();
  const rows = () => s.state().readBack.map((r) => r.item.id);
  check("the first read-back list at seq 5 is taken (control)", rows().join() === A, rows());
  // A reconnect with presence quiet reads a different, valid list at the same seq.
  reply = { runtime: { id: "rt1", startedAt: 1 }, seq: 5, accepted: 1, dropped: 0, items: [turnRow(B, 1)] };
  const before = seat.reads("sent");
  s.reconnected();
  await settle();
  const after = seat.reads("sent") - before;
  check("a different list at a seq already taken keeps the first rows", rows().join() === A, rows());
  check("...and is read again with presence quiet", after >= 2, { reads: after });
  check("...a bounded number of times", after <= 4, { reads: after });
  check("...and the list says why it may be out of date", typeof s.state().readBackStale === "string" && /two different lists/.test(s.state().readBackStale!), s.state().readBackStale);
  s.close();
}

// A refusal reason must belong to the code the kept row reports, even with no text to compare.
for (const item of [
  { kind: "turn", images: 1 },
  { kind: "command", target: "command", name: "compact" },
  { kind: "steer", preview: "words", key: "steer-key-0123456789", run: { threadId: "thread", runId: "run" } },
]) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  answerAll(seat, "sent");
  const list = { ...lists.sent("rt1", 1), items: [{ ...item, id: A, n: 1, at: ts, status: "refused", code: "failed-precondition" }] };
  seat.answers.set("sent", () => list);
  const detail = (code: string) => ({ runtime: list.runtime, seq: 1, id: A, ...(item.preview ? { text: item.preview } : {}),
    state: { kind: "refused", code, message: "reason" } });
  const s = openSession(seat);
  await settle();
  seat.answers.set("sent-item", () => detail("failed-precondition"));
  const match = await s.sentDetail(A);
  check(`${item.kind}: the matching refusal shows its reason without refreshing`, match.agrees && match.message === "reason" && s.state().readBackFresh === true && seat.reads("sent") === 1);
  const refresh = gated(() => list);
  seat.answers.set("sent", refresh.answer);
  seat.answers.set("sent-item", () => detail("unavailable"));
  const mismatch = await s.sentDetail(A);
  check(`${item.kind}: a different refusal code hides the reason`, !mismatch.agrees && mismatch.message === undefined, mismatch);
  check(`${item.kind}: freshness is withdrawn while the list is read again`, !s.state().readBackFresh && seat.reads("sent") === 2);
  refresh.release();
  await settle();
  check(`${item.kind}: one refresh keeps the original code without resending`, s.state().readBackFresh === true && s.state().readBack[0]?.item.code === "failed-precondition"
    && seat.reads("sent") === 2 && seat.reads(item.kind) === 0);

  // The paired read has already taken its list when the detail contradicts it.
  const order = gated(() => ({ runtime: list.runtime, seq: list.seq, order: [] }));
  seat.answers.set("queue", order.answer);
  const opening = s.queueOrder();
  await settle();
  check(`${item.kind}: the queue reply is pending after the list`, seat.reads("sent") === 3 && seat.reads("queue") === 1);
  const conflict = await s.sentDetail(A);
  check(`${item.kind}: the conflicting detail stays hidden during a queue read`, !conflict.agrees && conflict.message === undefined && !s.state().readBackFresh);
  order.release();
  const queue = await opening;
  check(`${item.kind}: the interrupted pair reads both lists again without resending`, queue.read === "served" && !queue.stale
    && s.state().readBackFresh === true && seat.reads("sent") === 4 && seat.reads("queue") === 2 && seat.reads(item.kind) === 0);
  s.close();
}

// Retained rows and the absence of a stale warning do not establish freshness.
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  answerAll(seat);
  const s = openSession(seat);
  check("no fresh list before the first answer", !s.state().readBackFresh);
  await settle();
  check("the first matching list is fresh", s.state().readBackFresh === true);
  const changes: boolean[] = [];
  // Reconnect also notifies about other lists. Count only changes in freshness.
  s.subscribe((state) => {
    const fresh = state.readBackFresh === true;
    if (changes.at(-1) !== fresh) changes.push(fresh);
  });
  const first = gated(() => lists.sent("rt1", 1));
  const second = gated(() => lists.sent("rt1", 1));
  seat.answers.set("sent", first.answer);
  seat.reconnect();
  check("a reconnect withdraws freshness immediately, without a stale warning or dropping rows",
    !s.state().readBackFresh && !s.state().readBackStale && s.state().readBack[0]?.item.id === A);
  seat.answers.set("sent", second.answer);
  seat.reconnect();
  first.release();
  await settle();
  check("the overtaken answer cannot restore freshness", !s.state().readBackFresh && !changes.includes(true), changes);
  second.release();
  await settle();
  check("the same rows and sequence notify on recovery", changes.join() === "false,true", changes);
  seat.setPresence({ ...at("rt1", 1), lifecycleUid: "v".repeat(26) });
  check("the same runtime on another lifecycle does not inherit freshness", !s.state().readBackFresh);
  seat.setPresence({ status: "offline", lifecycleUid: UID });
  check("no freshness offline", !s.state().readBackFresh);
  s.close();
}

for (const test of ["credential", "answer generation", "answer process", "failed read", "sequence"] as const) {
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  answerAll(seat);
  let generation = 0;
  let notify!: (value: number) => void;
  const call = seat.call.bind(seat);
  const s = openSession(Object.assign(seat, {
    credentialGeneration: () => generation,
    watchCredential(fn: typeof notify) { notify = fn; return () => {}; },
    async call(...args: Parameters<typeof call>): Promise<CallAnswer> {
      const dispatched = generation;
      const answer = await call(...args);
      if (args[0] !== "sent" || seat.reads("sent") === 1) return answer;
      return { data: answer.data, generation: test === "answer generation" ? 99 : dispatched,
        process: test === "answer process" ? { ...answer.process, uid: "other" } : answer.process };
    },
  }));
  await settle();
  const gate = gated(() => {
    if (test === "failed read") throw new Error("offline");
    return lists.sent("rt1", test === "sequence" ? 2 : 1);
  });
  seat.answers.set("sent", gate.answer);
  if (test === "credential") notify(++generation);
  else if (test === "sequence") seat.setPresence(at("rt1", 2));
  else seat.reconnect();
  check(`${test}: freshness withdrawn during refresh`, !s.state().readBackFresh && seat.reads("sent") === 2);
  gate.release();
  await settle();
  const current = test === "credential" || test === "sequence";
  check(`${test}: only the current answer restores freshness`, (s.state().readBackFresh === true) === current &&
    seat.reads("sent") === 2 && s.state().readBack[0]?.item.id === A, s.state().readBackStale);
  s.close();
}

finish();
