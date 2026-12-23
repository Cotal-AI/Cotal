/**
 * The daemon's side of a space changing artifact store (SPEC 13.23). It runs inside the `artifacts`
 * stage, in three parts:
 *
 *  - `restoreMarker`, before anything judges the index: an index whose rows all name one direct store, but
 *    whose generation marker is gone or was replaced by something else, gets its marker back.
 *  - `checkOwnership`, read-only, before the store's proof: an index whose owner is not the bound store
 *    and that still holds anything refuses the stage, naming what puts the binding back.
 *  - `takeOver`, only at the initial bind (no installed set) and only after the proofs passed: an index
 *    whose owner is not the bound store and that holds nothing loses the left store's rows, the marker
 *    last, so the bound store can start its own. A record written first keeps the left generation's
 *    identity, so a crash at any point is finished at the next start. Bytes are never touched.
 *
 * An index with rows of two stores is neither refused nor taken over: it is served as before. A refused
 * value (`artifact-index-rows.ts`) stands in the way of neither: it is counted in one log line and left
 * where it is.
 */
import type { SecretStore } from "@cotal-ai/core";
import { readArtifactStoreProof, readArtifactStoreResidue, readArtifactStoreRetained, writeArtifactStoreResidue, type ArtifactStoreResidueRecord } from "@cotal-ai/workspace";
import { JETSTREAM_ARTIFACT_STORE } from "./stores/jetstream-name.js";
import { countKinds, holdersOf, leftRows, lostMarker, otherGenerations, outsideScope, owns, readIndex, type ArtifactHolders, type BoundStore, type IndexSnapshot } from "./artifact-holders.js";
import { newGeneration } from "./artifact-direct.js";
import { DirectIndex } from "./artifact-direct-index.js";
import type { IndexSet } from "./artifact-index-rows.js";

/** What the stage knows about the store it is binding and the space. */
export interface StoreChangeContext {
  space: string;
  bound: BoundStore;
  /** The index on the sweeper connection: scans and deletes. */
  kv: IndexSet;
  /** The index on the data connection, whose rows are written for the store named. */
  writable: (store: string) => Promise<IndexSet>;
  store: SecretStore;
  now: () => number;
  log: (line: string) => void;
  /** The bind's lease-and-incarnation check: throws once this bind has lost the right to write. */
  stillOurs: (step: string) => void;
}

/** The outcome of the read-only check. `serve` covers both a matching owner and an inconsistent index. */
export type OwnershipCheck =
  | { kind: "serve"; holders: ArtifactHolders }
  | { kind: "take-over"; holders: ArtifactHolders };

/** The residue record's name for a direct store left behind: the index records only its configId. */
const DIRECT_LEFT = "direct";

/** What puts the binding back on the store that owns the index. The index knows a direct owner only
 *  by its configId; the bind record or the retained record adds the store's name when one names it. */
function fixFor(space: string, h: ArtifactHolders, named: string | undefined): string {
  if (h.marker === null) return `Run \`cotal artifacts store unbind --space ${space}\`.`;
  const store = named === undefined ? "the direct store" : `the direct store ${named}`;
  return `Bind ${store} at configId ${h.marker.configId.slice(0, 12)} again, or wait until nothing is live.`;
}

/** Thrown when the bound store would orphan what the index holds. The message names the fix. */
export class StoreChangeRefused extends Error {}

/** The one line about refused values an index holds, or undefined when it holds none. */
function refusedLine(space: string, n: number): string | undefined {
  if (n === 0) return undefined;
  return `${n} value${n === 1 ? "" : "s"} in space ${space}'s artifact index ${n === 1 ? "is" : "are"} not used, because this service did not write ${n === 1 ? "it" : "them"} or wrote ${n === 1 ? "it" : "them"} before index rows were tagged. What ${n === 1 ? "it holds" : "they hold"} is not known, so no sweep starts to remove the last stored copy of a file they may name while they are there, and no count of live rows includes ${n === 1 ? "it" : "them"}. A file sent before opens again once its sender attaches it again`;
}

/** Put back the generation marker of an index that lost it, from the rows this service wrote
 *  (`lostMarker`). A marker of the service's own is never replaced. When the rows name several generations,
 *  new files go under a new one: each kept pointer names its own. */
