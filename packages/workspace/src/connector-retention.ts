import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { executionIdentity } from "./execution-identity.js";
import { acquireLock, acquireLockAsync, inspectLock } from "./advisory-lock.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { assertExtensionPrefixIdle, claimExtensionMutationLock } from "./extension-mutation.js";
import { claimUpdateClosureAccess, claimUpdateClosureAccessAsync, installationWriter, liveUpdateClosureOwner } from "./update-closure.js";
import { readUpdateRecovery, type UpdateRecovery } from "./updates.js";
import { comparePeerVersions } from "./import-diagnosis.js";
import { connectorProcessHolds } from "./connector-process-holds.js";
import { connectorSetKey, legacyRetentionEntryKey, retentionEntryKey, retentionKey, windowsRetentionKey } from "./connector-set-key.js";
import { formatBytes, olderSetsSummary, recordSetSizes, setBytes } from "./connector-set-sizes.js";
import { protectedLocalDirectory, protectedResolvedDirectory } from "./protected-records.js";
import { CommandFailure } from "./output.js";
import { restoreManifestAccess } from "./manifest-access.js";
// extensions.js imports this module too; both only call each other's functions at run time, never while loading.
import { CorruptExtensionsManifestError, parseExtensionsManifestBytes } from "./extensions.js";
import { localWriterGapBatchWin32, localWriterGapWin32 } from "./windows-writer-check.js";
import { bootIdentity, holderDead, holderStart, type ConnectorHolder } from "./connector-holder-identity.js";
import { claimDowngradeSource, sameConnectorTree } from "./connector-copy-source.js";
import { hostedConnectorExecution, restoreHostedSelection } from "./hosted-connector-selection.js";
import { parseSelection, UnreadableConnectorSelection, type Selection } from "./connector-selection-record.js";
export { bindHostedConnectorVersion } from "./hosted-connector-selection.js";
export { UnreadableConnectorSelection } from "./connector-selection-record.js";

/** Every live or unproven holder in a set, as the copy it pins. `undefined` pins every copy: a holder with no
 *  copy recorded, an unreadable holder, or a set from before holders were recorded. */
function liveHolderRoots(path: string, unpublished = false): Set<string | undefined> {
  const live = new Set<string | undefined>();
  // No marker means this release predates durable seat provenance.
  const marker = readRetentionRecord(join(path, "holders-v1.json"), 128);
  if (marker ? marker.toString("utf8") !== '{"v":1}\n' : !unpublished) return live.add(undefined);
  const directory = join(path, "holders");
  if (unpublished && !lstatSync(directory, { throwIfNoEntry: false })) return live;
  ownedAncestors(directory);
  for (const name of readdirSync(directory)) {
    const file = join(directory, name);
    const bytes = readRetentionRecord(file, 8192);
    if (!bytes) { live.add(undefined); continue; }
    let holder: ConnectorHolder;
    try { holder = JSON.parse(bytes.toString("utf8")) as ConnectorHolder; }
    catch { live.add(undefined); continue; }
    if (holder.v !== 1 || typeof holder.manager !== "string" || typeof holder.agent !== "string") { live.add(undefined); continue; }
    if (holderDead(holder)) continue;
    live.add(typeof holder.root === "string" && holder.root ? holder.root : undefined);
  }
  return live;
}

function setHasHolders(path: string, unpublished = false): boolean {
  return liveHolderRoots(path, unpublished).size > 0;
}

/** Reserve before launch so even a Manager killed during spawn leaves a conservative holder. */
export async function retainConnectorSeat(manager: string, agent: string, localLaunch = false): Promise<SeatHolder> {
  if (!windowsPin()) {
    const id = identity();
    if (!id || currentConfig(id) === undefined) return inactiveSeatHolder;
  }
  const release = await claimUpdateClosureAccessAsync(localLaunch);
  try {
    const pinned = windowsPin();
    const id = pinned ? undefined : identity();
    if (!pinned && (!id || currentConfig(id) === undefined)) return inactiveSeatHolder;
    const set = pinned ? dirname(pinned.root) : id!.path;
    ownedAncestors(set);
    const pin = await acquireLockAsync(connectorSetLockPath(set, ".connector-pin.lock"), SET_PIN_OPTIONS);
    try { return recordSeatHolder(set, pinned?.root ?? (id && (pinnedRoot(id) ?? currentConfig(id))), manager, agent); }
    finally { pin.release(); }
  } finally { release(); }
}

type SeatHolder = { active: boolean; launched(pid?: number): void; ended(): void };
const inactiveSeatHolder: SeatHolder = Object.freeze({ active: false, launched() {}, ended() {} });

