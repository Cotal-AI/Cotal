/**
 * Claude Code context compaction on the event plane, on both paths that can see a compaction inside a
 * turn.
 *
 * The plugin path: the shipped `session.compact` hook (`hooks/stream.js`) wraps a compaction, relays
 * its edges as frames the seat's own parser checks, and the seat's `StreamJournal` writes them beside
 * the transcript. The cells then read the journal through the merged source, the mapper and the real
 * `AguiEmitter` over a fake endpoint, and grade what was published. The structured seat's path is
 * driven through `StructuredRunEvents`. Both are held to the same rule: a `started` is followed by
 * exactly one of `completed`, `failed` or `skipped`, a compaction outside a run publishes nothing, and
 * the summary, the instructions and the skip reason are in no serialized frame.
 *
 * Run: pnpm smoke:claude-compaction
 */
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Part } from "@cotal-ai/core";
import { AguiBrackets, type AgentConfig, type AguiEvent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { ClaudeEntry } from "../src/agui-map.js";
import { createClaudeEventPlane } from "../src/claude-events.js";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";
import { parseModFrame, type ModCompaction } from "../src/command-frames.js";
import { StructuredEvents, StructuredRunEvents } from "../src/structured-events.js";
// @ts-expect-error the mod is plain JavaScript with no declarations
import { register, streamTo } from "../hooks/stream.js";

const { check, finish, passed, failed } = createSuite();
const SUMMARY = "SYNTHETIC-COMPACTION-SUMMARY-TEXT-NOT-A-SECRET";
const INSTRUCTIONS = "SYNTHETIC-INSTRUCTIONS-KEEP-THE-PLAN";
const BLOCKED = "SYNTHETIC-HOOK-BLOCKED-BECAUSE-OF-POLICY";
const TS = "2026-12-07T10:00:00.000Z";
const P = "4b5c1a7e-1f0e-4f4e-9c55-6f0bb2f1a001";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Next = (e: unknown) => Promise<unknown>;
type Handler = ($: unknown, e: Record<string, unknown>, next: Next) => Promise<unknown>;
let compact: Handler | undefined;
register((event: string, h: Handler) => { if (event === "session.compact") compact = h; });

/** The frames the hook relays, as the seat's parser reads them. */
function modHook() {
  const relayed: Array<Record<string, unknown>> = [];
  const $ = { plugin: { root: "/plugin" }, process: { run: async (_argv: string[], init: { stdin: string }) => { relayed.push(JSON.parse(init.stdin)); return { exitCode: 0 }; } } };
  streamTo({ route: "/tmp/cotal-claude-cmd-1000/1-2.sock", id: "abcdefghijklmnopqrstuvwxyz" }, "/node");
  return {
    relayed,
    run: (e: Record<string, unknown>, next: Next) => compact!($, e, next),
    edges: (): ModCompaction[] => relayed.map((f) => parseModFrame(JSON.stringify(f)) as unknown as ModCompaction),
  };
}
const input = (trigger: string, extra: Record<string, unknown> = {}) => ({ trigger, instructions: INSTRUCTIONS, messages: [{ role: "user", text: SUMMARY }], ...extra });
const compacted = async () => ({ messages: [{ role: "user", text: SUMMARY }], tokensBefore: 190000, tokensAfter: 20000 });

/**
 * One seat on the plugin path, built by the shipped `createClaudeEventPlane` over a fake agent: the
 * transcript, the journal, the merged source, the mapper, the emitter and the holder, wired as `mcp.ts`
 * wires them. `closeTurn` is the Stop hook's `closeRun`; `restart` builds a second plane over the same
 * write-ahead log and journal, which is what a seat restart does.
 */
async function seat() {
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-compaction-"));
  const transcript = join(root, `${P}.jsonl`);
  const entry = (e: ClaudeEntry) => appendFileSync(transcript, `${JSON.stringify(e)}\n`);
  writeFileSync(transcript, "");
  const frames: AguiEvent[][] = [];
  const ep = {
    principal: { owner: "local", actor: "seat" }, actorIsEphemeral: false, maxPayload: 1_000_000,
    assertExpectationSemantics: async () => {}, eventPayloadLimit: async () => 1_000_000,
    encodedSize: (o: unknown) => Buffer.byteLength(JSON.stringify(o)) + 100,
    multicastExpecting: async (o: { parts: Part[] }) => {
      frames.push(o.parts.flatMap((p: Part) => (p as unknown as { events?: AguiEvent[] }).events ?? []));
      return { ack: { seq: frames.length, duplicate: false } };
    },
    publishEventPayload: async () => ({ ack: { seq: 0, duplicate: false } }),
  };
  const agent = Object.assign(new EventEmitter(), {
    connected: true, transportConnected: true, eventPlane: { principal: () => ep.principal, events: () => ep },
  });
  const env = { COTAL_WORKSPACE_ROOT: root } as NodeJS.ProcessEnv;
  const config = { space: "cc", eventPayloadsWithheld: false, reasoningEvents: false } as unknown as AgentConfig;
  const build = () => createClaudeEventPlane(agent as never, config, env);
  let plane = build();
  const adopt = async (): Promise<void> => { plane.events.adopt(transcript, "resume"); await plane.events.settled(); };
  await adopt();
  const flush = async (): Promise<void> => { for (let i = 0; i < 3; i++) { plane.events.flush(transcript); await plane.events.settled(); } };
  let uuid = 0;
  return {
    frames, root,
    edge: (e: ModCompaction) => plane.compaction(e),
    prompt: () => entry({ type: "user", uuid: `u${++uuid}`, timestamp: TS, promptId: P, origin: { kind: "human" }, message: { content: "go" } } as ClaudeEntry),
    reply: (text: string) => entry({ type: "assistant", uuid: `a${++uuid}`, timestamp: TS, message: { content: [{ type: "text", text }] } } as ClaudeEntry),
    pump: async () => { await sleep(20); await flush(); },
    /** The command feed lost its reader: what the seat tells the journal. */
    feedLost: (): void => plane.feedLost(),
    /** StopFailure: the holder closes the run out of band with an error terminal. */
    failTurn: async (message: string): Promise<void> => { plane.events.flush(transcript); await plane.events.closeRun(Date.now(), { message }); },
    /** The Stop hook: the holder closes the run out of band. */
    closeTurn: async (): Promise<void> => { plane.events.flush(transcript); await plane.events.closeRun(Date.now()); await plane.events.settled(); },
    restart: async (): Promise<void> => { await plane.events.settled(); await plane.events.close(); plane.stop(); plane = build(); await adopt(); },
    close: () => { plane.stop(); rmSync(root, { recursive: true, force: true }); },
  };
}

const READER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "command-reader.cjs");
// The feed's socket directory and the reader's helpers live under one scratch of this run's own, as
// `command-socket.smoke.ts` does, so a suite running beside this one and the user's own temp folder are left alone.
const scratch = mkdtempSync(join(tmpdir(), "cotal-compaction-cmd-"));
process.env.TMPDIR = scratch;
const readerEnv = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" };

