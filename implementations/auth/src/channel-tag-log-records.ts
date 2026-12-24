import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isChannelTagTuple, operationStamp } from "./channel-tag-input.js";
import { isAgentId, isLifecycle, isPersonId, liveFloor, nonempty, registrationAudit, registrationKey, type Registration, type RegistrationHead } from "./channel-tag-store.js";
import { boundedTagReference, tagPolicyRevision, verifiedTagTerminal } from "./channel-tag-terminal.js";
import { isTagAttemptId } from "./tag-store-broker.js";
import { validTagSave } from "./channel-tag-save-records.js";

export const transitionHeader = "Cotal-Tag-Transition";
export const promisedSlots = 4;
// Every admission leaves one shared berth for a monotone floor/fence control.
export const commonControlSlots = 1;
// The next checkpoint and one more after a checkpoint whose removal did not happen. Two failures can fill the log until an operator clears it.
export const checkpointSlots = 2;
export const logDigest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const rawTagPolicy = (head: RegistrationHead): unknown => (head as RegistrationHead & { policy?: unknown }).policy;
export const sameLogBytes = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

type Marker = { kind: "prepare" | "prepare-save" | "recovery"; ref: string; epoch: number; terminalId: string; digest: string };
export type RequestLogEvent = Marker | { kind: "registration" | "terminal" | "save" | "cleanup"; epoch: number; ref: string }
  | { kind: "genesis" | "control" | "checkpoint"; epoch: number } | { kind: "external"; epoch: number };

export function encodeLogEvent(event: RequestLogEvent): string {
  const { kind, epoch } = event;
  const start = `${kind}:${epoch}`;
  if ("terminalId" in event) return `${start}:${event.ref}:${event.terminalId}:${event.digest}`;
  return "ref" in event ? `${start}:${event.ref}` : start;
}

export function decodeLogEvent(text: string): RequestLogEvent | undefined {
  const [kind, epochText, ref, terminalId, digest, extra] = text.split(":");
  const epoch = Number(epochText);
  if (!Number.isSafeInteger(epoch) || epoch < 1 || String(epoch) !== epochText || extra !== undefined) return undefined;
  if (kind === "genesis" || kind === "control" || kind === "checkpoint" || kind === "external") return ref === undefined ? { kind, epoch } : undefined;
  if (!isTagAttemptId(ref)) return undefined;
  if (kind === "registration" || kind === "terminal" || kind === "save" || kind === "cleanup") return terminalId === undefined ? { kind, epoch, ref } : undefined;
  if ((kind === "prepare" || kind === "prepare-save" || kind === "recovery") && isTagAttemptId(terminalId) && digest && /^[a-f0-9]{64}$/.test(digest)) {
    return { kind, epoch, ref, terminalId, digest };
  }
  return undefined;
}

export type NativeMarker = Marker & { position: number; id: string };
export type RequestAllocation = Readonly<{
  key: string; epoch: number; slots: number; marker?: NativeMarker; recovery?: NativeMarker; cleanup?: true;
}>;
export type RequestAllocations = ReadonlyMap<string, RequestAllocation>;

export type RequestCheckpoint = Readonly<{
  v: 1;
  before: Readonly<{ position: number; id: string; digest: string; revision: string | null; floor: number }>;
  rows: readonly Readonly<{ attempt: string; key: string; epoch: number; slots: number; marker?: NativeMarker; recovery?: NativeMarker; cleanup?: true }>[];
  head: RegistrationHead;
}>;

const exactKeys = (value: object, required: readonly string[], optional: readonly string[] = []) => {
  const keys = Object.keys(value);
  return keys.length >= required.length && keys.length <= required.length + optional.length
    && required.every(key => Object.hasOwn(value, key)) && keys.every(key => required.includes(key) || optional.includes(key));
};

function checkpointMarker(value: unknown, attempt: string, incarnation: string, recovery: boolean): value is NativeMarker {
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, ["kind", "ref", "epoch", "terminalId", "digest", "position", "id"])) return false;
  const marker = value as Partial<NativeMarker>;
  return (recovery ? marker.kind === "recovery" : marker.kind === "prepare" || marker.kind === "prepare-save")
    && marker.ref === attempt && typeof marker.epoch === "number" && Number.isSafeInteger(marker.epoch) && marker.epoch > 0
    && isTagAttemptId(marker.terminalId) && typeof marker.digest === "string" && /^[a-f0-9]{64}$/.test(marker.digest)
    && typeof marker.position === "number" && Number.isSafeInteger(marker.position) && marker.position > 0
    && typeof marker.id === "string" && marker.id.startsWith(`${incarnation}:`) && isTagAttemptId(marker.id.slice(incarnation.length + 1));
}

