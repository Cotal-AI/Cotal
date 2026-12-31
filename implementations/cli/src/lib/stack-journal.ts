/** The root-local whole-stack journal: which controller definitions and full instances one local
 *  stack owns, and the last whole-stack operation's per-member outcome. One owner-private file at
 *  `<root>/.cotal/stack-controller.json`. It is not a service record, unit receipt or team ledger,
 *  and it grants no PID-only stop authority: recovery requires the launching home, host and exact
 *  process creation pins; ordinary stops still recheck the instance records. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, rmdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { acquireLock, writeSecretFileAtomic } from "@cotal-ai/core";
import { CommandFailure, MANAGER_PIDFILE, NATS_PIDFILE, acquireMaintenanceLock, codeSpan, admittedControllerRestore, canonicalRoot, commandIsCotalSupervisor, decodeLocalJson, hasNonNatsExecutable, isCommandFailure, isMaintenanceError, loadMeshes, localProcessPath, localProcessPathCandidates, localRecordObject, localStackRoot, maintenancePaths, parsePid, probeLiveness, readContainedRecord, readLocalRecordSource, readMaintenanceJournal, readPidfile, readProcessCommand, readProcessRecord, recordedLocalProcessPaths, releaseMaintenanceLock, removePidPair, serviceOperationId, shellPath, stackJournalPath, maintenanceLockHolder, cotalDirLink, preparedSpaceAt, recordsMovedTo, stackAdoptionBlock, stackElsewhereRemedy, verifyIdentityPin, type ControllerStackView, type MaintenanceLock, type OutputWarning, type Presentation, type ProcessRecord, type ServiceAdapterStopAbandonment } from "@cotal-ai/workspace";
import { localProcessSurface } from "../ext-loader.js";
import { localDiagnostic } from "../telemetry.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "./service-definitions.js";
import { observeServiceProcess, processServiceHost, serviceInstances, type ServiceInstance, type ServiceInstanceSnapshot } from "./service-instances.js";
import { abandonableSignalStop, abandonRetainedNativeStop, abandonRetainedSignalStop, abandonUnresolvedLaunch, pruneEmptyServiceSpace, removableServiceInstances, removeServiceLogs, removeStoppedInstanceRecords, resumableSignalStop, retainedStopMaySettle, retainedStopRequest, settleExitedInstance, settleRetainedNativeStop } from "./service-process.js";
import { stackRunsRecord, type StackRuns } from "./stack-runs.js";
import { shellWord } from "./endpoint-errors.js";
import { readStoreIdentity, type StoreIdentity } from "./store-identity.js";
import { assertRecordIdentity, localProcessOwnerStatus, projectRootDisplaced, projectRootProblem, projectRootProblemText, readMaintenanceLockHolder } from "@cotal-ai/workspace";
import { displayCmd, displayRemedy } from "./self-exec.js";
import { noteUpProjectCreated } from "../commands/up-project-trust.js";
import { controlFileProblem } from "./paths.js";

export const STACK_ROLES = ["broker", "auth", "delivery", "manager"] as const;
export type StackRole = (typeof STACK_ROLES)[number];

/** The fixed, root-bound definition names a controller stack owns. A custom definition with
 *  another name is never swept into the stack, whatever its adapter. */
export const STACK_DEFINITION: Readonly<Record<StackRole, string>> = { broker: "stack-broker", auth: "stack-auth", delivery: "stack-delivery", manager: "stack-manager" };
export const STACK_ADAPTER: Readonly<Record<StackRole, string>> = { broker: "nats-broker", auth: "auth-service", delivery: "delivery", manager: "manager-service" };

/** The way out a service command names for a saved definition at `path` that does not parse: one you
 *  added is moved aside and added again from its declaration. A stack member's definition is the
 *  stack's, so it keeps the plain refusal. */
export function addedDefinitionStep(name: string, path: string, space: string): string | undefined {
  if ((Object.values(STACK_DEFINITION) as string[]).includes(name)) return undefined;
  return `move it aside, as mv ${shellPath(path)} ${shellPath(`${path}.old`)} does, then add the service again from its declaration with \`cotal service add ${name} --space ${space} --file <declaration>\``;
}

export const STACK_MODES = ["auth", "open", "user"] as const;
export type StackMode = (typeof STACK_MODES)[number];

/** The stack roles of `space` whose recorded processes run now. A signal handler reads it, so it
 *  only reads records and process state. */
export function runningStackRoles(space: string): StackRole[] {
  return STACK_ROLES.filter((role) => serviceInstances(space, STACK_DEFINITION[role]).some((row) => observeServiceProcess(row.record.value) === "running"));
}

/** Which roles a mode can ever plan. An open stack has no delivery; only a user stack has an auth
 *  service. A role outside its mode stays `not-attempted` with no instance, and validation refuses
 *  any other shape. */
export function stackRoleApplies(mode: StackMode, role: StackRole): boolean {
  return role === "auth" ? mode === "user" : role === "delivery" ? mode !== "open" : true;
}

export type StackMemberState = "planned" | "not-attempted" | "started" | "reused" | "stopped" | "already-stopped" | "refused" | "failed" | "unknown";
/** A redefinition in flight: the instance an `up` launches for a member after it retires the
 *  member's recorded instance with the old definition. Its IDs are journaled before that retirement
 *  and the new definition's revision before the launch, so a crash in between is resolved from the
 *  replacement's own record (see {@link withSettledMembers}). */
export interface StackReplacement { operation: string; instanceId: string; launchRequestId: string; definitionRevision?: string }
export interface StackMember { role: StackRole; definition: string; instanceId: string | null; state: StackMemberState; code?: string; replacement?: StackReplacement; process?: { pid: number; token: string } }
export interface StackJournal {
  schemaVersion: 1;
  kind: "cotal-stack-controller";
  root: string;
  space: string;
  server: string;
  /** Pinned at the first whole-stack up. An open stack has no delivery member and no credential;
   *  only a user stack has an auth-service member. */
  mode: StackMode;
  /** Local recovery authority when the home records are lost. Never inferred for older journals. */
  recovery?: { home: string; host: string };
  members: StackMember[];
  /** The broker inputs this stack's broker was last prepared from. A later preparation of the same
   *  stopped broker reuses them rather than a default store, and an explicit request that differs
   *  refuses. Absent on journals written before they were recorded. */
  broker?: StackBrokerInputs;
  operation: { id: string; kind: "up" | "down" | "preserve" | "resume"; phase: "planned" | "applying" | "completed" | "partial" | "unknown" | "refused" | "failed"; recordedAt: string; withAgents: boolean;
    /** The maintenance attempt a preserve or resume serves. Required for those kinds, absent otherwise;
     *  the maintenance journal stays the authority for the attempt's state and evidence. */
    maintenanceAttemptId?: string;
    /** The workflow runs the manager hosted, read just before a down stopped it. Only a down
     *  carries it, so the next operation drops it. */
    runs?: StackRuns };
  updatedAt: string;
}

const LIMIT = 64 * 1024;
const PHASES = ["planned", "applying", "completed", "partial", "unknown", "refused", "failed"];
const STATES = ["planned", "not-attempted", "started", "reused", "stopped", "already-stopped", "refused", "failed", "unknown"];
/** The maintenance journal's attempt-id token form (workspace maintenance.ts ATTEMPT_ID). */
const MAINTENANCE_ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export { stackJournalPath };

function invalid(root: string): never {
  throw new CommandFailure("refused", "SCHEMA_INVALID", "the stack journal has an unsupported shape; no stack membership or stopped state was inferred", { remedy: `inspect ${stackJournalPath(root)} and the service instances it names; it was not reset` });
}

/** A well-formed journal that another folder recorded: this folder's `.cotal` links to that folder's,
 *  or this folder was moved or copied after that stack started there. Its members and instances
 *  belong to that folder, so nothing here uses them. The next step is the one every command there names. */
function recordedElsewhere(root: string, recordedRoot: string, space: string, members: readonly StackMember[], operation: unknown): never {
  const link = cotalDirLink(root), remedy = displayRemedy(stackElsewhereRemedy(root, recordedRoot, space, members, operation));
  if (link !== undefined)
    throw new CommandFailure("refused", "CONFLICT", `${join(root, ".cotal")} is a link to ${link}, whose stack journal was recorded at ${recordedRoot}; a controller stack runs only from the folder it started in`, { target: { root, recordedRoot, space, link }, remedy });
  if (recordsMovedTo(recordedRoot, root))
    throw new CommandFailure("refused", "CONFLICT", `this folder's stack journal was recorded at ${recordedRoot}, whose .cotal is a link to this folder's .cotal, so these records were moved here from there; a controller stack runs only from the folder it started in`, { target: { root, recordedRoot, space, link: join(recordedRoot, ".cotal") }, remedy });
  // The recorded root still holds its journal after a copy; after a move it does not, even where a
  // running broker created empty folders at that path again.
  const moved = !existsSync(stackJournalPath(recordedRoot));
  throw new CommandFailure("refused", "CONFLICT", `this folder's stack journal was recorded at ${recordedRoot}, so this folder was ${moved ? "moved" : "copied"} from there; a controller stack runs only from the folder it started in`, { target: { root, recordedRoot, space }, remedy });
}

/** A journal whose bytes are not JSON, as an interrupted write or a full disk can leave it. Removing it
 *  is the way out once no member of its stack runs, so the remedy names any running member's stop
 *  first, from the service records of the spaces at this root. With no space recorded here, as after
 *  `space forget`, there are no saved definitions to start from either. */
function unreadable(root: string): never {
  const path = stackJournalPath(root);
  let running: { space: string; name: string; instanceId: string }[] | undefined, spaces = new Set<string>();
  try {
    spaces = new Set([...loadMeshes().filter((mesh) => canonicalRoot(mesh.root) === root).map((mesh) => mesh.space), ...[preparedSpaceAt(root)?.space].filter((space): space is string => space !== undefined)]);
    running = [...spaces].flatMap((space) => [...STACK_ROLES].reverse().flatMap((role) => serviceInstances(space, STACK_DEFINITION[role])
      .filter((row) => observeServiceProcess(row.record.value) === "running")
      .map((row) => ({ space, name: STACK_DEFINITION[role], instanceId: row.record.value.instanceId }))));
  } catch {
    running = undefined;
  }
  throw new CommandFailure("refused", "SCHEMA_INVALID", `the stack journal ${path} is not valid JSON, as an interrupted write or a full disk can leave it; no stack membership or stopped state was inferred`, {
    target: { root, path },
    remedy: running === undefined
      ? `stop any running member of this stack with \`cotal service stop <name> --instance <id> --yes\`, manager first and broker last, then remove ${path} and run \`cotal up\` from ${root}`
      : running.length === 0
        ? spaces.size
          ? `no member of this stack is running, so remove ${path}; the next \`cotal up\` from ${root} starts the stack again from its saved definitions`
          : `no space is recorded at this root, so remove ${path} and run \`cotal up\` from ${root}`
        : `stop its running members with ${running.map((row) => `\`cotal service stop ${row.name} --instance ${row.instanceId} --space ${row.space} --yes\``).join(", then ")}, then remove ${path} and run \`cotal up\` from ${root}`,
  });
}

