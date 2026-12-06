import { createHash, randomUUID } from "node:crypto";
import { isCasLoss } from "@cotal-ai/core";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  assertTagPlacement, bindTagStore, isTagSuccessor, readTagHead, readTagMessage,
  tagAppendHeaders, isTagAttemptId, type BoundTagStore, type TagHeadMessage, type TagStorePin,
} from "./tag-store-broker.js";
import { storedTerminal, type TagStored } from "./tag-store-head.js";
import { prepareTagWrite, proposeTagHead, type TagMutationInput } from "./tag-store-proposal.js";
import { parseTagObjectKey, positiveInteger, sameTagObject, type TagAssignment, type VerifiedTagObject } from "./tag-store-records.js";

export { initializeTagStore, type TagStorePin, type VerifiedFirstTagProvisioning } from "./tag-store-broker.js";

declare const storeBrand: unique symbol;
export type TagStore = { readonly [storeBrand]: true };
const bindings = new WeakMap<TagStore, BoundTagStore>();

export type TagWrite = TagMutationInput & { expectedRevision: number };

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

/** An unknown outcome is resolved by its attempt, never by submitting it again. */
export async function writeTag(store: TagStore, request: TagWrite): Promise<TagWriteResult> {
  const { expectedRevision } = request;
  if (expectedRevision !== 0 && !positiveInteger(expectedRevision)) throw new Error("tag-revision: expected a nonnegative safe integer");
  const input = prepareTagWrite(request);
  const bound = requireBinding(store);
  await assertTagPlacement(bound);
  const current = await readTagHead(bound);
  const { head, message, attemptId: previousId } = current;
  const replay = await findTerminal(bound, current, input.operationRef);
  await assertTagPlacement(bound);
  if (replay !== null) return replay;
  const attemptId = randomUUID();
  const h = tagAppendHeaders(bound.pin.stream, attemptId, message.seq, previousId);
  const proposal = proposeTagHead(head, input, expectedRevision, message.seq + 1, bound.limits, Buffer.byteLength(h.toString()));
  if (proposal.status !== "stored") return proposal;
  const { head: next, body } = proposal;
  const attempt = {
    pin: Object.freeze({ ...bound.pin }), operationRef: input.operationRef, attemptId, intendedDigest: digest(body),
    previous: Object.freeze({ seq: message.seq, revision: head.revision, attemptId: previousId, digest: digest(message.data) }),
  };
  let ack;
  try {
    ack = await bound.jsm.jetstream().publish(bound.limits.subject, body, { headers: h, retries: 1 });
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
