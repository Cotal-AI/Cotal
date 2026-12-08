/**
 * The context compaction marker: `CUSTOM cotal.context.compaction { attemptId, phase, reason? }`.
 *
 * The value is closed, and every place that reads it reads it through one rule. The cells drive the
 * live brackets, the frozen-body check an emitter runs at egress, the constructor, the egress policy
 * and the text renderer, and assert that each legal value passes and that each of these throws or is
 * refused: an unknown phase, an unknown reason, an extra key, a summary-like string field, a missing
 * attempt id, a wrong type and `rawEvent`.
 *
 * Run: pnpm smoke:agui-compaction
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  AguiBrackets, AguiVocabularyError, COTAL_CUSTOM_EVENTS, aguiFrame, applyAguiEgressPolicy, extraPropertyPath,
  frozenBodyEgressVerdict, runFinished, runStarted, toolCallEnd, toolCallStart, type AguiEvent,
} from "../src/agui.js";
import { COMPACTION_EVENT, CompactionAttempts, compactionMarker } from "../src/agui-compaction.js";
import { aguiFramePartRenderer } from "../src/agui-render.js";

const { check, finish } = createSuite();
const SUMMARY = "SYNTHETIC-COMPACTION-SUMMARY-TEXT-NOT-A-SECRET";
const TS = 1_700_000_000_000;

const custom = (value: unknown, extra: Record<string, unknown> = {}): AguiEvent =>
  ({ type: "CUSTOM", name: COMPACTION_EVENT, value, timestamp: TS, ...extra }) as unknown as AguiEvent;

/** The message the live brackets refuse `event` with, inside an open run, or undefined when they accept it. */
function gate(event: AguiEvent): string | undefined {
  const b = new AguiBrackets();
  b.accept(runStarted({ threadId: "t1", runId: "r1", timestamp: TS }) as AguiEvent);
  try {
    b.accept(event);
    return undefined;
  } catch (e) {
    return e instanceof AguiVocabularyError ? e.message : `not a vocabulary error: ${String(e)}`;
  }
}

/** The verdict and path the frozen-replay check gives a frame holding `event`. */
function frozen(event: unknown): { verdict: string; path: string | undefined } {
  const frame = { kind: "ag-ui.frame", protocol: "ag-ui/0.0.57", threadId: "t1", runId: "r1", epoch: "e1", seq: 0, events: [event] };
  return { verdict: frozenBodyEgressVerdict([frame]), path: extraPropertyPath(frame as Record<string, unknown>) };
}

check("the CUSTOM table names the compaction marker beside the tool result marker",
  COTAL_CUSTOM_EVENTS.length === 2 && COTAL_CUSTOM_EVENTS[0] === "cotal.toolResult" && COTAL_CUSTOM_EVENTS[1] === "cotal.context.compaction",
  COTAL_CUSTOM_EVENTS);

const legal: Array<[string, unknown]> = [
  ["started, auto", { attemptId: "msg_01", phase: "started", reason: "auto" }],
  ["completed, manual", { attemptId: "msg_01", phase: "completed", reason: "manual" }],
  ["failed, auto", { attemptId: "msg_01", phase: "failed", reason: "auto" }],
  ["skipped, auto", { attemptId: "msg_01", phase: "skipped", reason: "auto" }],
  ["skipped with no reason", { attemptId: "msg_01", phase: "skipped" }],
  ["started with no reason, as an app that does not say", { attemptId: "cotal-1a2b3c", phase: "started" }],
  ["a 128 character attempt id", { attemptId: "a".repeat(128), phase: "completed" }],
];
for (const [name, value] of legal) {
  check(`brackets accept: ${name}`, gate(custom(value)) === undefined, gate(custom(value)));
  const f = frozen(custom(value));
  check(`frozen replay accepts: ${name}`, f.verdict === "clean" && f.path === undefined, f);
}

