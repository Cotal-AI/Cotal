import {
  closedFields, parseTagAssignment, parseTagWriter, positiveInteger, sameTagObject, sameTagOwner,
  type TagAssignment, type TagAuditEntry,
} from "./tag-store-records.js";

export type TagHead = {
  v: 2;
  revision: number;
  auditSeq: number;
  assignments: TagAssignment[];
  change: { operationRef: string; entries: TagAuditEntry[]; terminal: { status: "stored"; assignmentIndex: number | null } } | null;
};

export type TagStored = { status: "stored"; revision: number; assignment: TagAssignment | null; removed: TagAssignment[] };

export function storedTerminal(head: TagHead, change: NonNullable<TagHead["change"]>): TagStored {
  const { status, assignmentIndex } = change.terminal;
  return {
    status, revision: head.revision,
    assignment: assignmentIndex === null ? null : head.assignments[assignmentIndex]!,
    removed: change.entries.flatMap(entry => entry.op === "remove" && entry.before !== null ? [entry.before] : []),
  };
}

export const MAX_TAGS_PER_OWNER = 64;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

export function encodeTagHead(head: TagHead): Uint8Array {
  return encoder.encode(JSON.stringify(head));
}

export function isTagHeadSuccessor(previous: TagHead, previousBytes: Uint8Array, next: TagHead, nextBytes: Uint8Array): boolean {
  if (next.revision === previous.revision)
    return nextBytes.byteLength === previousBytes.byteLength && Buffer.from(nextBytes).equals(previousBytes);
  return next.revision === previous.revision + 1 && next.change !== null
    && next.auditSeq === previous.auditSeq + next.change.entries.length;
}

export type TagRecordLimits = { subject: string; maxMessageSize: number; maxPayload: number };
const base64Size = (length: number) => 4 * Math.ceil(length / 3);

export function tagRecordFits({ maxMessageSize, subject, maxPayload }: TagRecordLimits, bodyBytes: number, headerBytes: number): boolean {
  const envelope = JSON.stringify({ type: "io.nats.jetstream.api.v1.stream_msg_get_response", message: {
    subject, seq: Number.MAX_SAFE_INTEGER, data: "", time: "2000-01-01T00:00:00.000000000Z", hdrs: "",
  } });
  const replySize = Buffer.byteLength(envelope) + base64Size(bodyBytes) + base64Size(headerBytes);
  return bodyBytes + headerBytes <= Math.min(maxPayload, maxMessageSize) && replySize <= maxPayload;
}

function readAssignments(raw: unknown[]): TagAssignment[] {
  const owners = new Map<string, Set<string>>();
  return raw.map(value => {
    const assignment = parseTagAssignment(value);
    const key = JSON.stringify([assignment.object.kind, assignment.object.id, assignment.writerOwner]);
    let tags = owners.get(key);
    if (!tags) owners.set(key, tags = new Set());
    if (tags.has(assignment.tag) || tags.size >= MAX_TAGS_PER_OWNER) throw new Error("tag-assignment: duplicate key or owner quota exceeded");
    tags.add(assignment.tag);
    return assignment;
  });
}

function readAuditEntry(raw: unknown, seq: number): TagAuditEntry {
  if (!closedFields(raw, "v", "seq", "op", "writer", "at", "before", "after") || raw.v !== 1 || raw.seq !== seq || !positiveInteger(raw.at))
    throw new Error("tag-audit-entry: invalid audit shape, sequence or time");
  const before = raw.before === null ? null : parseTagAssignment(raw.before);
  const after = raw.after === null ? null : parseTagAssignment(raw.after);
  const writer = parseTagWriter(raw.writer);
  if (raw.op === "remove" && before !== null && after === null) return { v: 1, seq, op: "remove", writer, at: raw.at, before, after };
  if (raw.op !== "write" || after === null || JSON.stringify(after.addedBy) !== JSON.stringify(writer))
    throw new Error("tag-audit-entry: invalid write snapshot or writer");
  if (before === null ? after.addedAt !== raw.at : !sameTagObject(before.object, after.object)
    || before.tag !== after.tag || !sameTagOwner(before.writerOwner, after.writerOwner) || before.addedAt !== after.addedAt
    || before.addedBy.kind !== "agent" || JSON.stringify(before.addedBy) === JSON.stringify(writer))
    throw new Error("tag-audit-entry: invalid creation or retired-writer replacement");
  return { v: 1, seq, op: "write", writer, at: raw.at, before, after };
}

