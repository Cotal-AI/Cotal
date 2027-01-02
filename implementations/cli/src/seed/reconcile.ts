import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  CommandFailure,
  assertConnectorWriteGeneration,
  claimUpdateClosureAccess,
  waitForUpdateClosure,
  waitForLocalLaunchClosure,
  CorruptExtensionPackageError,
  CorruptExtensionsManifestError,
  SEEDED_EXTENSIONS,
  bindExtensionPeers,
  connectorConfigDir,
  downgradeConnectorSource,
  connectorMetadataStale,
  extensionPackageDir,
  extensionsDir,
  extensionsManifestPath,
  installedExtensionPackage,
  resolveExtensionEntry,
  inheritConnectorConfig,
  pruneRetainedConnectorConfig,
  pruneRetainedConnectorNotes,
  isBundledDesktopRuntime,
  isCommandFailure,
  loadExtensionsManifest,
  saveExtensionsManifest,
  provenance,
  quarantineExtensionsManifest,
  repairConnectorSelection,
  withConnectorWrite,
  type InstalledExtension,
  type InstalledExtensionPackage,
} from "@cotal-ai/workspace";
import { c } from "../ui.js";
import type { ExtensionInstallRequest } from "../commands/ext.js";
import { displayCmd, displayRemedy, selfArgv, verifiedCotalExecutables } from "../lib/self-exec.js";
import { claimExtensionMutation } from "../lib/ext-mutation.js";
import { recoverExtensionPromotion, refuseLinkedExtensions } from "../lib/extension-stage.js";
import { exitInterrupted, handOverStartupNotice, INTERRUPT_SIGNALS, type InterruptSignal } from "../lib/interrupt-notice.js";
import { missingOptional } from "../lib/optional-packages.js";
import { completeSurface } from "../lib/surface-completion.js";
import { assertReleasedSeedWriter, entryScript, extensionsInventoryMissing, isValidSemver, parseSemver, SEED_BUILTINS, seedDir, seedGeneration, seedStoreDir, seedStorePath, seedWriterKind, stampPath, writeJsonAtomic } from "./paths.js";
import {
  acquireReconcileLock,
  clearChildMarker,
  clearCursor,
  clearRecovery,
  markCursorFailed,
  readCursor,
  readRecovery,
  reconcileLockActive,
  recoveryPending,
  sanitizeCorruptCrashState,
  seedChildStatus,
  type ReconcileCursor,
  writeCursor,
  writeRecovery,
} from "./lock.js";
import {
  ensureWitness,
  everSeededUnion,
  quarantineCorruptSeedState,
  readAuthority,
  readStamp,
  readWitness,
  recoverAuthorityFromBackup,
  writeAuthority,
  writeStamp,
  type Stamp,
} from "./authority.js";
import { gcSeedStore, stageSeedPayload } from "./store.js";
import { builtInLockDiffers, prefixLockDiffers, recoverableSeedCopy, seededInstallDiffers, operatorInstallDiffers, operatorUpdateSpec, reconcilesOperatorExtension, seededPeerLinksCurrent } from "./verify.js";
import { assertAutomaticSeedManagers } from "./manager-guard.js";

/**
 * The connector seeding reconcile: makes the four first-party connectors present on a fresh install
 * (and re-present after a version bump) through the SAME `ext add` path a third party uses, while
 * honoring deliberate removals. It runs on the first real command of a boot (never `postinstall`),
 * and on `cotal ext seed`.
 *
 * Safety spine:
 *  - ONE reconcile lock (shared crash-safe advisory lock) + the extension mutation lock, held for the
 *    whole run, so neither a second reconcile nor an operator `ext add`/`remove` interleaves. A live
 *    reconcile is WAITED on (bounded), never mistaken for a crash.
 *  - a crash cursor journaled before every mutation and kept until the FINAL commit, so a SIGKILL
 *    mid-run is detected on the next boot (fail loud + `--repair`) and `--repair` actually re-installs
 *    the interrupted connector before it clears the evidence — never a success reported over torn files.
 *  - ONE set per run: the connectors to install are built and verified beside the installed ones and
 *    replace them together, so a failed or interrupted seed never leaves half of them changed.
 *  - the seed-child marker of an older release is honored, so a run never races an installer it left.
 *  - a health preamble BEFORE the stamp fast path, so a lost authority can't hide behind a current
 *    stamp; the ever-seeded authority (unioned with its monotonic backup on read) is the sole arbiter
 *    of removed-vs-never-seeded.
 *  - reconcile first-party extensions to the running generation. Automatic reconciliation can leave
 *    an optional package pending with a warning when npm cannot fetch it. Explicit repair stays strict.
 */

/** `verify` is `cotal update`'s mode: every built-in is reconciled under the locks like `force`, but a
 *  seeded entry at the running generation whose installed copy is proven identical to the shipped
 *  payload ({@link seededInstallDiffers}) is kept rather than reinstalled. */
type Mode = "auto" | "force" | "repair" | "reset" | "verify";

export interface SeedFlags {
  readonly repair?: boolean;
  /** Automatic inventory repair must never fall back to writing the live connector tree. */
  readonly repairOnSeparateCopy?: boolean;
  readonly reset?: boolean;
  readonly force?: boolean;
  /** Reinstall only a built-in whose installed copy differs from the shipped payload. */
  readonly verify?: boolean;
}

export interface ReconcileResult {
  readonly noop: boolean;
  readonly seeded: string[];
  readonly refreshed: string[];
  readonly verified: string[];
  readonly removedKept: string[];
}

export class SeedChildFailure extends Error {
  constructor(readonly summary: string, readonly lines: readonly string[]) {
    super(`${summary}: ${lines.join("\n")}`);
  }
}

/** Auto reconcile for the boot gate: silent no-op when the stamp is current and healthy. */
export async function reconcileSeededConnectors(resumeFirstSeed = false, retryFailed = false, localLaunch?: () => boolean): Promise<ReconcileResult> {
  return reconcile("auto", true, resumeFirstSeed, false, retryFailed, localLaunch);
}

/** Whether the seed journal, authority, installed built-in payloads and shared peers need no repair. */
export function seedInstallationCurrent(): boolean {
  try {
    const generation = seedGeneration();
    if (readCursor() || readRecovery() || seedChildStatus().kind !== "none" || reconcileLockActive()) return false;
    if (!readWitness() || !authorityIntact() || !builtinsAccounted() || !builtinsMetadataCurrent() || readStamp()?.generation !== generation) return false;
    if (extensionsInventoryMissing()) return false;
    const entries = SEED_BUILTINS.map(name => ({ name, entry: installedEntry(name) }));
    if (entries.some(({ entry }) => entry !== undefined) && prefixLockDiffers() !== undefined) return false;
    return entries.every(({ name, entry }) => entry === undefined ||
      (seededInstallDiffers(name, generation, entry) === undefined && seededPeerLinksCurrent(entry.pkg)));
  } catch {
    return false;
  }
}

/** Validate persisted seed journals without repairing them or rejecting valid recovery obligations. */
export function assertReadableSeedState(): void {
  readCursor();
  readRecovery();
}

/** Read the refusal for an unfinished seed that needs manual repair, without running reconcile. */
export function readSeedRepairRefusal(generation: string): Error | undefined {
  const cursor = readCursor();
  if ((!cursor && !readRecovery()) || reconcileLockActive()) return;
  const child = seedChildStatus();
  if (child.kind === "ambiguous") return ambiguousSeedChild(child.path);
  if (child.kind !== "none") return;
  if (cursor && (olderFailedSeed(cursor, generation) || interruptedUpgrade(cursor, generation))) return;
  return seedRepairRefusal(cursor, generation);
}

/** Under the extension writer lock, do not remove files an orphaned seed child might still write. */
export function assertSeedRemovalIdle(): void {
  const child = seedChildStatus();
  if (child.kind === "live") throw new Error(`a connector seed child (pid ${child.pid}) is still installing - retry once it finishes`);
  if (child.kind === "ambiguous") throw ambiguousSeedChild(child.path);
}

/** `cotal ext seed [--repair|--reset|--force]`: the maintenance entry. Prints a summary. The background service runs it with nobody there to
 *  run a repair (`unattended`), so it takes up a seed that failed and a first seed that was interrupted. */