/** A real `command-reader.cjs read` process, which says hello to the feed's socket; `next` is the request it relays. */
async function helloReader(_route: string): Promise<{ next(): Promise<Record<string, unknown> | undefined>; kill(): void }> {
  const child: ChildProcess = spawn(process.execPath, [READER, "read", "--claude", "2.1.333"], { env: readerEnv, stdio: ["ignore", "pipe", "ignore"] });
  const lines: Record<string, unknown>[] = [];
  let buffer = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (d: string) => { buffer += d; for (let i; (i = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(i + 1)) lines.push(JSON.parse(buffer.slice(0, i))); });
  return {
    next: async () => { for (const end = Date.now() + 5_000; Date.now() < end; await sleep(20)) if (lines.length) return lines.shift(); return undefined; },
    kill: () => child.kill("SIGTERM"),
  };
}

/** One `command-reader.cjs answer` helper carrying `frame`; its exit code is 0 when the feed took it. */
function answerFrame(route: string, frame: unknown): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [READER, "answer", route], { env: readerEnv, stdio: ["pipe", "ignore", "ignore"] });
    child.on("close", (code) => resolve(code));
    // A helper that refuses its route exits before it reads stdin.
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify(frame));
  });
}

/** The shipped hook with its `$.process.run` spawning the real `command-reader.cjs`, so a relay is the helper's own
 *  answer to the feed. `breakNext` makes the next helper fail the way it does when it cannot take a frame: it is
 *  pointed at a socket that is not this session's. `exits` is each helper's exit code, in order. */
