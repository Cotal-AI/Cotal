import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostname } from "node:os";
import { assertRecordIdentity, CommandFailure, darwinProcessBinding, osMachineId, type OsMachineId, SYSTEM_ID_SOURCES, type Win32SystemIdSource, MAX_IDLE_EXIT_SECONDS, readServiceIdleExit, readManagerRuntimeWarning, isCustodyPipe, win32ProcessBinding, homeCotalDir, identityRecord, localRecordAccess, oneLine, protectedLocalDirectory, serviceAdapterKernelStopResult, serviceAdapterReadiness, serviceAdapterStopResult, type ServiceAdapterKernelStopResult, type ServiceAdapterStopResult, serviceOperationId, spaceFromSegment, type ServiceAdapterReadiness, type ProcessIdentityRecord, spaceKey } from "@cotal-ai/workspace";
import { serviceSupervisorProjection } from "./service-supervision.js";
import type { ServiceAdapterPin } from "./service-adapters.js";
import { localRecordObject, localRecordText, ProtectedRecordStore, type LocalRecordSnapshot } from "./protected-records.js";

/** The machine and account an instance runs on. Linux and macOS add the boot ID and numeric UID.
 *  Windows has no boot ID, so it records the account's SID, and its instances name a custodian whose
 *  life stands for the current boot. Its machine comes from Windows' system ID, and `machineSource`
 *  records where Windows derived that ID: an ID from the registry changes on a clean install. */
export type ServiceHost = { machine: string; name: string } & (
  | { boot: string; uid: number; platform?: never; sid?: never; machineSource?: never }
  | { platform: "win32"; machineSource: Win32SystemIdSource; sid: string; boot?: never; uid?: never });
/** Windows only: the custodian that holds this incarnation's job, the pipe it answers on, and the
 *  name of the protected file beside this record that holds its capability. Never the capability. */
export interface ServiceCustody { custodian: ProcessIdentityRecord; pipe: string; capability: string }
export interface ServiceInstance {
  schemaVersion: 1;
  instanceId: string;
  definition: string;
  definitionRevision: string;
  space: string;
  host: ServiceHost;
  requestId: string;
  launchRequestId: string;
  state: "starting" | "running" | "stopping" | "stopped" | "failed" | "unknown";
  launcher: ProcessIdentityRecord;
  process?: ProcessIdentityRecord;
  custody?: ServiceCustody;
  readiness: "not-checked" | "process-running" | "http-reachable" | "adapter-process-running" | "endpoint-serving" | "broker-listener-reported";
  adapter?: ServiceAdapterPin;
  adapterReadiness?: Extract<ServiceAdapterReadiness, { state: "ready" }>;
  supervisorInvocationId?: string;
  nativeStopRequired?: true;
  nativeStop?: ServiceAdapterStopResult;
  /** The instance can be stopped only by its exact kernel-exit policy, never a generic signal path. */
  kernelStopRequired?: true;
  kernelStop?: ServiceAdapterKernelStopResult;
  /** The generic exact-PID stop's own receipt: this request signalled the pinned process and observed
   *  that exact process exit. Never written for an instance that was already gone. */
  processStop?: ServiceProcessStopReceipt;
  /** The maintenance attempt a controller resume launched this incarnation for. Never the
   *  attempt's handoff path or digest. */
  attempt?: { attemptId: string };
  /** The manager's `--idle-exit` for this launch, in seconds. Never saved in the definition. */
  managerIdleExit?: number;
  supervisor: "none";
  foreground: boolean;
  createdAt: string;
  updatedAt: string;
  exit?: { code: number | null; signal: string | null };
}
export type ServiceInstanceSnapshot = LocalRecordSnapshot<ServiceInstance>;
/** `job-terminate` is a Windows stop: the custodian terminated the instance's whole job. */
export interface ServiceProcessStopReceipt { kind: "process-exit"; requestId: string; process: ProcessIdentityRecord; signal: "SIGTERM" | "SIGKILL" | "job-terminate"; observedAt: string }