export async function runSeed(flags: SeedFlags, selfUpdate = false, unattended = false): Promise<void> {
  const mode: Mode = flags.reset ? "reset" : flags.repair ? "repair" : flags.force ? "force" : flags.verify ? "verify" : "auto";
  const result = await reconcile(mode, false, unattended, selfUpdate, unattended, undefined, flags.repairOnSeparateCopy);
  if (!flags.verify) for (const note of pruneRetainedConnectorNotes()) console.error(note);
  if (result.noop) {
    console.log(c.green("✓ built-in connectors up to date"));
    return;
  }
  const parts: string[] = [];
  if (result.seeded.length) parts.push(`seeded ${result.seeded.join(", ")}`);
  if (result.refreshed.length) parts.push(`refreshed ${result.refreshed.join(", ")}`);
  if (result.verified.length) parts.push(`verified ${result.verified.join(", ")}`);
  if (result.removedKept.length) parts.push(`kept removed ${result.removedKept.join(", ")}`);
  console.log(c.green(`✓ connectors reconciled`) + (parts.length ? c.dim(` - ${parts.join("; ")}`) : ""));
}

const NOOP: ReconcileResult = { noop: true, seeded: [], refreshed: [], verified: [], removedKept: [] };

async function reconcile(mode: Mode, automatic = false, resumeFirstSeed = false, selfUpdate = false, retryFailed = false, localLaunch?: () => boolean, repairOnSeparateCopy = false): Promise<ReconcileResult> {
  let readOnlyLaunch = false;
  const waited = localLaunch ? waitForLocalLaunchClosure(() => {
    readOnlyLaunch = localLaunch() && seedInstallationCurrent() && officialExtensionsCurrent(seedGeneration());
    return readOnlyLaunch;
  }) : waitForUpdateClosure();
  if (waited) {
    if (process.env.COTAL_UPDATE_REEXEC === "1") throw new Error("another Cotal update finished while this command waited; run the command again");
    console.error("Cotal update finished; restarting command with the installed CLI");
    const child = spawn(process.execPath, process.argv.slice(1), { env: { ...process.env, COTAL_UPDATE_REEXEC: "1" }, stdio: retryFailed && process.connected ? ["inherit", "inherit", "inherit", "ipc"] : "inherit", windowsHide: true });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const onInt = () => forward("SIGINT"), onTerm = () => forward("SIGTERM");
    process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    process.off("SIGINT", onInt); process.off("SIGTERM", onTerm);
    if (result.signal) { process.kill(process.pid, result.signal); await new Promise(() => {}); }
    process.exit(result.code ?? 1);
  }
  if (readOnlyLaunch) return NOOP;
  return reconcileUnderClosure(mode, automatic, resumeFirstSeed, selfUpdate, retryFailed, repairOnSeparateCopy);
}

async function reconcileUnderClosure(mode: Mode, automatic: boolean, resumeFirstSeed: boolean, selfUpdate: boolean, retryFailed: boolean, repairOnSeparateCopy: boolean): Promise<ReconcileResult> {
  assertConnectorWriteGeneration();
  const generation = seedGeneration();
  if (repairOnSeparateCopy) return withConnectorWrite(async () => {
    let witnessed = false;
    try { witnessed = readWitness() !== undefined; }
    catch { /* An unreadable witness cannot establish prior setup. */ }
    if (!witnessed) throw new Error("Cotal can't tell which built-in connectors were removed from this computer, so it didn't rebuild the extensions list. Run `cotal ext seed --repair` to rebuild it yourself.");
    await completeSurface();
    const result = await reconcileWriting("repair", generation, false, false, selfUpdate, retryFailed);
    // The loader accepts an absent inventory as empty. Persist that result when all built-ins were removed.
    const inventory = loadExtensionsManifest();
    if (!existsSync(extensionsManifestPath())) saveExtensionsManifest(inventory);
    return result;
  }, false, true);
  const downgrade = seedDowngradeRefusal(generation, true);
  if (downgrade) throw downgrade;
  const previous = newerSeedGeneration(generation);
  if (previous && downgradeConnectorSource()) return reconcileDowngradedSeed(previous, generation, selfUpdate);
  if (mode === "repair" && !automatic) {
    assertReleasedSeedWriter(generation, "reconcile");
    const release = claimUpdateClosureAccess();
    try {
      repairConnectorSelection(() => {
        const sourceDowngrade = seedDowngradeRefusal(generation);
        if (sourceDowngrade) throw sourceDowngrade;
      });
      recoverExtensionPromotion();
    } finally { release(); }
  }
  inheritConnectorConfig();
  // The steady state returns before any write, so an ordinary command never copies the connectors. A write runs on
  // its own working copy, which new launches switch to only when it finishes: running agents keep theirs.
  if (mode === "auto" && steadyState(generation)) return NOOP;
  await completeSurface();
  return withConnectorWrite(() => reconcileWriting(mode, generation, automatic, resumeFirstSeed, selfUpdate, retryFailed));
}

function newerSeedGeneration(generation: string): string | undefined {
  try {
    const previous = readStamp()?.generation;
    return previous && isValidSemver(previous) && isStrictlyNewer(previous, generation) ? previous : undefined;
  } catch { return; }
}

async function reconcileDowngradedSeed(previous: string, generation: string, selfUpdate: boolean): Promise<ReconcileResult> {
  await completeSurface();
  const release = claimUpdateClosureAccess();
  try {
    const result = await withConnectorWrite(async () => {
      // The downgrade is confined to an unpublished copy. The normal verify path installs the
      // actual shipped payloads and checks them before it writes the new generation stamp.
      const result = await reconcileWriting("verify", generation, false, false, selfUpdate, false, true);
      if (readStamp()?.generation !== generation) throw new Error("the older connector generation was not verified");
      return result;
    }, true);
    console.error(`Reconciled connectors from ${previous} to installed release ${generation} in a separate connector set.`);
    return result;
  } finally { release(); }
}

/** Whether a plain automatic reconcile has nothing to do: no crash state to resume, and a current, healthy stamp. */
function steadyState(generation: string): boolean {
  if (readCursor() || recoveryPending()) return false;
  // Steady state AND no reconcile in flight. The lock check is LAST (immediately before NOOP) so it is the
  // linearization point: a `--force` that link-publishes the lock during the slower health/stamp reads is still
  // caught here, and we fall through to acquire/wait rather than racing past into the command while it mutates.
  return readWitness() !== undefined && authorityIntact() && builtinsAccounted() && builtinsMetadataCurrent() && !extensionsInventoryMissing() && officialExtensionsCurrent(generation) && readStamp()?.generation === generation && !reconcileLockActive();
}

/** Hold back the signal listeners of the command an automatic seed runs ahead of or within: one that ends the process
 *  would leave npm running and the stage behind. `restore` puts them back. */
function holdSignalListeners(): { restore(): void } {
  const held = INTERRUPT_SIGNALS.map((signal) => [signal, process.rawListeners(signal) as (() => void)[]] as const);
  for (const [signal, listeners] of held) for (const listener of listeners) process.off(signal, listener);
  return { restore: () => { for (const [signal, listeners] of held) for (const listener of listeners.splice(0)) process.on(signal, listener); } };
}