export async function restoreMarker(c: StoreChangeContext): Promise<void> {
  const lost = lostMarker(await readIndex(c.kv, c.now()));
  if (lost === undefined) return;
  const index = new DirectIndex(await c.writable(lost.configId));
  const at = await index.generation();
  if (at.value !== undefined || at.otherStore !== undefined) return;
  const row = { generation: lost.generation ?? newGeneration(), configId: lost.configId };
  if ((await index.writeGeneration(at, row, (what) => c.stillOurs(`before ${what}`))) === undefined)
    throw new StoreChangeRefused(`space ${c.space}'s artifact index changed while its generation marker was put back; the daemon looks again at its next start`);
  c.log(`! artifacts: the generation marker of space ${c.space}'s artifact index was missing or not written by this service; it is back, for the direct store at configId ${row.configId.slice(0, 12)}, generation ${row.generation}`);
}

/** Read-only: classify the index against the bound store. Refuses (throws) only for a consistent index
 *  whose owner is not the bound store and that holds something. Logs an inconsistent index. */
export async function checkOwnership(c: StoreChangeContext): Promise<OwnershipCheck> {
  const ix = await readIndex(c.kv, c.now());
  const h = holdersOf(ix, c.now());
  const refused = refusedLine(c.space, ix.refused);
  if (refused !== undefined) c.log(`! artifacts: ${refused}`);
  if (!h.consistent) {
    c.log(`! artifacts: space ${c.space}'s artifact index holds rows of two stores; store changes are refused until nothing is live and \`cotal clean store\` has run. Serving the bound store as before`);
    return { kind: "serve", holders: h };
  }
  if (owns(h, c.bound)) return { kind: "serve", holders: h };
  if (h.live > 0) {
    const named = h.marker === null ? undefined : await storeNamedFor(c, h.marker.configId);
    const where = h.marker === null ? `the default store, ${JETSTREAM_ARTIFACT_STORE}` : `the direct store ${named === undefined ? "" : `${named} `}(configId ${h.marker.configId.slice(0, 12)})`;
    throw new StoreChangeRefused(`space ${c.space} holds ${h.capped ? "at least " : ""}${h.live} live artifact row${h.live === 1 ? "" : "s"} in ${where}; this binding would make them unreachable. ${fixFor(c.space, h, named)}`);
  }
  // Nothing of another store to remove (a store not yet used since it was bound): the bound store owns it.
  if (leftRows(ix, leavingOf(h)).length === 0) return { kind: "serve", holders: h };
  return { kind: "take-over", holders: h };
}

/** A takeover a crash left `pending`, read-only: the record, once the index is checked against it.
 *  Refuses a record that does not parse (its identity cannot be lost), and an index that holds anything
 *  live or rows outside the record's scope. Undefined when nothing is pending. A pending record means
 *  nothing has served since it was written. */
export async function pendingTakeover(c: StoreChangeContext): Promise<ArtifactStoreResidueRecord | undefined> {
  const rec = await readArtifactStoreResidue(c.store, c.space);
  if (rec === "does not parse")
    throw new StoreChangeRefused(`space ${c.space}'s store-change record does not parse, so the store it left is not known; nothing was removed. Run \`cotal artifacts store show --space ${c.space}\``);
  if (rec === undefined || rec.state !== "pending") return undefined;
  checkPendingScope(c, await readIndex(c.kv, c.now()), rec);
  return rec;
}

function checkPendingScope(c: StoreChangeContext, ix: IndexSnapshot, rec: ArtifactStoreResidueRecord): void {
  const h = holdersOf(ix, c.now());
  if (h.live > 0 || outsideScope(ix, leavingOfRecord(rec)))
    throw new StoreChangeRefused(`space ${c.space}'s artifact index changed while a store change was being finished (${h.live > 0 ? "it holds live artifacts" : "it holds rows of another store"}); nothing was removed. Run \`cotal artifacts store show --space ${c.space}\``);
}

/** Finish a pending takeover, after the proofs: a fresh scan, checked again, then the removals. */
export async function finishPending(c: StoreChangeContext, rec: ArtifactStoreResidueRecord): Promise<void> {
  const ix = await readIndex(c.kv, c.now());
  checkPendingScope(c, ix, rec);
  await removeAll(c, ix, rec);
}

