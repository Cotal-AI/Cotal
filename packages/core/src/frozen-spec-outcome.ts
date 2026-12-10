/**
 * Who wrote a frozen registration's spec (SPEC 13.1). Every re-registration of one endpoint can
 * write the same bytes, so the value cannot say whether the frozen op committed. A daemon-endpoint
 * registration therefore signs its own Phase-3 spec write with `Cotal-Registration-Op`, and a repair
 * that fences the spec, or the governance head, writes the same value pinned to the revision it read
 * with `Cotal-Repair-Fence`. Both name `<opId>:<freezeToken>`, where `freezeToken` is the freeze's own
 * revision, which no repair claim changes.
 *
 * The KV client takes no custom header, so these writes are JetStream publishes on the key's own
 * subject carrying the KV revision pin, and the header is read back with a leader message get. Both
 * go through a {@link SpecStream} the caller passes in, as `readSvcRecordLeader` reads through an explicit
 * `JetStreamManager`.
 *
 * A caller whose frozen op is not attributed may pass none: it reads the KV value as before. That
 * read carries no headers and needs none. No unattributed op writes a header, and a fence is always
 * followed by a reopen at its own revision, so a later unattributed freeze never sees a fenced entry
 * past its gate.
 */
import { headers } from "@nats-io/nats-core";
import type { JetStreamManager } from "@nats-io/jetstream";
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

/** The records stream a frozen registration's spec lives on: the leader-read and publish handle,
 *  and the records bucket's name. */
export interface SpecStream {
  jsm: JetStreamManager;
  bucket: string;
}

const subjectOf = (stream: SpecStream, key: string): string => `$KV.${stream.bucket}.${key}`;

/** Refuse an attributed read or write that was given no stream. */
function needStream(stream: SpecStream | undefined, what: string): SpecStream {
  if (!stream) throw new EpEnvelopeError("internal", `${what} of an attributed registration needs the records stream; nothing was read or written (SPEC 13.1)`);
  return stream;
}

/** The `<opId>:<freezeToken>` an attributed write names. */
export function opMark(opId: string, freezeToken: number): string {
  return `${opId}:${freezeToken}`;
}

/** The digest an attributed freeze records as `op.intent.specDigest`: over the exact record bytes. */
export function specIntentDigest(spec: unknown): string {
  return rawDigest(enc.encode(JSON.stringify(spec))).slice("sha256:".length);
}

/** The latest entry of `key`: a leader message get with headers through `stream`, or without one the
 *  KV value as before (see the module comment). A read failure throws. */
export async function readFrozenSpecEntry(kv: KV, key: string, stream?: SpecStream): Promise<FrozenSpecEntry> {
  const failed = (e: unknown) => new EpEnvelopeError("unavailable", `the frozen registration's spec read-back failed; the gate stays frozen (SPEC 13.1): ${(e as Error)?.message ?? String(e)}`);
  if (!stream) {
    let e;
    try { e = await kv.get(key); } catch (err) { throw failed(err); }
    if (!e) return { kind: "absent", revision: 0 };
    return e.operation === "PUT" ? { kind: "put", revision: e.revision, value: e.value } : { kind: "deleted", revision: e.revision };
  }
  let m;
  try {
    m = await stream.jsm.streams.getMessage(`KV_${stream.bucket}`, { last_by_subj: subjectOf(stream, key) });
  } catch (e) {
    if ((e as { code?: unknown }).code === 10037) return { kind: "absent", revision: 0 };
    throw failed(e);
  }
  if (!m) return { kind: "absent", revision: 0 };
  const registrationOp = m.header?.get(REGISTRATION_OP_HEADER) || undefined;
  const repairFence = m.header?.get(REPAIR_FENCE_HEADER) || undefined;
  const kind = m.header?.get("KV-Operation") ? "deleted" : "put";
  return { kind, revision: m.seq, ...(kind === "put" ? { value: m.data } : {}),
    ...(registrationOp ? { registrationOp } : {}), ...(repairFence ? { repairFence } : {}) };
}

/** A revision-pinned write of `value` (or the exact `bytes`) on `key` carrying one attribution header.
 *  `expectedRevision` 0 pins absence, as `createRecordEntry` does. `deleteMarker` writes a KV delete
 *  marker instead of a value. A lost pin is a `conflict`; any other failure propagates. Returns the new revision. */
export async function publishAttributed(
  stream: SpecStream,
  key: string,
  write: { value?: unknown; bytes?: Uint8Array; deleteMarker?: true; expectedRevision: number; header: typeof REGISTRATION_OP_HEADER | typeof REPAIR_FENCE_HEADER; mark: string },
): Promise<number> {
  const h = headers();
  h.set(write.header, write.mark);
  if (write.deleteMarker) h.set("KV-Operation", "DEL");
  const data = write.deleteMarker ? new Uint8Array() : write.bytes ?? enc.encode(JSON.stringify(write.value));
  try {
    const ack = await stream.jsm.jetstream().publish(subjectOf(stream, key), data, { headers: h, expect: { lastSubjectSequence: write.expectedRevision } });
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
  args: { registrationRevision: number; opId: string; opToken: number; specDigest?: string; stream?: SpecStream },
): Promise<FrozenSpecOutcome> {
  const entry = await readFrozenSpecEntry(kv, key, args.specDigest === undefined ? args.stream : needStream(args.stream, "the spec read"));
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
  stream?: SpecStream,
): Promise<number> {
  if (mark !== undefined) return publishAttributed(needStream(stream, "the spec write"), key, { value: spec, expectedRevision: prior?.revision ?? 0, header: REGISTRATION_OP_HEADER, mark });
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
  stream?: SpecStream,
): Promise<number> {
  const fail = (extra: string): never => {
    throw new EpEnvelopeError(
      "unavailable",
      `the re-registration spec-write outcome is ambiguous (it may have committed); the gate is left frozen for reconciliation, never reopened at the old coordinate (SPEC 13.1): ${(cause as Error)?.message ?? String(cause)}${extra}`,
    );
  };
  let again: FrozenSpecEntry;
  try {
    again = await readFrozenSpecEntry(kv, key, mark === undefined ? stream : needStream(stream, "the spec read-back"));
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
