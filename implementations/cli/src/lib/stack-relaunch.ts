/** Foreground controller member relaunch. Delivery runs before auth. Each member has its own
 *  persisted backoff and cap, while every admission is read again under the stack lock. */
import { jitteredBackoffMs, rejectionText } from "@cotal-ai/core";
import { acquireMaintenanceLock, assertRecordIdentity, AUTH_PIDFILE, canonicalRoot, DELIVERY_PIDFILE, exitCode, isMaintenanceError, localProcessPath, parsePid, readPidfile, releaseMaintenanceLock, removePidPair, verifyIdentityPin, type MaintenanceLock } from "@cotal-ai/workspace";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { exitedUnreaped, observeServiceProcess, serviceInstances, type ServiceInstance } from "./service-instances.js";
import { assertNoServiceUnitAttempts, exitedWithoutStop, retainedStopRequest, settleExitedInstances, startProcessService } from "./service-process.js";
import { readStackJournal, stackMaintenanceFence, STACK_DEFINITION, writeStackJournal, type StackJournal, type StackMember, type StackRole } from "./stack-journal.js";
import { owningSystemdUnit } from "./systemd-supervision.js";
import { heldByThisProcess } from "./foreground-hold.js";
import { readRelaunchRecord, relaunchRecordPath, removeRelaunchRecord, writeRelaunchRecord, type RelaunchMember, type RelaunchRecord, type RelaunchRecordRead } from "./stack-relaunch-record.js";
import { awaitDeliveryPredecessorLease, captureDeliveryPredecessor, finishDeliveryReplacement, matchesDeliveryPredecessor, type DeliveryPredecessor } from "./stack-relaunch-delivery.js";

/** Relaunches allowed inside the window; a further stop inside it ends the hold. */
const RELAUNCH_MAX_ATTEMPTS = 5;
/** Relaunches further apart than this are separate events and do not add up to the cap. */
const RELAUNCH_WINDOW_MS = 10 * 60_000;
/** A relaunched member that stays ready this long started properly, so the count starts again. */
const RELAUNCH_STABLE_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 1_000, BACKOFF_CAP_MS = 60_000;

/** What the checks under the lock decided: refuse this attempt, end on the cap with what the record
 *  read, or launch from these inputs. */
type Admission = { kind: "refused" } | { kind: "capped"; read: RelaunchRecordRead } | { kind: "launch"; definition: ServiceDefinitionSnapshot; value: ServiceInstance; record: RelaunchRecord };
const REFUSED: Admission = { kind: "refused" };

const recentAttempts = (record: RelaunchRecord, now: number) => record.attempts.filter((a) => now - Date.parse(a.at) < RELAUNCH_WINDOW_MS);
/** A cap holds for the window from when it was reached; a time that does not parse keeps it held. */
const capHolds = (record: RelaunchRecord, now: number) => record.cappedAt !== undefined && !(now - Date.parse(record.cappedAt) >= RELAUNCH_WINDOW_MS);
const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const terminal = (line: string): number => {
  process.stderr.write(`${line}\n`);
  return exitCode("failed", "OPERATION_FAILED");
};

async function waitForDeliveryLease(predecessor: DeliveryPredecessor, space: string, cancelled: () => boolean): Promise<number | undefined | "free"> {
  let waited: Awaited<ReturnType<typeof awaitDeliveryPredecessorLease>>;
  try {
    waited = await awaitDeliveryPredecessorLease(predecessor, space, cancelled,
      (ms) => process.stderr.write(`The delivery daemon stopped unexpectedly; waiting ${Math.ceil(ms / 1000)}s for its shard-0 lease to expire before charging a replacement attempt.\n`));
  } catch (error) {
    return terminal(`The delivery replacement was not started because its predecessor's shard-0 lease could not be read: ${rejectionText(error)}.`);
  }
  if (waited === "free" || waited === "expired") return "free";
  if (waited === "aborted" && cancelled()) return undefined;
  const reason = waited === "rewritten" ? "was renewed or rewritten by a live holder"
    : waited === "other-holder" ? "is held by another delivery identity"
      : waited === "timeout" ? "did not expire within its bounded wait" : "could not be released safely";
  return terminal(`The delivery replacement was not started because its predecessor's shard-0 lease ${reason}. No launch attempt was charged.`);
}

