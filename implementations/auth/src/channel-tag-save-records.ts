import { isDeepStrictEqual } from "node:util";
import { readTagFact, tagFactKey, type TagFact } from "./channel-tag-effect-domain.js";
import { isChannelTagName, isChannelTagTuple, isTagPolicyRevision } from "./channel-tag-input.js";
import type { TagActor } from "./channel-tag-match.js";
import { readConcreteTagPermissions, type TagAcceptedBlock } from "./channel-tag-paths.js";
import type { AssignmentRecord } from "./channel-tag-policy.js";
import type { TagControl } from "./channel-tag-staging.js";
import { recordedTagActor, type PersonId, type Registration, type RegistrationHead } from "./channel-tag-store.js";
import { boundedTagReference, type StoredTagTerminal } from "./channel-tag-terminal.js";
import { nextPolicyRevision } from "./channel-tag-policy-head.js";
import { prepareTagWrite, proposeTagMutation } from "./tag-store-proposal.js";
import { closedFields, positiveInteger, type TagAssignment, type VerifiedRetiredTagWriter,
  type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter } from "./tag-store-records.js";

export type SavedTagCharge = { revision: string; start: number; end: number; limit: number; spent: number; carry: number; units: number };
export type SavedTagNative = { profile: string; lineage: string | null; placement: string; generation: string;
  accepted: TagAcceptedBlock | null | "unproved"; coverage: string[]; outside: number | null; priorShare: number | null;
  bound: { signed: number; transport: number; outside: number } | null;
  replacement: { due: number | "connect"; digest: string; signed: number; transports: number[] } | "deferred" | null;
  accounting: { kind: "owed"; before: TagFact[]; after: TagFact[] } | null };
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
  if (retired !== undefined && writer.kind === "agent" && retired === writer.id) return undefined;
  const [, channel, tag] = input;
  const object = { kind: "channel", id: channel } as const;
  const owner = writer.kind === "person" ? writer.id : writer.member;
  const actor = writer.kind === "person" ? { kind: "person", id: writer.id } as const : { kind: "agent", id: writer.id } as const;
  if (policy.assignments.some(item => !item?.object || typeof item.record !== "string")) return undefined;
  const slice = policy.assignments.filter(item => item.object.kind === "channel" && item.object.id === channel && isDeepStrictEqual(item.owner, owner));
  if (new Set(slice.map(item => item.tag)).size !== slice.length) return undefined;
  const before = slice.find(item => item.tag === tag) ?? null;
  const projection = slice.map(item => readDonorAssignment(item, owner));
  if (projection.some(item => item === undefined)) return undefined;
  const proposal = proposeTagMutation(projection as TagAssignment[], head.auditSeq ?? 0, prepareTagWrite({
    op: "add", object: object as VerifiedTagObject, owner: owner as VerifiedTagOwner,
    writer: actor as VerifiedTagWriter,
    tag, fixtureTimeMs: at, operationRef: row.attempt, retiredWriter: retired as VerifiedRetiredTagWriter | undefined,
  }));
  if (proposal.status !== "stored" || !proposal.assignment || proposal.change.entries.length !== 1) return undefined;
  const savedRevision = nextPolicyRevision(policy.revision);
  const assignment = { object, owner, tag, record: JSON.stringify({ v: 1, object, tag,
    writerOwner: owner, addedBy: proposal.assignment.addedBy, addedAt: proposal.assignment.addedAt }) };
  const audit = { v: 1 as const, seq: proposal.auditSeq, op: "write" as const, writer: actor, at, before, after: assignment };
  return { savedRevision, assignment, audit };
}

function readDonorAssignment(item: AssignmentRecord, owner: PersonId): TagAssignment | undefined {
  let raw: { v: 1; object?: unknown; tag?: unknown; addedBy: unknown; addedAt: number; writerOwner?: PersonId };
  try { raw = JSON.parse(item.record) as typeof raw; } catch { return undefined; }
  const actor = recordedTagActor(raw.addedBy);
  if (raw.v !== 1 || !Number.isSafeInteger(raw.addedAt) || raw.addedAt < 0 || !actor
    || raw.writerOwner !== undefined && !isDeepStrictEqual(owner, raw.writerOwner) || item.object.kind !== "channel"
    || !isDeepStrictEqual(raw.object, item.object) || raw.tag !== item.tag) return undefined;
  return { v: 1, object: { kind: "channel", id: item.object.id }, tag: item.tag, addedBy: actor, addedAt: raw.addedAt, writerOwner: owner };
}

export function publicTagSaveAudit(row: Registration) {
  const terminal = row.terminal;
  if (terminal?.kind !== "stored" || !row.writer || !isChannelTagTuple(row.input)) return undefined;
  const owner = row.writer.kind === "person" ? row.writer.id : row.writer.member;
  const form = (item: AssignmentRecord | null) => item === null ? null : readDonorAssignment(item, owner);
  const before = form(terminal.audit.before), after = form(terminal.audit.after);
  if (before === undefined || after === undefined || !isDeepStrictEqual(terminal.audit.after.object, { kind: "channel", id: row.input[1] })
    || terminal.audit.after.tag !== row.input[2] || !isDeepStrictEqual(terminal.audit.after.owner, owner)) return undefined;
  return { ...terminal.audit, before, after };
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
  const oldActor = before && recordedTagActor((JSON.parse(before.record) as { addedBy?: unknown }).addedBy);
  const proposal = proposeTagSave(previous, original, terminal.at, oldActor && oldActor.kind === "agent" ? oldActor.id : undefined);
  return !!proposal && isDeepStrictEqual(terminal.audit, proposal.audit) && isDeepStrictEqual(terminal.assignment, proposal.assignment)
    && terminal.savedRevision === proposal.savedRevision && validWork(terminal.work, terminal.at)
    && JSON.stringify(tagSaveHead(previous, key, terminal)) === JSON.stringify(next);
}

