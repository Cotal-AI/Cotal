/**
 * Claude's streamed reply text (`claude-stream.ts`, `hooks/stream.js`), with no broker and no Claude.
 *
 * Covered, mapper side: a prompt's text blocks tie to what streamed under the same number across a
 * tool call, its tool result not starting the count again; a flush the mod relays after the saved
 * entry publishes nothing; a saved text that does not continue what streamed ends the stream and maps
 * as its own message; a turn end abandons a stream no saved entry closed; a subagent's text block is
 * not numbered; a mapper primed from the transcript goes on numbering where the last one stopped; a
 * text block Claude Code shows nothing for publishes nothing and ends what streamed under its number.
 * Mod side: the relay numbers each prompt's messages in the order they stream, skips a subagent's
 * flush, keeps a message's number across its flushes, restarts at the next prompt, and relays under
 * the id the seat sent.
 *
 * Run: pnpm smoke:claude-stream
 */
import { EventEmitter } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Part } from "@cotal-ai/core";
import {
  AGUI_EVENT_TYPE, AguiBrackets, DeltaJournal, DeltaMergedSource, JsonlFileSource, StreamedParts,
  parseAguiFrame, streamSeed, type AgentConfig, type AguiEvent, type Merged, type StreamSeed,
} from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createClaudeMapper, type ClaudeEntry } from "../src/agui-map.js";
import { createClaudeEventPlane } from "../src/claude-events.js";
import { ClaudeStreamOrder, ClaudeStreamPrimer, StreamJournal, claudeStreamKey } from "../src/claude-stream.js";
import { ClaudeStructuredTransport, STRUCTURED_FRAME_BYTES } from "../src/structured-transport.js";
import { StructuredRunEvents } from "../src/structured-events.js";
// @ts-expect-error the mod is plain JavaScript with no declarations
import { register, streamTo } from "../hooks/stream.js";

const { check, finish } = createSuite();
const TS = "2026-11-23T15:00:00.000Z";
const P = "4b5c1a7e-1f0e-4f4e-9c55-6f0bb2f1a001";
const Q = "4b5c1a7e-1f0e-4f4e-9c55-6f0bb2f1a002";

const prompt = (promptId: string, uuid: string): ClaudeEntry => ({ type: "user", uuid, timestamp: TS, promptId, origin: { kind: "human" }, message: { content: "go" } });
const text = (uuid: string, t: string, sidechain = false): ClaudeEntry => ({ type: "assistant", uuid, timestamp: TS, ...(sidechain ? { isSidechain: true } : {}), message: { content: [{ type: "text", text: t }] } });
/** An assistant entry Claude Code writes itself, as it does on a resume (`model: "<synthetic>"`). */
const synthetic = (uuid: string, t: string, apiError = false): ClaudeEntry =>
  ({ type: "assistant", uuid, timestamp: TS, isApiErrorMessage: apiError, message: { model: "<synthetic>", content: [{ type: "text", text: t }] } } as ClaudeEntry);
const toolUse = (uuid: string): ClaudeEntry => ({ type: "assistant", uuid, timestamp: TS, message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }] } });
const toolResult = (promptId: string, uuid: string): ClaudeEntry => ({ type: "user", uuid, timestamp: TS, promptId, message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] } });
const line = (key: string, t: string, ends?: string[]): Merged<ClaudeEntry> => ({ deltas: t ? [{ key, kind: "text", text: t }] : [], timestamp: 1, ...(ends ? { ends } : {}) });

function mapper(order = new ClaudeStreamOrder(), resumeRunId?: string, seed?: StreamSeed) {
  let n = resumeRunId === undefined ? 0 : 1;
  const m = createClaudeMapper({ threadId: "thread", mintRunId: () => `run-${++n}`, now: () => 0, resumeRunId, stream: { order, parts: new StreamedParts(seed) } });
  return (r: Merged<ClaudeEntry>): AguiEvent[] => {
    const unit = m.mapMerged(r);
    return unit !== null && "events" in unit ? unit.events : [];
  };
}
const texts = (events: AguiEvent[]) =>
  events.filter((e) => e.type.startsWith("TEXT_MESSAGE")).map((e) => {
    const x = e as { type: string; messageId: string; delta?: string; role?: string };
    return `${x.type.replace("TEXT_MESSAGE_", "")}:${x.messageId}${x.delta === undefined ? "" : `:${x.delta}`}`;
  });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const k1 = claudeStreamKey(P, 1);