function realHook(route: string, id: string) {
  let breaking = false;
  const exits: number[] = [];
  const root = dirname(dirname(READER));
  const $ = {
    plugin: { root },
    process: {
      run: (argv: string[], init: { stdin: string }) => new Promise<{ exitCode: number }>((resolve) => {
        const args = breaking ? [...argv.slice(1, 3), "/tmp/not-this-session.sock"] : argv.slice(1);
        const child = spawn(process.execPath, args, { env: readerEnv, stdio: ["pipe", "ignore", "ignore"] });
        child.on("close", (code) => { exits.push(code ?? -1); breaking = false; resolve({ exitCode: code ?? -1 }); });
        // A helper that refuses its route exits before it reads stdin.
        child.stdin!.on("error", () => {});
        child.stdin!.end(init.stdin);
      }),
    },
  };
  streamTo({ route, id }, process.execPath);
  return { exits, breakNext: () => { breaking = true; }, run: (e: Record<string, unknown>, next: Next) => compact!($, e, next) };
}

/** The lines the connector wrote to stderr while `fn` ran, for the holder reports a failure there rather than throwing. */
async function quietly(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const real = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => { lines.push(String(chunk).trim()); return true; }) as typeof process.stderr.write;
  try { await fn(); } finally { process.stderr.write = real; }
  return lines;
}

/** Runs `fn` with the journal's `writeSync` failing as a full disk does, and says whether it was reached. */
async function diskFull(fn: () => void): Promise<boolean> {
  const real = fs.writeSync;
  let reached = false;
  fs.writeSync = ((): never => { reached = true; throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); }) as typeof fs.writeSync;
  syncBuiltinESMExports();
  try { fn(); } finally { fs.writeSync = real; syncBuiltinESMExports(); }
  return reached;
}

const flat = (frames: AguiEvent[][]): AguiEvent[] => frames.flat();
const markers = (frames: AguiEvent[][]) => flat(frames).filter((e) => e.type === "CUSTOM") as unknown as Array<{ value: { attemptId: string; phase: string; reason?: string } }>;
const phases = (frames: AguiEvent[][]) => markers(frames).map((m) => m.value.phase);
const brackets = (frames: AguiEvent[][]): string | undefined => {
  const b = new AguiBrackets();
  try { for (const e of flat(frames)) b.accept(e); return b.open ? "run left open" : undefined; } catch (e) { return (e as Error).message; }
};

console.log("\nthe plugin path: the hook");
{
  const h = modHook();
  await h.run(input("auto"), compacted);
  const [a, b] = h.edges();
  check("an automatic compaction relays started then completed with one attempt id and the reason auto, and the seat's parser takes both",
    h.relayed.length === 2 && a!.phase === "started" && b!.phase === "completed" && a!.attemptId === b!.attemptId && a!.reason === "auto" && b!.reason === "auto", h.relayed);
  check("the relayed frames carry neither the summary, the instructions nor a token count",
    !JSON.stringify(h.relayed).includes(SUMMARY) && !JSON.stringify(h.relayed).includes(INSTRUCTIONS) && !JSON.stringify(h.relayed).includes("190000"), h.relayed);
}
{
  const h = modHook();
  await h.run(input("auto"), async () => ({ skip: BLOCKED }));
  check("a compaction a hook vetoes (a classic PreCompact hook that blocks answers this) ends as skipped, and the skip reason is not relayed",
    JSON.stringify(h.edges().map((e) => e.phase)) === JSON.stringify(["started", "skipped"]) && !JSON.stringify(h.relayed).includes(BLOCKED), h.relayed);
}
{
  const h = modHook();
  let thrown = false;
  await h.run(input("auto"), async () => { throw new Error(`upstream said ${SUMMARY}`); }).catch(() => { thrown = true; });
  check("a compaction that throws ends as failed, rethrows, and relays no error text",
    thrown && JSON.stringify(h.edges().map((e) => e.phase)) === JSON.stringify(["started", "failed"]) && !JSON.stringify(h.relayed).includes(SUMMARY), h.relayed);
}
{
  const h = modHook();
  for (const trigger of ["manual", "plugin", "precompute"]) await h.run(input(trigger), compacted);
  await h.run(input("auto", { agentId: "agent-1" }), compacted);
  check("the other triggers and a subagent's own compaction relay nothing and still run", h.relayed.length === 0, h.relayed);
  let ran = 0;
  await h.run(input("manual"), async () => { ran += 1; return compacted(); });
  check("...and the compaction itself still runs", ran === 1);
}
{
  const h = modHook();
  let passedOn: unknown;
  await h.run(input("auto"), async (e) => { passedOn = e; return compacted(); });
  check("the hook hands the event to the next layer unchanged", JSON.stringify(passedOn) === JSON.stringify(input("auto")));
}

