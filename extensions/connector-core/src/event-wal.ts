/**
 * The event emitter's write-ahead log: ONE file per thread, read once at boot.
 *
 * The emitter publishes to a shared per-principal subject under an OPTIMISTIC-CONCURRENCY
 * expectation, so it must know the tip it expects (`E`) and the dedup id it froze — and it must
 * know them across a crash. That is all this file is: the durable half of the state machine in
 * of the design, with the transitions kept honest by construction rather than by comment.
 *
 * THE ORDERING RULE THE WHOLE DESIGN RESTS ON. Transition 1 records `sent_unacked` and only THEN
 * publishes; transition 2 records `acked` on a NON-duplicate ack, durably, BEFORE the frontier
 * moves; transition 3 folds the frontier and clears pending. The `acked` state looks redundant
 * until you remove it: committing the cursor and then unlinking pending looks safe on the
 * reasoning that a crash between them would "re-publish, and CAS or in-window dedupe absorbs it".
 * That is false under these same rules. Pending still holds the PRE-STORE `E`, the tip has moved to
 * `E+1`, so recovery takes a CAS loss — which is fail-loud — and the emitter wedges FOREVER on a
 * frame that already landed. Making success durable before the frontier moves is what stops a
 * completed store re-entering the fail-loud path.
 *
 * NOTHING HERE IS EVER REPAIRED. Every unreadable, mixed-vintage or impossible state fails loud.
 * Discarding a WAL is indistinguishable from the case where the frame DID land, so a "recovery"
 * heuristic here is a silent-loss path wearing a helpful face.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertIdToken, type Part } from "@cotal-ai/core";
import type { BracketState } from "./agui.js";
import type { SubjectFrontier } from "./subject-frontier.js";

/**
 * Bump ONLY with a migration. An OLDER document is migrated forward; a NEWER one fails loud.
 *
 * **v2 added `brackets`** — the AG-UI bracket machine's state, persisted so a mid-run restart can
 * continue instead of refusing the first event it re-reads.
 *
 * **v3 added `gen`** — a counter this writer bumps on every durable replace, so a write can tell
 * whether the document it is about to replace is the one it last read. See {@link EventWal.write}.
 * A v2 document has never been written by a generation-aware writer, so it migrates forward at
 * generation 0; from v3 on the field is REQUIRED, because "absent" and "zero" would otherwise be
 * the same value and stripping the field would disable the guard silently.
 *
 * **v4 adds a frozen sibling payload publication and its durable ack.** Older pending public
 * frames migrate without payloads. Older builds refuse v4 rather than ignoring sibling work.
 *
 * **THE MIGRATION IS FORWARD-ONLY, AND THAT MAKES THE STATE OUTLIVE A CODE ROLLBACK.** Once a
 * process writes v2, reverting the code does NOT revert the state: the older build refuses the
 * document it now finds. That is the right trade — fail-loud beats silently reading a schema you do
 * not understand — but it converts "revert the commit" into "revert the commit and hand-migrate the
 * state", and the person doing the reverting will otherwise discover that at the worst moment. So
 * the refusal below distinguishes NEWER-than-this-code from unknown, and says which migration.
 * There is deliberately no downgrade path: a lossy downgrade is worse than a halt.
 */
export const EVENT_WAL_VERSION = 4;

export interface WalFrontier {
  /** The `seq` of the last frame FOLDED into the frontier. 0 before the first frame lands. */
  seq: number;
  /** The last subject sequence assigned to a frame of this thread. 0 on a virgin thread. */
  lastSubjectSeq: number;
  /** The durable source position everything up to `seq` was derived from. */
  sourceCursor: string | undefined;
}

export interface WalPayload {
  id: string;
  E: number;
  body: Part[];
  ackSeq?: number;
}

export interface WalPending {
  /** v4 freezes the sibling publication before either rail can advance. */
  payload?: WalPayload;
  payloadCalls?: Record<string, boolean>;
  /** The open `cotal_run` calls, classified at their start, whose result names the run started. */
  runCalls?: string[];
  state: "sent_unacked" | "acked";
  /** Frozen at transition 1 and NEVER re-minted — a retry must carry the same id. */
  id: string;
  /** The expectation frozen at transition 1, likewise never recomputed on retry. */
  E: number;
  seq: number;
  sourceCursor: string;
  /**
   * The frame's parts, FROZEN at transition 1 beside the id and `E` that identify them.
   *
   * Without this the WAL would freeze what NAMES a frame and not the frame: a restart holding
   * `sent_unacked` would recover the id and the expectation and have nothing to re-publish, so
   * "retry the same frame after a crash" — the one thing this file exists to make possible —
   * could not be performed from the document. The write-ahead rule requires it.
   *
   * It is the parts and not a rendered message because `multicastExpecting` builds the envelope
   * (`ts`, `from`, `space`) at publish time; storing that too would freeze a second copy of fields
   * the publisher owns, and a retry would then carry a stale `ts` under a frozen id.
   */
  body: Part[];
  /** Present iff `state === "acked"`: the sequence the server assigned. */
  ackSeq?: number;
  /**
   * The bracket machine's state AFTER this frame's events (v2).
   *
   * Frozen with the frame rather than derived on fold, for the same reason the body is: the state
   * that belongs to a frame is decided when the frame is decided. Transition 3 promotes it to the
   * document's own `brackets`, so what is persisted always describes exactly the events that have
   * been published AND folded — never a batch that was validated and not yet sent.
   */
  brackets: BracketState;
}

export interface WalDoc {
  payloadCalls?: Record<string, boolean>;
  runCalls?: string[];
  v: number;
  /**
   * How many durable replaces this document has been through (v3).
   *
   * It is a WITNESS, not a clock: its only job is to let a writer notice that the file it is about
   * to replace is no longer the file it read. Nothing orders two documents by it and nothing derives
   * a position from it.
   */
  gen: number;
  /**
   * The space this WAL belongs to — stored because it is a PATH COMPONENT and a path component is
   * not a trusted input. Verifying only `principal` and `threadId` on load would let a WAL copied
   * or mis-resolved between two space directories under the same principal and thread LOAD, and
   * adopt one space's frontier as another's. Two thirds of a three-part guard is not the guard.
   */
  space: string;
  epoch: string;
  threadId: string;
  principal: string;
  frontier: WalFrontier;
  pending: WalPending | null;
  /**
   * The bracket machine at the FOLDED position, or `null` for **unknown** (v2).
   *
   * `null` and an explicitly empty state are different facts and the difference is load-bearing.
   * An empty state is this writer saying "nothing is open"; `null` is a document that cannot say —
   * a WAL migrated from v1, which recorded no bracket state at all. A restart on `null` therefore
   * still takes the lost-state path and still says so, while a restart on a recorded state simply
   * continues. Collapsing the two would make a migrated document silently claim a clean boundary it
   * never observed, which is the same class as treating a zero-byte file as a virgin thread.
   */
  brackets: BracketState | null;
}

