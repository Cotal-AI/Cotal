#!/usr/bin/env node
import * as nodeCrypto from "node:crypto";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, unlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import * as nodeModule from "node:module";
import net from "node:net";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isatty } from "node:tty";
import { setFlagsFromString } from "node:v8";

const MIN_NODE = "22.10";
const [MIN_MAJOR, MIN_MINOR] = MIN_NODE.split(".").map(Number) as [number, number];

export function supportedNode(version = process.versions.node): boolean {
  const parts = version.split(".");
  const major = Number.parseInt(parts[0] || "", 10);
  const minor = Number.parseInt(parts[1] || "", 10);
  return Number.isInteger(major) && Number.isInteger(minor) &&
    (major > MIN_MAJOR || (major === MIN_MAJOR && minor >= MIN_MINOR));
}

if (supportedNode()) {
  setFlagsFromString("--no-maglev");
  setFlagsFromString("--no-concurrent-sparkplug");
  // Like core's allowSlowConnects, for the requests of this process. No package is loaded this early.
  if (net.getDefaultAutoSelectFamilyAttemptTimeout() === 250) net.setDefaultAutoSelectFamilyAttemptTimeout(1000);
}

/** Refuse runtimes below the Node floor before touching V8 flags, retained stores, or package code. */
export function ensureSupportedNode(): void {
  if (supportedNode()) return;
  const viaInstaller = process.env.COTAL_LAUNCHER === "1";
  const remedy = viaInstaller
    ? `The Node this install was pinned to has been replaced with an older one.\n` +
      `Re-run the installer to repin it:\n  curl -fsSL https://get.cotal.ai | sh\n\n` +
      `Or stop depending on the system Node altogether:\n  curl -fsSL https://get.cotal.ai | sh -s -- --vendor-node\n\n`
    : `Install a newer Node (https://nodejs.org). With nvm:\n  nvm install ${MIN_NODE} && nvm use ${MIN_NODE}\n\n` +
      `If you installed Cotal globally with npm, reinstall it with the newer Node to fetch the bundled broker:\n` +
      `  npm install -g cotal-ai\n\n` +
      `If you use npx, clear its cache instead, then rerun your npx command:\n  rm -rf ~/.npm/_npx\n\n` +
      `Or let the installer manage the runtime for you:\n  curl -fsSL https://get.cotal.ai | sh\n\n`;
  process.stderr.write(`\ncotal-ai requires Node.js >= ${MIN_NODE}, but this is ${process.version}.\n` +
    `Below Node ${MIN_MAJOR}, npm silently skips the bundled nats-server broker and the CLI's UI\n` +
    `stack cannot parse. Below ${MIN_NODE}, Node has no module compile cache and a seat refuses to\nstart.\n\n` + remedy);
  const command = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
  for (const [key, path] of Object.entries(process.env)) {
    if (key.toUpperCase() !== "COTAL_MANAGED_HANDOFF_FILE" || !path || (command !== "spawn" && command !== "sp")) continue;
    try { unlinkSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") process.stderr.write(`cannot remove the managed handoff file: ${(error as Error).message}\n`);
    }
  }
  process.exit(1);
}

export interface ExecutionBinding { name: "cotal-ai"; version: string; bootstrapSha256: string }
export interface ExecutionDescriptor {
  v: 1;
  binding: ExecutionBinding;
  bindings?: ExecutionBinding[];
  launch?: { entry: string; path: string; dev: string; ino: string; birth: string; ctime: string };
  /** `platform`, `arch` and `abi` name the runtime the generation was retained on. They are information for a
   *  loader of native code; selection does not read them, so a Node upgrade never stops a selected generation. */
  generation: { id: string; version: string; inventorySha256: string; platform?: string; arch?: string; abi?: string };
  /** The retained generation this one replaced. Absent when it replaced the installed tree. */
  previous?: { id: string; version: string; inventorySha256: string };
}
export interface ExecutionInventoryEntry { path: string; sha256?: string; link?: string }
export const executionDescriptorName = ".cotal-execution.json";
/** Node before 20.12 has no call that hashes at once. */
export const executionSha256 = (bytes: string | Buffer): string => typeof nodeCrypto.hash === "function" ? nodeCrypto.hash("sha256", bytes, "hex") : createHash("sha256").update(bytes).digest("hex");
const MAX_RECORD_BYTES = 4 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid execution record");
  return value as Record<string, unknown>;
}

export function executionRecord(path: string): unknown {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.size > MAX_RECORD_BYTES) throw new Error("unsafe execution record");
  protectedExecutionEntry(path);
  const fd = openSync(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW));
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.size > MAX_RECORD_BYTES ||
        (process.platform !== "win32" && ((current.mode & 0o022) !== 0 ||
          typeof process.getuid !== "function" || (current.uid !== process.getuid() && current.uid !== 0))))
      throw new Error("unsafe opened execution record");
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_RECORD_BYTES) throw new Error("execution record exceeded its size limit");
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } finally { closeSync(fd); }
}

/** Read-only checks on a retained object. A missing or unreadable object is never a healthy generation. */
export function protectedExecutionEntry(path: string): void {
  const info = lstatSync(path);
  if (process.platform !== "win32" && ((!info.isSymbolicLink() && (info.mode & 0o022) !== 0) ||
      typeof process.getuid !== "function" || (info.uid !== process.getuid() && info.uid !== 0)))
    throw new Error(`unprotected execution entry: ${path}`);
}

/** The installed package folder and the folders above it belong to the package manager. An account
 *  that can write one of them can already replace this bootstrap, so their modes are no boundary:
 *  Homebrew keeps `lib` group-writable, and npm under a umask of 0002 creates the package
 *  group-writable. Only another account's ownership is refused. */
export function executionLocation(path: string): void {
  const info = lstatSync(path);
  if (process.platform !== "win32" && (typeof process.getuid !== "function" || (info.uid !== process.getuid() && info.uid !== 0)))
    throw new Error(`execution location belongs to another account: ${path}`);
}

/** Whether accounts other than the owner run this installation: they can read and search its
 *  package folder. The generation store beside it is then as readable as the package, and never
 *  writable by them. */
export function executionShared(installed: string): boolean {
  return process.platform !== "win32" && (lstatSync(installed).mode & 0o005) === 0o005;
}

const PUBLISHED = /\n\/\/ cotal execution publication [a-f0-9]{32}\n$/;

/** 0.164.16 and 0.164.17 kept the store, its records and the published bootstrap private to the
 *  updating account, which locked every other account out of a system-wide installation. The
 *  store's owner opens them for reading here. */
function shareExecutionStore(installed: string): void {
  try {
    if (typeof process.getuid !== "function" || !executionShared(installed)) return;
    const store = executionStore(installed), info = lstatSync(store, { throwIfNoEntry: false });
    if (!info || !info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o005) === 0o005) return;
    const open = (path: string, directory: boolean): void => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry && (directory ? entry.isDirectory() : entry.isFile())) chmodSync(path, directory ? 0o755 : 0o644);
    };
    for (const name of readdirSync(store)) {
      if (ID.test(name)) { open(join(store, name), true); open(join(store, name, "inventory.json"), false); }
      else if (/^\.active-[a-f0-9]{64}\.json$/.test(name)) open(join(store, name), false);
    }
    const bootstrap = join(installed, "dist", "cotal.js");
    if (PUBLISHED.test(readFileSync(bootstrap, "utf8"))) chmodSync(bootstrap, 0o755);
    chmodSync(store, 0o755);
  } catch { /* the store stays private to its owner, as it was */ }
}

