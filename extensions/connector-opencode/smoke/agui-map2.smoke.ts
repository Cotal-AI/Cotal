/**
 * The OpenCode 2.x mapping, driven over real sessions (`fixtures/opencode2-sessions.json`) and
 * graded on what would leave: every mapped unit goes through the emitter's own egress policy and the
 * bracket machine, the two steps a unit passes before it is written. The expected streams are the
 * 1.x plane's contract restated per captured session: run boundaries, assistant text, each tool
 * call's start, end and result marker, and nothing a person or a tool wrote.
 *
 * Run: pnpm smoke:agui-opencode2-map
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { AguiBrackets, AGUI_EVENT_TYPE as T, TOOL_RESULT_EVENT, applyAguiEgressPolicy, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { OpenCode2SessionSource, type OpenCode2Element, type OpenCode2Message } from "../src/agui-source2.js";
import { createOpenCode2Mapper, type OpenCode2MapperOptions } from "../src/agui-map2.js";

const { check, finish, passed, failed } = createSuite();

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, "fixtures", "opencode2-sessions.json"), "utf8")) as {
  sessions: { name: string; snapshots: OpenCode2Message[][] }[];
};
const finished = (name: string): OpenCode2Message[] => fixture.sessions.find((s) => s.name === name)!.snapshots.at(-1)!;

const THREAD = "ses_fixture";

/** What a session publishes: each mapped unit through egress and the brackets, in order. */
async function publish(messages: OpenCode2Message[], opts: Partial<OpenCode2MapperOptions> = {}) {
  let n = 0;
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => `run-${++n}`, ...opts });
  const read = await new OpenCode2SessionSource({ page: async () => ({ data: messages, cursor: { next: null } }) }).read("");
  const brackets = new AguiBrackets();
  const mapped: AguiEvent[] = [];
  const published: AguiEvent[] = [];
  let violation: string | undefined;
  for (const { value } of read.records) {
    const unit = map(value);
    if (unit === null || !("runId" in unit)) continue;
    mapped.push(...unit.events);
    for (const e of applyAguiEgressPolicy(unit.events)) {
      try {
        brackets.accept(e);
      } catch (err) {
        violation ??= (err as Error).message;
      }
      published.push(e);
    }
  }
  return { mapped, published, violation, open: brackets.open };
}

const TEXT = [T.TEXT_MESSAGE_START, T.TEXT_MESSAGE_CONTENT, T.TEXT_MESSAGE_END];
const TOOL = [T.TOOL_CALL_START, T.TOOL_CALL_END, T.CUSTOM];
const expected: Record<string, string[]> = {
  "shell then text, two turns": [T.RUN_STARTED, ...TOOL, ...TEXT, T.RUN_FINISHED, T.RUN_STARTED, ...TEXT, T.RUN_FINISHED],
  "reasoning, text and a slow shell, then a long step": [T.RUN_STARTED, ...TEXT, ...TOOL, ...TEXT, T.RUN_FINISHED],
  "interrupted while streaming": [T.RUN_STARTED, ...TEXT, T.RUN_FINISHED],
  "tool error": [T.RUN_STARTED, ...TOOL, ...TEXT, T.RUN_FINISHED],
  "failed before any step": [T.RUN_STARTED, T.RUN_ERROR],
  "prompt steered into a running turn": [T.RUN_STARTED, ...TEXT, T.RUN_FINISHED, T.RUN_STARTED, ...TEXT, T.RUN_FINISHED],
};

const all: { name: string; mapped: AguiEvent[]; published: AguiEvent[] }[] = [];
for (const session of fixture.sessions) {
  const out = await publish(session.snapshots.at(-1)!);
  all.push({ name: session.name, ...out });
  check(`stream:${session.name}: run boundaries, text, tool start and end and the result marker, balanced and closed`,
    JSON.stringify(out.published.map((e) => e.type)) === JSON.stringify(expected[session.name])
      && out.violation === undefined && !out.open,
    { types: out.published.map((e) => e.type), violation: out.violation, open: out.open });
}

const mappedTypes = all.flatMap((s) => s.mapped.map((e): string => e.type));
const publishedTypes = all.flatMap((s) => s.published.map((e): string => e.type));
check("withheld:tool arguments and results are mapped and never published",
  mappedTypes.includes(T.TOOL_CALL_ARGS) && mappedTypes.includes(T.TOOL_CALL_RESULT)
    && !publishedTypes.includes(T.TOOL_CALL_ARGS) && !publishedTypes.includes(T.TOOL_CALL_RESULT),
  { mapped: [...new Set(mappedTypes)], published: [...new Set(publishedTypes)] });

