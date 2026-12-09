/**
 * Who wrote a frozen registration's spec (SPEC 13.1). Every re-registration of one endpoint can
 * write the same bytes, so the value cannot say whether the frozen op committed. A daemon-endpoint
 * registration therefore signs its own Phase-3 spec write with `Cotal-Registration-Op`, and a repair
 * that fences the spec, or the governance head, writes the same value pinned to the revision it read
 * with `Cotal-Repair-Fence`. Both name `<opId>:<freezeToken>`, where `freezeToken` is the freeze's own
 * revision, which no repair claim changes.
 *
 * The KV client takes no custom header, so these writes are JetStream publishes on the key's own
 * subject carrying the KV revision pin, and the header is read back with a leader message get.
 */
import { headers } from "@nats-io/nats-core";
import { Bucket } from "@nats-io/kv/internal";
import type { KV } from "@nats-io/kv";
import { EpEnvelopeError } from "./endpoint-envelope.js";
import { createRecordEntry, decodeRecordJson, isCasLoss, updateRecordEntry } from "./endpoint-records.js";
import { rawDigest } from "./canonical.js";

export const REGISTRATION_OP_HEADER = "Cotal-Registration-Op";
export const REPAIR_FENCE_HEADER = "Cotal-Repair-Fence";

const enc = new TextEncoder();

/** The latest entry of a spec key as a leader read sees it: absent, a delete marker or a value, each
 *  with its revision and the two attribution headers. */
export type FrozenSpecEntry =
  | { kind: "absent"; revision: 0 }
  | { kind: "deleted" | "put"; revision: number; value?: Uint8Array; registrationOp?: string; repairFence?: string };

function bucketOf(kv: KV, what: string): Bucket {
  if (!(kv instanceof Bucket)) throw new EpEnvelopeError("internal", `${what} needs the @nats-io/kv Bucket implementation to address its stream`);
  return kv;
}

/** The `<opId>:<freezeToken>` an attributed write names. */
export function opMark(opId: string, freezeToken: number): string {
  return `${opId}:${freezeToken}`;
}

/** The digest an attributed freeze records as `op.intent.specDigest`: over the exact record bytes. */
export function specIntentDigest(spec: unknown): string {
  return rawDigest(enc.encode(JSON.stringify(spec))).slice("sha256:".length);
}

/** Leader message get of `key`'s latest entry, headers included. A read failure throws. A KV that is
 *  not the client's Bucket (an in-memory test store) carries no headers, so it is read with `get`
 *  and every entry reads unattributed, which is what such a store's writes are. */