export function executionBinding(root: string): ExecutionBinding {
  const meta = object(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
  if (meta.name !== "cotal-ai" || typeof meta.version !== "string" || !meta.version)
    throw new Error("the installed execution artifact is not cotal-ai");
  return { name: "cotal-ai", version: meta.version, bootstrapSha256: executionSha256(readFileSync(join(root, "dist", "cotal.js"))) };
}

export function executionStore(root: string): string {
  return join(dirname(dirname(root)), ".cotal-generations");
}

/** Enumerate the whole package, including dependencies, without following a link outside it. */
export function executionInventory(root: string, installedSource = false): ExecutionInventoryEntry[] {
  const physical = realpathSync.native(root);
  const rows: ExecutionInventoryEntry[] = [];
  // All files go through one buffer. This list is made at every start, over thousands of files, and a new buffer for each costs more than the reading.
  let room = Buffer.allocUnsafeSlow(1 << 20);
  const sha256 = (path: string): string => {
    const file = openSync(path, "r");
    try {
      let size = 0;
      for (let got = 1; got > 0; size += got) {
        if (size === room.length) room = Buffer.concat([room], 2 * size);
        got = readSync(file, room, size, room.length - size, null);
      }
      return executionSha256(room.subarray(0, size));
    } finally { closeSync(file); }
  };
  const check = (path: string): void => {
    if (installedSource) {
      const info = lstatSync(path);
      if (typeof process.getuid === "function" && info.uid === process.getuid() && (info.mode & 0o002) === 0 &&
          typeof process.getgroups === "function" && process.getgroups().includes(info.gid)) return;
    }
    protectedExecutionEntry(path);
  };
  const walk = (directory: string, prefix: string): void => {
    check(directory);
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(directory, entry.name), name = prefix ? `${prefix}/${entry.name}` : entry.name;
      check(path);
      if (entry.isDirectory()) walk(path, name);
      else if (entry.isSymbolicLink()) {
        const target = readlinkSync(path), resolved = realpathSync.native(path), suffix = relative(physical, resolved);
        if (isAbsolute(target) || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))
          throw new Error(`execution inventory link escapes its package: ${name}`);
        rows.push({ path: name, link: target });
      } else if (entry.isFile()) rows.push({ path: name, sha256: sha256(path) });
      else throw new Error(`unsupported execution inventory entry: ${name}`);
    }
  };
  walk(physical, "");
  return rows;
}

function canonicalBootstrapEntry(canonicalRoot: string, candidate: string): boolean {
  return candidate === join(canonicalRoot, "dist", "cotal.js") || candidate === join(canonicalRoot, "dist", "cotal-npm");
}

function executionLaunchEntry(root: string, entry: string): string {
  const logical = resolve(entry), canonicalRoot = realpathSync.native(root);
  const modules = dirname(canonicalRoot), lib = dirname(modules);
  if (basename(canonicalRoot) !== "cotal-ai" || basename(modules) !== "node_modules" || basename(lib) !== "lib") return logical;
  const bin = join(dirname(lib), "bin");
  try {
    const physical = realpathSync.native(logical);
    if (!canonicalBootstrapEntry(canonicalRoot, physical)) return logical;
    if (realpathSync.native(dirname(logical)) === bin) return join(bin, basename(logical));
    const prefixEntry = join(bin, "cotal");
    if (lstatSync(logical).isSymbolicLink() && lstatSync(prefixEntry).isSymbolicLink() &&
        realpathSync.native(prefixEntry) === physical) return prefixEntry;
  } catch { /* let launch binding report the unresolvable route */ }
  return logical;
}

/** Whether this start came through npm's own `cotal` command for this copy, a link that leads straight to it. npm 12 leaves out the start file that would say so with a
 *  marker. The background service, a Manager and an agent start `dist/cotal.js` itself. The shell installer's launcher starts a link of the same shape: its prefix is the
 *  one with the Node the launcher starts, and that copy, which has its own update and its own launcher, is never handed over. */
export function npmCommandLink(root: string, entry: string): boolean {
  try {
    const modules = dirname(realpathSync.native(root)), prefix = dirname(dirname(modules));
    return !existsSync(join(prefix, "nodebin", "node")) && lstatSync(resolve(entry)).isSymbolicLink() && executionLaunchEntry(root, entry) === join(prefix, "bin", "cotal");
  } catch { return false; }
}

function rawExecutionLaunchBinding(root: string, entry: string): NonNullable<ExecutionDescriptor["launch"]> {
  const logical = resolve(entry), physical = realpathSync.native(logical);
  const canonicalRoot = realpathSync.native(root);
  // npm's postinstall can repoint the saved entry to this package's wrapper.
  if (!canonicalBootstrapEntry(canonicalRoot, physical))
    throw new Error("execution launch route does not resolve to this bootstrap");
  let path = join(canonicalRoot, "package.json");
  for (let current = dirname(logical); current !== dirname(current); current = dirname(current)) {
    if (lstatSync(current).isSymbolicLink()) { path = current; break; }
  }
  const info = lstatSync(path, { bigint: true });
  return { entry: logical, path, dev: String(info.dev), ino: String(info.ino), birth: String(info.birthtimeNs), ctime: String(info.ctimeNs) };
}

export function executionLaunchBinding(root: string, entry: string): NonNullable<ExecutionDescriptor["launch"]> {
  return rawExecutionLaunchBinding(root, executionLaunchEntry(root, entry));
}

export function executionDescriptorPath(root: string): string {
  return join(executionStore(root), `.active-${executionSha256(realpathSync.native(root))}.json`);
}

/** Select a verified program, or the installed first generation when no matching descriptor exists. */
export function selectExecutionProgram(root: string): { root: string; entry: string; retained: boolean } {
  return executionProgram(root, true);
}

/** Observe replacement metadata without walking the retained package. This does not authorize
 *  execution: callers must still launch through the bootstrap to verify the complete inventory. */
export function observeExecutionVersion(root: string): string {
  const selected = executionProgram(root, false);
  const meta = object(JSON.parse(readFileSync(join(selected.root, "package.json"), "utf8")));
  if (meta.name !== "cotal-ai" || typeof meta.version !== "string" || !meta.version)
    throw new Error("the installed execution artifact is not cotal-ai");
  return meta.version;
}