console.log("\nthe plugin path: the published frames");
{
  const s = await seat();
  s.prompt(); s.reply("before");
  await s.pump();
  const h = modHook();
  await h.run(input("auto"), async () => { s.edge(h.edges()[0]!); return compacted(); });
  s.edge(h.edges()[1]!);
  s.reply("after");
  await s.pump();
  await s.closeTurn();
  const labels = flat(s.frames).filter((e) => e.type !== "TEXT_MESSAGE_CONTENT").map((e) => e.type === "CUSTOM" ? (e as unknown as { value: { phase: string } }).value.phase : e.type);
  check("plugin: started then completed are published in the run, with the turn's own events around them and the run closed",
    brackets(s.frames) === undefined && phases(s.frames).join() === "started,completed" && labels[0] === "RUN_STARTED" && labels.at(-1) === "RUN_FINISHED", labels);
  check("plugin: the attempt id is the same on both and the reason is auto",
    markers(s.frames).length === 2 && markers(s.frames)[0]!.value.attemptId === markers(s.frames)[1]!.value.attemptId && markers(s.frames).every((m) => m.value.reason === "auto"), markers(s.frames));
  check("plugin: the summary, the instructions and the token counts appear nowhere in the serialized frames",
    !JSON.stringify(s.frames).includes(SUMMARY) && !JSON.stringify(s.frames).includes(INSTRUCTIONS) && !JSON.stringify(s.frames).includes("190000"));
  s.close();
}
{
  const s = await seat();
  s.prompt(); s.reply("one");
  await s.pump();
  const h = modHook();
  await h.run(input("auto"), compacted);
  await h.run(input("auto"), compacted);
  const edges = h.edges();
  edges.forEach((e) => s.edge(e));
  s.reply("two");
  await s.pump();
  await s.closeTurn();
  const ids = [...new Set(markers(s.frames).map((m) => m.value.attemptId))];
  check("plugin: two compactions in one turn publish four markers under two attempt ids",
    phases(s.frames).join() === "started,completed,started,completed" && ids.length === 2, markers(s.frames));
  s.close();
}
{
  const s = await seat();
  s.prompt(); s.reply("done");
  await s.pump();
  await s.closeTurn();
  const before = flat(s.frames).length;
  const h = modHook();
  await h.run(input("auto"), compacted);
  h.edges().forEach((e) => s.edge(e));
  await s.pump();
  const after = flat(s.frames);
  check("plugin: a compaction with no run open publishes nothing and opens no run",
    after.length === before && !after.some((e) => e.type === "CUSTOM") && after.filter((e) => e.type === "RUN_STARTED").length === 1, after.map((e) => e.type));
  s.close();
}

