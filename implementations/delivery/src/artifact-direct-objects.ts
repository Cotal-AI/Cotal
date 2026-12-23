/**
 * What the fetch gate, `confirm-attach` and `pin` see as `objects` on a direct store. The digest
 * mapping is the daemon's: `stat` and `statAttached` read the kept pointer and nothing in the store, and return the store
 * contract's full record plus the pointer's epoch, upload id and generation. Removal on a direct store
 * runs in `artifact-direct-sweep.ts`, so the digest-keyed removal methods refuse.
 */
import {
  ARTIFACT_MAX_BYTES, type ArtifactStore, type ArtifactStoreDirect, type ArtifactStoreGuard, type ArtifactStoreRecord, type ArtifactStoreSpace,
} from "@cotal-ai/core";
import type { DirectIndex, PointerRow } from "./artifact-direct-index.js";

/** The record `stat` returns on a direct store. */
export type DirectRecord = ArtifactStoreRecord & { epoch: string; uploadId: string; generation: string };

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

  /** The limit is the store's own: no byte of an upload is held here. */
  admits(size: number): string | undefined {
    const max = this.direct.maxObjectBytes ?? ARTIFACT_MAX_BYTES;
    return size > max ? `${size} bytes is over the ${max}-byte artifact limit` : undefined;
  }

  stat(digest: string): Promise<DirectRecord | undefined> { return this.recordOf(digest, ["kept"]); }

  /** {@link stat} for reading through an attachment that stands. It also finds a file that a removal has claimed and not
   *  decided about: the bytes are there until then, and an attachment that stands decides against the removal. Whatever
   *  makes or keeps an attachment asks {@link stat}: a claimed file takes no new one. */
  statAttached(digest: string): Promise<DirectRecord | undefined> { return this.recordOf(digest, ["kept", "claiming"]); }

  private async recordOf(digest: string, states: readonly PointerRow["state"][]): Promise<DirectRecord | undefined> {
    if (this.index === undefined) throw new Error("artifacts: the direct index is not bound");
    const p = await this.index.pointer(digest);
    if (p.value === undefined || !states.includes(p.value.state)) return undefined;
    const v = p.value;
    return {
      digest, size: v.size, blocks: Math.ceil(v.size / this.blockBytes), name: v.name, mediaType: v.mediaType,
      epoch: v.epoch, uploadId: v.uploadId, generation: v.generation,
    };
  }

  put(): Promise<never> { return refuse("put"); }
  read(): Promise<never> { return refuse("read"); }
  removeRecord(): Promise<never> { return refuse("removeRecord"); }
  removeBytes(): Promise<never> { return refuse("removeBytes"); }
  digests(): Promise<never> { return refuse("digests"); }

  /** The store's bind proof, run by the stage. */
  async prove(guard?: ArtifactStoreGuard): Promise<void> {
    await this.inner.prove(guard);
    const max = this.direct.maxObjectBytes;
    if (max !== undefined && !(Number.isSafeInteger(max) && max > 0)) throw new Error("artifacts: the store declares a maxObjectBytes that is not a positive whole number");
    if (typeof this.direct.at("0".repeat(16)).emptyStaged !== "function") throw new Error("artifacts: the store has no emptyStaged, which this version needs; update the store's package");
  }

  /** Release what the store's proof opened. */
  close(): void { this.inner.close?.(); }
}

/** What is stored under `digest` for a reader whose attachment stands. */
export const statAttached = (objects: ArtifactStoreSpace, digest: string): Promise<ArtifactStoreRecord | undefined> =>
  isDirect(objects) ? objects.statAttached(digest) : objects.stat(digest);

/** Whether `objects` is a direct store's adapter. */
export const isDirect = (objects: ArtifactStoreSpace): objects is DirectObjects => objects instanceof DirectObjects;
