/**
 * `session-steer` on `openSession` (SPEC 13.22, agent cluster revision 18), over a fake transport.
 * Each cell carries its control: the flag and its timing words, a send pinned to the process presence
 * shows with a 15 s request time, a repeat carried to the first process after presence moved, the
 * reader labels for each answer, and no repeat after a not-executed refusal or past 15 minutes. A
 * repeat is always a lookup, its own refusal keeps the first send's label, a not-found says the agent
 * has no record, and only a route failure says the check could not reach the agent.
 *
 * Run: tsx packages/owner-session/smoke/session-steer.smoke.ts
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { NotServed, openSession, servesOf } from "../src/session.js";
import { SESSION_STEER_CALL_MS, SessionSteerKeys, sessionSteerLabel } from "../src/session-steer.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const UID = "u".repeat(26);

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin; deadlineMs?: number }[] = [];
  answer: (args: Record<string, unknown>) => unknown = () => ({ id: "a".repeat(26), state: "queued" });
  private listeners = new Set<() => void>();
  constructor(serves: Record<string, unknown>, runtime = "rt1") { this.presenceNow = this.row(serves, runtime); }
  row(serves: Record<string, unknown>, runtime: string): SeatPresence {
    return { status: "working", lifecycleUid: UID, runtime: { id: runtime }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, ...serves } } as SeatPresence;
  }
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin, deadlineMs?: number): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}), ...(deadlineMs !== undefined ? { deadlineMs } : {}) });
    if (command !== "session-steer") throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: this.answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.listeners.add(onChange); return () => void this.listeners.delete(onChange); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  move(runtime: string) { this.presenceNow = this.row({ sessionSteer: true }, runtime); for (const l of this.listeners) l(); }
}

// ── presence: the flag and the timing words ──
const p = (e: Record<string, unknown>) => ({ status: "working", lifecycleUid: UID, runtime: { id: "rt1" }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, ...e } }) as SeatPresence;
const s1 = servesOf(p({ sessionSteer: true, steerReach: "tool-boundary", steerAs: "user" }));
check("sessionSteer shows with its timing words", s1.sessionSteer && !s1.steer && s1.steerReach === "tool-boundary" && s1.steerAs === "user");
const s2 = servesOf(p({ steerReach: "tool-boundary" }));
check("control: with neither flag, no timing word shows", !s2.sessionSteer && s2.steerReach === undefined);
const s3 = servesOf(p({ steer: true, sessionSteer: true }));
check("a row claiming both flags is trusted for neither, nor for its timing words", !s3.sessionSteer && !s3.steer && s3.steerReach === undefined);
const s4 = servesOf(p({ steer: true, steerReach: "next-request" }));
check("control: a row claiming steer alone is trusted for steer and its word", s4.steer && !s4.sessionSteer && s4.steerReach === "next-request");

// ── a send ──
{
  const seat = new FakeSeat({ sessionSteer: true });
  const s = openSession(seat);
  const item = await s.sessionSteer("check the tests");
  const call = seat.calls.find((c) => c.command === "session-steer");
  check("a send goes to the process presence shows, with the owner's text, a fresh key and a 15 s request time",
    call?.pin?.runtimeId === "rt1" && call.args.text === "check the tests" && /^[A-Za-z0-9_-]{16,64}$/.test(String(call.args.key)) && call.deadlineMs === SESSION_STEER_CALL_MS && SESSION_STEER_CALL_MS >= 12_000);
  check("queued shows as Sent", item.shown === "sent" && sessionSteerLabel(item) === "Sent");

  // The answer was lost; presence moved to another runtime. The repeat goes to the first one.
  seat.answer = () => { throw new CallRefused("no reply", "deadline-exceeded", "unknown"); };
  const lost = await s.sessionSteer("more words");
  check("deadline-exceeded shows as not known", lost.shown === "not-known" && sessionSteerLabel(lost) === "Not known if it arrived");
  seat.move("rt2");
  seat.answer = () => ({ id: "b".repeat(26), state: "handed-over" });
  const again = await s.sessionSteer("more words", lost.key);
  const repeat = seat.calls.at(-1);
  check("the repeat carries the runtime the first request went to, not the one presence shows now, and is a lookup",
    repeat?.pin?.runtimeId === "rt1" && repeat.args.key === lost.key && repeat.args.lookup === true);
  check("control: a first send is not a lookup", seat.calls.find((c) => c.command === "session-steer")?.args.lookup === undefined);
  check("handed-over shows as handed to the agent, not confirmed", again.shown === "handed-over" && sessionSteerLabel(again) === "Handed to the agent, not confirmed yet");
  const fresh = await s.sessionSteer("new words");
  check("control: a new send goes to the runtime presence shows now", seat.calls.at(-1)?.pin?.runtimeId === "rt2" && fresh.shown === "handed-over");
  const other = await s.sessionSteer("other text", lost.key).then(() => "sent", (e: Error) => e.message);
  check("a repeat with other text is refused before anything is sent", other.includes("same text"));

  seat.answer = () => ({ id: "c".repeat(26), state: "turn-started", changed: true });
  const changed = await s.sessionSteer("x");
  check("changed adds the harness note", sessionSteerLabel(changed).includes("changed the message"));

  seat.answer = () => { throw new CallRefused("busy", "unavailable", "not-executed"); };
  const before = seat.calls.length;
  const refused = await s.sessionSteer("y");
  check("not-executed shows as not sent, with the reason", refused.shown === "not-sent" && sessionSteerLabel(refused).startsWith("Not sent: busy"));
  const reuse = await s.sessionSteer("y", refused.key).then(() => "sent", (e: Error) => e.message);
  check("a key refused before dispatch is forgotten, so it is never repeated", reuse.includes("no such session-steer key") && seat.calls.length === before + 1);
}

// ── not served ──
{
  const seat = new FakeSeat({ steer: true });
  const s = openSession(seat);
  const r = await s.sessionSteer("hi").then(() => undefined, (e: unknown) => e);
  check("a seat without sessionSteer refuses before anything is sent, and never falls back to steer", r instanceof NotServed && seat.calls.length === 0);
}

// ── the repeat window ──
{
  let t = 0;
  const keys = new SessionSteerKeys(() => t);
  const pin = { uid: UID, runtimeId: "rt1" };
  const k = keys.fresh(pin, "w");
  keys.done(k, "not-known");
  t = 15 * 60_000 - 1;
  const inside = keys.again(k, "w");
  keys.done(k, "not-known");
  t = 15 * 60_000;
  const past = (() => { try { keys.again(k, "w"); return "allowed"; } catch (e) { return (e as Error).message; } })();
  check("a key repeats within 15 minutes of the first request, and not after", inside.runtimeId === "rt1" && past.includes("repeat window"));
}

// ── a repeat never relabels the first send ──
{
  const seat = new FakeSeat({ sessionSteer: true });
  const s = openSession(seat);
  seat.answer = () => { throw new CallRefused("no reply", "deadline-exceeded", "unknown"); };
  const lost = await s.sessionSteer("first words");
  check("control: an unknown item inside its window is offered a repeat", lost.shown === "not-known" && s.sessionSteerRepeatable(lost.key));
  const pin = { uid: UID, runtimeId: "rt1" };
  seat.answer = () => { throw new CallRefused("no responder for agent.session-steer", "unavailable", "not-executed", pin, [{ kind: "ai.cotal.ep.unanswered" }]); };
  const repeat = await s.sessionSteer("first words", lost.key);
  check("a lost first answer, then a no-responder lookup, keeps \"Not known if it arrived\" and says the check could not reach the agent",
    repeat.shown === "not-known" && sessionSteerLabel(repeat) === "Not known if it arrived. The check could not reach the agent." && s.sessionSteerRepeatable(lost.key), repeat);
  seat.answer = () => { throw new CallRefused("the call was REFUSED BY THE BROKER", "permission-denied", "not-executed", pin); };
  const denied = await s.sessionSteer("first words", lost.key);
  check("a publish denial on a lookup keeps the label and says it could not reach the agent", denied.shown === "not-known" && denied.checkFailed === true);

  // E4: an answer the agent sent is not a failure to reach it.
  seat.answer = () => { throw new CallRefused("it is not known whether the words arrived", "unavailable", "unknown", pin); };
  const agentUnknown = await s.sessionSteer("first words", lost.key);
  check("an agent's own unknown on a lookup shows \"Not known if it arrived\" with no \"could not reach\"",
    sessionSteerLabel(agentUnknown) === "Not known if it arrived" && agentUnknown.checkFailed === undefined, agentUnknown);

  // E1 (d): a lookup refused for any reason sends nothing more.
  for (const [what, e] of [
    ["bad-request for an unknown field", new CallRefused("lookup is not a known field", "bad-request", "not-executed", pin)],
    ["unimplemented", new CallRefused("serves no session steer", "unimplemented", "not-executed", pin)],
  ] as const) {
    seat.answer = () => { throw e; };
    const before = seat.calls.length;
    const r = await s.sessionSteer("first words", lost.key);
    check(`a lookup refused with ${what} keeps "Not known if it arrived", never "Not sent", and sends one call only`,
      r.shown === "not-known" && sessionSteerLabel(r).startsWith("Not known if it arrived") && seat.calls.length === before + 1 && seat.calls.at(-1)?.args.lookup === true, r);
  }

  seat.answer = () => { throw new CallRefused("closed", "failed-precondition", "not-executed"); };
  const first = await s.sessionSteer("other words");
  check("a first send refused not-executed shows \"Not sent\"", first.shown === "not-sent" && sessionSteerLabel(first).startsWith("Not sent"));

  seat.answer = () => ({ id: "d".repeat(26), state: "queued" });
  const settled = await s.sessionSteer("third words");
  const offered = s.sessionSteerRepeatable(settled.key);
  const before = seat.calls.length;
  const tried = await s.sessionSteer("third words", settled.key).then(() => "sent", (e: Error) => e.message);
  check("a settled item offers no repeat, and a repeat of it is refused before anything is sent",
    !offered && tried.includes("already has its answer") && seat.calls.length === before, tried);
}

// ── E1: a lookup that finds no record ──
{
  // (b) The lookup arrives before the original: the agent has no record, so not-found. The original,
  // arriving later, dispatches once. The reader shows the E1 words, never "Not sent".
  const seat = new FakeSeat({ sessionSteer: true });
  const s = openSession(seat);
  seat.answer = () => { throw new CallRefused("no reply", "deadline-exceeded", "unknown"); };
  const lost = await s.sessionSteer("late words");
  const pin = { uid: UID, runtimeId: "rt1" };
  seat.answer = () => { throw new CallRefused("this agent has no record of that key, so whether the words arrived is not known", "not-found", "not-executed", pin); };
  const looked = await s.sessionSteer("late words", lost.key);
  check("a lookup the agent answers not-found shows \"Not known if it arrived. The agent has no record of it.\", never \"Not sent\"",
    looked.shown === "not-known" && sessionSteerLabel(looked) === "Not known if it arrived. The agent has no record of it." && looked.noRecord === true, looked);
  check("control: the not-found lookup leaves the item repeatable as not known", s.sessionSteerRepeatable(lost.key));
  const sends = seat.calls.filter((c) => c.command === "session-steer" && c.args.lookup !== true);
  check("one send carried the words; the lookup carried none to dispatch", sends.length === 1);

  // (c) A repeat always goes to the first request's process pin.
  seat.move("rt9");
  seat.answer = () => ({ id: "e".repeat(26), state: "queued" });
  await s.sessionSteer("late words", lost.key);
  check("a repeat after presence moved still goes to the first request's pin", seat.calls.at(-1)?.pin?.runtimeId === "rt1" && seat.calls.at(-1)?.args.lookup === true);
  check("control: a fresh send after the move goes to the new runtime", (await s.sessionSteer("fresh"), seat.calls.at(-1)?.pin?.runtimeId === "rt9"));
}

finish();
