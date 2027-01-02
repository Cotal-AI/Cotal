/** Controller-owned whole-stack shutdown over the exact members the stack journal records. The
 *  complete set, the manager's native agent impact and the broker binding are shown before any
 *  confirmation. Stops run manager, then delivery, then a user stack's auth service, then the
 *  broker, whose kernel-exit scope is
 *  recomputed only after every earlier member is confirmed gone. A member that is already gone is
 *  recorded as such under its definition's lock and is not stopped again, so a repeated stop is a
 *  no-op. Shared registry and credential cleanup follow only a complete confirmed stop. Nothing
 *  outside the recorded members is touched. The whole apply holds the root's maintenance lock. */
import { displayCmd } from "../lib/self-exec.js";
import { reportKeptStopSeatRecords } from "../lib/held-seat-records.js";
import { accessSync, constants, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as prompts from "../lib/prompts.js";
import { CotalEndpoint, DEFAULT_SPACE, deliveryLeaseHolderFor, MANAGER_START_PAYLOAD_FLOOR, mintCreds, newIdentity, type ParsedArgs } from "@cotal-ai/core";
import {
  CommandFailure, ConfirmationRequired, assertRecordIdentity, canonicalRoot, codeSpan, commandFailureReport, commandIsCotalSupervisor, deliveryCredsKey, findMesh, getSpaceAuth, isCommandFailure, isConnectRefusal, oneLine, presentationOf, processStopped, readBrokerPolicy, readNatsInfoGreeting, readProcessCommand, recordMesh, recordOperationSpace, recordPreparedSpace, releaseMaintenanceLock, removeMesh, removeMeshesByRoot, renderReport, resolveMeshTarget, windowsShellWord, workspaceSecretStore, writeResult,
  type MaintenanceLock, type MeshEntry, type OutputWarning, type Presentation, type Report, type ServiceAdapterKernelStopPlan, type ServiceAdapterStopPlan,
  hasUserAuthState, loadManagerInstanceIdentity, localProcessPathCandidates, MANAGER_DELIVERY_AWARE_MARKER, MANAGER_LOGFILE, MANAGER_PIDFILE, MANAGER_SHUTDOWN_INTENT, MANAGER_SPARE_CAPABILITY, retainedLegacyBroker, stopReservationPath,
} from "@cotal-ai/workspace";
import { brokerLaunchAt } from "../lib/broker-service.js";
import { brokerStoreWrite, fullStoreStopRefusal, jetStreamDisabled, jetStreamDisabledRefusal, preparationTimeout, readStoredBytes, recordedStore, storeFull, storeRefusedWrite, storeWriteError, storeWriteFailedRefusal } from "../lib/broker-store-health.js";
import { targetWords, yesRequired } from "../lib/confirmation-required.js";
import { noticeOnInterrupt } from "../lib/interrupt-notice.js";
import { cotalRoot } from "../lib/paths.js";
import { releaseDeadForegroundHold } from "../lib/foreground-hold.js";
import { removeAuthRelaunchRecord } from "../lib/auth-relaunch-record.js";
import { shellWord } from "../lib/endpoint-errors.js";
import { localDiagnostic, recordTelemetryFailure } from "../telemetry.js";
import { stackStoreWarnings } from "../lib/store-identity.js";
import { canPrompt } from "./meshes-wizard.js";
import { nativeImpactView } from "./service-actions.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../lib/service-definitions.js";
import { instanceProjection, observeServiceProcess, serviceInstances, serviceInstanceStore, serviceRecordsWriteProblem, type ServiceInstanceSnapshot } from "../lib/service-instances.js";
import { abandonableSignalStop, assertNoServiceUnitAttempts, prepareKernelServiceStop, prepareNativeServiceStop, readinessAddressSurvivors, resumableSignalStop, retainedStopRequest, settleExitedInstance, PROCESS_STOP_GRACE_MS, stopProcessService } from "../lib/service-process.js";
import { abandonLaunchRemedy, abandonNotice, abandonRemedy, abandonRetainedStackStop, abandonUnresolvedStackLaunch, acquireStackOperationLock, interruptedUpLeftManagerOut, newStackOperation, localRecords, previewStackSettlement, processGone, readStackJournal, recordedProcessesUnder, recordedProcessLine, refuseControllerCut, refuseUnretainedStackStop, removeStaleLocalRecords, RESUME_REMEDY, runningStackRoles, settleRetainedStackStops, STACK_ADAPTER, STACK_DEFINITION, STACK_ROLES, settleStackOperation, stackJournalPath, stackMaintenanceFence, stackNeverStarted, stackOperationUnsettled, stackRootGone, stackScopeRefusals, stackSettlementNotice, stackStartedWithoutManager, staleRecordWarning, withSettledMembers, writeStackJournal, type LocalRecord, type StackJournal, type StackJournalSnapshot, type StackMember, type StackRole, type StackSettlement } from "../lib/stack-journal.js";
import { readStackRuns } from "../lib/stack-runs.js";
import { recordFreshTeamStop } from "../lib/team-fresh.js";
import { refuseLiveUnrecordedDaemons } from "./down-live-lease.js";
import { localProcessSurface } from "../ext-loader.js";
import { lostRecordsStackDown, stackRecordsLost } from "./stack-lost-records.js";
import { blockedDownRootRemedy, goneRootStackDown, refuseInaccessibleDownRoot } from "./stack-gone.js";

const STOP_ORDER: readonly StackRole[] = ["manager", "delivery", "auth", "broker"];

interface Member { role: StackRole; definition: ServiceDefinitionSnapshot; instance: ServiceInstanceSnapshot; live: boolean; native?: ServiceAdapterStopPlan }

/** The controller route applies whenever the root has a stack journal. */
export function controllerStackRecorded(root: string): boolean {
  return readStackJournal(root, true) !== undefined;
}

/** The root of the stack this machine started for `space` in a folder other than `root`, or
 *  undefined. `cotal down` stops only the stack of the folder it runs in, so a refusal names it.
 *  Every stack `cotal up` registered answers here, not only a controller one: a legacy stack is
 *  stopped by the same `cotal down` in its own root, so naming that root is the step either way. */
export function stackRootElsewhere(space: string, root: string): string | undefined {
  try {
    const mesh = findMesh(space);
    return mesh && mesh.origin === "up" && canonicalRoot(mesh.root) !== canonicalRoot(root) ? mesh.root : undefined;
  } catch {
    return undefined;
  }
}

/** The same `down`, without `--space`, for a refusal that names the folder to run it from. */
export const sameDown = (values: ParsedArgs["values"], fromAnyFolder = false): string =>
  [`${displayCmd({ fromAnyFolder })} down`, ...["dry-run", "with-agents", "keep-agents", "preserve-state", "yes"].filter((flag) => values[flag] === true).map((flag) => `--${flag}`)].join(" ");

/** A preview can keep its output format at either a legacy or controller stack's root. */
export function downInOwningRoot(root: string | undefined, values: ParsedArgs["values"]): string {
  const mode = values["dry-run"] === true ? presentationOf(values) : "rich";
  const { "store-dir": store, "session-store": sessions } = values as { "store-dir"?: string; "session-store"?: string[] };
  const words = [sameDown(values, store !== undefined || Boolean(sessions?.length))];
  for (const [flag, paths] of [["store-dir", store === undefined ? [] : [store]], ["session-store", sessions ?? []]] as const) {
    for (const path of paths) {
      const absolute = path && resolve(path);
      const word = oneLine(absolute) !== absolute ? undefined : process.platform === "win32" ? windowsShellWord(absolute) : shellWord(absolute);
      if (word === undefined) return "verify the original project folder and repeat the request there with the same store selections as absolute paths; this path cannot be shown in a copyable command";
      words.push(`--${flag}=${word}`);
    }
  }
  if (mode !== "rich") words.push(`--${mode}`);
  const retry = words.join(" ");
  if (root === undefined) return `run ${codeSpan(retry)} in the project that started the stack`;
  return blockedDownRootRemedy(root, retry) ?? `run ${codeSpan(retry)} from ${root}`;
}

/** A stop records each member's stop under the space's service instance records, so a folder there this
 *  account cannot write refuses before the plan, naming it, rather than leaving every member running
 *  after an unknown first stop. */
function assertServiceRecordsWritable(root: string, space: string, values: ParsedArgs["values"]): void {
  const dir = serviceRecordsWriteProblem(space, ["instances"]);
  if (dir) throw new CommandFailure("refused", "PERMISSION_DENIED", `this account cannot write ${dir}, where down records each member's stop; no member was stopped`, {
    target: { root, space, path: dir },
    remedy: `make it writable with chmod u+w ${shellWord(dir)}, then run \`${sameDown({ ...values, "dry-run": undefined, yes: true })}\``,
  });
}

/** A stop records each step in the stack journal in the root's `.cotal`, so a folder this account
 *  cannot write refuses before the plan, naming it, rather than after the plan at the first write. */
function assertJournalWritable(root: string, values: ParsedArgs["values"]): void {
  const dir = dirname(stackJournalPath(root));
  try { accessSync(dir, constants.W_OK | constants.X_OK); }
  catch {
    throw new CommandFailure("refused", "PERMISSION_DENIED", `this account cannot write ${dir}, where down records each step of the stop in the stack journal; no member was stopped`, {
      target: { root, path: dir },
      remedy: `make it writable with chmod u+w ${shellWord(dir)}, then run \`${sameDown({ ...values, "dry-run": undefined, yes: true })}\``,
    });
  }
}

export function validateStackDownArguments(root: string, values: ParsedArgs["values"]): void {
  const preserve = values["preserve-state"] === true;
  const allowed = new Set(preserve ? ["space", "yes", "json", "plain", "preserve-state", "store-dir", "session-store"] : ["space", "yes", "dry-run", "json", "plain", "with-agents", "keep-agents", "abandon-stop", "abandon-launch"]);
  const unsupported = Object.keys(values).filter((name) => !allowed.has(name) && values[name] !== undefined && !(Array.isArray(values[name]) && (values[name] as unknown[]).length === 0));
  if (unsupported.length) throw new CommandFailure("refused", "USAGE_INVALID", preserve ? "a controller stack's preserve accepts only --space, --store-dir, --session-store, --yes and presentation flags; it is exclusive with --with-agents and --dry-run" : "a controller stack's bare down accepts only --space, --with-agents, --keep-agents, --abandon-stop, --abandon-launch, --yes, --dry-run and presentation flags; no other option was ignored", { target: { options: unsupported } });
  if (values["dry-run"] === true && values.yes === true) throw new CommandFailure("refused", "USAGE_INVALID", "--yes acknowledges a guarded apply, not a read-only stack preview");
  if (values["abandon-stop"] !== undefined) {
    if (values["dry-run"] === true) throw new CommandFailure("refused", "USAGE_INVALID", "--abandon-stop removes a retained stop request, so a read-only preview cannot take it");
    if (values["with-agents"] === true) throw new CommandFailure("refused", "USAGE_INVALID", "--abandon-stop cannot be combined with --with-agents: the abandoned stop's manager has exited, so no manager can stop the agents");
    if (values.yes !== true) {
      // The ID is looked up first, with nothing written, so one no member retains is refused, naming
      // the stop request to abandon, before --yes is asked for.
      const journal = readStackJournal(root, true)?.journal;
      if (journal && typeof values["abandon-stop"] === "string" && (values.space === undefined || values.space === journal.space)) refuseUnretainedStackStop(journal, values["abandon-stop"]);
      throw new ConfirmationRequired("--abandon-stop needs --yes, because it gives up the only record of what that stop did", { remedy: `run \`cotal down --abandon-stop ${values["abandon-stop"]} --yes\` to give it up` });
    }
  }
  if (values["abandon-launch"] !== undefined) {
    if (values["dry-run"] === true) throw new CommandFailure("refused", "USAGE_INVALID", "--abandon-launch records a member launch failed, so a read-only preview cannot take it");
    if (values.yes !== true) throw new CommandFailure("refused", "USAGE_INVALID", "--abandon-launch needs --yes, because a process that launch started without recording it is not excluded");
  }
  if (preserve) refuseControllerCut(root, "down --preserve-state", true);
}

/** Each recorded member, read without writing. A live process is stopped by its own policy, whatever
 *  its readiness record says. A gone one, settled or crashed, is recorded and not stopped again. A
 *  retained stop request, or a process that is neither live nor proven gone, refuses. */
function readMembers(journal: StackJournal): Member[] {
  const members: Member[] = [];
  for (const row of journal.members) {
    if (row.instanceId === null) continue;
    const definition = serviceDefinitionStore(journal.space).read(row.definition);
    if (!definition) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "a recorded stack member's definition is missing; no member was stopped and no absence was inferred", { target: { space: journal.space, definition: row.definition, instanceId: row.instanceId } });
    const instance = serviceInstanceStore(journal.space).read(row.instanceId);
    if (!instance || instance.record.value.definition !== row.definition) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "a recorded stack member's exact instance record is missing or belongs to another definition; no member was stopped", { target: { space: journal.space, definition: row.definition, instanceId: row.instanceId } });
    const state = observeServiceProcess(instance.record.value);
    const inspect = `inspect it with \`cotal service status ${row.definition} --instance ${row.instanceId} --space ${journal.space}\``;
    // Windows: the member's program exited on its own while its job still holds processes. Its own
    // stop ends that job; a whole-stack down does not treat it as running or as gone.
    if (state === "members-running") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a recorded stack member's program exited while its job still runs other processes; no member was stopped", { target: instanceProjection(instance), remedy: `end that job with \`cotal service stop ${row.definition} --instance ${row.instanceId} --space ${journal.space}${row.role === "manager" ? " --with-agents" : ""} --yes\`, then run \`cotal down\` again` });
    if (!processGone(state) && state !== "running") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "a recorded stack member is foreign, unreadable or has an unresolved launch; no member was stopped", { target: instanceProjection(instance), remedy: state === "unresolved-launch" ? `${inspect}; ${abandonLaunchRemedy(row.instanceId)}` : inspect });
    const retained = retainedStopRequest(instance.record.value);
    if (instance.record.value.state === "stopping" || retained) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", retained?.publication === "unknown"
      ? "a recorded stack member's stop request file does not read as its own, so whether a stop was published is unknown; nothing was resubmitted and no member was stopped"
      : `a recorded stack member retains unconfirmed stop request ${retained?.requestId ?? instance.record.value.requestId}; it was not resubmitted and no member was stopped`, { target: { ...instanceProjection(instance), ...(retained ? { requestId: retained.requestId, stopPublication: retained.publication } : {}) }, remedy: retained?.publication === "published" ? `${inspect}; ${abandonRemedy(retained.requestId)}` : abandonableSignalStop(instance.record.value) ? `${inspect}; ${abandonRemedy(instance.record.value.requestId)}` : resumableSignalStop(instance.record.value) ? `${inspect}; ${RESUME_REMEDY}` : inspect });
    assertNoServiceUnitAttempts(journal.space, row.definition);
    members.push({ role: row.role, definition, instance, live: state === "running" });
  }
  return members.sort((a, b) => STOP_ORDER.indexOf(a.role) - STOP_ORDER.indexOf(b.role));
}

