import { randomUUID } from "node:crypto";
import { appendRequestLog, ChannelTagStoreUnavailable, checkpointFits, checkpointRequestLog, readRequestLog, terminalFits, type LogBinding, type RequestLogHistory } from "./channel-tag-log-broker.js";
import { logDigest, rawTagPolicy, validateLogTerminal } from "./channel-tag-log-records.js";
import { operationStamp } from "./channel-tag-input.js";
import { liveFloor, recoveryRows, type ChannelTagAppendResult, type Recovery, type Registration, type RegistrationHead, type RegistrationSnapshot } from "./channel-tag-store.js";
import { auditRecord, encodeAuditRecord, putAuditRecord, readAuditArchive, type TagAuditRecord } from "./channel-tag-audit-archive.js";
import { publicTagSaveAudit } from "./channel-tag-save-records.js";
import type { TagGate6Authority, TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { tagPolicyRevision, verifiedTagTerminal, type ChannelTagTerminal } from "./channel-tag-terminal.js";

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

export type Removable = Readonly<{ key: string; row: Registration; record?: TagAuditRecord }>;
function emptyStoredWork(row: Registration) {
  if (row.terminal?.kind !== "stored") return false;
  const { work } = row.terminal;
  return !work.gains.length && !work.losses.length && !work.controls.length && !work.native.length
    && work.charges.member === null && work.charges.outside === null;
}

export function removableRows(history: RequestLogHistory): Removable[] {
  const snapshot = history.snapshot, floor = snapshot && liveFloor(snapshot.head);
  if (!snapshot || floor === undefined) return [];
  return [...history.rows].flatMap(([attempt, allocation]) => {
    const row = snapshot.head.registrations[allocation.key], marker = allocation.recovery ?? allocation.marker;
    const terminal = row && verifiedTagTerminal(row, snapshot), stamp = row && operationStamp(row.operationId);
    if (!row || row.attempt !== attempt || stamp === undefined || stamp >= floor || terminal === "unknown"
      || terminal?.kind === "stored" && (!marker || !emptyStoredWork(row) || !publicTagSaveAudit(row))
      || terminal && terminal.kind !== "stop" && terminal.kind !== "unchanged" && terminal.kind !== "stored") return [];
    const record = terminal?.kind === "stored" && marker ? auditRecord("0".repeat(64), row, marker.position + 1,
      marker.terminalId, marker.digest) : undefined;
    return [{ key: allocation.key, row, ...(record ? { record } : {}) }];
  });
}

function recordFor(previous: string, removable: Removable) {
  const marker = removable.record?.save;
  return marker ? auditRecord(previous, removable.row, marker.position, marker.id, marker.digest) : undefined;
}

export async function removeForRegistration(bound: LogBinding, history: RequestLogHistory, requested: RegistrationSnapshot["head"],
  registration: Registration, gate: TagGate6Authority,
): Promise<ChannelTagAppendResult> {
  const current = history.snapshot?.head, currentAudit = current?.audit;
  if (!current || !currentAudit) return "unavailable";
  let leaving = removableRows(history);
  const planFor = (rows: readonly Removable[], audit: NonNullable<RegistrationHead["audit"]>) => {
    const floor = liveFloor(current);
    if (floor === undefined) return undefined;
    const attempts = new Set(rows.map(row => row.row.attempt));
    const registrations = { ...current.registrations };
    const added = Object.entries(requested.registrations).find(([key]) => !Object.hasOwn(current.registrations, key));
    if (!added) return undefined;
    const head = { ...current, floor, audit, registrations };
    for (const row of rows) delete head.registrations[row.key];
    return { target: { ...head, registrations: { ...head.registrations, [added[0]]: registration } },
      leaving: { attempts, audit } };
  };
  const paperAudit = { ...currentAudit, last: currentAudit.last + leaving.filter(row => row.record).length, digest: "0".repeat(64) };
  const paper = planFor(leaving, paperAudit);
  if (!leaving.length || !paper || !checkpointFits(bound, history, paper.target,
    { kind: "registration", epoch: bound.epoch, ref: registration.attempt }, paper.leaving)) return "unavailable";
  const archive = await readAuditArchive(bound.manager, bound.placement.account, bound.placement.space, bound.placement.incarnation,
    currentAudit, bound.limits.maxMessageSize);
  if (!archive) return "unavailable";
  const byAttempt = new Map(leaving.map(row => [row.row.attempt, row]));
  const provisional = archive.records.slice(currentAudit.last);
  for (const record of provisional) {
    const row = byAttempt.get(record.save.attempt), expected = row && recordFor(record.previous, row);
    if (!expected || encodeAuditRecord(expected) !== encodeAuditRecord(record)) return "unavailable";
  }
  // From here a refusal may leave closed attempts and provisional copies, but no registration leaves until the checkpoint lands.
  const closed: Removable[] = [];
  for (const row of leaving) { try { if (await gate.close(current.space, row.key, row.row.attempt) === true) closed.push(row); } catch { /* retry later */ } }
  if (provisional.some(record => !closed.some(row => row.row.attempt === record.save.attempt))) return "unavailable";
  leaving = closed;
  const closedAudit = { ...currentAudit, last: currentAudit.last + leaving.filter(row => row.record).length, digest: "0".repeat(64) };
  const closedPlan = planFor(leaving, closedAudit);
  if (!leaving.length || !closedPlan || !checkpointFits(bound, history, closedPlan.target,
    { kind: "registration", epoch: bound.epoch, ref: registration.attempt }, closedPlan.leaving)) return "unavailable";
  const copied = new Set(provisional.map(record => record.save.attempt));
  const taken = provisional.map(record => byAttempt.get(record.save.attempt));
  if (taken.some(row => row === undefined)) return "unavailable";
  const rest = leaving.filter(row => row.record && !copied.has(row.row.attempt)).sort((left, right) => {
    const leftRecord = left.record, rightRecord = right.record;
    return leftRecord && rightRecord ? leftRecord.audit.seq - rightRecord.audit.seq : 0;
  });
  const ordered = [...taken.filter((row): row is Removable => row !== undefined), ...rest];
  const audit = { ...currentAudit };
  let digest = currentAudit.digest, position = currentAudit.last;
  for (const row of ordered) {
    const record = recordFor(digest, row); if (!record) return "unavailable"; position++;
    if (!await putAuditRecord(bound.manager, current.space, bound.placement.incarnation, position, record)) return "unavailable";
    digest = logDigest(encodeAuditRecord(record));
  }
  audit.last = position; audit.digest = digest;
  const finalPlan = planFor(leaving, audit);
  if (!finalPlan) return "unavailable";
  return checkpointRequestLog(bound, history, finalPlan.target,
    { kind: "registration", epoch: bound.epoch, ref: registration.attempt }, finalPlan.leaving);
}
