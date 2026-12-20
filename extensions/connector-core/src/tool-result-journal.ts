/**
 * The connector's bounded result journal for SPEC §13.19.
 *
 * This is NOT a public event log, and it is not the consent or revocation record family: those
 * live in the space auth store and are the host's. This holds only what a consented holder may
 * later look up, for as long as §13.19 lets it, and answers the closed `tool-result` states.
 *
 * Two rules here are the ones that leak if they are written loosely, so they are enforced in the
 * types rather than left to a caller:
 *
 * 1. **A RESULT never creates an entry** (§13.19.2). Only a START does. A result that arrives for
 *    an unknown call is dropped and said so, because an entry minted by a RESULT would carry no
 *    frontier decision and therefore no eligible consent set — it would be a result nobody
 *    established a right to read, sitting in a store whose whole purpose is that right.
 * 2. **The eligible consent set is fixed at START and may never grow** (§13.19.3). `start` takes
 *    it once; nothing else writes it. Growth is the shape of the bug where a consent granted
 *    after a result was captured reaches back and reads it, which §13.19.3 forbids in the same
 *    sentence that forbids a newly consented holder reading before its own frontier.
 *
 * Revocation runs the other way and is allowed to shrink any set, including to nothing, at which
 * point the entry is deleted rather than kept unreadable: a retained entry whose audience is empty
 * is bytes nobody can read, so holding them is cost without purpose.
 *
 * The frontier itself (§13.19.2's durable position `P`) is decided before `start` is called and is
 * not this type's business; it arrives already resolved as the consent ids the caller computed as
 * eligible. Keeping placement out of here is deliberate — it is the emitter's position algebra,
 * and mixing it with storage is how a position comparison ends up being made against wall-clock
 * capture time, which §13.19.2 explicitly forbids.
 */
import {
  TOOL_RESULT_MAX_CONTENT_BYTES,
  TOOL_RESULT_MAX_ENTRIES,
  TOOL_RESULT_MAX_RETENTION_MS,
  type ToolResultAnswer,
} from "@cotal-ai/core";

interface ToolResultJournalOptions {
  /** Injectable clock. Retention is the only time input; capture order never decides eligibility. */
  now?: () => number;
  maxEntries?: number;
  maxContentBytes?: number;
  retentionMs?: number;
}

interface ToolResultStart {
  threadId: string;
  toolCallId: string;
  /** The fixed eligible set, decided at START against the frontier. Empty means nobody, so no entry. */
  consentIds: readonly string[];
}

interface ToolResultCapture {
  threadId: string;
  toolCallId: string;
  content: string;
  error: boolean;
}

/** Why a capture did not land. `no-entry` is the §13.19.2 refusal, not an error condition. */
type ToolResultCaptureOutcome = "captured" | "no-entry" | "already-captured";

interface Entry {
  threadId: string;
  toolCallId: string;
  consentIds: Set<string>;
  startedAt: number;
  /** Set by {@link ToolResultJournal.abandon}. The entry then holds nothing and answers `missing`. */
  abandoned: boolean;
  result?: { content: string; truncated: boolean; byteCount: number; error: boolean; capturedAt: number };
}

const key = (threadId: string, toolCallId: string): string => `${threadId}\u0000${toolCallId}`;

/**
 * Cut `content` to at most `max` BYTES without splitting a character.
 *
 * Byte-exact truncation matters because the limit is a byte limit, and a naive `slice` on the
 * string cuts code units, which can both overshoot the byte budget and split an astral character
 * into lone surrogates. Walking back off UTF-8 continuation bytes (`10xxxxxx`) lands the cut on a
 * lead byte, so the decoded prefix is always well-formed. `byteCount` reports the FULL size, not
 * the kept size: a reader needs to know how much there was to know what truncation cost.
 */
function cutToBytes(content: string, max: number): { kept: string; truncated: boolean; byteCount: number } {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length <= max) return { kept: content, truncated: false, byteCount: bytes.length };
  let cut = max;
  while (cut > 0 && (bytes[cut]! & 0xc0) === 0x80) cut--;
  return { kept: new TextDecoder().decode(bytes.subarray(0, cut)), truncated: true, byteCount: bytes.length };
}

export class ToolResultJournal {
  readonly #entries = new Map<string, Entry>();
  /**
   * Calls whose entry this journal removed BEFORE retention let it go, each under that entry's own
   * START. Two things remove an entry early: the `maxEntries` count, and a revocation that empties
   * its audience (§13.19.4).
   *
   * It exists because either of those can take an entry out from under a call that is still
   * running. The audience of that call was fixed at its START (§13.19.3), so a repeat of that START
   * must not open a second entry and fix a wider one; {@link start} refuses a key held here. An
   * entry this journal EXPIRED leaves nothing here: past retention the call is one the journal has
   * let go, and a repeat of its START is a new call.
   *
   * A shadow is an id and a time. It has no audience, no result and no content, {@link read}
   * answers `missing` for it like any call the journal holds nothing for, and nothing can capture
   * into it, so it is not an entry in the sense §13.19.5 bounds. It is held to this journal's own
   * `maxEntries` as a separate count and to this journal's own retention, measured from the START
   * the entry itself recorded. Counting shadows against the entry bound would let a shadow evict a
   * stored result, which is the one thing these bounds exist to protect.
   */
  readonly #retired = new Map<string, number>();
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #maxContentBytes: number;
  readonly #retentionMs: number;