/** A live manager's agent impact is read through the broker on an authenticated stack. When the
 *  stack's broker is gone that read cannot succeed, so the refusal names the command that brings
 *  the broker back while keeping the live manager. A broker whose process runs but sends no
 *  greeting is named with its pid; the broker stops last, so no stop signal is sent here. */
async function managerImpact(journal: StackJournal, members: readonly Member[], manager: Member, values: ParsedArgs["values"]): Promise<ServiceAdapterStopPlan | undefined> {
  try { return await prepareNativeServiceStop(manager.definition, manager.instance, values["with-agents"] === true); }
  catch (caught) {
    if (storeRefusedWrite(caught)) {
      let store: { path: string; cap?: number } | undefined;
      try { store = recordedStore(journal.root, journal.space); } catch { store = undefined; }
      throw fullStoreStop(journal, manager, store);
    }
    // A credential that timed out before any request was sent is read as the broker's own timeout.
    const issuance = preparationTimeout(caught) ?? caught;
    // Nothing was submitted: the stop's credential could not be recorded on a broker without JetStream.
    const disabled = jetStreamDisabled(journal.root, journal.space);
    if (disabled && !(isCommandFailure(issuance) && issuance.outcome !== "unknown")) throw disabledJetStreamStop(journal, manager, disabled);
    // A failed issuance may time out or return the broker's native store error. An explicit error
    // must match the current broker log before it gains that log's recovery guidance.
    if ((issuance as { name?: unknown } | undefined)?.name === "TimeoutError" || (isCommandFailure(issuance) && issuance.outcome === "unknown") || storeWriteError(issuance)) {
      const write = brokerStoreWrite(journal.root, journal.space);
      if (write.state === "write-failed" && (!storeWriteError(issuance) || write.cause === issuance.message))
        throw storeWriteFailedRefusal(write, journal.root, journal.space, "the manager's stop", issuance, "no member was stopped", { root: journal.root, space: journal.space, manager: manager.instance.name }, manager.instance.record.value.process?.pid);
    }
    // The read connects through the broker, so a gone broker surfaces as the connect refusal.
    const error = isConnectRefusal(caught) ? caught.failure() : caught;
    const broker = members.find((member) => member.role === "broker" && member.live);
    const pid = broker?.instance.record.value.process?.pid;
    if (pid !== undefined && isCommandFailure(error) && !await readNatsInfoGreeting(journal.server, 2000)) {
      throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `the stack's broker runs as pid ${pid} but does not answer at ${journal.server}, so the live manager's agent impact cannot be read; no member was stopped`, { target: { root: journal.root, space: journal.space, broker: broker!.instance.name, pid, manager: manager.instance.name }, native: { code: error.code, outcome: error.outcome, detail: error.message }, remedy: `if pid ${pid} is suspended, resume it with kill -CONT ${pid} and run \`cotal down\` again; if it stays unresponsive, end it with kill -KILL ${pid}, then run \`cotal up --space ${journal.space}\` to restart the broker while the manager keeps running, then run \`cotal down\`` });
    }
    if (broker || !isCommandFailure(error)) throw caught;
    throw new CommandFailure("refused", error.code, "the stack's broker is not running, so the live manager's agent impact cannot be read; no member was stopped", { target: { root: journal.root, space: journal.space, manager: manager.instance.name }, native: { code: error.code, outcome: error.outcome, detail: error.message }, remedy: `from this stack's project folder, run ${scopedStackCommand(`${displayCmd()} up`, journal.space, values)} to restart the broker from its recorded inputs while the manager keeps running, then run ${scopedStackCommand(sameDown(values), journal.space, values)}` });
  }
}

