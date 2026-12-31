import { afterRecallMark, MAX_AHEAD, type RecallMark } from "./agent-inbox-model.js";
import type { AgentInboxHandoffState } from "./agent-handoff.js";

/** How far one session has read the focus-mode channel recall that {@link AgentInbox} hands over. */
export class RecallWalk {
  private _cursor: RecallMark = { ts: 0, id: "" };
  /** Recall items stamped ahead of this session's clock that it has already handed over. They are
   *  tracked by id rather than by {@link cursor}, because a sender's clock must not be able to
   *  move this session's mark. Bounded by {@link MAX_AHEAD}. */
  private aheadDelivered = new Set<string>();

  /**
   * How far this session has read the focus-mode channel recall.
   *
   * {@link AgentInbox.recallAmbient} re-derives the same items from an unchanged frontier on every call, so a
   * reader that shows only what fits in one response would show the same prefix forever. This mark
   * moves when a response actually delivered recall items, and it belongs to ONE walk over ONE
   * frontier: it says how far this focus episode has read, not what the stream still holds, and
   * {@link AgentInbox.setAttention} forgets it whenever the frontier under it changes.
   *
   * WHAT THIS MARK DOES NOT OWN, said here so nothing above it claims otherwise. It orders what
   * {@link AgentInbox.recallAmbient} hands over; it does not decide what becomes recallable. A message that only
   * becomes readable after this mark has passed its timestamp, through late persistence, is below the
   * watermark and will not be walked to. That is governed by the frontier `recallAmbient` derives from
   * (the chat frontier and the focus watermark), not here, and it is the same for any
   * timestamp-ordered reader of that stream.
   *
   * What the mark DOES own is where it can be moved to, and only this session's own traffic may move
   * it: an item stamped ahead of the local clock is walked by {@link isAhead}, not by this mark,
   * so no sender can push it past the messages it has not read yet.
   */
  get cursor(): RecallMark {
    return this._cursor;
  }

  /**
   * Record the last recall item actually handed to the caller.
   *
   * The mark is a PAIR, not a timestamp, because two recall items can share a millisecond: a
   * timestamp alone either filters the twin out for good, if it advances past both, or re-serves the
   * one already delivered, if it stops below them. Ordering by `(ts, id)` gives every item a place of
   * its own, so the next call resumes strictly after the last one delivered.
   */
  noteRecalled(mark: RecallMark): void {
    if (afterRecallMark(mark, this._cursor)) this._cursor = mark;
  }

  /**
   * Does this recall item claim a time this session has not reached?
   *
   * `ts` is stamped by the SENDING endpoint, so it is neither trustworthy nor bounded, and a mark
   * that walks it is a mark a peer can move. One message stamped far ahead otherwise parks
   * {@link cursor} in the future: every ordinary message after it sorts below the mark, is
   * filtered out of recall for the rest of the session, and the reply says there is no chatter. That
   * is one peer suppressing OTHER peers' recall, which makes it a security property and not only a
   * clock one, and the defence has to hold when the field is chosen rather than merely wrong.
   *
   * So the walk splits. An item at or behind this session's clock is ordered by its timestamp and
   * moves the mark. An item ahead of it is not ordered at all and NEVER moves the mark: it is handed
   * over once and remembered by id ({@link noteAhead}), so it neither leads the walk nor
   * comes back on the next call.
   *
   * THE LANES SWAP MEMBERSHIP, and the record is what keeps them honest with each other. An item
   * stamped just ahead of the clock crosses into the ordered lane the moment the clock passes it,
   * arriving above a mark that never moved for it, so the reader has to consult
   * {@link aheadSeen} there too or hand it over a second time. That crossing is the one part of
   * this mechanism that cannot be staged by choosing timestamps, so its cell waits for real time
   * rather than reasoning about it.
   */
  isAhead(item: { ts: number }): boolean {
    return item.ts > Date.now();
  }

  /** Has this future-stamped recall item already been handed over in this session? */
  aheadSeen(id: string): boolean {
    return this.aheadDelivered.has(id);
  }

  /**
   * How many more future-stamped recall items this session will take responsibility for.
   *
   * Exactness costs memory, and that memory is what a flood of forged stamps would grow, so it is
   * bounded. A caller must not hand over what it cannot record, or it will hand it over again on
   * every call forever; past this bound it has to say so instead. Note where the cost lands: an item
   * at or behind the clock never enters this set, so a peer that spends the whole bound spends it on
   * ITS OWN messages and cannot use it to silence anyone else's.
   */
  aheadRoom(): number {
    return MAX_AHEAD - this.aheadDelivered.size;
  }

  /** Record that a future-stamped recall item was actually handed to the caller. */
  noteAhead(id: string): void {
    if (this.aheadDelivered.size < MAX_AHEAD) this.aheadDelivered.add(id);
  }

  /**
   * Forget how far a recall walk had read, because the thing it was walking is gone.
   *
   * The mark is session-local, which is a longer life than it can honestly carry: it describes a
   * position in ONE walk over ONE frontier, and {@link AgentInbox.setAttention} both drops the frontier on the
   * way out of focus and captures a new one on the way in. Measured before this reset, a mark left
   * over from an earlier focus episode filtered a new episode's messages out of recall whenever they
   * were stamped behind it, which a lagging or a chosen clock produces. The focus watermark was
   * already cleared here; the mark that walks it was not.
   */
  reset(): void {
    this._cursor = { ts: 0, id: "" };
    this.aheadDelivered.clear();
  }

  exportState(): Pick<AgentInboxHandoffState, "recallCursor" | "aheadDelivered"> {
    return { recallCursor: { ...this._cursor }, aheadDelivered: [...this.aheadDelivered] };
  }

  importState(state: Pick<AgentInboxHandoffState, "recallCursor" | "aheadDelivered">): void {
    this._cursor = { ...state.recallCursor };
    this.aheadDelivered = new Set(state.aheadDelivered);
  }
}