const k2 = claudeStreamKey(P, 2);
const kq = claudeStreamKey(Q, 1);
const interrupts: ClaudeEntry = { type: "user", uuid: "interrupt", timestamp: TS, message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } };

const boundary = (events: AguiEvent[]) => events.flatMap((e) => {
  if (e.type === "RUN_STARTED" || e.type === "RUN_FINISHED") return [e.type];
  if (e.type === "TEXT_MESSAGE_END" && (e.messageId === k1 || e.messageId === k2)) return [`END:${e.messageId}`];
  return [];
});

function bracketError(brackets: AguiBrackets, events: AguiEvent[]): string | undefined {
  try {
    for (const event of events) brackets.accept(event);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

console.log("\nthe mapper");
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  const streamed = [...map(line(k1, "I'll run it.\n")), ...map({ harness: text("a1", "I'll run it.\nNow.") })];
  map({ harness: toolUse("a2") });
  map({ harness: toolResult(P, "u2") });
  const second = [...map(line(k2, "It printed ok.\n")), ...map({ harness: text("a3", "It printed ok.\nDone.") })];
  check("a prompt's first text block closes what streamed under its first number",
    same(texts(streamed), [`START:${k1}`, `CONTENT:${k1}:I'll run it.\n`, `CONTENT:${k1}:Now.`, `END:${k1}`]), texts(streamed));
  check("...and after a tool call and its result, the next block closes the second number",
    same(texts(second), [`START:${k2}`, `CONTENT:${k2}:It printed ok.\n`, `CONTENT:${k2}:Done.`, `END:${k2}`]), texts(second));
}
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  const saved = map({ harness: text("a1", "ok") });
  const late = map(line(k1, "ok"));
  check("a flush relayed after its saved entry publishes nothing, and the entry maps whole",
    same(texts(saved), ["START:a1#0", "CONTENT:a1#0:ok", "END:a1#0"]) && late.length === 0, { saved: texts(saved), late: texts(late) });
}
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  map(line(k1, "Hello wor"));
  const saved = map({ harness: text("a1", "Something else") });
  check("a saved text that does not continue what streamed ends the stream and maps as its own message",
    same(texts(saved), [`END:${k1}`, "START:a1#0", "CONTENT:a1#0:Something else", "END:a1#0"]), texts(saved));
}
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  map(line(k1, "partial"));
  const ended = map(line(k1, "", [k1]));
  const after = map(line(k1, " more"));
  check("a turn end abandons a stream no saved entry closed, and a later flush under it publishes nothing",
    same(texts(ended), [`END:${k1}`]) && after.length === 0, { ended: texts(ended), after: texts(after) });
}
{
  const map = mapper();
  const streamed = [...map({ harness: prompt(P, "u1") }), ...map(line(k1, "partial"))];
  const next = map({ harness: prompt(Q, "u2") });
  const brackets = new AguiBrackets();
  const violation = bracketError(brackets, [...streamed, ...next]);
  check("the next prompt ends unsaved streamed text before finishing its run and starting the next one",
    same(boundary(next), [`END:${k1}`, "RUN_FINISHED", "RUN_STARTED"]) && violation === undefined && brackets.runId === "run-2",
    { events: boundary(next), violation });
}
{
  const map = mapper();
  const streamed = [...map({ harness: prompt(P, "u1") }), ...map(line(k1, "partial"))];
  const ended = map({ harness: interrupts });
  const next = map({ harness: prompt(Q, "u2") });
  const brackets = new AguiBrackets();
  const violation = bracketError(brackets, [...streamed, ...ended, ...next]);
  check("an interrupt ends unsaved streamed text before its interrupt terminal and the next prompt",
    same(boundary([...ended, ...next]), [`END:${k1}`, "RUN_FINISHED", "RUN_STARTED"]) &&
    ended.some((e) => e.type === "RUN_FINISHED" && e.outcome?.type === "interrupt") && violation === undefined && brackets.runId === "run-2",
    { events: boundary([...ended, ...next]), violation });
}

