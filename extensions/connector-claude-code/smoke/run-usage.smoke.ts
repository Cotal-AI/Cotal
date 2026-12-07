/**
 * What a Claude Code run reports when it closes, through the shipped mapper, the structured seat and
 * the Stop hook. A run reports only on a `RUN_FINISHED` the app itself ended: the structured seat's
 * successful `result`, and the classic seat's `Stop` hook. Every claim is read off the event after the
 * emitter's own egress policy, and a structured turn's events first make the round trip through JSON
 * that its journal makes.
 *
 * Run: pnpm smoke:claude-run-usage
 */
import { AGUI_EVENT_TYPE as T, MeshAgent, StreamedParts, applyAguiEgressPolicy, markAppEnded, runFinished, type AgentConfig, type AguiEvent, type HookEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createClaudeMapper, type ClaudeEntry } from "../src/agui-map.js";
import { ClaudeStreamOrder, claudeStreamKey } from "../src/claude-stream.js";
import { createClaudeHandle } from "../src/hooks.js";
import { StructuredRunEvents } from "../src/structured-events.js";
import { StructuredSeat } from "../src/structured-seat.js";
import { claudeStep } from "../src/run-usage.js";

const { check, finish, passed, failed } = createSuite();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const TS = "2026-12-01T10:00:00.000Z";

const prompt = (uuid: string): ClaudeEntry => ({ type: "user", uuid, timestamp: TS, promptId: uuid, origin: { kind: "human" }, message: { content: "go" } });
const usage = (input: number, read: number, write: number, output: number, thinking?: number) =>
  ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: output, ...(thinking === undefined ? {} : { output_tokens_details: { thinking_tokens: thinking } }) });
/** One content block of a response: Claude Code writes each block as an entry of its own, every one
 *  carrying the response's id, model and usage (identical on every entry in 32,072 of 32,072 measured). */
const block = (uuid: string, id: string, model: string, u: unknown, content: unknown[], extra: object = {}): ClaudeEntry =>
  ({ type: "assistant", uuid, timestamp: TS, message: { id, model, usage: u, content, stop_reason: content.some((c) => (c as { type?: string }).type === "tool_use") ? "tool_use" : "end_turn" }, ...extra }) as ClaudeEntry;
const text = (t: string) => ({ type: "text", text: t });
const thought = { type: "thinking", thinking: "hm" };
const tool = (name = "Bash") => ({ type: "tool_use", id: `tu_${name}`, name, input: {} });
const toolResult: ClaudeEntry = { type: "user", uuid: "r1", timestamp: TS, promptId: "p1", message: { content: [{ type: "tool_result", tool_use_id: "tu_Bash", content: "ok" }] } } as ClaudeEntry;

function drive(entries: ClaudeEntry[], resumeRunId?: string) {
  let n = 0;
  const mapper = createClaudeMapper({ threadId: "t", mintRunId: () => `run-${++n}`, now: () => 0, resumeRunId });
  const closes: AguiEvent[] = [];
  for (const entry of entries) {
    const unit = mapper.map(entry);
    if (unit !== null && "events" in unit) closes.push(...applyAguiEgressPolicy(unit.events).filter((e) => e.type === T.RUN_FINISHED));
  }
  return { mapper, closes };
}
const cotalOf = (e: unknown): unknown => (e as { cotal?: unknown } | undefined)?.cotal;

check("step: the cache is added to Anthropic's input, thinking is a part of the output",
  same(claudeStep(usage(2, 1000, 50, 80, 30), "claude-sonnet-5-5", true), { input: 1052, cacheRead: 1000, cacheWrite: 50, output: 80, reasoning: 30, model: "claude-sonnet-5-5" }));
check("step: a response that wrote something but recorded no output has no output figure",
  same(claudeStep(usage(2, 1000, 50, 0), "claude-sonnet-5-5", true), { input: 1052, cacheRead: 1000, cacheWrite: 50, model: "claude-sonnet-5-5" }));
check("step: Claude Code's own synthetic responses name no model", claudeStep(usage(0, 0, 0, 0), "<synthetic>", true)?.model === undefined);
check("step: a response with no usage record is not a report", claudeStep(undefined, "claude-sonnet-5-5", true) === undefined);