/** Closed reader for the generic stop receipt. */
export function serviceProcessStopReceipt(input: unknown): ServiceProcessStopReceipt {
  const value = localRecordObject(input, ["kind", "requestId", "process", "signal", "observedAt"]);
  if (Object.keys(value).length !== 5 || value.kind !== "process-exit" || !["SIGTERM", "SIGKILL", "job-terminate"].includes(String(value.signal))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the process stop receipt has an unsupported shape");
  let requestId: string;
  try { requestId = serviceInstanceId(localRecordText(value.requestId, 64)); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "the process stop receipt request ID is invalid"); }
  const observedAt = localRecordText(value.observedAt, 100);
  if (!Number.isFinite(Date.parse(observedAt))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the process stop receipt time is invalid");
  return { kind: "process-exit", requestId, process: identity(value.process), signal: value.signal as ServiceProcessStopReceipt["signal"], observedAt };
}
const states = ["starting", "running", "stopping", "stopped", "failed", "unknown"];
let host: ServiceHost | undefined;

export function serviceInstanceId(value: string): string {
  try { return serviceOperationId(value); }
  catch { throw new CommandFailure("refused", "USAGE_INVALID", "--instance needs the full assigned service UUID, not a prefix or ordinal"); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SID = /^S-1-\d+(-\d+){1,15}$/;
/** The capability file a custody record names: a random name in the instance store's directory. */
const CAPABILITY = /^custody-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.key$/;

/** This driver refuses without an OS machine identity; no PID-only ownership substitute. Linux
 *  reads its machine and boot IDs; macOS reads its hardware UUID and boot session UUID through the
 *  bundled binding, whose absence is an installation error. Windows reads its system ID for this
 *  publisher (GetSystemIdForPublisher) and the account's SID through its binding, and refuses when
 *  Windows has no module to derive that ID from; it has no boot ID to read. */
export function processServiceHost(): ServiceHost {
  if (host) return host;
  if (process.platform === "win32") {
    const native = win32ProcessBinding();
    let system: OsMachineId, sid: string;
    try {
      system = osMachineId();
      sid = native.userSid();
      if (!SID.test(sid)) throw new Error();
    } catch { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the host's stable machine identity or account SID could not be established; no process-service effect was attempted"); }
    const machineSource = system.platform === "win32" ? system.source : undefined;
    if (!machineSource) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "Windows has no TPM, UEFI or registry module to derive this machine's system ID from; no process-service effect was attempted");
    return host = { platform: "win32", machine: createHash("sha256").update(system.bytes).digest("hex"), machineSource, sid, name: hostname() };
  }
  if ((process.platform !== "linux" && process.platform !== "darwin") || process.getuid === undefined) throw new CommandFailure("refused", "UNSUPPORTED", "this process-service driver currently requires Linux, macOS or Windows machine identity; another platform is not silently treated as one of them");
  const native = process.platform === "darwin" ? darwinProcessBinding() : undefined;
  let machine: OsMachineId, boot: string;
  try {
    machine = osMachineId();
    if (native) {
      boot = native.hostIdentity().boot;
      if (!UUID.test(boot)) throw new Error();
      boot = boot.toLowerCase();
    } else {
      boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (!/^[0-9a-f-]{36}$/i.test(boot)) throw new Error();
    }
  } catch { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", "the host's stable machine/boot identity could not be established; no process-service effect was attempted"); }
  return host = { machine: createHash("sha256").update(machine.bytes).digest("hex"), boot, name: hostname(), uid: process.getuid() };
}

export function requireProcessIdentity(pid: number): ProcessIdentityRecord {
  const identity = identityRecord(pid);
  if (!("token" in identity)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the process creation identity could not be pinned; PID-only service ownership is unsupported");
  return identity;
}

function identity(input: unknown): ProcessIdentityRecord {
  const value = localRecordObject(input, ["pid", "token"]);
  if (!Number.isInteger(value.pid) || Number(value.pid) <= 0 || Number(value.pid) > 2_147_483_647 || typeof value.token !== "string" || !/^[0-9]+$/.test(value.token)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the service instance has an invalid pinned process identity; it was not adopted");
  return { pid: Number(value.pid), token: value.token };
}

function validateInstance(input: unknown, space: string): ServiceInstance {
  const value = localRecordObject(input, ["schemaVersion", "instanceId", "definition", "definitionRevision", "space", "host", "requestId", "launchRequestId", "state", "launcher", "process", "custody", "readiness", "adapter", "adapterReadiness", "nativeStopRequired", "nativeStop", "kernelStopRequired", "kernelStop", "processStop", "attempt", "managerIdleExit", "supervisorInvocationId", "supervisor", "foreground", "createdAt", "updatedAt", "exit"]);
  if (value.schemaVersion !== 1 || value.space !== space || typeof value.state !== "string" || !states.includes(value.state) || value.supervisor !== "none" || typeof value.foreground !== "boolean" || !["not-checked", "process-running", "http-reachable", "adapter-process-running", "endpoint-serving", "broker-listener-reported"].includes(String(value.readiness))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the saved service instance has an unsupported shape; no empty or stopped state was inferred");
  let id: string;
  try { id = serviceInstanceId(localRecordText(value.instanceId, 64)); serviceInstanceId(localRecordText(value.requestId, 64)); serviceInstanceId(localRecordText(value.launchRequestId, 64)); }
  catch { throw new CommandFailure("refused", "SCHEMA_INVALID", "a stored service instance or request ID is invalid; it was not interpreted as a caller selector"); }
  const definition = localRecordText(value.definition, 64);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(definition)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance's definition name is invalid");
  const windows = (value.host as { platform?: unknown } | undefined)?.platform === "win32";
  const machine = localRecordObject(value.host, windows ? ["platform", "machine", "machineSource", "sid", "name"] : ["machine", "boot", "name", "uid"]);
  if (typeof machine.machine !== "string" || !/^[0-9a-f]{64}$/.test(machine.machine) || typeof machine.name !== "string" ||
      (windows ? typeof machine.sid !== "string" || !SID.test(machine.sid) || !SYSTEM_ID_SOURCES.includes(machine.machineSource as Win32SystemIdSource) : typeof machine.boot !== "string" || !/^[0-9a-f-]{36}$/i.test(machine.boot) || !Number.isInteger(machine.uid) || Number(machine.uid) < 0)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance's execution-host identity is invalid");
  let custody: ServiceCustody | undefined;
  if (value.custody !== undefined) {
    const row = localRecordObject(value.custody, ["custodian", "pipe", "capability"]);
    if (!windows || Object.keys(row).length !== 3 || !isCustodyPipe(row.pipe) || typeof row.capability !== "string" || !CAPABILITY.test(row.capability)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance's process custody record is invalid");
    custody = { custodian: identity(row.custodian), pipe: row.pipe, capability: row.capability };
  }
  let adapter: ServiceAdapterPin | undefined;
  if (value.adapter !== undefined) {
    const pin = localRecordObject(value.adapter, ["name", "package", "version", "declarationSha256"]);
    if (typeof pin.name !== "string" || !pin.name || pin.name.length > 200 || /[\u0000-\u001f\u007f]/u.test(pin.name) || !(pin.package === null || typeof pin.package === "string" && /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(pin.package)) || typeof pin.version !== "string" || !pin.version || pin.version.length > 200 || typeof pin.declarationSha256 !== "string" || !/^[0-9a-f]{64}$/.test(pin.declarationSha256)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance's recorded adapter provenance is invalid");
    adapter = pin as unknown as ServiceAdapterPin;
  }
  let adapterReadiness: ServiceInstance["adapterReadiness"];
  if (value.adapterReadiness !== undefined) {
    const evidence = serviceAdapterReadiness(value.adapterReadiness);
    const process = value.process === undefined ? undefined : identity(value.process);
    if (!adapter || evidence.state !== "ready" || !process || evidence.process.pid !== process.pid || evidence.process.token !== process.token || !["adapter-process-running", "endpoint-serving", "broker-listener-reported"].includes(String(value.readiness)) || (value.readiness === "endpoint-serving") !== (evidence.native !== undefined) || (value.readiness === "broker-listener-reported") !== (evidence.listener !== undefined)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the adapter readiness does not belong to this pinned service process");
    adapterReadiness = evidence;
  } else if (["adapter-process-running", "endpoint-serving", "broker-listener-reported"].includes(String(value.readiness))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the saved adapter readiness has no attributed evidence");
  if (value.nativeStopRequired !== undefined && value.nativeStopRequired !== true) throw new CommandFailure("refused", "SCHEMA_INVALID", "the retained native stop policy marker is invalid; a process policy was not inferred");
  if (value.supervisorInvocationId !== undefined && (typeof value.supervisorInvocationId !== "string" || !/^[0-9a-f]{32}$/.test(value.supervisorInvocationId))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the recorded native unit invocation is invalid");
  const nativeStop = value.nativeStop === undefined ? undefined : serviceAdapterStopResult(value.nativeStop);
  if (nativeStop && (value.nativeStopRequired !== true || nativeStop.process.pid !== (value.process as ProcessIdentityRecord | undefined)?.pid || nativeStop.process.token !== (value.process as ProcessIdentityRecord | undefined)?.token || nativeStop.requestId !== value.requestId || value.state !== "stopped")) throw new CommandFailure("refused", "SCHEMA_INVALID", "the native stop receipt does not match this retained instance and request");
  if (value.kernelStopRequired !== undefined && value.kernelStopRequired !== true || value.kernelStopRequired === true && value.nativeStopRequired === true) throw new CommandFailure("refused", "SCHEMA_INVALID", "the retained kernel-exit stop policy marker is invalid or combined with a native policy");
  const kernelStop = value.kernelStop === undefined ? undefined : serviceAdapterKernelStopResult(value.kernelStop);
  if (kernelStop && (value.kernelStopRequired !== true || kernelStop.process.pid !== (value.process as ProcessIdentityRecord | undefined)?.pid || kernelStop.process.token !== (value.process as ProcessIdentityRecord | undefined)?.token || kernelStop.requestId !== value.requestId || value.state !== "stopped")) throw new CommandFailure("refused", "SCHEMA_INVALID", "the kernel-exit stop receipt does not match this retained instance and request");
  const processStop = value.processStop === undefined ? undefined : serviceProcessStopReceipt(value.processStop);
  let attempt: { attemptId: string } | undefined;
  if (value.attempt !== undefined) {
    const row = localRecordObject(value.attempt, ["attemptId"]);
    if (Object.keys(row).length !== 1 || typeof row.attemptId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(row.attemptId)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance maintenance attempt binding is invalid");
    attempt = { attemptId: row.attemptId };
  }
  if (processStop && (value.nativeStopRequired === true || value.kernelStopRequired === true || nativeStop || kernelStop || processStop.process.pid !== (value.process as ProcessIdentityRecord | undefined)?.pid || processStop.process.token !== (value.process as ProcessIdentityRecord | undefined)?.token || processStop.requestId !== value.requestId || value.state !== "stopped")) throw new CommandFailure("refused", "SCHEMA_INVALID", "the process stop receipt does not match this retained instance and request");
  const createdAt = localRecordText(value.createdAt, 100), updatedAt = localRecordText(value.updatedAt, 100);
  if (!Number.isFinite(Date.parse(createdAt)) || !Number.isFinite(Date.parse(updatedAt))) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance timestamps are invalid");
  if (value.managerIdleExit !== undefined && (!Number.isSafeInteger(value.managerIdleExit) || Number(value.managerIdleExit) < 1 || Number(value.managerIdleExit) > MAX_IDLE_EXIT_SECONDS)) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance's manager idle exit is invalid");
  if (value.exit !== undefined) {
    const exit = localRecordObject(value.exit, ["code", "signal"]);
    if (!(exit.code === null || Number.isInteger(exit.code)) || !(exit.signal === null || typeof exit.signal === "string")) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance exit observation is invalid");
  }
  return { schemaVersion: 1, instanceId: id, definition, definitionRevision: localRecordText(value.definitionRevision, 200), space, host: machine as unknown as ServiceHost, requestId: serviceInstanceId(localRecordText(value.requestId, 64)), launchRequestId: serviceInstanceId(localRecordText(value.launchRequestId, 64)), state: value.state as ServiceInstance["state"], launcher: identity(value.launcher), ...(value.process === undefined ? {} : { process: identity(value.process) }), ...(custody ? { custody } : {}), readiness: value.readiness as ServiceInstance["readiness"], ...(adapter === undefined ? {} : { adapter }), ...(adapterReadiness === undefined ? {} : { adapterReadiness }), ...(typeof value.supervisorInvocationId === "string" ? { supervisorInvocationId: value.supervisorInvocationId } : {}), ...(value.nativeStopRequired ? { nativeStopRequired: true } : {}), ...(nativeStop ? { nativeStop } : {}), ...(value.kernelStopRequired ? { kernelStopRequired: true } : {}), ...(kernelStop ? { kernelStop } : {}), ...(processStop ? { processStop } : {}), ...(attempt ? { attempt } : {}), ...(value.managerIdleExit === undefined ? {} : { managerIdleExit: Number(value.managerIdleExit) }), supervisor: "none", foreground: value.foreground, createdAt, updatedAt, ...(value.exit === undefined ? {} : { exit: value.exit as ServiceInstance["exit"] }) };
}

export const serviceInstanceStore = (space: string) => new ProtectedRecordStore("services", space, (value) => validateInstance(value, space), "instances");

/** The first of `space`'s service record folders in `families` that this account cannot write, or,
 *  for one still to be made, the nearest existing folder above it; undefined when it can write them
 *  all. A stack records each member's start and stop there, so `up` and `down` check before any effect
 *  instead of failing at the first record with no cause named. */
export function serviceRecordsWriteProblem(space: string, families: readonly ("definitions" | "instances")[]): string | undefined {
  for (const family of families) {
    let dir = join(homeCotalDir(), "services", spaceKey(space), family);
    while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
    try { accessSync(dir, constants.W_OK | constants.X_OK); }
    catch (error) {
      if (!["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      return dir;
    }
  }
  return undefined;
}

export function serviceInstances(space: string, definition?: string): ServiceInstanceSnapshot[] {
  const rows = serviceInstanceStore(space).list();
  for (const row of rows) if (row.name !== row.record.value.instanceId) throw new CommandFailure("refused", "SCHEMA_INVALID", "the instance filename and full assigned ID disagree; the record was not adopted");
  return rows.filter((row) => definition === undefined || row.record.value.definition === definition);
}

/** `members-running` is Windows only: the launched program exited while other processes of its job
 *  still run under its live custodian. */
export type ServiceProcessState = "running" | "members-running" | "gone" | "previous-boot" | "foreign-host" | "foreign-pid" | "unreadable" | "unresolved-launch";
const sameHost = (current: ServiceHost, recorded: ServiceHost) => current.machine === recorded.machine && current.platform === recorded.platform && current.uid === recorded.uid && current.sid === recorded.sid;
export function observeServiceProcess(value: ServiceInstance): ServiceProcessState {
  const current = processServiceHost();
  if (!sameHost(current, value.host)) return "foreign-host";
  if (current.platform === "win32") return observeCustodiedProcess(value);
  if (current.boot !== value.host.boot) return "previous-boot";
  if (!value.process) return value.state === "failed" || value.state === "stopped" ? "gone" : "unresolved-launch";
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${value.process.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // Match the recorded start time in the same read that shows the process has exited.
      if (fields[19] === value.process.token && /^[ZXx]$/.test(fields[0] ?? "")) return "gone";
    } catch { /* Keep the identity verdict when procfs cannot be read. */ }
  }
  const observed = assertRecordIdentity(value.process);
  return observed.kind === "match" ? "running" : observed.kind === "gone" ? "gone" : observed.kind === "mismatch" ? "foreign-pid" : "unreadable";
}

/** A Windows instance from its two pins. The custodian holds the job's only handle and the program's
 *  handle, so while it lives the program's PID is not reused and the job still has a member. Once it
 *  is gone the job has closed and its members have ended; a program still alive then is unexplained,
 *  so it reads unreadable rather than gone. */
function observeCustodiedProcess(value: ServiceInstance): ServiceProcessState {
  if (!value.process) return value.state === "failed" || value.state === "stopped" ? "gone" : "unresolved-launch";
  const custodian = value.custody ? assertRecordIdentity(value.custody.custodian).kind : "gone";
  const program = assertRecordIdentity(value.process).kind;
  if (custodian === "unpinned" || program === "unpinned") return "unreadable";
  if (custodian === "match") return program === "match" ? "running" : "members-running";
  return program === "match" ? "unreadable" : program === "gone" ? "gone" : "foreign-pid";
}

/** Whether the command that started this instance ended before it settled the start, as a Ctrl-C
 *  during the readiness wait leaves it: the record still says starting and its recorded launcher is
 *  no longer running. Only a launcher on this host and boot can be observed. */
export function startInterrupted(value: ServiceInstance): boolean {
  if (value.state !== "starting" || value.launcher.pid === process.pid) return false;
  const current = processServiceHost();
  if (!sameHost(current, value.host) || current.boot !== value.host.boot) return false;
  const launcher = assertRecordIdentity(value.launcher);
  return launcher.kind === "gone" || launcher.kind === "mismatch";
}

/** The receipt a manager launched with `--idle-exit` left when it stopped itself, once its process is
 *  gone. A manager that crashed or was killed leaves none. */
function idleExitReceipt(value: ServiceInstance): { idleSeconds: number; observedAt: string } | undefined {
  const stateDirectory = value.managerIdleExit !== undefined && value.process && observeServiceProcess(value) !== "running" ? serviceInstanceStore(value.space).directory() : undefined;
  return stateDirectory ? readServiceIdleExit({ space: value.space, instanceId: value.instanceId, launchRequestId: value.launchRequestId, stateDirectory }, value.process!) : undefined;
}

export function managerRuntimeWarning(value: ServiceInstance): string | undefined {
  if (value.adapter?.name !== "manager-service" || value.state !== "running" || !value.process) return;
  try {
    const stateDirectory = serviceInstanceStore(value.space).directory();
    if (stateDirectory) return readManagerRuntimeWarning({ ...value, stateDirectory }, value.process);
  } catch { return "The Manager's startup receipt could not be read; runtime retention could not be verified."; }
}

export function instanceProjection(row: ServiceInstanceSnapshot) {
  const value = row.record.value;
  const supervisorRecord = serviceSupervisorProjection(value, processServiceHost());
  const idleExited = idleExitReceipt(value);
  const runtimeWarning = managerRuntimeWarning(value);
  const runtime = runtimeWarning ? { runtimeWarning } : {};
  return { ...runtime, instanceId: value.instanceId, definition: value.definition, definitionRevision: value.definitionRevision, revision: row.record.revision, space: value.space, executionHost: value.host.name, observedProcess: observeServiceProcess(value), recordedState: value.state, startInterrupted: startInterrupted(value), pid: value.process?.pid ?? null, readinessObservation: value.readiness, readinessAsOf: value.updatedAt, servingResponse: value.adapterReadiness?.native ? value.adapterReadiness.evidence === "local-process-receipt" ? "child-local-receipt-as-of" : "adapter-checked-as-of" : "not-checked", nativeEvidence: value.adapterReadiness?.evidence ?? null, adapter: value.adapter ?? null, nativeEndpoint: value.adapterReadiness?.native ?? null, reportedListener: value.adapterReadiness?.listener ?? null, adapterObservedAt: value.adapterReadiness?.observedAt ?? null, nativeStop: value.nativeStop ?? null, kernelStop: value.kernelStop ?? null, processStop: value.processStop ?? null, stopPolicy: value.nativeStopRequired ? "native" as const : value.kernelStopRequired ? "kernel-exit" as const : "process" as const, supervisor: supervisorRecord.mechanism === "none-recorded" ? value.supervisor : supervisorRecord.mechanism, supervisorRecord, supervisorInvocationId: value.supervisorInvocationId ?? null, supervisorObservation: "not-checked" as const, requestId: value.requestId, launchRequestId: value.launchRequestId, foreground: value.foreground, exit: value.exit ?? null, managerIdleExit: value.managerIdleExit ?? null, idleExited: idleExited ?? null };
}

/** Called only while ext remove holds the extension writer lock. Enumerate the case-safe service
 *  store itself, including spaces no longer present in the mesh-selection registry. No provider
 *  is imported and an unreadable/foreign/unresolved instance never counts as stopped. */
export function assertExtensionServiceInstancesStopped(pkg: string): void {
  const root = join(homeCotalDir(), "services");
  let directory;
  try { directory = lstatSync(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  protectedLocalDirectory(root);
  // Owner and mode are POSIX checks; the Windows record model has neither.
  if (!directory.isDirectory() || directory.isSymbolicLink() || (localRecordAccess() === "posix" && (directory.uid !== process.getuid!() || (directory.mode & 0o077) !== 0))) throw new CommandFailure("refused", "PERMISSION_DENIED", "the service instance namespace is not an owned private directory; extension removal did not assume an empty inventory");
  const blockers: { space: string; definition: string; instanceId: string; process: ServiceProcessState }[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const space = spaceFromSegment(`space.${entry.name}`);
    if (space === undefined) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new CommandFailure("refused", "SCHEMA_INVALID", "a service space namespace is not a physical directory; extension removal did not skip its possible instances");
    for (const row of serviceInstances(space)) {
      if (row.record.value.adapter?.package !== pkg) continue;
      const process = observeServiceProcess(row.record.value);
      if (!["gone", "previous-boot", "foreign-pid"].includes(process)) blockers.push({ space, definition: row.record.value.definition, instanceId: row.name, process });
    }
  }
  if (blockers.length) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the extension still has live, foreign or unresolved service instances; stop or reconcile each full instance before removal", { target: { package: pkg, instances: blockers }, remedy: `use service status/logs and the exact owned service stop route for ${blockers.map((row) => `${oneLine(row.definition)} in space ${oneLine(row.space)}, instance ${row.instanceId} (${row.process})`).join("; ")}; unresolved launch intents are not absence` });
}