function executionProgram(root: string, verifyInventory: InventoryCheck, warn?: (message: string) => void): { root: string; entry: string; retained: boolean } {
  const installed = realpathSync.native(root), descriptorPath = executionDescriptorPath(installed);
  const initial = () => ({ root: installed, entry: import.meta.url.endsWith(".ts") && installed === realpathSync.native(dirname(fileURLToPath(import.meta.url)))
    ? join(installed, "cotal-program.ts") : join(installed, "dist", "cotal-program.js"), retained: false });
  const published = () => PUBLISHED.test(readFileSync(join(installed, "dist", "cotal.js"), "utf8"));
  const superseded = (reason: string) => {
    if (published()) throw new Error(`cannot select the published Cotal program: ${reason}`);
    if (warn) warn(`Ignoring the retained Cotal selection because ${reason}. Running the package manager's installed program.`);
    return initial();
  };
  if (existsSync(join(installed, "desktop-runtime.json"))) {
    if (existsSync(descriptorPath) || existsSync(executionStore(installed)))
      throw new Error("retained execution generations are unavailable on the desktop runtime");
    return initial();
  }
  shareExecutionStore(installed);
  let value: unknown;
  try { value = executionRecord(descriptorPath); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      if (published()) throw new Error(`cannot select the published Cotal program: the selection file is missing at ${descriptorPath}`);
      return initial();
    }
    // Another account's store that this account cannot read. A bootstrap the package manager
    // installed carries no publication line, and no descriptor selects a generation for it.
    if ((code === "EACCES" || code === "EPERM") && !published()) {
      if (warn) warn(`Cannot read the retained Cotal selection at ${descriptorPath} (${code}). Running the package manager's installed program.`);
      return initial();
    }
    throw error;
  }
  const descriptor = object(value), binding = object(descriptor.binding), current = executionBinding(installed);
  if (typeof binding.name !== "string" || typeof binding.version !== "string" || !binding.version ||
      typeof binding.bootstrapSha256 !== "string" || !HASH.test(binding.bootstrapSha256)) throw new Error("invalid execution artifact binding");
  if (descriptor.launch !== undefined) {
    const launch = object(descriptor.launch);
    if (!["entry", "path", "dev", "ino", "birth", "ctime"].every(key => typeof launch[key] === "string") || !isAbsolute(launch.entry as string) || !isAbsolute(launch.path as string))
      throw new Error("invalid execution launch binding");
    try {
      let currentLaunch: NonNullable<ExecutionDescriptor["launch"]>;
      try { currentLaunch = rawExecutionLaunchBinding(installed, launch.entry as string); }
      catch (error) {
        if ((error as Error).message === "execution launch route does not resolve to this bootstrap" &&
            launch.path !== join(installed, "package.json")) {
          const route = lstatSync(launch.path as string, { bigint: true });
          if (String(route.dev) !== launch.dev || String(route.ino) !== launch.ino ||
              String(route.birthtimeNs) !== launch.birth || String(route.ctimeNs) !== launch.ctime) return superseded("its recorded launch route changed");
        }
        throw error;
      }
      // A route removed and recreated within one filesystem timestamp step on a reused inode matches all four fields.
      // On APFS a timestamp-only touch updates birthtime, so a manifest-backed route compares dev and inode instead.
      const canonicalManifest = join(installed, "package.json");
      if (currentLaunch.entry !== launch.entry || currentLaunch.path !== launch.path || currentLaunch.dev !== launch.dev ||
          currentLaunch.ino !== launch.ino || (currentLaunch.path !== canonicalManifest && currentLaunch.birth !== launch.birth))
        return superseded("its recorded launch route changed");
      // ctime can change on an unchanged npm manifest. Keep it for the symlinked launch route.
      if (currentLaunch.path !== canonicalManifest && currentLaunch.ctime !== launch.ctime) return superseded("its recorded launch route changed");
    } catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code || "")) return superseded("its recorded launch route is missing"); throw error; }
  }
  const matches = (candidate: Record<string, unknown>): boolean => candidate.name === current.name && candidate.version === current.version && candidate.bootstrapSha256 === current.bootstrapSha256;
  if (descriptor.bindings !== undefined && (!Array.isArray(descriptor.bindings) || descriptor.bindings.length > 4 ||
      descriptor.bindings.some(value => { const item = object(value); return item.name !== "cotal-ai" || typeof item.version !== "string" || !item.version || typeof item.bootstrapSha256 !== "string" || !HASH.test(item.bootstrapSha256); })))
    throw new Error("invalid execution transition bindings");
  const transition = descriptor.bindings as Record<string, unknown>[] | undefined;
  if (!matches(binding) && (!transition || !transition.some(matches))) return superseded("it does not match the installed bootstrap and package manifest");
  if (descriptor.v !== 1) throw new Error(`unsupported execution descriptor version ${String(descriptor.v)}`);
  const generation = object(descriptor.generation);
  if (typeof generation.id !== "string" || !ID.test(generation.id) || typeof generation.version !== "string" ||
      typeof generation.inventorySha256 !== "string" || !HASH.test(generation.inventorySha256)) throw new Error("invalid retained execution identity");
  for (const path of [installed, dirname(installed), dirname(dirname(installed)), dirname(dirname(dirname(installed)))]) executionLocation(path);
  if (leftGeneration(installed, generation.id)) {
    // The fallback was verified when it was decided. A selection never throws because the store changed since,
    // such as the next release being staged beside it. All its files are verified here, because a damaged one
    // can't be passed over any more once it runs.
    try { return previousProgram(installed, descriptor, Boolean(verifyInventory), false); }
    catch { /* the generation that did not start is selected, as it was before the fallback */ }
  }
  return retainedProgram(installed, { id: generation.id, version: generation.version, inventorySha256: generation.inventorySha256 }, verifyInventory);
}

type ExecutionProgram = { root: string; entry: string; retained: boolean };
/** Which files of a retained generation are verified: every one before the start, none, or with "loads" each module only when Node loads it. */
type InventoryCheck = boolean | "loads";
type GenerationIdentity = { id: string; version: string; inventorySha256: string };

const REINSTALL = "; reinstall with npm install -g cotal-ai@latest";
/** The files that Node runs as a module. */
const MODULE_FILE = /\.[cm]?[jt]s$/;

/** Verify a retained generation for one short command, which loads a few of its thousands of modules. Here the names of all files are compared,
 *  and every file that is no module is verified. A module is verified when Node loads it, and Node runs the bytes that were verified. A changed
 *  module that the command never loads goes unnoticed, and so does one that it starts as a program or a worker of its own; every start that
 *  {@link startInventoryCheck} leaves out still verifies the whole generation. */
function verifyWhatLoads(root: string, inventory: ExecutionInventoryEntry[]): void {
  const listed = new Map<string, ExecutionInventoryEntry>(), found = new Set<string>(), folders = new Set<string>();
  for (const row of inventory) listed.set(row.path, row);
  const differs = (name: string): Error => new Error(`retained execution inventory differs: ${name}`);
  const walk = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) { walk(join(directory, entry.name), `${name}/`); continue; }
      const row = listed.get(name);
      if (!row || (row.link === undefined ? !entry.isFile() : readlinkSync(join(directory, entry.name)) !== row.link)) throw differs(name);
      found.add(name);
    }
  };
  walk(root, "");
  for (const row of inventory) if (!found.has(row.path)) throw differs(row.path);
  const protectedFolder = (path: string): void => {
    if (folders.has(path)) return;
    folders.add(path);
    protectedExecutionEntry(path);
    if (path !== root) protectedFolder(dirname(path));
  };
  const verified = (path: string): Buffer => {
    // The inventory's names have slashes on every platform.
    const name = relative(root, path).split(sep).join("/"), row = listed.get(name);
    if (!row || !row.sha256) throw differs(name);
    protectedFolder(dirname(path));
    protectedExecutionEntry(path);
    const bytes = readFileSync(path);
    if (executionSha256(bytes) !== row.sha256) throw differs(name);
    return bytes;
  };
  for (const row of inventory) if (row.sha256 && !MODULE_FILE.test(row.path)) verified(join(root, row.path));
  nodeModule.registerHooks({
    load: (url, context, next) => {
      const path = url.startsWith("file:") ? fileURLToPath(url) : "";
      if (!path.startsWith(root + sep)) return next(url, context);
      let source: Buffer;
      try { source = verified(path); }
      catch (error) {
        // An error that is thrown to the program here could be caught there, and the program would go on.
        fs.writeSync(2, `${error instanceof Error ? error.message : String(error)}${REINSTALL}\n`);
        process.exit(1);
      }
      const loaded = next(url, context);
      // Only a native addon comes without a source. Node opens that file itself, and it was verified above.
      return loaded.source || MODULE_FILE.test(path) ? { ...loaded, source } : loaded;
    },
  });
}