// classic: what the mapper holds for the Stop hook, which is the only close that asks
{
  const answered = [prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 40, 5), [thought]), block("a2", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 40, 5), [text("done")])];
  const { mapper } = drive(answered);
  check("classic: a response written as several entries counts once, cache inside the input",
    same(mapper.runMeta("run-1")?.usage, { inputTokens: 1010, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 40, reasoningTokens: 5, model: "claude-sonnet-5-5" }), mapper.runMeta("run-1"));
  const rounds = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 40, 5), [tool()]), toolResult, block("a2", "msg_2", "claude-opus-4-1-20250805", usage(3, 1000, 0, 60, 20), [text("done")])]);
  check("classic: the run sums its responses and names the last one's model",
    same(rounds.mapper.runMeta("run-1")?.usage, { inputTokens: 2013, cacheReadTokens: 1900, cacheWriteTokens: 100, outputTokens: 100, reasoningTokens: 25, model: "claude-opus-4-1-20250805" }), rounds.mapper.runMeta("run-1"));
  const differing = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 1), [thought]), block("a3", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 75, 20), [text("final")])]);
  check("classic: when the entries of one response differ, the last entry's counts are the response's",
    same(differing.mapper.runMeta("run-1")?.usage, { inputTokens: 1010, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 75, reasoningTokens: 20, model: "claude-sonnet-5-5" }), differing.mapper.runMeta("run-1"));
  const second = drive([...answered, prompt("p2"), block("b1", "msg_3", "claude-haiku-5-5", usage(7, 0, 0, 9), [text("again")])]);
  check("classic: the next run carries its own numbers, not a running total, and no cost is ever published",
    same(second.mapper.runMeta("run-2")?.usage, { inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 9, model: "claude-haiku-5-5" }), second.mapper.runMeta("run-2"));
  check("classic: runMeta for another run is nothing, and a run reported closed is forgotten", (() => { mapper.forgetOpenRun("run-1"); return mapper.runMeta("run-9") === undefined && mapper.runMeta("run-1") === undefined; })());
  check("classic: a run open before this mapper existed reports none, because its earlier responses were never seen", drive([block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 96, 0, 12), [text("hi")])], "run-from-log").mapper.runMeta("run-from-log") === undefined);
  check("classic: a run whose entries carry no usage reports no block",
    drive([prompt("p1"), { type: "assistant", uuid: "x", timestamp: TS, message: { id: "m", content: [text("no usage")], stop_reason: "end_turn" } } as ClaudeEntry]).mapper.runMeta("run-1") === undefined);
  const zero = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [text("one")]), block("a2", "msg_2", "claude-sonnet-5-5", usage(10, 100, 0, 0), [text("cut off")])]);
  check("classic: a response recorded with zero output omits the output total rather than publishing a short one",
    same(zero.mapper.runMeta("run-1")?.usage, { inputTokens: 220, cacheReadTokens: 200, cacheWriteTokens: 0, model: "claude-sonnet-5-5" }), zero.mapper.runMeta("run-1"));
  const ignored = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 96, 0, 12, 2), [text("hi")]), block("a2", "msg_s", "<synthetic>", usage(0, 0, 0, 0), [text("API Error")], { isApiErrorMessage: true })]);
  check("classic: a synthetic API-error entry is not a model call", same(ignored.mapper.runMeta("run-1")?.usage, { inputTokens: 100, cacheReadTokens: 96, cacheWriteTokens: 0, outputTokens: 12, reasoningTokens: 2, model: "claude-sonnet-5-5" }), ignored.mapper.runMeta("run-1"));
}

