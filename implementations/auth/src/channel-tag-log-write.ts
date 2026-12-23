import { randomUUID } from "node:crypto";
import { appendRequestLog, ChannelTagStoreUnavailable, readRequestLog, terminalFits, type LogBinding, type RequestLogHistory } from "./channel-tag-log-broker.js";
import { logDigest, rawTagPolicy, validateLogTerminal } from "./channel-tag-log-records.js";
import { operationStamp } from "./channel-tag-input.js";
import { liveFloor, recoveryRows, type ChannelTagAppendResult, type Recovery, type Registration, type RegistrationHead, type RegistrationSnapshot } from "./channel-tag-store.js";
import type { TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { tagPolicyRevision, type ChannelTagTerminal } from "./channel-tag-terminal.js";

const ownMarkers = new WeakMap<LogBinding, { attempt: string; markerId: string }>();

/** True only when the marker this binding last prepared for the attempt is the attempt's marker and the point after it is its reserved terminal. */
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
