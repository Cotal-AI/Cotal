/** A later controller `cotal up` over a user stack whose auth member ended itself starts that one
 *  member again instead of refusing. It recovers exactly one state: the last operation was a completed
 *  `up` or `resume`, the broker and delivery were ready and still run as the journal records them, the
 *  auth member's exact recorded process is positively dead with no stop of ours behind it, its custody
 *  record names that dead process, no foreground `up` holds the stack, nothing is pending, the relaunch
 *  record can be read, and the request names no option the original start fixed. The evidence is
 *  captured before this `up` removes stale process records or replaces the journal; the act checks it
 *  again and launches only the auth member from its saved definition, under the same instance id. Any
 *  other state keeps the existing refusal. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTH_PIDFILE, canonicalRoot, CommandFailure, findMesh, localProcessPath, parsePid, readPidfile, removePidPair, userAuthStateDir, verifyIdentityPin } from "@cotal-ai/workspace";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { exitedUnreaped, observeServiceProcess, serviceInstances, type ServiceInstanceSnapshot } from "./service-instances.js";
import { exitedWithoutStop, retainedStopRequest, settleExitedInstances, startProcessService, stopProcessService } from "./service-process.js";
import { stackMaintenanceFence, STACK_DEFINITION, type StackJournalSnapshot, type StackMember } from "./stack-journal.js";
import { foregroundHolder } from "./foreground-hold.js";
import { previouslyReadyAndRunning } from "./stack-relaunch.js";
import { authRelaunchRecordPath, readRelaunchRecord, writeRelaunchRecord } from "./stack-relaunch-record.js";
import { userExchangeIssuer } from "../commands/meshes-add.js";

/** What the capture froze, before this `up` wrote anything. */
interface AuthRecoveryEvidence {
  readonly definition: ServiceDefinitionSnapshot;
  readonly instanceId: string;
  readonly launchRequestId: string;
  readonly process: { pid: number; token: string };
  readonly broker: StackMember;
  readonly delivery: StackMember;
  readonly publicUrl: string | undefined;
}
/** A capture that does not recover keeps the existing refusal; nothing names why. */
type Capture = { kind: "recover"; evidence: AuthRecoveryEvidence } | { kind: "refuse" };
const REFUSE: Capture = { kind: "refuse" };

const sameProcess = (a: { pid: number; token: string } | undefined, b: { pid: number; token: string } | undefined) => a !== undefined && b !== undefined && a.pid === b.pid && a.token === b.token;

/** The auth custody record of the fenced exit: absent, or naming `dead` with a pin that proves it gone,
 *  reused, or exited and not yet reaped. Returns false for anything else. */
function custodyOfDead(root: string, space: string, dead: { pid: number; token: string }): { path: string; raw: string | undefined; zombie?: { pid: number; token: string } } | false {
  const path = localProcessPath(AUTH_PIDFILE, { root, space });
  const raw = readPidfile(path);
  if (raw === undefined) return { path, raw };
  if (parsePid(raw) !== dead.pid) return false;
  const pin = verifyIdentityPin(path);
  if (pin.kind === "gone" || pin.kind === "mismatch") return { path, raw };
  return pin.kind === "match" && sameProcess(pin.record, dead) && exitedUnreaped(pin.record) ? { path, raw, zombie: pin.record } : false;
}

/** The read before any write. Its one write is the crash settlement `startProcessService` would make,
 *  under the definition's lock. */
export function captureAuthRecovery(root: string, space: string, recorded: StackJournalSnapshot | undefined, request: { idp?: string; authTimeout?: number }): Capture {
  const journal = recorded?.journal;
  if (!journal || journal.mode !== "user" || (journal.operation.kind !== "up" && journal.operation.kind !== "resume") || journal.operation.phase !== "completed") return REFUSE;
  if (canonicalRoot(journal.root) !== canonicalRoot(root) || journal.space !== space || journal.members.some((m) => m.replacement !== undefined)) return REFUSE;
  if (stackMaintenanceFence(root, journal).fenced || request.idp !== undefined || request.authTimeout !== undefined || foregroundHolder(root) !== undefined) return REFUSE;
  const member = (role: "broker" | "delivery" | "auth") => journal.members.find((m) => m.role === role);
  const broker = member("broker"), delivery = member("delivery"), auth = member("auth");
  if (!broker || !delivery || !previouslyReadyAndRunning(space, broker) || !previouslyReadyAndRunning(space, delivery)) return REFUSE;
  const definition = serviceDefinitionStore(space).read(STACK_DEFINITION.auth);
  if (!auth?.instanceId || !definition) return REFUSE;
  const launch = definition.record.value.launch;
  if (launch.type !== "adapter" || typeof launch.options.root !== "string" || canonicalRoot(launch.options.root) !== canonicalRoot(root)) return REFUSE;
  settleExitedInstances(definition);
  const rows = serviceInstances(space, STACK_DEFINITION.auth);
  if (rows.length !== 1 || rows[0]!.name !== auth.instanceId) return REFUSE;
  const value = rows[0]!.record.value;
  if (value.definitionRevision !== definition.record.revision || retainedStopRequest(value) || value.state === "stopping" || value.state === "stopped") return REFUSE;
  if (!exitedWithoutStop(value) || !value.process || !sameProcess(value.process, auth.process) || !custodyOfDead(root, space, value.process)) return REFUSE;
  // A relaunch record that cannot be read leaves the count unknown, so nothing is started over it.
  if (readRelaunchRecord(authRelaunchRecordPath(root, space), value.instanceId).kind === "unreadable") return REFUSE;
  return { kind: "recover", evidence: { definition, instanceId: value.instanceId, launchRequestId: value.launchRequestId, process: value.process, broker, delivery, publicUrl: findMesh(space)?.userAuth?.endpoints?.url } };
}

