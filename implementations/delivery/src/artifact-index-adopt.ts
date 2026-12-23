/**
 * `cotal artifacts store adopt`: accept the index rows a release before row tags wrote.
 *
 * A row with no tag may have been written by anyone who could reach the bucket, so the daemon never
 * accepts one by itself. An operator asks for it once, with a record in the space's secret store; the
 * daemon tags what is there at its next start, before it judges which store the index belongs to, and
 * writes the outcome over the request. A cut at any point is finished by the next start.
 *
 * Only values with no tag at all are adopted. A value with a tag that does not hold is left refused.
 * The generation marker is accepted only when it names a store the space's own records name. When it
 * cannot be, it is written again from the kept pointers this service tagged for the bound store.
 */
import { isCasLoss } from "@cotal-ai/core";
import { readArtifactIndexAdopt, readArtifactStoreProof, readArtifactStoreResidue, readArtifactStoreRetained, writeArtifactIndexAdopt } from "@cotal-ai/workspace";
import {
  DIRECT_POINTER_FILTER, directGenerationKey, directPointerDigest, directUploadId, digestOfToken, isAttachmentRowKey, isIndexKey, parseAttachmentKey, parsePendingKey,
} from "./artifact-keys.js";
import { readIndex, refusedOf } from "./artifact-holders.js";
import type { GenerationRow, PointerRow } from "./artifact-direct-index.js";
import type { IndexSet } from "./artifact-index-rows.js";
import { StoreChangeRefused, type StoreChangeContext } from "./artifact-store-change.js";
import { JETSTREAM_ARTIFACT_STORE } from "./stores/jetstream-name.js";

/** The store the index's rows belong to: a direct one by its configId, any other by name. */
interface Owner { store: string; direct: boolean }

/** Act on an operator's request, if there is one. Called only at an initial bind. The rows are found on the
 *  sweeper connection, the only one that scans, and written through `data`, the one that writes rows. */
export async function adoptIfRequested(c: StoreChangeContext, data: IndexSet): Promise<void> {
  if ((await readArtifactIndexAdopt(c.store, c.space))?.state !== "requested") return;
  const adopted = await adopt(c, data);
  const left = refusedOf(await readIndex(c.kv)).length;
  c.stillOurs("before the adoption record");
  await writeArtifactIndexAdopt(c.store, c.space, { at: new Date(c.now()).toISOString(), state: "done", adopted, left });
  c.log(`• artifacts: adopted ${adopted} older index row${adopted === 1 ? "" : "s"} of space ${c.space}${left === 0 ? "" : `; ${left} stay unused`}`);
}

async function adopt(c: StoreChangeContext, data: IndexSet): Promise<number> {
  const guard = () => c.stillOurs("before adopting an artifact index row");
  let adopted = 0;
  const put: Put = async (bucket, key, revision, row, store) => {
    // A key that moved since the scan holds something newer: it is not the value the operator meant.
    try { await data[bucket].put(key, row, { guard, previousSeq: revision, store }); adopted++; }
    catch (e) { if (!isCasLoss(e)) throw e; }
  };
  const owner = await settleOwner(c, put);
  const { possess, reserve, attach } = c.kv;

  const possessed = await possess.untagged();
  if (owner.direct) for (const u of possessed) if (directPointerDigest(u.key) !== undefined) await put("possess", u.key, u.revision, u.row, owner.store);
  for (const u of possessed) if (isPrincipalKey(u.key) && isDirectRow(u.row) === owner.direct) await put("possess", u.key, u.revision, u.row, owner.store);
  for (const u of await reserve.untagged())
    if (isPrincipalKey(u.key) ? isDirectRow(u.row) === owner.direct : owner.direct && (directUploadId(u.key) !== undefined || parsePendingKey(u.key) !== undefined))
      await put("reserve", u.key, u.revision, u.row, owner.store);

  // An attachment on a direct store gives one kept object: the one its digest's pointer names now.
  const epochs = new Map<string, string>();
  if (owner.direct)
    for (const p of await possess.scan(DIRECT_POINTER_FILTER, { anyStore: true }))
      if (p.operation === "PUT") epochs.set(directPointerDigest(p.key) ?? "", p.json<PointerRow>().epoch);
  for (const u of await attach.untagged()) {
    if (isIndexKey(u.key)) { await put("attach", u.key, u.revision, u.row, owner.store); continue; }
    const digest = attachmentDigest(u.key);
    if (digest === undefined) continue;
    const objectEpoch = epochs.get(digest);
    if (owner.direct && objectEpoch === undefined) continue;
    await put("attach", u.key, u.revision, { ...u.row, ...(objectEpoch === undefined ? {} : { objectEpoch }) }, owner.store);
  }
  return adopted;
}

type Put = (bucket: keyof IndexSet, key: string, revision: number, row: object, store: string) => Promise<void>;

/** Which store the untagged rows belong to, once the generation marker is one this service wrote. */
async function settleOwner(c: StoreChangeContext, put: Put): Promise<Owner> {
  const { possess } = c.kv;
  const key = directGenerationKey();
  const now = (await possess.scan(key, { anyStore: true })).find((e) => e.key === key);
  if (now?.operation === "PUT") return { store: now.json<GenerationRow>().configId, direct: true };
  if (now?.operation === "REFUSED") {
    const older = (await possess.untagged()).find((u) => u.key === key);
    const configId = older?.row.configId;
    if (older !== undefined && typeof configId === "string" && typeof older.row.generation === "string" && (await knownConfigIds(c)).has(configId)) {
      await put("possess", key, older.revision, older.row, configId);
      return { store: configId, direct: true };
    }
  }
  if (!c.bound.direct) return { store: possess.store, direct: false };
  // The marker is gone or not ours. The kept pointers of the bound store each name its generation.
  const generations = new Set((await possess.live(DIRECT_POINTER_FILTER)).map((p) => p.json<PointerRow>().generation));
  if (generations.size === 1) {
    await put("possess", key, now?.revision ?? 0, { generation: [...generations][0]!, configId: c.bound.configId }, c.bound.configId);
    return { store: c.bound.configId, direct: true };
  }
  if (now?.operation === "REFUSED")
    throw new StoreChangeRefused(`space ${c.space}'s artifact index does not say where its files are stored in a way this space's records confirm; nothing was adopted. Bind the store that holds them, or run \`cotal clean store\` with the mesh stopped to start an empty index`);
  // No marker: the rows are from before the space was bound to this store.
  return { store: JETSTREAM_ARTIFACT_STORE, direct: false };
}

/** The configIds this space's own secret store names. */
async function knownConfigIds(c: StoreChangeContext): Promise<Set<string>> {
  const known = new Set<string>(c.bound.direct ? [c.bound.configId] : []);
  for (const read of [readArtifactStoreProof, readArtifactStoreRetained, readArtifactStoreResidue]) {
    const r = await read(c.store, c.space);
    if (r !== undefined && r !== "does not parse" && r.configId !== undefined) known.add(r.configId);
  }
  return known;
}

const isDirectRow = (row: Record<string, unknown>): boolean => typeof row.pointerEpoch === "string";

function isPrincipalKey(key: string): boolean {
  const parts = key.split(".");
  if (parts.length !== 4) return false;
  try { digestOfToken(parts[0]!); return true; } catch { return false; }
}

function attachmentDigest(key: string): string | undefined {
  if (!isAttachmentRowKey(key)) return undefined;
  try { return parseAttachmentKey(key).digest; } catch { return undefined; }
}
