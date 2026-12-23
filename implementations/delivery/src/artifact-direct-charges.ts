/**
 * The direct path's staging charge. One ledger per endpoint, shared by
 * every serving generation's handlers, so generations that overlap while one retires see one map.
 *
 * A begin is charged synchronously with its bound check, before its first await. The charge is
 * `pending` until the begin's row create settles, then `live`. Reconciliation never releases a young
 * pending charge, and releases a live one only when its row is terminal or gone. Deadlines alone
 * release nothing: a `publishing` row stays charged until the commit or the reconciler settles it.
 * An upload that ended is `ended` for as long as its row says that bytes of it may be left, so the store holds
 * the bytes of at most this many uploads of one lifecycle, beside the files it keeps.
 *
 * The bound is on the number of uploads. Their bytes are the store's, and until they end they count for the
 * space's storage limits (`artifact-usage.ts`).
 */
import { ARTIFACT_MAX_STAGED_UPLOADS } from "@cotal-ai/core";
import type { Caller } from "./artifact-index.js";

interface Charge { caller: Caller; size: number; state: "pending" | "live" | "ended"; since: number }

/** What an upload's row says of it: `open` until it ends, `left` while bytes of it may be left after that, and
 *  `unknown` when the row cannot be trusted. */
export type UploadStanding = "open" | "left" | "unknown";

const same = (a: Caller, b: Caller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;

export class DirectCharges {
  private readonly charges = new Map<string, Charge>();
  /** The removals that the store last left unanswered, the latest one last. The sweep takes them last. */
  readonly unanswered = new Set<string>();

  /** Why `caller` may not begin one more upload, or undefined after charging it to `uploadId`. */
  charge(uploadId: string, caller: Caller, size: number, now: number): string | undefined {
    const uploads = this.countOf(caller), ended = this.countOf(caller, "ended");
    if (uploads + 1 > ARTIFACT_MAX_STAGED_UPLOADS)
      return `you already have ${uploads} uploads staged${ended > 0 ? `, ${ended} of them ended ones that the store has yet to clear` : ""}; commit or let one lapse first`;
    this.charges.set(uploadId, { caller, size, state: "pending", since: now });
    return undefined;
  }

  /** The begin's row create landed. */
  settle(uploadId: string): void {
    const c = this.charges.get(uploadId);
    if (c !== undefined) c.state = "live";
  }

  /** The upload ended and may have left bytes. It is charged until {@link release}, also when this process did not
   *  admit it. */
  end(uploadId: string, caller: Caller, size: number, now: number): void {
    this.charges.set(uploadId, { caller, size, state: "ended", since: this.charges.get(uploadId)?.since ?? now });
  }

  release(uploadId: string): void { this.charges.delete(uploadId); }

  /** Add the declared bytes of the uploads that have begun and not ended to `sums`, by owner. */
  addTo(sums: Map<string, number>): void {
    for (const c of this.charges.values()) if (c.state !== "ended") sums.set(c.caller.owner, (sums.get(c.caller.owner) ?? 0) + c.size);
  }

  /** Rebuild from the live rows at process start (`stage()` before the first bind). */
  restore(rows: Iterable<{ uploadId: string; caller: Caller; size: number }>, now: number): void {
    for (const r of rows) if (!this.charges.has(r.uploadId)) this.charges.set(r.uploadId, { caller: r.caller, size: r.size, state: "live", since: now });
  }

  /** Each sweep: `standing` answers from the row by exact key (undefined when nothing is left of the upload). */
  async reconcile(standing: (uploadId: string) => Promise<UploadStanding | undefined>, now: number, pendingGraceMs: number): Promise<number> {
    let released = 0;
    for (const [id, c] of [...this.charges]) {
      if (c.state === "pending" && now - c.since < pendingGraceMs) continue;
      const state = await standing(id);
      if (this.charges.get(id) !== c) continue;
      if (state === undefined) { this.charges.delete(id); released++; }
      else if (state !== "unknown") c.state = state === "left" ? "ended" : "live";
    }
    return released;
  }

  /** How many charges this caller holds, or how many in `state`. */
  countOf(caller: Caller, state?: Charge["state"]): number {
    let n = 0;
    for (const c of this.charges.values()) if (same(c.caller, caller) && (state === undefined || c.state === state)) n++;
    return n;
  }
}
