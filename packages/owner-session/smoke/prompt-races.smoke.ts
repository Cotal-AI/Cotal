/**
 * Prompt reads that race each other across runtimes (review-4 C1 and D6), on `openSession` over a
 * fake transport whose replies the test releases one by one:
 *
 *  - `prompt(id)` whose full read answers `open` after a list already showed the prompt `sent`
 *    returns `sent`, the state `state().prompts` shows (FULL_PROMPT_STATE_RACE);
 *  - `unavailable` from a call to a process presence has already replaced leaves the current
 *    runtime's list as it is (OLD_RUNTIMES_UNAVAILABLE);
 *  - a `prompts` list read that was already out when a call found its process gone does not bring
 *    that process's prompts back, and the list stays stale (PROMPT_RESURRECTED_AFTER_UNAVAILABLE);
 *  - controls: `unavailable` from the current process still retires its prompts, and a later list
 *    from the runtime presence shows is taken.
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
type Any = Record<string, unknown>;

/** A transport whose answers are queued per command: a handler returns a value, or a promise the
 *  test resolves later to release that reply. */
class FakeSeat implements SessionTransport {
  readonly seat = { owner: "u_alice", actor: "coder" };
  presenceNow: SeatPresence | undefined;
  calls: { command: string; pin?: ProcessPin }[] = [];
  answers = new Map<string, (pin?: ProcessPin) => unknown>();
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
  async history(): Promise<{ events: RailRead; payloads: RailRead }> { return { events: { frames: [] }, payloads: { frames: [] } }; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  reads(command: string) { return this.calls.filter((c) => c.command === command).length; }
}
const at = (runtime: string, seq: number): SeatPresence => ({
  status: "idle", lifecycleUid: UID, runtime: { id: runtime },
  agentEndpoint: { interrupt: true, turn: true, images: false, usage: false },
  prompts: { open: 1, seq },
} as SeatPresence);
const sentState = { kind: "sent", answer: { by: { id: "u_alice.cli", uid: UID, authority: "owner" }, option: "allow", effect: "proceed", at: ts }, delivery: "unconfirmed" };
const summary = (id: string, state: unknown = { kind: "open" }) => ({ id, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state, kind: "permission", title: "Allow?", contentBytes: 10 });
const list = (rt: string, seq: number, state?: unknown) => ({ runtime: { id: rt, startedAt: 1 }, seq, open: [summary(P1, state)], closed: [] });
const content: PromptContent = { kind: "permission", title: "Allow?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
const full = async (id: string): Promise<AgentPrompt> => ({ id, digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state: { kind: "open" }, content } as AgentPrompt);
/** A reply the test releases: `wait()` is what the handler returns, `release` settles it. */
function deferred<T>() {
  let release!: (v: T) => void, fail!: (e: unknown) => void;
  const p = new Promise<T>((res, rej) => { release = res; fail = rej; });
  return { wait: () => p, release, fail };
}
const unavailable = () => new CallRefused("no process answered", "unavailable", "not-executed");
const outcomeOf = (p: Promise<unknown>): Promise<unknown> => p.then((v) => v, (e: unknown) => e);

// ── FULL_PROMPT_STATE_RACE: the full read answers an older snapshot than the list ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  const seqNow = () => seat.presenceNow?.prompts?.seq ?? 1;
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, seqNow(), seqNow() > 1 ? sentState : undefined));
  const s = openSession(seat);
  await settle();
  const late = deferred<{ prompt: AgentPrompt }>();
  seat.answers.set("prompt", () => late.wait());
  const read = outcomeOf(s.prompt(P1));
  // The same runtime and prompt move to `sent` through the list, then the older full read lands.
  seat.setPresence(at("rt1", 2));
  await settle();
  late.release({ prompt: await full(P1) });
  const got = await read as AgentPrompt | Error;
  const shown = (s.state().prompts.find((p) => p.id === P1)?.state as Any | undefined)?.kind;
  const returned = got instanceof Error ? got.message : (got.state as Any).kind;
  check("FULL_PROMPT_STATE_RACE: the list shows the prompt sent (control)", shown === "sent", shown);
  check("FULL_PROMPT_STATE_RACE: prompt(id) returns the most advanced state, not the older snapshot's", returned === "sent", { shown, returned });
  check("...and keeps the full read's content and digest", !(got instanceof Error) && got.content.title === content.title && got.digest === (got as AgentPrompt).digest, got);
  s.close();
}

// ── OLD_RUNTIMES_UNAVAILABLE: a refusal from the replaced process ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1));
  const s = openSession(seat);
  await settle();
  const late = deferred<{ prompt: AgentPrompt }>();
  seat.answers.set("prompt", () => late.wait());
  const read = outcomeOf(s.prompt(P1));
  // The agent restarts: rt2's own list is read and shows its prompt.
  seat.setPresence(at("rt2", 1));
  await settle();
  const before = s.state().prompts.length;
  const runtimeBefore = s.state().process?.runtimeId;
  // Then rt1's call answers that its process is gone.
  late.fail(unavailable());
  await read;
  await settle();
  check("OLD_RUNTIMES_UNAVAILABLE: rt2's list shows its prompt (control)", before === 1 && runtimeBefore === "rt2", { before, runtimeBefore });
  check("OLD_RUNTIMES_UNAVAILABLE: unavailable from the replaced rt1 leaves rt2's prompts shown", s.state().prompts.length === 1, s.state().prompts);
  check("...and does not mark rt2's list stale with rt1's error", s.state().promptsStale === undefined, s.state().promptsStale);
  s.close();
}

// ── PROMPT_RESURRECTED_AFTER_UNAVAILABLE: a list read already out when the process went ──
{
  const seat = new FakeSeat();
  seat.presenceNow = at("rt1", 1);
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1));
  const s = openSession(seat);
  await settle();
  // A reconnect sends a list read to rt1 and holds it. Any read after it finds the process gone, as
  // a process that exited does.
  const inFlight = deferred<unknown>();
  let firstRead = true;
  seat.answers.set("prompts", () => { if (firstRead) { firstRead = false; return inFlight.wait(); } throw unavailable(); });
  s.reconnected();
  await settle();
  const reads = seat.reads("prompts");
  // A prompt read at the same process finds it gone; presence has not caught up yet.
  seat.answers.set("prompt", () => { throw unavailable(); });
  await s.prompt(P1).catch(() => undefined);
  const atRefusal = s.state().prompts.length;
  // The older list read now lands, successfully, from the process the call found gone.
  inFlight.release(list("rt1", 1));
  await settle();
  check("PROMPT_RESURRECTED_AFTER_UNAVAILABLE: unavailable retires rt1's prompts (control)", atRefusal === 0, atRefusal);
  check("PROMPT_RESURRECTED_AFTER_UNAVAILABLE: a list read that was already out does not bring them back", s.state().prompts.length === 0, s.state().prompts);
  check("...and the list says it is stale", typeof s.state().promptsStale === "string" && s.state().promptsStale!.length > 0, s.state().promptsStale);
  check("...and the list reads it made meanwhile stay within the bound", seat.reads("prompts") - reads <= 4, { reads: seat.reads("prompts") - reads });
  // Control: the successor's list is taken once presence shows it.
  seat.answers.set("prompts", (pin) => list(pin!.runtimeId, 1));
  seat.setPresence(at("rt2", 1));
  await settle();
  check("...and the successor runtime's list is taken once presence shows it (control)", s.state().prompts.length === 1 && s.state().promptsStale === undefined, { prompts: s.state().prompts.length, stale: s.state().promptsStale });
  s.close();
}

finish();
