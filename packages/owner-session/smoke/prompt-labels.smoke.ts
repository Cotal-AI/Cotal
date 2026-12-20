/**
 * The words a reader shows for a prompt (SPEC 13.22), on `PromptList` and `promptOutcomeLabel` with no
 * transport:
 *
 *  - every closed outcome has one label, each saying only what its state carries: an outcome with an
 *    accepted answer never reads as withdrawn; no label names the terminal, orders two answers, names
 *    a destination past Cotal, says "your", or claims the conversation ended;
 *  - losing the prompts (presence shows none, or a call answers `unavailable`) keeps each open or sent
 *    prompt with the can't-be-reached words, and a gap with the same runtime then restores the very
 *    prompt that was open;
 *  - presence under another runtime, also one that serves no prompts yet, shows the replaced words;
 *    a prompt the process had closed is never kept;
 *  - the kept rows are bounded;
 *  - through `OwnerSession`'s public state: a kept prompt follows every later valid reply of its own
 *    runtime (an answer, a full read), an answer from a replaced runtime never fills `current`, and a
 *    known outcome shows in `promptsClosed` with its words, never in `prompts` and never gone, also
 *    when a delayed older list still names the prompt open, and at once when a reply from a replaced
 *    runtime closes a kept prompt (that runtime never lists it again);
 *  - a known closed prompt never shows open again, also after a gap and a delayed list that names it
 *    open, and re-reading a list never evicts a newer outcome from `promptsClosed`;
 *  - `promptsClosed` is derived from the current list and the known outcomes, so a delayed list with
 *    32 older closures cannot hide a newer outcome a single read reported (through the desk's real
 *    `failed-precondition` refusal), also once presence drops that list: outcomes outside a list are
 *    ordered by when they closed; the rank memory never forgets an outcome for a prompt the last list
 *    taken names, and keeps the 256 most recently closed of the others.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { AGENT_PROMPT_STATE_DETAIL, agentPromptDigestAsync, type AgentPrompt, type PromptContent, type PromptState, type PromptSummary, type PromptsOutput } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { OUTCOMES_KEPT_MAX, PROMPT_REPLACED_LABEL, PROMPT_UNREACHABLE_LABEL, PromptList, UNREACHABLE_PROMPTS_MAX, promptOutcomeLabel } from "../src/prompts.js";
import { openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const TS = "2026-12-19T00:00:00.000Z";
const answer = { by: { id: "u_alice.web", uid: "w".repeat(26), authority: "owner" as const }, option: "allow", effect: "proceed" as const, at: TS };
const NONE = { tie: "none" as const };
const id = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(25) + String.fromCharCode(97 + Math.floor(n / 26));
const summary = (n: number, state: PromptState): PromptSummary =>
  ({ id: id(n), digest: `sha256:${"0".repeat(64)}`, openedAt: TS, expiresAt: TS, state, kind: "permission", title: `Allow ${n}?`, contentBytes: 10 });
const list = (runtime: string, seq: number, open: PromptSummary[], closed: PromptSummary[] = []): PromptsOutput =>
  ({ runtime: { id: runtime, startedAt: 1 }, seq, open, closed });
const closedAs = (outcome: unknown): PromptState => ({ kind: "closed", at: TS, outcome } as PromptState);

console.log("\nthe outcome labels");
{
  const cases: [string, PromptState, string | undefined][] = [
    ["open", { kind: "open" }, undefined],
    ["sent", { kind: "sent", answer, delivery: "delivered" }, undefined],
    ["answered", closedAs({ kind: "answered", answer }), "Answered."],
    ["unconfirmed", closedAs({ kind: "unconfirmed", answer, seen: NONE }), "Submitted. The agent did not confirm it applied."],
    ["undelivered", closedAs({ kind: "undelivered", answer }), "Cotal accepted the answer but could not pass it on."],
    ["local", closedAs({ kind: "local", seen: NONE }), "Answered outside Cotal."],
    ["local, late", closedAs({ kind: "local", seen: NONE, late: answer }), "Answered outside Cotal. The answer sent from Cotal was not used."],
    ["expired", closedAs({ kind: "expired" }), "Expired."],
    ["withdrawn", closedAs({ kind: "withdrawn", seen: NONE }), "Closed with no answer from Cotal."],
  ];
  for (const [name, state, want] of cases) check(`${name}: ${JSON.stringify(want)}`, promptOutcomeLabel(state) === want, promptOutcomeLabel(state));
  const labels = [...cases.map(([, s]) => promptOutcomeLabel(s) ?? ""), PROMPT_UNREACHABLE_LABEL, PROMPT_REPLACED_LABEL];
  check("no label claims a restart, an exit or that a process stopped", labels.every((l) => !/restart|exit|stopped|gone/i.test(l)), labels);
  check("no outcome with an accepted answer reads as withdrawn or closed with no answer",
    cases.filter(([, s]) => s.kind === "closed" && "answer" in (s.outcome as object)).every(([, s]) => !/withdrawn|no answer/i.test(promptOutcomeLabel(s)!)));
  check("no label names the terminal, a harness, or claims the conversation ended",
    labels.every((l) => !/terminal|claude|codex|ended with the conversation|moved back/i.test(l)), labels);
  // What each state carries, checked as meaning, not only as words.
  check("no label orders two answers (first, before, after, late, earlier)", labels.every((l) => !/\b(first|before|after|late|earlier|then)\b/i.test(l)), labels);
  check("no label assumes the viewer answered", labels.every((l) => !/\byour\b|\byou\b/i.test(l)), labels);
  check("undelivered says Cotal took the answer and did not pass it on: it names neither the agent nor the harness as the one that refused or stopped waiting",
    /accepted/.test(promptOutcomeLabel(cases[4]![1])!) && !/agent|harness|stopped waiting/i.test(promptOutcomeLabel(cases[4]![1])!));
  check("local with late says the answer from Cotal was not used, and still says it was answered outside Cotal",
    /not used/.test(promptOutcomeLabel(cases[6]![1])!) && promptOutcomeLabel(cases[6]![1])!.startsWith(promptOutcomeLabel(cases[5]![1])!));
  check("only states with an accepted answer mention an answer from Cotal; withdrawn says Cotal gave none",
    /no answer from Cotal/.test(promptOutcomeLabel(cases[8]![1])!) && !/answer from Cotal|sent from Cotal/.test(promptOutcomeLabel(cases[5]![1])!));
}

console.log("\nprompts the reader loses");
const take = (l: PromptList, runtime: string, seq: number) => {
  const open = summary(1, { kind: "open" });
  const sent = summary(2, { kind: "sent", answer, delivery: "unconfirmed" });
  const done = summary(3, closedAs({ kind: "answered", answer }));
  l.presence({ runtime, seq });
  check(`${runtime}@${seq}: the list is taken`, l.take(list(runtime, seq, [open, sent], [done])));
  return { open, sent, done };
};
for (const how of ["presence shows no prompts", "a call answers unavailable"] as const) {
  const l = new PromptList();
  const { open, sent } = take(l, "r1", 3);
  check(`${how}: before, nothing is kept`, l.unreachable().length === 0);
  if (how === "presence shows no prompts") l.presence(undefined);
  else l.gone("r1", "unavailable");
  const rows = l.unreachable();
  check(`${how}: the open and the sent prompt are kept with the can't-be-reached words, and the closed one is not`,
    rows.length === 2 && rows.every((r) => r.why === "unreachable" && r.label === PROMPT_UNREACHABLE_LABEL && r.runtime === "r1")
      && rows[0]!.id === open.id && rows[1]!.id === sent.id && rows[1]!.state.kind === "sent", rows);
  check(`${how}: control, none of them shows as open`, l.open().length === 0, l.open());
  // The same process comes back at the same runtime and counter, and lists its prompts again.
  l.presence({ runtime: "r1", seq: 3 });
  check(`${how}: presence with the same runtime proves nothing more, so the words stay can't-be-reached`,
    l.unreachable().every((r) => r.why === "unreachable"), l.unreachable());
  l.take(list("r1", 3, [open, sent]));
  check(`${how}: the same runtime lists again, the very prompt that was open shows open, and nothing is kept`,
    l.unreachable().length === 0 && l.open().some((p) => p.id === open.id && p.state.kind === "open"), { kept: l.unreachable(), open: l.open() });
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence(undefined);
  check("a gap first: can't be reached", l.unreachable().every((r) => r.why === "unreachable") && l.unreachable().length === 2);
  l.presence({ runtime: "r2", seq: 0 });
  check("then presence under another runtime: the replaced words show",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "replaced" && r.label === PROMPT_REPLACED_LABEL), l.unreachable());
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence({ runtime: "r2", seq: 0 });
  check("presence moving straight to another runtime: kept with the replaced words",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "replaced" && r.label === PROMPT_REPLACED_LABEL), l.unreachable());
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence(undefined, "r1");
  check("control: presence with no prompts field and the same runtime stays can't-be-reached", l.unreachable().every((r) => r.why === "unreachable"), l.unreachable());
  l.presence(undefined, "r2");
  check("presence that shows another runtime and no prompts field yet already shows the replaced words",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "replaced"), l.unreachable());
}

console.log("\nthrough OwnerSession: a kept prompt follows its own runtime, and a known outcome is never hidden");
const UID = "l".repeat(26);
const P1 = id(1);
class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  answers = new Map<string, (pin: ProcessPin | undefined) => unknown>();
  private listeners = new Set<() => void>();
  async call(command: string, _args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    const a = this.answers.get(command);
    if (!a) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await a(pin), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(on: () => void) { this.listeners.add(on); return () => void this.listeners.delete(on); }
  frames(_on: (f: SessionFrame) => void) { return () => {}; }
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.listeners) l(); }
}
const ENDPOINT = { interrupt: false, turn: false, images: false, usage: false };
/** Presence at `runtime`, serving prompts at `seq`, or serving none (a gap) when `seq` is undefined. */
const at = (runtime: string, seq?: number): SeatPresence =>
  ({ status: "idle", lifecycleUid: UID, runtime: { id: runtime }, agentEndpoint: ENDPOINT, ...(seq === undefined ? {} : { prompts: { open: 1, seq } }) } as SeatPresence);
