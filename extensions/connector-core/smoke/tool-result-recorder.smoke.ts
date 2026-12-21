/**
 * THE §13.19 RECORDER WRITES COORDINATES AND A RESULT, AND NEVER AN ARGUMENT.
 *
 * The journal's own suite proves the storage rules. This one drives the EMITTER, which is where the
 * three decisions that can leak are actually made:
 *
 * 1. **Which calls are recorded at all.** The decision is taken at START, the only event that names
 *    the tool, and carried per call id. A recorder that decided at the result would have to read the
 *    tool's identity out of the result text, which §13.19 forbids by name.
 * 2. **Where the entry's coordinates come from.** `endpoint`, `instance` and `operation` are read
 *    out of the call's ARGUMENTS and the arguments are then dropped: §13.19.5 says the journal "MUST
 *    NOT store arguments", so a marker placed only in the arguments must appear in no entry, and the
 *    control places the same marker in the result to prove the dump can see content at all.
 * 3. **Which records a consent reaches.** A call that STARTED before the consent's frontier has no
 *    entry even when its result arrives after it (§13.19.2), and an emitter swap takes the entries
 *    and the placements with it.
 *
 * Every cell has its control in this same run, because a recorder that records NOTHING passes every
 * leak cell in the file.
 *
 * The host switch and the per-adapter cells are SOURCE-READ, and say so in their names: a real
 * adapter construction needs a connected mesh agent and a broker, which this suite has neither of.
 *
 * Run: pnpm smoke:tool-result-recorder
 */
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  eventChannel, EpEnvelopeError, parseToolResultEnvelope, TOOL_RESULT_MAX_CONTENT_BYTES,
  TOOL_RESULT_MAX_ENTRIES, TOOL_RESULT_MAX_RETENTION_MS, type Part, type ToolResultAnswer, type ToolResultEnvelope,
} from "@cotal-ai/core";
import { memorySubjectFrontier, type MemorySubjectFrontier } from "@cotal-ai/smoke-kit";
import {
  runFinished,
  runStarted,
  toolCallArgs,
  toolCallEnd,
  toolCallResult,
  toolCallStart,
  type AguiEvent,
} from "../src/agui.js";
import { AguiEmitter } from "../src/agui-emitter.js";
import {
  ToolResultRecorder, TOOL_RESULT_ARGS_MAX_BYTES, TOOL_RESULT_DROP_REASONS, type ToolResultDropReason,
} from "../src/tool-result-recorder.js";
import { ToolResultJournal } from "../src/tool-result-journal.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { EventWal } from "../src/event-wal.js";
import { createClaudeMapper, type ClaudeEntry } from "../../connector-claude-code/src/agui-map.js";

let pass = 0;
let fail = 0;
const c = (n: string, v: boolean, extra?: unknown): void => {
  if (v) {
    pass += 1;
    console.log(`  ✓ ${n}`);
    return;
  }
  fail += 1;
  console.error(`  ✗ FAIL: ${n}${extra === undefined ? "" : ` ${JSON.stringify(extra)}`}`);
};

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PRINCIPAL = { owner: "local", actor: "aaa" };
const PRINCIPAL_KEY = "local.aaa";
const SPACE = "main";
const THREAD = "thread-1";
const CONSENT = "consent-a";
/** A consent the entries below were never opened for: the reader outside every audience. */
const OUTSIDER = "consent-z";
/** An instance argument in the grammar the tool's own `instance` accepts, `[a-z0-9]{26,32}`. */
const INSTANCE = "01hzzzinstance0000000000001";
eventChannel(PRINCIPAL);

/** Placed ONLY in a call's arguments. Its appearance in any entry is the §13.19.5 leak. */
const MARK_ARGS = "SYNTHETIC-PLACEHOLDER-13-19-ARGUMENT-MARK-NOT-A-SECRET";
/** Placed in a result, so the same dump that must not see the one above provably sees this. */
const MARK_RESULT = "SYNTHETIC-PLACEHOLDER-13-19-RESULT-MARK-NOT-A-SECRET";
/** The bare Cotal tool name as a real MCP server presents it (§13.19: the bare name decides). */
const INVOKE = "mcp__cotal__cotal_invoke";
const DESCRIBE = "mcp__cotal__cotal_describe";
/** What this suite expects the recorder's argument bound to be, stated independently of it. */
const ARGS_BOUND = 4 * TOOL_RESULT_MAX_CONTENT_BYTES;

class FakeEndpoint {
  readonly principal = PRINCIPAL;
  readonly actorIsEphemeral = false;
  maxPayload = 65536;
  publishes: { parts: Part[] }[] = [];
  /** The sequence the shared subject already stands at. A restart's endpoint continues the stream
   *  rather than starting it again, because the subject frontier only ever moves forward. */
  constructor(private readonly startSeq = 0) {}
  async assertExpectationSemantics(): Promise<void> {}
  encodedSize(o: { channel: string; parts: Part[]; id: string; expectedLastSubjectSeq: number }): number {
    return Buffer.byteLength(JSON.stringify(o), "utf8") + 64;
  }
  async multicastExpecting(o: { channel: string; parts: Part[] }): Promise<{ ack: { seq: number; duplicate: boolean } }> {
    this.publishes.push({ parts: o.parts });
    return { ack: { seq: this.startSeq + this.publishes.length, duplicate: false } };
  }
}

/** One source record as a tiny script of the events a harness's mapper would produce for it. */
interface Rec {
  run: string;
  open?: boolean;
  start?: { id: string; name: string };
  args?: { id: string; delta: string };
  end?: string;
  result?: { id: string; content: string; error?: boolean };
  close?: boolean;
}

const mapper = (r: Rec) => {
  const events: AguiEvent[] = [];
  if (r.open === true) events.push(runStarted({ threadId: THREAD, runId: r.run, timestamp: 1 }));
  if (r.start) events.push(toolCallStart({ toolCallId: r.start.id, toolCallName: r.start.name, timestamp: 2 }));
  if (r.args) events.push(toolCallArgs({ toolCallId: r.args.id, delta: r.args.delta, timestamp: 3 }));
  if (r.end !== undefined) events.push(toolCallEnd({ toolCallId: r.end, timestamp: 4 }));
  if (r.result)
    events.push(
      toolCallResult({
        messageId: `${r.result.id}#m`,
        toolCallId: r.result.id,
        content: r.result.content,
        timestamp: 5,
        ...(r.result.error === true ? { cotal: { isError: true } } : {}),
      }),
    );
  if (r.close === true) events.push(runFinished({ threadId: THREAD, runId: r.run, timestamp: 6 }));
  return { runId: r.run, events };
};

/** A whole call in one record: START, its arguments, END and its result. */
const call = (id: string, name: string, args: unknown, result: string, error?: boolean): Rec[] => [
  { run: `run-${id}`, open: true, start: { id, name }, args: { id, delta: JSON.stringify(args) }, end: id, result: { id, content: result, ...(error === true ? { error } : {}) }, close: true },
];

const dir = mkdtempSync(join(tmpdir(), "tool-result-recorder-"));

const fresh = async (name: string, o?: { record?: boolean; frontier?: MemorySubjectFrontier }) => {
  const d = join(dir, name);
  mkdirSync(d, { recursive: true });
  const src = join(d, "session.jsonl");
  const walPath = join(d, "wal.json");
  writeFileSync(src, "");
  const wal = await EventWal.open(walPath, { space: SPACE, threadId: THREAD, principal: PRINCIPAL_KEY, subjectMayExist: false });
  const source = new JsonlFileSource<Rec>(src);
  const subjectFrontier = o?.frontier ?? memorySubjectFrontier();
  const ep = new FakeEndpoint();
  const em = await AguiEmitter.start({ endpoint: ep, wal, subjectFrontier, source, map: mapper, recordToolResults: o?.record !== false });
  // Fix the adopt point on the EMPTY source, as the frontier suite does: a first pump over records
  // that already exist adopts from the end and reads none of them.
  await em.pump();
  return { d, src, walPath, source, em, ep, subjectFrontier };
};

/**
 * Pump, answering the error instead of throwing.
 *
 * A pump that throws after the records were classified and before the frames froze leaves the
 * cursor where it was, so the NEXT pump reads those records again. That re-read is what the two
 * cells below are about, and `packUnits` refusing an oversized unit is the way they reach it: it
 * fails after `classifyToolEvents` and `placeFrontiers` have run over the whole read, before any
 * publish, and leaves no pending frame behind to recover.
 */
const pumpError = async (em: { pump(): Promise<unknown> }): Promise<string> => {
  try {
    await em.pump();
    return "";
  } catch (e) {
    return (e as Error).message;
  }
};

/** Reopen the same log and start a second emitter over it: one process's restart, or a swap. */
const restart = async (f: { walPath: string; source: JsonlFileSource<Rec>; subjectFrontier: MemorySubjectFrontier }) => {
  const wal = await EventWal.open(f.walPath, { space: SPACE, threadId: THREAD, principal: PRINCIPAL_KEY, subjectMayExist: true });
  return AguiEmitter.start({ endpoint: new FakeEndpoint(f.subjectFrontier.tip), wal, subjectFrontier: f.subjectFrontier, source: f.source, map: mapper, recordToolResults: true });
};