/** Every refusal in this file is one of these, so a caller can never mistake it for an I/O blip. */
export class WalCorruptError extends Error {
  constructor(readonly path: string, readonly invariant: string, detail: string) {
    super(`event WAL at ${path} is unusable (${invariant}): ${detail}`);
    this.name = "WalCorruptError";
  }
}

/**
 * Thrown when this handle's document is not the one on disk any more.
 *
 * A DISTINCT type from {@link WalCorruptError} because the file is not corrupt: it is FINE, and it
 * belongs to somebody else's newer view. An operator reading "corrupt" would go looking for a bad
 * disk; the actual situation is two writers, and only one of them is current.
 */
export class WalStaleWriterError extends Error {
  constructor(readonly path: string, readonly expectedGen: number, readonly foundGen: number | undefined) {
    super(
      `event WAL at ${path} was written by another handle since this one read it (this handle expects ` +
        `generation ${expectedGen}, the file is at ${foundGen === undefined ? "no file at all" : `generation ${foundGen}`}) — ` +
        `refusing to overwrite it. A second emitter or a stale handle is writing this principal's log.`,
    );
    this.name = "WalStaleWriterError";
  }
}

const isSafeNonNegInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * The generation a raw document carries, stated in ONE place so the load path and the write path
 * cannot drift apart about what a missing field means.
 *
 * Pre-v3 documents predate the field entirely, and 0 is that fact rather than a default: they have
 * never been through a generation-aware write, so the first v3 write stamps 1 and every later
 * comparison is exact. From v3 on the field is required — an absent one is refused, because a
 * writer that treated it as 0 would silently accept a document with the guard stripped out.
 */
function docGeneration(path: string, doc: { v?: unknown; gen?: unknown }): number {
  if (typeof doc.v === "number" && doc.v < 3) return 0;
  if (!isSafeNonNegInt(doc.gen))
    throw new WalCorruptError(path, "gen is a safe non-negative integer", `found gen=${String(doc.gen)} on a v${String(doc.v)} document`);
  return doc.gen;
}

/**
 * Create a file EXCLUSIVELY and WITHOUT following a symlink, at mode 0600.
 *
 * **Exported so a test can drive the shipped flags rather than recompose them.** A cell that builds
 * `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` itself is testing a COPY of this rule: it stays green
 * while the production open drifts or loses a flag, so a mutation reverting the real open to `"w"`
 * leaves it green. Driving this function is what makes the mutation land.
 *
 * `O_EXCL` refuses a pre-existing file rather than adopting it — which matters because `"w"` does
 * NOT re-chmod an existing inode, so an adopted 0644 temp would carry its mode onto the renamed WAL
 * and expose `pending.id`. `O_NOFOLLOW` refuses a symlink rather than truncating its target.
 */
export async function openExclusiveNoFollow(path: string): Promise<FileHandle> {
  return open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
}

/**
 * The boot invariant for an `acked` pending, checked in ONE place and stated positively.
 *
 * A WAL whose frontier is NEWER than its acked pending is a file of MIXED VINTAGE, and the reason
 * that must fail loud rather than "already folded, drop it and continue" is not fussiness. If the
 * frontier came from a later copy than the pending, its `sourceCursor` may ALREADY have advanced
 * past events whose frames were never published — so resuming from it drops those events with no
 * gap anywhere for a consumer to notice. Nothing inside the WAL distinguishes "genuinely folded
 * already" from "this frontier is from a foreign vintage", which puts it in the same class as a
 * corrupt or tuple-mismatched document.
 *
 * Named relations rather than one compound boolean: an operator who cannot see WHICH relation broke
 * cannot act on it, and a single fused check gives a mutation only one cell to kill.
 *
 * **THERE IS DELIBERATELY NO `sourceCursor` RELATION HERE.**
 * A cursor is **OPAQUE** — `DurableSource` defines it per source and states that a caller "never
 * parses it". `JsonlFileSource` happens to emit `dev:ino:offset:seal`, and lexicographic order is
 * NOT offset order once the digit width changes, so `pending.sourceCursor >= frontier.sourceCursor`
 * by string `<` is wrong in BOTH directions:
 *
 *   frontier offset 8,   acked pending offset 45  → REFUSES a healthy WAL ("45" < "8")
 *   frontier offset 170, acked pending offset 98  → ACCEPTS a mixed-vintage one ("98" > "170")
 *
 * The first wedges recovery on ordinary source growth across any digit boundary — on the exact
 * crash window the `acked` state exists to survive. The second silently admits the mixed vintage
 * it is meant to refuse.
 *
 * Changing the operator does not help: **ordering an opaque value requires parsing it**, and
 * parsing it would bind this WAL to one source's format — breaking the abstraction the moment a
 * store-backed source uses something else (OpenCode's `part.id`, a rollout path, an API token).
 * The relation cannot be stated correctly at this layer, so it is not stated at all.
 *
 * The pending frame must be the thread frontier's successor. Its expectation is the shared
 * subject tip, which can be ahead of this thread's last ack but cannot be behind it.
 */
function assertPendingVintage(path: string, p: WalPending, f: WalFrontier): void {
  if (p.E < f.lastSubjectSeq)
    throw new WalCorruptError(
      path,
      "pending.E >= frontier.lastSubjectSeq",
      `pending.E=${p.E} is behind this thread's last acknowledgement at ${f.lastSubjectSeq}`,
    );
  if (p.seq !== f.seq + 1)
    throw new WalCorruptError(
      path,
      "pending.seq === frontier.seq + 1",
      `pending.seq=${p.seq} frontier.seq=${f.seq} — a pending frame must be exactly the frontier's successor`,
    );

  if (p.state === "sent_unacked") {
    // The tag says "not yet acked". An ackSeq here means the document contradicts its own tag, and
    // guessing which half is true is exactly the repair this file never does.
    if (p.ackSeq !== undefined)
      throw new WalCorruptError(
        path,
        "sent_unacked has no ackSeq",
        `state is "sent_unacked" but ackSeq=${String(p.ackSeq)} — the document contradicts its own tag`,
      );
    return;
  }

  if (!isSafeNonNegInt(p.ackSeq))
    throw new WalCorruptError(path, "acked.ackSeq present", `state is "acked" but ackSeq is ${String(p.ackSeq)}`);
  if (p.ackSeq <= p.E)
    throw new WalCorruptError(
      path,
      "acked.ackSeq > pending.E",
      `ackSeq=${p.ackSeq} did not advance the frozen subject tip ${p.E}`,
    );
  // NO sourceCursor comparison — see the note above. The cursor is opaque; ordering it here is not
  // a thing this layer can do correctly.
}

