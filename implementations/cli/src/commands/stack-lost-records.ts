/** Explicit signal stop when a stack's launching home has lost all exact instance records.
 * The root journal must retain its launch-time home, host and member creation pins. */
import { resolve } from "node:path";
import type { ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, ConfirmationRequired, assertRecordIdentity, homeCotalDir, isWorkspaceTargetError, loadMeshes, localProcessOwnerStatus, presentationOf, probeLiveness, readMaintenanceLockHolder, recordOperationSpace, releaseMaintenanceLock, stackHomeRemedy, writeResult, type Report } from "@cotal-ai/workspace";
import { serviceInstances, serviceInstanceStore } from "../lib/service-instances.js";
import { assertNoServiceUnitAttempts } from "../lib/service-process.js";
import { acquireStackOperationLock, newStackOperation, readStackJournal, recordedProcessesUnder, stackMaintenanceFence, stackOperationUnsettled, stackRecoveryHost, stackStartedWithoutManager, writeStackJournal, type StackJournal, type StackJournalSnapshot, type StackMember } from "../lib/stack-journal.js";

const ORDER = ["manager", "delivery", "auth", "broker"];
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function unconfirmedLaunches(journal: StackJournal): StackMember[] {
  if (journal.operation.kind !== "up" || !stackOperationUnsettled(journal)) return [];
  return journal.members.filter((row) => row.instanceId === null && (row.state === "planned" || row.state === "unknown"));
}

/** Missing launch evidence also includes a child whose instance ID never reached the root journal. */
export function stackRecordsLost(snapshot: StackJournalSnapshot): boolean {
  const space = snapshot.journal.space, store = serviceInstanceStore(space);
  return snapshot.journal.members.some((row) => row.instanceId !== null && store.read(row.instanceId) === undefined)
    || (unconfirmedLaunches(snapshot.journal).length > 0 && snapshot.journal.members.every((row) => serviceInstances(space, row.definition).length === 0));
}

function members(journal: StackJournal): StackMember[] {
  const target = { root: journal.root, space: journal.space };
  const refuse = (message: string): never => { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", message, { target, remedy: stackHomeRemedy(journal.recovery?.home, "restore") }); };
  if (process.platform !== "linux") refuse("recovery from missing stack instance records requires Linux; no member was stopped");
  if (!journal.recovery || journal.recovery.home !== resolve(homeCotalDir()) || journal.recovery.host !== stackRecoveryHost())
    refuse("the stack's member records are missing here, and its journal does not pin this launching home, machine, boot and account; no member was stopped");
  if (stackMaintenanceFence(journal.root, journal).fenced || !["up", "down"].includes(journal.operation.kind))
    refuse("the stack retains a maintenance operation; missing-record recovery cannot decide it and no member was stopped");
  if (journal.members.some((row) => row.replacement !== undefined))
    refuse("the stack retains an unresolved replacement launch; no member was stopped");
  if (unconfirmedLaunches(journal).length) {
    const holder = readMaintenanceLockHolder(journal.root);
    if (holder?.operation === "foreground up" && localProcessOwnerStatus(holder.owner) === "alive")
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "a foreground startup is still in progress; no member was stopped", { target, remedy: "wait for startup to finish, then retry `cotal down --yes`" });
    refuse("the stack retains an unconfirmed launch without an instance identity; restore the original instance records before stopping, and no member was stopped");
  }
  const rows = journal.members.filter((row) => row.instanceId !== null);
  const store = serviceInstanceStore(journal.space);
  if (rows.some((row) => store.read(row.instanceId!) !== undefined))
    refuse("only some stack instance records are missing; restore the complete records before stopping, and no member was stopped");
  if (serviceInstances(journal.space).length)
    refuse("other service instance records remain in this space; restore the complete records before stopping, and no member was stopped");
  for (const row of rows) assertNoServiceUnitAttempts(journal.space, row.definition);
  if (rows.some((row) => row.process === undefined))
    refuse("the stack journal lacks a complete set of member creation pins; no member was stopped");
  if (loadMeshes().some((row) => row.space !== journal.space && row.server === journal.server))
    refuse("another registered space uses this broker address; missing-record recovery stopped nothing");
  const pids = new Set(rows.map((row) => row.process!.pid));
  if (recordedProcessesUnder(journal.root, [journal.space]).some((row) => row.pid === undefined || !pids.has(row.pid)))
    refuse("another or unreadable process record remains under this root; missing-record recovery stopped nothing");
  for (const row of rows) {
    const verdict = assertRecordIdentity(row.process!);
    if (!["match", "gone", "mismatch"].includes(verdict.kind))
      refuse(`the ${row.role} creation identity cannot be checked; no member was stopped`);
  }
  return rows.sort((a, b) => ORDER.indexOf(a.role) - ORDER.indexOf(b.role));
}

