import {
  closedFields, parseTagAssignment, parseTagWriter, positiveInteger, sameTagObject, sameTagOwner,
  type TagAssignment, type TagAuditEntry,
} from "./tag-store-records.js";

export type TagHead = {
  v: 1;
  revision: number;
  auditSeq: number;
  assignments: TagAssignment[];
  change: { operationRef: string; entries: TagAuditEntry[] } | null;
};

export const MAX_TAGS_PER_OWNER = 64;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

function readChange(raw: unknown, auditSeq: number): NonNullable<TagHead["change"]> {
  if (!closedFields(raw, "operationRef", "entries") || typeof raw.operationRef !== "string" || !Array.isArray(raw.entries)
    || raw.entries.length === 0 || raw.entries.length > MAX_TAGS_PER_OWNER + 1 || raw.entries.length > auditSeq)
    throw new Error("tag-audit-group: invalid operation reference or entry count");
  const firstSeq = auditSeq - raw.entries.length + 1;
  const entries = raw.entries.map((entry, i) => readAuditEntry(entry, firstSeq + i));
  return { operationRef: raw.operationRef, entries };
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
    if (!closedFields(raw, "v", "revision", "auditSeq", "assignments", "change") || raw.v !== 1 || !Array.isArray(raw.assignments))
      throw new Error("unsupported head schema");
    if (raw.revision === 0 && raw.auditSeq === 0 && raw.change === null && raw.assignments.length === 0)
      return { v: 1, revision: 0, auditSeq: 0, assignments: [], change: null };
    if (!positiveInteger(raw.revision) || !positiveInteger(raw.auditSeq) || raw.auditSeq < raw.revision)
      throw new Error("invalid tag revision or audit sequence");
    const assignments = readAssignments(raw.assignments);
    const change = readChange(raw.change, raw.auditSeq);
    if (raw.auditSeq - change.entries.length < raw.revision - 1) throw new Error("tag-audit-group: invalid starting sequence");
    assertChangeProjection(assignments, change.entries);
    return { v: 1, revision: raw.revision, auditSeq: raw.auditSeq, assignments, change };
  } catch (cause) {
    throw new Error("tag-store-invalid-head: cannot read the complete tag head", { cause });
  }
}