/**
 * Validate a persisted bracket state, or refuse it.
 *
 * `nullable` distinguishes the document-level field (which may legitimately be `null` for unknown)
 * from a pending frame's (which never may — a frame that was decided has a state that was decided
 * with it). Passing the same shape check over both is what keeps the two from drifting.
 *
 * The arrays are checked ELEMENT BY ELEMENT rather than by `Array.isArray` alone. A JSON array is a
 * shape a foreign or hand-edited producer can satisfy while carrying numbers or objects, and this
 * value is loaded straight into a `Set` that decides whether an event is refused.
 */
function parseBrackets(path: string, field: string, v: unknown, nullable: boolean): BracketState | null {
  if (v === null && nullable) return null;
  if (typeof v !== "object" || v === null)
    throw new WalCorruptError(path, `${field} is an object${nullable ? " or null" : ""}`, JSON.stringify(v));
  const b = v as Partial<BracketState>;
  if (b.run !== undefined && typeof b.run !== "string")
    throw new WalCorruptError(path, `${field}.run is a string or absent`, JSON.stringify(b.run));
  const lists: Record<string, unknown> = { text: b.text, reasoning: b.reasoning, tools: b.tools };
  for (const [k, list] of Object.entries(lists)) {
    if (!Array.isArray(list) || list.some((x) => typeof x !== "string"))
      throw new WalCorruptError(path, `${field}.${k} is an array of strings`, JSON.stringify(list));
  }
  // A closed run with open messages is not a state any transition can produce: `RUN_FINISHED` is
  // refused while anything it opened is still open. Refusing it here keeps a hand-edited document
  // from restoring a machine into a state the machine itself would never enter.
  if (b.run === undefined && (b.text as string[]).concat(b.reasoning as string[], b.tools as string[]).length > 0)
    throw new WalCorruptError(
      path,
      `${field} has no open run while messages or tool calls are open`,
      JSON.stringify(b),
    );
  return { run: b.run, text: b.text as string[], reasoning: b.reasoning as string[], tools: b.tools as string[] };
}

function parsePayloadCalls(path: string, value: unknown): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 4096 ||
      Object.entries(value).some(([id, allowed]) => !id || typeof allowed !== "boolean"))
    throw new WalCorruptError(path, "payloadCalls is a bounded boolean record", "invalid call classification");
  return { ...value } as Record<string, boolean>;
}

// Optional and additive: an emitter that predates it ignores the key, and one that finds it absent
// starts with no open `cotal_run` call, so a start already published before an upgrade only misses
// its run reference.
function parseRunCalls(path: string, value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 4096 || value.some((id) => typeof id !== "string" || !id))
    throw new WalCorruptError(path, "runCalls is a bounded list of call ids", "invalid run call classification");
  return [...value] as string[];
}