async function restartWithOpenParts(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cotal-stream-restart-"));
  try {
    const transcript = join(dir, "transcript.jsonl");
    const journal = join(dir, "deltas.jsonl");
    writeFileSync(transcript, JSON.stringify(prompt(P, "u1")) + "\n");
    writeFileSync(journal, "");
    const file = new JsonlFileSource<ClaudeEntry>(transcript);
    const source = new DeltaMergedSource(file, journal);
    const anchor = await file.end();
    const cursor = await source.end();
    const deltas = [k1, k2].map((key) => ({ key, kind: "text", text: "partial" }));
    appendFileSync(journal, JSON.stringify({ anchor, ts: 1, deltas }) + "\n");
    const before = await source.read(cursor);
    const first = mapper();
    const brackets = new AguiBrackets();
    const beforeError = bracketError(brackets, [...first({ harness: prompt(P, "u1") }), ...before.records.flatMap((r) => first(r.value))]);
    const saved = brackets.snapshot();
    const seed = await streamSeed(journal, before.cursor, saved);
    check("the saved position holds the two streamed parts open", beforeError === undefined && same(seed.open.map((part) => part.key), [k1, k2]), { beforeError, saved });

    appendFileSync(transcript, JSON.stringify(prompt(Q, "u2")) + "\n");
    const afterPrompt = await file.end();
    appendFileSync(journal, [
      { anchor: afterPrompt, ts: 2, deltas: [], ends: [k1, k2] },
      { anchor: afterPrompt, ts: 3, deltas },
    ].map((value) => JSON.stringify(value)).join("\n") + "\n");
    const after = await source.read(before.cursor);
    const restored = AguiBrackets.restore(saved);
    const map = mapper(await new ClaudeStreamPrimer(transcript).at(source.harnessOf(before.cursor)), saved.run, seed);
    const batches = after.records.map((r) => map(r.value));
    const next = batches[0] ?? [];
    const violation = bracketError(restored, batches.flat());
    check("a prompt after restart ends both restored parts before starting the next run",
      same(boundary(next), [`END:${k1}`, `END:${k2}`, "RUN_FINISHED", "RUN_STARTED"]) && violation === undefined && restored.runId === "run-2" && restored.snapshot().text.length === 0,
      { events: boundary(next), violation });
    const fresh = map(line(kq, "new reply"));
    check("an abandon and a late delta after the next prompt publish nothing and leave its stream usable",
      batches.length === 3 && batches.slice(1).every((batch) => batch.length === 0) && same(texts(fresh), [`START:${kq}`, `CONTENT:${kq}:new reply`]),
      { late: batches.slice(1).map(texts), fresh: texts(fresh) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await restartWithOpenParts();

async function closeWithoutAbandonLine(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "cotal-stream-stop-"));
  const transcript = join(root, `${P}.jsonl`);
  const events: AguiEvent[] = [];
  let seq = 0;
  const endpoint = {
    principal: { owner: "local", actor: "seat" }, actorIsEphemeral: false, maxPayload: 1_000_000,
    assertExpectationSemantics: async () => {},
    encodedSize: (value: unknown) => Buffer.byteLength(JSON.stringify(value)),
    multicastExpecting: async ({ parts }: { parts: Part[] }) => {
      events.push(...parts.flatMap((part) => parseAguiFrame(part).events));
      return { ack: { seq: ++seq, duplicate: false } };
    },
  };
  const agent = Object.assign(new EventEmitter(), {
    connected: true, transportConnected: true, eventPlane: { principal: () => endpoint.principal, events: () => endpoint },
  });
  writeFileSync(transcript, JSON.stringify(prompt(P, "u1")) + "\n");
  const plane = createClaudeEventPlane(agent as never, { space: "stream", eventPayloadsWithheld: true } as AgentConfig, { COTAL_WORKSPACE_ROOT: root });
  try {
    plane.events.adopt(transcript, "startup");
    plane.events.flush(transcript);
    await plane.events.settled();
    plane.deltas([{ session: P, transcript, key: k1, text: "partial" }]);
    for (const until = Date.now() + 2_000; !texts(events).includes(`START:${k1}`) && Date.now() < until;) await sleep(10);
    check("the Stop hook cell has a streamed part open on the wire", texts(events).includes(`START:${k1}`));
    const abandon = mock.method(DeltaJournal.prototype, "abandon", () => { throw new Error("fixture journal cannot write the abandon line"); });
    try {
      // Do not wait on the terminal's receipt: on the broken mapper it stays owed until recovery.
      void plane.events.closeRun(Date.parse(TS));
      await plane.events.settled();
      const brackets = new AguiBrackets();
      const violation = bracketError(brackets, events);
      check("the Stop hook ends an open part and closes the run even without a journal abandon line",
        abandon.mock.callCount() === 1 && same(boundary(events), ["RUN_STARTED", `END:${k1}`, "RUN_FINISHED"]) && violation === undefined && !brackets.open,
        { events: boundary(events), violation });
    } finally {
      abandon.mock.restore();
    }
  } finally {
    await plane.events.close();
    plane.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

await closeWithoutAbandonLine();
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  map({ harness: text("s1", "a subagent's words", true) });
  map(line(k1, "Main "));
  const saved = map({ harness: text("a1", "Main reply") });
  check("a subagent's text block takes no number, so the main reply still closes the first",
    same(texts(saved), [`CONTENT:${k1}:reply`, `END:${k1}`]), texts(saved));
}
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  map({ harness: text("a1", "first") });
  map({ harness: prompt(Q, "u2") });
  const kq = claudeStreamKey(Q, 1);
  map(line(kq, "Next "));
  const saved = map({ harness: text("a2", "Next prompt") });
  check("a new prompt numbers from one again", same(texts(saved), [`CONTENT:${kq}:prompt`, `END:${kq}`]), texts(saved));
}
{
  // A resumed session whose last reply was cut off: Claude writes "No response requested." under the
  // killed prompt, shows nothing for it, and the next prompt opens the next turn.
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  map(line(k1, "1. A volcano is an opening in Earth's crust.\n2."));
  const resumed = map({ harness: synthetic("a1", "No response requested.") });
  const next = map({ harness: prompt(Q, "u2") });
  check("Claude's resume entry publishes nothing of its own and ends what streamed under its number",
    same(texts(resumed), [`END:${k1}`]) && next.some((e) => e.type === AGUI_EVENT_TYPE.RUN_FINISHED), { resumed: texts(resumed), next: next.map((e) => e.type) });
}
{
  const map = mapper();
  map({ harness: prompt(P, "u1") });
  const hidden = ["(no content)", " (no content)\n", "", "\n\n", "<context>notes</context>\n", "<cc-memory>\n</cc-memory>"].flatMap((t, i) => map({ harness: synthetic(`h${i}`, t) }));
  const error = map({ harness: synthetic("e1", "API Error: Request was aborted.", true) });
  check("a text block Claude Code shows nothing for publishes nothing", hidden.length === 0, texts(hidden));
  check("...and an API error Claude Code shows still publishes", same(texts(error), ["START:e1#0", "CONTENT:e1#0:API Error: Request was aborted.", "END:e1#0"]), texts(error));
}
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-claude-stream-"));
  try {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, [prompt(P, "u1"), text("a1", "one"), toolUse("a2"), toolResult(P, "u2")].map((e) => JSON.stringify(e)).join("\n") + "\n");
    const cursor = await new JsonlFileSource<ClaudeEntry>(path).end();
    const map = mapper(await new ClaudeStreamPrimer(path).at(cursor), "run-from-log");
    map(line(k2, "Two "));
    const saved = map({ harness: text("a3", "Two done") });
    check("a mapper primed from the transcript up to its cursor numbers the next block second",
      same(texts(saved), [`CONTENT:${k2}:done`, `END:${k2}`]), texts(saved));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Linux exposes the real bytes read by this process, including the transcript's cached pages. */
const readBytes = () => Number(/^rchar:\s*(\d+)/m.exec(readFileSync("/proc/self/io", "utf8"))?.[1]);

{
  const dir = mkdtempSync(join(tmpdir(), "cotal-claude-stream-retry-"));
  try {
    const path = join(dir, "t.jsonl");
    const record = (entry: ClaudeEntry) => JSON.stringify(entry) + "\n";
    const filler = JSON.stringify({ type: "system", content: "x".repeat(16 * 1024) }) + "\n";
    const first = record(prompt(P, "u1")) + record(text("a1", "one"));
    writeFileSync(path, filler.repeat(512) + first);
    const source = new JsonlFileSource<ClaudeEntry>(path);
    const primer = new ClaudeStreamPrimer(path);
    const initial = await source.end();
    const live = await primer.at(initial);
    live.next(text("not-committed", "not committed"), "not committed");

    const fragment = record(text("a2", "two")).slice(0, -1);
    const appended = record(toolResult(P, "u2")) + fragment;
    const before = process.platform === "linux" ? readBytes() : 0;
    appendFileSync(path, appended);
    const partial = await source.end();
    const withPartial = await primer.at(partial);
    check("a retry ignores speculative mapper state and the unfinished final line",
      withPartial.next(text("next", "next"), "next") === k2);
    appendFileSync(path, "\n");
    const complete = await source.end();
    const afterAppend = await primer.at(complete);
    const retry = await primer.at(complete);
    check("a finished line advances numbering once across recovery and a repeated retry",
      [afterAppend, retry].every((order) => order.next(text("next", "next"), "next") === claudeStreamKey(P, 3)));
    if (process.platform === "linux") {
      const bytes = readBytes() - before;
      check("recovery reads the appended records and bounded cursor checks, not the 8 MiB prefix",
        bytes > 0 && bytes < 256 * 1024 + 4 * Buffer.byteLength(appended), { bytes, appended: Buffer.byteLength(appended) + 1 });
    }

    writeFileSync(path, first);
    const truncated = await primer.at(await source.end());
    check("a shrunken transcript rebuilds numbering at its new cursor",
      truncated.next(text("next", "next"), "next") === k2);
    const replacement = join(dir, "replacement.jsonl");
    writeFileSync(replacement, record(prompt(Q, "u3")) + filler + record(text("a3", "first in replacement")));
    renameSync(replacement, path);
    const replaced = await primer.at(await source.end());
    check("a longer replacement does not reuse the old file's checkpoint",
      replaced.next(text("next", "next"), "next") === claudeStreamKey(Q, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const dir = mkdtempSync(join(tmpdir(), "cotal-claude-rebind-"));
  const journal = new StreamJournal({ path: async (id) => join(dir, `${id}.deltas`), wake: () => {} });
  try {
    const old = join(dir, `${P}.jsonl`);
    const current = join(dir, `${Q}.jsonl`);
    for (const path of [old, current]) writeFileSync(path, "");
    await journal.open(old);
    const delayed = { session: P, transcript: old, key: k1, text: "delayed" };
    const { journalPath } = await journal.open(current);
    const fresh = { session: Q, transcript: current, key: k1, text: "fresh" };
    journal.deltas([delayed, { ...fresh, session: P, text: "wrong session" },
      { ...fresh, transcript: join(dir, "other", `${Q}.jsonl`), text: "wrong path" }, fresh]);
    journal.endStreams();
    const record = JSON.parse(readFileSync(journalPath, "utf8"));
    check("a late helper cannot write into another conversation even with the same prompt key",
      same(record.deltas, [{ key: k1, kind: "text", text: "fresh" }]) && same(record.ends, [k1]), record.deltas);
  } finally {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\nthe mod's relay");
{
  type Handler = ($: unknown, e: Record<string, unknown>, next: (e: unknown) => Promise<unknown>) => Promise<unknown>;
  let handler: Handler | undefined;
  register((event: string, h: Handler) => { if (event === "classic.MessageDisplay") handler = h; });
  const relayed: Array<{ argv: string[]; frame: { id: string; op: string; deltas: Array<{ key: string; text: string }> } }> = [];
  const native = { session_id: "ef5c1a7e-1f0e-4f4e-9c55-6f0bb2f1a003", transcript_path: "/tmp/ef5c1a7e-1f0e-4f4e-9c55-6f0bb2f1a003.jsonl" };
  const $ = {
    session: { id: async () => native.session_id },
    plugin: { root: "/plugin" },
    clock: { after: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; } },
    process: { run: async (argv: string[], init: { stdin: string }) => { relayed.push({ argv, frame: JSON.parse(init.stdin) }); return { exitCode: 0 }; } },
  };
  const flush = (e: Record<string, unknown>) => handler!($, { ...native, ...e }, async () => ({}));
  streamTo({ route: "/tmp/cotal-claude-cmd-1000/1-2.sock", id: "abcdefghijklmnopqrstuvwxyz" }, "/bundled runtime/cotal-node");
  await flush({ prompt_id: P, message_id: "m-a", index: 0, final: false, delta: "one\n" });
  await flush({ prompt_id: P, message_id: "s-a", agent_id: "agent-1", index: 0, final: true, delta: "subagent\n" });
  await flush({ prompt_id: P, message_id: "m-a", index: 1, final: true, delta: "two" });
  await flush({ prompt_id: P, message_id: "m-b", index: 0, final: true, delta: "three" });
  await flush({ prompt_id: Q, message_id: "m-c", index: 0, final: true, delta: "four" });
  await new Promise((r) => setTimeout(r, 900));
  const all = relayed.flatMap((r) => r.frame.deltas);
  const joined = new Map<string, string>();
  for (const d of all) joined.set(d.key, (joined.get(d.key) ?? "") + d.text);
  check("the relay keeps a message's number across its flushes and numbers the next message second",
    joined.get(k1) === "one\ntwo" && joined.get(k2) === "three", Object.fromEntries(joined));
  check("...skips a subagent's flush", ![...joined.values()].some((t) => t.includes("subagent")), Object.fromEntries(joined));
  check("...numbers the next prompt from one", joined.get(claudeStreamKey(Q, 1)) === "four", Object.fromEntries(joined));
  check("...answers under the seat's stream id through the reader helper, at most one relay per 250 ms",
    relayed.length >= 2 && relayed.every((r) => r.frame.id === "abcdefghijklmnopqrstuvwxyz" && r.frame.op === "deltas" && same(r.argv, ["/bundled runtime/cotal-node", "/plugin/dist/command-reader.cjs", "answer", "/tmp/cotal-claude-cmd-1000/1-2.sock"])),
    relayed.map((r) => r.argv));

  let end: Handler | undefined;
  const wake = await import(new URL("../hooks/native-wake.js", import.meta.url).href);
  wake.register((event: string, h: Handler) => { if (event === "session.end") end = h; });
  const session = { session: { id: async () => "old" }, state: { get: async () => ({}), set: async () => ({}) } };
  const replacement = { route: relayed[0]!.argv[3]!, id: "zyxwvutsrqponmlkjihgfedcba" };
  const run = $.process.run;
  for (const change of ["reader replacement", "clear on the same reader"]) {
    // Hold the first answer so a buffered line and an unfinished hook span the change.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    $.process.run = async (...args) => { const result = await run(...args); await held; return result; };
    const message = { prompt_id: Q, message_id: "m-d" };
    await flush({ ...message, delta: "first" });
    const before = relayed.length;
    await flush({ ...message, delta: "pending" });
    await handler!($, { ...native, ...message, delta: "in hook" }, async () => {
      if (change === "reader replacement") streamTo(replacement, "/bundled runtime/cotal-node");
      else await end!(session, { reason: "clear" }, async () => ({}));
      return {};
    });
    const nextPrompt = change === "reader replacement" ? P : Q;
    await flush({ session_id: P, transcript_path: `/tmp/${P}.jsonl`, prompt_id: nextPrompt, message_id: "old", delta: "late" });
    await flush({ prompt_id: nextPrompt, message_id: "m-e", delta: "fresh" });
    release();
    await new Promise((r) => setTimeout(r, 500));
    const received = relayed.slice(before).map((r) => r.frame);
    check(`${change}: only fresh text reaches the reader`, same(received, [
      { id: replacement.id, op: "deltas", deltas: [{ session: native.session_id, transcript: native.transcript_path,
        key: claudeStreamKey(nextPrompt, 1), text: "fresh" }] },
    ]), received);
  }
}

console.log("\nthe structured Claude stream");
{
  const emitted: AguiEvent[] = [];
  const run = new StructuredRunEvents("native-thread", "native-run", (frames) => emitted.push(...frames));
  const frame = (value: Record<string, unknown>) => run.frame(value, false);
  const partial = (event: Record<string, unknown>) => frame({ type: "stream_event", event });
  run.start();
  partial({ type: "message_start", message: { id: "message" } });
  partial({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "one" } });
  partial({ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "private reasoning" } });
  const final = { type: "assistant", message: { id: "message", content: [{ type: "text", text: "one two" }, { type: "thinking", thinking: "private reasoning" }] } };
  frame(final);
  frame(final);
  frame({ ...final, parent_tool_use_id: "child", message: { id: "child", content: [{ type: "text", text: "child output" }] } });
  frame({ type: "assistant", message: { id: "tool-message", content: [{ type: "tool_use", id: "private-tool", name: "mcp__cotal__cotal_inbox", input: { private: "hidden argument" } }] } });
  frame({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "private-tool", content: "hidden result" }] } });
  run.close("success");
  run.close("failed");
  check("structured stream and canonical assistant text merge exactly once", emitted.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta).join("") === "one two", emitted);
  check("structured subagents, unarmed reasoning and duplicate terminals publish nothing", !JSON.stringify(emitted).includes("private reasoning") && !JSON.stringify(emitted).includes("child output") && emitted.filter((e) => e.type === "RUN_FINISHED").length === 1, emitted);
  check("the structured journal keeps Cotal tool markers but no private payload", emitted.some((e) => e.type === "TOOL_CALL_START") && !JSON.stringify(emitted).includes("hidden"), emitted);
  // Claude Code 2.1.358 writes a refused model call as an answer of its own before the failed result.
  const refused: AguiEvent[] = [];
  const failing = new StructuredRunEvents("native-thread", "failing-run", (frames) => refused.push(...frames));
  failing.start();
  failing.frame({ type: "assistant", error: "unknown", parent_tool_use_id: null, message: { id: "refusal", model: "<synthetic>", content: [{ type: "text", text: "API Error: 400 made-up cause" }] } }, false);
  failing.close("failed");
  check("a structured turn the provider refused keeps Claude Code's words for it in the agent's activity",
    refused.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "API Error: 400 made-up cause") && refused.at(-1)?.type === "RUN_ERROR", refused);
}

