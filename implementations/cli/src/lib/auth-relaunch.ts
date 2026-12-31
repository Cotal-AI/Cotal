/** A foreground controller `up` on a user stack starts its auth member again after the member ends
 *  itself. Only that member is launched, under its own instance id and a fresh launch, and only when
 *  its exact process is positively dead, this process still holds the same stack, the broker and
 *  delivery were ready and still run as recorded, and no stop, teardown or replacement is pending.
 *  Every condition is read again under the stack operation lock right before the launch, after any
 *  backoff wait. Rapid failures are capped by a record that a restarted foreground `up` reads too. */
import { jitteredBackoffMs } from "@cotal-ai/core";
import { acquireMaintenanceLock, assertRecordIdentity, AUTH_PIDFILE, canonicalRoot, exitCode, isMaintenanceError, localProcessPath, parsePid, readPidfile, releaseMaintenanceLock, removePidPair, verifyIdentityPin, type MaintenanceLock } from "@cotal-ai/workspace";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { exitedUnreaped, observeServiceProcess, serviceInstances, type ServiceInstance } from "./service-instances.js";
import { assertNoServiceUnitAttempts, exitedWithoutStop, retainedStopRequest, settleExitedInstances, startProcessService } from "./service-process.js";
import { readStackJournal, stackMaintenanceFence, STACK_DEFINITION, writeStackJournal, type StackJournal, type StackMember } from "./stack-journal.js";
import { owningSystemdUnit } from "./systemd-supervision.js";
import { heldByThisProcess } from "./foreground-hold.js";
import { authRelaunchRecordPath, readRelaunchRecord, removeAuthRelaunchRecord, writeRelaunchRecord, type RelaunchRecord, type RelaunchRecordRead } from "./auth-relaunch-record.js";

/** Relaunches allowed inside the window; a further stop inside it ends the hold. */
const AUTH_RELAUNCH_MAX_ATTEMPTS = 5;
/** Relaunches further apart than this are separate events and do not add up to the cap. */
const AUTH_RELAUNCH_WINDOW_MS = 10 * 60_000;
/** A relaunched member that stays ready this long started properly, so the count starts again. */
const AUTH_RELAUNCH_STABLE_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 1_000, BACKOFF_CAP_MS = 60_000;

/** What the checks under the lock decided: refuse this attempt, end on the cap with what the record
 *  read, or launch from these inputs. */
type Admission = { kind: "refused" } | { kind: "capped"; read: RelaunchRecordRead } | { kind: "launch"; definition: ServiceDefinitionSnapshot; value: ServiceInstance; record: RelaunchRecord };
const REFUSED: Admission = { kind: "refused" };

const recentAttempts = (record: RelaunchRecord, now: number) => record.attempts.filter((a) => now - Date.parse(a.at) < AUTH_RELAUNCH_WINDOW_MS);
/** A cap holds for the window from when it was reached; a time that does not parse keeps it held. */
const capHolds = (record: RelaunchRecord, now: number) => record.cappedAt !== undefined && !(now - Date.parse(record.cappedAt) >= AUTH_RELAUNCH_WINDOW_MS);
const counted = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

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

function capLine(read: RelaunchRecordRead, now: number, depsUp: boolean): string {
  const rest = depsUp ? " The rest of the stack is still running." : "";
  if (read.kind === "unreadable") return `The auth service stopped and was not started again.${rest}\n`;
  const recent = recentAttempts(read.record, now);
  const first = recent.length ? Date.parse(recent[0]!.at) : now;
  const minutes = Math.max(1, Math.ceil((now - first) / 60_000));
  return `The auth service stopped ${counted(recent.length + 1, "time", "times")} in ${counted(minutes, "minute", "minutes")} and was not started again.${rest}\n`;
}

/** The relaunch half of a foreground hold over `held`, a user stack's journal. `tick` runs from the
 *  hold's one-second check and resolves to an exit code only when the cap ends the hold. */
