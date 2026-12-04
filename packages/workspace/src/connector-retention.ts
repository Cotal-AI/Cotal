import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { executionIdentity } from "./execution-identity.js";
import { acquireLock, inspectLock, processStartToken } from "./advisory-lock.js";
import { readLocalRecordSource } from "./local-record-source.js";
import { assertExtensionPrefixIdle, claimExtensionMutationLock } from "./extension-mutation.js";
import { claimLocalLaunchClosure, claimUpdateClosureAccess, installationWriter, liveUpdateClosureOwner } from "./update-closure.js";
import { readUpdateRecovery, type UpdateRecovery } from "./updates.js";
import { comparePeerVersions } from "./import-diagnosis.js";
import { connectorProcessHolds } from "./connector-process-holds.js";
import { probeLiveness } from "./liveness.js";
import { protectedLocalDirectory, protectedResolvedDirectory } from "./protected-records.js";
import { CommandFailure } from "./output.js";
import { restoreManifestAccess } from "./manifest-access.js";
// extensions.js imports this module too; both only call each other's functions at run time, never while loading.
import { CorruptExtensionsManifestError, parseExtensionsManifestBytes } from "./extensions.js";

interface ConnectorHolder {
  v: 1;
  manager: string;
  agent: string;
  custody?: { pid: number; start: string; boot: string };
  /** The connector copy the holding process loaded from. Older holders omit it and keep every copy in their set. */
  root?: string;
}

/** The current boot, so a holder from an earlier boot is known dead. Linux reads its boot id; macOS has a boot
 *  session id. Neither changes while a process lives, so it is read once. Elsewhere nothing is known. */
let bootRead: { value: string | undefined } | undefined;
function bootIdentity(): string | undefined {
  if (bootRead) return bootRead.value;
  let value: string | undefined;
  try {
    value = process.platform === "darwin"
      ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim() || undefined
      : readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined;
  } catch { value = undefined; }
  bootRead = { value };
  return value;
}

function holderDead(holder: ConnectorHolder): boolean {
  const c = holder.custody;
  if (!c || !Number.isSafeInteger(c.pid) || c.pid <= 0 || typeof c.start !== "string" || !c.start || typeof c.boot !== "string" || !c.boot) return false;
  const boot = bootIdentity();
  const start = processStartToken(c.pid);
  return (boot !== undefined && boot !== c.boot) || probeLiveness(c.pid) === "dead" ||
    (boot === c.boot && start !== undefined && start !== c.start);
}

/** Every live or unproven holder in a set, as the copy it pins. `undefined` pins every copy: a holder with no
 *  copy recorded, an unreadable holder, or a set from before holders were recorded. */