console.log("\nevery started has exactly one end");
{
  const rows: Array<[string, Record<string, number>]> = [];
  const tally = (frames: AguiEvent[][]): Record<string, number> => {
    const t: Record<string, number> = {};
    for (const p of phases(frames)) t[p] = (t[p] ?? 0) + 1;
    return t;
  };
  const oneEnd = (t: Record<string, number>) => t.started === 1 && (t.completed ?? 0) + (t.failed ?? 0) + (t.skipped ?? 0) === 1;

  const plugin: Array<[string, (h: ReturnType<typeof modHook>, s: Awaited<ReturnType<typeof seat>>) => Promise<void>]> = [
    ["plugin: completed", async (h) => void (await h.run(input("auto"), compacted))],
    ["plugin: failed", async (h) => void (await h.run(input("auto"), async () => { throw new Error("x"); }).catch(() => {}))],
    ["plugin: skipped by a veto, a PreCompact block included", async (h) => void (await h.run(input("auto"), async () => ({ skip: BLOCKED })))],
    ["plugin: the turn ends before the app answers", async (h) => {
      void h.run(input("auto"), () => new Promise(() => {}));
      await sleep(10);
    }],
  ];
  for (const [name, drive] of plugin) {
    const s = await seat();
    s.prompt(); s.reply("work");
    await s.pump();
    const h = modHook();
    await drive(h, s);
    h.edges().forEach((e) => s.edge(e));
    await s.pump();
    await s.closeTurn();
    rows.push([name, tally(s.frames)]);
    check(`${name}: brackets hold and the run closes`, brackets(s.frames) === undefined, brackets(s.frames));
    s.close();
  }

  const structured: Array<[string, Array<Record<string, unknown>>]> = [
    ["structured: completed", [{ status: "compacting" }, { status: null, compact_result: "success" }]],
    ["structured: failed", [{ status: "compacting" }, { status: null, compact_result: "failed", compact_error: SUMMARY }]],
    ["structured: the turn ends before any result (a skipped or interrupted compaction)", [{ status: "compacting" }]],
  ];
  for (const [name, statuses] of structured) {
    const emitted: AguiEvent[] = [];
    const r = new StructuredRunEvents("native-thread", "run-1", (f) => emitted.push(...f));
    r.start();
    for (const st of statuses) r.frame({ type: "system", subtype: "status", ...st }, false);
    r.close("success");
    const frames = [emitted];
    rows.push([name, tally(frames)]);
    check(`${name}: brackets hold and the run closes`, brackets(frames) === undefined && !JSON.stringify(emitted).includes(SUMMARY), brackets(frames));
  }
  check("Claude, both paths: every started is followed by exactly one of completed, failed or skipped (7 cases)",
    rows.length === 7 && rows.every(([, t]) => oneEnd(t)), Object.fromEntries(rows));
  check("...and the ends are the ones each case should end with",
    JSON.stringify(rows.map(([, t]) => Object.keys(t).filter((k) => k !== "started")[0])) ===
      JSON.stringify(["completed", "failed", "skipped", "skipped", "completed", "failed", "skipped"]), rows);
}


