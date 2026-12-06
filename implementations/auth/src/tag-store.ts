import { createHash, randomUUID } from "node:crypto";
import { isCasLoss, parseAgentUid } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  assertTagPlacement, bindTagStore, isTagSuccessor, readTagHead, readTagMessage,
  tagAppendFits, tagAppendHeaders, tagEncoder, isTagAttemptId, type BoundTagStore, type TagHeadMessage, type TagStorePin,
} from "./tag-store-broker.js";
import { MAX_TAGS_PER_OWNER, storedTerminal, type TagHead, type TagStored } from "./tag-store-head.js";
import {
  parseTag, parseTagObjectKey, parseTagOwner, parseTagWriter, positiveInteger, sameTagObject, sameTagOwner,
  type TagAssignment, type TagAuditEntry, type VerifiedRetiredTagWriter, type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter,
} from "./tag-store-records.js";

export { initializeTagStore, type TagStorePin, type VerifiedFirstTagProvisioning } from "./tag-store-broker.js";

declare const storeBrand: unique symbol;
export type TagStore = { readonly [storeBrand]: true };
const bindings = new WeakMap<TagStore, BoundTagStore>();

type FixtureTimeMs = number;

export type TagWrite = {
  op: "add" | "remove" | "set";
  object: VerifiedTagObject;
  owner: VerifiedTagOwner;
  writer: VerifiedTagWriter;
  tag: string;
  /** Private fixture or internal time sampled before publish; never broker commit time. */
  fixtureTimeMs: FixtureTimeMs;
  operationRef: string;
  expectedRevision: number;
  /** Authority proof that this exact permanent writer ID was retired at the decision cut. */
  retiredWriter?: VerifiedRetiredTagWriter;
};

export type TagWriteResult =
  | TagStored
  | { status: "unchanged"; revision: number; assignment: TagAssignment | null; removed: TagAssignment[] }
  | { status: "refused"; reason: "stale-revision" | "tag-owner-quota" | "tag-store-capacity" | "tag-store-sequence-exhausted"; revision: number }
  | { status: "cas-lost" }
  | { status: "unknown"; attempt: TagAttempt };

declare const attemptBrand: unique symbol;
export type TagAttempt = Readonly<{
  readonly [attemptBrand]: true;
  pin: TagStorePin;
  operationRef: string;
  attemptId: string;
  intendedDigest: string;
  previous: Readonly<{ seq: number; revision: number; attemptId: string; digest: string }>;
}>;

function requireBinding(store: TagStore): BoundTagStore {
  const binding = bindings.get(store);
  if (!binding) throw new Error("tag-store-binding: expected a bound tag store");
  return binding;
}

export async function openTagStore(nc: NatsConnection, space: string, pin: TagStorePin, user: string): Promise<TagStore> {
  const bound = await bindTagStore(nc, space, pin, { user, account: pin?.account });
  const store = {} as TagStore;
  bindings.set(store, bound);
  return store;
}

export async function readObjectTags(store: TagStore, verifiedObject: VerifiedTagObject): Promise<{ revision: number; assignments: TagAssignment[] }> {
  const object = parseTagObjectKey(verifiedObject);
  const bound = requireBinding(store);
  const { head } = await readTagHead(bound);
  await assertTagPlacement(bound);
  return { revision: head.revision, assignments: head.assignments.filter(assignment => sameTagObject(assignment.object, object)) };
}

const digest = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");

// Search only the prefix under the observed CAS. A concurrent append either wins after that prefix or loses the same CAS.
async function findTerminal(bound: BoundTagStore, current: TagHeadMessage, operationRef: string): Promise<TagStored | null> {
  for (;;) {
    const change = current.head.change;
    if (change?.operationRef === operationRef) return storedTerminal(current.head, change);
    if (current.message.seq === 1) {
      if (current.head.revision !== 0 || current.attemptId !== bound.pin.incarnation)
        throw new Error("tag-store-incarnation: invalid first head");
      return null;
    }
    const previous = await readTagMessage(bound, { seq: current.message.seq - 1 });
    if (!previous || !isTagSuccessor(bound, previous, current))
      throw new Error("tag-store-history: missing or invalid decision predecessor");
    current = previous;
  }
}

