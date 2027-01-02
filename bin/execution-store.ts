import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, chmodSync, closeSync, constants, copyFileSync, cpSync, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { claimGlobalNpmUpdateLock, readUpdateRecovery, resolveOnPath } from "@cotal-ai/workspace";
import { fileReplacer, inspectLock, processStartToken } from "@cotal-ai/core";
import { executionBinding, executionDescriptorPath, executionInventory, executionLocation, executionRecord, executionSha256, executionShared, executionStore, protectedExecutionEntry, type ExecutionDescriptor } from "./cotal.js";
import { protectExecutionCopy } from "./execution-copy-modes.js";

/** How long a rename waits on Windows while another program, such as a virus scanner or a start of Cotal, holds the file. */
export const heldFileBudgetMs = 10_000;

export interface RetainedExecutionGeneration {
  id: string;
  root: string;
  version: string;
  inventorySha256: string;
}

export function unwritableInstallation(installedRoot: string, directory?: string): Error {
  if (process.platform === "win32")
    return new Error(`installation is not writable; have an administrator run this in a terminal opened with "Run as administrator": npm install -g --prefix "${dirname(dirname(installedRoot))}" cotal-ai@latest; then run \`cotal update\` as your normal account`);
  const tool = ["sudo", "doas"].find(name => resolveOnPath(name));
  const prefix = dirname(dirname(dirname(installedRoot))).replace(/'/g, "'\\''");
  const install = `npm install -g --prefix '${prefix}' cotal-ai@latest`;
  const administrator = tool ? `run: ${tool} ${install}` : `run as root: ${install}`;
  const normalAccount = tool ? `as your normal account, without ${tool}` : "as your normal account";
  return new Error(`installation is not writable${directory ? `: ${directory}` : ""}; have an administrator ${administrator}; then run \`cotal update\` ${normalAccount}`);
}

export function assertWritableExecutionDirectory(path: string, installed: string, setMode?: (mode: number) => void): boolean {
  const stat = lstatSync(path);
  const owned = stat.uid === process.getuid?.();
  const restoreWrite = owned && stat.isDirectory() && (stat.mode & 0o200) === 0;
  try {
    if (restoreWrite) {
      const mode = (stat.mode & 0o7777) | 0o200;
      if (setMode) setMode(mode); else chmodSync(path, mode);
    }
    accessSync(path, constants.W_OK);
    return restoreWrite;
  } catch {
    if (owned) throw new Error(`installation directory is not writable: ${path}; restore write access to this user-owned directory, then run \`cotal update --self\` again without sudo`);
    throw unwritableInstallation(installed, setMode ? path : undefined);
  }
}

/** Windows says only at a write whether this account may add to a folder. This asks for npm's folder, where the kept versions lie. */
export function assertWritableNpmFolder(installed: string): void {
  let probe: string;
  try { probe = mkdtempSync(join(dirname(executionStore(installed)), ".cotal-write-")); }
  catch (error) {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw unwritableInstallation(installed);
    throw error;
  }
  rmSync(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export function writableExecutionStore(installed: string, shared: boolean): string {
  const store = executionStore(installed);
  const create = !lstatSync(store, { throwIfNoEntry: false });
  if (create) mkdirSync(store, { mode: 0o700 });
  const stat = lstatSync(store);
  if (!stat.isDirectory()) throw new Error("unsafe execution generation store");
  protectedExecutionEntry(store);
  const setMode = (mode: number): void => {
    const fd = openSync(store, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const current = fstatSync(fd);
      if (current.uid !== process.getuid?.() || current.dev !== stat.dev || current.ino !== stat.ino || current.mode !== stat.mode)
        throw new Error(`unprotected execution entry: ${store}`);
      fchmodSync(fd, mode);
    } finally { closeSync(fd); }
  };
  if (create && shared) setMode(0o755);
  assertWritableExecutionDirectory(store, installed, setMode);
  return store;
}

/** The package folder of the generation this installation selects, or undefined when no readable one is selected. */
function selectedGeneration(installedRoot: string, store: string): string | undefined {
  try {
    const { generation } = executionRecord(executionDescriptorPath(installedRoot)) as ExecutionDescriptor;
    if (!/^[a-f0-9]{32}$/.test(generation.id)) return undefined;
    const container = join(store, generation.id), root = join(container, "cotal-ai");
    for (const path of [container, root]) {
      if (!lstatSync(path).isDirectory()) return undefined;
      protectedExecutionEntry(path);
    }
    return root;
  } catch { return undefined; }
}

/** Whether a copy of `source` at `target` can share its disk blocks. Leaves nothing at `target`. */
function clonesFiles(source: string, target: string): boolean {
  // macOS's `cp -c` finds out by itself, and makes a full copy where the filesystem cannot clone.
  if (process.platform === "darwin") return true;
  try { copyFileSync(source, target, constants.COPYFILE_FICLONE_FORCE); return true; }
  catch { return false; }
  finally { rmSync(target, { force: true }); }
}

/** Clone files into a directory. Node can do that on Linux only; macOS has it in its own `cp`. */
function cloneFiles(files: readonly string[], directory: string): void {
  if (process.platform !== "darwin") {
    for (const file of files) copyFileSync(file, join(directory, basename(file)), constants.COPYFILE_FICLONE);
    return;
  }
  // In parts, because a command line has a length limit.
  for (let start = 0; start < files.length; start += 1_000)
    execFileSync("/bin/cp", ["-c", ...files.slice(start, start + 1_000), directory], { stdio: "ignore", windowsHide: true });
}

/** Whether two paths are regular files with the same bytes. */
function sameFile(source: string, kept: string): boolean {
  try {
    const next = lstatSync(source), old = lstatSync(kept);
    return next.isFile() && old.isFile() && next.size === old.size && readFileSync(source).equals(readFileSync(kept));
  } catch { return false; }
}

/** Prepare one complete, caller-verified package. Does not change the active artifact or run npm. */
export function retainExecutionGeneration(installedRoot: string, verifiedSource: string): RetainedExecutionGeneration {
  if (existsSync(join(installedRoot, "desktop-runtime.json")) || existsSync(join(verifiedSource, "desktop-runtime.json")))
    throw new Error("retained execution generations are unavailable on the desktop runtime");
  if (!["linux", "darwin", "win32"].includes(process.platform)) throw new Error("retained execution generations are unavailable on this platform");
  for (const path of [installedRoot, verifiedSource]) {
    if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink()) throw new Error("execution package must be a real directory");
  }
  executionLocation(installedRoot);
  protectedExecutionEntry(verifiedSource);
  for (const path of [installedRoot, join(installedRoot, "dist"), dirname(installedRoot), dirname(dirname(installedRoot))]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`unsafe staged update destination: ${path}`);
    executionLocation(path);
  }
  for (const path of [installedRoot, join(installedRoot, "dist"), dirname(installedRoot), dirname(dirname(installedRoot))])
    assertWritableExecutionDirectory(path, installedRoot);
  const shared = executionShared(installedRoot), store = writableExecutionStore(installedRoot, shared);
  const before = executionInventory(verifiedSource);
  const staging = mkdtempSync(join(store, ".preparing-"));
  try {
    const root = join(staging, "cotal-ai");
    // Most files of a release are those of the version in use: the selected one, or the installed package before any is selected.
    // Cloned from there, they take no disk space of their own, and the two stay separate files: a write to one never reaches the other.
    const selected = selectedGeneration(installedRoot, store) ?? installedRoot, unchanged = new Map<string, string[]>();
    const changed = clonesFiles(join(selected, "package.json"), join(staging, "clone")) && ((from: string, to: string): boolean => {
      const kept = join(selected, relative(verifiedSource, from)), directory = dirname(to);
      if (!sameFile(from, kept)) return true;
      const files = unchanged.get(directory);
      if (files) files.push(kept); else unchanged.set(directory, [kept]);
      return false;
    });
    cpSync(verifiedSource, root, { recursive: true, dereference: false, verbatimSymlinks: true, ...(changed ? { filter: changed } : {}) });
    for (const [directory, files] of unchanged) {
      cloneFiles(files, directory);
      const source = join(verifiedSource, relative(root, directory));
      for (const name of files.map(file => basename(file))) chmodSync(join(directory, name), lstatSync(join(source, name)).mode & 0o7777);
    }
    // Windows has no modes to set: a copy there has the rights of npm's folder.
    if (process.platform !== "win32") protectExecutionCopy(root, shared);
    if (JSON.stringify(before) !== JSON.stringify(executionInventory(root)) ||
        JSON.stringify(before) !== JSON.stringify(executionInventory(verifiedSource))) throw new Error("verified execution source changed during retention");
    const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
    if (meta.name !== "cotal-ai" || typeof meta.version !== "string" || !meta.version) throw new Error("invalid retained execution package");
    if (!lstatSync(join(root, "dist", "cotal-program.js")).isFile() || !lstatSync(join(root, "dist", "cotal.js")).isFile())
      throw new Error("retained execution package has no declared bootstrap and program");
    const inventorySha256 = executionSha256(JSON.stringify(before));
    writeFileSync(join(staging, "inventory.json"), JSON.stringify(before), { mode: 0o600, flag: "wx" });
    if (shared) { chmodSync(join(staging, "inventory.json"), 0o644); chmodSync(staging, 0o755); }
    const id = randomBytes(16).toString("hex");
    fileReplacer(heldFileBudgetMs)(staging, join(store, id));
    return { id, root: join(store, id, "cotal-ai"), version: meta.version, inventorySha256 };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** Build a record for a later locked transaction. Creating it publishes or cleans up nothing. */
export function describeExecutionGeneration(installedRoot: string, generation: RetainedExecutionGeneration): ExecutionDescriptor {
  return { v: 1, binding: executionBinding(installedRoot), generation: {
    id: generation.id, version: generation.version, inventorySha256: generation.inventorySha256,
    platform: process.platform, arch: process.arch, abi: process.versions.modules,
  } };
}

/** Test and operator-building primitive. The updater must hold its existing lock before calling it. */
export function writeExecutionDescriptor(installedRoot: string, descriptor: ExecutionDescriptor): void {
  if (existsSync(join(installedRoot, "desktop-runtime.json")))
    throw new Error("retained execution generations are unavailable on the desktop runtime");
  executionLocation(installedRoot);
  const path = executionDescriptorPath(installedRoot);
  const temporary = `${path}.${randomBytes(16).toString("hex")}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(descriptor)}\n`, { flag: "wx", mode: 0o600 });
    if (executionShared(installedRoot)) chmodSync(temporary, 0o644);
    fileReplacer(heldFileBudgetMs)(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

const reportedConnectorOwnership = new Set<string>();

export interface ConnectorSetCleanup {
  readonly root: string;
  readonly installRoot: string;
  readonly current: string;
  readonly previous?: string;
  readonly holders: readonly { readonly version?: string; readonly state: "live" | "unknown" }[];
}

/** Retire abandoned update data and optional connector sets under one installation update lock. */
export function cleanupExecutionStore(installed: string, report: (line: string) => void = line => process.stderr.write(`${line}\n`), sets?: ConnectorSetCleanup): void {
  const executionSupported = ["linux", "darwin", "win32"].includes(process.platform) && !existsSync(join(installed, "desktop-runtime.json"));
  if (!executionSupported && !sets) return;
  let release: (() => void) | undefined;
  let warned = false;
  const warn = (error: unknown): void => {
    if (warned) return;
    warned = true;
    report(`execution store cleanup: ${error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : "could not remove old update data"}`);
  };
  try {
    const store = executionStore(installed), info = executionSupported ? lstatSync(store, { throwIfNoEntry: false }) : undefined;
    if (typeof process.getuid !== "function") {
      if (sets && isAbsolute(sets.root) && resolve(sets.root) === sets.root && realpathSync.native(sets.root) === sets.root
        && realpathSync.native(sets.installRoot) === realpathSync.native(installed)) {
        const keep = new Set([sets.current, sets.previous, ...sets.holders.map(holder => holder.version)]);
        if (!sets.holders.some(holder => holder.version === undefined)) {
          const retained = readdirSync(sets.root).filter(name => /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(name) && !keep.has(name));
          if (retained.length && !reportedConnectorOwnership.has(sets.root)) {
            reportedConnectorOwnership.add(sets.root);
            warn(new Error(`kept connector sets ${retained.join(", ")} because their owner could not be verified on Windows`));
          }
        }
      }
      if (!info) return;
    }
    // Windows names 0 as the owner of every file. Whoever may change npm's folder there may remove what an update left in it.
    const uid = process.getuid?.() ?? 0;
    if (info && info.uid !== uid) return;
    if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new Error("store is not a real directory");
    if (info) protectedExecutionEntry(store);
    if (!info && !sets) return;
    if (sets && typeof process.getuid === "function") {
      if (lstatSync(installed).uid !== uid) return;
      if (!isAbsolute(sets.root) || resolve(sets.root) !== sets.root || realpathSync.native(sets.root) !== sets.root || realpathSync.native(sets.installRoot) !== realpathSync.native(installed)) throw new Error("connector sets do not name this installation's canonical root");
      for (let parent = dirname(sets.root); parent !== dirname(parent); parent = dirname(parent)) {
        const stat = lstatSync(parent);
        if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== uid && stat.uid !== 0) || ((stat.mode & 0o022) !== 0 && !(stat.uid === 0 && (stat.mode & 0o1000) !== 0))) throw new Error("connector set root has an unprotected ancestor");
      }
      const rootInfo = lstatSync(sets.root);
      if (rootInfo.uid !== uid) return;
      if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || (rootInfo.mode & 0o022) !== 0) throw new Error("connector set root is not a protected owned directory");
    }
    const modules = dirname(installed), lock = inspectLock(join(modules, ".cotal-update.lock"));
    if (lock.state === "active") {
      if (lock.owner.pid !== process.pid || lock.owner.start !== processStartToken(process.pid)) return;
    } else {
      try { release = claimGlobalNpmUpdateLock(modules); }
      catch (error) {
        if (inspectLock(join(modules, ".cotal-update.lock")).state === "active") return;
        // An account that may not change npm's folder on Windows is known only by this refusal.
        if (process.platform === "win32" && ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
        // Cleanup is optional. The update itself can wait for this child and owns any refusal.
        if (error instanceof Error && /^global (?:install|reconcile) is still running \(pid \d+\) - retry once it finishes$/.test(error.message)) return;
        throw error;
      }
    }
    if (info) {
    const names = readdirSync(store);
    const id = /^[a-f0-9]{32}$/;
    type Generation = ExecutionDescriptor["generation"];
    const generation = (value: unknown): Generation => {
      const row = value as Generation | undefined;
      if (!row || !id.test(row.id) || typeof row.version !== "string" || !/^[a-f0-9]{64}$/.test(row.inventorySha256)) throw new Error("invalid retained generation record");
      return row;
    };
    const recovery = readUpdateRecovery();
    const protectedJournal = recovery?.execution;
    const unreadableJournals: string[] = [];
    const removedJournals: string[] = [];
    const scannedTransactions = names.filter(name => /^\.transaction-[A-Za-z0-9]+$/.test(name)).flatMap(name => {
      const directory = join(store, name);
      const path = join(directory, "execution.json");
      try {
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid) throw new Error("unsafe transaction directory");
        protectedExecutionEntry(directory);
        const journal = lstatSync(path, { throwIfNoEntry: false });
        if (!journal && path !== protectedJournal) {
          const entries = readdirSync(directory);
          // A crash before the initial rename can leave just the atomic writer's temporary file.
          if (entries.length === 1 && /^execution\.json\.[a-f0-9]{32}$/.test(entries[0])) {
            const temporary = join(directory, entries[0]);
            const entry = lstatSync(temporary);
            if (entry.isFile() && entry.uid === uid) {
              protectedExecutionEntry(temporary);
              rmSync(temporary);
              entries.pop();
            }
          }
          if (entries.length === 0) {
            rmSync(directory, { recursive: true });
            return [];
          }
        }
        let record: { v: number; installed: string; completed?: boolean; target: Generation & { root: string }; previous: { descriptor: ExecutionDescriptor | null } };
        try { record = executionRecord(path) as typeof record; }
        catch (error) {
          // The initial writer returns the path to recovery only after writing the complete JSON.
          // Do not infer abandonment from a read, ownership or validation failure.
          if (!(error instanceof SyntaxError) || path === protectedJournal || journal?.uid !== uid || readdirSync(directory).length !== 1) throw error;
          rmSync(directory, { recursive: true });
          removedJournals.push(path);
          return [];
        }
        if (!record || record.v !== 1 || typeof record.installed !== "string" || executionStore(record.installed) !== store || !record.previous) throw new Error("invalid execution journal");
        generation(record.target);
        if (record.target.root !== join(store, record.target.id, "cotal-ai")) throw new Error("execution journal target escapes store");
        if (record.previous.descriptor) generation(record.previous.descriptor.generation);
        return [{ directory, path, record, finished: record.completed === true && path !== protectedJournal }];
      } catch {
        unreadableJournals.push(path);
        return [];
      }
    });
    // An incomplete scan cannot prove unique rollback ancestry. Keep the completion evidence for
    // a later scan, but still remove abandoned staging under the same lock.
    const journalWarnings = [
      ...(removedJournals.length ? [`removed incomplete execution journals: ${removedJournals.join(", ")}`] : []),
      ...(unreadableJournals.length ? [`retained unreadable or invalid execution journals: ${unreadableJournals.join(", ")}`] : []),
    ];
    if (journalWarnings.length) warn(new Error(journalWarnings.join(". ")));
    const transactions = unreadableJournals.length ? [] : scannedTransactions;
    // A successful successor supersedes its uniquely identified rollback ancestry. Unlike the
    // absence of this home's recovery record, its explicit completion is installation-wide proof.
    for (const completed of transactions.filter(row => row.finished)) {
      let predecessor = completed.record.previous.descriptor?.generation;
      const visited = new Set<string>([completed.record.target.id]);
      while (predecessor && !visited.has(predecessor.id)) {
        visited.add(predecessor.id);
        const expected = predecessor;
        const ancestors = transactions.filter(row => row.record.installed === completed.record.installed
          && executionDescriptorPath(row.record.installed) === executionDescriptorPath(completed.record.installed)
          && row.record.target.id === expected.id && row.record.target.version === expected.version
          && row.record.target.inventorySha256 === expected.inventorySha256);
        if (ancestors.length !== 1 || ancestors[0].path === protectedJournal) break;
        const ancestor = ancestors[0];
        if (!ancestor.finished) {
          const temporary = `${ancestor.path}.${randomBytes(16).toString("hex")}`;
          try {
            writeFileSync(temporary, JSON.stringify({ ...ancestor.record, completed: true }), { flag: "wx", mode: 0o600 });
            renameSync(temporary, ancestor.path);
          } finally { rmSync(temporary, { force: true }); }
          ancestor.record.completed = true;
          ancestor.finished = true;
        }
        predecessor = ancestor.record.previous.descriptor?.generation;
      }
    }
    if (transactions.some(row => row.record.completed !== true)) warn(new Error("unmarked transaction retained because completion is not proven for every Cotal home"));
    const remove = (path: string): void => {
      try {
        const stat = lstatSync(path);
        if (stat.uid !== uid || stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`not an owned update directory: ${path}`);
        const writable = (entry: string): void => {
          const info = lstatSync(entry);
          if (info.uid !== uid) throw new Error(`not an owned update entry: ${entry}`);
          if (!info.isDirectory() || info.isSymbolicLink()) return;
          chmodSync(entry, (info.mode & 0o777) | 0o700);
          for (const name of readdirSync(entry)) writable(join(entry, name));
        };
        writable(path);
        rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) { warn(error); }
    };
    for (const name of names) {
      if (/^\.(?:installing|preparing)-[A-Za-z0-9]+$/.test(name)) remove(join(store, name));
    }
    for (const row of transactions.filter(row => row.finished && row.path !== protectedJournal)) remove(row.directory);
    }
    if (sets && typeof process.getuid === "function") {
      const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
      if (!version.test(sets.current) || (sets.previous !== undefined && !version.test(sets.previous)) || !Array.isArray(sets.holders)) throw new Error("invalid connector set retention record");
      const keep = new Set([sets.current, ...(sets.previous ? [sets.previous] : [])]);
      for (const retained of keep) {
        const stat = lstatSync(join(sets.root, retained));
        if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== uid || (stat.mode & 0o022) !== 0) throw new Error("current or previous connector set is not an owned protected directory");
      }
      for (const holder of sets.holders) {
        if (!holder || !["live", "unknown"].includes(holder.state) || (holder.version !== undefined && !version.test(holder.version))) throw new Error("invalid connector set holder");
        if (holder.version === undefined) return; // An unversioned live/unknown holder can hold any set.
        keep.add(holder.version);
      }
      const ownedTree = (path: string): void => {
        const rel = relative(sets.root, path);
        if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("connector set path escapes root");
        const stat = lstatSync(path);
        if (stat.uid !== uid || (!stat.isSymbolicLink() && (!stat.isDirectory() && !stat.isFile() || (stat.mode & 0o022) !== 0))) throw new Error(`not a protected owned connector set entry: ${path}`);
        if (stat.isDirectory()) for (const name of readdirSync(path)) ownedTree(join(path, name));
      };
      for (const name of readdirSync(sets.root)) {
        if (!version.test(name) || keep.has(name)) continue;
        const path = join(sets.root, name);
        try {
          if (lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory()) throw new Error(`connector set is not a real directory: ${path}`);
          ownedTree(path); rmSync(path, { recursive: true, force: true });
        }
        catch (error) { warn(error); }
      }
    }
  } catch (error) { warn(error); }
  finally { try { release?.(); } catch (error) { warn(error); } }
}