/** Record for the next boot of a booted team that this stop left none of its agents. A manager that released an agent,
 *  was killed or was already gone may have left one. */
function recordEndedAgents(journal: StackJournal, plan: ServiceAdapterStopPlan | undefined, killed: boolean): void {
  if (killed || !plan?.subjects.every((row) => row.action === "stop") || journal.members.find((row) => row.role === "manager")?.state !== "stopped") return;
  try { recordFreshTeamStop(journal.root, journal.space, journal.operation.id); } catch { /* The next team boot then asks for a stop that ends the agents. */ }
}

/** A stop queued during startup waits for native launch work and cleanup, not other stop blockers. */
async function waitForLaunchImpact(journal: StackJournal, members: readonly Member[], manager: Member, values: ParsedArgs["values"]): Promise<ServiceAdapterStopPlan | undefined> {
  const deadline = performance.now() + 40_000;
  let waiting = false;
  for (;;) {
    try { return await managerImpact(journal, members, manager, values); }
    catch (error) {
      if (!isCommandFailure(error) || error.outcome !== "refused" || error.code !== "LIFECYCLE_BLOCKED") throw error;
      const detail = error.native?.detail as { phase?: string; blockers?: unknown } | undefined;
      const blockers = detail?.blockers;
      if (detail?.phase !== "manager-stop-preflight" || !Array.isArray(blockers) || !blockers.length ||
        !blockers.every((name) => name === "lifecycleInFlight" || name === "reservedLaunches" || name === "retirementsPending" || name === "deprovisioningInFlight")) throw error;
      if (!waiting) process.stderr.write("Waiting for pending agent launches before stopping the stack\n");
      waiting = true;
      if (performance.now() + 1_000 >= deadline) {
        throw new CommandFailure("refused", error.code, `${error.message}. The stack is still running`, {
          target: { root: journal.root, space: journal.space }, native: error.native,
          remedy: `run ${codeSpan(`${displayCmd()} down --yes`)} in ${journal.root} once the pending launches settle`,
        });
      }
      await delay(1_000);
    }
  }
}

/** The full-store refusal of a stack's manager stop, before any member is stopped. Making room
 *  purges the space's channel history; a plain SIGTERM to the manager's own process needs no
 *  credential, so it stops the stack without that loss. */
function fullStoreStop(journal: StackJournal, manager: Member, store: { path: string; cap?: number } | undefined): CommandFailure {
  const pid = manager.instance.record.value.process?.pid;
  return fullStoreStopRefusal("the manager", store, "no member was stopped", { root: journal.root, space: journal.space, manager: manager.instance.name },
    `make room with \`cotal history clear --yes\`, which purges all of this space's channel history, then run \`cotal down\`${pid !== undefined ? `; to keep that history, end the manager on this host with kill -TERM ${pid}, which stops its agents by its default policy, then run \`cotal down\`, and \`cotal up --max-file-store <bytes>\` with a larger cap` : ""}`);
}

/** The refusal of a stack's manager stop while its broker has JetStream disabled, before any member
 *  is stopped. */
function disabledJetStreamStop(journal: StackJournal, manager: Member, write: NonNullable<ReturnType<typeof jetStreamDisabled>>): CommandFailure {
  return jetStreamDisabledRefusal(write, journal.root, journal.space, "stopping the manager needs a credential whose issuance record the broker cannot store", "no member was stopped",
    { root: journal.root, space: journal.space, manager: manager.instance.name }, manager.instance.record.value.process?.pid);
}

function scopedStackCommand(command: string, space: string, values: ParsedArgs["values"]): string {
  const mode = presentationOf(values);
  return codeSpan(command + targetWords({ space }) + (mode === "rich" ? "" : ` --${mode}`));
}

/** Everything outside the recorded members that would be cut off refuses before the first signal.
 *  Returns a settled active restore of this stack that was admitted, for the result to name. */
function scopeRefusals(journal: StackJournal, values: ParsedArgs["values"]): string | undefined {
  const maintenance = stackMaintenanceFence(journal.root, journal);
  if (maintenance.fenced) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "this root retains a maintenance attempt; the controller stack was not stopped under it", { target: { root: journal.root } });
  stackScopeRefusals(journal, `${scopedStackCommand(sameDown(values), journal.space, values)} from this stack's project folder`, { presentation: presentationOf(values) });
  return maintenance.admittedRestore;
}

/** A stack its own down stopped completely, with no recorded member and no other service instance of
 *  its space running since. Stopping it again would stop nothing. A stack that stopped any other way
 *  still takes the full stop, which also finishes its registration and credential cleanup. It reads
 *  service records under the Cotal home and no process record under the root: {@link nothingRunning}
 *  reads those, following no link, before it calls the stack stopped. */
function alreadyStopped(journal: StackJournal, members: readonly Member[]): boolean {
  if (journal.operation.kind !== "down" || journal.operation.phase !== "completed" || members.some((member) => member.live)) return false;
  const running = serviceInstances(journal.space).some((row) => !processGone(observeServiceProcess(row.record.value)) || ["starting", "stopping", "unknown"].includes(row.record.value.state));
  return !running;
}

/** A manager omitted by the last `up` may still have run earlier, either as a stack member or
 *  outside the stack. A retained record is enough to keep the retirement guard. */
function stoppedStackNeedsManager(journal: StackJournal): boolean {
  if (journal.operation.withAgents) return false;
  const manager = journal.members.find((row) => row.role === "manager")!;
  const paths = (template: string) => localProcessPathCandidates(template, journal);
  const retained = (path: string) => {
    try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; }
    catch { return true; } // An unreadable path does not prove the record absent.
  };
  return manager.state !== "not-attempted" || manager.instanceId !== null || manager.replacement !== undefined
    || serviceDefinitionStore(journal.space).read(STACK_DEFINITION.manager) !== undefined
    || serviceInstances(journal.space).some(({ record: { value } }) => value.definition === STACK_DEFINITION.manager || value.adapter?.name === STACK_ADAPTER.manager)
    || Boolean(stackMaintenanceFence(journal.root, journal).admittedRestore)
    || retained(join(journal.root, ".cotal", "seat-records"))
    || [MANAGER_PIDFILE, MANAGER_LOGFILE, MANAGER_DELIVERY_AWARE_MARKER, MANAGER_SHUTDOWN_INTENT, MANAGER_SPARE_CAPABILITY].flatMap(paths)
      .concat(paths(MANAGER_PIDFILE).map(stopReservationPath)).some(retained);
}