async function reconcileWriting(mode: Mode, generation: string, automatic: boolean, resumeFirstSeed: boolean, selfUpdate: boolean, retryFailed: boolean, downgrade = false): Promise<ReconcileResult> {
  // Cheap lock-free pre-check: the steady state (stamp current, authority intact) is the common case
  // on EVERY command and must not pay a lock acquire. Health checks run FIRST so a lost authority or a
  // crashed reconcile is caught before the stamp is trusted.
  if (mode === "auto") {
    const cursor = readCursor();
    // A crash cursor OR an outstanding maintenance-recovery obligation means a seed/repair was
    // interrupted. A LIVE lock holder ⇒ it is in flight: fall through and WAIT on the lock, then
    // re-check the fast path (it will have stamped). No live holder ⇒ it crashed → fail loud.
    if (cursor || recoveryPending()) {
      if (!reconcileLockActive()) {
        const child = seedChildStatus();
        if (child.kind === "live")
          throw new Error(`a connector seed child (pid ${child.pid}) is still installing - retry once it finishes`);
        if (child.kind === "ambiguous")
          throw ambiguousSeedChild(child.path);
        if (automatic && extensionsInventoryMissing()) {
          console.error(`the extensions inventory is missing. Run \`${displayCmd()} ext seed --repair\` to preserve the damaged file and rebuild the built-in inventory.`);
          return NOOP;
        }
        const migration = cursor ? interruptedUpgrade(cursor, generation) : undefined;
        if (child.kind === "stale") {
          await reconcile("repair", automatic);
          return NOOP;
        }
        if (migration && cursor) {
          if (!automatic) console.error(
            c.dim(
              `resuming ${cursor.failed ? "a failed" : "an interrupted"} connector upgrade (seed store ${migration.from} -> ${generation}; ` +
                `package "${cursor.package}", phase ${cursor.phase}) …`,
            ),
          );
          await reconcile("repair", automatic);
          return NOOP;
        }
        if (!canResumeSeed(cursor, generation, resumeFirstSeed, retryFailed)) throw seedRepairRefusal(cursor, generation);
      }
    } else if (automatic && extensionsInventoryMissing() && !reconcileLockActive()) {
      console.error(`the extensions inventory is missing. Run \`${displayCmd()} ext seed --repair\` to preserve the damaged file and rebuild the built-in inventory.`);
      return NOOP;
    } else if (readWitness() && authorityIntact() && builtinsAccounted() && builtinsMetadataCurrent() && !extensionsInventoryMissing() && officialExtensionsCurrent(generation) && readStamp()?.generation === generation && !reconcileLockActive()) {
      // Steady state AND no reconcile in flight. The lock check is LAST (immediately before NOOP) so
      // it is the linearization point: a `--force` that link-publishes the lock during the slower
      // health/stamp reads is still caught here, and we fall through to acquire/wait rather than
      // racing past into the command while it mutates the prefix.
      return NOOP;
    }
  }
  const releaseClosure = claimUpdateClosureAccess();
  let interrupted: InterruptSignal | undefined, held: ReturnType<typeof holdSignalListeners> | undefined;
  const onInterrupt = (signal: InterruptSignal): void => { interrupted ??= signal; };
  const cancelled = new Error("connector seed interrupted");
  let retryMode = mode;
  const checkInterrupted = async (whole: boolean, signal?: InterruptSignal): Promise<void> => {
    if (signal !== undefined) interrupted ??= signal;
    else if (mode === "verify") return;
    // Staging a payload cannot dispatch a signal. Poll before looking at it or starting another step.
    for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setImmediate(resolve));
    if (interrupted === undefined) return;
    // An ordinary seed that stops with every connector whole needs no crash recovery. Maintenance can have
    // an earlier recovery obligation, so keep its journals for a retry of that maintenance command.
    if (mode === "auto") {
      if (whole) clearCursor();
      else retryMode = "repair";
    }
    throw cancelled;
  };
  try {
  assertReleasedSeedWriter(generation, "reconcile");
  if ((mode === "auto" || automatic) && readStamp()?.generation !== undefined && readStamp()?.generation !== generation) {
    // Validate the selected prefix before treating a Manager observation failure as a hold.
    connectorConfigDir();
    try { await assertAutomaticSeedManagers(generation); }
    catch (error) {
      if (!automatic) throw error;
      const detail = (error instanceof Error ? error.message : String(error)).split(/[\r\n;]/, 1)[0]!.trim();
      console.error(`${detail || "A local Manager could not be identified"}; its connectors stay at their existing version until the Manager is restarted`);
      return NOOP;
    }
  }
  const lock = acquireReconcileLock();
  try {
    // Claim the mutation lock INSIDE the reconcile lock's finally: if it throws (an operator `cotal
    // ext` op holds it past the wait), the reconcile lock is still released, not leaked. The reconcile
    // takes a modest bounded wait (a brief operator op shouldn't fail the boot-gate); operators
    // themselves fail fast.
    let releaseMutation = claimExtensionMutation({ waitMs: 30000 });
    try {
      if (automatic || mode !== "verify") {
        if (automatic) held = holdSignalListeners();
        for (const signal of INTERRUPT_SIGNALS) process.on(signal, onInterrupt);
        if (!automatic) handOverStartupNotice();
      }
      const result = await runUnderLocks(mode, generation, lock.nonce, async () => {
        // Provider imports take their own extension lock. Keep the reconcile lock and unfinished
        // cursor, but release our writer while the harness refresh uses the normal loader.
        const before = JSON.stringify(loadExtensionsManifest());
        releaseMutation();
        releaseMutation = () => {};
        const { refreshConnectorInstalls } = await import("../commands/setup.js");
        const pass = await refreshConnectorInstalls(undefined, selfUpdate);
        for (const line of pass.lines) console.error(c.dim(`→ ${line}`));
        for (const deferral of pass.deferred) console.error(c.yellow(deferral.message));
        releaseMutation = claimExtensionMutation({ waitMs: 30000 });
        if (JSON.stringify(loadExtensionsManifest()) !== before)
          throw new Error("installed extensions changed during connector refresh; retry the upgrade before committing its generation");
      }, checkInterrupted, resumeFirstSeed, retryFailed, automatic, downgrade);
      if (automatic) {
        if (!result.noop) pruneRetainedConnectorConfig();
        // The invoking command must not go on after a signal that arrived during the commit.
        await checkInterrupted(true);
      }
      return result;
    } catch (e) {
      // This process is alive to see the failure, so the cursor it leaves says so: the next run
      // reports why the seed failed, not an interruption. Failing to note it leaves that cursor as an
      // interruption, and the seed's own error is still the one reported.
      if (e !== cancelled) {
        try { markCursorFailed(lock.nonce, `seed generation ${generation}\n${e instanceof Error ? e.message : String(e)}`); } catch { /* reported below */ }
      }
      throw e;
    } finally {
      releaseMutation();
    }
  } finally {
    lock.release();
  }
  } catch (e) {
    if (e !== cancelled || interrupted === undefined) throw e;
  } finally {
    for (const signal of INTERRUPT_SIGNALS) process.off(signal, onInterrupt);
    held?.restore();
    releaseClosure();
  }
  const retry = retryMode === "auto" ? "cotal ext seed" : `cotal ext seed --${retryMode}`;
  if (!automatic) exitInterrupted(interrupted, `Connector seed interrupted. Run \`${retry}\` to finish seeding.`);
  // Cleaned up, so the command's own listeners decide how it ends. One that only takes note, as `up` does to stop
  // the stack it started, gets this as the failure of its step.
  const stopped = "the install of Cotal's connectors was interrupted";
  console.error(`! ${stopped}`);
  if (process.emit(interrupted, interrupted)) throw new Error(stopped);
  exitInterrupted(interrupted, "Run the command again.");
}

/** A cursor left while the durable stamp still names an older generation is evidence that this
 * running generation began the ordinary upgrade refresh and did not reach its final commit. The
 * cursor identifies the exact package to reinstall, the child marker proves no installer remains,
 * and the reconcile/extension locks serialize the recovery, so the same verified repair used by the
 * maintenance command is safe to resume unattended. A same-generation (or unstamped/corrupt-stamp)
 * cursor is not attributed to an upgrade and remains fail-loud. */
function interruptedUpgrade(cursor: ReconcileCursor, generation: string): { readonly from: string } | undefined {
  if (recordedFailureGeneration(cursor)) return undefined;
  const stamp = readStamp();
  if (!stamp || !isValidSemver(stamp.generation) || !isStrictlyNewer(generation, stamp.generation)) return undefined;
  return { from: stamp.generation };
}

const FAILURE_GENERATION = /^seed generation ([^\r\n]+)\n/;

function recordedFailureGeneration(cursor: ReconcileCursor): string | undefined {
  const generation = FAILURE_GENERATION.exec(cursor.failed ?? "")?.[1];
  return generation && isValidSemver(generation) ? generation : undefined;
}

