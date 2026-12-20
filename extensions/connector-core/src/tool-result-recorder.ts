/**
 * The emitter's recorder for SPEC §13.19: which tool results reach the bounded journal, and what
 * one entry holds.
 *
 * It records TWO tools, `cotal_describe` and `cotal_invoke`, by the bare-name identity the payload
 * exclusion uses (§13.19, "Exclusion uses the bare tool name regardless of the MCP server name").
 * Those two are the calls whose results are withheld from every rail and whose coordinates a holder
 * cannot reconstruct from the metadata that is published, so a consented holder has no other way to
 * see them. A same-named tool from another MCP server is recorded too, and that is accepted: only
 * the owner of that session's own consent can read it.
 *
 * Three rules shape this file, and each one is a leak if it is written the other way:
 *
 * 1. **The decision is made at START and carried per call id.** START is the only event that names
 *    the tool, so a recorder that waited for the result would have to guess the identity from the
 *    result text, which §13.19 forbids by name. The decision is the presence of the call in
 *    {@link ToolResultRecorder}'s pending map: nothing else admits a result.
 * 2. **Arguments are read for coordinates and then dropped.** §13.19.5: the journal "MUST NOT store
 *    arguments". So the argument text lives here only between START and RESULT, three strings are
 *    taken out of it, and the buffer goes when the result lands. Nothing else of the arguments can
 *    reach an entry, because nothing else is ever written into one.
 * 3. **The coordinates never come from the result.** `endpoint`, `instance` and `operation` are
 *    what the CALLER asked for; reading them back out of the answer would make a tool's output
 *    decide how its own entry is labelled.
 *
 * The journal cuts content at a BYTE limit, and a byte-exact cut through a JSON document leaves a
 * document that does not parse. So the shortening happens here, on the `result` field alone, at a
 * character boundary, and the envelope the journal stores always fits whole: a reader gets one
 * document with a `resultTruncated` flag and the full `resultBytes`, never a half-written one.
 *
 * The envelope's six members are core's `ToolResultEnvelope`, and `parseToolResultEnvelope` is the
 * one reader of them. The shape lives there rather than here because the reader is in another
 * package and the viewer is outside this repo.
 */
import {
  assertLifecycleToken,
  TOOL_RESULT_MAX_CONTENT_BYTES,
  TOOL_RESULT_MAX_ENTRIES,
  TOOL_RESULT_MAX_RETENTION_MS,
  type ToolResultAnswer,
  type ToolResultEnvelope,
} from "@cotal-ai/core";
import { AGUI_EVENT_TYPE, type AguiEvent } from "./agui.js";
import { bareCotalToolName } from "./event-payload-policy.js";
import { ToolResultJournal } from "./tool-result-journal.js";

/** The bare tool names a result is recorded for, and whether that tool's arguments name an
 *  operation. `cotal_describe` asks about a whole endpoint, so its entry's operation is `null`. */
const RECORDED: ReadonlyMap<string, boolean> = new Map([
  ["cotal_describe", false],
  ["cotal_invoke", true],
]);

/**
 * How much argument text one call may accumulate before it is dropped and records nothing.
 *
 * Four times the content bound. The arguments are held only between a call's START and its RESULT
 * and only to read three strings out of, so the bound is about memory on a long-lived connector
 * rather than about what an entry holds. Dropping the call is the fail-closed answer: an entry whose
 * coordinates came from a buffer that stopped early would say where the call went by guessing.
 */
export const TOOL_RESULT_ARGS_MAX_BYTES = 4 * TOOL_RESULT_MAX_CONTENT_BYTES;

/**
 * Why a call an entry was opened for ended with nothing stored. Every one of them also ends the
 * entry, so the call reads `missing` rather than `pending` from the drop onwards.
 *
 * Closed, and deliberately coarse: each one is a COUNT of calls and a fixed string, never the call,
 * its tool, its endpoint or a byte of its arguments or result. A drop is interesting as a rate, and
 * a per-call record of it would be a second place the private material lives, with none of the
 * consent gating the journal has.
 *
 * A call no entry was opened for is not here. Those are the ordinary cases: a tool outside §13.19's
 * two, and a call whose durable position no consent's frontier admits. Neither was ever going to be
 * stored, so counting them would bury the five below in the traffic of a normal session.
 */
