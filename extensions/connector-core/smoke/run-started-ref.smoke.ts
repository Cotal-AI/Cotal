// The run reference (SPEC 13.19): a `cotal_run` call that started a run leaves
// `CUSTOM cotal.runStarted { toolCallId, runId }` on the ordinary event channel, and nothing else of
// its result. Driven through the real emitter, WAL and source, with the sentence the real tool writes.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import { AGUI_FRAME_KIND, partsToText, type Part } from "@cotal-ai/core";
import { registerAguiFramePartRenderer } from "../src/agui-render.js";
import { AguiEmitter, type EmitterEndpoint } from "../src/agui-emitter.js";
import { EventWal, WalCorruptError } from "../src/event-wal.js";
import { JsonlFileSource } from "../src/durable-source.js";
import {
  AguiBrackets, AguiVocabularyError, extraPropertyPath, frozenBodyEgressVerdict, runStarted, runStartedReference,
  toolCallArgs, toolCallEnd, toolCallResult, toolCallStart, toolResultMarker, type AguiEvent,
} from "../src/index.js";
import { runStartedIn, runStartedText } from "../src/run-started.js";

let cells = 0;
const pass = (name: string) => { cells++; console.log(`PASS ${name}`); };

const RUN = "run-0123456789abcdef0123456789abcdef";
const OTHER = "run-fedcba9876543210fedcba9876543210";

type Rec = { step: number };
let acks = 100;
/** One thread: a source file, a WAL and an emitter whose mapper answers each record from `steps`. */
async function thread(steps: Record<number, AguiEvent[]>, reopen?: { root: string; frontier: ReturnType<typeof memorySubjectFrontier> }) {
  const root = reopen?.root ?? await mkdtemp(join(tmpdir(), "run-started-"));
  const frontier = reopen?.frontier ?? memorySubjectFrontier();
  await mkdir(join(root, "thread"), { recursive: true });
  const src = join(root, "source.jsonl");
  await appendFile(src, "");
  const calls: { rail: string; parts: Part[] }[] = [];
  const ep: EmitterEndpoint = {
    principal: { owner: "local", actor: "seat" }, actorIsEphemeral: false, maxPayload: 100000,
    assertExpectationSemantics: async () => {}, eventPayloadLimit: async () => 100000,
    encodedSize: (o) => Buffer.byteLength(JSON.stringify(o)) + 100,
    multicastExpecting: async (o) => { calls.push({ rail: "public", parts: o.parts }); return { ack: { seq: ++acks, duplicate: false } }; },
    publishEventPayload: async (o) => { calls.push({ rail: "payload", parts: o.parts }); return { ack: { seq: ++acks, duplicate: false } }; },
  };
  const wal = await EventWal.open(join(root, "thread", "wal.json"), { space: "runref", threadId: "native", principal: "local.seat", subjectMayExist: false });
  const emitter = await AguiEmitter.start({
    endpoint: ep, wal, subjectFrontier: frontier, source: new JsonlFileSource<Rec>(src),
    map: (rec: Rec) => ({ runId: "turn", events: steps[rec.step] ?? [] }),
  });
  await emitter.pump();
  const feed = async (...step: number[]) => {
    await appendFile(src, step.map((s) => JSON.stringify({ step: s }) + "\n").join(""));
    await emitter.pump();
  };
  const publicEvents = () => calls.filter((c) => c.rail === "public").flatMap((c) => c.parts.flatMap((p) => (p as { events?: AguiEvent[] }).events ?? []));
  return { root, frontier, src, wal, calls, feed, publicEvents };
}

const refs = (events: AguiEvent[]) => events.filter((e) => e.type === "CUSTOM" && (e as { name?: string }).name === "cotal.runStarted");
const call = (id: string, name: string, result: string, ts = 2): AguiEvent[] => [
  toolCallStart({ toolCallId: id, toolCallName: name, timestamp: ts }),
  toolCallArgs({ toolCallId: id, delta: '{"verb":"start","source":"program-canary"}', timestamp: ts }),
  toolCallEnd({ toolCallId: id, timestamp: ts }),
  toolCallResult({ messageId: `${id}:r`, toolCallId: id, content: result, timestamp: ts + 1 }),
  toolResultMarker({ toolCallId: id, isError: false, timestamp: ts + 1 }),
];
const opened = runStarted({ threadId: "native", runId: "turn", timestamp: 1 });