/** The takeover itself: fresh scan, the record first, then the removals, then `done`. */
export async function takeOver(c: StoreChangeContext): Promise<void> {
  const ix = await readIndex(c.kv, c.now());
  const h = holdersOf(ix, c.now());
  if (h.live > 0 || !h.consistent || owns(h, c.bound))
    throw new StoreChangeRefused(`space ${c.space}'s artifact index changed during the bind (${h.live > 0 ? "it holds live artifacts now" : !h.consistent ? "it holds rows of two stores now" : "it belongs to the bound store now"}); nothing was removed or served. The daemon looks again at its next start`);
  const leaving = leavingOf(h);
  const rows = leftRows(ix, leaving);
  if (rows.length === 0) return;
  const rec: ArtifactStoreResidueRecord = {
    at: new Date(c.now()).toISOString(), left: leaving.direct ? DIRECT_LEFT : JETSTREAM_ARTIFACT_STORE,
    ...(leaving.direct ? { configId: leaving.configId, generation: leaving.generation } : {}),
    state: "pending", planned: countKinds(rows),
  };
  c.stillOurs("before the store-change record");
  await writeArtifactStoreResidue(c.store, c.space, rec);
  c.log(`• artifacts: space ${c.space} leaves ${describe(rec)}; removing its index rows (${counts(rec.planned)}); its bytes stay`);
  const others = otherGenerations(ix, rec.generation);
  if (others.length > 0) c.log(`! artifacts: space ${c.space} also leaves files in that store under generation${others.length === 1 ? "" : "s"} ${others.join(", ")}`);
  await removeAll(c, ix, rec);
}

/** Remove the left store's rows of `ix` in order, then write `done` once a fresh scan finds none. */
async function removeAll(c: StoreChangeContext, ix: IndexSnapshot, rec: ArtifactStoreResidueRecord): Promise<void> {
  const leaving = leavingOfRecord(rec);
  for (const { kind, bucket, row } of leftRows(ix, leaving)) {
    const guard = () => c.stillOurs(`before removing ${kind} of the store change`);
    guard();
    try { await c.kv[bucket].delete(row.key, { guard, previousSeq: row.revision }); }
    catch (e) {
      // A row that moved since the scan is not ours to remove: refuse, the next start looks again.
      throw new StoreChangeRefused(`space ${c.space}'s artifact index changed while a store change ran (${(e as Error).message}); the rest was not removed`);
    }
  }
  const remaining = countKinds(leftRows(await readIndex(c.kv, c.now()), leaving));
  if (Object.keys(remaining).length > 0)
    throw new StoreChangeRefused(`space ${c.space}'s artifact index still holds rows of the store it left (${counts(remaining)}); the daemon finishes at its next start`);
  const completed = Object.fromEntries(Object.entries(rec.planned).map(([k, n]) => [k, n - (remaining[k] ?? 0)]));
  c.stillOurs("before the store-change record");
  await writeArtifactStoreResidue(c.store, c.space, { ...rec, state: "done", completed });
  c.log(`• artifacts: space ${c.space} left ${describe(rec)}; removed its index rows (${counts(completed)}). Its bytes stay: ${rec.left === DIRECT_LEFT ? "the store's own tool removes that generation" : "`cotal clean store` with the mesh stopped removes them"}`);
}

function describe(rec: ArtifactStoreResidueRecord): string {
  return rec.left === DIRECT_LEFT ? `a direct store (configId ${rec.configId?.slice(0, 12)}, generation ${rec.generation})` : rec.left;
}

function leavingOfRecord(rec: ArtifactStoreResidueRecord): { direct: boolean; configId?: string; generation?: string } {
  return { direct: rec.left === DIRECT_LEFT, configId: rec.configId, generation: rec.generation };
}

/** The store the index belongs to now, as the one being left. */
function leavingOf(h: ArtifactHolders): { direct: boolean; configId?: string; generation?: string } {
  return h.marker === null ? { direct: false } : { direct: true, configId: h.marker.configId, generation: h.marker.generation };
}

function counts(c: Record<string, number>): string {
  return Object.entries(c).map(([k, n]) => `${k} ${n}`).join(", ") || "none";
}

/** The store name a bind record or a retained record gives for `configId`, if either names it. */
async function storeNamedFor(c: StoreChangeContext, configId: string): Promise<string | undefined> {
  for (const read of [readArtifactStoreProof, readArtifactStoreRetained]) {
    const r = await read(c.store, c.space).catch(() => undefined);
    if (r !== undefined && r !== "does not parse" && r.configId === configId) return r.store;
  }
  return undefined;
}
