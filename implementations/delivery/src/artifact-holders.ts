/**
 * Which store a space's artifact index belongs to, what it still holds, and moving it to another store
 * once it holds nothing (SPEC 13.23).
 *
 * The rule that makes the answer a fact rather than a guess: the generation marker exists exactly when
 * the index belongs to a store that takes bytes directly, and its `configId` names which one. No row of
 * another store sits beside it, because a space leaves a store only once nothing there is live, and
 * the daemon removes the left store's rows before it serves the new one. An index that breaks the rule
 * (rows of two stores, which only a hand edit can make) is reported, never classified.
 *
 * "Live" is every row that still names bytes, as the sweeps would keep them: an `attached` attachment
 * expired or not (its confirmer can still pin it back), a reservation before its deadline, a direct
 * upload that has not ended and its pending marker, and a kept pointer that a removal has claimed but
 * not finished. A refused value (`artifact-index-rows.ts`) counts as live wherever it is, because what it
 * stands in for is not known, and it never says which store the index belongs to.
 */
import { isStored, type IndexRows, type IndexSet } from "./artifact-index-rows.js";
import {
  DIGEST_INDEX_ALL, DIRECT_PENDING_ALL, DIRECT_POINTER_FILTER, DIRECT_UPLOAD_FILTER, PRINCIPAL_ROW_FILTER,
  directGenerationKey, directPointerDigest, isAttachmentRowKey, parseAttachmentKey,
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

/** One stored value of the index, by key, as a scan found it. A refused one has no fields. */
export interface Row { key: string; value: Record<string, unknown>; revision: number; refused: boolean }

/** Every stored value under `filter`, whichever store its row was written for. A scan that cannot finish
 *  throws: never a short answer. */
async function rows(kv: IndexRows, filter: string): Promise<Row[]> {
  return (await kv.scan(filter, { anyStore: true })).filter(isStored).map((e) => {
    const refused = e.operation === "REFUSED";
    return { key: e.key, value: refused ? {} : e.json<Record<string, unknown>>(), revision: e.revision, refused };
  });
}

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
}

export async function readIndex(kv: IndexSet): Promise<IndexSnapshot> {
  const possess = await rows(kv.possess, PRINCIPAL_ROW_FILTER);
  const reserve = await rows(kv.reserve, PRINCIPAL_ROW_FILTER);
  const markerRows = await rows(kv.possess, directGenerationKey());
  const attach = await rows(kv.attach, ">");
  return {
    marker: markerRows[0],
    pointers: (await rows(kv.possess, DIRECT_POINTER_FILTER)).filter((r) => directPointerDigest(r.key) !== undefined),
    uploads: await rows(kv.reserve, DIRECT_UPLOAD_FILTER),
    pending: await rows(kv.reserve, DIRECT_PENDING_ALL),
    principals: [...possess.map((r) => ({ ...r, bucket: "possess" as const })), ...reserve.map((r) => ({ ...r, bucket: "reserve" as const }))],
    attachments: attach.filter((r) => isAttachmentRowKey(r.key)),
    digestIndex: await rows(kv.attach, DIGEST_INDEX_ALL),
  };
}

const UPLOAD_LIVE = new Set(["open", "finalizing", "publishing"]);
const isDirectPrincipal = (r: Row) => typeof r.value.pointerEpoch === "string";

/** Every refused value of the index. */
export function refusedOf(ix: IndexSnapshot): Row[] {
  return [...(ix.marker === undefined ? [] : [ix.marker]), ...ix.pointers, ...ix.uploads, ...ix.pending, ...ix.principals, ...ix.attachments, ...ix.digestIndex].filter((r) => r.refused);
}