const append = (path: string, ...recs: Rec[]): void => {
  appendFileSync(path, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
};

const bytes = (text: string): number => new TextEncoder().encode(text).length;

/**
 * The envelope an entry holds, read through core's own parser.
 *
 * Every cell that looks inside an entry goes through this, so each one also asserts that what the
 * recorder wrote is a document the shared reader accepts: the six members, the right types, and a
 * `resultBytes` that agrees with the stored text. A refusal is reported as its own failing cell
 * rather than swallowed into an undefined that some later assertion blames.
 */
const envelopeOf = (answer: { state: string; content?: string }): ToolResultEnvelope | undefined => {
  if (answer.state !== "available" || answer.content === undefined) return undefined;
  try {
    return parseToolResultEnvelope(answer.content);
  } catch (e) {
    c("an envelope the recorder wrote is refused by core's parser", false, String(e));
    return undefined;
  }
};

/** The coordinates every direct-construction cell below calls with, as the tool's own arguments. */
const COORDINATES = JSON.stringify({ endpoint: "com.example.orders", command: "list" });

/**
 * Drive one whole call through a recorder of its own, outside the emitter.
 *
 * The bound, the pending map and the drop counters belong to the recorder, so a cell about any of
 * them needs no pump, no WAL and no frontier: the eligible set is handed in directly. `args` is the
 * raw ARGS delta, so a cell can hand over text that does not parse.
 */
const recordOne = (journal: ToolResultJournal, id: string, result: string, args: string = COORDINATES, tool: string = INVOKE) => {
  const recorder = new ToolResultRecorder({ threadId: THREAD, journal });
  recorder.observe(
    [
      toolCallStart({ toolCallId: id, toolCallName: tool, timestamp: 2 }),
      toolCallArgs({ toolCallId: id, delta: args, timestamp: 3 }),
      toolCallEnd({ toolCallId: id, timestamp: 4 }),
      toolCallResult({ messageId: `${id}#m`, toolCallId: id, content: result, timestamp: 5 }),
    ],
    `cursor-${id}`,
    () => [CONSENT],
  );
  return { recorder, answer: recorder.read({ threadId: THREAD, toolCallId: id, consentIds: [CONSENT] }) };
};

/** Every drop reason except `expected`, summed: a cell naming one reason also asserts the rest. */
const otherDrops = (recorder: ToolResultRecorder, expected: ToolResultDropReason): number =>
  TOOL_RESULT_DROP_REASONS.filter((reason) => reason !== expected).reduce((sum, reason) => sum + recorder.drops[reason], 0);

/**
 * What one `AguiEmitter.start` call site does with `recordToolResults`.
 *
 * `absent` is the option not being passed, which is what the unsupported adapters must do; passing
 * it as anything this reader cannot resolve to the `true` literal is `unreadable`, including a
 * `false` literal. That is deliberate: the rule for those adapters is that the option is not
 * passed, so a start that passes it is a decision for a person to make rather than one a reader
 * guesses at.
 */
type StartVerdict = "on" | "absent" | "unreadable";

/**
 * Every `AguiEmitter.start(...)` in one source, in order, and what each does with the option.
 *
 * The parser is TypeScript's own, so a mention inside a comment, a string or a type is not a call
 * site, and a call site is found whatever surrounds it. `required-arg-seam.smoke.ts` reads its own
 * population the same way and for the same reason: its first two cuts scanned text and ordinary
 * code defeated both.
 */
const emitterStarts = (source: string, fileName: string): StartVerdict[] => {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const verdicts: StartVerdict[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "start" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "AguiEmitter"
    ) {
      verdicts.push(startVerdict(node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return verdicts;
};

/**
 * One start's verdict, read off its options argument in source order.
 *
 * Source order is what makes a spread answerable at all: a property after a spread overrides it, so
 * a spread leaves the verdict unreadable only until a later `recordToolResults: true` settles it,
 * and a spread AFTER that property unsettles it again. Anything that is not an object literal here
 * is a variable this reader cannot follow.
 */
const startVerdict = (options: ts.Expression | undefined): StartVerdict => {
  if (options === undefined) return "absent";
  if (!ts.isObjectLiteralExpression(options)) return "unreadable";
  let verdict: StartVerdict = "absent";
  for (const property of options.properties) {
    if (ts.isSpreadAssignment(property)) {
      verdict = "unreadable";
      continue;
    }
    if (property.name === undefined) continue;
    if (ts.isComputedPropertyName(property.name)) {
      if (!ts.isStringLiteral(property.name.expression)) verdict = "unreadable";
      else if (property.name.expression.text === "recordToolResults") verdict = optionVerdict(property);
      continue;
    }
    if (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)) continue;
    if (property.name.text === "recordToolResults") verdict = optionVerdict(property);
  }
  return verdict;
};

/** The option's own value: `on` for the `true` literal, and unreadable for every other form. */
const optionVerdict = (property: ts.ObjectLiteralElementLike): StartVerdict =>
  ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.TrueKeyword ? "on" : "unreadable";

/** The rule for an adapter that must record: it starts at least one emitter and every start is on. */
const allOn = (verdicts: readonly StartVerdict[]): boolean => verdicts.length > 0 && verdicts.every((v) => v === "on");

/** The rule for an adapter that must not: it starts at least one emitter and no start is passed
 *  the option in any form. */
const noneCarry = (verdicts: readonly StartVerdict[]): boolean => verdicts.length > 0 && verdicts.every((v) => v === "absent");

const block = async (name: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
  } catch (e) {
    c(`${name} (block crashed)`, false, String(e));
  }
};

try {
  // ── 1.1 AN INVOKE AFTER A FRONTIER IS ONE ENTRY HOLDING THE ENVELOPE ───────────────────────────
  await block("1.1", async () => {
    const { src, source, em } = await fresh("1-1-recorded");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(src, ...call("t-1", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await em.pump();
    const answer = em.readToolResult({ threadId: THREAD, toolCallId: "t-1", consentIds: [CONSENT] });
    c("1.1 an invoke after the frontier is available to the consent", answer.state === "available", answer.state);
    const env = envelopeOf(answer);
    c("1.1 the entry's content parses as the envelope", env !== undefined);
    c("1.1 the envelope names the endpoint from the arguments", env?.endpoint === "com.example.orders", env?.endpoint);
    c("1.1 the envelope names the operation from the arguments", env?.operation === "list", env?.operation);
    c("1.1 an unpinned call records a null instance", env?.instance === null, env?.instance);
    c("1.1 the envelope carries the result", env?.result === MARK_RESULT);
    c("1.1 the envelope reports the result's byte count", env?.resultBytes === bytes(MARK_RESULT), env?.resultBytes);
    c("1.1 a result inside the limit is not truncated", env?.resultTruncated === false);
    c(
      "1.1 the envelope holds these six fields and nothing else",
      env !== undefined && Object.keys(env).sort().join(",") === "endpoint,instance,operation,result,resultBytes,resultTruncated",
      env === undefined ? undefined : Object.keys(env),
    );

    // CONTROL A: the same call with NO consent placed. Nothing is eligible, so nothing is recorded.
    const none = await fresh("1-1-no-consent");
    append(none.src, ...call("t-1", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await none.em.pump();
    const noneAnswer = none.em.readToolResult({ threadId: THREAD, toolCallId: "t-1", consentIds: [CONSENT] });
    c("1.1 CONTROL with no consent the same call records nothing", noneAnswer.state === "missing", noneAnswer.state);

    // CONTROL B: another tool, with the consent in place. Only §13.19's two tools are recorded.
    const other = await fresh("1-1-other-tool");
    other.em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await other.source.end()), generation: () => 1 });
    append(other.src, ...call("t-bash", "Bash", { command: "ls" }, MARK_RESULT));
    await other.em.pump();
    const otherAnswer = other.em.readToolResult({ threadId: THREAD, toolCallId: "t-bash", consentIds: [CONSENT] });
    c("1.1 CONTROL a Bash call with a consent records nothing", otherAnswer.state === "missing", otherAnswer.state);
  });

  // ── 1.2 A MARK IN THE ARGUMENTS REACHES NO ENTRY ───────────────────────────────────────────────
  await block("1.2", async () => {
    const { src, source, em } = await fresh("1-2-arguments");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(src, ...call("t-2", INVOKE, { endpoint: "com.example.orders", command: "list", args: { note: MARK_ARGS } }, "ok"));
    await em.pump();
    const answer = em.readToolResult({ threadId: THREAD, toolCallId: "t-2", consentIds: [CONSENT] });
    c("1.2 the call was recorded, so the dump is not empty", answer.state === "available", answer.state);
    c("1.2 the argument mark appears nowhere in the entry", !JSON.stringify(answer).includes(MARK_ARGS));
    c("1.2 no `args` key rode along into the envelope", envelopeOf(answer)?.result === "ok");

    // CONTROL: the same mark in the RESULT does appear, so the assertion above is reading content.
    const inResult = await fresh("1-2-result");
    inResult.em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await inResult.source.end()), generation: () => 1 });
    append(inResult.src, ...call("t-2", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_ARGS));
    await inResult.em.pump();
    const resultAnswer = inResult.em.readToolResult({ threadId: THREAD, toolCallId: "t-2", consentIds: [CONSENT] });
    c("1.2 CONTROL the same mark placed in the RESULT is visible in the entry", JSON.stringify(resultAnswer).includes(MARK_ARGS), resultAnswer.state);
  });

  // ── 1.3 AN ARGS EVENT CHANGES NO ENTRY; THE RESULT SETS ITS CONTENT ────────────────────────────
  await block("1.3", async () => {
    const { src, source, em } = await fresh("1-3-args");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      { run: "run-3", open: true, start: { id: "t-3", name: INVOKE } },
      { run: "run-3", args: { id: "t-3", delta: JSON.stringify({ endpoint: "com.example.orders", command: "list" }) } },
    );
    await em.pump();
    const mid = em.readToolResult({ threadId: THREAD, toolCallId: "t-3", consentIds: [CONSENT] });
    c("1.3 after START and ARGS the entry is pending", mid.state === "pending", mid.state);
    c("1.3 an ARGS event set no content", !("content" in mid));

    // CONTROL: the RESULT, and only the RESULT, sets the content.
    append(src, { run: "run-3", end: "t-3", result: { id: "t-3", content: MARK_RESULT }, close: true });
    await em.pump();
    const after = em.readToolResult({ threadId: THREAD, toolCallId: "t-3", consentIds: [CONSENT] });
    c("1.3 CONTROL the RESULT sets the content", after.state === "available" && envelopeOf(after)?.result === MARK_RESULT, after.state);
  });

  // ── 1.4 ARGUMENTS THAT DO NOT PARSE, OR NAME NO ENDPOINT, RECORD NOTHING ───────────────────────
  await block("1.4", async () => {
    const { src, source, em } = await fresh("1-4-arguments");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      { run: "run-4a", open: true, start: { id: "t-bad", name: INVOKE }, args: { id: "t-bad", delta: "{not json" }, end: "t-bad", result: { id: "t-bad", content: MARK_RESULT }, close: true },
      { run: "run-4b", open: true, start: { id: "t-noep", name: INVOKE }, args: { id: "t-noep", delta: JSON.stringify({ command: "list" }) }, end: "t-noep", result: { id: "t-noep", content: MARK_RESULT }, close: true },
      ...call("t-good", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT),
    );
    await em.pump();
    const bad = em.readToolResult({ threadId: THREAD, toolCallId: "t-bad", consentIds: [CONSENT] });
    const noEndpoint = em.readToolResult({ threadId: THREAD, toolCallId: "t-noep", consentIds: [CONSENT] });
    c("1.4 arguments that do not parse record no result", bad.state === "missing" && !("content" in bad), bad);
    c("1.4 the unparsed arguments reached no entry", !JSON.stringify(bad).includes(MARK_RESULT));
    c("1.4 arguments naming no endpoint record no result", noEndpoint.state === "missing" && !("content" in noEndpoint), noEndpoint);
    c("1.4 the endpointless call's result reached no entry", !JSON.stringify(noEndpoint).includes(MARK_RESULT));

    // CONTROL: well-formed arguments in the SAME run of the same emitter do record.
    const good = em.readToolResult({ threadId: THREAD, toolCallId: "t-good", consentIds: [CONSENT] });
    c("1.4 CONTROL well-formed arguments record the result", good.state === "available" && envelopeOf(good)?.result === MARK_RESULT, good.state);
  });

  // ── 1.5 A CALL THAT STARTED BEFORE THE FRONTIER HAS NO ENTRY ───────────────────────────────────
  await block("1.5", async () => {
    const { src, source, em } = await fresh("1-5-frontier");
    // The call STARTS before the consent is verified, and its result arrives long after.
    append(src, { run: "run-5", open: true, start: { id: "t-early", name: INVOKE }, args: { id: "t-early", delta: JSON.stringify({ endpoint: "com.example.orders", command: "list" }) } });
    await em.pump();
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      { run: "run-5", end: "t-early", result: { id: "t-early", content: MARK_RESULT } },
      { run: "run-5", start: { id: "t-late", name: INVOKE }, args: { id: "t-late", delta: JSON.stringify({ endpoint: "com.example.orders", command: "list" }) }, end: "t-late", result: { id: "t-late", content: MARK_RESULT }, close: true },
    );
    await em.pump();
    const early = em.readToolResult({ threadId: THREAD, toolCallId: "t-early", consentIds: [CONSENT] });
    c("1.5 a call started before the frontier has no entry", early.state === "missing", early.state);
    c("1.5 its result, which arrived after the frontier, reached no entry", !JSON.stringify(early).includes(MARK_RESULT));

    // CONTROL: the call that started AFTER the frontier, in the same read, does have one.
    const late = em.readToolResult({ threadId: THREAD, toolCallId: "t-late", consentIds: [CONSENT] });
    c("1.5 CONTROL a call started after the frontier has an entry", late.state === "available", late.state);
  });

  // ── 1.6 DESCRIBE HAS NO OPERATION, AND A PIN IS RECORDED AS GIVEN ──────────────────────────────
  await block("1.6", async () => {
    const { src, source, em } = await fresh("1-6-coordinates");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      ...call("t-desc", DESCRIBE, { endpoint: "com.example.orders" }, "ok"),
      ...call("t-pinned", INVOKE, { endpoint: "com.example.orders", instance: "01hzzzinstance0000000000001", command: "list" }, "ok"),
      ...call("t-free", INVOKE, { endpoint: "com.example.orders", command: "list" }, "ok"),
    );
    await em.pump();
    const desc = envelopeOf(em.readToolResult({ threadId: THREAD, toolCallId: "t-desc", consentIds: [CONSENT] }));
    c("1.6 describe records a null operation", desc?.operation === null, desc?.operation);
    c("1.6 describe still records its endpoint", desc?.endpoint === "com.example.orders", desc?.endpoint);
    const pinned = envelopeOf(em.readToolResult({ threadId: THREAD, toolCallId: "t-pinned", consentIds: [CONSENT] }));
    c("1.6 CONTROL a pinned invoke records the instance the caller pinned", pinned?.instance === "01hzzzinstance0000000000001", pinned?.instance);
    const free = envelopeOf(em.readToolResult({ threadId: THREAD, toolCallId: "t-free", consentIds: [CONSENT] }));
    c("1.6 an unpinned invoke records a null instance", free?.instance === null, free?.instance);
    c("1.6 the unpinned invoke still records its operation", free?.operation === "list", free?.operation);
  });

  // ── 1.7 AN OVERSIZED RESULT IS CUT IN THE ENVELOPE, NOT THROUGH IT ─────────────────────────────
  await block("1.7", async () => {
    const { src, source, em } = await fresh("1-7-size");
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    // Every character is 4 bytes, so a byte-exact cut at the limit necessarily lands inside one.
    const wide = "😀".repeat(TOOL_RESULT_MAX_CONTENT_BYTES);
    append(src, ...call("t-big", INVOKE, { endpoint: "com.example.orders", command: "list" }, wide));
    append(src, ...call("t-small", INVOKE, { endpoint: "com.example.orders", command: "list" }, "😀 small"));
    await em.pump();
    const answer = em.readToolResult({ threadId: THREAD, toolCallId: "t-big", consentIds: [CONSENT] });
    const env = envelopeOf(answer);
    c("1.7 an oversized result still yields an envelope that PARSES", env !== undefined, answer.state);
    c("1.7 it is flagged truncated", env?.resultTruncated === true);
    c("1.7 resultBytes is the FULL original size", env?.resultBytes === bytes(wide), { got: env?.resultBytes, want: bytes(wide) });
    c(
      "1.7 the whole stored document is within the byte limit",
      answer.state === "available" && bytes(answer.content) <= TOOL_RESULT_MAX_CONTENT_BYTES,
      answer.state === "available" ? bytes(answer.content) : undefined,
    );
    c("1.7 the journal did not have to cut the document itself", answer.state === "available" && answer.truncated === false);
    c("1.7 the stored result is a prefix of the original", env !== undefined && wide.startsWith(env.result));
    c("1.7 no character was split into replacement junk", env !== undefined && !env.result.includes("�"));
    c(
      "1.7 the stored text is valid UTF-8 with no lone surrogate",
      env !== undefined && /^(?:😀)+$/.test(env.result) && env.result.length > 0,
      env === undefined ? undefined : env.result.length,
    );

    // CONTROL: a small result is stored whole and says so.
    let parsed = "";
    try {
      parseToolResultEnvelope(answer.state === "available" ? answer.content : "");
    } catch (e) {
      parsed = String(e);
    }
    c("1.7 the shortened envelope round-trips through core's parser", parsed === "", parsed);
    const small = envelopeOf(em.readToolResult({ threadId: THREAD, toolCallId: "t-small", consentIds: [CONSENT] }));
    c("1.7 CONTROL a small result is not truncated", small?.resultTruncated === false && small?.result === "😀 small", small?.result);
    c("1.7 CONTROL its resultBytes is its own byte length", small?.resultBytes === bytes("😀 small"), small?.resultBytes);
  });

  // ── 1.8 AN UNARMED EMITTER REFUSES THE FRONTIER AS failed-precondition ─────────────────────────
  await block("1.8", async () => {
    const off = await fresh("1-8-unarmed", { record: false });
    let refusal: unknown;
    try {
      off.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await off.source.end()), generation: () => 1 });
    } catch (e) {
      refusal = e;
    }
    c("1.8 an unarmed emitter refuses the frontier", refusal instanceof EpEnvelopeError, String(refusal));
    c("1.8 the refusal code is failed-precondition", refusal instanceof EpEnvelopeError && refusal.code === "failed-precondition", refusal instanceof EpEnvelopeError ? refusal.code : undefined);
    c("1.8 the refusal says the effect did not run", refusal instanceof EpEnvelopeError && refusal.outcome === "not-executed");
    c("1.8 nothing was queued by the refused placement", off.em.waitingFrontiers === 0, off.em.waitingFrontiers);

    // CONTROL: the same placement on an armed emitter is accepted and placed.
    const on = await fresh("1-8-armed");
    on.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await on.source.end()), generation: () => 1 });
    c("1.8 CONTROL an armed emitter queues the frontier", on.em.waitingFrontiers === 1, on.em.waitingFrontiers);
    append(on.src, ...call("t-8", INVOKE, { endpoint: "com.example.orders", command: "list" }, "ok"));
    await on.em.pump();
    c("1.8 CONTROL the pump places it", on.em.waitingFrontiers === 0 && on.em.eligibleAt(0).includes(CONSENT), on.em.eligibleAt(0));
    c(
      "1.8 CONTROL and the call it admits is recorded",
      on.em.readToolResult({ threadId: THREAD, toolCallId: "t-8", consentIds: [CONSENT] }).state === "available",
    );
  });

  // ── 1.9 AN EMITTER SWAP TAKES THE CONSENT AND ITS ENTRIES WITH IT ──────────────────────────────
  await block("1.9", async () => {
    const f = await fresh("1-9-swap");
    f.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await f.source.end()), generation: () => 1 });
    append(f.src, ...call("t-9", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await f.em.pump();
    // CONTROL: with no swap, the entry reads available on the emitter that recorded it.
    c(
      "1.9 CONTROL with no swap the entry reads available",
      f.em.readToolResult({ threadId: THREAD, toolCallId: "t-9", consentIds: [CONSENT] }).state === "available",
    );

    const next = await restart(f);
    const swapped = next.readToolResult({ threadId: THREAD, toolCallId: "t-9", consentIds: [CONSENT] });
    c("1.9 after the swap the old entry is gone", swapped.state === "missing", swapped.state);
    c("1.9 the swapped-in emitter holds none of its content", !JSON.stringify(swapped).includes(MARK_RESULT));
    // The consent is revoked, not merely entry-less: the new emitter grants it no eligibility, so a
    // call it would have admitted records nothing until a frontier is placed again.
    append(f.src, ...call("t-9b", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await next.pump();
    c("1.9 the swapped-in emitter admits no record for the old consent", next.eligibleAt(0).length === 0, next.eligibleAt(0));
    c(
      "1.9 so a later call records nothing for it either",
      next.readToolResult({ threadId: THREAD, toolCallId: "t-9b", consentIds: [CONSENT] }).state === "missing",
    );

    // An explicit revoke on a live emitter does the same thing in place.
    const live = await fresh("1-9-revoke");
    live.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await live.source.end()), generation: () => 1 });
    append(live.src, ...call("t-9c", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await live.em.pump();
    c("1.9 the revoke deletes the entry it empties", live.em.revokeToolResultConsent(CONSENT) === 1);
    c(
      "1.9 the revoked consent reads missing",
      live.em.readToolResult({ threadId: THREAD, toolCallId: "t-9c", consentIds: [CONSENT] }).state === "missing",
    );
    append(live.src, ...call("t-9d", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await live.em.pump();
    c("1.9 and the revoke forgot its placement, so no later record is eligible", live.em.eligibleAt(0).length === 0, live.em.eligibleAt(0));
  });

  // ── 1.10 A FRESH JOURNAL AFTER A RESTART ANSWERS missing, NOT AN ERROR ─────────────────────────
  await block("1.10", async () => {
    const f = await fresh("1-10-restart");
    f.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await f.source.end()), generation: () => 1 });
    append(f.src, ...call("t-10", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await f.em.pump();
    // CONTROL: before the restart the same read is available.
    c(
      "1.10 CONTROL before the restart the read is available",
      f.em.readToolResult({ threadId: THREAD, toolCallId: "t-10", consentIds: [CONSENT] }).state === "available",
    );

    const next = await restart(f);
    let threw: unknown;
    let answer: { state: string } | undefined;
    try {
      answer = next.readToolResult({ threadId: THREAD, toolCallId: "t-10", consentIds: [CONSENT] });
    } catch (e) {
      threw = e;
    }
    c("1.10 the read after a restart does not throw", threw === undefined, String(threw));
    c("1.10 it answers the defined not-held state, missing", answer?.state === "missing", answer?.state);
  });

  // ── 2.1 A RE-READ MUST NOT MAKE A PRE-FRONTIER CALL ELIGIBLE ───────────────────────────────────
  // The leak: a frontier placed at index `before` inside one read, and then treated as covering
  // EVERY record of the next read. That is only true once the committed cursor is at or past `P`.
  // A pump that threw leaves the cursor behind `P`, so the next read holds the records in front of
  // `P` again, and a START the first pass correctly refused becomes eligible on the second.
  await block("2.1", async () => {
    const { src, source, em, ep } = await fresh("2-1-reread");
    append(src, ...call("t-before", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    const P = await source.end();
    em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(P), generation: () => 1 });
    append(src, ...call("t-after", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    // One read now holds a call in front of `P` and a call behind it. Refuse the batch after it is
    // classified and before it is published.
    ep.maxPayload = 200;
    const first = await pumpError(em);
    c("2.1 the first pump was refused after classification and before any publish", first.includes("does not fit in one frame"), first);
    c("2.1 the refused pump published nothing", ep.publishes.length === 0, ep.publishes.length);
    ep.maxPayload = 65536;
    const second = await pumpError(em);
    c("2.1 the re-read pump succeeds", second === "", second);
    const before = em.readToolResult({ threadId: THREAD, toolCallId: "t-before", consentIds: [CONSENT] });
    c("2.1 the call that started before the frontier has NO entry after the re-read", before.state === "missing", before.state);
    c("2.1 its result reached no entry", !JSON.stringify(before).includes(MARK_RESULT));
    c(
      "2.1 the call that started after the frontier is still recorded",
      em.readToolResult({ threadId: THREAD, toolCallId: "t-after", consentIds: [CONSENT] }).state === "available",
    );

    // CONTROL: the identical script with no refused pump gives the same two answers.
    const ok = await fresh("2-1-control");
    append(ok.src, ...call("t-before", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    ok.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await ok.source.end()), generation: () => 1 });
    append(ok.src, ...call("t-after", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await ok.em.pump();
    c(
      "2.1 CONTROL with no refused pump the pre-frontier call has no entry",
      ok.em.readToolResult({ threadId: THREAD, toolCallId: "t-before", consentIds: [CONSENT] }).state === "missing",
    );
    c(
      "2.1 CONTROL and the post-frontier call is recorded",
      ok.em.readToolResult({ threadId: THREAD, toolCallId: "t-after", consentIds: [CONSENT] }).state === "available",
    );
  });

  // ── 2.2 THE SAME, WHERE THE BATCH IS REFUSED BY BRACKET VALIDATION ─────────────────────────────
  // The other pre-publish refusal: a vocabulary violation in the batch. Every pump then throws, and
  // the entries the classification left behind are all there is to read.
  await block("2.2", async () => {
    const { src, source, em } = await fresh("2-2-brackets");
    append(src, ...call("t-before", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      ...call("t-after", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT),
      // A tool call END for a call nothing opened: the bracket machine refuses the batch.
      { run: "run-bad", open: true, end: "never-started", close: true },
    );
    const first = await pumpError(em);
    c("2.2 the batch is refused by validation", first.length > 0, first);
    const second = await pumpError(em);
    c("2.2 the re-read is refused the same way", second.length > 0, second);
    const before = em.readToolResult({ threadId: THREAD, toolCallId: "t-before", consentIds: [CONSENT] });
    c("2.2 the pre-frontier call still has no entry", before.state === "missing", before.state);
    c(
      "2.2 CONTROL the post-frontier call of the same batch is recorded",
      em.readToolResult({ threadId: THREAD, toolCallId: "t-after", consentIds: [CONSENT] }).state === "available",
    );
  });

  // ── 2.3 A RE-READ MUST NOT CHANGE WHAT IS RECORDED ─────────────────────────────────────────────
  // The loss: the arguments of a call whose START and ARGS were seen twice are appended twice, the
  // doubled text does not parse, and an eligible call records nothing.
  await block("2.3", async () => {
    const { src, source, em, ep } = await fresh("2-3-reread-args");
    em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(
      src,
      { run: "run-23", open: true, start: { id: "t-23", name: INVOKE } },
      { run: "run-23", args: { id: "t-23", delta: JSON.stringify({ endpoint: "com.example.orders", command: "list" }) } },
    );
    ep.maxPayload = 200;
    const first = await pumpError(em);
    c("2.3 the first pump over START and ARGS is refused", first.includes("does not fit in one frame"), first);
    ep.maxPayload = 65536;
    c("2.3 the re-read pump succeeds", (await pumpError(em)) === "", "threw");
    append(src, { run: "run-23", end: "t-23", result: { id: "t-23", content: MARK_RESULT }, close: true });
    await em.pump();
    const answer = em.readToolResult({ threadId: THREAD, toolCallId: "t-23", consentIds: [CONSENT] });
    const env = envelopeOf(answer);
    c("2.3 the re-read call is still recorded", answer.state === "available", answer.state);
    c("2.3 its coordinates survived the re-read", env?.endpoint === "com.example.orders" && env?.operation === "list", env);
    c("2.3 its result is stored once", env?.result === MARK_RESULT, env?.result);

    // CONTROL: the identical script with no refused pump.
    const ok = await fresh("2-3-control");
    ok.em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await ok.source.end()), generation: () => 1 });
    append(
      ok.src,
      { run: "run-23", open: true, start: { id: "t-23", name: INVOKE } },
      { run: "run-23", args: { id: "t-23", delta: JSON.stringify({ endpoint: "com.example.orders", command: "list" }) } },
    );
    await ok.em.pump();
    append(ok.src, { run: "run-23", end: "t-23", result: { id: "t-23", content: MARK_RESULT }, close: true });
    await ok.em.pump();
    const control = envelopeOf(ok.em.readToolResult({ threadId: THREAD, toolCallId: "t-23", consentIds: [CONSENT] }));
    c("2.3 CONTROL with no re-read the same entry is recorded", control?.endpoint === "com.example.orders" && control?.result === MARK_RESULT, control);
  });

  // ── 2.4 A WHOLE CALL SEEN TWICE IS RECORDED ONCE AND UNCHANGED ─────────────────────────────────
  await block("2.4", async () => {
    const { src, source, em, ep } = await fresh("2-4-reread-whole");
    em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(src, ...call("t-24", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    ep.maxPayload = 200;
    c("2.4 the first pump over the whole call is refused", (await pumpError(em)).includes("does not fit in one frame"));
    const firstRead = em.readToolResult({ threadId: THREAD, toolCallId: "t-24", consentIds: [CONSENT] });
    c("2.4 the refused pass still recorded the call", firstRead.state === "available", firstRead.state);
    ep.maxPayload = 65536;
    c("2.4 the re-read pump succeeds", (await pumpError(em)) === "", "threw");
    const second = em.readToolResult({ threadId: THREAD, toolCallId: "t-24", consentIds: [CONSENT] });
    c(
      "2.4 the entry's content is unchanged by the re-read",
      firstRead.state === "available" && second.state === "available" && second.content === firstRead.content,
      second.state,
    );
    c(
      "2.4 the capture was not taken a second time",
      firstRead.state === "available" && second.state === "available" && second.capturedAt === firstRead.capturedAt,
    );
    c(
      "2.4 CONTROL its audience did not grow: another consent still cannot read it",
      em.readToolResult({ threadId: THREAD, toolCallId: "t-24", consentIds: ["consent-other"] }).state === "not-shared",
    );
  });

  // ── 2.5 AN ARGUMENT STREAM PAST THE BOUND RECORDS NOTHING ──────────────────────────────────────
  await block("2.5", async () => {
    const { src, source, em } = await fresh("2-5-arg-bound");
    em.placeToolResultFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    const over = { endpoint: "com.example.orders", command: "list", args: { pad: "x".repeat(ARGS_BOUND) } };
    const under = { endpoint: "com.example.orders", command: "list", args: { pad: "x".repeat(1024) } };
    append(
      src,
      ...call("t-over", INVOKE, over, MARK_RESULT),
      ...call("t-under", INVOKE, under, MARK_RESULT),
    );
    c("2.5 the shipped bound is four times the content bound", TOOL_RESULT_ARGS_MAX_BYTES === ARGS_BOUND, TOOL_RESULT_ARGS_MAX_BYTES);
    await em.pump();
    const big = em.readToolResult({ threadId: THREAD, toolCallId: "t-over", consentIds: [CONSENT] });
    c("2.5 an argument stream past the bound records no result", big.state === "missing" && !("content" in big), big.state);
    c("2.5 none of its arguments reached an entry", !JSON.stringify(big).includes("xxxx"));

    // CONTROL: a large argument stream inside the bound records.
    const small = envelopeOf(em.readToolResult({ threadId: THREAD, toolCallId: "t-under", consentIds: [CONSENT] }));
    c("2.5 CONTROL a large stream inside the bound records", small?.result === MARK_RESULT, small?.result);
    c("2.5 CONTROL and the recorded entry still carries no argument text", !JSON.stringify(small).includes("xxxx"));
  });

  // ── 3 THE CONTENT BOUND COMES FROM THE JOURNAL, AND FROM NOWHERE ELSE ──────────────────────────
  // For a recorded call the answer's own truncated flag must be false: the recorder shortens the
  // `result` inside its document so the whole document fits, and the journal never cuts the
  // document. Two independent bounds would break that — a journal bounded smaller than the writer
  // believes cuts the JSON mid-string and stores it as truncated text that does not parse. So the
  // recorder reads the bound off the journal it writes to, and these cells drive the same recorder
  // code over two journals with different bounds.
  {
    // 4 bytes per character, so it is far past any bound here and a byte cut lands inside one.
    const wide = "😀".repeat(TOOL_RESULT_MAX_CONTENT_BYTES);
    const record = (journal: ToolResultJournal, id: string, result: string) => recordOne(journal, id, result).answer;

    const TIGHT = 400;
    const tightJournal = new ToolResultJournal({ maxContentBytes: TIGHT });
    c("3 the journal reports the bound it cuts at", tightJournal.maxContentBytes === TIGHT, tightJournal.maxContentBytes);
    c("3 a default journal reports core's bound", new ToolResultJournal().maxContentBytes === TOOL_RESULT_MAX_CONTENT_BYTES);

    const tight = record(tightJournal, "t-31", wide);
    const tightEnvelope = envelopeOf(tight);
    c("3 a recorder over a tightly bounded journal still records", tight.state === "available", tight.state);
    c("3 the journal did NOT cut the document", tight.state === "available" && tight.truncated === false);
    c(
      "3 the whole document fits that journal's own bound",
      tight.state === "available" && bytes(tight.content) <= TIGHT,
      tight.state === "available" ? bytes(tight.content) : undefined,
    );
    c("3 and it parses through core's parser", tightEnvelope !== undefined);
    c("3 the shortening is reported inside the document", tightEnvelope?.resultTruncated === true);
    c("3 with the full result size", tightEnvelope?.resultBytes === bytes(wide), tightEnvelope?.resultBytes);
    c("3 the stored result is a prefix of the original with no split character", tightEnvelope !== undefined && wide.startsWith(tightEnvelope.result) && !tightEnvelope.result.includes("�"));

    // CONTROL: the same recorder code over a DEFAULT journal writes a far bigger document, so the
    // bound it used came from the journal rather than from a number of its own.
    const wideDefault = record(new ToolResultJournal(), "t-32", wide);
    const defaultEnvelope = envelopeOf(wideDefault);
    c("3 CONTROL over a default journal the document is bounded by core's limit", wideDefault.state === "available" && bytes(wideDefault.content) <= TOOL_RESULT_MAX_CONTENT_BYTES);
    c(
      "3 CONTROL and it is far larger than the tight journal's document, so the bound is the journal's",
      wideDefault.state === "available" && bytes(wideDefault.content) > TIGHT,
      wideDefault.state === "available" ? bytes(wideDefault.content) : undefined,
    );
    c("3 CONTROL the default journal did not cut it either", wideDefault.state === "available" && wideDefault.truncated === false);
    c("3 CONTROL its shortening is also reported inside the document", defaultEnvelope?.resultTruncated === true);

    // CONTROL: a result that fits the tight journal whole is stored whole and says so.
    const inside = record(tightJournal, "t-33", "ok");
    const insideEnvelope = envelopeOf(inside);
    c("3 CONTROL a result inside the tight bound is stored whole", insideEnvelope?.result === "ok" && insideEnvelope?.resultTruncated === false, insideEnvelope?.result);
    c("3 CONTROL and the journal did not cut that document either", inside.state === "available" && inside.truncated === false);

    // The recorder declares no content bound of its own, so the mismatch cannot be reintroduced by
    // handing it one. Source-read: a removed constructor option has no runtime surface to probe.
    const source = readFileSync(join(ROOT, "extensions/connector-core/src/tool-result-recorder.ts"), "utf8");
    const constructorLine = source.split("\n").find((line) => line.includes("constructor(o: {")) ?? "";
    c("3 (source-read, not exercised) the recorder's constructor takes no content bound of its own", constructorLine.length > 0 && !constructorLine.includes("maxContentBytes"), constructorLine.trim());
  }

  // ── 4 EVERY DROP IS COUNTED BY REASON ──────────────────────────────────────────────────────────
  // A call an entry was opened for can still end with nothing stored. Those are the cases where an
  // eligible holder is shown `pending` for a call that finished, and a count by reason is the only
  // trace of them. The counts carry no call, tool, endpoint or text, so each cell asserts the one
  // reason it drives and that every other reason stayed at zero.
  {
    const wide = "😀".repeat(1000);
    // The bound that admits nothing, derived from the guard in `toolResultEnvelope`: it gives up
    // when the document holding an EMPTY result is already over the bound, so one byte under that
    // document's own length is the largest bound that admits nothing at all.
    const emptyDocument = JSON.stringify({ endpoint: "com.example.orders", instance: null, operation: "list", result: "", resultBytes: bytes(wide), resultTruncated: true });
    const tiny = bytes(emptyDocument) - 1;
    const { recorder, answer } = recordOne(new ToolResultJournal({ maxContentBytes: tiny }), "t-41", wide);
    c("4 a bound too small for any document stores nothing", answer.state === "missing" && !("content" in answer), answer.state);
    c("4 the holder is left with the state a call the journal holds nothing for gives, missing", answer.state === "missing", answer.state);
    c("4 the drop is counted as envelope-too-large", recorder.drops["envelope-too-large"] === 1, recorder.drops);
    c("4 and no other reason was counted", otherDrops(recorder, "envelope-too-large") === 0, recorder.drops);
    c("4 the counts are a frozen copy a caller cannot edit", Object.isFrozen(recorder.drops) && recorder.drops !== recorder.drops);

    // CONTROL, same group: the small-but-sufficient journal of group 3 stores a fitting document,
    // the answer's truncated flag is false, and nothing is counted as a drop.
    const fits = recordOne(new ToolResultJournal({ maxContentBytes: 400 }), "t-42", "ok");
    c("4 CONTROL a fitting document over a sufficient bound is stored", fits.answer.state === "available" && envelopeOf(fits.answer)?.result === "ok");
    c("4 CONTROL the answer's truncated flag is false", fits.answer.state === "available" && fits.answer.truncated === false);
    c("4 CONTROL no drop is counted for it", TOOL_RESULT_DROP_REASONS.every((reason) => fits.recorder.drops[reason] === 0), fits.recorder.drops);

    // Arguments past the bound.
    const big = recordOne(new ToolResultJournal(), "t-43", "ok", "x".repeat(TOOL_RESULT_ARGS_MAX_BYTES + 1));
    c("4 an argument stream past the bound is counted as arguments-too-large", big.recorder.drops["arguments-too-large"] === 1, big.recorder.drops);
    c("4 and no other reason was counted for it", otherDrops(big.recorder, "arguments-too-large") === 0, big.recorder.drops);

    // Arguments that do not parse.
    const unreadable = recordOne(new ToolResultJournal(), "t-44", "ok", "{not json");
    c("4 unreadable arguments are counted as coordinates-unreadable", unreadable.recorder.drops["coordinates-unreadable"] === 1, unreadable.recorder.drops);
    c("4 and no other reason was counted for them", otherDrops(unreadable.recorder, "coordinates-unreadable") === 0, unreadable.recorder.drops);

    // More calls open at once than the recorder tracks: the oldest pending call is evicted.
    {
      const many = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      for (let i = 0; i <= TOOL_RESULT_MAX_ENTRIES; i++) {
        many.observe([toolCallStart({ toolCallId: `t-45-${i}`, toolCallName: INVOKE, timestamp: 2 })], `cursor-45-${i}`, () => [CONSENT]);
      }
      c("4 one call past the tracked set is counted as pending-evicted", many.drops["pending-evicted"] === 1, many.drops);
      c("4 and no other reason was counted while they opened", otherDrops(many, "pending-evicted") === 0, many.drops);
    }

    // The journal's own bounds take the entry while the call is still running, so the capture it was
    // opened for is refused. A one-entry journal loses the first entry when the second START opens.
    {
      const narrow = new ToolResultJournal({ maxEntries: 1 });
      const late = new ToolResultRecorder({ threadId: THREAD, journal: narrow });
      late.observe([toolCallStart({ toolCallId: "t-46", toolCallName: INVOKE, timestamp: 2 })], "cursor-46a", () => [CONSENT]);
      late.observe([toolCallStart({ toolCallId: "t-47", toolCallName: INVOKE, timestamp: 2 })], "cursor-46b", () => [CONSENT]);
      late.observe(
        [
          toolCallArgs({ toolCallId: "t-46", delta: COORDINATES, timestamp: 3 }),
          toolCallEnd({ toolCallId: "t-46", timestamp: 4 }),
          toolCallResult({ messageId: "t-46#m", toolCallId: "t-46", content: "ok", timestamp: 5 }),
        ],
        "cursor-46c",
        () => [CONSENT],
      );
      c("4 a capture whose entry is gone from the journal is counted as capture-refused", late.drops["capture-refused"] === 1, late.drops);
      c("4 and no other reason was counted for it", otherDrops(late, "capture-refused") === 0, late.drops);
      c(
        "4 CONTROL the entry that survived still records",
        late.read({ threadId: THREAD, toolCallId: "t-47", consentIds: [CONSENT] }).state === "pending",
      );
    }

    // An ordinary non-recorded call is NOT a drop: no entry was ever opened for it.
    const bash = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
    bash.observe(
      [
        toolCallStart({ toolCallId: "t-48", toolCallName: "Bash", timestamp: 2 }),
        toolCallArgs({ toolCallId: "t-48", delta: "{not json", timestamp: 3 }),
        toolCallResult({ messageId: "t-48#m", toolCallId: "t-48", content: "ok", timestamp: 5 }),
      ],
      "cursor-48",
      () => [CONSENT],
    );
    c("4 CONTROL a tool outside the two counts no drop", TOOL_RESULT_DROP_REASONS.every((reason) => bash.drops[reason] === 0), bash.drops);
    // Nor is a recorded call no consent admits: no entry was opened, so nothing was dropped.
    const noConsent = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
    noConsent.observe(
      [
        toolCallStart({ toolCallId: "t-50", toolCallName: INVOKE, timestamp: 2 }),
        toolCallArgs({ toolCallId: "t-50", delta: COORDINATES, timestamp: 3 }),
        toolCallResult({ messageId: "t-50#m", toolCallId: "t-50", content: "ok", timestamp: 5 }),
      ],
      "cursor-50",
      () => [],
    );
    c("4 CONTROL a recorded call no consent admits counts no drop", TOOL_RESULT_DROP_REASONS.every((reason) => noConsent.drops[reason] === 0), noConsent.drops);
    c(
      "4 CONTROL and it stored nothing either",
      noConsent.read({ threadId: THREAD, toolCallId: "t-50", consentIds: [CONSENT] }).state === "missing",
    );
  }

  // ── 5 THE COORDINATES ARE THE ONES THE TOOL ITSELF WOULD TAKE ─────────────────────────────────
  // The three coordinates are read out of a call the harness already ran, so each one is read under
  // the bound the tool's own schema puts on it (`extensions/connector-core/src/tool-specs.ts`:
  // `endpoint` at :421 and :453, `instance` at :199, `command` at :455). A value the tool would have
  // refused names no call that happened, and an entry built from one says where a result came from
  // by guessing. A `cotal_invoke` with no command is the sharpest case: core's envelope gives a null
  // operation to a `cotal_describe`, so recording it files the call under the other tool.
  {
    const refuse = (id: string, o: Record<string, unknown>, tool: string = INVOKE) =>
      recordOne(new ToolResultJournal(), id, "ok", JSON.stringify(o), tool);
    const refused: [string, Record<string, unknown>][] = [
      ["an invoke with no command", { endpoint: "com.example.orders" }],
      ["an invoke whose command is empty", { endpoint: "com.example.orders", command: "" }],
      ["an invoke whose command is past the tool's 128", { endpoint: "com.example.orders", command: "c".repeat(129) }],
      ["an invoke whose command is a number", { endpoint: "com.example.orders", command: 7 }],
      ["a numeric instance", { endpoint: "com.example.orders", command: "list", instance: 42 }],
      ["a null instance", { endpoint: "com.example.orders", command: "list", instance: null }],
      ["an instance outside the tool's token grammar", { endpoint: "com.example.orders", command: "list", instance: "not-a-token" }],
      ["a numeric endpoint", { endpoint: 42, command: "list" }],
      ["an endpoint past the tool's 200", { endpoint: "e".repeat(201), command: "list" }],
      ["an empty endpoint", { endpoint: "", command: "list" }],
      ["no endpoint at all", { command: "list" }],
    ];
    refused.forEach(([what, o], i) => {
      const r = refuse(`t-5${i}`, o);
      c(`5 ${what} records nothing`, r.answer.state === "missing", r.answer.state);
      c(`5 ${what} is counted as coordinates-unreadable`, r.recorder.drops["coordinates-unreadable"] === 1, r.recorder.drops);
      c(`5 ${what} counts no other reason`, otherDrops(r.recorder, "coordinates-unreadable") === 0, r.recorder.drops);
    });

    // CONTROLS: everything the tool itself would take is taken, including both edges of the two
    // length bounds and the absent `instance` its schema marks optional.
    const taken = (id: string, o: Record<string, unknown>, tool: string = INVOKE) => {
      const r = refuse(id, o, tool);
      return { ...r, envelope: envelopeOf(r.answer) };
    };
    const whole = taken("t-5a", { endpoint: "com.example.orders", instance: INSTANCE, command: "list" });
    c("5 CONTROL a complete invoke is recorded", whole.answer.state === "available", whole.answer.state);
    c("5 CONTROL with the endpoint, instance and operation it named", whole.envelope?.endpoint === "com.example.orders" && whole.envelope.instance === INSTANCE && whole.envelope.operation === "list", whole.envelope);
    const noInstance = taken("t-5b", { endpoint: "com.example.orders", command: "list" });
    c("5 CONTROL an invoke with no instance is legal and recorded", noInstance.answer.state === "available", noInstance.answer.state);
    c("5 CONTROL its instance is null", noInstance.envelope?.instance === null, noInstance.envelope?.instance);
    const describe = taken("t-5c", { endpoint: "com.example.orders" }, DESCRIBE);
    c("5 CONTROL a describe needs no command", describe.answer.state === "available", describe.answer.state);
    c("5 CONTROL and its operation is null", describe.envelope?.operation === null, describe.envelope?.operation);
    const describeCommand = taken("t-5d", { endpoint: "com.example.orders", command: "list" }, DESCRIBE);
    c("5 CONTROL a describe carrying a command argument keeps a null operation", describeCommand.envelope?.operation === null, describeCommand.envelope?.operation);
    const edges = taken("t-5e", { endpoint: "e".repeat(200), command: "c".repeat(128) });
    c("5 CONTROL the longest endpoint and command the tool takes are recorded", edges.answer.state === "available", edges.answer.state);
    c("5 CONTROL no drop is counted for any of them", TOOL_RESULT_DROP_REASONS.every((reason) => edges.recorder.drops[reason] === 0 && whole.recorder.drops[reason] === 0 && describe.recorder.drops[reason] === 0), { edges: edges.recorder.drops, whole: whole.recorder.drops });

    // ONE cell carrying its own control: the well-formed call beside the three the tool itself
    // would refuse. A recorder that recorded nothing, and a reader that answered `missing` to
    // everything, each fail it on the first clause.
    const sound = taken("t-5f", { endpoint: "com.example.orders", command: "list" });
    const broken = [
      ["command missing", { endpoint: "com.example.orders" }],
      ["command not a string", { endpoint: "com.example.orders", command: 7 }],
      ["endpoint not a string", { endpoint: 7, command: "list" }],
    ] as const;
    const refusals = broken.map(([what, o], i) => {
      const r = refuse(`t-5g${i}`, o);
      return { what, state: r.answer.state, envelope: envelopeOf(r.answer), unreadable: r.recorder.drops["coordinates-unreadable"], others: otherDrops(r.recorder, "coordinates-unreadable") };
    });
    c(
      "5 WITH ITS CONTROL a well-formed invoke is available with its operation, and a missing, non-string or non-string-endpoint argument records no envelope, counts one coordinates-unreadable and reads missing",
      sound.answer.state === "available" &&
        sound.envelope?.operation === "list" &&
        refusals.every((r) => r.state === "missing" && r.envelope === undefined && r.unreadable === 1 && r.others === 0),
      { sound: { state: sound.answer.state, operation: sound.envelope?.operation }, refusals },
    );
  }

  // ── 6 A DROPPED CALL LEAVES THE JOURNAL HOLDING NOTHING FOR IT ────────────────────────────────
  // A call whose entry was opened and whose result is never stored would otherwise sit at `pending`
  // for its whole retention: an eligible holder is told a result is still coming for a call that is
  // over. Each drop abandons the entry in the same step that counts it, so every reader gets
  // `missing` (SPEC.md:7281-7287 lists the five states and defines none of them further). The
  // outsider's answer is checked for disclosure in both directions: `missing` must carry nothing
  // its `not-shared` answer did not.
  {
    const insider = (r: ToolResultRecorder, id: string) => r.read({ threadId: THREAD, toolCallId: id, consentIds: [CONSENT] });
    const outsider = (r: ToolResultRecorder, id: string) => r.read({ threadId: THREAD, toolCallId: id, consentIds: [OUTSIDER] });
    const start = (id: string) => toolCallStart({ toolCallId: id, toolCallName: INVOKE, timestamp: 2 });
    const result = (id: string, content = "ok") => toolCallResult({ messageId: `${id}#m`, toolCallId: id, content, timestamp: 5 });

    /**
     * The end of every group, as granular cells and then as ONE cell carrying its own control.
     *
     * The single cell is the one that cannot pass for the wrong reason: beside the dropped call it
     * reads a KEPT call that the same code recorded in the same way, so a recorder that stored
     * nothing at all, or a reader that answered `missing` to everything, fails it.
     */
    const ends = (reason: ToolResultDropReason, r: ToolResultRecorder, id: string, kept: ToolResultAnswer): void => {
      const after = insider(r, id);
      const out = outsider(r, id);
      c(`6 ${reason}: the audience reads missing after the drop`, after.state === "missing", after);
      c(`6 ${reason}: a reader outside the audience reads missing too`, out.state === "missing", out);
      c(`6 ${reason}: that missing carries nothing the not-shared answer did not`, Object.keys(out).join(",") === "state", Object.keys(out));
      r.observe([result(id)], `cursor-late-${id}`, () => [CONSENT]);
      const late = insider(r, id).state;
      c(`6 ${reason}: a RESULT arriving after the drop stores nothing`, late === "missing", late);
      r.observe([start(id)], `cursor-again-${id}`, () => [CONSENT]);
      const again = insider(r, id).state;
      c(`6 ${reason}: a repeated START opens nothing`, again === "missing", again);
      c(`6 ${reason}: the reason is counted once`, r.drops[reason] === 1, r.drops);
      c(`6 ${reason}: and no other reason is counted`, otherDrops(r, reason) === 0, r.drops);
      const verdict = { dropped: after.state, outsider: out.state, late, again, kept: kept.state, keptResult: envelopeOf(kept)?.result, counts: r.drops };
      c(
        `6 ${reason}: WITH ITS CONTROL the dropped call reads missing for both readers, a late RESULT and a repeated START add nothing, the count is up by one and the four others are not, and a kept call recorded the same way is available`,
        after.state === "missing" &&
          out.state === "missing" &&
          late === "missing" &&
          again === "missing" &&
          kept.state === "available" &&
          envelopeOf(kept)?.result === "kept" &&
          r.drops[reason] === 1 &&
          otherDrops(r, reason) === 0,
        verdict,
      );
    };

    /** The kept call each group is judged against: the same events through the same recorder code,
     *  over a journal with nothing wrong with it. */
    const keptCall = (id: string): ToolResultAnswer => recordOne(new ToolResultJournal(), id, "kept").answer;

    /** The two reads every group takes before its drop, so the change is the drop's and not the
     *  entry having been absent all along. */
    const opened = (reason: string, r: ToolResultRecorder, id: string): void => {
      c(`6 ${reason}: before the drop the audience reads pending`, insider(r, id).state === "pending", insider(r, id).state);
      const out = outsider(r, id);
      c(`6 ${reason}: before the drop a reader outside it reads not-shared`, out.state === "not-shared", out);
    };

    // arguments-too-large.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      r.observe([start("t-61")], "cursor-61a", () => [CONSENT]);
      opened("arguments-too-large", r, "t-61");
      r.observe([toolCallArgs({ toolCallId: "t-61", delta: "x".repeat(TOOL_RESULT_ARGS_MAX_BYTES + 1), timestamp: 3 })], "cursor-61b", () => [CONSENT]);
      ends("arguments-too-large", r, "t-61", keptCall("t-61k"));
    }

    // pending-evicted. The journal is given room for all of them, so the eviction under test is the
    // recorder's own pending bound and not the journal's entry bound.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxEntries: 4 * TOOL_RESULT_MAX_ENTRIES }) });
      r.observe([start("t-62")], "cursor-62", () => [CONSENT]);
      opened("pending-evicted", r, "t-62");
      for (let i = 0; i < TOOL_RESULT_MAX_ENTRIES; i++) r.observe([start(`t-62-${i}`)], `cursor-62-${i}`, () => [CONSENT]);
      ends("pending-evicted", r, "t-62", keptCall("t-62k"));
    }

    // coordinates-unreadable.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      r.observe([start("t-63")], "cursor-63a", () => [CONSENT]);
      opened("coordinates-unreadable", r, "t-63");
      r.observe([toolCallArgs({ toolCallId: "t-63", delta: "{not json", timestamp: 3 }), result("t-63")], "cursor-63b", () => [CONSENT]);
      ends("coordinates-unreadable", r, "t-63", keptCall("t-63k"));
    }

    // envelope-too-large.
    {
      const wide = "😀".repeat(1000);
      const empty = JSON.stringify({ endpoint: "com.example.orders", instance: null, operation: "list", result: "", resultBytes: bytes(wide), resultTruncated: true });
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxContentBytes: bytes(empty) - 1 }) });
      r.observe([start("t-64")], "cursor-64a", () => [CONSENT]);
      opened("envelope-too-large", r, "t-64");
      r.observe([toolCallArgs({ toolCallId: "t-64", delta: COORDINATES, timestamp: 3 }), result("t-64", wide)], "cursor-64b", () => [CONSENT]);
      ends("envelope-too-large", r, "t-64", keptCall("t-64k"));
    }

    // capture-refused is the one reason with no entry left to abandon: the refusal IS that the
    // journal's own bounds already took it, here by a one-entry journal losing it to the next START.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxEntries: 1 }) });
      r.observe([start("t-65")], "cursor-65a", () => [CONSENT]);
      opened("capture-refused", r, "t-65");
      r.observe([start("t-66")], "cursor-65b", () => [CONSENT]);
      c("6 capture-refused: the journal's own bound takes the entry before the result arrives", insider(r, "t-65").state === "missing", insider(r, "t-65").state);
      r.observe([toolCallArgs({ toolCallId: "t-65", delta: COORDINATES, timestamp: 3 }), result("t-65")], "cursor-65c", () => [CONSENT]);
      ends("capture-refused", r, "t-65", keptCall("t-65k"));
    }

    // CONTROL: a call nothing drops runs pending -> available for its audience, and stays
    // not-shared for everyone else, so the five groups above measure the drop and not the reader.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      r.observe([start("t-67")], "cursor-67a", () => [CONSENT]);
      opened("CONTROL", r, "t-67");
      r.observe([toolCallArgs({ toolCallId: "t-67", delta: COORDINATES, timestamp: 3 }), result("t-67")], "cursor-67b", () => [CONSENT]);
      const after = insider(r, "t-67");
      c("6 CONTROL an undropped call reaches available for its audience", after.state === "available", after.state);
      c("6 CONTROL and holds the result", envelopeOf(after)?.result === "ok");
      const out = outsider(r, "t-67");
      c("6 CONTROL a reader outside the audience still reads not-shared", out.state === "not-shared", out);
      c("6 CONTROL no drop is counted for it", TOOL_RESULT_DROP_REASONS.every((reason) => r.drops[reason] === 0), r.drops);
    }
  }

  // ── 7 A CALL THE JOURNAL HAS NOT LET GO CANNOT BE OPENED AGAIN FOR A WIDER AUDIENCE ───────────
  // A drop leaves a spent marker where the entry still exists, and `start` refuses a key it holds.
  // Where `maxEntries` already took the entry out from under a running call, the journal holds the
  // id as a shadow under that entry's own start and refuses a repeat of its START for as long as
  // its own retention says. Without that, a repeat would fix a NEW audience and a consent placed
  // since the first START would read a result the first START did not admit it to (§13.19.3).
  // ONE AUTHORITY: the journal owns the start instant, the retention, the count and the clock. The
  // recorder keeps none of them, so the cells below drive the journal's own numbers, not global
  // constants, and a journal built with a shorter retention is obeyed as given.
  {
    const insider = (r: ToolResultRecorder, id: string) => r.read({ threadId: THREAD, toolCallId: id, consentIds: [CONSENT] });
    const later = (r: ToolResultRecorder, id: string) => r.read({ threadId: THREAD, toolCallId: id, consentIds: [OUTSIDER] });
    const start = (id: string) => toolCallStart({ toolCallId: id, toolCallName: INVOKE, timestamp: 2 });
    const result = (id: string) => toolCallResult({ messageId: `${id}#m`, toolCallId: id, content: MARK_RESULT, timestamp: 5 });
    /** Both consents, as a frontier placed AFTER the first START would answer. */
    const widened = () => [CONSENT, OUTSIDER];

    /** End `id` the way a journal that lost the entry ends it: START it, push it out of a
     *  one-entry journal, then deliver its result, so the capture is refused with nothing to
     *  mark. */
    const endWithNoEntry = (r: ToolResultRecorder, id: string, tag: string): void => {
      r.observe([start(id)], `${tag}-a`, () => [CONSENT]);
      r.observe([start(`${id}-push`)], `${tag}-b`, () => [CONSENT]);
      r.observe([toolCallArgs({ toolCallId: id, delta: COORDINATES, timestamp: 3 }), result(id)], `${tag}-c`, () => [CONSENT]);
    };

    /** The whole claim for one ended call, in one cell with its control: the repeat is refused,
     *  both readers get `missing`, a repeated result never reaches the later consent, and a fresh
     *  id in the same recorder still opens and reads `pending` for the consent eligible for it. */
    const refusesRepeat = (what: string, r: ToolResultRecorder, id: string, fresh: string, tag: string): void => {
      r.observe([start(id)], `${tag}-again`, widened);
      const toFirst = insider(r, id).state;
      const toLater = later(r, id).state;
      r.observe([toolCallArgs({ toolCallId: id, delta: COORDINATES, timestamp: 3 }), result(id)], `${tag}-redo`, widened);
      const afterResult = later(r, id);
      r.observe([start(fresh)], `${tag}-fresh`, widened);
      const control = later(r, fresh).state;
      c(
        `7 ${what}: a repeated START after a second consent's frontier opens nothing, the call reads missing to both, a repeated result never reaches the later consent, and a fresh call in the same recorder still opens`,
        toFirst === "missing" && toLater === "missing" && afterResult.state === "missing" && !JSON.stringify(afterResult).includes(MARK_RESULT) && control === "pending",
        { toFirst, toLater, afterResult: afterResult.state, control },
      );
    };

    // The capture the journal refused: its entry was gone before the result arrived.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxEntries: 1 }) });
      endWithNoEntry(r, "e-71", "e71");
      c("7 capture-refused: the drop is counted and the entry it would mark is already gone", r.drops["capture-refused"] === 1, r.drops);
      refusesRepeat("capture-refused", r, "e-71", "e-71-fresh", "e71");
    }

    // The pending eviction that found no entry to abandon: one call more than either side tracks,
    // so the journal evicts the oldest entry and the recorder evicts the same call from its pending
    // map. The journal is the default one, so its count bound holds the shadow it just made.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      r.observe([start("e-72")], "e72-first", () => [CONSENT]);
      for (let i = 0; i < TOOL_RESULT_MAX_ENTRIES; i++) r.observe([start(`e-72-${i}`)], `e72-${i}`, () => [CONSENT]);
      c("7 evicted with no entry: the eviction is counted and the entry it would mark is already gone", r.drops["pending-evicted"] >= 1, r.drops);
      refusesRepeat("evicted with no entry", r, "e-72", "e-72-fresh", "e72");
    }

    // THE COUNT BOUND ON THE SHIPPED JOURNAL. One eviction makes the shadow, and another full set of
    // evictions is one fence more than the count holds. Past that the call still does not open: the
    // shipped bound is the same one the built-to-order journals in section 9 saturate on, and this
    // cell is here to show the shipped number behaves as those do.
    {
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal() });
      r.observe([start("e-73")], "e73-first", () => [CONSENT]);
      for (let i = 0; i < TOOL_RESULT_MAX_ENTRIES; i++) r.observe([start(`e-73-${i}`)], `e73-${i}`, () => [CONSENT]);
      r.observe([start("e-73")], "e73-inside", widened);
      const inside = insider(r, "e-73").state;
      const countedInside = r.drops["recording-saturated"];
      for (let i = 0; i < TOOL_RESULT_MAX_ENTRIES; i++) r.observe([start(`e-73-x${i}`)], `e73-x${i}`, () => [CONSENT]);
      r.observe([start("e-73")], "e73-outside", widened);
      const outside = insider(r, "e-73").state;
      c(
        // How MANY of the second loop's starts the floor refuses is not the claim, so the count is
        // read as "some", while the first loop's zero is read as none.
        `7 the shipped journal holds at most ${TOOL_RESULT_MAX_ENTRIES} fences beside its entries: under that count the repeat is refused by the fence and counts no drop, and past it the repeat is refused by the floor and does count one`,
        inside === "missing" && countedInside === 0 && outside === "missing" && r.drops["recording-saturated"] > 0,
        { inside, countedInside, outside, saturated: r.drops["recording-saturated"] },
      );
    }
    // The retention bound, measured FROM THE CALL'S START, which is the journal's own origin. The
    // clock moves between the START and the drop, and the two reads straddle one hour after the
    // START rather than one hour after the drop: an id aged from the drop would still be held at
    // the second read, so `outside` is the assertion that tells the two origins apart.
    {
      const half = Math.floor(TOOL_RESULT_MAX_RETENTION_MS / 2);
      let clock = 1_000_000;
      const now = () => clock;
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxEntries: 1, now }) });
      r.observe([start("e-74")], "e74-a", () => [CONSENT]);
      clock += half;
      r.observe([start("e-74-push")], "e74-b", () => [CONSENT]);
      r.observe([toolCallArgs({ toolCallId: "e-74", delta: COORDINATES, timestamp: 3 }), result("e-74")], "e74-c", () => [CONSENT]);
      r.observe([start("e-74")], "e74-inside", widened);
      const inside = insider(r, "e-74").state;
      clock += TOOL_RESULT_MAX_RETENTION_MS - half + 1;
      r.observe([start("e-74")], "e74-outside", widened);
      const outside = insider(r, "e-74").state;
      c(
        "7 the id memory holds at most the journal's retention from the call's START: half an hour after it the repeat is refused, and past the hour the id is forgotten and a START opens a fresh entry",
        inside === "missing" && outside === "pending",
        { inside, outside },
      );
    }

    // A call whose journal entry expires BEFORE its result arrives is not remembered at all: the
    // journal would already have let a fresh START through, so the recorder must too.
    {
      let clock = 1_000_000;
      const now = () => clock;
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ maxEntries: 1, now }) });
      r.observe([start("e-75")], "e75-a", () => [CONSENT]);
      clock += TOOL_RESULT_MAX_RETENTION_MS + 1;
      r.observe([toolCallArgs({ toolCallId: "e-75", delta: COORDINATES, timestamp: 3 }), result("e-75")], "e75-b", () => [CONSENT]);
      r.observe([start("e-75")], "e75-again", widened);
      const expired = later(r, "e-75").state;

      // CONTROL, the same ordering inside the hour: the clock still moves between the START and
      // the drop, the call is still dropped with no entry to mark, and the repeat is refused.
      r.observe([start("e-76")], "e76-a", () => [CONSENT]);
      clock += 1_000;
      r.observe([start("e-76-push")], "e76-b", () => [CONSENT]);
      r.observe([toolCallArgs({ toolCallId: "e-76", delta: COORDINATES, timestamp: 3 }), result("e-76")], "e76-c", () => [CONSENT]);
      r.observe([start("e-76")], "e76-again", widened);
      const live = later(r, "e-76").state;
      c(
        "7 a call whose entry expired before its result is not remembered, so an immediate repeat of its START opens and reads pending, while the same ordering inside the hour is still refused and reads missing",
        expired === "pending" && live === "missing",
        { expired, live },
      );
    }
  }

  // ── 8 RETENTION IS CHECKED BEFORE ANYTHING ELSE DECIDES A READ ────────────────────────────────
  // A read is the only operation that reaches an entry without purging first, so a retention check
  // placed after any other branch is a bound an entry outlives by never being looked at from
  // another method. The clock is rewound after the reads, so what `size` then counts is what the
  // READS removed and not what a later purge would remove.
  {
    const span = TOOL_RESULT_MAX_RETENTION_MS + 1;
    {
      let clock = 1_000_000;
      const journal = new ToolResultJournal({ now: () => clock });
      journal.start({ threadId: THREAD, toolCallId: "r-81", consentIds: [CONSENT] });
      journal.start({ threadId: THREAD, toolCallId: "r-82", consentIds: [CONSENT] });
      journal.start({ threadId: THREAD, toolCallId: "r-83", consentIds: [CONSENT] });
      c("8 the marker is made while the entry is live", journal.abandon({ threadId: THREAD, toolCallId: "r-81" }));
      clock += span;
      const marker = journal.read({ threadId: THREAD, toolCallId: "r-81", consentIds: [CONSENT] });
      const ordinary = journal.read({ threadId: THREAD, toolCallId: "r-82", consentIds: [CONSENT] });
      clock -= span;
      c(
        "8 past retention the first read answers missing for a spent marker and expired for an ordinary entry, and removes both, while an entry nobody read is still held",
        marker.state === "missing" && ordinary.state === "expired" && journal.size() === 1,
        { marker, ordinary, held: journal.size() },
      );
      c("8 and the marker's missing carries nothing an ordinary missing does not", Object.keys(marker).join(",") === "state", Object.keys(marker));
    }
    {
      let clock = 1_000_000;
      const journal = new ToolResultJournal({ now: () => clock });
      journal.start({ threadId: THREAD, toolCallId: "r-84", consentIds: [CONSENT] });
      clock += span;
      const marked = journal.abandon({ threadId: THREAD, toolCallId: "r-84" });
      clock -= span;
      c(
        "8 an abandon past retention marks nothing and leaves nothing behind",
        marked === false && journal.size() === 0 && journal.read({ threadId: THREAD, toolCallId: "r-84", consentIds: [CONSENT] }).state === "missing",
        { marked, held: journal.size() },
      );
      // CONTROL: the same abandon inside retention does mark, and the marker is held and read.
      journal.start({ threadId: THREAD, toolCallId: "r-85", consentIds: [CONSENT] });
      const inTime = journal.abandon({ threadId: THREAD, toolCallId: "r-85" });
      c(
        "8 CONTROL an abandon inside retention marks, and the marker is held and reads missing",
        inTime === true && journal.size() === 1 && journal.read({ threadId: THREAD, toolCallId: "r-85", consentIds: [CONSENT] }).state === "missing",
        { inTime, held: journal.size() },
      );
    }
  }

  // ── 9 THE JOURNAL'S OWN NUMBERS GOVERN, NOT A SECOND COPY OF THEM ─────────────────────────────
  // A journal can be built with a shorter retention or a smaller entry count, and those are the
  // numbers that decide when a call is let go. The recorder holds no clock, no retention and no
  // count, so a journal given smaller bounds is obeyed as given rather than overruled by the global
  // constants. Each cell drives one of the three facts: the retention, the clock the start is
  // sampled on, and the count.
  {
    const later = (r: ToolResultRecorder, id: string) => r.read({ threadId: THREAD, toolCallId: id, consentIds: [OUTSIDER] });
    const start = (id: string) => toolCallStart({ toolCallId: id, toolCallName: INVOKE, timestamp: 2 });
    const finish = (id: string): AguiEvent[] => [
      toolCallArgs({ toolCallId: id, delta: COORDINATES, timestamp: 3 }),
      toolCallResult({ messageId: `${id}#m`, toolCallId: id, content: MARK_RESULT, timestamp: 5 }),
    ];
    const widened = () => [CONSENT, OUTSIDER];

    // THE RETENTION IS THE JOURNAL'S. Past this journal's own 100 ms the call is one it has let go,
    // so a repeat of its START opens, even though the global hour has not passed.
    {
      let clock = 0;
      const now = () => clock;
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ retentionMs: 100, maxEntries: 1, now }) });
      r.observe([start("s-91")], "s91-a", () => [CONSENT]);
      clock = 101;
      r.observe(finish("s-91"), "s91-b", () => [CONSENT]);
      r.observe([start("s-91")], "s91-c", widened);
      const past = later(r, "s-91").state;

      // CONTROL, the same journal with the result INSIDE its retention: the call is dropped with no
      // entry to mark, and the repeat is refused.
      clock = 200;
      r.observe([start("s-92")], "s92-a", () => [CONSENT]);
      clock = 250;
      r.observe([start("s-92-push")], "s92-b", () => [CONSENT]);
      r.observe(finish("s-92"), "s92-c", () => [CONSENT]);
      r.observe([start("s-92")], "s92-d", widened);
      const inside = later(r, "s-92").state;
      c(
        "9 a journal built with a 100 ms retention is obeyed as built: a call whose result lands past it opens again and reads pending, while one dropped inside it is refused and reads missing",
        past === "pending" && inside === "missing",
        { past, inside },
      );
    }

    // THE START INSTANT IS THE ONE THE ENTRY RECORDED. The clock never answers the same value
    // twice, so a second sample could never equal the entry's. The call is let go at this journal's
    // own retention from the entry's own start.
    {
      let tick = 0;
      let base = 0;
      const now = (): number => {
        tick += 1;
        return base + tick;
      };
      const r = new ToolResultRecorder({ threadId: THREAD, journal: new ToolResultJournal({ retentionMs: 100, maxEntries: 1, now }) });
      r.observe([start("s-93")], "s93-a", () => [CONSENT]);
      r.observe([start("s-93-push")], "s93-b", () => [CONSENT]);
      r.observe(finish("s-93"), "s93-c", () => [CONSENT]);
      r.observe([start("s-93")], "s93-d", widened);
      const held = later(r, "s-93").state;
      base += 1_000;
      r.observe([start("s-93")], "s93-e", widened);
      const gone = later(r, "s-93").state;
      c(
        "9 with a clock that never repeats a sample the call is still let go at this journal's own retention from its entry's own start: refused a few ticks in, open a thousand past it",
        held === "missing" && gone === "pending",
        { held, gone },
      );
    }

    // THE COUNT IS THE JOURNAL'S, AND SO IS WHAT HAPPENS WHEN IT RUNS OUT. Two fences fit this
    // journal's bound of two, and under that count the fence itself refuses the repeat. The third
    // retirement is one more fence than the count can hold, and rather than let the call whose fence
    // it drops open under a later audience, the journal stops recording until that fence would have
    // been let go. The two refusals are told apart by the counter: only the second is a drop.
    {
      const journal = new ToolResultJournal({ maxEntries: 2 });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      for (const id of ["s-94", "s-94-b", "s-94-c"]) r.observe([start(id)], `s94-${id}`, () => [CONSENT]);
      r.observe([start("s-94")], "s94-under", widened);
      const under = later(r, "s-94").state;
      const underCount = r.drops["recording-saturated"];
      for (const id of ["s-94-d", "s-94-e"]) r.observe([start(id)], `s94-${id}`, () => [CONSENT]);
      r.observe([start("s-94")], "s94-over", widened);
      const over = later(r, "s-94").state;
      c(
        "9 a journal built to hold two fences refuses the repeat from the fence while it holds one and from the floor once the count has dropped one, and never opens the call either way",
        under === "missing" && underCount === 0 && over === "missing" && r.drops["recording-saturated"] === 1,
        { under, underCount, over, saturated: r.drops["recording-saturated"] },
      );
      // The shadows are held BESIDE the entries, so the entry count is still the built one. Read
      // as a count, not as one call's state: a journal holding three or three hundred answers
      // `pending` for that one call just the same.
      const held = journal.size();
      const roomier = new ToolResultJournal({ maxEntries: 3 });
      const roomierRecorder = new ToolResultRecorder({ threadId: THREAD, journal: roomier });
      for (const id of ["s-95", "s-95-b", "s-95-c"]) roomierRecorder.observe([start(id)], `s95-${id}`, () => [CONSENT]);
      c(
        "9 the shadows are not entries: a journal built for two holds exactly two full entries after all of it, and one built for three holds exactly three",
        held === 2 && roomier.size() === 3,
        { held, roomier: roomier.size() },
      );
    }

    // EVERY REMOVAL BEFORE RETENTION LEAVES SOMETHING THAT REFUSES A REPEATED START. The three ways
    // an entry can go early are the count, a revocation that empties its audience, and a drop that
    // marks it spent, with retention as the removal that must NOT refuse. ONE JOURNAL PER LEG, each
    // given exactly one retirement: a leg that retired more fences than its count holds would reach
    // the saturation floor, and the floor refuses a repeat too, so a shared journal would let a leg
    // pass without its own removal ever being the reason. The counter below is what proves it.
    {
      let clock = 1_000;
      const now = () => clock;
      const built = () => {
        const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 10_000, now });
        return { journal, r: new ToolResultRecorder({ threadId: THREAD, journal }) };
      };
      const reopened = (r: ToolResultRecorder, id: string, tag: string): string => {
        r.observe([start(id)], tag, widened);
        return later(r, id).state;
      };
      // Count: a third call into a journal built for two retires the first. One fence.
      const count = built();
      for (const id of ["x-count", "x-count-b", "x-count-c"]) count.r.observe([start(id)], `x-${id}`, () => [CONSENT]);
      const afterCount = reopened(count.r, "x-count", "x-count-again");
      // Revocation: the only consent on a running call goes. One fence.
      const revoked = built();
      revoked.r.observe([start("x-revoked")], "x-revoked-a", () => ["consent-only-here"]);
      const removed = revoked.r.revoke("consent-only-here");
      const afterRevoke = reopened(revoked.r, "x-revoked", "x-revoked-again");
      // Abandon: a dropped call whose entry is still there is marked spent. No fence at all, the
      // entry stays as the marker, so this leg cannot be the floor under any ordering.
      const spent = built();
      spent.r.observe([start("x-spent")], "x-spent-a", () => [CONSENT]);
      spent.r.observe([toolCallArgs({ toolCallId: "x-spent", delta: "{not json", timestamp: 3 }), toolCallResult({ messageId: "x-spent#m", toolCallId: "x-spent", content: MARK_RESULT, timestamp: 5 })], "x-spent-b", () => [CONSENT]);
      const afterSpent = reopened(spent.r, "x-spent", "x-spent-again");
      // CONTROL, the removal that must NOT refuse: past retention the call is let go.
      const agedOut = built();
      agedOut.r.observe([start("x-aged")], "x-aged-a", () => [CONSENT]);
      clock += 10_001;
      const afterRetention = reopened(agedOut.r, "x-aged", "x-aged-again");
      c(
        "9 every removal before retention leaves a repeat of the START refused and the call missing, by the count, by a revocation and by a spent mark alike, while past retention the call opens again",
        afterCount === "missing" && afterRevoke === "missing" && afterSpent === "missing" && afterRetention === "pending",
        { afterCount, afterRevoke, afterSpent, afterRetention, removed },
      );
      c(
        "9 and not one of those four refusals was the saturation floor: each journal's own removal is the reason",
        [count.r, revoked.r, spent.r, agedOut.r].every((r) => r.drops["recording-saturated"] === 0),
        [count.r, revoked.r, spent.r, agedOut.r].map((r) => r.drops["recording-saturated"]),
      );
      c("9 and the revocation reported the entry it deleted", removed === 1, removed);
    }

    // A LEFTOVER AGES FROM ITS ENTRY'S OWN START, WHICHEVER REMOVAL MADE IT. One journal per cause,
    // so that nothing in one sequence can retire anything in the other's, and in each the leftover
    // under test is the ONLY one its journal holds. A refused START opens no entry, so between the
    // leftover being made and the clock moving there is nothing that could displace it: what makes
    // the call open at the end can only be its age.
    {
      let clock = 1_000;
      const now = () => clock;
      const byCount = new ToolResultJournal({ maxEntries: 2, retentionMs: 10_000, now });
      const byRevoke = new ToolResultJournal({ maxEntries: 2, retentionMs: 10_000, now });
      const rc = new ToolResultRecorder({ threadId: THREAD, journal: byCount });
      const rv = new ToolResultRecorder({ threadId: THREAD, journal: byRevoke });
      // One leftover made by the count: three starts into a journal built for two.
      for (const id of ["q-1", "q-2", "q-3"]) rc.observe([start(id)], `q-${id}`, () => [CONSENT]);
      // One made by a revocation: a single call whose only consent goes.
      rv.observe([start("w-1")], "w-1-a", () => ["consent-w"]);
      rv.revoke("consent-w");
      // Inside retention both refuse their call's START, and the refusal leaves each journal holding
      // the one leftover it held before.
      rc.observe([start("q-1")], "q-1-inside", widened);
      rv.observe([start("w-1")], "w-1-inside", widened);
      const countInside = later(rc, "q-1").state;
      const revokeInside = later(rv, "w-1").state;
      // Past the retention each journal was built with, measured from the entry's own start.
      clock += 10_001;
      rc.observe([start("q-1")], "q-1-past", widened);
      rv.observe([start("w-1")], "w-1-past", widened);
      const countPast = later(rc, "q-1").state;
      const revokePast = later(rv, "w-1").state;
      c(
        "9 a leftover made by the count and one made by a revocation both refuse their call's START while it is inside retention, and both let that same call open once the clock passes it",
        countInside === "missing" && revokeInside === "missing" && countPast === "pending" && revokePast === "pending",
        { countInside, revokeInside, countPast, revokePast },
      );
      c(
        "9 and neither refusal above was the saturation floor: each journal retired one entry and holds room for two, so the leftover under test was never dropped for the count",
        rc.drops["recording-saturated"] === 0 && rv.drops["recording-saturated"] === 0,
        { byCount: rc.drops["recording-saturated"], byRevoke: rv.drops["recording-saturated"] },
      );
    }

    // AN ENTRY RETENTION HAS ALREADY LET GO TAKES NO LEFTOVER'S PLACE. The reader's ordering and
    // numbers: two entries, a hundred milliseconds of retention, A at 0, B at 50 revoked at once,
    // C at 90, then at 101 a revocation of A and one of C with no other journal call between them.
    // A is past its retention by then and B is 51 ms into its own, so what must not happen is A
    // being held as a leftover and pushing B's out of the count.
    {
      let clock = 0;
      const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 100, now: () => clock });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      r.observe([start("z-a")], "z-a", () => ["consent-z-a"]);
      clock = 50;
      r.observe([start("z-b")], "z-b", () => ["consent-z-b"]);
      const removedB = r.revoke("consent-z-b");
      clock = 90;
      r.observe([start("z-c")], "z-c", () => ["consent-z-c"]);
      clock = 101;
      const removedA = r.revoke("consent-z-a");
      const removedC = r.revoke("consent-z-c");
      // B's call replayed under a later consent, arguments and result included.
      r.observe([start("z-b")], "z-b-replay", widened);
      r.observe([toolCallArgs({ toolCallId: "z-b", delta: COORDINATES, timestamp: 3 }), toolCallResult({ messageId: "z-b#m", toolCallId: "z-b", content: MARK_RESULT, timestamp: 5 })], "z-b-result", widened);
      const replay = r.read({ threadId: THREAD, toolCallId: "z-b", consentIds: [OUTSIDER] });
      // CONTROL in the same cell: once B's OWN retention has passed, the same replay opens the call.
      clock = 1_000;
      r.observe([start("z-b")], "z-b-after", widened);
      const after = later(r, "z-b").state;
      c(
        "9 a revocation of an entry past its retention leaves no leftover and displaces none: a call 51 ms into its own retention is still refused, still reads missing and carries no result, and opens only once its own retention has passed",
        replay.state === "missing" && !JSON.stringify(replay).includes(MARK_RESULT) && after === "pending",
        { replay: replay.state, after },
      );
      c(
        "9 and that revocation reports nothing deleted, where the two inside retention each report their one entry",
        removedA === 0 && removedB === 1 && removedC === 1,
        { removedA, removedB, removedC },
      );
      c(
        "9 and the refusal came from B's own fence, not from a floor: this journal never dropped a fence it was still holding",
        r.drops["recording-saturated"] === 0,
        r.drops,
      );
    }

    // THE FLOOR'S EDGE, AND WHAT IT LEAVES ALONE. Five calls into a journal built for two retire
    // three entries inside one retention window, which is one fence more than the count holds. The
    // dropped fence started at 0 with a thousand milliseconds of retention, so the floor answers for
    // it until the clock has passed that, the same comparison and the same origin an entry is let go
    // by. At 1000 that fence would still have been refusing; at 1001 it would not.
    {
      let clock = 0;
      const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 1_000, now: () => clock });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      for (const id of ["a-1", "a-2", "a-3", "a-4", "a-5"]) r.observe([start(id)], `a-${id}`, () => [CONSENT]);
      // a-5's entry survived all of that and takes a result, so there is something to read under the
      // floor below.
      r.observe(finish("a-5"), "a-5-result", () => [CONSENT]);
      clock = 1_000;
      r.observe([start("a-inside")], "a-inside", () => [CONSENT]);
      const inside = r.read({ threadId: THREAD, toolCallId: "a-inside", consentIds: [CONSENT] }).state;
      const countedInside = r.drops["recording-saturated"];
      // The entry the journal still holds answers exactly as it did, floor or no floor.
      const kept = r.read({ threadId: THREAD, toolCallId: "a-5", consentIds: [CONSENT] });
      // CONTROL one tick later: the first instant the dropped fence would have been let go.
      clock = 1_001;
      r.observe([start("a-past")], "a-past", () => [CONSENT]);
      const past = r.read({ threadId: THREAD, toolCallId: "a-past", consentIds: [CONSENT] }).state;
      c(
        "9 while the floor answers for a dropped fence a call the journal holds no record of opens nothing and is counted, and one tick past that fence's own retention the next call opens",
        inside === "missing" && countedInside === 1 && past === "pending" && r.drops["recording-saturated"] === 1,
        { inside, countedInside, past, saturated: r.drops["recording-saturated"] },
      );
      c(
        "9 and an entry the journal still holds reads its stored result under the floor, unchanged by it",
        kept.state === "available" && "content" in kept && kept.content.includes(MARK_RESULT),
        kept.state,
      );
    }

    // A CALL THE FLOOR REFUSED IS A CALL THE JOURNAL HAS SEEN. The reader's sequence: the same five
    // starts raise a floor for a fence started at 0, a call arrives at 100 and is refused, and at 101
    // the floor lifts. The refused call must not open then, because its own START was one tick before
    // and a consent placed since was not in its audience.
    {
      let clock = 0;
      const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 100, now: () => clock });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      for (const id of ["f-1", "f-2", "f-3", "f-4", "f-5"]) r.observe([start(id)], `f-${id}`, () => [CONSENT]);
      clock = 100;
      r.observe([start("f-x")], "f-x-first", () => [CONSENT]);
      const refusedAt = r.drops["recording-saturated"];
      clock = 101;
      // The floor has lifted. The replay carries the later consent as well, and its result follows.
      r.observe([start("f-x")], "f-x-replay", widened);
      r.observe(finish("f-x"), "f-x-result", widened);
      const toLater = r.read({ threadId: THREAD, toolCallId: "f-x", consentIds: [OUTSIDER] });
      // CONTROL in the same cell: a call this journal has never seen opens at that same instant, so
      // the refusal above is about this call and not about the journal still being shut.
      r.observe([start("f-fresh")], "f-fresh", widened);
      const fresh = later(r, "f-fresh").state;
      c(
        "9 a call the floor refused is fenced under the clock at that refusal, so the moment the floor lifts its replay opens nothing and the later consent reads missing with no result, while a call the journal never saw opens at the same instant",
        toLater.state === "missing" && !JSON.stringify(toLater).includes(MARK_RESULT) && fresh === "pending" && refusedAt === 1,
        { toLater: toLater.state, fresh, refusedAt },
      );

      // THE FENCE LIFTS ON THE REFUSED CALL'S OWN START, NOT ON THE FLOOR'S. f-x was fenced at 100
      // with a hundred milliseconds of retention, so it is refused through 200 and opens at 201,
      // long after the floor that caused the refusal was gone.
      clock = 200;
      r.observe([start("f-x")], "f-x-200", widened);
      const at200 = r.read({ threadId: THREAD, toolCallId: "f-x", consentIds: [OUTSIDER] }).state;
      clock = 201;
      r.observe([start("f-x")], "f-x-201", widened);
      const at201 = r.read({ threadId: THREAD, toolCallId: "f-x", consentIds: [OUTSIDER] }).state;
      // CONTROL: an id this journal sees for the first time past that retention opens too, so the
      // refusal at 200 was this call's fence and not the journal still being shut.
      r.observe([start("f-after")], "f-after", widened);
      const after = later(r, "f-after").state;
      c(
        "9 and that fence is let go on the refused call's own retention: refused at 200 and open at 201, where the floor it was made under had already lifted at 101, and an id first seen past that retention opens as well",
        at200 === "missing" && at201 === "pending" && after === "pending",
        { at200, at201, after },
      );
    }

    // A CALL NO CONSENT WAS ELIGIBLE FOR IS A CALL THE JOURNAL HAS SEEN. Nothing is recorded for it,
    // and nothing can be: a consent placed afterwards sits at a position after this call's START. So
    // a repeat of that START inside the call's own retention must not open it, which is the same
    // invariant a removed call and a floor refusal are held to.
    {
      let clock = 0;
      const journal = new ToolResultJournal({ retentionMs: 100, now: () => clock });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      r.observe([start("m-1")], "m-1-first", () => []);
      const unseen = r.read({ threadId: THREAD, toolCallId: "m-1", consentIds: [CONSENT] }).state;
      clock = 50;
      // A consent is placed, and this call's START is seen again at a position that consent admits.
      r.observe([start("m-1")], "m-1-replay", () => [CONSENT]);
      r.observe(finish("m-1"), "m-1-result", () => [CONSENT]);
      const replayed = r.read({ threadId: THREAD, toolCallId: "m-1", consentIds: [CONSENT] });
      // CONTROL past that call's own retention: the same replay opens, so the refusal was the fence
      // ageing from its first START and not a permanent ban on the id.
      clock = 101;
      r.observe([start("m-1")], "m-1-past", () => [CONSENT]);
      const past = r.read({ threadId: THREAD, toolCallId: "m-1", consentIds: [CONSENT] }).state;
      c(
        "9 a call no consent was eligible for is fenced from its own START, so a replay after a consent is placed opens nothing and reads missing with no result, and the same replay opens once that call's retention has passed",
        unseen === "missing" && replayed.state === "missing" && !JSON.stringify(replayed).includes(MARK_RESULT) && past === "pending",
        { unseen, replayed: replayed.state, past },
      );
      c(
        "9 and none of that was the floor: this journal is the shipped size, so two fences never reached its count",
        r.drops["recording-saturated"] === 0,
        r.drops,
      );
    }

    // A FENCED CALL THAT NEVER OPENED ANSWERS LIKE ANY REMOVED ONE, and the counter separates the two
    // refusals: the floor's is counted once per START it turns away, the fence's is not counted at
    // all, which is what a repeat refused by an entry or a removed call's fence does today.
    {
      let clock = 0;
      const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 100, now: () => clock });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      for (const id of ["k-1", "k-2", "k-3", "k-4", "k-5"]) r.observe([start(id)], `k-${id}`, () => [CONSENT]);
      clock = 50;
      r.observe([start("k-x")], "k-x-first", () => [CONSENT]);
      const countedFloor = r.drops["recording-saturated"];
      // Its own fence refuses the repeat from here, and that refusal is not a drop.
      r.observe([start("k-x")], "k-x-again", widened);
      const countedAfterFence = r.drops["recording-saturated"];
      c(
        "9 the floor counts one drop for each START it turns away, and the fence that refusal left counts none for the repeat it turns away",
        countedFloor === 1 && countedAfterFence === 1,
        { countedFloor, countedAfterFence },
      );
      // The journal holds no entry for it, so every other operation answers as it does for a call it
      // removed: nothing to abandon, nothing to capture into, and nothing to read.
      const abandoned = journal.abandon({ threadId: THREAD, toolCallId: "k-x" });
      const captured = journal.capture({ threadId: THREAD, toolCallId: "k-x", content: MARK_RESULT, error: false });
      const answer = journal.read({ threadId: THREAD, toolCallId: "k-x", consentIds: [CONSENT, OUTSIDER] });
      c(
        "9 and a fenced call the journal never opened has nothing to abandon, refuses a capture for want of an entry and reads missing, exactly as a removed call does",
        abandoned === false && captured === "no-entry" && answer.state === "missing" && Object.keys(answer).join(",") === "state",
        { abandoned, captured, answer },
      );
    }

    // WHAT A REFUSED CALL'S FENCE DOES TO THE FLOOR. The fence store is at its bound whenever a floor
    // stands, so a refusal drops the earliest fence and raises the floor to it. Where that earliest
    // fence is the one the floor already answers for, the floor does not move and lifts when it was
    // going to. Where it is a later one, the floor moves out to it. Both halves run here, each
    // against the instant the first floor would have lifted.
    {
      const sequence = (refusals: number): { r: ToolResultRecorder; tick: (to: number) => void } => {
        const box = { clock: 0 };
        const journal = new ToolResultJournal({ maxEntries: 2, retentionMs: 100, now: () => box.clock });
        const r = new ToolResultRecorder({ threadId: THREAD, journal });
        for (const id of ["g-1", "g-2", "g-3", "g-4", "g-5"]) r.observe([start(id)], `g-${id}`, () => [CONSENT]);
        box.clock = 100;
        for (let i = 0; i < refusals; i++) r.observe([start(`g-ref-${i}`)], `g-ref-${i}`, () => [CONSENT]);
        return { r, tick: (to: number) => { box.clock = to; } };
      };
      // ONE refusal: the dropped fence is one started at 0, the same instant the floor answers for,
      // so the floor stays there and lifts at 101.
      const light = sequence(1);
      light.tick(101);
      light.r.observe([start("g-after-light")], "g-after-light", () => [CONSENT]);
      const lightState = light.r.read({ threadId: THREAD, toolCallId: "g-after-light", consentIds: [CONSENT] }).state;
      // THREE refusals: by the third, both fences started at 0 have been dropped and the earliest in
      // the store is one started at 100, so the floor moves out to 100 and lifts at 201.
      const heavy = sequence(3);
      heavy.tick(101);
      heavy.r.observe([start("h-at-101")], "h-at-101", () => [CONSENT]);
      const heavyAtOld = heavy.r.read({ threadId: THREAD, toolCallId: "h-at-101", consentIds: [CONSENT] }).state;
      heavy.tick(201);
      heavy.r.observe([start("h-at-201")], "h-at-201", () => [CONSENT]);
      const heavyAtNew = heavy.r.read({ threadId: THREAD, toolCallId: "h-at-201", consentIds: [CONSENT] }).state;
      c(
        "9 a refusal that drops a fence the floor already answers for leaves the floor where it was, so recording returns at its original instant, while one that drops a later fence moves the floor out to it",
        lightState === "pending" && heavyAtOld === "missing" && heavyAtNew === "pending",
        { lightState, heavyAtOld, heavyAtNew },
      );
    }

    // A REVOCATION'S LEFTOVER IS BOUNDED BY THE SAME COUNT, AND RAISES THE SAME FLOOR WHEN IT GOES.
    // A journal built for two holds two of these leftovers whatever made them. Later retirements
    // push the oldest out, and because that one was still refusing, the journal stops recording
    // rather than let its call open. The fence changing hands is what must not change the answer.
    {
      const journal = new ToolResultJournal({ maxEntries: 2 });
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      const own = (id: string) => () => [`consent-for-${id}`];
      for (const id of ["b-1", "b-2"]) r.observe([start(id)], `b-${id}`, own(id));
      r.revoke("consent-for-b-1");
      r.revoke("consent-for-b-2");
      r.observe([start("b-1")], "b-1-under", widened);
      const under = later(r, "b-1").state;
      const underCount = r.drops["recording-saturated"];
      // One more retirement, by the count this time. Three calls open and the third evicts the
      // first, which makes a third fence and so drops the oldest: b-1's, the one just refused above.
      for (const id of ["b-3", "b-4", "b-5"]) r.observe([start(id)], `b-${id}`, () => [CONSENT]);
      r.observe([start("b-1")], "b-1-over", widened);
      const over = later(r, "b-1").state;
      // A call this journal never held is refused the same way, and that is the intended cost: the
      // floor is about the journal, not about one call.
      r.observe([start("b-never")], "b-never", () => [CONSENT]);
      const stranger = r.read({ threadId: THREAD, toolCallId: "b-never", consentIds: [CONSENT] }).state;
      c(
        "9 a revocation's leftover is held to the same count as an eviction's, and when that count drops it the call stays missing instead of opening, as does a call the journal never held",
        under === "missing" && underCount === 0 && over === "missing" && stranger === "missing" && r.drops["recording-saturated"] === 2,
        { under, underCount, over, stranger, saturated: r.drops["recording-saturated"] },
      );
    }

    // THE REVOCATION ORDERING IN FULL: a running call, its only consent revoked, a second consent
    // placed, then the call's START replayed before its arguments and result arrive.
    {
      const journal = new ToolResultJournal();
      const r = new ToolResultRecorder({ threadId: THREAD, journal });
      r.observe([start("v-1")], "v1-a", () => [CONSENT]);
      c("9 revocation: the call is live for its own consent first", r.read({ threadId: THREAD, toolCallId: "v-1", consentIds: [CONSENT] }).state === "pending");
      r.revoke(CONSENT);
      // The later consent's frontier admits the replayed START, and the journal refuses it anyway.
      r.observe([start("v-1")], "v1-replay", () => [OUTSIDER]);
      r.observe([toolCallArgs({ toolCallId: "v-1", delta: COORDINATES, timestamp: 3 }), toolCallResult({ messageId: "v-1#m", toolCallId: "v-1", content: MARK_RESULT, timestamp: 5 })], "v1-result", () => [OUTSIDER]);
      const toLater = r.read({ threadId: THREAD, toolCallId: "v-1", consentIds: [OUTSIDER] });
      const toRevoked = r.read({ threadId: THREAD, toolCallId: "v-1", consentIds: [CONSENT] });
      // CONTROL: a call that never existed opens for the later consent in the same recorder.
      r.observe([start("v-2")], "v2-a", () => [OUTSIDER]);
      const fresh = r.read({ threadId: THREAD, toolCallId: "v-2", consentIds: [OUTSIDER] }).state;
      c(
        "9 revocation: a START replayed after a later consent's frontier opens nothing, that consent never reads the result, the revoked consent reads missing too, and a call that never existed still opens",
        toLater.state === "missing" && !JSON.stringify(toLater).includes(MARK_RESULT) && toRevoked.state === "missing" && fresh === "pending",
        { toLater: toLater.state, toRevoked: toRevoked.state, fresh },
      );
      c("9 revocation: neither answer carries anything beyond the state", Object.keys(toLater).join(",") === "state" && Object.keys(toRevoked).join(",") === "state", { toLater: Object.keys(toLater), toRevoked: Object.keys(toRevoked) });
    }

    // The class is closed by construction: every removal of an entry goes through one of the two
    // named paths, so a removal added later cannot quietly skip the shadow. Source-read, because
    // what it checks is that no THIRD removal site exists.
    {
      const source = readFileSync(join(ROOT, "extensions/connector-core/src/tool-result-journal.ts"), "utf8");
      const lines = source.split("\n");
      const removals = lines.map((line, i) => ({ line: line.trim(), n: i + 1 })).filter((l) => l.line.includes("#entries.delete("));
      // The nearest member header above the line, PUBLIC ONES INCLUDED. Walking back to the nearest
      // private one would read a delete inside a public method as belonging to whichever private
      // method happened to sit above it in the file.
      const header = /^ {2}(?:static |get |set |async )*(?:constructor|#?[A-Za-z][\w$]*)\(/;
      const inside = (n: number): boolean => {
        const found = lines.slice(0, n).reverse().find((l) => header.test(l))?.trim() ?? "";
        return found.startsWith("#retire(") || found.startsWith("#expire(");
      };
      c(
        "9 (source-read, not exercised) every entry removal is inside #retire or #expire, so no third site can drop an entry without deciding about the shadow",
        removals.length === 2 && removals.every((r2) => inside(r2.n)),
        removals,
      );
    }
  }

  // ── THE HOST SWITCH: OFF BY DEFAULT ────────────────────────────────────────────────────────────
  await block("host-switch", async () => {
    // `fresh` passes the option explicitly, so build this one by hand: the DEFAULT is what is under
    // test, and a suite that always passes the flag never measures it.
    const d = join(dir, "host-default");
    mkdirSync(d, { recursive: true });
    const src = join(d, "session.jsonl");
    writeFileSync(src, "");
    const wal = await EventWal.open(join(d, "wal.json"), { space: SPACE, threadId: THREAD, principal: PRINCIPAL_KEY, subjectMayExist: false });
    const source = new JsonlFileSource<Rec>(src);
    const em = await AguiEmitter.start({ endpoint: new FakeEndpoint(), wal, subjectFrontier: memorySubjectFrontier(), source, map: mapper });
    await em.pump();
    // Place the position through the raw frontier queue, so this measures the RECORDING and not the
    // activation refusal 1.8 already covers.
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    append(src, ...call("t-off", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await em.pump();
    c("host-switch the recorder is OFF by default: a consent plus an invoke records nothing", em.readToolResult({ threadId: THREAD, toolCallId: "t-off", consentIds: [CONSENT] }).state === "missing");
    c("host-switch the frontier was still placed, so the silence is the recorder's", em.eligibleAt(0).includes(CONSENT), em.eligibleAt(0));

    // CONTROL: the identical sequence with the option on records.
    const on = await fresh("host-on");
    on.em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await on.source.end()), generation: () => 1 });
    append(on.src, ...call("t-on", INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
    await on.em.pump();
    c("host-switch CONTROL with the option on the identical sequence records", on.em.readToolResult({ threadId: THREAD, toolCallId: "t-on", consentIds: [CONSENT] }).state === "available");
  });

  // ── WHICH ADAPTERS PASS THE OPTION (SOURCE-READ, NOT EXERCISED) ────────────────────────────────
  // A real adapter construction needs a connected mesh agent, a broker and a harness process, so
  // these cells READ the construction sites. They are named so no reader mistakes them for a run.
  {
    const ON = [
      "extensions/connector-claude-code/src/claude-events.ts",
      "extensions/connector-opencode/src/event-holder.ts",
      "extensions/connector-opencode/src/plugin2.ts",
      "extensions/connector-opencode/src/personal-events2.ts",
    ];
    const OFF = [
      "extensions/connector-claude-code/src/structured-events.ts",
      "extensions/connector-codex/src/codex-events.ts",
      "extensions/connector-codex/src/personal-events.ts",
      "extensions/connector-hermes/src/events.ts",
      "extensions/pi/src/events.ts",
      "extensions/connector-jcode/src/event-plane.ts",
    ];
    // The reading is STRUCTURAL, through the TypeScript parser, the way `required-arg-seam.smoke.ts`
    // reads its own call sites. Counting two substrings answers a different question: a file that
    // starts two emitters and flags one of them twice has equal counts, and so does a file that
    // starts one emitter with no option and names the option once in a comment. Both pass a count
    // and both are a session recording without its host asking.
    //
    // A start whose options arrive through a spread or a variable is UNDECIDABLE, and both rules
    // below treat that as a failure. This option decides who may read a session's private tool
    // results, so a reader that cannot see the value must not answer the permissive thing for it.
    for (const path of [...ON, ...OFF]) {
      const verdicts = emitterStarts(readFileSync(join(ROOT, path), "utf8"), path);
      const on = ON.includes(path);
      c(
        `adapter ${on ? "ON" : "OFF"} (source-read, not exercised) ${path} ${on ? "passes the option at every emitter it starts" : "starts an emitter and passes the option at none"}`,
        on ? allOn(verdicts) : noneCarry(verdicts),
        verdicts,
      );
    }

    // The reader's own fixtures: in-memory sources, each with the verdict it must produce and the
    // rule it must fail. No adapter is altered to test the reader, here or anywhere.
    const fixtures: [string, string, StartVerdict[]][] = [
      ["an object literal passing the option", "await AguiEmitter.start({ endpoint, wal, recordToolResults: true });", ["on"]],
      ["an object literal without it", "await AguiEmitter.start({ endpoint, wal });", ["absent"]],
      ["no options argument at all", "await AguiEmitter.start();", ["absent"]],
      ["the option only in a comment", "// recordToolResults: true\nawait AguiEmitter.start({ endpoint });", ["absent"]],
      ["the option only in a string", 'const s = "recordToolResults: true";\nawait AguiEmitter.start({ endpoint });', ["absent"]],
      ["two starts with the option on one", "AguiEmitter.start({ recordToolResults: true });\nAguiEmitter.start({ endpoint });", ["on", "absent"]],
      ["options reached through a spread", "AguiEmitter.start({ ...options, endpoint });", ["unreadable"]],
      ["a spread after the option", "AguiEmitter.start({ recordToolResults: true, ...rest });", ["unreadable"]],
      ["the option after a spread", "AguiEmitter.start({ ...rest, recordToolResults: true });", ["on"]],
      ["the option from a variable", "AguiEmitter.start({ recordToolResults: flag });", ["unreadable"]],
      ["the option as a shorthand", "AguiEmitter.start({ recordToolResults });", ["unreadable"]],
      ["the option set to a false literal", "AguiEmitter.start({ recordToolResults: false });", ["unreadable"]],
      ["a computed key", "AguiEmitter.start({ [k]: true, endpoint });", ["unreadable"]],
      ["a whole options object from a variable", "AguiEmitter.start(options);", ["unreadable"]],
      ["another type's start", "OtherThing.start({ endpoint });", []],
      ["no start at all", "const x = 1;", []],
    ];
    for (const [what, source, expected] of fixtures) {
      const verdicts = emitterStarts(source, "fixture.ts");
      c(`adapter reader fixture: ${what} reads as ${expected.join("+") || "no start"}`, verdicts.join("+") === expected.join("+"), verdicts);
    }
    // The same two rules the adapters are judged by, over the fixtures that must fail them. A
    // fixture is found by its name, so an added row cannot quietly move one of these onto another.
    const fixture = (what: string): StartVerdict[] => {
      const row = fixtures.find(([name]) => name === what);
      if (row === undefined) throw new Error(`no fixture named ${what}`);
      return emitterStarts(row[1], "fixture.ts");
    };
    c("adapter reader: a start lacking the option fails the ON rule", !allOn(fixture("two starts with the option on one")));
    c("adapter reader: the option only in a comment fails the ON rule", !allOn(fixture("the option only in a comment")));
    c("adapter reader: an unreadable start fails the ON rule", !allOn(fixture("options reached through a spread")));
    c("adapter reader: an unreadable start fails the OFF rule", !noneCarry(fixture("options reached through a spread")));
    c("adapter reader: a start passing a false literal fails the OFF rule", !noneCarry(fixture("the option set to a false literal")));
    c("adapter reader: a start passing the option fails the OFF rule", !noneCarry(fixture("an object literal passing the option")));
    c("adapter reader: a file that starts no emitter fails both rules", !allOn([]) && !noneCarry([]));
    // THE RUNTIME HALF. Reading a source says which adapters pass the option; it cannot say the
    // option still arms anything. So the verdict read from one enabled and one not-enabled adapter
    // is applied to a REAL emitter, which then does or does not record a `cotal_invoke`. What this
    // does NOT do is build the adapter's own emitter: that needs a connected mesh agent and a
    // broker, and the holder keeps its emitter private (`agui-holder.ts:116`), so there is nothing
    // to assert on from outside it.
    const arming = async (path: string, name: string): Promise<{ verdict: StartVerdict; state: string }> => {
      const [verdict = "unreadable"] = emitterStarts(readFileSync(join(ROOT, path), "utf8"), path);
      const f = await fresh(name, { record: verdict === "on" });
      f.em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await f.source.end()), generation: () => 1 });
      append(f.src, ...call(`t-${name}`, INVOKE, { endpoint: "com.example.orders", command: "list" }, MARK_RESULT));
      await f.em.pump();
      return { verdict, state: f.em.readToolResult({ threadId: THREAD, toolCallId: `t-${name}`, consentIds: [CONSENT] }).state };
    };
    const armed = await arming("extensions/connector-claude-code/src/claude-events.ts", "arm-on");
    const unarmed = await arming("extensions/connector-claude-code/src/structured-events.ts", "arm-off");
    c(
      "adapter arming (each adapter's source verdict applied to a real emitter) the transcript path's option records a cotal_invoke and the structured stream's absence of it records nothing",
      armed.verdict === "on" && armed.state === "available" && unarmed.verdict === "absent" && unarmed.state === "missing",
      { armed, unarmed },
    );

    // The "and nothing else" half: no other shipped source file names the option at all.
    const named = execFileSync("git", ["grep", "-l", "recordToolResults", "--", "*/src/*.ts"], { cwd: ROOT, encoding: "utf8" })
      .split("\n")
      .filter((line) => line.length > 0)
      .sort();
    const expected = [...ON, "extensions/connector-core/src/agui-emitter.ts"].sort();
    c("adapter census (source-read, not exercised) exactly the declared files name the option", named.join("\n") === expected.join("\n"), { named, expected });
  }

  // ── END TO END ON THE CLAUDE CODE TRANSCRIPT PATH (HAND-BUILT FIXTURE) ─────────────────────────
  // The fixture is HAND-BUILT: no redacted capture in this repo holds a `cotal_invoke` call. The
  // mapper is the adapter's real one, so the ids these records pair by are the transcript's own.
  await block("end-to-end", async () => {
    const d = join(dir, "claude-transcript");
    mkdirSync(d, { recursive: true });
    const src = join(d, "session.jsonl");
    writeFileSync(src, "");
    const wal = await EventWal.open(join(d, "wal.json"), { space: SPACE, threadId: THREAD, principal: PRINCIPAL_KEY, subjectMayExist: false });
    const source = new JsonlFileSource<ClaudeEntry>(src);
    const claude = createClaudeMapper({ threadId: THREAD, mintRunId: () => "run-claude-1" });
    const em = await AguiEmitter.start({ endpoint: new FakeEndpoint(), wal, subjectFrontier: memorySubjectFrontier(), source, map: claude.map, recordToolResults: true });
    await em.pump();
    em.queueFrontier({ consentId: CONSENT, at: Promise.resolve(await source.end()), generation: () => 1 });
    const records: Partial<ClaudeEntry>[] = [
      {
        uuid: "tr-prompt",
        type: "user",
        timestamp: "2026-12-20T00:00:00.000Z",
        origin: { kind: "human" },
        message: { role: "user", content: "call the endpoint" } as ClaudeEntry["message"],
      },
      {
        uuid: "tr-call",
        type: "assistant",
        timestamp: "2026-12-20T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_tr1", name: INVOKE, input: { endpoint: "com.example.orders", instance: "01hzzzinstance0000000000001", command: "list", args: { note: MARK_ARGS } } }],
        } as ClaudeEntry["message"],
      },
      {
        uuid: "tr-result",
        type: "user",
        timestamp: "2026-12-20T00:00:02.000Z",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_tr1", content: MARK_RESULT }] } as ClaudeEntry["message"],
      },
    ];
    appendFileSync(src, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await em.pump();
    const answer = em.readToolResult({ threadId: THREAD, toolCallId: "toolu_tr1", consentIds: [CONSENT] });
    const env = envelopeOf(answer);
    c("end-to-end (hand-built fixture) the transcript's cotal_invoke is recorded", answer.state === "available", answer.state);
    c("end-to-end (hand-built fixture) the envelope names the endpoint", env?.endpoint === "com.example.orders", env?.endpoint);
    c("end-to-end (hand-built fixture) the envelope names the operation", env?.operation === "list", env?.operation);
    c("end-to-end (hand-built fixture) the envelope names the pinned instance", env?.instance === "01hzzzinstance0000000000001", env?.instance);
    c("end-to-end (hand-built fixture) the result is the transcript's tool_result", env?.result === MARK_RESULT);
    c("end-to-end (hand-built fixture) the transcript's arguments reached no entry", !JSON.stringify(answer).includes(MARK_ARGS));
  });

  // A count floor, so a file that dies half-way cannot read as green: the harness prints the pass
  // tally either way, and "0 failed" from a run that executed nothing is the false green here.
  const FLOOR = 255;
  c(`the run executed at least ${FLOOR} cells`, pass >= FLOOR, pass);

  console.log(`tool-result-recorder smoke: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
} catch (e) {
  console.error("FATAL:", e);
  process.exit(1);
} finally {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
