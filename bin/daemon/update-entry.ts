/** The binary composes machine-daemon custody with the stock package updater. */
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { globalConfigDir, registry, type Command } from "@cotal-ai/core";
import { claimGlobalNpmUpdateLock, recordRetainedPending } from "@cotal-ai/workspace";
import { probeLiveness } from "@cotal-ai/workspace/liveness";
import { submitSystemdUnitControl } from "@cotal-ai/cli";
import { update, updateRuntime, installedCliVersion, localUpdateManagers, readManagerContinuity, readUpdateManagerContinuity, updateManagerPin, repairInstallModes, verifyGlobalEntry } from "@cotal-ai/cli/update";
import { answeredUpdateExchange, unansweredUpdateExchange, withIdpSessionDir, withRemoteExchangeRetry } from "@cotal-ai/auth";
import { brokerAddressKey, assertRecordIdentity, CommandFailure, homeCotalDir, isWaitingRestore, readUpdateRecovery, markInitialActivation, takeInitialActivation, claimUpdateClosureAccess, recordUpdateActivation, writeUpdateRecovery, resolveControlTarget, type UpdateAdmission } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { daemonPaths, daemonUserServiceEnv, EndpointRefusal, type DaemonPaths } from "./endpoint.js";
import { managerViaDaemon, pendingHostedWorkflow, queryDaemon } from "./client.js";
import { installedDaemonIdentity, linuxMissingProgram, planUninstall, preflightInstalledDaemon, reconcileInstalledSystemdOomPolicy, reconcileMissingShellRuntime, repairMissingInstalledProgram, restartInstalled, startEnabledInstalled, unitReceiptFile } from "./install.js";
import { excludeLifetime, processBirth, readLifetimeRecord } from "./lifetime.js";
import { isDaemonStatusInterrupted, legacyMachineConnectionNotice, legacyMachineConnectionVersion, waitForHostedGeneration, waitForInstalledDaemonGeneration } from "./update-generation.js";
import { cleanupExecutionStore } from "../execution-store.js";
import { repairExecutionInstallModes } from "../execution-transaction.js";
import { prepareExecutionUpdate, preflightExecutionUpdate, recoverExecutionUpdate, executionInstallRoot } from "./execution-update.js";
import { reportIndependentUpdateService } from "./update-service-owner.js";
import type { ExecutionPreinstallReceipt } from "./execution-preinstall-client.js";
import { independentServiceAdmissionReason } from "./execution-preinstall.js";
import { connectorConfigDir, findMesh, isWorkflowUpdateWait, logicalExecutionEntry, pruneRetainedConnectorConfig, retainConnectorConfig, shellPath, spaceFromSegment } from "@cotal-ai/workspace";
import { hasUnreadMappedUpdateManager, reportRunningManagers, UpdateCensusRefusal } from "@cotal-ai/cli/update";
import { adoptAutomaticUpdateChild } from "./update-scope.js";
import { boundedLinuxUpdater, recheckLinuxUpdate } from "./update-linux.js";
import { legacyStopConsentHint, linuxUpdateStopConsent, releaseWatcherActivation, usesHostedGenerationWatcher, waitForLegacySeats } from "./update-watcher-admission.js";
import { captureWindowsGeneration, closeWindowsGeneration, windowsGenerationLifecycle } from "./update-generation-win32.js";
import { assertUpdateDaemon, hasUpdateDaemonLifetime, observeUpdateDaemon, sameUpdateDaemon } from "./update-lifetime.js";
import { reclaimInterruptedUpdateSnapshots } from "./update-snapshot-cleanup.js";
import { daemonEndpointFailure, daemonServiceRequirement, foreignDaemonUpdateReport } from "./guidance.js";
import { finishNativeStartupRollback, hasParkedNativeStartupRollback, withStartupReceiptForUpdate } from "./startup-recovery.js";
import { observeExecutionVersion, selectExecutionProgram } from "../cotal.js";
import { activateDeferredUpdate, declinedAgentStop } from "./update-deferred-activation.js";
import { prepareRestoreFence } from "./update-restore-fence.js";
import { windowsActivationDeferred } from "./update-windows-result.js";
import type { DaemonStatus } from "./protocol.js";
import type { RetainedCut } from "./update-retained.js";
import { hostedCoverage, type HostedCoverage } from "./update-hosted-coverage.js";
import { isRetainedCut, recordRetainedLocal, type RetainedCut, type ServiceOccurrence } from "./update-retained.js";
import { daemonManagerIntentFile } from "./manager-withdrawal.js";

/** A reconcile child of a parent that said it waits after the child and prints the line. A parent
 *  from before that marker never waits there, so its child keeps the line. */
export function currentParentWaits(env: NodeJS.ProcessEnv, parentPid: number, journaled: boolean): boolean {
  const parent = env.COTAL_UPDATE_PARENT;
  return env.COTAL_UPDATE_PARENT_WAITS === "1" && parent !== undefined && /^\d+$/.test(parent) && Number(parent) === parentPid && journaled;
}

function parentOwnsConnectorSnapshot(recovery: ReturnType<typeof readUpdateRecovery>): boolean {
  return Boolean(recovery?.snapshot && recovery.owner?.pid === process.ppid && process.env.COTAL_UPDATE_PARENT === String(process.ppid));
}

function generationWaitOwnership(journaled: boolean) {
  const currentParent = currentParentWaits(process.env, process.ppid, journaled);
  const linuxAutomaticChild = process.platform === "linux" && process.env.COTAL_AUTO_UPDATE === "1" &&
    process.env.COTAL_UPDATE_PARENT === String(process.ppid) && journaled;
  return { currentParent, parentConfirmsBroker: currentParent || linuxAutomaticChild };
}

function reconcileGenerationWait(version: string, journaled: boolean, restartPrepared: boolean): Promise<void> {
  const { currentParent, parentConfirmsBroker } = generationWaitOwnership(journaled);
  const retainedAutomatic = process.platform === "linux" && process.env.COTAL_AUTO_UPDATE === "1"
    && readUpdateRecovery()?.admission?.disposition === "retain-hosted";
  return waitForInstalledDaemonGeneration(version, {
    ...(retainedAutomatic ? { installed: () => true } : {}),
    lifecycle: retainedAutomatic ? undefined : (paths, remaining, onStartupProgress) => process.platform === "win32" ? windowsGenerationLifecycle(paths, remaining, currentParent) : posixGenerationLifecycle(paths, currentParent, onStartupProgress),
    quiet: currentParent,
    reportConnection: !parentConfirmsBroker,
    parentConfirmsBroker,
    restartPrepared,
  });
}

async function posixGenerationLifecycle(paths: DaemonPaths, quiet = false, onStartupProgress?: () => void): Promise<{ poll(): Promise<boolean | void>; close(): void }> {
  const initial = readLifetimeRecord(paths.lock);
  let observedLive = Boolean(initial?.start && processBirth(initial.pid) === initial.start);
  let started = false;
  return {
    async poll() {
      if (started || observedLive) return;
      const current = readLifetimeRecord(paths.lock);
      if (current?.start && processBirth(current.pid) === current.start) {
        observedLive = true;
        return;
      }
      const installation = installedDaemonIdentity(paths);
      if (!installation.same) {
        if (!quiet) console.log(foreignDaemonUpdateReport(installation.installedEntry));
        started = true;
        return false;
      }
      started = true;
      const outcome = await startEnabledInstalled(paths, undefined, onStartupProgress);
      if (!outcome.started) {
        if (!quiet) console.log(`machine daemon: ${outcome.unit}: service is ${outcome.state}; not started`);
        return false;
      }
    },
    close() {},
  };
}

/** Refuse a session that has no runtime directory while this account's daemon runs: its socket cannot be named from here. */
function assertDaemonReachable(): void {
  try { daemonPaths(); return; }
  catch (error) { if (!(error instanceof EndpointRefusal) || error.code !== "NO_RUNTIME_DIR") throw error; }
  const lifetime = readLifetimeRecord(join(homeCotalDir(), "daemon", "daemon.lock"));
  if (lifetime?.start && processBirth(lifetime.pid) === lifetime.start)
    throw new Error("the machine daemon is running and this session has no XDG_RUNTIME_DIR to reach it; run the update from a login session of this account, or leave it to the daemon's automatic update");
}

/** The shared pipe cannot establish whether this home has a daemon. */
function hasNoWindowsUpdateDaemon(): boolean {
  const state = join(homeCotalDir(), "daemon");
  const absent = (path: string): boolean => {
    try { lstatSync(path); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
  };
  if (!absent(unitReceiptFile({ state }))) return false;
  if (absent(join(state, "daemon.lock"))) return true;
  // Load the native lock binding only in a child that exits before npm can replace the installation.
  const script = "const { hasUpdateDaemonLifetime } = await import(process.argv[1]); process.stdout.write(hasUpdateDaemonLifetime() ? 'live' : 'absent');";
  try {
    return execFileSync(process.execPath, ["--input-type=module", "-e", script, new URL("./update-lifetime.js", import.meta.url).href], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5_000, windowsHide: true,
    }) === "absent";
  } catch { return false; } // Ambiguous lifetime evidence still requires authenticated continuity.
}

/** Retry only status. A disappearing socket after an interruption is not proof of absence. */
async function reconcileDaemonStatus(paths: DaemonPaths, expected = false, deadline = Date.now() + 120_000): ReturnType<typeof queryDaemon> {
  let interruption: unknown;
  for (;;) {
    try { return await queryDaemon({ paths, timeoutMs: Math.min(20_000, Math.max(1, deadline - Date.now())) }); }
    catch (error) {
      if (isDaemonStatusInterrupted(error)) interruption = error;
      else if (!(error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code) && (expected || interruption))) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))));
      if (Date.now() >= deadline) throw interruption ?? error;
    }
  }
}