export async function readFrozenSpecEntry(kv: KV, key: string): Promise<FrozenSpecEntry> {
  if (!(kv instanceof Bucket)) return readPlainEntry(kv, key);
  const bucket = kv;
  let m;
  try {
    m = await bucket.jsm.streams.getMessage(bucket.stream, { last_by_subj: bucket.subjectForKey(key) });
  } catch (e) {
    if ((e as { code?: unknown }).code === 10037) return { kind: "absent", revision: 0 };
    throw new EpEnvelopeError("unavailable", `the frozen registration's spec read-back failed; the gate stays frozen (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
  }
  if (!m) return { kind: "absent", revision: 0 };
  const registrationOp = m.header?.get(REGISTRATION_OP_HEADER) || undefined;
  const repairFence = m.header?.get(REPAIR_FENCE_HEADER) || undefined;
  const kind = m.header?.get("KV-Operation") ? "deleted" : "put";
  return { kind, revision: m.seq, ...(kind === "put" ? { value: m.data } : {}),
    ...(registrationOp ? { registrationOp } : {}), ...(repairFence ? { repairFence } : {}) };
}

async function readPlainEntry(kv: KV, key: string): Promise<FrozenSpecEntry> {
  let e;
  try {
    e = await kv.get(key);
  } catch (err) {
    throw new EpEnvelopeError("unavailable", `the frozen registration's spec read-back failed; the gate stays frozen (SPEC 13.1): ${(err as Error)?.message ?? String(err)}`);
  }
  if (!e) return { kind: "absent", revision: 0 };
  return e.operation === "PUT" ? { kind: "put", revision: e.revision, value: e.value } : { kind: "deleted", revision: e.revision };
}

/** A revision-pinned write of `value` (or the exact `bytes`) on `key` carrying one attribution header.
 *  `expectedRevision` 0 pins absence, as `createRecordEntry` does. `deleteMarker` writes a KV delete
 *  marker instead of a value. A lost pin is a `conflict`; any other failure propagates. Returns the new revision. */
export async function publishAttributed(
  kv: KV,
  key: string,
  write: { value?: unknown; bytes?: Uint8Array; deleteMarker?: true; expectedRevision: number; header: typeof REGISTRATION_OP_HEADER | typeof REPAIR_FENCE_HEADER; mark: string },
): Promise<number> {
  const bucket = bucketOf(kv, "publishAttributed");
  const h = headers();
  h.set(write.header, write.mark);
  if (write.deleteMarker) h.set("KV-Operation", "DEL");
  const data = write.deleteMarker ? new Uint8Array() : write.bytes ?? enc.encode(JSON.stringify(write.value));
  try {
    const ack = await bucket.js.publish(bucket.subjectForKey(key, true), data, { headers: h, expect: { lastSubjectSequence: write.expectedRevision } });
    return ack.seq;
  } catch (e) {
    if (isCasLoss(e))
      throw new EpEnvelopeError("conflict", `the attributed write of ${key} at revision ${write.expectedRevision} lost its pin (SPEC 13.1)`);
    throw e;
  }
}

/** What a frozen registration's spec says about its op (SPEC 13.1). */
export type FrozenSpecOutcome =
  | { outcome: "committed"; revision: number; value: Uint8Array }
  | { outcome: "not-committed"; entry: FrozenSpecEntry }
  | { outcome: "fenced"; revision: number; deleted: boolean }
  | { outcome: "foreign"; revision: number; detail: string };

/** Decide whether the frozen op committed, from one leader read of its spec.
 *  - A spec entry carrying a repair fence is never a commit: this freeze's own fence is `fenced`,
 *    another freeze's fence past the gate is `foreign`.
 *  - An entry at or below the gate's revision, or a delete marker, is `not-committed`.
 *  - Past the gate, an attributed freeze commits only on its own registration header and intended
 *    digest; anything else is `foreign`. An unattributed freeze keeps the value-blind test. */
export async function readFrozenSpecOutcome(
  kv: KV,
  key: string,
  args: { registrationRevision: number; opId: string; opToken: number; specDigest?: string },
): Promise<FrozenSpecOutcome> {
  const entry = await readFrozenSpecEntry(kv, key);
  const mark = opMark(args.opId, args.opToken);
  if (entry.kind !== "absent" && entry.repairFence !== undefined) {
    if (entry.repairFence === mark) return { outcome: "fenced", revision: entry.revision, deleted: entry.kind === "deleted" };
    if (entry.revision > args.registrationRevision)
      return { outcome: "foreign", revision: entry.revision, detail: `a repair fence of another freeze (${entry.repairFence}) is past the gate's revision` };
    return { outcome: "not-committed", entry };
  }
  if (entry.kind !== "put" || entry.revision <= args.registrationRevision) return { outcome: "not-committed", entry };
  if (args.specDigest === undefined) return { outcome: "committed", revision: entry.revision, value: entry.value! };
  if (entry.registrationOp !== mark)
    return { outcome: "foreign", revision: entry.revision, detail: entry.registrationOp ? `it carries another op's header (${entry.registrationOp})` : "it carries no registration header" };
  if (rawDigest(entry.value!).slice("sha256:".length) !== args.specDigest)
    return { outcome: "foreign", revision: entry.revision, detail: "its value is not the frozen intent" };
  return { outcome: "committed", revision: entry.revision, value: entry.value! };
}

/** A registration's Phase-3 spec write, pinned to the entry it read (`prior`, absent → 0). An
 *  attributed registration signs it with its own `Cotal-Registration-Op`; any other writes the plain
 *  record, as before. */
export async function writeRegistrationSpec(
  kv: KV,
  key: string,
  spec: unknown,
  prior: { revision: number } | null | undefined,
  mark: string | undefined,
): Promise<number> {
  if (mark !== undefined) return publishAttributed(kv, key, { value: spec, expectedRevision: prior?.revision ?? 0, header: REGISTRATION_OP_HEADER, mark });
  return prior ? updateRecordEntry(kv, key, spec, prior.revision) : createRecordEntry(kv, key, spec);
}

/** Classify a lost spec-write ack. Sole writer under the freeze: proposed bytes at a revision past the
 *  pre-write snapshot, carrying no repair fence (and, for an attributed write, this op's own header),
 *  mean this write committed. Anything else stays frozen. */
export async function recoverCommittedSpecWrite(
  kv: KV,
  key: string,
  proposed: unknown,
  prior: { revision: number } | null | undefined,
  cause: unknown,
  mark?: string,
): Promise<number> {
  const fail = (extra: string): never => {
    throw new EpEnvelopeError(
      "unavailable",
      `the re-registration spec-write outcome is ambiguous (it may have committed); the gate is left frozen for reconciliation, never reopened at the old coordinate (SPEC 13.1): ${(cause as Error)?.message ?? String(cause)}${extra}`,
    );
  };
  let again: FrozenSpecEntry;
  try {
    again = await readFrozenSpecEntry(kv, key);
  } catch (e) {
    return fail(`; spec read-back failed: ${(e as Error)?.message ?? String(e)}`);
  }
  if (again.kind !== "put" || (prior && again.revision === prior.revision)) return fail("; spec read-back shows the write did not commit");
  if (again.repairFence !== undefined) return fail("; spec read-back carries a repair fence, so this write did not commit");
  if (mark !== undefined && again.registrationOp !== mark) return fail("; spec read-back was not written by this registration");
  let got: unknown;
  try {
    got = decodeRecordJson(again.value!, key);
  } catch (e) {
    return fail(`; spec read-back is garbled: ${(e as Error)?.message ?? String(e)}`);
  }
  if (JSON.stringify(got) !== JSON.stringify(proposed)) return fail("; spec read-back does not match the proposed registration");
  return again.revision;
}
