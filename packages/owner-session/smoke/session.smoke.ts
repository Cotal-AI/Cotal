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
  readonly seat = { owner: "u_alice", actor: "coder" };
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
  // A host whose live feed is every seat's, as the workspace host's is, and whose history mixes seats.
  const seat = new FakeSeat();
  seat.historyRead = { events: { frames: [f("events", 1), { ...f("events", 2), actor: "other" }] }, payloads: { frames: [{ ...f("payloads", 1), owner: "u_bob" }] } };
  const s = openSession(seat);
  await tick(); await tick();
  seat.emit({ ...f("events", 3), actor: "other", events: [{ type: "TEXT_MESSAGE_CONTENT", delta: "another seat's words" }] });
  seat.emit({ ...f("events", 1), owner: "u_bob" });
  seat.emit(f("events", 2));
  const st = s.state();
  check("a session over an all-seat feed shows its own seat's frames only", st.frames.map((x) => `${x.owner}.${x.actor}:${x.seq}`).join(",") === "u_alice.coder:1,u_alice.coder:2", st.frames);
  check("...and says how many frames of other seats it refused, live and from history", st.framesRefused === 4, st.framesRefused);
  s.close();
}
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, open: [], closed: [] }));
  seat.answers.set("turn", () => ({ id: "q".repeat(26) }));
  seat.historyRead = { events: { frames: [f("events", 1), f("events", 2)] }, payloads: { error: "this sign-in may not read the payload rail" } };
  const s = openSession(seat, { now: () => 42 });
  await tick(); await tick();
  const st = s.state();
  check("serves comes from presence", st.serves.turn && st.serves.interrupt && !st.serves.images && !st.serves.setModel && st.serves.prompts && st.serves.endpoint, st.serves);
  check("serves shows no turn-now when presence omits it", st.serves.turnNow === false, st.serves);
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

// ── a control the seat does not serve rejects ──
{
  // Every method rejects, never throws before its Promise exists: `s.interrupt().catch(show)` must reach `show`.
  const seat = new FakeSeat({ interrupt: false, setModel: false });
  const s = openSession(seat);
  for (const [name, start] of [["interrupt", () => s.interrupt()], ["setModel", () => s.setModel({ model: "m" })]] as const) {
    let threw: unknown, rejected: unknown;
    try { await start().catch((e: unknown) => { rejected = e; }); } catch (e) { threw = e; }
    check(`${name}() on a seat that does not serve it rejects with NotServed rather than throwing`, threw === undefined && rejected instanceof NotServed, { threw, rejected });
  }
  s.close();
}

// ── what a turn or command whose effect is not known leaves behind ──
{
  const seat = new FakeSeat();
  seat.answers.set("prompts", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, open: [], closed: [] }));
  const s = openSession(seat, { now: () => 7 });
  await tick(); await tick();
  const outcomeOf = async (send: () => Promise<unknown>): Promise<unknown> => send().then(() => "resolved", (e: unknown) => e);
  seat.answers.set("turn", () => { throw new CallRefused("the agent did not answer in time", "unavailable", "unknown"); });
  const unknown = await outcomeOf(() => s.turn("maybe queued"));
  seat.answers.set("turn", () => { throw new CallRefused("the reply could not be sent", "internal", "executed"); });
  const executed = await outcomeOf(() => s.turn("queued, reply failed"));
  seat.answers.set("turn", () => { throw new CallRefused("the seat is busy", "unavailable", "not-executed"); });
  const notRun = await outcomeOf(() => s.turn("never queued"));
  seat.answers.set("command", () => { throw new Error("the socket closed"); });
  const plain = await outcomeOf(() => s.run({ target: "command", name: "review" }));
  const byLabel = (label: string) => s.state().sent.find((i) => i.label === label);
  check("a turn refused with outcome unknown rejects and stays in sent as lost", unknown instanceof CallRefused && byLabel("maybe queued")?.state.kind === "lost", { unknown, sent: s.state().sent });
  check("a turn refused with outcome executed rejects and stays in sent as lost", executed instanceof CallRefused && byLabel("queued, reply failed")?.state.kind === "lost", s.state().sent);
  check("a turn refused with outcome not-executed leaves nothing in sent", notRun instanceof CallRefused && byLabel("never queued") === undefined, s.state().sent);
  check("a command whose call failed with no outcome is taken as unknown: lost, kept", plain instanceof Error && byLabel("review")?.kind === "command" && byLabel("review")?.state.kind === "lost", s.state().sent);
  check("an item of unknown effect is never sent again by the session", seat.calls.filter((c) => c.command === "turn").length === 3, seat.calls.map((c) => c.command));

  seat.answers.set("turn", () => ({}));
  const noId = await outcomeOf(() => s.turn("no id came back"));
  check("a reply that names no id rejects with an Error that says so, not a TypeError, and the turn shows as lost",
    noId instanceof Error && !(noId instanceof TypeError) && /named no item id/.test(noId.message) && byLabel("no id came back")?.state.kind === "lost", { noId: String(noId), sent: s.state().sent });
  seat.answers.set("turn", () => null);
  const nullData = await outcomeOf(() => s.turn("null came back"));
  check("a reply with no data at all does the same", nullData instanceof Error && !(nullData instanceof TypeError) && byLabel("null came back")?.state.kind === "lost", String(nullData));

  const ID = "r".repeat(26);
  seat.answers.set("turn", () => ({ id: ID }));
  const first = await s.turn("first");
  seat.answers.set("command-state", () => ({ state: { kind: "started", at: ts } }));
  await s.follow(ID);
  const repeat = await outcomeOf(() => s.turn("second, same id"));
  check("a reply naming an id an earlier item has does not resolve with the earlier item", repeat instanceof Error && /already has/.test((repeat as Error).message), repeat);
  check("...the earlier item keeps its label and state, and the new turn shows as lost",
    first.id === ID && s.state().sent.find((i) => i.id === ID)?.label === "first" && s.state().sent.find((i) => i.id === ID)?.state.kind === "started" && byLabel("second, same id")?.state.kind === "lost", s.state().sent);
  s.close();
}

