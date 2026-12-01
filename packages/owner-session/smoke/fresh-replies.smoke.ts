/**
 * Every reply judged against the newest runtime and counter the reader has seen (review-5), on
 * `openSession` over a fake transport whose replies the test releases one by one. Each schedule holds
 * an older reply while presence moves on, then releases it:
 *
 *  - R1 prompts: a full `prompt(id)` read from `one` that lands after presence moved to `two`, while
 *    `one`'s list read is still out, is refused, and `one`'s list landing late shows nothing of `one`;
 *  - R1 sent and options: while background reads from `one` are out, presence moves to `two`; `two`'s
 *    replies are taken and `one`'s, landing last, are not shown as the seat's state;
 *  - R1 options(): a direct read pinned to `two` is taken while a background read of `one` is out;
 *  - R2: a full read that answers `open` after a list showed the prompt `closed` and a later list left
 *    it out (the seat keeps 32 closed prompts) still returns `closed`;
 *  - audit: `setOption`, `sentDetail`, `commands` and `usage` replies from a replaced process are not
 *    taken as the seat's;
 *  - review-6 X2: two full reads of one prompt are out while 17 batches of 32 closed prompts push it
 *    out of the lists; both still return `closed`, with no cap to overflow;
 *  - review-6 X1: a direct `options()` reply that lands once presence shows no process is neither
 *    returned nor installed, and `answer()` resolves with a receipt for its own process, with
 *    `current` only while presence still shows that process.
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
const settle = async () => { for (let i = 0; i < 14; i++) await tick(); };
const UID = "u".repeat(26);
const ts = "2026-11-30T00:00:00.000Z";
const P1 = "p".repeat(26);
const ITEM = "i".repeat(26);
type Any = Record<string, unknown>;

/** A handler per command; it may return a promise the test releases. Calls record their pin. */
class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin: ProcessPin | undefined, args: Record<string, unknown>) => unknown>();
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
}
const at = (runtime: string, seq = 1): SeatPresence => ({
  status: "idle", lifecycleUid: UID, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: true, sent: true, options: true, setOption: true },
  prompts: { open: 1, seq }, sent: { waiting: 0, seq }, options: { seq },
} as SeatPresence);
/** A reply the test releases. */
function held<T>() {
  let release!: (v: T) => void;
  const p = new Promise<T>((r) => { release = r; });
  return { wait: () => p, release };
}
const summary = (id: string, state: unknown = { kind: "open" }) => ({ id, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state, kind: "permission", title: "Allow?", contentBytes: 10 });
const prompts = (rt: string, seq: number, open: unknown[] = [summary(P1)], closed: unknown[] = []) => ({ runtime: { id: rt, startedAt: 1 }, seq, open, closed });
const sentRow = (preview: string) => ({ id: ITEM, n: 1, kind: "turn", status: "started", at: ts, preview });
const sent = (rt: string, preview: string) => ({ runtime: { id: rt, startedAt: 1 }, seq: 1, accepted: 1, dropped: 0, items: [sentRow(preview)] });
const option = (name: string) => ({ id: "mode", name, type: "select", applies: "now", value: "plan", choices: [{ value: "plan", name: "Plan" }, { value: "build", name: "Build" }] });
const options = (rt: string, name: string) => ({ supported: true, runtime: { id: rt, startedAt: 1 }, seq: 1, options: [option(name)] });
const content: PromptContent = { kind: "permission", title: "Allow?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const full = async (id: string): Promise<AgentPrompt> => ({ id, digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state: { kind: "open" }, content } as AgentPrompt);
const outcomeOf = (p: Promise<unknown>): Promise<unknown> => p.then((v) => v, (e: unknown) => e);
const closedState = { kind: "closed", at: ts, outcome: { kind: "expired" } };

// ── R1 prompts: a busy list read does not hold the fence back ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  // `one`'s list read and full read are both held.
  const list = held<unknown>(), fullRead = held<{ prompt: AgentPrompt }>();
  seat.answers.set("prompts", (pin) => pin!.runtimeId === "one" ? list.wait() : prompts("two", 1, [summary("q".repeat(26))]));
  seat.answers.set("prompt", () => fullRead.wait());
  s.reconnected();
  await settle();
  const read = outcomeOf(s.prompt(P1));
  await settle();
  seat.setPresence(at("two"));
  await settle();
  fullRead.release({ prompt: await full(P1) });
  const got = await read;
  check("R1 prompts: a full read from `one` landing after presence moved to `two` is refused while `one`'s list read is out", got instanceof Error && /no longer the agent's/.test((got as Error).message), got instanceof Error ? got.message : (got as AgentPrompt).state);
  list.release(prompts("one", 1));
  await settle();
  const ids = s.state().prompts.map((p) => p.id);
  check("...and `one`'s list landing last shows none of `one`'s prompts", !ids.includes(P1), ids);
  s.close();
}

// ── R1 sent and options: background reads of `one` land after `two`'s ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "original"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "Original"));
  const s = openSession(seat);
  await settle();
  const oldSent = held<unknown>(), oldOptions = held<unknown>(), newSent = held<unknown>(), newOptions = held<unknown>();
  seat.answers.set("sent", (pin) => pin!.runtimeId === "one" ? oldSent.wait() : newSent.wait());
  seat.answers.set("options", (pin) => pin!.runtimeId === "one" ? oldOptions.wait() : newOptions.wait());
  s.reconnected();
  await settle();
  seat.setPresence(at("two"));
  await settle();
  // `one`'s replies land while `two`'s are still held: no subscriber state may show them as `two`'s.
  const seen: string[] = [];
  const view = () => [s.state().process?.runtimeId, (s.state().readBack.at(-1)?.item as Any | undefined)?.preview, s.state().options[0]?.name];
  const stop = s.subscribe(() => seen.push(JSON.stringify(view())));
  oldSent.release(sent("one", "original"));
  oldOptions.release(options("one", "Original"));
  await settle();
  check("R1 sent/options: once presence shows `two`, no state shows `one`'s read-back or settings as current", !seen.some((v) => v.includes("original") || v.includes("Original")) && !JSON.stringify(view()).includes("riginal"), { seen, now: view() });
  newSent.release(sent("two", "replacement"));
  newOptions.release(options("two", "Replacement"));
  await settle();
  stop();
  check("...and `two`'s own replies are taken when they land (control)", JSON.stringify(view()) === JSON.stringify(["two", "replacement", "Replacement"]), view());
  s.close();
}

