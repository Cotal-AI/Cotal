import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, homeCotalDir, readLocalRecordSource } from "@cotal-ai/workspace";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { isLockOwner, openVerified, queryDaemon } from "./client.js";
import { DAEMON_PROTOCOL_VERSION, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { readReceipt, writeReceipt } from "./install-receipt.js";
import type { UnitReceipt } from "./install.js";
import { readSourceEdit, resumeSourceEditLocked, sourceEditFile, sourceEditKey, writeRetainedSourceEdit, type RetainedManagerIdentity, type SourceEdit } from "./install-source-edit.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { offlineManagerOccurrences } from "./manager-unit-offline.js";
import { platformManagerHost } from "./manager-host-platform.js";
import { SEAT_HOLD_UNCONFIRMED } from "./manager-adoption.js";
import { encode, type DaemonStatus } from "./protocol.js";
import { moveHost, type MoveHost } from "./retained-service-host.js";
import { assertServiceRepairPair, repairReplies, repairReplyResult, sourceBytes, sourceDigest, sourceText } from "./service-repair.js";

const UNKNOWN_WORDS = "The background service was switched to this installation, but it hasn't answered yet. Cotal didn't stop your agents. Check again in a moment.";
const UNANSWERED_WORDS = "The background service didn't answer whether it can keep your agents running. Try again.";
export type RetainedMoveReview = { readonly pid: number; readonly birth: string; readonly version: string; readonly managers: readonly RetainedManagerIdentity[]; readonly receiptKey: string };
type MoveIntent = SourceEdit & { readonly retainedMove: NonNullable<SourceEdit["retainedMove"]> };
type SettledMove = { spaces: string[]; held: string[]; restored: boolean };
/** Repair can move the service without its Managers where each has its own unit and the definition can be replaced under a hold. */
export const movesInPlace = moveHost !== undefined;
function serviceHost(): MoveHost {
  if (!moveHost) throw new Error("This service cannot move its hosted Managers in place");
  return moveHost;
}

export function heldMoveSpaces(spaces: readonly string[]): string {
  return spaces.length ? ` ${spaces.join(", ")} ${spaces.length === 1 ? "doesn't" : "don't"} take new agents yet.` : "";
}

export function retainedMoveRestored(held: readonly string[]): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `This installation's service didn't start. The previous one runs the background service again. Cotal didn't stop your agents.${heldMoveSpaces(held)}`, { native: { code: "RETAINED_MOVE_RESTORED" } });
}

function changed(): CommandFailure {
  return new CommandFailure("refused", "CONFLICT", "The background service could not be moved as reviewed. Check it again. Cotal didn't stop your agents.", { native: { code: "PLAN_CHANGED" } });
}

function unknown(): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", UNKNOWN_WORDS, { native: { code: "RETAINED_MOVE_UNCONFIRMED" } });
}

function incomplete(): CommandFailure {
  return new CommandFailure("unknown", "OPERATION_UNKNOWN", "The background service change could not be confirmed. Cotal didn't stop your agents. Check again in a moment.", { native: { code: "RETAINED_MOVE_INCOMPLETE" } });
}