{
  const seat = new FakeSeat({ turnNow: true });
  const id = "q".repeat(26), key = "owner-turn-now-001";
  const receipt = { id, stopped: "interrupted", where: "queued", ahead: 0, as: "user" };
  let revision = 14;
  seat.answers.set("describe", () => ({ descriptor: { clusters: [{ document: { urn: "ai.cotal.agent", revision } }] } }));
  seat.answers.set("turn", () => ({ id }));
  seat.answers.set("turn-now", () => receipt);
  const s = openSession(seat);
  await tick(); await tick();
  check("serves shows turn-now when presence carries it", s.state().serves.turnNow === true, s.state().serves);
  await s.turn("send these words later");
  const promoted = await s.turnNow(id, key);
  const calls = seat.calls.filter((c) => c.command === "describe" || c.command === "turn-now");
  check("turnNow describes the pinned process, sends only id and key, and returns its receipt without adding another sent item",
    calls.map((c) => c.command).join() === "describe,turn-now" && calls.every((c) => c.pin?.uid === UID && c.pin.runtimeId === "rt1")
    && JSON.stringify(calls[1]?.args) === JSON.stringify({ id, key }) && promoted === receipt
    && s.state().sent.length === 1 && s.state().sent[0]?.id === id, { calls, promoted, sent: s.state().sent });
  revision = 13;
  const older = await s.turnNow(id, key).catch((e: unknown) => e);
  check("turnNow refuses a revision 13 process before sending the id form", older instanceof NotServed
    && seat.calls.filter((c) => c.command === "turn-now").length === 1, { older, calls: seat.calls });
  revision = 14;
  seat.setPresence({ ...seat.presenceNow!, runtime: { id: "rt2" } });
  const replaced = await s.turnNow(id, key).catch((e: unknown) => e);
  check("turnNow does not send an item tracked on a replaced process to the new process", replaced instanceof NotServed
    && seat.calls.filter((c) => c.command === "turn-now").length === 1, { replaced, calls: seat.calls });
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

// ── the read-back list (SPEC 13.22) ──
{
  const A = "a".repeat(26), B = "b".repeat(26), C = "c".repeat(26);
  const runtime = { id: "rt1", startedAt: 1 };
  const turnRow = (id: string, n: number, extra: Record<string, unknown> = {}) => ({ id, n, kind: "turn", status: "started", at: ts, preview: `words ${n}`, ...extra });
  const seat = new FakeSeat({ sent: true });
  seat.presenceNow = { ...seat.presenceNow!, sent: { waiting: 0, seq: 5 } };
  let list: unknown = { runtime, seq: 5, accepted: 2, dropped: 0, items: [turnRow(A, 1, { published: true }), turnRow(B, 2)] };
  seat.answers.set("prompts", () => ({ runtime, seq: 1, open: [], closed: [] }));
  seat.answers.set("sent", () => list);
  const s = openSession(seat);
  await tick(); await tick();
  check("a seat that serves sent is read on open: its kept items show, the published one marked", s.state().serves.sent && s.state().readBack.length === 2
    && seat.calls.some((c) => c.command === "sent" && c.pin?.runtimeId === "rt1") && (s.state().readBack[0]!.item as { published?: true }).published === true, s.state().readBack);
  list = { runtime, seq: 6, accepted: 3, dropped: 1, items: [turnRow(B, 2), turnRow(C, 3)] };
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 6 } });
  await tick(); await tick();
  const rows = s.state().readBack.map((r) => `${r.item.id[0]}:${r.kept}`);
  check("a newer list is taken, and a row it no longer keeps shows as no longer kept", rows.join(",") === "a:false,b:true,c:true", rows);
  list = { runtime, seq: 7, accepted: 66, dropped: 0, items: [turnRow(C, 3)] };
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 7 } });
  await tick(); await tick();
  check("a list whose items and dropped do not add up to accepted is refused: the rows stay and the list reads stale",
    s.state().readBack.length === 3 && /do not add up/.test(s.state().readBackStale ?? ""), { rows: s.state().readBack.length, stale: s.state().readBackStale });
  list = { runtime, seq: 7, accepted: 3, dropped: 1, items: [turnRow(C, 3), turnRow(C, 3)] };
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 7, } });
  await tick(); await tick();
  check("a list naming one id twice is refused", /listed twice|do not add up/.test(s.state().readBackStale ?? ""), s.state().readBackStale);
  list = { runtime, seq: 5, accepted: 1, dropped: 0, items: [turnRow(A, 1)] };
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 8 } });
  await tick(); await tick();
  check("a list below the seq already taken is dropped", s.state().readBack.map((r) => r.item.id[0]).join("") === "abc", s.state().readBack.map((r) => r.item.id[0]));
  list = { runtime, seq: 8, accepted: 3, dropped: 1, items: [turnRow(B, 2), { id: C, n: 3, kind: "command", status: "started", at: ts, target: "command", name: "compact", output: { bytes: 600000 } }] };
  seat.setPresence({ ...seat.presenceNow!, sent: { waiting: 0, seq: 9 } });
  await tick(); await tick();
  list = { runtime, seq: 9, accepted: 3, dropped: 1, items: (list as { items: unknown[] }).items };
  await s.refreshSent();
  seat.answers.set("sent-item", (args) => (args.id === C
    ? { runtime, seq: 9, id: C, state: { kind: "started" }, output: "x".repeat(524000), cut: { output: { of: 600000, kept: 524000 } } }
    : { runtime, seq: 9, id: B, state: { kind: "started" }, text: "\u{1F680}", cut: { text: { of: 8, kept: 3 } } }));
  const clipped = await s.sentDetail(C);
  check("a clipped answer agrees with the row by its accepted size, cut.output.of, not by its returned length", clipped.agrees && clipped.output?.length === 524000, { agrees: clipped.agrees });
  let refusedDetail: unknown;
  try { await s.sentDetail(B); } catch (e) { refusedDetail = e; }
  check("a detail marking a four-byte character as three bytes kept is refused", refusedDetail instanceof Error && /marked 3 of 8 bytes but carries 4/.test((refusedDetail as Error).message), String(refusedDetail));
  seat.answers.set("sent-item", () => ({ runtime, seq: 9, id: B, state: { kind: "refused", code: "unavailable", message: "stopped" }, text: "words 2" }));
  const disagree = await s.sentDetail(B);
  check("a detail whose state disagrees with the row shows no message, and the list is read again", !disagree.agrees && disagree.message === undefined, disagree);
  s.close();
}
{
  const seat = new FakeSeat({ sent: false });
  seat.answers.set("prompts", () => ({ runtime: { id: "rt1", startedAt: 1 }, seq: 1, open: [], closed: [] }));
  const s = openSession(seat);
  await tick(); await tick();
  check("a seat that does not serve sent is not read and shows no read-back rows", !seat.calls.some((c) => c.command === "sent") && s.state().readBack.length === 0);
  s.close();
}

finish();