const illegal: Array<[string, unknown, RegExp, string]> = [
  ["an unknown phase", { attemptId: "a1", phase: "interrupted" }, /value is not/, "events[0].value"],
  ["a missing phase", { attemptId: "a1" }, /value is not/, "events[0].value"],
  ["an unknown reason", { attemptId: "a1", phase: "completed", reason: "plugin" }, /value is not/, "events[0].value"],
  ["a missing attempt id", { phase: "completed" }, /value is not/, "events[0].value"],
  ["an attempt id that is not a string", { attemptId: 7, phase: "completed" }, /value is not/, "events[0].value"],
  ["an empty attempt id", { attemptId: "", phase: "completed" }, /value is not/, "events[0].value"],
  ["an attempt id over 128 characters", { attemptId: "a".repeat(129), phase: "completed" }, /value is not/, "events[0].value"],
  ["an attempt id that is a sentence", { attemptId: `summary ${SUMMARY}`, phase: "completed" }, /value is not/, "events[0].value"],
  ["a reason that is not a string", { attemptId: "a1", phase: "completed", reason: true }, /value is not/, "events[0].value"],
  ["an extra key holding the summary", { attemptId: "a1", phase: "completed", summary: SUMMARY }, /value\.summary is not a key/, "events[0].value.summary"],
  ["an extra key holding instructions", { attemptId: "a1", phase: "started", instructions: "keep the plan" }, /value\.instructions is not a key/, "events[0].value.instructions"],
  ["an extra key holding native error text", { attemptId: "a1", phase: "failed", error: "boom" }, /value\.error is not a key/, "events[0].value.error"],
  ["an extra key holding token counts", { attemptId: "a1", phase: "completed", tokens: 10 }, /value\.tokens is not a key/, "events[0].value.tokens"],
  ["a value that is a string", SUMMARY, /value is not/, "events[0].value"],
  ["a value that is null", null, /value is not/, "events[0].value"],
  ["a value that is an array", [{ attemptId: "a1", phase: "completed" }], /value is not/, "events[0].value"],
];
for (const [name, value, message, path] of illegal) {
  const refusal = gate(custom(value));
  check(`brackets refuse: ${name}`, refusal !== undefined && message.test(refusal), refusal);
  const f = frozen(custom(value));
  check(`frozen replay refuses: ${name}`, f.verdict === "extra-property" && f.path === path, f);
}

{
  const refusal = gate(custom({ attemptId: "a1", phase: "completed" }, { rawEvent: { summary: SUMMARY } }));
  check("brackets refuse rawEvent", refusal !== undefined && /rawEvent/.test(refusal), refusal);
  const f = frozen(custom({ attemptId: "a1", phase: "completed" }, { rawEvent: { summary: SUMMARY } }));
  check("frozen replay refuses rawEvent", f.verdict === "extra-property" && f.path === "events[0].rawEvent", f);
}

check("the brackets refuse a compaction outside an open run",
  (() => {
    try {
      new AguiBrackets().accept(custom({ attemptId: "a1", phase: "started" }));
      return false;
    } catch (e) {
      return e instanceof AguiVocabularyError && /outside an open run/.test(e.message);
    }
  })());

{
  const b = new AguiBrackets();
  b.accept(runStarted({ threadId: "t1", runId: "r1", timestamp: TS }) as AguiEvent);
  b.accept(toolCallStart({ toolCallId: "tc1", toolCallName: "Read", timestamp: TS }) as AguiEvent);
  let err = "";
  try {
    b.accept(compactionMarker({ attemptId: "a1", phase: "started", timestamp: TS }) as AguiEvent);
    b.accept(compactionMarker({ attemptId: "a1", phase: "completed", timestamp: TS }) as AguiEvent);
    b.accept(toolCallEnd({ toolCallId: "tc1", timestamp: TS }) as AguiEvent);
    b.accept(runFinished({ threadId: "t1", runId: "r1", timestamp: TS }) as AguiEvent);
  } catch (e) {
    err = (e as Error).message;
  }
  check("a compaction between the events of a turn leaves the other brackets alone, and the run closes", err === "" && !b.open, err);
}