function recordSeatHolder(set: string, root: string | undefined, manager: string, agent: string): SeatHolder {
  const holder: ConnectorHolder = { v: 1, manager, agent, ...(root !== undefined ? { root } : {}) };
  const directory = join(set, "holders");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  ownedAncestors(directory);
  const file = join(directory, `${randomBytes(16).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
  return {
    active: true,
    launched(pid) {
      const boot = bootIdentity(), start = pid === undefined ? undefined : holderStart(pid);
      if (pid === undefined || !boot || !start) return;
      holder.custody = { pid, start, boot };
      const pending = `${file}.${randomBytes(8).toString("hex")}`;
      try {
        writeFileSync(pending, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
        renameSync(pending, file);
      } catch { /* The reserved identity-less holder still protects the set. */ }
      finally { try { rmSync(pending, { force: true }); } catch { /* Stale holders retain the set. */ } }
    },
    ended() { try { rmSync(file, { force: true }); } catch { /* Stale holders retain the set. */ } },
  };
}

/** Reasons read from durable records alone. A set with none of them is still only a candidate: removing it also
 *  needs the process check, since a reservation covers Manager-launched seats and nothing else. */
function durableSetReason(id: NonNullable<ReturnType<typeof identity>>, path: string): string | undefined {
  ownedAncestors(path);
  const files = readdirSync(path);
  if (files.some(name => name.startsWith("selection.json.corrupt.") || name === ".retired-cotal")) return "connector recovery files are present";
  if (setHasHolders(path, !readRetentionRecord(join(path, "holders-v1.json"), 128))) return "a seat holder is live or its exit cannot be verified";
  const selection = join(path, "selection.json");
  const bytes = readRetentionRecord(selection, 8192);
  if (bytes) {
    const record = parseSelection(bytes, selection);
    if (record.entry !== id.entry || record.version !== basename(path)) return "the connector selection does not match this installation";
    selectedRoot(record.root, path, selectionDiffers);
  }
  for (const name of files.filter(name => /^cotal(?:-[a-f0-9]{16})?$/.test(name))) {
    const reason = connectorWriterReason(join(path, name));
    if (reason) return reason;
  }
}

function connectorWriterReason(config: string): string | undefined {
  ownedDirectory(config);
  if (lstatSync(join(config, "seed"), { throwIfNoEntry: false })) ownedDirectory(join(config, "seed"));
  for (const file of [".extensions-promotion.json", ".extensions.lock.npm-child", "seed/reconcile.cursor.json", "seed/reconcile.child.json", "seed/reconcile.recovery.json"]) {
    if (lstatSync(join(config, file), { throwIfNoEntry: false })) return "connector writes or recovery are unfinished";
  }
  for (const file of [".extensions.lock", ".extensions.lock.update", "seed/reconcile.lock"]) {
    if (inspectLock(join(config, file)).state === "active") return "a connector writer is active";
  }
}

/**
 * Run `body` holding this set's pin lock. The update closure belongs to one Cotal home, but the copies live in the
 * shared config folder, where a process of another home (a Manager started with another COTAL_HOME) reads the
 * selection and writes its holder. This lock sits in the set itself, so reading the selection and writing the holder
 * that names it is one step for every home, and a prune never runs between them. It is held for milliseconds.
 */
type ConnectorSetLock = ".connector-pin.lock" | ".connector-write.lock";

function connectorSetLockPath(set: string, name: ConnectorSetLock): string {
  const path = join(set, name);
  if (process.platform === "win32") {
    for (const record of [path, `${path}.reclaim`]) {
      const stat = lstatSync(record, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1) throw new Error(`connector set lock is not a private file: ${record}`);
      assertWindowsRetentionPath(record);
    }
  }
  return path;
}

function inspectConnectorSetLock(set: string, name: ConnectorSetLock) {
  return inspectLock(connectorSetLockPath(set, name));
}

const SET_PIN_OPTIONS = { label: "a connector copy pin", waitMs: 60_000 };

function withSetPin<T>(id: { path: string }, body: () => T, waitMs = SET_PIN_OPTIONS.waitMs): T {
  // Only for a set that exists (a selection was read from it): the lock never creates the set.
  ownedAncestors(id.path);
  const lock = acquireLock(connectorSetLockPath(id.path, ".connector-pin.lock"), { ...SET_PIN_OPTIONS, waitMs });
  try { return body(); } finally { lock.release(); }
}

/** Where a set records that a connector write made or replaced one of its copies. */
const writtenRecord = (root: string) => join(dirname(root), ".connector-written", basename(root));

function recordWritten(root: string): void {
  const record = writtenRecord(root);
  mkdirSync(dirname(record), { mode: 0o700, recursive: true });
  if (process.platform === "win32") {
    ownedDirectory(dirname(record));
    if (writtenCopy(root)) return;
    writeFileSync(record, "", { flag: "wx", mode: 0o600 });
  } else writeFileSync(record, "", { mode: 0o600 });
}

function writtenCopy(root: string): boolean {
  const record = writtenRecord(root);
  const stat = lstatSync(record, { throwIfNoEntry: false });
  if (!stat) return false;
  if (process.platform === "win32") {
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("connector copy marker is not a private file");
    ownedDirectory(dirname(record));
    assertWindowsRetentionPath(record);
  }
  return true;
}

/** Free earlier copies only if the set's pin lock is free now. A pin in progress keeps its copy, and the next start
 *  or write frees what is left, so a cleanup never waits on another process (one that may be waiting on this one). */
function pruneIfPinFree(id: { entry: string; version: string; path: string }): void {
  let lock: { release(): void };
  try { lock = acquireLock(connectorSetLockPath(id.path, ".connector-pin.lock"), { label: "a connector copy pin", waitMs: 0 }); }
  catch { return; }
  try { pruneRetiredCopies(id); } finally { lock.release(); }
}

/**
 * Remove earlier copies of this version's connectors that nothing still uses. A copy goes only when it isn't the
 * selected one, isn't the update rollback's, no live holder names it, and no holder in the set leaves its copy
 * unrecorded. It also goes only when a connector write recorded that it made or replaced that copy: a copy no write
 * accounts for, such as one a selection record named before it was set aside as unreadable, is never removed.
 * Anything unreadable keeps every copy. Nothing goes while another process is writing this set: its unpublished
 * working copy is not selected and not yet held. The caller holds this set's pin lock, so no process of any Cotal
 * home is between reading the selection and writing the holder that names it.
 */
function pruneRetiredCopies(id: { entry: string; version: string; path: string }): void {
  try {
    const writer = inspectConnectorSetLock(id.path, ".connector-write.lock");
    if (writer.state === "active" && (process.platform === "win32" || writer.owner.pid !== process.pid)) return;
    const selected = currentConfig(id);
    if (selected === undefined) return;
    const lineage = process.platform === "win32" ? previousConfig(id) : undefined;
    const snapshot = readUpdateRecovery()?.snapshot;
    const rollback = snapshot && /^\.update-snapshot-/.test(basename(snapshot)) ? dirname(resolve(snapshot)) : undefined;
    const live = liveHolderRoots(id.path);
    if (live.has(undefined)) return;
    for (const name of readdirSync(id.path)) {
      if (!/^cotal(?:-[a-f0-9]{16})?$/.test(name)) continue;
      const root = join(id.path, name);
      if (sameConfigPath(root, selected) || (rollback && sameConfigPath(root, rollback))) continue;
      if (lineage && sameConfigPath(lineage, root)) continue;
      if ([...live].some(held => held !== undefined && sameConfigPath(held, root))) continue;
      if (!writtenCopy(root)) continue;
      try {
        if (process.platform === "win32" && connectorWriterReason(root)) continue;
        ownedDirectory(root);
        removeRetiredConnectorTree(root);
        rmSync(writtenRecord(root), { force: true });
      } catch { console.error(`connector copy cleanup: could not remove ${name}; the newer copy stays selected`); }
    }
  } catch { /* Unreadable holder or selection state keeps every copy. */ }
}

const PROOF_SCAN_MS = 30_000, AUTOMATIC_SCAN_MS = 100;

function olderSetNames(id: NonNullable<ReturnType<typeof identity>>): string[] {
  const sets = dirname(id.path);
  if (!lstatSync(sets, { throwIfNoEntry: false })) return [];
  ownedAncestors(sets);
  return readdirSync(sets).filter(name => /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(name) && comparePeerVersions(name, id.version) === -1);
}

/** Each older set with the reason it stays, or none when nothing uses it. Durable records decide first; the sets
 *  they leave share one process check, which runs only when there is a set it could free. */
function olderConnectorSets(id: NonNullable<ReturnType<typeof identity>>, holders: readonly (string | undefined)[] | undefined, scanMs: number) {
  const snapshot = readUpdateRecovery()?.snapshot;
  const rollbackConfig = snapshot && /^\.update-snapshot-/.test(basename(snapshot)) ? dirname(resolve(snapshot)) : undefined;
  const rollbackSet = rollbackConfig && /^cotal(?:-[a-f0-9]{16})?$/.test(basename(rollbackConfig)) ? dirname(rollbackConfig) : undefined;
  const unreadable = "holder or connector state could not be read";
  const verdicts = olderSetNames(id).map((name): { path: string; reason: string | undefined } => {
    const path = join(dirname(id.path), name);
    try {
      return { path, reason: (rollbackSet && sameConfigPath(rollbackSet, path)) ? ROLLBACK_KEPT
        : holders?.includes(name) ? "a running process reported this version"
        : holders?.some(version => version === undefined || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) ? "a running process did not report a valid version"
        : durableSetReason(id, path) };
    } catch { return { path, reason: unreadable }; }
  });
  const candidates = verdicts.filter(verdict => !verdict.reason);
  if (!candidates.length) return verdicts;
  if (scanMs === PROOF_SCAN_MS && process.platform === "linux") console.error(`Checking running processes before removing ${candidates.length} older connector ${candidates.length === 1 ? "set" : "sets"}...`);
  const holds = connectorProcessHolds(id, holders !== undefined, scanMs);
  for (const verdict of candidates) {
    try { verdict.reason = holds.forSet(verdict.path) ?? (readRetentionRecord(join(verdict.path, "holders-v1.json"), 128) ? undefined : holds.legacy); }
    catch { verdict.reason = unreadable; }
  }
  return verdicts;
}

const ROLLBACK_KEPT = "an update can still roll back to it";

/** Reclaim older sets only after selecting this installation's reconciled connector graph. A reporting caller (an
 *  update) gives the process check time to finish; the silent automatic seed tries briefly and keeps what it cannot
 *  prove. The set an update can still roll back to is kept on purpose while that update runs, so it is not reported. */
export function pruneRetainedConnectorConfig(holders?: readonly (string | undefined)[], report = false, verifiedVersion?: string): void {
  const kept = report ? new Map<string, string>() : undefined;
  pruneConnectorSets(holders, kept, verifiedVersion);
  for (const [path, reason] of kept ?? []) if (reason !== ROLLBACK_KEPT) console.error(`Connector set ${basename(path)} kept: ${reason}.`);
}

/** Removes the older sets nothing uses. With `kept` it is a full proof: the scan may take up to 30 s, and the sizes
 *  of the sets that stay are recorded for later reports. Undefined when it did not inspect the sets. */
function pruneConnectorSets(holders?: readonly (string | undefined)[], kept?: Map<string, string>, verifiedVersion?: string): ReadonlyMap<string, number> | undefined {
  try {
    const id = identity(verifiedVersion);
    if (!id || installationWriter()) return;
    if (!lstatSync(id.path, { throwIfNoEntry: false })) return;
    const release = claimUpdateClosureAccess();
    try {
      const selected = currentConfig(id);
      if (!selected || selected !== previousConfig(id) || updateSnapshot(id) || (!holders && readUpdateRecovery())) return;
      const stayed: string[] = [];
      for (const { path, reason } of olderConnectorSets(id, holders, kept ? PROOF_SCAN_MS : AUTOMATIC_SCAN_MS)) {
        if (reason) { kept?.set(path, reason); stayed.push(path); continue; }
        try { removeRetiredConnectorTree(path); }
        catch { stayed.push(path); console.error(`Connector cleanup could not remove ${basename(path)}. The current connectors remain selected.`); }
      }
      if (!kept || process.platform === "win32") return new Map();
      try { return recordSetSizes(dirname(id.path), stayed, readRetentionRecord, sizeBudget(PROOF_SCAN_MS, Infinity)); }
      catch { return new Map(); }
    } finally { release(); }
  } catch { /* Cleanup must not fail a successful reconcile. */ }
}

function keptSetLine(path: string, reason: string, bytes?: number, separate = false): string {
  const next = separate ? "Leave it in place for that installation."
    : process.platform !== "linux" ? "Leave it in place. Cleanup requires Linux process checks."
    : reason.startsWith("the process check did not finish") ? "Run `cotal ext seed` again when the system is less busy."
    : reason === "local process liveness could not be verified" ? "Run `cotal ext seed` again when local processes can be inspected."
    : reason.startsWith("a Cotal process ") || reason.startsWith("a running ") ? "Run `cotal ext seed` again after the process exits."
    : "Run `cotal ext seed` again to retry cleanup.";
  return `Connector set ${basename(path)} kept (${bytes === undefined ? "size unavailable" : `${formatBytes(bytes)} on disk`}): ${reason}. ${next}`;
}

function sizeBudget(ms: number, entries: number): () => void {
  let deadline: number | undefined, remaining = entries;
  return () => {
    const now = performance.now();
    deadline ??= now + ms;
    if (--remaining < 0 || now >= deadline) throw new Error("connector size is unavailable");
  };
}

/** Read-only retention notes for the selected installation: one line for its older sets, which runs no process
 *  check, and one per set of a separate installation. */
export function retainedConnectorNotes(): string[] {
  return connectorNotes();
}

/** Reclaim the sets, then say why each one that stays is kept. */
export function pruneRetainedConnectorNotes(): string[] {
  const kept = new Map<string, string>();
  const sizes = pruneConnectorSets(undefined, kept);
  return connectorNotes(sizes && { kept, sizes });
}

function connectorNotes(pruned?: { kept: ReadonlyMap<string, string>; sizes: ReadonlyMap<string, number> }): string[] {
  const notes: string[] = [];
  const step = sizeBudget(50, 5000);
  try {
    const id = identity();
    if (!id || installationWriter()) return notes;
    if (pruned) {
      for (const [path, reason] of pruned.kept) notes.push(keptSetLine(path, reason, pruned.sizes.get(basename(path))));
    } else {
      const next = process.platform === "linux" ? "Run `cotal ext seed` to remove the ones nothing uses." : "Cotal keeps them because cleanup requires Linux process checks.";
      const summary = olderSetsSummary(dirname(id.path), olderSetNames(id), readRetentionRecord, step, next);
      if (summary) notes.push(summary);
    }
    const installs = dirname(dirname(dirname(id.path)));
    if (!lstatSync(installs, { throwIfNoEntry: false })) return notes;
    ownedAncestors(installs);
    for (const key of readdirSync(installs)) {
      const sets = join(installs, key, "sets");
      const shortKey = process.platform === "win32" && /^[a-f0-9]{24}$/.test(key);
      if ((!shortKey && !/^[a-f0-9]{64}$/.test(key)) || sets === dirname(id.path) ||
          (process.platform === "win32" && sets === legacyWindowsSets(id.entry))) continue;
      try {
        const record = readLineage(sets);
        if (!record || (shortKey ? windowsRetentionKey(record.entry) : retentionKey(record.entry)) !== key || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(record.version) || comparePeerVersions(record.version, id.version) !== -1) continue;
        const path = join(sets, record.version);
        selectedRoot(record.root, path, selectionDiffers);
        let bytes: number | undefined;
        try { bytes = setBytes(path, step); } catch { /* No estimate for a set that could not be measured. */ }
        notes.push(keptSetLine(path, `it belongs to a separate installation at ${record.entry.replace(/[\p{Cc}\p{Cf}]/gu, "?")}`, bytes, true));
      } catch { /* A foreign selection that cannot be validated is left untouched. */ }
    }
  } catch { /* A retention note must not fail the command. */ }
  return notes;
}

const selectionDiffers = "connector retention selection differs from this installation";

function writeSelection(path: string, record: Selection): void {
  const pending = join(dirname(path), `.selection-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(pending, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } finally { rmSync(pending, { force: true }); }
}

/** Platforms where connector retention is on. */
function retentionOs(): boolean {
  return process.platform === "linux" || process.platform === "darwin" || process.platform === "win32";
}
/** The desktop app's bundled runtime on Windows has no retention proof yet, so it keeps one connector root there.
 *  On Linux and macOS it is keyed by its installed path like any other installation. */
function desktopRuntimeWithoutRetention(loaded: string, logical: string): boolean {
  return process.platform === "win32" && (existsSync(join(loaded, "desktop-runtime.json")) || existsSync(join(logical, "desktop-runtime.json")));
}
function identity(verifiedVersion?: string): { entry: string; version: string; path: string } | undefined {
  if (!retentionOs()) return;
  const execution = hostedConnectorExecution?.execution ?? executionIdentity();
  if (!execution) return;
  const loaded = dirname(dirname(execution.loadedEntry));
  const logical = dirname(dirname(execution.logicalEntry));
  if ([loaded, logical].some(root => basename(root) === "bin" && (existsSync(join(dirname(root), "implementations")) || existsSync(join(dirname(root), "pnpm-workspace.yaml"))))) return;
  // On Linux and macOS a repair or an add from the app also works on a copy beside the one its running agents use.
  if (desktopRuntimeWithoutRetention(loaded, logical)) return;
  const version: unknown = verifiedVersion ?? hostedConnectorExecution?.version ?? JSON.parse(readFileSync(join(loaded, "package.json"), "utf8")).version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) throw new Error("connector selection has no valid version");
  const entry = retentionEntryKey(execution.logicalEntry);
  return { entry, version, path: join(globalConfigDir(), "installs", connectorSetKey(execution.logicalEntry), "sets", version) };
}

function ownedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    if (process.platform === "win32") { assertWindowsRetentionPath(path); return; }
    if (stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0) return;
  }
  throw new Error(`connector retention directory is not private: ${path}`);
}

function assertWindowsRetentionPath(path: string, requireEntryOwner = true): void {
  const gap = localWriterGapWin32(path, requireEntryOwner);
  if (gap) throw new Error(`connector retention path is not private: ${gap.path} ${gap.reason}`);
}

function readRetentionRecord(path: string, limit: number): Buffer | undefined {
  if (process.platform === "win32") {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error(`connector retention record is not a private file: ${path}`);
    assertWindowsRetentionPath(path);
  }
  return readLocalRecordSource(path, limit, true);
}

function resolveRetentionDirectory(path: string, what: string): string {
  if (process.platform === "win32") assertWindowsRetentionPath(path, path === resolve(globalConfigDir()));
  return protectedResolvedDirectory(path, what);
}
function ownedAncestors(path: string): void {
  const config = resolve(globalConfigDir());
  if (process.platform !== "win32") protectedResolvedDirectory(config, "the connector config folder");
  for (let parent = path; parent !== config; parent = dirname(parent)) {
    if (parent === dirname(parent)) throw new Error("connector retention escaped its config directory");
    ownedDirectory(parent);
  }
  if (process.platform === "win32") ownedDirectory(config);
}

function recordedConfigBase(saved: string, expected: string, config: string): string | undefined {
  if (expected !== config && !expected.startsWith(`${config}${sep}`)) return;
  const suffix = expected.slice(config.length);
  if (!isAbsolute(saved) || !saved.endsWith(suffix)) return;
  const base = saved.slice(0, saved.length - suffix.length);
  if (base && resolve(base) === base) return base;
}

// Only the config base may be an alias. Managed descendants keep their fixed path and no-link checks.
function sameConfigPath(saved: string, expected: string): boolean {
  if (saved === expected) return true;
  const config = resolve(globalConfigDir());
  const base = recordedConfigBase(saved, expected, config);
  return !!base && sameConfigBase(base, config);
}

function sameConfigBase(left: string, right: string): boolean {
  const what = "the connector config folder";
  return existsSync(left) && existsSync(right) && resolveRetentionDirectory(left, what) === resolveRetentionDirectory(right, what);
}

function resolveSelectedRoot(saved: string, set: string, expected: string): string | undefined {
  if (saved === expected) return saved;
  const config = resolve(globalConfigDir());
  const oldBase = recordedConfigBase(dirname(saved), set, config);
  if (!oldBase) return;
  if (sameConfigBase(oldBase, config)) return saved;
  // A move is accepted for protected selections only, never for update snapshots.
  if (basename(oldBase) !== basename(config) || lstatSync(oldBase, { throwIfNoEntry: false })) return;
  let ancestor = dirname(oldBase);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  resolveRetentionDirectory(ancestor, "the former connector config folder");
  return expected;
}

function selectionMismatch(saved: string, expected: string, mismatch: string, cause?: unknown): Error {
  const reason = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : undefined;
  const detail = reason ? ` (${JSON.stringify(reason)})` : "";
  return new Error(
    `${mismatch}: recorded root ${JSON.stringify(saved)}, expected path ${JSON.stringify(expected)}${detail}. ` +
    "Restore access to the original location, then return the intact Cotal configuration there or restore it there from a backup. " +
    "Set XDG_CONFIG_HOME to the parent of that cotal configuration folder before retrying. Keep the selection records with the connector set",
    { cause },
  );
}

function resolveSelection(saved: string, set: string, mismatch: string): { root: string; expected: string } {
  const name = basename(saved), expected = join(set, name);
  if (saved !== join(dirname(saved), name) || !/^cotal(?:-[a-f0-9]{16})?$/.test(name))
    throw selectionMismatch(saved, set, mismatch);
  let root: string | undefined;
  try { root = resolveSelectedRoot(saved, set, expected); }
  catch (cause) { throw selectionMismatch(saved, expected, mismatch, cause); }
  if (root === undefined) throw selectionMismatch(saved, expected, mismatch);
  return { root, expected };
}

function selectedRoot(saved: string, set: string, mismatch: string, prepare?: (path: string) => void): string {
  const { root, expected } = resolveSelection(saved, set, mismatch);
  const moved = root !== saved;
  try {
    if (moved) {
      prepare?.(set);
      ownedDirectory(set);
      if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
        throw selectionMismatch(saved, expected, mismatch, "the moved connector root is a symbolic link");
    }
    prepare?.(expected);
    if (!moved) ownedDirectory(set);
    ownedDirectory(root);
  } catch (cause) {
    if (moved && (cause as NodeJS.ErrnoException).code === "ENOENT")
      throw selectionMismatch(saved, expected, mismatch, cause);
    throw cause;
  }
  for (const name of ["seed", "extensions"]) {
    const path = join(root, name), stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && moved) throw selectionMismatch(saved, expected, mismatch, `the moved ${name} directory is missing`);
    if (moved && stat?.isSymbolicLink()) throw selectionMismatch(saved, expected, mismatch, `the moved ${name} directory is a symbolic link`);
    if (stat && !stat.isDirectory()) throw new Error(`retained connector state is not a real directory: ${path}`);
    if (stat && process.platform === "win32") assertWindowsRetentionPath(path);
  }
  if (moved && !lstatSync(join(root, "extensions", "extensions.json"), { throwIfNoEntry: false })?.isFile())
    throw selectionMismatch(saved, expected, mismatch, "the moved extensions manifest is missing or not a real file");
  return root;
}

function readLineage(sets: string): Selection | undefined {
  const path = join(sets, "current.json");
  if (!lstatSync(sets, { throwIfNoEntry: false })) return;
  ownedAncestors(sets);
  const bytes = readRetentionRecord(path, 8192);
  return bytes ? parseSelection(bytes, path) : undefined;
}

function previousConfig(id: { entry: string; path: string }, prepare?: (path: string) => void): string | undefined {
  let sets = dirname(id.path);
  let record = readLineage(sets);
  if (!record && process.platform === "win32") {
    // Inherit into the short layout without moving a root that an older process may still use.
    sets = legacyWindowsSets(id.entry);
    record = readLineage(sets);
  }
  if (!record) return previousInstallationConfig(id, prepare);
  const versionDir = join(sets, record.version);
  const mismatch = "invalid previous connector retention selection";
  if (record.entry !== id.entry || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(record.version)) throw new Error(mismatch);
  return selectedRoot(record.root, versionDir, mismatch, prepare);
}