/** Creation-pinned members whose processes still match, when a completed stack has lost its home records.
 *  Empty unless every pinned member can be checked and the recovery scope would accept a stop. A
 *  broker-only stack is the one member; a Manager-backed stack is manager and broker. */
export function lostRecordsMembers(journal: StackJournal): { role: string; pid: number }[] {
  if (journal.operation.kind !== "up" || journal.operation.phase !== "completed") return [];
  const pinned = journal.members.filter((row) => row.instanceId !== null);
  if (pinned.length === 0 || pinned.some((row) => row.process === undefined)) return [];
  try {
    const rows = members(journal);
    if (rows.length !== pinned.length || rows.some((row) => assertRecordIdentity(row.process!).kind !== "match")) return [];
    return rows.map((row) => ({ role: row.role, pid: row.process!.pid }));
  } catch { /* A recovery refusal cannot establish running members from missing records. */ }
  return [];
}

/** Verified members when this folder's unresolved stack has lost its home records. */
export function lostRecordsRecovery(journal: StackJournal, unresolved: unknown, root: string, namedSpace?: string): { role: string; pid: number }[] | undefined {
  if (!isWorkspaceTargetError(unresolved)) return undefined;
  const { code, details } = unresolved;
  const matched = code === "not-started" && details.stackSpace === journal.space && details.root === root;
  const named = code === "unknown-space" && namedSpace === journal.space && details.requested === namedSpace && journal.root === root;
  if (!matched && !named) return undefined;
  const rows = lostRecordsMembers(journal);
  return rows.length > 0 ? rows : undefined;
}

/** The exact live broker in a completed, broker-only open stack that has lost its home records. */
export function lostRecordsBroker(journal: StackJournal): number | undefined {
  if (journal.mode !== "open" || !stackStartedWithoutManager(journal)) return undefined;
  const rows = lostRecordsMembers(journal);
  return rows.length === 1 && rows[0]?.role === "broker" ? rows[0].pid : undefined;
}

