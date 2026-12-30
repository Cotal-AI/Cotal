/**
 * The three artifact index buckets as the artifacts service reads and writes them. Every row carries
 * the service's own tag, and a stored value without a valid tag is refused: it authorizes nothing.
 *
 * The tag is an HMAC under a key only the space's secret store holds. It covers the space, the bucket and
 * when its stream was made, the row's key (which names the channel, the digest or the lifecycle), the
 * artifact store the row was written for, the stream sequence it was written at, and the row itself.
 *
 * Freshness comes from the sequence. A write names the next sequence of the stream in the tag and
 * publishes only while the stream still ends just before it, so a row is valid at one position of one
 * stream. The same bytes published again land at another position and are refused, and no row of a
 * bucket that was deleted passes in the one made after it. This holds for a stream that only moves
 * forward: one put back from its own snapshot is that stream at an earlier point, and its rows hold.
 *
 * What this does not do: it cannot bring back a row that something else replaced or deleted. A
 * replaced row reads as `REFUSED`, and callers treat it as no permission and as a reason to keep bytes.
 * Nothing here removes a refused value or takes it for a row; only a new row on its key replaces it.
 *
 * Every module of the service reaches the buckets through {@link IndexRows}, never through a `KV`, so
 * an unauthenticated read or write is a type error.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { jetstream, jetstreamManager, type JetStreamClient, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import { headers, type NatsConnection } from "@nats-io/transport-node";
import { ARTIFACT_INDEX_MARKER_TTL_MS, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, isCasLoss, scanKvEntries } from "@cotal-ai/core";

export type IndexBucket = "attach" | "possess" | "reserve";

const BUCKETS: Record<IndexBucket, (space: string) => string> = {
  attach: artifactAttachBucket, possess: artifactPossessBucket, reserve: artifactReserveBucket,
};

/** The latest message on one index key. `REFUSED` is a stored value this service did not write there for
 *  the store it is bound to; only its key and its position can be used. */
export interface IndexEntry {
  readonly key: string;
  readonly revision: number;
  /** The artifact store this service wrote the row for. Absent on a value this service did not write; on
   *  a refused one it names another store than the bound one. */
  readonly store?: string;
  readonly operation: "PUT" | "DEL" | "PURGE" | "REFUSED";
  /** When it was stored, in epoch ms. */
  readonly at: number;
  /** On a deletion marker that {@link IndexRows.take} left: the row it took. */
  readonly taken?: object;
  /** The row. Throws unless the operation is `PUT`. */
  json<T>(): T;
}

/** Called immediately before one publish; throws to stop it. */
type Guard = () => void | Promise<void>;

/** What one write may ask for. */
interface WriteOptions {
  guard: Guard;
  /** The revision the key must still be at; 0 when it must never have held a message. */
  previousSeq?: number;
}

/** Whether something is stored on the key: a row, or a refused value. */
export const isStored = (e: IndexEntry | undefined): e is IndexEntry => e !== undefined && (e.operation === "PUT" || e.operation === "REFUSED");

const enc = new TextEncoder();
const dec = new TextDecoder();

