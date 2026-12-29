/**
 * Staged uploads of the `artifacts` endpoint, held in daemon memory until commit (A1, plan section 5;
 * engineering E17 and E20).
 *
 * Bytes are staged directly in storage framing: full blocks of the store's block size, recorded on the
 * upload at `put-begin`, and one partly filled tail, whatever transport chunks carried them. So what is
 * committed is independent of how the caller cut its upload (E17), and the bookkeeping is bounded by the
 * declared size, not by the number of `put-chunk` calls: at most `size / blockBytes + 1` blocks.
 *
 * The charge (E20). A caller lifecycle's uploads are charged their declared size at `put-begin`, and the
 * charge is held until the upload's buffers are released: an upload that is committing stays charged,
 * and counted, until its commit settles. So overlapping commits cannot refill the bound while earlier
 * buffers are still held. A chunk that carries no byte makes no progress and is refused.
 *
 * An upload that does not fit beside the ones held here is streamed: each full block goes to the store as it fills,
 * and only the tail and a running hash stay here. It counts as an upload, and for the space's storage limits, but not for the bound
 * on bytes held in memory. Its own bound is {@link STREAM_WINDOW_BYTES}. The sweep asks {@link StagingLedger.holds}
 * before it removes an upload's blocks.
 */
import { createHash, type Hash } from "node:crypto";
import { ARTIFACT_MAX_STAGED_BYTES, ARTIFACT_MAX_STAGED_UPLOADS, ARTIFACT_STAGE_TTL_MS, artifactSendMs } from "@cotal-ai/core";
import type { Caller } from "./artifact-index.js";

/** One upload: its declared metadata, the blocks staged so far, and where it stands. */
export interface StagedUpload {
  id: string;
  caller: Caller;
  name: string;
  mediaType: string;
  size: number;
  digest: string;
  /** The store's block size when the upload began, already checked when the store was resolved. The
   *  upload is framed by this value to the end, whatever happens to the daemon's store set meanwhile. */
  blockBytes: number;
  /** Present on a streamed upload. `blocks` then stays empty. */
  streamed?: StreamedState;
  /** Full storage blocks, then the tail block filled to `tailFill`. */
  blocks: Buffer[];
  tail: Buffer | undefined;
  tailFill: number;
  received: number;
  nextSeq: number;
  /** When it ends at the latest, in Unix milliseconds. Set at its begin, and nothing moves it. */
  endsAt: number;
  timer: ReturnType<typeof setTimeout>;
}

const sameCaller = (a: Caller, b: Caller): boolean => a.owner === b.owner && a.actor === b.actor && a.uid === b.uid;

/** What this daemon keeps of an upload whose blocks go to the store as they fill. */
export interface StreamedState {
  /** Over the bytes so far. */
  hash: Hash;
  /** How many full blocks were handed out to be written. */
  written: number;
  /** The hold of the lease that its last request came under. */
  incarnation: number;
  /** The last block handed out before each change of that hold. Another daemon may have served in between, and its
   *  sweep removes the blocks of an upload it does not know. */
  before: Set<number>;
  /** After the last such change: that block, and the question whether it is still stored, once a chunk has asked. */
  recheck?: { block: number; asked?: Promise<void> };
  /** The write of block 0, while it is on its way. */
  first?: Promise<void>;
  /** The bytes of the writes that have not settled. */
  unsettled: number;
  /** The bytes of the chunks that wait before they are taken ({@link StagingLedger.ready}). */
  waiting: number;
  /** The first write that failed, or a block found gone. */
  failure?: { error: unknown };
  /** Called when the last write on its way settles. */
  idle?: () => void;
}
/** One full block of a streamed upload, for the store. */
export interface StreamedBlock { index: number; bytes: Buffer }
/** The most bytes of one streamed upload that may wait for the store's answer: blocks on their way, and chunks that
 *  are not taken yet. It does not bound the requests no handler has begun with. A client that sends its next chunk
 *  after the answer to the one before has at most one chunk there. */
export const STREAM_WINDOW_BYTES = 16 * 1024 * 1024;
/** The longest a timer can wait. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** Why an upload cannot take a chunk, or `undefined` when it can. */
export type AppendRefusal = "out-of-order" | "empty" | "too-large" | "too-fast";

