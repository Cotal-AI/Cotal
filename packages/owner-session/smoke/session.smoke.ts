/**
 * `openSession` over a fake transport: what the seat serves comes from presence, a control it does
 * not serve is refused before anything is sent, calls are pinned to the process presence shows, a
 * failed payload history keeps the event transcript, live frames and history merge without a second
 * copy, the prompt list is read when presence moves and a failed read leaves it stale, a refused
 * answer that carries the prompt's state still moves it on, and a sent item no process answers for
 * becomes lost and is never sent again.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptContent } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { SessionFrame } from "../src/frames.js";
import { NotServed, openSession } from "../src/session.js";
import { CallRefused, type CallAnswer, type ProcessPin, type RailRead, type SeatPresence, type SessionTransport } from "../src/transport.js";

const { check, finish } = createSuite();
const tick = () => new Promise((r) => setTimeout(r, 0));

const UID = "u".repeat(26);
const ts = "2026-11-29T00:00:00.000Z";
const f = (plane: SessionFrame["plane"], seq: number): SessionFrame => ({ plane, owner: "u_alice", actor: "coder", threadId: "t", runId: "r", epoch: "e1", seq, events: [{ type: "CUSTOM" }], ts: seq });

class FakeSeat implements SessionTransport {
  presenceNow: SeatPresence | undefined;
  calls: { command: string; args: Record<string, unknown>; pin?: ProcessPin }[] = [];
  answers = new Map<string, (args: Record<string, unknown>) => unknown>();
  historyRead: { events: RailRead; payloads: RailRead } = { events: { frames: [] }, payloads: { frames: [] } };
  private presenceListeners = new Set<() => void>();
  private frameListeners = new Set<(f: SessionFrame) => void>();

  constructor(serves: Partial<NonNullable<SeatPresence["agentEndpoint"]>> = {}, runtime = "rt1", seq = 1) {
    this.presenceNow = { status: "idle", lifecycleUid: UID, runtime: { id: runtime }, prompts: { open: 0, seq }, agentEndpoint: { interrupt: true, turn: true, images: false, usage: true, ...serves } };
  }
  async call(command: string, args: Record<string, unknown>, pin?: ProcessPin): Promise<CallAnswer> {
    this.calls.push({ command, args, ...(pin ? { pin } : {}) });
    const answer = this.answers.get(command);
    if (!answer) throw new CallRefused(`no handler for ${command}`, "unimplemented", "not-executed", pin);
    return { data: answer(args), process: pin! };
  }
  presence() { return this.presenceNow; }
  watchPresence(onChange: () => void) { this.presenceListeners.add(onChange); return () => void this.presenceListeners.delete(onChange); }
  frames(onFrame: (f: SessionFrame) => void) { this.frameListeners.add(onFrame); return () => void this.frameListeners.delete(onFrame); }
  async history() { return this.historyRead; }
  setPresence(p: SeatPresence | undefined) { this.presenceNow = p; for (const l of this.presenceListeners) l(); }
  emit(frame: SessionFrame) { for (const l of this.frameListeners) l(frame); }
}

// ── what the seat serves, and the pin ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, open: [], closed: [] }));
  seat.answers.set("turn", () => ({ id: "q".repeat(26) }));
  seat.historyRead = { events: { frames: [f("events", 1), f("events", 2)] }, payloads: { error: "this sign-in may not read the payload rail" } };
  const s = openSession(seat, { now: () => 42 });
  await tick(); await tick();
  const st = s.state();
  check("serves comes from presence", st.serves.turn && st.serves.interrupt && !st.serves.images && !st.serves.setModel && st.serves.prompts && st.serves.endpoint, st.serves);
  check("a failed payload history keeps the event transcript and says why", st.frames.length === 2 && st.payloadsUnread === "this sign-in may not read the payload rail", st);
  seat.emit(f("events", 2));
  seat.emit(f("events", 3));
  check("a live frame already in history is not added twice", s.state().frames.map((x) => x.seq).join(",") === "1,2,3", s.state().frames.map((x) => x.seq));
  const before = seat.calls.length;
  let refused: unknown;
  try { await s.setModel({ model: "m" }); } catch (e) { refused = e; }
  check("a control the seat does not serve is refused before anything is sent", refused instanceof NotServed && seat.calls.length === before, refused);
  try { await s.turn("hi", [{ mimeType: "image/png", data: "iVBORw0KGgo=" }]); } catch (e) { refused = e; }
  check("images are refused where the seat takes none", refused instanceof NotServed && seat.calls.length === before);
  const item = await s.turn("hello");
  const last = seat.calls.at(-1)!;
  check("a turn is pinned to the process presence shows and tracked by the id it was queued under",
    last.command === "turn" && last.pin?.uid === UID && last.pin.runtimeId === "rt1" && item.id === "q".repeat(26) && item.state.kind === "queued" && item.at === 42, { last, item });
  s.close();
}

// ── prompts follow presence ──
{
  const seat = new FakeSeat({}, "rt1", 1);
  let fail = true;
  seat.answers.set("prompts", () => {
    if (fail) throw new CallRefused("the agent did not answer", "unavailable", "not-executed");
    return { runtime: { id: "rt1", startedAt: 1 }, seq: 2, open: [{ id: "p".repeat(26), digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state: { kind: "open" }, kind: "permission", title: "Allow?", contentBytes: 10 }], closed: [] };
  });
  const s = openSession(seat);
  await tick(); await tick();
  check("a failed prompt read leaves the list stale, never an empty list taken", s.state().promptsStale === "the agent did not answer" && s.state().prompts.length === 0, s.state());
  fail = false;
  seat.setPresence({ ...seat.presenceNow!, prompts: { open: 1, seq: 2 } });
  await tick(); await tick();
  check("a presence change reads the list again and takes it", s.state().prompts.length === 1 && s.state().promptsStale === undefined, s.state());

  const content: PromptContent = { kind: "permission", title: "Allow?", options: [{ id: "allow", label: "Allow", effect: "proceed" }] };
  const prompt: AgentPrompt = { id: "p".repeat(26), digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state: { kind: "open" }, content };
  seat.answers.set("prompt", () => ({ prompt }));
  check("a prompt whose digest matches is returned", (await s.prompt(prompt.id)).id === prompt.id);
  seat.answers.set("prompt", () => ({ prompt: { ...prompt, digest: `sha256:${"0".repeat(64)}` } }));
  let bad = "";
  try { await s.prompt(prompt.id); } catch (e) { bad = (e as Error).message; }
  check("a prompt whose digest does not match is not returned", bad.includes("does not match its digest"), bad);

  const closed = { kind: "closed", at: ts, outcome: { kind: "expired" } };
  seat.answers.set("prompt-answer", () => { throw new CallRefused("the prompt is not open", "conflict", "not-executed", undefined, [{ kind: "ai.cotal.agent.prompt-state", state: closed }]); });
  try { await s.answer(prompt, "allow"); } catch { /* the refusal is the caller's to show */ }
  check("a refused answer that carries the prompt's state moves it on: closed leaves the open list", s.state().prompts.length === 0, s.state().prompts);
  const answered = seat.calls.find((c) => c.command === "prompt-answer");
  check("the answer carries the digest of the content that was checked", answered?.args.digest === prompt.digest && answered.args.option === "allow", answered);
  s.close();
}

