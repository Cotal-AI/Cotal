import { randomUUID } from "node:crypto";
import { appendRequestLog, ChannelTagStoreUnavailable, checkpointRequestLog, readRequestLog, requestEventFits, requestEventHeader, terminalFits,
  type LogBinding, type RequestLogHistory } from "./channel-tag-log-broker.js";
import { encodeCheckpoint, logDigest, rawTagPolicy, validateLogTerminal, type RequestCheckpoint } from "./channel-tag-log-records.js";
import { operationStamp } from "./channel-tag-input.js";
import { liveFloor, recoveryRows, type ChannelTagAppendResult, type Recovery, type Registration, type RegistrationHead, type RegistrationSnapshot } from "./channel-tag-store.js";
import type { TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { tagPolicyRevision, verifiedTagTerminal, type ChannelTagTerminal } from "./channel-tag-terminal.js";
import type { TagGate6Authority } from "./channel-tag-staging.js";
import { appendAuditRecord, auditArchiveMatches, auditRecord, auditRecordCandidate, auditRecordDigest, readAuditArchive, readAuditRecord,
  type TagAuditCandidate } from "./channel-tag-audit-archive.js";
import { isDeepStrictEqual } from "node:util";

const ownMarkers = new WeakMap<LogBinding, { attempt: string; markerId: string }>();

/** True only when this binding prepared the attempt's marker and the head holds its matching non-recovery terminal. */
export function ownsPreparedTerminal(bound: LogBinding, history: RequestLogHistory, attempt: string): boolean {
  const own = ownMarkers.get(bound), allocation = history.rows.get(attempt), marker = allocation?.marker, prefix = `${bound.placement.incarnation}:`;
  const terminal = allocation && history.snapshot?.head.registrations[allocation.key]?.terminal;
  return own?.attempt === attempt && marker?.id === prefix + own.markerId && !allocation?.recovery
    && terminal !== undefined && terminal.predecessor === marker.position
    && (terminal.kind === "stored") === (marker.kind === "prepare-save");
}

export async function publishPreparedTerminal(bound: LogBinding, history: RequestLogHistory, head: RegistrationHead,
  key: string, row: Registration, recovery: boolean, proved: (snapshot: RegistrationSnapshot) => boolean, checked?: TagPrerequisiteGenerations,
): Promise<ChannelTagAppendResult | "oversize" | "unsent"> {
  const original = history.snapshot!;
  if (!recovery && (history.rows.get(row.attempt)?.marker || history.rows.get(row.attempt)?.recovery)) return "unknown";
  const markerId = randomUUID(), terminalId = randomUUID();
  if (!recovery) ownMarkers.set(bound, { attempt: row.attempt, markerId });
  const markerHead = recovery ? { ...original.head, fence: original.head.fence + 1 } : original.head;
  const terminalHead = { ...head, registrations: { ...head.registrations, [key]: {
    ...head.registrations[key]!, terminal: { ...head.registrations[key]!.terminal!, predecessor: original.revision + 1 },
  } } };
  if (row.terminal?.predecessor !== original.revision || !validateLogTerminal(markerHead, terminalHead, key, original.revision + 2, recovery)) {
    throw new Error("ChannelTagTransitionUnproved: cannot prepare a terminal on this registration");
  }
  const ref = row.attempt, epoch = bound.epoch;
  const saving = row.terminal.kind === "stored";
  const terminalKind = saving ? "save" : "terminal";
  if (!terminalFits(bound, terminalHead, original.revision + 1, ref, markerId, terminalId, terminalKind)) return "oversize";
  const event = { kind: recovery ? "recovery" as const : saving ? "prepare-save" as const : "prepare" as const, epoch, ref,
    terminalId, digest: logDigest(JSON.stringify(terminalHead)) };
  const binding = original.head.registrations[key];
  const prepared = await appendRequestLog(bound, history, markerHead, event, markerId, binding, checked);
  if (prepared !== "landed") return prepared === "moved" || prepared === "unknown" ? saving ? "unsent" : "unknown" : prepared;
  const current = await readRequestLog(bound);
  if (current.snapshot?.revision !== original.revision + 1 || current.points.at(-1)?.id !== `${bound.placement.incarnation}:${markerId}`
    || !proved(current.snapshot)) return saving ? "unsent" : "unknown";
  return appendRequestLog(bound, current, terminalHead, { kind: terminalKind, epoch, ref }, terminalId, binding, checked);
}

export async function recoverRequestLog(bound: LogBinding, abandoned: Recovery, proved: (snapshot: RegistrationSnapshot) => boolean): Promise<"reconciled" | "owed"> {
  try {
    let history = await readRequestLog(bound);
    const snapshot = history.snapshot!;
    const rows = recoveryRows(snapshot.head, abandoned);
    if (!rows.length && "basis" in abandoned && abandoned.basis >= snapshot.revision) return "owed";
    for (const [key, row] of rows) {
      const progress = await recoverRow(bound, history, key, row, proved);
      if (!progress) return "owed";
      history = progress;
    }
    return "reconciled";
  } catch (error) {
    if (error instanceof ChannelTagStoreUnavailable) return "owed";
    throw error;
  }
}

type Removable = Readonly<{ key: string; row: Registration; candidate?: TagAuditCandidate }>;

function emptyStoredWork(row: Registration) {
  if (row.terminal?.kind !== "stored") return false;
  const { work } = row.terminal;
  return work.gains.length === 0 && work.losses.length === 0 && work.controls.length === 0 && work.native.length === 0
    && work.charges.member === null && work.charges.outside === null;
}

function publicStoredAudit(row: Registration) {
  if (row.terminal?.kind !== "stored" || !row.writer || !row.input) return false;
  const { audit } = row.terminal, after = audit.after, before = audit.before;
  const owner = row.writer.kind === "person" ? row.writer.id : row.writer.member;
  if (!isDeepStrictEqual(after.object, { kind: "channel", id: row.input[1] }) || after.tag !== row.input[2] || after.owner !== owner) return false;
  try {
    const publicRecord = (record: typeof before | typeof after) => {
      if (record === null) return null;
      const raw = JSON.parse(record.record) as { v?: unknown; object?: unknown; tag?: unknown; writerOwner?: unknown; addedBy?: unknown; addedAt?: unknown };
      const keys = Object.keys(raw);
      if (raw.v !== 1 || !isDeepStrictEqual(raw.object, record.object) || raw.tag !== record.tag
        || raw.writerOwner !== undefined && raw.writerOwner !== record.owner
        || keys.some(key => !["v", "object", "tag", "writerOwner", "addedBy", "addedAt"].includes(key))) return undefined;
      return { v: raw.v, object: raw.object, tag: raw.tag, writerOwner: raw.writerOwner ?? record.owner, addedBy: raw.addedBy, addedAt: raw.addedAt };
    };
    // The saved assignment wrapper holds stored bytes; these derived objects are the public audit form.
    const result = { v: audit.v, seq: audit.seq, op: audit.op, writer: audit.writer, at: audit.at,
      before: publicRecord(before), after: publicRecord(after) };
    return result.v === 1 && Number.isSafeInteger(result.seq) && result.seq > 0 && result.op === "write"
      && result.before !== undefined && result.after !== undefined;
  } catch { return false; }
}

function verifiedResult(row: Registration, snapshot: RegistrationSnapshot) {
  const terminal = verifiedTagTerminal(row, snapshot);
  if (terminal !== undefined && terminal !== "unknown") return terminal;
  if (row.terminal !== undefined) return "unknown" as const;
  if (row.stop === "A" || row.stop === "F" || row.stop === "K" || row.stop === "P") return { kind: "stop" as const };
  return undefined;
}

function removableRows(history: RequestLogHistory): Removable[] {
  const snapshot = history.snapshot, floor = snapshot && liveFloor(snapshot.head);
  if (!snapshot || floor === undefined) return [];
  return [...history.rows].flatMap(([attempt, allocation]) => {
    const row = snapshot.head.registrations[allocation.key], marker = allocation.recovery ?? allocation.marker;
    const terminal = row && verifiedResult(row, snapshot);
    const stamp = row && operationStamp(row.operationId);
    if (!row || row.attempt !== attempt || stamp === undefined || stamp >= floor || terminal === "unknown"
      || terminal?.kind === "stored" && (!marker || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(marker.terminalId))
      || terminal?.kind === "stored" && (!emptyStoredWork(row) || !publicStoredAudit(row))
      || terminal && terminal.kind !== "stop" && terminal.kind !== "unchanged" && terminal.kind !== "stored") return [];
    return [{ key: allocation.key, row, ...(terminal?.kind === "stored" && marker
      ? { candidate: { auditNumber: terminal.audit.seq, attempt, terminalId: marker.terminalId, marker } } : {}) }];
  }).sort((left, right) => {
    const leftAudit = left.row.terminal?.kind === "stored" ? left.row.terminal.audit.seq : Number.MAX_SAFE_INTEGER;
    const rightAudit = right.row.terminal?.kind === "stored" ? right.row.terminal.audit.seq : Number.MAX_SAFE_INTEGER;
    return leftAudit - rightAudit;
  });
}

function removalCheckpoint(history: RequestLogHistory, leaving: readonly Removable[], audit: RegistrationHead["audit"]): RequestCheckpoint | undefined {
  const before = history.points.at(-1), snapshot = history.snapshot, current = snapshot?.head;
  if (!before || !current || !audit) return undefined;
  const registrations = { ...current.registrations };
  for (const { key } of leaving) delete registrations[key];
  const floor = liveFloor(current);
  if (floor === undefined) return undefined;
  const smaller = { ...current, floor, audit, registrations };
  return { v: 1, before: { position: before.seq, id: before.id, digest: before.digest, revision: before.revision, floor: before.floor },
    rows: [...history.rows].filter(([attempt]) => !leaving.some(row => row.row.attempt === attempt)).map(([attempt, row]) => ({ attempt, ...row })),
    head: smaller };
}

function removalFits(bound: LogBinding, history: RequestLogHistory, checkpoint: RequestCheckpoint, target: RegistrationHead,
  registration: Registration,
) {
  const point = history.points.at(-1);
  if (!point) return false;
  const checkpointEvent = { kind: "checkpoint" as const, epoch: bound.epoch }, checkpointId = `${bound.placement.incarnation}:${"x".repeat(36)}`;
  const checkpointBody = Buffer.from(encodeCheckpoint(checkpoint)), checkpointHeader = requestEventHeader(bound, checkpointId, checkpointEvent, point, true).toString();
  const rows = new Map(checkpoint.rows.map(({ attempt, ...row }) => [attempt, row]));
  const compact: RequestLogHistory = { snapshot: history.snapshot, points: history.points, rows, retained: 0, spent: 0 };
  if (!requestEventFits(bound, compact, checkpointBody, checkpointHeader, checkpointEvent)) return false;
  const checkpointPoint = { ...point, seq: point.seq + 1, id: checkpointId };
  const targetEvent = { kind: "registration" as const, epoch: bound.epoch, ref: registration.attempt };
  const targetHeader = requestEventHeader(bound, `${bound.placement.incarnation}:${"y".repeat(36)}`, targetEvent, checkpointPoint).toString();
  return requestEventFits(bound, { ...compact, retained: 1,
    spent: checkpointBody.byteLength + Buffer.byteLength(checkpointHeader) + bound.overhead },
  Buffer.from(JSON.stringify(target)), targetHeader, targetEvent);
}

export async function removeForRegistration(bound: LogBinding, history: RequestLogHistory, requested: RegistrationHead,
  registration: Registration, gate: TagGate6Authority,
): Promise<ChannelTagAppendResult> {
  const current = history.snapshot?.head, currentAudit = current?.audit;
  const registrationCoordinate = Object.entries(requested.registrations).find(([key, row]) =>
    !Object.hasOwn(current?.registrations ?? {}, key) && row === registration)?.[0];
  if (!current || !currentAudit || !registrationCoordinate) return "unavailable";
  let leaving = removableRows(history);
  const planned = { ...currentAudit, last: currentAudit.last + leaving.filter(row => row.candidate).length };
  let checkpoint = removalCheckpoint(history, leaving, { ...planned, digest: "x".repeat(64) });
  let target = checkpoint && { ...checkpoint.head, registrations: { ...checkpoint.head.registrations, [registrationCoordinate]: registration } };
  if (!checkpoint || !target || !leaving.length || !removalFits(bound, history, checkpoint, target, registration)) return "unavailable";
  const archive = await readAuditArchive(bound.manager, bound.placement.account, bound.placement.space, bound.placement.incarnation,
    currentAudit, bound.limits.maxMessageSize);
  if (!archive) return "unavailable";
  const provisional = archive.records.slice(currentAudit.last);
  const plannedCopies = leaving.filter((row): row is Removable & { candidate: TagAuditCandidate } => row.candidate !== undefined);
  if (provisional.length > plannedCopies.length
    || provisional.some((record, index) => !isDeepStrictEqual({ ...auditRecordCandidate(record), auditNumber: archive.auditNumbers[currentAudit.last + index] },
      plannedCopies[index]?.candidate))) return "unavailable";
  // From here a refusal may leave closed attempts and provisional copies, but no registration leaves until the checkpoint lands.
  const closed: Removable[] = [];
  for (const row of leaving) {
    try { if (await gate.close(current.space, row.key, row.row.attempt)) closed.push(row); }
    catch { continue; }
  }
  const closedCopies = closed.filter((row): row is Removable & { candidate: TagAuditCandidate } => row.candidate !== undefined);
  if (closedCopies.length < provisional.length
    || closedCopies.slice(0, provisional.length).some((row, index) => !isDeepStrictEqual(row.candidate, plannedCopies[index]?.candidate))) {
    return "unavailable";
  }
  leaving = closed;
  const measuredCheckpoint = removalCheckpoint(history, leaving, { ...currentAudit, last: currentAudit.last + closedCopies.length, digest: "x".repeat(64) });
  const measuredTarget = measuredCheckpoint && { ...measuredCheckpoint.head, registrations: { ...measuredCheckpoint.head.registrations,
    [registrationCoordinate]: registration } };
  if (!measuredCheckpoint || !measuredTarget || !leaving.length || !removalFits(bound, history, measuredCheckpoint, measuredTarget, registration)) return "unavailable";
  let digest = currentAudit.digest, position = currentAudit.last;
  for (const row of closedCopies) {
    position++;
    const audit = { created: currentAudit.created, last: position };
    const unsigned = auditRecord(digest, row.candidate, audit);
    const record = { ...unsigned, audit: { ...audit, digest: auditRecordDigest(unsigned) } };
    const existing = archive.records[position - 1];
    if (existing ? !isDeepStrictEqual(existing, record)
      : !await appendAuditRecord(bound.manager, current.space, bound.placement.incarnation, row.candidate.auditNumber, record)) return "unavailable";
    if (!await readAuditRecord(bound.manager, current.space, position, row.candidate.auditNumber, record)) return "unavailable";
    digest = record.audit.digest;
  }
  const audit = { created: currentAudit.created, last: position, digest };
  checkpoint = removalCheckpoint(history, leaving, audit);
  target = checkpoint && { ...checkpoint.head, registrations: { ...checkpoint.head.registrations, [registrationCoordinate]: registration } };
  if (!checkpoint || !target || !removalFits(bound, history, checkpoint, target, registration)) return "unavailable";
  const heldArchive = await readAuditArchive(bound.manager, bound.placement.account, bound.placement.space, bound.placement.incarnation,
    audit, bound.limits.maxMessageSize);
  if (!heldArchive || heldArchive.records.length !== audit.last || !await auditArchiveMatches(bound.manager, heldArchive, current.space)) return "unavailable";
  return checkpointRequestLog(bound, history, target, { kind: "registration", epoch: bound.epoch, ref: registration.attempt },
    undefined, checkpoint, audit);
}

async function recoverRow(bound: LogBinding, history: RequestLogHistory, key: string, row: Registration,
  proved: (snapshot: RegistrationSnapshot) => boolean,
) {
  const allocation = history.rows.get(row.attempt);
  if (!allocation) return undefined;
  if (!allocation.slots) return history;
  const previous = history.snapshot!, { head } = previous, { now } = head;
  const floor = liveFloor(head);
  if (!row.terminal) {
    const stamp = operationStamp(row.operationId)!;
    if (allocation.recovery || floor === undefined || stamp < floor || now === null || !Number.isSafeInteger(head.fence + 1)
      || !bound.proofs.authority.excludes(allocation.epoch, bound.epoch, row.owner)
      || allocation.marker && history.snapshot!.revision === allocation.marker.position
        && !bound.proofs.witness.excludes(allocation.marker.position + 1, bound.epoch)) return undefined;
    const terminal: ChannelTagTerminal = { kind: "stop", phase: "before-target", reason: "A", at: now,
      predecessor: previous.revision, revision: tagPolicyRevision(rawTagPolicy(head)) };
    const after = { ...head, lastTime: now, fence: head.fence + 1, registrations: { ...head.registrations, [key]: { ...row, terminal } } };
    await publishPreparedTerminal(bound, history, after, key, after.registrations[key]!, true, proved);
    history = await readRequestLog(bound);
  }
  const current = history.snapshot!.head, state = history.rows.get(row.attempt);
  if (!state?.recovery || !current.registrations[key]?.terminal) return undefined;
  // Recovery initiates no cleanup append, because this revision has no supported way to hold the independent history proof through the
  // broker's acceptance of a cleanup record; a cleanup already stored is reconciled, otherwise the debt stays owed.
  return state.cleanup ? history : undefined;
}
