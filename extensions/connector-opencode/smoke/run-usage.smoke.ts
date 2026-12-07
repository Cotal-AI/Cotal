/**
 * What an OpenCode 2.x run reports when it closes, through the shipped source and mapper. A run
 * reports only on the `RUN_FINISHED` its `idle` message closes with outcome `succeeded`, and every
 * claim is read off the event the mapper produces after it has passed the emitter's own egress policy,
 * which is where a mark that does not hold is removed.
 *
 * Run: pnpm smoke:opencode-run-usage
 */
import { AGUI_EVENT_TYPE as T, applyAguiEgressPolicy, type AguiEvent, type CotalMeta } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createOpenCode2Mapper } from "../src/agui-map2.js";
import { OpenCode2SessionSource, type OpenCode2Message } from "../src/agui-source2.js";
import { openCodeStep } from "../src/run-usage.js";

const { check, finish, passed, failed } = createSuite();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

check("step: cache is added to input and reasoning to output, so cache is a part of input",
  same(openCodeStep({ input: 100, output: 20, reasoning: 5, cache: { read: 900, write: 50 } }, 0.5, "p/m"),
    { input: 1050, cacheRead: 900, cacheWrite: 50, output: 25, reasoning: 5, costUsd: 0.5, model: "p/m" }));
check("step: a step created with zero counts is not a report", openCodeStep({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, 0, "p/m") === undefined);
check("step: a zero cost is left out, a count is kept",
  same(openCodeStep({ input: 5, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, 0, undefined), { input: 5, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 }));

const tok = (input: number, output: number, read: number, write: number, reasoning = 0) => ({ input, output, reasoning, cache: { read, write } });
const step2 = (id: string, created: number, model: string, over: Partial<OpenCode2Message>): OpenCode2Message => ({
  id, type: "assistant", time: { created }, model: { id: model, providerID: "anthropic" }, content: [{ type: "text", text: `t-${id}` }], ...over,
});
const idle = (id: string, created: number, outcome: "succeeded" | "failed" | "interrupted"): OpenCode2Message => ({ id, type: "idle", time: { created }, outcome, ...(outcome === "failed" ? { error: { type: "ApiError", message: "boom" } } : {}) });
const prompt = (id: string, created: number): OpenCode2Message => ({ id, type: "user", time: { created } });
const done = (id: string, created: number, model: string, tokens: object, over: Partial<OpenCode2Message> = {}): OpenCode2Message =>
  step2(id, created, model, { time: { created, streamed: created + 1, completed: created + 2 }, tokens, cost: 0, finish: "stop", ...over });

/** What leaves for each closing event of a session read in order, after the emitter's egress policy. */
async function published(snapshots: OpenCode2Message[][]) {
  let n = 0;
  const mapper = createOpenCode2Mapper({ threadId: "s", mintRunId: () => `run-${++n}` });
  let current = snapshots[0]!;
  const source = new OpenCode2SessionSource({ page: async () => ({ data: [...current], cursor: { next: null } }), onMessages: (m) => mapper.refresh(m) });
  const closes: AguiEvent[] = [];
  let cursor = "";
  for (const snapshot of snapshots) {
    current = snapshot;
    const read = await source.read(cursor);
    cursor = read.cursor;
    for (const { value } of read.records) {
      const unit = mapper.map(value);
      if (unit !== null && "events" in unit) closes.push(...applyAguiEgressPolicy(unit.events).filter((e) => e.type === T.RUN_FINISHED || e.type === T.RUN_ERROR));
    }
  }
  return closes;
}
const cotalOf = (e: AguiEvent | undefined): unknown => (e as { cotal?: CotalMeta } | undefined)?.cotal;

{
  const session = [
    prompt("msg_01", 10),
    done("msg_02", 11, "claude-haiku-5-5", tok(50, 5, 400, 25, 2), { cost: 0.004, finish: "tool-calls" }),
    done("msg_03", 14, "claude-opus-4-1-20250805", tok(10, 20, 500, 0, 8), { cost: 0.006 }),
    idle("msg_04", 20, "succeeded"),
    prompt("msg_05", 30),
    done("msg_06", 31, "claude-sonnet-5-5", tok(3, 2, 0, 0)),
    idle("msg_07", 40, "succeeded"),
  ];
  const [first, second] = await published([session]);
  check("2.x: a run the app ended closes with the sum over its steps, cache inside the input, and the last step's model",
    same(cotalOf(first), { usage: { inputTokens: 985, cacheReadTokens: 900, cacheWriteTokens: 25, outputTokens: 35, reasoningTokens: 10, costUsd: 0.01, model: "claude-opus-4-1-20250805" } }), cotalOf(first));
  check("2.x: the next run carries its own numbers, not a running total, and no cost when OpenCode had no price",
    same(cotalOf(second), { usage: { inputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, model: "claude-sonnet-5-5" } }), cotalOf(second));
}

{
  // a child session (made through execute, batch or subtask, which `session.created` announces with a parentID) spends in a session of its own
  let n = 0;
  const mapper = createOpenCode2Mapper({ threadId: "s", mintRunId: () => `run-${++n}` });
  const take = (m: OpenCode2Message): AguiEvent[] => { const u = mapper.map({ message: m, index: -2 }); return u !== null && "events" in u ? applyAguiEgressPolicy(u.events) : []; };
  take(prompt("msg_01", 10));
  take(done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)));
  mapper.childSession();
  const closes = take(idle("msg_03", 20, "succeeded")).filter((e) => e.type === T.RUN_FINISHED);
  check("2.x: a run in which a child session was created reports no block, whichever tool made it", closes.length === 1 && cotalOf(closes[0]) === undefined, closes[0]);
  take(prompt("msg_04", 30));
  take(done("msg_05", 31, "claude-sonnet-5-5", tok(3, 1, 0, 0)));
  const next = take(idle("msg_06", 40, "succeeded")).filter((e) => e.type === T.RUN_FINISHED);
  check("2.x: a child session of an earlier run does not silence the next run", (cotalOf(next[0]) as { usage?: { inputTokens?: number } } | undefined)?.usage?.inputTokens === 3, cotalOf(next[0]));
}

