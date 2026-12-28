import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { type FlagSpec, type ParsedArgs } from "@cotal-ai/core";
import {
  CommandFailure,
  isCommandFailure,
  jsonFlag,
  plainFlag,
  presentationOf,
  renderReport,
  writeResult,
  type OutputWarning,
  claimUpdateClosureAccess,
  withConnectorWrite,
  updateClosureOwner, withWindowsUpdateIdentity,
  homeCotalDir,
  readUpdateRecovery,
  readUpdateRecoveryState, isDamagedUpdateRecord, unverifiedUpdateRecord,
  isWaitingRestore, waitingRestore,
  clearUpdateRecovery,
  writeUpdateRecovery,
  readUpdateChoices,
  readUpdateSettings, automaticUpdateNoticeLine, readUpdateCheck,
  observeUpdateVersion,
  UPDATE_HOUR_MS,
  recordOperationContext,
  recordUpdateCompletion,
  countUnrecordedFailure,
  recordUpdateStartWait,
  updateStep,
  timeUpdatePart,
  withChildUpdateParts,
  withUpdateTiming,
  recordUpdateDeferral,
  recordUpdateReleaseHold,
  recordUpdateRefusal,
  recordUpdateReplacement,
  writeUpdateChoices, bindExtensionPeers, claimGlobalNpmUpdateLock,
  logicalExecutionEntry,
  loadExtensionsManifest,
  CorruptExtensionsManifestError,
  provenance,
  SEEDED_EXTENSIONS,
  type InstalledExtension,
  type UpdateRecovery,
  targetFlags,
  recoveryDisposition,
  liveUpdateClosureOwner,
  recoveryProcessStartToken,
  observeUnownedRecovery,
  UnreadableConnectorSelection,
} from "@cotal-ai/workspace";
import { reportEarlierFallback, updateCheckAttemptNotice } from "./update-fallback-notice.js";
import { desktopRuntimeRoot, desktopUpdateHost, updateDesktopApp, type DesktopUpdateHost } from "./update-desktop-app.js";
import { resumePublishedUpdate, retainUnusableRecovery } from "../lib/update-recovery-state.js";
import { keepRestorePending } from "../lib/update-restore-pending.js";
export { RestoreAdmissionPending } from "../lib/update-restore-pending.js";
import { readUpdatePending } from "../lib/update-pending.js";
import { checkSnapshotFolder, claimSnapshotLocks, lockSnapshotFolder, snapshotUpdateClosure, type SnapshotLocks, type UpdateSnapshot } from "../lib/update-snapshot.js";
import { assertConfigAncestorProtected, connectorBootstrapPending, connectorConfigPreflightFailure, manifestAccessReporter, prepareUpdateConnectorConfig, repairCurrentUpdateConnectorSelection, repairUpdateConnectorSelection, restoreUpdateManifestAccess } from "../lib/update-connector-config.js";
import { reclaimPreviousExtensionStages } from "../lib/extension-stage.js";
import { EXT_UPDATE_PARENT_ENV } from "./ext.js";
import { collectUpdateCaches } from "./update-caches.js";
import { packageInstall, updateThroughSystemUpdater, workerAbsent, type PackageInstall } from "./update-linux-package.js";
import { repairOwnedModes } from "./update-modes.js";
import { reconcileOfflineSkew, repairOfflineExtensions } from "./update-offline.js";
import { claimExtensionUpdatePass } from "../lib/ext-mutation.js";
import { selfArgv } from "../lib/self-exec.js";
import { repairInstallModes } from "../lib/install-umask.js";
import { cliVersion, installedCliVersion } from "../lib/version.js";
import { runSeed, compareSemver, seedInstallationCurrent, assertReadableSeedState, readSeedRepairRefusal } from "../seed/reconcile.js";
import { operatorInstallDiffers, operatorUpdateSpec, reconcilesOperatorExtension } from "../seed/verify.js";
import { cliPackageRoot, entryScript, seedWriterKind } from "../seed/paths.js";
import { refreshClientInstalls, refreshConnectorInstalls } from "./setup.js";
import { reportWithoutConnectorReconciliation } from "./setup-current-connectors.js";
import { recordTelemetryFailure } from "../telemetry.js";
import { withPrintedUpdateFailure } from "./update-failure-line.js";
import { failUpdate, stagedRefusalReason } from "./update-failure-note.js";
import { c } from "../ui.js";
import { refreshOwnedCompletions } from "../lib/completion-install.js";
import { onFlag } from "../lib/control.js";
import { ownStdoutErrors } from "../lib/stdout-owner.js";
import {
  type CommandResult,
  STRICT_SEMVER,
  installedUpdatePrefix,
  verifyGlobalEntry,
  runNpmAsync,
  runNpm,
  runProcess,
  runGlobalProcess,
  pinPosixGateIfNeeded,
  withPosixGateScratch,
  latestNotAvailable,
  failure, message, withPlainUpdateOutput,
} from "./update-process.js";
import {
  latestVersion,
  latestVersionCheckRemedy,
  latestVersionCheckWarning,
  handleLatestVersionFailure,
  reportConnectorAccessRestored, reportRestartAdmission,
  checkReleaseArchives,
  ReleaseNotAvailable,
  ReleaseDateExcluded,
  DependencyCheckInterrupted,
  ReleaseCheckTimedOut,
  ReleaseCheckStopUnconfirmed,
  DependencyCheckNoSpace,
  registryNetworkFailure,
  deferStagingFailure,
  offlineUpdateMessage,
  startRecoveryArchiveCheck,
  waitForReleasePreflight,
} from "./update-release.js";
import { admitReconciliation, refusal, reportRunningManagers } from "./update-continuity.js";
import { repairLocalSplitDelivery } from "./update-delivery-repair.js";
import { cutoverLocalLegacyManagers, hasEligibleLocalLegacyCutover } from "./update-legacy-cutover-live.js";
import { preflightDetail, recordUpdateStop, standingUpdateRefusal, takeStandingStop, updateCheckRefusal, updateStopReason } from "./update-refusal-record.js";
import { reportSkillsUpdate } from "./update-skills-notice.js";
export { hasUnreadMappedUpdateManager, isStoppedLocalMesh, reportRunningManagers, readUpdateManagerContinuity, readManagerContinuity, printLegacyReport } from "./update-continuity.js";

export { parseNpmVersion, installedUpdatePrefix, verifyGlobalEntry } from "./update-process.js";
export { UpdateStepTimeout } from "./update-failure-note.js";
export { localUpdateManagers } from "../lib/update-managers.js";
export { UpdateCensusRefusal } from "../lib/update-census-refusal.js";
export { managerPin as updateManagerPin } from "../lib/manager-choice.js";

const UPDATE_TARGET_ENV = "COTAL_UPDATE_TARGET_VERSION";
const UPDATE_PARENT_ENV = "COTAL_UPDATE_PARENT";
/** Set by a parent that waits for the installed daemon generation after its reconcile child and prints
 *  the wait line. A child prints the line itself unless its parent set this: a parent from before this
 *  marker never waits there, so the line would be lost. */
export const UPDATE_PARENT_WAITS_ENV = "COTAL_UPDATE_PARENT_WAITS";

export const updateFlags: readonly FlagSpec[] = [
  { name: "auto", type: "boolean", description: "show automatic updates, or set them with --auto off|on" },
  { name: "notify", type: "boolean", description: "show update notices, or set them with --notify off|on" },
  { name: "self", type: "boolean", description: "install the validated latest cotal-ai globally, then reconcile through it" },
  { name: "stop-agents", type: "boolean", description: "stop agents this computer cannot preserve, then continue the update" },
  { name: "check", type: "boolean", description: "read version availability and the recorded extension inventory; install and restart nothing" },
  { ...jsonFlag, description: "structured output for --check, --auto or --notify only" }, plainFlag,
  ...targetFlags,
  onFlag,
];

export interface ExecutionReplacement {
  readonly entry: string;
  readonly journal: string;
  preflight(target: Record<string, unknown>): Promise<void>;
  publish(): void;
  restore(): void;
  verify(version: string): void;
  verifyPublished?(version: string): boolean;
  /** Remove a retained target that was never published. */
  discard?(): void;
  /** Complete retained publication bookkeeping after successful reconciliation. */
  complete?(): void;
}