function validHeadShape(head: RegistrationHead) {
  const capacity = head.capacity;
  return (head as RegistrationHead & { policyVersion?: unknown }).policyVersion === 1 && liveFloor(head) !== undefined
    && typeof capacity === "number" && Number.isSafeInteger(capacity) && capacity >= Object.keys(head.registrations).length;
}

function checkpointFloor(checkpoint: RequestCheckpoint) {
  const { floor } = checkpoint.head;
  if (floor === checkpoint.before.floor) return true;
  return floor > checkpoint.before.floor && liveFloor({ ...checkpoint.head, floor: checkpoint.before.floor }) === floor;
}

function validRegistrationShape(key: string, row: Registration, terminalAllowed: boolean) {
  const stamp = operationStamp(row.operationId), fields = ["v", "operationId", "writer", "input", "ceiling", "selectedAt", "attempt", "owner", "fence"];
  const optional = terminalAllowed ? ["stop", "decision", "terminal"].filter(field => Object.hasOwn(row, field)) : [];
  const exact = [...fields, ...optional];
  return Object.keys(row).length === exact.length && exact.every(field => Object.hasOwn(row, field))
    && optional.length <= 1
    && row.v === 1 && isTagAttemptId(row.attempt) && nonempty(row.owner) && boundedTagReference(row.ceiling)
    && isChannelTagTuple(row.input) && !!row.writer && key === registrationKey(row.writer, row.operationId)
    && stamp !== undefined && stamp <= row.selectedAt && (row.stop === undefined || ["A", "F", "K", "P"].includes(row.stop))
    && (row.decision === undefined || (row.decision.phase === "continuity" || row.decision.phase === "before-target")
      && Number.isSafeInteger(row.decision.at) && Number.isSafeInteger(row.decision.predecessor));
}

function checkpointAllocation(value: unknown, head: RegistrationHead, seen: Set<string>, incarnation: string, before: RequestCheckpoint["before"],
  positions: Set<number>, ids: Set<string>,
) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || !exactKeys(value, ["attempt", "key", "epoch", "slots"], ["marker", "recovery", "cleanup"])) return undefined;
  const row = value as RequestCheckpoint["rows"][number];
  const registration = head.registrations[row.key];
  if (!isTagAttemptId(row.attempt) || seen.has(row.attempt) || registration?.attempt !== row.attempt
    || !Number.isSafeInteger(row.epoch) || row.epoch < 1 || !Number.isSafeInteger(row.slots) || row.slots < 0
    || row.slots > promisedSlots
    || row.cleanup !== undefined && row.cleanup !== true
    || row.marker !== undefined && !checkpointMarker(row.marker, row.attempt, incarnation, false)
    || row.recovery !== undefined && !checkpointMarker(row.recovery, row.attempt, incarnation, true)) return undefined;
  const marker = row.recovery ?? row.marker, terminal = registration.terminal;
  if (row.recovery && row.marker && row.recovery.position <= row.marker.position) return undefined;
  if (row.marker && row.marker.position > before.position || row.recovery && row.recovery.position > before.position) return undefined;
  if (row.marker && row.marker.epoch !== row.epoch || row.recovery && row.recovery.epoch < row.epoch) return undefined;
  if (row.cleanup && !row.recovery) return undefined;
  if ((registration.stop !== undefined || registration.decision !== undefined) && !terminal || row.cleanup && !terminal) return undefined;
  for (const native of [row.marker, row.recovery]) {
    if (!native) continue;
    if (native.position < 2 || positions.has(native.position) || ids.has(native.id)
      || (native.position === before.position) !== (native.id === before.id)) return undefined;
    positions.add(native.position);
    ids.add(native.id);
  }
  if (terminal) {
    const snapshot = { head, revision: Number.MAX_SAFE_INTEGER, indexProved: true };
    const verified = verifiedTagTerminal(registration, snapshot);
    if (!marker || !verified || verified === "unknown" || terminal.predecessor !== marker.position
      || marker.position >= before.position
      || (terminal.kind === "stored") !== (marker.kind === "prepare-save")
      || row.slots !== (row.recovery && !row.cleanup ? 1 : 0)) return undefined;
    if (row.recovery && terminal.kind === "stored") return undefined;
  } else {
    const promised = promisedSlots - (row.marker ? 1 : 0) - (row.recovery ? 1 : 0);
    if (row.slots !== promised) return undefined;
  }
  seen.add(row.attempt);
  return row;
}

