/**
 * §3.1 — the Claude Code session JSONL → AG-UI event mapping.
 *
 * This is the record-shaped half of the cutover. It lives HERE and not in `connector-core` on
 * purpose: the JSONL entry shape is Claude's, and letting it into the shared layer would be exactly
 * the leak AGENTS.md forbids ("never let an adapter's concepts leak into the shared layers"). What
 * IS shared — the vocabulary, the frame, the bracket machine, the durable read discipline — is
 * imported from `connector-core` and nothing about Claude goes back the other way.
 *
 * ---------------------------------------------------------------------------------------------
 * THREE THINGS THE PLAN DID NOT SETTLE.
 *
 * **(A) The record stream cannot see a turn end.** A hook fires in a different process and writes
 * no JSONL record, so on records alone a run closes only when the next prompt opens one, and the
 * last run of a session never closes. The `Stop` and `StopFailure` hooks therefore close the open
 * run through the emitter holder (`AguiEmitterHolder.closeRun`) at the real boundary, and the
 * holder reports the closed run back through {@link ClaudeMapper.forgetOpenRun}.
 *
 * **(B) `origin.kind === "human"` OPENS NO RUN IN ANY AGENT-DRIVEN SESSION — MEASURED on three, and
 * this is why the mapping smoke reads a real session rather than a fixture.** §3.1's rule is right
 * about what it excludes (peer/mesh injections, task notifications, resumed-session summaries). The
 * problem is what is left to select. Partitioned by CONTENT SHAPE, not just counted:
 *
 *   | session | user entries | `tool_result` | mesh (`origin.kind:"channel"`) | compact summary | human |
 *   | --- | --- | --- | --- | --- | --- |
 *   | interactive, 5938 rec | 892 | 824 | 67 | 1 | **0** |
 *   | headless `claude -p`, 30 rec | 5 | 3 | 0 | 0 | **0** (2 prompts, `promptSource:"sdk"`) |
 *   | agent session, 1088 rec | 90 | 86 | 4 | 0 | **0** |
 *
 * **`kind:"human"` occurs zero times — but so does a human.** `~/.claude/history.jsonl`, which
 * records typed prompts through a different mechanism entirely, reports **0** for all three sessions
 * and 0 for this worktree. The two sources agree, so zero matches is the CORRECT result on these
 * captures and NOT evidence the rule is wrong. **The rule is unexercised here, not disproven.**
 *
 * **AND IT IS EXERCISED ELSEWHERE — read the mapping rationale below before reading these numbers as
 * a defect.** That section measured a real session a person was driving and counted `kind:"human"`
 * **44 times**, with `promptSource: "typed"`/`"queued"`, beside 3068 `kind:"channel"` injections. So
 * the predicate does select, on a session that contains the thing it selects. The three captures
 * here simply contain none. **Both numbers belong together; either alone misleads.**
 *
 * **WHAT OPENS A RUN WHEN NOBODY TYPES.** A mapping that sends every non-`human` origin to
 * *nothing* opens no run on an agent-driven session, and the connector emits nothing there. The
 * session the mapping was derived from had a human typing 44 times alongside its 3068 mesh
 * messages; a spawned lane seat has **0 and 67**.
 *
 * **THE RULE: run-opening and attribution are two predicates, not one doing both jobs.** A run
 * opens only on an `origin.kind` that {@link ORIGIN_RULE} ENUMERATES as a turn, never on an
 * inferred one; the same table names the kinds that are known and not a turn, and absent `origin`
 * gets its own enumeration over `promptSource` in {@link ABSENT_ORIGIN_RULE}. Attribution rides as
 * `cotal.turnSource` — **a field on the run, never a gate on it**. The privacy argument holds: a
 * `RUN_STARTED` attributed to a peer republishes no message body, so a peer-initiated turn can be a
 * turn without re-emitting the peer's content. The values live only in those two tables.
 *
 * On the 5938-record session the real mapper opens **67 runs** and emits **5217 events**.
 *
 * **DO NOT "FIX" THIS BY TREATING ABSENT `origin` AS HUMAN.** In a Claude session `user` is also the
 * role of a TOOL RESULT: that predicate selects **825** of the interactive session's 892 user
 * entries, and the single non-tool-result among them is a **context-compaction summary**
 * (`isCompactSummary`), so the true human count is 0 and the predicate over-matches by 825. It would
 * not emit nothing — it would emit a flood, each entry opening a run, which looks like the connector
 * working.
 *
 * **The rule is not guessed at.** `promptSource` is not the selector: it is bounded by the
 * partition it was inferred from, and "sdk" also covers programmatic injection. It is read only
 * inside {@link ABSENT_ORIGIN_RULE}, where there is no `origin.kind` to enumerate — a second table
 * rather than a synthetic member, because an enumeration over `origin.kind` cannot classify a
 * record that has none. Every value outside either table **fails loud** rather than being silently
 * treated as not-a-turn.
 *
 * **(C) `TOOL_CALL_RESULT.messageId` is unstated in §3.1's table** (the row names only
 * `toolCallId`) while the real schema REQUIRES it. It is keyed the same way every other message
 * identity here is — entry `uuid` plus block index — so it is unique, stable, and derived rather
 * than invented at a call site. Raised as a gap in `connector-core`'s constructor doc as well.
 * ---------------------------------------------------------------------------------------------
 *
 * Each `TOOL_CALL_RESULT` is followed by a `cotal.toolResult` marker for the same call, in the same
 * unit and at the same timestamp. The egress fence drops the result, because its content is the
 * tool output, and without the marker a viewer could not tell that a call finished or that it
 * failed. The marker carries the call id and whether the record said `is_error`, and no content:
 * nothing the tool read or returned reaches it.
 *
 * `messageId` is `${uuid}#${blockIndex}` and NOT `message.id`. `message.id` is a provider request
 * id: measured over a real session, 67% of them appear in more than one entry and 59% carry more
 * than one block type, so spending it as an AG-UI message identity opens and closes one id
 * repeatedly and collapses text and reasoning into a single message in the reference reducer. The
 * provider id is preserved as `cotal.providerMessageId`, which is what it is good for.
 */