// classic: a run reports only while its last recorded response ended the turn
{
  const toolRound = [prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 900, 100, 40), [text("looking"), tool()]), toolResult];
  check("classic: a run whose last recorded response ended in a tool call reports no block", drive(toolRound).mapper.runMeta("run-1") === undefined);
  const noStop = drive([prompt("p1"), { ...block("a1", "msg_1", "claude-sonnet-5-5", usage(5, 0, 0, 7), [text("x")]), message: { id: "msg_1", model: "claude-sonnet-5-5", usage: usage(5, 0, 0, 7), content: [text("x")], stop_reason: null } } as ClaudeEntry]);
  check("classic: a response recorded with no stop reason has not ended the turn", noStop.mapper.runMeta("run-1") === undefined);
  const delegating = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [tool("Agent")]), toolResult, block("a2", "msg_2", "claude-sonnet-5-5", usage(3, 100, 0, 9), [text("done")])]);
  check("classic: a run that called the Agent tool reports no block, even when its last response answered", delegating.mapper.runMeta("run-1") === undefined);
  check("classic: the Task tool delegates too", drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [tool("Task")]), block("a2", "msg_2", "claude-sonnet-5-5", usage(3, 100, 0, 9), [text("done")])]).mapper.runMeta("run-1") === undefined);
  const rolled = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 96, 0, 12), [text("hi")]), prompt("p2")]);
  check("classic: when the next prompt closes a run, the mapper forgets that run's ledger entry", rolled.mapper.runMeta("run-1") === undefined, rolled.mapper.runMeta("run-1"));
  const [nextPrompt] = drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 96, 0, 12), [text("hi")]), prompt("p2")]).closes;
  check("classic: the finish the mapper writes when the next prompt arrives carries no usage, because the app did not end that run", cotalOf(nextPrompt) === undefined, nextPrompt);
  let n = 0;
  const mapper = createClaudeMapper({ threadId: "t", mintRunId: () => `run-${++n}`, now: () => 7 });
  mapper.map({ ...prompt("p1"), timestamp: undefined });
  mapper.map({ ...block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 0, 0, 2), [text("hi")]), timestamp: undefined });
  const unit = mapper.map({ type: "user", uuid: "i1", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } } as ClaudeEntry);
  const [interrupted] = applyAguiEgressPolicy(unit && "events" in unit ? unit.events : []);
  check("classic: a user interrupt of an arrival-stamped run keeps tsSource and carries no usage", same(cotalOf(interrupted), { tsSource: "arrival" }), interrupted);
}

// classic: three things continue a turn after a response that ended it, and the run reports both responses or none
{
  /** What the Stop hook publishes for the run: the mapper's report on a finish the app ended, through the egress policy. */
  const published = (mapper: ReturnType<typeof createClaudeMapper>, runId = "run-1"): unknown => {
    const cotal = mapper.runMeta(runId);
    return cotalOf(applyAguiEgressPolicy([markAppEnded(runFinished({ threadId: "t", runId, timestamp: 1, ...(cotal ? { cotal } : {}) }))])[0]);
  };
  const first = block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [text("one")]);
  const second = block("a2", "msg_2", "claude-sonnet-5-5", usage(3, 100, 0, 9), [text("two")]);
  const both = { usage: { inputTokens: 213, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 49, model: "claude-sonnet-5-5" } };
  const steerRow = { type: "attachment", uuid: "s1", timestamp: TS, attachment: { type: "plugin_note" }, pluginRow: { plugin: "cotal", name: "cotal.steer", data: { text: "use tabs" } } } as ClaudeEntry;
  const hookRow = { type: "user", uuid: "h1", timestamp: TS, rowSource: "hook", message: { content: "a Stop hook asks for more" } } as ClaudeEntry;
  check("classic: a lone response that ended the turn reports its own block", same(published(drive([prompt("p1"), first]).mapper), { usage: { inputTokens: 110, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 40, model: "claude-sonnet-5-5" } }));
  for (const [what, between] of [["an owner's steer", [steerRow]], ["the feedback of a blocked Stop hook", [hookRow]]] as const)
    check(`classic: ${what} after a response that ended the turn continues it: both responses when the next was read, no block when it was not`,
      same(published(drive([prompt("p1"), first, ...between, second]).mapper), both) && published(drive([prompt("p1"), first, ...between]).mapper) === undefined,
      [published(drive([prompt("p1"), first, ...between, second]).mapper), published(drive([prompt("p1"), first, ...between]).mapper)]);
  const driveMerged = (records: ({ harness: ClaudeEntry } | { deltas: { key: string; kind: "text"; text: string }[]; timestamp: number })[]) => {
    let n = 0;
    const mapper = createClaudeMapper({ threadId: "t", mintRunId: () => `run-${++n}`, now: () => 0, stream: { order: new ClaudeStreamOrder(), parts: new StreamedParts() } });
    for (const record of records) mapper.mapMerged(record);
    return mapper;
  };
  const streamed = { deltas: [{ key: claudeStreamKey("p1", 2), kind: "text" as const, text: "tw" }], timestamp: 1 };
  check("classic: a streamed delta of the next response after a response that ended the turn continues it: both responses when its entry was read, no block when it was not",
    same(published(driveMerged([{ harness: prompt("p1") }, { harness: first }, streamed, { harness: second }])), both) && published(driveMerged([{ harness: prompt("p1") }, { harness: first }, streamed])) === undefined,
    [published(driveMerged([{ harness: prompt("p1") }, { harness: first }, streamed, { harness: second }])), published(driveMerged([{ harness: prompt("p1") }, { harness: first }, streamed]))]);
}