function parseDoc(path: string, raw: string, space: string, threadId: string, principal: string): WalDoc {
  let d: unknown;
  try {
    d = JSON.parse(raw);
  } catch (e) {
    throw new WalCorruptError(path, "parseable JSON", (e as Error).message);
  }
  if (typeof d !== "object" || d === null) throw new WalCorruptError(path, "document is an object", typeof d);
  const doc = d as Partial<WalDoc>;

  // Version FIRST: on an unknown version every field below is a guess about a foreign schema.
  //
  // NEWER and OLDER are different situations and are answered differently. Older is MIGRATED below.
  // Newer is refused with a message that says the STATE IS NEWER THAN THE CODE and names what
  // introduced it — because "unknown version" sends an operator looking for corruption, and the
  // actual situation is a rollback that left state behind. There is no downgrade: a lossy one would
  // be worse than this halt.
  if (typeof doc.v !== "number" || !Number.isSafeInteger(doc.v) || doc.v < 1)
    throw new WalCorruptError(path, "v is a positive integer", `found v=${String(doc.v)}`);
  if (doc.v > EVENT_WAL_VERSION)
    throw new WalCorruptError(
      path,
      `v <= ${EVENT_WAL_VERSION}`,
      `this WAL is v${doc.v} and this build understands v${EVENT_WAL_VERSION} — THE STATE IS NEWER ` +
        `THAN THE CODE, which is what a code rollback across the v2 migration (persisted bracket ` +
        `state) or the v3 one (the write generation) leaves behind. The migration is forward-only ` +
        `by design: there is no downgrade, ` +
        `because a lossy one would silently discard state this file exists to preserve. Run the ` +
        `newer build, or move this WAL aside and accept that the thread restarts from a new epoch.`,
    );

  // The tuple: a WAL that belongs to a different space, thread or principal is not ours to resume
  // from. All THREE are checked, because all three are hashed path components and the design stores
  // the unhashed tuple inside the file precisely so a collided or mis-resolved directory is a loud
  // mismatch instead of silent cross-talk.
  if (doc.space !== space)
    throw new WalCorruptError(path, "space matches", `WAL space=${String(doc.space)} caller=${space}`);
  if (doc.threadId !== threadId)
    throw new WalCorruptError(path, "threadId matches", `WAL threadId=${String(doc.threadId)} caller=${threadId}`);
  if (doc.principal !== principal)
    throw new WalCorruptError(path, "principal matches", `WAL principal=${String(doc.principal)} caller=${principal}`);
  if (typeof doc.epoch !== "string" || doc.epoch.length === 0)
    throw new WalCorruptError(path, "epoch is a non-empty string", String(doc.epoch));

  const f = doc.frontier as Partial<WalFrontier> | undefined;
  if (!f || !isSafeNonNegInt(f.seq) || !isSafeNonNegInt(f.lastSubjectSeq))
    throw new WalCorruptError(path, "frontier is well-formed", JSON.stringify(doc.frontier));
  if (f.sourceCursor !== undefined && typeof f.sourceCursor !== "string")
    throw new WalCorruptError(path, "frontier.sourceCursor is a string or absent", typeof f.sourceCursor);

  // A NONZERO FRONTIER MUST CARRY THE POSITION IT WAS DERIVED FROM.
  //
  // No shipped transition produces a nonzero frontier without a cursor, and that is the reason to
  // check for one rather than a reason to skip it. A recovery component must refuse the states its
  // own writer CANNOT produce, because those are precisely the states corruption produces. The
  // happy path is not the input domain.
  //
  // The cost of accepting it is silent loss, and it is not theoretical: the emitter resumes by
  // reading forward from this cursor, and `read(undefined)` does not resume — it ADOPTS AT THE
  // CURRENT END (`DurableSource.read`). So an absent cursor makes every unread record
  // vanish, transition 4 durably commits the new end, and nothing is left to notice it: no frame
  // published, and therefore no gap in the consumer's `seq` either.
  //
  // A cursor at a ZERO frontier is legal and must stay so: a cursor-only advance over a
  // source range that mapped to no events is exactly that state, and it is the ONLY asymmetry
  // here. `seq` and `lastSubjectSeq` move together in transition 3 and reset together in
  // abandonment, so a mixed pair is impossible by every shipped transition and refused for the
  // same reason as the missing cursor.
  if ((f.seq === 0) !== (f.lastSubjectSeq === 0))
    throw new WalCorruptError(path, "frontier.seq and lastSubjectSeq are both zero or both nonzero", JSON.stringify(f));
  if ((f.seq > 0 || f.lastSubjectSeq > 0) && typeof f.sourceCursor !== "string")
    throw new WalCorruptError(path, "a nonzero frontier carries its sourceCursor", JSON.stringify(f));

  // A MISSING `pending` KEY IS NOT AN EXPLICIT `null`, AND THE DIFFERENCE IS THE WHOLE POINT.
  // `null` is this writer stating that nothing is outstanding. An ABSENT key is a document that
  // never said — a truncated tail, a hand edit, a foreign producer — and accepting it silently
  // reclassifies "we may have published and do not know" as "we have nothing in flight", which is
  // the one downgrade a write-ahead log must never make on its own authority.
  //
  // ONE check, not two. An absent key is `undefined`, and the shape check refuses it with the same
  // invariant, so a separate `hasOwnProperty` guard would be a second mechanism preventing one
  // outcome, and a cell asserting that outcome would prove neither of them. The cells bite on the
  // one guard that does the work.
  if (doc.pending !== null && typeof doc.pending !== "object")
    throw new WalCorruptError(path, "pending is present (null or an object)",
      doc.pending === undefined ? "the key is absent, which is not the same as null" : typeof doc.pending);

  let pending: WalPending | null = null;
  if (doc.pending !== null) {
    const p = doc.pending as Partial<WalPending>;
    if (p.state !== "sent_unacked" && p.state !== "acked")
      throw new WalCorruptError(path, "pending.state is a known tag", String(p.state));
    if (typeof p.id !== "string" || p.id.length === 0)
      throw new WalCorruptError(path, "pending.id is a non-empty string", String(p.id));
    // ...and it must satisfy the WIRE grammar, not merely be a string. `beginSend` validates with
    // `assertIdToken` on the way IN, and open checks the same on the way OUT: a corrupted or
    // hand-edited id (`"has.dots"`) ADOPTED at recovery would be rejected by `multicastExpecting` on
    // every republish attempt. That turns disk corruption into a permanent runtime wedge instead of
    // a refusal at open, which inverts this file's posture. Validated with the SHIPPED grammar
    // rather than a second copy that could drift from it.
    try {
      assertIdToken(p.id, "event WAL pending.id");
    } catch (e) {
      throw new WalCorruptError(path, "pending.id satisfies the wire id grammar", (e as Error).message);
    }
    if (!isSafeNonNegInt(p.E) || !isSafeNonNegInt(p.seq))
      throw new WalCorruptError(path, "pending E/seq are safe non-negative integers", JSON.stringify(p));
    if (typeof p.sourceCursor !== "string")
      throw new WalCorruptError(path, "pending.sourceCursor is a string", typeof p.sourceCursor);
    // The frozen body must still be PUBLISHABLE, for the reason the id check above exists: a value
    // that the wire rejects, adopted at recovery, turns disk corruption into a permanent wedge
    // rather than a refusal at open.
    //
    // The bar is `multicastExpecting`'s OWN precondition — a non-empty array — and deliberately not
    // core's `isMessagePart`. That predicate is core's INBOUND validator; the publish path does not
    // apply it, so mirroring it here would refuse documents that would in fact publish, and would
    // make this file a second, drifting source of truth about what a part is.
    if (!Array.isArray(p.body) || p.body.length === 0)
      throw new WalCorruptError(path, "pending.body is a non-empty array of parts", JSON.stringify(p.body));
    // A v1 document with a frame IN FLIGHT cannot be migrated, and this is the one migration case
    // that must refuse rather than default. The frame's bracket state is not recoverable from
    // anything in the file, and inventing one would restore a machine into a state that never
    // existed — on the exact path (`sent_unacked` recovery) where a wrong answer republishes.
    // A v1 WAL at REST migrates cleanly; only one mid-flight does not.
    if (doc.v === 1)
      throw new WalCorruptError(
        path,
        "a v1 WAL has no frame in flight",
        `this v1 document holds a ${String((p as { state?: unknown }).state)} frame, and v2 requires the ` +
          `bracket state that belongs to it — which v1 never recorded and nothing here can reconstruct. ` +
          `Let the older build settle this frame first, then start the newer one.`,
      );
    (p as { brackets?: unknown }).brackets = parseBrackets(path, "pending.brackets", (p as { brackets?: unknown }).brackets, false);
    if (p.payload !== undefined) {
      const payload = p.payload;
      if (doc.v < 4 || !payload || typeof payload !== "object" || !Array.isArray(payload.body) || payload.body.length === 0 ||
          !isSafeNonNegInt(payload.E) || (payload.ackSeq !== undefined && (!isSafeNonNegInt(payload.ackSeq) || payload.ackSeq <= payload.E)))
        throw new WalCorruptError(path, "pending payload is a v4 frozen publication", JSON.stringify(payload));
      try {
        assertIdToken(payload.id, "event WAL payload id");
      } catch (e) {
        throw new WalCorruptError(path, "pending payload id satisfies the wire id grammar", (e as Error).message);
      }
    }
    p.payloadCalls = parsePayloadCalls(path, p.payloadCalls);
    p.runCalls = parseRunCalls(path, p.runCalls);
    pending = p as WalPending;
    assertPendingVintage(path, pending, f as WalFrontier);
  }

  // v1 KNEW NOTHING ABOUT BRACKETS, so migrating one forward yields `null` — unknown — and NOT an
  // empty state. The document genuinely cannot say what was open when it was written, and saying
  // "nothing was open" on its behalf is inventing an observation it never made.
  const brackets = doc.v === 1 ? null : parseBrackets(path, "brackets", (doc as { brackets?: unknown }).brackets, true);

  return {
    v: EVENT_WAL_VERSION, // MIGRATED IN MEMORY; it reaches disk on the next durable write.
    // The generation as the FILE states it, so the first write from this handle compares against
    // what it actually read rather than against its own migrated shape.
    gen: docGeneration(path, doc),
    space,
    epoch: doc.epoch,
    threadId,
    principal,
    frontier: f as WalFrontier,
    pending,
    payloadCalls: parsePayloadCalls(path, doc.payloadCalls),
    runCalls: parseRunCalls(path, doc.runCalls),
    brackets,
  };
}

