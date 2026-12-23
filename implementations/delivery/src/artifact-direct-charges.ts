/**
 * The direct path's staging charge. One ledger per endpoint, shared by
 * every serving generation's handlers, so generations that overlap while one retires see one map.
 *
 * A begin is charged synchronously with its bound check, before its first await. The charge is
 * `pending` until the begin's row create settles, then `live`. Reconciliation never releases a young
 * pending charge, and releases a live one only when its row is terminal or gone. Deadlines alone
 * release nothing: a `publishing` row stays charged until the commit or the reconciler settles it.
 * An upload that ended is `ended` until what it left in the store is gone, so the store never holds the
 * bytes of more uploads of one lifecycle than the bound, beside the files it keeps.
 *
 * The bound is on the number of uploads. Their bytes are the store's, and until they end they count for the
 * space's storage limits (`artifact-usage.ts`).
 */
import { ARTIFACT_MAX_STAGED_UPLOADS } from "@cotal-ai/core";
import type { Caller } from "./artifact-index.js";

interface Charge { caller: Caller; size: number; state: "pending" | "live" | "ended"; since: number }

const same = (a: Caller, b: Caller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;

export class DirectCharges {
  private readonly charges = new Map<string, Charge>();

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

  /** The upload ended. It is charged until {@link release}. */
  end(uploadId: string): void {
    const c = this.charges.get(uploadId);
    if (c !== undefined) c.state = "ended";
  }

  release(uploadId: string): void { this.charges.delete(uploadId); }

  /** Add the declared bytes of the uploads that have begun and not ended to `sums`, by owner. */
  addTo(sums: Map<string, number>): void {
    for (const c of this.charges.values()) if (c.state !== "ended") sums.set(c.caller.owner, (sums.get(c.caller.owner) ?? 0) + c.size);
  }

  /** Charge uploads this process did not admit: the live rows at its start (`stage()` before the first bind), and an
   *  ended one that a sweep could not clear. */
  restore(rows: Iterable<{ uploadId: string; caller: Caller; size: number }>, now: number): void {
    for (const r of rows) if (!this.charges.has(r.uploadId)) this.charges.set(r.uploadId, { caller: r.caller, size: r.size, state: "live", since: now });
  }

  /** Each sweep: `rowState` answers from the row by exact key (undefined when it is gone). `left` names the
   *  uploads whose bytes may still be in the store. */
  async reconcile(rowState: (uploadId: string) => Promise<string | undefined>, now: number, pendingGraceMs: number, left: ReadonlySet<string> = new Set()): Promise<number> {
    let released = 0;
    for (const [id, c] of [...this.charges]) {
      if (c.state === "pending" && now - c.since < pendingGraceMs) continue;
      const state = await rowState(id);
      const ended = state === undefined || state === "committed" || state === "failed";
      if (!ended || left.has(id)) c.state = ended ? "ended" : "live";
      else if (this.charges.get(id) === c) { this.charges.delete(id); released++; }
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