export interface UpdateRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly pid: number;
  readonly parentPid: number;
  readonly nodePath: string;
  now?(): number;
  sleep?(milliseconds: number): Promise<void>;
  recoveryOwnerStart?(pid: number): string | undefined;
  /** Check the execution destination and return true if its directory permissions were repaired. */
  preflightExecution?(): boolean | void;
  executionGlobalRoot?(): string;
  /** Preserve the selected execution binding while hardening installer-owned modes. */
  repairInstallModes?(root: string, onError?: (error: NodeJS.ErrnoException) => void): number;
  /** Prepare a complete retained target under the held global root lock, without publication. */
  prepareExecution?(version: string, root: string): Promise<ExecutionReplacement>;
  /** Reopen only a journal already validated against this logical installation. */
  recoverExecution?(journal: string): ExecutionReplacement;
  version(): string;
  /** Read package consistency only, without refreshing external harness integrations. */
  isCurrent?(): boolean;
  canDeferConnectorBootstrap?(): boolean;
  reconcile(selfUpdate: boolean): Promise<void>;
  /** Preserve native custody of an authenticated automatic update child before reconciliation. */
  adoptUpdateChild?(): Promise<boolean | void>;
  /** The native updater can survive its daemon's restart and verify automatic activation. */
  automaticGenerationWait?: boolean;
  /** Bring what connectors installed in their harnesses to this release; report each completed refresh, and return the
   *  refreshes that deferred, which change nothing and never fail the update. */
  refreshConnectors(report: (line: string) => void, selfUpdate: boolean): Promise<void | { deferred?: readonly { message: string }[] }>;
  /** Bring the entries client setup wrote in ACP clients to this release, once the operator
   *  extensions that provide them are current. Return completed refreshes and report individual failures. */
  refreshClients(onFailure?: (problem: string, error?: unknown) => void): Promise<readonly string[]>;
  reportRunningManager(target: Record<string, unknown>): Promise<"none" | "legacy">;
  /** Whether a registered same-home local legacy Manager is eligible for CLI boundary-hold cutover. */
  hasEligibleLegacyCutover?(target: Record<string, unknown>): Promise<boolean>;
  /** Cut over eligible local legacy Managers after connector seeding has completed. */
  cutoverLegacyManagers?(target: Record<string, unknown>, targetVersion: string): Promise<{ ok: boolean; userLines?: readonly string[] }>;
  /** Put the delivery record of a local root an earlier release left split back on the daemon that
   *  serves it. It runs whether or not a cut ran, and its outcome does not change the update's. */
  repairSplitDelivery?(target: Record<string, unknown>): Promise<{ userLines?: readonly string[] }>;
  /** Authenticate and retain an installed same-version repair before its connector writes. */
  prepareReconciliation?(target: Record<string, unknown>): Promise<void>;
  /** Wait for the replacement, or return why native daemon activation remains incomplete. */
  waitForInstalledGeneration?(version: string, verifyOnly?: boolean): Promise<string | void>;
  finishDeferredActivation?(version: string): void;
  /** Explain whether the machine daemon can act on the saved automatic-update preference. */
  automaticUpdateAdvice(): Promise<string | undefined>;
  extensions(): readonly InstalledExtension[];
  /** Why a first-party extension still needs its reinstall at `generation`, or undefined once it is kept. */
  verifyExtension(entry: InstalledExtension, generation: string): string | undefined;
  claimUpdatePass(): () => void;
  preparedRestart?(): boolean;
  /** Reserve empty hosted Manager admission after continuity checks, before replacement. */
  prepareReplacement?(): Promise<() => Promise<void>>;
  /** Validate recorded local service ownership before replacing packages or reconciling connectors. */
  preflightReplacement?(): Promise<void>;
  claimGlobalUpdate(root: string, onWait?: () => void): () => void;
  /** Read the selected global package again after acquiring its update reservation. */
  globalVersion?(root: string): string | undefined;
  verifyUpdatedEntry?(root: string, version: string): string;
  selfArgv(): string[];
  /** Whether this CLI runs from a source checkout, where `--self` installs a separate global copy. */
  checkout(): boolean;
  /** The verified prefix of an installed POSIX npm CLI, absent for a checkout or local/npx copy. */
  installPrefix(): string | undefined;
  npm(args: string[], inherit?: boolean): CommandResult;
  npmAsync(args: string[], cache?: string, stopOnSignal?: boolean, stop?: AbortSignal): Promise<CommandResult>;
  /** How long one npm call of the release archive check may run, for a metadata read and for a group of archives. Absent means the
   *  module's own limits; only a test sets them. */
  archiveViewLimitMs?: number;
  archiveCacheLimitMs?: number;
  spawn(file: string, args: string[], env: NodeJS.ProcessEnv, inherit?: boolean): CommandResult;
  spawnGlobal(
    root: string,
    operation: "install" | "reconcile",
    file: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    inherit?: boolean,
    windowsVerbatimArguments?: boolean,
    staging?: string,
  ): Promise<CommandResult>;
  verifyGlobalEntry(root: string, expectedVersion: string): string;
  out(message: string): void;
  err(message: string): void;
  stdout(message: string): void;
  stderr(message: string): void;
  /** The offline latest-version check selected no release, so there is nothing to activate. */
  onOfflineVersionCheckSkipped?(): void;
  /** Set when a manual version-changing update has already waited for the installed generation. */
  generationWaited?: boolean;
  /** The version the machine daemon runs now, null when no service is set up, or undefined when it does not answer. Read after the
   *  desktop app reports an install. */
  desktopServiceVersion?(): Promise<string | null | undefined>;
  /** Replaces parts of the desktop app's update host; only a test sets it. */
  desktopApp?: Partial<DesktopUpdateHost>;
  collectCompletedConnectorSets?(verifiedVersion: string): Promise<void>;
}
export { installedCliVersion, repairInstallModes };
export const updateRuntime: UpdateRuntime = {
  env: process.env,
  pid: process.pid,
  parentPid: process.ppid,
  nodePath: process.execPath,
  version: cliVersion,
  canDeferConnectorBootstrap: connectorBootstrapPending,
  isCurrent: () => {
    if (process.platform !== "linux") return false;
    if (!seedInstallationCurrent()) return false;
    try {
      const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map(entry => entry.pkg));
      return updateRuntime.extensions().filter(entry => reconcilesOperatorExtension(entry, cliVersion()) && !builtIns.has(entry.pkg))
        .every(entry => operatorInstallDiffers(entry, cliVersion()) === undefined);
    } catch { return false; }
  },
  preflightReplacement: async () => { assertReadableSeedState(); },
  refreshConnectors: async (report, selfUpdate) => ({ deferred: (await refreshConnectorInstalls(report, selfUpdate)).deferred }),
  refreshClients: refreshClientInstalls,
  reconcile: async (selfUpdate) => {
    await runSeed({ verify: true }, selfUpdate);
    const completion = refreshOwnedCompletions();
    if (completion.changed.length || completion.preserved.length) process.stdout.write(`${renderReport({ sections: [
      { title: "Owned shell completion", blocks: [
        { kind: "fields", rows: [["Changed files", String(completion.changed.length)], ["Preserved integrations", String(completion.preserved.length)]] },
        { kind: "lines", lines: [...completion.preserved.map((entry) => ({ text: `${entry.shell}: ${entry.reason}`, tone: "waiting" as const })), { text: "Startup files were not rewritten. Run `cotal completion` to inspect local integration.", tone: "hint" }] },
      ] },
    ] }, "rich", process.stdout)}\n`);
  },
  reportRunningManager: (target) => reportRunningManagers(target),
  hasEligibleLegacyCutover: hasEligibleLocalLegacyCutover,
  cutoverLegacyManagers: cutoverLocalLegacyManagers,
  repairSplitDelivery: repairLocalSplitDelivery,
  automaticUpdateAdvice: async () => "Automatic installation requires the machine daemon service. Run `cotal daemon install`, then inspect `cotal daemon status`.",
  extensions: () => loadExtensionsManifest().extensions,
  verifyExtension: verifyCurrentExtension,
  claimUpdatePass: () => claimExtensionUpdatePass(),
  claimGlobalUpdate: (root, onWait) => claimGlobalNpmUpdateLock(root, { waitMs: 10 * 60_000, renew: true, onWait }),
  globalVersion: (root) => {
    const path = join(root, "cotal-ai", "package.json");
    if (!existsSync(path)) return undefined;
    const meta = JSON.parse(readFileSync(path, "utf8")) as { name?: string; version?: string };
    if (meta.name !== "cotal-ai" || !meta.version || !STRICT_SEMVER.test(meta.version)) throw new Error("the installed global cotal-ai version is invalid");
    return meta.version;
  },
  selfArgv,
  checkout: () => seedWriterKind() === "checkout",
  installPrefix: () => {
    const logical = logicalExecutionEntry();
    return installedUpdatePrefix(logical ? dirname(dirname(logical)) : cliPackageRoot(), logical ?? entryScript());
  },
  npm: runNpm,
  npmAsync: runNpmAsync,
  spawn: runProcess,
  spawnGlobal: runGlobalProcess,
  verifyGlobalEntry,
  out: console.log,
  err: console.error,
  stdout: (message) => void process.stdout.write(message),
  stderr: (message) => void process.stderr.write(message),
};

export async function update(args: ParsedArgs, rt: UpdateRuntime = updateRuntime): Promise<void> {
  const packaged = args.values.self === true || args.values.check === true ? packageInstall() : undefined;
  validateUpdateArguments(args, packaged);
  if (args.values.auto || args.values.notify) {
    const key = args.values.auto ? "auto" : "notify";
    const value = args.positionals[0];
    const before = readUpdateChoices();
    const written = value === undefined ? undefined : writeUpdateChoices(key === "auto" ? { auto: value === "on" } : { notify: value === "on" });
    const recoveredBackup = written?.backup;
    const recoveredLine = recoveredBackup && `Damaged update settings were copied to ${recoveredBackup}. Each choice Cotal could not read stays off until you set it.`;
    if (recoveredLine && !args.values.json) rt.err(recoveredLine);
    const settings = written?.settings ?? readUpdateSettings();
    const disabledByEnv = rt.env.COTAL_NO_UPDATE_CHECK === "1";
    const desktop = key === "auto" && existsSync(join(cliPackageRoot(), "desktop-runtime.json"));
    // On macOS and Windows the app reads this same choice. A Linux package keeps its own.
    const shared = desktop && (rt.desktopApp?.platform ?? process.platform) !== "linux";
    const advice = shared ? "Cotal Desktop uses this choice for its own updates." : desktop
      ? "On Linux, Cotal Desktop doesn't use this choice. Turn automatic updates on or off in the app's Settings."
      : key === "auto" && settings.auto && ["linux", "darwin", "win32"].includes(process.platform) && !disabledByEnv
        ? await rt.automaticUpdateAdvice()
        : undefined;
    const line = `${key === "auto" ? "Automatic updates" : "Update notices"}: ${settings[key] ? "on" : "off"}${disabledByEnv ? " (disabled by COTAL_NO_UPDATE_CHECK=1)" : ""}`;
    if (!args.values.json && !args.values.plain) {
      rt.out(line);
      if (advice) rt.out(advice);
      return;
    }
    const file = join(homeCotalDir(), "update-settings.json");
    const warnings: OutputWarning[] = recoveredBackup && recoveredLine
      ? [{ code: "SETTINGS_RECOVERED", target: { file, backup: recoveredBackup }, message: recoveredLine }]
      : [];
    const noOp = value !== undefined && recoveredBackup === undefined && before[key] === settings[key];
    writeResult(presentationOf(args.values), {
      command: "update",
      target: null,
      result: { kind: "update-preference", preference: key, enabled: settings[key], effective: !disabledByEnv && (!desktop || shared) && settings[key], disabledByEnv, advice: advice ?? null, file },
      warnings,
      noOp,
    }, () => ({ sections: [{ blocks: [{ kind: "lines", lines: advice ? [line, advice] : [line] }] }] }));
    return;
  }
  // One package decision for the whole run: a positively identified Linux package with its worker goes to its system updater, and
  // every other app runtime, a package without its worker included, keeps the app's own update or its refusal.
  const desktopRoot = args.values.self === true && packaged?.kind !== "package" ? desktopRuntimeRoot() : undefined;
  const run = () => withPlainUpdateOutput(args.values.plain === true && args.values.check !== true, rt.env, () => desktopRoot ? updateDesktopRuntime(args, rt, desktopRoot) : updateWithScratch(args, rt, packaged));
  if (args.values.check === true) return run();
  const binding = childBinding(rt).kind;
  return withPrintedUpdateFailure(rt, () => binding === "bound" ? withChildUpdateParts(run) : binding !== "none" ? run() : withUpdateTiming(run));
}
/** The app runs its own update. This runs outside the scratch folder: the app inherits this process's temporary-folder variables,
 *  and a Windows installer can still be using what it staged there after this command has returned and removed the scratch. */
