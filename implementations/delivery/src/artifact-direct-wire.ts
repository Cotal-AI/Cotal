/**
 * Wiring of the direct path into the `artifacts` endpoint: the endpoint-wide state (charges outlive
 * every serving generation), the handles a staged set adds when its store takes bytes directly, and
 * the sweep's direct passes. A store without the direct facet gets none of this.
 */
import type { Kvm } from "@nats-io/kv";
import { artifactPossessBucket, artifactReserveBucket, EpEnvelopeError, scanKvEntries, type ArtifactStoreGuard, type ArtifactStoreSpace } from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import { DirectCharges } from "./artifact-direct-charges.js";
import { DirectIndex, type UploadRow } from "./artifact-direct-index.js";
import { directLimitsRefusal, isDirect, type DirectObjects } from "./artifact-direct-objects.js";
import { ABANDON_AGE_DAYS, type PartsCapability } from "./artifact-direct-parts.js";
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
  /** The last part probe's result, per `configId`: whether uploads in parts are offered on that store. */
  partsFor?: Map<string, PartsCapability>;
}

/** The parts of a store set the direct path reads. */
interface SetLike {
  objects: ArtifactStoreSpace;
  sweepKv: { attach: KV; possess: KV; reserve: KV };
  directIndex?: DirectIndex;
}

/** Bind the data connection's index to a direct store's adapter, rebuild the charges from the live rows
 *  once per process, and run the part probe after the bind proof passed. Called by the stage, before the
 *  set is installed. A store whose declared limits do not parse refuses here, by name. */
export async function attachDirect(set: SetLike, kvmData: Kvm, space: string, state: DirectState,
  probe: { guard: ArtifactStoreGuard; log: (line: string) => void }): Promise<void> {
  if (!isDirect(set.objects)) return;
  const badLimits = directLimitsRefusal(set.objects.direct);
  if (badLimits !== undefined) throw new Error(badLimits);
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
  await probeParts(set.objects, state, "bind", probe.guard, probe.log);
}

/** Run the bound store's part probe and hold its result for the store's `configId`. The probe never
 *  refuses a request by itself: a failed probe withholds `parts` from new `put-begin` calls only. A fence
 *  refusal from `guard` is the bind's own and is thrown. Logs each change of the capability. */
export async function probeParts(objects: DirectObjects, state: DirectState, level: "bind" | "daily", guard: ArtifactStoreGuard, log: (line: string) => void): Promise<void> {
  const d = objects.direct;
  const held = (state.partsFor ??= new Map());
  const before = held.get(d.configId);
  const lim = d.limits?.parts;
  let next: PartsCapability;
  if (lim === undefined || d.probeParts === undefined) next = { offered: false, reason: "the store declares no uploads in parts" };
  else if (lim.abandonAgeDays < ABANDON_AGE_DAYS.min || lim.abandonAgeDays > ABANDON_AGE_DAYS.max)
    next = { offered: false, reason: `the store's abandon age of ${lim.abandonAgeDays} days is not ${ABANDON_AGE_DAYS.min} to ${ABANDON_AGE_DAYS.max} days` };
  else if (lim.absentAfterCompletion !== true)
    next = { offered: false, reason: "the store does not declare that it answers no such upload only once a completion it accepted is readable" };
  else {
    let fenced = false;
    const g: ArtifactStoreGuard = (w) => { try { guard(w); } catch (e) { fenced = true; throw e; } };
    try {
      const r = await d.probeParts(level, g);
      next = r.parts ? { offered: true } : { offered: false, reason: r.reason };
    } catch (e) {
      if (fenced || e instanceof EpEnvelopeError) throw e;
      next = { offered: false, reason: (e as Error).message };
    }
  }
  held.set(d.configId, next);
  const was = before?.offered ?? false;
  if (next.offered && !was) log("✓ artifacts: the artifact store passed its part probe; uploads in parts are offered");
  if (!next.offered && was) log(`! artifacts: the artifact store failed its part probe (${next.reason}); uploads in parts are not offered until it passes`);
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
    partsOffered: () => state.partsFor?.get(objects.direct.configId) ?? { offered: false, reason: "the store's part probe has not run" },
    // A start whose end the store set wrongly withholds parts until the next probe passes.
    withholdParts: (reason) => { (state.partsFor ??= new Map()).set(objects.direct.configId, { offered: false, reason }); },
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
  let proved = false;
  try {
    await objects.direct.prove("daily", fence);
    if (failing) log("✓ artifacts: the artifact store proved again; new links are issued");
    state.proofFailedFor = undefined;
    proved = true;
  } catch (e) {
    if (!failing) log(`! artifacts: the artifact store failed its daily proof (${(e as Error).message}); new links are refused until it proves`);
    state.proofFailedFor = configId;
  }
  lastProof.set(state, now);
  // The part probe runs after each daily proof that passes, apart from it.
  if (proved) await probeParts(objects, state, "daily", fence, log);
}
