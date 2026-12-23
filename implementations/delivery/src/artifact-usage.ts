/**
 * How many bytes of files each owner keeps in a space, and whether one more upload fits the space's storage
 * limits (`ArtifactStorageLimits`, SPEC 13.23).
 *
 * These are sums over what each owner put, not the bytes on the store: a file two owners put is stored once
 * and counts for both. Only the operator's read tells anyone a sum. An upload's refusal carries none,
 * because permission to put is not permission to learn what an owner's other agents, or the space, keep.
 *
 * An owner's bytes are the sizes of the distinct digests its lifecycles possess, read from this service's
 * own possession rows, so they follow the files: a possession row is written with a commit and goes when
 * the sweep removes the bytes. A value this service did not write counts for nobody. Uploads that have
 * begun and not ended count for the check too, and no limit is checked again at their commit.
 */
import { EpEnvelopeError } from "@cotal-ai/core";
import type { ArtifactStorageLimits } from "@cotal-ai/workspace";
import type { Caller } from "./artifact-index.js";
import type { IndexRows } from "./artifact-index-rows.js";
import { ownerPrincipalFilter, parsePrincipalKey, PRINCIPAL_ROW_FILTER } from "./artifact-keys.js";

/** One owner's stored files. */
export interface OwnerUsage { owner: string; bytes: number; files: number }

/** What every owner keeps, or only `owner`, by a scan made now. */
export async function ownerUsage(possess: IndexRows, owner?: string): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  for (const e of await possess.scan(owner === undefined ? PRINCIPAL_ROW_FILTER : ownerPrincipalFilter(owner), { anyStore: true })) {
    if (e.operation !== "PUT") continue;
    const k = parsePrincipalKey(e.key);
    if (k === undefined) continue;
    let files = out.get(k.owner);
    if (files === undefined) out.set(k.owner, files = new Map());
    files.set(k.digest, e.json<{ size: number }>().size);
  }
  return out;
}

const bytesOf = (files: ReadonlyMap<string, number> | undefined): number => [...(files?.values() ?? [])].reduce((n, size) => n + size, 0);

/** The answer to `artifactUsage`: every owner that keeps a file, the largest first. */
export function usageRows(usage: ReadonlyMap<string, ReadonlyMap<string, number>>): OwnerUsage[] {
  return [...usage].map(([owner, files]) => ({ owner, bytes: bytesOf(files), files: files.size })).sort((a, b) => b.bytes - a.bytes || (a.owner < b.owner ? -1 : 1));
}

/** The one refusal for a file that does not fit, whichever limit it would pass. */
export const NO_ROOM = "put-begin: that file does not fit in the storage this space allows; nothing was staged";

/** Admits uploads under a space's storage limits. */
export class StorageAdmission {
  private readonly order = new Map<string, Promise<unknown>>();

  constructor(private readonly o: {
    /** The space's limits now, or undefined when it has none. */
    limits: () => Promise<ArtifactStorageLimits | undefined>;
    possess: () => IndexRows | undefined;
    /** The declared bytes of the uploads that have begun and not ended: `owner`'s, or everybody's. */
    pending: (owner?: string) => number;
    log: (line: string) => void;
  }) {}

  /** Run `begin`, which charges the upload, if `size` more bytes of `digest` fit; refuse otherwise. Uploads
   *  under one limit are judged one after another, so two cannot both take the last bytes. */
  async admit<T>(caller: Caller, digest: string, size: number, begin: () => Promise<T>): Promise<T> {
    let limits: ArtifactStorageLimits | undefined;
    try { limits = await this.o.limits(); }
    catch (e) {
      this.o.log(`! artifacts: ${(e as Error).message}; uploads are refused until it can be read`);
      throw new EpEnvelopeError("unavailable", "put-begin: this space's storage limit cannot be read; nothing was staged", undefined, "not-executed");
    }
    const own = limits?.owners !== undefined && Object.hasOwn(limits.owners, caller.owner) ? limits.owners[caller.owner] : limits?.each;
    const space = limits?.space;
    if (own === undefined && space === undefined) return begin();
    return this.inOrder(space === undefined ? caller.owner : "", async () => {
      const possess = this.o.possess();
      if (possess === undefined) throw new EpEnvelopeError("unavailable", "put-begin: the artifacts store connection is not open; retry", undefined, "not-executed");
      const usage = await ownerUsage(possess, space === undefined ? caller.owner : undefined);
      const mine = usage.get(caller.owner);
      // Bytes the owner already keeps need no room. The same bytes in another open upload do: which of the
      // two commits, if either, is not known yet.
      if (mine?.has(digest) !== true) {
        const used = bytesOf(mine) + this.o.pending(caller.owner);
        const all = [...usage.values()].reduce((n, files) => n + bytesOf(files), 0) + this.o.pending();
        if ((own !== undefined && used + size > own) || (space !== undefined && all + size > space))
          throw new EpEnvelopeError("resource-exhausted", NO_ROOM, undefined, "not-executed");
      }
      return begin();
    });
  }

  private async inOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
    const next = (this.order.get(key) ?? Promise.resolve()).then(work, work);
    const settled = next.catch(() => {});
    this.order.set(key, settled);
    try { return await next; }
    finally { if (this.order.get(key) === settled) this.order.delete(key); }
  }
}