/** Recovery never recreates service authority or runs a native adapter with inferred records. */
export async function lostRecordsStackDown(root: string, values: ParsedArgs["values"]): Promise<void> {
  if (["with-agents", "abandon-stop", "abandon-launch", "preserve-state"].some((flag) => values[flag] !== undefined))
    throw new CommandFailure("refused", "USAGE_INVALID", "missing-record recovery takes only --space, --yes, --dry-run and presentation flags; no member was stopped");
  const presentation = presentationOf(values);
  const inspect = () => {
    const snapshot = readStackJournal(root);
    if (!snapshot) throw new CommandFailure("refused", "CONFLICT", "the stack journal disappeared before recovery; nothing was inferred");
    if (values.space !== undefined && values.space !== snapshot.journal.space)
      throw new CommandFailure("refused", "CONFLICT", "--space is not this folder's stack; no member was stopped");
    if (!stackRecordsLost(snapshot)) throw new CommandFailure("refused", "CONFLICT", "the stack instance records changed before recovery; run down again");
    return { snapshot, rows: members(snapshot.journal) };
  };
  const initial = inspect();
  recordOperationSpace(initial.snapshot.journal.space);
  const target = { root, space: initial.snapshot.journal.space };
  const preview = initial.rows.map((row) => ({ role: row.role, instanceId: row.instanceId, pid: row.process!.pid, process: assertRecordIdentity(row.process!).kind === "match" ? "running" : "gone" }));
  if (values["dry-run"] === true) {
    writeResult(presentation, { command: "down", target, result: { kind: "missing-records-stack-stop-preview", members: preview, dryRun: true, signalled: false }, noOp: true }, (): Report => ({ sections: [{ title: "Stack member records are missing", blocks: [
      { kind: "table", columns: [{ key: "role", label: "Member" }, { key: "instanceId", label: "Full instance" }, { key: "pid", label: "Pid" }, { key: "process", label: "Process" }], rows: preview.map((row) => ({ ...row, instanceId: row.instanceId!, pid: String(row.pid) })) },
      { kind: "lines", lines: ["Nothing was stopped or written. down --yes sends SIGTERM to the journal's creation-pinned members, manager first and broker last. It does not restore the missing service records."] },
    ] }] }));
    return;
  }
  const journal = initial.snapshot.journal;
  if (journal.operation.kind === "down" && journal.operation.phase === "completed" && initial.rows.every((row) =>
    (row.state === "stopped" || row.state === "already-stopped") && ["gone", "mismatch"].includes(assertRecordIdentity(row.process!).kind))) {
    writeResult(presentation, { command: "down", target, result: { kind: "missing-records-stack-stop", members: journal.members, recordsRestored: false }, noOp: true }, () => ({ sections: [{ title: "Stack is already stopped", blocks: [{ kind: "lines", lines: ["Every creation-pinned member is gone. No signal was sent or record changed."] }] }] }));
    return;
  }
  if (values.yes !== true) throw new ConfirmationRequired("stopping a stack whose instance records are missing requires --yes", { target, remedy: "run `cotal down --dry-run` to inspect its pinned members, then `cotal down --yes`" });
  const lock = acquireStackOperationLock(root, "down");
  try {
    let { snapshot, rows } = inspect();
    const operation = newStackOperation("down");
    const save = (phase: "applying" | "completed" | "unknown", member?: StackMember) => {
      snapshot = writeStackJournal(root, snapshot, { ...snapshot.journal, members: snapshot.journal.members.map((row) => row.role === member?.role ? member : row), operation: { ...operation, phase }, updatedAt: new Date().toISOString() });
    };
    save("applying");
    for (const row of rows) {
      // Never continue under records or broker-sharing scope that reappeared during an earlier stop.
      const current = readStackJournal(root);
      if (!current || current.sha256 !== snapshot.sha256) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the stack journal changed during recovery; later members were not stopped", { target });
      try { members(current.journal); }
      catch {
        save("unknown");
        throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the recovery scope changed after the stop began; recorded member outcomes were kept and later members were not stopped", { target, remedy: "restore the missing records or inspect the stack journal before running down again" });
      }
      const pin = row.process!, verdict = assertRecordIdentity(pin);
      if (verdict.kind === "match") {
        try { process.kill(pin.pid, "SIGTERM"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") { save("unknown"); throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the ${row.role} signal was not confirmed; later members were not stopped`, { target }); } }
        const deadline = Date.now() + (row.role === "manager" ? 90_000 : 30_000);
        while (assertRecordIdentity(pin).kind === "match" && probeLiveness(pin.pid) !== "dead" && Date.now() < deadline) await delay(100);
        const after = assertRecordIdentity(pin);
        if (after.kind !== "gone" && after.kind !== "mismatch") {
          save("unknown");
          throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the ${row.role} exit was not confirmed; later members were not stopped`, { target, remedy: "run `cotal down --yes` again once that member exits" });
        }
      } else if (verdict.kind !== "gone" && verdict.kind !== "mismatch") {
        save("unknown");
        throw new CommandFailure("unknown", "OPERATION_UNKNOWN", `the ${row.role} identity could not be verified; it and later members were not stopped`, { target });
      }
      save("applying", { ...row, state: verdict.kind === "match" ? "stopped" : "already-stopped" });
    }
    save("completed");
    writeResult(presentation, { command: "down", target, result: { kind: "missing-records-stack-stop", members: snapshot.journal.members, recordsRestored: false } }, () => ({ sections: [{ title: "Stack stopped from its journal pins", blocks: [{ kind: "lines", lines: ["Every recorded member exited. Missing home records were not recreated. Prepare this space again with space create before starting it."] }] }, { title: "Next", blocks: [{ kind: "commands", items: [{ command: `cotal space create ${target.space}`, description: "Prepare the space again here, then run `cotal up`" }] }] }] }));
  } finally { releaseMaintenanceLock(lock); }
}