import {
  type AguiEvent,
  type Merged,
  type RecordMapper,
  runStarted,
  runFinished,
  textMessageStart,
  textMessageContent,
  textMessageEnd,
  toolCallStart,
  toolCallArgs,
  toolCallEnd,
  toolCallResult,
  toolResultMarker,
  CompactionAttempts,
  reasoningMessageStart,
  reasoningMessageContent,
  reasoningMessageEnd,
  splitTurnImagesPrompt,
} from "@cotal-ai/connector-core";
import { AGENT_TURN_IMAGES_MAX } from "@cotal-ai/core";
import { hiddenText, mapStreamLine, savedText, type ClaudeStreamState } from "./claude-stream.js";
import { claudeToolView } from "./tool-views.js";
import { splitPromptWithImages } from "./turn-images.js";

/** `cotal` carrying a tool call's view, or nothing when it has none. */
const viewMeta = (view: ReturnType<typeof claudeToolView>) => (view ? { cotal: { view } } : {});

/**
 * One JSONL entry, typed to what the mapping actually reads and no further.
 *
 * Every field is optional because a session file carries at least seven entry types
 * (`user`, `assistant`, `attachment`, `queue-operation`, `ai-title`, `last-prompt`, `mode`, and
 * more will be added by a harness release we do not control). Declaring them required would make
 * the mapper's own type a lie about a file it does not own.
 */
export interface ClaudeEntry {
  type?: string;
  uuid?: string;
  sessionId?: string;
  timestamp?: string;
  isSidechain?: boolean;
  origin?: { kind?: string; name?: string; asUser?: boolean };
  /**
   * Which part of the harness wrote a `user` entry. `"hook"` is a hook's output, written inside the
   * turn that ran the hook, and it begins none. MEASURED on 2.1.333: the feedback of a blocked Stop
   * is a `user` entry with `rowSource: "hook"`, no `origin` and no `promptSource`, and the same turn
   * goes on after it. Read as a turn that opened no run, it would take that turn's terminal, and
   * the run would stay open.
   */
  rowSource?: string;
  /** What an `attachment` entry carries. `"plugin_note"` is a row a plugin appended. */
  attachment?: { type?: string };
  /** The plugin, the row's name and the data it was appended with, on a `plugin_note` entry. */
  pluginRow?: { plugin?: string; name?: string; data?: unknown };
  /**
   * Present on every submitted prompt and absent on tool results. **Not the run-opening gate** —
   * it is `"system"` on task-notifications and caveats too. Read ONLY where `origin` is absent,
   * against the values `ABSENT_ORIGIN_RULE` enumerates.
   */
  promptSource?: string;
  /**
   * What began the turn, as Claude Code stamps it on a prompt. Read for one value only:
   * `"scheduled"`, which tells a prompt the harness fired on a schedule from the plumbing that
   * shares its absent `origin` and its `promptSource: "system"`.
   */
  turnOrigin?: string;
  /** The id of the prompt a `user` entry belongs to, on the prompt and on its tool results alike. */
  promptId?: string;
  /** The harness's own compaction record. A string-content `user` entry that is not a turn. */
  isCompactSummary?: boolean;
  isVisibleInTranscriptOnly?: boolean;
  /**
   * The session-level invocation marker — `"cli"` or `"sdk-cli"`, uniform across a session file.
   * **Declared and deliberately NOT read.** It is here so the field's existence is recorded rather
   * than rediscovered, and so a suite can drive both values against a rule that must ignore them.
   */
  entrypoint?: string;
  message?: {
    id?: string;
    stop_reason?: string | null;
    content?: string | ClaudeBlock[];
  };
}

/**
 * RUN-OPENING and ATTRIBUTION in one table, because they are one enumeration read two ways:
 * a `null` means "known, and NOT a turn"; a string means "a turn, attributed thus".
 *
 * **ENUMERATED, NEVER INFERRED.** Every key here was read off a real session or off
 * the measurement this mapping was derived from. `task-notification` is harness plumbing and is
 * named as not-a-turn rather than left to fall through — the distinction between "we decided no"
 * and "nothing matched" is the whole difference between a rule and an accident.
 *
 * Plugin origins have their own rule. Any other unlisted origin opens an `"unknown"` run with
 * its text withheld and reports the value for measurement.
 */