function validWork(work: TagSaveWork, at: number) {
  if (!closedFields(work, "gains", "losses", "controls", "native", "charges") || !Array.isArray(work.gains) || work.gains.length > 256
    || !Array.isArray(work.losses) || work.losses.length > 256 || !Array.isArray(work.controls) || work.controls.length > 2050
    || !Array.isArray(work.native) || work.native.length > 1024 || !closedFields(work.charges, "member", "outside")) return false;
  if (!validFacts(work.gains) || !validFacts(work.losses) || !work.native.every(validNative)) return false;
  const lossKeys = new Set(work.losses.map(tagFactKey));
  const hasPolicyClose = work.controls.some(control => control?.kind === "close" && control.profile === null && control.placement === "policy-reader"
    && isDeepStrictEqual(control.rights, work.losses));
  const paths = new Set(work.native.map(({ profile, placement }) => JSON.stringify([profile, placement])));
  const replacementProfiles = new Set(work.native.filter(({ replacement }) => replacement && replacement !== "deferred").map(({ profile }) => profile));
  return paths.size === work.native.length && work.gains.every(fact => !lossKeys.has(tagFactKey(fact)))
    && (!work.losses.length || hasPolicyClose) && work.controls.every(control => validControl(control, lossKeys))
    && validCharge(work.charges.member, at) && validCharge(work.charges.outside, at)
    && (replacementProfiles.size > 0) === (work.charges.member !== null)
    && (!work.charges.member || work.charges.member.units <= replacementProfiles.size)
    && (!work.charges.outside || work.charges.outside.carry === 0 && work.charges.outside.units <= replacementProfiles.size);
}

function validFacts(facts: readonly TagFact[]) {
  return facts.length <= 256 && facts.every(fact => !!fact && Object.keys(fact).length === 3 && fact.action === "read" && !!readTagFact(fact))
    && new Set(facts.map(tagFactKey)).size === facts.length;
}

const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function validCharge(charge: SavedTagCharge | null, at: number) {
  return charge === null || closedFields(charge, "revision", "start", "end", "limit", "spent", "carry", "units")
    && isTagPolicyRevision(charge.revision) && [charge.start, charge.end, charge.limit, charge.spent, charge.carry].every(count)
    && positiveInteger(charge.units) && charge.units <= 64 && charge.start <= Math.floor(at / 1000) && Math.floor(at / 1000) < charge.end
    && charge.spent + charge.carry + charge.units <= charge.limit;
}

function validControl(control: TagControl, lossKeys: ReadonlySet<string>) {
  return closedFields(control, "kind", "profile", "lineage", "placement", "generation", "rights")
    && boundedTagReference(control.placement) && boundedTagReference(control.generation)
    && (control.profile === null ? control.lineage === null && control.placement === "policy-reader" : boundedTagReference(control.profile))
    && (control.lineage === null || boundedTagReference(control.lineage))
    && Array.isArray(control.rights) && control.rights.length > 0 && validFacts(control.rights)
    && (control.kind === "close" ? control.rights.every(fact => lossKeys.has(tagFactKey(fact))) : control.kind === "hold" && lossKeys.size > 0);
}

function validNative(path: SavedTagNative) {
  if (!closedFields(path, "profile", "lineage", "placement", "generation", "accepted", "coverage", "outside", "priorShare", "bound", "replacement", "accounting")
    || ![path.profile, path.placement, path.generation].every(boundedTagReference)
    || path.lineage !== null && !boundedTagReference(path.lineage)
    || !Array.isArray(path.coverage) || path.coverage.length > 256 || !path.coverage.every(isChannelTagName)
    || new Set(path.coverage).size !== path.coverage.length) return false;
  const { accepted, replacement, bound, outside, priorShare } = path;
  const { accounting } = path;
  if (accounting !== null && (!closedFields(accounting, "kind", "before", "after") || accounting.kind !== "owed"
    || !Array.isArray(accounting.before) || !Array.isArray(accounting.after) || !validFacts(accounting.before) || !validFacts(accounting.after))) return false;
  if ((replacement === "deferred" && accounting === null) || (bound !== null && accounting !== null)) return false;
  if (accepted === "unproved" ? replacement !== "deferred" : accepted !== null && (!closedFields(accepted, "lineage", "profile", "bytes")
    || accepted.profile !== path.profile || accepted.lineage !== path.lineage || !readConcreteTagPermissions(accepted.bytes))) return false;
  if (bound === null) return outside === null && priorShare === null && (replacement === "deferred" || replacement === null);
  if (!closedFields(bound, "outside", "signed", "transport") || ![bound.outside, bound.signed, bound.transport, outside, priorShare].every(count)) return false;
  return replacement === null || (closedFields(replacement, "due", "digest", "signed", "transports")
    && path.lineage !== null && (replacement.due === "connect" || count(replacement.due))
    && /^[a-f0-9]{64}$/.test(replacement.digest) && positiveInteger(replacement.signed)
    && Array.isArray(replacement.transports) && replacement.transports.length > 0 && replacement.transports.length <= 8
    && replacement.transports.every(length => count(length) && length >= replacement.signed));
}