function failedSeedGeneration(cursor: ReconcileCursor): string | undefined {
  const generation = recordedFailureGeneration(cursor);
  if (generation) return generation;
  const prefix = `failed to seed connector "${cursor.package}" from `;
  if (!cursor.failed?.startsWith(prefix)) return;
  // Legacy add failures record the staged payload path before the child diagnostic.
  const path = cursor.failed.slice(prefix.length).split(`: `, 1)[0]?.replaceAll("\\", "/");
  const source = path && /\/seed\/store\/([^/]+)\/([^/]+)$/.exec(path);
  if (source && source[2] === cursor.package && source[1] && isValidSemver(source[1])) return source[1];
}

function olderFailedSeed(cursor: ReconcileCursor, generation: string): boolean {
  const failed = cursor.failed && failedSeedGeneration(cursor);
  return !!failed && isStrictlyNewer(generation, failed);
}

function canResumeSeed(cursor: ReconcileCursor | undefined, generation: string, resumeFirstSeed: boolean, retryFailed: boolean): boolean {
  if (!cursor?.failed) return resumeFirstSeed && interruptedFirstSeed(cursor, generation);
  const failed = failedSeedGeneration(cursor);
  return olderFailedSeed(cursor, generation) || (retryFailed && (failed === undefined || !isStrictlyNewer(failed, generation)));
}

/** An absent stamp is not enough: rule out a prior seed or repair, and anything of another version. */
function interruptedFirstSeed(cursor: ReconcileCursor | undefined, generation: string): boolean {
  if (!cursor || cursor.failed !== undefined || readStamp() || readWitness() || everSeededUnion() || recoveryPending() ||
      // npm runs once every package is copied. While they are copied, the store may not even be there.
      cursor.phase === "add" && !existsSync(join(seedStorePath(generation, cursor.package), "package.json"))) return false;
  return (!existsSync(seedStoreDir()) || readdirSync(seedStoreDir()).every((entry) => entry === generation)) &&
    loadExtensionsManifest().extensions.every((entry) => {
      const name = officialNameOfPkg(entry.pkg);
      return name !== undefined && entry.source === "seeded" && entry.version === generation &&
        entry.spec === seedStorePath(generation, name);
    });
}

/** Authority present, readable, and structurally valid (a corrupt one is NOT intact — it routes to
 *  the fail-loud path). */
function authorityIntact(): boolean {
  try {
    return readAuthority() !== undefined;
  } catch {
    return false;
  }
}

/** The steady-state fast paths may NOOP only when every CURRENT built-in is accounted for in the
 *  authority. Without this, a built-in ADDED at an unchanged generation (a source checkout, or a
 *  prefix stamped before the built-in set grew) would stay never-seeded forever: the stamp says
 *  "current" while the set it stamped no longer matches. A deliberately-removed built-in still
 *  counts as accounted — the authority is monotonic (removed ids never leave it) — so
 *  removed-stays-removed is unaffected. */
function builtinsAccounted(): boolean {
  try {
    const ever = everSeededUnion();
    if (!ever) return false;
    return SEED_BUILTINS.every((name) => ever.has(name));
  } catch {
    return false;
  }
}

/** Operator packages still installed after a missing inventory is rebuilt. Their registration was in that
 *  inventory, so their files stay on disk and are named rather than registered from the package alone. */
function unregisteredOperatorPackages(builtIns: ReadonlySet<string>): string[] {
  const root = join(extensionsDir(), "node_modules", "@cotal-ai");
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter((name) => !builtIns.has(`@cotal-ai/${name}`) && lstatSync(join(root, name), { throwIfNoEntry: false })?.isDirectory() === true)
    .map((name) => `@cotal-ai/${name}`).sort();
}

/** After a verify rebuild, an inventory that is still absent gets the recovered fact written before the
 *  commit. Built-ins staged above already write their entries. Leftover operator packages stay on disk. */
