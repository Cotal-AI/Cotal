/**
 * Codex rollout records to AG-UI events.
 *
 * The durable record is the thread's rollout JSONL, not the app-server notification stream. The
 * stream cannot make brackets legal across a restart, which is the property the emitter exists to
 * provide, so the file is the record of truth and the stream is only how the host learns a thread
 * id.
 *
 * Every rollout record is `{timestamp, type, payload}`. `type` is the envelope kind
 * (`response_item`, `event_msg`, `session_meta`, `turn_context`, `world_state`, `compacted`) and
 * `payload.type` is the inner kind for the first two. This mapper reads BOTH, because the same
 * inner name appears under different envelopes and means different things: `agent_message` is an
 * `event_msg` mirror of an assistant turn AND a `response_item` for inter-agent traffic.
 *
 * Derived against a real app-server thread, not against the operator's own
 * sessions: `originator` is `cotal` there and the primer records ahead of the first turn do not
 * occur in an operator corpus at all.
 */
import {
  runStarted,
  runFinished,
  runError,
  textMessageStart,
  textMessageContent,
  textMessageEnd,
  toolCallStart,
  toolCallArgs,
  toolCallEnd,
  toolCallResult,
  toolResultMarker,
  reasoningMessageStart,
  reasoningMessageContent,
  reasoningMessageEnd,
  StreamedParts,
  type AguiEvent,
  type Merged,
  type StreamSeed,
} from "@cotal-ai/connector-core";
import { reportedCondition, type PresenceCondition, type PresenceConditionCode } from "@cotal-ai/core";
import { createCodeMode, type NestedCall, type StartedCall } from "./agui-nested.js";
import { codexToolView } from "./tool-views.js";

/** `cotal` carrying a tool call's view, or nothing when it has none. */
const viewMeta = (view: ReturnType<typeof codexToolView>) => (view ? { cotal: { view } } : {});

/** One rollout line. `payload` is `unknown` on purpose: it crosses in from a file this process did
 *  not write, so every field is checked at the point it is read rather than trusted by its type. */
export interface CodexRecord {
  timestamp?: string;
  type?: string;
  payload?: unknown;
}

type Mapped = { runId: string; events: AguiEvent[] } | null;