function readChange(raw: unknown, auditSeq: number, assignments: TagAssignment[]): NonNullable<TagHead["change"]> {
  if (!closedFields(raw, "operationRef", "entries", "terminal") || typeof raw.operationRef !== "string" || !Array.isArray(raw.entries)
    || raw.entries.length === 0 || raw.entries.length > MAX_TAGS_PER_OWNER + 1 || raw.entries.length > auditSeq)
    throw new Error("tag-audit-group: invalid operation reference or entry count");
  const firstSeq = auditSeq - raw.entries.length + 1;
  const entries = raw.entries.map((entry, i) => readAuditEntry(entry, firstSeq + i));
  const terminal = raw.terminal;
  if (!closedFields(terminal, "status", "assignmentIndex") || terminal.status !== "stored")
    throw new Error("tag-terminal: missing stored outcome");
  const { assignmentIndex } = terminal;
  const last = entries.at(-1)!;
  if (assignmentIndex === null) {
    if (last.after !== null || entries.length !== 1) throw new Error("tag-terminal: unexpected null resulting assignment");
  } else {
    if (typeof assignmentIndex !== "number" || !Number.isSafeInteger(assignmentIndex) || assignmentIndex < 0 || assignmentIndex >= assignments.length)
      throw new Error("tag-terminal: invalid resulting assignment reference");
    const assignment = assignments[assignmentIndex]!;
    const before = (last.after ?? last.before)!;
    if (last.after !== null ? JSON.stringify(assignment) !== JSON.stringify(last.after) :
      !sameTagObject(before.object, assignment.object) || !sameTagOwner(before.writerOwner, assignment.writerOwner)
      || !assignment.tag.includes(":") || entries.some(entry => {
        const tag = entry.before!.tag;
        return !tag.startsWith(assignment.tag.slice(0, assignment.tag.indexOf(":") + 1));
      })) throw new Error("tag-terminal: inconsistent resulting assignment");
  }
  return { operationRef: raw.operationRef, entries, terminal: { status: "stored", assignmentIndex } };
}

function assignmentIdentity(a: TagAssignment): string {
  return JSON.stringify([a.object.kind, a.object.id, a.writerOwner, a.tag]);
}

function assertChangeProjection(assignments: TagAssignment[], entries: TagAuditEntry[]): void {
  const active = new Map(assignments.map(assignment => [assignmentIdentity(assignment), assignment]));
  const first = entries[0]!, target = (first.after ?? first.before)!;
  const keys = new Set<string>();
  for (const entry of entries) {
    const snapshot = (entry.after ?? entry.before)!;
    const key = assignmentIdentity(snapshot), current = active.get(key);
    if (keys.has(key) || !sameTagObject(snapshot.object, target.object) || !sameTagOwner(snapshot.writerOwner, target.writerOwner)
      || entry.at !== first.at || JSON.stringify(entry.writer) !== JSON.stringify(first.writer)
      || (entry.after === null ? current !== undefined : JSON.stringify(current) !== JSON.stringify(entry.after)))
      throw new Error("tag-audit-group: inconsistent last change and active assignments");
    keys.add(key);
  }
}

export function decodeTagHead(bytes: Uint8Array): TagHead {
  try {
    const text = decoder.decode(bytes);
    const raw: unknown = JSON.parse(text);
    // The writer uses JSON.stringify. A re-encoding mismatch catches duplicate keys or a foreign encoding.
    if (JSON.stringify(raw) !== text) throw new Error("unsupported head encoding");
    if (!closedFields(raw, "v", "revision", "auditSeq", "assignments", "change") || raw.v !== 2 || !Array.isArray(raw.assignments))
      throw new Error("unsupported head schema");
    if (raw.revision === 0 && raw.auditSeq === 0 && raw.change === null && raw.assignments.length === 0)
      return { v: 2, revision: 0, auditSeq: 0, assignments: [], change: null };
    if (!positiveInteger(raw.revision) || !positiveInteger(raw.auditSeq) || raw.auditSeq < raw.revision)
      throw new Error("invalid tag revision or audit sequence");
    const assignments = readAssignments(raw.assignments);
    const change = readChange(raw.change, raw.auditSeq, assignments);
    if (raw.auditSeq - change.entries.length < raw.revision - 1) throw new Error("tag-audit-group: invalid starting sequence");
    assertChangeProjection(assignments, change.entries);
    return { v: 2, revision: raw.revision, auditSeq: raw.auditSeq, assignments, change };
  } catch (cause) {
    throw new Error("tag-store-invalid-head: cannot read the complete tag head", { cause });
  }
}