/** Find state written before known installer version/cache segments became part of the stable install identity. */
function previousInstallationConfig(id: { entry: string; path: string }, prepare?: (path: string) => void): string | undefined {
  const installs = dirname(dirname(dirname(id.path)));
  if (!lstatSync(installs, { throwIfNoEntry: false })) return;
  ownedAncestors(installs);
  const candidates: { sets: string; record: Selection }[] = [];
  for (const key of readdirSync(installs)) {
    if (key === basename(dirname(dirname(id.path))) || !/^(?:[a-f0-9]{24}|[a-f0-9]{64})$/.test(key)) continue;
    const sets = join(installs, key, "sets");
    let candidate: Selection | undefined;
    try { candidate = readLineage(sets); }
    catch (error) { throw new Error(`cannot establish connector retention lineage from ${sets}`, { cause: error }); }
    if (!candidate) continue;
    if (retentionEntryKey(candidate.entry) !== id.entry) continue;
    const digest = createHash("sha256").update(legacyRetentionEntryKey(candidate.entry)).digest("hex");
    if (key !== (key.length === 24 ? digest.slice(0, 24) : digest))
      throw new Error("invalid previous connector installation lineage");
    candidates.push({ sets, record: candidate });
  }
  if (!candidates.length) return;
  let newest = candidates[0]!;
  let newestAmbiguous = false;
  for (const candidate of candidates.slice(1)) {
    const order = comparePeerVersions(candidate.record.version, newest.record.version);
    if (order === undefined) throw new Error(`ambiguous connector retention lineage for ${id.entry}`);
    if (order === 0) newestAmbiguous = true;
    if (order === 1) { newest = candidate; newestAmbiguous = false; }
  }
  if (newestAmbiguous) throw new Error(`ambiguous connector retention lineage for ${id.entry}`);
  for (const candidate of candidates) {
    if (!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(candidate.record.version))
      throw new Error("invalid previous connector installation lineage");
    selectedRoot(candidate.record.root, join(candidate.sets, candidate.record.version), "invalid previous connector installation lineage");
  }
  return selectedRoot(newest.record.root, join(newest.sets, newest.record.version), "invalid previous connector installation lineage", prepare);
}

function legacyWindowsSets(entry: string): string {
  return join(globalConfigDir(), "installs", retentionKey(entry), "sets");
}

function rejectLinkedSet(id: { entry: string; version: string; path: string }, refuse: () => never): void {
  if (!lstatSync(id.path, { throwIfNoEntry: false })?.isSymbolicLink()) return;
  // The version directory cannot attest to its own selection when it is a link.
  let record: Selection | undefined;
  try { record = readLineage(dirname(id.path)); }
  catch { /* Without protected lineage, report the link without guessing its former location. */ }
  if (record?.entry === id.entry && record.version === id.version) {
    const { root, expected } = resolveSelection(record.root, id.path, selectionDiffers);
    if (root !== record.root)
      throw selectionMismatch(record.root, expected, selectionDiffers, `the moved version directory ${id.path} is a symbolic link`);
  }
  refuse();
}

/** Identify the snapshot's config root without following links inside a retained set. */
export function updateSnapshotConfig(record: UpdateRecovery): string | undefined {
  return snapshotConfig(record.snapshot, record.previous);
}

/** Positive proof for launch admission only. A failed local snapshot lookup is not proof of foreign ownership. */
export function foreignUpdateInstallation(record: UpdateRecovery): boolean {
  try {
    const own = identity();
    const journal = record.execution, snapshot = record.snapshot;
    if (!own || !journal || !snapshot || !isAbsolute(journal) || resolve(journal) !== journal ||
        basename(journal) !== "execution.json" || !/^\.transaction-[A-Za-z0-9]+$/.test(basename(dirname(journal)))) return false;
    protectedLocalDirectory(dirname(journal));
    const bytes = readRetentionRecord(journal, 4 * 1024 * 1024);
    if (!bytes) return false;
    const tx = JSON.parse(bytes.toString("utf8"));
    const installed: unknown = tx?.installed;
    if (tx?.v !== 1 || typeof installed !== "string" || !isAbsolute(installed) || resolve(installed) !== installed ||
        basename(installed) !== "cotal-ai" || basename(dirname(installed)) !== "node_modules" ||
        dirname(dirname(journal)) !== join(dirname(dirname(installed)), ".cotal-generations") ||
        typeof tx.previous?.manifest !== "string" || typeof tx.previous.bootstrap !== "string" ||
        typeof tx.target?.id !== "string" || !/^[a-f0-9]{32}$/.test(tx.target.id) || tx.target.version !== record.target ||
        typeof tx.target.inventorySha256 !== "string" || !/^[a-f0-9]{64}$/.test(tx.target.inventorySha256) ||
        tx.target.root !== join(dirname(dirname(journal)), tx.target.id, "cotal-ai")) return false;
    const entry = join(installed, "dist/cotal.js");
    if (realpathSync.native(entry) !== entry || !lstatSync(entry).isFile()) return false;
    if (tx.launchEntry !== undefined && (typeof tx.launchEntry !== "string" || !isAbsolute(tx.launchEntry) || realpathSync.native(tx.launchEntry) !== entry)) return false;
    const prior = JSON.parse(tx.previous.manifest);
    const earlier = tx.previous.descriptor;
    if (prior?.name !== "cotal-ai" || prior.bin?.cotal !== "./dist/cotal.js" ||
        (earlier === null ? prior.version !== record.previous : earlier?.v !== 1 || earlier.generation?.version !== record.previous ||
         earlier.binding?.bootstrapSha256 !== createHash("sha256").update(tx.previous.bootstrap).digest("hex"))) return false;
    const key = retentionKey(entry);
    const ownKey = basename(dirname(dirname(own.path)));
    if (key === ownKey) return false;
    const otherSet = join(globalConfigDir(), "installs", key, "sets", record.previous);
    if (basename(snapshot) === ".update-snapshot-" || !snapshotConfig(snapshot, record.previous, otherSet) ||
        !sameConfigPath(dirname(dirname(snapshot)), otherSet)) return false;
    ownedAncestors(snapshot);
    accessSync(snapshot, constants.R_OK | constants.X_OK);
    return true;
  } catch { return false; }
}

function snapshotConfig(path: string | undefined, previous?: string, selectedPath?: string): string | undefined {
  if (!path || resolve(path) !== path || !basename(path).startsWith(".update-snapshot-")) return;
  const config = dirname(path);
  const base = resolve(globalConfigDir());
  if (sameConfigPath(config, base)) return config;
  const id = !selectedPath || process.platform === "win32" ? identity() : undefined;
  const selected = selectedPath ?? id?.path;
  const generation = dirname(config), version = basename(generation);
  const sets = selected && (sameConfigPath(dirname(generation), dirname(selected)) ? dirname(selected)
    : process.platform === "win32" && id && sameConfigPath(dirname(generation), legacyWindowsSets(id.entry)) ? legacyWindowsSets(id.entry) : undefined);
  if (!sets || (previous !== undefined && version !== previous) ||
      !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) || !/^cotal(?:-[a-f0-9]{16})?$/.test(basename(config))) return;
  if (!lstatSync(base, { throwIfNoEntry: false })) return config;
  resolveRetentionDirectory(base, "the connector config folder");
  const expected = join(sets, version, basename(config));
  let parent = base;
  for (const part of relative(base, expected).split(sep)) {
    parent = join(parent, part);
    if (!lstatSync(parent, { throwIfNoEntry: false })) break;
    ownedDirectory(parent);
  }
  return config;
}

function extensionStageConfig(): boolean {
  // Extension validation temporarily selects its private stage through XDG_CONFIG_HOME.
  const parent = dirname(globalConfigDir());
  return (basename(parent) === "config" && basename(dirname(parent)).startsWith(".extensions.stage-")) ||
    (process.platform === "win32" && /^\.s-[A-Za-z0-9]{6}$/.test(basename(parent)));
}

function updateSnapshot(id: { entry: string; version: string; path: string }): string | undefined {
  if (extensionStageConfig()) return;
  if (process.env.COTAL_UPDATE_PARENT !== String(process.ppid)) return;
  const record = readUpdateRecovery();
  if (!record || record.phase !== "replacing" || record.target !== id.version || record.owner?.pid !== process.ppid || !liveUpdateClosureOwner(record) || !record.snapshot) return;
  const snapshot = record.snapshot;
  if (!snapshotConfig(snapshot, undefined, id.path)) {
    if (record.reconcileWithoutSnapshot && record.execution) return;
    throw new Error("update connector snapshot does not belong to this installation");
  }
  ownedDirectory(snapshot);
  return snapshot;
}

function currentConfig(id: { entry: string; version: string; path: string }, prepare?: (path: string) => void): string | undefined {
  rejectLinkedSet(id, () => { throw new Error(`connector retention directory is not private: ${id.path}`); });
  if (existsSync(id.path)) ownedAncestors(id.path);
  const path = join(id.path, "selection.json");
  const bytes = readRetentionRecord(path, 8192);
  if (!bytes) {
    const snapshot = updateSnapshot(id);
    if (snapshot) return;
    const previous = previousConfig(id, prepare);
    return previous && sameConfigPath(dirname(previous), id.path) ? previous : undefined;
  }
  ownedAncestors(id.path);
  const record = parseSelection(bytes, path);
  if (record.entry !== id.entry || record.version !== id.version) throw new Error(selectionDiffers);
  const snapshot = updateSnapshot(id);
  const selected = !snapshot || record.snapshot === snapshot;
  const root = selectedRoot(record.root, id.path, selectionDiffers, selected ? prepare : undefined);
  return selected ? root : undefined;
}

