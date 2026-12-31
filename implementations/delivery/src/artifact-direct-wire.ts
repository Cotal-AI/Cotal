/**
 * Wiring of the direct path into the `artifacts` endpoint: the endpoint-wide state (charges outlive
 * every serving generation), the handles a staged set adds when its store takes bytes directly, and
 * the sweep's direct passes. A store without the direct facet gets none of this.
 */
import { ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS, type ArtifactStoreSpace } from "@cotal-ai/core";
import { DirectCharges } from "./artifact-direct-charges.js";
import { DirectIndex, type GenerationRow, type UploadRow } from "./artifact-direct-index.js";
import { isDirect, type DirectObjects } from "./artifact-direct-objects.js";
import { directSweep } from "./artifact-direct-sweep.js";
import type { SweepDeps } from "./artifact-sweep.js";
import type { IndexSet } from "./artifact-index-rows.js";
import { DIRECT_UPLOAD_FILTER, directUploadId } from "./artifact-keys.js";
import { endsDownloadLinks, ownedGeneration, type DirectDeps } from "./artifact-direct.js";

/** Lives as long as the endpoint. */
export interface DirectState {
  charges: DirectCharges | undefined;
  /** The `configId` whose last daily proof failed: new links are refused while the installed store
   *  is that one. Cleared when a proof of it passes, at bind or daily. */
  proofFailedFor: string | undefined;
  /** The `configId` whose long download links the log has named. */
  longLinksFor?: string;
  restored: boolean;
}

/** The parts of a store set the direct path reads. */
interface SetLike {
  objects: ArtifactStoreSpace;
  sweepKv: IndexSet;
  directIndex?: DirectIndex;
}

/** Bind the data connection's index to a direct store's adapter, and rebuild the charges once per process, from
 *  the rows of the uploads that are live or left bytes. Called by the stage, before the set is installed.
 *  `marker` is the generation marker the stage judged the index by, if it had one. */
export async function attachDirect(set: SetLike, data: IndexSet, state: DirectState, marker: GenerationRow | undefined): Promise<void> {
  if (!isDirect(set.objects)) return;
  const index = new DirectIndex({ possess: data.possess, reserve: data.reserve });
  // The space's artifacts live in the store its generation marker names. A candidate over another
  // store, or one whose marker went away since the stage judged it, is refused here, before it is
  // installed: nothing reads, signs or sweeps through it.
  index.known = marker;
  await ownedGeneration(index, "artifacts");
  set.objects.bindIndex(index);
  set.directIndex = index;
  state.charges ??= new DirectCharges();
  if (!state.restored) {
    const rows: { uploadId: string; caller: { owner: string; actor: string; uid: string }; size: number }[] = [];
    for (const e of await set.sweepKv.reserve.live(DIRECT_UPLOAD_FILTER)) {
      const id = directUploadId(e.key);
      if (id === undefined) continue;
      const row = e.json<UploadRow>();
      if (row.state === "open" || row.state === "finalizing" || row.state === "publishing")
        rows.push({ uploadId: id, caller: { owner: row.owner, actor: row.actor, uid: row.uid }, size: row.size });
      else if (row.left) state.charges.end(id, { owner: row.owner, actor: row.actor, uid: row.uid }, row.size, Date.now());
    }
    state.charges.restore(rows, Date.now());
    state.restored = true;
  }
}

/** A staged set is being installed, and its bind proof passed, so a failed daily proof of that same
 *  store is cleared. Called only by `install`, so a candidate that is discarded clears nothing. */
export function directInstalled(set: SetLike, state: DirectState, log: (line: string) => void): void {
  if (!isDirect(set.objects)) return;
  const { direct } = set.objects;
  if (state.proofFailedFor === direct.configId) state.proofFailedFor = undefined;
  if (endsDownloadLinks(direct) || state.longLinksFor === direct.configId) return;
  state.longLinksFor = direct.configId;
  log(`! artifacts: this space's store can't end a download link after ${ARTIFACT_DOWNLOAD_LINK_TTL_SECONDS} s, so one works for up to ${direct.linkTtlSeconds} s, also after its agent lost the right to the file; update the store's package`);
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
export function directSweepFor(set: SetLike, state: DirectState, fence: (what: string) => void, log: (line: string) => void): Pick<SweepDeps, "direct"> {
  if (!isDirect(set.objects) || set.directIndex === undefined || state.charges === undefined) return {};
  const objects = set.objects;
  const index = set.directIndex, charges = state.charges;
  return {
    direct: async (now, locks, over) => {
      await dailyProof(objects, state, fence, log, now);
      return directSweep({ objects, index, kv: set.sweepKv, charges, locks, fence, now, log, over });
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
