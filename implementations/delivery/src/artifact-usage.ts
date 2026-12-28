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
 * begun and not ended are summed beside them (`Begun`) and count for the check too; no limit is checked
 * again at their commit. A commit writes its possession row before its upload stops counting as begun, so
 * whoever reads both reads the begun uploads first: one that commits in between is then in both, never in
 * neither.
 */
import { EpEnvelopeError } from "@cotal-ai/core";
import type { ArtifactStorageLimits } from "@cotal-ai/workspace";
import type { Caller } from "./artifact-index.js";
import type { IndexRows } from "./artifact-index-rows.js";
import { ownerPrincipalFilter, parsePrincipalKey, PRINCIPAL_ROW_FILTER } from "./artifact-keys.js";

/** One owner's stored files, and the declared bytes of its uploads that have begun and not ended: null when
 *  nothing serves, because only a serving set knows them. */
export interface OwnerUsage { owner: string; bytes: number; files: number; pending: number | null }

/** The declared bytes of the uploads that have begun and not ended, by owner. */
export type Begun = ReadonlyMap<string, number>;

/** What every owner keeps, or only `owner`, by a scan made now. */
export async function ownerUsage(possess: IndexRows, owner?: string): Promise<Map<string, Map<string, number>>> {
  const out = new Map<string, Map<string, number>>();
  for (const e of await possess.scan(owner === undefined ? PRINCIPAL_ROW_FILTER : ownerPrincipalFilter(owner), { anyStore: true })) {
    // A possession that a sweep has taken still counts: the file is there until the sweep has decided.
    const row = (e.operation === "PUT" ? e.json() : e.taken) as { size: number } | undefined;
    if (row === undefined) continue;
    const k = parsePrincipalKey(e.key);
    if (k === undefined) continue;
    let files = out.get(k.owner);
    if (files === undefined) out.set(k.owner, files = new Map());
    files.set(k.digest, row.size);
  }
  return out;
}

const bytesOf = (files: ReadonlyMap<string, number> | undefined): number => [...(files?.values() ?? [])].reduce((n, size) => n + size, 0);

/** The answer to `artifactUsage`: every owner that keeps a file or has an upload begun, the largest first.
 *  `begun` is read before the scan, and is undefined when nothing serves. */
export async function usageRows(begun: Begun | undefined, possess: IndexRows): Promise<OwnerUsage[]> {
  const usage = await ownerUsage(possess);
  return [...new Set([...usage.keys(), ...begun?.keys() ?? []])]
    .map((owner) => ({ owner, bytes: bytesOf(usage.get(owner)), files: usage.get(owner)?.size ?? 0, pending: begun === undefined ? null : begun.get(owner) ?? 0 }))
    .sort((a, b) => b.bytes - a.bytes || (a.owner < b.owner ? -1 : 1));
}

/** The one refusal for a file that does not fit, whichever limit it would pass. */
export const NO_ROOM = "put-begin: that file does not fit in the storage this space allows; nothing was staged";

/** How long one check may take. The checks of a space wait for each other, so one that got no answer from the
 *  broker or the secret store is refused, and the next one runs. */
const CHECK_MS = 10_000;

const refusedNow = (what: string) => new EpEnvelopeError("unavailable", `put-begin: ${what}; nothing was staged, retry`, undefined, "not-executed");

/** Admits uploads under a space's storage limits, one check after another. */
export class StorageAdmission {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: {
    /** The space's limits now, or undefined when it has none. */
    limits: () => Promise<ArtifactStorageLimits | undefined>;
    possess: () => IndexRows | undefined;
    begun: () => Begun;
    log: (line: string) => void;
    /** Test seam: how long one check may take. */
    checkMs?: number;
  }) {}

  /** Run `begin`, which charges the upload before it first waits, if `size` more bytes of `digest` fit;
   *  refuse otherwise. The limits are read, the sum made and the upload charged in one turn, so two uploads
   *  cannot both take the last bytes. */
  async admit<T>(caller: Caller, digest: string, size: number, begin: () => Promise<T>): Promise<T> {
    const started = await this.inTurn(async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(refusedNow("this space's storage limit could not be checked in time")), this.o.checkMs ?? CHECK_MS); });
      try { await Promise.race([this.check(caller, digest, size), late]); } finally { clearTimeout(timer); }
      const upload = begin();
      upload.catch(() => {});
      return { upload };
    });
    return started.upload;
  }

  /** The uploads that have begun, read in turn: every one admitted under limits that were replaced before
   *  this call has been charged. */
  begun(): Promise<Begun> { return this.inTurn(async () => this.o.begun()); }

  private async check(caller: Caller, digest: string, size: number): Promise<void> {
    let limits: ArtifactStorageLimits | undefined;
    try { limits = await this.o.limits(); }
    catch (e) {
      this.o.log(`! artifacts: ${(e as Error).message}; uploads are refused until it can be read`);
      throw refusedNow("this space's storage limit cannot be read");
    }
    const own = limits?.owners !== undefined && Object.hasOwn(limits.owners, caller.owner) ? limits.owners[caller.owner] : limits?.each;
    const space = limits?.space;
    if (own === undefined && space === undefined) return;
    const possess = this.o.possess();
    if (possess === undefined) throw refusedNow("the artifacts store connection is not open");
    const begun = this.o.begun();
    let usage: Awaited<ReturnType<typeof ownerUsage>>;
    // The scan's own error names the bucket and how many rows it holds, which is not the caller's to know.
    try { usage = await ownerUsage(possess, space === undefined ? caller.owner : undefined); }
    catch (e) {
      this.o.log(`! artifacts: the files stored in the space could not be summed for an upload: ${(e as Error).message}`);
      throw refusedNow("what this space stores cannot be read");
    }
    const mine = usage.get(caller.owner);
    // Bytes the owner already keeps need no room. The same bytes in another open upload do: which of the
    // two commits, if either, is not known yet.
    if (mine?.has(digest) === true) return;
    const used = bytesOf(mine) + (begun.get(caller.owner) ?? 0);
    const all = [...usage.values()].reduce((n, files) => n + bytesOf(files), 0) + [...begun.values()].reduce((n, bytes) => n + bytes, 0);
    if ((own !== undefined && used + size > own) || (space !== undefined && all + size > space))
      throw new EpEnvelopeError("resource-exhausted", NO_ROOM, undefined, "not-executed");
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.then(work);
    this.last = next.catch(() => {});
    return next;
  }
}