  constructor(options: ToolResultJournalOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? TOOL_RESULT_MAX_ENTRIES;
    this.#maxContentBytes = options.maxContentBytes ?? TOOL_RESULT_MAX_CONTENT_BYTES;
    this.#retentionMs = options.retentionMs ?? TOOL_RESULT_MAX_RETENTION_MS;
  }

  /**
   * The byte bound {@link capture} cuts content at.
   *
   * Readable so a writer can shorten its own content to fit rather than have it cut here. A writer
   * whose content is a structured document needs this number: a byte-exact cut through such a
   * document leaves one that does not parse, and this type cannot know the difference. One bound,
   * read from the thing that enforces it, is what keeps a writer's idea of the limit from differing
   * from the limit.
   */
  get maxContentBytes(): number {
    return this.#maxContentBytes;
  }

  /** Entries currently held, after dropping anything past retention. Bounded by `maxEntries`. */
  size(): number {
    this.#purge();
    return this.#entries.size;
  }

  /**
   * Open an entry for a call the frontier admitted. A second START for the same call does NOT
   * reopen or re-audience it: the set is fixed at the first one, and a repeat is the connector
   * saying the same thing twice rather than a new decision. That holds for a call whose entry this
   * journal still holds and for one whose entry it removed before retention let it go, by the
   * entry count or by a revocation; a
   * call it has expired is past its bounds and opens again.
   */
  start(o: ToolResultStart): boolean {
    this.#purge();
    const ids = new Set(o.consentIds);
    // An empty eligible set is the deleted state (§13.19.3), so it is never the created state.
    if (ids.size === 0) return false;
    const k = key(o.threadId, o.toolCallId);
    if (this.#entries.has(k) || this.#retired.has(k)) return false;
    this.#entries.set(k, { threadId: o.threadId, toolCallId: o.toolCallId, consentIds: ids, startedAt: this.#now(), abandoned: false });
    // Oldest-first eviction. Map preserves insertion order, and entries are inserted at START, so
    // the first key is the oldest START. Bounding by START rather than by capture keeps a long-
    // running call from being evicted by younger calls that finished before it.
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done === true) break;
      this.#retire(oldest.value, this.#entries.get(oldest.value)!);
    }
    return true;
  }

  /**
   * Remove an entry BEFORE retention has let it go, and leave the shadow that refuses a repeat of
   * its START.
   *
   * Every pre-retention removal goes through here, and the two happen in one statement, so a
   * removal cannot be written that forgets the shadow. The reason they belong together is that
   * each such removal takes away the only thing refusing a second START for that call: the entry
   * itself. The call's audience was fixed at its first START (§13.19.3), and a second one would
   * fix a new one, so the id outlives the entry even though nothing readable does.
   *
   * Expiry is NOT one of these. It is the bound itself, and past it the call is one this journal
   * has let go; {@link #expire} removes those and leaves nothing.
   */
  #retire(k: string, entry: Entry): void {
    this.#entries.delete(k);
    this.#shadow(k, entry.startedAt);
  }

  /** Remove an entry retention has let go. It leaves nothing: past retention a repeat of the
   *  call's START is a new call, and the SPEC's own bound is what says so. */
  #expire(k: string): void {
    this.#entries.delete(k);
  }

  /** Hold a retired call's id under its entry's start, to this journal's own count bound. */
  #shadow(k: string, startedAt: number): void {
    this.#retired.set(k, startedAt);
    while (this.#retired.size > this.#maxEntries) {
      const oldest = this.#retired.keys().next();
      if (oldest.done === true) break;
      this.#retired.delete(oldest.value);
    }
  }

  /**
   * Abandon the entry for one call: from here on the journal holds nothing for it and every reader
   * gets `missing`. Answers whether there was an entry to abandon.
   *
   * The writer that opened an entry and then has nothing to store calls this. Without it the entry
   * stays at `pending` for its whole retention, telling every eligible holder that a result is
   * still coming for a call that is over.
   *
   * The key stays behind as a spent marker, and marking rather than deleting is what makes the
   * abandonment final: {@link start} refuses a call this map already holds a key for, so an
   * abandoned call cannot be opened a second time and given a fresh audience, and {@link capture}
   * refuses a result for it. The marker carries no audience and no result, and it costs no bound
   * of its own: it is evicted at `maxEntries` with the entries and dropped at retention with them,
   * and a read that finds it past retention deletes it and answers `missing`, where an ordinary
   * entry answers `expired`.
   *
   * Retention is applied BEFORE the mark, so a call whose entry is already past it is not marked
   * at all: the entry goes, and the call is one the journal holds nothing for.
   *
   * One thread and one call, and no general delete: these entries are a consented holder's only
   * record of these results, so the caller that may end one is the caller that opened it.
   */
  abandon(o: { threadId: string; toolCallId: string }): boolean {
    this.#purge();
    const entry = this.#entries.get(key(o.threadId, o.toolCallId));
    if (entry === undefined || entry.abandoned) return false;
    entry.abandoned = true;
    entry.consentIds.clear();
    delete entry.result;
    return true;
  }

  /** Record the result of a started call. Never creates an entry (§13.19.2), and never revives an
   *  abandoned one. */
  capture(o: ToolResultCapture): ToolResultCaptureOutcome {
    this.#purge();
    const entry = this.#entries.get(key(o.threadId, o.toolCallId));
    if (entry === undefined || entry.abandoned) return "no-entry";
    if (entry.result !== undefined) return "already-captured";
    const { kept, truncated, byteCount } = cutToBytes(o.content, this.#maxContentBytes);
    entry.result = { content: kept, truncated, byteCount, error: o.error, capturedAt: this.#now() };
    return "captured";
  }

  /**
   * Drop `consentId` from every entry, deleting any entry it empties (§13.19.4). Answers how many
   * entries were deleted, which is what a caller reports; the count of entries merely narrowed is
   * not interesting, because narrowing changes no reader's answer except that holder's.
   *
   * The entry and its result go, and the call's id stays as a shadow: revocation removes what a
   * holder could read, not the fact that this call's audience was already fixed. Without it the
   * call would be openable again, by a START after a later consent's frontier, into an entry that
   * consent could read. The shadow changes no reader's answer, because a deleted entry and a
   * shadowed one both read `missing`.
   */
  revoke(consentId: string): number {
    let deleted = 0;
    for (const [k, entry] of this.#entries) {
      if (!entry.consentIds.delete(consentId)) continue;
      if (entry.consentIds.size === 0) {
        this.#retire(k, entry);
        deleted++;
      }
    }
    return deleted;
  }

  /**
   * Answer a lookup for a holder presenting `consentIds`, which the caller has already checked are
   * active, unexpired and unrevoked for that holder — this type does not know holders and must not
   * guess at one. Eligibility is set intersection and nothing else.
   *
   * `not-shared` and `missing` are deliberately distinct: `missing` says the journal holds no
   * record of this call, `not-shared` says it holds one and this holder is not in its audience.
   * Collapsing them would be friendlier to a caller and would also tell an unconsented reader which
   * tool calls exist.
   */
  read(o: { threadId: string; toolCallId: string; consentIds: readonly string[] }): ToolResultAnswer {
    const k = key(o.threadId, o.toolCallId);
    const entry = this.#entries.get(k);
    if (entry === undefined) return { state: "missing" };
    // Retention is checked FIRST, before anything about the entry decides the answer. A read is
    // the only operation that reaches an entry without purging, so a check placed after any other
    // branch is a bound the entry can outlive by never being looked at from another method.
    if (this.#expired(entry)) {
      this.#expire(k);
      // A spent marker that expires answers `missing`, not `expired`: `expired` would tell a reader
      // the call id existed, and the marker's whole purpose is that it holds nothing to tell.
      return entry.abandoned ? { state: "missing" } : { state: "expired" };
    }
    // An abandoned entry holds nothing, so it answers `missing` like any other call the journal has
    // no record of. It is answered before the audience is consulted, because its audience is empty
    // and `not-shared` would tell a reader outside it that this call exists.
    if (entry.abandoned) return { state: "missing" };
    if (!o.consentIds.some((id) => entry.consentIds.has(id))) return { state: "not-shared" };
    const result = entry.result;
    if (result === undefined) return { state: "pending", threadId: entry.threadId, toolCallId: entry.toolCallId };
    return {
      state: "available",
      threadId: entry.threadId,
      toolCallId: entry.toolCallId,
      content: result.content,
      truncated: result.truncated,
      byteCount: result.byteCount,
      error: result.error,
      capturedAt: result.capturedAt,
    };
  }

  /** Retention runs from START, so an entry whose call never returns cannot be held forever. */
  #expired(entry: Entry): boolean {
    return this.#pastRetention(entry.startedAt);
  }

  /** The one retention comparison in this type. Entries and retired shadows both age by it, from
   *  the same recorded start, so they are let go at the same instant. */
  #pastRetention(startedAt: number): boolean {
    return this.#now() - startedAt > this.#retentionMs;
  }

  #purge(): void {
    for (const [k, entry] of this.#entries) if (this.#expired(entry)) this.#expire(k);
    for (const [k, startedAt] of this.#retired) if (this.#pastRetention(startedAt)) this.#retired.delete(k);
  }
}