// ── R1 options(): a direct read of the current process while a background read of `one` is out ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "Original"));
  const s = openSession(seat);
  await settle();
  const oldOptions = held<unknown>();
  seat.answers.set("options", (pin) => pin!.runtimeId === "one" ? oldOptions.wait() : options("two", "Replacement"));
  s.reconnected();
  await settle();
  // Presence moves without an event this session acts on (the host updates it, the event is late).
  seat.presenceNow = at("two");
  const direct = await outcomeOf(s.options());
  check("R1 options(): a direct read pinned to `two` is taken while `one`'s background read is out", Array.isArray(direct) && (direct as Any[])[0]?.name === "Replacement", direct instanceof Error ? direct.message : direct);
  oldOptions.release(options("one", "Original"));
  await settle();
  check("...and `one`'s reply landing after it does not replace it", s.state().options[0]?.name === "Replacement", s.state().options);
  s.close();
}

// ── R2: a full read does not take a prompt back from closed after the list forgot it ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one", 1);
  seat.answers.set("prompts", () => prompts("one", 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  const fullRead = held<{ prompt: AgentPrompt }>();
  seat.answers.set("prompt", () => fullRead.wait());
  const read = outcomeOf(s.prompt(P1));
  await settle();
  // The list shows the prompt closed, then a later list leaves it out behind 32 newer closed ones.
  seat.answers.set("prompts", () => prompts("one", 2, [], [summary(P1, closedState)]));
  seat.setPresence(at("one", 2));
  await settle();
  const others = Array.from({ length: 32 }, (_, i) => summary(`c${String(i).padStart(25, "0")}`, closedState));
  seat.answers.set("prompts", () => prompts("one", 3, [], others));
  seat.setPresence(at("one", 3));
  await settle();
  fullRead.release({ prompt: await full(P1) });
  const got = await read as AgentPrompt | Error;
  check("R2: a full read of `open` after the list showed the prompt closed and then forgot it returns closed", !(got instanceof Error) && got.state.kind === "closed", got instanceof Error ? got.message : got.state);
  check("...and the prompt is not shown again", !s.state().prompts.some((p) => p.id === P1), s.state().prompts);
  s.close();
}
{
  // Control: a read started after the list forgot a closed prompt meets what a conforming desk
  // answers for it, `not-found` (SPEC 13.22), and the prompt is not shown.
  const seat = new FakeSeat();
  seat.presenceNow = at("one", 1);
  seat.answers.set("prompts", () => prompts("one", 1, [], [summary(P1, closedState)]));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  seat.answers.set("prompts", () => prompts("one", 2, [], []));
  seat.setPresence(at("one", 2));
  await settle();
  seat.answers.set("prompt", () => { throw new CallRefused(`prompt ${P1} is not known to this runtime`, "not-found", "not-executed"); });
  const got = await outcomeOf(s.prompt(P1));
  check("R2 control: a read started after the list forgot the prompt gets the desk's not-found, and nothing shows", got instanceof CallRefused && got.code === "not-found" && !s.state().prompts.some((p) => p.id === P1), got);
  s.close();
}
// ── X2: the closed fence holds under churn, per read and with no cap ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one", 1);
  seat.answers.set("prompts", () => prompts("one", 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  // Two full reads of the prompt are out at once.
  const first = held<{ prompt: AgentPrompt }>(), second = held<{ prompt: AgentPrompt }>();
  let n = 0;
  seat.answers.set("prompt", () => (n++ === 0 ? first : second).wait());
  const a = outcomeOf(s.prompt(P1)), b = outcomeOf(s.prompt(P1));
  await settle();
  // The list shows it closed, then 17 batches of 32 other closed prompts push it far out (544).
  let seq = 2;
  seat.answers.set("prompts", () => prompts("one", seq, [], [summary(P1, closedState)]));
  seat.setPresence(at("one", seq));
  await settle();
  for (let batch = 0; batch < 17; batch++) {
    seq++;
    const others = Array.from({ length: 32 }, (_, i) => summary(`b${String(batch).padStart(2, "0")}${String(i).padStart(23, "0")}`, closedState));
    seat.answers.set("prompts", () => prompts("one", seq, [], others));
    seat.setPresence(at("one", seq));
    await settle();
  }
  first.release({ prompt: await full(P1) });
  const gotA = await a as AgentPrompt | Error;
  check("X2: a full read of `open` after 17 batches of 32 closed prompts pushed the closed one out still returns closed", !(gotA instanceof Error) && gotA.state.kind === "closed", gotA instanceof Error ? gotA.message : gotA.state);
  second.release({ prompt: await full(P1) });
  const gotB = await b as AgentPrompt | Error;
  check("...and so does the next read of it still out after the first ended", !(gotB instanceof Error) && gotB.state.kind === "closed", gotB instanceof Error ? gotB.message : gotB.state);
  s.close();
}

// ── X1: direct settings with no current source, and an answer's receipt ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "Original"));
  const s = openSession(seat);
  await settle();
  // A direct settings read is out when presence loses the process.
  const direct = held<unknown>();
  seat.answers.set("options", () => direct.wait());
  const read = outcomeOf(s.options());
  await settle();
  seat.setPresence({ status: "offline", lifecycleUid: UID } as SeatPresence);
  await settle();
  // A newer, schema-valid settings list (seq 2), so nothing but the missing source can refuse it.
  direct.release({ ...options("one", "Mode"), seq: 2 });
  const out = await read;
  check("X1 options(): a reply that lands once presence shows no process serving settings is not returned", out instanceof Error, out);
  check("...and its settings are not installed", !s.state().options.some((o) => o.name === "Mode") && s.state().process === undefined, { options: s.state().options, process: s.state().process });
  s.close();
}
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  const reply = held<unknown>();
  seat.answers.set("prompt-answer", () => reply.wait());
  const answered = outcomeOf(s.answer(await full(P1), "allow"));
  await settle();
  seat.setPresence(at("two"));
  await settle();
  const sentAnswer = { kind: "sent", answer: { by: { id: "u_alice.cli", uid: UID, authority: "owner" }, option: "allow", effect: "proceed", at: ts }, delivery: "unconfirmed" };
  reply.release({ state: sentAnswer });
  const receipt = await answered as { process?: { runtimeId?: string }; state?: Any; current?: unknown } | Error;
  check("X1 answer(): a reply from `one` after presence moved to `two` is a receipt for `one`, not `two`'s current state",
    !(receipt instanceof Error) && receipt.process?.runtimeId === "one" && receipt.state?.kind === "sent" && receipt.current === undefined, receipt);
  s.close();
}
{
  // Control: an answer at the process presence still shows carries its current state.
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  const sentAnswer = { kind: "sent", answer: { by: { id: "u_alice.cli", uid: UID, authority: "owner" }, option: "allow", effect: "proceed", at: ts }, delivery: "unconfirmed" };
  seat.answers.set("prompt-answer", () => ({ state: sentAnswer }));
  const receipt = await outcomeOf(s.answer(await full(P1), "allow")) as { current?: Any } | Error;
  check("X1 answer() control: at the same process the receipt carries the current state", !(receipt instanceof Error) && receipt.current?.kind === "sent", receipt);
  s.close();
}