export function encodeCheckpoint(checkpoint: RequestCheckpoint): string {
  return JSON.stringify(checkpoint);
}

export function decodeCheckpoint(text: string, incarnation: string): RequestCheckpoint | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value) || !exactKeys(value, ["v", "before", "rows", "head"])) return undefined;
  const checkpoint = value as RequestCheckpoint, before = checkpoint.before;
  if (checkpoint.v !== 1 || !before || typeof before !== "object" || Array.isArray(before)
    || !exactKeys(before, ["position", "id", "digest", "revision", "floor"])
    || !Number.isSafeInteger(before.position) || before.position < 1
    || !before.id.startsWith(`${incarnation}:`) || !isTagAttemptId(before.id.slice(incarnation.length + 1))
    || !/^[a-f0-9]{64}$/.test(before.digest) || before.revision !== null && typeof before.revision !== "string"
    || !Number.isSafeInteger(before.floor) || before.floor < 0 || !Array.isArray(checkpoint.rows)
    || !checkpoint.head || typeof checkpoint.head !== "object" || Array.isArray(checkpoint.head)
    || !checkpoint.head.registrations || typeof checkpoint.head.registrations !== "object" || Array.isArray(checkpoint.head.registrations)
    || before.revision !== tagPolicyRevision(rawTagPolicy(checkpoint.head)) || !checkpointFloor(checkpoint) || !registrationAudit(checkpoint.head.audit)
    || !validHeadShape(checkpoint.head)
    || Object.entries(checkpoint.head.registrations).some(([key, row]) => !validRegistrationShape(key, row, true))) return undefined;
  const seen = new Set<string>(), positions = new Set<number>(), ids = new Set<string>();
  const rows = checkpoint.rows.map(row => checkpointAllocation(row, checkpoint.head, seen, incarnation, before, positions, ids));
  if (rows.some(row => row === undefined) || Object.values(checkpoint.head.registrations).some(row => !seen.has(row.attempt))) return undefined;
  return encodeCheckpoint(checkpoint) === text ? checkpoint : undefined;
}

function exactStanding(head: RegistrationHead, row: Registration): boolean {
  const writer = row.writer;
  if (!writer || !nonempty(writer.interval)) return false;
  if (writer.kind === "person") {
    return isPersonId(writer.id) && head.members[JSON.stringify(writer.id)] === writer.interval
      && isDeepStrictEqual(writer, { kind: "person", id: writer.id, interval: writer.interval });
  }
  const link = head.agents[writer.lifecycle];
  return writer.kind === "agent" && isLifecycle(writer.lifecycle) && isAgentId(writer.id) && isPersonId(writer.member)
    && nonempty(writer.link) && head.members[JSON.stringify(writer.member)] === writer.interval
    && link?.id === writer.id && link.link === writer.link && isDeepStrictEqual(link.member, writer.member)
    && isDeepStrictEqual(writer, { kind: "agent", id: writer.id, lifecycle: writer.lifecycle, link: writer.link,
      member: writer.member, interval: writer.interval });
}

export function logChanges(previous: RegistrationHead, next: RegistrationHead) {
  if (!next.registrations || typeof next.registrations !== "object" || Array.isArray(next.registrations)) return undefined;
  const changed = Object.entries(next.registrations).filter(([key, row]) => !sameLogBytes(previous.registrations[key], row));
  const absent = Object.keys(previous.registrations).some(key => !Object.hasOwn(next.registrations, key));
  return absent ? undefined : changed;
}

function exactPolicyHead(previous: RegistrationHead, next: RegistrationHead, fields: Partial<RegistrationHead>) {
  return sameLogBytes({ ...previous, ...fields }, next);
}