/** Read selected, update snapshot, predecessor or legacy state, then the fresh installation's future root.
 *  Once this process has loaded connector code from a copy, it keeps reading that copy: see pinConnectorConfig. */
export function connectorConfigDir(): string {
  const working = windowsWorkingCopy();
  if (working) return working.root;
  const pinned = windowsPin();
  if (pinned) return pinned.root;
  const id = identity();
  return (id && (pinnedRoot(id) ?? inheritedWrite(id))) ?? selectedConnectorConfig();
}

/** Prove that this installation selected its running release, or allow layouts without retention.
 *  `restored` also asks that no aside copy waits to be restored, which `inheritConnectorConfig` would write back. */
export function hasCurrentConnectorSelection({ allowUnretained = false, restored = false } = {}): boolean {
  const id = identity();
  return id === undefined ? allowUnretained : currentConfig(id) !== undefined && !(restored && lstatSync(retiredCanonical(id.path), { throwIfNoEntry: false }));
}

/** Describe a retained installation's read-only inventory when its current set is absent. */
export function connectorInventoryOrigin(): { version?: string; target: string } | undefined {
  if (windowsWorkingCopy() || windowsPin()) return;
  const id = identity();
  if (!id || extensionStageConfig() || pinnedRoot(id) || inheritedWrite(id) || currentConfig(id)) return;
  const root = selectedConnectorConfig();
  if (root === globalConfigDir()) return { target: id.version };
  const previous = previousConfig(id);
  if (previous && root === previous) return { version: basename(dirname(previous)), target: id.version };
}

/** The copy this process loaded connector code from, keyed by its set so a process that points
 *  XDG_CONFIG_HOME at a stage reads the stage, never the live pin. */
let processPin: { readonly set: string; readonly root: string; readonly config?: string; holder?: string } | undefined;
function windowsPin() {
  return process.platform === "win32" && processPin?.config === resolve(globalConfigDir()) ? processPin : undefined;
}
function windowsWorkingCopy() {
  return process.platform === "win32" && openWrite?.config === resolve(globalConfigDir()) ? openWrite : undefined;
}
function pinnedRoot(id: { path: string }): string | undefined {
  if (!processPin) return;
  if (processPin.set === id.path) return processPin.root;
  // npm replaces the Windows package manifest in place while the Manager keeps its loaded graph.
  if (process.platform === "win32" && dirname(processPin.set) === dirname(id.path)) return processPin.root;
}

/** The unpublished working copy a parent connector writer handed this child. A child that reads another config
 *  (a stage verifier points XDG_CONFIG_HOME into its stage) is not writing that set, and ignores it. */
function inheritedWrite(id: { path: string }): string | undefined {
  const root = process.env[CONNECTOR_WRITE_ENV];
  if (!root || dirname(root) !== id.path) return undefined;
  if (resolve(root) !== root || !/^cotal-[a-f0-9]{16}$/.test(basename(root)))
    throw new Error("the inherited connector working copy is not in this installation's connector set");
  ownedAncestors(root);
  return root;
}

/**
 * Pin the selected connector copy for the rest of this process, before it imports connector code from it.
 * A Manager imports each connector once, and its launches run that module's files, so its manifest reads, package
 * reads and launches must all stay on the copy it imported from. A later write publishes a new copy beside this one
 * and switches the selection, and this process takes it at its next start. While the process lives, a holder naming
 * the copy keeps it on disk. A crashed process leaves a holder its process identity later proves dead.
 * Installs without retention (a checkout or the app's runtime on Windows) have one copy, and nothing is pinned.
 */