function writeRecoveredInventory(staged: readonly unknown[], unregistered: readonly string[]): void {
  if (!staged.length && extensionsInventoryMissing()) saveExtensionsManifest({ extensions: [] });
  console.log(`the extensions inventory was missing. Built-in packages still on disk are registered again.${unregistered.length ? ` ${unregistered.join(", ")} remain on disk but are not registered. Run \`${displayCmd()} ext add\` with the original spec to register one.` : ""}`);
}

/** A package can add a registry provider without changing the seed generation in a source checkout.
 * The fast path must not preserve an older manifest that advertises only a subset of what the packed
 * built-in now registers, or lazy materialization of the new provider can never find its owner. An
 * entry whose connector metadata predates the cached setup ref is that older manifest. */
function builtinsMetadataCurrent(generation: string = seedGeneration()): boolean {
  for (const name of SEED_BUILTINS) {
    const entry = installedEntry(name);
    if (entry && (entry.source !== "seeded" || entry.version !== generation || connectorMetadataStale(entry))) return false;
  }
  return true;
}

/** Why an operator-installed official extension needs to be brought to `generation`, or undefined when
 *  it is recorded and installed on disk at `generation` with its entry present. */
function operatorPackageDiffers(entry: InstalledExtension, generation: string): string | undefined {
  if (entry.version !== generation) return `recorded at ${entry.version}, not ${generation}`;
  let installed: ReturnType<typeof installedExtensionPackage>;
  try {
    installed = installedExtensionPackage(entry.pkg);
  } catch {
    return "corrupt package metadata on disk";
  }
  if (!installed) return "not installed on disk";
  if (installed.version !== generation) return `installed at ${installed.version}, not ${generation}`;
  if (!entryPresent(entry.pkg, installed)) return "entry file is missing";
  return undefined;
}

/** Whether every operator extension eligible for reconciliation is on disk at `generation`. */
function officialExtensionsCurrent(generation: string): boolean {
  try {
    const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map((entry) => entry.pkg));
    return loadExtensionsManifest().extensions.every(
      (entry) => !reconcilesOperatorExtension(entry, generation) || builtIns.has(entry.pkg) || operatorPackageDiffers(entry, generation) === undefined,
    );
  } catch {
    return false;
  }
}

async function runUnderLocks(mode: Mode, generation: string, nonce: string, refreshInstalls: () => Promise<void>, checkInterrupted: (whole: boolean, signal?: InterruptSignal) => Promise<void>, resumeFirstSeed: boolean, retryFailed: boolean, automatic: boolean, downgrade = false): Promise<ReconcileResult> {
  // Refuse to touch the prefix while an orphaned seed child (a crashed parent's still-running
  // installer) is mutating it. Reclaiming the lock does not stop that process. An unprovable
  // pending marker or corrupt record stays fail-loud.
  const child = seedChildStatus();
  if (child.kind === "live")
    throw new Error(`a connector seed child (pid ${child.pid}) is still installing - retry once it finishes`);
  if (child.kind === "ambiguous")
    throw new Error(`a connector seed may be mid-flight (marker ${child.path}) - if no cotal process is running, remove it and retry`);
  clearChildMarker();
  if (child.kind === "stale") console.error(c.dim("cleared an interrupted connector seed child marker: parent and installer are gone"));

  // REFUSE TO WRITE A GENERATION OLDER THAN THE STORE'S. An older binary run against a store stamped
  // newer misses the fast path (its generation is not the stamp), refreshes NOTHING (the refresh below
  // fires only when the running binary is strictly newer), and then writes its own older generation
  // over the stamp at the commit. The store is left claiming a generation whose payloads are not the
  // ones installed, and the next command from the newer binary sees the skew and reinstalls every
  // connector to stamp it back. Two binaries alternating flap the store and pay a full reseed each way.
  //
  // Reproduced live before this guard existed: seed a home with 0.18.0, then run `cotal ext list` from
  // a 0.16.0 build against the same home. A READ command, not a seed. The stamp went 0.18.0 -> 0.16.0
  // with the 213 payload files byte-identical, and the next 0.18.0 command re-added all six connectors.
  //
  // Every mode refuses a backward migration, including force/reset. A shadowed older executable
  // must not replace a newer machine-wide generation. Check before any maintenance quarantine.
  const refusal = downgrade ? undefined : seedDowngradeRefusal(generation, false);
  if (refusal) throw refusal;

  // A competing writer may have changed the cursor or committed while setup waited for the locks.
  if (mode === "auto" && canResumeSeed(readCursor(), generation, resumeFirstSeed, retryFailed)) mode = "repair";

  // Maintenance modes must survive a corrupt manifest / corrupt seed state: quarantine the unreadable
  // file(s) aside so the reads below (and the commit) can't wedge on them. `manifestRebuilt` ⇒ reconcile
  // against ON-DISK truth (a quarantined manifest has no reliable "removed" record); `repairAllSeeded`
  // ⇒ an unidentifiable interrupted install → check every seeded built-in. Both obligations are
  // journaled durably by prepareMaintenanceState (recovery marker) so a repair SIGKILL after the
  // quarantine still honors them on the next run.
  let manifestRebuilt = false;
  let repairAllSeeded = false;
  const inventoryMissingAtStart = extensionsInventoryMissing();
  if (mode === "repair" || mode === "reset") {
    // The inventory it may set aside is inside this folder.
    refuseLinkedExtensions(`, then run \`${displayCmd()} ext seed --${mode}\``);
    ({ manifestRebuilt, repairAllSeeded } = prepareMaintenanceState(mode));
  } else if (mode === "verify" && inventoryMissingAtStart) {
    writeRecovery({ rebuildFromDisk: true });
    manifestRebuilt = true;
  }

  // Health preamble — BEFORE the stamp fast path. A cursor OR a recovery obligation means a prior
  // seed/repair was interrupted. In maintenance mode they are kept and cleared only at the final commit.
  const cursor = readCursor();
  if (cursor && mode === "verify" && extensionsInventoryMissing()) {
    clearCursor();
  } else if (cursor) {
    if (mode === "auto" && cursor.failed) throw failedSeed(cursor);
    if (mode === "auto")
      throw new Error(
        `a previous connector seed was interrupted (${cursorTarget(cursor)}, phase ${cursor.phase}) - run \`cotal ext seed --repair\``,
      );
    console.error(c.dim(`recovering from ${cursor.failed ? "a failed" : "an interrupted"} seed (${cursorTarget(cursor)}) …`));
  }
  if (mode === "auto" && !cursor && recoveryPending())
    throw new Error("a previous connector repair was interrupted - run `cotal ext seed --repair`");

  const everSeeded = resolveEverSeeded(mode, generation);

  // Stamp fast path under the lock: a competing boot may have reconciled while we waited. Only when no
  // cursor or recovery obligation is outstanding (an interrupted run must proceed, not short-circuit),
  // and only when every current built-in is accounted for (same rule as the lock-free fast path — a
  // built-in added at an unchanged generation must fall through to the never-seeded branch below).
  if (
    mode === "auto" &&
    !cursor &&
    !recoveryPending() &&
    readWitness() &&
    builtinsMetadataCurrent() &&
    officialExtensionsCurrent(generation) &&
    readStamp()?.generation === generation &&
    SEED_BUILTINS.every((name) => everSeeded.has(name))
  )
    return NOOP;

  const stampGen = readStamp()?.generation;
  const quietFirstUse = automatic && mode === "auto" && stampGen === undefined && everSeeded.size === 0 && seedWriterKind() === "released";
  const migrationFrom =
    mode !== "reset" &&
    stampGen !== undefined &&
    isValidSemver(stampGen) &&
    isStrictlyNewer(generation, stampGen)
      ? stampGen
      : undefined;
  // A release that installed one package at a time could leave that package torn. A set replaces its
  // packages together, so an interrupted one left each as it was, still to be refreshed.
  const repairTarget = mode === "repair" && !cursor?.packages ? cursor?.package : undefined;
  const unfinished = new Set(cursor && (cursor.packages ?? [cursor.package]));
  const seeded: string[] = [];
  const refreshed: string[] = [];
  const verified: string[] = [];
  const removedKept: string[] = [];
  const staged: { name: string; pkg: string; spec: string; version: string; source: "seeded" }[] = [];
  // What a repair owes if this run ends early: what the cursor it found names, and what it staged itself.
  const journal = (name: string, phase: ReconcileCursor["phase"]): void =>
    writeCursor({ nonce, package: name, packages: [...new Set([...unfinished, ...staged.map((entry) => entry.name), name])], phase });
  const install = async (name: string, force: boolean): Promise<void> => {
    // The verifier is this CLI run again. An entry that cannot be refuses before anything is journaled (#1629).
    selfArgv();
    console.error(c.dim(`Reconciling built-in ${name}@${generation}`));
    journal(name, "copy");
    const spec = stageSeedPayload(generation, name, { force, quiet: quietFirstUse });
    staged.push({ name, pkg: SEEDED_EXTENSIONS[name].pkg, spec, version: generation, source: "seeded" });
    await checkInterrupted(!cursor);
  };
  // A verify run keeps a built-in only on proof. An interrupted or failed earlier run and a prefix
  // that is not the tree its lock records each void that proof for every built-in at once, so the run
  // reinstalls all of them the way `--force` does, and says why. Read when the first installed
  // built-in asks, so a first boot with nothing installed yet reports no prefix at all.
  let voided: string | undefined;
  let voidedRead = false;
  const unverifiable = (): string | undefined => {
    if (!voidedRead) {
      voidedRead = true;
      const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map((entry) => entry.pkg));
      voided = cursor ? `a previous seed of ${cursorTarget(cursor)} did not finish`
        : recoveryPending() ? "a previous repair did not finish"
        : builtInLockDiffers(builtIns);
      if (voided) console.error(c.dim(`reinstalling every built-in: ${voided}`));
    }
    return voided;
  };

  const canKeep = mode === "repair" && stampGen === generation && (repairAllSeeded || manifestRebuilt) ? recoverableSeedCopy() : undefined;
  for (const name of SEED_BUILTINS) {
    const entry = installedEntry(name);
    const wasSeeded = everSeeded.has(name) && mode !== "reset";
    if (canKeep && wasSeeded && !unfinished.has(name) && installState(name) !== "incomplete" && (entry ? repairAllSeeded && !connectorMetadataStale(entry) : manifestRebuilt) && canKeep(name, generation, entry)) {
      if (entry || await (await import("../commands/ext.js")).recordSeededCopy(SEEDED_EXTENSIONS[name].pkg, seedStorePath(generation, name), generation)) {
        verified.push(name);
        continue;
      }
    }
    if (name === repairTarget) {
      // The interrupted package (the cursor only ever names an ADD in progress — removals never write
      // it): re-install it regardless of current manifest state, whether the crash tore the files or
      // died before the manifest commit. Verified below before the cursor is cleared.
      await install(name, true);
      everSeeded.add(name);
      refreshed.push(name);
    } else if (!wasSeeded) {
      await install(name, mode === "reset" || mode === "force");
      everSeeded.add(name);
      seeded.push(name);
    } else if (entry) {
      // Refresh policy: any --force; a strictly-newer generation; an entry whose version or seeded
      // provenance differs from the running generation; on an unknown-cursor --repair (repairAllSeeded)
      // every unverified seeded built-in; on a --repair the built-ins an interrupted set was installing; and on
      // an ordinary --repair a seeded entry that is not fully intact on
      // disk (a partial tear can leave package.json while a required file is gone).
      const isSeeded = entry.source === "seeded";
      const torn = mode === "repair" && isSeeded && (repairAllSeeded || unfinished.has(name) || typeof entry.spec !== "string" || installState(name) !== "intact");
      const metadataStale = !isSeeded || entry.version !== generation || connectorMetadataStale(entry);
      let refresh = mode === "force" || torn || metadataStale || isStrictlyNewer(generation, stampGen);
      if (mode === "auto" && refresh && !torn && !metadataStale && entry.version === generation && seededInstallDiffers(name, generation, entry) === undefined) {
        for (const link of bindExtensionPeers([entry.pkg], entry.pkg))
          provenance.wrote(`${link.peer} link (${link.owner} → this CLI's copy)`, link.destination);
        refresh = false;
      }
      if (mode === "verify" && !refresh) {
        const differs = unverifiable() ?? seededInstallDiffers(name, generation, entry);
        if (differs === undefined) {
          // Proven identical to the shipped payload. The reinstall it replaces also rebinds the shared
          // peers to this binary's copies, so a stale link is rebound here too, under the same locks.
          for (const link of bindExtensionPeers([entry.pkg], entry.pkg))
            provenance.wrote(`${link.peer} link (${link.owner} → this CLI's copy)`, link.destination);
          verified.push(name);
        } else {
          if (!voided) console.error(c.dim(`${name}: ${differs}; reinstalling`));
          refresh = true;
        }
      }
      if (refresh) {
        await install(name, true);
        refreshed.push(name);
      }
    } else if (manifestRebuilt && installState(name) !== "absent") {
      // The manifest was corrupt and quarantined, but this connector is STILL on disk: its entry was
      // lost with the manifest, not removed. Re-seed it to rebuild the record (a quarantined manifest
      // carries no reliable "removed" fact — only on-disk presence can distinguish the two).
      await install(name, true);
      refreshed.push(name);
    } else {
      removedKept.push(name); // seeded before, deliberately removed (or absent on disk) → leave removed
    }
  }

  if (staged.length) journal(staged[0]!.name, "add");
  if (mode !== "verify" && staged.length) {
    await seedSet(staged, generation, (signal) => checkInterrupted(!cursor, signal));
    await checkInterrupted(true);
  }

  const builtIns = new Set(Object.values(SEEDED_EXTENSIONS).map((entry) => entry.pkg));
  const inventoryWasMissing = manifestRebuilt && (mode === "verify" || mode === "repair" ? inventoryMissingAtStart : extensionsInventoryMissing());
  const unregistered = inventoryWasMissing ? unregisteredOperatorPackages(builtIns) : [];
  const operators = mode === "reset" ? [] : loadExtensionsManifest().extensions.filter((entry) =>
    reconcilesOperatorExtension(entry, generation) && !builtIns.has(entry.pkg) && (
      mode === "verify"
        ? operatorInstallDiffers(entry, generation) !== undefined
        : mode === "force" || (mode === "repair" && repairAllSeeded) || operatorPackageDiffers(entry, generation) !== undefined
    ),
  ).map((entry) => ({ pkg: entry.pkg, spec: operatorUpdateSpec(entry, generation), version: generation, recordedVersion: entry.version }));

  if (mode === "verify") {
    await installVerifiedSet(staged, operators, generation);
    for (const entry of staged) verifyInstalled(entry.name, generation);
    for (const entry of operators) verifyOperatorInstalled(entry.pkg, generation);
  } else if (operators.length) {
    clearCursor();
    if (!await reconcileOperators(operators, generation, mode === "auto" && automatic, (signal) => checkInterrupted(true, signal)))
      return { noop: false, seeded, refreshed, verified, removedKept };
    refreshed.push(...operators.map(({ pkg }) => pkg));
  }

  // An npm upgrade reaches this path before the command runs. Refresh harness-owned copies before
  // stamping the generation: a failed refresh must remain an incomplete upgrade on the next boot.
  if (migrationFrom) await refreshInstalls();
  await checkInterrupted(true);
  if (inventoryWasMissing) writeRecoveredInventory(staged, unregistered);

  // Commit: authority (+ backup) → witness → stamp (LAST); THEN drop the cursor + recovery obligation
  // and GC old stores. A crash above (including a repair that quarantined then died mid-reinstall)
  // remains detectable and recoverable on the next boot.
  writeAuthority(everSeeded);
  ensureWitness(generation);
  const committedStamp = writeStamp(generation, entryScript());
  if (stampGen !== generation) moved = { ...(stampGen === undefined ? {} : { from: stampGen }), to: generation };
  if (migrationFrom) announceSeedMigration(migrationFrom, committedStamp);
  clearCursor();
  clearRecovery();
  gcSeedStore(
    generation,
    loadExtensionsManifest().extensions.map((e) => e.spec),
  );
  return { noop: false, seeded, refreshed, verified, removedKept };
}