// classic: a sidechain entry is a subagent's response, so the run that holds one reports no block
{
  const r1 = block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [text("one")]);
  const child = block("c1", "msg_c", "claude-sonnet-5-5", usage(30, 0, 0, 90), [text("child")], { isSidechain: true });
  const r2 = block("a2", "msg_2", "claude-sonnet-5-5", usage(3, 100, 0, 9), [text("two")]);
  check("classic: a run that holds a sidechain entry reports no block, whichever tool started the subagent", drive([prompt("p1"), r1, child, r2]).mapper.runMeta("run-1") === undefined);
  check("classic: a sidechain entry in a run that is already over does not change the next run", drive([prompt("p1"), r1, prompt("p2"), r2]).mapper.runMeta("run-2") !== undefined);
}

// classic: a user interrupt ends the run without a hook, so the ledger forgets it; an entry with no visible content has no output figure
{
  let n = 0;
  const mapper = createClaudeMapper({ threadId: "t", mintRunId: () => `run-${++n}`, now: () => 0 });
  mapper.map(prompt("p1"));
  mapper.map(block("a1", "msg_1", "claude-sonnet-5-5", usage(4, 96, 0, 12), [text("hi")]));
  check("classic: before an interrupt the open run holds a block", mapper.runMeta("run-1") !== undefined);
  mapper.map({ type: "user", uuid: "i1", timestamp: TS, message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } } as ClaudeEntry);
  check("classic: a user interrupt makes the mapper forget the run it ended", mapper.runMeta("run-1") === undefined, mapper.runMeta("run-1"));
  const hidden = (types: string[]) => drive([prompt("p1"), block("a1", "msg_1", "claude-sonnet-5-5", usage(5, 0, 0, 0), types.map((type) => ({ type })))]).mapper.runMeta("run-1")?.usage;
  check("classic: a response of only redacted_thinking or server_tool_use blocks, recorded with 0 output, omits the output total",
    [["redacted_thinking"], ["server_tool_use"], ["redacted_thinking", "server_tool_use"]].every((types) => { const u = hidden(types); return u !== undefined && !("outputTokens" in u) && u.inputTokens === 5; }),
    [hidden(["redacted_thinking"]), hidden(["server_tool_use"])]);
}

// classic: a compaction inside a run is a model call the transcript records no tokens for, so the run reports none
{
  const summary = { type: "user", uuid: "c1", timestamp: TS, isCompactSummary: true, message: { content: "the conversation so far" } } as ClaudeEntry;
  const r1 = block("a1", "msg_1", "claude-sonnet-5-5", usage(10, 100, 0, 40), [text("one")]);
  const r2 = block("a2", "msg_2", "claude-sonnet-5-5", usage(3, 100, 0, 9), [text("two")]);
  const compacted = drive([prompt("p1"), r1, summary, r2]).mapper.runMeta("run-1");
  check("classic: a run that contained a compaction reports no block, since the app records no tokens for that call (not determinable)", compacted === undefined, compacted);
  check("classic: a compaction summary opens no run and a run without one still reports", drive([summary]).closes.length === 0 && drive([prompt("p1"), r1, r2]).mapper.runMeta("run-1") !== undefined);
}