console.log("\nthe reviewed claims: overlap, restart, failure paths");
{
  // 1a. Two starts before any end, then Stop (the holder's out-of-band close).
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  s.edge({ attemptId: "compact-b", phase: "started", reason: "auto" });
  await s.pump();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, overlapping starts then Stop: each attempt ends exactly once and the run closes",
    m.join() === "started:compact-a,started:compact-b,skipped:compact-a,skipped:compact-b" && brackets(s.frames) === undefined, m);
  s.close();
}
{
  // 1a, the other half: the first attempt completes, a second is open at Stop. Nothing ends twice.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  s.edge({ attemptId: "compact-a", phase: "completed", reason: "auto" });
  s.edge({ attemptId: "compact-b", phase: "started", reason: "auto" });
  await s.pump();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, a finished attempt and an open one at Stop: the finished one is not ended again, the open one ends skipped",
    m.join() === "started:compact-a,completed:compact-a,started:compact-b,skipped:compact-b", m);
  s.close();
}
{
  // 1b, narrow rule. A started is in the log, the seat restarts, then Stop: the new mapper has no memory of it.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await s.pump();
  await s.restart();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, restart with a started in the log, then Stop: the run closes validly with that start unended (the narrow rule's allowance)",
    m.join() === "started:compact-a" && brackets(s.frames) === undefined, m);
  s.close();
}
{
  // 1b, narrow rule. A skipped was published at Stop, the seat restarted, and the app's late end lands in the next run.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await s.pump();
  await s.closeTurn();
  await s.restart();
  s.prompt(); s.reply("next turn");
  s.edge({ attemptId: "compact-a", phase: "completed", reason: "auto" });
  await s.pump();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, a skipped was published, the seat restarted, the app's late completed lands in the next run: it repeats the attempt's end (the narrow rule's allowance) and the stream stays valid",
    m.join() === "started:compact-a,skipped:compact-a,completed:compact-a" && brackets(s.frames) === undefined, m);
  s.close();
}
{
  // 1c. A journal write that fails must not turn into a claim that the compaction was skipped.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await s.pump();
  const quiet = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const broken = await diskFull(() => s.edge({ attemptId: "compact-a", phase: "completed", reason: "auto" }));
  process.stderr.write = quiet;
  await s.pump();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, the journal could not take the end of a compaction: the run closes without claiming the conversation was unchanged",
    broken && !m.includes("skipped:compact-a") && brackets(s.frames) === undefined, { broken, m });
  s.close();
}
{
  // 1c, the path that reaches the mapper: the app's end was lost, then the next prompt closes the run.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await s.pump();
  const quiet = process.stderr.write.bind(process.stderr);
  process.stderr.write = (() => true) as typeof process.stderr.write;
  const broken = await diskFull(() => s.edge({ attemptId: "compact-a", phase: "completed", reason: "auto" }));
  process.stderr.write = quiet;
  s.prompt(); s.reply("the next turn");
  await s.pump();
  await s.closeTurn();
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, the app's end was lost and the next prompt closes the run: the mapper does not claim the conversation was unchanged",
    broken && !m.includes("skipped:compact-a") && brackets(s.frames) === undefined, { broken, m });
  s.close();
}
{
  // Round 2, item 2. A StopFailure closes the run with an error terminal while a compaction is open, and
  // the next prompt arrives before the plane has read the journal: one pump over [started, prompt 2].
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await sleep(20);
  await s.failTurn("rate_limit");
  s.prompt(); s.reply("the next turn");
  const stopped = await quietly(async () => { await s.pump(); await sleep(30); await s.pump(); });
  const thrown = stopped.join("; ");
  const seen = flat(s.frames).filter((e) => e.type === "CUSTOM" || e.type === "RUN_ERROR" || e.type === "RUN_STARTED" || e.type === "RUN_FINISHED")
    .map((e) => e.type === "CUSTOM" ? `${(e as unknown as { value: { phase: string } }).value.phase}` : e.type);
  const frame = s.frames.find((f) => f.some((e) => e.type === "RUN_ERROR")) ?? [];
  const at = (t: string) => frame.find((e) => e.type === t) as unknown as { timestamp?: number } | undefined;
  check("plugin, a StopFailure with a compaction open, then the next prompt: no throw, the skipped marker precedes RUN_ERROR, and the next run opens",
    thrown === "" && seen.join() === "RUN_STARTED,started,skipped,RUN_ERROR,RUN_STARTED", { thrown, seen });
  check("plugin, the marker's timestamp is never later than the terminal's in the same frame",
    at("CUSTOM")?.timestamp !== undefined && at("RUN_ERROR")?.timestamp !== undefined && at("CUSTOM")!.timestamp! <= at("RUN_ERROR")!.timestamp!, { marker: at("CUSTOM")?.timestamp, terminal: at("RUN_ERROR")?.timestamp });
  s.close();
}
{
  // Round 2, item 4. The mod's reader reconnects while a compaction is open: the stream id rotates, the app's
  // end arrives under the old id and the shipped feed refuses it. The connector then lost that attempt, so the
  // run closes without an end for it, with its own terminal, and the loss is logged once.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  let ask1: Record<string, unknown> | undefined;
  let ask2: Record<string, unknown> | undefined;
  let refused: number | null = null;
  let first!: Awaited<ReturnType<typeof helloReader>>;
  let second!: Awaited<ReturnType<typeof helloReader>>;
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const logged = await quietly(async () => {
    feed.stream(() => {}, (edge) => s.edge(edge), () => s.feedLost());
    const route = commandSocketPath(process.pid);
    first = await helloReader(route);
    ask1 = await first.next();
    await answerFrame(route, { id: ask1?.id, op: "compaction", attemptId: "compact-a", phase: "started", reason: "auto" });
    await s.pump();
    second = await helloReader(route);
    ask2 = await second.next();
    refused = await answerFrame(route, { id: ask1?.id, op: "compaction", attemptId: "compact-a", phase: "completed", reason: "auto" });
    await sleep(30);
    await s.pump();
    await s.closeTurn();
  });
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, the reader reconnected mid-compaction and the app's end was refused under the old id: no skipped for that attempt, the run's terminal is published, and the loss is logged once",
    ask2?.id !== ask1?.id && refused === 1 && !m.includes("skipped:compact-a") && m.join() === "started:compact-a" && flat(s.frames).at(-1)?.type === "RUN_FINISHED" && logged.filter((l) => l.includes("compact-a")).length === 1,
    { m, refused, logged });
  first.kill(); second.kill(); feed.close();
  s.close();
}
{
  // Third read, (b)(i). The mod's reader reconnected while a compaction was running, and the app's real end
  // arrives under the NEW stream id. The attempt was already logged as lost: no end is made up for it, but
  // the end the app reported is published as it was reported.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  let first!: Awaited<ReturnType<typeof helloReader>>;
  let second!: Awaited<ReturnType<typeof helloReader>>;
  let accepted: number | null = null;
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const logged = await quietly(async () => {
    feed.stream(() => {}, (edge) => s.edge(edge), () => s.feedLost());
    const route = commandSocketPath(process.pid);
    first = await helloReader(route);
    const ask1 = await first.next();
    await answerFrame(route, { id: ask1?.id, op: "compaction", attemptId: "compact-a", phase: "started", reason: "auto" });
    await s.pump();
    second = await helloReader(route);
    const ask2 = await second.next();
    accepted = await answerFrame(route, { id: ask2?.id, op: "compaction", attemptId: "compact-a", phase: "completed", reason: "auto" });
    await s.pump();
    await s.closeTurn();
  });
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, the reader reconnected, and the attempt's real completed arrives under the new stream id: it is published as reported, with no skipped made up, and the log says no end will be made up",
    accepted === 0 && m.join() === "started:compact-a,completed:compact-a" && logged.filter((l) => l.includes("compact-a")).length === 1 && logged.some((l) => l.includes("made up")),
    { m, accepted, logged });
  first.kill(); second.kill(); feed.close();
  s.close();
}
{
  // Third read, (b)(ii). The hook's helper fails for the app's end while the reader stays connected, as a real
  // `command-reader.cjs answer` does when it cannot take the frame. The hook says so over the same feed, and the
  // seat counts the open attempts as lost: the run's close makes up no skipped.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  let reader!: Awaited<ReturnType<typeof helloReader>>;
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  let exits: number[] = [];
  const logged = await quietly(async () => {
    feed.stream(() => {}, (edge) => s.edge(edge), () => s.feedLost());
    const route = commandSocketPath(process.pid);
    reader = await helloReader(route);
    const ask = await reader.next();
    const hook = realHook(route, String(ask?.id));
    await hook.run(input("auto"), async () => { hook.breakNext(); return compacted(); });
    exits = hook.exits;
    await s.pump();
    await s.closeTurn();
  });
  const m = markers(s.frames).map((x) => `${x.value.phase}:${x.value.attemptId}`);
  check("plugin, the hook's helper failed for the app's end while the reader stayed connected: the open attempt is lost, never ended as skipped, and the run still closes",
    exits.join() === "0,1,0" && m.length === 1 && m[0]!.startsWith("started:") && flat(s.frames).at(-1)?.type === "RUN_FINISHED" && logged.filter((l) => l.includes("made up")).length === 1,
    { m, exits, logged });
  reader.kill(); feed.close();
  s.close();
}
{
  // Fifth round, the Claude rollover: a prompt arrives while a compaction is open, and no Stop came between. The
  // skipped marker for the run that ends rides the frame whose envelope names the NEW run, because the mapper puts
  // a prompt's close of the previous run in the same unit as its own open. This pins what a reader sees.
  const s = await seat();
  s.prompt(); s.reply("work");
  await s.pump();
  s.edge({ attemptId: "compact-a", phase: "started", reason: "auto" });
  await s.pump();
  s.prompt(); s.reply("the next turn");
  await s.pump();
  const carriers = s.frames.filter((f) => f.some((e) => e.type === "CUSTOM" && (e as unknown as { value: { phase: string } }).value.phase === "skipped"));
  const order = (carriers[0] ?? []).map((e) => e.type === "CUSTOM" ? "skipped" : e.type);
  check("claude, a prompt closes the previous run with a compaction open: the skipped marker comes before that run's RUN_FINISHED and its RUN_STARTED, in one frame (whose envelope names the new run)",
    carriers.length === 1 && order.join() === "skipped,RUN_FINISHED,RUN_STARTED,TEXT_MESSAGE_START,TEXT_MESSAGE_END" || order.slice(0, 3).join() === "skipped,RUN_FINISHED,RUN_STARTED", { order });
  s.close();
}
{
  // 1c. The structured seat past its event budget: the compaction result still arrives and is published as it was.
  const emitted: AguiEvent[] = [];
  const r = new StructuredRunEvents("native-thread", "run-1", (f) => emitted.push(...f));
  r.start();
  r.frame({ type: "system", subtype: "status", status: "compacting" }, false);
  for (let i = 0; i < 17_000; i++) r.frame({ type: "assistant", message: { id: `m${i}`, content: [] } }, false);
  r.frame({ type: "system", subtype: "status", status: null, compact_result: "success" }, false);
  r.close("success");
  const m = (emitted.filter((e) => e.type === "CUSTOM") as unknown as Array<{ value: { phase: string } }>).map((x) => x.value.phase);
  check("structured, past the event budget: the compaction's success is published as completed, never as skipped, and the run closes",
    m.join() === "started,completed" && brackets([emitted]) === undefined, m);
}
{
  // 1c. The shipped StructuredEvents with its pending pipe filled past the 8 MiB bound inside one run
  // that has a compaction open. The stream cannot hold more, so it reports its failure once and
  // publishes nothing further: the attempt and the run stay open on the wire, and nothing is claimed
  // that was not published.
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-structured-"));
  const frames: AguiEvent[][] = [];
  const ep = {
    principal: { owner: "local", actor: "seat" }, actorIsEphemeral: false, maxPayload: 1_000_000,
    assertExpectationSemantics: async () => {}, eventPayloadLimit: async () => 1_000_000,
    encodedSize: (o: unknown) => Buffer.byteLength(JSON.stringify(o)) + 100,
    multicastExpecting: async (o: { parts: Part[] }) => {
      frames.push(o.parts.flatMap((p: Part) => (p as unknown as { events?: AguiEvent[] }).events ?? []));
      return { ack: { seq: frames.length, duplicate: false } };
    },
    publishEventPayload: async () => ({ ack: { seq: 0, duplicate: false } }),
  };
  const agent = { eventPlane: { principal: () => ep.principal, events: () => ep }, waitUntilConnected: async () => {} };
  const savedRoot = process.env.COTAL_WORKSPACE_ROOT;
  process.env.COTAL_WORKSPACE_ROOT = root;
  let failedCalls = 0;
  try {
    const events = new StructuredEvents(agent as never, { space: "cc", eventPayloadsWithheld: false } as unknown as AgentConfig, "native-thread", () => { failedCalls += 1; });
    // TEXT_BYTES_MAX bounds one run to 2 MiB, so five runs queue more than the 8 MiB pipe bound before any write drains.
    const big = "x".repeat(1_900_000);
    for (let r = 0; r < 5; r++) {
      const run = events.track(`pipe-run-${r}`);
      run.start();
      if (r === 4) run.frame({ type: "system", subtype: "status", status: "compacting" }, false);
      run.frame({ type: "assistant", message: { id: `m${r}`, content: [{ type: "text", text: big }] } }, false);
      run.close("success");
    }
    await events.drain().catch(() => undefined);
    await sleep(100);
  } finally {
    if (savedRoot === undefined) delete process.env.COTAL_WORKSPACE_ROOT;
    else process.env.COTAL_WORKSPACE_ROOT = savedRoot;
  }
  check("structured, the pending pipe fills: the failure is reported once and the stream publishes nothing more, so the open attempt is not ended as skipped (its start stays without an end, which the narrow rule allows)",
    failedCalls === 1 && phases(frames).join() === "started", { failedCalls, phases: phases(frames) });
  rmSync(root, { recursive: true, force: true });
}