/** The staged uploads of one daemon, and the charge each caller lifecycle holds. */
export class StagingLedger {
  /** Uploads taking chunks. */
  private readonly open = new Map<string, StagedUpload>();
  /** Uploads whose commit has started and not settled: not addressable by id, still charged. */
  private readonly committing = new Set<StagedUpload>();
  /** Streamed uploads with a write that has not settled, whether or not the upload has ended. */
  private readonly writing = new Set<StagedUpload>();

  constructor(private readonly ttlMs = ARTIFACT_STAGE_TTL_MS) {}

  /** Every upload this caller is charged for, open or committing. */
  private charged(caller: Caller): StagedUpload[] {
    return [...this.open.values(), ...this.committing].filter((s) => sameCaller(s.caller, caller));
  }

  /** The count and bytes this caller is charged for now. */
  chargeOf(caller: Caller): { uploads: number; bytes: number } {
    const mine = this.charged(caller);
    return { uploads: mine.length, bytes: mine.reduce((n, s) => n + s.size, 0) };
  }

  /** The declared bytes of every upload held in memory, for all callers together. */
  heldBytes(): number {
    return [...this.open.values(), ...this.committing].reduce((n, s) => n + (s.streamed === undefined ? s.size : 0), 0);
  }

  /** Add the declared bytes charged now to `sums`, by owner. */
  addTo(sums: Map<string, number>): void {
    for (const s of [...this.open.values(), ...this.committing]) sums.set(s.caller.owner, (sums.get(s.caller.owner) ?? 0) + s.size);
  }

  /** Whether `uploadId` is open or committing here, so that its blocks in the store are still wanted, or has a
   *  write on its way, which could land after a removal. */
  holds(uploadId: string): boolean {
    return this.open.has(uploadId) || [...this.committing, ...this.writing].some((s) => s.id === uploadId);
  }

  /** Why `caller` may not stage `size` more bytes, or `undefined` when it may. A streamed upload is held to the
   *  number of uploads only. */
  refusal(caller: Caller, size: number, streamed: boolean): string | undefined {
    const charged = this.charged(caller), uploads = new Set([...charged, ...[...this.writing].filter((s) => sameCaller(s.caller, caller))]).size;
    const bytes = charged.reduce((n, s) => n + (s.streamed === undefined ? s.size : 0), 0);
    if (uploads >= ARTIFACT_MAX_STAGED_UPLOADS)
      return `you already have ${uploads} uploads staged or committing, the most one lifecycle may hold; commit or let one lapse first`;
    if (!streamed && bytes + size > ARTIFACT_MAX_STAGED_BYTES)
      return `staging ${size} more bytes would put you over ${ARTIFACT_MAX_STAGED_BYTES} staged bytes; nothing was staged`;
    return undefined;
  }

  /** Begin an upload. `streamedUnder` is the hold of the lease a streamed one begins under. A streamed upload also has
   *  the time that sending its bytes may take. */
  begin(uploadId: string, upload: Omit<StagedUpload, "id" | "streamed" | "blocks" | "tail" | "tailFill" | "received" | "nextSeq" | "endsAt" | "timer">, streamedUnder?: number): void {
    const endsAt = Date.now() + this.ttlMs + (streamedUnder === undefined ? 0 : artifactSendMs(upload.size));
    this.open.set(uploadId, {
      ...upload, id: uploadId, ...(streamedUnder === undefined ? {} : { streamed: { hash: createHash("sha256"), written: 0, incarnation: streamedUnder, before: new Set<number>(), unsettled: 0, waiting: 0 } }),
      blocks: [], tail: undefined, tailFill: 0, received: 0, nextSeq: 0, endsAt, timer: this.lapse(uploadId, endsAt),
    });
  }

  /** Note that a request for `s` came under the hold of the lease `incarnation`. */
  under(s: StagedUpload, incarnation: number): void {
    const { streamed } = s;
    if (streamed === undefined || streamed.incarnation === incarnation) return;
    streamed.incarnation = incarnation;
    if (streamed.written === 0) return;
    streamed.before.add(streamed.written - 1);
    streamed.recheck = { block: streamed.written - 1 };
  }