const OPERATOR_RETRY_MS = 60_000;

/** Defer repeat repairs at the same generation. A CLI upgrade makes the old version unusable, so
 * the next launch must retry even if the preceding launch could not reach npm. */
async function reconcileOperators(requests: readonly (ExtensionInstallRequest & { recordedVersion: string })[], generation: string, automatic: boolean, stopIfInterrupted: (signal?: InterruptSignal) => Promise<void>): Promise<boolean> {
  const retry = join(seedDir(), "operator-fetch.retry");
  const versionSkew = requests.some(({ recordedVersion }) => recordedVersion !== generation);
  const key = createHash("sha256").update(JSON.stringify(requests.map(({ pkg, spec, version }) => ({ pkg, spec, version })))).digest("hex");
  const listed = requests.map(({ pkg }) => pkg).join(", ");
  if (automatic && !versionSkew) {
    try {
      const age = Date.now() - statSync(retry).mtimeMs;
      if (age >= 0 && age < OPERATOR_RETRY_MS && readFileSync(retry, "utf8").trim() === JSON.stringify(key)) {
        console.error(c.yellow(`! Still waiting to install ${listed}. Cotal will try again.`));
        return false;
      }
    } catch { /* An absent or unreadable hint does not prevent an attempt. */ }
  }
  const { ExtensionAddInterrupted, installExtensionSet } = await import("../commands/ext.js");
  for (const { pkg } of requests) console.error(c.dim(`Reconciling extension ${pkg}@${generation}`));
  try {
    await installExtensionSet(requests, console.error, { isolate: true, ...(automatic ? { automatic: true } : {}) });
    for (const { pkg } of requests) verifyOperatorInstalled(pkg, generation);
    return true;
  } catch (error) {
    await stopIfInterrupted(error instanceof ExtensionAddInterrupted ? error.signal : undefined);
    const failure = automatic && error instanceof Error ? error.cause : undefined;
    if (versionSkew && (failure === "timeout" || failure === "transient" || failure === "unreachable" || failure === "uncached")) {
      const pending = requests.map(({ pkg, recordedVersion }) => recordedVersion === generation ? pkg : `${pkg}@${recordedVersion}`).join(", ");
      const next = isBundledDesktopRuntime() ? "Try again when the npm registry is reachable." : `Run \`${displayCmd()} update\` when the registry is reachable.`;
      console.error(c.yellow(`! Could not reconcile ${pending} to ${generation} after npm's registry attempts. ${next}`));
      return false;
    }
    if (failure === "timeout") {
      console.error(c.yellow(`! The npm registry timed out while fetching ${listed}.`));
      return false;
    }
    if (failure === "transient") {
      console.error(c.yellow(`! Could not fetch ${listed} after npm's registry attempts. Cotal will try again.`));
      return false;
    }
    if (failure === "unreachable" || failure === "uncached") {
      try { writeJsonAtomic(retry, key); } catch { /* A retry hint must not block the command. */ }
      const manual = isBundledDesktopRuntime() ? "" : `, or run \`${displayCmd()} update\` to retry now`;
      console.error(c.yellow(`! Could not fetch ${listed}. Automatic reconciliation will retry after ${OPERATOR_RETRY_MS / 1000} seconds${manual}.`));
      return false;
    }
    const detail = error instanceof Error ? error.message : String(error);
    const desktop = isBundledDesktopRuntime();
    const packages = requests.map(({ pkg }) => `${pkg}@${generation}`).join(", ");
    const remedy = "run `cotal update --self` to reconcile this installation";
    throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE",
      desktop ? `failed to reconcile ${packages}: ${detail}` : `failed to reconcile ${packages}: ${detail} - ${remedy}`,
      { cause: error, ...(desktop ? {} : { remedy }) });
  }
}

/** A verify pass stages one set. When only operators need installing, name them in the failure. */
async function installVerifiedSet(
  builtIns: readonly ExtensionInstallRequest[],
  operators: readonly ExtensionInstallRequest[],
  generation: string,
): Promise<void> {
  const { installExtensionSet } = await import("../commands/ext.js");
  for (const { pkg } of operators) console.error(c.dim(`Reconciling extension ${pkg}@${generation}`));
  try {
    await installExtensionSet([...builtIns, ...operators], console.error, { isolate: true, verifyOfflineReleases: true });
  } catch (error) {
    if (builtIns.length || !operators.length || !(error instanceof Error)) throw error;
    const detail = `${operators.map(({ pkg }) => pkg).join(", ")}: ${error.message}`;
    if (isCommandFailure(error)) throw new CommandFailure(error.outcome, error.code, detail, { ...error, cause: error });
    throw new Error(detail, { cause: error });
  }
}