function retainedProgram(installed: string, generation: GenerationIdentity, verifyInventory: InventoryCheck): ExecutionProgram {
  const store = executionStore(installed), container = join(store, generation.id), selected = join(container, "cotal-ai");
  for (const path of [store, container, selected]) {
    const info = lstatSync(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("unsafe execution generation directory");
    protectedExecutionEntry(path);
  }
  const canonicalSelected = realpathSync.native(selected);
  let inventory: unknown;
  if (verifyInventory) {
    inventory = executionRecord(join(container, "inventory.json"));
    if (!Array.isArray(inventory) || executionSha256(JSON.stringify(inventory)) !== generation.inventorySha256 ||
        (verifyInventory !== "loads" && JSON.stringify(executionInventory(canonicalSelected)) !== JSON.stringify(inventory))) throw new Error("retained execution inventory differs");
  }
  const meta = object(JSON.parse(readFileSync(join(canonicalSelected, "package.json"), "utf8")));
  if (meta.name !== "cotal-ai" || meta.version !== generation.version) throw new Error("retained execution manifest differs");
  // Last, because the hooks that it sets stay for the whole process.
  if (verifyInventory === "loads") verifyWhatLoads(canonicalSelected, inventory as ExecutionInventoryEntry[]);
  return { root: canonicalSelected, entry: join(canonicalSelected, "dist", "cotal-program.js"), retained: true };
}

/** A generation whose own starts failed is marked left, by id: a later publication names another id, so a
 *  stale mark never applies to it and nothing has to be deleted or compared under a lock. */
function leftGenerationPath(installed: string, id: string): string {
  return join(executionStore(installed), `.left-${id}.json`);
}

export function leftGeneration(installed: string, id: string): boolean {
  try { return object(executionRecord(leftGenerationPath(installed, id))).generation === id; }
  catch { return false; }
}

/** What a new publication replaces: the selected generation, or what that one fell back to when its own
 *  starts failed. A generation that did not start is never recorded as the one to go back to. */
export function replacedGeneration(installed: string, descriptor: ExecutionDescriptor | null): GenerationIdentity | undefined {
  if (!descriptor) return undefined;
  return leftGeneration(installed, descriptor.generation.id) ? descriptor.previous : descriptor.generation;
}

/** What the descriptor's generation replaced, verified like any selection: the recorded retained
 *  generation, or on the first retained update the installed tree, which publication leaves in place.
 *  Without a recorded one, `counted` requires that no other generation exists, so that the installed
 *  tree is not mistaken for the release before an earlier retained one. */
function previousProgram(installed: string, descriptor: Record<string, unknown>, verifyInventory: boolean, counted: boolean): ExecutionProgram {
  const generation = object(descriptor.generation);
  if (descriptor.previous !== undefined) {
    const previous = object(descriptor.previous);
    if (typeof previous.id !== "string" || !ID.test(previous.id) || typeof previous.version !== "string" || typeof previous.inventorySha256 !== "string" || !HASH.test(previous.inventorySha256))
      throw new Error("invalid previous execution identity");
    return retainedProgram(installed, { id: previous.id, version: previous.version, inventorySha256: previous.inventorySha256 }, verifyInventory);
  }
  if (counted) {
    // One that a clean-up has moved aside still exists: it can come back.
    const generations = readdirSync(executionStore(installed)).map(name => name.replace(/^\.removing-/, "")).filter(name => ID.test(name) && !leftGeneration(installed, name));
    if (generations.length !== 1 || generations[0] !== generation.id) throw new Error("no previous generation is recorded for this one");
  }
  const binding = object(descriptor.binding);
  const meta = object(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")));
  const entry = join(installed, "dist", "cotal-program.js");
  if (meta.name !== "cotal-ai" || meta.version !== binding.version || meta.version === generation.version)
    throw new Error("the installed version is not the one this update replaced");
  protectedExecutionEntry(entry);
  if (!lstatSync(entry).isFile()) throw new Error("the installed program is not a file");
  return { root: installed, entry, retained: false };
}

const executionStarted = Symbol.for("cotal.execution.started"), runningRecorded = Symbol.for("cotal.execution.recorded");
/** Whether Node was started on this file. Both sides go through the native canonical path, because
 *  Node keeps a Windows extended-length (`\\?\`) or short-name spelling in `argv[1]` and not in the
 *  module URL. */
function startedHere(): boolean {
  return !!process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
}

/** Set by an updater that gives its retained copy explicit modes. */
export const executionCopyModesEnv = "COTAL_EXECUTION_COPY_MODES";

/** Whether this Node applies the process umask to the folders a recursive `cpSync` creates, as Node
 *  before 24.22 does, and that umask leaves group or other write. */
function copiesSharedWrite(): boolean {
  const umask = process.umask(0o022);
  process.umask(umask);
  if ((umask & 0o022) === 0o022) return false;
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), "cotal-copy-probe-"));
    mkdirSync(join(scratch, "from"), { mode: 0o700 });
    fs.cpSync(join(scratch, "from"), join(scratch, "to"), { recursive: true });
    return (lstatSync(join(scratch, "to")).mode & 0o022) !== 0;
  } catch { return false; }
  finally { if (scratch) fs.rmSync(scratch, { recursive: true, force: true }); }
}

/** The 0.164.16 and 0.164.17 updaters start the staged target once for its version line, then copy
 *  it with `cpSync`, refuse a copy with group-writable folders, and read the daemon's paths, which
 *  throws on Linux without `XDG_RUNTIME_DIR`. Where either holds they refuse every attempt and leave
 *  what they staged behind. This target cannot change that process, so it names the one-time manual
 *  install, removes the staged installs and fails the version check. Returns whether it did. */
function refuseDoomedStagedCheck(root: string): boolean {
  if (process.platform === "win32" || process.argv.length !== 3 || process.argv[2] !== "--version" ||
      process.env.COTAL_SKIP_CONNECTOR_SEED !== "1" || process.env[executionCopyModesEnv] === "explicit") return false;
  const prefix = dirname(dirname(dirname(root))), store = dirname(prefix);
  if (basename(dirname(root)) !== "node_modules" || basename(dirname(dirname(root))) !== "lib" ||
      !/^\.installing-[A-Za-z0-9]{6}$/.test(basename(prefix)) || basename(store) !== ".cotal-generations") return false;
  const reason = process.platform === "linux" && !process.env.XDG_RUNTIME_DIR ? "it needs XDG_RUNTIME_DIR, which this session does not set"
    : copiesSharedWrite() ? "its Node copies the new version with group-writable folders under the current umask, then refuses its own copy" : undefined;
  if (!reason) return false;
  const home = dirname(dirname(store));
  const remedy = existsSync(join(home, "nodebin"))
    ? "run the installer from get.cotal.ai again"
    : `run npm install -g --prefix ${home} cotal-ai@latest`;
  process.stderr.write(`the installed Cotal updater cannot finish here: ${reason}. Install the new version once by hand: ${remedy}. Later updates run on their own`);
  for (const name of readdirSync(store)) {
    if (/^\.installing-[A-Za-z0-9]{6}$/.test(name)) try { fs.rmSync(join(store, name), { recursive: true, force: true }); } catch { /* the next attempt removes it */ }
  }
  process.exitCode = 1;
  return true;
}

/** What the native daemon's starts of one retained generation have done so far. Plain ES2019 and node
 *  built-ins only, like the rest of this file: it must run on the Node versions it refuses. */
interface ExecutionStartRecord {
  v: 1; generation: string; version: string; failed: number;
  pid: number; start: string; state: "started" | "exited" | "confirmed"; code?: number;
}

/** An unconfirmed generation is left after this many starts in a row in which its own process recorded a
 *  nonzero exit. A start that was stopped from outside (systemd's timeout, a kill, an out-of-memory
 *  stop) writes nothing, so it is neither counted nor does it reset the count. */