async function updateDesktopRuntime(args: ParsedArgs, rt: UpdateRuntime, root: string): Promise<void> {
  const serviceVersion = rt.desktopServiceVersion;
  const host = desktopUpdateHost(root, { ...(serviceVersion ? { serviceVersion: () => serviceVersion() } : {}), ...rt.desktopApp, out: line => rt.out(line) });
  const releaseOutput = ownStdoutErrors(() => {});
  try { await withWindowsUpdateIdentity(() => updateDesktopApp(host, Boolean(args.values["stop-agents"]))); }
  finally { releaseOutput(); }
}
async function updateWithScratch(args: ParsedArgs, rt: UpdateRuntime, packaged: PackageInstall | undefined): Promise<void> {
  let scratch: string | undefined;
  const failures: string[] = [];
  for (const parent of new Set([tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"]), homedir()])) {
    try { scratch = mkdtempSync(join(parent, "cotal-update-")); break; }
    catch (error) { failures.push(message(error)); }
  }
  if (!scratch) throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `cannot create a private temporary directory for the update: ${failures.join("; ")}; no changes were made`, {
    native: { outcome: "not-executed" }, remedy: "set TMPDIR to an existing writable folder, then run the update again",
  });
  const environments = [...new Set([process.env, rt.env])];
  const previous = environments.map(env => ({ env, values: { TMPDIR: env.TMPDIR, TMP: env.TMP, TEMP: env.TEMP } }));
  const releaseOutput = args.values.check === true ? undefined : ownStdoutErrors(() => {});
  const countFailure = args.values.self === true && args.values.check !== true && childBinding(rt).kind === "none" ? countUnrecordedFailure() : () => {};
  let continuation: string | undefined;
  let thrown = true, stop: unknown;
  takeStandingStop();
  try {
    for (const env of environments) Object.assign(env, { TMPDIR: scratch, TMP: scratch, TEMP: scratch });
    continuation = await withPosixGateScratch(scratch, () => args.values.self === true ? withWindowsUpdateIdentity(() => updateInstallation(args, rt, packaged)) : updateInstallation(args, rt, packaged));
    thrown = false;
  } catch (error) {
    stop = error;
    throw error;
  } finally {
    const marked = takeStandingStop();
    countFailure(thrown || Boolean(process.exitCode), thrown ? standingUpdateRefusal(stop) : marked !== undefined, marked ?? (thrown ? updateCheckRefusal("update preflight", stop) : undefined));
    for (const { env, values } of previous) for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    if (process.platform === "win32" || !readdirSync(scratch).some(name => /^cotal-release-check-[a-zA-Z0-9]{6}$/.test(name)))
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
    releaseOutput?.();
  }
  if (continuation) {
    // The restored release inherits the plain environment and may not accept the flag.
    const result = rt.spawn(rt.nodePath, [continuation, "update", ...(args.values.plain ? args.raw.filter(word => word !== "--plain") : args.raw)], rt.env, true);
    if (result.error) throw new Error(`cannot continue the update through the restored installation: ${result.error}`);
    if (result.status !== 0) process.exitCode = result.status ?? 1;
    rt.generationWaited = true;
  }
  if (args.values.self === true && !process.exitCode && childBinding(rt).kind === "none") collectUpdateCaches(dirname(scratch));
}

function reportConfigProtectionFailure(rt: UpdateRuntime, version: string, error: unknown): void {
  failUpdate(rt, "config folder protection", c.red(`✗ config folder protection: ${refusal(error)}`));
  recordUpdateStop(version, `config folder protection: ${preflightDetail(error)}`, error, "config folder protection");
  if (isCommandFailure(error)) recordOperationContext({ reportedFailure: { outcome: error.outcome, code: error.code } });
}

/** Probe before the ordinary preflight can change modes or recover a promotion in the old copy. */
async function repairAutomaticInventory(): Promise<boolean> {
  try { loadExtensionsManifest(); return false; }
  catch (error) { if (!(error instanceof CorruptExtensionsManifestError)) return false; }
  const recovery = readUpdateRecoveryState();
  if (recovery.kind === "valid") return false;
  if (isDamagedUpdateRecord(recovery)) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", unverifiedUpdateRecord);
  try {
    assertConfigAncestorProtected();
    await runSeed({ repair: true, repairOnSeparateCopy: true }, true);
    return true;
  } catch (error) {
    throw new CommandFailure("refused", "SCHEMA_INVALID", `Automatic extensions inventory repair: ${refusal(error)}`);
  }
}

async function updateInstallation(args: ParsedArgs, rt: UpdateRuntime, packaged: PackageInstall | undefined): Promise<string | undefined> {
  if (packaged?.kind === "package") {
    await updateThroughSystemUpdater(rt, args.values.check === true ? "check" : "self", packaged.worker, presentationOf(args.values));
    return;
  }
  if (packaged?.kind === "worker-absent" && args.values.self === true) throw workerAbsent();
  if (args.values.check === true) { await checkUpdate(args, rt); return; }
  let connectorSelection: UnreadableConnectorSelection | undefined;
  let preflightChanged = false;
  let inventoryRepaired = false;
  let permissionsRestored = false;
  let promotionRecovered = false, hadUpdateRecovery = false;
  if (args.values.self === true) {
    if (rt.env.COTAL_AUTO_UPDATE === "1" && childBinding(rt).kind === "none" && rt.env.COTAL_UPDATE_LINUX_RESTORE_ONLY !== "1") {
      preflightChanged = inventoryRepaired = await repairAutomaticInventory();
    }
    const reportManifestAccess = manifestAccessReporter(line => { preflightChanged = true; rt.out(line); });
    try { if (rt.preflightExecution?.() === true) preflightChanged = true; }
    catch (error) {
      if (isCommandFailure(error)) throw error;
      const refusal = `This installation cannot update itself from this account: ${message(error)}; ${inventoryRepaired ? "the damaged extensions list was repaired and nothing else was changed" : "no changes were made"}`;
      if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateRefusal(rt.version(), refusal);
      throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", refusal, {
        native: { outcome: "not-executed" },
      });
    }
    try {
      promotionRecovered = prepareUpdateConnectorConfig(Boolean(rt.prepareExecution), () => { preflightChanged = true; }, () => { permissionsRestored = true; }, reportManifestAccess);
    } catch (error) {
      if (error instanceof UnreadableConnectorSelection) connectorSelection = error;
      else {
        const failure = connectorConfigPreflightFailure(error, preflightChanged);
        recordUpdateStop(rt.version(), `connector configuration preflight: ${preflightDetail(failure)}`, failure, "connector configuration preflight");
        throw failure;
      }
    }
    if (!connectorSelection) try { restoreUpdateManifestAccess(Boolean(rt.prepareExecution), reportManifestAccess); }
    catch (error) {
      if (error instanceof UnreadableConnectorSelection) connectorSelection = error;
      else {
        rt.err(c.red(`✗ ${refusal(error)}`));
        if (isCommandFailure(error)) recordOperationContext({ reportedFailure: { outcome: error.outcome, code: error.code } });
        else if (error instanceof CorruptExtensionsManifestError)
          recordTelemetryFailure("refused", "SCHEMA_INVALID", "the extensions inventory could not be validated before self-update");
        process.exitCode = 1;
        return;
      }
    }
  }
  const restored = await recoverInterruptedUpdate(rt, false, targetArgv(args.values), () => { hadUpdateRecovery = true; });
  if (rt.env.COTAL_UPDATE_LINUX_RESTORE_ONLY === "1" && rt.env.COTAL_UPDATE_LINUX_UNIT !== undefined) return;
  if (restored && (args.values.self !== true || restored.resumed)) return;
  if (restored && restored.version !== rt.version()) return restored.entry;
  // A folder above the config folder is not one this command repairs. Refuse it before the mode
  // repair and before seeding, so a refusal writes nothing and does not replace the binary.
  try {
    assertConfigAncestorProtected();
  } catch (e) {
    reportConfigProtectionFailure(rt, rt.version(), e);
    process.exitCode = 1;
    return;
  }
  // Removing group and other write from Cotal's install and config folder changes nothing a running
  // manager reads, so their modes are repaired before the continuity check rather than only when the
  // reconcile is allowed to run.
  if (!(args.values.self === true && rt.prepareExecution) && repairOwnedModes(rt)) preflightChanged = true;
  if (childBinding(rt).kind === "none") reclaimPreviousExtensionStages();
  const code = await executeUpdate(Boolean(args.values.self), rt, args.values, restored ? undefined : connectorSelection, preflightChanged, promotionRecovered, permissionsRestored, hadUpdateRecovery, inventoryRepaired);
  if (code !== 0) process.exitCode = code;
  else if (args.values.self !== true && childBinding(rt).kind !== "bound") {
    clearUpdateRecovery();
    recordUpdateCompletion(rt.version(), "manual update reconciled", true);
  }
}
/** Whether recovery of `record` resumes a published update, which the update's own installation reservation guards. */
function resumesPublishedUpdate(rt: UpdateRuntime, record: UpdateRecovery, action: string, startup: boolean): boolean {
  return !startup && rt.env.COTAL_UPDATE_LINUX_UNIT === undefined && (action === "restore" || action === "retire") && !!record.execution && record.target === rt.version() && (record.phase === "replacing" || record.phase === "verified-ready");
}

/** Whether recovery of `record` takes npm's global update lock, as the checks under the closure lock decide it. */
function recoveryClaimsGlobal(rt: UpdateRuntime, record: UpdateRecovery, action: string, startup: boolean): boolean {
  if (resumesPublishedUpdate(rt, record, action, startup)) return true;
  return action === "restore" && record.owner !== undefined && !(startup && record.phase === "paused");
}

/** The npm global root a recovery of `record` reserves, or undefined when it cannot be identified. */
function recoveryGlobalRoot(rt: UpdateRuntime, record: UpdateRecovery): string | undefined {
  const prefix = rt.installPrefix();
  const selected = record.execution && rt.executionGlobalRoot ? { status: 0, stdout: rt.executionGlobalRoot(), stderr: "" } : rt.npm(["root", "-g", ...(prefix ? ["--prefix", prefix] : [])]);
  const root = selected.stdout.trim();
  return selected.status !== 0 || !isAbsolute(root) || /[\r\n]/.test(root) ? undefined : root;
}

const NEEDS_GLOBAL = Symbol("recovery needs npm's global update lock first");

/** Resume an abandoned replacement before a command or daemon can activate its closure. npm's global update lock is taken before the
 *  closure lock, as every other updater takes them. The lock is claimed here only for a recovery that will use it, judged from the
 *  record as read now; if the record read under the closure lock needs the lock and it is not held for that record's root, the closure
 *  lock is released and the recovery starts over with the global lock first. */
export async function recoverInterruptedUpdate(rt: UpdateRuntime = updateRuntime, startup = false, flags: string[] = [], onRecovery?: () => void): Promise<{ entry: string; version: string; resumed?: true } | undefined> {
  if (childBinding(rt).kind === "bound") return;
  const observed = readUpdateRecovery();
  if (!observed) return;
  onRecovery?.();
  if (startup) {
    // A restarted daemon must answer the updater that still owns the closure. It may only
    // observe that live transaction here, never compete with it for restoration authority.
    if (liveUpdateClosureOwner(observed, rt.recoveryOwnerStart ?? recoveryProcessStartToken)) return;
  }
  const first = recoveryDisposition(observed, rt.now?.() ?? Date.now(), rt.recoveryOwnerStart ?? recoveryProcessStartToken).action;
  let claim = recoveryClaimsGlobal(rt, observed, first, startup);
  for (let attempt = 0; ; attempt++) {
    const current = readUpdateRecovery();
    if (!current) return;
    const root = claim ? recoveryGlobalRoot(rt, current) : undefined;
    if (claim && !root) throw new Error("cannot identify interrupted update installation");
    if (attempt === 3) throw new Error("the interrupted update record changed while its installation was being reserved; run `cotal update --self` again");
    const releaseGlobal = root ? rt.claimGlobalUpdate(root) : undefined;
    try {
      const done = await recoverUnderClosure(rt, startup, flags, root);
      if (done !== NEEDS_GLOBAL) return done;
    } finally { releaseGlobal?.(); }
    claim = true;
  }
}

