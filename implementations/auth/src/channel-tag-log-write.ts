import { randomUUID } from "node:crypto";
import { appendRequestLog, ChannelTagStoreUnavailable, checkpointFits, checkpointRequestLog, readRequestLog, terminalFits,
  type LogBinding, type RequestLogHistory } from "./channel-tag-log-broker.js";
import { logDigest, rawTagPolicy, validateLogTerminal } from "./channel-tag-log-records.js";
import { operationStamp } from "./channel-tag-input.js";
import { liveFloor, recoveryRows, type ChannelTagAppendResult, type Recovery, type Registration, type RegistrationAudit, type RegistrationHead,
  type RegistrationSnapshot } from "./channel-tag-store.js";
import { auditRecord, auditRecordDigest, encodeAuditRecord, putAuditRecord, readAuditArchive, type AuditSave } from "./channel-tag-audit-archive.js";
import { publicTagSaveAudit } from "./channel-tag-save-records.js";
import type { TagGate6Authority, TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { tagPolicyRevision, verifiedTagTerminal, type ChannelTagTerminal, type StoredTagTerminal } from "./channel-tag-terminal.js";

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

/** A registration that may leave. Only a stored result has a save, and only that one is copied. */
export type Removable = Readonly<{ key: string; row: Registration; save?: AuditSave }>;

const emptyWork = ({ work }: StoredTagTerminal) => !work.gains.length && !work.losses.length && !work.controls.length && !work.native.length
  && work.charges.member === null && work.charges.outside === null;

export function removableRows(history: RequestLogHistory): Removable[] {
  const { snapshot } = history, floor = snapshot && liveFloor(snapshot.head), removable: Removable[] = [];
  if (!snapshot || floor === undefined) return removable;
  for (const [attempt, { key, marker }] of history.rows) {
    const row = snapshot.head.registrations[key], stamp = row && operationStamp(row.operationId);
    if (row?.attempt !== attempt || stamp === undefined || stamp >= floor) continue;
    const terminal = verifiedTagTerminal(row, snapshot);
    if (terminal === "unknown") continue;
    if (terminal?.kind !== "stored") removable.push({ key, row });
    else if (marker && emptyWork(terminal) && publicTagSaveAudit(row)) {
      removable.push({ key, row, save: { attempt, position: marker.position + 1, id: marker.terminalId, digest: marker.digest } });
    }
  }
  return removable;
}

const auditNumber = ({ row }: Removable) => row.terminal?.kind === "stored" ? row.terminal.audit.seq : 0;

/** Make room for one registration: copy the results that may leave into the archive, then land a checkpoint without their registrations. */
export async function removeForRegistration(bound: LogBinding, history: RequestLogHistory, key: string, registration: Registration,
  gate: TagGate6Authority,
): Promise<ChannelTagAppendResult> {
  const head = history.snapshot?.head, audit = head?.audit, floor = head && liveFloor(head);
  if (!head || !audit || floor === undefined) return "unavailable";
  const event = { kind: "registration", epoch: bound.epoch, ref: registration.attempt } as const;
  const without = (rows: readonly Removable[], end: RegistrationAudit) => {
    const attempts = new Set(rows.map(({ row }) => row.attempt));
    const stays = Object.fromEntries(Object.entries(head.registrations).filter(([, row]) => !attempts.has(row.attempt)));
    return { target: { ...head, floor, audit: end, registrations: { ...stays, [key]: registration } }, leaving: { attempts, audit: end } };
  };
  // On paper the digest is 64 zeros: the real one comes with the last copy and has the same length.
  const helps = (rows: readonly Removable[]) => {
    const { target, leaving } = without(rows, { ...audit, last: audit.last + rows.filter(({ save }) => save).length, digest: "0".repeat(64) });
    return rows.length > 0 && checkpointFits(bound, history, target, event, leaving);
  };
  const removable = removableRows(history);
  if (!helps(removable)) return "unavailable";
  const { account, space, incarnation } = bound.placement;
  const records = await readAuditArchive(bound.manager, account, space, incarnation, audit, bound.limits.maxMessageSize);
  if (!records) return "unavailable";
  // Copies of an earlier try follow the head's last record. Each has to be the exact record of a registration that may leave now.
  const earlier: Removable[] = [];
  for (const record of records.slice(audit.last)) {
    const candidate = removable.find(({ row }) => row.attempt === record.save.attempt);
    const expected = candidate && auditRecord(record.previous, candidate.row, candidate.save);
    if (!candidate || !expected || encodeAuditRecord(expected) !== encodeAuditRecord(record)) return "unavailable";
    earlier.push(candidate);
  }
  // From here a refusal may leave closed attempts and provisional copies, but no registration leaves until the checkpoint lands.
  const closed: Removable[] = [];
  for (const candidate of removable) {
    try {
      if (await gate.close(space, candidate.key, candidate.row.attempt) === true) closed.push(candidate);
    } catch { /* it stays, and a later removal asks again */ }
  }
  if (!earlier.every(candidate => closed.includes(candidate)) || !helps(closed)) return "unavailable";
  const rest = closed.filter(candidate => candidate.save && !earlier.includes(candidate)).sort((left, right) => auditNumber(left) - auditNumber(right));
  let { last, digest } = audit;
  for (const candidate of [...earlier, ...rest]) {
    const record = auditRecord(digest, candidate.row, candidate.save);
    if (!record || !await putAuditRecord(bound.manager, space, incarnation, last + 1, record)) return "unavailable";
    last++;
    digest = auditRecordDigest(record);
  }
  const { target, leaving } = without(closed, { ...audit, last, digest });
  return checkpointRequestLog(bound, history, target, event, leaving);
}