const FAILED_STARTS = 3;
/** Where a service manager starts the background service again after a failed start, so that its starts can be counted. */
const COUNTED_PLATFORMS = ["linux", "darwin", "win32"];

/** When a process started, or nothing. No file and no program of Windows tells it to this start file. Task Scheduler runs one start of the service at a time. */
function processToken(pid: number): string {
  if (process.platform === "win32") return "";
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || "";
    }
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return ""; }
}

/** One daemon's starts are counted apart from another daemon home's on the same installation. */
function daemonHomeKey(): string {
  const at = process.argv.indexOf("--daemon-home");
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1]! : "";
}

function startRecordPath(installed: string): string {
  return join(executionStore(installed), `.start-${executionSha256(`${installed}\n${daemonHomeKey()}`)}.json`);
}

/** A generation that any daemon's owner has confirmed starts on this machine, so no other home's failures
 *  can leave it: they belong to that home. One small file per installation and generation. */
function confirmedPath(installed: string, id: string): string {
  return join(executionStore(installed), `.confirmed-${id}.json`);
}

function generationConfirmed(installed: string, id: string): boolean {
  try { return object(executionRecord(confirmedPath(installed, id))).generation === id; }
  catch { return false; }
}

function readStartRecord(path: string): ExecutionStartRecord | undefined {
  try {
    const value = object(executionRecord(path));
    if (value.v !== 1 || typeof value.generation !== "string" || typeof value.version !== "string" || typeof value.pid !== "number" ||
        typeof value.start !== "string" || typeof value.failed !== "number" || !["started", "exited", "confirmed"].includes(value.state as string)) return undefined;
    return value as unknown as ExecutionStartRecord;
  } catch { return undefined; }
}

/** Windows refuses to replace a file while another program, such as a virus scanner, has it open. There it is tried again for five seconds. */
function writeJsonPrivately(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  for (let left = process.platform === "win32" ? 100 : 0; ; left--) {
    try { fs.renameSync(temporary, path); return; }
    catch (error) {
      if (left === 0 || ["EPERM", "EACCES", "EBUSY"].indexOf((error as NodeJS.ErrnoException).code || "") < 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Only the native daemon owner is counted, and only it can confirm a generation. */
function nativeOwnerStart(): boolean {
  return COUNTED_PLATFORMS.indexOf(process.platform) >= 0 && process.env.COTAL_DAEMON_NATIVE_SERVICE === "1" &&
    !process.env.COTAL_DAEMON_WORKER_UNIT && process.argv[2] === "daemon" && process.argv[3] === "serve";
}

/** The folder of packages/workspace/src/cotal-home.ts, homeCotalDir. */
function cotalHomeDirectory(): string {
  const local = process.platform === "win32" && process.env.LOCALAPPDATA;
  return process.env.COTAL_HOME || (local ? join(local, "Cotal") : join(homedir(), ".cotal"));
}

function readJsonOrEmpty(path: string): Record<string, unknown> {
  try { return object(JSON.parse(readFileSync(path, "utf8"))); }
  catch { return {}; }
}

/** Whether the saved update settings turn automatic updates on, by the rules of the shared reader
 *  (packages/workspace/src/update-settings.ts, readUpdateSettings): a private regular file this account owns, of strict
 *  UTF-8 JSON with no repeated name, version 1, and `auto` the boolean true; no file at all is the default, on. The bootstrap cannot load
 *  that reader before it hands off, so it keeps this copy; bin/smoke/execution-fallback-settings.smoke.ts holds the two to
 *  the same answer for every file it saves. Anything else, an error included, is off, and nothing here waits on the
 *  settings lock. On Windows it is always off, because this start file can't tell there who may write the file. The sentence
 *  that it chooses is true there with automatic updates on as well. */
function savedAutomaticUpdates(home: string): boolean {
  try {
    if (typeof process.getuid !== "function") return false;
    let fd: number;
    try { fd = openSync(join(home, "update-settings.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
    let bytes: Buffer;
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 8192) return false;
      bytes = readFileSync(fd);
    } finally { closeSync(fd); }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const record = object(JSON.parse(text));
    // A repeated member name in any object, by the scan of hasDuplicateNames (packages/core/src/endpoint-journal.ts).
    const stack: (Set<string> | null)[] = [];
    let expectName = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\"") {
        let j = i + 1, escaped = false;
        while (j < text.length && text[j] !== "\"") { if (text[j] === "\\") { escaped = true; j++; } j++; }
        if (j >= text.length) break;
        const top = stack[stack.length - 1];
        if (expectName && top instanceof Set) {
          const name = escaped ? JSON.parse(text.slice(i, j + 1)) as string : text.slice(i + 1, j);
          if (top.has(name)) return false;
          top.add(name);
          expectName = false;
        }
        i = j;
      } else if (ch === "{") { stack.push(new Set()); expectName = true; }
      else if (ch === "[") { stack.push(null); expectName = false; }
      else if (ch === "}" || ch === "]") { stack.pop(); expectName = false; }
      else if (ch === ",") expectName = stack[stack.length - 1] instanceof Set;
    }
    if (record.v !== 1 || record.auto !== true) return false;
    const marks = record.unknown;
    return marks === undefined || (Array.isArray(marks) && new Set(marks).size === marks.length && marks.every(name => name === "auto" || name === "notify"));
  } catch { return false; }
}

/** failures 2 is the cap the automatic update already honours, so the same version is not installed
 *  again by itself. The fallback supersedes any deferred wait or check refusal. */
function recordFallback(failed: string, previous: string | undefined, reason: string): void {
  const home = cotalHomeDirectory(), path = join(home, "update-attempt.json");
  const now = Date.now();
  const existing = readJsonOrEmpty(path);
  delete existing.deferred;
  delete existing.checkRefusal;
  const automatic = savedAutomaticUpdates(home);
  const back = `Cotal ${failed} did not start, so Cotal went back to ${previous}. `;
  const result = previous === undefined ? `Cotal ${failed} did not start, and Cotal could not go back: ${reason}.`
    : back + (automatic ? `It will not install ${failed} again by itself; a newer version will be taken when there is one.`
      : `Run \`cotal update --self\` to try ${failed} again, or wait for a newer version.`);
  writeJsonPrivately(path, {
    ...existing, version: failed, failures: 2, next: now + 86400000, result,
    fallback: { version: failed, ...(previous === undefined ? {} : { to: previous }), reason, at: new Date(now).toISOString() },
  });
}

const exitWatched = Symbol.for("cotal.execution.exit.watched");

/** Write this process's exit into its own start record, unless it confirmed first. The process image
 *  can be replaced by the retained runtime, which drops handlers, so the owner registers this again. */
export function watchExecutionStart(root: string): void {
  if (Reflect.get(globalThis, exitWatched) || COUNTED_PLATFORMS.indexOf(process.platform) < 0) return;
  const path = startRecordPath(realpathSync.native(root)), record = readStartRecord(path);
  if (!record || record.pid !== process.pid || record.state !== "started") return;
  Object.defineProperty(globalThis, exitWatched, { value: true });
  process.on("exit", (code: number) => {
    try {
      const current = readStartRecord(path);
      if (current && current.pid === process.pid && current.state === "started") writeJsonPrivately(path, { ...current, state: "exited", code: code === undefined ? 1 : code });
    } catch { /* an exit that cannot be recorded is not counted */ }
  });
}

/** Run what the generation replaced, once, and say so everywhere the person looks. Nothing is switched
 *  unless that previous program verifies. */
function leaveGeneration(installed: string, descriptor: ExecutionDescriptor, current: ExecutionStartRecord, selected: ExecutionProgram): ExecutionProgram {
  const reason = `${current.failed} starts in a row ended with an error before the daemon answered`;
  let previous: ExecutionProgram;
  try { previous = previousProgram(installed, descriptor as unknown as Record<string, unknown>, true, true); }
  catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    recordFallback(current.version, undefined, why);
    process.stderr.write(`cotal-ai ${current.version} did not start and cannot be left: ${why}\n`);
    return selected;
  }
  const version = object(JSON.parse(readFileSync(join(previous.root, "package.json"), "utf8"))).version as string;
  // Another home's owner may have confirmed it while this one was deciding: then this failure is this home's.
  if (generationConfirmed(installed, descriptor.generation.id)) return selected;
  writeJsonPrivately(leftGenerationPath(installed, descriptor.generation.id), { v: 1, generation: descriptor.generation.id, version: current.version, to: version, reason, at: new Date().toISOString() });
  recordFallback(current.version, version, reason);
  process.stderr.write(`cotal-ai ${current.version} did not start ${current.failed} times; running ${version} again\n`);
  return previous;
}

/** Count this start of an unconfirmed retained generation, and leave the generation once its own process
 *  has recorded enough failed starts in a row. A confirmed generation is never counted. */
function guardExecutionStart(root: string, selected: { root: string; entry: string; retained: boolean }): { root: string; entry: string; retained: boolean } {
  if (!selected.retained || !nativeOwnerStart()) return selected;
  try {
    const installed = realpathSync.native(root), descriptorPath = executionDescriptorPath(installed);
    const descriptor = executionRecord(descriptorPath) as ExecutionDescriptor, path = startRecordPath(installed);
    if (leftGeneration(installed, descriptor.generation.id) || generationConfirmed(installed, descriptor.generation.id)) return selected;
    const prior = readStartRecord(path);
    const current: ExecutionStartRecord = { v: 1, generation: descriptor.generation.id, version: descriptor.generation.version, failed: 0, pid: process.pid, start: processToken(process.pid), state: "started" };
    if (prior && prior.generation === current.generation) {
      if (prior.state === "confirmed") return selected;
      if (prior.pid !== process.pid && prior.start !== "" && processToken(prior.pid) === prior.start) return selected;
      // Only a nonzero exit counts. A start that was stopped from outside, or that exited cleanly before it
      // answered, neither counts nor resets the failures already recorded.
      current.failed = prior.failed + (prior.state === "exited" && prior.code !== 0 ? 1 : 0);
    }
    if (current.failed < FAILED_STARTS) {
      writeJsonPrivately(path, current);
      watchExecutionStart(root);
      return selected;
    }
    return leaveGeneration(installed, descriptor, current, selected);
  } catch (error) {
    process.stderr.write(`the start guard is not active: ${error instanceof Error ? error.message : String(error)}\n`);
    return selected;
  }
}

/** Another process already serves this home, which says nothing about this generation. The start is recorded like a clean
 *  exit, because the installed start file can be of an older release, and every one of them leaves a clean exit uncounted. */
export function dismissExecutionStart(root: string): void {
  const path = startRecordPath(realpathSync.native(root)), record = readStartRecord(path);
  if (record && record.pid === process.pid && record.state === "started") writeJsonPrivately(path, { ...record, state: "exited", code: 0 });
}

/** The retained generation whose files this process runs, told by where they lie. */
function ownGeneration(installed: string): { id: string; version: string } | undefined {
  const root = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), "..")), container = dirname(root), id = basename(container);
  if (dirname(container) !== executionStore(installed) || !ID.test(id)) return undefined;
  return { id, version: object(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).version as string };
}