// classic: the Stop hook is the app ending the run, and nothing else asks for usage
{
  const cfg: AgentConfig = { space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [] };
  const agent = new MeshAgent(cfg);
  (agent as unknown as { ep: unknown }).ep = { principal: { owner: "local", actor: "seat" }, setStatus: async () => {}, noteActivity() {}, setActivity: async () => {}, setAttention: async () => {}, joinedChannels: () => [], getChannelConfig: () => undefined, setCondition: async () => {} };
  (agent as unknown as { _connected: boolean })._connected = true;
  const calls: { error: unknown; appEnded: unknown }[] = [];
  const holder = { adopt() {}, flush() {}, closeRun: async (_t: number, error?: unknown, appEnded?: unknown) => void calls.push({ error, appEnded }) };
  const claude = createClaudeHandle({ events: () => holder as never });
  const ev = (name: string, extra: object = {}): HookEvent => ({ hook_event_name: name, transcript_path: "/tmp/none.jsonl", ...extra }) as HookEvent;
  await claude.handle(agent, ev("SessionStart", { source: "startup" }));
  await claude.handle(agent, ev("UserPromptSubmit"));
  await claude.handle(agent, ev("Stop"));
  check("hook: Stop closes the run as the app ending it", calls.length === 1 && calls[0]!.appEnded === true && calls[0]!.error === undefined, calls);
  await claude.handle(agent, ev("UserPromptSubmit"));
  await claude.handle(agent, ev("StopFailure", { error: "rate_limit" }));
  check("hook: StopFailure closes the run as an error and not as the app ending it", calls.length === 2 && calls[1]!.appEnded === false && calls[1]!.error !== undefined, calls);
}

// structured seat: the result frame's usage covers the turn's main loop, and rides only on a success
const turnEvents = (events: AguiEvent[]): AguiEvent[] => applyAguiEgressPolicy(JSON.parse(JSON.stringify(events)) as AguiEvent[]);
const closing = (events: AguiEvent[]): AguiEvent | undefined => turnEvents(events).find((e) => e.type === T.RUN_FINISHED || e.type === T.RUN_ERROR);
function runTurn(frames: Record<string, unknown>[], outcome: "success" | "failed" | "interrupted", result?: Record<string, unknown>): AguiEvent | undefined {
  const emitted: AguiEvent[] = [];
  const run = new StructuredRunEvents("thread", "run", (events) => emitted.push(...events));
  run.start();
  for (const frame of frames) run.frame(frame, false);
  run.close(outcome, result);
  return closing(emitted);
}
{
  const answer = (id: string, model: string, content: unknown[] = [text("ok")]) => ({ type: "assistant", message: { id, model, content } });
  const result = (u: unknown) => ({ type: "result", subtype: "success", is_error: false, usage: u, total_cost_usd: 41.5, modelUsage: { "claude-sonnet-5-5": { costUSD: 41.5 } } });
  const done = runTurn([answer("m1", "claude-sonnet-5-5")], "success", result(usage(3, 900, 100, 80, 30)));
  check("structured: a successful turn closes with the result frame's usage, cache inside the input, the model of its last response, and no cost",
    same(cotalOf(done), { usage: { inputTokens: 1003, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, reasoningTokens: 30, model: "claude-sonnet-5-5" } }), done);
  const failedTurn = runTurn([answer("m1", "claude-sonnet-5-5")], "failed", { type: "result", subtype: "error_during_execution", is_error: true, usage: usage(5, 0, 0, 2) });
  check("structured: a turn that closes with an error carries no usage", failedTurn?.type === T.RUN_ERROR && cotalOf(failedTurn) === undefined, failedTurn);
  check("structured: an interrupted turn carries no usage", cotalOf(runTurn([answer("m1", "claude-sonnet-5-5")], "interrupted", result(usage(3, 0, 0, 5)))) === undefined);
  check("structured: a result frame with no usage leaves the turn with no block", cotalOf(runTurn([answer("m1", "claude-sonnet-5-5")], "success", { type: "result", subtype: "success" })) === undefined);
  const mainLoopCall = runTurn([answer("m1", "claude-sonnet-5-5", [{ type: "tool_use", id: "tu1", name: "Agent", input: {} }])], "success", result(usage(3, 900, 100, 80)));
  check("structured: a turn whose own main loop called the Agent tool reports no block, even with no child frame", cotalOf(mainLoopCall) === undefined, mainLoopCall);
  check("structured: the Task tool delegates too", cotalOf(runTurn([answer("m1", "claude-sonnet-5-5", [{ type: "tool_use", id: "tu1", name: "Task", input: {} }])], "success", result(usage(3, 0, 0, 5)))) === undefined);
  const synthetic = runTurn([answer("m1", "claude-sonnet-5-5"), answer("m2", "<synthetic>")], "success", result(usage(3, 0, 0, 5)));
  check("structured: a trailing synthetic response does not replace the turn's model", (cotalOf(synthetic) as { usage?: { model?: string } })?.usage?.model === "claude-sonnet-5-5", synthetic);
  const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-20250514-v1:0";
  const flood = (n: number): Record<string, unknown>[] => Array.from({ length: n }, () => ({ type: "stream_event", event: { type: "ping" } }));
  const lateModel = runTurn([answer("m1", "claude-sonnet-5-5"), ...flood(16_400), answer("m2", "claude-opus-4-1-20250805")], "success", result(usage(3, 0, 0, 5)));
  check("structured: a turn that passed the frame limit reports no block, since its model may be stale and a late delegation missed", cotalOf(lateModel) === undefined, lateModel);
  const underLimit = runTurn([answer("m1", "claude-sonnet-5-5"), ...flood(100)], "success", result(usage(3, 0, 0, 5)));
  check("structured: a turn under the limit still reports", (cotalOf(underLimit) as { usage?: { model?: string } })?.usage?.model === "claude-sonnet-5-5", underLimit);
  const bedrock = runTurn([answer("m1", arn)], "success", result(usage(3, 0, 0, 5)));
  check("structured: a Bedrock ARN model reaches the block as its resource name, no account id", (cotalOf(bedrock) as { usage?: { model?: string } })?.usage?.model === "us.anthropic.claude-sonnet-4-20250514-v1:0" && !JSON.stringify(bedrock).includes("123456789012"), bedrock);
}