// ── a sent item no process answers for ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, open: [], closed: [] }));
  seat.answers.set("command", () => ({ id: "c".repeat(26) }));
  seat.answers.set("command-state", () => { throw new CallRefused("nothing serves that process", "unavailable", "not-executed"); });
  const s = openSession(seat);
  const item = await s.run({ target: "command", name: "review" });
  seat.setPresence({ ...seat.presenceNow!, runtime: { id: "rt2" } });
  const after = await s.follow(item.id);
  const reads = seat.calls.filter((c) => c.command === "command-state");
  check("a sent item is read at the process that queued it, even after presence moved on", reads[0]?.pin?.runtimeId === "rt1", reads);
  check("with no process answering, an item never seen to end is lost", after?.state.kind === "lost", after);
  check("and nothing was sent again", seat.calls.filter((c) => c.command === "command").length === 1);
  s.close();
}

// ── a seat that serves no endpoint ──
{
  const seat = new FakeSeat();
  seat.presenceNow = { status: "idle", lifecycleUid: UID };
  const s = openSession(seat);
  await tick();
  let refused: unknown;
  try { await s.commands(); } catch (e) { refused = e; }
  check("a seat with no agent endpoint serves nothing, and its controls refuse without a call", !s.state().serves.endpoint && refused instanceof NotServed && seat.calls.length === 0, { serves: s.state().serves, calls: seat.calls });
  s.close();
}

finish();