const asRow = (bytes: Uint8Array): Record<string, unknown> | undefined => {
  try {
    const v = JSON.parse(dec.decode(bytes)) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch { return undefined; }
};

/** One bucket's stream: the bucket, and when the broker made it. A stream made again is another one. */
export interface IndexStream { bucket: IndexBucket; made: string }

/** Tags rows and checks them, for one space and the one artifact store it is bound to. */
export class IndexSeal {
  constructor(private readonly space: string, private readonly key: Uint8Array, readonly store: string) {
    if (key.byteLength < 32) throw new Error("the artifact index key is shorter than 32 bytes");
  }

  private tag(at: IndexStream, key: string, store: string, seq: number, row: string): string {
    return createHmac("sha256", this.key).update(JSON.stringify(["cotal.artifact-index.v1", this.space, at.bucket, at.made, key, store, seq, row])).digest("hex");
  }

  seal(at: IndexStream, key: string, seq: number, row: object): Uint8Array {
    return enc.encode(JSON.stringify({ ...row, auth: { v: 1, store: this.store, seq, tag: this.tag(at, key, this.store, seq, JSON.stringify(row)) } }));
  }

  /** The row stored at `seq` under `key` and the store it was written for, or `undefined` when its tag
   *  does not hold there. */
  open(at: IndexStream, key: string, seq: number, bytes: Uint8Array): { row: Record<string, unknown>; store: string } | undefined {
    const value = asRow(bytes);
    if (value === undefined) return undefined;
    const { auth, ...row } = value as { auth?: { v?: unknown; store?: unknown; seq?: unknown; tag?: unknown } };
    if (auth === null || typeof auth !== "object" || auth.v !== 1 || typeof auth.store !== "string" || typeof auth.tag !== "string" || auth.seq !== seq) return undefined;
    const want = Buffer.from(this.tag(at, key, auth.store, seq, JSON.stringify(row)), "utf8");
    const got = Buffer.from(auth.tag, "utf8");
    return got.byteLength === want.byteLength && timingSafeEqual(got, want) ? { row, store: auth.store } : undefined;
  }
}

/** Where one index stream ended after this service's last write to it, and the order its writes run
 *  in. One write at a time, so each can name the next sequence. */
class StreamTail {
  last: number | undefined;
  /** Whether setup has let deletion markers expire here. Until then the broker refuses a message with a lifetime. */
  markersExpire = false;
  private order: Promise<unknown> = Promise.resolve();
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.order.then(work, work);
    this.order = next.catch(() => {});
    return next;
  }
}

/** The tails of a space's three streams. One per endpoint, shared by both of its store connections. */
export class IndexTails {
  readonly attach = new StreamTail();
  readonly possess = new StreamTail();
  readonly reserve = new StreamTail();
}

/** How often one write follows a stream that another writer moved before it gives up. */
const WRITE_ATTEMPTS = 16;

interface Bound {
  kv: KV;
  js: JetStreamClient;
  jsm: JetStreamManager;
  at: IndexStream;
  name: string;
  tail: StreamTail;
  seal: IndexSeal;
  /** How long a deletion marker stays, in ms, on a bucket where markers expire. */
  markerTtlMs: number;
}

/** A pass was asked to read `atMost` records and the bucket holds more under the filter. None of them was read. */
export class TooManyIndexRows extends Error {
  constructor(readonly held: number, readonly atMost: number) { super(`the filter matches ${held} records, more than the ${atMost} asked for`); }
}

/** One index bucket on one connection. */
export class IndexRows {
  constructor(private readonly o: Bound) {}

  /** The row that {@link take} left in a deletion marker. */
  private taken(e: KvEntry): { row: object; store: string } | undefined {
    const own = e.operation === "DEL" && e.value.byteLength > 0 ? this.o.seal.open(this.o.at, e.key, e.revision, e.value) : undefined;
    return typeof own?.row.taken === "object" && own.row.taken !== null ? { row: own.row.taken, store: own.store } : undefined;
  }

  private entry(e: KvEntry, anyStore: boolean): IndexEntry {
    const at = { key: e.key, revision: e.revision, at: e.created.getTime() };
    const none = (operation: "DEL" | "PURGE" | "REFUSED", store?: string): IndexEntry =>
      ({ ...at, operation, ...(store === undefined ? {} : { store }), json: () => { throw new Error(`artifact index key ${e.key} holds no row (${operation})`); } });
    if (e.operation !== "PUT") {
      const taken = this.taken(e);
      return taken !== undefined && (anyStore || taken.store === this.o.seal.store) ? { ...none(e.operation, taken.store), taken: taken.row } : none(e.operation);
    }
    const own = this.o.seal.open(this.o.at, e.key, e.revision, e.value);
    if (own === undefined || (!anyStore && own.store !== this.o.seal.store)) return none("REFUSED", own?.store);
    return { ...at, operation: "PUT", store: own.store, json: <T>() => own.row as T };
  }

  /** The latest message on `key`, leader-served, or `null` when the key never held one. */
  async get(key: string): Promise<IndexEntry | null> {
    const e = await this.o.kv.get(key);
    return e === null ? null : this.entry(e, false);
  }