function validateReg(previous: RegistrationHead, next: RegistrationHead, key: string, row: Registration) {
  const floor = liveFloor(previous), stamp = operationStamp(row.operationId);
  return !Object.hasOwn(previous.registrations, key) && validRegistrationShape(key, row, false) && row.writer && exactStanding(previous, row)
    && row.selectedAt === previous.now && row.fence === previous.fence
    && floor !== undefined && stamp !== undefined && stamp >= floor && stamp <= row.selectedAt
    && Number.isSafeInteger(previous.capacity) && Object.keys(next.registrations).length <= previous.capacity!
    && exactPolicyHead(previous, next, { registrations: { ...previous.registrations, [key]: row } });
}

export function validateLogTerminal(previous: RegistrationHead, next: RegistrationHead, key: string, position: number, recovery: boolean) {
  const original = previous.registrations[key], row = next.registrations[key];
  if (!original || !row || original.terminal !== undefined || original.stop !== undefined || original.decision !== undefined) return false;
  const terminal = verifiedTagTerminal(row, { head: next, revision: position, indexProved: true });
  if (!terminal || terminal === "unknown" || terminal.at !== previous.now || terminal.predecessor !== position - 1
    || terminal.revision !== tagPolicyRevision(rawTagPolicy(previous))) return false;
  const floor = liveFloor(previous), stamp = operationStamp(row.operationId);
  if (floor === undefined || stamp === undefined || stamp < floor || stamp > terminal.at) return false;
  if (recovery && (terminal.kind !== "stop" || terminal.phase !== "before-target" || terminal.reason !== "A")) return false;
  if (terminal.kind === "stored") return !!original.writer && exactStanding(previous, original) && validTagSave(previous, next, key, terminal);
  const requiredFence = !recovery && (terminal.phase === "continuity" || terminal.kind === "stop" && terminal.reason === "A");
  const delta = next.fence - previous.fence;
  return Number.isSafeInteger(next.fence) && (requiredFence ? delta === 1 : delta === 0 || !recovery && delta === 1)
    && exactPolicyHead(previous, next, { fence: next.fence, lastTime: terminal.at,
      registrations: { ...previous.registrations, [key]: { ...original, terminal } } });
}

function validateControl(previous: RegistrationHead, next: RegistrationHead) {
  if (sameLogBytes(previous, next) || next.now !== previous.now || !Number.isSafeInteger(next.fence)
    || next.fence < previous.fence || next.fence > previous.fence + 1) return false;
  const oldFloor = liveFloor(previous), newFloor = liveFloor(next);
  return oldFloor !== undefined && newFloor !== undefined && next.floor >= previous.floor && newFloor >= oldFloor
    && (next.lastTime === previous.lastTime || next.lastTime === next.now)
    && exactPolicyHead(previous, next, { floor: next.floor, horizon: next.horizon, lastTime: next.lastTime, fence: next.fence });
}

function validateMarker(rows: Map<string, RequestAllocation>, previous: RegistrationHead, next: RegistrationHead, event: Marker,
  existing: RequestAllocation, position: number, id: string,
) {
  const row = previous.registrations[existing.key];
  const floor = liveFloor(previous), stamp = operationStamp(row?.operationId);
  if (existing.recovery || !row || row.stop || row.terminal || floor === undefined || stamp === undefined || stamp < floor
    || event.terminalId === id.split(":").at(-1)) return false;
  const recovery = event.kind === "recovery";
  if (recovery) {
    if (event.epoch < existing.epoch || !Number.isSafeInteger(previous.fence + 1)
      || !exactPolicyHead(previous, next, { fence: previous.fence + 1 })) return false;
  } else if (existing.marker || event.epoch !== existing.epoch || !sameLogBytes(previous, next)) return false;
  const marker = { ...event, position, id };
  rows.set(event.ref, { ...existing, slots: existing.slots - 1, ...(recovery ? { recovery: marker } : { marker }) });
  return true;
}