/** Whether a row still names bytes at `now`. */
function liveRowsOf(ix: IndexSnapshot, now: number): Row[] {
  const live: Row[] = refusedOf(ix);
  for (const a of ix.attachments) if (a.value.state === "attached") live.push(a);
  for (const p of ix.principals) if (p.bucket === "reserve" && typeof p.value.deadline === "number" && p.value.deadline > now) live.push(p);
  for (const u of ix.uploads) if (UPLOAD_LIVE.has(String(u.value.state))) live.push(u);
  live.push(...ix.pending.filter((r) => !r.refused));
  for (const k of ix.pointers) if (k.value.state === "claiming" || k.value.state === "deleting") live.push(k);
  return live;
}

/** Whether the index keeps the ownership rule. With a marker, every principal row is direct and every
 *  attached digest has a kept pointer. Without one, no direct row exists. Judged from this service's own
 *  rows: a refused value is evidence of neither store. */
function consistentOf(ix: IndexSnapshot): boolean {
  const own = (list: readonly Row[]) => list.filter((r) => !r.refused);
  const directRows = own(ix.pointers).length + own(ix.uploads).length + own(ix.pending).length + ix.principals.filter(isDirectPrincipal).length;
  if (ix.marker === undefined) return directRows === 0;
  if (own(ix.principals).some((p) => !isDirectPrincipal(p))) return false;
  const pointed = new Set(ix.pointers.map((k) => directPointerDigest(k.key)));
  for (const a of ix.attachments) {
    if (a.value.state !== "attached") continue;
    let digest: string;
    try { digest = parseAttachmentKey(a.key).digest; } catch { return false; }
    if (!pointed.has(digest)) return false;
  }
  return true;
}

export function holdersOf(ix: IndexSnapshot, now: number): ArtifactHolders {
  const m = ix.marker?.value;
  const marker = m !== undefined && typeof m.configId === "string" && typeof m.generation === "string" ? { configId: m.configId, generation: m.generation } : null;
  const live = liveRowsOf(ix, now).length;
  return {
    marker,
    live: Math.min(live, HOLDERS_LIVE_CAP),
    capped: live > HOLDERS_LIVE_CAP,
    // A marker that was refused or does not parse is a row of no store: not consistent.
    consistent: (ix.marker === undefined || marker !== null) && consistentOf(ix),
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
    for (const r of ix.principals.filter(isDirectPrincipal)) out.push({ kind: r.bucket === "possess" ? "possessions" : "reservations", bucket: r.bucket, row: r });
  } else {
    for (const r of ix.principals.filter((p) => !isDirectPrincipal(p))) out.push({ kind: r.bucket === "possess" ? "possessions" : "reservations", bucket: r.bucket, row: r });
  }
  for (const r of ix.digestIndex) out.push({ kind: "digestIndex", bucket: "attach", row: r });
  for (const r of ix.attachments) if (r.value.state === "expired") out.push({ kind: "tombstones", bucket: "attach", row: r });
  if (leaving.direct) {
    for (const r of ix.pointers) out.push({ kind: "pointers", bucket: "possess", row: r });
    const m = ix.marker;
    if (m !== undefined && m.value.configId === leaving.configId && m.value.generation === leaving.generation)
      out.push({ kind: "marker", bucket: "possess", row: m });
  }
  return out;
}

/** Counts by kind. */
export function countKinds(list: readonly { kind: string }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const { kind } of list) out[kind] = (out[kind] ?? 0) + 1;
  return out;
}

/** Rows a pending takeover did not name: a marker of another configId or generation, or a row of the
 *  other store. A takeover that finds one refuses rather than touch it. */
export function outsideScope(ix: IndexSnapshot, leaving: { direct: boolean; configId?: string; generation?: string }): boolean {
  if (ix.marker !== undefined && !(leaving.direct && ix.marker.value.configId === leaving.configId && ix.marker.value.generation === leaving.generation)) return true;
  if (leaving.direct) return ix.principals.some((p) => !isDirectPrincipal(p));
  return ix.pointers.length + ix.uploads.length + ix.pending.length + ix.principals.filter(isDirectPrincipal).length > 0;
}
