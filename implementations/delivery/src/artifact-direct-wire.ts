/**
 * Wiring of the direct path into the `artifacts` endpoint: the endpoint-wide state (charges outlive
 * every serving generation), the handles a staged set adds when its store takes bytes directly, and
 * the sweep's direct passes. A store without the direct facet gets none of this.
 */
import type { Kvm } from "@nats-io/kv";
import { artifactPossessBucket, artifactReserveBucket, scanKvEntries, type ArtifactStoreSpace } from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import { DirectCharges } from "./artifact-direct-charges.js";
import { DirectIndex, type UploadRow } from "./artifact-direct-index.js";
import { isDirect, type DirectObjects } from "./artifact-direct-objects.js";
import { directSweep } from "./artifact-direct-sweep.js";
import { DIRECT_UPLOAD_FILTER, directUploadId } from "./artifact-keys.js";
import type { DirectDeps } from "./artifact-direct.js";
import type { DigestLocks } from "./artifact-verbs.js";

/** Lives as long as the endpoint. */
export interface DirectState {
  charges: DirectCharges | undefined;
  /** The `configId` whose last daily proof failed: new links are refused while the installed store
   *  is that one. Cleared when a proof of it passes, at bind or daily. */
  proofFailedFor: string | undefined;
  restored: boolean;
}

/** The parts of a store set the direct path reads. */
interface SetLike {
  objects: ArtifactStoreSpace;
  sweepKv: { attach: KV; possess: KV; reserve: KV };
  directIndex?: DirectIndex;
}

/** Bind the data connection's index to a direct store's adapter, and rebuild the charges from the live
 *  rows once per process. Called by the stage, before the set is installed. */
export async function attachDirect(set: SetLike, kvmData: Kvm, space: string, state: DirectState): Promise<void> {
  if (!isDirect(set.objects)) return;
  const index = new DirectIndex({ possess: await kvmData.open(artifactPossessBucket(space)), reserve: await kvmData.open(artifactReserveBucket(space)) });
  // The space's artifacts live in the store its generation marker names. A candidate over another
  // store is refused here, before it is installed: nothing reads, signs or sweeps through it.
  const marker = await index.generation();
  if (marker.value !== undefined && marker.value.configId !== set.objects.direct.configId)
    throw new Error(`the space's artifacts are in another store (${marker.value.configId.slice(0, 12)}); put that store back, or clean the space's store`);
  set.objects.bindIndex(index);
  set.directIndex = index;
  state.charges ??= new DirectCharges();
  if (!state.restored) {
    const { entries } = await scanKvEntries(set.sweepKv.reserve, DIRECT_UPLOAD_FILTER);
    const last = new Map<string, (typeof entries)[number]>();
    for (const e of entries) last.set(e.key, e);
    const rows: { uploadId: string; caller: { owner: string; actor: string; uid: string }; size: number }[] = [];
    for (const e of last.values()) {
      const id = directUploadId(e.key);
      if (id === undefined || e.operation !== "PUT") continue;
      let row: UploadRow;
      try { row = e.json<UploadRow>(); } catch { continue; }
      if (row.state === "open" || row.state === "finalizing" || row.state === "publishing")
        rows.push({ uploadId: id, caller: { owner: row.owner, actor: row.actor, uid: row.uid }, size: row.size });
    }
    state.charges.restore(rows, Date.now());
    state.restored = true;
  }
}

/** A staged set is being installed, and its bind proof passed, so a failed daily proof of that same
 *  store is cleared. Called only by `install`, so a candidate that is discarded clears nothing. */
export function directInstalled(set: SetLike, state: DirectState): void {
  if (isDirect(set.objects) && state.proofFailedFor === set.objects.direct.configId) state.proofFailedFor = undefined;
}

/** The handlers' direct dependencies for the installed set, or undefined when its store is not direct. */
export function directDepsOf(set: SetLike | undefined, state: DirectState): DirectDeps | undefined {
  if (set === undefined || !isDirect(set.objects) || set.directIndex === undefined || state.charges === undefined) return undefined;
  const objects = set.objects as DirectObjects;
  return {
    objects: objects as DirectDeps["objects"],
    index: set.directIndex,
    charges: state.charges,
    proofFailed: () => state.proofFailedFor === objects.direct.configId,
    now: () => Date.now(),
  };
}

/** The sweep's `direct` hook for the installed set, plus the daily proof. Empty for other stores. */
export function directSweepFor(set: SetLike, state: DirectState, locks: DigestLocks, fence: (what: string) => void, log: (line: string) => void): { direct?: (now: number) => Promise<import("./artifact-direct-sweep.js").DirectSweepReport> } {
  if (!isDirect(set.objects) || set.directIndex === undefined || state.charges === undefined) return {};
  const objects = set.objects;
  const index = set.directIndex, charges = state.charges;
  return {
    direct: async (now) => {
      await dailyProof(objects, state, fence, log, now);
      return directSweep({ objects, index, kv: set.sweepKv, charges, locks, fence, now, log });
    },
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const lastProof = new WeakMap<DirectState, number>();

/** The daily proof, single-flight per endpoint. While the last one failed it runs on every pass, so a
 *  transient failure clears on the next pass that proves. */
async function dailyProof(objects: DirectObjects, state: DirectState, fence: (what: string) => void, log: (line: string) => void, now: number): Promise<void> {
  const last = lastProof.get(state);
  const configId = objects.direct.configId;
  const failing = state.proofFailedFor === configId;
  if (!failing && last !== undefined && now - last < DAY_MS) return;
  if (last === undefined) { lastProof.set(state, now); return; }
  try {
    await objects.direct.prove("daily", fence);
    if (failing) log("✓ artifacts: the artifact store proved again; new links are issued");
    state.proofFailedFor = undefined;
  } catch (e) {
    if (!failing) log(`! artifacts: the artifact store failed its daily proof (${(e as Error).message}); new links are refused until it proves`);
    state.proofFailedFor = configId;
  }
  lastProof.set(state, now);
}
