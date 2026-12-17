import { parseAgentUid } from "@cotal-ai/core";
import { encodeTagHead, MAX_TAGS_PER_OWNER, tagRecordFits, type TagHead, type TagRecordLimits } from "./tag-store-head.js";
import {
  parseTag, parseTagObjectKey, parseTagOwner, parseTagWriter, positiveInteger, sameTagObject, sameTagOwner,
  type TagAssignment, type TagAuditEntry, type VerifiedRetiredTagWriter, type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter,
} from "./tag-store-records.js";

export type TagMutationInput = {
  op: "add" | "remove" | "set";
  object: VerifiedTagObject;
  owner: VerifiedTagOwner;
  writer: VerifiedTagWriter;
  tag: string;
  /** Private fixture or internal time sampled before publish; never broker commit time. */
  fixtureTimeMs: number;
  operationRef: string;
  /** Authority proof that this exact permanent writer ID was retired at the decision cut. */
  retiredWriter?: VerifiedRetiredTagWriter;
};

type PreparedTagWrite = Readonly<ReturnType<typeof prepareTagWrite>>;
type MutationResult = { assignment: TagAssignment | null; removed: TagAssignment[] };
type MutationRefusal = { status: "refused"; reason: "tag-owner-quota" | "tag-store-sequence-exhausted" };
type TagMutationProposal =
  | ({ status: "stored"; assignments: TagAssignment[]; auditSeq: number;
      change: { operationRef: string; entries: TagAuditEntry[] } } & MutationResult)
  | ({ status: "unchanged" } & MutationResult)
  | MutationRefusal;

type TagHeadProposal =
  | { status: "stored"; head: TagHead; body: Uint8Array }
  | (Extract<TagMutationProposal, { status: "unchanged" }> & { revision: number })
  | { status: "refused"; reason: MutationRefusal["reason"] | "stale-revision" | "tag-store-capacity"; revision: number };

/** Validate the shape of preverified inputs; this does not establish authority at a decision cut. */
export function prepareTagWrite(input: TagMutationInput) {
  const { op, fixtureTimeMs, operationRef } = input;
  if (op !== "add" && op !== "remove" && op !== "set") throw new Error("tag-operation: expected add, remove or set");
  if (!positiveInteger(fixtureTimeMs)) throw new Error("tag-time: expected positive Unix milliseconds");
  if (typeof operationRef !== "string") throw new Error("tag-operation-reference: expected an opaque string");
  const tag = parseTag(input.tag), object = parseTagObjectKey(input.object);
  const owner = parseTagOwner(input.owner), writer = parseTagWriter(input.writer);
  if (op !== "remove" && writer.kind === "person" && !sameTagOwner(owner, writer.id))
    throw new Error("tag-owner: the person writer must own the assignment");
  const categoryEnd = tag.indexOf(":");
  if (op === "set" && categoryEnd === -1) throw new Error("tag-set-requires-value: expected category:value");
  const retiredWriter = input.retiredWriter === undefined ? undefined : parseAgentUid(input.retiredWriter);
  if (retiredWriter !== undefined && writer.kind === "agent" && writer.id === retiredWriter) throw new Error("tag-writer: a retired writer cannot be the live writer");
  return { op, fixtureTimeMs, operationRef, tag, object, owner, writer, categoryEnd, retiredWriter } as const;
}

/** Plan an edit over a validated assignment projection, without choosing any log or policy position. */
export function proposeTagMutation(current: readonly TagAssignment[], auditSeq: number, input: PreparedTagWrite): TagMutationProposal {
  if (auditSeq !== 0 && !positiveInteger(auditSeq)) throw new Error("tag-audit-sequence: expected a nonnegative safe integer");
  const { op, tag, object, owner, writer, fixtureTimeMs: at, retiredWriter, categoryEnd, operationRef } = input;
  const owned = current.filter(a => sameTagObject(a.object, object) && sameTagOwner(a.writerOwner, owner));
  const existing = owned.find(a => a.tag === tag);
  const replace = retiredWriter !== undefined && existing?.addedBy.kind === "agent" && existing.addedBy.id === retiredWriter;
  const assignment: TagAssignment | null = op === "remove" ? null : existing && !replace ? existing : {
    v: 1, object, tag, writerOwner: owner, addedBy: writer, addedAt: existing?.addedAt ?? at,
  };
  const category = tag.slice(0, categoryEnd + 1);
  // Tags are ASCII, so string order is byte order.
  const removed = owned.filter(a => op === "remove" ? a === existing : op === "set" && a !== existing && a.tag.startsWith(category))
    .sort((a, b) => a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
  const writes = assignment !== null && assignment !== existing;
  if (!removed.length && !writes) return { status: "unchanged", assignment, removed };
  const creates = assignment !== null && !existing;
  if (owned.length - removed.length + Number(creates) > MAX_TAGS_PER_OWNER) return { status: "refused", reason: "tag-owner-quota" };
  if (!positiveInteger(auditSeq + removed.length + Number(writes))) return { status: "refused", reason: "tag-store-sequence-exhausted" };

  const entries: TagAuditEntry[] = removed.map(before => ({ v: 1, seq: ++auditSeq, op: "remove", writer, at, before, after: null }));
  if (writes) entries.push({ v: 1, seq: ++auditSeq, op: "write", writer, at, before: existing ?? null, after: assignment });
  const removedSet = new Set(removed);
  const assignments = current.filter(a => !removedSet.has(a)).map(a => a === existing && assignment !== null ? assignment : a);
  if (creates) assignments.push(assignment);
  return { status: "stored", assignment, removed, assignments, auditSeq, change: { operationRef, entries } };
}

/** Adapt a proposal to the donor's numeric revision, v2 record and single-append byte limits. */
export function proposeTagHead(
  head: TagHead, input: PreparedTagWrite, expectedRevision: number, nextPhysicalSeq: number, limits: TagRecordLimits, headerBytes: number,
): TagHeadProposal {
  const { revision } = head;
  if (revision !== expectedRevision) return { status: "refused", reason: "stale-revision", revision };
  const proposal = proposeTagMutation(head.assignments, head.auditSeq, input);
  if (proposal.status !== "stored") return { ...proposal, revision };
  if (!positiveInteger(revision + 1) || !positiveInteger(nextPhysicalSeq))
    return { status: "refused", reason: "tag-store-sequence-exhausted", revision };
  const { auditSeq, assignments, change, assignment } = proposal;
  const next: TagHead = { v: 2, revision: revision + 1, auditSeq, assignments, change: {
    ...change, terminal: { status: "stored", assignmentIndex: assignment === null ? null : assignments.indexOf(assignment) },
  } };
  const body = encodeTagHead(next);
  if (!tagRecordFits(limits, body.byteLength, headerBytes)) return { status: "refused", reason: "tag-store-capacity", revision };
  return { status: "stored", head: next, body };
}
