/**
 * The session reader's pure rules, from source, with no broker and no transport.
 *
 *  - `decodeFrame` keeps thread, run, epoch, sequence and plane, reads only the agent's own frames on
 *    its own event channel, by the delivery subject's sender when the host passes it, and drops a
 *    malformed part or a frame the emitter would refuse;
 *  - a `FrameLog` and `joinHistory` hold one seat: another seat's frame is refused and counted;
 *  - `FrameLog` orders frames by epoch and sequence whatever order they arrive in, keeps a frame seen
 *    twice once, puts a payload frame right before its event frame whichever came first, holds a
 *    payload frame back until its event frame arrives, and reports a gap;
 *  - `joinHistory` keeps the event transcript when the payload read failed and says why, and fails
 *    when the event read failed;
 *  - the prompt reader rules of SPEC 13.22: the digest check and the duplicate option id, the state
 *    ranking that never goes back from `closed`, the dirty list by `(runtime.id, seq)` that a failed
 *    read leaves stale and never empty, an older list or another runtime's dropped, option classes,
 *    and hidden characters made visible;
 *  - the sent tracker: forward-only states, a final state never replaced, and an item no process
 *    answered for marked lost unless it already ended.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptContent, type PromptsOutput, type PromptState, type PromptSummary } from "@cotal-ai/core/agent-contract";
import { readFileSync } from "node:fs";
import { createSuite } from "@cotal-ai/smoke-kit";
import { decodeFrame, FrameLog, joinHistory, type AguiEventLike, type SessionFrame } from "../src/frames.js";
import { classifyOption, laterState, neutralise, plainOptions, promptRefusal, PromptList } from "../src/prompts.js";
import { SentTracker } from "../src/sent.js";
import { toolViewOf, toolViews } from "../src/tool-views.js";

const { check, finish } = createSuite();

// ── frames ──
const msg = (channel: string, from: string, parts: unknown[], ts = 7) => ({ channel, from: { id: from }, parts, ts });
const SEAT = { owner: "u_alice", actor: "coder" };
const part = (over: Record<string, unknown> = {}) => ({ kind: "ag-ui.frame", protocol: "ag-ui/0.0.57", threadId: "t", runId: "r", epoch: "e", seq: 3, events: [{ type: "RUN_STARTED" }, { nope: 1 }], ...over });
const read = decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [{ kind: "text", text: "x" }, part()]));
check("decodeFrame keeps thread, run, epoch, sequence, plane and the channel's principal, and drops a malformed event",
  read?.threadId === "t" && read.runId === "r" && read.epoch === "e" && read.seq === 3 && read.plane === "events" && read.owner === "u_alice" && read.actor === "coder" && read.events.length === 1 && read.ts === 7, read);
check("decodeFrame reads a payload frame as one", decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part()]), "payloads")?.plane === "payloads");
check("decodeFrame drops a frame another sender put on an agent's event channel", decodeFrame(msg("events.u_alice.coder", "u_alice.other", [part()])) === undefined);
check("decodeFrame drops a message off an event channel", decodeFrame(msg("general", "u_alice.coder", [part()])) === undefined);
check("decodeFrame drops a part with a non-integer sequence", decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part({ seq: 1.5 })])) === undefined);
check("decodeFrame drops a message with no frame part", decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [{ kind: "text", text: "x" }])) === undefined);
// The delivery subject: its sender slots are what the broker polices, the body's from.id is not.
const mine = msg("events.u_alice.coder", "u_alice.coder", [part()]);
check("decodeFrame reads an event frame delivered on the agent's own chat subject", decodeFrame(mine, "events", "cotal.s.chat.u_alice.coder.events.u_alice.coder")?.seq === 3);
check("decodeFrame reads a payload frame delivered on the agent's own payload rail", decodeFrame(mine, "payloads", "cotal.s.evp.u_alice.coder")?.plane === "payloads");
for (const [what, plane, subject] of [
  ["an event frame whose body names the agent, delivered on another sender's subject", "events", "cotal.s.chat.u_mallory.bot.events.u_alice.coder"],
  ["an event frame on the agent's subject but another channel", "events", "cotal.s.chat.u_alice.coder.general"],
  ["a payload frame whose body names the agent, delivered on another sender's rail", "payloads", "cotal.s.evp.u_mallory.bot"],
  ["an event frame delivered on a payload rail", "events", "cotal.s.evp.u_alice.coder"],
  ["a payload frame delivered on a chat subject", "payloads", "cotal.s.chat.u_alice.coder.events.u_alice.coder"],
  ["a frame on a subject outside the grammar", "events", "other.s.chat.u_alice.coder.events.u_alice.coder"],
] as const)
  check(`decodeFrame drops ${what}`, decodeFrame(mine, plane, subject) === undefined, decodeFrame(mine, plane, subject));
// The emitter's own frame rules (connector-core agui.ts): a frame it refuses to write is none.
for (const [what, over] of [["no epoch", { epoch: undefined }], ["an empty epoch", { epoch: "" }], ["an empty thread", { threadId: "" }], ["an empty run", { runId: "" }], ["seq -1", { seq: -1 }]] as const)
  check(`decodeFrame drops a frame with ${what}`, decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part(over)])) === undefined, decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part(over)])));
check("decodeFrame reads seq 0", decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part({ seq: 0 })]))?.seq === 0);
// Each rail carries its own events (SPEC 13.19): tool arguments and results only on the payload rail.
{
  const mixed = [{ type: "TOOL_CALL_ARGS", toolCallId: "c", delta: "{}" }, { type: "TOOL_CALL_RESULT", toolCallId: "c", content: "out" }, { type: "RUN_FINISHED" }];
  const onEvents = decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part({ events: mixed })]));
  check("decodeFrame drops tool arguments and results that arrive on the event channel", JSON.stringify(onEvents?.events.map((e) => e.type)) === '["RUN_FINISHED"]', onEvents?.events);
  const onPayloads = decodeFrame(msg("events.u_alice.coder", "u_alice.coder", [part({ events: mixed })]), "payloads");
  check("decodeFrame drops an event that is not a tool argument or result from the payload rail", JSON.stringify(onPayloads?.events.map((e) => e.type)) === '["TOOL_CALL_ARGS","TOOL_CALL_RESULT"]', onPayloads?.events);
}

const f = (plane: SessionFrame["plane"], epoch: string, seq: number, events: AguiEventLike[] = [{ type: "CUSTOM" }]): SessionFrame =>
  ({ plane, owner: "u_alice", actor: "coder", threadId: "t", runId: "r", epoch, seq, events, ts: seq });
const id = (x: SessionFrame) => `${x.plane[0]}${x.epoch}${x.seq}`;
{
  // A bound of three: an epoch seen live first, then history listing the older epoch before it. The
  // bound drops the oldest frames once the order is the writer's, not the first epoch to arrive.
  const log = new FrameLog(SEAT, 3);
  log.add(f("events", "active", 1));
  log.add(f("events", "active", 2));
  log.addHistory([f("events", "old", 1), f("events", "old", 2), f("events", "active", 1)], new Set());
  check("a bounded log fed history after live frames keeps the newest frames in the writer's order",
    log.frames().map(id).join(",") === "eold2,eactive1,eactive2", log.frames().map(id));
}
{
  // One log is one seat's: another seat's frame in the same slot neither merges nor displaces.
  const log = new FrameLog(SEAT);
  const other: SessionFrame = { ...f("events", "e1", 1, [{ type: "TEXT_MESSAGE_CONTENT", delta: "other seat" }]), actor: "other" };
  const otherOwner: SessionFrame = { ...f("events", "e1", 2), owner: "u_bob" };
  const added = [log.add(other), log.add(otherOwner), log.add(f("events", "e1", 1)), log.add(f("payloads", "e1", 1)), log.add({ ...f("payloads", "e1", 1), actor: "other" })];
  check("a log refuses another actor's and another owner's frames", JSON.stringify(added) === JSON.stringify([false, false, true, true, false]), added);
  check("...so its transcript is its own seat's alone, in the slot the other seat's frame came first",
    log.frames().every((x) => x.owner === SEAT.owner && x.actor === SEAT.actor) && log.frames().map(id).join(",") === "pe11,ee11", log.frames());
  check("...and it counts the frames it refused", log.refused === 3, log.refused);
  const joined = joinHistory(SEAT, { frames: [other, f("events", "e1", 1)] }, { frames: [{ ...f("payloads", "e1", 1), owner: "u_bob" }] });
  check("history of two seats keeps this seat's frames and counts the others", joined.frames.map(id).join(",") === "ee11" && joined.refused === 2, joined);
}
{
  const log = new FrameLog(SEAT);
  // Live arrivals out of order: a payload before its event frame, a later frame before an earlier one, a duplicate.
  const arrivals = [f("events", "e1", 2), f("payloads", "e1", 3), f("events", "e1", 1), f("events", "e1", 3), f("events", "e1", 2), f("payloads", "e1", 3)];
  const added = arrivals.map((a) => log.add(a));
  check("a frame seen twice is kept once", JSON.stringify(added) === JSON.stringify([true, true, true, true, false, false]), added);
  check("frames come out in sequence order, the payload frame right before its event frame",
    log.frames().map(id).join(",") === "ee11,ee12,pe13,ee13", log.frames().map(id));
  check("no gap in 1..3", log.gaps().length === 0, log.gaps());
}
{
  const log = new FrameLog(SEAT);
  log.add(f("payloads", "e1", 5));
  check("a payload frame whose event frame has not arrived is held back", log.frames().length === 0);
  log.addAll([f("events", "e1", 5), f("events", "e1", 1), f("events", "e2", 1)]);
  check("it shows once its event frame arrives, and a second epoch follows the first", log.frames().map(id).join(",") === "ee11,pe15,ee15,ee21", log.frames().map(id));
  check("the missing sequences 2..4 of the first epoch are a gap", JSON.stringify(log.gaps()) === JSON.stringify([{ epoch: "e1", from: 2, to: 4 }]), log.gaps());
}
{
  const events = { frames: [f("events", "e1", 1), f("events", "e1", 2)] };
  const kept = joinHistory(SEAT, events, { error: "this sign-in may not read the payload rail" });
  check("a failed payload read keeps the whole event transcript and says why",
    kept.frames.length === 2 && kept.payloadsUnread === "this sign-in may not read the payload rail", kept);
  const both = joinHistory(SEAT, events, { frames: [f("payloads", "e1", 2)] });
  check("a payload read that worked is paired in", both.frames.map(id).join(",") === "ee11,pe12,ee12" && both.payloadsUnread === undefined, both.frames.map(id));
  let threw = "";
  try { joinHistory(SEAT, { error: "event history unreadable" }, { frames: [] }); } catch (e) { threw = (e as Error).message; }
  check("a failed event read is the history's own failure", threw === "event history unreadable", threw);
}
// Review-3 D1: the slot is the epoch and seq, but a companion also keeps its event frame's thread and run.
{
  const log = new FrameLog(SEAT);
  log.add(f("events", "e1", 1));
  log.add({ ...f("payloads", "e1", 1), runId: "other" });
  log.add(f("events", "e1", 3));
  log.add({ ...f("payloads", "e1", 3), threadId: "elsewhere" });
  check("a payload frame whose run or thread contradicts the event frame at its slot is not placed in the transcript", log.frames().map(id).join(",") === "ee11,ee13", log.frames().map((x) => [id(x), x.threadId, x.runId]));
  check("...and it is counted as contradicted, one per frame", (log as unknown as { contradicted?: number }).contradicted === 2, (log as unknown as { contradicted?: number }).contradicted);
  log.add(f("payloads", "e1", 2));
  log.add(f("events", "e1", 2));
  check("an agreeing companion still goes right before its event frame (control)", log.frames().map(id).join(",") === "ee11,pe12,ee12,ee13", log.frames().map(id));
  const joined = joinHistory(SEAT, { frames: [f("events", "e2", 1)] }, { frames: [{ ...f("payloads", "e2", 1), runId: "other" }] });
  check("joinHistory leaves out a contradicting companion too", joined.frames.map(id).join(",") === "ee21", joined.frames.map(id));
}

// ── prompts ──
const content: PromptContent = {
  kind: "permission", title: "Allow Bash: rm\u202E -rf?",
  options: [{ id: "allow", label: "Allow", effect: "proceed" }, { id: "always", label: "Always", effect: "proceed", persists: "allow Bash here" },
    { id: "deny", label: "Deny", effect: "refuse", note: "required" }, { id: "send", label: "Send", effect: "proceed", form: "required" }],
};
const ts = "2026-11-29T00:00:00.000Z";
const prompt = async (over: Partial<AgentPrompt> = {}): Promise<AgentPrompt> =>
  ({ id: "a".repeat(26), digest: await agentPromptDigestAsync(content), openedAt: ts, expiresAt: ts, state: { kind: "open" }, content, ...over });
check("a prompt whose digest matches its content may be shown", (await promptRefusal(await prompt())) === undefined);
check("a prompt whose digest does not match is refused", (await promptRefusal(await prompt({ digest: `sha256:${"0".repeat(64)}` }))) === "its content does not match its digest");
const dup = await prompt({ content: { ...content, options: [content.options[0]!, { ...content.options[1]!, id: "allow" }] } });
check("a prompt with two options sharing an id is refused", (await promptRefusal(dup)) === "two of its options share an id");
check("hidden characters show as visible code points", neutralise(content.title) === "Allow Bash: rm<U+202E> -rf?", neutralise(content.title));
// Review-7 X4: every direction mark is shown, U+061C ARABIC LETTER MARK among them.
for (const [name, ch] of [["U+061C", "\u061C"], ["U+200E", "\u200E"], ["U+200F", "\u200F"], ["U+2066", "\u2066"]] as const)
  check(`neutralise shows ${name} as a visible code point`, neutralise(`a${ch}b`) === `a<${name}>b`, neutralise(`a${ch}b`));
const classes = content.options.map(classifyOption);
check("options classify as proceed, persists, needs a note and submits a form",
  classes[0]!.effect === "proceed" && !classes[0]!.persists && classes[1]!.persists && classes[2]!.needsNote && classes[2]!.effect === "refuse" && classes[3]!.submitsForm, classes);
check("plain options leave out the ones that need a note or a form", plainOptions(await prompt()).map((o) => o.id).join(",") === "allow,always");

const by = { id: "u_alice.web", uid: "c".repeat(26), authority: "owner" as const };
const answerRef = { by, option: "allow", effect: "proceed" as const, at: ts };
const sentU: PromptState = { kind: "sent", answer: answerRef, delivery: "unconfirmed" };
const sentD: PromptState = { kind: "sent", answer: answerRef, delivery: "delivered" };
const closedS: PromptState = { kind: "closed", at: ts, outcome: { kind: "expired" } };
check("states rank open, sent unconfirmed, sent delivered, closed",
  laterState({ kind: "open" }, sentU) === sentU && laterState(sentU, sentD) === sentD && laterState(sentD, closedS) === closedS);
check("a later snapshot never moves a state back, and closed is never replaced",
  laterState(sentD, sentU) === sentD && laterState(closedS, { kind: "open" }) === closedS && laterState(closedS, sentD) === closedS);

const summary = (pid: string, state: PromptState): PromptSummary =>
  ({ id: pid, digest: `sha256:${"1".repeat(64)}`, openedAt: ts, expiresAt: ts, state, kind: "permission", title: pid, contentBytes: 10 });
const reply = (runtime: string, seq: number, open: PromptSummary[]): PromptsOutput => ({ runtime: { id: runtime, startedAt: 1 }, seq, open, closed: [] });
{
  const list = new PromptList();
  check("with no presence the list is not dirty", !list.dirty);
  list.presence({ runtime: "rt1", seq: 2 });
  check("presence that moved past the last read makes it dirty", list.dirty);
  list.failed("unavailable: the agent did not answer");
  check("a failed read leaves it dirty and stale, with nothing listed rather than an empty list taken", list.dirty && list.stale === "unavailable: the agent did not answer" && list.runtime === undefined);
  check("a reply at the presence cursor is taken and clears it", list.take(reply("rt1", 2, [summary("p1", { kind: "open" })])) && !list.dirty && list.stale === undefined);
  list.presence({ runtime: "rt1", seq: 4 });
  check("a reply older than one taken for the runtime is dropped", !list.take(reply("rt1", 1, [])) && list.open().length === 1);
  check("a reply from a runtime presence no longer shows is dropped", !list.take(reply("rt0", 9, [])));
  list.observe("p1", closedS);
  check("a closed state from another reply hides the prompt from the open list", list.open().length === 0);
  list.take(reply("rt1", 4, [summary("p1", { kind: "open" })]));
  check("and a later list that still says open does not bring it back", list.open().length === 0 && !list.dirty);
  list.presence({ runtime: "rt2", seq: 1 });
  check("a new runtime drops the old list and is dirty", list.dirty && list.open().length === 0 && list.runtime === undefined);
}

// ── sent ──
{
  const sent = new SentTracker();
  sent.sent("q1", "turn", "hello", 1);
  check("an item starts queued", sent.get("q1")?.state.kind === "queued");
  sent.update("q1", { kind: "taken" });
  sent.update("q1", { kind: "queued" });
  check("a state further back is dropped", sent.get("q1")?.state.kind === "taken");
  sent.update("q1", { kind: "started" });
  sent.update("q1", { kind: "cancelled" });
  check("a final state is never replaced", sent.get("q1")?.state.kind === "started");
  sent.sent("q2", "command", "/review", 2);
  sent.unanswered("q2", "no process answered");
  check("an item no process answered for, never seen to end, is lost", sent.get("q2")?.state.kind === "lost");
  sent.unanswered("q1", "no process answered");
  check("one already final keeps its state", sent.get("q1")?.state.kind === "started");
  check("the list keeps send order and nothing is pending", sent.list().map((i) => i.id).join(",") === "q1,q2" && sent.pending().length === 0);
}

// ── tool views (SPEC 13.19) ──
{
  const view = { kind: "edit", title: "Edit a.ts", diffs: [{ path: "a.ts", oldText: "x", newText: "y" }] };
  const args = (id: string, cotal?: unknown): AguiEventLike => ({ type: "TOOL_CALL_ARGS", toolCallId: id, delta: "{}", ...(cotal === undefined ? {} : { cotal }) });
  check("toolViewOf reads a valid view off TOOL_CALL_ARGS", JSON.stringify(toolViewOf(args("c1", { view }))) === JSON.stringify(view));
  check("toolViewOf answers nothing for no view, a view outside the closed shape, or another event",
    toolViewOf(args("c2")) === undefined && toolViewOf(args("c3", { view: { ...view, rawInput: 1 } })) === undefined &&
      toolViewOf({ type: "TOOL_CALL_START", toolCallId: "c4", cotal: { view } }) === undefined);
  const views = toolViews([
    f("events", "e", 1, [{ type: "TOOL_CALL_ARGS", toolCallId: "on-events", cotal: { view } }]),
    f("payloads", "e", 2, [args("p1", { view }), args("p2"), args("p3", { view: { kind: "nope", title: "t" } })]),
  ]);
  check("toolViews keeps the payload rail's valid views and skips the rest", views.size === 1 && [...views.values()][0]?.title === "Edit a.ts", [...views.keys()]);
  // Two runs that reuse one call id each keep their own view. Read through the values, so the cell
  // holds whatever the map's key is.
  const first = { ...view, title: "First" };
  const second = { ...view, title: "Second" };
  const reused = toolViews([
    { ...f("payloads", "e", 3, [args("call-1", { view: first })]), runId: "run-a" },
    { ...f("payloads", "e", 4, [args("call-1", { view: second })]), runId: "run-b" },
  ]);
  const titles = [...reused.values()].map((v) => v.title).sort();
  check("two runs that reuse a call id each keep their own view", JSON.stringify(titles) === '["First","Second"]', titles);
}

// the frames a seat writes for a run the app ended, with the usage block (connector-core's run-usage suite keeps this file equal to what its emitter writes)
{
  const frames = JSON.parse(readFileSync(new URL("../../../extensions/connector-core/smoke/fixtures/usage-run-frames.json", import.meta.url), "utf8")) as { events: { type: string; cotal?: { usage?: unknown } }[] }[];
  const decoded = frames.map((part) => decodeFrame({ id: "m", ts: 5, channel: "events.local.a1", parts: [part], from: { id: "local.a1", name: "a1" } } as never));
  const log = new FrameLog({ owner: "local", actor: "a1" });
  for (const d of decoded) if (d) log.add(d);
  check("usage: a frame carrying a run's usage block decodes whole, and the log orders and holds it without a gap or a refusal",
    decoded.every((d) => d !== undefined) && JSON.stringify(decoded.flatMap((d) => d!.events.map((e) => e.type))) === '["RUN_STARTED","RUN_FINISHED"]'
      && JSON.stringify(decoded.at(-1)!.events[0]) !== undefined && log.refused === 0 && log.gaps().length === 0, { refused: log.refused, gaps: log.gaps() });
  check("usage: the usage block survives the reader unchanged on the closing event", JSON.stringify(decoded.at(-1)!.events.at(-1)) === JSON.stringify(frames.at(-1)!.events.at(-1)), decoded.at(-1)!.events);
}

finish();