async function runAttempt(role: RelaunchMember, predecessor: DeliveryPredecessor | undefined, space: string,
  cancelled: () => boolean, attempt: (predecessor?: DeliveryPredecessor) => Promise<number | undefined>): Promise<number | undefined> {
  try {
    if (predecessor) {
      const free = await waitForDeliveryLease(predecessor, space, cancelled);
      if (free !== "free") return free;
    }
    if (cancelled()) return undefined;
    return await attempt(predecessor);
  } catch (error) {
    return terminal(`The ${role === "delivery" ? "delivery daemon" : "auth service"} replacement ended on an internal relaunch failure: ${rejectionText(error)}.`);
  }
}

/** A broker or delivery member that was ready and still runs as recorded: the journal names its process,
 *  its record reads running (not stopping) at that process with no stop retained, the process is the
 *  one recorded at its birth, and the adapter's readiness evidence is bound to that same process. This is
 *  earlier readiness and current liveness, not a probe of the member's service. */
export function previouslyReadyAndRunning(space: string, member: StackMember | undefined): boolean {
  const recorded = member?.process;
  if (!member?.instanceId || !recorded) return false;
  const value = serviceInstances(space, member.definition).find((row) => row.name === member.instanceId)?.record.value;
  const process_ = value?.process, ready = value?.adapterReadiness;
  if (!value || value.state !== "running" || retainedStopRequest(value) || !process_ || process_.pid !== recorded.pid || process_.token !== recorded.token) return false;
  if (!ready || ready.process.pid !== process_.pid || ready.process.token !== process_.token) return false;
  return !exitedUnreaped(process_) && assertRecordIdentity(process_).kind === "match";
}

/** A failed launch that recorded no process counts as dead only when it is this stack's own last
 *  relaunch inside the window, or when the record cannot be read, which caps instead of launching. */
const processlessDead = (value: ServiceInstance, read: RelaunchRecordRead, now: number) => value.process === undefined && value.state === "failed"
  && (read.kind === "unreadable" || recentAttempts(read.record, now).at(-1)?.launchRequestId === value.launchRequestId);

function capLine(member: RelaunchMember, read: RelaunchRecordRead, now: number, depsUp: boolean): string {
  const label = member === "auth" ? "auth service" : "delivery daemon";
  const rest = depsUp ? " The rest of the stack is still running." : "";
  if (read.kind === "unreadable") return `The ${label} stopped and was not started again.${rest}\n`;
  const recent = recentAttempts(read.record, now);
  const first = recent.length ? Date.parse(recent[0]!.at) : now;
  const minutes = Math.max(1, Math.ceil((now - first) / 60_000));
  return `The ${label} stopped ${counted(recent.length + 1, "time", "times")} in ${counted(minutes, "minute", "minutes")} and was not started again.${rest}\n`;
}

/** The relaunch half of a foreground hold over `held`, a user stack's journal. `tick` runs from the
 *  hold's one-second check and resolves to an exit code only when the cap ends the hold. */