async function recoverUnderClosure(rt: UpdateRuntime, startup: boolean, flags: string[], heldRoot: string | undefined): Promise<{ entry: string; version: string; resumed?: true } | undefined | typeof NEEDS_GLOBAL> {
  const release = claimUpdateClosureAccess(true);
  try {
    const record = readUpdateRecovery();
    if (!record) return;
    const now = rt.now?.() ?? Date.now();
    let decision = recoveryDisposition(record, now, rt.recoveryOwnerStart ?? recoveryProcessStartToken);
    if (decision.action === "wait") {
      try { observeUnownedRecovery(now); }
      catch (error) { throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${decision.instruction} Cannot save the first observation: ${message(error)}`, { remedy: "correct access to the Cotal home, then run `cotal update --self`" }); }
      decision = recoveryDisposition(record, now, rt.recoveryOwnerStart ?? recoveryProcessStartToken);
    }
    // The record read under the closure lock decides what is needed. If it needs the global lock and this attempt did not take it,
    // leave before the record is changed, and the caller takes the global lock first. The only write before this point is the
    // recovery observation, which is the same write when the recovery starts over.
    if (recoveryClaimsGlobal(rt, record, decision.action, startup) && heldRoot === undefined) return NEEDS_GLOBAL;
    if (resumesPublishedUpdate(rt, record, decision.action, startup)) return await resumePublishedUpdate(rt, record, flags, heldRoot, decision.action === "retire" ? now : undefined);
    if (decision.action === "retire") {
      let retained;
      try { retained = retainUnusableRecovery(record, now, startup); }
      catch (error) { throw new CommandFailure("refused", "CONFLICT", `${decision.instruction} Retention could not complete: ${message(error)}`, { remedy: "inspect the recovery records and retained folders in the Cotal home, correct access, then run `cotal update --self`" }); }
      rt.out(`Retained unusable interrupted-update records in ${retained}; continuing the update.`);
      return;
    }
    if (startup && (decision.action === "wait" || decision.action === "active" || decision.action === "restore" && record.phase === "paused")) return;
    if (decision.action !== "restore") throw new CommandFailure("refused", decision.action === "active" ? "LIFECYCLE_BLOCKED" : decision.action === "wait" ? "CONFLICT" : "DEPENDENCY_UNAVAILABLE", decision.instruction, { native: { code: decision.action === "active" ? "UPDATE_RECOVERY_OWNER_ACTIVE" : decision.action === "wait" ? "UPDATE_RECOVERY_OBSERVATION_WAIT" : "UPDATE_RECOVERY_INSPECTION_FAILED" }, ...(decision.action === "active" ? {} : { remedy: "follow the recovery instruction above, then run `cotal update --self`" }) });
    if (!record.owner) return;
    return await withPosixGateScratch(undefined, async () => {
      let locks: SnapshotLocks | undefined;
      let claiming = false;
      try {
        if (!record.snapshot) throw new Error("interrupted update has no closure snapshot");
        const folder = checkSnapshotFolder(record.snapshot);
        // A process of the failed update may still hold the seed lock and the extension writer. They are taken before the record is
        // rewritten, and a claim that gives up leaves the record as it was.
        claiming = true;
        locks = lockSnapshotFolder(folder);
        claiming = false;
        pinPosixGateIfNeeded(rt.env);
        writeUpdateRecovery({ ...record, owner: updateClosureOwner(), phase: "restoring" });
      const snapshot = snapshotUpdateClosure(locks);
      const completedRollback = !record.execution && !startup && record.phase === "paused" && record.installed === record.previous
        && record.renames !== undefined && record.renames.length > 0 && record.renames.every(entry => entry.done);
      const prefix = rt.installPrefix();
      // The root was identified, and its global lock taken, before the closure lock, from the record as it was then. A record that now
      // names another root is not recovered under this lock.
      const root = heldRoot ?? "";
      if (recoveryGlobalRoot(rt, record) !== root) throw new Error("the interrupted update record changed while its installation was being reserved");
      let releaseAdmission: (() => Promise<void>) | undefined;
      try {
        if (completedRollback) {
          const version = rt.version();
          const entry = rt.verifyGlobalEntry(root, version);
          if (realpathSync(entry) !== realpathSync(entryScript())) throw new Error("paused repair must run from the verified installed CLI");
          snapshot.restore();
          const env = { ...rt.env, [UPDATE_TARGET_ENV]: version, [UPDATE_PARENT_ENV]: String(rt.pid), ...(!startup && rt.env.COTAL_AUTO_UPDATE !== "1" ? { [UPDATE_PARENT_WAITS_ENV]: "1" } : {}) };
          const reconciled = await rt.spawnGlobal(root, "reconcile", rt.nodePath, [entry, "update"], env, true);
          if (reconciled.status !== 0) throw new Error(failure(reconciled));
          if (!startup && rt.env.COTAL_AUTO_UPDATE !== "1") {
            const currentRecovery = readUpdateRecovery();
            if (currentRecovery && currentRecovery.phase !== "verified-ready") writeUpdateRecovery({ ...currentRecovery, installed: version, phase: "verified-ready" });
            await rt.waitForInstalledGeneration?.(version);
          }
          snapshot.discard();
          clearUpdateRecovery();
          recordUpdateCompletion(version, `repaired paused installation at ${version}`, true);
          rt.out(`Repaired the paused installation with cotal-ai@${version}; the machine service and its hosted Managers were verified.`);
          return { entry, version };
        }
        let entry: string;
        let recoveredExecution: ExecutionReplacement | undefined;
        if (record.execution) {
          if (!rt.recoverExecution) throw new Error("this binary cannot recover a staged execution transaction; rerun its installer");
          const execution = recoveredExecution = rt.recoverExecution(record.execution);
          execution.restore();
          execution.verify(record.previous);
          entry = execution.entry;
        } else {
          await checkReleaseArchives(record.previous, rt);
          const installed = await rt.spawnGlobal(root, "install", "npm", ["install", "-g", ...(prefix ? ["--prefix", prefix] : []), `cotal-ai@${record.previous}`], rt.env, true);
          if (installed.status !== 0) throw new Error(failure(installed));
          entry = rt.verifyGlobalEntry(root, record.previous);
        }
        snapshot.restore();
        if (!startup && isWaitingRestore(record) && rt.prepareReplacement) {
          releaseAdmission = await rt.prepareReplacement();
          const recovery = readUpdateRecovery();
          if (!recovery) throw new Error("update recovery journal is missing");
          writeUpdateRecovery({ ...recovery, preparedRestart: rt.preparedRestart?.() ?? false });
        }
        const env = { ...rt.env, [UPDATE_TARGET_ENV]: record.previous, [UPDATE_PARENT_ENV]: String(rt.pid), ...(!startup && rt.env.COTAL_AUTO_UPDATE !== "1" ? { [UPDATE_PARENT_WAITS_ENV]: "1" } : {}) };
        const reconciled = await rt.spawnGlobal(root, "reconcile", rt.nodePath, [entry, "update"], env, !isWaitingRestore(record));
        if (reconciled.stderr) rt.stderr(reconciled.stderr);
        if (reconciled.stdout) rt.stdout(reconciled.stdout);
        if (reconciled.status !== 0) throw new Error(failure(reconciled));
        if (!startup && (rt.env.COTAL_AUTO_UPDATE !== "1" || isWaitingRestore(record))) {
          const currentRecovery = readUpdateRecovery();
          if (currentRecovery && currentRecovery.phase !== "verified-ready") writeUpdateRecovery({ ...currentRecovery, installed: record.previous, phase: "verified-ready" });
          await rt.waitForInstalledGeneration?.(record.previous, isWaitingRestore(record) && rt.env.COTAL_AUTO_UPDATE === "1");
        }
        snapshot.discard();
        clearUpdateRecovery();
        recoveredExecution?.complete?.();
        if (isWaitingRestore(record)) recordUpdateCompletion(record.target, `update failed; restored and reconciled ${record.previous}`, false);
        rt.out(`Restored cotal-ai@${record.previous} after an interrupted update.`);
        return { entry, version: record.previous, ...(isWaitingRestore(record) ? { resumed: true } as const : {}) };
      } finally { await releaseAdmission?.(); }
      } catch (error) {
        if (claiming) throw error;
        if (keepRestorePending(error, record.previous)) throw new CommandFailure("failed", "OPERATION_FAILED", waitingRestore);
        const recovery = readUpdateRecovery();
        if (recovery) writeUpdateRecovery({ ...recovery, phase: "paused", reason: `interrupted update restore failed: ${message(error)}` });
        throw error;
      } finally { locks?.release(); }
    });
  } finally { release(); }
}

/** Check mode is installation metadata only; target and mutation inputs are never ignored. */
export function validateUpdateArguments(args: ParsedArgs, packaged?: PackageInstall): void {
  presentationOf(args.values);
  if (args.values["stop-agents"] && args.values.self !== true) throw new CommandFailure("refused", "USAGE_INVALID", "--stop-agents requires `cotal update --self`");
  if (args.values.auto || args.values.notify) {
    if (args.values.auto && args.values.notify || args.values.self || args.values.check || args.values.space || args.values.server || args.values.creds || args.values.on !== undefined || args.positionals.length > 1 || args.positionals.some(value => value !== "on" && value !== "off"))
      throw new CommandFailure("refused", "USAGE_INVALID", "use `cotal update --auto [off|on]` or `cotal update --notify [off|on]` without other update flags");
    return;
  }
  if (args.positionals.length) throw new CommandFailure("refused", "USAGE_INVALID", "off or on requires --auto or --notify");
  if (args.values.check === true) {
    if (args.values.self || args.values.space !== undefined || args.values.server !== undefined || args.values.creds !== undefined || args.values.on !== undefined)
      throw new CommandFailure("refused", "USAGE_INVALID", "update --check reads this installation and takes no --self, mesh selection or --on");
  } else if (args.values.json && !(args.values.self === true && (packaged ?? packageInstall()).kind === "package"))
    throw new CommandFailure("refused", "UNSUPPORTED", "`--json` is only available with `--check`, `--auto` or `--notify`. Use `--plain` for update progress.");
}

function checkUpdate(args: ParsedArgs, rt: UpdateRuntime): void {
  const current = rt.version();
  const warnings: OutputWarning[] = [];
  let extensions: { package: string; version: string; firstParty: boolean; matchesCli: boolean | null }[] | null;
  try {
    extensions = rt.extensions().map((entry) => {
      if (!entry || typeof entry.pkg !== "string" || typeof entry.version !== "string" || !STRICT_SEMVER.test(entry.version)) throw new Error("invalid extension version entry");
      const firstParty = entry.pkg.startsWith("@cotal-ai/");
      return { package: entry.pkg, version: entry.version, firstParty, matchesCli: firstParty ? entry.version === current : null };
    });
  } catch {
    extensions = null;
    warnings.push({ code: "EXTENSION_INVENTORY_UNREADABLE", target: null, message: "The extension inventory could not be read. It was not repaired or treated as empty." });
  }
  const latest = latestVersion(rt);
  if (!latest.ok) warnings.push(latestVersionCheckWarning(latest));
  const comparison = latest.ok ? compareSemver(latest.version, current) : null;
  let reconciliation: ReturnType<typeof readUpdatePending>
    | { kind: "seed"; instruction: string }
    | { kind: "unreadable"; source: "seed"; error: string; instruction: string } = readUpdatePending(current);
  if (reconciliation.kind === "none" || reconciliation.kind === "version-mismatch") {
    try {
      const refusal = readSeedRepairRefusal(current);
      if (refusal) reconciliation = { kind: "seed", instruction: refusal.message };
    } catch (error) {
      reconciliation = { kind: "unreadable", source: "seed", error: refusal(error), instruction: "Run `cotal ext seed --repair` to reconcile the connectors." };
    }
  }
  if (reconciliation.kind === "unreadable") {
    const missing = reconciliation.source === "manifest" && reconciliation.error === "the extensions inventory is missing";
    if (missing) extensions = null;
    warnings.push({ code: missing ? "EXTENSION_INVENTORY_UNREADABLE" : "RECONCILIATION_UNREADABLE", target: null, message: missing ? `The extension inventory could not be read: ${reconciliation.error}. It was not repaired or treated as empty.` : reconciliation.source === "receipt" ? reconciliation.error : `Reconciliation state could not be read: ${reconciliation.error}` });
  }
  if (reconciliation.kind === "seed") warnings.push({ code: "OPERATION_PARTIAL", target: null, message: reconciliation.instruction });
  const nextHidden = reconciliation.kind === "unreadable" && reconciliation.source !== "seed";
  const automaticUpdate = updateCheckAttemptNotice(current, latest.ok ? latest.version : readUpdateCheck()?.latest, existsSync(join(cliPackageRoot(), "desktop-runtime.json")), rt.env);
  const result = { kind: "update-check", reconciliation, current, latest: latest.ok ? latest.version : null, updateAvailable: comparison === null ? null : comparison > 0, ...(automaticUpdate ? { automaticUpdate } : {}), extensions, scope: "registry version and recorded installation versions", installationChanged: false, processesRestarted: false };
  writeResult(presentationOf(args.values), {
    command: "update", target: null, result, warnings,
    ...(warnings.length ? { completeness: "partial" as const, partial: {
      message: reconciliation.kind === "seed" ? "Connector seeding needs reconciliation." : "Some update information could not be established.",
      remedy: reconciliation.kind === "seed" || reconciliation.kind === "unreadable" && reconciliation.source !== "receipt" ? reconciliation.instruction : latestVersionCheckRemedy(latest, extensions !== null && reconciliation.kind !== "unreadable"),
    } } : {}),
  }, (r) => ({ sections: [
    // The warning already says it for a record that cannot be verified, so its section would print the sentence a second time.
    ...(r.reconciliation.kind === "none" || r.reconciliation.kind === "unreadable" && r.reconciliation.source === "receipt" ? [] : [{ title: "Reconciliation", blocks: [{ kind: "lines" as const, lines: [r.reconciliation.instruction] }] }]),
    { title: "Update availability", blocks: [{ kind: "fields", rows: [["Running CLI", r.current], ["Registry latest", r.latest ?? "not established"], ["CLI update", r.updateAvailable === null ? { text: "unknown", tone: "waiting" } : r.updateAvailable ? { text: "available", tone: "waiting" } : comparison === 0 ? "matches latest tag" : "running version is ahead of latest tag"]] }] },
    ...(r.automaticUpdate ? [{ title: "Automatic update", blocks: [{ kind: "lines" as const, lines: [automaticUpdateNoticeLine(r.automaticUpdate, false)] }] }] : []),
    { title: "Recorded extensions", blocks: [r.extensions === null ? { kind: "lines", lines: [{ text: "Inventory unavailable. No repair was attempted.", tone: "waiting" }] } : r.extensions.length ? { kind: "table", columns: [{ key: "package", label: "Package" }, { key: "version", label: "Recorded version" }, { key: "state", label: "Generation" }], rows: r.extensions.map((entry) => ({ package: entry.package, version: entry.version, state: !entry.firstParty ? { text: "third party", tone: "hint" } : entry.matchesCli ? { text: "matches running CLI", tone: "ok" } : { text: "differs from running CLI", tone: "waiting" } })) } : { kind: "lines", lines: ["No extensions in the recorded inventory."] }, { kind: "lines", lines: [{ text: "Version records only. Package contents, signatures and running processes were not checked. No installation was reconciled or restarted.", tone: "hint" }] }] },
    ...(nextHidden ? [] : [{ title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: "cotal update", description: "Reconcile the current generation through the existing guarded updater" }, ...(r.updateAvailable ? [{ command: "cotal update --self", description: rt.checkout() ? "Install the verified latest CLI as a separate global copy and reconcile through it; this checkout does not change" : "Install the verified latest CLI and reconcile its generation" }] : []), { command: "cotal status", description: "Inspect this machine and its selected space" }] }] }]),
  ] }));
}
/** Injectable command body: production keeps one process seam; the smoke covers every decision branch. */
export async function executeUpdate(self: boolean, rt: UpdateRuntime = updateRuntime, target: Record<string, unknown> = {}, unreadableSelection?: UnreadableConnectorSelection, preflightChanged = false, promotionRecovered = false, permissionsRestored = false, hadUpdateRecovery = false, inventoryRepaired = false): Promise<number> {
  const current = rt.version();
  const child = childBinding(rt);
  if (child.kind === "invalid") {
    failUpdate(rt, "invalid global update child binding", c.red(`✗ invalid global update child binding: ${child.reason}; refusing to mutate extensions`));
    return 1;
  }
  if (child.kind === "bound") {
    if (self) recordUpdateStartWait(current);
    if (current !== child.target) {
      failUpdate(rt, "global update child is cotal-ai", c.red(`✗ global update child is cotal-ai ${current}, expected ${child.target}; refusing to mutate extensions`));
      return 1;
    }
    let independent = false;
    try { independent = await rt.adoptUpdateChild?.() === true; }
    catch (error) {
      failUpdate(rt, "automatic update custody", c.red(`✗ automatic update custody: ${refusal(error)}; package replacement already occurred; reconciliation was not started and the parent may retry or restore`));
      return 1;
    }
    // A parent that journals its transaction holds the daemon on the old generation until this
    // reconcile is verified. An older parent wrote no journal, and its daemon restarts as soon as
    // the package changes, so continuity is only answerable after that restart has settled.
    const journaled = readUpdateRecovery() !== undefined;
    if (journaled) {
      const result = await reconcileCurrent(current, rt, target, (ok) => ok ? 0 : 1, true);
      if (result !== 0) return result;
      // Only a child whose native custody survived the service boundary can verify activation.
      // Other automatic helpers retain their existing post-exit activation path.
      if (rt.env.COTAL_AUTO_UPDATE === "1" && !independent) return reportSkillsUpdate(rt, current, 0);
    }
    try {
      const recovery = readUpdateRecovery();
      if (recovery) writeUpdateRecovery({ ...recovery, installed: current, phase: "verified-ready" });
      await rt.waitForInstalledGeneration?.(current);
    } catch (error) {
      failUpdate(rt, "installed daemon generation", c.red(`✗ installed daemon generation: ${refusal(error)}`));
      return 1;
    }
    return reportSkillsUpdate(rt, current, journaled ? 0 : await reconcileCurrent(current, rt, target, (ok) => ok ? 0 : 1, true));
  }

  if (self) {
    updateStep("latest");
    const latest = latestVersion(rt);
    updateStep();
    if (!latest.ok) return handleLatestVersionFailure(latest, current, rt, offlineUpdateMessage(preflightChanged), promotionRecovered, permissionsRestored,
      rt.env.COTAL_AUTO_UPDATE === "1" || unreadableSelection ? undefined : skewed => skewed
        ? reconcileOfflineSkew(current, rt, () => admitReconciliation(current, rt, target))
        : repairOfflineExtensions(current, rt, () => admitReconciliation(current, rt, target)));
    const upgrading = compareSemver(latest.version, current) > 0;
    if (rt.env.COTAL_AUTO_UPDATE === "1") {
      // The live npm lookup can select a different version from the one the daemon held.
      const next = await observeUpdateVersion(latest.version) + UPDATE_HOUR_MS;
      if (upgrading && Date.now() < next) {
        reportConnectorAccessRestored(rt, permissionsRestored);
        recordUpdateReleaseHold(latest.version, next);
        return 0;
      }
      recordUpdateStartWait(upgrading ? latest.version : current);
    }
    if (upgrading) {
      reportConnectorAccessRestored(rt, permissionsRestored);
      reportEarlierFallback(latest.version, rt);
      const code = await withPosixGateScratch(undefined, () => upgradeAndReconcile(latest.version, current, rt, target, preflightChanged, !permissionsRestored));
      if (code === 0 && rt.env.COTAL_AUTO_UPDATE !== "1") rt.generationWaited = true;
      return code;
    }
    if (rt.prepareExecution) repairOwnedModes(rt);
    if (unreadableSelection) {
      const repaired = repairCurrentUpdateConnectorSelection(Boolean(rt.prepareExecution), unreadableSelection, line => rt.err(line), () => { permissionsRestored = true; });
      reportConnectorAccessRestored(rt, permissionsRestored);
      rt.out(repaired ? "No newer CLI version." : "No newer CLI version. No connector reconciliation was run.");
      reportVersion(current, latest.version, rt, false);
      return 0;
    }
    reportConnectorAccessRestored(rt, permissionsRestored);
    if (await reportWithoutConnectorReconciliation(current, rt, target, hadUpdateRecovery || promotionRecovered, inventoryRepaired)) {
      if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateCompletion(current, inventoryRepaired ? "connectors reconciled" : "up to date", true);
      reportVersion(current, latest.version, rt, inventoryRepaired);
      return 0;
    }

    return reconcileCurrent(current, rt, target, (reconciled, deferred) => {
      if (rt.env.COTAL_AUTO_UPDATE === "1") {
        if (reconciled) recordUpdateCompletion(current, `updated to ${current}`, true);
        else if (!deferred) {
          recordUpdateReplacement(current);
          recordUpdateCompletion(current, `reconciliation failed at ${current}`, false);
        }
      } else if (reconciled && rt === updateRuntime) {
        recordUpdateCompletion(current, `updated to ${current}`, true);
      }
      reportVersion(current, latest.version, rt, reconciled);
      return reconciled ? 0 : 1;
    }, true);
  }

  return reconcileCurrent(current, rt, target, (reconciled, _deferred, passLatest) => {
    const latest = passLatest ?? latestVersion(rt);
    reportVersion(current, latest.ok ? latest.version : undefined, rt, reconciled);
    return reconciled ? 0 : 1;
  });
}

async function reconcileCurrent(
  current: string, rt: UpdateRuntime, target: Record<string, unknown>,
  finish: (reconciled: boolean, deferred?: boolean, latest?: ReturnType<typeof latestVersion>) => number, selfUpdate = false,
): Promise<number> {
  updateStep("reconcile");
  if (!await admitReconciliation(current, rt, target)) return finish(false, true);

  rt.out(c.bold("Built-in connectors and extensions"));
  try {
    await timeUpdatePart("reconcile-seed", () => rt.reconcile(selfUpdate));
  } catch (e) {
    failUpdate(rt, "connector and extension reconciliation", c.red(`✗ connector and extension reconciliation: ${refusal(e)}`));
    if (e instanceof Error && (e.cause === "unreachable" || e.cause === "timeout"))
      rt.err("Restore npm registry access, then run `cotal update` again.");
    if (isCommandFailure(e)) recordOperationContext({ reportedFailure: { outcome: e.outcome, code: e.code } });
    else recordTelemetryFailure("failed", "OPERATION_FAILED", "could not reconcile built-in connectors and extensions");
    return finish(false);
  }
  const windows = process.platform === "win32";
  let extensionsCurrent: boolean;
  if (windows) {
    // Replay before refreshing integrations, which imports connectors and pins their root.
    try { if (!await replayWindowsExtensions(rt, current)) return finish(false); }
    catch (e) {
      failUpdate(rt, "could not complete the extension update pass", c.red(`✗ could not complete the extension update pass: ${message(e)}`));
      return finish(false);
    }
  }
  try {
    rt.out("Refreshing connector integrations");
    const refreshStarted = Date.now();
    const pass = await timeUpdatePart("reconcile-refresh", () => rt.refreshConnectors((line) => rt.out(c.green(`✓ ${line}`)), selfUpdate));
    const deferred = pass?.deferred ?? [];
    // A deferral changed nothing, so the pass is not reported as refreshed; the update still succeeds.
    for (const deferral of deferred) rt.out(c.yellow(deferral.message));
    if (deferred.length) rt.out(c.yellow("Connector refresh incomplete."));
    else rt.out(`✓ connector integrations refreshed (${((Date.now() - refreshStarted) / 1000).toFixed(1)} s)`);
  } catch (e) {
    failUpdate(rt, "connector installs", c.red(`✗ connector installs: ${message(e)}`));
    if (isCommandFailure(e)) recordOperationContext({ reportedFailure: { outcome: e.outcome, code: e.code } });
    else recordTelemetryFailure("failed", "OPERATION_FAILED", "could not refresh connector integrations");
    return finish(false);
  }

  if (windows) {
    reportManagedPiUpdate(rt);
    const latest = selfUpdate ? undefined : latestVersion(rt);
    return finish(await refreshClients(rt), false, latest);
  }
  let releaseMutation: () => void;
  let latest: ReturnType<typeof latestVersion> | undefined;
  try {
    releaseMutation = rt.claimUpdatePass();
  } catch (e) {
    failUpdate(rt, "could not reserve the extension update pass", c.red(`✗ could not reserve the extension update pass: ${message(e)}`));
    recordTelemetryFailure("failed", "OPERATION_FAILED", "the extension update pass could not be reserved");
    return finish(false);
  }
  try {
    extensionsCurrent = await timeUpdatePart("reconcile-replay", () => updateOperatorExtensions(rt, current));
    if (extensionsCurrent) reportManagedPiUpdate(rt);
    if (!selfUpdate) latest = latestVersion(rt);
  } finally {
    releaseMutation();
  }
  let cutoverOk = true;
  if (extensionsCurrent && rt.cutoverLegacyManagers) {
    const eligible = rt.hasEligibleLegacyCutover ? await rt.hasEligibleLegacyCutover(target) : true;
    if (eligible) {
      const cutover = await rt.cutoverLegacyManagers(target, current);
      for (const line of cutover.userLines ?? []) rt.out(line);
      cutoverOk = cutover.ok;
    }
  }
  // WHERE THE SPLIT-DELIVERY REPAIR RUNS, decided here and nowhere else. Its own step over the
  // same local roots, because the state it repairs outlives the cut that made it and the cut does
  // not run again. It never decides the update's outcome.
  //
  // Not on the `--self` returns above that find nothing newer and reconcile nothing. Those say so.
  // A `--self` run that does reach this pass runs the repair like any other, and that includes the
  // background updater when it has something to install or reconcile.
  //
  // Not on Windows, which returns above this. The state is made by the legacy Manager cutover, and
  // that call has sat below the Windows return since the cutover was added in 468a21cd, which is
  // later than the return itself (2a5e1d94), so no version ran the cut on Windows and no folder
  // there holds the state.
  if (extensionsCurrent && rt.repairSplitDelivery) {
    const repair = await rt.repairSplitDelivery(target);
    for (const line of repair.userLines ?? []) rt.out(line);
  }
  return finish(extensionsCurrent && cutoverOk && await refreshClients(rt), false, latest);
}

function reportManagedPiUpdate(rt: UpdateRuntime): void {
  if (rt.env.COTAL_AUTO_UPDATE !== "1") rt.out("Cotal updates the managed pi connector and the extension installed by `cotal setup`. If you copied the standalone pi extension yourself, wait for the update to succeed, then reinstall `@cotal-ai/pi` at the version shown by `cotal --version` and repeat the copy. See https://docs.cotal.ai/docs/connect-more-apps/#load-the-extension-into-your-own-host");
}

async function replayWindowsExtensions(rt: UpdateRuntime, current: string): Promise<boolean> {
  const incomplete = new Error("operator extension replay did not finish");
  try {
    return await withConnectorWrite(async () => {
      const release = rt.claimUpdatePass();
      try {
        if (!await timeUpdatePart("reconcile-replay", () => updateOperatorExtensions(rt, current))) throw incomplete;
        return true;
      } finally { release(); }
    });
  } catch (error) {
    if (error === incomplete) return false;
    throw error;
  }
}

/** Point the ACP clients' Cotal entries at this Cotal. A client provider
 *  ships in an operator extension, so this runs once the pass has made them current, and after the
 *  pass is released, because loading a provider takes the extension lock the pass holds. */
async function refreshClients(rt: UpdateRuntime): Promise<boolean> {
  const failures: unknown[] = [];
  const failed = (problem: string, error?: unknown) => { failures.push(error); failUpdate(rt, "client integrations", c.red(`✗ client integrations: ${problem}`)); };
  try {
    const lines = await rt.refreshClients(failed);
    if (lines.length > 0) rt.out(c.bold("Client integrations"));
    for (const line of lines) rt.out(c.green(`✓ ${line}`));
  } catch (e) { failed(message(e), e); }
  const first = failures[0];
  if (isCommandFailure(first) && failures.every(e => isCommandFailure(e) && e.code === first.code && e.outcome === first.outcome))
    recordOperationContext({ reportedFailure: { outcome: first.outcome, code: first.code } });
  else if (failures.length > 0) recordTelemetryFailure("failed", "OPERATION_FAILED", "could not refresh client integrations");
  return failures.length === 0;
}

/** Bring every first-party operator extension to `current`, under the update pass the caller holds,
 *  and say whether all of them are. */
async function updateOperatorExtensions(rt: UpdateRuntime, current: string): Promise<boolean> {
  let ok = true;
  rt.out(c.bold("Operator extensions"));
  let entries: readonly InstalledExtension[];
  try {
    // Exclude every seeded built-in (the connectors AND the bundled web dashboard) — runSeed already
    // reconciled them from the bundled store; letting web fall through here reinstalls it from npm on
    // top of the seed, drops its seeded marker, and makes `cotal update` fail offline on a bundled pkg.
    const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map((e) => e.pkg));
    entries = rt.extensions().filter((entry) => !builtIns.has(entry.pkg));
  } catch (e) {
    failUpdate(rt, "could not read installed extensions", c.red(`✗ could not read installed extensions: ${message(e)}`));
    return false;
  }
  if (!entries.length) rt.out(c.dim("operator extensions: none installed"));
  for (const entry of entries) {
    const recordedSpec = typeof entry.spec === "string" ? ` (recorded spec: ${entry.spec})` : "";
    if (!reconcilesOperatorExtension(entry, current)) {
      rt.out(c.dim(`${entry.pkg}@${entry.version} - not auto-updated in v1${recordedSpec}`));
      continue;
    }
    let differs: string | undefined;
    try {
      differs = rt.verifyExtension(entry, current);
    } catch (e) {
      rt.err(c.red(`✗ ${entry.pkg}: ${message(e)}`));
      ok = false;
      continue;
    }
    if (differs === undefined) {
      rt.out(c.green(`✓ verified ${entry.pkg}@${current}`) + c.dim(` - current generation${recordedSpec}`));
      continue;
    }
    rt.err(c.dim(`${entry.pkg}: ${differs}; reinstalling`));
    const spec = operatorUpdateSpec(entry, current);
    const [bin, ...argv] = rt.selfArgv();
    const env: NodeJS.ProcessEnv = {
      ...rt.env,
      COTAL_SKIP_CONNECTOR_SEED: "1",
      [EXT_UPDATE_PARENT_ENV]: String(rt.pid),
    };
    delete env[UPDATE_TARGET_ENV];
    delete env[UPDATE_PARENT_ENV];
    delete env[UPDATE_PARENT_WAITS_ENV];
    const extensionStarted = Date.now();
    const result = rt.spawn(bin, [...argv, "ext", "__update-add", entry.pkg, spec], env);
    rt.out(`✓ extension ${entry.pkg} install finished (${((Date.now() - extensionStarted) / 1000).toFixed(1)} s)`);
    writeChildOutput(result);
    if (result.status !== 0) {
      rt.err(c.red(`✗ ${entry.pkg}: ${failure(result)}`));
      ok = false;
      if (result.status === null) {
        failUpdate(rt, "extension replay process ended abnormally", c.red("✗ extension replay process ended abnormally; refusing to start another package mutation"));
        break;
      }
      continue;
    }
    rt.out(c.green(`✓ ${entry.pkg}@${current}`) + c.dim(` - current generation${recordedSpec}`));
  }
  return ok;

  function writeChildOutput(result: CommandResult): void {
    if (result.stderr) rt.stderr(result.stderr);
    if (result.stdout) rt.stdout(result.stdout);
  }
}

/** Keep a first-party extension that npm's record in the prefix proves installed at `generation`,
 *  rebinding its shared peers to this binary's copies as its reinstall would; otherwise say why it
 *  still needs that reinstall. The update pass calls it under its own claim, so it needs no child. */
export function verifyCurrentExtension(entry: InstalledExtension, generation: string): string | undefined {
  const differs = operatorInstallDiffers(entry, generation);
  if (differs !== undefined) return differs;
  for (const link of bindExtensionPeers([entry.pkg], entry.pkg))
    provenance.wrote(`${link.peer} link (${link.owner} → this CLI's copy)`, link.destination);
  return undefined;
}

/** The refusal for a release archive check whose npm call ran out of time. Nothing was replaced, the automatic path records why, and the person is told to run the update again. */
function reportArchiveStop(error: ReleaseCheckTimedOut | ReleaseCheckStopUnconfirmed, targetVersion: string, rt: UpdateRuntime): number {
  recordUpdateDeferral(targetVersion, error instanceof ReleaseCheckTimedOut ? "release archive check timed out" : "npm process group could not be confirmed stopped");
  failUpdate(rt, error instanceof ReleaseCheckTimedOut ? "npm was still reading, so the release check was stopped" : "npm process group could not be confirmed stopped", c.red(`✗ ${message(error)}. No installed packages were replaced. Run \`cotal update --self\` again.`));
  return 1;
}

async function settleRecoveryArchives(recovery: ReturnType<typeof startRecoveryArchiveCheck> | undefined, targetVersion: string, rt: UpdateRuntime): Promise<number | undefined> {
  try { await recovery?.settle(); }
  catch (error) {
    if (error instanceof ReleaseCheckStopUnconfirmed) return reportArchiveStop(error, targetVersion, rt);
    throw error;
  }
}

async function upgradeAndReconcile(targetVersion: string, current: string, rt: UpdateRuntime, target: Record<string, unknown>, preflightChanged: boolean, reportSelectionAccess = true): Promise<number> {
  try { await rt.preflightReplacement?.(); }
  catch (error) {
    recordUpdateStop(targetVersion, "installed daemon preflight refused", error, "installed daemon preflight");
    failUpdate(rt, "installed daemon preflight", c.red(`✗ installed daemon preflight: ${refusal(error)}`));
    return 1;
  }
  try {
    if (!rt.prepareExecution && await rt.reportRunningManager(target) === "legacy") { recordUpdateDeferral(targetVersion, "waiting for agents to stop"); return 1; }
  } catch (e) {
    if (isCommandFailure(e) && e.native?.code === "GENERATION_PENDING") return reportRestartAdmission(e, targetVersion, rt); recordUpdateStop(targetVersion, updateStopReason("the running Manager check", e), e, "the running Manager check");
    failUpdate(rt, "running manager continuity check", c.red(`✗ running manager continuity check: ${refusal(e)}`));
    return 1;
  }

  let repairedSelection = false, selectionAccessRestored = false;
  let recovery: ReturnType<typeof startRecoveryArchiveCheck> | undefined;
  updateStep("archives"); const releaseChecksStarted = Date.now();
  try {
    pinPosixGateIfNeeded(rt.env);
    // In-place rollback downloads the previous release. Staged rollback retains its complete graph.
    recovery = rt.prepareExecution ? undefined : startRecoveryArchiveCheck(current, rt);
    const release = await waitForReleasePreflight(targetVersion, current, rt, () => {
      try {
        repairedSelection = repairUpdateConnectorSelection(Boolean(rt.prepareExecution), line => rt.err(line), () => { selectionAccessRestored = true; });
        if (reportSelectionAccess && selectionAccessRestored) { reportConnectorAccessRestored(rt, true); reportSelectionAccess = false; }
        return true;
      } catch (error) {
        recordUpdateStop(targetVersion, `connector configuration preflight: ${preflightDetail(error)}`, error, "connector configuration preflight");
        failUpdate(rt, "Cannot prepare the Cotal connector configuration", `Cannot prepare the Cotal connector configuration: ${message(error)}. No CLI update was staged.`);
        return false;
      }
    });
    if (release !== "ready") return release === "deferred" ? 0 : 1;
    if (recovery) {
      updateStep("archives"); rt.out(`Checking cotal-ai@${current} recovery archives`);
      await recovery.wait();
    }
    updateStep(); rt.out(`✓ release archives checked (${((Date.now() - releaseChecksStarted) / 1000).toFixed(1)} s)`);
  } catch (e) {
    if (e instanceof DependencyCheckInterrupted) {
      recordUpdateDeferral(targetVersion, message(e));
      failUpdate(rt, "npm dependency check was terminated", c.red(`✗ ${message(e)}. No installed packages were replaced. Run \`cotal update --self\` again.`));
      return 1;
    }
    if (e instanceof ReleaseCheckTimedOut || e instanceof ReleaseCheckStopUnconfirmed) return reportArchiveStop(e, targetVersion, rt);
    if (e instanceof DependencyCheckNoSpace) {
      recordUpdateDeferral(targetVersion, "temporary filesystem is out of space", true);
      rt.err(c.red(`✗ ${message(e)}. No global install was attempted. Free space on the temporary filesystem, then run \`cotal update --self\` again.`));
      return 1;
    }
    if (e instanceof ReleaseDateExcluded) {
      recordUpdateDeferral(targetVersion, "npm date filter excludes the release", true);
      rt.err(c.red(`✗ ${message(e)}. No global install was attempted.`));
      return 1;
    }
    if (registryNetworkFailure(e)) {
      recordUpdateDeferral(targetVersion, "waiting for registry access", true);
      rt.out(offlineUpdateMessage(preflightChanged || repairedSelection));
      return 0;
    }
    recordUpdateDeferral(targetVersion, "waiting for registry or extension closure availability", true);
    failUpdate(rt, "cotal-ai update preflight failed", c.red(`✗ cotal-ai@${targetVersion} update preflight failed: ${message(e)}. No global install was attempted. ${e instanceof ReleaseNotAvailable ? "The release is still reaching the registry; run `cotal update --self` again in a few minutes." : "Correct the reported failure, then run `cotal update --self` again."}`));
    return 1;
  } finally { const status = await settleRecoveryArchives(recovery, targetVersion, rt); if (status !== undefined) return status; }

  let prefix: string | undefined;
  try {
    prefix = rt.installPrefix();
    if (prefix && process.platform !== "win32") {
      for (const [key, value] of Object.entries(rt.env)) {
        if (key.toLowerCase() === "npm_config_prefix" && value && realpathSync(value) !== prefix)
          throw new Error("npm's configured prefix differs from the invoked cotal install; run its installer launcher or correct npm_config_prefix");
      }
    }
  } catch (e) {
    failUpdate(rt, "could not establish the invoked install prefix", c.red(`✗ could not establish the invoked install prefix: ${message(e)}`));
    return 1;
  }
  const prefixArgs = prefix ? ["--prefix", prefix] : [];
  const rootResult = rt.executionGlobalRoot ? { status: 0, stdout: rt.executionGlobalRoot(), stderr: "" } : rt.npm(["root", "-g", ...prefixArgs]);
  if (rootResult.status !== 0) {
    recordTelemetryFailure("failed", "OPERATION_FAILED", "npm could not resolve the global installation directory");
    failUpdate(rt, "could not resolve npm's global root before install", c.red(`✗ could not resolve npm's global root before install: ${failure(rootResult)}`));
    return 1;
  }
  const root = rootResult.stdout.trim();
  if (!isAbsolute(root) || /[\r\n]/.test(root)) {
    recordTelemetryFailure("failed", "OPERATION_FAILED", "npm returned an invalid global installation directory");
    failUpdate(rt, "npm returned an invalid global root", c.red(`✗ npm returned an invalid global root: ${JSON.stringify(rootResult.stdout)}`));
    return 1;
  }

  if (prefix) {
    try {
      if (realpathSync(root) !== realpathSync(join(prefix, ...(process.platform === "win32" ? [] : ["lib"]), "node_modules")))
        throw new Error("npm's global root does not match the invoked install prefix");
    } catch (e) {
      failUpdate(rt, "could not verify npm's selected global root", c.red(`✗ could not verify npm's selected global root: ${message(e)}`));
      return 1;
    }
  }

  // Seeding writes under the config folder after this install. An ancestor outside that folder,
  // such as a group-writable XDG config parent, is not repaired and still refuses. Check it now,
  // before npm replaces the binary, so a refusal leaves the installed generation unchanged.
  try {
    assertConfigAncestorProtected();
  } catch (e) {
    reportConfigProtectionFailure(rt, targetVersion, e);
    return 1;
  }

  let releaseGlobal: () => void;
  try {
    releaseGlobal = rt.claimGlobalUpdate(root, () => rt.out("Waiting for another updater to release npm's global root"));
  } catch (e) {
    failUpdate(rt, "could not reserve npm's global root for update", c.red(`✗ could not reserve npm's global root for update: ${message(e)}`));
    return 1;
  }

  // Another updater may have finished while this process still has the old generation loaded.
  // Re-enter through its verified installation instead of replacing it or rolling back to stale code.
  try {
    const installed = rt.globalVersion?.(root);
    if (installed && compareSemver(installed, current) > 0 && compareSemver(installed, targetVersion) >= 0) {
      const entry = (rt.verifyUpdatedEntry ?? rt.verifyGlobalEntry)(root, installed);
      releaseGlobal();
      rt.out(`Another update installed cotal-ai@${installed}; rechecking the installed CLI`);
      const child = rt.spawn(rt.nodePath, [entry, "update", "--self", ...targetArgv(target), ...(target["stop-agents"] === true ? ["--stop-agents"] : [])], rt.env, true);
      if (child.stderr) rt.stderr(child.stderr);
      if (child.stdout) rt.stdout(child.stdout);
      return child.status ?? 1;
    }
  } catch (error) {
    releaseGlobal();
    failUpdate(rt, "could not recheck the installed global CLI", `could not recheck the installed global CLI: ${message(error)}`);
    return 1;
  }

  let interrupted = 0, hangup = false;
  const interrupt = (code: number): void => {
    if (interrupted) return;
    interrupted = code;
    rt.err(c.yellow("Interrupt received; finishing installation and reconciliation before exiting."));
  };
  const onInt = (): void => interrupt(130), onTerm = (): void => interrupt(143);
  const onHup = (): void => { hangup = true; interrupted ||= 129; };
  const releaseOutput = ownStdoutErrors(() => {});
  process.on("SIGHUP", onHup);
  let execution: ExecutionReplacement | undefined, releaseAdmission: (() => Promise<void>) | undefined;
  let releaseClosure: (() => void) | undefined, snapshot: UpdateSnapshot;
  let stagedExecution = false;
  try {
  if (rt.prepareExecution) {
    stagedExecution = true;
    const prepareStarted = Date.now();
    try {
      rt.out(c.bold("cotal-ai binary"));
      rt.out(c.dim(`installing cotal-ai@${targetVersion} beside the running version; this ${current} process stays loaded until the new version is verified`));
      execution = await rt.prepareExecution(targetVersion, root);
      if (hangup) { execution.discard?.(); return 129; }
      updateStep("stage-preinstall"); await execution.preflight(target);
      if (hangup) { execution.discard?.(); return 129; }
      updateStep("stage-manager"); if (await rt.reportRunningManager(target) === "legacy") throw new Error("running Manager requires a restart that cannot preserve its agents");
      if (hangup) { execution.discard?.(); return 129; }
      rt.out(`✓ new version installed and verified (${((Date.now() - prepareStarted) / 1000).toFixed(1)} s)`);
    } catch (error) {
      try { execution?.discard?.(); } catch { /* an unpublished copy left behind selects nothing */ }
      if (hangup) return 129;
      if (!execution && deferStagingFailure(error, targetVersion, rt, preflightChanged || repairedSelection)) return 0;
      recordUpdateStop(targetVersion, `staged pre-install check refused: ${preflightDetail(error)}`, error, "staged pre-install check");
      failUpdate(rt, stagedRefusalReason(error), `staged pre-install check refused: ${message(error)}; no installed packages were replaced`);
      return 1;
    }
  }
  if (hangup) { execution?.discard?.(); return 129; }
  try {
    updateStep("replacement-prep"); releaseAdmission = await rt.prepareReplacement?.();
  } catch (error) {
    try { execution?.discard?.(); } catch { /* an unpublished copy left behind selects nothing */ }
    if (hangup) return 129;
    return reportRestartAdmission(error, targetVersion, rt);
  }
  if (hangup) { execution?.discard?.(); return 129; }
  updateStep("snapshot"); const snapshotStarted = Date.now();
  try {
    releaseClosure = claimUpdateClosureAccess();
    rt.out("Saving update recovery snapshot");
    snapshot = snapshotUpdateClosure(claimSnapshotLocks());
    rt.out(`✓ recovery snapshot saved (${((Date.now() - snapshotStarted) / 1000).toFixed(1)} s)`);
  } catch (error) {
    try { execution?.discard?.(); } catch { /* an unpublished copy left behind selects nothing */ }
    if (hangup) return 129;
    recordUpdateStop(targetVersion, `update snapshot refused: ${preflightDetail(error)}`, error, "update snapshot");
    failUpdate(rt, "update snapshot refused", `update snapshot refused: ${message(error)}`);
    return 1;
  }
  if (hangup) { snapshot.discard(); execution?.discard?.(); return 129; }
  // npm replaces the live package tree. Keep custody until it and the verified reconcile
  // finish, even when the terminal sends Ctrl-C during that replacement.
  process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
  if (execution) rt.out(`Switching to cotal-ai@${targetVersion}`);
  else {
    rt.out(c.bold("cotal-ai binary"));
    rt.out(c.dim(`installing cotal-ai@${targetVersion} into npm's global installation; this ${current} process remains loaded until the verified global copy takes over`));
  }
  recordUpdateReplacement(targetVersion);
  writeUpdateRecovery({ previous: current, target: targetVersion, installed: current, phase: "replacing", reason: "global replacement in progress", owner: updateClosureOwner(), preparedRestart: rt.preparedRestart?.() ?? false, snapshot: snapshot.path, ...(execution ? { execution: execution.journal } : {}) });
  const npmInstall = ["install", "-g", ...prefixArgs, `cotal-ai@${targetVersion}`, "--json", "--fetch-retries=2", "--fetch-retry-mintimeout=1000", "--fetch-retry-maxtimeout=2000", "--fetch-timeout=15000"];
  updateStep("install"); const installStarted = Date.now();
  const installed: CommandResult = execution ? (() => {
    execution.publish();
    return { status: 0, stdout: "", stderr: "" };
  })() : await rt.spawnGlobal(
    root,
    "install",
    "npm",
    npmInstall,
    rt.env,
    false,
  );
  if (!execution) rt.out(`✓ global package install finished (${((Date.now() - installStarted) / 1000).toFixed(1)} s)`);
  if (latestNotAvailable(installed, targetVersion)) {
    // npm resolves the requested version before reifying the global tree. This refusal
    // did not replace packages, so neither rollback nor a failed-attempt charge applies.
    snapshot.discard();
    clearUpdateRecovery();
    const reason = `cotal-ai@${targetVersion} is not available yet. The release is still arriving; the next update check will try it again. No packages were replaced.`;
    recordUpdateDeferral(targetVersion, reason, true, true);
    rt.out(reason);
    return interrupted;
  }
  if (hangup) return 129;
  if (installed.stderr) rt.stderr(installed.scrub?.(installed.stderr) ?? installed.stderr);
  if (installed.status !== 0) {
    failUpdate(rt, "global cotal-ai install failed", c.red(`✗ global cotal-ai@${targetVersion} install failed: ${failure(installed)}`));
    return await repairReplacement(`global install failed: ${failure(installed)}`);
  }
  rt.out("Verifying installed global entry");
  let entry: string;
  try {
    if (execution) { execution.verify(targetVersion); entry = execution.entry; }
    else entry = rt.verifyGlobalEntry(root, targetVersion);
  } catch (e) {
    failUpdate(rt, "installed global cotal-ai could not be verified", c.red(`✗ installed global cotal-ai could not be verified: ${message(e)}`));
    return await repairReplacement(`installed entry verification failed: ${message(e)}`);
  }
  const env: NodeJS.ProcessEnv = { ...rt.env, ...(prefix ? { npm_config_prefix: prefix } : {}), [UPDATE_TARGET_ENV]: targetVersion, [UPDATE_PARENT_ENV]: String(rt.pid), COTAL_UPDATE_PREVIOUS_VERSION: current, ...(rt.env.COTAL_AUTO_UPDATE !== "1" ? { [UPDATE_PARENT_WAITS_ENV]: "1" } : {}) };
  delete env[EXT_UPDATE_PARENT_ENV];
  if (hangup) return 129;
  rt.out(`Reconciling installed cotal-ai@${targetVersion}`);
  updateStep("reconcile"); const reconcileStarted = Date.now();
  const child = await rt.spawnGlobal(root, "reconcile", rt.nodePath, [entry, "update", ...targetArgv(target)], env, true);
  if (hangup) return 129;
  rt.out(`✓ installed reconciliation finished (${((Date.now() - reconcileStarted) / 1000).toFixed(1)} s)`);
  if (child.stderr) rt.stderr(child.stderr);
  if (child.stdout) rt.stdout(child.stdout);
  if (child.status !== 0) {
    failUpdate(rt, "cotal-ai installed globally, but its reconcile failed", c.red(`✗ cotal-ai@${targetVersion} installed globally, but its reconcile failed: ${failure(child)}`));
    return await repairReplacement(`reconcile failed: ${failure(child)}`, child.status ?? 1, readUpdateRecovery()?.phase === "verified-ready");
  }
  updateStep("activation"); let activationDeferred: string | void = undefined;
  if (rt.env.COTAL_AUTO_UPDATE !== "1" || rt.automaticGenerationWait) {
    try {
      const recovery = readUpdateRecovery();
      if (recovery && recovery.phase !== "verified-ready") writeUpdateRecovery({ ...recovery, installed: targetVersion, phase: "verified-ready" });
      activationDeferred = await rt.waitForInstalledGeneration?.(targetVersion);
    } catch (error) {
      if (hangup) return 129;
      failUpdate(rt, "installed daemon generation", c.red(`✗ installed daemon generation: ${refusal(error)}`));
      return await repairReplacement(`installed daemon generation: ${message(error)}`, 1, true);
    }
  }
  if (hangup) return 129;
  try { execution?.verify(targetVersion); }
  catch (error) { return await repairReplacement(`selected execution after reconciliation: ${message(error)}`, 1, true); }
  updateStep("cleanup"); rt.out("Removing completed update recovery snapshot");
  snapshot.discard();
  clearUpdateRecovery();
  recordUpdateCompletion(targetVersion, activationDeferred || `updated to ${targetVersion}`, !activationDeferred);
  execution?.complete?.();
  if (activationDeferred) {
    rt.err(activationDeferred);
    return interrupted || 1;
  }
  if (!interrupted) await rt.collectCompletedConnectorSets?.(targetVersion);
  if (stagedExecution) rt.out(c.green(`✓ cotal-ai@${targetVersion} in use and reconciled`));
  else rt.out(c.green(`✓ cotal-ai@${targetVersion} installed globally and reconciled`));
  return interrupted;

  async function reconcileVersion(version: string): Promise<boolean> {
    const verified = execution ? (execution.verify(version), version === targetVersion ? execution.entry : join(root, "cotal-ai", "dist/cotal.js")) : rt.verifyGlobalEntry(root, version);
    const repairEnv: NodeJS.ProcessEnv = { ...rt.env, ...(prefix ? { npm_config_prefix: prefix } : {}), [UPDATE_TARGET_ENV]: version, [UPDATE_PARENT_ENV]: String(rt.pid), ...(rt.env.COTAL_AUTO_UPDATE !== "1" ? { [UPDATE_PARENT_WAITS_ENV]: "1" } : {}) };
    delete repairEnv[EXT_UPDATE_PARENT_ENV];
    const result = await rt.spawnGlobal(root, "reconcile", rt.nodePath, [verified, "update", ...targetArgv(target)], repairEnv, true);
    if (result.stderr) rt.stderr(result.stderr);
    if (result.stdout) rt.stdout(result.stdout);
    if (result.status !== 0) return false;
    execution?.verify(version);
    if (rt.env.COTAL_AUTO_UPDATE !== "1" || rt.automaticGenerationWait) {
      const recovery = readUpdateRecovery();
      if (recovery && recovery.phase !== "verified-ready") writeUpdateRecovery({ ...recovery, installed: version, phase: "verified-ready" });
      await rt.waitForInstalledGeneration?.(version);
    }
    return true;
  }

  async function repairReplacement(reason: string, failureStatus = 1, skipTargetRetry = false): Promise<number> {
    updateStep("rollback"); if (hangup) return 129;
    if (!skipTargetRetry) {
      rt.err(c.yellow("Retrying reconciliation of the installed generation before rollback."));
      try {
        if (await reconcileVersion(targetVersion)) {
          snapshot.discard();
          clearUpdateRecovery();
          recordUpdateCompletion(targetVersion, `repaired and updated to ${targetVersion}`, true);
          execution?.complete?.();
          rt.out(c.green(`✓ cotal-ai@${targetVersion} repaired and reconciled`));
          return interrupted;
        }
      } catch (error) { rt.err(`reconcile retry: ${message(error)}`); }
    }
    if (hangup) return 129;
    rt.err(c.yellow(`Restoring verified cotal-ai@${current} through the global updater.`));
    try {
      const recovery = readUpdateRecovery();
      if (!recovery) throw new Error("update recovery journal is missing");
      writeUpdateRecovery({ ...recovery, phase: "restoring" });
      if (execution) {
        execution.restore();
      } else {
        await checkReleaseArchives(current, rt);
        if (hangup) return 129;
        const restored = await rt.spawnGlobal(root, "install", "npm", ["install", "-g", ...prefixArgs, `cotal-ai@${current}`], rt.env, true);
        if (restored.status !== 0) throw new Error(failure(restored));
        rt.verifyGlobalEntry(root, current);
      }
      if (hangup) return 129;
      snapshot.restore();
      if (execution) execution.verify(current);
      await releaseAdmission?.();
      releaseAdmission = await rt.prepareReplacement?.();
      const restoredRecovery = readUpdateRecovery();
      if (!restoredRecovery) throw new Error("update recovery journal is missing");
      writeUpdateRecovery({ ...restoredRecovery, preparedRestart: rt.preparedRestart?.() ?? false });
      if (hangup) return 129;
      if (!await reconcileVersion(current)) throw new Error("previous generation reconciliation failed");
      snapshot.discard();
      clearUpdateRecovery();
      recordUpdateCompletion(targetVersion, `update failed; restored and reconciled ${current}`, false);
      execution?.complete?.();
      rt.err(`Update failed; cotal-ai@${current} was restored and reconciled. Run \`cotal update --self\` to try again.`);
      return interrupted || failureStatus;
    } catch (error) {
      if (keepRestorePending(error, current)) { rt.err(waitingRestore); return interrupted || failureStatus; }
      let installedVersion = "unknown";
      try { installedVersion = JSON.parse(readFileSync(join(root, "cotal-ai", "package.json"), "utf8")).version ?? "unknown"; } catch { /* Report an unknown install instead of claiming the previous tree survived. */ }
      const detail = `${reason}; repair failed: ${message(error)}`;
      const recovery = readUpdateRecovery();
      if (recovery) writeUpdateRecovery({ ...recovery, previous: current, target: targetVersion, installed: installedVersion, phase: "paused", reason: detail });
      if (rt.env.COTAL_AUTO_UPDATE === "1") recordUpdateCompletion(targetVersion, detail, false);
      failUpdate(rt, "Update stopped", c.red(`✗ Update stopped: installed cotal-ai ${installedVersion}; ${detail}.${recovery ? " Automatic updates are paused." : " No recovery record was written."} Run \`cotal update --self\` to repair this installation.`));
      return interrupted || failureStatus;
    }
  }
  } finally {
    try {
      try { await releaseAdmission?.(); }
      finally { try { releaseClosure?.(); } finally { releaseGlobal(); } }
    } finally {
      process.off("SIGINT", onInt); process.off("SIGTERM", onTerm); process.off("SIGHUP", onHup);
      releaseOutput();
    }
  }
}

function targetArgv(target: Record<string, unknown>): string[] {
  const argv: string[] = [];
  for (const name of ["space", "server", "creds", "on"] as const) {
    const value = target[name];
    if (typeof value === "string") argv.push(`--${name}`, value);
  }
  return argv;
}

function reportVersion(current: string, latest: string | undefined, rt: UpdateRuntime, reconciled: boolean): void {
  const available = latest !== undefined && compareSemver(latest, current) > 0;
  rt.out(renderReport({ sections: [
    { title: "CLI version", blocks: [{ kind: "fields", rows: [["This process", current], ["Registry latest", latest ?? "not established"], ["Update", latest === undefined ? { text: "unknown", tone: "waiting" } : available ? { text: "available", tone: "waiting" } : "no newer latest tag"]] }, { kind: "lines", lines: [{ text: "Running processes keep the generation they loaded. This version report does not prove every live service was upgraded.", tone: "hint" }] }] },
    ...(reconciled ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: available ? "cotal update --self" : "cotal status", description: !available ? "Inspect the machine and selected space" : rt.checkout() ? "Install the validated CLI as a separate global copy and reconcile through it; this checkout does not change" : "Install the validated CLI and reconcile its matching extensions" }] }] }] : []),
  ] }, "rich", process.stdout));
}

function childBinding(rt: UpdateRuntime):
  | { kind: "none" }
  | { kind: "invalid"; reason: string }
  | { kind: "bound"; target: string } {
  const target = rt.env[UPDATE_TARGET_ENV];
  const parent = rt.env[UPDATE_PARENT_ENV];
  if (target === undefined && parent === undefined) return { kind: "none" };
  if (!target || !STRICT_SEMVER.test(target)) return { kind: "invalid", reason: "target version is missing or invalid" };
  if (!parent || !/^\d+$/.test(parent)) return { kind: "invalid", reason: "parent pid is missing or invalid" };
  if (Number(parent) !== rt.parentPid) return { kind: "invalid", reason: "parent pid does not match the launching process" };
  return { kind: "bound", target };
}