/** The same local manager requirement applies before a stop and in its read-only preview. */
function missingStopManager(journal: StackJournal, target: { root: string; space: string; server: string }): CommandFailure {
  if (stackStartedWithoutManager(journal)) return new CommandFailure("refused", "LIFECYCLE_BLOCKED", "this stack was started without a manager, so --with-agents cannot stop it. No member was stopped", { target, remedy: "run `cotal down --yes` to stop the stack without requesting agent retirement" });
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED", "--with-agents needs the stack's live manager and its native impact; no member was stopped", { target });
}

/** A bare down of a stack that is not running stops nothing. It answers with a no-op and writes
 *  nothing, so it needs no --yes, and its preview shows the same. Before it says so it reads the
 *  root's process records: every descriptor's for this stack's space, and a `{space}` descriptor's
 *  for any space its records name. One that may still front a process refuses instead, naming each
 *  record and its pid in the message and the remedy, because no command shows another space's
 *  records; nothing is stopped, adopted or removed. A real --with-agents refuses too, because no
 *  running manager can stop the agents, unless the caller knows none can remain: the last down took
 *  --with-agents, or the recorded stack never ran a manager. Its `preview` shows the no-op and warns with that
 *  refusal. The legacy route answers the same way. `warnings` report what this command changed before
 *  it found nothing running. */
export function nothingRunning(presentation: Presentation, target: { root: string; space?: string; server?: string }, withAgents: boolean, warnings: readonly OutputWarning[] = [], preview = false, journal?: StackJournal): void {
  // A root that names no space resolves to the default one, as `resolveSpace` answers.
  const remaining = recordedProcessesUnder(target.root, [target.space ?? DEFAULT_SPACE]);
  if (remaining.length) {
    const lines = remaining.map(recordedProcessLine);
    const checks = remaining.map((row) => row.pid === undefined ? row.path : `pid ${row.pid} at ${row.path}`);
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `recorded processes under this root may still run (${lines.join("; ")}), so bare down did not report the stack stopped; nothing was stopped, adopted or removed`, {
      target: { ...target, processes: lines },
      remedy: `check ${checks.join(", ")}; stop each process where it was started, or remove a record whose process is gone, then run \`cotal down\` again`,
    });
  }
  const needsManager = withAgents && (!journal || stoppedStackNeedsManager(journal));
  let payload: number | undefined;
  let restart = true;
  // Broker policy is not needed to confirm the stop. If it cannot be read, don't suggest a restart.
  if (journal) {
    try { payload = readBrokerPolicy(journal.root)?.maxPayload; }
    catch { restart = false; }
  }
  const brokerOnly = payload !== undefined && payload < MANAGER_START_PAYLOAD_FLOOR;
  const restartWithoutManager = brokerOnly || (journal?.operation.kind === "down" && journal.operation.phase === "completed" && journal.members.some((row) => row.role === "manager" && row.state === "not-attempted"));
  const agents = needsManager ? new CommandFailure("refused", "LIFECYCLE_BLOCKED", "--with-agents needs the stack's running manager, and this folder's stack is not running; agents from an earlier manager may still be running. Nothing was stopped", { target, remedy: journal
    ? `check for agents left by the earlier manager before restarting the stack${brokerOnly ? `. The recorded broker payload limit is ${payload} bytes. Starting the manager needs at least ${MANAGER_START_PAYLOAD_FLOOR} bytes` : ""}`
    : "start it with `cotal up`, then run `cotal down --with-agents`" }) : undefined;
  if (agents && !preview) throw agents;
  // A killed foreground holder leaves its record. A refusal or preview removes nothing.
  if (!preview) releaseDeadForegroundHold(target.root);
  const shown = agents ? [...warnings, { code: agents.code, target, message: `the real stop would refuse: ${agents.message}; ${agents.remedy}` }] : warnings;
  writeResult(presentation, { command: "down", target, result: { kind: "stack-not-running", ...target }, noOp: true, ...(shown.length ? { warnings: shown } : {}) }, () => ({ sections: [
    { title: `The stack in ${target.root} is not running`, blocks: [{ kind: "lines", lines: ["Nothing was stopped."] }] },
    ...(restart && !agents ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [stoppedRestart(target, restartWithoutManager, journal)] }] }] : []),
  ] }));
}

function managerRanHere(root: string, space: string): boolean {
  try { return loadManagerInstanceIdentity(root, space) !== undefined; }
  catch { return true; } // A damaged identity still says that one ran.
}

function stoppedRestart(target: { root: string; space?: string }, noManager: boolean, journal?: StackJournal, description = noManager ? "Start the stack without a manager" : "Start it") {
  const { root, space } = target, up = `${displayCmd()} up`;
  // A plain `up` brings such a stack back with user auth and a manager, so only one that never ran a manager names both.
  const retained = !journal && space && hasUserAuthState(root, space, { readOnly: true }) && !managerRanHere(root, space) ? retainedLegacyBroker(root) : undefined;
  if (retained && !retained.open && space)
    return { command: `${up} --foreground --no-manager --user-auth --space ${shellWord(space)} --server ${shellWord(retained.server)}`, description: "Start it with user auth" };
  const command = `${up}${noManager ? " --no-manager" : ""}`;
  if (journal && process.platform === "win32" && canonicalRoot(cotalRoot()) !== root) {
    // A dollar sign before a path separator is literal in both Windows shells.
    if (windowsShellWord(root.replace(/\$(?=\\)/g, "")) !== undefined)
      return { command: `${command} --root "${root}"`, description };
    return { command, description: `Run from the recorded project path: ${root}` };
  }
  return { command, description };
}

/** The registration `cotal up` wrote for this stack is how its members' stops reach it. An older
 *  `meshes rm --force` dropped it, and an older `meshes add --force` replaced it with one added by
 *  hand. When it is missing, or a hand-added one names this same root and broker, the stop rebuilds
 *  it from the journal, but only while the stack's broker is the exact launch the journal records
 *  there. A hand-added registration of another address or folder is not replaced: removing it takes
 *  an act that names it. One another stack started, or a catalog lists, resolves as before. */
function strandedRegistration(journal: StackJournal, members: readonly Member[]): { entry: MeshEntry; previous: MeshEntry | undefined } | undefined {
  const registered = findMesh(journal.space);
  if (registered && registered.origin !== "manual" || !members.some((member) => member.live)) return undefined;
  const target = { root: journal.root, space: journal.space, server: journal.server };
  if (registered && (registered.server !== journal.server || canonicalRoot(registered.root) !== journal.root))
    throw new CommandFailure("refused", "CONFLICT", `"${journal.space}" is registered by hand at ${registered.server} for ${registered.root}, and this stack's broker is ${journal.server} in ${journal.root}; a registration added by hand is not replaced, so nothing was stopped`, { target, remedy: `if that registration names no other mesh you use, forget it with \`cotal space forget ${journal.space}\`, then run \`cotal down --yes\` here` });
  const what = registered ? "is registered by hand" : "has no registration";
  if (journal.mode === "user") throw new CommandFailure("refused", "UNSUPPORTED", `"${journal.space}" ${what}, and a user-auth stack's registration holds sign-in settings its journal does not, so it was not rebuilt; nothing was stopped`, { target, remedy: `inspect the recorded members with \`cotal service --space ${journal.space}\`` });
  const broker = members.find((member) => member.role === "broker");
  if (!broker?.live || !brokerLaunchAt(journal.space, broker.instance.name, broker.instance.record.value.launchRequestId, journal.root, journal.server))
    throw new CommandFailure("refused", "CONFLICT", `"${journal.space}" ${what}, and the stack's broker is not the launch its journal records at ${journal.server}, so its registration was not rebuilt; nothing was stopped`, { target, remedy: `read the recorded member roles and instance IDs in ${oneLine(stackJournalPath(journal.root))}; the journal does not establish which broker is running` });
  const tlsRequired = readBrokerPolicy(journal.root)?.transport.kind === "tls-required";
  return { previous: registered, entry: {
    space: journal.space, server: journal.server, root: journal.root, mode: journal.mode, origin: "up", ts: new Date().toISOString(),
    ...(tlsRequired ? { tlsRequired: true } : {}),
    ...(journal.broker ? { storeDir: journal.broker.storeDir, ...(journal.broker.maxFileStore !== undefined ? { maxFileStore: journal.broker.maxFileStore } : {}), ...(journal.broker.host !== undefined ? { attachHost: journal.broker.host } : {}) } : {}),
  } };
}

