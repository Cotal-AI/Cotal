import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { win32ProcessBinding } from "./win32-process.js";

export interface ExecutionIdentity {
  readonly logicalEntry: string;
  readonly loadedEntry: string;
  readonly launchEntry?: string;
  readonly hostedManagerHome?: string;
  readonly daemonRuntimeHome?: string;
  readonly daemonRuntimeNode?: string;
  /** The private virtual-store root containing the loaded pnpm CLI and its dependencies. */
  readonly retainedPnpmRoot?: string;
}

/** Whether only this account, the system and administrators can use each of these real folders. */
export function privateWindowsHostedDirectories(dirs: readonly string[]): boolean {
  const native = win32ProcessBinding();
  const trusted = new Set([native.userSid(), "S-1-5-18", "S-1-5-32-544"]);
  return dirs.every(dir => {
    const { directory, reparse, owner, dacl } = native.securityInfo(dir);
    return directory && !reparse && trusted.has(owner) && dacl !== null &&
      dacl.every(ace => ace.type === 1 || ace.type === 0 && (ace.mask === 0 || trusted.has(ace.sid)));
  });
}

function privateRuntime(home: string, loaded: string, storeName: string, pnpmRoot?: string): boolean {
  const windows = process.platform === "win32" && storeName === "app-manager-runtimes";
  if ((!windows && process.platform !== "linux" && !(process.platform === "darwin" && storeName === "app-manager-runtimes")) || !isAbsolute(home) || realpathSync.native(home) !== home) return false;
  const store = join(home, "daemon", windows ? "mr" : storeName);
  const [hash, name, extra] = relative(store, pnpmRoot ?? loaded).split(sep);
  if (!hash || !(windows ? /^[a-f0-9]{24}$/ : /^[a-f0-9]{64}$/).test(hash) || name !== "runtime" || extra !== undefined) return false;
  const directories = [home, join(home, "daemon"), store, join(store, hash)];
  if (pnpmRoot !== undefined) {
    if (process.platform !== "linux" || pnpmRoot !== join(store, hash, "runtime")) return false;
    const suffix = relative(pnpmRoot, loaded);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`) || !suffix.endsWith(`${sep}node_modules${sep}cotal-ai`)) return false;
    directories.push(pnpmRoot);
  }
  if (windows) return privateWindowsHostedDirectories([...directories, loaded]);
  const privateDirectories = directories.every(dir => {
    const info = lstatSync(dir);
    return info.isDirectory() && info.uid === process.geteuid!() && (info.mode & 0o777) === 0o700;
  });
  if (!privateDirectories || pnpmRoot === undefined) return privateDirectories;
  for (let dir = loaded; dir !== pnpmRoot; dir = dirname(dir)) {
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.uid !== process.geteuid!() || (info.mode & 0o022) !== 0) return false;
  }
  return true;
}

/** Whether `path` starts a Manager from one of the private copies of Cotal in `home`, the caller's own Cotal home, on Windows. The file is named after
 *  what it holds, lies there itself and not through a link, and only this account can change it. What can't be read is no. */
export function privateManagerLauncher(home: string, path: string): boolean {
  if (process.platform !== "win32") return false;
  try {
    const name = /^manager-([a-f0-9]{24})\.mjs$/.exec(basename(path))?.[1], copy = dirname(path);
    return name !== undefined && realpathSync.native(path) === path && lstatSync(path).isFile()
      && privateRuntime(realpathSync.native(home), join(copy, "runtime"), "app-manager-runtimes")
      && createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 24) === name;
  } catch { return false; }
}

/** Process-local identity supplied by the built-ins bootstrap, never inherited from the environment. */
export function executionIdentity(): ExecutionIdentity | undefined {
  const value: unknown = Reflect.get(globalThis, Symbol.for("cotal.execution.identity"));
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || !Object.isFrozen(value)) throw new Error("invalid execution identity");
  const record = value as ExecutionIdentity;
  for (const entry of [record.logicalEntry, record.loadedEntry]) {
    if (typeof entry !== "string" || !isAbsolute(entry) || resolve(entry) !== entry || entry !== join(dirname(dirname(entry)), "dist", "cotal.js")) throw new Error("invalid execution entry identity");
  }
  const logical = dirname(dirname(record.logicalEntry)), loaded = dirname(dirname(record.loadedEntry));
  if (record.retainedPnpmRoot !== undefined && typeof record.retainedPnpmRoot !== "string") throw new Error("invalid retained pnpm runtime root");
  const hosted = (typeof record.hostedManagerHome === "string" && ["app-manager-runtimes", "daemon-runtimes"].some(store => privateRuntime(record.hostedManagerHome!, loaded, store, record.retainedPnpmRoot)))
    || (typeof record.daemonRuntimeHome === "string" && privateRuntime(record.daemonRuntimeHome, loaded, "daemon-runtimes", record.retainedPnpmRoot));
  if (record.retainedPnpmRoot !== undefined && !hosted) throw new Error("loaded pnpm runtime is outside the owning generation store");
  for (const entry of [record.logicalEntry, record.loadedEntry]) {
    if (hosted && entry === record.logicalEntry && entry !== record.loadedEntry) continue;
    if (realpathSync.native(entry) !== entry) throw new Error("invalid execution entry identity");
    const root = dirname(dirname(entry));
    const meta = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown; bin?: { cotal?: unknown } };
    if (meta.name !== "cotal-ai" || meta.bin?.cotal !== "./dist/cotal.js" || entry !== join(root, "dist", "cotal.js"))
      throw new Error("execution identity does not name the declared cotal entry");
  }
  if (logical !== loaded) {
    const rel = relative(join(dirname(dirname(logical)), ".cotal-generations"), loaded);
    const parts = rel.split(sep);
    if ((isAbsolute(rel) || parts.length !== 2 || !/^[a-f0-9]{32}$/.test(parts[0]!) || parts[1] !== "cotal-ai") &&
        !hosted)
      throw new Error("loaded execution identity is outside the owning generation store");
  }
  if (record.launchEntry !== undefined && (!isAbsolute(record.launchEntry) || (hosted ? record.launchEntry : realpathSync.native(record.launchEntry)) !== record.logicalEntry)) throw new Error("execution launch route differs from logical entry");
  return record;
}

/** Stable installed destination, separate from the immutable package this process loaded. */
export function logicalExecutionEntry(): string | undefined {
  return executionIdentity()?.logicalEntry;
}

/** The start of an agent's sign-in renewal command: the Node and the Cotal entry that the agent runs for as long as it
 *  lives. An installed Cotal names its installed entry, because the version this process loaded can lie in a folder that
 *  goes with a later update. A hosted Manager names the Node and the entry of its private copy, which stays when the
 *  installed Cotal moves. Both come from the checked identity, and no Node flag of this process is passed on. A source
 *  checkout has no identity: it names the entry it was started from, with the loader flags that entry needs. */
export function bearerEntryArgv(): string[] {
  const identity = executionIdentity();
  if (!identity) return [process.execPath, ...process.execArgv, realpathSync(process.argv[1]!)];
  const hosted = identity.hostedManagerHome !== undefined || identity.daemonRuntimeHome !== undefined;
  return [process.execPath, hosted ? identity.loadedEntry : identity.logicalEntry];
}