export function authRelauncher(root: string, held: StackJournal) {
  const space = held.space, recordPath = authRelaunchRecordPath(root, space);
  let deadline: number | undefined, inFlight: Promise<number | undefined> | undefined, cancelled = false, refusals = 0;
  const authRow = () => {
    const member = held.members.find((m) => m.role === "auth");
    return member?.instanceId ? serviceInstances(space, STACK_DEFINITION.auth).find((row) => row.name === member.instanceId) : undefined;
  };
  const deps = (journal: StackJournal): boolean => (["broker", "delivery"] as const).every((role) => previouslyReadyAndRunning(space, journal.members.find((m) => m.role === role)));
  /** Every condition, under the lock. Returns a refusal, the cap with what the record read, or the launch inputs. */
  const admit = (now: number): Admission => {
    const journal = readStackJournal(root)?.journal;
    if (!journal || journal.operation.id !== held.operation.id || journal.operation.phase !== held.operation.phase) return REFUSED;
    if (!heldByThisProcess(root) || journal.members.some((m) => m.replacement !== undefined) || stackMaintenanceFence(root, journal).fenced) return REFUSED;
    const member = journal.members.find((m) => m.role === "auth");
    const definition = serviceDefinitionStore(space).read(STACK_DEFINITION.auth);
    if (!member?.instanceId || !definition || definition.name !== member.definition) return REFUSED;
    const launch = definition.record.value.launch;
    if (launch.type !== "adapter" || typeof launch.options.root !== "string" || canonicalRoot(launch.options.root) !== canonicalRoot(journal.root)) return REFUSED;
    settleExitedInstances(definition);
    const value = serviceInstances(space, STACK_DEFINITION.auth).find((r) => r.name === member.instanceId)?.record.value;
    if (!value || value.definitionRevision !== definition.record.revision) return REFUSED;
    if (retainedStopRequest(value) || value.state === "stopping" || value.state === "stopped") return REFUSED;
    const read = readRelaunchRecord(recordPath, value.instanceId);
    if (!exitedWithoutStop(value) && !processlessDead(value, read, now)) return REFUSED;
    try { assertNoServiceUnitAttempts(space, STACK_DEFINITION.auth); } catch { return REFUSED; }
    if (!deps(journal)) return REFUSED;
    if (read.kind === "unreadable" || capHolds(read.record, now) || recentAttempts(read.record, now).length >= AUTH_RELAUNCH_MAX_ATTEMPTS) return { kind: "capped", read };
    return { kind: "launch", definition, value, record: { v: 1, instanceId: read.record.instanceId, attempts: read.record.attempts } };
  };
  /** Clear only the dead member's own pid pair: its pid, proven gone or reused, removed under its own lock. */
  const clearOwnPidPair = (value: ServiceInstance): boolean => {
    const path = localProcessPath(AUTH_PIDFILE, { root, space });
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
    writeStackJournal(root, snapshot, { ...snapshot.journal, members: snapshot.journal.members.map((m) => m.role === "auth" ? { ...m, process: { pid: process_.pid, token: process_.token } } : m), updatedAt: new Date().toISOString() });
  };
  const attempt = async (): Promise<number | undefined> => {
    const now = Date.now();
    let lock: MaintenanceLock;
    try { lock = acquireMaintenanceLock(root, { operation: "foreground up auth relaunch" }); }
    catch (error) { if (isMaintenanceError(error) && error.code === "lock-held") return undefined; throw error; }
    try {
      const admitted = admit(now);
      if (admitted.kind === "refused") { refusals++; return undefined; }
      if (admitted.kind === "capped") {
        const read = admitted.read;
        // An unreadable record keeps its bytes; a readable one records when the cap was reached.
        if (read.kind === "record" && !capHolds(read.record, now)) writeRelaunchRecord(recordPath, { ...read.record, cappedAt: new Date(now).toISOString() });
        const journal = readStackJournal(root)?.journal;
        process.stderr.write(capLine(read, now, journal !== undefined && deps(journal)));
        return exitCode("failed", "OPERATION_FAILED");
      }
      if (!clearOwnPidPair(admitted.value)) { refusals++; return undefined; }
      refusals = 0;
      const record = admitted.record;
      record.attempts.push({ launchRequestId: null, at: new Date(now).toISOString() });
      writeRelaunchRecord(recordPath, record);
      process.stderr.write(`The auth service stopped unexpectedly; starting it again (attempt ${recentAttempts(record, now).length} of ${AUTH_RELAUNCH_MAX_ATTEMPTS}).\n`);
      let started: Awaited<ReturnType<typeof startProcessService>> | undefined;
      try { started = await startProcessService(admitted.definition, { instance: admitted.value.instanceId, keepScope: process.platform === "linux" && owningSystemdUnit() !== undefined }); }
      catch { started = undefined; }
      finally {
        const launched = serviceInstances(space, STACK_DEFINITION.auth).find((r) => r.name === admitted.value.instanceId)?.record.value.launchRequestId;
        record.attempts.at(-1)!.launchRequestId = launched !== admitted.value.launchRequestId ? launched ?? null : null;
        writeRelaunchRecord(recordPath, record);
      }
      const relaunched = started?.instance.record.value.process;
      if (relaunched) nameInJournal(relaunched);
      return undefined;
    } finally { releaseMaintenanceLock(lock); }
  };
  /** A member that stayed ready long enough clears the count. Nothing else clears it but a whole-stack stop. */
  const clearIfStable = (value: ServiceInstance, now: number) => {
    const ready = value.adapterReadiness;
    if (!ready || observeServiceProcess(value) !== "running" || now - Date.parse(ready.observedAt) < AUTH_RELAUNCH_STABLE_MS) return;
    const read = readRelaunchRecord(recordPath, value.instanceId);
    if (read.kind === "record" && read.record.attempts.length > 0) removeAuthRelaunchRecord(root, space);
  };
  function due(): Promise<number | undefined> {
    const now = Date.now();
    const value = authRow()?.record.value;
    if (!value || value.state === "stopping" || value.state === "stopped") return Promise.resolve(undefined);
    const state = observeServiceProcess(value);
    if (value.process && state === "running") { deadline = undefined; clearIfStable(value, now); return Promise.resolve(undefined); }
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
    inFlight = attempt().finally(() => { inFlight = undefined; deadline = undefined; });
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