const ORIGIN_RULE: Record<string, "human" | "channel" | "auto-continuation" | null> = {
  human: "human",
  channel: "channel", // a peer/mesh delivery IS a turn
  "task-notification": null, // known, and deliberately not a turn
  // MEASURED ON THIS MACHINE'S CORPUS, 237 session files and 531,882 records: 4 occurrences, every
  // one a standing goal the harness re-injects to continue work, all carrying
  // `promptSource: "system"`. It opens a run because a run is work that began, and this input is
  // what began it; an observer asking what the agent did and what triggered it is owed the answer
  // "the harness continued itself", which is neither a person nor a peer. So it is attributed as
  // itself rather than folded into either.
  //
  "auto-continuation": "auto-continuation",
};

/**
 * The SECOND enumeration, and it only runs where the first one has nothing to read: a record with
 * NO `origin` at all. An enumeration over `origin.kind` cannot classify a record that has no
 * `origin.kind`, and inventing a synthetic member would fabricate the one field §3.1's table exists
 * to stop us guessing at — so the absent-origin case gets its own table rather than a third member.
 *
 * **MEASURED ACROSS ALL 88 SESSION FILES ON THE MACHINE THAT PRODUCED THEM**, over records that are
 * `user`, string-content, and not a compaction marker — i.e. exactly the population that reaches
 * this function. `promptSource` takes precisely two values there: `"sdk"` × 21, absent × 66. All 21
 * `"sdk"` records are real submitted prompts. All 66 absent ones are plumbing — `<local-command-
 * caveat>`, `/compact` command records, `<local-command-stdout>`, the caveat/heartbeat class §3.1
 * counts at 81.
 *
 * **THIS IS NOT `promptSource`-PRESENCE.** That predicate asks "is the field there?", and the field
 * is there on task-notifications and caveats as `"system"`, so it would open runs on harness
 * plumbing. When `origin` is absent, `ABSENT_ORIGIN_RULE` enumerates the accepted `promptSource`
 * values and their attribution. Field presence alone does not decide whether a record opens a run.
 */
const ABSENT_ORIGIN_RULE: Record<string, "sdk" | "human" | null> = {
  sdk: "sdk",
  // MEASURED, 6 occurrences across the same 237-file corpus, and READ rather than counted: every
  // one is a person typing, each a file path followed by a question about it. They carry no
  // `origin` because the harness does not stamp one on this shape, not because nobody authored
  // them.
  //
  // Without this key the mapper THROWS on these records, which is why they were read and not
  // assumed. A throw here is a session that stops mapping mid-stream; attributing these to anything
  // other than the person who typed them would be the confident wrong attribution the enumeration
  // exists to prevent.
  typed: "human",
  // **FROM §3.1's CORPUS, NOT THE 88-SESSION SWEEP ABOVE**, which finds this value on an
  // absent-origin `user` record ZERO times in 129,910 records. §3.1's table records it 81 times, as
  // "local-command caveats, heartbeats, resumed-session summaries", on a capture with 4728 `user`
  // entries and 3068 `channel` deliveries — and **no session in the sweep matches that shape**; the
  // closest has 18 human and 0 channel. So the two measurements are over different corpora, and
  // §3.1's capture is not available to re-read.
  //
  // It is entered as `null` — known, and NOT a turn — because §3.1 already classified it and a
  // measurement that cannot be repeated is still a measurement. Leaving it out would make the throw
  // below fire in production on a class the plan documents, which is the one thing a fail-loud
  // branch must not do: **a fail-loud branch is only safe if you know what is on the other side of
  // it.**
  system: null,
};

/** What began a run, and whether the plane may carry the prompt's own text. */
interface Opening {
  turnSource: "human" | "channel" | "sdk" | "auto-continuation" | "unknown";
  /** False for words this principal did not author, or whose author this mapper cannot name. */
  body: boolean;
}

/**
 * Run-opening and attribution, read off whichever of the two tables above applies.
 *
 * **DELIBERATELY NOT KEYED ON `entrypoint`**, which is the session-level marker a reader would
 * reach for first. It is real — 88 sessions, exactly two values (`cli` × 69, `sdk-cli` × 19), no
 * session mixing them — but it does not select prompts, and gating the `sdk` rule behind
 * `entrypoint === "sdk-cli"` **drops a real one**: a `promptSource: "sdk"` record sits in a
 * 2973-record session whose entrypoint is `cli` throughout — an SDK-submitted wake into an
 * interactive session. A session gate opens no run for it: a silent zero manufactured by the fix
 * for silent zeros. Asserted by `mechanism:an-sdk-prompt-opens-a-run-REGARDLESS-of-entrypoint`,
 * because a comment claiming a rule's absence is otherwise a test nobody wrote.
 *
 * Unlisted provenance opens an `"unknown"` run so later activity can still be published. The
 * prompt text stays private because its author is unknown. `unmeasured` reports the value and
 * the table that could not classify it.
 */