const wire = JSON.stringify(all.map((s) => s.published));
const leaked = ["[user", "[reasoning", "[input", "[result", "[error"].filter((p) => wire.includes(p));
check("withheld:no prompt, reasoning, tool input, tool result or error text is published", leaked.length === 0, leaked);

for (const s of all) {
  const deltas = s.published.filter((e) => e.type === T.TEXT_MESSAGE_CONTENT).map((e) => (e as { delta: string }).delta);
  const texts = [...finished(s.name)].sort((a, b) => (a.id < b.id ? -1 : 1))
    .flatMap((m) => (m.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => (c as { text: string }).text));
  if (texts.length > 0) check(`text:${s.name}: each assistant text is published whole, in order`, JSON.stringify(deltas) === JSON.stringify(texts), { deltas, texts });
}

{
  const runs = all.flatMap((s) => s.published).filter((e) => e.type === T.RUN_STARTED || e.type === T.RUN_FINISHED);
  const ids = all.map((s) => s.published.filter((e) => e.type === T.TEXT_MESSAGE_START).map((e) => (e as { messageId: string }).messageId));
  check("ids:every run names the session as its thread, and each text in a thread its own message id",
    runs.every((e) => (e as { threadId: string }).threadId === THREAD) && ids.every((t) => new Set(t).size === t.length) && ids.flat().length > 0, { ids });
}

{
  const results = (name: string) => all.find((s) => s.name === name)!.mapped.filter((e) => e.type === T.TOOL_CALL_RESULT) as { cotal?: { isError?: boolean } }[];
  check("tool:a tool that failed is marked as an error before egress, a completed one is not",
    results("tool error").every((e) => e.cotal?.isError === true) && results("shell then text, two turns").every((e) => e.cotal?.isError === undefined));
  const markers = (name: string) => all.find((s) => s.name === name)!.published
    .filter((e) => e.type === T.CUSTOM && (e as { name?: string }).name === TOOL_RESULT_EVENT)
    .map((e) => (e as { value: { isError: boolean } }).value.isError);
  check("tool:the published result marker says a failed tool failed and a completed one did not",
    JSON.stringify(markers("tool error")) === "[true]" && JSON.stringify(markers("shell then text, two turns")) === "[false]",
    { error: markers("tool error"), completed: markers("shell then text, two turns") });
}

{
  const s = all.find((x) => x.name === "interrupted while streaming")!;
  check("outcome:a stop someone pressed ends the run as an ordinary finish, not an error",
    s.published.at(-1)?.type === T.RUN_FINISHED && !s.published.some((e) => e.type === T.RUN_ERROR));
}

{
  const turn: OpenCode2Message[] = [
    { id: "msg_1", type: "user", time: { created: 10 } },
    { id: "msg_2", type: "assistant", time: { created: 11, streamed: 12, completed: 13 }, content: [{ type: "text", text: "partial" }] },
    { id: "msg_3", type: "idle", time: { created: 14 }, outcome: "failed", error: { type: "provider.auth", message: "upstream said: secret-detail" } },
  ];
  const out = await publish(turn);
  const terminal = out.published.at(-1) as { type: string; message?: string; code?: string; timestamp?: number };
  check("outcome:a failed turn ends its run with RUN_ERROR carrying only the fixed message",
    terminal.type === T.RUN_ERROR && terminal.message === "run failed" && terminal.code === undefined && terminal.timestamp === 14
      && !JSON.stringify(out.published).includes("secret-detail") && !out.open,
    out.published);
}

{
  const off = all.find((s) => s.name === "reasoning, text and a slow shell, then a long step")!;
  const on = await publish(finished("reasoning, text and a slow shell, then a long step"), { reasoning: true });
  const reasoning = (es: AguiEvent[]) => es.filter((e) => e.type === T.REASONING_MESSAGE_CONTENT).length;
  check("reasoning:published only when turned on", reasoning(off.published) === 0 && reasoning(on.published) === 2 && on.violation === undefined,
    { off: reasoning(off.published), on: reasoning(on.published) });
}

{
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => "run-new", resumeRunId: "run-open" });
  const step: OpenCode2Message = { id: "msg_2", type: "assistant", time: { created: 21, streamed: 22, completed: 23 }, content: [{ type: "text", text: "after a restart" }] };
  const a = map({ message: step, index: 0, element: step.content![0] });
  const b = map({ message: { id: "msg_3", type: "idle", time: { created: 24 }, outcome: "succeeded" }, index: -1 });
  check("resume:a mapper built over an open run continues it and closes it at the turn end",
    a !== null && "runId" in a && a.runId === "run-open" && !a.events.some((e) => e.type === T.RUN_STARTED)
      && b !== null && "runId" in b && b.runId === "run-open" && b.events[0]?.type === T.RUN_FINISHED,
    { a, b });
}