export async function readTagTerminal(store: TagStore, operationRef: string): Promise<TagStored | null> {
  const bound = requireBinding(store);
  await assertTagPlacement(bound);
  const terminal = await findTerminal(bound, await readTagHead(bound), operationRef);
  await assertTagPlacement(bound);
  return terminal;
}

function prepareWrite(input: TagWrite) {
  const { op, expectedRevision, fixtureTimeMs, operationRef } = input;
  if (op !== "add" && op !== "remove" && op !== "set") throw new Error("tag-operation: expected add, remove or set");
  if (expectedRevision !== 0 && !positiveInteger(expectedRevision)) throw new Error("tag-revision: expected a nonnegative safe integer");
  if (!positiveInteger(fixtureTimeMs)) throw new Error("tag-time: expected positive Unix milliseconds");
  if (typeof operationRef !== "string") throw new Error("tag-operation-reference: expected an opaque string");
  const tag = parseTag(input.tag), object = parseTagObjectKey(input.object);
  const owner = parseTagOwner(input.owner), writer = parseTagWriter(input.writer);
  if (op !== "remove" && writer.kind === "person" && !sameTagOwner(owner, writer.id))
    throw new Error("tag-owner: the person writer must own the assignment");
  const categoryEnd = tag.indexOf(":");
  if (op === "set" && categoryEnd === -1) throw new Error("tag-set-requires-value: expected category:value");
  const retiredWriter = input.retiredWriter === undefined ? undefined : parseAgentUid(input.retiredWriter);
  if (writer.kind === "agent" && writer.agentUid === retiredWriter) throw new Error("tag-writer: a retired writer cannot be the live writer");
  return { op, expectedRevision, fixtureTimeMs, operationRef, tag, object, owner, writer, categoryEnd, retiredWriter };
}

