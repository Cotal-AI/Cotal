import { isDeepStrictEqual } from "node:util";
import type { TagFact } from "./channel-tag-effect-domain.js";
import { isChannelTagTuple, isTagPolicyRevision } from "./channel-tag-input.js";
import type { TagActor } from "./channel-tag-match.js";
import type { TagAcceptedBlock } from "./channel-tag-paths.js";
import type { AssignmentRecord } from "./channel-tag-policy.js";
import type { TagControl } from "./channel-tag-staging.js";
import type { PersonId, Registration, RegistrationHead } from "./channel-tag-store.js";
import type { StoredTagTerminal } from "./channel-tag-terminal.js";
import { prepareTagWrite, proposeTagMutation } from "./tag-store-proposal.js";
import { closedFields, positiveInteger, type TagAssignment, type VerifiedRetiredTagWriter,
  type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter } from "./tag-store-records.js";

export type SavedTagCharge = { revision: string; start: number; end: number; limit: number; spent: number; carry: number; units: number };
export type SavedTagNative = { profile: string; lineage: string | null; placement: string; generation: string;
  accepted: TagAcceptedBlock | null; coverage: string[]; outside: number | null; priorShare: number | null;
  bound: { signed: number; transport: number; outside: number } | null;
  replacement: { due: number | "connect"; digest: string; signed: number; transports: number[] } | "deferred" | null };
export type TagSaveWork = { gains: TagFact[]; losses: TagFact[]; controls: TagControl[]; native: SavedTagNative[];
  charges: { member: SavedTagCharge | null; outside: SavedTagCharge | null } };
export type TagSave = { savedRevision: string; assignment: AssignmentRecord;
  audit: { v: 1; seq: number; op: "write"; writer: TagActor; at: number; before: AssignmentRecord | null; after: AssignmentRecord };
  work: TagSaveWork };

type SavedPolicyHead = RegistrationHead & { policy: { v: 1; revision: string; assignments: AssignmentRecord[] } };
function savePolicy(head: RegistrationHead): SavedPolicyHead["policy"] | undefined {
  const { policy } = head as SavedPolicyHead;
  return policy?.v === 1 && isTagPolicyRevision(policy.revision) && Array.isArray(policy.assignments) ? policy : undefined;
}

// Reuse donor mutation semantics on the affected owner/object slice, retaining the exact original
// request bytes, including legacy spelling, as the before-image and preserving all other rows.
export function proposeTagSave(head: RegistrationHead, row: Registration, at: number, retired: string | undefined) {
  const policy = savePolicy(head), { writer, input } = row;
  if (!policy || !writer || !isChannelTagTuple(input) || input[3] !== policy.revision) return undefined;
  const [, channel, tag] = input;
  const object = { kind: "channel", id: channel } as const;
  const owner = writer.kind === "person" ? writer.id : writer.member;
  const actor = writer.kind === "person" ? { kind: "person", id: writer.id } as const : { kind: "agent", id: writer.id } as const;
  const slice = policy.assignments.filter(item => item.object.kind === "channel" && item.object.id === channel && isDeepStrictEqual(item.owner, owner));
  const before = slice.find(item => item.tag === tag) ?? null;
  const projection = slice.map(item => readDonorAssignment(item, owner));
  if (projection.some(item => item === undefined)) return undefined;
  const proposal = proposeTagMutation(projection as TagAssignment[], head.auditSeq ?? 0, prepareTagWrite({
    op: "add", object: object as VerifiedTagObject, owner: owner as VerifiedTagOwner,
    writer: (actor.kind === "person" ? actor : { kind: "agent", agentUid: actor.id }) as VerifiedTagWriter,
    tag, fixtureTimeMs: at, operationRef: row.attempt, retiredWriter: retired as VerifiedRetiredTagWriter | undefined,
  }));
  if (proposal.status !== "stored" || !proposal.assignment || proposal.change.entries.length !== 1) return undefined;
  const savedRevision = String(BigInt(policy.revision) + 1n);
  const assignment = { object, owner, tag, record: JSON.stringify({ v: 1, object, tag,
    writerOwner: owner, addedBy: actor, addedAt: proposal.assignment.addedAt }) };
  const audit = { v: 1 as const, seq: proposal.auditSeq, op: "write" as const, writer: actor, at, before, after: assignment };
  return { savedRevision, assignment, audit };
}

function readDonorAssignment(item: AssignmentRecord, owner: PersonId): TagAssignment | undefined {
  const raw = JSON.parse(item.record) as { v: 1; addedBy: TagActor; addedAt: number; writerOwner?: PersonId };
  if (raw.v !== 1 || !Number.isSafeInteger(raw.addedAt) || raw.addedAt < 0 || !raw.addedBy
    || raw.writerOwner !== undefined && !isDeepStrictEqual(owner, raw.writerOwner) || item.object.kind !== "channel") return undefined;
  const addedBy = raw.addedBy.kind === "agent" ? { kind: "agent" as const, agentUid: raw.addedBy.id } : raw.addedBy;
  return { v: 1, object: { kind: "channel", id: item.object.id }, tag: item.tag, addedBy, addedAt: raw.addedAt, writerOwner: owner };
}

export function tagSaveHead(previous: RegistrationHead, key: string, terminal: StoredTagTerminal) {
  const policy = savePolicy(previous), original = previous.registrations[key];
  if (!policy || !original || !positiveInteger(terminal.audit?.seq)) return undefined;
  const { assignment, audit, savedRevision, at } = terminal;
  const assignments = audit.before === null ? [...policy.assignments, assignment] : policy.assignments.map(item =>
    isDeepStrictEqual(item, audit.before) ? assignment : item);
  return { ...previous, policy: { ...policy, revision: savedRevision, assignments }, auditSeq: audit.seq, lastTime: at,
    registrations: { ...previous.registrations, [key]: { ...original, terminal } } };
}

export function validTagSave(previous: RegistrationHead, next: RegistrationHead, key: string, terminal: StoredTagTerminal) {
  const original = previous.registrations[key]!;
  const before = terminal.audit?.before;
  const oldActor = before && (JSON.parse(before.record) as { addedBy?: TagActor }).addedBy;
  const proposal = proposeTagSave(previous, original, terminal.at, oldActor && oldActor.kind === "agent" ? oldActor.id : undefined);
  return !!proposal && isDeepStrictEqual(terminal.audit, proposal.audit) && isDeepStrictEqual(terminal.assignment, proposal.assignment)
    && terminal.savedRevision === proposal.savedRevision && validWork(terminal.work)
    && JSON.stringify(tagSaveHead(previous, key, terminal)) === JSON.stringify(next);
}

function validWork(work: TagSaveWork) {
  if (!closedFields(work, "gains", "losses", "controls", "native", "charges") || !Array.isArray(work.gains) || work.gains.length > 256
    || !Array.isArray(work.losses) || work.losses.length > 256 || !Array.isArray(work.controls) || work.controls.length > 2050
    || !Array.isArray(work.native) || work.native.length > 1024 || !closedFields(work.charges, "member", "outside")) return false;
  return [work.charges.member, work.charges.outside].every(charge => charge === null || !!charge && positiveInteger(charge.units));
}