function liveHolderRoots(path: string, unpublished = false): Set<string | undefined> {
  const live = new Set<string | undefined>();
  // No marker means this release predates durable seat provenance.
  const marker = readLocalRecordSource(join(path, "holders-v1.json"), 128, true);
  if (marker ? marker.toString("utf8") !== '{"v":1}\n' : !unpublished) return live.add(undefined);
  const directory = join(path, "holders");
  if (unpublished && !lstatSync(directory, { throwIfNoEntry: false })) return live;
  ownedAncestors(directory);
  for (const name of readdirSync(directory)) {
    const file = join(directory, name);
    const bytes = readLocalRecordSource(file, 8192, true);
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
export function retainConnectorSeat(manager: string, agent: string, localLaunch = false): { active: boolean; launched(pid?: number): void; ended(): void } {
  const id = identity();
  if (!id || currentConfig(id) === undefined) return { active: false, launched() {}, ended() {} };
  const release = localLaunch ? claimLocalLaunchClosure() : claimUpdateClosureAccess();
  let file: string;
  const holder: ConnectorHolder = { v: 1, manager, agent };
  try {
    if (localLaunch && currentConfig(id) === undefined) return { active: false, launched() {}, ended() {} };
    // The seat launches from the copy this process loaded its connectors from, or the selected one if it has
    // loaded none yet. Read under the same closure as the reservation, so a switch can't fall between them, and
    // under the set's pin lock, so another home's prune can't either.
    file = withSetPin(id, () => {
      const root = pinnedRoot(id) ?? currentConfig(id);
      if (root !== undefined) holder.root = root;
      const directory = join(id.path, "holders");
      mkdirSync(directory, { mode: 0o700, recursive: true });
      ownedAncestors(directory);
      const path = join(directory, `${randomBytes(16).toString("hex")}.json`);
      writeFileSync(path, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
      return path;
    });
  } finally { release(); }
  return {
    active: true,
    launched(pid) {
      const boot = bootIdentity(), start = pid === undefined ? undefined : processStartToken(pid);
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

function retainedSetReason(id: NonNullable<ReturnType<typeof identity>>, path: string, processHold: string | undefined, legacyHold: string | undefined): string | undefined {
  ownedAncestors(path);
  const files = readdirSync(path);
  if (files.some(name => name.startsWith("selection.json.corrupt.") || name === ".retired-cotal")) return "connector recovery files are present";
  if (processHold) return processHold;
  const unmarked = !readLocalRecordSource(join(path, "holders-v1.json"), 128, true);
  if (setHasHolders(path, unmarked)) return "a seat holder is live or its exit cannot be verified";
  if (unmarked && legacyHold) return legacyHold;
  const selection = join(path, "selection.json");
  const bytes = readLocalRecordSource(selection, 8192, true);
  if (bytes) {
    const record = parseSelection(bytes, selection);
    if (record.entry !== id.entry || record.version !== basename(path)) return "the connector selection does not match this installation";
    selectedRoot(record.root, path, selectionDiffers);
  }
  for (const name of files.filter(name => /^cotal(?:-[a-f0-9]{16})?$/.test(name))) {
    const config = join(path, name);
    ownedDirectory(config);
    if (lstatSync(join(config, "seed"), { throwIfNoEntry: false })) ownedDirectory(join(config, "seed"));
    for (const file of [".extensions-promotion.json", ".extensions.lock.npm-child", "seed/reconcile.cursor.json", "seed/reconcile.child.json", "seed/reconcile.recovery.json"]) {
      if (lstatSync(join(config, file), { throwIfNoEntry: false })) return "connector writes or recovery are unfinished";
    }
    for (const file of [".extensions.lock", ".extensions.lock.update", "seed/reconcile.lock"]) {
      if (inspectLock(join(config, file)).state === "active") return "a connector writer is active";
    }
  }
}

/**
 * Run `body` holding this set's pin lock. The update closure belongs to one Cotal home, but the copies live in the
 * shared config folder, where a process of another home (a Manager started with another COTAL_HOME) reads the
 * selection and writes its holder. This lock sits in the set itself, so reading the selection and writing the holder
 * that names it is one step for every home, and a prune never runs between them. It is held for milliseconds.
 */
function withSetPin<T>(id: { path: string }, body: () => T): T {
  // Only for a set that exists (a selection was read from it): the lock never creates the set.
  ownedAncestors(id.path);
  const lock = acquireLock(join(id.path, ".connector-pin.lock"), { label: "a connector copy pin", waitMs: 60_000 });
  try { return body(); } finally { lock.release(); }
}

/** Where a set records that a connector write made or replaced one of its copies. */
const writtenRecord = (root: string) => join(dirname(root), ".connector-written", basename(root));

function recordWritten(root: string): void {
  mkdirSync(dirname(writtenRecord(root)), { mode: 0o700, recursive: true });
  writeFileSync(writtenRecord(root), "", { mode: 0o600 });
}

/** Free earlier copies only if the set's pin lock is free now. A pin in progress keeps its copy, and the next start
 *  or write frees what is left, so a cleanup never waits on another process (one that may be waiting on this one). */
function pruneIfPinFree(id: { entry: string; version: string; path: string }): void {
  let lock: { release(): void };
  try { lock = acquireLock(join(id.path, ".connector-pin.lock"), { label: "a connector copy pin", waitMs: 0 }); }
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
    const writer = inspectLock(join(id.path, ".connector-write.lock"));
    if (writer.state === "active" && writer.owner.pid !== process.pid) return;
    const selected = currentConfig(id);
    if (selected === undefined) return;
    const snapshot = readUpdateRecovery()?.snapshot;
    const rollback = snapshot && /^\.update-snapshot-/.test(basename(snapshot)) ? dirname(resolve(snapshot)) : undefined;
    const live = liveHolderRoots(id.path);
    if (live.has(undefined)) return;
    for (const name of readdirSync(id.path)) {
      if (!/^cotal(?:-[a-f0-9]{16})?$/.test(name)) continue;
      const root = join(id.path, name);
      if (sameConfigPath(root, selected) || (rollback && sameConfigPath(root, rollback))) continue;
      if ([...live].some(held => held !== undefined && sameConfigPath(held, root))) continue;
      if (!lstatSync(writtenRecord(root), { throwIfNoEntry: false })) continue;
      try {
        ownedDirectory(root);
        removeRetiredConnectorTree(root);
        rmSync(writtenRecord(root), { force: true });
      } catch { console.error(`connector copy cleanup: could not remove ${name}; the newer copy stays selected`); }
    }
  } catch { /* Unreadable holder or selection state keeps every copy. */ }
}

function* olderConnectorSets(id: NonNullable<ReturnType<typeof identity>>, holders?: readonly (string | undefined)[]) {
  const sets = dirname(id.path);
  if (!lstatSync(sets, { throwIfNoEntry: false })) return;
  ownedAncestors(sets);
  const names = readdirSync(sets).filter(name => /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(name) && comparePeerVersions(name, id.version) === -1);
  if (!names.length) return;
  const recovery = readUpdateRecovery();
  const snapshot = recovery?.snapshot;
  const rollbackConfig = snapshot && /^\.update-snapshot-/.test(basename(snapshot)) ? dirname(resolve(snapshot)) : undefined;
  const rollbackSet = rollbackConfig && /^cotal(?:-[a-f0-9]{16})?$/.test(basename(rollbackConfig)) ? dirname(rollbackConfig) : undefined;
  const processHolds = connectorProcessHolds(id, holders !== undefined);
  for (const name of names) {
    const path = join(sets, name);
    let reason: string | undefined;
    try {
      reason = (rollbackSet && sameConfigPath(rollbackSet, path)) ? ROLLBACK_KEPT
        : holders?.includes(name) ? "a running process reported this version"
        : holders?.some(version => version === undefined || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) ? "a running process did not report a valid version"
        : retainedSetReason(id, path, processHolds.forSet(path), processHolds.legacy);
    } catch { reason = "holder or connector state could not be read"; }
    yield { path, reason };
  }
}

const ROLLBACK_KEPT = "an update can still roll back to it";

/** Reclaim older sets only after selecting this installation's reconciled connector graph. The set an update
 *  can still roll back to is kept on purpose while that update runs, so it is not reported. */
export function pruneRetainedConnectorConfig(holders?: readonly (string | undefined)[], report = false, verifiedVersion?: string): void {
  const kept = report ? new Map<string, string>() : undefined;
  pruneConnectorSets(holders, kept, verifiedVersion);
  for (const [path, reason] of kept ?? []) if (reason !== ROLLBACK_KEPT) console.error(`Connector set ${basename(path)} kept: ${reason}.`);
}

function pruneConnectorSets(holders?: readonly (string | undefined)[], kept?: Map<string, string>, verifiedVersion?: string): boolean {
  let inspected = false;
  try {
    const id = identity(verifiedVersion);
    if (!id || installationWriter()) return false;
    if (!lstatSync(id.path, { throwIfNoEntry: false })) return false;
    const release = claimUpdateClosureAccess();
    try {
      const selected = currentConfig(id);
      if (!selected || selected !== previousConfig(id) || updateSnapshot(id) || (!holders && readUpdateRecovery())) return false;
      inspected = true;
      for (const { path, reason } of olderConnectorSets(id, holders)) {
        if (reason) { kept?.set(path, reason); continue; }
        try { removeRetiredConnectorTree(path); }
        catch { console.error(`Connector cleanup could not remove ${basename(path)}. The current connectors remain selected.`); }
      }
    } finally { release(); }
  } catch { /* Cleanup must not fail a successful reconcile. */ }
  return inspected;
}

function retainedBytes(path: string, checkBudget: () => void): number {
  checkBudget();
  const stat = lstatSync(path);
  if (!stat.isDirectory()) return stat.blocks * 512;
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0) throw new Error("connector size is unavailable");
  let size = stat.blocks * 512;
  const dir = opendirSync(path);
  try {
    for (let child = dir.readSync(); child; child = dir.readSync()) size += retainedBytes(join(path, child.name), checkBudget);
  } finally { dir.closeSync(); }
  return size;
}

function keptSetLine(path: string, reason: string, size?: string, separate = false): string {
  const next = separate ? "Leave it in place for that installation."
    : process.platform !== "linux" ? "Leave it in place. Cleanup requires Linux process checks."
    : reason === "the process check reached its time limit" ? "Run `cotal ext seed` again when the system is less busy."
    : reason === "local process liveness could not be verified" ? "Run `cotal ext seed` again when local processes can be inspected."
    : reason.startsWith("a Cotal process ") || reason.startsWith("a running ") ? "Run `cotal ext seed` again after the process exits."
    : "Run `cotal ext seed` again to retry cleanup.";
  return `Connector set ${basename(path)} kept${size ? ` (${size})` : ""}: ${reason}. ${next}`;
}

function keptSetNote(path: string, reason: string, checkBudget: () => void, separate = false): string {
  let size = "size unavailable";
  try {
    ownedAncestors(path);
    const bytes = retainedBytes(path, checkBudget);
    checkBudget();
    size = `${(bytes / (1024 * 1024)).toFixed(1)} MiB on disk`;
  } catch { /* No estimate for a set that could not be measured. */ }
  return keptSetLine(path, reason, size, separate);
}

/** Read-only retention notes for the selected installation. */
export function retainedConnectorNotes(): string[] {
  return connectorNotes();
}

/** Reclaim and describe the sets in one process census. */
export function pruneRetainedConnectorNotes(): string[] {
  const kept = new Map<string, string>();
  return connectorNotes(pruneConnectorSets(undefined, kept) ? kept : undefined);
}

function connectorNotes(kept?: ReadonlyMap<string, string>): string[] {
  const notes: string[] = [];
  let deadline: number | undefined, remaining = 5000;
  const checkBudget = () => {
    const now = performance.now();
    deadline ??= now + 50;
    if (--remaining < 0 || now >= deadline) throw new Error("connector size is unavailable");
  };
  try {
    const id = identity();
    if (!id || installationWriter()) return notes;
    if (kept) {
      for (const [path, reason] of kept) notes.push(keptSetNote(path, reason, checkBudget));
    } else {
      for (const { path, reason } of olderConnectorSets(id)) {
        if (reason) notes.push(keptSetNote(path, reason, checkBudget));
      }
    }
    const installs = dirname(dirname(dirname(id.path)));
    if (!lstatSync(installs, { throwIfNoEntry: false })) return notes;
    ownedAncestors(installs);
    for (const key of readdirSync(installs)) {
      const sets = join(installs, key, "sets");
      if (!/^[a-f0-9]{64}$/.test(key) || sets === dirname(id.path)) continue;
      try {
        const record = readLineage(sets);
        if (!record || retentionKey(record.entry) !== key || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(record.version) || comparePeerVersions(record.version, id.version) !== -1) continue;
        const path = join(sets, record.version);
        selectedRoot(record.root, path, selectionDiffers);
        notes.push(keptSetNote(path, `it belongs to a separate installation at ${record.entry.replace(/[\p{Cc}\p{Cf}]/gu, "?")}`, checkBudget, true));
      } catch { /* A foreign selection that cannot be validated is left untouched. */ }
    }
  } catch { /* A retention note must not fail the command. */ }
  return notes;
}

interface Selection { readonly v: 1; readonly entry: string; readonly version: string; readonly root: string; readonly snapshot?: string }
const selectionDiffers = "connector retention selection differs from this installation";

function writeSelection(path: string, record: Selection): void {
  const pending = join(dirname(path), `.selection-${randomBytes(8).toString("hex")}`);
  try {
    writeFileSync(pending, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(pending, path);
  } finally { rmSync(pending, { force: true }); }
}

export class UnreadableConnectorSelection extends Error {
  constructor(path: string, reason: string) {
    super(`connector retention selection at ${path} is unreadable: ${reason}. Run \`cotal ext seed --repair\` to repair the connectors.`);
  }
}

function parseSelection(bytes: Buffer, path: string): Selection {
  let record: unknown;
  try { record = JSON.parse(bytes.toString("utf8")); }
  catch { throw new UnreadableConnectorSelection(path, "invalid JSON"); }
  const selection = record as Selection | null;
  if (selection?.v !== 1 || typeof selection.version !== "string" || typeof selection.root !== "string" || typeof selection.entry !== "string")
    throw new UnreadableConnectorSelection(path, "unrecognized record shape");
  return selection;
}
function retentionEntryKey(logicalEntry: string): string {
  // pnpm dlx unpacks into `<cache>/pnpm/dlx/<pkg-hash>/<instance-id>/node_modules/...` and replaces
  // `<instance-id>` whenever its dlx cache refreshes. Keying across that transient segment keeps
  // seeded built-ins and added extensions visible across refreshes instead of leaking a new set tree.
  return logicalEntry.replace(/([/\\]pnpm[/\\]dlx[/\\][^/\\]+[/\\])[^/\\]+(?=[/\\]node_modules[/\\])/, "$1*");
}
const retentionKey = (entry: string) => createHash("sha256").update(retentionEntryKey(entry)).digest("hex");
/** Platforms where connector retention is on. */
function retentionOs(): boolean {
  return process.platform === "linux" || process.platform === "darwin";
}
/** The desktop app's bundled runtime on Windows has no retention proof yet, so it keeps one connector root there.
 *  On Linux and macOS it is keyed by its installed path like any other installation. */
function desktopRuntimeWithoutRetention(loaded: string, logical: string): boolean {
  return process.platform === "win32" && (existsSync(join(loaded, "desktop-runtime.json")) || existsSync(join(logical, "desktop-runtime.json")));
}
function identity(verifiedVersion?: string): { entry: string; version: string; path: string } | undefined {
  if (!retentionOs()) return;
  const execution = executionIdentity();
  if (!execution) return;
  const loaded = dirname(dirname(execution.loadedEntry));
  const logical = dirname(dirname(execution.logicalEntry));
  if ([loaded, logical].some(root => basename(root) === "bin" && (existsSync(join(dirname(root), "implementations")) || existsSync(join(dirname(root), "pnpm-workspace.yaml"))))) return;
  // On Linux and macOS a repair or an add from the app also works on a copy beside the one its running agents use.
  if (desktopRuntimeWithoutRetention(loaded, logical)) return;
  const meta = JSON.parse(readFileSync(join(loaded, "package.json"), "utf8")) as { version?: unknown };
  const version = verifiedVersion ?? meta.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version)) throw new Error("connector selection has no valid version");
  const entry = retentionEntryKey(execution.logicalEntry);
  const key = retentionKey(execution.logicalEntry);
  return { entry, version, path: join(globalConfigDir(), "installs", key, "sets", version) };
}
function ownedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error(`connector retention directory is not private: ${path}`);
}
function ownedAncestors(path: string): void {
  const config = resolve(globalConfigDir());
  protectedResolvedDirectory(config, "the connector config folder");
  for (let parent = path; parent !== config; parent = dirname(parent)) {
    if (parent === dirname(parent)) throw new Error("connector retention escaped its config directory");
    ownedDirectory(parent);
  }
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
  return existsSync(left) && existsSync(right) && protectedResolvedDirectory(left, what) === protectedResolvedDirectory(right, what);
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
  protectedResolvedDirectory(ancestor, "the former connector config folder");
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
  }
  if (moved && !lstatSync(join(root, "extensions", "extensions.json"), { throwIfNoEntry: false })?.isFile())
    throw selectionMismatch(saved, expected, mismatch, "the moved extensions manifest is missing or not a real file");
  return root;
}

function readLineage(sets: string): Selection | undefined {
  const path = join(sets, "current.json");
  if (!lstatSync(sets, { throwIfNoEntry: false })) return;
  ownedAncestors(sets);
  const bytes = readLocalRecordSource(path, 8192, true);
  return bytes ? parseSelection(bytes, path) : undefined;
}

function previousConfig(id: { entry: string; path: string }, prepare?: (path: string) => void): string | undefined {
  const sets = dirname(id.path);
  const record = readLineage(sets);
  if (!record) return;
  const versionDir = join(sets, record.version);
  const mismatch = "invalid previous connector retention selection";
  if (record.entry !== id.entry || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(record.version)) throw new Error(mismatch);
  return selectedRoot(record.root, versionDir, mismatch, prepare);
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
    const bytes = readLocalRecordSource(journal, 4 * 1024 * 1024, true);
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
  const selected = selectedPath ?? identity()?.path;
  const generation = dirname(config), version = basename(generation);
  if (!selected || !sameConfigPath(dirname(generation), dirname(selected)) || (previous !== undefined && version !== previous) ||
      !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) || !/^cotal(?:-[a-f0-9]{16})?$/.test(basename(config))) return;
  if (!lstatSync(base, { throwIfNoEntry: false })) return config;
  protectedResolvedDirectory(base, "the connector config folder");
  const expected = join(dirname(selected), version, basename(config));
  let parent = base;
  for (const part of relative(base, expected).split(sep)) {
    parent = join(parent, part);
    if (!lstatSync(parent, { throwIfNoEntry: false })) break;
    ownedDirectory(parent);
  }
  return config;
}