const runOpeningAttribution = (entry: ClaudeEntry, unmeasured: (what: string) => void): Opening | null => {
  const kind = entry.origin?.kind;
  if (kind === "plugin") {
    // Native wake and inline prompts use the plugin's own attribution, not a human's.
    // Match the same origin as native-wake.js so their bodies stay off the event channel. The plugin
    // submits as the user only an owner's `turn` (hooks/commands.js): the owner's own words, recorded
    // on 2.1.330 as origin {kind: "plugin", name: "cotal", asUser: true} with promptSource "system".
    if (entry.origin?.name === "cotal") return entry.origin.asUser ? { turnSource: "human", body: true } : { turnSource: "channel", body: false };
    // Another plugin's prompt opens a turn. `asUser` identifies the person's own words;
    // otherwise the turn is attributed to the SDK and its text is withheld.
    return entry.origin?.asUser ? { turnSource: "human", body: true } : { turnSource: "sdk", body: false };
  }
  if (kind === undefined) {
    // ABSENT origin. Not an error — absence is a known shape — and not a blanket refusal either,
    // because a headless prompt has no `origin` and IS a turn.
    const ps = entry.promptSource;
    if (ps === undefined) return null;
    // A prompt the harness fired on a schedule (`/loop`, a scheduled wakeup). MEASURED in one
    // session of 3.6 GB over Claude Code 2.1.295, 2.1.327, 2.1.332 and 2.1.333: 3,585 prompts with
    // `turnOrigin: "scheduled"`, every one without `origin` and with `promptSource: "system"`, and
    // 3,539 of them followed at once by the agent's work. Read as plumbing, each such turn
    // published nothing. Its text is withheld: the agent can schedule a prompt as well as a person.
    if (ps === "system" && entry.turnOrigin === "scheduled") return { turnSource: "auto-continuation", body: false };
    if (!(ps in ABSENT_ORIGIN_RULE)) {
      unmeasured(`promptSource ${JSON.stringify(ps)} with no origin (ABSENT_ORIGIN_RULE)`);
      return { turnSource: "unknown", body: false };
    }
    const source = ABSENT_ORIGIN_RULE[ps]!;
    return source === null ? null : { turnSource: source, body: true };
  }
  if (!(kind in ORIGIN_RULE)) {
    unmeasured(`origin.kind ${JSON.stringify(kind)} (ORIGIN_RULE)`);
    return { turnSource: "unknown", body: false };
  }
  const source = ORIGIN_RULE[kind]!;
  return source === null ? null : { turnSource: source, body: source !== "channel" };
};

/**
 * The two texts Claude Code writes as a `user` entry when its user interrupts a turn: one during a
 * tool call, one at any other point. MEASURED: 136 such entries over 18 session files on 2.1.295,
 * both shapes again live on 2.1.327, each a single text block with no `origin` and no
 * `promptSource`. Claude Code fires no hook for an interrupt (its hooks reference says `Stop` does
 * not run after one, and no other hook ran when tried on 2.1.327), so this entry is the only
 * terminal the interrupted turn gets.
 */
const USER_INTERRUPT_TEXTS: ReadonlySet<string> = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

/** The interrupt text when `entry` is Claude Code's record of its user interrupting a turn. */
export function userInterrupt(entry: ClaudeEntry): string | undefined {
  if (entry.type !== "user" || entry.isSidechain || entry.origin !== undefined || entry.promptSource !== undefined) return undefined;
  const content = entry.message?.content;
  if (!Array.isArray(content) || content.length !== 1 || content[0]?.type !== "text") return undefined;
  const text = content[0].text;
  return text !== undefined && USER_INTERRUPT_TEXTS.has(text) ? text : undefined;
}

// The texts Claude Code writes for a reply it has none of: when it closes a turn itself, as on a
// resume after the reply was cut off, and for a message with no content.
const NO_RESPONSE = "No response requested.";
const NO_CONTENT = "(no content)";
// What Claude Code drops from a reply's text before it shows it.
const DROPPED_BLOCKS = /<(commit_analysis|context|function_analysis|pr_analysis)>.*?<\/\1>\n?/gs;
const MEMORY_TAGS = /<\/?(?:cc-memory|cc_memory|ccmemory|CC-MEMORY|CC_MEMORY|CCMEMORY)(?=[\s/>])[^>]{0,1024}>/g;

/**
 * Whether Claude Code's terminal shows nothing for an assistant text block, whoever wrote it. Its
 * renderer (2.1.331) returns no row for {@link NO_RESPONSE}, for {@link NO_CONTENT}, and for a text
 * that is blank once it drops {@link DROPPED_BLOCKS} and {@link MEMORY_TAGS}. Every other text shows,
 * an API error included.
 */
function hiddenByClaude(text: string): boolean {
  if (text === NO_RESPONSE || text.trim() === NO_CONTENT) return true;
  return (text.includes("<") ? text.replace(DROPPED_BLOCKS, "").replace(MEMORY_TAGS, "") : text).trim() === "";
}