/** Match the actual project and its own control directory, not the contents of a copied journal. */
function stackRootAlias(root: string, recorded: string): boolean {
  try {
    return ["", ".cotal"].every((part) => {
      const here = lstatSync(resolve(root, part), { bigint: true }), there = lstatSync(resolve(recorded, part), { bigint: true });
      return here.isDirectory() && there.isDirectory() && here.dev > 0n && here.ino > 0n &&
        here.dev === there.dev && here.ino === there.ino && here.birthtimeNs === there.birthtimeNs;
    });
  } catch { return false; }
}

function validate(input: unknown, root: string, allowRootAlias = false): StackJournal {
  const value = localRecordObject(input, ["schemaVersion", "kind", "root", "space", "server", "mode", "members", "broker", "operation", "updatedAt", "recovery"]);
  // A journal written before the auth-service role existed carries exactly broker, delivery and
  // manager rows. It is read with an explicit not-attempted auth row for auth/open stacks only;
  // the next write records the current shape. A user stack never has that legacy shape.
  if (Array.isArray(value.members) && value.members.length === STACK_ROLES.length - 1 && value.mode !== "user" && value.members.every((row, index) => (row as { role?: unknown })?.role === ["broker", "delivery", "manager"][index]))
    value.members = [value.members[0], { role: "auth", definition: STACK_DEFINITION.auth, instanceId: null, state: "not-attempted" }, ...value.members.slice(1)];
  if (value.schemaVersion !== 1 || value.kind !== "cotal-stack-controller" || typeof value.root !== "string" || !isAbsolute(value.root) || typeof value.space !== "string" || !value.space || typeof value.server !== "string" || !value.server || !STACK_MODES.includes(value.mode as StackMode) || typeof value.updatedAt !== "string" || !Array.isArray(value.members) || value.members.length !== STACK_ROLES.length) invalid(root);
  const members = (value.members as unknown[]).map((row, index) => {
    const member = localRecordObject(row, ["role", "definition", "instanceId", "state", "code", "replacement", "process"]);
    const role = STACK_ROLES[index]!;
    if (member.role !== role || member.definition !== STACK_DEFINITION[role] || !STATES.includes(String(member.state)) || member.code !== undefined && (typeof member.code !== "string" || !/^[A-Z_]{1,64}$/.test(member.code))) invalid(root);
    if (member.instanceId !== null) { try { serviceOperationId(member.instanceId); } catch { invalid(root); } }
    if (member.replacement !== undefined) replacementOf(member.replacement, root);
    if (member.process !== undefined) {
      const pin = localRecordObject(member.process, ["pid", "token"]);
      if (member.instanceId === null || !Number.isInteger(pin.pid) || Number(pin.pid) <= 0 || Number(pin.pid) > 2_147_483_647 || typeof pin.token !== "string" || !/^[0-9]{1,20}$/.test(pin.token)) invalid(root);
    }
    if (!stackRoleApplies(value.mode as StackMode, role) && (member.instanceId !== null || member.state !== "not-attempted" || member.replacement !== undefined)) invalid(root);
    return member as unknown as StackMember;
  });
  const operation = localRecordObject(value.operation, ["id", "kind", "phase", "recordedAt", "withAgents", "maintenanceAttemptId", "runs"]);
  if (operation.runs !== undefined && (operation.kind !== "down" || stackRunsRecord(operation.runs) === undefined)) invalid(root);
  try { serviceOperationId(operation.id); } catch { invalid(root); }
  if (!["up", "down", "preserve", "resume"].includes(String(operation.kind)) || !PHASES.includes(String(operation.phase)) || typeof operation.recordedAt !== "string" || typeof operation.withAgents !== "boolean") invalid(root);
  const maintained = operation.kind === "preserve" || operation.kind === "resume";
  if (maintained !== (operation.maintenanceAttemptId !== undefined) || maintained && (operation.withAgents !== false || typeof operation.maintenanceAttemptId !== "string" || !MAINTENANCE_ATTEMPT_ID.test(operation.maintenanceAttemptId))) invalid(root);
  const broker = value.broker === undefined ? undefined : brokerInputs(value.broker, root);
  if (value.recovery !== undefined) {
    const recovery = localRecordObject(value.recovery, ["home", "host"]);
    if (typeof recovery.home !== "string" || !isAbsolute(recovery.home) || typeof recovery.host !== "string" || !/^[0-9a-f]{64}$/.test(recovery.host)) invalid(root);
  }
  if (value.root !== root && !(allowRootAlias && stackRootAlias(root, value.root))) recordedElsewhere(root, value.root, value.space as string, members, operation);
  const { broker: _broker, ...rest } = value as unknown as StackJournal;
  return { ...rest, members, ...(broker ? { broker } : {}), operation: operation as unknown as StackJournal["operation"] };
}

/** The machine, boot and account that may use journal process pins for a local recovery stop. */
export function stackRecoveryHost(): string {
  return createHash("sha256").update(JSON.stringify(processServiceHost())).digest("hex");
}

/** {@link stackRecoveryHost}, or undefined where this host has no machine identity to read, as a
 *  container image with no `/etc/machine-id` has none. Such a host records no process pins, and a
 *  recorded pin is never its own. */
export function knownStackRecoveryHost(): string | undefined {
  try { return stackRecoveryHost(); }
  catch (error) {
    if (isCommandFailure(error) && (error.code === "DEPENDENCY_UNAVAILABLE" || error.code === "UNSUPPORTED")) return undefined;
    throw error;
  }
}

function replacementOf(input: unknown, root: string): StackReplacement {
  const value = localRecordObject(input, ["operation", "instanceId", "launchRequestId", "definitionRevision"]);
  try { for (const id of [value.operation, value.instanceId, value.launchRequestId, ...(value.definitionRevision === undefined ? [] : [value.definitionRevision])]) serviceOperationId(id); } catch { invalid(root); }
  return value as unknown as StackReplacement;
}

export interface StackBrokerInputs {
  storeDir: string;
  /** Recorded only when a broker starts, never refreshed from a running broker's path. */
  storeIdentity?: StoreIdentity;
  maxFileStore?: number;
  host?: string;
  logFile?: string;
  logfileSizeLimit?: number;
  logfileMaxNum?: number;
}

function brokerInputs(input: unknown, root: string): StackBrokerInputs {
  const value = localRecordObject(input, ["storeDir", "storeIdentity", "maxFileStore", "host", "logFile", "logfileSizeLimit", "logfileMaxNum"]);
  if (typeof value.storeDir !== "string" || !isAbsolute(value.storeDir) || value.storeDir.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value.storeDir)) invalid(root);
  let storeIdentity: StoreIdentity | undefined;
  if (value.storeIdentity !== undefined) {
    const identity = localRecordObject(value.storeIdentity, ["path", "dev", "ino", "birthtimeNs"]);
    if (typeof identity.path !== "string" || !isAbsolute(identity.path) || identity.path.length > 4096 || /[\u0000-\u001f\u007f]/u.test(identity.path)) invalid(root);
    for (const field of ["dev", "ino", "birthtimeNs"] as const)
      if (typeof identity[field] !== "string" || !/^[0-9]{1,40}$/.test(identity[field] as string)) invalid(root);
    storeIdentity = identity as unknown as StoreIdentity;
  }
  if (value.maxFileStore !== undefined && (!Number.isSafeInteger(value.maxFileStore) || Number(value.maxFileStore) <= 0)) invalid(root);
  if (value.host !== undefined && (typeof value.host !== "string" || !value.host || value.host.length > 253 || /[\u0000- \u007f]/u.test(value.host))) invalid(root);
  if (value.logFile !== undefined && (typeof value.logFile !== "string" || !isAbsolute(value.logFile) || !value.logFile.trim() || value.logFile.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value.logFile))) invalid(root);
  for (const field of ["logfileSizeLimit", "logfileMaxNum"] as const)
    if (value[field] !== undefined && (!Number.isSafeInteger(value[field]) || Number(value[field]) <= 0)) invalid(root);
  if (value.logFile === undefined && (value.logfileSizeLimit !== undefined || value.logfileMaxNum !== undefined)) invalid(root);
  return {
    storeDir: value.storeDir as string,
    ...(storeIdentity ? { storeIdentity } : {}),
    ...(value.maxFileStore !== undefined ? { maxFileStore: Number(value.maxFileStore) } : {}),
    ...(value.host !== undefined ? { host: value.host as string } : {}),
    ...(value.logFile !== undefined ? { logFile: value.logFile as string } : {}),
    ...(value.logfileSizeLimit !== undefined ? { logfileSizeLimit: Number(value.logfileSizeLimit) } : {}),
    ...(value.logfileMaxNum !== undefined ? { logfileMaxNum: Number(value.logfileMaxNum) } : {}),
  };
}

export interface StackJournalSnapshot { journal: StackJournal; sha256: string }

