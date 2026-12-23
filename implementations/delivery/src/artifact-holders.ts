/**
 * Which store a space's artifact index belongs to, what it still holds, and moving it to another store
 * once it holds nothing (SPEC 13.23).
 *
 * The index belongs to the direct store its generation marker names, and to the default store when it has
 * no marker. Only a marker this service wrote counts. Every row's tag also names the store it was written
 * for (`artifact-index-rows.ts`), and a store's rows are removed before another one is served, so all rows
 * name one store. An index that holds rows of two stores, or rows of a direct store without its marker, is
 * reported as inconsistent and never classified. The daemon puts a lost marker back before it serves
 * (`lostMarker`, `artifact-store-change.ts`).
 *
 * "Live" is every row that still names bytes, as the sweeps would keep them: an `attached` attachment
 * expired or not (its confirmer can still pin it back), a reservation before its deadline, a direct
 * upload that has not ended and its pending marker, and a kept pointer that a removal has claimed but
 * not finished. An ended upload that left bytes in the store (`left`) is not live: nobody can open them, and a
 * store that refuses to delete bytes must not keep the space from leaving it. They stay in that store with
 * the rest of the generation, which the store change names for the operator.
 *
 * A refused value is no row of any store: it names no owner, is not counted as live and is never removed
 * here. What it held is not known, so a count of 0 does not say that nothing else holds bytes.
 */
import { isStored, type IndexSet } from "./artifact-index-rows.js";
import {
  DIRECT_PENDING_ALL, DIRECT_POINTER_FILTER, DIRECT_UPLOAD_FILTER, PRINCIPAL_ROW_FILTER,
  directGenerationKey, directPointerDigest, isAttachmentRowKey, isIndexKey,
} from "./artifact-keys.js";

/** The closed answer to `artifactHolders`. `live` is a lower bound when `capped`. */
export interface ArtifactHolders {
  marker: { configId: string; generation: string } | null;
  live: number;
  capped: boolean;
  consistent: boolean;
}

/** Counting live rows stops here; the consistency part never stops. */
export const HOLDERS_LIVE_CAP = 1000;

/** One row of the index, by key, as a scan found it, and the store it was written for. */
export interface Row { key: string; value: Record<string, unknown>; revision: number; store: string }

/** The index, read once: every row a classification or a takeover needs. */
export interface IndexSnapshot {
  marker: Row | undefined;
  pointers: Row[];
  uploads: Row[];
  pending: Row[];
  /** Possession and reservation rows, each with the bucket it is in. */
  principals: (Row & { bucket: "possess" | "reserve" })[];
  attachments: Row[];
  /** Shares that are over. They name no bytes, and an earlier release leaves them behind when it changes the store,
   *  so they say nothing about whose the index is. A store change removes them. */
  overShares: Row[];
  digestIndex: Row[];
  /** How many stored values are no row of this service. */
  refused: number;
}

export async function readIndex(kv: IndexSet, now: number): Promise<IndexSnapshot> {
  const refused = new Set<string>();
  /** Every row under `filter`, whichever store it was written for. A scan that cannot finish throws:
   *  never a short answer. */
  const rows = async (bucket: keyof IndexSet, filter: string): Promise<Row[]> => {
    const out: Row[] = [];
    for (const e of (await kv[bucket].scan(filter, { anyStore: true })).filter(isStored)) {
      if (e.store === undefined) refused.add(`${bucket} ${e.key}`);
      else out.push({ key: e.key, value: e.json<Record<string, unknown>>(), revision: e.revision, store: e.store });
    }
    return out;
  };
  const possess = await rows("possess", PRINCIPAL_ROW_FILTER);
  const reserve = await rows("reserve", PRINCIPAL_ROW_FILTER);
  const markerRows = await rows("possess", directGenerationKey());
  const attach = await rows("attach", ">");
  const attachments = attach.filter((r) => isAttachmentRowKey(r.key));
  const over = (r: Row) => r.value.share !== undefined && (r.value.state !== "attached" || (typeof r.value.expiresAt === "number" && r.value.expiresAt <= now));
  const pointers = (await rows("possess", DIRECT_POINTER_FILTER)).filter((r) => directPointerDigest(r.key) !== undefined);
  const uploads = await rows("reserve", DIRECT_UPLOAD_FILTER);
  const pending = await rows("reserve", DIRECT_PENDING_ALL);
  return {
    marker: markerRows[0], pointers, uploads, pending,
    principals: [...possess.map((r) => ({ ...r, bucket: "possess" as const })), ...reserve.map((r) => ({ ...r, bucket: "reserve" as const }))],
    attachments: attachments.filter((r) => !over(r)), overShares: attachments.filter(over),
    digestIndex: attach.filter((r) => isIndexKey(r.key)),
    refused: refused.size,
  };
}

const UPLOAD_LIVE = new Set(["open", "finalizing", "publishing"]);
const isDirectPrincipal = (r: Row) => typeof r.value.pointerEpoch === "string";

/** Every row of the index that says whose it is. */
const allRows = (ix: IndexSnapshot): Row[] =>
  [...(ix.marker === undefined ? [] : [ix.marker]), ...ix.pointers, ...ix.uploads, ...ix.pending, ...ix.principals, ...ix.attachments, ...ix.digestIndex];