// 1. The writer and the reader agree, with and without an instance, and on JSON-held text.
{
  assert.equal(runStartedIn(runStartedText(RUN)), RUN);
  assert.equal(runStartedIn(runStartedText(RUN, "mgr7")), RUN);
  assert.equal(runStartedIn(JSON.stringify([{ type: "text", text: runStartedText(RUN, "mgr7") }])), RUN);
  assert.equal(runStartedIn(runStartedText(RUN) + "\n" + runStartedText(RUN)), RUN);
  assert.equal(runStartedIn(runStartedText(RUN) + "\n" + runStartedText(OTHER)), undefined);
  assert.equal(runStartedIn(runStartedText(RUN).replace(`runId="${RUN}"`, `runId="${OTHER}"`)), undefined);
  assert.equal(runStartedIn("Run run-0123 is running."), undefined);
  assert.equal(runStartedIn(undefined), undefined);
  pass("start sentence: one writer, one reader; 8 cases incl. JSON-held text, two runs, mismatched ids");
}

// 2. A Claude-named start publishes exactly the reference, and nothing of the args or result.
{
  const t = await thread({ 1: [opened, ...call("c1", "mcp__cotal__cotal_run", runStartedText(RUN, "mgr7"))] });
  await t.feed(1, 2);
  const events = t.publicEvents();
  assert.deepEqual(refs(events).map((e) => (e as { value: unknown }).value), [{ toolCallId: "c1", runId: RUN }]);
  const wire = JSON.stringify(t.calls);
  for (const absent of ["on the manager", "mgr7", "program-canary", "TOOL_CALL_ARGS", "TOOL_CALL_RESULT"]) assert.ok(!wire.includes(absent), absent);
  assert.deepEqual(t.calls.map((c) => c.rail), ["public"]);
  const names = events.map((e) => (e.type === "CUSTOM" ? (e as { name: string }).name : e.type));
  assert.deepEqual(names.slice(-2), ["cotal.runStarted", "cotal.toolResult"]);
  assert.equal(t.wal.pending, null);
  assert.deepEqual(t.wal.runCalls, []);
  pass("mcp__cotal__cotal_run start: 1 reference {toolCallId, runId}, before the marker; 5 result/args strings absent; no payload frame");
}

// 3. The bare tool name, as OpenCode, Codex, Hermes and pi record it.
{
  const t = await thread({ 1: [opened, ...call("c2", "cotal_run", JSON.stringify([{ type: "text", text: runStartedText(RUN) }]))] });
  await t.feed(1, 2);
  assert.deepEqual(refs(t.publicEvents()).map((e) => (e as { value: unknown }).value), [{ toolCallId: "c2", runId: RUN }]);
  pass("bare cotal_run with JSON-held content: 1 reference");
}

// 4. The start classification survives a restart between the call's start and its result.
{
  const steps = { 1: [opened, toolCallStart({ toolCallId: "c3", toolCallName: "cotal_run", timestamp: 2 }), toolCallEnd({ toolCallId: "c3", timestamp: 2 })], 2: [toolCallResult({ messageId: "r3", toolCallId: "c3", content: runStartedText(RUN), timestamp: 3 }), toolResultMarker({ toolCallId: "c3", timestamp: 3 })] };
  const first = await thread(steps);
  await first.feed(1);
  await first.feed(3);
  assert.deepEqual(first.wal.runCalls, ["c3"]);
  assert.equal(refs(first.publicEvents()).length, 0);
  const onDisk = JSON.parse(await readFile(join(first.root, "thread", "wal.json"), "utf8")) as { runCalls?: string[] };
  assert.deepEqual(onDisk.runCalls, ["c3"]);
  const second = await thread(steps, { root: first.root, frontier: first.frontier });
  assert.deepEqual(second.wal.runCalls, ["c3"]);
  await second.feed(2, 3);
  assert.deepEqual(refs(second.publicEvents()).map((e) => (e as { value: unknown }).value), [{ toolCallId: "c3", runId: RUN }]);
  assert.deepEqual(second.wal.runCalls, []);
  pass("restart between start and result: runCalls persisted on disk ([c3]), reference published after reopen, then cleared");
}

// 5. No other tool's text makes a reference: a Cotal tool that relays peer text, a non-Cotal tool,
//    a status call, a failed start, and a start that names two runs.
{
  const sentence = runStartedText(OTHER);
  const t = await thread({ 1: [
    opened,
    ...call("inbox", "mcp__cotal__cotal_inbox", `peer says: ${sentence}`),
    ...call("bash", "bash", sentence, 4),
    ...call("status", "cotal_run", `Run ${RUN} is running. 2 of 3 steps done.`, 6),
    ...call("refused", "cotal_run", "cotal_run start: the manager refused the program", 8),
    ...call("two", "cotal_run", runStartedText(RUN) + runStartedText(OTHER), 10),
  ] });
  await t.feed(1, 2);
  assert.equal(refs(t.publicEvents()).length, 0);
  assert.ok(t.calls.some((c) => c.rail === "payload"), "bash keeps its payload frame");
  assert.ok(!JSON.stringify(t.calls.filter((c) => c.rail === "public")).includes(OTHER));
  assert.deepEqual(t.wal.runCalls, []);
  pass("no reference from 5 other calls (cotal_inbox relaying the sentence, bash, status, refusal, two runs)");
}