function held<T>() {
  let release!: (v: T) => void;
  const p = new Promise<T>((r) => { release = r; });
  return { wait: () => p, release };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 14; i++) await tick(); };
const content: PromptContent = { kind: "permission", title: "Allow 1?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const fullOf = async (state: PromptState = { kind: "open" }): Promise<AgentPrompt> =>
  ({ id: P1, digest: await agentPromptDigestAsync(content), openedAt: TS, expiresAt: TS, state, content } as AgentPrompt);
const sentState: PromptState = { kind: "sent", answer, delivery: "delivered" };
const closedState = closedAs({ kind: "unconfirmed", answer, seen: NONE });
const outcome = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);
/** A session on runtime r1 listing P1 open at seq 1, with the answer and full read held by the test. */
async function onR1() {
  const seat = new FakeSeat();
  seat.presenceNow = at("r1", 1);
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, [summary(1, { kind: "open" })]));
  const s = openSession(seat);
  await settle();
  return { seat, s };
}
{
  // G1: an answer from a replaced runtime never fills `current`.
  const { seat, s } = await onR1();
  const reply = held<unknown>();
  seat.answers.set("prompt-answer", () => reply.wait());
  const answered = outcome(s.answer(await fullOf(), "allow"));
  await settle();
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, []));
  seat.setPresence(at("r2", 1));
  await settle();
  reply.release({ state: sentState });
  const receipt = await answered as { process?: { runtimeId?: string }; state?: PromptState; current?: PromptState } | Error;
  await settle();
  const row = s.state().promptsUnreachable?.find((r) => r.id === P1);
  check("an answer from r1 that lands once presence shows r2: the kept r1 row moves to sent, with the replaced words",
    row?.state.kind === "sent" && row.runtime === "r1" && row.why === "replaced" && row.label === PROMPT_REPLACED_LABEL, row);
  check("... and the receipt is r1's, with its state and no current", !(receipt instanceof Error) && receipt.process?.runtimeId === "r1" && receipt.state?.kind === "sent" && receipt.current === undefined, receipt);
  s.close();
}
{
  // Control: with presence still on r1, `current` is the answer's state.
  const { seat, s } = await onR1();
  seat.answers.set("prompt-answer", () => ({ state: sentState }));
  const receipt = await s.answer(await fullOf(), "allow");
  check("control: with presence still on r1, current is sent", receipt.current?.kind === "sent", receipt);
  s.close();
}
{
  // G2, full read: a valid reply that is not shown is still recorded on its kept row.
  const { seat, s } = await onR1();
  const reply = held<unknown>();
  seat.answers.set("prompt", () => reply.wait());
  const read = outcome(s.prompt(P1));
  await settle();
  seat.setPresence(at("r1"));
  await settle();
  reply.release({ prompt: await fullOf(sentState) });
  const out = await read;
  await settle();
  check("a full read that lands in a gap is refused as not shown", out instanceof Error && /not shown/.test((out as Error).message), out);
  check("... and its valid state is recorded on the kept row: sent", s.state().promptsUnreachable?.find((r) => r.id === P1)?.state.kind === "sent", s.state().promptsUnreachable);
  s.close();
}
for (const back of ["the same runtime lists the prompt as closed", "a delayed older list still names it open"] as const) {
  // G2: a closed outcome learned in a gap stays shown once the runtime lists again.
  const { seat, s } = await onR1();
  const reply = held<unknown>();
  seat.answers.set("prompt-answer", () => reply.wait());
  const answered = outcome(s.answer(await fullOf(), "allow"));
  await settle();
  seat.setPresence(at("r1"));
  await settle();
  reply.release({ state: closedState });
  await answered;
  await settle();
  check(`${back}: in the gap the closed outcome already shows in promptsClosed, not as a kept row`,
    s.state().promptsClosed?.find((c) => c.id === P1)?.state.kind === "closed" && !s.state().promptsUnreachable?.some((r) => r.id === P1),
    { closed: s.state().promptsClosed, kept: s.state().promptsUnreachable });
  seat.answers.set("prompts", (pin) => back === "the same runtime lists the prompt as closed"
    ? list(pin!.runtimeId, 2, [], [summary(1, closedState)])
    : list(pin!.runtimeId, 1, [summary(1, { kind: "open" })]));
  seat.setPresence(at("r1", back === "the same runtime lists the prompt as closed" ? 2 : 1));
  await settle();
  const st = s.state();
  const shown = st.promptsClosed?.find((c) => c.id === P1);
  check(`${back}: the prompt shows in promptsClosed with its outcome words, and nowhere as open or kept`,
    shown?.state.kind === "closed" && shown.label === promptOutcomeLabel(closedState) && !st.prompts.some((p) => p.id === P1) && !st.promptsUnreachable?.some((r) => r.id === P1),
    { closed: st.promptsClosed, prompts: st.prompts, kept: st.promptsUnreachable });
  s.close();
}
for (const [reply, closes] of [[closedState, true], [sentState, false]] as const) {
  // A replaced runtime never lists its prompts again, so a reply that closes a kept prompt moves it to
  // promptsClosed at once.
  const { seat, s } = await onR1();
  const held1 = held<unknown>();
  seat.answers.set("prompt-answer", () => held1.wait());
  const answered = outcome(s.answer(await fullOf(), "allow"));
  await settle();
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, []));
  seat.setPresence(at("r2", 1));
  await settle();
  held1.release({ state: reply });
  await answered;
  await settle();
  const st = s.state();
  if (closes) check("r1 lists an open prompt, presence shows r2, then r1's reply closes it: it shows in promptsClosed with its outcome words, and not in promptsUnreachable",
    st.promptsClosed?.find((c) => c.id === P1)?.label === promptOutcomeLabel(closedState) && st.promptsClosed?.find((c) => c.id === P1)?.runtime === "r1"
      && !st.promptsUnreachable?.some((r) => r.id === P1), { closed: st.promptsClosed, kept: st.promptsUnreachable });
  else check("control: a reply from r1 that only moves it to sent keeps it in promptsUnreachable with the replaced words, and not in promptsClosed",
    st.promptsUnreachable?.find((r) => r.id === P1)?.state.kind === "sent" && st.promptsUnreachable?.find((r) => r.id === P1)?.why === "replaced"
      && !st.promptsClosed?.some((c) => c.id === P1), { closed: st.promptsClosed, kept: st.promptsUnreachable });
  s.close();
}
{
  // Control: a prompt that was open and is still open shows in `prompts`.
  const { seat, s } = await onR1();
  seat.setPresence(at("r1"));
  await settle();
  seat.setPresence(at("r1", 1));
  await settle();
  const st = s.state();
  check("control: a prompt open before the gap and still open after shows in prompts, not in promptsClosed",
    st.prompts.some((p) => p.id === P1 && p.state.kind === "open") && !st.promptsClosed?.some((c) => c.id === P1), { prompts: st.prompts, closed: st.promptsClosed });
  s.close();
}
for (const closes of [true, false]) {
  // K1: a prompt closes on r1 while listed, presence drops the prompts, then a delayed list at the old
  // counter still names it open. Control: a prompt never closed shows open from that list.
  const { seat, s } = await onR1();
  if (closes) {
    seat.answers.set("prompt-answer", () => ({ state: closedState }));
    await s.answer(await fullOf(), "allow");
    await settle();
    check("K1 setup: the answered prompt is known closed and not open", s.state().promptsClosed?.some((c) => c.id === P1) === true && !s.state().prompts.some((p) => p.id === P1));
  }
  seat.setPresence(at("r1"));
  await settle();
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, [summary(1, { kind: "open" })]));
  seat.setPresence(at("r1", 1));
  await settle();
  const st = s.state();
  if (closes) {
    check("K1: after a gap, a delayed list that still names the closed prompt open leaves it only in promptsClosed",
      !st.prompts.some((p) => p.id === P1) && st.promptsClosed?.some((c) => c.id === P1 && c.state.kind === "closed") === true && !st.promptsUnreachable?.some((r) => r.id === P1),
      { prompts: st.prompts, closed: st.promptsClosed });
    seat.answers.set("prompt", async () => ({ prompt: await fullOf({ kind: "open" }) }));
    const read = await s.prompt(P1).catch((e: unknown) => e);
    check("K1: ... and a later full read that says open ranks it closed", !(read instanceof Error) && (read as AgentPrompt).state.kind === "closed", read);
  } else check("K1 control: a prompt never closed shows open from the same list", st.prompts.some((p) => p.id === P1 && p.state.kind === "open") && !st.promptsClosed?.some((c) => c.id === P1), st.prompts);
  s.close();
}
{
  // K2: with 32 closed rows held, a newly closed prompt survives two re-reads of the same list, and a
  // genuinely newer outcome still enters and evicts the oldest.
  const seat = new FakeSeat();
  const old = Array.from({ length: 32 }, (_, i) => summary(100 + i, closedState));
  const fresh = summary(200, { kind: "open" });
  const newer = summary(201, { kind: "open" });
  seat.presenceNow = at("r1", 1);
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, [fresh, newer], old));
  const s = openSession(seat);
  await settle();
  check("K2 setup: 32 closed rows held", s.state().promptsClosed?.length === 32, s.state().promptsClosed?.length);
  // The fresh prompt closes: the oldest row goes, and the fresh one is newest.
  const freshContent: PromptContent = { kind: "permission", title: "Allow 200?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
  const freshFull = async (state: PromptState = { kind: "open" }) => ({ id: fresh.id, digest: await agentPromptDigestAsync(freshContent), openedAt: TS, expiresAt: TS, state, content: freshContent } as AgentPrompt);
  seat.answers.set("prompt-answer", () => ({ state: closedState }));
  await s.answer(await freshFull(), "allow");
  await settle();
  const has = (pid: string) => s.state().promptsClosed?.some((c) => c.id === pid) === true;
  check("K2: the newly closed prompt is shown and the oldest row was evicted", has(fresh.id) && !has(old[0]!.id) && s.state().promptsClosed?.length === 32);
  for (const n of [2, 3]) {
    seat.answers.set("prompts", (pin) => list(pin!.runtimeId, n, [fresh, newer], old));
    seat.setPresence(at("r1", n));
    await settle();
  }
  check("K2: two re-reads of the same list keep the newly closed prompt shown, and do not bring the evicted row back",
    has(fresh.id) && !has(old[0]!.id) && s.state().promptsClosed?.length === 32, s.state().promptsClosed?.map((c) => c.id));
  // Control: a genuinely newer outcome still enters and evicts the oldest remaining row.
  // The seat lists at most 32 closed prompts: the oldest leaves as the newer one enters.
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 4, [fresh], [...old.slice(1), summary(201, closedState)]));
  seat.setPresence(at("r1", 4));
  await settle();
  check("K2 control: a newer outcome enters and evicts the oldest remaining row, and the newly closed prompt stays",
    has(newer.id) && has(fresh.id) && !has(old[1]!.id) && s.state().promptsClosed?.length === 32, s.state().promptsClosed?.map((c) => c.id));
  s.close();
}
for (const olderCount of [32, 31]) {
  // M1 and N1, the reviewer's order: P is open; a single read reports P closed the way the real desk
  // does for a closed prompt (a `failed-precondition` refusal whose detail carries the closed state);
  // a delayed valid list (still naming P open) brings `olderCount` older closures; then presence drops
  // the list. P shows in promptsClosed at every step, newest first once there is no list, because
  // outcomes outside a list are ordered by when they closed. Re-applying that list after the gap, and
  // re-reading it, leave the same rows. With 31 older closures (the control) P is never at risk.
  const seat = new FakeSeat();
  const p = summary(300, { kind: "open" });
  const OLDER_AT = "2026-12-18T00:00:00.000Z";
  const older = Array.from({ length: olderCount }, (_, i) => summary(400 + i, { kind: "closed", at: OLDER_AT, outcome: { kind: "unconfirmed", answer, seen: NONE } } as PromptState));
  const pClosed: PromptState = { kind: "closed", at: TS, outcome: { kind: "unconfirmed", answer, seen: NONE } } as PromptState;
  seat.presenceNow = at("r1", 1);
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1, [p]));
  const s = openSession(seat);
  await settle();
  seat.answers.set("prompt", (pin) => {
    throw new CallRefused(`prompt ${p.id} is closed`, "failed-precondition", "not-executed", pin, [{ kind: AGENT_PROMPT_STATE_DETAIL, state: pClosed }]);
  });
  const refusedRead = await s.prompt(p.id).catch((e: unknown) => e);
  await settle();
  const shownP = () => s.state().promptsClosed?.some((c) => c.id === p.id && c.state.kind === "closed") === true;
  const tag = olderCount === 32 ? "N1" : "N1 control (31 older)";
  check(`${tag}: the desk refuses a read of the closed P with its state in the detail: P shows in promptsClosed, not in prompts`,
    refusedRead instanceof CallRefused && shownP() && !s.state().prompts.some((x) => x.id === p.id), s.state().promptsClosed);
  const delayed = (pin: ProcessPin | undefined) => list(pin!.runtimeId, 2, [p], older);
  seat.answers.set("prompts", delayed);
  seat.setPresence(at("r1", 2));
  await settle();
  check(`${tag}: a delayed valid list with ${olderCount} older closures that still names P open: P still shows, at most 32 rows`,
    shownP() && !s.state().prompts.some((x) => x.id === p.id) && (s.state().promptsClosed?.length ?? 0) <= 32, s.state().promptsClosed?.map((c) => c.id));
  const withList = JSON.stringify(s.state().promptsClosed);
  seat.setPresence(at("r1"));
  await settle();
  check(`${tag}: presence drops the list: P still shows, first, as the newest closed outcome`,
    shownP() && s.state().promptsClosed?.[0]?.id === p.id && (s.state().promptsClosed?.length ?? 0) <= 32, s.state().promptsClosed?.map((c) => c.id));
  const gapRows = JSON.stringify(s.state().promptsClosed);
  seat.setPresence(at("r1", 2));
  await settle();
  const applied = JSON.stringify(s.state().promptsClosed);
  check(`${tag}: re-applying that list after the gap gives the same rows as before the gap, P included`,
    applied === withList && shownP() && !s.state().prompts.some((x) => x.id === p.id), s.state().promptsClosed?.map((c) => c.id));
  seat.setPresence(at("r1", 3));
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 3, [p], older));
  await settle();
  check(`${tag}: re-reading the same list leaves promptsClosed unchanged`, JSON.stringify(s.state().promptsClosed) === applied, s.state().promptsClosed?.map((c) => c.id));
  seat.setPresence(at("r1"));
  await settle();
  check(`${tag}: a second gap gives the same rows as the first`, JSON.stringify(s.state().promptsClosed) === gapRows, s.state().promptsClosed?.map((c) => c.id));
  s.close();
}
{
  // K1j (outcome memory), the review's own sequence: 256 outcomes with later close times are already known (from earlier
  // lists; the seat's clock stepped back). The current list names X open; a reply closes X with an
  // earlier `at`. X's outcome is never forgotten while the last list taken names X: its closed row stays
  // in both views (shown closed, not open), and after a presence gap a pre-close list at the highest
  // sequence already taken does not reopen it. Without a list on hand, X is the earliest closed and
  // may fall below the 32 shown rows; it is still remembered.
  const l = new PromptList();
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();
  const closedAt = (n: number): PromptState => ({ kind: "closed", at: at(n), outcome: { kind: "expired" } } as PromptState);
  let seq = 0;
  for (let k = 0; k < 8; k++) {
    l.presence({ runtime: "r1", seq: ++seq });
    l.take(list("r1", seq, [], Array.from({ length: 32 }, (_, i) => summary(10_000 + k * 32 + i, closedAt(1000 + k * 32 + i)))));
  }
  const x = summary(9000, { kind: "open" });
  l.presence({ runtime: "r1", seq: ++seq });
  l.take(list("r1", seq, [x]));
  const highest = seq;
  l.observe(x.id, closedAt(0), "r1");
  check(`K1j: a listed prompt closed by a reply, with ${OUTCOMES_KEPT_MAX} later-dated outcomes known: its closed row shows, and it is not open`,
    l.closed().some((c) => c.id === x.id) && !l.open().some((p) => p.id === x.id), { open: l.open().map((p) => p.id), closed: l.closed().slice(0, 3).map((c) => c.id) });
  l.presence(undefined);
  l.presence({ runtime: "r1", seq: highest });
  const taken = l.take(list("r1", highest, [x]));
  check("K1j: ... and after a presence gap, a pre-close list at the highest sequence already taken is taken but does not reopen it: shown closed, not open",
    taken && !l.open().some((p) => p.id === x.id) && l.closed().some((c) => c.id === x.id), { taken, open: l.open().map((p) => p.id) });
}
for (const unnamed of [OUTCOMES_KEPT_MAX + 1, OUTCOMES_KEPT_MAX]) {
  // K1j control: the bound still holds for outcomes the last list does not name. E closed earliest and is
  // learned first, then outcomes with later close times, then a list that names none of them. At
  // 257 unnamed outcomes E is forgotten (a later list naming E open shows it open); at 256 it is kept.
  const l = new PromptList();
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1) + n * 1000).toISOString();
  const closedAt = (n: number): PromptState => ({ kind: "closed", at: at(n), outcome: { kind: "expired" } } as PromptState);
  const e = summary(9500, closedAt(0));
  let seq = 0;
  l.presence({ runtime: "r1", seq: ++seq });
  l.take(list("r1", seq, [], [e]));
  for (let n = 1; n < unnamed; n += 32) {
    l.presence({ runtime: "r1", seq: ++seq });
    l.take(list("r1", seq, [], Array.from({ length: Math.min(32, unnamed - n) }, (_, i) => summary(20_000 + n + i, closedAt(n + i)))));
  }
  l.presence({ runtime: "r1", seq: ++seq });
  l.take(list("r1", seq, [summary(9600, { kind: "open" })]));
  l.presence({ runtime: "r1", seq: ++seq });
  l.take(list("r1", seq, [summary(9500, { kind: "open" })]));
  if (unnamed > OUTCOMES_KEPT_MAX) check(`K1j control: with ${unnamed} outcomes the last list does not name, the earliest-closed one is forgotten: a later list naming it open shows it open`,
    l.open().some((p) => p.id === e.id), l.open().map((p) => p.id));
  else check(`K1j control: with ${unnamed} outcomes the last list does not name, none is forgotten: a later list naming the earliest open does not reopen it`,
    !l.open().some((p) => p.id === e.id), l.open().map((p) => p.id));
}
{
  const l = new PromptList();
  for (let r = 0; r < 3; r++) {
    l.presence({ runtime: `r${r}`, seq: 1 });
    l.take(list(`r${r}`, 1, Array.from({ length: 20 }, (_, i) => summary(r * 20 + i, { kind: "open" }))));
  }
  l.presence(undefined);
  check(`the kept rows are bounded at ${UNREACHABLE_PROMPTS_MAX}, oldest dropped first`,
    l.unreachable().length === UNREACHABLE_PROMPTS_MAX && l.unreachable().at(-1)!.id === id(59), l.unreachable().length);
}

finish();