  /** The latest message of every key under `filter`, markers and refused values included, by one
   *  completeness-proven pass. With `anyStore`, a row this service wrote for another store is a row too. With
   *  `atMost`, more records than that throw {@link TooManyIndexRows} before one is read. */
  async scan(filter?: string, opts: { anyStore?: boolean; atMost?: number } = {}): Promise<IndexEntry[]> {
    const { atMost = Infinity } = opts;
    const { entries } = await scanKvEntries(this.o.kv, filter, { onConsumer: ({ num_pending }) => { if (num_pending > atMost) throw new TooManyIndexRows(num_pending, atMost); } });
    return entries.map((e) => this.entry(e, opts.anyStore === true));
  }

  /** The rows under `filter`: no marker and no refused value. */
  async live(filter?: string, opts?: { atMost?: number }): Promise<IndexEntry[]> {
    return (await this.scan(filter, opts)).filter((e) => e.operation === "PUT");
  }

  /** The latest message on exactly `key`, by a scan: for a connection that holds no keyed get. */
  async one(key: string, opts?: { anyStore?: boolean }): Promise<IndexEntry | undefined> {
    return (await this.scan(key, opts)).find((e) => e.key === key);
  }

  /** Write `row` on `key`. With `previousSeq` the key must still be at that revision (0: it never held
   *  a message). Returns the row's revision. A key that moved throws the broker's own CAS error. */
  put(key: string, row: object, opts: WriteOptions): Promise<number> {
    return this.o.tail.run(() => this.following((last) => this.send(key, opts, { row, last })));
  }

  /** Write `row` on a key that holds no row: never written, deleted, or refused. A row there throws the
   *  broker's own CAS error. */
  async create(key: string, row: object, guard: Guard): Promise<number> {
    const e = await this.get(key);
    return this.put(key, row, { guard, previousSeq: e === null || e.operation === "PUT" ? 0 : e.revision });
  }

  update(key: string, row: object, revision: number, guard: Guard): Promise<number> {
    return this.put(key, row, { guard, previousSeq: revision });
  }

  /** Write an empty row on `first` and then `row` on `key` with no other message between the two, so `first` stands
   *  when `row` lands. When another writer comes between them, both are written again. Returns both revisions. */
  putBehind(first: { key: string; guard: Guard }, key: string, row: object, opts: WriteOptions): Promise<{ first: number; row: number }> {
    return this.o.tail.run(() => this.following(async (last) => {
      const at = await this.send(first.key, { guard: first.guard }, { row: {}, last });
      return { first: at, row: await this.send(key, opts, { row, last: at }) };
    }));
  }

  /** Leave a deletion marker, which goes by itself after a day. With `previousSeq` the key must still be at that revision. */
  async delete(key: string, opts: WriteOptions): Promise<void> {
    await this.o.tail.run(() => this.send(key, opts));
  }

