/**
 * Which store a space's artifact index belongs to, what it still holds, and moving it to another store
 * once it holds nothing (SPEC 13.23).
 *
 * Every row's tag names the store it was written for (`artifact-index-rows.ts`), and the direct path's
 * rows are of a kind no other store writes. So the index belongs to a direct store exactly when it holds
 * such a row, and the row says which. The generation marker is the first of them; when something else
 * replaced or removed it, the others still answer. No row of another store sits beside them, because a
 * space leaves a store only once nothing there is live, and the daemon removes the left store's rows
 * before it serves the new one. An index that holds rows of two stores is reported, never classified.
 *
 * "Live" is every row that still names bytes, as the sweeps would keep them: an `attached` attachment
 * expired or not (its confirmer can still pin it back), a reservation before its deadline, a direct
 * upload that has not ended and its pending marker, and a kept pointer that a removal has claimed but
 * not finished.
 *
 * A refused value is no row of any store: it is not live, names no owner and is never removed here.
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
  digestIndex: Row[];
  /** How many stored values are no row of this service. */
  refused: number;
}

export async function readIndex(kv: IndexSet): Promise<IndexSnapshot> {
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
  const pointers = (await rows("possess", DIRECT_POINTER_FILTER)).filter((r) => directPointerDigest(r.key) !== undefined);
  const uploads = await rows("reserve", DIRECT_UPLOAD_FILTER);
  const pending = await rows("reserve", DIRECT_PENDING_ALL);
  return {
    marker: markerRows[0], pointers, uploads, pending,
    principals: [...possess.map((r) => ({ ...r, bucket: "possess" as const })), ...reserve.map((r) => ({ ...r, bucket: "reserve" as const }))],
    attachments: attach.filter((r) => isAttachmentRowKey(r.key)),
    digestIndex: attach.filter((r) => isIndexKey(r.key)),
    refused: refused.size,
  };
}

const UPLOAD_LIVE = new Set(["open", "finalizing", "publishing"]);
const isDirectPrincipal = (r: Row) => typeof r.value.pointerEpoch === "string";

/** Every row of the index. */
const allRows = (ix: IndexSnapshot): Row[] =>
  [...(ix.marker === undefined ? [] : [ix.marker]), ...ix.pointers, ...ix.uploads, ...ix.pending, ...ix.principals, ...ix.attachments, ...ix.digestIndex];

/** The rows only a store that takes bytes directly has, the marker first. */
const directRows = (ix: IndexSnapshot): Row[] =>
  [...(ix.marker === undefined ? [] : [ix.marker]), ...ix.pointers, ...ix.uploads, ...ix.pending, ...ix.principals.filter(isDirectPrincipal), ...ix.attachments.filter((r) => r.value.objectEpoch !== undefined)];

/** How many rows still name bytes at `now`. */
function liveRowsOf(ix: IndexSnapshot, now: number): number {
  return ix.attachments.filter((a) => a.value.state === "attached").length
    + ix.principals.filter((p) => p.bucket === "reserve" && typeof p.value.deadline === "number" && p.value.deadline > now).length
    + ix.uploads.filter((u) => UPLOAD_LIVE.has(String(u.value.state))).length
    + ix.pending.length
    + ix.pointers.filter((k) => k.value.state === "claiming" || k.value.state === "deleting").length;
}

/** The direct store the index belongs to, and the generation its marker names. Without a marker the newest
 *  kept pointer or upload names it. */
function markerOf(ix: IndexSnapshot): { configId: string; generation: string } | null {
  const owner = directRows(ix)[0];
  if (owner === undefined) return null;
  const named = ix.marker ?? [...ix.pointers, ...ix.uploads].sort((a, b) => b.revision - a.revision)[0];
  return { configId: owner.store, generation: typeof named?.value.generation === "string" ? named.value.generation : "unknown" };
}

export function holdersOf(ix: IndexSnapshot, now: number): ArtifactHolders {
  const live = liveRowsOf(ix, now);
  return {
    marker: markerOf(ix),
    live: Math.min(live, HOLDERS_LIVE_CAP),
    capped: live > HOLDERS_LIVE_CAP,
    consistent: new Set(allRows(ix).map((r) => r.store)).size <= 1,
  };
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
  for (const r of ix.attachments) if (r.value.state === "expired") out.push({ kind: "tombstones", bucket: "attach", row: r });
  if (leaving.direct) {
    for (const r of ix.pointers) out.push({ kind: "pointers", bucket: "possess", row: r });
    const m = ix.marker;
    if (m !== undefined && m.store === leaving.configId && m.value.generation === leaving.generation)
      out.push({ kind: "marker", bucket: "possess", row: m });
  }
  return out;
}

/** The generations besides the marker's that kept pointers of the index name. */
export function otherGenerations(ix: IndexSnapshot, generation: string | undefined): string[] {
  return [...new Set(ix.pointers.map((p) => String(p.value.generation)))].filter((g) => g !== generation);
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
