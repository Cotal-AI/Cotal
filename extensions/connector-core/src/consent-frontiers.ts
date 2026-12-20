/**
 * The §13.19.2 capture frontiers an emitter holds, and which records each consent may see.
 *
 * A frontier is a durable position `P`, and a record is eligible for its consent only when the
 * record's position lies after `P`. Physical tool execution time decides nothing. This type owns the
 * BOOKKEEPING of those positions across reads; the comparison itself stays with the emitter, which
 * is the only thing that can read a position through the source, and arrives here as the `compare`
 * callback {@link ConsentFrontiers.place} is given.
 *
 * **THE CURSOR SETTLES A FRONTIER, AND THE NEXT READ STARTING DOES NOT.** Promoting a placed
 * frontier to "covers every record" as soon as another read begins is correct only when the read
 * that placed it was consumed up to `P`. A pump that throws after classification and before its
 * frames freeze leaves the cursor where it was (`packUnits` refusing an oversized unit, the bracket
 * machine refusing a batch), so the next read holds the records in FRONT of `P` again. A promotion
 * that ignores the cursor covers them, and a `cotal_invoke` whose START lies before `P` is refused
 * on the first pass and admitted on the second: a result the consent predates, released to the
 * holder. So a placed frontier waits in `#admitted` until the read that placed it is consumed, and
 * every read in between compares each record against `P` again.
 */

/**
 * A durable position waiting to be placed against a read, and what to do when it cannot be.
 *
 * Two kinds of position queue in the emitter — a reported turn terminal and a consent's §13.19.2
 * capture frontier — and they share ONE comparison, the emitter's `boundary`. The comparison is the
 * delicate part: it reads positions through the source rather than off the cursor string, and the
 * paragraph above it is the record of why. A second copy for the frontier is a second place for that
 * reasoning to drift, and the two copies would disagree exactly where it matters, so the
 * kind-specific parts are pushed out here instead: `what` names the position in a drop message, and
 * `drop` removes it from whichever queue holds it.
 */
export interface QueuedPosition {
  at: Promise<string>;
  what: string;
  drop: () => void;
}

/**
 * A consent's §13.19.2 capture frontier: the position `P` the connector sampled with the source's
 * end operation after verifying the consent, and the life generation the consent held then.
 *
 * `generation` is re-read, not captured: §13.19.2 requires the generation be compared again after
 * every asynchronous step, and placement is asynchronous. A revoke or replacement advances it, and
 * an in-flight activation for a superseded generation must commit nothing — so it is asked for at
 * the moment of commit rather than trusted as the number it was handed when the consent arrived.
 */
export interface ConsentFrontier {
  consentId: string;
  at: Promise<string>;
  generation: () => number;
}

/** How a read answers a position: how many of its records lie before it, or `undefined` when the
 *  position is past the read. The emitter's `boundary`, bound to one read. */
type Compare = (position: QueuedPosition) => Promise<number | undefined>;

interface Admitted {
  frontier: ConsentFrontier;
  generation: number;
  /** The read that placed this frontier was consumed, so the next read may stop comparing. */
  consumed: boolean;
}

export class ConsentFrontiers {
  /** Frontiers no read has placed yet. An unresolved frontier grants NO eligibility (§13.19.2). */
  #queued: { frontier: ConsentFrontier; generation: number }[] = [];
  /** Frontiers a read has placed, until the committed cursor passes `P`. */
  #admitted: Admitted[] = [];
  /** Consents whose frontier a CONSUMED read placed: every record from this read on is after `P`. */
  readonly #settled = new Set<string>();
  /** Consents placed against the CURRENT read, at the index from which its records are after `P`. */
  readonly #placing = new Map<string, number>();

  /** Queue a frontier for the records that lie after it. It grants nothing until a read places it. */
  queue(frontier: ConsentFrontier): void {
    // A position that could not be read is reported by the pump that meets it, not as an unhandled
    // rejection before any pump has.
    frontier.at.catch(() => undefined);
    this.#queued.push({ frontier, generation: frontier.generation() });
  }

  /** How many frontiers no pump has placed yet. One that is still waiting grants no eligibility. */
  get waiting(): number {
    return this.#queued.length;
  }

  /**
   * Settle what a consumed read placed, admit what this read has reached, and place every admitted
   * frontier against this read.
   *
   * Admission is the §13.19.2 commit, so the life generation is re-read there and a superseded one
   * commits nothing at all: not a narrowed frontier, not a frontier starting here. The consent is
   * simply gone.
   */
  async place(compare: Compare): Promise<void> {
    for (const entry of this.#admitted) if (entry.consumed) this.#settled.add(entry.frontier.consentId);
    this.#admitted = this.#admitted.filter((entry) => !entry.consumed);
    this.#placing.clear();
    for (const entry of [...this.#queued]) {
      const before = await compare(this.#position(entry));
      // Past this read: the frontier stays queued, and grants nothing in the meantime.
      if (before === undefined) continue;
      this.#queued = this.#queued.filter((f) => f !== entry);
      if (entry.frontier.generation() !== entry.generation) continue;
      this.#admitted.push({ frontier: entry.frontier, generation: entry.generation, consumed: false });
      this.#placing.set(entry.frontier.consentId, before);
    }
    for (const entry of [...this.#admitted]) {
      if (this.#placing.has(entry.frontier.consentId)) continue;
      const before = await compare(this.#position(entry));
      if (before === undefined) continue;
      this.#placing.set(entry.frontier.consentId, before);
    }
  }

  /**
   * The read was consumed to its end, so the cursor is now past every frontier this read placed.
   *
   * Only a consent this read placed is marked: one placed past the read's end has the committed
   * cursor still in front of it. The promotion to settled waits for the next `place`, so
   * {@link eligibleAt} keeps answering this read's indexes after the pump returns.
   */
  consumed(): void {
    for (const entry of this.#admitted) if (this.#placing.has(entry.frontier.consentId)) entry.consumed = true;
  }

  /**
   * The consents a record at index `i` of the current read is eligible for (§13.19.2/.3).
   *
   * Either the frontier was placed by a read the cursor has since passed, or it was placed against
   * this one at a boundary this record is at or past. The answer is a fresh array so a caller cannot
   * widen this state by holding onto it — an audience that grows is the §13.19.3 leak.
   */
  eligibleAt(i: number): string[] {
    const out = [...this.#settled];
    for (const [consentId, before] of this.#placing) if (i >= before) out.push(consentId);
    return out;
  }

  /** Forget a consent entirely (§13.19.3). A placement left behind would re-admit it at the next
   *  START, which is the audience growing back after a revoke. */
  revoke(consentId: string): void {
    this.#queued = this.#queued.filter((f) => f.frontier.consentId !== consentId);
    this.#admitted = this.#admitted.filter((f) => f.frontier.consentId !== consentId);
    this.#settled.delete(consentId);
    this.#placing.delete(consentId);
  }

  #position(entry: { frontier: ConsentFrontier }): QueuedPosition {
    return {
      at: entry.frontier.at,
      what: `the capture frontier for consent ${entry.frontier.consentId}`,
      drop: () => {
        this.#queued = this.#queued.filter((f) => f !== entry);
        this.#admitted = this.#admitted.filter((f) => f !== entry);
      },
    };
  }
}