{
  // a compaction is a model call OpenCode records no counts for (measured: its message holds status, reason, summary, recent, time)
  const compaction: OpenCode2Message = { id: "msg_03", type: "compaction", time: { created: 12 } };
  const compacted = await published([[prompt("msg_01", 10), done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)), compaction, done("msg_04", 13, "claude-sonnet-5-5", tok(3, 1, 0, 0)), idle("msg_05", 20, "succeeded")]]);
  check("2.x: a run that contained a compaction reports no block, since the app records no counts for that call (not determinable)", compacted[0]?.type === T.RUN_FINISHED && cotalOf(compacted[0]) === undefined, compacted[0]);
  const plain = await published([[prompt("msg_01", 10), done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)), done("msg_04", 13, "claude-sonnet-5-5", tok(3, 1, 0, 0)), idle("msg_05", 20, "succeeded")]]);
  check("2.x: the same run without the compaction reports", (cotalOf(plain[0]) as { usage?: { inputTokens?: number } } | undefined)?.usage?.inputTokens === 8, cotalOf(plain[0]));
}

{
  const failedRun = await published([[prompt("msg_01", 10), done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)), idle("msg_03", 20, "failed")]]);
  check("2.x: a run that closes with an error carries no usage, whatever was spent", failedRun[0]?.type === T.RUN_ERROR && cotalOf(failedRun[0]) === undefined, failedRun[0]);
  const interrupted = await published([[prompt("msg_01", 10), done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)), idle("msg_03", 20, "interrupted")]]);
  check("2.x: an interrupted run carries no usage", interrupted[0]?.type === T.RUN_FINISHED && cotalOf(interrupted[0]) === undefined, interrupted[0]);
}

{
  // the step's counts arrive after its last record: only a later read of the session shows them
  const early = step2("msg_02", 11, "m", { time: { created: 11, streamed: 12 }, tokens: tok(0, 0, 0, 0), cost: 0 });
  const finalStep = done("msg_02", 11, "claude-sonnet-5-5", tok(40, 6, 160, 0, 1), { cost: 0.002 });
  const closes = await published([[prompt("msg_01", 10), early], [prompt("msg_01", 10), finalStep, idle("msg_03", 20, "succeeded")]]);
  check("2.x: counts written after the step's last record are read from the later fetch, not the zeros the step started with",
    same(cotalOf(closes[0]), { usage: { inputTokens: 200, cacheReadTokens: 160, cacheWriteTokens: 0, outputTokens: 7, reasoningTokens: 1, costUsd: 0.002, model: "claude-sonnet-5-5" } }), cotalOf(closes[0]));
}

{
  const running = step2("msg_02", 11, "m", { time: { created: 11, streamed: 12 }, tokens: tok(0, 0, 0, 0), cost: 0 });
  const closes = await published([[prompt("msg_01", 10), running, idle("msg_03", 20, "succeeded")]]);
  check("2.x: a run with a step OpenCode has not marked completed reports no block", cotalOf(closes[0]) === undefined, closes[0]);
  const noCounts = await published([[prompt("msg_01", 10), step2("msg_02", 11, "m", { time: { created: 11, streamed: 12, completed: 13 } }), idle("msg_03", 20, "succeeded")]]);
  check("2.x: a completed step with no counts leaves the run with no block", cotalOf(noCounts[0]) === undefined, noCounts[0]);
  const partial = await published([[prompt("msg_01", 10), done("msg_02", 11, "claude-sonnet-5-5", tok(8, 2, 0, 0)), step2("msg_03", 14, "m", { time: { created: 14, streamed: 15, completed: 16 } }), idle("msg_04", 20, "succeeded")]]);
  check("2.x: a run whose last step has no counts reports nothing, not the sum of the others", cotalOf(partial[0]) === undefined, partial[0]);
}