/** The owner has answered: this generation starts, and its record never counts again. Two Windows accounts can share one
 *  npm folder and with it one record. When the other account's start has written over it, this process still confirms the
 *  generation it runs, and leaves that record alone. */
export function confirmExecutionStart(root: string): void {
  if (COUNTED_PLATFORMS.indexOf(process.platform) < 0) return;
  const installed = realpathSync.native(root), path = startRecordPath(installed), record = readStartRecord(path);
  if (!record) return;
  const confirm = (id: string, version: string): void => writeJsonPrivately(confirmedPath(installed, id), { v: 1, generation: id, version, at: new Date().toISOString() });
  if (record.pid !== process.pid) {
    const own = nativeOwnerStart() ? ownGeneration(installed) : undefined;
    if (own && !generationConfirmed(installed, own.id)) confirm(own.id, own.version);
    return;
  }
  if (record.state === "confirmed") return;
  confirm(record.generation, record.version);
  writeJsonPrivately(path, { ...record, state: "confirmed", failed: 0 });
}

const APP_ROOT = "/usr/lib/Cotal";
const SERVICE_BUSY = ["service-repair.json", "service-policy-repair.json", "service-source-edit.json", "service-startup-recovery.json"];

/** Everything the hand-over to the Cotal app reads, so a suite can give it folders of its own. */
export type HandoverIo = {
  platform: string; env: NodeJS.ProcessEnv; args: string[]; packageRoot: string; appRoot: string; home: string;
  selectedRoot: string; nodeVersion: string; appParents: readonly string[];
  /** Where the service's unit can be, for a service whose receipt is gone: the folder this shell names, and the one systemd reads by itself. */
  units: readonly string[];
  /** The kernel's list of held locks. */
  locks: string;
  owner: number; uid: number; tty: boolean; execve: ((file: string, args: string[], env: NodeJS.ProcessEnv) => unknown) | undefined; write: (line: string) => void;
};

/** Whether `path` is a plain file one of `owners` owns. A file others could write is refused unless `shared`: the package manager's own files keep its umask. */
function plainFile(path: string, owners: number[], shared: boolean, limit = Infinity): boolean {
  try {
    const info = lstatSync(path);
    return info.isFile() && owners.indexOf(info.uid) >= 0 && info.size <= limit && (shared || (info.mode & 0o022) === 0);
  } catch { return false; }
}

/** The contents of a small {@link plainFile}. */
function readOwned(path: string, owners: number[], shared: boolean): Buffer | undefined {
  try { return plainFile(path, owners, shared, 65536) ? readFileSync(path) : undefined; }
  catch { return undefined; }
}

