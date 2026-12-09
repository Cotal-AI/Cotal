/**
 * Give an in-memory KV fake the shape of the `@nats-io/kv` Bucket a real store is, so the code under test
 * runs its real Bucket path. A frozen registration's spec is read with a leader message get
 * (`jsm.streams.getMessage` with `last_by_subj`); this answers it from the fake's own `get`, so a fake
 * that faults its reads keeps doing so. The fakes write no attributed spec, so the read never carries
 * an attribution header.
 */
import { Bucket } from "@nats-io/kv/internal";
import type { KV } from "@nats-io/kv";

type Entry = { value: Uint8Array; revision: number; operation: "PUT" | "DEL" | "PURGE" } | null | undefined;

export function asBucket<T extends object>(fake: T, bucket = "mem-kv"): T & KV {
  const prefix = `$KV.${bucket}.`;
  const get = (fake as { get: (k: string) => Promise<Entry> }).get.bind(fake);
  const extra = {
    bucket,
    stream: `KV_${bucket}`,
    subjectForKey: (key: string) => `${prefix}${key}`,
    jsm: {
      ...((fake as { jsm?: object }).jsm ?? {}),
      streams: {
        getMessage: async (_stream: string, q: { last_by_subj: string }) => {
          const e = await get(q.last_by_subj.slice(prefix.length));
          if (!e) throw Object.assign(new Error("no message found"), { code: 10037 });
          const op = e.operation;
          return { seq: e.revision, data: e.value, header: { get: (k: string) => (k === "KV-Operation" && op !== "PUT" ? op : "") } };
        },
      },
    },
  };
  return Object.assign(Object.create(Bucket.prototype) as object, fake, extra) as T & KV;
}