{
  // a step that streams before the message list shows it begins in the ledger
  const a = done("msg_02", 11, "claude-sonnet-5-5", tok(8, 2, 0, 0));
  const b = done("msg_03", 19, "claude-sonnet-5-5", tok(3, 1, 0, 0));
  const closeAfter = (feed: (m: ReturnType<typeof createOpenCode2Mapper>) => void): AguiEvent | undefined => {
    const m = createOpenCode2Mapper({ threadId: "s", mintRunId: () => "run-1" });
    m.mapMerged({ harness: { message: prompt("msg_01", 10), index: -1 } } as never);
    m.mapMerged({ harness: { message: a, index: 0, element: a.content![0] } } as never);
    feed(m);
    const unit = m.map({ message: idle("msg_zz", 99, "succeeded"), index: -1 });
    return applyAguiEgressPolicy(unit !== null && "events" in unit ? unit.events : []).find((e) => e.type === T.RUN_FINISHED);
  };
  check("2.x: after one completed step that answered, the run reports",
    same(cotalOf(closeAfter(() => {})), { usage: { inputTokens: 8, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, model: "claude-sonnet-5-5" } }), cotalOf(closeAfter(() => {})));
  const streamed = (m: ReturnType<typeof createOpenCode2Mapper>) => void m.mapMerged({ deltas: [{ key: "stream:msg_03:text:0", kind: "text", text: "next step" }], timestamp: 20 } as never);
  check("2.x: a streamed delta of a step the message list does not show yet keeps the run from reporting", cotalOf(closeAfter(streamed)) === undefined, cotalOf(closeAfter(streamed)));
  const refreshed = (m: ReturnType<typeof createOpenCode2Mapper>) => { streamed(m); m.refresh([prompt("msg_01", 10), a, b]); };
  check("2.x: and the run reports once that step's counts arrive",
    same(cotalOf(closeAfter(refreshed)), { usage: { inputTokens: 11, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, reasoningTokens: 0, model: "claude-sonnet-5-5" } }), cotalOf(closeAfter(refreshed)));
}

{
  // a step that ended in a tool call hands the turn on: the run that stops there has not shown that it is complete
  const toolStep = done("msg_02", 11, "claude-sonnet-5-5", tok(8, 2, 0, 0), { finish: "tool-calls" });
  const closes = await published([[prompt("msg_01", 10), toolStep, idle("msg_03", 20, "succeeded")]]);
  check("2.x: a succeeded run whose last completed step ended in a tool call reports no block (the second line of defence, apart from who closed it)", cotalOf(closes[0]) === undefined, closes[0]);
  const answered = await published([[prompt("msg_01", 10), toolStep, done("msg_03", 14, "claude-sonnet-5-5", tok(3, 1, 0, 0)), idle("msg_04", 20, "succeeded")]]);
  check("2.x: and every step once the last one answered", same((cotalOf(answered[0]) as { usage?: { inputTokens?: number } })?.usage?.inputTokens, 11), cotalOf(answered[0]));
}

{
  // delegation: the subagent's steps are in a child session with its own messages
  const delegating = done("msg_02", 11, "claude-sonnet-5-5", tok(8, 2, 0, 0), { content: [{ type: "tool", id: "c1", name: "task", state: { status: "completed", input: {}, content: [] }, time: { created: 11 } } as never] });
  const closes = await published([[prompt("msg_01", 10), delegating, idle("msg_03", 20, "succeeded")]]);
  check("2.x: a run that called the task tool reports no block", cotalOf(closes[0]) === undefined, closes[0]);
  const subagent = done("msg_02", 11, "claude-sonnet-5-5", tok(8, 2, 0, 0), { content: [{ type: "tool", id: "c1", name: "subagent", state: { status: "completed", input: {}, content: [] }, time: { created: 11 } } as never] });
  const closes2 = await published([[prompt("msg_01", 10), subagent, idle("msg_03", 20, "succeeded")]]);
  check("2.x: a run that called the subagent tool reports no block", cotalOf(closes2[0]) === undefined, closes2[0]);
}

{
  const arn = "arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-20250514-v1:0";
  const closes = await published([[prompt("msg_01", 10), { ...done("msg_02", 11, "claude-sonnet-5-5", tok(5, 2, 0, 0)), model: { id: arn, providerID: "amazon-bedrock" } }, idle("msg_03", 20, "succeeded")]]);
  check("2.x: a Bedrock model id carrying an account id reaches the block as its resource name",
    (cotalOf(closes[0]) as { usage?: { model?: string } })?.usage?.model === "us.anthropic.claude-sonnet-4-20250514-v1:0" && !JSON.stringify(closes[0]).includes("123456789012"), cotalOf(closes[0]));
}

const EXPECTED = 23;
check(`meta: every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