{
  const built = compactionMarker({ attemptId: "a1", phase: "completed", reason: "auto", timestamp: TS });
  check("the constructor builds the closed shape", JSON.stringify(built.value) === JSON.stringify({ attemptId: "a1", phase: "completed", reason: "auto" }) && built.name === COMPACTION_EVENT, built);
  const bare = compactionMarker({ attemptId: "a1", phase: "started" });
  check("the constructor leaves reason out when the app does not say", !("reason" in (bare.value as object)) && !("timestamp" in bare), bare);
  const throws = (fn: () => unknown): boolean => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  check("the constructor throws on an unknown phase", throws(() => compactionMarker({ attemptId: "a1", phase: "interrupted" as "failed" })));
  check("the constructor throws on a missing attempt id", throws(() => compactionMarker({ phase: "failed" } as unknown as Parameters<typeof compactionMarker>[0])));
  check("the constructor throws on a summary as the attempt id", throws(() => compactionMarker({ attemptId: SUMMARY.toLowerCase() + " x", phase: "completed" })));
}

// ---- The producer emits exactly the three members of the value and nothing beside them.
{
  const built = compactionMarker({ attemptId: "a1", phase: "completed", reason: "auto", timestamp: TS });
  check("the constructor's event holds type, name, value and timestamp, and nothing else",
    Object.keys(built).sort().join() === "name,timestamp,type,value" && Object.keys(built.value as object).sort().join() === "attemptId,phase,reason", Object.keys(built));
  const unknownKey = ((): boolean => {
    try { compactionMarker({ attemptId: "a1", phase: "completed", summary: SUMMARY } as unknown as Parameters<typeof compactionMarker>[0]); return false; } catch { return true; }
  })();
  const built2 = compactionMarker({ attemptId: "a1", phase: "completed", summary: SUMMARY } as unknown as Parameters<typeof compactionMarker>[0]);
  check("a member beyond the three given to the constructor is not carried into the value", !JSON.stringify(built2).includes(SUMMARY) && !unknownKey, built2);
}

{
  const out = applyAguiEgressPolicy([compactionMarker({ attemptId: "a1", phase: "completed", timestamp: TS })]);
  check("the egress policy keeps the marker", out.length === 1 && (out[0] as { name?: string }).name === COMPACTION_EVENT, out);
}

{
  const part = aguiFrame({
    threadId: "t1", runId: "r1", epoch: "e1", seq: 1,
    events: [
      compactionMarker({ attemptId: "a1", phase: "started", reason: "auto", timestamp: TS }),
      compactionMarker({ attemptId: "a1", phase: "completed", reason: "auto", timestamp: TS }),
      compactionMarker({ attemptId: "a2", phase: "failed", timestamp: TS }),
      compactionMarker({ attemptId: "a4", phase: "skipped", timestamp: TS }),
      custom({ attemptId: "a3", phase: "interrupted" }),
    ],
  });
  const text = aguiFramePartRenderer.render(part as never);
  check("the text renderer prints a plain line for each phase",
    text.includes("context compaction started") && text.includes("context compacted") && text.includes("context compaction failed") && text.includes("context compaction skipped"), text);
  check("the text renderer prints a malformed marker as an unknown custom event",
    text.includes("custom cotal.context.compaction") && !text.includes("interrupted"), text);
  check("a compaction line names no summary", !text.includes(SUMMARY));
}