/** What a stop that rebuilt the registration says it did, or for a preview, what it would do. */
function strandedNotice(journal: StackJournal, previous: MeshEntry | undefined, preview = false): OutputWarning {
  const used = preview ? "the stop would use" : "the stop used";
  return { code: "REGISTRATION_REBUILT", target: { root: journal.root, space: journal.space, server: journal.server }, message: previous
    ? `"${journal.space}" ${preview ? "is" : "was"} registered by hand at this stack's own root and broker; ${used} the registration \`cotal up\` writes for this stack, rebuilt from its journal, in its place`
    : `"${journal.space}" ${preview ? "has" : "had"} no registration; ${used} the one \`cotal up\` writes for this stack, rebuilt from its journal` };
}

/** The retained active restore an admitted stop names. */
function restoreNotice(attemptId: string | undefined): Report["sections"] {
  return attemptId ? [{ title: "Retained restore journal", blocks: [{ kind: "lines", lines: [`Active restore ${attemptId} stays in this root's maintenance journal. It was read and not changed.`] }] }] : [];
}

function planView(journal: StackJournal, members: readonly Member[], withAgents: boolean, settlement?: StackSettlement): Report {
  // The order names only members with a recorded instance; a member never started is not planned.
  const order = STOP_ORDER.filter((role) => members.some((member) => member.role === role));
  return { space: journal.space, sections: [{ title: "Whole-stack stop plan", blocks: [
    { kind: "fields", rows: [["Space", journal.space], ["Root", journal.root], ["Broker", journal.server], ["Agent policy", withAgents ? "stop and deprovision every managed agent" : "manager's native default"], ["Mode", journal.mode === "open" ? "open, no delivery member" : journal.mode === "user" ? "user auth" : "static auth"], ["Order", order.length ? order.map((role) => role === "auth" ? "auth service" : role).join(", ") : "none"]] },
    members.length ? { kind: "table", columns: [{ key: "role", label: "Member" }, { key: "definition", label: "Definition" }, { key: "instance", label: "Full instance" }, { key: "state", label: "Process" }], rows: members.map((member) => ({ role: member.role, definition: member.definition.name, instance: member.instance.name, state: member.live ? "running" : "already gone" })) }
      : { kind: "lines", lines: ["No member has a recorded instance, so there is nothing to stop."] },
    { kind: "lines", lines: [
      ...(settlement ? [`The earlier ${settlement.operation.kind} ${settlement.operation.id} has no recorded outcome. The stop first records it as failed from these members' processes.`] : []),
      "Only these recorded instances are controlled. Services outside the stack and remote managers are not touched. A member already gone is recorded as stopped without a signal. The broker's exact scope is rechecked after the manager and delivery are confirmed stopped; a change there stops the sequence with the broker still running.",
    ] },
  ] }] };
}

/** The retired instance id is gone because a later up replaced it. Missing-record recovery
 *  refuses every journaled replacement, so it must not run when the replacement's own record
 *  matches this operation. The normal stop adopts that record. A record that does not match,
 *  or another missing member, stays on the recovery route. */
function recordedReplacementSupersedesLostRecords(snapshot: StackJournalSnapshot): boolean {
  const pending = snapshot.journal.members.filter((row) => row.replacement !== undefined && row.instanceId !== null);
  if (pending.length === 0) return false;
  let adopted: StackJournal;
  try { adopted = withSettledMembers(snapshot.journal, undefined); }
  catch (error) { if (isCommandFailure(error)) return false; throw error; }
  const store = serviceInstanceStore(snapshot.journal.space);
  for (const row of pending) {
    const next = adopted.members.find((member) => member.role === row.role);
    if (!next || next.instanceId === null || next.instanceId === row.instanceId) return false;
    if (store.read(next.instanceId) === undefined) return false;
  }
  return !stackRecordsLost({ ...snapshot, journal: adopted });
}

export async function stackDown(rootInput: string, values: ParsedArgs["values"], waitForLaunch = false): Promise<void> {
  // It refuses --preserve-state on a controller root, so only a bare stop continues.
  validateStackDownArguments(rootInput, values);
  const presentation = presentationOf(values), interactive = canPrompt() && presentation !== "json";
  const withAgents = values["with-agents"] === true;
  const invoked = canonicalRoot(rootInput);
  const recorded = readStackJournal(invoked, true);
  // Keep the recorded spelling for the lock, registration and member ownership checks.
  const root = recorded?.journal.root ?? invoked;
  if (recorded && stackRecordsLost(recorded) && !recordedReplacementSupersedesLostRecords(recorded)) return lostRecordsStackDown(root, values);
  // The preview reads without the lock and writes nothing. The real stop holds the root's
  // maintenance lock from its first read to its last write, so no other whole-stack operation runs.
  if (values["dry-run"] === true) return await previewStackStop(root, values, presentation, withAgents);
  // A signal ends the stop where it is, and the notice names the members that still run. It is
  // installed before the lock, so no moment of the stop exits without it.
  const release = noticeOnInterrupt(() => stackStopInterruptNotice(root));
  try {
    // A busy root's refusal names the recorded space, as every refusal after the lock does.
    const space = recorded?.journal.space;
    if (space !== undefined) recordOperationSpace(space);
    const lock = acquireStackOperationLock(root);
    try {
      if (root !== invoked && readStackJournal(invoked, true)?.journal.root !== root)
        throw new CommandFailure("refused", "CONFLICT", "the stack journal changed during this operation; nothing was replaced");
      await applyStackStop(root, values, presentation, interactive, withAgents, lock, waitForLaunch);
    } finally { releaseMaintenanceLock(lock); }
  } finally { release(); }
}

/** A foreground signal runs the guarded whole-stack stop and supplies the terminal exit code. */
export async function stopForegroundStack(root: string, signal: "SIGINT" | "SIGTERM", duringStartup = false, space?: string): Promise<void> {
  const gone = space !== undefined && stackRootGone(space, root);
  try {
    if (space !== undefined) refuseInaccessibleDownRoot(root, space);
    if (gone) await goneRootStackDown(space, root, { yes: true });
    else await stackDown(root, { yes: true }, duringStartup);
  } catch (error) {
    const retry = gone ? `run \`cotal down --space ${shellWord(space)} --yes\` from another folder to finish the stop` : undefined;
    const failure = isCommandFailure(error) ? error : new CommandFailure("unknown", "OPERATION_UNKNOWN", "the foreground stack stop did not confirm its outcome", { target: { space, root }, cause: error, remedy: retry });
    // A cleanup refusal during startup must not hide the startup error.
    if (!duringStartup && failure.outcome === "refused")
      recordTelemetryFailure("partial", failure.code, "the guarded foreground stack stop was refused");
    const report = commandFailureReport(failure);
    const sections = retry && !failure.remedy ? [...report.sections, { title: "Next", blocks: [{ kind: "lines" as const, lines: [retry] }] }] : report.sections;
    process.stderr.write(`${renderReport({ ...report, sections }, "rich", process.stderr)}\n`);
  } finally { process.exitCode = signal === "SIGINT" ? 130 : 143; }
}

/** What an interrupted bare down left: the members still running, and the down that finishes it. A
 *  member it left `stopping` under a signal is stopped again by that down while it runs, and once it
 *  has exited only `--abandon-stop` settles it, so the notice names both while it runs. Once it no
 *  longer runs, up and down refuse until then, so the notice names only `--abandon-stop`. */
function stackStopInterruptNotice(root: string): string {
  const space = readStackJournal(root)?.journal.space;
  const running = space === undefined ? [] : runningStackRoles(space);
  const signalled = space === undefined ? undefined : STACK_ROLES.flatMap((role) => serviceInstances(space, STACK_DEFINITION[role])
    .filter(({ record: { value } }) => !value.nativeStopRequired && value.state === "stopping").map(({ record: { value } }) => ({ role, requestId: value.requestId })))[0];
  const left = running.length ? `${running.join(", ")} ${running.length === 1 ? "is" : "are"} still running` : "no member is running";
  if (signalled) {
    const abandon = `\`cotal down --abandon-stop ${signalled.requestId} --yes\` finishes the stop`;
    return running.includes(signalled.role)
      ? `Interrupted while stopping the stack in ${root}; ${left}. The stop of ${signalled.role} is not confirmed: while it runs, \`cotal down --yes\` stops it again, and once it has exited, ${abandon}.`
      : `Interrupted while stopping the stack in ${root}; ${left}. The stop of ${signalled.role} is not confirmed, so up and down refuse until ${abandon}.`;
  }
  return running.length
    ? `Interrupted while stopping the stack in ${root}; ${left}. Run \`cotal down --yes\` to finish the stop.`
    : `Interrupted while stopping the stack in ${root}; no member is running. Run \`cotal down --yes\` to finish its cleanup.`;
}

