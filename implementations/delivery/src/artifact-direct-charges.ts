/**
 * The direct path's uploads in flight. One ledger per endpoint, shared by every serving generation's
 * handlers, so generations that overlap while one retires see one map. A direct store stages nothing in
 * the daemon's memory, so the ledger bounds how many uploads a lifecycle holds, never their bytes
 * (SPEC 13.23.5 **Limits that remain**).
 *
 * A begin is charged synchronously with its bound check, before its first await. The charge is
 * `pending` until the begin's row create settles, then `live`. Reconciliation never releases a young
 * pending charge, and releases a live one only when its row is terminal or gone. Deadlines alone
 * release nothing: a `publishing` row stays charged until the commit or the reconciler settles it.
 */
import { ARTIFACT_MAX_STAGED_UPLOADS } from "@cotal-ai/core";
import type { Caller } from "./artifact-index.js";

interface Charge { caller: Caller; size: number; state: "pending" | "live"; since: number }

const same = (a: Caller, b: Caller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;

export class DirectCharges {
  private readonly charges = new Map<string, Charge>();

  /** Why `caller` may not begin one more upload, or undefined after charging it to `uploadId`. `size` is
   *  recorded and bounds nothing. */
  charge(uploadId: string, caller: Caller, size: number, now: number): string | undefined {
    let uploads = 0;
    for (const c of this.charges.values()) if (same(c.caller, caller)) uploads++;
    if (uploads + 1 > ARTIFACT_MAX_STAGED_UPLOADS) return `you already have ${uploads} uploads staged; commit or let one lapse first`;
    this.charges.set(uploadId, { caller, size, state: "pending", since: now });
    return undefined;
  }

  /** The begin's row create landed. */
  settle(uploadId: string): void {
    const c = this.charges.get(uploadId);
    if (c !== undefined) c.state = "live";
  }

  release(uploadId: string): void { this.charges.delete(uploadId); }

  /** Rebuild from the live rows at process start (`stage()` before the first bind). */
  restore(rows: Iterable<{ uploadId: string; caller: Caller; size: number }>, now: number): void {
    for (const r of rows) if (!this.charges.has(r.uploadId)) this.charges.set(r.uploadId, { caller: r.caller, size: r.size, state: "live", since: now });
  }

  /** Each sweep: `rowState` answers from the row by exact key (undefined when it is gone). */
  async reconcile(rowState: (uploadId: string) => Promise<string | undefined>, now: number, pendingGraceMs: number): Promise<number> {
    let released = 0;
    for (const [id, c] of [...this.charges]) {
      if (c.state === "pending" && now - c.since < pendingGraceMs) continue;
      const state = await rowState(id);
      if (state === undefined || state === "committed" || state === "failed") {
        if (this.charges.get(id) === c) { this.charges.delete(id); released++; }
      } else if (c.state === "pending") c.state = "live";
    }
    return released;
  }

  /** For tests: how many charges this caller holds. */
  countOf(caller: Caller): number {
    let n = 0;
    for (const c of this.charges.values()) if (same(c.caller, caller)) n++;
    return n;
  }
}