/** The rows only a store that takes bytes directly has, the marker first. */
const directRows = (ix: IndexSnapshot): Row[] =>
  [...(ix.marker === undefined ? [] : [ix.marker]), ...ix.pointers, ...ix.uploads, ...ix.pending, ...ix.principals.filter(isDirectPrincipal), ...ix.attachments.filter((r) => r.value.objectEpoch !== undefined)];

/** How many rows still name bytes at `now`. */
function liveRowsOf(ix: IndexSnapshot, now: number): number {
  return ix.attachments.filter((a) => a.value.state === "attached").length
    + ix.principals.filter((p) => p.bucket === "reserve" && p.value.heldFor === undefined && typeof p.value.deadline === "number" && p.value.deadline > now).length
    + ix.uploads.filter((u) => UPLOAD_LIVE.has(String(u.value.state))).length
    + ix.pending.length
    + ix.pointers.filter((k) => k.value.state === "claiming" || k.value.state === "deleting").length;
}

const storesOf = (ix: IndexSnapshot): string[] => [...new Set(allRows(ix).map((r) => r.store))];

export function holdersOf(ix: IndexSnapshot, now: number): ArtifactHolders {
  const live = liveRowsOf(ix, now), m = ix.marker;
  return {
    marker: m === undefined ? null : { configId: m.store, generation: String(m.value.generation) },
    live: Math.min(live, HOLDERS_LIVE_CAP),
    capped: live > HOLDERS_LIVE_CAP,
    consistent: storesOf(ix).length <= 1 && (m !== undefined || directRows(ix).length === 0),
  };
}

/** The marker an index without one must have had, or undefined when its rows do not say: at least one is of
 *  a kind only a direct store has, and all name the same store. `generation` is there only when every kept
 *  pointer and upload names that one. When they name several, none is known to be the lost one. */
export function lostMarker(ix: IndexSnapshot): { configId: string; generation: string | undefined } | undefined {
  const stores = storesOf(ix);
  if (ix.marker !== undefined || stores.length !== 1 || directRows(ix).length === 0) return undefined;
  const named = [...new Set([...ix.pointers, ...ix.uploads].map((r) => String(r.value.generation)))];
  return { configId: stores[0]!, generation: named.length === 1 ? named[0] : undefined };
}

/** Which store the bound one is, for comparison with the index's owner. */
export type BoundStore = { direct: false } | { direct: true; configId: string };

/** What the index's owner is, and whether `bound` is it. */
export function owns(h: ArtifactHolders, bound: BoundStore): boolean {
  if (h.marker === null) return !bound.direct;
  return bound.direct && bound.configId === h.marker.configId;
}

/** The rows of the store being left, in the order a takeover removes them: everything of that store
 *  first, the marker last, so a cut at any point leaves the marker while anything of it remains. */
export function leftRows(ix: IndexSnapshot, leaving: { direct: boolean; configId?: string; generation?: string }): { kind: string; bucket: keyof IndexSet; row: Row }[] {
  const out: { kind: string; bucket: keyof IndexSet; row: Row }[] = [];
  if (leaving.direct) {
    for (const r of ix.pending) out.push({ kind: "pending", bucket: "reserve", row: r });
    for (const r of ix.uploads) out.push({ kind: "uploads", bucket: "reserve", row: r });
  }
  for (const r of ix.principals.filter((p) => isDirectPrincipal(p) === leaving.direct)) out.push({ kind: r.bucket === "possess" ? "possessions" : "reservations", bucket: r.bucket, row: r });
  for (const r of ix.digestIndex) out.push({ kind: "digestIndex", bucket: "attach", row: r });
  for (const r of [...ix.attachments.filter((a) => a.value.state === "expired"), ...ix.overShares]) out.push({ kind: "tombstones", bucket: "attach", row: r });
  if (leaving.direct) {
    for (const r of ix.pointers) out.push({ kind: "pointers", bucket: "possess", row: r });
    const m = ix.marker;
    if (m !== undefined && m.store === leaving.configId && m.value.generation === leaving.generation)
      out.push({ kind: "marker", bucket: "possess", row: m });
  }
  return out;
}

/** The generations besides the marker's in which the index names bytes: a kept pointer's, and an ended upload's that
 *  left some. */
export function otherGenerations(ix: IndexSnapshot, generation: string | undefined): string[] {
  return [...new Set([...ix.pointers, ...ix.uploads.filter((u) => u.value.left === true)].map((r) => String(r.value.generation)))].filter((g) => g !== generation);
}

/** Counts by kind. */
export function countKinds(list: readonly { kind: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { kind } of list) out[kind] = (out[kind] ?? 0) + 1;
  return out;
}

/** Rows a pending takeover did not name: a row of another store, or a marker of another generation. A
 *  takeover that finds one refuses rather than touch it. */
export function outsideScope(ix: IndexSnapshot, leaving: { direct: boolean; configId?: string; generation?: string }): boolean {
  if (!leaving.direct) return directRows(ix).length > 0;
  return allRows(ix).some((r) => r.store !== leaving.configId) || (ix.marker !== undefined && ix.marker.value.generation !== leaving.generation);
}