export const TOOL_RESULT_DROP_REASONS = Object.freeze([
  /** The call's argument stream passed {@link TOOL_RESULT_ARGS_MAX_BYTES}. */
  "arguments-too-large",
  /** More calls were open at once than the recorder tracks, and this one was the oldest. */
  "pending-evicted",
  /** The arguments did not parse as a JSON object, or named no endpoint. */
  "coordinates-unreadable",
  /** Not even an empty result fits beside the coordinates inside the journal's content bound. */
  "envelope-too-large",
  /** The journal refused the capture: the entry the START opened is gone from it. */
  "capture-refused",
] as const);

export type ToolResultDropReason = (typeof TOOL_RESULT_DROP_REASONS)[number];

/** A call the frontier admitted at START, with the argument text seen since. */
interface PendingCall {
  /** Whether this tool's arguments name an operation, from {@link RECORDED}. */
  operation: boolean;
  args: string;
  /** UTF-8 length of `args`, carried so the bound costs one encode per delta and not one per call. */
  argBytes: number;
  /** When the START was seen, on the recorder's clock. It is the origin of every bound this call is
   *  held to, here and in the journal, so the two agree on when the call is past retention. */
  startedAt: number;
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** The lengths the two tools' own schemas bound `endpoint` and `command` to (`tool-specs.ts`). */
const ENDPOINT_MAX_LENGTH = 200;
const COMMAND_MAX_LENGTH = 128;

/** Whether `instance` is a value the tools' `instance` argument accepts. It is optional there, so
 *  an absent one is legal; a present one is a lifecycle token, checked by the same function the
 *  argument's own validator calls. */
function isInstance(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    assertLifecycleToken(value, "instance");
    return true;
  } catch {
    return false;
  }
}

/**
 * The call's coordinates as its ARGUMENTS name them, or `undefined` when they are not arguments the
 * tool itself would have taken.
 *
 * The field names and their bounds are the two tools' own (`tool-specs.ts`): a required `endpoint`,
 * an optional `instance` the caller pinned, and a required `command` for `cotal_invoke`. Reading
 * one more loosely than the tool reads it is how an entry ends up labelled with something no call
 * carried: a `cotal_invoke` with no command would take the null operation that marks a
 * `cotal_describe`, so the entry would name the wrong tool. A call whose coordinates cannot be read
 * is a call whose entry would say where it went by guessing, so it records nothing at all.
 */
function coordinatesIn(args: string, operation: boolean): Omit<ToolResultEnvelope, "result" | "resultBytes" | "resultTruncated"> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(args);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const o = parsed as Record<string, unknown>;
  const { endpoint, instance, command } = o;
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > ENDPOINT_MAX_LENGTH) return undefined;
  if (instance !== undefined && !isInstance(instance)) return undefined;
  if (operation && (typeof command !== "string" || command.length === 0 || command.length > COMMAND_MAX_LENGTH)) return undefined;
  return {
    endpoint,
    instance: isInstance(instance) ? instance : null,
    operation: operation ? (command as string) : null,
  };
}

/**
 * The envelope for one result, serialized so the WHOLE document is at most `max` bytes, or
 * `undefined` when not even an empty result fits beside the coordinates.
 *
 * The search is over code points, so the kept prefix is always well-formed text: cutting by bytes
 * is what splits a character, and cutting by UTF-16 code units is what leaves a lone surrogate.
 * Each candidate is measured as the serialized document rather than estimated, because JSON
 * escaping makes a character's encoded width depend on the character.
 *
 * `max` is REQUIRED and has no default. A default here would be a second statement of a bound only
 * the journal enforces, and the two numbers would have to agree forever for the document the journal
 * stores to parse.
 */
export function toolResultEnvelope(
  coordinates: Omit<ToolResultEnvelope, "result" | "resultBytes" | "resultTruncated">,
  result: string,
  max: number,
): string | undefined {
  const resultBytes = byteLength(result);
  const serialize = (kept: string, resultTruncated: boolean): string =>
    JSON.stringify({ ...coordinates, result: kept, resultBytes, resultTruncated } satisfies ToolResultEnvelope);
  const whole = serialize(result, false);
  if (byteLength(whole) <= max) return whole;
  if (byteLength(serialize("", true)) > max) return undefined;
  const points = Array.from(result);
  // `low` always fits, `high` never does, and the loop closes the gap to one.
  let low = 0;
  let high = points.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (byteLength(serialize(points.slice(0, mid).join(""), true)) <= max) low = mid;
    else high = mid;
  }
  return serialize(points.slice(0, low).join(""), true);
}