function busy(error: CommandFailure): CommandFailure {
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${String(error.native?.detail)} Nothing was changed.`, { native: { code: "HANDOFF_BUSY" } });
}

async function openRetainedStop(paths: DaemonPaths) {
  const socket = await openVerified({ paths });
  const replies = repairReplies(socket);
  async function request(commit = false, onSent?: () => void) {
    if (socket.destroyed || !socket.writable) throw new Error("the connection to the background service closed");
    const id = randomUUID().replaceAll("-", "");
    const answer = replies.read(id, commit ? 25_000 : 70_000);
    socket.write(encode({ v: DAEMON_PROTOCOL_VERSION, id, op: "daemon-retain-stop", ...(commit ? { commit: true } : moveHost?.mechanism === "scheduled-task" ? { holdChanges: true } : {}) }));
    onSent?.();
    return repairReplyResult(JSON.parse(await answer), id, "daemon-retain-stop");
  }
  return {
    commit: (onSent?: () => void) => request(true, onSent),
    async hold() {
      const deadline = performance.now() + 3000;
      for (;;) {
        try { return await request(); }
        catch (error) {
          if (!(error instanceof CommandFailure) || error.native?.code !== "HANDOFF_BUSY" ||
            !String(error.native.detail).startsWith("an earlier check has not finished;") || performance.now() >= deadline) throw error;
          await delay(100);
        }
      }
    },
    close() { socket.on("error", () => {}); replies.close(); socket.destroy(); },
  };
}

async function reviewManagers(paths: DaemonPaths, home: string | undefined, status: DaemonStatus): Promise<RetainedMoveReview> {
  const owner = readLifetimeRecord(paths.lock);
  if (!owner?.start || owner.pid !== status.pid || processBirth(owner.pid) !== owner.start) throw changed();
  const units = await offlineManagerOccurrences(paths, home ?? homeCotalDir());
  const live = (status.managers ?? []).filter(row => row.pid !== undefined);
  if (units.length !== live.length || units.length > 256) throw changed();
  const liveBySpace = new Map(live.map(row => [row.space, row]));
  if (liveBySpace.size !== live.length) throw changed();
  const managers = units.map(unit => {
    const row = liveBySpace.get(unit.space);
    if (!row?.instanceId || row.pid !== unit.pid) throw changed();
    return { ...unit, instance: row.instanceId };
  }).sort((a, b) => a.space.localeCompare(b.space));
  const receipt = readReceipt(paths);
  if (!receipt || !isLockOwner(paths.lock, owner.pid, processBirth(owner.pid))) throw changed();
  return { pid: owner.pid, birth: owner.start, version: status.version, managers, receiptKey: `${receipt.installedAt}:${receipt.unitSha256}` };
}

/**
 * The recorded definition and its running service, exactly as the move needs them. Planning asks the same question,
 * so a service the move would refuse, such as one with a systemd override, gets the plan that stops agents.
 */
function recordedService(receipt: UnitReceipt, review: RetainedMoveReview) {
  const source = localSource(receipt);
  const run = serviceHost().running(receipt, source, review);
  if (!run || processBirth(review.pid) !== review.birth || receipt.unitSha256 !== sourceDigest(source, receipt.mechanism)) throw changed();
  return { source, run };
}

/** Nothing listens and the process the service recorded has ended, so no answer can still come. */
function stopped(paths: DaemonPaths, error: unknown): boolean {
  const owner = readLifetimeRecord(paths.lock);
  return error instanceof EndpointRefusal && error.code === "NOT_RUNNING" && !(owner?.start && processBirth(owner.pid) === owner.start);
}

/** `stopped` marks a service that isn't running: a move already approved for it may go on, a new plan must be read again. */
export async function planRetainedMove(paths: DaemonPaths, home: string | undefined): Promise<RetainedMoveReview | { busy: string; stopped?: true } | undefined> {
  let connection, answered = false;
  try {
    connection = await openRetainedStop(paths);
    const held = await connection.hold().catch(error => { answered = error instanceof CommandFailure && error.native !== undefined; throw error; });
    answered = true;
    const review = await reviewManagers(paths, home, held);
    const receipt = readReceipt(paths);
    if (!receipt) return undefined;
    recordedService(receipt, review);
    return review;
  } catch (error) {
    if (error instanceof CommandFailure && error.native?.code === "HANDOFF_BUSY") return { busy: String(error.native.detail) };
    // A lost answer says nothing about what the service can do, so it is never a reason to offer a move that stops agents.
    return answered ? undefined : { busy: UNANSWERED_WORDS, ...(stopped(paths, error) ? { stopped: true } : {}) };
  } finally { connection?.close(); }
}

function localSource(receipt: UnitReceipt): string {
  const source = sourceText(readLocalRecordSource(receipt.unitPath, 64 * 1024, true), receipt.mechanism);
  if (source === undefined) throw changed();
  return source;
}

function writePair(paths: DaemonPaths, intent: SourceEdit, next: boolean, expectedSource?: string): void {
  const current = readReceipt(paths);
  if (!current) throw changed();
  const host = serviceHost(), before = localSource(intent.receipt);
  assertServiceRepairPair(intent, current, before);
  if (expectedSource !== undefined && before !== expectedSource) throw changed();
  const source = next ? intent.nextSource : intent.previousSource;
  const receipt = next ? { ...intent.receipt, unitSha256: sourceDigest(source, intent.receipt.mechanism) } : intent.receipt;
  host.assertSource(receipt.unitPath, sourceDigest(before, receipt.mechanism));
  if (source !== before) writeSecretFileAtomic(receipt.unitPath, sourceBytes(source, receipt.mechanism));
  host.assertSource(receipt.unitPath, receipt.unitSha256);
  if (current.unitSha256 !== receipt.unitSha256) writeReceipt(paths, receipt);
  host.publish(receipt, [intent.previousSource, intent.nextSource]);
}

function verifiedMoveOwner(paths: DaemonPaths, home: string | undefined, intent: MoveIntent, status: DaemonStatus, restored: boolean): boolean {
  const host = serviceHost(), move = intent.retainedMove;
  const source = restored ? intent.previousSource : intent.nextSource;
  const receipt = readReceipt(paths);
  const owner = readLifetimeRecord(paths.lock);
  if (!receipt || !owner?.start || owner.pid !== status.pid || status.version !== (restored ? move.oldVersion : move.nextVersion)) return false;
  if (receipt.unitSha256 !== sourceDigest(source, receipt.mechanism) || processBirth(owner.pid) !== owner.start) return false;
  host.assertRecorded(paths, home, receipt);
  assertServiceRepairPair(intent, receipt, localSource(receipt));
  if (!restored && owner.pid === move.oldPid && owner.start === move.oldBirth) return false;
  const process = { pid: owner.pid, birth: owner.start };
  // The process that was reviewed before the move started from an earlier definition when the start line was changed since, so its program can't be compared.
  const reviewed = restored && owner.pid === move.oldPid && owner.start === move.oldBirth;
  return (reviewed ? host.running(receipt, source, process) !== undefined : host.runsRecorded(paths, home, receipt, source, process))
    && processBirth(owner.pid) === owner.start && isLockOwner(paths.lock, owner.pid, owner.start);
}

async function adoptedManagers(paths: DaemonPaths, home: string | undefined, status: DaemonStatus, expected: readonly RetainedManagerIdentity[]) {
  const survivors = () => expected.filter(row => platformManagerHost.alive({ pid: row.pid, birth: row.birth, launch: "" }));
  const survivingSpaces = new Set(survivors().map(row => row.space));
  const units = survivingSpaces.size ? await offlineManagerOccurrences(paths, home ?? homeCotalDir(), survivingSpaces) : [];
  const live = survivors();
  const rows = status.managers ?? [];
  if (!live.every(row => units.some(unit => unit.space === row.space && unit.unit === row.unit && unit.pid === row.pid && unit.birth === row.birth)
    && rows.some(manager => manager.space === row.space && manager.pid === row.pid && manager.instanceId === row.instance))) return;
  if (!isLockOwner(paths.lock, status.pid, processBirth(status.pid))) return;
  return { spaces: live.map(row => row.space), held: live.filter(row => rows.some(manager => manager.space === row.space && manager.pid === row.pid && manager.reason === SEAT_HOLD_UNCONFIRMED)).map(row => row.space) };
}

async function observeMove(paths: DaemonPaths, home: string | undefined, intent: MoveIntent, restored: boolean, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  let heldUntil: number | undefined;
  do {
    try {
      const reply = await queryDaemon({ paths, timeoutMs: Math.max(1, Math.min(5000, deadline - Date.now())) });
      if (reply.ok && verifiedMoveOwner(paths, home, intent, reply.result, restored)) {
        const adopted = await adoptedManagers(paths, home, reply.result, intent.retainedMove.managers);
        if (adopted) {
          // A Manager gives new agents back only once the new worker holds its authority, shortly after the service answers.
          heldUntil ??= Math.min(Date.now() + 20_000, deadline - 5000);
          if (!adopted.held.length || Date.now() >= heldUntil) return adopted;
        }
      }
    } catch { /* A partial observation is not proof of installation or adoption. */ }
    await delay(Math.max(0, Math.min(250, deadline - Date.now())));
  } while (Date.now() < deadline);
}

async function restoreWithoutOwner(paths: DaemonPaths, intent: MoveIntent): Promise<MoveIntent | undefined> {
  let exclusion;
  try { exclusion = excludeLifetime(paths.lock, false); }
  catch (error) { if (error instanceof EndpointRefusal && error.code === "LOCK_HELD") return; throw error; }
  try {
    const rollback = withPhase(paths, intent, "restoring");
    if (!await serviceHost().clear(intent.receipt, [intent.previousSource, intent.nextSource])) return;
    writePair(paths, rollback, false);
    return rollback;
  }
  finally { exclusion.release(); }
}

function withPhase(paths: DaemonPaths, intent: MoveIntent, phase: MoveIntent["retainedMove"]["phase"]): MoveIntent {
  const next = { ...intent, retainedMove: { ...intent.retainedMove, phase } };
  writeRetainedSourceEdit(paths, next);
  return next;
}

async function settleRetainedMove(paths: DaemonPaths, home: string | undefined, intent: MoveIntent, mayRestore: boolean, restored = intent.retainedMove.phase === "restoring"): Promise<SettledMove> {
  const result = await observeMove(paths, home, intent, restored);
  if (result) { rmSync(sourceEditFile(paths.state)); return { ...result, restored }; }
  if (!mayRestore) throw restored ? incomplete() : unknown();
  return restoreMoveWithoutOwner(paths, home, intent, restored);
}

async function restoreMoveWithoutOwner(paths: DaemonPaths, home: string | undefined, intent: MoveIntent, restored: boolean) {
  let rollback;
  try { rollback = await restoreWithoutOwner(paths, intent); } catch { throw incomplete(); }
  if (!rollback) throw restored ? incomplete() : unknown();
  try { await serviceHost().restart(paths, home, rollback.receipt, rollback.previousSource); }
  catch { /* A pending start may already have taken over; observe rather than starting again. */ }
  return settleRetainedMove(paths, home, rollback, false);
}

export async function moveRetainingManagers(paths: DaemonPaths, home: string | undefined, receipt: UnitReceipt, expected: RetainedMoveReview, version: string) {
  const host = serviceHost();
  // Prepared before the hold: a definition this installation can't make fails with its own reason.
  const next = host.render(paths, home, receipt);
  const connection = await openRetainedStop(paths).catch(() => { throw changed(); });
  let intent: MoveIntent | undefined;
  let commitSent = false;
  let commitAcknowledged = false;
  try {
    const held = await connection.hold();
    const review = await reviewManagers(paths, home, held);
    if (JSON.stringify(review) !== JSON.stringify(expected)) throw changed();
    const { source: previousSource, run } = recordedService(receipt, review);
    const prepared: MoveIntent = { v: 1, receipt, previousSource, nextSource: next, retainedMove: { oldPid: review.pid, oldBirth: review.birth,
      oldVersion: review.version, nextVersion: version, managers: review.managers, phase: "publishing" } };
    writeRetainedSourceEdit(paths, prepared);
    intent = prepared;
    writePair(paths, intent, true);
    const published = { ...receipt, unitSha256: sourceDigest(next, receipt.mechanism) };
    if (!host.undisturbed(published, next, review, run)) throw changed();
    intent = withPhase(paths, intent, "commit-pending");
    commitAcknowledged = await host.end(sent => connection.commit(sent), () => { commitSent = true; }, published, review, run);
    if (commitAcknowledged) {
      intent = withPhase(paths, intent, "committed");
      await host.start(published);
    }
  } catch (error) {
    const refused = error instanceof CommandFailure && typeof error.native?.detail === "string";
    if (!intent && error instanceof CommandFailure && refused && error.native?.code === "HANDOFF_BUSY") throw busy(error);
    if (!intent) throw changed();
    if (!commitSent || refused) {
      try {
        if (processBirth(intent.retainedMove.oldPid) !== intent.retainedMove.oldBirth) throw incomplete();
        intent = withPhase(paths, intent, "restoring");
        writePair(paths, intent, false);
        rmSync(sourceEditFile(paths.state));
      } catch { throw incomplete(); }
      throw changed();
    }
    // Transport loss does not tell us whether the old daemon accepted the commit.
  } finally { connection.close(); }
  if (!intent) throw changed();
  return settleRetainedMove(paths, home, intent, commitAcknowledged);
}

async function recoverRetainedMove(paths: DaemonPaths, home: string | undefined, expected: string) {
  const saved = readSourceEdit(paths.state);
  if (!saved?.retainedMove || sourceEditKey(saved) !== expected) throw changed();
  const intent = { ...saved, retainedMove: saved.retainedMove };
  const host = serviceHost();
  if (intent.receipt.daemonHome !== home || (intent.receipt.mechanism ?? "systemd-user") !== host.mechanism) throw changed();
  const source = localSource(intent.receipt);
  const receipt = readReceipt(paths);
  if (!receipt) throw changed();
  assertServiceRepairPair(intent, receipt, source);
  const onDisk = { ...receipt, unitSha256: sourceDigest(source, receipt.mechanism) };
  host.assertRecorded(paths, home, onDisk);
  const rollback = intent.retainedMove.phase === "committed" ? undefined : await restoreOriginalOwner(paths, intent);
  if (rollback) return settleRetainedMove(paths, home, rollback, false);
  // An interrupted write can leave either definition on disk. Repair its matching receipt
  // before observing that definition's owner. Only a lifetime exclusion permits changing sides.
  try { writePair(paths, intent, source === intent.nextSource, source); }
  catch { return restoreMoveWithoutOwner(paths, home, intent, source === intent.previousSource); }
  // An interruption can leave nothing running, and not every service manager starts the service by itself.
  await host.start(onDisk).catch(() => { /* Observing decides, and restores the previous definition if nothing answers. */ });
  return settleRetainedMove(paths, home, intent, true, source === intent.previousSource);
}

/** A new positive hold proves this old owner never accepted commit and excludes it while undoing publication. */
async function restoreOriginalOwner(paths: DaemonPaths, intent: MoveIntent): Promise<MoveIntent | undefined> {
  const { oldPid, oldBirth } = intent.retainedMove;
  if (processBirth(oldPid) !== oldBirth) return;
  const connection = await openRetainedStop(paths).catch(() => undefined);
  if (!connection) return;
  try {
    const held = await connection.hold().catch(error => {
      if (error instanceof CommandFailure && error.native?.code === "HANDOFF_BUSY") throw busy(error);
      return undefined;
    });
    if (held?.pid !== oldPid || processBirth(oldPid) !== oldBirth) return;
    try {
      const rollback = withPhase(paths, intent, "restoring");
      writePair(paths, rollback, false);
      return rollback;
    } catch { throw incomplete(); }
  } finally { connection.close(); }
}

export function resumeRetainedServiceMove(paths: DaemonPaths, home: string | undefined, expected: string) {
  return resumeSourceEditLocked(paths, () => recoverRetainedMove(paths, home, expected), expected);
}