/** Give an observed Linux daemon time to answer after a restart without starting its unit. */
async function postUpdateLinuxDaemonStatus(paths: DaemonPaths): Promise<Extract<Awaited<ReturnType<typeof queryDaemon>>, { ok: true }> | undefined> {
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    // The endpoint connection and its reply each have a timeout.
    const timeoutMs = Math.max(1, Math.min(20_000, Math.floor((deadline - performance.now()) / 2)));
    try {
      const current = await queryDaemon({ paths, timeoutMs });
      if (current.ok) return current;
    } catch (error) {
      if (!(error instanceof EndpointRefusal && ["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) && !isDaemonStatusInterrupted(error)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(250, deadline - performance.now()))));
  }
}

async function collectConnectorSets(flags: Record<string, unknown>, verifiedVersion?: string): Promise<void> {
  let collected = false;
  try {
    if (hasUnreadMappedUpdateManager(flags)) return;
    const entry = logicalExecutionEntry();
    if (!entry || updateRuntime.checkout()) return;
    const release = claimUpdateClosureAccess();
    try {
      const holders: (string | undefined)[] = [];
      const managers = localUpdateManagers({}, entry, () => holders.push(undefined));
      for (const manager of managers) {
        if (manager.ownership === "foreign") { holders.push(undefined); continue; }
        if (!manager.instanceId) return;
        if (!manager.process || assertRecordIdentity(manager.process).kind !== "match") return;
        const target = await resolveControlTarget({ space: manager.space, server: manager.server }, "control-caller-admin", manager.instanceId, { onRefusal: "throw", readOnly: true });
        const reply = await askManager({ versionSkew: text => text, roster: async () => [] }, manager.space, target.server, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId: manager.instanceId });
        if (!reply.ok || assertRecordIdentity(manager.process).kind !== "match") return;
        const version = (reply.data as { version?: unknown } | undefined)?.version;
        holders.push(typeof version === "string" ? version : undefined);
      }
      if (hasUpdateDaemonLifetime()) {
        const paths = daemonPaths();
        const reply = await queryDaemon({ paths });
        if (!reply.ok) return;
        const lifetime = readLifetimeRecord(paths.lock);
        if (!lifetime?.start || lifetime.pid !== reply.result.pid || processBirth(lifetime.pid) !== lifetime.start) return;
        // Hosted Managers can remain on an earlier generation than their daemon.
        // Their separate records must all have appeared in the authenticated inventory.
        if ((reply.result.managers ?? []).some(row => row.pid !== undefined && !managers.some(manager => manager.pid === row.pid && manager.instanceId === row.instanceId))) return;
        holders.push(reply.result.version);
      }
      if (managers.some(manager => !manager.process || assertRecordIdentity(manager.process).kind !== "match")) return;
      pruneRetainedConnectorConfig(holders, true, verifiedVersion);
      collected = true;
    } finally { release(); }
  } catch { /* An incomplete inventory never fails the update. */ }
  finally { if (!collected) pruneRetainedConnectorConfig(undefined, true, verifiedVersion); }
}

/** Keep the same-generation package proof stable through the integration refresh. */
function claimCurrentReconciliation(daemonVersion: string | undefined): (() => void) | undefined {
  const current = () => {
    try { return daemonVersion === updateRuntime.version() && daemonVersion === installedCliVersion() && updateRuntime.isCurrent?.(); }
    catch { return false; }
  };
  if (!current()) return;
  let release: () => void;
  try { release = claimUpdateClosureAccess(); }
  catch { return; }
  if (current()) return release;
  release();
}

async function readHostedUpdateStatus(standalone: boolean, expected: boolean) {
  try {
    const paths = daemonPaths();
    const reply = standalone ? await reconcileDaemonStatus(paths, expected) : await queryDaemon({ paths });
    if (!reply.ok) throw new Error(`machine daemon custody is unreadable: ${reply.error.message}`);
    if (process.platform === "win32") await captureWindowsGeneration(paths);
    return reply.result;
  } catch (error) {
    if (!(error instanceof EndpointRefusal)) throw error;
    if (expected || !["NOT_RUNNING", "NO_RUNTIME_DIR"].includes(error.code)) throw daemonEndpointFailure(error);
    if (error.code === "NOT_RUNNING" && process.platform === "win32") await captureWindowsGeneration(daemonPaths());
  }
}

/** Use the current daemon's observation while the watcher retires or starts a hosted child. */
function intendedHostedUpdateSpaces(): string[] {
  const home = homeCotalDir();
  const state = join(home, "daemon");
  if (!existsSync(unitReceiptFile({ state })) || !installedDaemonIdentity({ state }).same) return [];
  return readdirSync(state).flatMap(name => {
    const space = spaceFromSegment(name);
    return space !== undefined && existsSync(daemonManagerIntentFile(space, home)) ? [space] : [];
  });
}

async function reconcileHostedUpdateStatus(daemon: DaemonStatus, intended: readonly string[]): Promise<DaemonStatus> {
  const version = updateRuntime.version();
  const starting = new Set(intended);
  const unsettled = (status: DaemonStatus) => status.version === version
    ? [...starting].some(space => {
      if (!existsSync(daemonManagerIntentFile(space, homeCotalDir()))) return false;
      const state = status.managers?.find(row => row.space === space)?.state;
      return state === undefined || state === "starting" || state === "stopping" || state === "stopped";
    })
    : status.generation?.installed === version && (status.update?.restartEvidence?.prepared || status.managers?.some(row => row.state === "stopping"));
  const deadline = Date.now() + 120_000;
  const paths = daemonPaths();
  while (unsettled(daemon) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    const observed = await reconcileDaemonStatus(paths, true, deadline);
    if (!observed.ok) throw new Error(`machine daemon custody is unreadable: ${observed.error.message}`);
    daemon = observed.result;
  }
  if (daemon.version === version) {
    let retried = false;
    for (const row of daemon.managers ?? []) {
      if (!row.hostingIntent || row.pid !== undefined || (row.state !== "refused" && row.state !== "stopped")) continue;
      retried = true;
      try { await managerViaDaemon({ paths }, { op: "manager-start", space: row.space }); }
      catch (error) {
        if (!(error instanceof CommandFailure) && !isDaemonStatusInterrupted(error)) throw error;
      }
    }
    if (retried) {
      const observed = await reconcileDaemonStatus(paths, true);
      if (!observed.ok) throw new Error(`machine daemon custody is unreadable: ${observed.error.message}`);
      daemon = observed.result;
    }
  }
  return daemon;
}

function reconcileInstalledLinuxPolicy(): void {
  if (process.platform !== "linux" || process.env.COTAL_UPDATE_PARENT || process.env.COTAL_UPDATE_CLOSURE_TRANSACTION || readUpdateRecovery()) return;
  try { reconcileInstalledSystemdOomPolicy({ state: join(homeCotalDir(), "daemon") }, undefined, line => console.log(line)); }
  catch { /* Unreachable or modified units retain their existing policy without failing update. */ }
}

function hostedUpdateStatus(reply: { ok: boolean; error?: string; data?: unknown }) {
  if (!reply.ok) throw new Error(reply.error ?? "hosted Manager status did not answer");
  return reply.data as { agentCount?: number; custody?: string; version?: unknown };
}

function reportReplacementManagers(status: DaemonStatus | undefined, previous: ReadonlyMap<string, string>): void {
  for (const manager of status?.managers ?? []) {
    const predecessor = previous.get(manager.space);
    if (!predecessor || manager.state !== "answering" || !manager.instanceId || predecessor === manager.instanceId) continue;
    const agents = status?.agents?.find(row => row.space === manager.space);
    const count = agents?.state === "read" ? agents.agents.length : "unknown";
    console.log(`hosted Manager ${manager.space}: instance ${manager.instanceId} answered; ${count} seat(s)`);
  }
}

async function reportWindowsIndependentHost(flags: Record<string, unknown>, spaces: readonly string[], reconcileChild: boolean, readOther: (flags: Record<string, unknown>) => Promise<"none" | "legacy">): Promise<"none" | "legacy"> {
  if (reconcileChild) { const release = claimUpdateClosureAccess(); release(); }
  else retainConnectorConfig();
  if (typeof flags.creds === "string" || typeof flags.space === "string" && !spaces.includes(flags.space)) return readOther(flags);
  const { readMeshRegistry } = await import("@cotal-ai/workspace");
  for (const entry of readMeshRegistry().entries) {
    if (!spaces.includes(entry.space) && await updateRuntime.reportRunningManager({ ...flags, space: entry.space }) === "legacy") return "legacy";
  }
  return "none";
}

function olderHostedManagerSharesPrefix(manager: { instanceId?: string; space: string }, running: unknown, current: string): boolean {
  if (connectorConfigDir() !== globalConfigDir() || running === current) return false;
  const version = typeof running === "string" ? running : "at an unidentified version";
  console.log(`Hosted Manager ${manager.instanceId} in ${manager.space} still runs Cotal ${version} on the shared prefix. Restart it after its agents finish their work, then run \`cotal update --self\` again.`);
  return true;
}

/** A daemon child is only one form of local custody. Read service and foreground Managers from this
 *  install too, including another instance serving the same space. */
async function readLocalUpdateManagers(flags: Record<string, unknown>, active: readonly { instanceId?: string; space: string }[], serviceHosted: ((pid: number) => HostedCoverage) | undefined,
  retained: { read: (flags: Record<string, unknown>) => Promise<"none" | "legacy">; custody: { retainGraph: boolean } } | undefined): Promise<"none" | "legacy"> {
  let localVerdict: "none" | "legacy" = "none";
  if (process.platform === "linux" && typeof flags.creds !== "string") {
    const on = await updateManagerPin(flags, "cotal update");
    for (const manager of localUpdateManagers({ ...flags, ...(on === undefined ? {} : { on }) }, undefined, undefined, serviceHosted)) {
      if (manager.ownership === "foreign") {
        await readUpdateManagerContinuity(manager, flags);
        continue;
      }
      if (active.some(hosted => hosted.instanceId === manager.instanceId)) continue;
      if (typeof flags.space === "string" && flags.space !== manager.space) continue;
      if (typeof flags.server === "string" && brokerAddressKey(flags.server) !== brokerAddressKey(manager.server)) continue;
      if (on !== undefined && on !== manager.instanceId) continue;
      if (await readUpdateManagerContinuity(manager, flags, retained?.read ?? readManagerContinuity, retained?.custody ?? {}) === "legacy") localVerdict = "legacy";
    }
  }
  if (process.platform !== "linux" && typeof flags.space !== "string") {
    const { readMeshRegistry } = await import("@cotal-ai/workspace");
    for (const entry of readMeshRegistry().entries) {
      if (active.some(manager => manager.space === entry.space)) continue;
      if (await updateRuntime.reportRunningManager({ ...flags, space: entry.space }) === "legacy") return "legacy";
    }
  }
  return localVerdict;
}

function reportOfflineHostedAgents(blocked: readonly { space: string; describe: string }[]): boolean {
  if (!blocked.length) return false;
  const summary = blocked.map(row => `${row.space}: ${row.describe}`).join("; ");
  console.log(`Leaving running agents on their existing Cotal version (${summary}). Retry the update once their work is finished and they have exited.`);
  return true;
}

function refreshPinnedLauncher(): void {
  try {
    const installed = executionInstallRoot();
    if (existsSync(join(installed, "dist/cotal-npm"))) {
      const selected = selectExecutionProgram(installed);
      if (selected.retained) execFileSync(process.execPath, [join(selected.root, "scripts/pin-npm-node.cjs"), "--refresh", installed], { stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL", windowsHide: true });
    }
  } catch { /* Refresh is optional after successful reconciliation. */ }
}

function preflightExecutionWithCleanup(): boolean {
  const repaired = preflightExecutionUpdate();
  if (!process.env.COTAL_UPDATE_PARENT) {
    reclaimInterruptedUpdateSnapshots(() => dirname(executionInstallRoot()));
    cleanupExecutionStore(executionInstallRoot());
  }
  return repaired;
}

function journaledAdmission(recovery: ReturnType<typeof readUpdateRecovery>, version: string): UpdateAdmission | undefined {
  if (!recovery?.admission) return;
  if (recovery.phase !== "restoring") return recovery.target === version ? recovery.admission : undefined;
  // A deferred staged publication did not authorize activation. Only the restored version may
  // use that decision in place of a fresh empty restart fence.
  if (recovery.execution && !recovery.preparedRestart && recovery.previous === version && (recovery.admission.disposition === "deferred" || recovery.admission.disposition === "retain-hosted")) return recovery.admission;
}

function canDeferConnectorBootstrap(): boolean {
  const state = join(homeCotalDir(), "daemon");
  try {
    if ([unitReceiptFile({ state }), join(state, "daemon.lock")].some(path => lstatSync(path, { throwIfNoEntry: false }))) return false;
  } catch { return false; }
  return updateRuntime.canDeferConnectorBootstrap?.() === true;
}

async function repairUpdateDaemonProgram(): Promise<void> {
  let paths: DaemonPaths | undefined;
  try { paths = daemonPaths(); }
  catch (error) {
    if (process.platform !== "linux" || !(error instanceof EndpointRefusal) || error.code !== "NO_RUNTIME_DIR") throw error;
    if (linuxMissingProgram({ state: join(homeCotalDir(), "daemon") })) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "the recorded daemon program is missing and this session cannot reach the user service", { remedy: "run `cotal daemon install` from a logged-in session using the working Cotal installation" });
  }
  if (paths && await repairMissingInstalledProgram(paths, undefined, line => console.log(line))) console.log("The recorded service's missing program was replaced with this Cotal installation. An operator-disabled service remains stopped.");
}

async function preflightUpdateReplacement(): Promise<void> {
  await updateRuntime.preflightReplacement?.();
  const paths = { state: join(homeCotalDir(), "daemon") };
  await withStartupReceiptForUpdate(paths, () => preflightInstalledDaemon(paths));
}

/** The retained Managers as the running service reports them just before publication: each one's space,
 *  instance, pid and boot-scoped birth, bound to this update's attempt. */
async function readRetainedCut(version: string): Promise<RetainedCut> {
  const reply = await queryDaemon({ paths: daemonPaths() });
  if (!reply.ok) throw new Error(`the retained Managers could not be read before publication: ${reply.error.message}`);
  const managers = (reply.result.managers ?? []).filter(row => row.pid !== undefined).map(row => {
    const birth = processBirth(row.pid!);
    if (!row.instanceId || !birth) throw new Error(`hosted Manager ${row.space} has no verified identity before publication`);
    return { space: row.space, instanceId: row.instanceId, pid: row.pid!, birth };
  });
  const holder = await observeUpdateDaemon();
  if (!holder || holder.pid !== reply.result.pid) throw new Error("the background service changed while the retained Managers were read");
  return { version, attempt: randomUUID(), managers, cutAt: Date.now(),
    occurrence: { owner: { pid: holder.pid, birth: holder.start }, ...(reply.result.workerOccurrence ? { worker: reply.result.workerOccurrence } : {}) } };
}

async function restartHostedGeneration(paths: DaemonPaths, expectedVersion: string, hosted: boolean): Promise<boolean> {
  if (hosted) {
    try { await managerViaDaemon({ paths }, { op: "managers-prepare-restart" }); }
    catch (error) {
      if (!(error instanceof CommandFailure) || error.native?.code !== "GENERATION_PENDING") throw error;
      console.log(error.remedy ?? error.message);
      return false;
    }
  }
  try { await restartInstalled(paths, undefined, false, expectedVersion, detail => console.log(`machine daemon: ${detail}`)); }
  catch (error) {
    if (hosted && process.platform !== "win32") {
      try { await managerViaDaemon({ paths }, { op: "managers-abort-restart" }); }
      catch { /* The native restart failure remains the primary outcome. */ }
    }
    throw error;
  }
  return true;
}

function deferForWorkflow(reason: string, standalone: boolean, defer: (reason: string) => void): "none" {
  if (!standalone) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", reason, { native: { code: "GENERATION_PENDING" }, remedy: reason });
  defer(reason);
  return "none";
}

function updateStopConsent() {
  let asked = false;
  return async (flags: Record<string, unknown>, describe: () => string): Promise<boolean> => {
    if (process.env.COTAL_AUTO_UPDATE === "1") return false;
    if (flags["stop-agents"] === true) return true;
    if (asked || process.env.COTAL_UPDATE_PARENT || !process.stdin.isTTY || !process.stdout.isTTY) return false;
    asked = true;
    console.log(`These agents cannot survive this update: ${describe()}`);
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try { return /^(y|yes)$/i.test((await input.question("Stop these agents and continue the update? [y/N] ")).trim()); }
    finally { input.close(); }
  };
}

async function releaseConsentHold(paths: DaemonPaths, daemon: Awaited<ReturnType<typeof observeUpdateDaemon>>): Promise<void> {
  try {
    if (daemon && sameUpdateDaemon(daemon, await observeUpdateDaemon(paths))) await managerViaDaemon({ paths }, { op: "managers-abort-restart" });
  } catch (error) {
    if (!(error instanceof EndpointRefusal) || !["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) throw error;
  }
}

async function stopConsentInventory(plan: Extract<UpdateAdmission, { disposition: "consent-stop" }>): Promise<void> {
  for (const manager of plan.inventory) await withIdpSessionDir(homeCotalDir(), async () => {
    const target = await resolveControlTarget({ space: manager.space }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
    const client = { versionSkew: (text: string) => text, roster: async () => [] };
    const fresh = await askManager(client, manager.space, target.server, "ps", undefined, target.auth, "owner", 3000, { instanceId: manager.instanceId });
    const rows = fresh.data as { name: string; id: string; lifecycleUid: string }[];
    if (!fresh.ok || !Array.isArray(rows) || rows.length !== manager.agents.length || manager.agents.some(agent => !rows.some(row => row.name === agent.name && row.id === agent.id && row.lifecycleUid === agent.lifecycleUid))) throw new Error("target-issued agent inventory changed after consent; no further stops authorized");
    for (const agent of manager.agents) {
      console.log(`stopping ${agent.name} in ${manager.space}`);
      const result = await askManager(client, manager.space, target.server, "stop", { name: agent.name }, target.auth, "owner", 20_000, { instanceId: manager.instanceId, expectedTarget: { id: agent.id, lifecycleUid: agent.lifecycleUid } });
      if (!result.ok) throw new Error(result.error ?? `could not stop ${agent.name}`);
    }
  });
}

const spawnWithWindowsDeferral: typeof updateRuntime.spawnGlobal = (...args) => {
  if (process.platform === "win32" && process.env.COTAL_AUTO_UPDATE === "1" && args[1] === "reconcile" && readUpdateRecovery()) {
    const entry = logicalExecutionEntry();
    const target = args[4].COTAL_UPDATE_TARGET_VERSION;
    if (!entry || !target) throw new Error("the Windows automatic update has no verified CLI entry and version");
    // The recovery journal blocks old watchers during replacement. Publish their durable
    // deferral before that journal can clear, including after rollback or reconcile retry.
    recordUpdateActivation(entry, target, windowsActivationDeferred);
  }
  return updateRuntime.spawnGlobal(...args);
};

const command = registry.resolve<Command>("command", "update");
registry.unregister("command", "update");

function finishDeferredUpdate(reason: string, explicitConsent: unknown, systemdUnavailable: boolean): void {
  if (isWorkflowUpdateWait(reason)) { console.log(reason); return; }
  if (linuxUpdateStopConsent(explicitConsent)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", reason);
  if (systemdUnavailable) { console.log(`machine daemon: ${reason}. Activation was not attempted.`); return; }
  console.log(process.platform === "linux" && reason === waitForLegacySeats ? legacyStopConsentHint : `machine daemon activation deferred: ${reason}; software update finished`);
}

/** Why the daemon is not scheduling automatic installation, or undefined when it is. */
async function automaticUpdateAdvice(): Promise<string | undefined> {
  const systemdAdvice = () => {
    const requirement = daemonServiceRequirement();
    return requirement && `${requirement.message} ${requirement.remedy}`;
  };
  try {
    const reply = await queryDaemon({ paths: daemonPaths() });
    if (!reply.ok) throw new Error(`machine daemon update schedule is unreadable: ${reply.error.message}`);
    if (!reply.result.update) throw new Error("machine daemon returned no update schedule; run `cotal daemon status` to inspect it");
    if (reply.result.update.automatic && (typeof reply.result.update.nextAttempt === "string" || reply.result.update.failures >= 2)) return reply.result.update.nextAttempt ? undefined : reply.result.update.lastResult;
    const inactive = "The daemon is not scheduling automatic installation. Run `cotal daemon status` to inspect it.";
    const unsupported = systemdAdvice();
    return `${inactive} ${unsupported ?? "If no daemon service is installed, run `cotal daemon install`."}`;
  } catch (error) {
    if (error instanceof EndpointRefusal && error.code === "PEER_NOT_LOCK_OWNER") {
      return `Could not check the automatic update schedule: ${error.message}.`;
    }
    if (error instanceof EndpointRefusal && ["NOT_RUNNING", "NO_RUNTIME_DIR"].includes(error.code)) {
      return systemdAdvice() ?? "No daemon service is running the automatic update schedule. Run `cotal daemon install`, then inspect `cotal daemon status`.";
    }
    throw error;
  }
}

/** The installed entry an update recheck re-enters, verified against the selected staged execution. */
function verifyStagedEntry(root: string, version: string): string {
  const installed = executionInstallRoot();
  const selected = selectExecutionProgram(installed);
  const selectedVersion = updateRuntime.globalVersion!(dirname(selected.root));
  if (selectedVersion !== version) throw new Error("the selected execution changed before the update recheck");
  const packageVersion = updateRuntime.globalVersion!(root);
  if (!packageVersion) throw new Error("the installed global package is missing");
  return verifyGlobalEntry(root, packageVersion);
}

/** Record the target's local-only settlement under the closure this child borrows from its parent: the paused
 *  retained decision, written only when the service that held the lock at the cut is proved gone and the service
 *  holding it now is the one the step pinned. */
async function recordSettledLocal(id: string, cut: RetainedCut, local: { line: string; pin: ServiceOccurrence; workerMode: boolean; workerVersion: string }): Promise<void> {
  const holder = await observeUpdateDaemon();
  const cutBirth = processBirth(cut.occurrence.owner.pid);
  const cutHolder = cutBirth === undefined && probeLiveness(cut.occurrence.owner.pid) === "dead" ? { state: "dead" as const } : { state: "alive" as const, birth: cutBirth };
  const installation = logicalExecutionEntry();
  if (!installation) throw new Error("the retained Managers settled on local proof only, and the installation is not a staged one");
  const release = claimUpdateClosureAccess();
  try {
    const nonce = process.env.COTAL_UPDATE_CLOSURE_NONCE;
    recordRetainedLocal(pending => recordRetainedPending(nonce, pending),
      { id, transaction: nonce ?? "", installation: dirname(dirname(installation)), target: cut.version, cut, pin: local.pin, line: local.line },
      { workerMode: local.workerMode, cut: cut.occurrence, pin: local.pin, cutHolder, holder: holder ? { pid: holder.pid, birth: holder.start } : undefined, workerVersion: local.workerVersion, target: cut.version });
  } finally { release(); }
}

function repairAmbiguousUpdate(repairService: DaemonPaths | undefined, markStopped: () => void): void {
  const ancestors = new Set<number>();
  const unavailable = () => new CommandFailure("refused", "LIFECYCLE_BLOCKED", "The interrupted update cannot be recovered until the systemd user manager answers on the user bus. Run `cotal update --self` again when it is available.", {
    native: { outcome: "not-executed" },
  });
  let native: string;
  try {
    native = execFileSync("busctl", ["--user", "--no-pager", "--timeout=5s", "call", "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", "s", "org.freedesktop.systemd1"], { env: daemonUserServiceEnv(), encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch { throw unavailable(); }
  const manager = /^u ([1-9]\d*)$/.exec(native);
  if (!manager) throw unavailable();
  const managerPid = Number(manager[1]);
  const managerStart = processBirth(managerPid);
  if (!managerStart) throw unavailable();
  if (repairService) {
    const plan = planUninstall(repairService, undefined);
    if (!installedDaemonIdentity(repairService).same || plan.mechanism !== "systemd-user") throw new Error("daemon installation changed before repair");
    submitSystemdUnitControl("stop", plan.unit, daemonUserServiceEnv());
    markStopped();
  }
  for (let pid = process.pid; pid > 1 && !ancestors.has(pid);) {
    ancestors.add(pid);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  }
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || ancestors.has(Number(entry))) continue;
    const pid = Number(entry);
    try {
      if (statSync(`/proc/${pid}`).uid !== process.getuid!()) continue;
      if (pid === managerPid && processBirth(pid) === managerStart) continue;
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "(sd-pam)") {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (parent === managerPid && processBirth(parent) === managerStart) continue;
      }
      const executable = readlinkSync(`/proc/${pid}/exe`);
      if (executable !== "/usr/bin/dbus-daemon")
        throw new Error(`ambiguous update repair is waiting for process ${pid} to exit; no marker was cleared`);
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "") && !existsSync(`/proc/${pid}`)) continue;
      throw error;
    }
  }
  console.log("Retaining the interrupted update marker after confirming this account has no other application process.");
}

async function legacyAgentBlock(space: string, instanceId: string, agentCount: number | undefined): Promise<{ space: string; describe: string; stop(): Promise<void> }> {
  const inventory = await withIdpSessionDir(homeCotalDir(), async () => {
    const target = await resolveControlTarget({ space }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
    const rows = await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, space, target.server, "ps", undefined, target.auth, "owner", 3000, { instanceId });
    if (!rows.ok || !Array.isArray(rows.data)) throw new Error(rows.error ?? "hosted Manager agent inventory did not answer");
    return rows.data as { name: string; id: string; lifecycleUid: string; activeAt?: number }[];
  });
  if (inventory.some(agent => !agent || typeof agent.name !== "string" || !agent.name || typeof agent.id !== "string" || !agent.id || typeof agent.lifecycleUid !== "string" || !agent.lifecycleUid)) throw new Error("hosted Manager returned an unfenced agent inventory; no stop authorized");
  if (inventory.length !== agentCount) throw new Error("hosted Manager agent inventory changed during update preflight; retry the update");
  const describe = inventory.map(agent => `${agent.name} (idle ${typeof agent.activeAt === "number" ? `${Math.max(0, Math.floor((Date.now() - agent.activeAt) / 60_000))} min` : "time unavailable"})`).join(", ");
  return { space, describe, async stop() {
    await withIdpSessionDir(homeCotalDir(), async () => {
      const target = await resolveControlTarget({ space }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true });
      const client = { versionSkew: (text: string) => text, roster: async () => [] };
      const fresh = await askManager(client, space, target.server, "ps", undefined, target.auth, "owner", 3000, { instanceId });
      if (!fresh.ok || !Array.isArray(fresh.data)) throw new Error(fresh.error ?? "agent inventory did not answer before stop");
      const current = fresh.data as typeof inventory;
      if (current.length !== inventory.length || inventory.some(agent => !current.some(row => row.id === agent.id && row.lifecycleUid === agent.lifecycleUid && row.name === agent.name))) throw new Error("agent inventory changed after consent; no further stops authorized; retry the update");
      for (const agent of inventory) {
        console.log(`stopping ${agent.name} in ${space}`);
        const stopped = await askManager(client, space, target.server, "stop", { name: agent.name }, target.auth, "owner", 20_000, { instanceId, expectedTarget: { id: agent.id, lifecycleUid: agent.lifecycleUid } });
        if (!stopped.ok) throw new Error(stopped.error ?? `could not stop ${agent.name}`);
      }
      const empty = await askManager(client, space, target.server, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId });
      if (!empty.ok || (empty.data as { agentCount?: number })?.agentCount !== 0) throw new Error("hosted Manager still has running agents; update deferred");
    });
  } };
}

const composed: Command = { ...command, async run(args) {
  const bounded = boundedLinuxUpdater(process.env.COTAL_UPDATE_PARENT ? process.ppid : process.pid);
  if (process.platform === "linux" && !bounded && args.values.check !== true && !args.values.auto && !args.values.notify) recheckLinuxUpdate();
  const finishRollback = args.values.check !== true && !args.values.auto && !args.values.notify && !process.env.COTAL_UPDATE_PARENT;
  if (finishRollback) finishNativeStartupRollback();
  let hostedSpaces: string[] = [];
  const reportedPredecessors = new Map<string, string>();
  let daemonObserved = false;
  let preparedRestart = false;
  let packageCheck: "current" | "offline" | undefined;
  let connectorSetsCollected = false;
  let releaseCurrentReconciliation: (() => void) | undefined;
  let releaseWorkflowHold: (() => Promise<void>) | undefined;
  let retainedReconciliation = false;
  const consentToStop = updateStopConsent();
  let targetReceipt: ExecutionPreinstallReceipt | undefined;
  /** The Managers a retain-hosted update kept, read before it publishes. */
  let retainedCut: RetainedCut | undefined, retainedWaited = false;
  let replacementVersion: string | undefined;
  let legacyOwner: number | undefined;
  let targetAdmissionChecked = false;
  let reconcileDaemonObserved = false;
  let admissionDaemon: Pick<DaemonStatus, "pid" | "version"> | undefined;
  let admissionStatus: DaemonStatus | undefined;
  let intendedHostedSpaces: string[] = [];
  let recoveryFence = false;
  let repairService: DaemonPaths | undefined;
  let repairServiceStopped = false;
  let interruptedChildRoot: string | undefined;
  let legacyRepair = false;
  let admission: UpdateAdmission | undefined;
  // Set when the census left a hosted Manager unread. The deferral keeps every later step from restarting
  // or replacing anything on the strength of that missing answer; it is not reported as a state of the update.
  let unreadManagers: string | undefined;
  // Set when an unread Manager shares the one connector prefix, so this reconcile wrote no connector.
  let unreadPublishOnly = false;
  const staged = Boolean(logicalExecutionEntry() && !updateRuntime.checkout() && (process.platform === "linux" || process.platform === "darwin"));
  const standaloneReconcile = args.values.self !== true && !process.env.COTAL_UPDATE_PARENT;
  const recoveryAdmission = readUpdateRecovery(), inheritedAdmission = journaledAdmission(recoveryAdmission, updateRuntime.version());
  if (inheritedAdmission && process.env.COTAL_UPDATE_PARENT === String(process.ppid) && recoveryAdmission?.owner?.pid === process.ppid) {
    const release = claimUpdateClosureAccess(); release();
    admission = inheritedAdmission;
  }
  const windowsReconcileChild = process.platform === "win32" && process.env.COTAL_UPDATE_PARENT === String(process.ppid) &&
    process.env.COTAL_UPDATE_TARGET_VERSION === updateRuntime.version() && recoveryAdmission?.owner?.pid === process.ppid;
  const systemdActivationDeferred = () => process.platform === "linux" && admission?.disposition === "deferred" &&
    admission.reason.startsWith("the systemd user manager did not answer `systemctl --user show-environment`");
  const deferActivation = (reason: string, occupied: number | null = null) => {
    admission = { disposition: "deferred", occupied, hostedSpaces: admission?.hostedSpaces ?? [], reason: reason.slice(0, 2000) };
  };
  const consentWorkflow = async (hold = false): Promise<string | undefined> => {
    const paths = daemonPaths();
    const daemon = hold ? await observeUpdateDaemon(paths) : undefined;
    if (hold) releaseWorkflowHold = () => releaseConsentHold(paths, daemon);
    const reason = await pendingHostedWorkflow(paths, hold);
    if (hold) assertUpdateDaemon(daemon, paths);
    if (reason) deferActivation(reason);
    return reason;
  };
  const consumeAdmission = async (flags: Record<string, unknown>): Promise<boolean | string> => {
    if (admission?.disposition !== "consent-stop") return false;
    if (usesHostedGenerationWatcher() && !linuxUpdateStopConsent(flags["stop-agents"])) {
      const reason = waitForLegacySeats;
      deferActivation(reason, admission.occupied);
      return reason;
    }
    const plan = admission;
    const workflow = await consentWorkflow();
    if (workflow) return workflow;
    const consent = await consentToStop(flags, () => plan.inventory.flatMap(manager => manager.agents.map(agent => `${manager.space}: ${agent.name}`)).join(", "));
    if (!consent) { deferActivation(declinedAgentStop, plan.occupied); return false; }
    const afterConsent = await consentWorkflow(true);
    if (afterConsent) return afterConsent;
    await stopConsentInventory(plan);
    admission = { disposition: "restart-empty", occupied: 0, hostedSpaces: plan.hostedSpaces };
    return true;
  };
  const retainsExecution = () => targetReceipt !== undefined || readUpdateRecovery()?.execution !== undefined;
  const reportsRetainedExecution = () => retainedReconciliation || retainsExecution();
  const retainedReads = (flags: Record<string, unknown>) => readManagerContinuity(flags, { readOnly: true, retainGraph: true, installedEntry: logicalExecutionEntry() });
  const reconcileCustody = { retainGraph: true };
  const retainedReport = (flags: Record<string, unknown>) => reportRunningManagers(flags, retainedReads, selected => localUpdateManagers(selected, logicalExecutionEntry()), reconcileCustody);
  /** An unread Manager never stops the install, and it never admits a write either. The service switch is
   *  deferred so nothing restarts under it. Connectors are written only where this release's own set is
   *  provably separate from the one the Manager runs from; with one shared prefix nothing is reconciled.
   *  Old connector sets are not collected while a Manager is unread. */
  const admitPastUnread = (unread: readonly string[]): "none" => {
    unreadManagers = unread.join("\n");
    deferActivation(unreadManagers);
    connectorSetsCollected = true;
    // A parent that has not installed yet goes on to install; its reconcile child repeats this census.
    if (connectorConfigDir() !== globalConfigDir() || args.values.self === true && !staged && !process.env.COTAL_UPDATE_PARENT) return "none";
    // One shared prefix: nothing proves the unread Manager's connectors are apart from this reconcile, so
    // it ends here with nothing written (admitReconciliation stops on this code and succeeds).
    unreadPublishOnly = true;
    const said = `${unreadManagers}\nService activation: pending.\nConnector reconciliation: pending.`;
    throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", said, { native: { code: "GENERATION_PENDING" }, remedy: said });
  };
  /** Target admission covers the daemon and the Managers it hosts. Every other local Manager keeps
   *  the generation it loaded, so it is named here and a failed read never refuses the update. */
  const nameRetainedManagers = async (flags: Record<string, unknown>): Promise<void> => {
    if (typeof flags.creds === "string") return;
    try {
      const hosted = new Set<string | undefined>();
      let serviceHosted: ((pid: number) => HostedCoverage) | undefined;
      if (targetReceipt?.daemon) {
        const paths = daemonPaths();
        const daemon = await queryDaemon({ paths });
        if (!daemon.ok) throw new Error(`machine daemon custody is unreadable: ${daemon.error.message}`);
        if (daemon.result.pid !== targetReceipt.daemon.pid) throw new Error("machine daemon lifetime changed during Manager observation");
        assertUpdateDaemon(targetReceipt.daemon, paths);
        if (Array.isArray(daemon.result.managers)) serviceHosted = hostedCoverage(homeCotalDir(), daemon.result);
        if (legacyMachineConnectionVersion(daemon.result.version)) legacyOwner = daemon.result.pid;
        for (const manager of daemon.result.managers ?? []) hosted.add(manager.instanceId);
      }
      for (const manager of localUpdateManagers(flags, logicalExecutionEntry(), undefined, serviceHosted)) {
        if (manager.ownership !== "foreign" && hosted.has(manager.instanceId)) continue;
        await readUpdateManagerContinuity(manager, flags, retainedReads, { retainGraph: true });
      }
    } catch (error) {
      const cause = error instanceof UpdateCensusRefusal ? error.what : error instanceof Error ? error.message : String(error);
      console.log(`Managers outside the machine daemon were not all read (${cause}); each keeps running the version it loaded`);
    }
  };
  try {
  if (args.values.self === true && args.values.check !== true && !args.values.auto && !args.values.notify && !process.env.COTAL_AUTO_UPDATE && !process.env.COTAL_UPDATE_PARENT && (process.platform === "darwin" || process.platform === "linux")) {
    await repairUpdateDaemonProgram();
  }
  if (process.platform === "linux" && args.values.self === true && process.env.COTAL_AUTO_UPDATE !== "1" && !process.env.COTAL_UPDATE_PARENT) {
    const prefix = updateRuntime.installPrefix();
    if (prefix && existsSync(join(prefix, "lib/node_modules/.cotal-update-child"))) {
      const marker = JSON.parse(readFileSync(join(prefix, "lib/node_modules/.cotal-update-child"), "utf8"));
      if (marker.phase === "ambiguous" || marker.phase === "pending") interruptedChildRoot = join(prefix, "lib/node_modules");
      if ((marker.phase === "ambiguous" && marker.custody === undefined) ||
        (marker.phase === "pending" && marker.gated === undefined && marker.intermediary === false && ["global install", "global reconcile"].includes(marker.operation))) {
        legacyRepair = true;
        const paths = daemonPaths();
        if (existsSync(unitReceiptFile(paths))) {
          if (!installedDaemonIdentity(paths).same) throw new Error("ambiguous update repair cannot stop another installation's daemon");
          try {
            const reply = await queryDaemon({ paths });
            if (!reply.ok) throw new Error("daemon status unavailable for ambiguous update repair");
            await managerViaDaemon({ paths }, { op: "managers-prepare-restart" });
            repairService = paths;
          } catch (error) {
            if (!(error instanceof EndpointRefusal) || error.code !== "NOT_RUNNING") throw error;
            repairService = paths;
          }
        }
      }
    }
  }
  const runtime = { ...updateRuntime, automaticGenerationWait: process.platform === "linux" && !bounded, spawnGlobal: spawnWithWindowsDeferral,
    finishDeferredActivation(version: string) {
      const entry = logicalExecutionEntry();
      if (usesHostedGenerationWatcher() && entry) releaseWatcherActivation(entry, version);
    },
    beforeInitialReconcile() { if (retainedCut) markInitialActivation(retainedCut); },
    async collectCompletedConnectorSets(version: string) { connectorSetsCollected = true; await collectConnectorSets(args.values, version); },
    claimGlobalUpdate: (root: string, onWait?: () => void) => claimGlobalNpmUpdateLock(root, { waitMs: 10 * 60_000, renew: true, onWait, ...(legacyRepair && root === interruptedChildRoot ? { repairAmbiguous: () => repairAmbiguousUpdate(repairService, () => { repairServiceStopped = true; }) } : {}) }),
    ...(staged ? {
      preflightExecution: preflightExecutionWithCleanup,
      repairInstallModes: (root: string, onError?: (error: NodeJS.ErrnoException) => void) => repairExecutionInstallModes(executionInstallRoot(), () => repairInstallModes(root, onError)),
      executionGlobalRoot: () => dirname(executionInstallRoot()),
      globalVersion: () => observeExecutionVersion(executionInstallRoot()),
      verifyUpdatedEntry: verifyStagedEntry,
      prepareExecution: async (version: string, root: string) => {
        const execution = await prepareExecutionUpdate(version, root, receipt => { targetReceipt = receipt; admission = receipt.admission; hostedSpaces = [...receipt.hostedSpaces]; daemonObserved = receipt.daemon !== undefined; });
        replacementVersion = version;
        return { entry: execution.entry, get journal() { return execution.journal; }, preflight: execution.preflight, restore: execution.restore, verify: execution.verify, complete: execution.complete, discard: execution.discard, publish() {
          const recovery = readUpdateRecovery();
          if (!recovery || !admission) throw new Error("target admission has no bound update transaction");
          writeUpdateRecovery({ ...recovery, admission });
          recordUpdateActivation(logicalExecutionEntry()!, version, admission.disposition === "deferred" ? admission.reason : undefined);
          execution.publish();
        } };
      },
      recoverExecution: recoverExecutionUpdate,
    } : {}), async prepareReconciliation(flags: Record<string, unknown>) {
    const entry = logicalExecutionEntry();
    if (!entry || updateRuntime.checkout() || !["linux", "darwin"].includes(process.platform) || process.env.COTAL_UPDATE_PARENT || readUpdateRecovery()) return;
    let hostedInstances = new Set<string | undefined>();
    if (standaloneReconcile) intendedHostedSpaces = intendedHostedUpdateSpaces();
    if (hasUpdateDaemonLifetime() || intendedHostedSpaces.length) {
      try {
        const daemon = await reconcileDaemonStatus(daemonPaths(), standaloneReconcile, intendedHostedSpaces.length ? Date.now() + 15_000 : undefined);
        if (!daemon.ok) throw new Error(`machine daemon custody is unreadable: ${daemon.error.message}`);
        reconcileDaemonObserved = standaloneReconcile;
        admissionDaemon = daemon.result;
        admissionStatus = daemon.result;
        hostedInstances = new Set((daemon.result.managers ?? []).map(manager => manager.instanceId));
      } catch (error) {
        if (!(error instanceof EndpointRefusal) || !["NOT_RUNNING", "NO_RUNTIME_DIR"].includes(error.code)) throw error;
        if (error.code === "NO_RUNTIME_DIR") assertDaemonReachable();
      }
    }
    const managers = localUpdateManagers(flags, entry, undefined, reconcileDaemonObserved && admissionStatus ? hostedCoverage(homeCotalDir(), admissionStatus) : undefined)
      .filter(manager => !hostedInstances.has(manager.instanceId));
    if (!managers.length) return;
    for (const manager of managers) {
      if (!manager.process || assertRecordIdentity(manager.process).kind !== "match") throw new Error(`local Manager ${manager.instanceId} changed before reconciliation admission`);
      await readUpdateManagerContinuity(manager, flags, retainedReads, reconcileCustody);
      if (assertRecordIdentity(manager.process).kind !== "match") throw new Error(`local Manager ${manager.instanceId} changed during reconciliation admission`);
    }
    retainConnectorConfig();
    retainedReconciliation = true;
    for (const manager of managers) {
      if (manager.ownership === "foreign" || hasUnreadMappedUpdateManager(flags, manager)) continue;
      const command = findMesh(manager.space)?.userAuth?.remote
        ? `\`cd ${shellPath(manager.root)} && cotal manager restart --with-agents --yes --space ${shellPath(manager.space)}\``
        : `\`cd ${shellPath(manager.root)} && cotal down --with-agents --yes --space ${shellPath(manager.space)} && cotal up --space ${shellPath(manager.space)}\``;
      console.log(`Manager ${manager.instanceId} keeps its agents on the previous version and takes the installed version at its next restart. When their work is finished, restart from its recorded folder: ${command}`);
    }
  }, onOfflineVersionCheckSkipped() { packageCheck = "offline"; }, isCurrent() {
    packageCheck = updateRuntime.isCurrent?.() ? "current" : undefined;
    return packageCheck === "current";
  }, canDeferConnectorBootstrap() {
    if (!canDeferConnectorBootstrap()) return false;
    packageCheck = "current";
    return true;
  }, automaticUpdateAdvice, async preflightReplacement() {
    if (staged && args.values.self === true || admission) return;
    await preflightUpdateReplacement();
  }, adoptUpdateChild: bounded ? async () => false : adoptAutomaticUpdateChild, preparedRestart: () => preparedRestart, async prepareReplacement() {
    const recovery = readUpdateRecovery(), restoring = recovery?.phase === "restoring";
    if (restoring) { preparedRestart = false; if (admission?.disposition !== "deferred" && admission?.disposition !== "retain-hosted") admission = undefined; }
    if (isWaitingRestore(recovery)) daemonObserved = await observeUpdateDaemon() !== undefined;
    let paths: DaemonPaths | undefined;
    try { if (process.platform !== "win32" || daemonObserved) paths = daemonPaths(); }
    catch (error) { if (!(error instanceof EndpointRefusal) || error.code !== "NO_RUNTIME_DIR") throw error; }
    if (targetReceipt && !targetAdmissionChecked && readUpdateRecovery()?.phase !== "restoring") {
      // The lifetime record lives under the home, so it is readable in a session with no runtime directory.
      if (!sameUpdateDaemon(targetReceipt.daemon, await observeUpdateDaemon()))
        throw new Error("machine daemon lifetime changed after target pre-install checks; retry the update");
      retainConnectorConfig();
    }
    if (admission?.disposition === "deferred" || admission?.disposition === "retain-hosted") {
      if (!restoring && admission.disposition === "deferred" && !isWorkflowUpdateWait(admission.reason) && linuxUpdateStopConsent(args.values["stop-agents"]))
        throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", admission.reason);
      if (process.platform === "win32" && paths && admission.disposition === "retain-hosted")
        await managerViaDaemon({ paths }, { op: "managers-prepare-restart", checkHostedHandoff: true });
      if (!restoring && admission.disposition === "retain-hosted" && targetReceipt && replacementVersion) retainedCut = await readRetainedCut(replacementVersion);
      targetAdmissionChecked = true;
      return async () => {};
    }
    if (!daemonObserved || !paths) {
      targetAdmissionChecked = true;
      return async () => {};
    }
    try {
      if (restoring) { if (!await prepareRestoreFence(paths)) return async () => {}; }
      else await managerViaDaemon({ paths }, { op: "managers-prepare-restart" });
    }
    catch (error) {
      if (restoring) throw error;
      if (linuxUpdateStopConsent(args.values["stop-agents"])) throw error;
      if (!admission && error instanceof CommandFailure && error.native?.code === "GENERATION_PENDING") throw error;
      if (!admission) throw new Error(`daemon unavailable or refused update preparation: ${error instanceof Error ? error.message : String(error)}`);
      deferActivation(error instanceof CommandFailure && error.native?.code === "GENERATION_PENDING" && error.remedy ? error.remedy : `restart preparation was not confirmed: ${error instanceof Error ? error.message : String(error)}`);
      return async () => {};
    }
    preparedRestart = true;
    targetAdmissionChecked = true;
    return async () => {
      try {
        const current = await queryDaemon({ paths });
        // The daemon authenticates this caller's process lifetime and releases only its fences.
        // A staged rollback may have prepared a newer daemon than the updater's loaded code.
        if (current.ok && (retainsExecution() || current.result.version === updateRuntime.version())) await managerViaDaemon({ paths }, { op: "managers-abort-restart" });
      } catch (error) {
        if (!(error instanceof EndpointRefusal) || !["NOT_RUNNING", "PEER_NOT_LOCK_OWNER"].includes(error.code)) throw error;
      }
    };
  }, waitForInstalledGeneration: async (version: string, verifyOnly = false) => {
    if (bounded) return;
    // A daemon doing guarded recovery cannot exit for the restored generation until this child exits.
    if (recoveryAdmission?.phase === "restoring" && admission?.disposition === "retain-hosted" && inheritedAdmission === admission && process.env.COTAL_DAEMON_NATIVE_SERVICE === "1") return;
    if (verifyOnly) return waitForInstalledDaemonGeneration(version, { installed: () => true, quiet: true });
    if (hasParkedNativeStartupRollback(version)) return;
    if (admission?.disposition === "deferred") {
      const entry = logicalExecutionEntry();
      if (usesHostedGenerationWatcher() && entry && (!recoveryAdmission || recoveryAdmission.phase !== "restoring")) releaseWatcherActivation(entry, version);
      // The reconcile child must finish successfully. The publishing parent owns the final outcome.
      if (!systemdActivationDeferred() || !targetReceipt?.daemon) return;
      const pid = targetReceipt.daemon.pid;
      let current: Awaited<ReturnType<typeof queryDaemon>> | undefined;
      try { current = await queryDaemon({ paths: daemonPaths(), timeoutMs: 5_000 }); }
      catch { /* Activation is already deferred. Do not claim that an unreadable PID still answers. */ }
      if (current?.ok && current.result.version === version && current.result.state === "ready") return;
      const daemon = current?.ok && current.result.pid === pid
        ? `machine daemon PID ${pid} still runs Cotal ${current.result.version}`
        : `could not confirm activation of the machine daemon (previous PID ${pid})`;
      return `machine daemon activation deferred: cotal-ai@${version} was installed and reconciled, but ${daemon}. The systemd user manager did not answer. Run \`cotal update\` from a session where \`systemctl --user show-environment\` answers.`;
    }
    if (process.platform === "linux" && process.env.COTAL_AUTO_UPDATE === "1" && admission?.disposition !== "retain-hosted") {
      const paths = daemonPaths();
      if (existsSync(unitReceiptFile(paths)) && installedDaemonIdentity(paths).same) {
        const current = await queryDaemon({ paths }).catch(error => {
          if (error instanceof EndpointRefusal && error.code === "NOT_RUNNING") return undefined;
          throw error;
        });
        if (current?.ok && current.result.version !== version) await restartInstalled(paths, undefined, false, version);
      }
    }
    // A current parent waits after this child and prints the line. An older parent prints nothing,
    // so this child keeps the line. The wait itself runs either way.
    const recovery = readUpdateRecovery();
    const restartPrepared = process.platform === "linux" && process.env.COTAL_AUTO_UPDATE !== "1" &&
      process.env.COTAL_UPDATE_PARENT === String(process.ppid) && process.env.COTAL_UPDATE_TARGET_VERSION === version &&
      recovery?.phase === "verified-ready" && recovery.installed === version && recovery.preparedRestart === true &&
      recovery.owner?.pid === process.ppid && recovery.owner.nonce === process.env.COTAL_UPDATE_CLOSURE_NONCE &&
      recovery.owner.start === process.env.COTAL_UPDATE_CLOSURE_START;
    if (restartPrepared) { const release = claimUpdateClosureAccess(); release(); }
    // Only the target's own first activation uses the retained decision. Every later wait in this process is a
    // repair (the target retry or the restored version) and keeps the existing check below, unchanged.
    if (retainedCut && !retainedWaited) {
      retainedWaited = true;
      let local: string | undefined;
      await waitForInstalledDaemonGeneration(version, { retained: { ...retainedCut, version }, retainedLocal: line => { local = line; } });
      return local === undefined ? undefined : { retainedLocal: local };
    }
    // The reconcile child of this transaction's first activation, and no other: it takes the marker its parent wrote
    // into the authenticated journal, once. A retry, resume, repair or watcher child finds none.
    // Bound to this transaction: the journal's owner is this child's live parent, with the closure it delegated.
    const ownTransaction = process.env.COTAL_UPDATE_PARENT === String(process.ppid) && process.env.COTAL_UPDATE_TARGET_VERSION === version &&
      recovery?.owner?.pid === process.ppid && recovery.owner.nonce === process.env.COTAL_UPDATE_CLOSURE_NONCE && recovery.owner.start === process.env.COTAL_UPDATE_CLOSURE_START;
    let initial: ReturnType<typeof takeInitialActivation>;
    if (ownTransaction) { const release = claimUpdateClosureAccess(); try { initial = takeInitialActivation(); } finally { release(); } }
    if (initial && isRetainedCut(initial.cut) && initial.cut.version === version) {
      const cut = initial.cut;
      let local: { line: string; pin: ServiceOccurrence; workerMode: boolean; workerVersion: string } | undefined;
      await waitForInstalledDaemonGeneration(version, { quiet: currentParentWaits(process.env, process.ppid, true), retained: cut, retainedLocal: (line, settled) => { local = { line, ...settled }; } });
      if (local !== undefined) await recordSettledLocal(initial.id, cut, local);
      return;
    }
    await reconcileGenerationWait(version, recovery !== undefined, restartPrepared);
  }, reportRunningManager: (flags: Record<string, unknown>) => withRemoteExchangeRetry(async () => {
    if (admission) {
      await consumeAdmission(flags);
      if (targetReceipt) await nameRetainedManagers(flags);
      if (admission.disposition === "deferred" || admission.disposition === "retain-hosted" || targetReceipt) return "none";
      // No daemon runs: nothing is hosted, so there is no fence to confirm.
      if (!await observeUpdateDaemon()) return "none";
      const observed = await queryDaemon({ paths: daemonPaths() });
      const evidence = observed.ok ? observed.result.update?.restartEvidence : undefined;
      if (!evidence?.prepared || evidence.managers.some(row => !row.fenced || row.seats !== 0)) throw new Error("target-authorized restart is no longer fenced and empty");
      return "none";
    }
    const recovery = readUpdateRecovery();
    if (recovery?.preparedRestart && process.env.COTAL_UPDATE_PARENT === String(process.ppid) && process.env.COTAL_UPDATE_TARGET_VERSION === updateRuntime.version() && recovery?.owner?.pid === process.ppid && recovery.owner.nonce === process.env.COTAL_UPDATE_CLOSURE_NONCE && recovery.owner.start === process.env.COTAL_UPDATE_CLOSURE_START) {
      const release = claimUpdateClosureAccess();
      release();
      const paths = daemonPaths();
      const lifetime = readLifetimeRecord(paths.lock);
      let absent = !existsSync(paths.lock) || (lifetime?.start !== undefined && processBirth(lifetime.pid) !== lifetime.start);
      if (!lifetime && !absent) {
        const exclusion = excludeLifetime(paths.lock);
        exclusion.release();
        absent = true;
      }
      if (absent) {
        if (process.platform === "win32") await captureWindowsGeneration(paths);
        console.log("hosted Manager continuity: daemon lifetime proves no live host");
        return "none";
      }
      let observed = await queryDaemon({ paths });
      let evidence = observed.ok ? observed.result.update?.restartEvidence : undefined;
      if (recovery.phase === "restoring" && !evidence?.prepared) {
        // Restart ownership belongs to a daemon generation. Restoration cannot reuse a dead
        // generation's fence, so the current host must independently fence and confirm zero seats.
        await managerViaDaemon({ paths }, { op: "managers-prepare-restart" });
        recoveryFence = true;
        observed = await queryDaemon({ paths });
        evidence = observed.ok ? observed.result.update?.restartEvidence : undefined;
      }
      if (!evidence?.prepared || evidence.managers.some(row => !row.fenced || row.seats !== 0)) throw new Error("prepared update admission is no longer fenced and empty");
      if (process.platform === "win32") await captureWindowsGeneration(paths);
      console.log("hosted Manager continuity: daemon verified prepared fences and zero seats");
      return "none";
    }
    const installedChild = process.env.COTAL_UPDATE_PARENT === String(process.ppid) && process.env.COTAL_UPDATE_TARGET_VERSION === updateRuntime.version();
    if ((process.platform === "win32" && hasNoWindowsUpdateDaemon()) || (staged && (args.values.self === true || installedChild || standaloneReconcile) && !reconcileDaemonObserved && !hasUpdateDaemonLifetime()))
      return reportsRetainedExecution() ? retainedReport(flags) : updateRuntime.reportRunningManager(flags);
    let daemon = await readHostedUpdateStatus(standaloneReconcile, reconcileDaemonObserved);
    if (!daemon) return reportsRetainedExecution() ? retainedReport(flags) : updateRuntime.reportRunningManager(flags);
    const observed = daemon;
    if (reconcileDaemonObserved) daemon = await reconcileHostedUpdateStatus(daemon, intendedHostedSpaces);
    const activationObserved = admissionDaemon !== undefined && (daemon !== observed || daemon.pid !== admissionDaemon.pid || daemon.version !== admissionDaemon.version);
    daemonObserved = true;
    if (process.platform === "win32" && daemon.hostedHandoff === true && !standaloneReconcile) {
      const spaces = (daemon.managers ?? []).filter(manager => manager.pid !== undefined).map(manager => manager.space);
      hostedSpaces = spaces;
      admission = { disposition: "retain-hosted", occupied: null, hostedSpaces: spaces };
      return reportWindowsIndependentHost(flags, spaces, windowsReconcileChild, retainedReport);
    }
    // Restarting this installation affects hosted Managers even outside the selected space.
    const managers = daemon.managers ?? [];
    for (const manager of managers) {
      if (manager.pid === undefined) {
        console.log(`hosted Manager ${manager.space}: ${manager.state}; no live child, skipped`);
        if (reconcileDaemonObserved && daemon.version === updateRuntime.version() && manager.hostingIntent)
          console.log(manager.next ?? `Run \`cotal daemon setup --space ${shellPath(manager.space)}\` to restore hosting.`);
      }
    }
    const active = managers.filter((manager) => manager.pid !== undefined);
    hostedSpaces = active.map((manager) => manager.space);
    if (!active.length && (!reconcileDaemonObserved || process.platform !== "linux" || typeof flags.creds === "string"))
      return reportsRetainedExecution() ? retainedReport(flags) : updateRuntime.reportRunningManager(flags);
    const workflow = active.length ? await pendingHostedWorkflow(daemonPaths()) : undefined;
    if (workflow) return deferForWorkflow(workflow, standaloneReconcile, deferActivation);
    const blockedAgents: { space: string; describe: string; stop(): Promise<void> }[] = [];
    if (standaloneReconcile && !activationObserved && process.env.COTAL_INSTALL_RECONCILE !== "1" &&
        active.length && active.every(manager => manager.state === "answering" && manager.instanceId)) {
      releaseCurrentReconciliation = claimCurrentReconciliation(daemon.version);
    }
    if (!releaseCurrentReconciliation && active.length) console.log(`checking ${active.length} hosted Manager(s)`);
    // A Manager whose exchange host or sign-in service did not answer is left as it is: its count is unknown, not zero.
    const unread: string[] = [];
    for (let manager of releaseCurrentReconciliation ? [] : active) {
      // A failed earlier observation is not proof that a retained child's endpoint cannot answer.
      // Keep the fresh, instance-pinned custody check below as the authority for update admission.
      if (!manager.instanceId) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `hosted Manager for ${manager.space} is ${manager.state}; its custody must answer before update`, { remedy: `run \`cotal daemon service-disconnect --space ${manager.space}\`, correct its sign-in or connection, then run \`cotal update\` again` });
      const readCustody = () => withIdpSessionDir(homeCotalDir(), async () => {
        const target = await resolveControlTarget({ space: manager.space }, "control-caller-privileged", manager.instanceId, { onRefusal: "throw", readOnly: true });
        return hostedUpdateStatus(await askManager({ versionSkew: (text: string) => text, roster: async () => [] }, manager.space, target.server, "managerStatus", undefined, target.auth, "owner", 3000, { instanceId: manager.instanceId }));
      });
      const status = await readCustody().catch(async error => {
        const url = unansweredUpdateExchange(error), answered = answeredUpdateExchange(error);
        if (url || answered) {
          unread.push(`Manager ${manager.instanceId} in ${manager.space}: custody was not verified. Agent count is unknown. ${answered ? `${answered.url} answered HTTP ${answered.status}.` : `${url} did not answer.`}`);
          return undefined;
        }
        if (!reconcileDaemonObserved) throw error;
        const fresh = await readHostedUpdateStatus(true, true);
        if (!fresh) throw error;
        const current = await reconcileHostedUpdateStatus(fresh, intendedHostedSpaces);
        const replacement = current.managers?.find(row => row.space === manager.space);
        if (replacement?.pid !== undefined && replacement.instanceId &&
            (replacement.pid !== manager.pid || replacement.instanceId !== manager.instanceId)) {
          manager = replacement;
          return readCustody();
        }
        if (current.version !== updateRuntime.version() || replacement?.pid !== undefined ||
            (manager.pid !== undefined && processBirth(manager.pid) !== undefined)) throw error;
        hostedSpaces = hostedSpaces.filter(space => space !== manager.space);
        console.log(`hosted Manager ${manager.space}: instance ${manager.instanceId} stopped during the update; not checked`);
        return undefined;
      });
      if (!status) continue;
      if (packageCheck === "offline" && !staged && olderHostedManagerSharesPrefix(manager, status.version, updateRuntime.version())) return "legacy";
      if (status.custody === "legacy" && status.agentCount !== 0) {
        blockedAgents.push(await legacyAgentBlock(manager.space, manager.instanceId, status.agentCount));
      }
      console.log(`hosted Manager ${manager.space}: instance ${manager.instanceId} answered; ${status.agentCount ?? "unknown"} seat(s)`);
      if (standaloneReconcile && daemon.version !== updateRuntime.version() && manager.instanceId) reportedPredecessors.set(manager.space, manager.instanceId);
    }
    const localVerdict = await readLocalUpdateManagers(flags, active, reconcileDaemonObserved ? hostedCoverage(homeCotalDir(), daemon) : undefined, reportsRetainedExecution() ? { read: retainedReads, custody: reconcileCustody } : undefined);
    if (localVerdict === "legacy" || (packageCheck === "offline" && reportOfflineHostedAgents(blockedAgents))) return "legacy";
    if (unread.length) return admitPastUnread(unread);
    if (blockedAgents.length) {
      if (usesHostedGenerationWatcher()) return deferForWorkflow(waitForLegacySeats, standaloneReconcile, deferActivation);
      const summary = blockedAgents.map(row => `${row.space}: ${row.describe}`).join("; ");
      const consent = await consentToStop(flags, () => summary);
      if (!consent) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `cannot preserve running agents on this computer during update (${summary}); restarting would end them`, { remedy: "save their work, then run `cotal update --self --stop-agents` to stop them and finish the update" });
      const afterConsent = await consentWorkflow(true);
      if (afterConsent) return deferForWorkflow(afterConsent, standaloneReconcile, deferActivation);
      for (const row of blockedAgents) await row.stop();
    }
    return localVerdict;
  }) };
  if (interruptedChildRoot) {
    const release = runtime.claimGlobalUpdate(interruptedChildRoot);
    release();
  }
  if (!(staged && args.values.self === true) && logicalExecutionEntry() && !updateRuntime.checkout() && args.values.check !== true && !args.values.auto && !args.values.notify && !process.env.COTAL_UPDATE_PARENT) cleanupExecutionStore(executionInstallRoot());
  await update(args, runtime);
  if (!process.exitCode && legacyOwner !== undefined) {
    const active = await queryDaemon({ paths: daemonPaths() }).catch(() => undefined);
    if (active?.ok && active.result.pid !== legacyOwner && active.result.version === replacementVersion) console.log(legacyMachineConnectionNotice);
  }
  if (finishRollback && finishNativeStartupRollback()) return;
  if (args.values.check === true || args.values.auto || args.values.notify || process.exitCode || packageCheck === "offline") return;
  reconcileInstalledLinuxPolicy();
  if (packageCheck !== "current" && !connectorSetsCollected && !parentOwnsConnectorSnapshot(recoveryAdmission)) await collectConnectorSets(args.values);
  if (admission && recoveryAdmission?.execution && recoveryAdmission.phase !== "restoring" && process.env.COTAL_UPDATE_PARENT === String(process.ppid)) refreshPinnedLauncher();
  // The daemon started this update and restarts itself once this process has exited. A restart
  // asked for from here would stop this process with the rest of the service.
  if (admission?.disposition === "deferred") {
    // The verified staged publishing parent reports this custody outcome after reconciliation.
    if (admission === inheritedAdmission && recoveryAdmission?.execution && recoveryAdmission.phase !== "restoring"
      && process.env.COTAL_UPDATE_PARENT === String(process.ppid) && process.env.COTAL_UPDATE_PARENT_WAITS === "1"
      && process.env.COTAL_AUTO_UPDATE !== "1" && !linuxUpdateStopConsent(args.values["stop-agents"])
      && admission.reason === independentServiceAdmissionReason) return;
    if (recoveryAdmission?.phase !== "restoring" && args.values.self === true && !linuxUpdateStopConsent(args.values["stop-agents"])
      && !process.env.COTAL_UPDATE_PARENT && process.env.COTAL_AUTO_UPDATE !== "1" && targetReceipt?.daemon && replacementVersion
      && await reportIndependentUpdateService(logicalExecutionEntry()!, replacementVersion, targetReceipt.daemon)) return;
    if (unreadManagers !== undefined && admission.reason === unreadManagers.slice(0, 2000)) {
      // A non-staged parent relays its reconcile child's output, and that child read the same Managers.
      if (!(args.values.self === true && !staged && !process.env.COTAL_UPDATE_PARENT)) console.log(`${unreadManagers}\nService activation: pending.${unreadPublishOnly ? "" : "\nConnector reconciliation: completed for this release's own connector set."}`);
      return;
    }
    if (recoveryAdmission?.phase !== "restoring") finishDeferredUpdate(admission.reason, args.values["stop-agents"], systemdActivationDeferred());
    return;
  }
  if (process.env.COTAL_AUTO_UPDATE === "1") return;
  // Only an explicitly deferred activation needs a Manager census. Keep the guarded service start.
  if (packageCheck === "current") {
    const entry = logicalExecutionEntry();
    if (staged && entry && args.values.self === true && !linuxUpdateStopConsent(args.values["stop-agents"]) && !process.env.COTAL_UPDATE_PARENT && await reportIndependentUpdateService(entry, updateRuntime.version())) return;
    if (staged && entry && !process.env.COTAL_UPDATE_PARENT && await activateDeferredUpdate(entry, updateRuntime.version(), args.values, plan => { admission = plan; return consumeAdmission(args.values); }, args.values.self !== true)) return;
    const state = join(homeCotalDir(), "daemon");
    if (daemonObserved || !existsSync(unitReceiptFile({ state })) || await observeUpdateDaemon()) return;
  }
  // This process keeps the release it loaded. The daemon must run the selected or installed release.
  const expectedVersion = replacementVersion ?? installedCliVersion();
  // A version-changing update already waited for the installed generation before it returned.
  // Waiting again prints the same line a second time in this process.
  if (!daemonObserved) {
    if ((args.values.self === true || process.env.COTAL_INSTALL_RECONCILE === "1") && runtime.generationWaited !== true) {
      await waitForInstalledDaemonGeneration(expectedVersion, {
        lifecycle: (paths, remaining, onStartupProgress) => process.platform === "win32" ? windowsGenerationLifecycle(paths, remaining) : posixGenerationLifecycle(paths, false, onStartupProgress),
      });
    }
    return;
  }
  const paths = daemonPaths();
  const current = standaloneReconcile ? await reconcileDaemonStatus(paths, true)
    : process.platform === "linux" && args.values.self === true ? await postUpdateLinuxDaemonStatus(paths) : await queryDaemon({ paths });
  if (!current?.ok) throw new Error("the installed daemon did not answer after update");
  if (!existsSync(unitReceiptFile(paths))) {
    console.log(`machine daemon: PID ${current.result.pid} runs Cotal ${current.result.version}; no recorded user service, left running`);
    return;
  }
  if (process.env.COTAL_INSTALL_RECONCILE === "1") reconcileMissingShellRuntime(paths);
  if (process.platform === "linux" && linuxMissingProgram(paths)) throw new CommandFailure("refused", "CONFLICT", "the recorded daemon program is missing", { remedy: "run `cotal daemon install` from a working Cotal installation to repair the recorded service" });
  const installation = installedDaemonIdentity(paths);
  if (!installation.same) {
    console.log(`${foreignDaemonUpdateReport(installation.installedEntry)} The daemon is running Cotal ${current.result.version}.`);
    return;
  }
  if (releaseCurrentReconciliation) return;
  if (current.result.version !== expectedVersion) {
    const hosted = (current.result.managers ?? []).some((manager) => manager.pid !== undefined);
    if (!await restartHostedGeneration(paths, expectedVersion, hosted)) return;
  }
  const parentConfirmsBroker = runtime.generationWaited === true || currentParentWaits(process.env, process.ppid, readUpdateRecovery() !== undefined);
  const settled = await waitForHostedGeneration(paths, expectedVersion, hostedSpaces, standaloneReconcile && !runtime.generationWaited, parentConfirmsBroker);
  reportReplacementManagers(settled, reportedPredecessors);
  } finally {
    releaseCurrentReconciliation?.();
    closeWindowsGeneration();
    await releaseWorkflowHold?.();
    if (repairService) {
      if (repairServiceStopped) await startEnabledInstalled(repairService, undefined);
      try { await managerViaDaemon({ paths: repairService }, { op: "managers-abort-restart" }); }
      catch (error) { if (!(error instanceof EndpointRefusal) || error.code !== "NOT_RUNNING") throw error; }
    }
    if (recoveryFence) await managerViaDaemon({ paths: daemonPaths() }, { op: "managers-abort-restart" });
  }
} };
registry.register(composed);