{
  const { map, forgetOpenRun } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => "run-1" });
  const step: OpenCode2Message = { id: "msg_2", type: "assistant", time: { created: 21, streamed: 22, completed: 23 }, content: [{ type: "text", text: "stopped" }] };
  const idle: OpenCode2Message = { id: "msg_3", type: "idle", time: { created: 24 }, outcome: "interrupted" };
  map({ message: step, index: 0, element: step.content![0] });
  forgetOpenRun("run-other");
  const kept = map({ message: step, index: 0, element: step.content![0] });
  forgetOpenRun("run-1");
  const late = map({ message: idle, index: -1 });
  check("forget:a run closed out of band is forgotten by its id alone, and a later idle closes nothing",
    kept !== null && "runId" in kept && kept.runId === "run-1" && !kept.events.some((e) => e.type === T.RUN_STARTED) && late === null,
    { kept, late });
}

{
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => "run-empty" });
  const prompt = { id: "msg_1", type: "user", time: { created: 31 }, text: "[user 1]" } as OpenCode2Message;
  const refused: OpenCode2Message = { id: "msg_2", type: "assistant", time: { created: 32, completed: 33 }, content: [] };
  const idle: OpenCode2Message = { id: "msg_3", type: "idle", time: { created: 34 }, outcome: "succeeded" };
  const started = map({ message: prompt, index: -1 });
  const none = map({ message: refused, index: -1 });
  const closed = map({ message: idle, index: -1 });
  const again = map({ message: { ...idle, id: "msg_4", time: { created: 35 } }, index: -1 });
  const types = (u: typeof started) => u && "events" in u ? u.events.map((e) => [e.type, e.timestamp]) : [];
  check("empty-turn:the prompt starts a run without assistant elements, and only the first idle closes it",
    JSON.stringify(types(started)) === JSON.stringify([[T.RUN_STARTED, 31]]) && none === null &&
      JSON.stringify(types(closed)) === JSON.stringify([[T.RUN_FINISHED, 34]]) && again === null, { started, none, closed, again });
}

{
  let n = 0;
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => `steered-${++n}` });
  const first: OpenCode2Message = { id: "msg_2", type: "assistant", time: { created: 42 }, content: [{ type: "text", text: "first reply" }] };
  const refused: OpenCode2Message = { id: "msg_4", type: "assistant", time: { created: 44, completed: 45 }, content: [] };
  const units = [
    map({ message: { id: "msg_1", type: "user", time: { created: 41 } }, index: -1 }),
    map({ message: first, index: 0, element: first.content![0] }),
    map({ message: { id: "msg_3", type: "user", time: { created: 43 } }, index: -1 }),
    map({ message: refused, index: -2 }),
    map({ message: refused, index: -1 }),
    map({ message: { id: "msg_5", type: "idle", time: { created: 46 }, outcome: "failed" }, index: -1 }),
  ];
  const shape = units.map((u) => u && "events" in u ? [u.runId, u.events.map((e) => [e.type, e.timestamp])] : u);
  check("steered-refusal:with no output, the failed idle opens and closes a distinct run stamped at the steered prompt",
    JSON.stringify(shape) === JSON.stringify([
      ["steered-1", [[T.RUN_STARTED, 41]]],
      ["steered-1", TEXT.map((type) => [type, 42])],
      ["steered-1", [[T.RUN_FINISHED, 43]]],
      null,
      null,
      ["steered-2", [[T.RUN_STARTED, 43], [T.RUN_ERROR, 46]]],
    ]), shape);
}

{
  const messages = [...finished("shell then text, two turns")].sort((a, b) => (a.id < b.id ? -1 : 1));
  const out = await publish(messages);
  const stamp = (type: string) => (out.published.find((e) => e.type === type) as { timestamp: number }).timestamp;
  const toolStep = messages.find((m) => m.content?.some((c) => c.type === "tool"))!;
  const textStep = messages.find((m) => m.content?.some((c) => c.type === "text"))!;
  const end = messages.find((m) => m.type === "idle")!;
  const toolCreated = (toolStep.content!.find((c) => c.type === "tool") as { time: { created: number } }).time.created;
  check("stamps:events carry the times the server recorded",
    stamp(T.TOOL_CALL_START) === toolCreated && stamp(T.TEXT_MESSAGE_START) === textStep.time.created && stamp(T.RUN_FINISHED) === end.time.created,
    { tool: stamp(T.TOOL_CALL_START), text: stamp(T.TEXT_MESSAGE_START), end: stamp(T.RUN_FINISHED) });
}