function memberRelauncher(root: string, held: StackJournal, role: RelaunchMember) {
  const space = held.space, recordPath = relaunchRecordPath(root, space, role);
  let deadline: number | undefined, inFlight: Promise<number | undefined> | undefined, cancelled = false, refusals = 0;
  const memberRow = () => {
    const member = held.members.find((m) => m.role === role);
    return member?.instanceId ? serviceInstances(space, STACK_DEFINITION[role]).find((row) => row.name === member.instanceId) : undefined;
  };
  const dependencies: readonly StackRole[] = role === "delivery" ? ["broker"] : ["broker", "delivery"];
  const deps = (journal: StackJournal): boolean => dependencies.every((dependency) => previouslyReadyAndRunning(space, journal.members.find((m) => m.role === dependency)));
  /** Every condition, under the lock. Returns a refusal, the cap with what the record read, or the launch inputs. */
  const admit = (now: number, predecessor?: DeliveryPredecessor): Admission => {
    const journal = readStackJournal(root)?.journal;
    if (!journal || journal.operation.id !== held.operation.id || journal.operation.phase !== held.operation.phase) return REFUSED;
    if (!heldByThisProcess(root) || journal.members.some((m) => m.replacement !== undefined) || stackMaintenanceFence(root, journal).fenced) return REFUSED;
    const member = journal.members.find((m) => m.role === role);
    const definition = serviceDefinitionStore(space).read(STACK_DEFINITION[role]);
    if (!member?.instanceId || !definition || definition.name !== member.definition) return REFUSED;
    const launch = definition.record.value.launch;
    if (launch.type !== "adapter" || typeof launch.options.root !== "string" || canonicalRoot(launch.options.root) !== canonicalRoot(journal.root)) return REFUSED;
    settleExitedInstances(definition);
    const value = serviceInstances(space, STACK_DEFINITION[role]).find((r) => r.name === member.instanceId)?.record.value;
    if (!value || value.definitionRevision !== definition.record.revision) return REFUSED;
    if (predecessor && !matchesDeliveryPredecessor(value, launch, predecessor)) return REFUSED;
    if (retainedStopRequest(value) || value.state === "stopping" || value.state === "stopped") return REFUSED;
    const read = readRelaunchRecord(recordPath, value.instanceId);
    if (!exitedWithoutStop(value) && !processlessDead(value, read, now)) return REFUSED;
    try { assertNoServiceUnitAttempts(space, STACK_DEFINITION[role]); } catch { return REFUSED; }
    if (!deps(journal)) return REFUSED;
    if (read.kind === "unreadable" || capHolds(read.record, now) || recentAttempts(read.record, now).length >= RELAUNCH_MAX_ATTEMPTS) return { kind: "capped", read };
    return { kind: "launch", definition, value, record: { v: 1, instanceId: read.record.instanceId, attempts: read.record.attempts } };
  };
  /** Clear only the dead member's own pid pair: its pid, proven gone or reused, removed under its own lock. */
  const clearOwnPidPair = (value: ServiceInstance): boolean => {
    const path = localProcessPath(role === "auth" ? AUTH_PIDFILE : DELIVERY_PIDFILE, { root, space });
    const raw = readPidfile(path);
    if (raw === undefined) return true;
    if (!value.process || parsePid(raw) !== value.process.pid) return false;
    const pin = verifyIdentityPin(path);
    if (pin.kind === "gone" || pin.kind === "mismatch") return removePidPair(path, raw, "stale");
    // An exited process its parent has not reaped still carries its start token, so the pin reads
    // match; it is removed only while the pin under the record lock still names that exact process.
    return pin.kind === "match" && pin.record.token === value.process.token && exitedUnreaped(pin.record) && removePidPair(path, raw, pin.record);
  };
  /** The stack journal names the member's current process, as a whole-stack `up` records it. */
  const nameInJournal = (process_: { pid: number; token: string }) => {
    const snapshot = readStackJournal(root);
    if (!snapshot || snapshot.journal.operation.id !== held.operation.id) return;
    writeStackJournal(root, snapshot, { ...snapshot.journal, members: snapshot.journal.members.map((m) => m.role === role ? { ...m, process: { pid: process_.pid, token: process_.token } } : m), updatedAt: new Date().toISOString() });
  };
  const attempt = async (predecessor?: DeliveryPredecessor): Promise<number | undefined> => {
    const now = Date.now();
    let lock: MaintenanceLock;
    try { lock = acquireMaintenanceLock(root, { operation: `foreground up ${role} relaunch` }); }
    catch (error) { if (isMaintenanceError(error) && error.code === "lock-held") return undefined; throw error; }
    try {
      if (cancelled) return undefined;
      const admitted = admit(now, predecessor);
      if (admitted.kind === "refused") { refusals++; return undefined; }
      if (admitted.kind === "capped") {
        const read = admitted.read;
        // An unreadable record keeps its bytes; a readable one records when the cap was reached.
        if (read.kind === "record" && !capHolds(read.record, now)) writeRelaunchRecord(recordPath, { ...read.record, cappedAt: new Date(now).toISOString() });
        const journal = readStackJournal(root)?.journal;
        process.stderr.write(capLine(role, read, now, journal !== undefined && deps(journal)));
        return exitCode("failed", "OPERATION_FAILED");
      }
      if (!clearOwnPidPair(admitted.value)) { refusals++; return undefined; }
      refusals = 0;
      const record = admitted.record;
      record.attempts.push({ launchRequestId: null, at: new Date(now).toISOString() });
      writeRelaunchRecord(recordPath, record);
      const label = role === "auth" ? "auth service" : "delivery daemon";
      process.stderr.write(`The ${label} stopped unexpectedly; starting it again (attempt ${recentAttempts(record, now).length} of ${RELAUNCH_MAX_ATTEMPTS}).\n`);
      let started: Awaited<ReturnType<typeof startProcessService>> | undefined;
      try { started = await startProcessService(admitted.definition, { instance: admitted.value.instanceId, keepScope: process.platform === "linux" && owningSystemdUnit() !== undefined }); }
      catch { started = undefined; }
      finally {
        const launched = serviceInstances(space, STACK_DEFINITION[role]).find((r) => r.name === admitted.value.instanceId)?.record.value.launchRequestId;
        record.attempts.at(-1)!.launchRequestId = launched !== admitted.value.launchRequestId ? launched ?? null : null;
        writeRelaunchRecord(recordPath, record);
      }
      if (started && role === "delivery") {
        const failure = await finishDeliveryReplacement(root, space, admitted.definition, started.instance);
        if (failure !== undefined) return terminal(failure);
      }
      const relaunched = started?.instance.record.value.process;
      if (relaunched) nameInJournal(relaunched);
      return undefined;
    } finally { releaseMaintenanceLock(lock); }
  };
  /** A member that stayed ready long enough clears the count. Nothing else clears it but a whole-stack stop. */
  const clearIfStable = (value: ServiceInstance, now: number) => {
    const ready = value.adapterReadiness;
    if (!ready || observeServiceProcess(value) !== "running" || now - Date.parse(ready.observedAt) < RELAUNCH_STABLE_MS) return;
    const read = readRelaunchRecord(recordPath, value.instanceId);
    if (read.kind === "record" && read.record.attempts.length > 0) removeRelaunchRecord(root, space, role);
  };
  const readyNow = (value: ServiceInstance): boolean => {
    const process_ = value.process, ready = value.adapterReadiness;
    return value.state === "running" && !retainedStopRequest(value) && process_ !== undefined && ready !== undefined
      && ready.process.pid === process_.pid && ready.process.token === process_.token
      && !exitedUnreaped(process_) && assertRecordIdentity(process_).kind === "match";
  };
  function due(): Promise<number | undefined> {
    const now = Date.now();
    const value = memberRow()?.record.value;
    if (!value || value.state === "stopping" || value.state === "stopped") return Promise.resolve(undefined);
    const state = observeServiceProcess(value);
    if (value.process && state === "running") {
      if (readyNow(value)) { deadline = undefined; clearIfStable(value, now); }
      return Promise.resolve(undefined);
    }
    const read = readRelaunchRecord(recordPath, value.instanceId);
    const dead = value.process ? ["gone", "previous-boot", "foreign-pid"].includes(state) : processlessDead(value, read, now);
    if (!dead) return Promise.resolve(undefined);
    if (deadline === undefined) {
      // Refused attempts lengthen the wait too, so a refusal that persists is retried less often.
      deadline = now + jitteredBackoffMs((read.kind === "record" ? recentAttempts(read.record, now).length : 0) + refusals, BACKOFF_BASE_MS, BACKOFF_CAP_MS);
      return Promise.resolve(undefined);
    }
    if (now < deadline) return Promise.resolve(undefined);
    // Without the lock first: a stop already begun or a dependency down takes no lock, so a stack
    // operation started elsewhere is never refused because this hold is checking every second.
    const journal = readStackJournal(root)?.journal;
    if (!journal || journal.operation.id !== held.operation.id || !deps(journal)) return Promise.resolve(undefined);
    let predecessor: DeliveryPredecessor | undefined;
    try { predecessor = role === "delivery" ? captureDeliveryPredecessor(root, space, held, recordPath) : undefined; }
    catch (error) {
      const code = terminal(`The delivery replacement was not started because its dead predecessor could not be verified: ${rejectionText(error)}.`);
      return Promise.resolve(code);
    }
    if (role === "delivery" && !predecessor) return Promise.resolve(terminal("The delivery replacement was not started because its dead predecessor could not be verified."));
    inFlight = runAttempt(role, predecessor, space, () => cancelled, attempt)
      .finally(() => { inFlight = undefined; deadline = undefined; });
    return inFlight.catch(() => undefined);
  }
  return {
    busy: (): boolean => inFlight !== undefined,
    /** Resolves once an attempt in flight has settled, whether it launched, refused or threw. */
    settled: (): Promise<unknown> => (inFlight ?? Promise.resolve()).catch(() => undefined),
    /** After this no attempt starts, and a backoff wait is dropped. An attempt in flight runs to its end. */
    cancel: (): void => { cancelled = true; deadline = undefined; },
    tick: (): Promise<number | undefined> => {
      if (cancelled || inFlight) return Promise.resolve(undefined);
      // A record that cannot be read now is read again on the next tick; the hold never ends on it.
      try { return due(); } catch { return Promise.resolve(undefined); }
    },
  };
}

export type StackRelauncher = ReturnType<typeof memberRelauncher>;

/** The foreground hold's ordered relaunchers. Delivery must tick before auth. */
export function stackRelaunchers(root: string, held: StackJournal): StackRelauncher[] {
  const member = (role: RelaunchMember) => held.members.some((m) => m.role === role && m.instanceId);
  return [member("delivery") ? memberRelauncher(root, held, "delivery") : undefined, held.mode === "user" && member("auth") ? memberRelauncher(root, held, "auth") : undefined]
    .filter((relauncher): relauncher is StackRelauncher => relauncher !== undefined);
}