// ── audit: replies to direct calls from a replaced process ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one");
  seat.answers.set("prompts", (pin) => prompts(pin!.runtimeId, 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "original"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "Original"));
  const s = openSession(seat);
  await settle();
  // setOption: the write's reply lands after presence moved to `two`.
  const write = held<unknown>();
  seat.answers.set("set-option", () => write.wait());
  const w = outcomeOf(s.setOption("mode", "build"));
  await settle();
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "Replacement"));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "replacement"));
  seat.setPresence(at("two"));
  await settle();
  write.release({ ...options("one", "Original"), written: "mode" });
  const wrote = await w;
  check("audit setOption: a write's reply from `one` after presence moved to `two` does not replace `two`'s settings", s.state().options[0]?.name === "Replacement" && wrote instanceof Error, { wrote: wrote instanceof Error ? wrote.message : wrote, options: s.state().options });
  // sentDetail, commands and usage: each reply from `one`, released after presence shows `two`.
  for (const [command, run] of [
    ["sent-item", () => s.sentDetail(ITEM)],
    ["commands", () => s.commands()],
    ["usage", () => s.usage()],
  ] as const) {
    const reply = held<unknown>();
    seat.presenceNow = at("one");
    seat.setPresence(at("one", 3));
    await settle();
    seat.answers.set(command, () => reply.wait());
    const call = outcomeOf((run as () => Promise<unknown>)());
    await settle();
    seat.setPresence(at("two", 4));
    await settle();
    reply.release(command === "sent-item" ? { id: ITEM, kind: "turn", state: { kind: "started" }, text: "original" }
      : command === "commands" ? { supported: true, commands: [{ name: "old", target: "command" }] }
      : { supported: true, context: { used: 1, size: 2 } });
    const out = await call;
    check(`audit ${command}: a reply from \`one\` after presence moved to \`two\` is not taken as the seat's`, out instanceof Error, out);
  }
  s.close();
}