export interface CodexMapper {
  map: (record: CodexRecord) => Mapped;
  /** {@link map} over the rollout read with the thread's delta journal. */
  mapMerged: (record: Merged<CodexRecord>) => Mapped;
  /** Drop a run the record stream never closed, when a turn terminal says it ended. Keyed on the
   *  id so a newer run opened in between is left alone. */
  forgetOpenRun: (runId: string) => void;
  /** The run open now with the native turn its `task_started` named, or undefined when no run is
   *  open or the open run's turn is not known (a run resumed from the write-ahead log). This is the
   *  map from a displayed run to Codex's own turn that `steer` resolves (SPEC 13.22). */
  openRun: () => { runId: string; turnId: string } | undefined;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const CODEX_ERROR_CONDITIONS: Record<string, PresenceConditionCode> = {
  contextWindowExceeded: "context",
  sessionBudgetExceeded: "budget",
  usageLimitExceeded: "billing",
  rateLimitExceeded: "rate_limit",
  serverOverloaded: "overloaded",
  internalServerError: "server",
  unauthorized: "auth",
  badRequest: "request",
  cyberPolicy: "request",
  misalignmentPolicyViolation: "request",
  threadRollbackFailed: "failed",
  sandboxError: "failed",
  other: "failed",
};

/** Codex names an error's kind as a string, or as an object whose one key is the kind and whose value
 *  may hold the HTTP status: `{ httpConnectionFailed: { httpStatusCode: 401 } }`. */
function codexErrorKind(info: unknown): { source?: string; status?: unknown } {
  const source = asString(info);
  if (source !== undefined) return { source };
  const [kind, detail] = Object.entries(asRecord(info) ?? {})[0] ?? [];
  const fields = asRecord(detail);
  return kind === undefined ? {} : { source: kind, status: fields?.httpStatusCode ?? fields?.http_status_code };
}

/** The code an HTTP status stands for. It decides before the error's kind: Codex reports a refused
 *  sign-in as `httpConnectionFailed` with 401. */
function statusCondition(status: unknown): PresenceConditionCode | undefined {
  if (typeof status !== "number" || status < 400 || status > 599) return undefined;
  if (status === 401) return "auth";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "server" : "request";
}

/** Map the failed-turn record Codex emits: its native codexErrorInfo names the source. */
export function codexCondition(error: unknown, since = Date.now()): PresenceCondition | undefined {
  if (error === null || error === undefined) return undefined;
  const record = asRecord(error);
  const { source, status } = codexErrorKind(record?.codexErrorInfo ?? record?.codex_error_info);
  const willRetry = record?.willRetry === true || record?.will_retry === true;
  const code = statusCondition(status) ?? (source === undefined ? undefined : CODEX_ERROR_CONDITIONS[source]) ?? "failed";
  return reportedCondition(willRetry ? "retrying" : code, { source, status, since });
}

/** A record's clock. Rollout timestamps are ISO strings; a record without a parseable one falls
 *  back to the last good clock rather than to `Date.now()`, because a wall clock read at replay
 *  time would date a year-old record to today. */
function clock(record: CodexRecord, last: number): number {
  const t = asString(record.timestamp);
  if (t === undefined) return last;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : last;
}

/** The text of a `content` array, which the rollout writes as `[{type, text}]`. Both
 *  `input_text` and `output_text` carry `text`; anything else (an `input_image`) contributes
 *  nothing rather than throwing, because a turn that attached an image still has text worth
 *  publishing. */
function contentText(payload: Record<string, unknown>): string {
  const parts = payload.content;
  if (!Array.isArray(parts)) return "";
  let out = "";
  for (const p of parts) {
    const r = asRecord(p);
    const t = r === undefined ? undefined : asString(r.text);
    if (t !== undefined) out += t;
  }
  return out;
}

/** A tool output. `function_call_output.output` is a UNION in the corpus, `str` on 6 353 records
 *  and `list` on 380, and `custom_tool_call_output` skews the other way. Serializing the non-string
 *  form is the only reading that does not throw on one of the two shapes. */
function outputText(payload: Record<string, unknown>): string {
  const o = payload.output;
  if (typeof o === "string") return o;
  if (o === undefined || o === null) return "";
  try {
    return JSON.stringify(o);
  } catch {
    return "";
  }
}

/**
 * Whether a tool's end record says the call failed, or `undefined` when the record is not an end
 * record or does not say. A `function_call_output` carries no error flag, so these records are the
 * only source. An MCP result without `isError` succeeded, as the MCP schema defines it.
 */
function endFailed(inner: string | undefined, payload: Record<string, unknown>): boolean | undefined {
  if (inner === "exec_command_end") return typeof payload.exit_code === "number" ? payload.exit_code !== 0 : undefined;
  if (inner === "patch_apply_end") return typeof payload.success === "boolean" ? !payload.success : undefined;
  if (inner !== "mcp_tool_call_end") return undefined;
  const result = asRecord(payload.result);
  if (result === undefined) return undefined;
  if ("Err" in result) return true;
  const ok = asRecord(result.Ok);
  return ok === undefined ? undefined : ok.isError === true;
}

/** What the open run's end records said about each call, until its output is mapped. An end record
 *  that comes after its output, as for a command still running when its output is written, stays
 *  until the run closes. */
function createFailedCalls() {
  const failedCalls = new Map<string, boolean>();
  return {
    clear: (): void => failedCalls.clear(),
    /** Notes what an `event_msg` record says about its call, when it is an end record that says. */
    note(inner: string | undefined, payload: Record<string, unknown>): void {
      const failed = endFailed(inner, payload);
      const callId = asString(payload.call_id);
      if (failed !== undefined && callId !== undefined) failedCalls.set(callId, failed);
    },
    /** What the end records said about `toolCallId`, read once. */
    take(toolCallId: string): boolean | undefined {
      const isError = failedCalls.get(toolCallId);
      failedCalls.delete(toolCallId);
      return isError;
    },
  };
}

/**
 * A tool output's result unit. The marker rides in the same unit as the result. The fence keeps the
 * result off the public channel, and a read that starts with this record then still has a public
 * unit for the payload rail to follow. Without it the emitter refuses the read, and re-reads it
 * forever.
 */
function resultEvents(toolCallId: string, payload: Record<string, unknown>, isError: boolean | undefined, ts: number): AguiEvent[] {
  // The `messageId` every connector owes on a tool result. Codex has no message id for one:
  // the record's own `id`, present on 2 437 of 6 733, is the response item's id and not a
  // message's. Synthesized from the call id so it is STABLE across a replay of the same
  // record, which a mint would not be.
  const messageId = `res:${toolCallId}`;
  return [
    toolCallResult({ messageId, toolCallId, content: outputText(payload), timestamp: ts, ...(isError === undefined ? {} : { cotal: { isError } }) }),
    toolResultMarker({ toolCallId, ...(isError === undefined ? {} : { isError }), timestamp: ts }),
  ];
}

/** A call code mode's script made, as its start: its name and its arguments, whole. */
function startEvents(call: StartedCall, ts: number): AguiEvent[] {
  return [
    toolCallStart({ toolCallId: call.id, toolCallName: call.name, timestamp: ts }),
    toolCallArgs({ toolCallId: call.id, delta: JSON.stringify(call.args), timestamp: ts, ...viewMeta(codexToolView(call.name, call.args)) }),
    toolCallEnd({ toolCallId: call.id, timestamp: ts }),
  ];
}

/** A call code mode's script made that has ended: its start unless that was published, then its
 *  result. */
function nestedEvents(call: NestedCall, opened: boolean, ts: number): AguiEvent[] {
  return [...(opened ? [] : startEvents(call, ts)), ...resultEvents(call.id, { output: call.output }, call.isError, ts)];
}

/** The delta journal's key for the agent message or reasoning summary Codex streams as item `itemId`.
 *  The item id is the saved record's `id`, which a part mapped whole publishes under, so the key adds
 *  a prefix. */
export function codexStreamKey(itemId: string): string {
  return `stream:${itemId}`;
}

/** A saved assistant message or reasoning summary. One that streamed sends the rest of its text and
 *  its END under the stream key. Any other is published whole, after the END of a stream whose text
 *  it does not continue. */
function savedPart(streams: StreamedParts, kind: "text" | "reasoning", messageId: string, text: string, ts: number): AguiEvent[] {
  const closed = streams.saved(codexStreamKey(messageId), text, ts);
  if (!closed.mapAsNew) return closed.events;
  const whole = kind === "text"
    ? [textMessageStart({ messageId, timestamp: ts, role: "assistant" }), textMessageContent({ messageId, delta: text, timestamp: ts })]
    : [reasoningMessageStart({ messageId, timestamp: ts }), reasoningMessageContent({ messageId, delta: text, timestamp: ts })];
  return [...closed.events, ...whole, kind === "text" ? textMessageEnd({ messageId, timestamp: ts }) : reasoningMessageEnd({ messageId, timestamp: ts })];
}

/**
 * A delta journal line. Read inside a run, it streams its parts and ends the ones it names. Read
 * with no run open, it publishes nothing, and its keys are closed, so a later line cannot open a
 * message partway through its text.
 */
function lineEvents(streams: StreamedParts, runId: string | null, line: Extract<Merged<CodexRecord>, { deltas: unknown }>): Mapped {
  const keys = [...line.deltas.map((d) => d.key), ...(line.ends ?? [])];
  if (runId === null) {
    streams.end(keys, line.timestamp);
    return null;
  }
  const events = [...line.deltas.flatMap((d) => streams.delta(d, line.timestamp)), ...streams.end(line.ends ?? [], line.timestamp)];
  return events.length > 0 ? { runId, events } : null;
}

/** A journal line read inside a run: its streamed parts, then the calls its records stand for, a
 *  plan as the whole update_plan call and a started call as its start. */
function mergedLine(streams: StreamedParts, codeMode: ReturnType<typeof createCodeMode>, runId: string | null, line: Extract<Merged<CodexRecord>, { deltas: unknown }>): Mapped {
  const streamed = lineEvents(streams, runId, line);
  if (runId === null) return streamed;
  const calls = (line.records ?? []).flatMap((r) => {
    const j = codeMode.journaled(r);
    if (j === undefined) return [];
    return j.ended ? nestedEvents(j.call, false, line.timestamp) : startEvents(j.call, line.timestamp);
  });
  return calls.length === 0 ? streamed : { runId, events: [...(streamed?.events ?? []), ...calls] };
}

/**
 * @param threadId The native thread id, which is `session_meta.payload.id` and the rollout
 *  filename key. Passed in rather than read from the file: the caller resolved the path FROM this
 *  id, so reading it back would make the two independently derivable and let them disagree.
 * @param mintRunId Injected so a test can make runs deterministic without the mapper owning a
 *  source of randomness.
 * @param resumeRunId The WAL's already-open AG-UI run after a process-local mapper was lost. The
 *  source cursor is ordered, so the next native task terminal closes this run before another task
 *  can start. Without this handoff, the terminal is dropped and the next RUN_STARTED collides with
 *  the WAL bracket that correctly survived the outage.
 * @param seed The stream state {@link streamSeed} rebuilt for a restarted emitter.
 * @param reasoning Whether the launch asked for reasoning events. Off by default: reasoning is the
 *  model's private working, so a reasoning record publishes nothing without it.
 */
export function createCodexMapper(opts: { threadId: string; mintRunId: () => string; resumeRunId?: string; seed?: StreamSeed; reasoning?: boolean }): CodexMapper {
  const { threadId, mintRunId, resumeRunId } = opts;
  const streams = new StreamedParts(opts.seed);
  let open: string | null = resumeRunId ?? null;
  /** The turn this run was opened for, so an abort or a completion for a DIFFERENT turn cannot
   *  close it. Codex retries a failed turn with a fresh turn id, and each retry is its own run. */
  let openTurn: string | undefined;
  let last = 0;
  const failedCalls = createFailedCalls();
  const codeMode = createCodeMode();

  const map = (record: CodexRecord): Mapped => {
    // A LINE THAT IS NOT AN OBJECT IS A DROP, NOT A THROW, and the difference is the whole plane.
    // `JsonlFileSource` hands over `JSON.parse(line)` unchecked, so a line reading `null` arrives
    // here as `null` and every field read below would throw. A throw from a mapper does not lose
    // one record: it kills the emitter, the holder is terminal on error, and the seat publishes
    // nothing for the rest of its life with one log line inside its own process as the only trace.
    // `typeof null === "object"`, so null is named rather than implied.
    if (record === null || typeof record !== "object") return null;
    const envelope = asString(record.type);
    const payload = asRecord(record.payload);
    if (envelope === undefined || payload === undefined) return null;
    const ts = clock(record, last);
    last = ts;
    const inner = asString(payload.type);

    // ---- run brackets -------------------------------------------------------------------
    if (envelope === "event_msg" && inner === "task_started") {
      // A second `task_started` while a run is open would be illegal downstream. It is not
      // reachable in a rollout (a turn always terminates before the next starts) and it is
      // DROPPED rather than force-closed, because inventing a terminal for a run whose real
      // terminal may still arrive publishes an outcome that never happened.
      if (open !== null) return null;
      const runId = mintRunId();
      open = runId;
      openTurn = asString(payload.turn_id);
      failedCalls.clear();
      codeMode.clear();
      return { runId, events: [runStarted({ threadId, runId, timestamp: ts })] };
    }

    if (envelope === "event_msg" && inner === "task_complete") {
      if (open === null) return null;
      const turn = asString(payload.turn_id);
      if (turn !== undefined && openTurn !== undefined && turn !== openTurn) return null;
      const runId = open;
      // ANY non-null error is a FAILED TURN, whatever shape it arrives in. Reading only the object
      // shape would publish a failure as a success the moment Codex wrote a bare string there, and a
      // run that ended badly reported as finished is a silent wrong rather than a missing event.
      // MEASURED: all 6 error values in 1 785 real `task_complete` records are objects carrying
      // `message` and `codex_error_info`, and zero are strings, so this costs nothing today and
      // removes a shape that could lie tomorrow.
      const errRecord = asRecord(payload.error);
      const errText = asString(payload.error);
      const failed = payload.error !== null && payload.error !== undefined;
      open = null;
      openTurn = undefined;
      // MEASURED, not assumed: a failed turn writes NO `event_msg/error` record at all. The
      // failure is carried here, and a mapper keyed on `event_msg/error` for RUN_ERROR publishes
      // nothing for a real failure. `event_msg/error` occurs 2 times in 74 031 corpus records;
      // this field is the actual path. RUN_ERROR closes the run on its own, so no RUN_FINISHED
      // follows it.
      if (failed) {
        const message = asString(errRecord?.message) ?? errText ?? "codex turn failed";
        const code = asString(errRecord?.codex_error_info);
        return { runId, events: [...streams.endAll(ts), runError({ message, timestamp: ts, ...(code ? { code } : {}) })] };
      }
      return { runId, events: [...streams.endAll(ts), runFinished({ threadId, runId, timestamp: ts, outcome: { type: "success" } })] };
    }

    if (envelope === "event_msg" && inner === "turn_aborted") {
      if (open === null) return null;
      const turn = asString(payload.turn_id);
      if (turn !== undefined && openTurn !== undefined && turn !== openTurn) return null;
      const runId = open;
      open = null;
      openTurn = undefined;
      // `turn_id` is NOT required here. One corpus reading has it on 61 of 61 and another on 18 of
      // 19, and a mapper that threw on a missing one would convert a rare heterogeneity into a
      // dead stream. The interrupt id falls back to the run when the record does not name a turn.
      const id = turn ?? runId;
      const reason = asString(payload.reason) ?? "aborted";
      return {
        runId,
        events: [...streams.endAll(ts), runFinished({ threadId, runId, timestamp: ts, outcome: { type: "interrupt", interrupts: [{ id, reason }] } })],
      };
    }

    // Everything below belongs INSIDE a run. A record that arrives outside one is dropped rather
    // than given a synthetic run: the primer that materializes the rollout writes five records
    // ahead of the first `task_started`, and all five are withheld anyway.
    if (open === null) return null;
    const runId = open;

    if (envelope === "event_msg") failedCalls.note(inner, payload);

    // ---- code mode (agui-nested.ts) -------------------------------------------------------
    if (envelope === "response_item" && codeMode.hides(inner, payload)) return null;
    if (envelope === "event_msg" && inner === "item_completed") {
      const n = codeMode.nested(payload);
      return n === undefined ? null : { runId, events: nestedEvents(n.call, n.opened, ts) };
    }

    // ---- assistant text -----------------------------------------------------------------
    if (envelope === "response_item" && inner === "message") {
      const role = asString(payload.role);
      // WITHHELD: the user's own words and the developer instructions. This is the authorship
      // ruling, and it is load-bearing twice over: `events.<owner>.<actor>` carries a different
      // read ACL from the channel the user typed into, so republishing their prompt there widens
      // who can read it.
      if (role !== "assistant") return null;
      const text = contentText(payload);
      if (text.length === 0) return null;
      return { runId, events: savedPart(streams, "text", asString(payload.id) ?? `msg:${runId}:${ts}`, text, ts) };
    }

    // The `event_msg` mirror of the same assistant turn. Dropped, or every reply publishes twice.
    if (envelope === "event_msg" && (inner === "agent_message" || inner === "agent_reasoning")) return null;
    // Withheld user traffic, in both the shapes the rollout writes it: a real thread emits the
    // same 291 bytes as BOTH a `response_item/message role=user` and an `event_msg/user_message`.
    if (envelope === "event_msg" && inner === "user_message") return null;

    // ---- reasoning ----------------------------------------------------------------------
    if (envelope === "response_item" && inner === "reasoning") {
      const summary = payload.summary;
      if (opts.reasoning !== true || !Array.isArray(summary)) return null;
      let text = "";
      for (const p of summary) {
        const r = asRecord(p);
        const t = r === undefined ? undefined : asString(r.text);
        if (t !== undefined) text += t;
      }
      // `encrypted_content` is present on every reasoning record and is NOT published: it is
      // opaque to this plane and publishing it would put bytes on the subject that no renderer
      // can read. A record whose summary is empty therefore carries nothing to emit.
      if (text.length === 0) return null;
      return { runId, events: savedPart(streams, "reasoning", asString(payload.id) ?? `rsn:${runId}:${ts}`, text, ts) };
    }

    // ---- tool calls ---------------------------------------------------------------------
    if (envelope === "response_item" && (inner === "function_call" || inner === "custom_tool_call")) {
      // The NATIVE `call_id`, never a synthesized key: it is present on 6 734 of 6 734
      // `function_call` records and on all 2 324 `custom_tool_call` records, and it is the only
      // value the matching output record carries to join on.
      const toolCallId = asString(payload.call_id);
      if (toolCallId === undefined) return null;
      const toolCallName = asString(payload.name) ?? "tool";
      const args = asString(payload.arguments) ?? asString(payload.input) ?? "";
      return {
        runId,
        events: [
          toolCallStart({ toolCallId, toolCallName, timestamp: ts }),
          ...(args.length > 0 ? [toolCallArgs({ toolCallId, delta: args, timestamp: ts, ...viewMeta(codexToolView(toolCallName, args)) })] : []),
          toolCallEnd({ toolCallId, timestamp: ts }),
        ],
      };
    }

    if (envelope === "response_item" && (inner === "function_call_output" || inner === "custom_tool_call_output")) {
      const toolCallId = asString(payload.call_id);
      if (toolCallId === undefined) return null;
      return { runId, events: resultEvents(toolCallId, payload, failedCalls.take(toolCallId), ts) };
    }

    // Unmapped in v1, and stated rather than dropped silently: `world_state`, `turn_context`,
    // `session_meta`, `token_count`, `thread_settings_applied`, `sub_agent_activity`,
    // `compacted`, `context_compacted`, the exec/patch/mcp/web-search `event_msg` families (their
    // end records only set a result's `isError`), and the `_end`-only tool families that have no
    // begin record to bracket against.
    return null;
  };

  return {
    map,
    mapMerged: (record) => ("deltas" in record ? mergedLine(streams, codeMode, open, record) : map(record.harness)),
    forgetOpenRun: (runId: string): void => {
      if (open === runId) {
        open = null;
        openTurn = undefined;
      }
    },
    openRun: () => (open !== null && openTurn !== undefined ? { runId: open, turnId: openTurn } : undefined),
  };
}