/** Whether the evidence still holds after this `up`'s own cleanup: the instance is the captured dead
 *  launch, its custody record is gone or still names that dead process, the broker and delivery are
 *  still ready and running as captured, and the saved definition is unchanged. */
function stillHolds(root: string, space: string, evidence: AuthRecoveryEvidence): boolean {
  const value = serviceInstances(space, STACK_DEFINITION.auth).find((row) => row.name === evidence.instanceId)?.record.value;
  if (!value || value.launchRequestId !== evidence.launchRequestId || !exitedWithoutStop(value) || !custodyOfDead(root, space, evidence.process)) return false;
  return previouslyReadyAndRunning(space, evidence.broker) && previouslyReadyAndRunning(space, evidence.delivery)
    && serviceDefinitionStore(space).read(STACK_DEFINITION.auth)?.record.revision === evidence.definition.record.revision;
}

/** Whether the new daemon serves as this space's exchange, at its own pid, and at the recorded public
 *  face when the stack has one (registration checks it the same way, verifyUserExchange). */
async function servesAsItself(root: string, space: string, pid: number, publicUrl: string | undefined): Promise<boolean> {
  let info: { url?: unknown; pid?: unknown; publicUrl?: unknown } | undefined;
  try { info = JSON.parse(readFileSync(join(userAuthStateDir(root, space, { readOnly: true }), "auth-service.json"), "utf8")) as typeof info; } catch { info = undefined; }
  if (typeof info?.url !== "string" || info.pid !== pid) return false;
  const served = typeof info.publicUrl === "string" ? info.publicUrl : info.url;
  const loopbackOnly = publicUrl === undefined || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(publicUrl);
  if (!loopbackOnly && served !== publicUrl) return false;
  const issuer = await fetch(new URL("health", info.url.endsWith("/") ? info.url : `${info.url}/`), { signal: AbortSignal.timeout(2_000) })
    .then(async (r) => r.status === 200 ? (await r.json() as { issuer?: unknown }).issuer : undefined).catch(() => undefined);
  return issuer === userExchangeIssuer(space);
}

/** The gate a later `up` passes for a user stack's auth member under a running broker: a running
 *  member passes as it is, a stopped one is recovered when the capture allows it. Returns whether this
 *  `up` started the member again; throws the existing refusal when it is stopped and not recovered. */
export async function passAuthGate(root: string, space: string, capture: Capture | undefined): Promise<boolean> {
  const rows = serviceInstances(space, STACK_DEFINITION.auth);
  if (rows.length === 1 && observeServiceProcess(rows[0]!.record.value) === "running") return false;
  if (await recoverAuthMember(root, space, capture)) return true;
  throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the user stack's auth service is stopped while its broker still runs; its native preparation runs only with a broker start, so it was not started from other material", { target: { root, space }, remedy: "stop the stack with bare `cotal down`, then run bare `cotal up`" });
}

/** Launch only the auth member from its saved definition, under the same instance id, once the capture
 *  still holds, and confirm it serves as itself; otherwise stop what was launched. On success the relaunch
 *  record loses its cap and keeps this recovery as an attempt, so the stable rule still counts from it.
 *  Returns the running instance, or undefined to keep the existing refusal. */
async function recoverAuthMember(root: string, space: string, capture: Capture | undefined): Promise<ServiceInstanceSnapshot | undefined> {
  if (capture?.kind !== "recover" || !stillHolds(root, space, capture.evidence)) return undefined;
  const evidence = capture.evidence;
  const recordPath = authRelaunchRecordPath(root, space);
  const read = readRelaunchRecord(recordPath, evidence.instanceId);
  if (read.kind === "unreadable") return undefined;
  // A dead process its parent has not reaped still matches its pin, so this up's stale record cleanup
  // keeps its pair; only that exact pair is removed here, under its record lock.
  const custody = custodyOfDead(root, space, evidence.process);
  if (!custody || (custody.zombie && custody.raw !== undefined && !removePidPair(custody.path, custody.raw, custody.zombie))) return undefined;
  let started: Awaited<ReturnType<typeof startProcessService>>;
  try { started = await startProcessService(evidence.definition, { instance: evidence.instanceId }); }
  catch { return undefined; }
  const process_ = started.instance.record.value.process;
  if (!process_ || !(await servesAsItself(root, space, process_.pid, evidence.publicUrl))) {
    await stopProcessService(evidence.definition, started.instance).catch(() => undefined);
    return undefined;
  }
  writeRelaunchRecord(recordPath, { v: 1, instanceId: evidence.instanceId, attempts: [...read.record.attempts, { launchRequestId: started.instance.record.value.launchRequestId, at: new Date().toISOString() }] });
  return started.instance;
}