export function readStackJournal(root: string, allowRootAlias = false): StackJournalSnapshot | undefined {
  const canonical = canonicalRoot(root);
  const bytes = readLocalRecordSource(stackJournalPath(canonical), LIMIT, true);
  if (!bytes) return undefined;
  let input: unknown;
  try { input = decodeLocalJson(bytes); }
  catch (error) { if (isCommandFailure(error)) unreadable(canonical); throw error; }
  return { journal: validate(input, canonical, allowRootAlias), sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** The refusal for an unusable journal or a file blocking its directory. A missing journal is not a blocker. */
export function unusableStackJournal(root: string): CommandFailure | undefined {
  try { readStackJournal(root); return undefined; }
  catch (error) {
    if (!isCommandFailure(error)) return undefined;
    if (error.code === "PERMISSION_DENIED") {
      const block = controlFileProblem(canonicalRoot(root));
      return block ? new CommandFailure("refused", "TARGET_UNAVAILABLE", block.message, { remedy: block.remedy }) : error;
    }
    return error.code === "SCHEMA_INVALID" ? error : undefined;
  }
}

/** The stack journal at `root` that another folder recorded, as a copy or a moved folder keeps it, with
 *  that folder. Undefined when `root` has no journal or recorded it itself. */
export function journalRecordedElsewhere(root: string): { journal: StackJournal; recordedRoot: string; sha256: string } | undefined {
  const canonical = canonicalRoot(root);
  const bytes = readLocalRecordSource(stackJournalPath(canonical), LIMIT, true);
  if (!bytes) return undefined;
  let input: unknown;
  try { input = decodeLocalJson(bytes); }
  catch (error) { if (isCommandFailure(error)) unreadable(canonical); throw error; }
  const recordedRoot = (input as { root?: unknown } | null)?.root;
  if (typeof recordedRoot !== "string" || recordedRoot === canonical) return undefined;
  // Validated as if recorded here, so a shape refusal names this folder's journal.
  return { journal: validate({ ...(input as object), root: canonical }, canonical), recordedRoot, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Why `space create --adopt` would refuse the journal {@link journalRecordedElsewhere} found at
 *  `root`, as the message and the next step; undefined when it would adopt it. */
export function adoptionRefusal(root: string, found: { journal: StackJournal; recordedRoot: string }): { message: string; remedy: string } | undefined {
  return stackAdoptionBlock(canonicalRoot(root), found.recordedRoot, found.journal.space, found.journal.members);
}

/** `space create --adopt`: rewrite, at `root`, the stack journal another folder recorded, as a copy
 *  from another machine or a folder moved after its stack stopped keeps it, so it names this root.
 *  It refuses as {@link stackAdoptionBlock} says. The adopted journal keeps the space, address, mode and
 *  broker inputs, with a store under the old root moved under this one and its directory identity
 *  refreshed when present there so a later replacement or missing store still warns, and records an
 *  up refused before any member started, as a stack that never ran here. Returns the recorded root. */
export function adoptStackJournal(root: string, space: string): string {
  const canonical = canonicalRoot(root), path = stackJournalPath(canonical);
  // Only lock a candidate journal; acquiring a lock can create its parent directory.
  const lock = journalRecordedElsewhere(canonical)
    ? acquireLock(`${path}.lock`, { label: "stack journal", onTimeout: () => new CommandFailure("refused", "CONFLICT", "another writer holds the stack journal") })
    : undefined;
  try {
    const found = lock && journalRecordedElsewhere(canonical);
    if (!found) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `${canonical} holds no stack journal another folder recorded, so there is nothing to adopt; nothing was written`, { target: { root: canonical, space }, remedy: `run ${codeSpan(`cotal space create ${space} --root ${shellWord(canonical)}`)} without --adopt` });
    if (found.journal.space !== space) throw new CommandFailure("refused", "CONFLICT", `the stack journal in ${canonical} is for "${found.journal.space}", not "${space}"; nothing was written`, { target: { root: canonical, space, journalSpace: found.journal.space }, remedy: `adopt it with ${codeSpan(`cotal space create ${shellWord(found.journal.space)} --adopt --root ${shellWord(canonical)}`)}` });
    const block = stackAdoptionBlock(canonical, found.recordedRoot, space, found.journal.members);
    if (block) throw new CommandFailure("refused", "CONFLICT", `${block.message}; it was not adopted and nothing was written`, { target: { root: canonical, recordedRoot: found.recordedRoot, space }, remedy: block.remedy });
    const under = (path: string) => { const rest = relative(found.recordedRoot, path); return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest) ? join(canonical, rest) : path; };
    const storeDir = found.journal.broker ? under(found.journal.broker.storeDir) : undefined;
    const adoptedStoreIdentity = (): StoreIdentity | undefined => {
      const recorded = found.journal.broker?.storeIdentity;
      if (!recorded || !storeDir) return undefined;
      const rebased = under(recorded.path);
      if (rebased !== recorded.path) {
        try {
          const current = readStoreIdentity(storeDir);
          if (current.path === rebased) return current;
        } catch { /* missing or unreadable store keeps the rebased pin so status diagnoses it */ }
      }
      return { ...recorded, path: rebased };
    };
    const storeIdentity = adoptedStoreIdentity();
    const now = new Date().toISOString();
    const next: StackJournal = {
      schemaVersion: 1, kind: "cotal-stack-controller", root: canonical, space, server: found.journal.server, mode: found.journal.mode,
      members: STACK_ROLES.map((role) => ({ role, definition: STACK_DEFINITION[role], instanceId: null, state: "not-attempted" })),
      ...(found.journal.broker && storeDir ? { broker: {
        ...found.journal.broker,
        storeDir,
        ...(storeIdentity ? { storeIdentity } : {}),
      } } : {}),
      operation: { id: randomUUID(), kind: "up", phase: "refused", recordedAt: now, withAgents: false },
      updatedAt: now,
    };
    validate(next, canonical);
    writeSecretFileAtomic(path, JSON.stringify(next, null, 2) + "\n");
    return found.recordedRoot;
  } finally { lock?.release(); }
}

/** A controller-owned stack cannot be preserved in this release, so its preserve, and the backup and
 *  restore that need a preserved cut, refuse while validating, before the seed or any effect. A
 *  root with no stack journal keeps its legacy route. */
export function refuseControllerCut(root: string, action: "down --preserve-state" | "backup create" | "backup restore" | "up --restore", allowRootAlias = false): void {
  const recorded = readStackJournal(root, allowRootAlias);
  if (!recorded) return;
  const preserve = action === "down --preserve-state";
  throw new CommandFailure("refused", "UNSUPPORTED", preserve
    ? "a controller-owned stack cannot be preserved in this release; nothing was stopped or written"
    : `${action} needs a preserved cut, and a controller-owned stack cannot be preserved in this release; nothing was written`, {
    target: { root: recorded.journal.root, space: recorded.journal.space },
    remedy: preserve
      ? "stop the stack with plain `cotal down`, which keeps its store, channels and history for the next `cotal up`, but on a full store `cotal down` refuses and names how to stop the stack with or without purging that history; preserve on a controller-owned stack returns in a later release"
      : "plain `cotal down` and `cotal up` keep this stack's store, channels and history, but on a full store `cotal down` refuses and names how to stop the stack with or without purging that history; backup and restore of a controller-owned stack return in a later release",
  });
}

/** Compare-and-replace under a private lock beside the journal. A changed journal refuses. */
export function writeStackJournal(root: string, expected: StackJournalSnapshot | undefined, next: StackJournal): StackJournalSnapshot {
  const canonical = canonicalRoot(root);
  validate(next, canonical);
  const lock = acquireLock(`${stackJournalPath(canonical)}.lock`, { label: "stack journal", onTimeout: () => new CommandFailure("refused", "CONFLICT", "another writer holds the stack journal") });
  try {
    const current = readStackJournal(canonical);
    if ((current?.sha256 ?? null) !== (expected?.sha256 ?? null)) throw new CommandFailure("refused", "CONFLICT", "the stack journal changed during this operation; nothing was replaced");
    const text = JSON.stringify(next, null, 2) + "\n";
    writeSecretFileAtomic(stackJournalPath(canonical), text);
    return { journal: next, sha256: createHash("sha256").update(text).digest("hex") };
  } finally { lock.release(); }
}

/** Leave an empty private replacement after deliberate removal of a stack's recorded store. Run
 *  under the root's maintenance lock. A journal for a different space or path stays untouched. */
export function recordResetStore(root: string, space: string, path: string, changed: readonly unknown[]): void {
  try {
    const snapshot = readStackJournal(root);
    const broker = snapshot?.journal.space === space ? snapshot.journal.broker : undefined;
    if (!snapshot || !broker || resolve(broker.storeDir) !== path) return;
    mkdirSync(path, { mode: 0o700 });
    writeStackJournal(root, snapshot, { ...snapshot.journal, broker: { ...broker, storeIdentity: readStoreIdentity(path) }, updatedAt: new Date().toISOString() });
  } catch (error) {
    throw new CommandFailure("partial", "OPERATION_PARTIAL", `the store was removed, but its empty replacement was not recorded (${error instanceof Error ? error.message : String(error)}); status reports it missing until the next up starts the space on an empty store`, { target: { space, root, storeDir: path }, changed });
  }
}

/** Whether the root's maintenance journal fences this stack. A settled active controller restore of
 *  this same stack does not; its attempt is returned so the caller names it
 *  in its result. Any other journal fences. The journal is only read. */
export function stackMaintenanceFence(root: string, journal: StackJournal): { fenced: boolean; admittedRestore?: string } {
  if (!readMaintenanceJournal(root)) return { fenced: false };
  const admitted = admittedControllerRestore(root, controllerStackView(journal));
  return admitted ? { fenced: false, admittedRestore: admitted.restore.attemptId } : { fenced: true };
}

/** The settled active controller restore that no longer fences this root's own stack, if any. */
export function admittedStackRestore(root: string): string | undefined {
  const canonical = canonicalRoot(root);
  const journal = readStackJournal(canonical)?.journal;
  return journal ? stackMaintenanceFence(canonical, journal).admittedRestore : undefined;
}

/** The stack facts a controller restore admission compares. */
function controllerStackView(journal: StackJournal): ControllerStackView {
  return { space: journal.space, server: journal.server, ...(journal.broker ? { storeDir: journal.broker.storeDir } : {}), operation: { id: journal.operation.id, phase: journal.operation.phase } };
}

/** The stack facts `maintenanceAdmitsStackWork` compares while a root holds a maintenance journal.
 *  The broker adapter and a service restart read them here; a manager-service launch carries them,
 *  because that adapter reads no stack journal. Undefined without a maintenance journal or when the
 *  root's stack journal names another space. */
export function maintenanceStackView(root: string, space: string): ControllerStackView | undefined {
  const canonical = canonicalRoot(root);
  if (!readMaintenanceJournal(canonical)) return undefined;
  const journal = readStackJournal(canonical)?.journal;
  return journal?.space === space ? controllerStackView(journal) : undefined;
}

/** Take the root's maintenance lock for one whole-stack operation. Every whole-stack operation
 *  holds it for its whole run, and a dead holder is reclaimed only when its PID is proven dead. A
 *  live holder is a known refusal that names its PID; nothing was read or changed. `operation`, such
 *  as `restore`, is recorded in the lock so another command it refuses can say what holds the root.
 *  Taking the lock creates the root's `.cotal/maintenance` folders when they are missing. A command
 *  that then ends refused or failed releases the lock if it still holds it, and removes the folders
 *  the lock created while they are still empty, so a refusal leaves the folder as it found it. */
export function acquireStackOperationLock(root: string, operation?: string): MaintenanceLock {
  const paths = maintenancePaths(root);
  const created = [paths.versionDir, paths.maintenanceDir, paths.cotalDir].filter((dir) => !existsSync(dir));
  let lock: MaintenanceLock;
  try { lock = { ...acquireMaintenanceLock(root, { operation, onControlDirectoryCreated: () => noteUpProjectCreated(root) }), createdDirectories: created }; }
  catch (error) {
    if (!isMaintenanceError(error) || error.code !== "lock-held") throw error;
    const held = readMaintenanceLockHolder(root);
    const holder = held?.owner.pid;
    const remedy = held?.operation === "foreground up"
      ? `the other foreground terminal keeps the stack once startup finishes; check it with ${codeSpan(`${displayCmd()} status`)} or stop it with Ctrl-C in that terminal before starting it here`
      : "run the command again after that operation finishes";
    const refusal = new CommandFailure("refused", "LIFECYCLE_BLOCKED", `another whole-stack or maintenance operation holds this root${holder !== undefined ? ` (pid ${holder})` : ""}; nothing was changed`, { target: { root, ...(holder !== undefined ? { holderPid: holder } : {}) }, remedy });
    throw holder === undefined ? refusal : localDiagnostic(refusal);
  }
  // An exit through process.exit skips the caller's release, so the lock is checked here as well.
  process.once("exit", (code) => {
    if (code === 0) return;
    try {
      const held = (decodeLocalJson(readLocalRecordSource(lock.path, 64 * 1024) ?? Buffer.from("null")) as { token?: unknown } | null)?.token === lock.token;
      if (held) releaseMaintenanceLock(lock);
    } catch { return; }
    // Deepest first. A folder that holds anything else was written by the command, and it stays.
    for (const dir of created) { try { rmdirSync(dir); } catch { return; } }
  });
  return lock;
}

/** An earlier operation that had no recorded outcome, and the member evidence it was settled from.
 *  `unstarted` names the members it applies to that have no instance record. */
export interface StackSettlement { operation: StackJournal["operation"]; members: { role: StackRole; instanceId: string; process: "running" | "gone" }[]; unstarted: StackRole[] }

const UNSETTLED_PHASES: readonly StackJournal["operation"]["phase"][] = ["planned", "applying", "unknown"];

/** Whether the journal's last operation has no recorded outcome. */
export function stackOperationUnsettled(journal: StackJournal): boolean {
  return UNSETTLED_PHASES.includes(journal.operation.phase);
}

/** One stack definition's single instance, classified from its own record and exact process: live,
 *  or gone with nothing of ours in flight. With `settle`, the caller holds the root's maintenance
 *  lock and a crash is recorded under the definition's writer lock. Without it nothing is written.
 *  A member that is neither refuses, naming the instance and the read that shows it. */
function classifyStackMember(journal: StackJournal, role: StackRole, settle: boolean, recoveryRoot?: string): StackSettlement["members"][number] | undefined {
  const space = journal.space, name = STACK_DEFINITION[role];
  const store = serviceDefinitionStore(space), definition = store.read(name);
  const target = { root: journal.root, space, operation: journal.operation.id, definition: name };
  const inspect = (instanceId: string) => `inspect it with \`cotal service status ${name} --instance ${instanceId} --space ${space}\``;
  if (!definition) {
    const orphans = serviceInstances(space, name);
    if (orphans.length) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a stack member instance has no saved definition; the earlier operation was not settled", { target: { ...target, instances: orphans.map((row) => row.name) }, remedy: inspect(orphans[0]!.name) });
    return undefined;
  }
  const launch = definition.record.value.launch;
  if (launch.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || launch.options.root !== journal.root)
    throw new CommandFailure("refused", "CONFLICT", "a saved definition under a stack name belongs to another adapter or root; the earlier operation was not settled", { target, remedy: `inspect \`cotal service show ${name} --space ${space}\`` });
  const hold = settle ? store.pin(definition) : undefined;
  try {
    const rows = serviceInstances(space, name);
    if (rows.length > 1) throw new CommandFailure("refused", "TARGET_AMBIGUOUS", "a stack definition has several instance records; the earlier operation was not settled", { target: { ...target, candidates: rows.map((row) => row.name) } });
    if (!rows.length) return undefined;
    const row = settle ? settleExitedInstance(rows[0]!) : rows[0]!;
    const value: ServiceInstance = row.record.value, observed = observeServiceProcess(value);
    // A stop request the member retains is neither live nor gone here; only its own receipt settles
    // it. Read-only, a crash-like record whose launch holds one is found before the settlement would
    // record it `stopping`.
    const retained = retainedStopRequest(value), stopRetained = value.state === "stopping" || retained !== undefined;
    if (observed === "running" && !stopRetained) return { role, instanceId: row.name, process: "running" };
    const gone = processGone(observed);
    // Read-only, a crash is classified as the settled `failed` record it will become.
    if (gone && !stopRetained && (["failed", "stopped"].includes(value.state) || !settle && value.process !== undefined && ["starting", "running", "unknown"].includes(value.state))) return { role, instanceId: row.name, process: "gone" };
    // Nothing was changed by this command, so its own outcome is a known refusal.
    const route = memberStopRoute(value);
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", !stopRetained
      ? "a stack member's process is neither live nor proven gone, so the earlier whole-stack operation cannot be settled from evidence; nothing was retried"
      : retained?.publication === "unknown"
        ? "a stack member's stop request file does not read as its own, so whether a stop was published is unknown and the earlier whole-stack operation cannot be settled from evidence; nothing was retried"
        : `a stack member retains unconfirmed stop request ${retained?.requestId ?? value.requestId}, so the earlier whole-stack operation cannot be settled from evidence; nothing was retried`, { target: { ...target, instanceId: row.name, recordedState: value.state, process: observed, ...(stopRetained ? { requestId: retained?.requestId ?? value.requestId, ...(retained ? { stopPublication: retained.publication } : {}) } : {}) }, remedy: route.kind === "abandon" ? `${inspect(row.name)}; ${abandonRemedy(route.requestId, recoveryRoot)}` : route.kind === "resume" ? `${inspect(row.name)}; ${RESUME_REMEDY}` : observed === "unresolved-launch" ? `${inspect(row.name)}; ${abandonLaunchRemedy(row.name)}` : inspect(row.name) });
  } finally { hold?.release(); }
}

/** The way out a refusal of `value` names: abandon the stop it retains, signal its process again, or
 *  only inspect it. */
function memberStopRoute(value: ServiceInstance): { kind: "abandon"; requestId: string } | { kind: "resume" } | { kind: "inspect" } {
  const retained = retainedStopRequest(value);
  if (retained?.publication === "published") return { kind: "abandon", requestId: retained.requestId };
  if (abandonableSignalStop(value)) return { kind: "abandon", requestId: value.requestId };
  return { kind: resumableSignalStop(value) ? "resume" : "inspect" };
}

/** A member that keeps `up` and `down` from settling a cut-off operation, as {@link stackOperationBlock}
 *  reads it. */
export interface StackOperationBlock {
  operation: { id: string; kind: StackJournal["operation"]["kind"] };
  definition: string;
  instanceId: string;
  /** Why the stack is in this state. */
  reason: string;
  route: { kind: "abandon"; requestId: string } | { kind: "inspect" };
}

/** What keeps `up` and `down` from settling this journal's operation, which ended with no recorded
 *  outcome: the member their refusal names, why, and the way out it names. Read as `down --dry-run`
 *  reads it, with nothing written. Undefined when the operation is settled or settles from its
 *  members' processes, and when a member's retained stop may settle before they classify it, which
 *  for a native stop only its adapter's receipts decide. */
export function stackOperationBlock(journal: StackJournal): StackOperationBlock | undefined {
  try { previewStackSettlement(journal); return undefined; }
  catch (error) {
    const target = isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" ? error.target as { definition?: unknown; instanceId?: unknown } | undefined : undefined;
    if (typeof target?.definition !== "string" || typeof target.instanceId !== "string") throw error;
    const row = serviceInstances(journal.space, target.definition).find((item) => item.name === target.instanceId);
    if (!row) throw error;
    const value = row.record.value, route = memberStopRoute(value);
    if (retainedStopMaySettle(value) || route.kind === "resume") return undefined;
    const operation = `the earlier ${journal.operation.kind === "down" ? "whole-stack stop" : journal.operation.kind} (operation ${journal.operation.id})`;
    return {
      operation: { id: journal.operation.id, kind: journal.operation.kind },
      definition: target.definition, instanceId: target.instanceId, route,
      reason: route.kind === "abandon"
        ? `${operation} asked ${target.definition} to stop with stop request ${route.requestId} and ended before it saw the process exit, and the process is gone, so up and down refuse until that stop request is abandoned`
        : `${operation} ended with no recorded outcome, and ${target.definition} is neither proven running nor proven stopped, so up and down refuse until it is inspected`,
    };
  }
}

/** Settle each member's retained native stop from its adapter's own receipt, under that member's
 *  definition lock, before an `up` or `down` classifies the members. The caller holds the root's
 *  maintenance lock. A member whose adapter confirms less keeps its stop, and the classification
 *  refuses it as before. A preserve or resume with no outcome is left to its maintenance attempt. */
export async function settleRetainedStackStops(journal: StackJournal): Promise<void> {
  if (stackOperationUnsettled(journal) && journal.operation.kind !== "up" && journal.operation.kind !== "down") return;
  const store = serviceDefinitionStore(journal.space);
  for (const role of STACK_ROLES.filter((entry) => stackRoleApplies(journal.mode, entry))) {
    const definition = store.read(STACK_DEFINITION[role]), launch = definition?.record.value.launch;
    if (!definition || launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || launch.options.root !== journal.root) continue;
    const hold = store.pin(definition);
    try { for (const row of serviceInstances(journal.space, definition.name)) await settleRetainedNativeStop(definition, row); }
    finally { hold.release(); }
  }
}

/** The step for a member stop whose process still runs after the command that sent it exited. */
export const RESUME_REMEDY = "once the command that sent the stop has exited, `cotal down --yes` signals the process again";

/** The remedy a refusal over a retained, published member stop names. */
export const abandonRemedy = (requestId: string, root?: string): string => {
  const atRoot = root ? `cd ${shellPath(root)} && ` : "";
  return `once its process and the down that sent the request have exited, ${codeSpan(`${atRoot}cotal down --abandon-stop ${requestId} --yes`)} abandons it`;
};

/** What an abandoned stop of `name` leaves unconfirmed. `sender` is the command that sent the stop. */
export function abandonNotice(name: string, manager: boolean, sender: string, abandonment: ServiceAdapterStopAbandonment): string {
  const receipts = abandonment.receipts.length ? `only ${abandonment.receipts.join(" and ")} receipts` : "no receipt";
  const abandoned = `stop request ${abandonment.requestId} of the ${name} was abandoned: its process exited with ${receipts}, and the ${sender} that sent it has exited.`;
  if (!manager) return `${abandoned} Whether that stop caused the exit is not confirmed`;
  return `${abandoned} Whether the ${name} ${abandonment.withAgents ? "stopped and deprovisioned its agents" : "stopped or released its agents' seats"} is not confirmed; a seat that runs outside the ${name} process may still run`;
}

/** The remedy a refusal over a member launch whose record names no process names. */
export const abandonLaunchRemedy = (instanceId: string): string => `once the up that launched it has exited, \`cotal down --abandon-launch ${instanceId} --yes\` records it failed; a process that launch started without recording it is not excluded`;

/** Record `failed`, on an operator's explicit request, the member launch `instanceId` whose record
 *  names no process, under that member's definition lock, before a `down` classifies the members.
 *  The caller holds the root's maintenance lock. No member with that instance refuses
 *  `TARGET_NOT_FOUND`, and nothing is written. */
export function abandonUnresolvedStackLaunch(journal: StackJournal, instanceId: string): { role: StackRole; row: ServiceInstanceSnapshot } {
  const store = serviceDefinitionStore(journal.space);
  for (const role of STACK_ROLES.filter((entry) => stackRoleApplies(journal.mode, entry))) {
    const definition = store.read(STACK_DEFINITION[role]), launch = definition?.record.value.launch;
    if (!definition || launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || launch.options.root !== journal.root) continue;
    const hold = store.pin(definition);
    try {
      const row = serviceInstances(journal.space, definition.name).find((entry) => entry.name === instanceId);
      if (row) return { role, row: abandonUnresolvedLaunch(row) };
    } finally { hold.release(); }
  }
  throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no member of this stack has an instance with that ID; nothing was abandoned", { target: { root: journal.root, space: journal.space, instanceId }, remedy: `run \`cotal down --dry-run\` to see what blocks the stop, or \`cotal service status <definition> --space ${journal.space}\` for a member's instances` });
}

/** Abandon the one member stop that retains `requestId`, on an operator's explicit request, under that
 *  member's definition lock, before a `down` classifies the members. The caller holds the root's
 *  maintenance lock. A native stop is abandoned through its adapter, and a broker's or another
 *  member's signal stop once its process is gone. No member retaining it refuses `TARGET_NOT_FOUND`,
 *  naming each stop request a member's refusal offers to abandon, and nothing is written. */
export async function abandonRetainedStackStop(journal: StackJournal, requestId: string): Promise<{ role: StackRole; row: ServiceInstanceSnapshot; abandonment: ServiceAdapterStopAbandonment }> {
  const store = serviceDefinitionStore(journal.space);
  const members: { definition: string; rows: ServiceInstanceSnapshot[] }[] = [];
  for (const role of STACK_ROLES.filter((entry) => stackRoleApplies(journal.mode, entry))) {
    const definition = store.read(STACK_DEFINITION[role]), launch = definition?.record.value.launch;
    if (!definition || launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || launch.options.root !== journal.root) continue;
    const hold = store.pin(definition);
    try {
      const rows = serviceInstances(journal.space, definition.name), found = retainingRow(rows, requestId);
      if (found?.native) return { role, ...await abandonRetainedNativeStop(definition, found.row, requestId) };
      if (found) return { role, row: abandonRetainedSignalStop(found.row, requestId), abandonment: { requestId, nativeStop: "abandoned", receipts: [], withAgents: false, cleanup: "not-checked" } };
      members.push({ definition: definition.name, rows });
    } finally { hold.release(); }
  }
  throw stopNotRetained(journal, requestId, members);
}

/** Refuse, as {@link abandonRetainedStackStop} does, an `--abandon-stop` ID no member of this stack
 *  retains, read without its locks and with nothing written, so a `down` not yet given `--yes` names
 *  the stop request to abandon before it asks for `--yes`. */
export function refuseUnretainedStackStop(journal: StackJournal, requestId: string): void {
  const store = serviceDefinitionStore(journal.space);
  const members: { definition: string; rows: ServiceInstanceSnapshot[] }[] = [];
  for (const role of STACK_ROLES.filter((entry) => stackRoleApplies(journal.mode, entry))) {
    const definition = store.read(STACK_DEFINITION[role]), launch = definition?.record.value.launch;
    if (!definition || launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || launch.options.root !== journal.root) continue;
    const rows = serviceInstances(journal.space, definition.name);
    if (retainingRow(rows, requestId)) return;
    members.push({ definition: definition.name, rows });
  }
  throw stopNotRetained(journal, requestId, members);
}

/** The row of `rows` that retains stop request `requestId`: a native stop's request file, or a
 *  signal stop's `stopping` record. */
function retainingRow(rows: readonly ServiceInstanceSnapshot[], requestId: string): { row: ServiceInstanceSnapshot; native: boolean } | undefined {
  const row = rows.find((entry) => retainedStopRequest(entry.record.value)?.requestId === requestId);
  if (row) return { row, native: true };
  const signalled = rows.find((entry) => !entry.record.value.nativeStopRequired && entry.record.value.state === "stopping" && entry.record.value.requestId === requestId);
  return signalled ? { row: signalled, native: false } : undefined;
}

/** The `TARGET_NOT_FOUND` refusal of an `--abandon-stop` ID no member retains, naming each stop
 *  request a member's refusal offers to abandon. When no member retains any stop request, as after
 *  the stop was abandoned, it names the stop if a member runs, or the optional restart for each
 *  manager choice if the stack is stopped. */
function stopNotRetained(journal: StackJournal, requestId: string, members: readonly { definition: string; rows: readonly ServiceInstanceSnapshot[] }[]): CommandFailure {
  const target = { root: journal.root, space: journal.space, requestId };
  const values = members.flatMap(({ rows }) => rows.map((entry) => entry.record.value));
  if (!values.some((value) => value.state === "stopping" || retainedStopRequest(value) !== undefined)) {
    const running = values.some((value) => observeServiceProcess(value) === "running");
    return new CommandFailure("refused", "TARGET_NOT_FOUND", "no member of this stack retains a stop request; nothing was abandoned", { target, given: "requestId", remedy: running ? "the stack is running; stop it with `cotal down`" : "the stack is not running; no further stop is needed. To restart without a manager, run `cotal up --no-manager`; to restart with a manager, run `cotal up`" });
  }
  const pending = members.flatMap(({ definition, rows }) => rows.flatMap((entry) => {
    const route = memberStopRoute(entry.record.value);
    return route.kind === "abandon" ? [{ definition, requestId: route.requestId }] : [];
  }));
  const named = pending.map((stop) => `; ${stop.definition} retains stop request ${stop.requestId}`).join("");
  return new CommandFailure("refused", "TARGET_NOT_FOUND", `no member of this stack retains a stop request with that ID${named}; nothing was abandoned`, { target, given: "requestId", remedy: pending.length === 1 ? abandonRemedy(pending[0]!.requestId) : `run \`cotal down --dry-run\` to see what blocks the stop, or \`cotal service status <definition> --instance <id> --space ${journal.space}\` for a member's request` });
}

/** Settle an earlier `up` or `down` that has no recorded outcome, from evidence only. The caller
 *  holds the root's maintenance lock, which every whole-stack operation holds for its whole run, so
 *  none of them is in flight. Each member is then classified under its definition's writer lock, so
 *  no launch or stop of it is in flight either: its exact process runs, or it is proven gone (PID and
 *  creation token) and recorded so. The operation is recorded as failed. A member it planned is
 *  recorded as unknown when an instance exists and not attempted when none does. A member that is
 *  neither live nor proven gone refuses; instances settled before that refusal stay settled, and
 *  the operation stays unsettled. A settled journal, and a preserve or resume (decided by its
 *  maintenance attempt), are returned unchanged. */
export function settleStackOperation(lock: MaintenanceLock, snapshot: StackJournalSnapshot, invokedRoot?: string): { snapshot: StackJournalSnapshot; settled?: StackSettlement } {
  const journal = snapshot.journal, operation = journal.operation;
  if (!stackOperationUnsettled(journal) || operation.kind !== "up" && operation.kind !== "down") return { snapshot };
  if (lock.root !== journal.root) throw new CommandFailure("refused", "CONFLICT", "the held maintenance lock belongs to another root; the earlier operation was not settled", { target: { root: journal.root } });
  const roles = STACK_ROLES.filter((role) => stackRoleApplies(journal.mode, role));
  const recoveryRoot = invokedRoot !== undefined && invokedRoot !== journal.root ? journal.root : undefined;
  const members = roles.flatMap((role) => classifyStackMember(journal, role, true, recoveryRoot) ?? []);
  const settlement = { operation, members, unstarted: attemptedRoles(journal).filter((role) => !members.some((member) => member.role === role)) };
  const settled = writeStackJournal(journal.root, snapshot, { ...journal, members: withSettledMembers(journal, settlement).members.map((row) => row.state !== "planned" && row.state !== "unknown" ? row : members.some((member) => member.role === row.role) ? { ...row, state: "unknown", code: "OPERATION_UNKNOWN" } : { ...row, state: "not-attempted", code: undefined }), operation: { ...operation, phase: "failed" }, updatedAt: new Date().toISOString() });
  return { snapshot: settled, settled: settlement };
}

/** The journal with each journaled replacement resolved, and each member row that has no recorded
 *  instance given the one the settlement classified under that member's stack definition. An `up`
 *  cut off during a member's readiness leaves that member's instance unrecorded; it is the stack's
 *  own member, never another dependant. */
export function withSettledMembers(journal: StackJournal, settlement: StackSettlement | undefined): StackJournal {
  const members = journal.members.map((row) => resolveReplacement(journal, row));
  return { ...journal, members: settlement ? members.map((row) => row.instanceId !== null ? row : { ...row, instanceId: settlement.members.find((member) => member.role === row.role)?.instanceId ?? null }) : members };
}

/** A member row with its journaled replacement resolved from the definition's single instance
 *  record. The recorded instance stays when the retirement never happened, and none remains when
 *  nothing was launched. The replacement is adopted only when its record carries the journaled
 *  launch request and definition revision, the saved definition is that revision, and this journal's
 *  operation journaled it. Any other record refuses, and nothing is adopted. */
function resolveReplacement(journal: StackJournal, row: StackMember): StackMember {
  const { replacement, ...member } = row;
  if (!replacement) return row;
  const space = journal.space, rows = serviceInstances(space, row.definition), found = rows[0];
  const target = { root: journal.root, space, operation: journal.operation.id, definition: row.definition, recorded: row.instanceId, replacement: replacement.instanceId, launchRequestId: replacement.launchRequestId, found: rows.map((item) => item.name) };
  if (rows.length > 1) throw new CommandFailure("refused", "TARGET_AMBIGUOUS", "a stack definition has several instance records; the journaled replacement was not resolved", { target });
  if (!found) return { ...member, instanceId: null, process: undefined };
  if (found.name === row.instanceId) return member;
  const value = found.record.value;
  if (replacement.operation === journal.operation.id && replacement.definitionRevision !== undefined && found.name === replacement.instanceId && value.launchRequestId === replacement.launchRequestId && value.definitionRevision === replacement.definitionRevision && serviceDefinitionStore(space).read(row.definition)?.record.revision === replacement.definitionRevision)
    return { ...member, instanceId: found.name, process: value.process };
  throw new CommandFailure("refused", "CONFLICT", "the definition's instance record is not the replacement this stack journal recorded for its operation; neither was adopted", { target, remedy: `inspect it with \`cotal service status ${row.definition} --instance ${found.name} --space ${space}\`` });
}

/** The read-only classification `settleStackOperation` would record, for a preview. Writes nothing. */
export function previewStackSettlement(journal: StackJournal): StackSettlement | undefined {
  if (!stackOperationUnsettled(journal) || journal.operation.kind !== "up" && journal.operation.kind !== "down") return undefined;
  const roles = STACK_ROLES.filter((role) => stackRoleApplies(journal.mode, role));
  const members = roles.flatMap((role) => classifyStackMember(journal, role, false) ?? []);
  return { operation: journal.operation, members, unstarted: attemptedRoles(journal).filter((role) => !members.some((member) => member.role === role)) };
}

/** The members the journal's operation planned, as a `--no-manager` up plans no manager. */
function attemptedRoles(journal: StackJournal): StackRole[] {
  return STACK_ROLES.filter((role) => stackRoleApplies(journal.mode, role) && journal.members.some((row) => row.role === role && row.state !== "not-attempted"));
}

/** A planned or applying start belongs to this lock owner only when the operation ID and the
 *  local process birth both match. A later operation or a reused PID is not this startup. */
export function stackUpInProgress(journal: StackJournal): boolean {
  const { kind, phase, id } = journal.operation;
  if (kind !== "up" || phase !== "planned" && phase !== "applying") return false;
  const holder = readMaintenanceLockHolder(journal.root);
  return holder?.owner.id === id && holder.process !== undefined && localProcessOwnerStatus(holder.owner) === "alive"
    && assertRecordIdentity(holder.process).kind === "match";
}

/** An earlier `up` that ended with no recorded outcome before every member it planned started, or
 *  a `down` that ended so before every member stopped, with the members on each side as their
 *  processes show. A member with no instance record counts as stopped, and `noManager` says the up
 *  planned no manager, as `up --no-manager` does. Read-only. Undefined when the last
 *  operation settled, when it reached its end anyway, or when a member's process is neither running
 *  nor proven gone. */
export function unfinishedStackOperation(journal: StackJournal): { kind: "up" | "down"; id: string; running: StackRole[]; stopped: StackRole[]; noManager: boolean } | undefined {
  const { kind, id } = journal.operation;
  if (!stackOperationUnsettled(journal) || kind !== "up" && kind !== "down") return undefined;
  const running: StackRole[] = [], stopped: StackRole[] = [];
  for (const role of attemptedRoles(journal)) {
    const observed = serviceInstances(journal.space, STACK_DEFINITION[role]).map((row) => observeServiceProcess(row.record.value));
    if (observed.includes("running")) running.push(role);
    else if (observed.every(processGone)) stopped.push(role);
    else return undefined;
  }
  if (kind === "up" ? !stopped.length : !running.length) return undefined;
  return { kind, id, running, stopped, noManager: kind === "up" && stackRoleApplies(journal.mode, "manager") && !running.includes("manager") && !stopped.includes("manager") };
}

/** The one-line notice a command prints after it settled an earlier operation. */
export function stackSettlementNotice(settled: StackSettlement): string {
  const gone = settled.members.filter((row) => row.process === "gone").map((row) => row.role), running = settled.members.filter((row) => row.process === "running").map((row) => row.role);
  const { kind, id, phase } = settled.operation;
  // An operation that exited with its outcome unconfirmed recorded it as unknown; one that recorded
  // nothing was interrupted. A team boot records its start as an up, so that start is named in words
  // true of both.
  const ended = phase === "unknown" ? `the earlier ${kind === "up" ? "stack start" : kind} ${id} ended with its outcome unconfirmed` : undefined;
  // An up whose members all run, or a down whose members are all gone, reached its end anyway.
  if (kind === "up" && !gone.length && !settled.unstarted.length) return `${ended ?? `the earlier up ${id} was interrupted before it recorded an outcome`}; every member is running (${running.join(", ")})`;
  if (kind === "down" && !running.length) return `${ended ?? `the earlier down ${id} was interrupted before it recorded an outcome`}; every member is stopped`;
  return `the earlier ${kind} ${id} had no recorded outcome; it was recorded as failed from its members' processes (gone: ${gone.join(", ") || "none"}; running: ${running.join(", ") || "none"}${settled.unstarted.length ? `; not started: ${settled.unstarted.join(", ")}` : ""})`;
}

export function newStackOperation(kind: "up" | "down", withAgents = false): StackJournal["operation"] {
  return { id: randomUUID(), kind, phase: "planned", recordedAt: new Date().toISOString(), withAgents };
}

/** Whether the stack's last `up` completed with its manager not attempted, as `up --no-manager`
 *  records it, so the stack runs no manager by choice. */
export function stackStartedWithoutManager(journal: StackJournal): boolean {
  return journal.operation.kind === "up" && journal.operation.phase === "completed" && journal.members.some((row) => row.role === "manager" && row.state === "not-attempted");
}

/** Whether the stack was last started without a manager, as `up --no-manager` records it, whether it
 *  still runs or a completed `down` stopped it since. That down plans no stop for a manager it has no
 *  instance of, so the manager stays `not-attempted`. */
export function stackRecordedWithoutManager(journal: StackJournal): boolean {
  if (stackStartedWithoutManager(journal)) return true;
  return journal.operation.kind === "down" && journal.operation.phase === "completed" && journal.members.some((row) => row.role === "manager" && row.state === "not-attempted");
}

/** Whether the stack's last `up` ended with no recorded outcome and planned no manager, as
 *  `up --no-manager` does. */
export function interruptedUpLeftManagerOut(journal: StackJournal): boolean {
  return journal.operation.kind === "up" && stackOperationUnsettled(journal) && journal.members.some((row) => row.role === "manager" && row.state === "not-attempted");
}

/** Whether an `up` on this root is starting the stack's manager for `space` now: the journal records
 *  an unsettled `up` that planned the manager, and a live process holds the root's maintenance lock,
 *  as every whole-stack operation does for its whole run. An `up` that died there is not starting. */
export function stackManagerStarting(root: string, space: string): boolean {
  try {
    const journal = readStackJournal(root)?.journal;
    if (journal?.space !== space || journal.operation.kind !== "up" || !stackOperationUnsettled(journal)) return false;
    return journal.members.some((row) => row.role === "manager" && row.state === "planned") && maintenanceLockHolder(root) === "alive";
  } catch { return false; }
}

function legacyStackManagerRecord(root: string, space: string): ProcessRecord | undefined {
  const canonical = canonicalRoot(root);
  const stackRoot = localStackRoot(space);
  if (stackRoot === undefined || canonicalRoot(stackRoot) !== canonical) return undefined;
  return readProcessRecord(localProcessPath(MANAGER_PIDFILE, { root: canonical, space }), commandIsCotalSupervisor, probeLiveness, readProcessCommand);
}

function localSupervisorRunning(root: string, space: string): boolean {
  return readProcessRecord(
    localProcessPath(MANAGER_PIDFILE, { root: canonicalRoot(root), space }),
    commandIsCotalSupervisor,
    probeLiveness,
    readProcessCommand,
  )?.state === "alive";
}

/** Whether this root records a local stack for `space` with no live manager process: a controller
 *  stack with no running manager instance (and no running local standalone supervisor), or a default
 *  `cotal up` stack whose recorded manager PID is dead. When `unanswered` is true, a stack started
 *  without a manager (`--no-manager`) does not establish absence because a registered standalone
 *  manager may have failed to answer. False when it records none or an unreadable one, so a remote
 *  mesh keeps its own answer. */
export function stackManagerAbsent(root: string, space: string, opts?: { unanswered?: boolean }): boolean {
  try {
    const journal = readStackJournal(root)?.journal;
    if (journal) {
      if (journal.space !== space) return false;
      if (localSupervisorRunning(root, space)) return false;
      if (opts?.unanswered && (stackRecordedWithoutManager(journal) || interruptedUpLeftManagerOut(journal))) return false;
      return !serviceInstances(space, STACK_DEFINITION.manager).some((row) => observeServiceProcess(row.record.value) === "running");
    }
    return legacyStackManagerRecord(root, space)?.state === "dead";
  } catch { return false; }
}

/** The pid of this root's running stack manager for `space`, so a read it did not answer can name
 *  it. Undefined when the root records no stack for `space` or its records cannot be read. */
export function runningStackManagerPid(root: string, space: string): number | undefined {
  try {
    const journal = readStackJournal(root)?.journal;
    if (journal) {
      if (journal.space !== space) return undefined;
      return serviceInstances(space, STACK_DEFINITION.manager).find((row) => observeServiceProcess(row.record.value) === "running")?.record.value.process?.pid;
    }
    const record = legacyStackManagerRecord(root, space);
    return record?.state === "alive" ? record.pid : undefined;
  } catch { return undefined; }
}

/** Whether the saved definition and its root's journal bind `name` to a controller stack in `space`.
 *  A matching name alone does not make a person's own process service part of that stack. */
export function isStackMember(space: string, name: string): boolean {
  const role = STACK_ROLES.find((role) => STACK_DEFINITION[role] === name);
  if (!role) return false;
  const launch = serviceDefinitionStore(space).read(name)?.record.value.launch;
  if (launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER[role] || typeof launch.options.root !== "string") return false;
  const journal = readStackJournal(launch.options.root)?.journal;
  return journal?.space === space && journal.members.some((member) => member.role === role && member.definition === name);
}

/** The controller stack definition a legacy component name stands for in `space`, when that
 *  definition is saved there. A controller stack names its members stack-<role>. */
export function stackMemberFor(space: string, name: string): string | undefined {
  const role = ({ nats: "broker", broker: "broker", auth: "auth", delivery: "delivery", manager: "manager" } as Record<string, StackRole | undefined>)[name];
  if (!role) return undefined;
  try { return serviceDefinitionStore(space).read(STACK_DEFINITION[role]) ? STACK_DEFINITION[role] : undefined; } catch { return undefined; }
}

/** The controller stack definitions saved for `space` that start a stack at `root`. */
export function stackDefinitionsAt(space: string, root: string): ServiceDefinitionSnapshot[] {
  const store = serviceDefinitionStore(space);
  return STACK_ROLES.flatMap((role) => {
    const row = store.read(STACK_DEFINITION[role]), launch = row?.record.value.launch;
    return row && launch?.type === "adapter" && launch.adapter === STACK_ADAPTER[role] && launch.options.root === root ? [row] : [];
  });
}

/** A failed lookup proves absence only when the path or one of its components is missing. */
export function stackPathState(path: string): "present" | "absent" | "inaccessible" {
  try { statSync(path); return "present"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "inaccessible";
  }
}

type StackRootRecovery = { root: string; state: "gone" | "inaccessible" };

/** A recorded root that cannot be accessed or lacks both controller records. A running broker
 *  can recreate its project directory without restoring either record. */
export function stackRootRecovery(space: string): StackRootRecovery | undefined {
  try {
    const native = loadMeshes().find((entry) => entry.space === space && entry.origin === "up");
    if (native) {
      const state = stackPathState(native.root);
      if (state === "absent") return { root: native.root, state: "gone" };
      if (state === "inaccessible" || projectRootProblem(native.root) === "inaccessible" || projectRootProblem(join(native.root, ".cotal")) === "inaccessible")
        return { root: native.root, state: "inaccessible" };
    }
    const launch = serviceDefinitionStore(space).read(STACK_DEFINITION.broker)?.record.value.launch;
    if (launch?.type !== "adapter" || launch.adapter !== STACK_ADAPTER.broker || typeof launch.options.root !== "string" || typeof launch.options.config !== "string") return undefined;
    const root = launch.options.root;
    if (projectRootProblem(root) === "inaccessible") return { root, state: "inaccessible" };
    const paths = [stackPathState(stackJournalPath(root)), stackPathState(launch.options.config)];
    if (paths.includes("inaccessible")) return { root, state: "inaccessible" };
    if (paths.every((state) => state === "absent")) return { root, state: "gone" };
  } catch { return undefined; }
}

/** The recorded root only when its stack records are confirmed absent. */
export function goneStackRoot(space: string): string | undefined {
  const recovery = stackRootRecovery(space);
  return recovery?.state === "gone" ? recovery.root : undefined;
}

/** Whether `root` is the gone folder of the stack this machine still records for `space`. */
export function stackRootGone(space: string, root: string): boolean {
  const gone = goneStackRoot(space);
  return gone !== undefined && canonicalRoot(gone) === canonicalRoot(root);
}

/** Remove the controller stack definitions saved for `space` at `root`, with their stopped instance
 *  records, as `service remove` does, so that another folder can start a stack under the same name.
 *  A definition saved for another root is left alone. Nothing is removed while the root holds
 *  preserved state, which resumes from them, or while any of their instances is not removable;
 *  `kept` names them, why, and the route that removes them. The root's stack journal stays, and a
 *  member it names by one of the removed instance records then records no instance, so a later
 *  `up` or `down` there does not look for it. A member it names by any other instance keeps it. */
export function releaseStackDefinitions(root: string, space: string): { released: string[]; kept?: { names: string[]; why: string } } {
  let owned: ServiceDefinitionSnapshot[];
  try { owned = stackDefinitionsAt(space, root); } catch (error) { return { released: [], kept: { names: [], why: `${(error as Error).message}; inspect them with \`cotal service --space ${space}\`` } }; }
  if (!owned.length) return { released: [] };
  const names = owned.map((row) => row.name);
  const problem = projectRootProblem(root);
  if (problem === "inaccessible")
    return { released: [], kept: { names, why: `${root} ${projectRootProblemText(problem)}, so its preserved state could not be checked` } };
  const displaced = projectRootDisplaced(problem);
  if (!displaced) {
    try {
      if (readMaintenanceJournal(root) !== undefined)
        return { released: [], kept: { names, why: `${root} holds preserved state that resumes from them` } };
    } catch {
      return { released: [], kept: { names, why: `the maintenance journal in ${root} could not be read, so its preserved state could not be checked` } };
    }
  }
  try {
    for (const row of owned) removableServiceInstances(space, row.name);
  } catch (error) {
    const route = goneStackRoot(space) === root ? `its folder is gone; \`cotal down --space ${space} --yes\` stops the stack and removes them`
      : !displaced ? `stop the stack with \`cotal down --yes\` in ${root}, then run \`cotal space forget ${space}\` again`
      : isCommandFailure(error) && error.remedy || `inspect them with \`cotal service --space ${space}\``;
    return { released: [], kept: { names, why: `${(error as Error).message}; ${route}` } };
  }
  // Read before anything is removed, so the update below replaces only these bytes. A journal this
  // cannot read is left as it is; `up` and `down` there refuse it and name its way out.
  let journal: StackJournalSnapshot | undefined;
  try { journal = displaced ? undefined : readStackJournal(root); } catch { journal = undefined; }
  const store = serviceDefinitionStore(space), released: string[] = [], retired: { definition: string; instanceId: string }[] = [];
  try {
    for (const row of owned) {
      store.commit(row.name, row, undefined, () => { for (const instanceId of removeStoppedInstanceRecords(space, row.name)) retired.push({ definition: row.name, instanceId }); });
      released.push(row.name);
    }
  } catch (error) {
    if (!released.length) throw error;
    throw new CommandFailure("partial", "OPERATION_PARTIAL", "some stack definitions were removed, but another changed before its removal", { target: { space, root }, changed: released.map((name) => ({ kind: "service-definition", name })), remedy: `inspect the rest with \`cotal service --space ${space}\`` });
  }
  const isRetired = (row: StackMember) => retired.some((item) => item.definition === row.definition && item.instanceId === row.instanceId);
  if (journal?.journal.space === space && journal.journal.members.some(isRetired)) {
    try {
      writeStackJournal(root, journal, { ...journal.journal, members: journal.journal.members.map((row) => isRetired(row) ? { ...row, instanceId: null, process: undefined } : row), updatedAt: new Date().toISOString() });
    } catch (error) {
      throw new CommandFailure("partial", "OPERATION_PARTIAL", `the stopped stack definitions were removed, but the stack journal still names their instances: ${(error as Error).message}`, { target: { space, root }, changed: released.map((name) => ({ kind: "service-definition", name })), remedy: `inspect ${stackJournalPath(root)} and the service instances it names with \`cotal service --space ${space}\`; it was not reset` });
    }
  }
  removeServiceLogs(space, retired.map((item) => item.instanceId));
  pruneEmptyServiceSpace(space);
  return { released };
}

/** One legacy pidfile record under the root: whose descriptor names it, its path relative to the
 *  root, the record as read, the pid it holds when one parses, and its state. A `gone` record's
 *  process is ESRCH-dead. A `reused` record's pid runs another start than its identity pin records,
 *  so the pid was reused and the recorded process is gone too. A `live` one may front a process. */
export interface LocalRecord { readonly name: string; readonly path: string; readonly raw: string; readonly pid?: number; readonly state: "live" | "gone" | "reused" }

/** The legacy pidfile records under the root, excluding the settled records the stack's own
 *  controller children publish for themselves: a record counts as owned only when its PID is the
 *  live creation-pinned process of a stack member instance. Read only: nothing is adopted. */
export function localRecords(root: string, space: string): LocalRecord[] {
  const owned = new Set<number>();
  for (const name of Object.values(STACK_DEFINITION))
    for (const row of serviceInstances(space, name)) if (row.record.value.process && observeServiceProcess(row.record.value) === "running") owned.add(row.record.value.process.pid);
  const records: LocalRecord[] = [];
  for (const component of localProcessSurface()) {
    const path = localProcessPath(component.pidFile, { root, space });
    const raw = readPidfile(path);
    if (!raw) continue;
    const pid = parsePid(raw);
    if (pid !== undefined && owned.has(pid)) continue;
    const pin = pid === undefined ? undefined : verifyIdentityPin(path).kind;
    records.push({ name: component.name, path: relative(root, path), raw, ...(pid === undefined ? {} : { pid }), state: pin === "gone" ? "gone" : pin === "mismatch" ? "reused" : "live" });
  }
  return records;
}

/** How a refusal lists one record: `<name> at <path>, pid <pid>`. */
export const localRecordLine = (row: LocalRecord): string => `${row.name} at ${row.path}, ${row.pid === undefined ? "unattributable record" : `pid ${row.pid}`}`;

/** Legacy pidfile records under the root that may front a process, as `up` refuses them. A `gone` or
 *  `reused` record fronts nothing, and `up` removes it instead. */
export function foreignLocalProcesses(root: string, space: string): string[] {
  return localRecords(root, space).filter((row) => row.state === "live").map((row) => `${row.name}${row.pid === undefined ? " (unattributable record)" : ` (pid ${row.pid})`}`);
}

/** The controller treats a legacy broker PID file as a blocker even when its PID is not a broker. */
export function legacyBrokerPidfileBlock(root: string): { message: string; remedy: string } | undefined {
  const path = join(root, ".cotal", NATS_PIDFILE);
  if (!existsSync(path)) return undefined;
  const record = readContainedRecord(root, path);
  const pid = record.state === "content" ? parsePid(record.raw) : undefined;
  const detail = pid === undefined ? "" : `; it records PID ${pid}${hasNonNatsExecutable(pid) ? ", whose current executable is not nats-server" : ""}`;
  const inspect = pid === undefined ? "check whether it names a running broker" : `check the executable and command line of PID ${pid}`;
  return {
    message: `the legacy broker PID file ${path} blocks controller startup${detail}`,
    remedy: `Inspect ${path} and ${inspect}. Only if you verify that the file does not belong to a running broker, set it aside outside .cotal and repeat your startup command`,
  };
}

/** The live records under the root whose process is a running service instance of the space outside
 *  its stack, as the manager record of a `manager` preset service started at the root is. Read only:
 *  nothing is adopted. */
export function serviceHeldRecords(root: string, space: string): { record: LocalRecord; definition: string; instanceId: string }[] {
  const stack = new Set<string>(Object.values(STACK_DEFINITION));
  const byPid = new Map<number, { definition: string; instanceId: string }>();
  for (const row of serviceInstances(space)) {
    const value = row.record.value;
    if (!stack.has(value.definition) && value.process && observeServiceProcess(value) === "running") byPid.set(value.process.pid, { definition: value.definition, instanceId: row.name });
  }
  return localRecords(root, space).flatMap((record) => {
    const held = record.state === "live" && record.pid !== undefined ? byPid.get(record.pid) : undefined;
    return held ? [{ record, ...held }] : [];
  });
}

/** The member of `space`'s controller stack whose running process the pidfile at `path` names, by
 *  the member's own recorded process, as {@link localRecords} leaves out a record the stack owns.
 *  Read only: nothing is adopted. */
export function stackMemberRecord(space: string, path: string): { definition: string; instanceId: string; pid: number } | undefined {
  const raw = readPidfile(path);
  const pid = raw ? parsePid(raw) : undefined;
  if (pid === undefined) return undefined;
  for (const definition of Object.values(STACK_DEFINITION))
    for (const row of serviceInstances(space, definition))
      if (row.record.value.process?.pid === pid && observeServiceProcess(row.record.value) === "running") return { definition, instanceId: row.name, pid };
  return undefined;
}

/** Remove the records under the root that front no process, `gone` and `reused` ones, and return
 *  them. Each is removed with its pin, only while its pidfile still reads as it did and the
 *  process is still gone or reused. */
export function removeStaleLocalRecords(root: string, space: string): LocalRecord[] {
  const stale = localRecords(root, space).filter((row) => row.state !== "live");
  for (const row of stale)
    if (!removePidPair(join(root, row.path), row.raw, "stale")) throw new Error(`${row.path} changed before stale record cleanup. Its record was kept.`);
  return stale;
}

/** What a stop or a start says about a stale record it removed, or for a preview, one it would remove. */
export const staleRecordNotice = (row: LocalRecord, preview = false): string =>
  `${preview ? "the stop removes" : "removed"} the stale ${row.name} record ${row.path}: ${row.state === "reused" ? `pid ${row.pid} was reused by another process` : `its process, pid ${row.pid}, is gone`}`;

/** The warning for a stale record a stop or a start removed, or for a preview, one it would remove. */
export function staleRecordWarning(root: string, row: LocalRecord, preview = false): OutputWarning {
  return { code: "STALE_PROCESS_RECORD", target: { root, path: row.path, pid: row.pid, state: row.state }, message: staleRecordNotice(row, preview) };
}

/** A record under a root that may still front a process: whose descriptor names it, its path
 *  relative to the root, the pid it holds when one parses, and why it counts. */
export interface RecordedProcess { readonly name: string; readonly path: string; readonly pid?: number; readonly note: string }

/** How a refusal lists one record: `<name> at <path> (<note>)`. */
export const recordedProcessLine = (row: RecordedProcess): string => `${row.name} at ${row.path} (${row.note})`;

/** Every local-process record under the root that may still front a process. Each descriptor's
 *  candidates are read for `spaces`, and a `{space}` template's records for any other space are
 *  found by listing what it names under `.cotal`. Nothing is read outside `<root>/.cotal`: a link on
 *  a record's path is listed at the link, unread. A live or unanswered pid, an unattributable,
 *  unreadable or oversized record, one that is not a regular file or changed while it was read, a
 *  record whose space segment decodes to no space and a directory that cannot be listed all count;
 *  only an empty or ESRCH-proven dead record of a known space does not. Each path is read once and
 *  each unread one listed once, where reading stopped, whichever descriptor reached it first. Read
 *  only: nothing is stopped, adopted or removed. */
export function recordedProcessesUnder(root: string, spaces: readonly string[]): RecordedProcess[] {
  const found: RecordedProcess[] = [], attempted = new Set<string>(), reported = new Set<string>();
  const unread = (name: string, at: string, why: string): void => {
    if (reported.has(at)) return;
    reported.add(at);
    found.push({ name, path: relative(root, at), note: why });
  };
  const read = (name: string, path: string, attributed: boolean): void => {
    if (attempted.has(path)) return;
    attempted.add(path);
    const record = readContainedRecord(root, path);
    if (record.state === "absent") return;
    if (record.state === "unread") return unread(name, record.at, record.why);
    const { raw } = record, at = { name, path: relative(root, path) };
    const pid = raw ? parsePid(raw) : undefined;
    if (!attributed) found.push({ ...at, ...(pid === undefined ? {} : { pid }), note: pid === undefined ? "unattributable record name" : `unattributable record name, pid ${pid}` });
    else if (raw && pid === undefined) found.push({ ...at, note: "unattributable record" });
    else if (pid !== undefined && probeLiveness(pid) !== "dead") found.push({ ...at, pid, note: `pid ${pid}` });
  };
  for (const component of localProcessSurface()) {
    for (const space of spaces) for (const path of localProcessPathCandidates(component.pidFile, { root, space })) read(component.name, path, true);
    for (const match of recordedLocalProcessPaths(component.pidFile, root))
      if (match.unread === undefined) read(component.name, match.path, match.space !== undefined);
      else unread(component.name, match.path, match.unread);
  }
  return found;
}

/** No member of this stack ever launched here. Forget clears retired instance IDs but keeps their
 *  stopped states. The store pin from a local launch also survives a refused restart, while adoption
 *  can carry a store pin without a local recovery record. A first start refused before spawning
 *  pins nothing for the next up and a down has nothing to stop. */
export function stackNeverStarted(journal: StackJournal): boolean {
  return !(journal.recovery && journal.broker?.storeIdentity)
    && journal.members.every((row) => row.instanceId === null && row.replacement === undefined && row.state !== "stopped" && row.state !== "already-stopped")
    && STACK_ROLES.every((role) => serviceInstances(journal.space, STACK_DEFINITION[role]).every((row) => row.record.value.state === "failed" && row.record.value.process === undefined));
}

/** An observed process state that counts as stopped for a whole-stack stop. */
export const processGone = (state: string) => state === "gone" || state === "previous-boot" || state === "foreign-pid";

/** What stopping the stack's broker would cut off outside its recorded members refuses before the
 *  first signal: another live or unresolved service instance in the space, a legacy pidfile record
 *  under the root that may front a process, or another registration that names the same broker
 *  address. Bare `down` and `down --preserve-state` both run it; `next` is the command to run once
 *  the named dependants are stopped. The updater can skip address sharing only after it proves
 *  that the broker endpoint has no listener and it will not stop a broker. */
export function stackScopeRefusals(journal: StackJournal, next: string, { brokerStopped = false, presentation = "rich" }: { brokerStopped?: boolean; presentation?: Presentation } = {}): void {
  const memberIds = new Set(journal.members.flatMap((row) => row.instanceId === null ? [] : [row.instanceId]));
  const others = serviceInstances(journal.space).filter((row) => !memberIds.has(row.name) && (!processGone(observeServiceProcess(row.record.value)) || ["starting", "stopping", "unknown"].includes(row.record.value.state)));
  if (others.length) {
    const format = presentation === "rich" ? "" : ` --${presentation}`;
    const stops = others.map((row) => codeSpan(`cotal svc stop ${shellWord(row.record.value.definition)} --instance ${shellWord(row.name)} --space ${shellWord(journal.space)} --yes${format}`));
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "other service instances in this space are live or unresolved and depend on its broker; the broker was not stopped under them", { target: { space: journal.space, dependants: others.map((row) => ({ definition: row.record.value.definition, instanceId: row.name })) }, remedy: `stop each with ${stops.join("; ")}, then run ${next}` });
  }
  // A record whose process is gone, or whose pid now runs another start, fronts nothing.
  const legacy = localRecords(journal.root, journal.space).filter((row) => row.state === "live");
  if (legacy.length) {
    const lines = legacy.map(localRecordLine), checks = legacy.map((row) => row.pid === undefined ? row.path : `pid ${row.pid} at ${row.path}`);
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `legacy pidfile-owned processes under this root may depend on the broker (${lines.join("; ")}); they were neither adopted nor stopped`, { target: { root: journal.root, processes: lines }, remedy: `check ${checks.join(", ")}; stop each process where it was started, or remove a record whose process is gone, then run ${next}` });
  }
  if (brokerStopped) return;
  const sharing = loadMeshes().filter((mesh) => mesh.space !== journal.space && mesh.server === journal.server);
  // The stop is refused because this listener answers for more than one registration, so the
  // operator needs the command that takes the other registration off this address. Each other space
  // is named with its own `space show` to read it first and `space forget --plain` to take it off
  // the address once its own stack is stopped; forget refuses while that space runs, and the stop
  // to run again once the address is this stack's alone. The forget is never automatic: an active
  // shared space is not safe to stop.
  if (sharing.length) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "another registration names this stack's exact broker address; a shared broker is not stopped in this cut", { target: { server: journal.server, spaces: sharing.map((mesh) => mesh.space) }, remedy: [
    ...sharing.map(({ space }) => {
      const name = shellWord(space);
      const show = space.startsWith("-") ? `cotal space show -- ${name}` : `cotal space show ${name}`;
      const forget = space.startsWith("-") ? `cotal space forget --plain -- ${name}` : `cotal space forget ${name} --plain`;
      return `read ${JSON.stringify(space)} with ${codeSpan(show)}, stop it in its own folder, then take it off this address with ${codeSpan(forget)}`;
    }),
    `then run ${next}`,
  ].join("; ") });
}