// ---- CompactionAttempts, driven directly: which attempts a run has open and what ends them.
{
  const rec = (attemptId: string, phase: string, reason?: string) => ({ type: "compaction", attemptId, phase, ...(reason ? { reason } : {}), at: TS });
  const seen = (events: AguiEvent[]) => events.map((e) => { const v = (e as unknown as { value: { phase: string; attemptId: string } }).value; return `${v.phase}:${v.attemptId}`; });

  const a = new CompactionAttempts();
  check("attempts: a start is published and opens the attempt", seen(a.markers([rec("a1", "started", "auto")])).join() === "started:a1");
  check("attempts: its end is published and closes it, so closing the run adds nothing",
    seen(a.markers([rec("a1", "completed", "auto")])).join() === "completed:a1" && a.skipOpen(TS).length === 0);
  check("attempts: a second end for the same attempt is dropped", a.markers([rec("a1", "completed", "auto")]).length === 0 && a.markers([rec("a1", "failed")]).length === 0);

  const b = new CompactionAttempts();
  b.markers([rec("b1", "started", "auto"), rec("b2", "started"), rec("b3", "started", "manual")]);
  b.markers([rec("b2", "completed")]);
  const pending = seen(b.pendingEnds(TS + 5));
  check("attempts: closing with open attempts ends each once as skipped, oldest first, with its reason, at the terminal's time",
    pending.join() === "skipped:b1,skipped:b3" && (b.pendingEnds(TS + 5) as unknown as Array<{ timestamp: number }>).every((e) => e.timestamp === TS + 5), pending);
  check("attempts: asking for the pending ends consumes nothing, so a retried close asks again and gets the same",
    seen(b.pendingEnds(TS)).join() === pending.join());
  const closed = seen(b.skipOpen(TS));
  check("attempts: the close that goes through ends them, and then nothing is open", closed.join() === pending.join() && b.skipOpen(TS).length === 0 && b.markers([rec("b1", "completed")]).length === 0);

  const lost = new Set<string>();
  const c = new CompactionAttempts((id) => lost.has(id));
  c.markers([rec("c1", "started"), rec("c2", "started")]);
  lost.add("c1");
  check("attempts: an attempt whose feed was lost gets no end from the close, and the others still do", seen(c.skipOpen(TS)).join() === "skipped:c2");

  const d = new CompactionAttempts();
  check("attempts: an end the connector saw no start for is published once, and not again",
    seen(d.markers([rec("d1", "completed")])).join() === "completed:d1" && d.markers([rec("d1", "completed")]).length === 0);

  const e = new CompactionAttempts();
  for (let i = 0; i < 40; i++) e.markers([rec(`e${i}`, "started"), rec(`e${i}`, "completed")]);
  check("attempts: a duplicate end for the first of 40 attempts in one session is dropped, as for the last",
    e.markers([rec("e0", "completed")]).length === 0 && e.markers([rec("e39", "completed")]).length === 0 && e.markers([rec("e0", "skipped")]).length === 0);
}

// ---- The reader rule in the two renderers this change adds: first completed or failed wins, a skipped gives way, never two ends.
{
  const m = (attemptId: string, phase: string) => ({ type: "CUSTOM", name: COMPACTION_EVENT, value: { attemptId, phase } }) as unknown as AguiEvent;
  const render = (...events: AguiEvent[]) => aguiFramePartRenderer.render(aguiFrame({ threadId: "t1", runId: "r1", epoch: "e1", seq: 1, events }) as never).split("\n");
  check("renderer rule: completed after skipped for one attempt replaces the skipped line, in place",
    render(m("a", "started"), m("a", "skipped"), m("a", "completed")).join("|") === "• context compaction started|• context compacted", render(m("a", "started"), m("a", "skipped"), m("a", "completed")));
  check("renderer rule: failed after skipped replaces it too",
    render(m("a", "skipped"), m("a", "failed")).join("|") === "• context compaction failed");
  check("renderer rule: a second completed or failed, or a skipped after either, adds no line",
    render(m("a", "completed"), m("a", "failed"), m("a", "skipped"), m("a", "completed")).join("|") === "• context compacted");
  check("renderer rule: two skipped for one attempt show one, and two attempts show their own lines",
    render(m("a", "skipped"), m("a", "skipped"), m("b", "completed")).join("|") === "• context compaction skipped|• context compacted");
  const withRaw = { type: "CUSTOM", name: COMPACTION_EVENT, value: { attemptId: "a", phase: "completed" }, rawEvent: { summary: SUMMARY } } as unknown as AguiEvent;
  check("renderer shape: a marker that carries rawEvent is drawn as an unknown custom event, as SPEC says, and nothing of it is shown",
    render(withRaw).join("|") === `• custom ${COMPACTION_EVENT}` && !render(withRaw).join("").includes(SUMMARY), render(withRaw));
  check("renderer shape: a well-formed marker beside it is still drawn as a phase line",
    render(withRaw, m("b", "completed")).join("|") === `• custom ${COMPACTION_EVENT}|• context compacted`);
  check("renderer rule: a start with no end shows only the start",
    render(m("a", "started")).join("|") === "• context compaction started");
}

finish();