// ── Y1: a presence gap does not let an older full read reopen a closed prompt ──
for (const gap of [true, false]) {
  const seat = new FakeSeat();
  seat.presenceNow = at("one", 1);
  seat.answers.set("prompts", () => prompts("one", 1));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  const fullRead = held<{ prompt: AgentPrompt }>();
  seat.answers.set("prompt", () => fullRead.wait());
  const read = outcomeOf(s.prompt(P1));
  await settle();
  // A list marks the prompt closed.
  seat.answers.set("prompts", () => prompts("one", 2, [], [summary(P1, closedState)]));
  seat.setPresence(at("one", 2));
  await settle();
  // The roster row goes missing and comes back with the same process and counter; the list refresh
  // that follows is held, so the old full read lands first.
  const refresh = held<unknown>();
  if (gap) {
    seat.answers.set("prompts", () => refresh.wait());
    seat.setPresence(undefined);
    await settle();
    seat.setPresence(at("one", 2));
    await settle();
  }
  fullRead.release({ prompt: await full(P1) });
  const got = await read as AgentPrompt | Error;
  check(gap ? "Y1: after a same-process presence gap, an older full read of `open` still returns closed" : "Y1 control: with no gap, the older full read returns closed",
    !(got instanceof Error) && got.state.kind === "closed", got instanceof Error ? got.message : got.state);
  if (gap) {
    refresh.release(prompts("one", 2, [], [summary(P1, closedState)]));
    await settle();
    check("...and the prompt is not shown open once the list is read again", !s.state().prompts.some((p) => p.id === P1), s.state().prompts);
  }
  s.close();
}

// ── X3: a presence gap at the same runtime and counter ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("one", 5);
  seat.answers.set("prompts", () => prompts("one", 5));
  seat.answers.set("sent", (pin) => sent(pin!.runtimeId, "x"));
  seat.answers.set("options", (pin) => options(pin!.runtimeId, "x"));
  const s = openSession(seat);
  await settle();
  const before = s.state().prompts.length;
  // The roster row goes missing for a moment, then comes back at the same (runtime, seq).
  seat.setPresence(undefined);
  await settle();
  const during = s.state().prompts.length;
  seat.setPresence(at("one", 5));
  await settle();
  check("X3: a prompt shown before a presence gap is dropped during it (control)", before === 1 && during === 0, { before, during });
  check("X3: when presence comes back at the same runtime and counter, the list is read again and the prompt shows", s.state().prompts.length === 1, s.state().prompts);
  s.close();
}

finish();