{
  // A tool shown while it runs: its call publishes when the read first finds it running, and its
  // result once it completes, as OpenCode's own ACP agent shows a call before its result.
  let n = 0;
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => `run-${++n}`, reasoning: false });
  const brackets = new AguiBrackets();
  let violation: string | undefined;
  let messages: OpenCode2Message[] = [];
  const src = new OpenCode2SessionSource({ page: async () => ({ data: messages, cursor: { next: null } }) });
  const drain = async (cursor: string) => {
    const read = await src.read(cursor);
    const types: string[] = [];
    for (const { value } of read.records) {
      const unit = map(value);
      if (unit === null || !("runId" in unit)) continue;
      for (const e of applyAguiEgressPolicy(unit.events)) {
        try {
          brackets.accept(e);
        } catch (err) {
          violation ??= (err as Error).message;
        }
        types.push(e.type === T.CUSTOM ? String((e as { name?: string }).name) : e.type);
      }
    }
    return { types, cursor: read.cursor };
  };
  const shell = (status: "running" | "completed") => ({
    type: "tool" as const, id: "call_9", name: "shell",
    state: { status, input: { command: "[input 9]" }, ...(status === "completed" ? { content: [{ type: "text", text: "[result 9]" }] } : {}) },
    time: { created: 42, ran: 43, ...(status === "completed" ? { completed: 50 } : {}) },
  });
  messages = [
    { id: "msg_1", type: "user", time: { created: 41 } },
    { id: "msg_2", type: "assistant", time: { created: 42, streamed: 43 }, content: [shell("running")] },
  ];
  const running = await drain("");
  check("call:a tool first read running publishes its run, start and end, and no result yet",
    JSON.stringify(running.types) === JSON.stringify([T.RUN_STARTED, T.TOOL_CALL_START, T.TOOL_CALL_END]) && violation === undefined && brackets.open,
    { types: running.types, violation });
  messages = [
    messages[0]!,
    { id: "msg_2", type: "assistant", time: { created: 42, streamed: 43, completed: 50 }, content: [shell("completed")] },
    { id: "msg_3", type: "idle", time: { created: 51 }, outcome: "succeeded" },
  ];
  const done = await drain(running.cursor);
  check("call:once it completes, it publishes only its result marker, and the turn end closes the run",
    JSON.stringify(done.types) === JSON.stringify([TOOL_RESULT_EVENT, T.RUN_FINISHED]) && violation === undefined && !brackets.open,
    { types: done.types, violation });
}

{
  const { map } = createOpenCode2Mapper({ threadId: THREAD, mintRunId: () => "run-view" });
  map({ message: { id: "msg_v1", type: "user", time: { created: 60 }, text: "[user]" } as OpenCode2Message, index: -1 });
  const tool = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool" as const, id, name, state: { status: "running" as const, input }, time: { created: 61, ran: 62 } });
  const content = [
    tool("v_patch", "apply_patch", { patchText: "*** Begin Patch\n*** Add File: n.ts\n+one\n*** End Patch" }),
    tool("v_read", "read", { path: "/w/b.ts", offset: 10 }),
    tool("v_todo", "todowrite", { todos: [] }),
  ];
  const step = { id: "msg_v2", type: "assistant", time: { created: 61, streamed: 62 }, content } as unknown as OpenCode2Message;
  const events = content.flatMap((element, index) => {
    const u = map({ message: step, index, element: element as unknown as OpenCode2Element, call: true });
    return (u && "events" in u ? u.events : []) as unknown as { type: string; toolCallId?: string; cotal?: { view?: unknown } }[];
  });
  const viewOf = (id: string) => events.find((e) => e.type === T.TOOL_CALL_ARGS && e.toolCallId === id)?.cotal?.view;
  check("view:apply_patch's ARGS carries one diff per file of its envelope", JSON.stringify(viewOf("v_patch")) === JSON.stringify({
    kind: "edit", title: "Edit n.ts", locations: [{ path: "n.ts" }], diffs: [{ path: "n.ts", oldText: null, newText: "one" }] }), viewOf("v_patch"));
  check("view:read takes 2.x's path and the line its offset names", JSON.stringify(viewOf("v_read")) === JSON.stringify({ kind: "read", title: "Read /w/b.ts", locations: [{ path: "/w/b.ts", line: 10 }] }), viewOf("v_read"));
  check("view:todowrite carries none, and no event but ARGS carries one", viewOf("v_todo") === undefined && events.every((e) => e.type === T.TOOL_CALL_ARGS || e.cotal?.view === undefined), events);
}

const EXPECTED = 29;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