/**
 * Records the results of §13.19's two tools into one bounded journal, off the emitter's event
 * stream.
 *
 * It is OFF unless a host switches it on, so a connector whose START and RESULT ids are not known
 * to pair records nothing: a result captured under the wrong call id is a result released to the
 * wrong audience, which is the one failure this contract cannot absorb.
 */
export class ToolResultRecorder {
  readonly #journal: ToolResultJournal;
  readonly #threadId: string;
  /** Calls admitted at START and not yet answered, oldest first, bounded like the journal. */
  readonly #pending = new Map<string, PendingCall>();
  /** The cursors of the records applied since the last consumed read, so a re-read changes nothing.
   *  Bounded by one batch: {@link consumed} empties it when no record of it can be read again. */
  readonly #applied = new Set<string>();
  readonly #maxArgBytes: number;
  /**
   * Call ids this recorder ended while the journal held no entry for them, each with the time it
   * ended, oldest first.
   *
   * The journal refuses a second START for a call it still holds a key for, so a dropped call that
   * left a spent marker is already safe. These are the calls that left none, because the journal's
   * own bounds had taken the entry before the drop reached it. Without this, a repeat of that
   * call's START would open a fresh entry and fix a NEW audience for it, and a consent placed since
   * the first START would read a result the first START did not admit it to (§13.19.3: the set
   * fixed at START "MUST NOT grow").
   *
   * It holds an id and a time. No tool, no endpoint, no byte of an argument or a result. It carries
   * the journal's own two bounds rather than numbers of its own: {@link TOOL_RESULT_MAX_ENTRIES}
   * ids, and {@link TOOL_RESULT_MAX_RETENTION_MS} from the call's START, which is the time kept
   * here. START is the journal's origin too, so an id is forgotten at the instant the journal would
   * have expired that call's entry, and a long-running call whose entry expires before its result
   * is not remembered at all. Past either bound a repeat of its START opens a fresh entry, which is
   * what happens to any call the journal's bounds have taken, and the bounds are the SPEC's.
   */
  readonly #ended = new Map<string, number>();
  readonly #now: () => number;
  readonly #drops: Record<ToolResultDropReason, number> =
    Object.fromEntries(TOOL_RESULT_DROP_REASONS.map((reason) => [reason, 0])) as Record<ToolResultDropReason, number>;

  /**
   * **The content bound comes from the journal and from nowhere else.** The recorder shortens the
   * `result` inside its document so the whole document fits, and the journal cuts content at a byte
   * bound of its own. Two numbers for that one limit is a document cut mid-string and stored as
   * truncated text that does not parse, so there is one number and the thing that enforces it owns
   * it. `maxArgBytes` is a different limit: it bounds a buffer this type holds and never stores.
   *
   * `now` is the clock {@link ToolResultRecorder.#ended} ages its ids on, injectable for the same
   * reason the journal's is.
   */
  constructor(o: { threadId: string; journal?: ToolResultJournal; maxArgBytes?: number; now?: () => number }) {
    this.#threadId = o.threadId;
    this.#now = o.now ?? Date.now;
    // A journal of its own gets this clock, so the default path has ONE clock and the recorder
    // forgets a call at the instant the journal expires it. An injected journal must be given the
    // same `now`, and every fixture here does.
    this.#journal = o.journal ?? new ToolResultJournal({ now: this.#now });
    this.#maxArgBytes = o.maxArgBytes ?? TOOL_RESULT_ARGS_MAX_BYTES;
  }

