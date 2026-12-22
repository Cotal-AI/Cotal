/**
 * What the fetch gate, `confirm-attach` and `pin` see as `objects` on a direct store. The digest
 * mapping is the daemon's: `stat` reads the kept pointer and nothing in the store, and returns the store
 * contract's full record plus the pointer's epoch, upload id and generation. Removal on a direct store
 * runs in `artifact-direct-sweep.ts`, so the digest-keyed removal methods refuse.
 */
import {
  ARTIFACT_MAX_BYTES, type ArtifactStore, type ArtifactStoreDirect, type ArtifactStoreDirectLimits, type ArtifactStoreGuard, type ArtifactStoreRecord,
  type ArtifactStoreSpace,
} from "@cotal-ai/core";
import type { DirectIndex, PointerParts } from "./artifact-direct-index.js";

/** The record `stat` returns on a direct store. `parts` is set when the object was stored in parts. */
export type DirectRecord = ArtifactStoreRecord & { epoch: string; uploadId: string; generation: string; parts?: PointerParts };

/** What a direct store can hold. A store that declares no limits holds an artifact of at most the
 *  revision 3 limit in one request and takes no uploads in parts, as before revision 4. */
export function directLimits(direct: Pick<ArtifactStoreDirect, "limits">): ArtifactStoreDirectLimits & { declared: boolean } {
  const l = direct.limits;
  if (l === undefined) return { maxSingleBytes: ARTIFACT_MAX_BYTES, maxObjectBytes: ARTIFACT_MAX_BYTES, declared: false };
  return { ...l, declared: true };
}

/** Why a direct store's declared limits are not usable, or undefined. Checked when a store is bound, so
 *  a store that declares nonsense refuses by name rather than admitting by accident. */
export function directLimitsRefusal(direct: Pick<ArtifactStoreDirect, "limits">): string | undefined {
  const l = direct.limits;
  if (l === undefined) return undefined;
  const pos = (n: unknown): boolean => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
  if (!pos(l.maxSingleBytes) || !pos(l.maxObjectBytes)) return "the store's declared upload and object limits are not positive whole numbers of bytes";
  if (l.maxSingleBytes > l.maxObjectBytes) return "the store declares a single upload larger than its largest object";
  const p = l.parts;
  if (p === undefined) return undefined;
  if (!pos(p.minPartBytes) || !pos(p.maxPartBytes) || !pos(p.maxParts) || !pos(p.abandonAgeDays)) return "the store's declared part limits are not positive whole numbers";
  if (p.minPartBytes > p.maxPartBytes) return "the store declares a smallest part larger than its largest part";
  return undefined;
}

const refuse = (what: string): never => {
  throw new Error(`artifacts: ${what} runs through the direct sweep on a store that takes bytes directly`);
};

export class DirectObjects implements ArtifactStoreSpace {
  readonly blockBytes: number;
  private index: DirectIndex | undefined;

  constructor(readonly inner: ArtifactStoreSpace, store: ArtifactStore) {
    this.blockBytes = store.blockBytes;
  }

  /** Set once the stage opened the index handles, before the set is installed. */
  bindIndex(index: DirectIndex): void { this.index = index; }

  /** The proven facet. Throws before the stage's proof passed. */
  get direct(): ArtifactStoreDirect {
    const d = this.inner.direct;
    if (d === undefined) throw new Error("artifacts: the direct store was not proven");
    return d;
  }

  /** The store's own largest object bounds an artifact here, and the daemon adds no limit of its own
   *  (SPEC 13.23.5). A store that declares none keeps the revision 3 limit. */
  admits(size: number): string | undefined {
    const l = directLimits(this.direct);
    if (size <= l.maxObjectBytes) return undefined;
    return l.declared ? `${size} bytes is past the store's largest object of ${l.maxObjectBytes} bytes` : `${size} bytes is over the ${ARTIFACT_MAX_BYTES}-byte artifact limit`;
  }

  async stat(digest: string): Promise<DirectRecord | undefined> {
    if (this.index === undefined) throw new Error("artifacts: the direct index is not bound");
    const p = await this.index.pointer(digest);
    if (p.value === undefined || p.value.state !== "kept") return undefined;
    const v = p.value;
    return {
      digest, size: v.size, blocks: Math.ceil(v.size / this.blockBytes), name: v.name, mediaType: v.mediaType,
      epoch: v.epoch, uploadId: v.uploadId, generation: v.generation, ...(v.parts !== undefined ? { parts: v.parts } : {}),
    };
  }

  put(): Promise<never> { return refuse("put"); }
  read(): Promise<never> { return refuse("read"); }
  removeRecord(): Promise<never> { return refuse("removeRecord"); }
  removeBytes(): Promise<never> { return refuse("removeBytes"); }
  digests(): Promise<never> { return refuse("digests"); }

  /** The store's bind proof, run by the stage. */
  prove(guard?: ArtifactStoreGuard): Promise<void> { return this.inner.prove(guard); }

  /** Release what the store's proof opened. */
  close(): void { this.inner.close?.(); }
}

/** Whether `objects` is a direct store's adapter. */
export const isDirect = (objects: ArtifactStoreSpace): objects is DirectObjects => objects instanceof DirectObjects;