/** What refuses an `up` at the boot gate, where it defers its seed to its first launch, in the order
 *  {@link reconcile} would refuse: a writer that may not write a store that is not current, then an
 *  executable older than the store. A missing extensions inventory is named and the command continues.
 *  Neither check writes anything. */
export function deferredSeedRefusal(): Error | undefined {
  const generation = seedGeneration();
  if (extensionsInventoryMissing()) {
    const downgrade = seedDowngradeRefusal(generation, true);
    if (downgrade) return downgrade;
    console.error(`the extensions inventory is missing. Run \`${displayCmd()} ext seed --repair\` to preserve the damaged file and rebuild the built-in inventory.`);
    return undefined;
  }
  let current = false;
  try {
    current = !readCursor() && !recoveryPending() && !!readWitness() && authorityIntact() && builtinsAccounted() && builtinsMetadataCurrent() && officialExtensionsCurrent(generation) && readStamp()?.generation === generation;
  } catch {
    current = false; // unreadable seed state: the deferred reconcile reports it
  }
  if (current) return undefined;
  try {
    assertReleasedSeedWriter(generation, "reconcile");
  } catch (error) {
    return error as Error;
  }
  return seedDowngradeRefusal(generation, true);
}

/** The refusal an executable older than the seed store's generation meets before it writes anything,
 *  or undefined when the store is not newer than `generation`. It names the store, because restoring
 *  that store is what lets this executable run, and gives the versions as context. */
export function seedDowngradeRefusal(generation: string = seedGeneration(), allowRecovery = false): Error | undefined {
  let storeGeneration: string | undefined;
  try {
    storeGeneration = readStamp()?.generation;
  } catch {
    storeGeneration = undefined; // corrupt JSON: the maintenance path quarantines it
  }
  if (
    storeGeneration !== undefined &&
    isValidSemver(storeGeneration) &&
    isStrictlyNewer(storeGeneration, generation) && !(allowRecovery && downgradeConnectorSource())
  ) {
    const newerExecutable = verifiedCotalExecutables().find(
      (candidate) => compareSemver(candidate.version, storeGeneration) >= 0,
    );
    const newer = newerExecutable
      ? `; the cotal-ai ${newerExecutable.version} executable at ${JSON.stringify(newerExecutable.path)} uses the store as it is`
      : "";
    const stampProvenance = describeStampProvenance(readStamp());
    return new Error(
      `the connector seed store ${seedDir()} is at generation ${storeGeneration}${stampProvenance}, and this cotal ${generation} does not move it back to an older one - ` +
        `run \`cotal update --self\` to upgrade the CLI; to run this cotal, restore that store and the extensions folder ${extensionsDir()} from a backup taken before the store moved to ${storeGeneration}${newer}`,
    );
  }
  return undefined;
}

/** The seed store generation this process moved, from the one its stamp named (absent on a first
 *  seed) to its own; undefined while it moved none. */
let moved: { readonly from?: string; readonly to: string } | undefined;

export function seedStoreMoved(): { readonly from?: string; readonly to: string } | undefined {
  return moved;
}

function describeStampProvenance(stamp: Stamp | undefined): string {
  if (!stamp?.writtenBy || !stamp.writtenAt) return "";
  return `, written by ${stamp.writtenBy} at ${stamp.writtenAt}`;
}

function announceSeedMigration(from: string, stamp: Stamp): void {
  process.stderr.write(
    `→ migrated operator-global seed store generation ${from} -> ${stamp.generation}, written by ${stamp.writtenBy} at ${stamp.writtenAt}: ${stampPath()}\n`,
  );
}

/** Quarantine any corrupt manifest / seed-state so a maintenance run rebuilds clean instead of wedging
 *  on the same unreadable read, and DURABLY journal the resulting obligation BEFORE the destructive
 *  quarantine — so a repair SIGKILL'd after the quarantine but before the reinstalls doesn't forget it.
 *  `manifestRebuilt` ⇒ reconcile the built-ins against ON-DISK truth; `repairAllSeeded` ⇒ check
 *  every seeded built-in (an unidentifiable interrupted install). Both are UNIONED with any
 *  obligation a prior crashed maintenance already recorded. Third-party entries in an unrecoverable
 *  manifest are lost — reported, not silently dropped. */
function prepareMaintenanceState(mode: Mode): { manifestRebuilt: boolean; repairAllSeeded: boolean } {
  // Re-derive from BOTH a prior crashed maintenance's durable obligation and the current on-disk state.
  const prior = (() => {
    try {
      return readRecovery();
    } catch {
      return { rebuildFromDisk: true, repairAllSeeded: true }; // corrupt marker ⇒ recover conservatively
    }
  })();
  let manifestRebuilt = prior?.rebuildFromDisk ?? false;
  let repairAllSeeded = prior?.repairAllSeeded ?? false;

  const manifestCorrupt = (() => {
    try {
      loadExtensionsManifest();
      return false;
    } catch (error) {
      if (!(error instanceof CorruptExtensionsManifestError)) throw error;
      return true;
    }
  })();
  const inventoryMissing = extensionsInventoryMissing();
  const cursorCorrupt = (() => {
    try {
      readCursor();
      return false;
    } catch {
      return true;
    }
  })();
  manifestRebuilt = manifestRebuilt || manifestCorrupt || inventoryMissing;
  repairAllSeeded = repairAllSeeded || cursorCorrupt;

  // Persist the obligation BEFORE any destructive quarantine below, so a crash in between still leaves
  // a durable record the next run honors.
  if (manifestRebuilt || repairAllSeeded) writeRecovery({ rebuildFromDisk: manifestRebuilt, repairAllSeeded });

  if (manifestCorrupt) {
    const aside = quarantineExtensionsManifest();
    if (aside)
      console.error(
        c.red(`quarantined a corrupt extensions manifest → ${aside}`) +
          c.dim(" (any third-party extensions it recorded must be `cotal ext add`ed again)"),
      );
  }
  for (const aside of sanitizeCorruptCrashState()) console.error(c.dim(`quarantined a corrupt seed cursor → ${aside}`));
  // A stamp that is corrupt JSON, OR parses but is not valid semver (e.g. `0.bad.0`), makes the refresh
  // comparison throw — an auto boot then prescribes `--repair` and `--repair`/`--reset` re-throw the
  // SAME error forever (readStamp itself throws on corrupt JSON). Detect BOTH here, BEFORE any semver
  // use, and move the stamp aside so repair treats the prior generation as unknown (older), refreshes
  // and verifies, and writes a fresh valid stamp.
  let stampBad = false;
  try {
    const stamp = readStamp();
    stampBad = stamp !== undefined && !isValidSemver(stamp.generation);
  } catch {
    stampBad = true; // corrupt JSON
  }
  if (stampBad && existsSync(stampPath())) {
    const aside = `${stampPath()}.corrupt.${randomBytes(4).toString("hex")}`;
    renameSync(stampPath(), aside);
    console.error(c.dim(`quarantined an invalid version stamp → ${aside}`));
  }
  if (mode === "reset") {
    for (const aside of quarantineCorruptSeedState()) console.error(c.dim(`quarantined corrupt seed state → ${aside}`));
  }
  return { manifestRebuilt, repairAllSeeded };
}

/**
 * The ever-seeded set to reconcile against, per the prefix state and the mode. Pristine/legacy
 * prefixes initialize it; a witnessed prefix with a lost authority is fail-loud in auto/force,
 * recoverable via `--repair`, and reset-to-defaults via `--reset`.
 */
function resolveEverSeeded(mode: Mode, generation: string): Set<string> {
  if (mode === "reset") return new Set(); // recreate defaults: every built-in becomes never-seeded

  const witness = readWitness();
  if (!witness) {
    // No witness: a pristine prefix (nothing installed) or a legacy one (extensions predating the
    // seeder). Mark any OFFICIAL connector already in the manifest as seeded so a manually-added one
    // is not re-seeded; a static-import-era prefix has none, so all four seed fresh.
    return new Set(
      loadExtensionsManifest()
        .extensions.map((e) => officialNameOfPkg(e.pkg))
        .filter((n): n is string => !!n),
    );
  }

  // Union the live authority with its monotonic backup: a live set that lost ids (a truncated write
  // that still parsed) can only shrink, and the backup is a superset, so a removed connector is never
  // resurrected by such a loss.
  let merged: Set<string> | undefined;
  try {
    merged = everSeededUnion();
  } catch {
    merged = undefined; // corrupt → treated as lost below
  }
  if (merged) return merged;

  // Witness present but authority (and backup) lost.
  if (mode === "repair") {
    const recovered = recoverAuthorityFromBackup();
    if (!recovered)
      throw new Error(
        "connector seed authority is lost and no backup remains - removed-vs-never-seeded is unrecoverable; `cotal ext seed --reset` recreates defaults (this resurrects any deliberately-removed connector)",
      );
    console.error(c.dim("recovered the seed authority from its backup"));
    return recovered;
  }
  throw new Error(
    "connector seed authority is missing or corrupt - `cotal ext seed --repair` recovers it from the durable backup, or `--reset` recreates defaults (resurrecting removed connectors)",
  );
}