  /** Drop `uploadId` when its time is over. */
  private lapse(uploadId: string, endsAt: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.drop(uploadId), Math.min(Math.max(endsAt - Date.now(), 0), TIMER_MAX_MS));
    timer.unref?.();
    return timer;
  }

  /** The open upload `uploadId` owned by `caller`, or `undefined` (another caller's reads as unknown). */
  own(uploadId: string, caller: Caller): StagedUpload | undefined {
    const s = this.open.get(uploadId);
    return s !== undefined && sameCaller(s.caller, caller) ? s : undefined;
  }

  /** Drop an open upload and release its buffers. */
  drop(uploadId: string): void {
    const s = this.open.get(uploadId);
    if (s === undefined) return;
    clearTimeout(s.timer);
    this.open.delete(uploadId);
    release(s);
  }

  /** Drop every open upload whose caller is over. */
  async dropOver(over: (caller: Caller) => Promise<boolean>): Promise<void> {
    for (const [id, s] of [...this.open]) if (await over(s.caller)) this.drop(id);
  }

  /** Why `bytes` cannot be appended at `seq`, or `undefined` when it can. Nothing is changed. */
  appendRefusal(s: StagedUpload, seq: number, bytes: Uint8Array, maxChunk: number): AppendRefusal | undefined {
    if (s.streamed !== undefined && tooFast(s.streamed, bytes.byteLength)) return "too-fast";
    if (seq !== s.nextSeq) return "out-of-order";
    if (bytes.byteLength === 0) return "empty";
    if (bytes.byteLength > maxChunk || s.received + bytes.byteLength > s.size) return "too-large";
    return undefined;
  }

  /** Copy `bytes` into the upload's storage blocks. The caller checked {@link appendRefusal}. Returns the blocks
   *  of a streamed upload that this filled, for the caller to write. The last one is full too: it is cut to size. */
  append(s: StagedUpload, bytes: Uint8Array): StreamedBlock[] {
    const full: StreamedBlock[] = [];
    s.streamed?.hash.update(bytes);
    let at = 0;
    while (at < bytes.byteLength) {
      s.tail ??= Buffer.allocUnsafe(Math.min(s.blockBytes, s.size - (s.streamed?.written ?? s.blocks.length) * s.blockBytes));
      const n = Math.min(s.tail.byteLength - s.tailFill, bytes.byteLength - at);
      s.tail.set(bytes.subarray(at, at + n), s.tailFill);
      s.tailFill += n;
      at += n;
      if (s.tailFill < s.tail.byteLength) continue;
      if (s.streamed === undefined) s.blocks.push(s.tail);
      else full.push({ index: s.streamed.written++, bytes: s.tail });
      s.tail = undefined;
      s.tailFill = 0;
    }
    s.received += bytes.byteLength;
    s.nextSeq += 1;
    return full;
  }

  /** What a chunk of `bytes` waits for before it is taken, so that one that was not taken yet can be refused without
   *  ending the upload. That is block 0 of its upload, while it is on its way, and after a change of the hold the
   *  answer of `stored`, whether the last block sent before is still there. So no block follows one that is gone.
   *  Rejects when `stored` does, and then the next chunk asks again. Undefined when there is nothing to wait for, or
   *  when {@link appendRefusal} refuses the chunk as too fast. */
  ready(s: StagedUpload, bytes: number, stored: (block: number) => Promise<boolean>): Promise<void> | undefined {
    const { streamed } = s;
    if (streamed === undefined || tooFast(streamed, bytes)) return undefined;
    const { recheck, first } = streamed;
    const taken = (): void => { streamed.waiting -= bytes; };
    if (recheck !== undefined) {
      recheck.asked ??= this.still(streamed, recheck.block, stored).catch((e: unknown) => { recheck.asked = undefined; throw e; });
      streamed.waiting += bytes;
      // Kept once it is settled, so chunks that come right after the answer do not pass the ones that waited for it.
      return recheck.asked.finally(taken);
    }
    if (first === undefined) return undefined;
    streamed.waiting += bytes;
    return first.then(taken, taken);
  }

  /** Mark the upload as failed unless every block sent so far landed and `block`, the last one, is stored now. */
  private async still(streamed: StreamedState, block: number, stored: (block: number) => Promise<boolean>): Promise<void> {
    if (await this.landed(streamed) && !await stored(block)) streamed.failure = { error: new Error(`block ${block} is not in the store any more`) };
  }

  /** Hand full blocks of a streamed upload to `put`, which rejects unless the block landed while the hold of the
   *  lease it was sent under lasted. Settles once each of them has: rejects when one failed. The sweep finds an
   *  upload by its block 0, so no other block is sent before that one landed, and none at all when it did not. */
  async write(s: StagedUpload, blocks: StreamedBlock[], put: (block: StreamedBlock) => Promise<void>): Promise<void> {
    const { streamed } = s;
    if (streamed === undefined) throw new Error(`upload ${s.id} is held in memory; it has no block to write`);
    const one = async (block: StreamedBlock): Promise<void> => {
      streamed.unsettled += block.bytes.byteLength;
      this.writing.add(s);
      try {
        if (block.index > 0 && streamed.first !== undefined) await streamed.first;
        if (streamed.failure !== undefined) throw streamed.failure.error;
        await put(block);
      } catch (error) {
        streamed.failure ??= { error };
        throw error;
      } finally {
        if (block.index === 0) streamed.first = undefined;
        streamed.unsettled -= block.bytes.byteLength;
        if (streamed.unsettled === 0) {
          const { idle } = streamed;
          this.writing.delete(s);
          streamed.idle = undefined;
          idle?.();
        }
      }
    };
    const writes = blocks.map((block) => {
      const write = one(block);
      if (block.index === 0) streamed.first = write;
      return write;
    });
    const failed = (await Promise.allSettled(writes)).find((w) => w.status === "rejected");
    if (failed !== undefined) throw failed.reason;
  }

  /** Wait until no write of a streamed upload is on its way, and say whether every one landed. */
  async landed(streamed: StreamedState): Promise<boolean> {
    if (streamed.unsettled > 0) await new Promise<void>((resolve) => {
      const { idle } = streamed;
      streamed.idle = () => { idle?.(); resolve(); };
    });
    return streamed.failure === undefined;
  }

  /** Take the open upload `uploadId` for commit: it stops being addressable, and stays charged until
   *  `run` settles. On success, or a refusal `restorable` rejects, its buffers are released. A refusal
   *  `restorable` accepts (one raised before any write, such as the serve fence) puts the same upload
   *  back, open and charged until its own end, so the generation that serves next can still commit it (E18). */
  async commit<T>(uploadId: string, run: (s: StagedUpload) => Promise<T>, restorable: (error: unknown) => boolean = () => false): Promise<T> {
    const s = this.open.get(uploadId);
    if (s === undefined) throw new Error(`no upload ${uploadId} is open`);
    clearTimeout(s.timer);
    this.open.delete(uploadId);
    this.committing.add(s);
    let result: T;
    try { result = await run(s); }
    catch (e) {
      this.committing.delete(s);
      if (restorable(e)) {
        s.timer = this.lapse(uploadId, s.endsAt);
        this.open.set(uploadId, s);
      } else release(s);
      throw e;
    }
    this.committing.delete(s);
    release(s);
    return result;
  }

  /** Drop every upload (the endpoint is closing). A commit in flight releases its own. */
  dropAll(): void {
    for (const id of [...this.open.keys()]) this.drop(id);
  }
}

const tooFast = (streamed: StreamedState, bytes: number): boolean => streamed.unsettled + streamed.waiting + bytes > STREAM_WINDOW_BYTES;

function release(s: StagedUpload): void {
  s.blocks = [];
  s.tail = undefined;
  s.tailFill = 0;
}

/** The staged blocks of a complete upload, in storage framing. */
export function stagedBlocks(s: StagedUpload): Buffer[] {
  return s.tail === undefined ? s.blocks : [...s.blocks, s.tail.subarray(0, s.tailFill)];
}
