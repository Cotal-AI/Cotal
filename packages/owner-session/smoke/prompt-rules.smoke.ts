/**
 * The prompt reader rules of SPEC 13.22 on `openSession` (review D6, with D9's empty stale note), over
 * a fake transport:
 *
 *  - `prompt(id)` refuses a reply that names another prompt, or whose state is not a prompt state,
 *    and the state held for the id asked does not change;
 *  - `answer()` drops a refusal's `prompt-state` detail that is not a prompt state (`{}`, an unknown
 *    kind), so the prompt stays open, and refuses a reply whose state is malformed;
 *  - a presence change that arrives while a `prompts` read is out is read once more, so a new
 *    permission prompt shows without waiting for the next presence event;
 *  - a reply the list drops (older than one taken) leaves the list marked stale, not silently dirty;
 *  - a host that reports a reconnect gets the prompt and read-back lists read again with presence
 *    unchanged;
 *  - a read that fails with no message, or with a thrown non-Error, still marks the list stale and the
 *    history unread, with a note that is never empty.
 *
 * Imports only `session.js` and `transport.js`, so it runs against a source tree without the change.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptContent } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { openSession, type AnswerExtra } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };
const UID = "u".repeat(26);
const ts = "2026-11-30T00:00:00.000Z";
const P1 = "p".repeat(26);
const P2 = "o".repeat(26);
type Any = Record<string, unknown>;

class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence;
  calls: string[] = [];
  answers = new Map<string, (args: Record<string, unknown>) => unknown>();
  historyRead: () => Promise<{ events: RailRead; payloads: RailRead }> = async () => ({ events: { frames: [] }, payloads: { frames: [] } });
  private presenceListeners = new Set<() => void>();
  readonly reconnectListeners = new Set<() => void>();
  constructor(seq = 1, extra: Partial<SeatPresence> = {}) {
    this.presenceNow = { status: "idle", lifecycleUid: UID, runtime: { id: "rt1" }, prompts: { open: 1, seq }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: false }, ...extra };
  }
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push(command);
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: await answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  watchReconnect(onReconnect: () => void) { this.reconnectListeners.add(onReconnect); return () => void this.reconnectListeners.delete(onReconnect); }
  frames(_onFrame: (f: SessionFrame) => void) { return () => {}; }
  history() { return this.historyRead(); }
  setPresence(p: SeatPresence) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  count(command: string) { return this.calls.filter((c) => c === command).length; }
}

const summary = (id: string, title = "Allow?") => ({ id, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state: { kind: "open" }, kind: "permission", title, contentBytes: 10 });
const listOf = (seq: number, ...open: ReturnType<typeof summary>[]) => ({ runtime: { id: "rt1", startedAt: 1 }, seq, open, closed: [] });
const content: PromptContent = { kind: "permission", title: "Allow?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const full = async (id: string, state: unknown = { kind: "open" }): Promise<AgentPrompt> => ({ id, digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state, content } as AgentPrompt);
const stateOf = (s: { state(): { prompts: readonly { id: string; state: unknown }[] } }, id: string) => s.state().prompts.find((p) => p.id === id)?.state as Any | undefined;
const outcomeOf = (p: Promise<unknown>): Promise<unknown> => p.then(() => "resolved", (e: unknown) => e);

// ── prompt(): the reply must be the prompt asked for, with a prompt state ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => listOf(1, summary(P1)));
  const s = openSession(seat);
  await settle();
  const closedOther = { kind: "closed", at: ts, outcome: { kind: "expired" } };
  seat.answers.set("prompt", async () => ({ prompt: await full(P2, closedOther) }));
  const other = await outcomeOf(s.prompt(P1));
  check("prompt(id) refuses a reply that names another prompt", other instanceof Error && /answered with prompt/.test((other as Error).message), String(other));
  check("...and the prompt asked for keeps its state: still open", stateOf(s, P1)?.kind === "open", stateOf(s, P1));
  seat.answers.set("prompt", async () => ({ prompt: await full(P1, { kind: "x" }) }));
  const bad = await outcomeOf(s.prompt(P1));
  check("prompt(id) refuses a reply whose state is not a prompt state, and the state held does not change", bad instanceof Error && stateOf(s, P1)?.kind === "open", { bad: String(bad), state: stateOf(s, P1) });
  s.close();
}

// ── answer(): only a prompt state moves the prompt on ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => listOf(1, summary(P1)));
  const s = openSession(seat);
  await settle();
  const prompt = await full(P1);
  for (const [what, state] of [["{}", {}], ["an unknown kind", { kind: "x" }], ["a closed state with no time or outcome", { kind: "closed" }]] as const) {
    seat.answers.set("prompt-answer", () => { throw new CallRefused("the prompt is not open", "conflict", "not-executed", undefined, [{ kind: "ai.cotal.agent.prompt-state", state }]); });
    await outcomeOf(s.answer(prompt, "allow"));
    check(`a refusal whose prompt-state detail is ${what} is dropped: the prompt stays open and listed`, stateOf(s, P1)?.kind === "open", stateOf(s, P1));
  }
  seat.answers.set("prompt-answer", () => ({ state: { kind: "sent" } }));
  const malformed = await outcomeOf(s.answer(prompt, "allow"));
  check("an answer whose reply state is malformed rejects, and the prompt stays open", malformed instanceof Error && stateOf(s, P1)?.kind === "open", { malformed: String(malformed), state: stateOf(s, P1) });
  const answered = { kind: "closed", at: ts, outcome: { kind: "answered", answer: { by: { id: "u_alice.cli", uid: UID, authority: "owner" }, option: "allow", effect: "proceed", at: ts } } };
  // States that fail the closed schema only past the tag: a bad time, an extra member, a bad answerer.
  for (const [what, state] of [
    ["a closed state whose time is not a timestamp", { ...answered, at: "not-a-time" }],
    ["an expired outcome with a member the schema does not allow", { kind: "closed", at: ts, outcome: { kind: "expired", note: "x" } }],
    ["a closed state with a member the schema does not allow", { ...answered, extra: 1 }],
    ["an answer whose answerer authority is not owner or grant", { ...answered, outcome: { kind: "answered", answer: { ...answered.outcome.answer, by: { id: "u_alice.cli", uid: UID, authority: "root" } } } }],
  ] as const) {
    seat.answers.set("prompt-answer", () => { throw new CallRefused("the prompt is not open", "conflict", "not-executed", undefined, [{ kind: "ai.cotal.agent.prompt-state", state }]); });
    await outcomeOf(s.answer(prompt, "allow"));
    check(`a refusal whose prompt-state detail is ${what} is dropped: the prompt stays open`, stateOf(s, P1)?.kind === "open", stateOf(s, P1));
  }
  // The answer is checked against the content the caller holds before anything is sent.
  const sentBefore = seat.count("prompt-answer");
  const edited = { ...prompt, content: { ...prompt.content, title: "Allow something else?" } } as AgentPrompt;
  const changed = await outcomeOf(s.answer(edited, "allow"));
  check("an answer for content that does not match its digest is refused before it is sent", changed instanceof Error && /digest/.test((changed as Error).message) && seat.count("prompt-answer") === sentBefore, { changed: String(changed), sent: seat.count("prompt-answer") - sentBefore });
  const noOption = await outcomeOf(s.answer(prompt, "always"));
  check("an answer naming an option the prompt does not offer is refused before it is sent", noOption instanceof Error && seat.count("prompt-answer") === sentBefore, { noOption: String(noOption), sent: seat.count("prompt-answer") - sentBefore });
  seat.answers.set("prompt-answer", () => { throw new CallRefused("already answered", "conflict", "not-executed", undefined, [{ kind: "ai.cotal.agent.prompt-state", state: answered }]); });
  await outcomeOf(s.answer(prompt, "allow"));
  check("a well-formed closed detail still closes the prompt (control)", s.state().prompts.length === 0, s.state().prompts);
  s.close();
}

// ── answer(): what was checked is what is sent (review N2) ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => listOf(1, summary(P1)));
  const s = openSession(seat);
  await settle();
  const sent: Record<string, unknown>[] = [];
  seat.answers.set("prompt-answer", (args) => { sent.push(args); return { state: { kind: "open" } }; });
  const mine = await full(P1);
  const digest = mine.digest;
  // The caller changes its own prompt while the digest is computed: the request keeps what was checked.
  const pending = outcomeOf(s.answer(mine, "allow", { values: { a: "1" } }));
  (mine as { id: string }).id = P2;
  (mine as { digest: string }).digest = `sha256:${"0".repeat(64)}`;
  await pending;
  check("a prompt changed by its caller during the answer is sent as checked: its id", sent[0]?.id === P1, sent[0]);
  check("...and its digest", sent[0]?.digest === digest, sent[0]);
  const values: Record<string, string> = { a: "1" };
  const mutating = outcomeOf(s.answer(await full(P1), "allow", { values }));
  values.a = "2";
  await mutating;
  check("form values changed by the caller during the answer are sent as they were checked", (sent[1]?.values as Any | undefined)?.a === "1", sent[1]);
  // An extra that carries more than note and values cannot replace the checked id, digest or option.
  const smuggled = { note: "why", id: P2, digest: `sha256:${"0".repeat(64)}`, option: "deny", other: 1 } as unknown as AnswerExtra;
  await outcomeOf(s.answer(await full(P1), "allow", smuggled));
  const last = sent[2];
  check("an extra with its own id, digest and option does not replace the checked ones", last?.id === P1 && last.digest === digest && last.option === "allow", last);
  check("only note and values are taken from an extra", last !== undefined && Object.keys(last).sort().join(",") === "digest,id,note,option" && last.note === "why", last);
  s.close();
}

// ── presence that moves while a read is out ──
{
  const seat = new FakeSeat(1);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let first = true;
  seat.answers.set("prompts", async () => {
    if (first) { first = false; await gate; return listOf(1, summary(P1)); }
    return listOf(2, summary(P1), summary(P2, "Allow Bash?"));
  });
  const s = openSession(seat);
  await settle();
  seat.setPresence({ ...seat.presenceNow, prompts: { open: 2, seq: 2 } });
  await settle();
  release();
  await settle();
  check("a presence change during a prompts read is read once more: the new prompt shows with no further presence event",
    seat.count("prompts") === 2 && s.state().prompts.some((p) => p.id === P2), { reads: seat.count("prompts"), prompts: s.state().prompts.map((p) => p.id) });
  s.close();
}

// ── a dropped reply leaves the list stale ──
{
  const seat = new FakeSeat(3);
  let reply = listOf(3, summary(P1));
  seat.answers.set("prompts", () => reply);
  const s = openSession(seat);
  await settle();
  reply = listOf(2);
  seat.setPresence({ ...seat.presenceNow, prompts: { open: 0, seq: 4 } });
  await settle();
  check("a reply older than the list taken is dropped, and the list says it is stale", typeof s.state().promptsStale === "string" && s.state().promptsStale!.length > 0 && s.state().prompts.length === 1, s.state());
  s.close();
}

// ── reconnect ──
{
  const seat = new FakeSeat(1, { agentEndpoint: { interrupt: true, turn: true, images: false, usage: false, sent: true }, sent: { waiting: 0, seq: 1 } });
  seat.answers.set("prompts", () => listOf(1, summary(P1)));
  seat.answers.set("sent", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, accepted: 0, dropped: 0, items: [] }));
  const s = openSession(seat);
  await settle();
  const before = { prompts: seat.count("prompts"), sent: seat.count("sent") };
  check("the session asks the host to report reconnects", seat.reconnectListeners.size === 1, seat.reconnectListeners.size);
  for (const l of seat.reconnectListeners) l();
  await settle();
  check("after a reconnect the prompt and read-back lists are read again, with presence unchanged",
    seat.count("prompts") === before.prompts + 1 && seat.count("sent") === before.sent + 1, { before, after: { prompts: seat.count("prompts"), sent: seat.count("sent") } });
  s.close();
}

// ── a failure with no message ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => { throw new Error(""); });
  seat.historyRead = async () => { throw "history gone"; };
  const s = openSession(seat);
  await settle();
  check("a prompts read that fails with an empty message still marks the list stale, with a note", typeof s.state().promptsStale === "string" && s.state().promptsStale!.trim().length > 0, s.state().promptsStale);
  check("a history read that throws a non-Error still says the history is unread", typeof s.state().historyUnread === "string" && s.state().historyUnread!.includes("history gone"), s.state().historyUnread);
  seat.answers.set("prompts", () => { throw { code: 1 }; });
  seat.setPresence({ ...seat.presenceNow, prompts: { open: 1, seq: 2 } });
  await settle();
  check("a prompts read that throws a plain object still marks the list stale, with a note", typeof s.state().promptsStale === "string" && s.state().promptsStale!.trim().length > 0, s.state().promptsStale);
  s.close();
}

finish();