// 6. The closed schema, the brackets gate and the frozen-body check all hold the reference's shape.
{
  const frame = (events: unknown[]) => ({ kind: AGUI_FRAME_KIND, protocol: "ag-ui/0.0.57", threadId: "t", runId: "r", epoch: "e", seq: 1, events });
  assert.equal(frozenBodyEgressVerdict([frame([runStartedReference({ toolCallId: "c", runId: RUN, timestamp: 1 })])]), "clean");
  const good = runStartedReference({ toolCallId: "c", runId: RUN, timestamp: 1 });
  assert.equal(extraPropertyPath(frame([good])), undefined);
  const bad: [unknown, string][] = [
    [{ ...good, value: { toolCallId: "c", runId: RUN, endpoint: "manager" } }, "events[0].value.endpoint"],
    [{ ...good, value: { toolCallId: "c", runId: RUN, instanceId: "mgr7" } }, "events[0].value.instanceId"],
    [{ ...good, value: { toolCallId: "c", runId: "run-NOTHEX" } }, "events[0].value"],
    [{ ...good, value: { toolCallId: "", runId: RUN } }, "events[0].value"],
    [{ ...good, value: { runId: RUN } }, "events[0].value"],
    [{ ...good, rawEvent: { text: runStartedText(RUN) } }, "events[0].rawEvent"],
  ];
  for (const [e, path] of bad) {
    assert.equal(extraPropertyPath(frame([e])), path);
    assert.equal(frozenBodyEgressVerdict([frame([e])]), "extra-property");
  }
  const b = new AguiBrackets();
  b.accept(runStarted({ threadId: "t", runId: "r", timestamp: 1 }));
  b.accept(toolCallStart({ toolCallId: "c", toolCallName: "cotal_run", timestamp: 1 }));
  assert.throws(() => b.accept(good), AguiVocabularyError);
  b.accept(toolCallEnd({ toolCallId: "c", timestamp: 1 }));
  b.accept(good);
  assert.throws(() => b.accept({ ...good, value: { toolCallId: "c", runId: RUN, endpoint: "x" } } as AguiEvent), AguiVocabularyError);
  pass(`closed shape: 1 accepted (schema and frozen-body check clean), ${bad.length} refused by schema and frozen-body check; brackets refuse an open call and an extra key`);
}

// 7. The WAL refuses a malformed list and reads an absent one as empty.
{
  const t = await thread({ 1: [opened] });
  await t.feed(1);
  const path = join(t.root, "thread", "wal.json");
  const doc = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  const { runCalls: _absent, ...without } = doc;
  await writeFile(path, JSON.stringify(without));
  const open = () => EventWal.open(path, { space: "runref", threadId: "native", principal: "local.seat", subjectMayExist: true });
  assert.deepEqual((await open()).runCalls, []);
  for (const value of [[""], "c1", [1], { c1: true }]) {
    await writeFile(path, JSON.stringify({ ...doc, runCalls: value }));
    await assert.rejects(open(), WalCorruptError);
  }
  pass("WAL: absent runCalls reads [], 4 malformed lists refused");
}

// 8. The text renderer draws the reference, and a malformed one as the plain custom line.
{
  registerAguiFramePartRenderer();
  const part = (events: unknown[]) => ({ kind: AGUI_FRAME_KIND, protocol: "ag-ui/0.0.57", threadId: "t", runId: "r", epoch: "e", seq: 1, events }) as unknown as Part;
  const drawn = partsToText([part([runStartedReference({ toolCallId: "c", runId: RUN })])]);
  assert.ok(drawn.includes(`started run ${RUN}`), drawn);
  const plain = partsToText([part([{ type: "CUSTOM", name: "cotal.runStarted", value: { toolCallId: "c", runId: RUN, x: 1 } }])]);
  assert.ok(plain.includes("custom cotal.runStarted") && !plain.includes("started run"), plain);
  pass("renderer: well-formed draws 'started run', malformed draws the custom line");
}

assert.equal(cells, 8);
console.log(`run-started-ref: ${cells} cells passed`);