/** Match the private POSIX record checks used by desktop service observation. */
function readPrivateServiceFile(path: string, uid: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd), limit = 64 * 1024;
    if (!before.isFile() || before.uid !== uid || (before.mode & 0o077) !== 0 || before.size > limit)
      throw new Error("untrusted service file");
    const bytes = Buffer.alloc(before.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = fstatSync(fd);
    if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
      throw new Error("service file changed while it was read");
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

function ownedDirectory(path: string, owner: number): boolean {
  try { const info = lstatSync(path); return info.isDirectory() && info.uid === owner && (info.mode & 0o022) === 0; }
  catch { return false; }
}

function packageVersion(file: Buffer | undefined): number[] | undefined {
  try {
    const meta = JSON.parse(String(file));
    const found = meta.name === "cotal-ai" && typeof meta.version === "string" ? /^(\d+)\.(\d+)\.(\d+)$/.exec(meta.version) : null;
    return found ? [Number(found[1]), Number(found[2]), Number(found[3])] : undefined;
  } catch { return undefined; }
}

function insideFolder(path: string, folder: string): boolean {
  const real = (value: string): string => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  return [resolve(path), real(path)].some(a => [resolve(folder), real(folder)].some(b => {
    const rel = relative(b, a);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }));
}

/** Whether a process holds a lock on the file at `path`, by the kernel's list. Only the inode is compared: on btrfs the list names another device than
 *  the file does, and a chance match only keeps the npm copy. */
function lockHeld(path: string, locks: string): boolean {
  const inode = String(lstatSync(path, { bigint: true }).ino);
  return readFileSync(locks, "utf8").split("\n").some(line => {
    const file = /\s[0-9a-f]+:[0-9a-f]+:(\d+)\s/.exec(line);
    return file !== null && file[1] === inode;
  });
}

/** Whether the background service runs from `lib` (this npm copy or its retained generations), or this cannot be told: nothing is handed over then.
 *  It reads what observeService reads: the four record files that mean a change is under way, the receipt, and the unit whose digest the receipt holds.
 *  A unit without its receipt says nothing about the program it runs, so it counts as one that can't be told. */
function serviceKeepsNpm({ home, uid, units, locks }: HandoverIo, lib: string): boolean {
  const state = join(home, "daemon"), unitThere = () => units.some(path => {
    try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch { return true; }
  });
  let names: string[];
  try {
    const info = lstatSync(state);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) return true;
    names = readdirSync(state);
  } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT" || unitThere(); }
  if (SERVICE_BUSY.some(name => names.indexOf(name) >= 0)) return true;
  if (names.indexOf("service-unit.json") < 0) {
    // The lock file stays after a daemon ended or was removed. One that is starting holds it before its record is written, so for an empty file the kernel's list decides.
    const lock = join(state, "daemon.lock");
    try { if (names.indexOf("daemon.lock") >= 0 && (lstatSync(lock).size > 0 || lockHeld(lock, locks))) return true; } catch { return true; }
    return unitThere();
  }
  let receipt: Record<string, unknown>, unit: Buffer | undefined;
  try {
    receipt = JSON.parse(String(readPrivateServiceFile(join(state, "service-unit.json"), uid)));
    if (receipt.v !== 1 || typeof receipt.unitPath !== "string" || !isAbsolute(receipt.unitPath) || typeof receipt.unitSha256 !== "string" ||
        (receipt.mechanism !== undefined && receipt.mechanism !== "systemd-user")) return true;
    unit = readPrivateServiceFile(receipt.unitPath, uid);
  } catch { return true; }
  if (!unit || createHash("sha256").update(unit).digest("hex") !== receipt.unitSha256) return true;
  const lines = Array.from(unit.toString("utf8").matchAll(/^ExecStart=(.*)$/gm));
  if (lines.length !== 1 || !lines[0]![1]) return true;
  const argv = Array.from(lines[0]![1]!.matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)).map(m => (m[1] !== undefined ? m[1] : m[2]!).replace(/\\([\\"])/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$"));
  const daemon = argv.indexOf("daemon"), entry = daemon >= 2 ? argv[daemon - 1] : argv[0];
  return entry === undefined || !isAbsolute(entry) || insideFolder(entry, lib);
}

/** The app's command this npm copy hands over to, a line to say why it does not, or nothing. Only a start a person made through npm's `cotal` command
 *  carries the marker; every doubt (an odd file, an odd version, an unreadable record) ends with the npm copy running, as before. */
export function npmHandover(io: HandoverIo, marked: boolean): { command: string } | { note: string } | undefined {
  const { packageRoot, appRoot, owner } = io;
  const modules = dirname(packageRoot), lib = dirname(modules);
  if (io.platform !== "linux" || !marked || typeof io.execve !== "function" || existsSync(join(packageRoot, "desktop-runtime.json"))) return undefined;
  const [major, minor] = io.nodeVersion.split(".").map(Number);
  if (!(major! > 22 || (major === 22 && minor! >= 15))) return undefined;
  if (basename(packageRoot) !== "cotal-ai" || basename(modules) !== "node_modules" || basename(lib) !== "lib") return undefined;
  if (io.env.COTAL_DAEMON_HOME || io.args.some(arg => arg === "--daemon-home" || arg.startsWith("--daemon-home="))) return undefined;
  if (!isAbsolute(io.home) || io.units.some(path => !isAbsolute(path)) ||
      [io.env.COTAL_HOME, io.env.XDG_CONFIG_HOME].some(path => path && !isAbsolute(path))) return undefined;
  const command = join(appRoot, "bin", "cotal"), runtime = join(appRoot, "runtime");
  if (![...io.appParents, appRoot, join(appRoot, "bin"), runtime].every(folder => ownedDirectory(folder, owner))) return undefined;
  if (!plainFile(join(runtime, "desktop-runtime.json"), [owner], false) || !plainFile(command, [owner], false)) return undefined;
  const app = packageVersion(readOwned(join(runtime, "package.json"), [owner], false)), npm = packageVersion(readOwned(join(io.selectedRoot, "package.json"), [io.uid, 0], true));
  if (!app || !npm || serviceKeepsNpm(io, lib)) return undefined;
  const older = app[0]! !== npm[0]! ? app[0]! < npm[0]! : app[1]! !== npm[1]! ? app[1]! < npm[1]! : app[2]! < npm[2]!;
  return older ? { note: `The Cotal app (${app.join(".")}) is older than this npm copy (${npm.join(".")}), so the npm copy runs.` } : { command };
}

/** Run the app's command in place of this process when {@link npmHandover} says so: the same process id, terminal, input and arguments, and the
 *  app's exit code. The marker is removed first, so nothing this process starts, and not the app either, can hand over again. `linked` stands for the
 *  marker where npm's command leads here directly. */
export function handOverToApp(io: HandoverIo, linked = false): void {
  const marked = linked || io.env.COTAL_NPM_COMMAND === "1";
  delete io.env.COTAL_NPM_COMMAND;
  let decision: ReturnType<typeof npmHandover>;
  try { decision = npmHandover(io, marked); } catch { return; }
  if (!decision) return;
  if ("note" in decision) {
    if (io.tty && !io.args.some(arg => arg === "--json" || arg === "-j" || arg.startsWith("--json="))) io.write(decision.note);
    return;
  }
  try { io.execve!(decision.command, [decision.command].concat(io.args), io.env); } catch { /* the npm copy runs as before */ }
}

/** The words of a command that can stay for hours. One that Cotal starts for itself begins with two underscores. */
const STAYS = ["serve", "up", "join", "chat", "spawn", "attach", "watch", "console", "mcp", "acp", "supervise", "deliver", "auth-service", "feedback-intake", "web", "--follow"];

/** Every running agent starts `agent-bearer` for each renewal of its sign-in, so that command verifies what it loads. On Windows, where reading every
 *  file takes about a second, every short command does. One that stays verifies every file there too: a damaged module that it loads hours later would
 *  end it in the middle of its work. Node before 22.15 can't verify what it loads, and verifies every file. */
function startInventoryCheck(): InventoryCheck {
  if (typeof nodeModule.registerHooks !== "function") return true;
  if (process.argv[2] === "agent-bearer") return "loads";
  return process.platform === "win32" && !process.argv.slice(2).some(word => word.startsWith("__") || STAYS.indexOf(word) >= 0) ? "loads" : true;
}

/** The program of this copy that runs, after `handOver` had its turn: what the choice has to say, and an error in it, matter only when nothing took this start over. */
export function chooseExecutionProgram(root: string, handOver: ((selectedRoot: string, runs: boolean) => void) | undefined, say: (line: string) => void): ReturnType<typeof selectExecutionProgram> | undefined {
  const lines: string[] = [];
  let selected: ReturnType<typeof selectExecutionProgram> | undefined;
  try { selected = executionProgram(root, startInventoryCheck(), line => lines.push(line)); }
  catch (error) { lines.push(`${error instanceof Error ? error.message : String(error)}${REINSTALL}`); }
  if (handOver) handOver(selected ? selected.root : root, Boolean(selected));
  lines.forEach(say);
  return selected;
}

function handoverIo(packageRoot: string, selectedRoot: string, runs: boolean): HandoverIo {
  const replace = (process as NodeJS.Process & { execve?: HandoverIo["execve"] }).execve;
  return {
    platform: process.platform, env: process.env, args: process.argv.slice(2), packageRoot, selectedRoot, appRoot: APP_ROOT,
    appParents: ["/", "/usr", "/usr/lib"], nodeVersion: process.versions.node,
    home: process.env.COTAL_HOME || join(homedir(), ".cotal"), units: [process.env.XDG_CONFIG_HOME, join(homedir(), ".config")].filter(Boolean).map(dir => join(dir!, "systemd", "user", "cotal-daemon.service")), locks: "/proc/locks", owner: 0, uid: typeof process.getuid === "function" ? process.getuid() : -1,
    // The line for an older app says that this copy runs.
    tty: runs && isatty(2), execve: typeof replace === "function" ? replace.bind(process) : undefined, write: line => { fs.writeSync(2, `${line}\n`); },
  };
}

/** When this process started and from which start of the computer it is. Linux has both in files. macOS needs a program for each, and writes
 *  the first in the language and time zone of the program that asks, so both are fixed here as packages/workspace/src/running-records.ts
 *  reads them. */
function ownStart(): { start: string; boot: string } {
  try {
    if (process.platform === "linux") return { start: processToken(process.pid), boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
    const ask = (program: string, args: string[]): string => execFileSync(program, args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"], env: { TZ: "UTC", LC_ALL: "C" } }).trim();
    return { start: ask("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)]), boot: ask("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]) };
  } catch { return { start: "", boot: "" }; }
}

/** Record beside the kept versions that this process runs the one at `root`, until it ends. The clean-up of every Cotal home on this installation
 *  reads these records (packages/workspace/src/running-records.ts has their form). It is written before anything is loaded. False when the
 *  version's folder went in the meantime. The clean-up marks a version before it reads the records: without a mark it will find this one, and with
 *  a mark this start waits for its decision, a second at most and never for a mark that was left behind. A write that fails never stops a start: it
 *  is tried again every minute, and said once when the process is still there by then. Only the account that owns the versions can write beside them.
 *  A start file from before these records can load a version that has them, while the update to it is being published. So the version calls
 *  this at its own start too, and the first call in a process is the one that records.
 *  On Windows a record has the process number alone, because no file and no program of Windows gives this start file the other two values. If
 *  Windows gives the number to another process, the version stays until that one has ended too. */
export function recordRunningVersion(root: string): boolean {
  const container = dirname(root), store = dirname(container), id = basename(container), windows = process.platform === "win32";
  if (Reflect.get(globalThis, runningRecorded) || basename(store) !== ".cotal-generations" || !ID.test(id) || (!windows && lstatSync(store).uid !== process.getuid!())) return true;
  const directory = join(store, ".running");
  let file = "", failures = 0, timer: ReturnType<typeof setInterval> | undefined;
  const forget = (path: string): void => { try { if (path) unlinkSync(path); } catch { /* a record too many only keeps the version */ } };
  const write = (): void => {
    // On macOS the first record goes out without the two values: short commands are over before the second.
    const own = process.platform === "linux" || (timer && !windows) ? ownStart() : { start: "", boot: "" }, whole = own.start !== "" && own.boot !== "";
    if (!file || whole) {
      const next = join(directory, `${id}-${nodeCrypto.randomBytes(16).toString("hex")}.json`);
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const info = lstatSync(directory);
        // On Windows the folder has the rights of npm's folder, as the versions beside it do.
        if (!info.isDirectory() || (!windows && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0))) throw new Error(`${directory} is not private to this account`);
        const space = process.platform === "linux" ? { space: readlinkSync("/proc/self/ns/pid") } : {};
        try {
          fs.writeFileSync(next, `${JSON.stringify({ v: 1, host: hostname(), ...space, pid: process.pid, ...(whole ? own : {}) })}\n`, { flag: "wx", mode: 0o600 });
          // In one step, so that a clean-up finds one of the two at every moment.
          if (file) fs.renameSync(next, file);
          else file = next;
        } catch (error) { forget(next); throw error; }
        if (failures > 1) process.stderr.write("This version of Cotal is now recorded as in use.\n");
        failures = 0;
      } catch (error) {
        // Without the two values a record protects the version too, so only a missing one is said.
        if (!file) failures++;
        if (!file && failures === 2) process.stderr.write(`Cotal can't record that this version is in use, and tries again every minute. Until then a clean-up of old versions can remove its files: ${error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : String(error)}\n`);
      }
    }
    if (file && (whole || windows)) { if (timer) clearInterval(timer); }
    else if (!timer) { timer = setInterval(write, 60000); timer.unref(); }
  };
  write();
  process.on("exit", () => forget(file));
  const marked = (): boolean => {
    try { return Date.now() - lstatSync(join(directory, `going-${id}`)).mtimeMs < 1000; } catch { return false; }
  };
  for (let wait = 0; wait < 50 && (marked() || !existsSync(root)); wait++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  if (existsSync(root)) return Reflect.set(globalThis, runningRecorded, true);
  if (timer) clearInterval(timer);
  forget(file);
  file = "";
  return false;
}

/** Explicit CLI delegation for a wrapper that imports the bootstrap rather than launching it. */
export function startExecutionProgram(): void {
  if (Reflect.get(globalThis, executionStarted)) return;
  Object.defineProperty(globalThis, executionStarted, { value: true });
  ensureSupportedNode();
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith(".ts") ? "." : "..");
  const direct = startedHere();
  if (direct && refuseDoomedStagedCheck(realpathSync.native(packageRoot))) return;
  const linked = direct && npmCommandLink(packageRoot, process.argv[1]!);
  const handOver = (selectedRoot: string, runs: boolean): void => {
    // Looking up this account's home folder can fail, so only a start through npm's command does it.
    try { if (process.platform === "linux" && (linked || process.env.COTAL_NPM_COMMAND === "1")) handOverToApp(handoverIo(packageRoot, selectedRoot, runs), linked); }
    catch { /* It goes on as without the app: this copy runs, or says why it can't. */ }
    delete process.env.COTAL_NPM_COMMAND;
  };
  // Before the guard, which counts a start of this copy that the hand-over ends here.
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  let selected = chooseExecutionProgram(packageRoot, direct ? handOver : undefined, say);
  if (selected) selected = guardExecutionStart(packageRoot, selected);
  while (selected && !recordRunningVersion(selected.root)) selected = chooseExecutionProgram(packageRoot, undefined, say);
  if (!selected) process.exitCode = 1;
  else {
    if (!import.meta.url.endsWith(".ts")) {
      const logicalEntry = realpathSync.native(fileURLToPath(import.meta.url));
      const loadedEntry = realpathSync.native(join(selected.root, "dist", "cotal.js"));
      const launchEntry = direct ? executionLaunchEntry(packageRoot, process.argv[1]!) : logicalEntry;
      Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), {
        value: Object.freeze({ logicalEntry, launchEntry, loadedEntry }),
        configurable: false, writable: false,
      });
      Object.defineProperty(globalThis, Symbol.for("cotal.execution.loaded.version"), {
        value: JSON.parse(readFileSync(join(selected.root, "package.json"), "utf8")).version,
      });
    }
    // A program that this one starts with its own path must not come through npm's command again.
    if (selected.retained || !direct || linked) process.argv[1] = join(selected.root, "dist", "cotal.js");
    void import(pathToFileURL(selected.entry).href);
  }
}
if (startedHere()) startExecutionProgram();