function propose(head: TagHead, input: ReturnType<typeof prepareWrite>) {
  const { op, tag, object, owner, writer, fixtureTimeMs, retiredWriter, categoryEnd } = input;
  const owned = head.assignments.filter(a => sameTagObject(a.object, object) && sameTagOwner(a.writerOwner, owner));
  const existing = owned.find(a => a.tag === tag);
  const replace = existing?.addedBy.kind === "agent" && existing.addedBy.agentUid === retiredWriter;
  const desired: TagAssignment | null = op === "remove" ? null : existing && !replace ? existing : {
    v: 1, object, tag, writerOwner: owner, addedBy: writer, addedAt: existing?.addedAt ?? fixtureTimeMs,
  };
  const category = tag.slice(0, categoryEnd + 1);
  const removed = owned.filter(a => op === "remove" ? a === existing : op === "set" && a !== existing && a.tag.startsWith(category))
    .sort((a, b) => a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
  return { desired, removed, existing, ownerCount: owned.length - removed.length + (desired !== null && !existing ? 1 : 0) };
}

function nextHead(head: TagHead, input: ReturnType<typeof prepareWrite>, plan: ReturnType<typeof propose>): TagHead {
  const { desired, removed, existing } = plan;
  const { writer, fixtureTimeMs: at } = input;
  let auditSeq = head.auditSeq;
  const entries: TagAuditEntry[] = removed.map(before => ({ v: 1, seq: ++auditSeq, op: "remove", writer, at, before, after: null }));
  if (desired !== null && desired !== existing)
    entries.push({ v: 1, seq: ++auditSeq, op: "write", writer, at, before: existing ?? null, after: desired });
  const removedSet = new Set(removed);
  const assignments = head.assignments.filter(a => !removedSet.has(a)).map(a => a === existing && desired !== null ? desired : a);
  if (desired !== null && !existing) assignments.push(desired);
  const terminal = { status: "stored" as const, assignmentIndex: desired === null ? null : assignments.indexOf(desired) };
  return { v: 2, revision: head.revision + 1, auditSeq, assignments, change: { operationRef: input.operationRef, entries, terminal } };
}

/** An unknown outcome is resolved by its attempt, never by submitting it again. */
export async function writeTag(store: TagStore, request: TagWrite): Promise<TagWriteResult> {
  const input = prepareWrite(request);
  const bound = requireBinding(store);
  await assertTagPlacement(bound);
  const current = await readTagHead(bound);
  const { head, message, attemptId: previousId } = current;
  const replay = await findTerminal(bound, current, input.operationRef);
  await assertTagPlacement(bound);
  if (replay !== null) return replay;
  if (head.revision !== input.expectedRevision) return { status: "refused", reason: "stale-revision", revision: head.revision };
  const plan = propose(head, input);
  const { desired, removed, existing, ownerCount } = plan;
  if (!removed.length && (desired === null || desired === existing))
    return { status: "unchanged", revision: head.revision, assignment: desired, removed };
  if (ownerCount > MAX_TAGS_PER_OWNER) return { status: "refused", reason: "tag-owner-quota", revision: head.revision };
  const next = nextHead(head, input, plan);
  if (!positiveInteger(next.revision) || !positiveInteger(next.auditSeq) || !positiveInteger(message.seq + 1))
    return { status: "refused", reason: "tag-store-sequence-exhausted", revision: head.revision };
  const body = tagEncoder.encode(JSON.stringify(next)), attemptId = randomUUID();
  const h = tagAppendHeaders(bound.pin.stream, attemptId, message.seq, previousId);
  if (!tagAppendFits(bound, body, h)) return { status: "refused", reason: "tag-store-capacity", revision: head.revision };
  const attempt = {
    pin: Object.freeze({ ...bound.pin }), operationRef: input.operationRef, attemptId, intendedDigest: digest(body),
    previous: Object.freeze({ seq: message.seq, revision: head.revision, attemptId: previousId, digest: digest(message.data) }),
  };
  let ack;
  try {
    ack = await bound.jsm.jetstream().publish(bound.subject, body, { headers: h, retries: 1 });
  } catch (error) {
    if (isCasLoss(error)) {
      await assertTagPlacement(bound);
      return { status: "cas-lost" };
    }
    // JetStream rejects these before it writes the record. Other errors may have lost the ack.
    const code = (error as { code?: unknown })?.code;
    if (code === 10002 || code === 10023 || code === 10054)
      return { status: "refused", reason: "tag-store-capacity", revision: head.revision };
  }
  if (ack && !ack.duplicate && ack.stream === bound.pin.stream && ack.seq === message.seq + 1) {
    const samePlacement = await assertTagPlacement(bound).then(() => true, () => false);
    if (samePlacement) return storedTerminal(next, next.change!);
  }
  return { status: "unknown", attempt: Object.freeze(attempt) as TagAttempt };
}

/** A verified different successor fences only this append. The original owner must revalidate before a new CAS. */
export async function resolveTagAttempt(store: TagStore, attempt: TagAttempt): Promise<
  { status: "committed"; terminal: TagStored } | { status: "cas-lost" } | { status: "unresolved" }
> {
  const bound = requireBinding(store), { pin } = bound;
  const unresolved = { status: "unresolved" } as const;
  if (attempt?.pin?.account !== pin.account || attempt.pin.stream !== pin.stream || attempt.pin.created !== pin.created
    || attempt.pin.incarnation !== pin.incarnation || !isTagAttemptId(attempt.attemptId) || !isTagAttemptId(attempt.previous?.attemptId)
    || !positiveInteger(attempt.previous.seq) || !positiveInteger(attempt.previous.seq + 1)
    || typeof attempt.operationRef !== "string" || !/^[0-9a-f]{64}$/.test(attempt.intendedDigest)) return unresolved;
  try {
    await assertTagPlacement(bound);
    const previous = await readTagMessage(bound, { seq: attempt.previous.seq });
    if (!previous || previous.message.seq !== attempt.previous.seq || previous.head.revision !== attempt.previous.revision
      || previous.attemptId !== attempt.previous.attemptId || digest(previous.message.data) !== attempt.previous.digest) return unresolved;
    const successor = await readTagMessage(bound, { seq: attempt.previous.seq + 1 });
    await assertTagPlacement(bound);
    if (!successor || !isTagSuccessor(bound, previous, successor)) return unresolved;
    if (successor.attemptId !== attempt.attemptId) return { status: "cas-lost" };
    const { head, message } = successor;
    if (head.revision !== previous.head.revision + 1 || head.change?.operationRef !== attempt.operationRef
      || digest(message.data) !== attempt.intendedDigest) return unresolved;
    return { status: "committed", terminal: storedTerminal(head, head.change) };
  } catch {
    return unresolved;
  }
}