function updateSnapshot(id: { entry: string; version: string; path: string }): string | undefined {
  // Extension validation temporarily selects its private stage through XDG_CONFIG_HOME.
  if (basename(dirname(globalConfigDir())) === "config" && basename(dirname(dirname(globalConfigDir()))).startsWith(".extensions.stage-")) return;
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
  const bytes = readLocalRecordSource(path, 8192, true);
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
  const id = identity();
  return (id && (pinnedRoot(id) ?? inheritedWrite(id))) ?? selectedConnectorConfig();
}

/** The copy this process loaded connector code from, keyed by its set so a process that points
 *  XDG_CONFIG_HOME at a stage reads the stage, never the live pin. */
let processPin: { readonly set: string; readonly root: string; holder?: string } | undefined;
function pinnedRoot(id: { path: string }): string | undefined {
  return processPin && processPin.set === id.path ? processPin.root : undefined;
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
 * Installs without retention (a checkout, Windows, and the app's runtime on Windows) have one copy, and nothing is pinned.
 */
export function pinConnectorConfig(): string {
  const id = identity();
  if (!id) return globalConfigDir();
  const pinned = pinnedRoot(id) ?? inheritedWrite(id);
  if (pinned) return pinned;
  const release = claimUpdateClosureAccess();
  try {
    // Before any retained set exists there is nothing to pin or prune, and a read must not create the set.
    if (currentConfig(id) === undefined) return selectedConnectorConfig();
    return withSetPin(id, () => {
      const root = currentConfig(id);
      if (root === undefined) return selectedConnectorConfig();
      // Pin only with a holder on disk: an unheld pinned copy could be removed under this process. Without process
      // identity or a writable holder, the process follows the selection as before and pins nothing.
      try { pinTo(id, root, true); } catch { /* unpinned: reads follow the selection */ }
      // A process starting on the selected copy is when an earlier one most often becomes free: a Manager restarted
      // after a repair. Exit handlers can't wait for the closure, so freeing happens here and at the next write.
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
  protectedResolvedDirectory(ancestor, what);

  const repair = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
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
  protectedResolvedDirectory(config, what);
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
  const id = identity();
  if (id) {
    repairPath(dirname(id.path));
    rejectLinkedSet(id, () => refuse(id.path, "is not a real directory owned by this account"));
    repairPath(id.path);
    recoverRetiredCanonical(id.path, noteChange);
  }
  const current = id && currentConfig(id, repairPath);
  // A bound downgrade inherits its snapshot into a new root, never the existing generation.
  if (id && !current && updateSnapshot(id)) return;
  const selected = current ?? (id && previousConfig(id, repairPath)) ?? config;
  const walk = (path: string): void => {
    if (!repair(path)) return;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(path, entry.name));
    }
  };
  for (const name of ["seed", "extensions"]) walk(join(selected, name));
  // Retention removes an unfinished same-version copy before it copies the selected source.
  if (id && !current && existsSync(id.path)) walk(id.path);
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

function sameConnectorTree(left: string, right: string): boolean {
  const a = lstatSync(left, { throwIfNoEntry: false }), b = lstatSync(right, { throwIfNoEntry: false });
  if (!a || !b) return a === b;
  if (a.mode !== b.mode) return false;
  if (a.isSymbolicLink() && b.isSymbolicLink()) return readlinkSync(left) === readlinkSync(right);
  if (a.isFile() && b.isFile()) return a.size === b.size && readFileSync(left).equals(readFileSync(right));
  if (!a.isDirectory() || !b.isDirectory()) return false;
  const names = (path: string) => readdirSync(path).filter(name => !retentionLockFile(name)).sort();
  const first = names(left), second = names(right);
  return first.length === second.length && first.every((name, i) => name === second[i] && sameConnectorTree(join(left, name), join(right, name)));
}

const retentionLockFile = (name: string) => /^reconcile\.(?:lock(?:\..*)?|child\.json)$/.test(name);

function removeRetiredConnectorTree(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  if (stat.uid !== process.getuid?.()) throw new Error("cannot clean an unowned connector directory");
  if ((stat.mode & 0o700) !== 0o700) chmodSync(path, (stat.mode & 0o7777) | 0o700);
  for (const child of readdirSync(path, { withFileTypes: true })) {
    if (child.isDirectory()) removeRetiredConnectorTree(join(path, child.name));
  }
  rmSync(path, { recursive: true });
}

const retiredCanonical = (set: string) => join(set, ".retired-cotal");

function recoverRetiredCanonical(set: string, onChange?: () => void): void {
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
let openWrite: { readonly set: string; readonly root: string; readonly from: string; readonly lock?: { release(): void } } | undefined;

/**
 * Start a connector write on a working copy that nothing launches from.
 *
 * Every connector write (ext seed and its repair, ext add, ext remove, offline update) runs inside this. With
 * retention on, the selected copy is cloned beside itself (`<set>/cotal-<random>`, copy-on-write where the file
 * system clones), and this process reads and writes only that copy until it publishes. Its children (the seed's
 * `ext add` children) inherit the copy through {@link CONNECTOR_WRITE_ENV}. One writer per set holds the set lock
 * from the copy to the switch. A lock whose holder can't be read refuses the write rather than being reclaimed.
 *
 * Returns false where there is no copy to switch (a checkout, Windows, an update snapshot in
 * progress, or a process that already writes), and the caller writes the selected copy as before.
 */
export function beginConnectorWrite(): boolean {
  const id = identity();
  if (!id || openWrite) return false;
  if (inheritedWrite(id)) return false;
  const release = claimUpdateClosureAccess();
  try {
    if (updateSnapshot(id)) return false;
    const from = currentConfig(id);
    if (from === undefined) return false;
    ownedAncestors(id.path);
    ownedDirectory(from);
    const lock = acquireLock(join(id.path, ".connector-write.lock"), { label: "a connector write", waitMs: 300_000 });
    let root: string | undefined;
    try {
      root = join(id.path, `cotal-${randomBytes(8).toString("hex")}`);
      // Created under the pin lock: a cleanup holding it either saw this write's lock or sees no such copy yet.
      withSetPin(id, () => { mkdirSync(root!, { mode: 0o700 }); recordWritten(root!); });
      for (const name of ["seed", "extensions"]) {
        const source = join(from, name), stat = lstatSync(source, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`cannot copy non-directory connector state: ${source}`);
        // Clone where the file system can, copy bytes elsewhere. Never hard links: npm rewrites files in place.
        cpSync(source, join(root, name), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE, filter: path => !retentionLockFile(basename(path)) });
      }
      if (realpathSync(root) !== join(realpathSync(id.path), basename(root))) throw new Error("connector working copy resolved through a link");
      rebaseCopiedManifest(join(root, "extensions", "extensions.json"), from, root);
      // The holder is recorded before this process counts as writing: a holder that can't be written refuses the
      // write and leaves neither the copy nor the set lock behind.
      pinTo(id, root);
    } catch (error) {
      if (root) try { removeRetiredConnectorTree(root); rmSync(writtenRecord(root), { force: true }); } catch { /* An unselected, unheld copy is removed by the next prune. */ }
      lock.release();
      throw error;
    }
    openWrite = { set: id.path, root, from, lock };
    process.env[CONNECTOR_WRITE_ENV] = root;
    return true;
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

/** Switch new launches to this process's working copy. The earlier copy stays while anything holds it. */
export function publishConnectorWrite(): void {
  const write = openWrite;
  if (!write) return;
  const id = identity();
  if (!id || id.path !== write.set) throw new Error("the connector write's installation changed before it was published");
  const release = claimUpdateClosureAccess();
  try {
    if (currentConfig(id) !== write.from) throw new Error("another write changed the connector selection; this write was not published");
    mkdirSync(join(id.path, "holders"), { mode: 0o700, recursive: true });
    if (!existsSync(join(id.path, "holders-v1.json"))) writeFileSync(join(id.path, "holders-v1.json"), '{"v":1}\n', { flag: "wx", mode: 0o600 });
    const record: Selection = { v: 1, entry: id.entry, version: id.version, root: write.root };
    writeSelection(join(dirname(id.path), "current.json"), record);
    writeSelection(join(id.path, "selection.json"), record);
    // The copy this write replaced becomes one the cleanup may remove once nothing holds it.
    try { if (sameConfigPath(dirname(write.from), id.path)) recordWritten(join(id.path, basename(write.from))); }
    catch { console.error(`connector write: could not record that ${basename(write.from)} was replaced; that copy stays`); }
    endWrite();
    pruneIfPinFree(id);
  } finally { release(); }
}

/** Discard this process's working copy. The selection never moved, so nothing else saw the write. */
export function abandonConnectorWrite(): void {
  const write = openWrite;
  if (!write) return;
  const id = identity();
  // A holder that can't be moved back still names the working copy, so that copy stays; the write ends either way.
  try { if (id && id.path === write.set) pinTo(id, write.from); }
  finally { endWrite(); }
  try { removeRetiredConnectorTree(write.root); rmSync(writtenRecord(write.root), { force: true }); }
  catch { console.error(`connector write: could not remove the unpublished copy ${basename(write.root)}; it is removed later`); }
}

function endWrite(): void {
  const write = openWrite;
  openWrite = undefined;
  if (process.env[CONNECTOR_WRITE_ENV] === write?.root) delete process.env[CONNECTOR_WRITE_ENV];
  write?.lock?.release();
}

/** Run one connector write: on a working copy published at the end, or abandoned if it throws. */
export async function withConnectorWrite<T>(write: () => Promise<T>): Promise<T> {
  const own = beginConnectorWrite();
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
function pinTo(id: { path: string }, root: string, held = false): void {
  if (processPin?.set === id.path && processPin.root === root) return;
  const boot = bootIdentity(), start = processStartToken(process.pid);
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
  ownedAncestors(id.path);
  const directory = join(id.path, "holders");
  mkdirSync(directory, { mode: 0o700, recursive: true });
  ownedAncestors(directory);
  const file = join(directory, `${randomBytes(16).toString("hex")}.json`);
  const holder: ConnectorHolder = { v: 1, manager: "process", agent: String(process.pid), root, custody: { pid: process.pid, start, boot } };
  writeFileSync(file, JSON.stringify(holder), { flag: "wx", mode: 0o600 });
  processPin = { set: id.path, root, holder: file };
  process.once("exit", () => { try { rmSync(file, { force: true }); } catch { /* A stale holder keeps the copy until proven dead. */ } });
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
      const bytes = readLocalRecordSource(path, 8192, true);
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
    protectedResolvedDirectory(ancestor, "the connector config folder");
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
      if (!readLocalRecordSource(sourceSelection, 8192, true)) {
        const sourceRecord: Selection = { v: 1, entry: id.entry, version: sourcePath.split("/").at(-1)!, root: current };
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
    if (preserveUnknown && readdirSync(id.path).length) {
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
    }
    if (current !== root && (!hasRoot || !names.every(name => sameConnectorTree(join(current, name), join(root, name))))) {
      const staging = mkdtempSync(join(id.path, ".preparing-"));
      try {
        for (const name of names) {
          const source = join(current, name), destination = join(staging, name);
          if (existsSync(source)) cpSync(source, destination, { recursive: true, verbatimSymlinks: true, filter: path => !retentionLockFile(basename(path)) });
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
    mkdirSync(join(id.path, "holders"), { mode: 0o700, recursive: true });
    if (!existsSync(join(id.path, "holders-v1.json"))) writeFileSync(join(id.path, "holders-v1.json"), '{"v":1}\n', { flag: "wx", mode: 0o600 });
    const record: Selection = { v: 1, entry: id.entry, version: id.version, root, ...(snapshot ? { snapshot } : {}) };
    const next = join(dirname(id.path), `.current-${randomBytes(8).toString("hex")}`);
    writeFileSync(next, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(next, join(dirname(id.path), "current.json"));
    const temporary = join(id.path, `.selection-${randomBytes(8).toString("hex")}`);
    writeFileSync(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(id.path, "selection.json"));
    return root;
  } finally { releaseWriter(); releaseSeed(); releaseClosure(); }
}