export class EventWal {
  /**
   * Every mutation runs one-at-a-time on this chain.
   *
   * Without it, two concurrent `beginSend` calls both read `this.doc.pending === null` before either
   * durable replace finishes — the guard is an in-memory read that is NOT atomic with the write
   * across its `await` points. The split leaves one call fulfilled, one rejected, and the process
   * holding `pending.id === "A"` in memory while the disk says `"B"`. Recovery would then resume
   * the frame on disk while the live emitter retries the other, which breaks the one thing this
   * file exists to guarantee — that `id` and `E` are frozen and agreed.
   *
   * The chain serializes THIS INSTANCE's callers and nothing more. It does nothing about a SECOND
   * `EventWal` on the same file, in this process or another — the chain is per object, so two
   * objects are two chains and both of them "succeed". Two things close that gap, and neither is
   * this chain: `acquirePrincipalLock` refuses a second emitter for the principal at start, and
   * {@link EventWal.assertNotClobbering} refuses a stale handle's write even when it got past that.
   */
  private chain: Promise<unknown> = Promise.resolve();

  /** Run `op` after every previously-queued mutation, whether they resolved or threw. */
  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const next = this.chain.then(op, op);
    // Keep the chain alive after a rejection so one failed mutation cannot wedge every later one.
    this.chain = next.catch(() => undefined);
    return next;
  }

  private constructor(
    readonly path: string,
    private doc: WalDoc,
  ) {}

  get payloadCalls(): Record<string, boolean> { return { ...(this.doc.pending?.payloadCalls ?? this.doc.payloadCalls ?? {}) }; }
  get runCalls(): string[] { return [...(this.doc.pending?.runCalls ?? this.doc.runCalls ?? [])]; }
  get epoch(): string { return this.doc.epoch; }
  /** The validated space this log belongs to. */
  get space(): string { return this.doc.space; }

  /** The principal this WAL was loaded FOR — exposed so a consumer can prove it is holding its own.
   *  `open()` already refuses a document whose stored principal disagrees, but that check protects
   *  the FILE, not the caller: an emitter handed the wrong WAL object entirely would sail past it. */
  get principal(): string { return this.doc.principal; }
  get threadId(): string { return this.doc.threadId; }
  /** The bracket machine at the folded position, or `null` when the document cannot say (migrated
   *  from v1). The two are different facts; see {@link WalDoc.brackets}. */
  get brackets(): BracketState | null { return this.doc.brackets; }
  get frontier(): WalFrontier { return { ...this.doc.frontier }; }
  get pending(): WalPending | null { return this.doc.pending ? { ...this.doc.pending } : null; }

  /** Unacknowledged logs of earlier threads in this principal's canonical state directory. */
  async pendingSiblings(): Promise<EventWal[]> {
    const threadDir = createHash("sha256").update(this.threadId).digest("hex").slice(0, 16);
    if (dirname(this.path).split(/[\\/]/).pop() !== threadDir) return [];
    const parent = dirname(dirname(this.path));
    const siblings: EventWal[] = [];
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!/^[a-f0-9]{16}$/.test(entry.name)) continue;
      const path = join(parent, entry.name, "wal.json");
      if (path === this.path) continue;
      if (entry.isSymbolicLink()) throw new WalCorruptError(path, "a real thread directory", "found a symlink");
      if (!entry.isDirectory()) continue;
      let bytes: Buffer;
      try {
        const st = await lstat(path);
        if (!st.isFile() || st.nlink !== 1) throw new WalCorruptError(path, "a real thread log with one name", "refusing linked or non-file state");
        const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try { bytes = await file.readFile(); } finally { await file.close(); }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      let raw: string;
      let doc: { threadId?: unknown; pending?: { state?: unknown } | null } | null;
      try {
        raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        doc = JSON.parse(raw);
      } catch {
        process.stderr.write(`[cotal-connector] Skipping sibling event WAL at ${path}: unreadable UTF-8 JSON. The file is unchanged.\n`);
        continue;
      }
      // Acknowledged logs already contribute to subject-frontier recovery. Only uncertain work
      // needs a network retry, and settled historical logs are not rewritten at a new launch.
      if (doc?.pending?.state !== "sent_unacked") continue;
      const threadId = doc.threadId;
      try {
        if (typeof threadId !== "string" || createHash("sha256").update(threadId).digest("hex").slice(0, 16) !== entry.name)
          throw new WalCorruptError(path, "thread id matches its directory", "refusing misplaced state");
        const sibling = new EventWal(path, parseDoc(path, raw, this.space, threadId, this.principal));
        if (sibling.pending) siblings.push(sibling);
      } catch (e) {
        if (!(e instanceof WalCorruptError)) throw e;
        process.stderr.write(`[cotal-connector] Skipping sibling event WAL at ${path}: ${e.invariant}. The file is unchanged.\n`);
      }
    }
    return siblings.sort((a, b) => a.pending!.E - b.pending!.E);
  }

  /** Bound by {@link bindSubjectFrontier}; absent for a WAL nothing publishes from. */
  private subject?: SubjectFrontier;

  /**
   * Load an existing WAL, or start a virgin one.
   *
   * `subjectMayExist` is the caller's honest statement about whether this principal+thread could
   * already have published. It is NOT a convenience flag: with it true, a missing or empty WAL is a
   * refusal, because the tip cannot be inferred — agent creds hold no read shape over the subject,
   * and guessing `E := 0` either CAS-halts forever or appends under a stale expectation. Recovery
   * from that state is an explicit operator act, never a startup heuristic.
   */
  static async open(
    path: string,
    opts: { space: string; threadId: string; principal: string; subjectMayExist: boolean },
  ): Promise<EventWal> {
    let raw: string | undefined;
    let bytes: Buffer | undefined;
    try {
      bytes = await readFile(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (bytes !== undefined) {
      // FATAL UTF-8 — never `readFile(path, "utf8")`. Node's default decoder SUBSTITUTES U+FFFD for
      // invalid bytes, so a corrupted file arrives as a changed-but-parseable document: a single raw
      // 0xff inside the epoch string loads cleanly with `epoch` silently rewritten. For a file whose
      // whole posture is that every unreadable state fails loud, "quietly altered and accepted" is
      // the one outcome it must not produce — the identity bytes recovery depends on would be the
      // decoder's invention. `JsonlFileSource` in this same package decodes fatally for exactly
      // this class, and this is the same rule.
      try {
        raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new WalCorruptError(path, "the file is valid UTF-8", "invalid UTF-8 bytes; refusing rather than substituting U+FFFD");
      }
    }

    if (raw === undefined) {
      if (opts.subjectMayExist)
        throw new WalCorruptError(path, "WAL exists when the subject may", "no WAL file, but this thread may already have published");
      return new EventWal(path, EventWal.virgin(opts.space, opts.threadId, opts.principal));
    }

    // A ZERO-BYTE file is its own case, and the trap this design is shaped to fall into: it reads
    // as "no content, therefore fresh thread, therefore E := 0" — the exact guess the missing-WAL
    // rule already forbids by another route. An atomic temp+rename never produces one; a filesystem
    // that lost the tail does. It is NEVER virgin.
    if (raw.length === 0)
      throw new WalCorruptError(path, "WAL is non-empty", "the file is zero bytes — distinct from missing and never treated as a virgin thread");

    return new EventWal(path, parseDoc(path, raw, opts.space, opts.threadId, opts.principal));
  }

  private static virgin(space: string, threadId: string, principal: string): WalDoc {
    return {
      v: EVENT_WAL_VERSION,
      // Nothing has been written yet, so the first durable replace stamps generation 1 and must find
      // NO FILE. A file present at generation 0 means somebody else created it while this handle
      // believed the thread was virgin, and that is refused rather than overwritten.
      gen: 0,
      space,
      epoch: randomUUID(),
      threadId,
      principal,
      frontier: { seq: 0, lastSubjectSeq: 0, sourceCursor: undefined },
      pending: null,
      // KNOWN empty, not unknown: a virgin thread has published nothing, so "nothing is open" is an
      // observation this writer can actually make.
      brackets: { run: undefined, text: [], reasoning: [], tools: [] },
    };
  }

  /**
   * Bind the PRINCIPAL-scoped subject frontier this thread publishes onto.
   *
   * **THE TIP IS NOT THIS THREAD'S TO REMEMBER.**
   * `frontier.lastSubjectSeq` records the last sequence THIS thread was assigned, which is a true
   * fact about this log and not the subject's tip. The subject is per principal, so a second
   * session of the same agent reading its own virgin log would expect an empty subject its own
   * predecessor had filled, and halt forever. Once bound, the bound record is authoritative for the
   * expectation and this document's own number is history.
   *
   * Called once, by {@link AguiEmitter.start}, which is the only thing that drives a WAL toward a
   * publish. An UNBOUND log still opens, replays and reports its own frontier, so a caller that
   * only READS one needs no record; but every step toward a publish reads the subject's tip, so
   * `expectedTip`, `beginSend`, `recordAck` and `abandon` all throw until this has been called.
   */
  async bindSubjectFrontier(frontier: SubjectFrontier): Promise<void> {
    // Binding the SAME record twice is not a change, and refusing it would only push a caller that
    // legitimately pre-seeds a log and then starts an emitter over it into holding two handles on
    // one file, which is the state the generation guard exists to refuse. A DIFFERENT record is
    // still refused: that is a caller who believes two things about which subject this log
    // publishes to, and one of them is wrong.
    if (this.subject === frontier) return;
    if (this.subject) throw new Error(`event WAL ${this.path}: a DIFFERENT subject frontier is already bound`);
    this.subject = frontier;
    // NO SEEDING HERE. The upgrade case is a NEW thread whose own log is virgin while the sequence
    // sits in a PREVIOUS thread's log, so seeding from `this` document recovers nothing in exactly
    // the case that matters. That recovery belongs to whoever can see every thread log of the
    // principal, which is the record's own `open`.
  }

  /**
   * The sequence a publish must expect, which is the SUBJECT's tip and not this thread's.
   *
   * **UNBOUND IT THROWS**, and it never falls back to this document's own last ack: that number is
   * per session, while the subject is per principal. No shipped path reaches the unbound case,
   * because {@link AguiEmitter.start} is the only route from a log to a publish and it binds before
   * the emitter exists, and the throw makes that a guard rather than an assumption recorded in
   * prose. A caller that drives a log toward a publish without a frontier fails here rather than
   * republishing an expectation that was never the subject's.
   */
  get expectedTip(): number {
    if (!this.subject)
      throw new Error(
        `event WAL ${this.path}: no subject frontier is bound, so there is no expectation to publish. ` +
          `The subject is shared by every thread of this principal, so this document's own last ack is ` +
          `not it; bind the principal's record with bindSubjectFrontier first.`,
      );
    return this.subject.tip;
  }

  /** Transition 1 — record the frame, with `id` and `E` frozen, BEFORE any publish. */
  async beginSend(frame: {
    payloadCalls?: Record<string, boolean>;
    runCalls?: string[];
    payload?: WalPayload;
    id: string;
    E: number;
    seq: number;
    sourceCursor: string;
    body: Part[];
    /** The bracket machine AFTER this frame's events — frozen with the frame, promoted on fold. */
    brackets: BracketState;
  }): Promise<void> {
    return this.serialize(async () => {
    if (this.doc.pending) throw new Error(`event WAL ${this.path}: a frame is already pending; one emit unit is one pending frame`);
    // THE SAME GRAMMAR THE WIRE USES, not a restatement of it. An id that `multicastExpecting`'s
    // `assertIdToken` rejects (" ", a newline, 65 chars, dots) would let T1 freeze an id on disk
    // that can NEVER publish, wedging the emitter until an abandon. The id is one token on the wire
    // and in the WAL; importing the check is what makes that true rather than asserted.
    assertIdToken(frame.id, "event WAL pending id");
    if (frame.E !== this.expectedTip)
      throw new Error(`event WAL ${this.path}: E=${frame.E} is not the subject's tip ${this.expectedTip}`);
    if (frame.E < this.doc.frontier.lastSubjectSeq)
      throw new Error(`event WAL ${this.path}: E=${frame.E} is behind this thread's last acknowledgement`);
    if (frame.seq !== this.doc.frontier.seq + 1)
      throw new Error(`event WAL ${this.path}: seq=${frame.seq} is not the frontier's successor ${this.doc.frontier.seq + 1}`);
    // Refuse an unpublishable body HERE rather than freezing it and discovering it on the retry
    // after a crash — the same reason the id is validated on the way in. Same bar as the load
    // guard and as `multicastExpecting`: non-empty array.
    if (!Array.isArray(frame.body) || frame.body.length === 0)
      throw new Error(`event WAL ${this.path}: a frame body must be a non-empty array of parts`);
    parsePayloadCalls(this.path, frame.payloadCalls);
    parseRunCalls(this.path, frame.runCalls);
    if (frame.payload) {
      assertIdToken(frame.payload.id, "event WAL payload id");
      if (!isSafeNonNegInt(frame.payload.E) || !Array.isArray(frame.payload.body) || frame.payload.body.length === 0 || frame.payload.ackSeq !== undefined)
        throw new Error("event WAL payload must be an unacknowledged frozen publication");
    }
    await this.write({ ...this.doc, pending: { state: "sent_unacked", ...frame } });
    });
  }

  /** Persist a sibling ack before the public frame can consume the source position. */
  async recordPayloadAck(ackSeq: number): Promise<void> {
    return this.serialize(async () => {
      const p = this.doc.pending;
      if (!p?.payload || p.state !== "sent_unacked" || p.payload.ackSeq !== undefined)
        throw new Error("event WAL has no unacknowledged sibling payload");
      if (!isSafeNonNegInt(ackSeq) || ackSeq <= p.payload.E) throw new Error("payload ack must advance its frozen expectation");
      await this.write({ ...this.doc, pending: { ...p, payload: { ...p.payload, ackSeq } } });
    });
  }

  /** Transition 2 — a NON-duplicate ack becomes durable before the frontier moves.
   * A duplicate ack must never reach here; the caller fails loud on one.
   */
  async recordAck(ackSeq: number): Promise<void> {
    return this.serialize(async () => {
    const p = this.doc.pending;
    if (!p || p.state !== "sent_unacked") throw new Error(`event WAL ${this.path}: no sent_unacked frame to ack`);
    if (p.payload && p.payload.ackSeq === undefined) throw new Error("event WAL cannot acknowledge public frame before sibling payload");
    // VALIDATE BEFORE THE DURABLE WRITE. An accepted `recordAck(-1)` would let `fold()` persist
    // `frontier.lastSubjectSeq = -1`, and the NEXT open would refuse the file — a single bad ack
    // durably bricking the WAL while every call reported success. Fail-closed has to happen before
    // the write, not on the boot after it.
    if (!isSafeNonNegInt(ackSeq))
      throw new Error(`event WAL ${this.path}: ackSeq must be a safe non-negative integer, got ${String(ackSeq)}`);
    const tip = Math.max(this.expectedTip, p.E);
    if (ackSeq <= tip)
      throw new Error(`event WAL ${this.path}: ackSeq=${ackSeq} is not ahead of the subject tip ${tip}`);
    // TWO RULES ABOUT THE NEXT TWO LINES, AND THEY ARE KEPT TOGETHER SO NO PROSE SITS BETWEEN THEM.
    //
    // A STALE WRITER MAY NOT TOUCH THE SHARED RECORD AT ALL, so the refusal runs here and not only
    // inside `write`, which is AFTER the record moves: there, a handle whose file had been rewritten
    // underneath it would advance the principal's tip and only then learn it was not allowed to
    // write. The record is shared by every thread of the principal; a refusal that arrives after
    // the mutation refuses the wrong thing.
    //
    // THEN THE SHARED RECORD ADVANCES FIRST. What a crash between these two lines leaves is the
    // record AHEAD of this log: the frame landed, the record took the sequence the broker
    // assigned it, and the log still holds that frame as `sent_unacked` with its `E` frozen at the
    // tip BEFORE it. The next start republishes the frozen expectation, the subject has already
    // passed it, and a single-replica stream evaluates the expectation BEFORE the dedup cache, so
    // the retry cannot come back as the duplicate it really is. It comes back as a lost CAS.
    //
    // Loud, then, but not attributable on its own: it is the same halt a foreign writer produces.
    // That is why the halt message names this cause and the shape it leaves on disk, instead of
    // sending an operator to look for a second writer that was never there.
    //
    // THE ORDER IS STILL THIS ONE, and the failure mode above does not change the argument. The
    // record is shared by every thread of this principal and the log is not. Advancing the record
    // first leaves the record TRUE about the stream and one thread's log behind it. Writing the log
    // first would leave the record BEHIND the stream, and the record is where every sibling thread
    // of this principal reads its expectation from. Both orders fail closed. Only one of them fails
    // closed on a value the whole principal reads.
    //
    // A LOCAL, NOT `this.subject?.advance(ackSeq)`. `expectedTip` above throws when nothing is
    // bound, so an unbound log never reaches this statement, but an optional call would be the
    // wrong SHAPE all the same: it leans on that line staying above this one, and a comment
    // claiming the line above throws cannot survive that line being moved or deleted; a local the
    // compiler checks can. The refusal below is therefore unreachable by construction and NO CELL
    // GRADES IT, which is said here rather than registered as a mutant that could only ever
    // survive.
    const subject = this.subject;
    if (!subject) throw new Error(`event WAL ${this.path}: no subject frontier is bound, so this ack has no shared record to advance`);
    await this.assertNotClobbering();
    await subject.advance(ackSeq);
    await this.write({ ...this.doc, pending: { ...p, state: "acked", ackSeq } });
    });
  }

  /** Transition 3 — fold the acked frame into the frontier and clear pending. */
  async fold(): Promise<void> {
    return this.serialize(async () => {
    const p = this.doc.pending;
    if (!p || p.state !== "acked" || p.ackSeq === undefined) throw new Error(`event WAL ${this.path}: no acked frame to fold`);
    await this.write({
      ...this.doc,
      frontier: { seq: p.seq, lastSubjectSeq: p.ackSeq, sourceCursor: p.sourceCursor },
      pending: null,
      // The frame's frozen state becomes the document's, so `brackets` always describes exactly the
      // events that are PUBLISHED AND FOLDED — never a batch that was validated and not yet sent.
      brackets: p.brackets,
      payloadCalls: p.payloadCalls ?? this.doc.payloadCalls,
      runCalls: p.runCalls ?? this.doc.runCalls,
    });
    });
  }

  /**
   * Transition 4 — a bounded source range that mapped to NOTHING.
   *
   * A mapper SUCCESS returning zero events advances the cursor atomically and alone: no
   * `seq` consumed, no pending written, no publish. A mapper ERROR never advances it. Empty and
   * failed must not share a path: conflating them turns a parser bug into silently skipped history.
   */
  async advanceCursorOnly(rangeEnd: string): Promise<void> {
    return this.serialize(async () => {
    if (this.doc.pending) throw new Error(`event WAL ${this.path}: cannot advance the cursor while a frame is pending`);
    await this.write({ ...this.doc, frontier: { ...this.doc.frontier, sourceCursor: rangeEnd } });
    });
  }

  /**
   * Abandonment — explicit, destructive and TOTAL. Mints a new epoch AND resets `seq`,
   * `lastSubjectSeq` and `sourceCursor` together, reusing the same subject; the new epoch is what
   * tells a consumer the chain broke. Partial abandonment is not a state: either all four move or
   * the emitter stays halted. Required after a filtered channel purge, which returns the subject
   * tip to 0 while the WAL still holds a non-zero `E`, permanently CAS-failing every later publish.
   */
  async abandon(): Promise<void> {
    return this.serialize(async () => {
    // ALL OF THE PROSE FOR THIS BLOCK SITS ABOVE IT, so the statements below stay adjacent.
    //
    // Stale-writer check first, for the same reason as in `recordAck`: an abandonment resets the
    // record for EVERY thread of the principal, so a handle that is no longer entitled to write its
    // own log is the last one that should be clearing theirs.
    //
    // A purge returns the subject tip to 0 for EVERY thread on the channel, so the shared record
    // goes with it. Leaving it standing would make the next thread expect a tip the subject no
    // longer has, which is this defect's mirror image: the same permanent halt from the other side.
    //
    // REQUIRED, NEVER `this.subject?.reset()`. With no record bound, an optional call would clear
    // the log's half and report a completed abandonment, leaving the shared half standing. This
    // method's own contract above is that partial abandonment is not a state, and an optional call
    // is how a partial one gets reported as whole.
    await this.assertNotClobbering();
    if (!this.subject)
      throw new Error(
        `event WAL ${this.path}: no subject frontier is bound, so an abandonment here would clear ` +
          `this log and leave the principal's shared tip standing, which is the partial abandonment ` +
          `this method refuses to produce; bind the principal's record with bindSubjectFrontier first.`,
      );
    await this.subject.reset();
    await this.write({
      ...this.doc,
      epoch: randomUUID(),
      frontier: { seq: 0, lastSubjectSeq: 0, sourceCursor: undefined },
      pending: null,
      // Abandonment is TOTAL, and the bracket machine is part of the total. A new epoch tells a
      // consumer the chain broke, so carrying the old chain's open runs into it would be a partial
      // abandonment — and partial abandonment is not a state.
      brackets: { run: undefined, text: [], reasoning: [], tools: [] },
    });
    });
  }

  /**
   * Durable replace: write a sibling temp file, fsync it, then rename over the target. The rename
   * is what makes a reader see either the whole old document or the whole new one and never a torn
   * prefix — which is precisely why a zero-byte WAL is treated as corruption rather than as virgin.
   *
   * **MODE 0600, AND THE REASON IS NOT TIDINESS: `pending.id` IS A PRE-PUBLICATION SECRET.**
   * The dedup cache the frozen id is checked against is STREAM-WIDE, so anyone who learns an id
   * BEFORE its frame is published can pre-seed it and make the real publish come back
   * `duplicate: true`. The design attributes the safety of that entirely to `randomUUID()` entropy —
   * which holds only while the id is unguessable AND unread. An id already on the wire is harmless
   * (that message has landed); the only window where it is dangerous is exactly the window this
   * file holds it in, between transition 1 and the ack.
   *
   * So the exposure is gated on a local read OF THIS FILE rather than on mesh access. A
   * world-readable WAL would convert a property the design credits to entropy into one credited to
   * filesystem luck. Under our own rules the attack yields a LOUD halt rather than silent loss — a
   * duplicate ack on a retry fails loud with the frontier and cursor unmoved — so this is denial of
   * service, not corruption. Closing it by construction is cheap enough that naming it as an
   * accepted residual would be the worse trade.
   */
  private async write(next: WalDoc): Promise<void> {
    // NOBODY ELSE HAS WRITTEN THIS FILE SINCE THIS HANDLE READ IT. Checked FIRST, because every
    // line below replaces the document wholesale.
    await this.assertNotClobbering();
    const stamped: WalDoc = { ...next, gen: this.doc.gen + 1 };

    // The temp name is RANDOM per write, and the open is EXCLUSIVE and NON-FOLLOWING, because a
    // predictable name (`path` + `pid`) opened with `open(tmp, "w", 0o600)` is exploitable twice:
    //   - `open(…, "w")` does not re-chmod an EXISTING inode; the mode argument applies only on
    //     create. A planted 0644 temp would survive as the WAL's mode, and the file holding
    //     `pending.id` — a pre-publication secret by this class's own argument — would end up
    //     world-readable.
    //   - `"w"` follows symlinks. A symlink planted at the predicted name would make the next
    //     transition truncate and overwrite an arbitrary file the process could open. One plant,
    //     one write.
    //
    // O_EXCL makes a pre-existing temp a hard failure rather than something to adopt; O_NOFOLLOW
    // refuses a symlink outright; the random suffix removes the predictability that planting
    // relies on; and 0600 comes from the CREATE flags, which is the only place it can come from —
    // `rename` preserves the inode's mode, so there is no post-rename chmod here and this comment
    // does not claim one. The suite asserts the mode on the surviving file, which is where the
    // guarantee has to hold; the code's part is refusing to adopt an existing inode at all.
    const tmp = join(
      dirname(this.path),
      `.${createHash("sha256").update(this.path).digest("hex").slice(0, 12)}.${process.pid}.${randomUUID().slice(0, 8)}.wal.tmp`,
    );
    const body = JSON.stringify(stamped);
    const fh = await openExclusiveNoFollow(tmp);
    try {
      await fh.writeFile(body, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tmp, this.path);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
    this.doc = stamped;
  }

  /**
   * Refuse to replace a document this handle did not read.
   *
   * **THE FAILURE THIS EXISTS FOR.** Two `EventWal` objects are open on one file. A runs the full
   * cycle and folds a frontier of `{seq:1, lastSubjectSeq:5}`. B, whose in-memory document is
   * frozen back at the pending write, then calls `recordAck(99)` and `fold()` — without this check
   * both SUCCEED, each replacing the whole file, and the WAL comes back up claiming a durable tip
   * of 99: a subject sequence the broker never assigned. The next publish freezes `E := 99`
   * against a stream whose real tip is 5, so the emitter either CAS-halts forever or recovers a
   * frontier that never existed. Nothing about that is loud; it reads as a healthy WAL.
   *
   * The per-instance `serialize` chain cannot see it (two instances, two chains) and neither can the
   * principal lock (B's handle predates any lock B would take, and a lock is not held against a
   * process's own second object). The guard has to be HERE, on the write, where the two views
   * finally meet.
   *
   * **This is a check, not a transaction, and the difference is stated rather than glossed.** The
   * read and the `rename` are separate syscalls, so a writer that lands in between is not caught by
   * this; what is caught is every stale handle — the case that actually occurs, because a stale
   * handle stays stale for as long as it exists rather than for a syscall's width. The lock is what
   * keeps a second live writer from starting; this is what keeps one that already exists from
   * winning.
   */
  private async assertNotClobbering(): Promise<void> {
    let bytes: Buffer | undefined;
    try {
      bytes = await readFile(this.path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }

    if (bytes === undefined) {
      // Only a handle that has never written may create the file. A handle whose own document is on
      // disk and now finds nothing has had it removed underneath it, and re-creating it would resume
      // a thread from a state somebody deliberately took away.
      if (this.doc.gen !== 0) throw new WalStaleWriterError(this.path, this.doc.gen, undefined);
      return;
    }

    // Same fatal decode as `open`: a document that is not valid UTF-8 is not one this writer wrote,
    // and the substituting decoder would turn it into one that merely looks like it.
    let raw: string;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new WalCorruptError(this.path, "the file is valid UTF-8", "invalid UTF-8 bytes on the file about to be replaced; refusing rather than substituting U+FFFD");
    }
    let d: unknown;
    try {
      d = JSON.parse(raw);
    } catch (e) {
      throw new WalCorruptError(this.path, "parseable JSON", (e as Error).message);
    }
    if (typeof d !== "object" || d === null) throw new WalCorruptError(this.path, "document is an object", typeof d);

    // ONLY the generation is read here. Re-running the load guards would refuse this write for
    // properties of a document that is on its way out, and would answer a question this function is
    // not asking.
    const onDisk = docGeneration(this.path, d as { v?: unknown; gen?: unknown });
    if (onDisk !== this.doc.gen) throw new WalStaleWriterError(this.path, this.doc.gen, onDisk);
  }
}
