/**
 * One Manager instance's `prepare-dir` job records in the space's job bucket. Keys start with the
 * instance id, and the broker refuses this instance's credential any other instance's keys. A job's
 * first write is a create that loses to an existing key, and every later write is a compare-and-set
 * on the revision it read, so two requests with one key never start two jobs. Every read parses the
 * stored record; a malformed one throws. Each operation opens its own connection, because the
 * credential that holds the grant is short-lived and a job can outlast it.
 */
import { isAbsolute } from "node:path";
import { isCasLoss, prepareDirBucket } from "@cotal-ai/core";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { parsePrepareDirJobRecord, prepareDirJobKey, prepareDirLeftKey, type PrepareDirJobRecord } from "./prepare-dir-record.js";

/** A stored job record and the revision a later update must name. */
export interface StoredPrepareDirJob {
  record: PrepareDirJobRecord;
  revision: number;
}

/** Runs `fn` on a connection whose credential holds this instance's rows on the job bucket. */
export type JobBucketConnection = <T>(fn: (nc: NatsConnection) => Promise<T>) => Promise<T>;

const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

export class PrepareDirStore {
  private constructor(private readonly connection: JobBucketConnection, private readonly bucket: string, private readonly instanceId: string) {}

  /** Binds to the bucket without creating it; provisioning creates it. */
  static open(connection: JobBucketConnection, space: string, instanceId: string): PrepareDirStore {
    return new PrepareDirStore(connection, prepareDirBucket(space), instanceId);
  }

  private withKv<T>(fn: (kv: KV) => Promise<T>): Promise<T> {
    return this.connection(async (nc) => fn(await new Kvm(nc).open(this.bucket, { allow_direct: true })));
  }

  /** Writes a new job's first record. Returns its revision, or `null` when the key already holds one. */
  async create(record: PrepareDirJobRecord): Promise<number | null> {
    return this.write(this.keyOf(record), record, 0);
  }

  /** Replaces a job's record. Returns the new revision, or `null` when the stored revision is not
   *  `revision`. */
  async update(record: PrepareDirJobRecord, revision: number): Promise<number | null> {
    if (!Number.isSafeInteger(revision) || revision <= 0) throw new Error("a job update names the revision it read");
    return this.write(this.keyOf(record), record, revision);
  }

  async read(callerKey: string, requestKey: string): Promise<StoredPrepareDirJob | undefined> {
    const key = prepareDirJobKey(this.instanceId, callerKey, requestKey);
    const entry = await this.withKv((kv) => kv.get(key));
    return entry ? jobOf(key, storedValue(key, entry), entry.revision) : undefined;
  }

  /** Every job record this instance holds, for restart recovery. */
  async list(): Promise<StoredPrepareDirJob[]> {
    return this.withKv(async (kv) => {
      const keys: string[] = [];
      for await (const key of await kv.keys(`${this.instanceId}.>`)) if (key.split(".")[1] !== "left") keys.push(key);
      const jobs: StoredPrepareDirJob[] = [];
      for (const key of keys) {
        const entry = await kv.get(key);
        if (entry) jobs.push(jobOf(key, storedValue(key, entry), entry.revision));
      }
      return jobs;
    });
  }

  /** Records that a failed job left `path` behind. Later requests for it are refused. */
  async markLeft(path: string): Promise<void> {
    if (!isAbsolute(path)) throw new Error("a left folder is an absolute path");
    await this.withKv((kv) => kv.put(prepareDirLeftKey(this.instanceId, path), encode({ v: 1, path })));
  }

  async isLeft(path: string): Promise<boolean> {
    const key = prepareDirLeftKey(this.instanceId, path);
    const entry = await this.withKv((kv) => kv.get(key));
    if (!entry) return false;
    const marker = storedValue(key, entry);
    if (!isLeftMarker(marker) || marker.path !== path) throw new TypeError(`Expected a closed v1 left-folder marker under ${key}.`);
    return true;
  }

  private keyOf(record: PrepareDirJobRecord): string {
    parsePrepareDirJobRecord(JSON.parse(JSON.stringify(record)));
    if (record.instanceId !== this.instanceId) throw new Error("a job record names another Manager instance");
    return prepareDirJobKey(record.instanceId, record.callerKey, record.requestKey);
  }

  private async write(key: string, record: PrepareDirJobRecord, previousSeq: number): Promise<number | null> {
    try {
      return await this.withKv((kv) => kv.put(key, encode(record), { previousSeq }));
    } catch (error) {
      if (isCasLoss(error)) return null;
      throw error;
    }
  }
}

/** Nothing deletes a key in this bucket; only the bucket's age limit removes one. A deletion marker
 *  is therefore not an absence. */
function storedValue(key: string, entry: KvEntry): unknown {
  if (entry.operation !== "PUT") throw new TypeError(`Expected a stored value under ${key}, found a ${entry.operation} marker.`);
  return entry.json();
}

function jobOf(key: string, raw: unknown, revision: number): StoredPrepareDirJob {
  const record = parsePrepareDirJobRecord(raw);
  if (prepareDirJobKey(record.instanceId, record.callerKey, record.requestKey) !== key)
    throw new TypeError(`Expected the job record under ${key} to name that key.`);
  return { record, revision };
}

function isLeftMarker(raw: unknown): raw is { v: 1; path: string } {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 2
    && (raw as { v?: unknown }).v === 1 && typeof (raw as { path?: unknown }).path === "string";
}