console.log("\nthe structured Claude compaction");
{
  const SUMMARY = "SYNTHETIC-COMPACTION-SUMMARY-TEXT-NOT-A-SECRET";
  const status = (value: Record<string, unknown>) => ({ type: "system", subtype: "status", ...value });
  const run = (script: (frame: (v: Record<string, unknown>) => void, run: StructuredRunEvents) => void) => {
    const emitted: AguiEvent[] = [];
    const r = new StructuredRunEvents("native-thread", "run-1", (frames) => emitted.push(...frames));
    const brackets = new AguiBrackets();
    r.start();
    script((v) => r.frame(v, false), r);
    r.close("success");
    let violation: string | undefined;
    for (const e of emitted) {
      try { brackets.accept(e); } catch (err) { violation ??= (err as Error).message; }
    }
    return { emitted, violation, open: brackets.open, wire: JSON.stringify(emitted) };
  };
  const assistant = (id: string, text: string) => ({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
  const labels = (emitted: AguiEvent[]) => emitted.filter((e) => e.type !== "TEXT_MESSAGE_CONTENT").map((e) =>
    e.type === "CUSTOM" ? `${(e as unknown as { value: { phase: string } }).value.phase}:${(e as unknown as { value: { attemptId: string } }).value.attemptId}` : e.type);

  const done = run((frame) => {
    frame(assistant("m1", "before"));
    frame(status({ status: "compacting", compact_output_chars: 0 }));
    frame(status({ status: "compacting", compact_output_chars: 4000 }));
    frame({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 190000, post_tokens: 20000 } });
    frame(status({ status: null, compact_result: "success" }));
    frame(assistant("m2", "after"));
  });
  check("structured: started once for several compacting statuses, then completed with the same attempt id, in order with the turn's events",
    JSON.stringify(labels(done.emitted)) === JSON.stringify([
      "RUN_STARTED", "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", "started:run-1:c1", "completed:run-1:c1", "TEXT_MESSAGE_START", "TEXT_MESSAGE_END", "RUN_FINISHED",
    ]) && done.violation === undefined && !done.open, { labels: labels(done.emitted), violation: done.violation });
  const markers = done.emitted.filter((e) => e.type === "CUSTOM") as unknown as Array<{ value: Record<string, unknown> }>;
  check("structured: the marker carries no reason, since the status frames name no trigger",
    markers.every((m) => Object.keys(m.value).sort().join() === "attemptId,phase"), markers);
  check("structured: the boundary's token counts are not published", !done.wire.includes("190000") && !done.wire.includes("20000"));

  const failed = run((frame) => {
    frame(status({ status: "compacting" }));
    frame(status({ status: null, compact_result: "failed", compact_error: `upstream said ${SUMMARY}` }));
  });
  check("structured: a failed compaction publishes failed with the start's attempt id, and the error text is in no frame",
    JSON.stringify(labels(failed.emitted)) === JSON.stringify(["RUN_STARTED", "started:run-1:c1", "failed:run-1:c1", "RUN_FINISHED"]) && !failed.wire.includes(SUMMARY) && failed.violation === undefined,
    { labels: labels(failed.emitted), violation: failed.violation });

  const twice = run((frame) => {
    frame(status({ status: "compacting" }));
    frame(status({ status: null, compact_result: "success" }));
    frame(status({ status: "compacting" }));
    frame(status({ status: null, compact_result: "success" }));
  });
  check("structured: a second compaction in the run gets its own attempt id",
    JSON.stringify(labels(twice.emitted).filter((l) => l.includes(":"))) === JSON.stringify(["started:run-1:c1", "completed:run-1:c1", "started:run-1:c2", "completed:run-1:c2"]), labels(twice.emitted));

  const unanswered = run((frame) => frame(status({ status: "compacting" })));
  check("structured: a turn that closes with a compaction the app never ended ends it as skipped with the start's attempt id, and closes cleanly",
    JSON.stringify(labels(unanswered.emitted)) === JSON.stringify(["RUN_STARTED", "started:run-1:c1", "skipped:run-1:c1", "RUN_FINISHED"]) && unanswered.violation === undefined && !unanswered.open, labels(unanswered.emitted));

  const requesting = run((frame) => {
    frame(status({ status: "requesting" }));
    frame(status({ status: null }));
    frame(status({ status: null, permissionMode: "default" }));
  });
  check("structured: other statuses publish nothing", !requesting.emitted.some((e) => e.type === "CUSTOM"), labels(requesting.emitted));

  const bare = new Array<AguiEvent>();
  const idle = new StructuredRunEvents("native-thread", "run-2", (frames) => bare.push(...frames));
  idle.frame(status({ status: "compacting" }), false);
  idle.frame(status({ status: null, compact_result: "success" }), false);
  check("structured: a status with no run open publishes nothing and opens no run", bare.length === 0, bare);
}

{
  const frames: unknown[] = [];
  const errors: Error[] = [];
  const script = `const rl = require('node:readline').createInterface({input:process.stdin});
    rl.on('line', line => {
      const request = JSON.parse(line);
      const id = request.request_id;
      const emit = v => process.stdout.write(JSON.stringify(v) + '\\n');
      if (request.request.subtype === 'large') { process.stdout.write('x'.repeat(${STRUCTURED_FRAME_BYTES + 1})); return; }
      emit({type:'control_response', response:{subtype:'success', request_id:'unrelated', response:{wrong:true}}});
      emit({type:'system', subtype:'marker'});
      emit({type:'control_response', response:{subtype:'success', request_id:id, response:{reply:request.request.subtype}}});
      emit({type:'control_response', response:{subtype:'success', request_id:id, response:{wrong:true}}});
    });`;
  const transport = new ClaudeStructuredTransport(process.execPath, ["-e", script], process.env, (frame) => frames.push(frame), (e) => errors.push(e));
  try {
    const replies = await Promise.all([transport.ask({ subtype: "first" }), transport.ask({ subtype: "second" })]);
    check("concurrent structured control replies complete only their own correlations", replies.map((v) => v.reply).join(",") === "first,second" && frames.length === 2, replies);
    const oversized = await transport.ask({ subtype: "large" }).then(() => "accepted", (e: Error) => e.message);
    check("a structured output line over the cap ends the transport without a synthetic reply", /frame limit/.test(oversized) && errors.length === 1, oversized);
  } finally { await transport.close(); }
}

finish();