/** The recorded stack this stop targets, with every refusal that needs no lock or write. An earlier
 *  preserve or resume with no outcome is decided by its own maintenance attempt; an earlier up or
 *  down with none is classified read-only from its members, and refuses if any is unresolved. */
function stopTarget(root: string, values: ParsedArgs["values"]) {
  const previous = readStackJournal(root);
  if (!previous) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "this root has no controller stack journal", { target: { root } });
  const journal0 = previous.journal;
  if (values.space !== undefined && values.space !== journal0.space) {
    const space = String(values.space), elsewhere = stackRootElsewhere(space, root);
    recordOperationSpace(space);
    if (elsewhere !== undefined) refuseInaccessibleDownRoot(elsewhere, space);
    throw localDiagnostic(new CommandFailure("refused", "CONFLICT", `--space ${space} ${elsewhere ? `names a stack rooted at ${elsewhere}` : "is not this folder's stack"}, and \`cotal down\` stops only the stack of the folder it runs in; this folder's stack is ${journal0.space}, so no member was stopped`, {
      target: { root, space, recordedSpace: journal0.space, ...(elsewhere ? { stackRoot: elsewhere } : {}) },
      remedy: elsewhere ? downInOwningRoot(elsewhere, values)
        : values["dry-run"] === true ? `locate the project folder for space ${JSON.stringify(space)}, then repeat the original preview there with the same options`
        : `run \`${sameDown(values)}\` from the folder whose stack is ${space}, or drop --space to stop ${journal0.space} here`,
    }));
  }
  recordOperationSpace(journal0.space);
  if (stackOperationUnsettled(journal0) && journal0.operation.kind !== "up" && journal0.operation.kind !== "down")
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "an earlier preserve or resume on this root has no settled outcome; it is decided by its own maintenance attempt and no member was stopped", { target: { root, operation: journal0.operation }, remedy: `inspect the root's maintenance attempt and the stack's members with \`cotal service --space ${journal0.space}\`` });
  const settlement = previewStackSettlement(journal0);
  // The members and the scope check include each member the settlement found, so a member whose
  // start was cut off before its instance was recorded is stopped as a member.
  const scoped = withSettledMembers(journal0, settlement);
  const members = readMembers(scoped);
  return { previous, journal0: scoped, settlement, members, target: { root, space: journal0.space, server: journal0.server } };
}

async function previewStackStop(root: string, values: ParsedArgs["values"], presentation: ReturnType<typeof presentationOf>, withAgents: boolean): Promise<void> {
  const { journal0, settlement, members, target } = stopTarget(root, values);
  const stopped = alreadyStopped(journal0, members);
  if (stopped || stackNeverStarted(journal0)) {
    await refuseLiveUnrecordedDaemons(localProcessSurface(), { root, space: journal0.space });
    return nothingRunning(presentation, target, stopped && withAgents, stackStoreWarnings(journal0), true, journal0);
  }
  // A preview reports what would refuse the real stop instead of refusing itself.
  let blocked: CommandFailure | undefined, restore: string | undefined, stranded: ReturnType<typeof strandedRegistration>;
  const manager = members.find((member) => member.role === "manager" && member.live);
  try {
    restore = scopeRefusals(journal0, values);
    assertJournalWritable(root, values);
    assertServiceRecordsWritable(root, journal0.space, values);
    if (withAgents && !manager) throw missingStopManager(journal0, target);
    stranded = strandedRegistration(journal0, members);
  }
  catch (error) { if (!isCommandFailure(error)) throw error; blocked = error; }
  // A live manager's stop needs room in the store, so the preview reads how much the space holds.
  const brokerPid = members.find((member) => member.role === "broker" && member.live)?.instance.record.value.process?.pid;
  if (!blocked && manager && brokerPid !== undefined && !processStopped(brokerPid)) {
    // A broker that disabled JetStream answers no read of the store, so its own log decides first.
    const disabled = jetStreamDisabled(root, journal0.space);
    let used: number | undefined;
    if (!disabled) try { used = await readStoredBytes(resolveMeshTarget(root, { space: journal0.space, readOnly: true }), "down-preview"); } catch { used = undefined; }
    const full = used === undefined ? undefined : storeFull(root, journal0.space, used);
    if (disabled) blocked = disabledJetStreamStop(journal0, manager, disabled);
    else if (full) blocked = fullStoreStop(journal0, manager, full);
  }
  const warnings = [...stackStoreWarnings(journal0), ...(blocked ? [{ code: blocked.code, target: blocked.target, message: `the real stop would refuse: ${blocked.message}${blocked.remedy ? `; ${blocked.remedy}` : ""}` }]
    : [...stranded ? [strandedNotice(journal0, stranded.previous, true)] : [], ...localRecords(root, journal0.space).filter((row) => row.state !== "live").map((row) => staleRecordWarning(root, row, true))])];
  // A preview that changes nothing succeeds. It is partial only in what it read: no provider and
  // no manager impact, which the real stop reads and confirms before any signal.
  writeResult(presentation, { command: "down", target, result: { kind: "controller-stack-stop-preview", ...target, withAgents, members: members.map((member) => ({ role: member.role, definition: member.definition.name, instanceId: member.instance.name, process: member.live ? "running" : "gone" })), settlesOperation: settlement ?? null, blockedBy: blocked?.detail() ?? null, nativeImpactChecked: false, dryRun: true, signalled: false, admittedRestore: restore ?? null }, completeness: "partial", warnings }, () => {
    const view = planView(journal0, members, withAgents, settlement);
    return { ...view, sections: [...view.sections, ...restoreNotice(restore), { title: "Preview", blocks: [{ kind: "lines", lines: ["Nothing was stopped or written. The preview reads recorded members and, with a live manager, how much the space's store holds; it loads no provider and queries no manager impact. The real stop reads and confirms that impact before any signal."] }] }] };
  });
}

/** Whether shard 0 of the delivery lease still names the daemon this root's stored credential gave,
 *  read over an observer credential after the daemon's stop while the broker still runs. A daemon
 *  that was killed, or whose release write the broker refused, as a full store refuses it, leaves its
 *  row until the lease expires. The holder is the one that credential gives, never a name or pid.
 *  "unread" when the row could not be read. */
export async function deliveryLeaseAfterStop(root: string, space: string, server: string): Promise<"held" | "released" | "unread"> {
  const store = workspaceSecretStore(root);
  let ep: CotalEndpoint | undefined;
  try {
    const creds = await store.get(deliveryCredsKey(space, { injected: false, root }));
    if (creds === undefined) return "released";
    const auth = await getSpaceAuth(store, space);
    if (!auth) return "unread";
    const id = newIdentity();
    ep = new CotalEndpoint({ space, servers: server, tls: readBrokerPolicy(root)?.transport.kind === "tls-required", creds: await mintCreds(auth, id, "observer"), channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { id: id.id, name: "down-delivery-lease", kind: "endpoint" } });
    ep.on("error", () => {});
    await ep.start();
    return (await ep.readDeliveryLease(0))?.holder === deliveryLeaseHolderFor(creds) ? "held" : "released";
  } catch {
    return "unread";
  } finally {
    await ep?.stop().catch(() => {});
  }
}