/** A content block. Same reasoning as above: shape-tolerant, read narrowly. */
export interface ClaudeBlock {
  type?: string;
  text?: string;
  thinking?: string;
  /** `tool_use` */
  id?: string;
  name?: string;
  input?: unknown;
  /** `tool_result` */
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface ClaudeMapperOptions {
  /** The native session id — `threadId` for every event. §3 forbids anything else claiming it. */
  threadId: string;
  /** Mints a `runId`. Connector-minted by §3.1, so every `RUN_STARTED` carries `runIdSource`. */
  mintRunId: () => string;
  /**
   * The run the write-ahead log has open when this mapper is built, so a mapper built for a
   * re-established plane attributes the next assistant records to it. Without it the mapper
   * opens with no run, drops every assistant record until the next prompt, and that prompt's
   * `RUN_STARTED` is refused by brackets that still hold the earlier run open.
   */
  resumeRunId?: string;
  /**
   * Emit `REASONING_*` for `thinking` blocks. **Off by default (§7 Q1).** The `signature` is never
   * emitted at any setting (§3.5) and is not read by this module at all.
   */
  reasoning?: boolean;
  /**
   * Arrival clock, for the entries whose `timestamp` is missing or unparseable. Injectable so the
   * mapping is deterministic under test; those events are labelled `cotal.tsSource: "arrival"`
   * rather than being given a real-looking number.
   */
  now?: () => number;
  /** Streamed reply text: the numbering that ties a saved text block to what streamed under it, and
   *  the parts open on the wire. Without it, every text block maps whole from its saved entry. */
  stream?: ClaudeStreamState;
  /** Whether the connector lost this compaction attempt's end, so how it ended is not known. */
  lostCompactionEnd?: (attemptId: string) => boolean;
  /**
   * Told each time a prompt carries a provenance neither table lists, with the value and the table
   * it belongs in. The run still opens, as `turnSource: "unknown"` with its text withheld, so the
   * session's work stays published; this is where the connector says which value to measure.
   */
  onUnmeasured?: (what: string) => void;
}

/** What {@link createClaudeMapper} returns: the mapper plus the report of a run the emitter closed. */
export interface ClaudeMapper {
  map: RecordMapper<ClaudeEntry>;
  /** {@link map} over the transcript merged with the delta journal (`claude-stream.ts`). */
  mapMerged: RecordMapper<Merged<ClaudeEntry>>;
  /**
   * Forget a run the EMITTER closed out of band, so this mapper stops treating it as open.
   *
   * Two things close a run now, and they do not share state. The mapper closes one when the record
   * stream shows a new turn beginning. The emitter closes one when a lifecycle hook says the turn
   * ended, which is a boundary no record describes. After the second kind, the mapper still believes
   * a run is open: it would attribute the next records to a run the stream has already finished, and
   * the bracket machine would refuse the second terminal it eventually emitted. The emitter reports
   * what it closed, and this is where that report lands.
   *
   * KEYED ON THE ID, and that is the whole safety of it. The report arrives asynchronously, so by
   * the time it does the mapper may already have opened a NEWER run from a record that landed in
   * between. Clearing unconditionally would orphan that one: its events would emit under no run at
   * all, which the brackets refuse, and the session would halt on a frame it had every right to
   * send. A run that is not the one named is left exactly as it is.
   */
  forgetOpenRun: (runId: string) => void;
  /** Ends for the streamed parts and compactions of the run the holder is about to close out of
   *  band. Leaves the state as it is; {@link forgetOpenRun} lets go once the close went through. */
  pendingEnds: (runId: string, timestamp: number) => AguiEvent[];
  /**
   * The run open now with the id of the prompt whose record opened it: what `steer` checks a named
   * run against, and the guard it hands the command mod (`steer.ts`). Undefined with no run open,
   * and for a run no prompt record of this mapper opened: one a task notification began, and one
   * the write-ahead log held open when the mapper was built.
   */
  openTurn: () => { runId: string; promptId: string } | undefined;
}

/** Parse the entry timestamp, or say honestly that we used arrival time. */
function stampOf(entry: ClaudeEntry, now: () => number): { ts: number; arrival: boolean } {
  const parsed = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
  return Number.isFinite(parsed) ? { ts: parsed, arrival: false } : { ts: now(), arrival: true };
}

/**
 * `tool_result.content` is a string on some entries and an array of blocks on others. AG-UI's
 * `content` is a string, so the array form is JSON-encoded rather than joined: joining would
 * silently drop every non-text member, which is `salient()`'s defect in a smaller costume.
 */
function resultContent(raw: unknown): string {
  return typeof raw === "string" ? raw : JSON.stringify(raw ?? null);
}

interface RunState {
  open: string | null;
  notified: boolean;
}

/**
 * Attach work to the open run. A task notification with no open run starts one at the first
 * work, so neither the notification's text nor a notification without work is published.
 * Other records without an open run only advance the cursor: they may replay work from an
 * earlier session or arrive after a terminal closed the run.
 */
function mapWork(opts: ClaudeMapperOptions, state: RunState, events: AguiEvent[], ts: number, arrivalMeta: { tsSource: "arrival" } | undefined): { runId: string; events: AguiEvent[] } | null {
  if (events.length === 0) return null;
  if (state.open !== null) return { runId: state.open, events };
  if (!state.notified) return null;
  const runId = opts.mintRunId();
  state.open = runId;
  state.notified = false;
  return {
    runId,
    events: [runStarted({ threadId: opts.threadId, runId, timestamp: ts, cotal: { runIdSource: "connector", turnSource: "notification", ...arrivalMeta } }), ...events],
  };
}

/** The message id of the steer words saved under transcript row `uuid`. The steer's read-back row
 *  names its words by the same id (`steer.ts`). */
export const steerMessageId = (uuid: string): string => `${uuid}#0`;

/**
 * A user interrupt ends the open run after closing streamed parts and skipping any open compaction.
 * No hook reports an interrupt, so no later terminal closes this run, and a record with no run
 * open begins nothing.
 */
function interruptedRun(
  state: RunState, attempts: CompactionAttempts, interrupt: string,
  at: { uuid: string; ts: number; arrivalMeta: { tsSource: "arrival" } | undefined; threadId: string; parts?: ClaudeStreamState["parts"] },
): { runId: string; events: AguiEvent[] } | null {
  if (state.open === null) return null;
  const runId = state.open;
  state.open = null;
  return {
    runId,
    events: [
      ...(at.parts?.endAll(at.ts) ?? []),
      ...attempts.skipOpen(at.ts),
      runFinished({
        threadId: at.threadId,
        runId,
        timestamp: at.ts,
        outcome: { type: "interrupt", interrupts: [{ id: at.uuid || runId, reason: interrupt.slice(1, -1) }] },
        ...(at.arrivalMeta ? { cotal: at.arrivalMeta } : {}),
      }),
    ],
  };
}

/**
 * The discriminator is the presence of a `tool_result` block, not the array-ness: each one maps to
 * a `TOOL_CALL_RESULT` carrying the call's full content, followed by a `cotal.toolResult` marker for
 * the same call at the same timestamp (see the call site for why an array may hold other blocks).
 */
function toolResultEvents(content: ClaudeBlock[], uuid: string, ts: number, arrivalMeta: { tsSource: "arrival" } | undefined): AguiEvent[] {
  const events: AguiEvent[] = [];
  content.forEach((b, i) => {
    if (b.type !== "tool_result" || !b.tool_use_id) return;
    events.push(
      toolCallResult({
        messageId: `${uuid}#${i}`,
        toolCallId: b.tool_use_id,
        content: resultContent(b.content),
        timestamp: ts,
        ...(b.is_error || arrivalMeta
          ? { cotal: { ...(b.is_error ? { isError: true } : {}), ...arrivalMeta } }
          : {}),
      }),
    );
    events.push(
      toolResultMarker({
        toolCallId: b.tool_use_id,
        isError: b.is_error === true,
        timestamp: ts,
        ...(arrivalMeta ? { cotal: arrivalMeta } : {}),
      }),
    );
  });
  return events;
}

/**
 * The owner's words for the running turn (`steer`, SPEC 13.22), which the command mod appends as
 * this plugin's row `cotal.steer` (hooks/commands.js), as a user message; no event for any other
 * entry. MEASURED on 2.1.333: the row is saved as an `attachment` entry of type `plugin_note` with
 * `pluginRow` {plugin, name, data}, and `data` is what the mod appended. They are the owner's own
 * words, as an owner's `turn` is, so the open run carries them. Every other plugin row stays
 * unpublished: this plugin's other rows carry peers' messages, and another plugin's author is not
 * known.
 */
function steerWords(entry: ClaudeEntry, uuid: string, ts: number, arrivalMeta: { tsSource: "arrival" } | undefined): AguiEvent[] {
  const row = entry.pluginRow;
  const words = (row?.data as { text?: unknown } | undefined)?.text;
  if (entry.attachment?.type !== "plugin_note" || row?.plugin !== "cotal" || row.name !== "cotal.steer") return [];
  if (typeof words !== "string" || words === "") return [];
  const messageId = steerMessageId(uuid);
  return [
    textMessageStart({ messageId, timestamp: ts, role: "user", ...(arrivalMeta ? { cotal: arrivalMeta } : {}) }),
    textMessageContent({ messageId, delta: words, timestamp: ts }),
    textMessageEnd({ messageId, timestamp: ts }),
  ];
}

export function createClaudeMapper(opts: ClaudeMapperOptions): ClaudeMapper {
  const now = opts.now ?? (() => Date.now());
  const state: RunState = { open: opts.resumeRunId ?? null, notified: false };
  const attempts = new CompactionAttempts(opts.lostCompactionEnd);
  let opener: { runId: string; promptId: string } | undefined; // the prompt whose record opened `state.open`
  const unmeasured = opts.onUnmeasured ?? (() => undefined);

  const map: RecordMapper<ClaudeEntry> = (entry) => {
    const { ts, arrival } = stampOf(entry, now);
    const arrivalMeta = arrival ? { tsSource: "arrival" as const } : undefined;
    const uuid = entry.uuid ?? "";
    const events: AguiEvent[] = [];

    if (entry.type === "attachment") return mapWork(opts, state, steerWords(entry, uuid, ts, arrivalMeta), ts, arrivalMeta);
    if (entry.type === "user") {
      if (entry.rowSource === "hook") return null; // a hook's output begins no turn (see `rowSource`)
      // A user interrupt ends the open run as an interrupt. No hook reports it, so no later terminal
      // closes this run, and a record with no run open begins nothing.
      const interrupt = userInterrupt(entry);
      if (interrupt !== undefined) {
        opener = undefined;
        return interruptedRun(state, attempts, interrupt, { uuid, ts, arrivalMeta, threadId: opts.threadId, parts: opts.stream?.parts });
      }

      const content = entry.message?.content;

      // Tool results. These are `user` entries by the harness's shape, not by authorship, and they
      // are mapped whatever the entry's origin says — an origin rule about PROMPTS must not reach
      // them, or a session's tool history disappears with its prompts.
      // AN ARRAY IS TWO DIFFERENT RECORDS WEARING ONE SHAPE, and reading it as only the first one
      // DROPS REAL HUMAN TURNS. A `user` entry carries an array both when the harness reports tool
      // results and when a person attaches something to a prompt, and the second case is not rare:
      // 8 of them sit in this machine's corpus, every one a person sending an attachment with a
      // question about it. Returning early on any array would make each of those turns produce
      // NOTHING, which an observer reads as an agent that did work nobody asked for.
      //
      // The discriminator is the presence of a `tool_result` block, not the array-ness.
      const toolResults = Array.isArray(content) ? content.filter((b) => b.type === "tool_result" && b.tool_use_id) : [];
      if (toolResults.length > 0) return mapWork(opts, state, toolResultEvents(content as ClaudeBlock[], uuid, ts, arrivalMeta), ts, arrivalMeta);

      // The prompt body. A string entry is its own body; an array entry with no tool results is a
      // prompt with attachments, whose body is the text a person actually typed. Non-text blocks
      // are deliberately not rendered into it: an attachment is not prose, and inventing a
      // placeholder for it would put vocabulary on the wire that no consumer is defined to read.
      const promptText =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text!).join("\n")
            : null;
      if (promptText === null) return null;

      // NOT A TURN, EXCLUDED BY A POSITIVE MARKER rather than by falling through. A compaction
      // summary is a string-content `user` entry the harness writes to itself; it is the single
      // non-tool-result `user` entry in a 5938-record session, so anything that selects by absence
      // picks it up. Naming it is what stops it being "the one that got through".
      if (entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true) return null;

      // RUN-OPENING — "did a turn begin?" — an ENUMERATION, never an inference.
      //
      // A turn-initiating input opens a run whatever authored it: an external observer asks what
      // work this agent did and what triggered it, not whether a person typed it. So `"channel"` —
      // a peer/mesh delivery — opens a run exactly as `"human"` does, where §3.1's table sent every
      // non-human origin to nothing and therefore emitted NOTHING on an agent-driven session.
      //
      // **KEYED ON `origin.kind`, NOT ON `promptSource`, and keying on `promptSource` is a category
      // error.** `promptSource` is present on every submitted prompt in the captures available,
      // so a partition of those captures suggests it as the discriminator — but the captures contain
      // no `task-notification` and no local-command caveats, and §3.1's own measurement does:
      // `task-notification` × 5 and 81 absent-origin entries (caveats, heartbeats, resumed-session
      // summaries), all of which carry `promptSource: "system"` too. **A predicate inferred from a
      // partition is bounded by that partition's categories**, and this one would open runs on
      // harness plumbing. `promptSource` is corroboration; it is not the gate.
      //
      const opening = runOpeningAttribution(entry, unmeasured);
      // A turn that opens no run is still a turn the harness ends with a terminal: reported as one,
      // so the emitter counts it when it pairs terminals held through an outage with the turns the
      // source shows, and the terminal of such a turn does not land on the next run that opens.
      // The first work of a turn a task notification began opens its run (see `mapWork`).
      if (opening === null) {
        state.notified = state.open === null && entry.origin?.kind === "task-notification";
        return { turn: true as const };
      }
      const { turnSource } = opening;

      const prior = state.open;
      const runId = opts.mintRunId();
      state.open = runId;
      opener = entry.promptId ? { runId, promptId: entry.promptId } : undefined;
      state.notified = false;
      const messageId = `${uuid}#0`;

      /**
       * **AUTHORSHIP, NOT INITIATOR — the emitter must never republish a body this principal did
       * not author.** Run-opening and body-emission are separate decisions and this is the second
       * one. A peer/mesh delivery legitimately OPENS a run, because an observer asking what this
       * agent did is entitled to know a turn began and what triggered it; it does not follow that
       * the observer is entitled to the peer's words.
       *
       * §3.1's privacy argument is stated as already true — *"a `RUN_STARTED` attributed to a peer
       * republishes no message body"* — and this branch is what makes it true. Emitting
       * `TEXT_MESSAGE_CONTENT` here would carry the peer's `content` verbatim, and
       * `events.<owner>.<actor>` carries a DIFFERENT read ACL from the channel the message arrived
       * on, so that is a republication across an ACL boundary — the exact failure §3.1's non-human
       * exclusion exists to prevent, and which nothing else enforces once a peer delivery opens a
       * run.
       *
       * So the run opens and the BODY IS WITHHELD. `cotal.turnSource` already tells a consumer a
       * peer began this turn, which is the fact an observer needs; the text is not.
       *
       * Deliberately NOT a redaction marker: a fixed placeholder would invent vocabulary §3.1 does
       * not define, and a placeholder string is one edit away from being a real delta again.
       */
      const selfAuthored = opening.body;
      // An owner's turn with images reaches Claude Code as the owner's words followed by text this
      // connector wrote: a line naming a held reference, or a line per image file. That text is
      // the connector's and names a reference or a local path, so the plane carries the words
      // alone. Only the plugin's own submission as the user is read this way: the same text typed
      // at the keyboard is the person's.
      const handed = selfAuthored && entry.origin?.kind === "plugin" && entry.origin.name === "cotal" && entry.origin.asUser === true
        ? splitTurnImagesPrompt(promptText) ?? splitPromptWithImages(promptText)
        : undefined;
      const words = handed ? handed.text : promptText;
      // How many images came with the prompt: the connector's own count, or the image blocks of a
      // prompt typed with images attached. A count and nothing else, bounded as a turn's is.
      const attached = Array.isArray(content) ? content.filter((b) => b.type === "image").length : 0;
      const images = selfAuthored ? Math.min(handed ? handed.count : attached, AGENT_TURN_IMAGES_MAX) : 0;
      // An attachment-only prompt has no text to carry. The run still opens, because a turn still
      // began, but an empty `TEXT_MESSAGE_CONTENT` would assert the person said nothing rather than
      // that they sent something this plane does not carry.
      const carriesBody = selfAuthored && words.length > 0;
      // The previous run's close rides the SAME unit as this run's open. They are one observation
      // of the source and must not be split across frames: a frame names ONE run (`packUnits`), so
      // returning them together lets the packer flush at the boundary, while returning them
      // separately would need a record that does not exist. That close carries no `outcome`: a new
      // prompt says a turn began and nothing about how the last one ended, so a `success` would
      // assert what the source never said (the tolerated no-outcome case, §3.1).
      return {
        runId,
        events: [
          ...(prior === null ? [] : [
            ...(opts.stream?.parts.endAll(ts) ?? []),
            ...attempts.skipOpen(ts),
            runFinished({ threadId: opts.threadId, runId: prior, timestamp: ts }),
          ]),
          runStarted({
            threadId: opts.threadId,
            runId,
            timestamp: ts,
            cotal: { runIdSource: "connector", turnSource, ...(images > 0 ? { images } : {}), ...arrivalMeta },
          }),
          ...(carriesBody
            ? [
                textMessageStart({ messageId, timestamp: ts, role: "user", ...(arrivalMeta ? { cotal: arrivalMeta } : {}) }),
                textMessageContent({ messageId, delta: words, timestamp: ts }),
                textMessageEnd({ messageId, timestamp: ts }),
              ]
            : []),
        ] as AguiEvent[],
      };
    }

    if (entry.type !== "assistant" || !Array.isArray(entry.message?.content)) return null;

    entry.message.content.forEach((b, i) => {
      const messageId = `${uuid}#${i}`;
      // The provider id is correlation metadata, never an identity. `stop_reason` rides the entry
      // that carries one, per §3.1.
      const meta = {
        ...(entry.message?.id ? { providerMessageId: entry.message.id } : {}),
        ...(entry.message?.stop_reason ? { stopReason: entry.message.stop_reason } : {}),
        ...arrivalMeta,
      };
      const cotal = Object.keys(meta).length > 0 ? { cotal: meta } : {};

      if (b.type === "text" && typeof b.text === "string") {
        events.push(...(hiddenByClaude(b.text) ? hiddenText(opts.stream, entry, b.text, ts) : savedText(opts.stream, entry, messageId, b.text, ts, cotal)));
        return;
      }
      // A block whose display Claude omitted has empty text; it maps to nothing, not an empty message.
      if (b.type === "thinking" && opts.reasoning && typeof b.thinking === "string" && b.thinking !== "") {
        // `signature` is not read here and is not reachable from here. §3.5.
        events.push(
          reasoningMessageStart({ messageId, timestamp: ts, ...cotal }),
          reasoningMessageContent({ messageId, delta: b.thinking, timestamp: ts }),
          reasoningMessageEnd({ messageId, timestamp: ts }),
        );
        return;
      }
      if (b.type === "tool_use" && b.id) {
        // The FULL input, JSON-encoded. This is the line `tr-`'s `salient()` could not hold: it
        // guessed which argument mattered and dropped the rest, so a reader could not reconstruct
        // what the agent did.
        events.push(
          toolCallStart({
            toolCallId: b.id,
            toolCallName: b.name ?? "",
            timestamp: ts,
            parentMessageId: messageId,
            ...cotal,
          }),
          toolCallArgs({ toolCallId: b.id, delta: JSON.stringify(b.input ?? null), timestamp: ts, ...viewMeta(claudeToolView(b.name, b.input)) }),
          toolCallEnd({ toolCallId: b.id, timestamp: ts }),
        );
      }
    });

    return mapWork(opts, state, events, ts, arrivalMeta);
  };

  const forgetOpenRun = (runId: string): void => {
    if (state.open !== runId) return;
    state.open = null;
    attempts.reset();
    opts.stream?.parts.rememberClosed();
  };
  const openTurn = (): { runId: string; promptId: string } | undefined => (state.open !== null && opener?.runId === state.open ? opener : undefined);

  const mapMerged: RecordMapper<Merged<ClaudeEntry>> = (record) => {
    if (!("harness" in record)) return opts.stream ? mapStreamLine(opts.stream, state.open, record, attempts) : null;
    opts.stream?.order.observe(record.harness);
    return map(record.harness);
  };

  const pendingEnds = (runId: string, timestamp: number): AguiEvent[] => state.open === runId
    ? [...(opts.stream?.parts.pendingEnds(timestamp) ?? []), ...attempts.pendingEnds(timestamp)]
    : [];

  return { map, mapMerged, forgetOpenRun, openTurn, pendingEnds };
}