function applyRowEvent(rows: Map<string, RequestAllocation>, previous: RegistrationHead, next: RegistrationHead,
  event: Exclude<RequestLogEvent, { kind: "genesis" | "control" | "checkpoint" | "external" }>, position: number, id: string, previousId: string, digest: string) {
  const existing = rows.get(event.ref);
  if (event.kind === "registration") {
    const changed = logChanges(previous, next);
    const [key, row] = changed?.[0] ?? [];
    if (existing || changed?.length !== 1 || key === undefined || !row || event.ref !== row.attempt || !validateReg(previous, next, key, row)) return false;
    rows.set(event.ref, { key, epoch: event.epoch, slots: promisedSlots });
    return true;
  }
  if (!existing || existing.slots < 1) return false;
  const { key } = existing;
  if ("terminalId" in event) {
    return validateMarker(rows, previous, next, event, existing, position, id);
  }
  const marker = existing.recovery ?? existing.marker;
  if (event.kind === "terminal" || event.kind === "save") {
    if (!marker || marker.epoch !== event.epoch || marker.position !== position - 1 || marker.id !== previousId
      || marker.terminalId !== id.split(":").at(-1) || marker.digest !== digest
      || (event.kind === "save") !== (marker.kind === "prepare-save")
      || (event.kind === "save") !== (next.registrations[key]?.terminal?.kind === "stored")
      || !validateLogTerminal(previous, next, key, position, !!existing.recovery)) return false;
    rows.set(event.ref, { ...existing, slots: existing.recovery ? 1 : 0 });
    return true;
  }
  if (event.kind !== "cleanup") return false;
  if (!existing.recovery || event.epoch < existing.recovery.epoch || !previous.registrations[key]?.terminal || existing.cleanup
    || !sameLogBytes(previous, next)) return false;
  rows.set(event.ref, { ...existing, cleanup: true, slots: 0 });
  return true;
}

export function applyLogEvent(rows: Map<string, RequestAllocation>, previous: RegistrationHead | undefined, next: RegistrationHead,
  event: RequestLogEvent, position: number, id: string, previousId: string | undefined, digest: string) {
  if (event.kind === "genesis") return !previous && position === 1 && next.registrations && Object.keys(next.registrations).length === 0
    && validHeadShape(next)
    && !Object.hasOwn(next, "owners") && !Object.hasOwn(next, "cut")
    && next.fence === 0 && next.auditSeq === undefined && registrationAudit(next.audit) && next.audit.last === 0;
  if (!previous || !previousId) return false;
  if (event.kind === "checkpoint") return checkpointTransition(rows, previous, next);
  if (event.kind !== "external" && !sameLogBytes(previous.audit, next.audit)) return false;
  if (event.kind === "control") return validateControl(previous, next);
  if (event.kind === "external") {
    const changes = logChanges(previous, next);
    if (!changes || changes.length > 0 || next.floor < previous.floor || next.fence < previous.fence || next.capacity !== previous.capacity) return false;
    // An outside record is accepted only when it changes no registration and leaves the fixed fields as they were.
    const externalBytes = ["policy", "policyVersion", "now", "lastTime", "horizon", "floor", "members", "agents", "fence", "registrations"];
    const fixed = (head: RegistrationHead) => Object.entries(head).filter(([field]) => !externalBytes.includes(field));
    return sameLogBytes(fixed(previous), fixed(next));
  }
  return "ref" in event && applyRowEvent(rows, previous, next, event, position, id, previousId, digest);
}

function checkpointTransition(rows: Map<string, RequestAllocation>, previous: RegistrationHead, next: RegistrationHead) {
  if (sameLogBytes(previous, next)) return true;
  const audit = next.audit;
  if (!audit || !previous.audit || previous.audit.created !== audit.created || audit.last < previous.audit.last
    || audit.last > Number.MAX_SAFE_INTEGER || !registrationAudit(audit)) return false;
  const leaving = Object.entries(previous.registrations).filter(([key]) => !Object.hasOwn(next.registrations, key));
  if (!leaving.length) return false;
  const expectedFloor = liveFloor({ ...next, floor: previous.floor });
  if (expectedFloor === undefined || next.floor !== expectedFloor) return false;
  if (leaving.some(([key, row]) => rows.get(row.attempt)?.key !== key)) return false;
  const copied = leaving.filter(([, row]) => row.terminal !== undefined).length;
  if (leaving.some(([, row]) => row.terminal === undefined && (row.stop !== undefined || row.decision !== undefined))) return false;
  if (audit.last !== previous.audit.last + copied) return false;
  if ((!copied && audit.digest !== previous.audit.digest) || (copied > 0 && audit.digest === previous.audit.digest)) return false;
  const registrations = { ...previous.registrations };
  for (const [key, row] of leaving) {
    rows.delete(row.attempt);
    delete registrations[key];
  }
  return sameLogBytes({ ...previous, floor: next.floor, audit, registrations }, next);
}