async function applyStackStop(root: string, values: ParsedArgs["values"], presentation: ReturnType<typeof presentationOf>, interactive: boolean, withAgents: boolean, lock: MaintenanceLock, waitForLaunch: boolean): Promise<void> {
  // A member stop an earlier down could not confirm in time is settled from its own receipt first.
  const recorded = readStackJournal(root)?.journal;
  const ours = recorded && (values.space === undefined || values.space === recorded.space) ? recorded : undefined;
  if (ours) await settleRetainedStackStops(ours);
  // A stop no receipt can settle is abandoned only when the operator names its request.
  const abandoned = ours && typeof values["abandon-stop"] === "string" ? await abandonRetainedStackStop(ours, values["abandon-stop"]) : undefined;
  // So is a launch whose record names no process, when the operator names its instance.
  const launch = ours && typeof values["abandon-launch"] === "string" ? abandonUnresolvedStackLaunch(ours, values["abandon-launch"]) : undefined;
  const abandonWarnings: OutputWarning[] = [
    ...(abandoned ? [{ code: "STOP_ABANDONED", target: { ...instanceProjection(abandoned.row), role: abandoned.role, requestId: abandoned.abandonment.requestId, receipts: abandoned.abandonment.receipts }, message: abandonNotice(abandoned.role, abandoned.role === "manager", "down", abandoned.abandonment) }] : []),
    ...(launch ? [{ code: "LAUNCH_ABANDONED", target: { ...instanceProjection(launch.row), role: launch.role }, message: `the ${launch.role} launch ${launch.row.name} was recorded failed: the up that started it exited before it recorded a process. A process that launch started without recording it is not excluded, and this down does not stop it` }] : []),
  ];
  const { previous, journal0, settlement, members, target } = stopTarget(root, values);
  const storeWarnings = stackStoreWarnings(journal0);
  const stopped = alreadyStopped(journal0, members);
  if (stopped || stackNeverStarted(journal0)) {
    // A controller stack with no recorded member can still have a manager or delivery daemon whose
    // pidfile was moved. Its lease is the evidence, read before this stop reports nothing running.
    await refuseLiveUnrecordedDaemons(localProcessSurface(), { root, space: journal0.space });
    return nothingRunning(presentation, target, stopped && withAgents, [...storeWarnings, ...abandonWarnings, ...(stopped ? await readinessAddressSurvivors(journal0.space) : [])], false, journal0);
  }
  const broker = members.find((member) => member.role === "broker" && member.live);
  const brokerPid = broker?.instance.record.value.process?.pid;
  const admittedRestore = scopeRefusals(journal0, values);
  assertJournalWritable(root, values);
  assertServiceRecordsWritable(root, journal0.space, values);
  const manager = members.find((member) => member.role === "manager" && member.live);
  if (withAgents && !manager) throw missingStopManager(journal0, target);
  if (!values.yes && !interactive) {
    const space = typeof values.space === "string" ? ` --space ${shellWord(values.space)}` : "";
    const format = presentation === "rich" ? "" : ` --${presentation}`;
    const command = `${displayCmd()} down${space}${withAgents ? " --with-agents" : ""}${format}`;
    throw new ConfirmationRequired(yesRequired("stopping the whole controller stack", presentation === "json"), { target, remedy: `run ${codeSpan(`${command} --yes`)} to stop it. ${codeSpan(`${command} --dry-run`)} shows what it stops` });
  }
  // A missing or hand-added registration is rebuilt from the journal before anything resolves the
  // members, and put back as it was when the stop ends before any member stops.
  const stranded = strandedRegistration(journal0, members);
  if (stranded) recordMesh(stranded.entry);
  const putBack = () => {
    if (!stranded) return;
    if (stranded.previous) recordMesh(stranded.previous);
    else removeMesh(journal0.space);
  };
  // Complete native impact before confirmation. The broker's own kernel scope cannot be prepared
  // while its dependants run; it is recomputed after they stop and refuses on any change then.
  try {
    // Resume the exact owned broker before reads through it. This is not its stop: manager impact
    // and the broker's final dependant scope still pass their normal guards, and SIGTERM stays last.
    if (broker && brokerPid !== undefined && processStopped(brokerPid)) {
      if (!values.yes) {
        const answer = await prompts.confirm({ message: `Resume ${oneLine(journal0.space)}'s suspended broker, pid ${brokerPid}, to review and stop its controller stack?`, initialValue: false });
        if (prompts.isCancel(answer) || !answer) {
          putBack();
          writeResult(presentation, { command: "down", target, result: { kind: "controller-stack-stop", ...target, cancelled: true, members: journal0.members }, noOp: true, warnings: [{ code: "USER_CANCELLED", target, message: "no member was resumed or stopped" }] }, () => planView(journal0, members, withAgents, settlement));
          return;
        }
      }
      const pin = broker.instance.record.value.process!;
      const role = readProcessCommand(brokerPid);
      if (!brokerLaunchAt(journal0.space, broker.instance.name, broker.instance.record.value.launchRequestId, root, journal0.server) || role.kind !== "command" || commandIsCotalSupervisor(role.command) || assertRecordIdentity(pin).kind !== "match")
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the suspended broker's exact launch, process identity or role could not be re-established; no signal was sent", { target: instanceProjection(broker.instance) });
      try { process.kill(brokerPid, "SIGCONT"); }
      catch { throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the suspended broker could not be resumed; no member was stopped", { target: instanceProjection(broker.instance) }); }
    }
    if (manager) {
      manager.native = await (waitForLaunch ? waitForLaunchImpact : managerImpact)(journal0, members, manager, values);
      if (!manager.native) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "the manager's native agent impact could not be established; no member was stopped", { target: instanceProjection(manager.instance) });
    }
    if (!values.yes) {
      // What the prompt asks to confirm. The receipt names the mesh, so the plan does not.
      if (presentation !== "json") {
        console.log(renderReport({ sections: planView(journal0, members, withAgents, settlement).sections }, presentation, process.stdout));
        if (manager?.native) console.log(renderReport(nativeImpactView(manager.native), presentation, process.stdout));
      }
      const answer = await prompts.confirm({ message: `Stop every displayed member of ${oneLine(journal0.space)}'s controller stack with only the displayed native impact?`, initialValue: false });
      if (prompts.isCancel(answer) || !answer) {
        putBack();
        writeResult(presentation, { command: "down", target, result: { kind: "controller-stack-stop", ...target, cancelled: true, members: journal0.members }, noOp: true, warnings: [{ code: "USER_CANCELLED", target, message: "no member was stopped" }] }, () => planView(journal0, members, withAgents, settlement));
        return;
      }
    }
  } catch (error) {
    putBack();
    throw error;
  }
  // A store reset lists the runs it removes from this record, read while the manager still answers:
  // the broker is the store's only reader and is stopped by then. A failed read never blocks the stop.
  const runs = manager ? await readStackRuns(journal0.space) : { observedAt: new Date().toISOString(), read: false as const, reason: "the stack's manager was not running" };
  // An earlier operation with no outcome is recorded as failed from its members' evidence first.
  const { snapshot: settledSnapshot, settled } = settleStackOperation(lock, previous);
  // A replacement an earlier `up` journaled is resolved from its own record, as the stop planned it.
  let journal: StackJournal = { ...settledSnapshot.journal, operation: { ...newStackOperation("down", withAgents), runs }, members: withSettledMembers(settledSnapshot.journal, undefined).members.map((row) => ({ ...row, state: row.instanceId === null ? "not-attempted" : "planned", code: undefined })), updatedAt: new Date().toISOString() };
  let snapshot: StackJournalSnapshot = writeStackJournal(root, settledSnapshot, journal);
  const mark = (role: StackRole, change: Partial<StackMember>) => {
    journal = { ...journal, members: journal.members.map((row) => row.role === role ? { ...row, ...change } : row), updatedAt: new Date().toISOString() };
    snapshot = writeStackJournal(root, snapshot, journal);
  };
  const settle = (phase: StackJournal["operation"]["phase"]) => {
    journal = { ...journal, operation: { ...journal.operation, phase }, updatedAt: new Date().toISOString() };
    snapshot = writeStackJournal(root, snapshot, journal);
  };
  settle("applying");
  const changed: unknown[] = [];
  // A member that outlived its SIGTERM grace was killed, which its record keeps; the receipt names it.
  const killed: { role: StackRole; instanceId: string; pid: number }[] = [];
  let failure: CommandFailure | undefined;
  let deliveryCredentialKept = false;
  let deliveryLease: Awaited<ReturnType<typeof deliveryLeaseAfterStop>> | undefined;
  for (const member of members) {
    const role = member.role;
    const holds = serviceDefinitionStore(journal.space).pin(member.definition);
    try {
      const current = serviceInstanceStore(journal.space).read(member.instance.name);
      if (!current) throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "a recorded member's instance record disappeared during the stop; no absence was inferred");
      if (!member.live) {
        // Gone when planned: its exit is recorded under this lock. Nothing is signalled, and the
        // adapter and its credential paths are not resolved again, so a repeated stop is a no-op.
        const row = settleExitedInstance(current), value = row.record.value;
        if (!processGone(observeServiceProcess(value)) || !["stopped", "failed"].includes(value.state)) throw new CommandFailure("refused", "CONFLICT", "a member that was gone when the stop was planned changed before its turn; it was not signalled", { target: instanceProjection(row) });
        mark(role, { state: "already-stopped" });
        continue;
      }
      let kernel: ServiceAdapterKernelStopPlan | undefined;
      if (role === "broker") {
        // Recheck the whole scope now that earlier members are confirmed stopped.
        scopeRefusals(journal, values);
        kernel = await prepareKernelServiceStop(member.definition, current);
      }
      const stopped = await stopProcessService(member.definition, current, holds, { plan: role === "manager" ? member.native : undefined, withAgents: role === "manager" && withAgents }, { plan: kernel });
      mark(role, { state: stopped.noOp ? "already-stopped" : "stopped" });
      if (!stopped.noOp) changed.push(instanceProjection(stopped.instance));
      if (role === "manager" && withAgents && !stopped.noOp && "nativeStop" in stopped && stopped.nativeStop?.nativeStop === "returned") reportKeptStopSeatRecords(target, member.native?.subjects ?? []);
      const stop = stopped.instance.record.value.processStop;
      if (!stopped.noOp && stop?.signal === "SIGKILL") killed.push({ role, instanceId: stopped.instance.record.value.instanceId, pid: stop.process.pid });
      if (role === "delivery" && !stopped.noOp) deliveryLease = await deliveryLeaseAfterStop(journal.root, journal.space, journal.server);
    } catch (error) {
      const classified = isCommandFailure(error) ? error : undefined;
      const uncertain = classified === undefined || classified.outcome === "unknown";
      mark(role, { state: uncertain ? "unknown" : classified!.outcome === "refused" ? "refused" : "failed", code: classified?.code ?? "OPERATION_UNKNOWN" });
      for (const later of STOP_ORDER.slice(STOP_ORDER.indexOf(role) + 1)) if (journal.members.find((row) => row.role === later)?.state === "planned") mark(later, { state: "not-attempted" });
      failure = new CommandFailure(uncertain ? "unknown" : changed.length ? "partial" : classified!.outcome, uncertain ? "OPERATION_UNKNOWN" : changed.length ? "OPERATION_PARTIAL" : classified!.code, `the ${role} did not confirm its stop${classified ? ` (${classified.message})` : ""}; later members were not attempted and completed stops were not rolled back`, { target: { ...target, operation: journal.operation.id, members: journal.members }, changed, ...(classified ? { native: { code: classified.code, outcome: classified.outcome, detail: classified.message } } : {}), remedy: classified?.remedy ?? `inspect the recorded members with \`cotal service --space ${journal.space}\` before another action; no failed or unknown stop was retried` });
      break;
    } finally {
      try { holds.release(); } catch { /* The reservation release is not confirmed; outcomes above stand. */ }
    }
  }
  if (failure && !changed.length) putBack();
  if (!failure) {
    // Shared cleanup only after the whole recorded set is confirmed stopped. An open stack never
    // had a delivery credential, so none is removed or claimed removed. Each step is idempotent.
    // A delivery daemon that was already gone never released shard 0, and one that was killed, or
    // whose release a full store refused, left its row too. Its credential is how the next up
    // recognises that row as this folder's stopped daemon's and waits it out, so it stays until that
    // up replaces it, and it stays as well when the row could not be read.
    try {
      if (journal.mode !== "open") {
        const store = workspaceSecretStore(root), key = deliveryCredsKey(journal.space, { injected: false, root });
        if (journal.members.find((row) => row.role === "delivery")?.state === "already-stopped" || deliveryLease === "held" || deliveryLease === "unread") deliveryCredentialKept = await store.get(key) !== undefined;
        else await store.delete(key);
      }
      // The stopped stack stays a prepared local space at its own root, so the next bare up
      // restarts the same recorded members instead of needing a new registration, and a selection
      // naming it stays.
      removeMeshesByRoot(root, journal.space);
      recordPreparedSpace({ space: journal.space, root, ts: new Date().toISOString() });
    } catch {
      failure = new CommandFailure("partial", "OPERATION_PARTIAL", journal.mode === "open" ? "every member stopped, but the mesh registration cleanup did not confirm" : "every member stopped, but the delivery credential or mesh registration cleanup did not confirm", { target, changed, remedy: journal.mode === "open" ? "inspect the root's registry entry; nothing was retried" : "inspect the root's delivery credential and registry entry; nothing was retried" });
    }
  }
  // A record whose process is gone, or whose pid now runs another start, fronts nothing, so a
  // complete stop removes it, as a crashed member leaves its own.
  let cleared: LocalRecord[] = [];
  if (!failure) {
    try { cleared = removeStaleLocalRecords(root, journal.space); }
    catch (error) { failure = new CommandFailure("partial", "OPERATION_PARTIAL", `every member stopped, but a stale process record under the root was not removed (${(error as Error).message})`, { target, changed, remedy: "inspect the process records under the root's .cotal; nothing was retried" }); }
  }
  // A foreground holder that was killed leaves its record, and a stopped stack has no holder. A
  // stopped stack's auth member starts with no relaunch history.
  if (!failure) { releaseDeadForegroundHold(root); removeAuthRelaunchRecord(root, journal.space); recordEndedAgents(journal, manager?.native, killed.some((row) => row.role === "manager")); }
  settle(failure ? (failure.outcome === "unknown" ? "unknown" : failure.outcome === "partial" ? "partial" : failure.outcome === "failed" ? "failed" : "refused") : "completed");
  const warnings: OutputWarning[] = [
    ...storeWarnings,
    ...(settled || abandoned || stranded || cleared.length ? [
      ...abandonWarnings,
      ...(settled ? [{ code: "OPERATION_SETTLED", target: { ...target, operation: settled.operation.id }, message: stackSettlementNotice(settled) }] : []),
      ...(stranded ? [strandedNotice(journal0, stranded.previous)] : []),
      ...cleared.map((row) => staleRecordWarning(root, row)),
    ] : []),
    ...killed.map(({ role, instanceId, pid }) => ({ code: "STOP_ESCALATED", target: { ...target, role, instanceId, pid }, message: `the ${role} member, pid ${pid}, did not exit within ${PROCESS_STOP_GRACE_MS / 1000} s of SIGTERM, so it was stopped with SIGKILL` })),
    ...(deliveryLease === "unread" ? [{ code: "DELIVERY_LEASE_UNREAD", target, message: "the delivery lease could not be read after the delivery member stopped, so its credential was kept; the next up waits out a lease row that still names it" }] : []),
    ...await readinessAddressSurvivors(journal.space),
  ];
  writeResult(presentation, { command: "down", target, result: { kind: "controller-stack-stop", ...target, operation: journal.operation, withAgents, members: journal.members, changed, managerImpact: manager?.native ?? null, atomic: false, cleanup: failure ? "not-confirmed" : journal.mode === "open" ? "registration-removed-no-delivery-credential" : deliveryCredentialKept ? "registration-removed-delivery-credential-kept" : "delivery-credential-and-registration-removed", admittedRestore: admittedRestore ?? null, settledOperation: settled ?? null }, ...(warnings.length ? { warnings } : {}), ...(failure ? { failure, completeness: "partial" as const } : changed.length ? {} : { noOp: true }) }, (result) => ({ sections: [...restoreNotice(admittedRestore), { title: failure ? "Controller stack stop incomplete" : changed.length ? "Controller stack stopped" : "Controller stack was not running; nothing was stopped", blocks: [
    { kind: "table", columns: [{ key: "role", label: "Member" }, { key: "instance", label: "Full instance" }, { key: "state", label: "Result" }], rows: result.members.filter((row) => row.instanceId !== null).sort((a, b) => STOP_ORDER.indexOf(a.role) - STOP_ORDER.indexOf(b.role)).map((row) => ({ role: row.role, instance: row.instanceId ?? "none", state: { text: killed.some((k) => k.role === row.role) ? "stopped with SIGKILL" : row.state.replaceAll("-", " "), tone: ["stopped", "already-stopped"].includes(row.state) ? "ok" as const : ["refused", "failed"].includes(row.state) ? "failed" as const : "waiting" as const } })) },
  ] }, ...(failure ? [] : [{ title: "Next", blocks: [{ kind: "commands" as const, items: [stoppedRestart(target, stackStartedWithoutManager(previous.journal) || interruptedUpLeftManagerOut(previous.journal), previous.journal, "Start the stack again from its journal and saved definitions")] }] }])] }));
}