  /** {@link delete} the row of `key` at `revision`, if `only` still holds when the marker lands. `only` is asked before
   *  this write takes its turn, so a slow answer keeps no other write waiting. The marker lands only where the stream
   *  ended before that, and `only` is asked again when anything was written since. Without effect when `only` does not
   *  hold, the key has moved, or other writers never let it land. */
  async deleteIf(key: string, revision: number, only: () => Promise<boolean>, guard: Guard): Promise<void> {
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const last = await this.streamEnd();
      if (!(await only())) return;
      try {
        await this.o.tail.run(() => this.send(key, { guard, previousSeq: revision }, { last }));
        return;
      } catch (err) { if (!isCasLoss(err)) throw err; }
      if (await this.streamEnd() === last) return;
    }
  }

  /** Delete the row of `e` at its revision, and keep it in the deletion marker, so that it can be written back also
   *  after this process has ended. To every reader, an older one too, the key holds no row. This marker stays until
   *  the row is written back or {@link delete} replaces it. */
  async take(e: IndexEntry, guard: Guard): Promise<void> {
    await this.o.tail.run(() => this.following((last) => this.send(e.key, { guard, previousSeq: e.revision }, { row: { taken: e.json<object>() }, last, marker: true })));
  }

  /** Give a lifetime to every deletion marker that has none: one written before setup let markers expire here, or by
   *  an earlier version since. Any other is gone long before twice its lifetime, so a younger one is left to a later
   *  call. One that {@link take} left stays as it is. Reads the bucket's setting again, which setup may have changed
   *  under this service. Returns how many it wrote again. */
  async expireOldMarkers(now: number, guard: Guard): Promise<number> {
    const { jsm, kv, name, tail, markerTtlMs } = this.o;
    tail.markersExpire = (await jsm.streams.info(`KV_${name}`)).config.allow_msg_ttl === true;
    if (!tail.markersExpire) return 0;
    let written = 0;
    for (const e of (await scanKvEntries(kv)).entries) {
      if (e.operation === "PUT" || now - e.created.getTime() < 2 * markerTtlMs || this.taken(e) !== undefined) continue;
      try { await this.delete(e.key, { guard, previousSeq: e.revision }); written++; }
      catch (err) { if (!isCasLoss(err)) throw err; }
    }
    return written;
  }

  /** Publish one message on `key`, in this write's turn: `row`, or a deletion marker without one. With `last` it lands
   *  only where the stream ends there. A row always says so, since it names the sequence it lands at. */
  private async send(key: string, { guard, previousSeq }: WriteOptions, { row, last, marker = row === undefined }: { row?: object; last?: number; marker?: boolean } = {}): Promise<number> {
    const { js, tail, name, seal, at, markerTtlMs } = this.o;
    const h = headers();
    if (marker) h.set("KV-Operation", "DEL");
    try {
      const checked = guard();
      if (checked) await checked;
      const ack = await js.publish(`$KV.${name}.${key}`, row === undefined ? new Uint8Array(0) : seal.seal(at, key, last! + 1, row), {
        headers: h,
        ...(row === undefined && tail.markersExpire ? { ttl: `${Math.ceil(markerTtlMs / 1000)}s` } : {}),
        expect: {
          ...(last === undefined ? {} : { lastSequence: last }),
          ...(previousSeq === undefined ? {} : { lastSubjectSequence: previousSeq }),
        },
      });
      return tail.last = ack.seq;
    } catch (e) {
      // Whether it was stored may be open, so the next write reads the end again.
      if (!isCasLoss(e)) tail.last = undefined;
      throw e;
    }
  }

  /** Run `write` at the end of the stream, in its turn, and again when another writer moved the stream underneath it.
   *  When nothing moved, the refusal is about the key, and it is the caller's. */
  private async following<T>(write: (last: number) => Promise<T>): Promise<T> {
    const { tail, name } = this.o;
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      tail.last ??= await this.streamEnd();
      try { return await write(tail.last); }
      catch (e) {
        const last = tail.last;
        if (!isCasLoss(e)) throw e;
        tail.last = undefined;
        const end = await this.streamEnd();
        if (end === last) throw e;
        tail.last = end;
      }
    }
    throw new Error(`the artifact index stream KV_${name} kept moving underneath a write; retry`);
  }

  private async streamEnd(): Promise<number> {
    const { created, state } = await this.o.jsm.streams.info(`KV_${this.o.name}`);
    if (created !== this.o.at.made) throw new Error(`the artifact index stream KV_${this.o.name} was deleted and made again while this daemon served it; restart the delivery daemon`);
    return state.last_seq;
  }
}

/** The three buckets on one connection. */
export interface IndexSet { attach: IndexRows; possess: IndexRows; reserve: IndexRows }

/** Bind the three index buckets of `space` on `nc`. */
export async function openIndex(nc: NatsConnection, space: string, seal: IndexSeal, tails: IndexTails, markerTtlMs = ARTIFACT_INDEX_MARKER_TTL_MS): Promise<IndexSet> {
  const kvm = new Kvm(nc), js = jetstream(nc), jsm = await jetstreamManager(nc, { checkAPI: false });
  const bind = async (bucket: IndexBucket) => {
    const name = BUCKETS[bucket](space);
    const { created, config } = await jsm.streams.info(`KV_${name}`);
    tails[bucket].markersExpire = config.allow_msg_ttl === true;
    return new IndexRows({ kv: await kvm.open(name), js, jsm, at: { bucket, made: created }, name, tail: tails[bucket], seal, markerTtlMs });
  };
  return { attach: await bind("attach"), possess: await bind("possess"), reserve: await bind("reserve") };
}