export function pinConnectorConfig(): string {
  const working = windowsWorkingCopy();
  if (working) {
    // Code imported by a write can remain loaded after it publishes or fails.
    if (!working.holder) working.holder = holdConnectorRoot(working.set, working.root);
    working.imported = true;
    return working.root;
  }
  const held = windowsPin();
  if (held) return held.root;
  const id = identity();
  if (!id) return globalConfigDir();
  if (process.platform === "win32" && !pinnedRoot(id)) {
    const root = inheritedWrite(id);
    if (root) { pinTo(id, root, true); return root; }
  }
  const pinned = pinnedRoot(id);
  if (pinned) {
    if (hostedConnectorExecution) restoreHostedSelection(id, pinned, { selectedRoot, withSetPin, currentConfig, writeSelection });
    return pinned;
  }
  const inherited = inheritedWrite(id);
  if (inherited) return inherited;
  const release = claimUpdateClosureAccess();
  try {
    if (currentConfig(id) === undefined) {
      const fallback = selectedConnectorConfig();
      if (process.platform === "win32" && /^cotal(?:-[a-f0-9]{16})?$/.test(basename(fallback))) {
        const previous = previousConfig(id);
        if (previous === fallback || (dirname(fallback) === id.path && existsSync(fallback))) {
          const holderSet = dirname(fallback);
          return withSetPin({ path: holderSet }, () => {
            if (selectedConnectorConfig() !== fallback) throw new Error("connector selection changed before it could be pinned");
            pinTo(id, fallback, true, holderSet);
            return fallback;
          });
        }
      }
      if (process.platform !== "win32" && !extensionStageConfig() && fallback !== join(id.path, "cotal") && fallback !== updateSnapshot(id)) {
        const origin = connectorInventoryOrigin();
        const source = origin?.version ? `the connector set from ${origin.version}` : "the legacy shared connector inventory";
        throw new Error(`No current connector set for ${id.version}; ${source} is available for inspection only. Run \`cotal ext seed --repair\` to reconcile this installation.`);
      }
      if (process.platform === "win32") return fallback;
      if (fallback !== join(id.path, "cotal") || !existsSync(fallback)) return fallback;
    }
    return withSetPin(id, () => {
      const current = currentConfig(id);
      if (process.platform === "win32" && current === undefined) return selectedConnectorConfig();
      const canonical = join(id.path, "cotal");
      const root = current ?? (selectedConnectorConfig() === canonical && existsSync(canonical) ? selectedRoot(canonical, id.path, selectionDiffers) : undefined);
      if (root === undefined) throw new Error(`The connector selection at ${id.path} disappeared before it could be pinned. Run \`cotal ext seed --repair\` to reconcile this installation.`);
      try { pinTo(id, root, true); }
      catch (error) { throw new Error(`Cannot keep the connector copy at ${root}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      pruneRetiredCopies(id);
      return root;
    });
  } finally { release(); }
}

function selectedConnectorConfig(prepare?: (path: string) => void): string {
  const id = identity();
  if (id) prepare?.(id.path);
  return id ? currentConfig(id, prepare) ?? updateSnapshot(id) ?? previousConfig(id, prepare) ?? (["extensions", "seed"].some(name => existsSync(join(globalConfigDir(), name))) ? globalConfigDir() : join(id.path, "cotal")) : globalConfigDir();
}

/** Restore access only to the selected manifest, either before traversal or after a denied read. */
export function restoreConnectorManifestAccessForUpdate(search: boolean): boolean {
  return restoreManifestAccess(resolve(globalConfigDir()), selectedConnectorConfig, search);
}

/**
 * The selected update's validated rollback source for this installation. `snapshotConfig` accepts
 * only the top-level connector config folder or a private version folder beside the selected set.
 */
export function previousUpdateConnectorConfig(): string | undefined {
  const id = identity();
  if (!id || readUpdateRecovery()) return;
  const selected = readLineage(dirname(id.path));
  if (selected?.entry !== id.entry || selected.version !== id.version || typeof selected.snapshot !== "string") return;
  const current = currentConfig(id);
  if (!current || current !== selectedRoot(selected.root, id.path, selectionDiffers)) return;
  const previous = snapshotConfig(selected.snapshot, undefined, id.path);
  if (!previous || sameConfigPath(previous, current)) return;
  return previous;
}

/**
 * Restore owner access without following managed links or touching another installation.
 * Report completed repairs and recovery, even if a later check refuses. `onModeChange` reports
 * only the restored directory permissions.
 */
export function prepareConnectorConfigForUpdate(onChange?: () => void, onModeChange?: () => void): void {
  const windows = process.platform === "win32";
  const id = windows ? identity() : undefined;
  if (windows && !id) return;
  const config = resolve(globalConfigDir());
  const what = "the Cotal connector configuration";
  let changed = false;
  const noteChange = (): void => { changed = true; onChange?.(); };
  const refuse = (path: string, reason: string): never => {
    throw new CommandFailure("refused", "PERMISSION_DENIED", `${what} at ${path} ${reason}. No CLI update was staged.`, {
      target: { path }, ...(changed ? {} : { native: { outcome: "not-executed" } }),
      remedy: "Make the named directory a real directory owned and writable by your account, with owner read and search access, then run `cotal update --self` again.",
    });
  };
  const writable = (path: string, mode: number): void => {
    try { accessSync(path, mode); }
    catch { refuse(path, "cannot be accessed for updates by this account"); }
  };
  let ancestor = dirname(config);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  resolveRetentionDirectory(ancestor, what);

  const repair = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (process.platform === "win32") {
      ownedDirectory(path);
      writable(path, constants.R_OK | constants.W_OK | constants.X_OK);
      return true;
    }
    if (!stat.isDirectory() || stat.uid !== process.getuid?.()) refuse(path, "is not a real directory owned by this account");
    const mode = (stat.mode & 0o7755) | 0o700;
    if (mode !== (stat.mode & 0o7777)) {
      try { chmodSync(path, mode); }
      catch { refuse(path, "cannot be accessed for updates by this account"); }
      noteChange();
      if ((stat.mode & 0o700) !== 0o700) onModeChange?.();
    }
    writable(path, constants.R_OK | constants.W_OK | constants.X_OK);
    return true;
  };
  if (!repair(config)) { writable(ancestor, constants.W_OK | constants.X_OK); return; }
  resolveRetentionDirectory(config, what);
  const repairPath = (path: string): void => {
    if (path === config) return;
    const child = relative(config, path);
    if (child === ".." || child.startsWith(`..${sep}`)) throw new Error("connector selection escaped its config directory");
    let dir = config;
    for (const name of child.split(sep)) {
      dir = join(dir, name);
      if (!repair(dir)) return;
      if (dir !== path) ownedDirectory(dir);
    }
  };
  const installation = windows ? id : identity();
  if (installation) {
    repairPath(dirname(installation.path));
    rejectLinkedSet(installation, () => refuse(installation.path, "is not a real directory owned by this account"));
    repairPath(installation.path);
    recoverRetiredCanonical(installation.path, noteChange);
  }
  const current = installation && currentConfig(installation, repairPath);
  // A bound downgrade inherits its snapshot into a new root, never the existing generation.
  if (installation && !current && updateSnapshot(installation)) return;
  const selected = current ?? (installation && previousConfig(installation, repairPath)) ?? config;
  const walk = (path: string): void => {
    if (!repair(path) || windows) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name));
    }
  };
  for (const name of ["seed", "extensions"]) walk(join(selected, name));
  // Retention removes an unfinished same-version copy before it copies the selected source.
  if (installation && !current && existsSync(installation.path)) walk(installation.path);
}

/** Check eligibility and report any completed canonical recovery, without mutating predecessor state. */
export function canRecoverConnectorConfig(onChange?: () => void): boolean {
  const id = identity();
  if (!id) return true;
  recoverRetiredCanonical(id.path, onChange);
  return currentConfig(id) !== undefined || previousConfig(id) === undefined;
}

/** Each installed generation inherits connector state without mutating an earlier process's prefix. */
export function inheritConnectorConfig(): void {
  const id = identity();
  if (id) selectConnectorConfig(id);
}

/** Only the canonical npm executable currently on disk may recover a newer retained graph. */
export function downgradeConnectorSource(): string | undefined {
  const id = identity(), execution = executionIdentity();
  if (!id || !execution || process.platform !== "linux" || execution.logicalEntry !== execution.loadedEntry ||
      !id.entry.endsWith("/lib/node_modules/cotal-ai/dist/cotal.js") || updateSnapshot(id)) return;
  const loaded = Object.getOwnPropertyDescriptor(globalThis, Symbol.for("cotal.execution.loaded.version"));
  if (loaded?.writable !== false || loaded.configurable !== false || loaded.value !== id.version) return;
  const selected = currentConfig(id);
  if (selected) return selected; // admission may already have copied the newer graph
  const prior = previousConfig(id);
  return prior && comparePeerVersions(basename(dirname(prior)), id.version) === 1 ? prior : undefined;
}

const retentionLockFile = (name: string) => /^reconcile\.(?:lock(?:\..*)?|child\.json)$/.test(name);
const includeRetainedEntry = (path: string) => !retentionLockFile(basename(path));

export function copyConnectorTree(source: string, destination: string, mode = 0, include?: (path: string) => boolean): void {
  if (process.platform !== "win32") {
    cpSync(source, destination, { recursive: true, verbatimSymlinks: true, mode, ...(include ? { filter: include } : {}) });
    return;
  }
  checkWindowsCopyEntries(source, include);
  const junctions: { target: string; path: string }[] = [];
  cpSync(source, destination, { recursive: true, verbatimSymlinks: true, mode, filter: (path, copy) => {
    if (include && !include(path)) return false;
    if (!lstatSync(path).isSymbolicLink()) return true;
    const target = readlinkSync(path);
    // Node's recursive copy requests symlink privilege even for absolute directory links.
    // npm and the extension peer binder use junctions for these paths on Windows.
    if (!isAbsolute(target) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) return true;
    junctions.push({ target, path: copy });
    return false;
  } });
  for (const { target, path } of junctions) symlinkSync(target, path, "junction");
}

function checkWindowsCopyEntries(source: string, include?: (path: string) => boolean): void {
  const started = process.env.COTAL_CONNECTOR_COPY_TIMING === "1" ? performance.now() : undefined;
  let entries = 0;
  let batch: { path: string; link: boolean }[] = [];
  const verify = () => {
    if (!batch.length) return;
    const gap = localWriterGapBatchWin32(batch);
    if (gap) throw new Error(`connector retention path is not private: ${gap.path} ${gap.reason}`);
    batch = [];
  };
  // Verify a directory before entering it. Non-directory siblings can share one native query.
  const walk = (path: string): void => {
    if (include && !include(path)) return;
    const stat = lstatSync(path);
    entries++;
    batch.push({ path, link: stat.isSymbolicLink() });
    if (stat.isDirectory() || batch.length === 32) verify();
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(source);
  verify();
  if (started !== undefined) console.error(`Windows connector ACL check (${basename(source)}): ${entries} entries in ${Math.round(performance.now() - started)} ms`);
}

function removeRetiredConnectorTree(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  if (process.platform === "win32") {
    ownedDirectory(path);
    rmSync(path, { recursive: true });
    return;
  }
  if (stat.uid !== process.getuid?.()) throw new Error("cannot clean an unowned connector directory");
  if ((stat.mode & 0o700) !== 0o700) chmodSync(path, (stat.mode & 0o7777) | 0o700);
  for (const child of readdirSync(path, { withFileTypes: true })) {
    if (child.isDirectory()) removeRetiredConnectorTree(join(path, child.name));
  }
  rmSync(path, { recursive: true });
}

const retiredCanonical = (set: string) => join(set, ".retired-cotal");

function recoverRetiredCanonical(set: string, onChange?: () => void): void {
  if (process.platform === "win32") return;
  const aside = retiredCanonical(set);
  if (!lstatSync(aside, { throwIfNoEntry: false })) return;
  // Self-update preflight can reach this before restoring a stale update journal.
  const release = claimUpdateClosureAccess(true);
  try {
    if (!lstatSync(aside, { throwIfNoEntry: false })) return;
    ownedAncestors(set);
    ownedDirectory(aside);
    const canonical = join(set, "cotal");
    if (lstatSync(canonical, { throwIfNoEntry: false })) {
      ownedDirectory(canonical);
      removeRetiredConnectorTree(aside);
    } else renameSync(aside, canonical);
    onChange?.();
  } finally { release(); }
}

/** The environment variable a connector writer hands its children, naming its unpublished working copy. */
export const CONNECTOR_WRITE_ENV = "COTAL_CONNECTOR_WRITE";

/** This process's open connector write: the copy it writes into, the copy it came from, and its set lock. */
let openWrite: { readonly set: string; readonly root: string; readonly from: string; readonly downgrade?: true; readonly config?: string; readonly lock?: { release(): void }; holder?: string; imported?: true } | undefined;

/**
 * Start a connector write on a working copy that nothing launches from.
 *
 * Every connector write (ext seed and its repair, ext add, ext remove, offline update) runs inside this. With
 * retention on, the selected copy is cloned beside itself (`<set>/cotal-<random>`, copy-on-write where the file
 * system clones), and this process reads and writes only that copy until it publishes. Its children (the seed's
 * `ext add` children) inherit the copy through {@link CONNECTOR_WRITE_ENV}. One writer per set holds the set lock
 * from the copy to the switch. A lock whose holder can't be read refuses the write rather than being reclaimed.
 *
 * Returns false where there is no copy to switch (a checkout, the app's runtime on Windows, a POSIX update snapshot in
 * progress, or a process that already writes), and the caller writes the selected copy as before.
 */
export function beginConnectorWrite(downgrade = false): boolean {
  assertConnectorWriteGeneration();
  const id = identity();
  if (!id || openWrite) return false;
  if (inheritedWrite(id)) return false;
  const release = claimUpdateClosureAccess();
  try {
    if (process.platform !== "win32" && updateSnapshot(id)) return false;
    const from = downgrade ? downgradeConnectorSource() : currentConfig(id) ?? (process.platform === "win32" && previousConfig(id) ? selectConnectorConfig(id) : undefined);
    if (from === undefined) return false;
    if (downgrade) mkdirSync(id.path, { recursive: true, mode: 0o700 });
    ownedAncestors(id.path);
    ownedDirectory(from);
    const releaseSource = downgrade ? claimDowngradeSource(from, ownedAncestors) : () => {};
    try {
      const lock = acquireLock(connectorSetLockPath(id.path, ".connector-write.lock"), { label: "a connector write", waitMs: process.platform === "win32" ? 0 : 300_000 });
      let holder: string | undefined;
      let root: string | undefined;
      try {
        root = join(id.path, `cotal-${randomBytes(8).toString("hex")}`);
        // Created under the pin lock: a cleanup holding it either saw this write's lock or sees no such copy yet.
        withSetPin(id, () => { mkdirSync(root!, { mode: 0o700 }); recordWritten(root!); });
        if (process.platform === "win32") ownedDirectory(root);
        for (const name of ["seed", "extensions"]) {
          const source = join(from, name), stat = lstatSync(source, { throwIfNoEntry: false });
          if (!stat) continue;
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`cannot copy non-directory connector state: ${source}`);
          if (process.platform === "win32") ownedDirectory(source);
          // Clone where the file system can, copy bytes elsewhere. Never hard links: npm rewrites files in place.
          copyConnectorTree(source, join(root, name), constants.COPYFILE_FICLONE, includeRetainedEntry);
        }
        if (realpathSync(root) !== join(realpathSync(id.path), basename(root))) throw new Error("connector working copy resolved through a link");
        rebaseCopiedManifest(join(root, "extensions", "extensions.json"), from, root);
        // The holder is recorded before this process counts as writing: a holder that can't be written refuses the
        // write and leaves neither the copy nor the set lock behind.
        if (process.platform === "win32") holder = holdConnectorRoot(id.path, root);
        else pinTo(id, root);
      } catch (error) {
        if (root) try { removeRetiredConnectorTree(root); rmSync(writtenRecord(root), { force: true }); } catch { /* An unselected, unheld copy is removed by the next prune. */ }
        lock.release();
        throw error;
      }
      openWrite = { set: id.path, root, from, lock, ...(downgrade ? { downgrade: true } : {}), ...(process.platform === "win32" ? { config: resolve(globalConfigDir()), holder } : {}) };
      process.env[CONNECTOR_WRITE_ENV] = root;
      return true;
    } finally { releaseSource(); }
  } finally { release(); }
}

/**
 * A seeded entry records its spec as an absolute path into the copy it was seeded in (`<copy>/seed/store/...`), and
 * the seed checks that spec against this copy's store. Rewrite those specs to the new copy, so the copy reads as
 * its own and a later check does not take every built-in for damaged.
 *
 * The inventory is read the way the loader reads it. An unreadable file stops the write, as it stops the loader.
 * Bytes the loader would call corrupt are left exactly as they are, so the seed's repair quarantines them byte for
 * byte. Only a spec that is a strict descendant of the source copy changes: compared after normalizing, under either
 * spelling of the config folder (its protected alias or its physical path), without following any link below it.
 */
function rebaseCopiedManifest(path: string, from: string, to: string): void {
  // Read it as the loader does, a regular file checked after a nonblocking open, and never through a link. A link
  // or a non-regular file is not read and is left exactly as copied, for the seed's repair to handle.
  if (process.platform === "win32" && !lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return;
    throw error;
  }
  let bytes: Buffer | undefined;
  try { if (fstatSync(fd).isFile()) bytes = readFileSync(fd); }
  finally { closeSync(fd); }
  if (!bytes) return;
  let manifest: ReturnType<typeof parseExtensionsManifestBytes>;
  try { manifest = parseExtensionsManifestBytes(bytes, path); }
  catch (error) {
    if (error instanceof CorruptExtensionsManifestError) return;
    throw error;
  }
  const config = resolve(globalConfigDir());
  const physical = realpathSync.native(config);
  const tail = relative(config, from);
  const sources = [...new Set([from, join(physical, tail)])];
  let changed = false;
  const extensions = manifest.extensions.map(entry => {
    if (typeof entry.spec !== "string" || !isAbsolute(entry.spec)) return entry;
    const rest = sources.map(source => descendantPart(source, entry.spec as string)).find(part => part !== undefined);
    // A spec that reaches its target through a link inside the copy (a local extension linked in from elsewhere)
    // keeps its spelling: its target is not part of the copy.
    if (rest === undefined || throughLink(from, rest)) return entry;
    changed = true;
    return { ...entry, spec: join(to, rest) };
  });
  if (!changed) return;
  const pending = `${path}.${randomBytes(8).toString("hex")}`;
  writeFileSync(pending, `${JSON.stringify({ ...manifest, extensions }, null, 2)}\n`, { flag: "wx", mode: lstatSync(path).mode & 0o777 });
  renameSync(pending, path);
}

/** The part of `path` below `root` when `path` is a strict descendant of it after normalizing (no `..` escape),
 *  compared case-insensitively on Windows. No link is followed: a spec reaching outside through a link below the
 *  copy is spelled outside it and is left as it is. */
function descendantPart(root: string, path: string): string | undefined {
  const fold = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const rel = relative(fold(resolve(root)), fold(resolve(path)));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  // Keep the spec's own spelling below the root.
  return resolve(path).slice(resolve(path).length - rel.length);
}

/** Whether a path below `root` passes through a link, or a part of it is missing, read without following links. */
function throughLink(root: string, rest: string): boolean {
  let at = root;
  for (const part of rest.split(sep).filter(Boolean)) {
    at = join(at, part);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) return true;
  }
  return false;
}

/** Refuse connector mutations from a Windows process whose loaded generation has been replaced. */
export function assertConnectorWriteGeneration(): void {
  if (!windowsPin()) return;
  let current: ReturnType<typeof identity>;
  try { current = identity(); }
  catch { /* An installed package being replaced cannot authorize a connector write. */ }
  if (current?.path === processPin?.set) return;
  throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "This process loaded an earlier Cotal version and cannot repair the installed connectors.", {
    remedy: "Retry the repair from the current Cotal installation.",
    native: { code: "GENERATION_PENDING", outcome: "not-executed" },
  });
}

/** Switch new launches to this process's working copy. The earlier copy stays while anything holds it. */
export function publishConnectorWrite(): void {
  const write = openWrite;
  if (!write) return;
  assertConnectorWriteGeneration();
  const id = identity();
  if (!id || id.path !== write.set) throw new Error("the connector write's installation changed before it was published");
  const release = claimUpdateClosureAccess();
  try {
    if ((write.downgrade ? downgradeConnectorSource() : currentConfig(id)) !== write.from) throw new Error("another write changed the connector selection; this write was not published");
    if (process.platform === "win32") ownedDirectory(write.root);
    mkdirSync(join(id.path, "holders"), { mode: 0o700, recursive: true });
    if (!existsSync(join(id.path, "holders-v1.json"))) writeFileSync(join(id.path, "holders-v1.json"), '{"v":1}\n', { flag: "wx", mode: 0o600 });
    const snapshot = process.platform === "win32" ? updateSnapshot(id) : undefined;
    const record: Selection = { v: 1, entry: id.entry, version: id.version, root: write.root, ...(snapshot ? { snapshot } : {}) };
    const lineage = join(dirname(id.path), "current.json");
    const selection = join(id.path, "selection.json");
    if (process.platform === "win32" || write.downgrade) publishSelectionWithRollback(lineage, selection, record);
    else {
      writeSelection(lineage, record);
      writeSelection(selection, record);
    }
    try { if (sameConfigPath(dirname(write.from), id.path)) recordWritten(join(id.path, basename(write.from))); }
    catch { console.error(`connector write: could not record that ${basename(write.from)} was replaced; that copy stays`); }
    endWrite();
    pruneIfPinFree(id);
  } finally { release(); }
}

function publishSelectionWithRollback(lineage: string, selection: string, record: Selection): void {
  const previous = readRetentionRecord(lineage, 8192);
  writeSelection(lineage, record);
  try { writeSelection(selection, record); }
  catch (error) {
    try {
      if (previous) writeSelection(lineage, parseSelection(previous, lineage));
      else rmSync(lineage, { force: true });
    } catch (rollback) {
      // Pruning keeps the root named by either pointer if the lineage cannot be restored.
      throw new AggregateError([error, rollback], "connector selection was not switched and its lineage could not be restored");
    }
    throw error;
  }
}

/** Discard this process's working copy. The selection never moved, so nothing else saw the write. */
export function abandonConnectorWrite(): void {
  const write = openWrite;
  if (!write) return;
  let id: ReturnType<typeof identity>;
  if (process.platform === "win32") {
    try { id = identity(); } catch { /* Release the writer even while npm is replacing the package. */ }
  } else id = identity();
  try { if (process.platform !== "win32" && id && id.path === write.set && !write.downgrade) pinTo(id, write.from); }
  finally {
    if (write.downgrade && processPin?.root === write.root) {
      if (processPin.holder) try { rmSync(processPin.holder, { force: true }); } catch { /* Stale holder stays conservative. */ }
      processPin = undefined;
    }
    endWrite();
  }
  if (process.platform === "win32") {
    // A replay child may have outlived the failed writer. Cleanup checks its markers under the closure.
    if (id?.path === write.set) {
      const release = claimUpdateClosureAccess();
      try { pruneIfPinFree(id); } finally { release(); }
    }
    return;
  }
  try { removeRetiredConnectorTree(write.root); rmSync(writtenRecord(write.root), { force: true }); }
  catch { console.error(`connector write: could not remove the unpublished copy ${basename(write.root)}; it is removed later`); }
}

function endWrite(): void {
  const write = openWrite;
  openWrite = undefined;
  if (process.env[CONNECTOR_WRITE_ENV] === write?.root) delete process.env[CONNECTOR_WRITE_ENV];
  try {
    if (write?.holder && !write.imported) rmSync(write.holder, { force: true });
  } catch { /* A holder that cannot be removed keeps its copy. */ }
  finally { write?.lock?.release(); }
}

/** Run one connector write: on a working copy published at the end, or abandoned if it throws. */
export async function withConnectorWrite<T>(write: () => Promise<T>, downgrade = false): Promise<T> {
  const own = beginConnectorWrite(downgrade);
  if (downgrade && !own) throw new Error("the installed connector downgrade source changed; retry reconciliation");
  try {
    const result = await write();
    if (own) publishConnectorWrite();
    return result;
  } catch (error) {
    if (own) abandonConnectorWrite();
    throw error;
  }
}

/** Point this process at a copy, holding it. With `held`, a pin that can't write its holder throws and pins nothing. */
function pinTo(id: { path: string }, root: string, held = false, holderSet = id.path): void {
  if (processPin?.set === id.path && processPin.root === root) return;
  if (process.platform === "win32") {
    processPin = { set: id.path, root, config: resolve(globalConfigDir()), holder: holdConnectorRoot(holderSet, root) };
    return;
  }
  const boot = bootIdentity(), start = holderStart(process.pid);
  if (processPin?.set === id.path && processPin.holder) {
    const file = processPin.holder;
    try {
      const holder = JSON.parse(readFileSync(file, "utf8")) as ConnectorHolder;
      const pending = `${file}.${randomBytes(8).toString("hex")}`;
      writeFileSync(pending, JSON.stringify({ ...holder, root }), { flag: "wx", mode: 0o600 });
      renameSync(pending, file);
      processPin = { ...processPin, root };
      return;
    } catch { /* fall through to a fresh holder */ }
  }
  if (!boot || !start) {
    if (held) throw new Error("this process's identity can't be read, so no holder can keep its connector copy");
    processPin = { set: id.path, root };
    return;
  }
  const file = writeProcessHolder(id.path, root, { pid: process.pid, start, boot });
  processPin = { set: id.path, root, holder: file };
}

function holdConnectorRoot(set: string, root: string): string {
  const boot = bootIdentity(), start = holderStart(process.pid);
  return writeProcessHolder(set, root, boot && start ? { pid: process.pid, start, boot } : undefined);
}

function writeProcessHolder(set: string, root: string, custody: ConnectorHolder["custody"]): string {
  ownedAncestors(set);
  const directory = join(set, "holders");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  ownedAncestors(directory);
  const file = join(directory, `${randomBytes(16).toString("hex")}.json`);
  const holder: ConnectorHolder = { v: 1, manager: "process", agent: String(process.pid), root, custody };
  writeFileSync(file, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
  process.once("exit", () => { try { rmSync(file, { force: true }); } catch { /* A stale holder keeps the copy until proven dead. */ } });
  return file;
}

/** Inherit a complete prefix without replacing a graph held by a seat or the updater. */
export function retainConnectorConfig(): string {
  const id = identity();
  if (!id) throw new Error("retained connector reconciliation requires an installed POSIX execution");
  return selectConnectorConfig(id);
}

/** Set aside unreadable selection records, never their retained connector trees. */
export function repairConnectorSelection(checkSource?: () => void): readonly string[] {
  const id = identity();
  if (!id) return [];
  const release = claimUpdateClosureAccess();
  try {
    const local = join(id.path, "selection.json");
    const lineage = join(dirname(id.path), "current.json");
    const unreadable = [local, lineage].filter(path => {
      const bytes = readRetentionRecord(path, 8192);
      if (!bytes) return false;
      ownedAncestors(dirname(path));
      try { parseSelection(bytes, path); return false; }
      catch (error) {
        if (!(error instanceof UnreadableConnectorSelection)) throw error;
        return true;
      }
    });
    if (!unreadable.length) return [];
    const backups: [string, string][] = [];
    try {
      for (const path of unreadable) {
        const aside = `${path}.corrupt.${randomBytes(4).toString("hex")}`;
        renameSync(path, aside);
        backups.push([path, aside]);
      }
      checkSource?.();
      const root = selectConnectorConfig(id, true);
      // When either pointer already identifies the current graph, restore the missing names
      // without copying or replacing that graph.
      const record: Selection = { v: 1, entry: id.entry, version: id.version, root };
      for (const [path] of backups) {
        if (!lstatSync(path, { throwIfNoEntry: false })) writeSelection(path, record);
      }
      return backups.map(([, aside]) => aside);
    } catch (error) {
      for (const [path, aside] of backups) {
        if (!lstatSync(path, { throwIfNoEntry: false })) renameSync(aside, path);
      }
      throw error;
    }
  } finally { release(); }
}

function selectConnectorConfig(id: NonNullable<ReturnType<typeof identity>>, preserveUnknown = false): string {
  recoverRetiredCanonical(id.path);
  const selected = currentConfig(id);
  if (selected !== undefined) return selected;
  const global = globalConfigDir();
  const canonical = join(id.path, "cotal");
  const sourceConfig = (): string => updateSnapshot(id) ?? previousConfig(id) ?? (
    // An extension added before the first seed already lives at the advertised retained root.
    !preserveUnknown && !["extensions", "seed"].some(name => existsSync(join(global, name))) &&
    lstatSync(join(canonical, "extensions"), { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(join(canonical, "extensions", "extensions.json"), { throwIfNoEntry: false })?.isFile()
      ? selectedRoot(canonical, id.path, selectionDiffers) : global
  );
  const releaseClosure = claimUpdateClosureAccess();
  let releaseWriter = () => {};
  let releaseSeed = () => {};
  try {
    const selected = currentConfig(id);
    if (selected !== undefined) return selected;
    const snapshot = updateSnapshot(id);
    const current = sourceConfig();
    let ancestor = current;
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
    resolveRetentionDirectory(ancestor, "the connector config folder");
    const seed = acquireLock(join(current, "seed", "reconcile.lock"), { label: "retained connector reconciliation", waitMs: 0 });
    releaseSeed = () => seed.release();
    if (current === global) releaseWriter = claimExtensionMutationLock();
    else {
      const pass = acquireLock(join(current, ".extensions.lock.update"), { label: "retained connector pass", waitMs: 0 });
      try {
        const writer = acquireLock(join(current, ".extensions.lock"), { label: "retained connector writer", waitMs: 0 });
        releaseWriter = () => { writer.release(); pass.release(); };
      } catch (error) { pass.release(); throw error; }
    }
    assertExtensionPrefixIdle(current);
    const published = currentConfig(id);
    if (published !== undefined) return published;
    if (sourceConfig() !== current) throw new Error("connector retention source changed before its copy; retry reconciliation");
    if (!snapshot && current !== global && current !== canonical) {
      const sourcePath = dirname(current);
      const sourceSelection = join(sourcePath, "selection.json");
      if (!readRetentionRecord(sourceSelection, 8192)) {
        const sourceRecord: Selection = { v: 1, entry: id.entry, version: basename(sourcePath), root: current };
        const pending = join(sourcePath, `.selection-${randomBytes(8).toString("hex")}`);
        writeFileSync(pending, JSON.stringify(sourceRecord), { flag: "wx", mode: 0o600 });
        renameSync(pending, sourceSelection);
      }
    }
    mkdirSync(id.path, { recursive: true, mode: 0o700 });
    ownedAncestors(id.path);
    let root = canonical;
    // Without a snapshot, neither selection names this set. Its unpublished copy
    // can be rebuilt, but any live or unproven seat holder must remain protected.
    if ((preserveUnknown || process.platform === "win32") && readdirSync(id.path).length) {
      root = join(id.path, `cotal-${randomBytes(8).toString("hex")}`);
    } else if (!snapshot && current !== root && readdirSync(id.path).length) {
      if (setHasHolders(id.path, true)) throw new Error(`unfinished retained connector state has seat holders: ${root}`);
      const stat = lstatSync(root, { throwIfNoEntry: false });
      if (stat) ownedDirectory(root);
      rmSync(id.path, { recursive: true });
      mkdirSync(id.path, { mode: 0o700 });
    }
    const names = ["seed", "extensions"];
    const hasRoot = lstatSync(root, { throwIfNoEntry: false }) !== undefined;
    if (hasRoot) ownedDirectory(root);
    for (const name of names) {
      const source = join(current, name), stat = lstatSync(source, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw new Error(`cannot retain non-directory connector state: ${source}`);
      if (stat && process.platform === "win32") ownedDirectory(source);
    }
    if (current !== root && (!hasRoot || !names.every(name => sameConnectorTree(join(current, name), join(root, name), retentionLockFile)))) {
      const staging = mkdtempSync(join(id.path, ".preparing-"));
      try {
        for (const name of names) {
          const source = join(current, name), destination = join(staging, name);
          if (existsSync(source)) copyConnectorTree(source, destination, 0, includeRetainedEntry);
        }
        if (!hasRoot) renameSync(staging, root);
        else {
          // Keep a live seat's graph and the updater's rollback source at their original paths.
          const pinned = snapshot && (sameConfigPath(dirname(snapshot), root) || setHasHolders(id.path));
          if (pinned) {
            root = join(id.path, `cotal-${randomBytes(8).toString("hex")}`);
            renameSync(staging, root);
          } else {
            assertExtensionPrefixIdle(root);
            const aside = retiredCanonical(id.path);
            renameSync(root, aside);
            try { renameSync(staging, root); }
            catch (error) {
              try { renameSync(aside, root); }
              catch { /* The next reconcile or self-update preflight restores the aside copy. */ }
              throw error;
            }
            removeRetiredConnectorTree(aside);
          }
        }
      } finally {
        try { removeRetiredConnectorTree(staging); }
        catch { /* Only a private unselected copy remains. */ }
      }
    }
    if (realpathSync(root) !== join(realpathSync(id.path), basename(root))) throw new Error("retained connector state resolved through a link");
    if (process.platform === "win32") ownedDirectory(root);
    mkdirSync(join(id.path, "holders"), { mode: 0o700, recursive: true });
    if (!existsSync(join(id.path, "holders-v1.json"))) writeFileSync(join(id.path, "holders-v1.json"), '{"v":1}\n', { flag: "wx", mode: 0o600 });
    const record: Selection = { v: 1, entry: id.entry, version: id.version, root, ...(snapshot ? { snapshot } : {}) };
    if (process.platform === "win32") {
      publishSelectionWithRollback(join(dirname(id.path), "current.json"), join(id.path, "selection.json"), record);
      return root;
    }
    const next = join(dirname(id.path), `.current-${randomBytes(8).toString("hex")}`);
    writeFileSync(next, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(next, join(dirname(id.path), "current.json"));
    const temporary = join(id.path, `.selection-${randomBytes(8).toString("hex")}`);
    writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(id.path, "selection.json"));
    return root;
  } finally { releaseWriter(); releaseSeed(); releaseClosure(); }
}