  /**
   * Observe one source record's events, at `cursor`, for the consents `eligible` answers.
   *
   * **One call per RECORD, and `cursor` is why.** A pump that throws after classification leaves the
   * cursor where it was, so the next pump reads those records again and this method sees a call's
   * events twice. Replaying them is not harmless: a second pass that appends the argument text
   * again leaves text that does not parse, so an eligible call records nothing. A record is
   * therefore applied once, keyed by the durable position it ends at, which is stable across a
   * re-read and distinct for every record. Applying at the record rather than per event is what
   * makes that key usable at all.
   *
   * Keeping the first pass rather than redoing the work also keeps §13.19.3: the audience is decided
   * from the START's position in the pass that recorded it, and no later pass can widen it.
   *
   * `eligible` is asked ONLY at START, which is where §13.19.2 fixes that audience. It is a callback
   * rather than a value so the position is read at the START and not for every record of the stream.
   */
  observe(events: readonly AguiEvent[], cursor: string, eligible: () => readonly string[]): void {
    if (this.#applied.has(cursor)) return;
    this.#applied.add(cursor);
    for (const event of events) this.#apply(event, eligible);
  }

  /**
   * The pump consumed its read to the end, so no record of it can be read again.
   *
   * The applied set exists only to recognise a re-read, and a consumed read cannot be re-read, so
   * the set is emptied here. That is what bounds it to one batch instead of one session.
   */
  consumed(): void {
    this.#applied.clear();
  }

  /**
   * How many calls an entry was opened for ended with nothing stored, by reason.
   *
   * A copy, and frozen: a caller holding the live record could reset a count or invent one, and
   * these numbers are the only sign that an eligible holder is being shown `pending` for a call that
   * finished. Counts only. Nothing here names a call, a tool, an endpoint or any of its text.
   */
  get drops(): Readonly<Record<ToolResultDropReason, number>> {
    return Object.freeze({ ...this.#drops });
  }

  /**
   * Count a call whose entry was opened and whose result is not stored, and end that entry.
   *
   * The two happen together, and that is the rule: an entry left behind by a dropped call sits at
   * `pending` for its whole retention, so an eligible holder is told a result is still coming for a
   * call that is over. After this, every reader of that call gets `missing`, which is what the
   * journal can honestly say about a call it holds nothing for.
   */
  #drop(toolCallId: string, reason: ToolResultDropReason, startedAt: number): void {
    this.#drops[reason] += 1;
    // Every reason runs through here, and every one of them can find the entry already gone: the
    // journal's bounds take entries while their calls are still running. Whichever it is, the
    // answer is the same, so the remembering is written once, at the one place that knows.
    if (!this.#journal.abandon({ threadId: this.#threadId, toolCallId })) this.#end(toolCallId, startedAt);
  }

  /**
   * Remember a call this recorder ended with no entry in the journal to mark, under the START time
   * the call was opened with.
   *
   * **The hour runs from START, not from this moment.** The memory stands in for a journal entry
   * that is gone, so it has to end when that entry would have ended; timing it from the drop would
   * keep a call refused for up to an hour past the point where the journal itself would have let a
   * fresh START through. A call that is ALREADY past retention when it ends is therefore not
   * remembered at all: its entry would have expired by now, so a repeat of its START is a new call
   * and must open one.
   */
  #end(toolCallId: string, startedAt: number): void {
    this.#forget();
    if (this.#past(startedAt)) return;
    this.#ended.set(toolCallId, startedAt);
    // The count bound, by first to have ended. Every id here is inside the hour from its own
    // START, so this trims a burst of calls open at once rather than aging anything.
    while (this.#ended.size > TOOL_RESULT_MAX_ENTRIES) {
      const oldest = this.#ended.keys().next();
      if (oldest.done === true) break;
      this.#ended.delete(oldest.value);
    }
  }

  /** Drop the ids whose calls started more than the journal's retention ago. */
  #forget(): void {
    for (const [id, startedAt] of this.#ended) if (this.#past(startedAt)) this.#ended.delete(id);
  }

  /** Whether a call that started at `startedAt` is past the journal's retention. The comparison is
   *  the journal's own, so the two forget a call at the same instant. */
  #past(startedAt: number): boolean {
    return this.#now() - startedAt > TOOL_RESULT_MAX_RETENTION_MS;
  }

  #apply(event: AguiEvent, eligible: () => readonly string[]): void {
    if (event.type === AGUI_EVENT_TYPE.TOOL_CALL_START) {
      const operation = RECORDED.get(bareCotalToolName(event.toolCallName));
      if (operation === undefined) return;
      // A call this recorder already ended opens nothing. The first START fixed that call's
      // audience, and a repeat of it is the source saying the same thing twice, never a second
      // audience decision (§13.19.3).
      this.#forget();
      if (this.#ended.has(event.toolCallId)) return;
      // An entry the journal refused has no audience, so there is nothing to carry arguments for.
      // It refuses a call id it already holds, which is what keeps a repeated START from reopening
      // a dropped call whose drop left a spent marker under that key.
      if (!this.#journal.start({ threadId: this.#threadId, toolCallId: event.toolCallId, consentIds: eligible() })) return;
      this.#pending.set(event.toolCallId, { operation, args: "", argBytes: 0, startedAt: this.#now() });
      while (this.#pending.size > TOOL_RESULT_MAX_ENTRIES) {
        const oldest = this.#pending.keys().next();
        if (oldest.done === true) break;
        // Read before the delete: the evicted call's own START is the origin its id is held to.
        const evicted = this.#pending.get(oldest.value)!;
        this.#pending.delete(oldest.value);
        this.#drop(oldest.value, "pending-evicted", evicted.startedAt);
      }
      return;
    }
    // An ARGS event only feeds the coordinate buffer. It never touches an entry: the content is set
    // at the RESULT and nowhere else, so a call still running holds no result of any kind.
    if (event.type === AGUI_EVENT_TYPE.TOOL_CALL_ARGS) {
      const call = this.#pending.get(event.toolCallId);
      if (!call) return;
      call.argBytes += byteLength(event.delta);
      if (call.argBytes > this.#maxArgBytes) {
        this.#pending.delete(event.toolCallId);
        this.#drop(event.toolCallId, "arguments-too-large", call.startedAt);
        return;
      }
      call.args += event.delta;
      return;
    }
    if (event.type !== AGUI_EVENT_TYPE.TOOL_CALL_RESULT) return;
    const call = this.#pending.get(event.toolCallId);
    if (!call) return;
    // The arguments are dropped here whatever happens next, including on the paths that record
    // nothing: they are read for coordinates and are not kept past the call they belong to.
    this.#pending.delete(event.toolCallId);
    const coordinates = coordinatesIn(call.args, call.operation);
    if (!coordinates) {
      this.#drop(event.toolCallId, "coordinates-unreadable", call.startedAt);
      return;
    }
    // Shortened to the journal's own bound, so `capture` stores the document whole and reports it
    // untruncated: the answer's truncated flag belongs to the document, which is never cut.
    const content = toolResultEnvelope(coordinates, event.content, this.#journal.maxContentBytes);
    if (content === undefined) {
      this.#drop(event.toolCallId, "envelope-too-large", call.startedAt);
      return;
    }
    // The outcome is read, not assumed. `no-entry` means the journal's own bounds took the entry
    // this call's START opened, by eviction or by retention, while the call was still running: an
    // eligible holder will be shown nothing for a call that finished, and the count is the only
    // trace of it. A call no entry was EVER opened for never reaches here, because it is not in
    // `#pending`.
    const outcome = this.#journal.capture({
      threadId: this.#threadId,
      toolCallId: event.toolCallId,
      content,
      error: (event as { cotal?: { isError?: boolean } }).cotal?.isError === true,
    });
    // Counted, and nothing is abandoned: the entry being gone IS this refusal, so there is nothing
    // left to mark. The id is remembered instead, because a mark is what would otherwise refuse a
    // repeat of this call's START, and minting an entry here to carry one would be a RESULT
    // creating an entry (§13.19.2). The journal's other refusal, a result already stored, cannot
    // arrive here: the line above removed the call from `#pending`, so a second RESULT for it
    // returns earlier. Abandoning on that outcome would delete a stored result, which this type
    // must never do.
    if (outcome !== "captured") {
      this.#drops["capture-refused"] += 1;
      this.#end(event.toolCallId, call.startedAt);
    }
  }

  /** Drop a consent from every entry (§13.19.3). Answers how many entries it emptied and deleted. */
  revoke(consentId: string): number {
    return this.#journal.revoke(consentId);
  }

  /** Answer one lookup for a holder whose consents the caller has already authorized. */
  read(o: { threadId: string; toolCallId: string; consentIds: readonly string[] }): ToolResultAnswer {
    return this.#journal.read(o);
  }
}