console.log("\nthe command feed where it cannot run");
{
  // Fifth round, point 4: `commandSocketPath` reads the user id with `process.getuid`, which Windows does not have.
  // It must answer with the platform's own refusal, not a TypeError from a missing function.
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const getuid = Object.getOwnPropertyDescriptor(process, "getuid");
  let said = "";
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    Object.defineProperty(process, "getuid", { value: undefined, configurable: true });
    try { commandSocketPath(process.pid); } catch (e) { said = (e as Error).message; }
  } finally {
    Object.defineProperty(process, "platform", platform);
    if (getuid) Object.defineProperty(process, "getuid", getuid);
  }
  check("commandSocketPath on a platform with no user id says the command feed does not run there, and does not throw a TypeError",
    said.includes("do not run on Windows") && !/not a function|undefined/.test(said), said);
}

console.log("\nthe seat's frame check");
{
  const refused = (f: Record<string, unknown>): boolean => {
    try { parseModFrame(JSON.stringify(f)); return false; } catch { return true; }
  };
  const ok = { id: "abcdefghijklmnopqrstuvwxyz", op: "compaction", attemptId: "compact-1", phase: "started", reason: "auto" };
  check("a well-formed compaction frame is taken", !refused(ok));
  check("an unknown phase, an unknown reason, an extra key, a sentence as the attempt id and a missing id are each refused",
    [{ ...ok, phase: "interrupted" }, { ...ok, reason: "plugin" }, { ...ok, summary: SUMMARY }, { ...ok, attemptId: `a ${SUMMARY}` }, { ...ok, id: "short" }].every(refused));
}

const EXPECTED = 38;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
rmSync(scratch, { recursive: true, force: true });
finish();