/** Install the staged built-ins as one set: one npm run and one verifier process. The set is built beside the
 *  installed connectors and replaces them only once every package passed, so an install that fails or is
 *  interrupted leaves them as they were. */
async function seedSet(
  staged: readonly (ExtensionInstallRequest & { name: string })[],
  generation: string,
  stopIfInterrupted: (signal?: InterruptSignal) => Promise<void>,
): Promise<void> {
  const { ExtensionAddInterrupted, installExtensionSet } = await import("../commands/ext.js");
  const started = Date.now();
  const names = staged.map(({ name }) => name);
  try {
    if (names.length > 1) console.error(c.dim(`Installing ${names.length} built-ins with npm …`));
    // Seeding progress is not the invoking command's output: the boot gate runs this ahead of whatever
    // command was typed, so on stdout it would land in front of that command's result.
    await installExtensionSet(staged, console.error, { isolate: true, seeding: true });
    for (const name of names) verifyInstalled(name, generation);
  } catch (error) {
    await stopIfInterrupted(error instanceof ExtensionAddInterrupted ? error.signal : undefined);
    const summary = `failed to seed ${names.length > 1 ? `connectors ${names.join(", ")}` : `connector "${names[0]}"`}`;
    if (isCommandFailure(error)) throw new CommandFailure(error.outcome, error.code, `${summary}: ${error.message}`,
      { cause: error, target: error.target, remedy: displayRemedy(`${error.remedy ?? "fix that"}, then run \`cotal ext seed --repair\``) });
    throw new SeedChildFailure(summary, (error instanceof Error ? error.message : String(error)).split("\n"));
  }
  console.error(`✓ ${names.length > 1 ? `${names.length} built-ins` : `built-in ${names[0]}`} reconciled (${((Date.now() - started) / 1000).toFixed(1)} s)`);
}

/** What the run that left this cursor was installing. */
function cursorTarget({ package: name, packages }: ReconcileCursor): string {
  return packages && packages.length > 1 ? `${packages.length} connectors` : `package "${name}"`;
}

/** The refusal after a seed that failed: what failed, and that `--repair` finishes it. */
function failedSeed(cursor: ReconcileCursor): Error {
  const reason = cursor.failed?.replace(FAILURE_GENERATION, "");
  return new Error(`a previous connector seed failed (${cursorTarget(cursor)}, phase ${cursor.phase}): ${reason} - fix that, then run \`cotal ext seed --repair\``);
}

function ambiguousSeedChild(path: string): Error {
  return new Error(`a connector seed may be mid-flight (marker ${path}) - if no cotal process is running, remove it, then run \`cotal ext seed --repair\``);
}

function seedRepairRefusal(cursor: ReconcileCursor | undefined, generation: string): Error {
  if (cursor?.failed) return failedSeed(cursor);
  if (!cursor) return new Error(
    "a previous connector repair was interrupted (recovery journal present; no live reconcile or seed child found) - " +
      "run `cotal ext seed --repair`",
  );
  const storeGeneration = readStamp()?.generation ?? "absent";
  return new Error(
    `a previous connector seed was interrupted (${cursorTarget(cursor)}, phase ${cursor.phase}; ` +
      `seed store generation ${storeGeneration}, running generation ${generation}; ` +
      "no live reconcile or seed child found) - run `cotal ext seed --repair`",
  );
}

/** Confirm a connector the reconcile claims to have (re)installed is recorded AND on disk at the
 *  seed generation with its entry file resolvable — so `--repair` can never clear the cursor and stamp
 *  success over a half-installed prefix (a surviving package.json with a missing entry is still broken)
 *  or a version-skewed payload (installed version != generation) that would silently mismatch core. */
function verifyInstalled(name: string, generation: string): void {
  const pkg = SEEDED_EXTENSIONS[name].pkg;
  const entry = installedEntry(name);
  if (!entry) throw new Error(`connector "${name}" (${pkg}) was expected in the manifest after seeding but is absent - rerun \`cotal ext seed --repair\``);
  const installed = installedExtensionPackage(pkg);
  if (!installed)
    throw new Error(`connector "${name}" (${pkg}) is recorded but not installed on disk - rerun \`cotal ext seed --repair\``);
  if (installed.version !== generation)
    throw new Error(`connector "${name}" (${pkg}) installed at version ${installed.version} but the seed generation is ${generation} (a version-skewed payload) - rerun \`cotal ext seed --repair\``);
  if (!entryPresent(pkg, installed))
    throw new Error(`connector "${name}" (${pkg}) is installed but its entry file is missing (a torn install) - rerun \`cotal ext seed --repair\``);
}

function verifyOperatorInstalled(pkg: string, generation: string): void {
  const entry = loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
  if (!entry) throw new Error(`extension ${pkg} was expected in the manifest after reconciliation but is absent`);
  const differs = operatorPackageDiffers(entry, generation);
  if (differs) throw new Error(`extension ${pkg} after reconciliation is ${differs}`);
}

/** The package's resolved entry file exists on disk. Used to
 *  detect a torn install where package.json survived a partial npm copy but the built dist did not. */
function entryPresent(pkg: string, installed: InstalledExtensionPackage): boolean {
  return existsSync(resolveExtensionEntry(extensionPackageDir(pkg), installed));
}

/** A seeded built-in's install on disk. It is intact only with a package.json carrying a version AND
 *  its entry file present; a partial tear (entry gone, package.json kept) or a corrupt package.json
 *  is torn, which a maintenance run reinstalls rather than stopping on. Where npm left out a package
 *  that the built-in can do without, it works and is incomplete, and a repair tries to get that package. */
function installState(name: string): "absent" | "torn" | "incomplete" | "intact" {
  const pkg = SEEDED_EXTENSIONS[name].pkg;
  let installed: ReturnType<typeof installedExtensionPackage>;
  try {
    installed = installedExtensionPackage(pkg);
  } catch (e) {
    if (e instanceof CorruptExtensionPackageError) return "torn";
    throw e;
  }
  if (!installed) return "absent";
  if (!entryPresent(pkg, installed)) return "torn";
  return missingOptional(installed, extensionsDir(), pkg).length ? "incomplete" : "intact";
}

function installedEntry(name: string): InstalledExtension | undefined {
  const pkg = SEEDED_EXTENSIONS[name].pkg;
  return loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
}

function officialNameOfPkg(pkg: string): string | undefined {
  return SEED_BUILTINS.find((name) => SEEDED_EXTENSIONS[name].pkg === pkg);
}

/** A DOWNGRADE never rewrites installed connector code without `--force`; an absent prior stamp counts
 *  as older, so an upgrade from an un-stamped prefix refreshes. Semver 2.0 precedence (prerelease
 *  ordering included), so `1.0.0-rc.1` < `1.0.0` and `1.0.10` > `1.0.9`. */
function isStrictlyNewer(a: string, b: string | undefined): boolean {
  return compareSemver(a, b ?? "0.0.0") > 0;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.rel[i] !== pb.rel[i]) return pa.rel[i] > pb.rel[i] ? 1 : -1;
  }
  // A release (no prerelease) outranks a prerelease of the same core version.
  if (!pa.pre.length && pb.pre.length) return 1;
  if (pa.pre.length && !pb.pre.length) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1; // fewer prerelease fields ⇒ lower precedence
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d > 0 ? 1 : -1;
    } else if (xn) return -1; // numeric identifiers rank below alphanumeric
    else if (yn) return 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