// the real structured seat: frames come through StructuredSeat.frame, which drops a subagent's before the run sees them
{
  const threadId = "thread-s";
  const emitted: AguiEvent[] = [];
  const events = { track: (runId: string) => new StructuredRunEvents(threadId, runId, (frames) => emitted.push(...frames)) };
  const agent = { reportSentRun() {}, drainInboxDeliveries() {}, setStatus: async () => {}, releaseInFlight() {}, config: { fixedOptions: undefined, reasoningEvents: false }, on() {}, off() {}, queuedCommands: 0, inboxWake: () => false };
  const sent: string[] = [];
  const transport = { ask: async () => ({}), send: async (m: unknown) => { sent.push((m as { uuid: string }).uuid); } };
  const prompts = { observed() {}, finish() {}, request() {}, cancel() {} };
  const seat = new StructuredSeat(agent as never, transport as never, prompts as never, threadId, events as never, () => {}, () => {}, () => {});
  (seat as unknown as { ready: boolean }).ready = true;
  const turn = async (frames: (uuid: string) => Record<string, unknown>[]): Promise<AguiEvent | undefined> => {
    emitted.length = 0;
    sent.length = 0;
    const started = seat.turn({ text: "go", images: [] });
    await new Promise((r) => setTimeout(r, 5));
    for (const f of frames(sent[0]!)) seat.frame({ session_id: threadId, ...f });
    await started;
    return closing(emitted);
  };
  let n = 0;
  const ack = (uuid: string) => ({ type: "user", uuid, isReplay: true });
  const mainResponse = (id: string) => ({ type: "assistant", message: { id, model: "claude-sonnet-5-5", content: [text("ok")] } });
  const done = (u: unknown) => ({ type: "result", subtype: "success", is_error: false, uuid: `res-${++n}`, usage: u });
  const plain = await turn((uuid) => [ack(uuid), mainResponse("m1"), done(usage(3, 900, 100, 80))]);
  check("seat: a turn through the real seat closes with the result frame's usage", same(cotalOf(plain), { usage: { inputTokens: 1003, cacheReadTokens: 900, cacheWriteTokens: 100, outputTokens: 80, model: "claude-sonnet-5-5" } }), plain);
  const delegated = await turn((uuid) => [ack(uuid), mainResponse("m1"), { type: "assistant", parent_tool_use_id: "toolu_agent", message: { id: "sub", model: "claude-opus-4-1-20250805", content: [text("child")] } }, done(usage(3, 900, 100, 80))]);
  check("seat: a turn whose child frames carry a parent tool use reports no block", cotalOf(delegated) === undefined, delegated);
}

const EXPECTED = 45;
check(`meta: every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
