/**
 * Node's own compile cache for `cotal` itself.
 *
 * Reading and compiling its program is most of the time that a short command takes, and the window of Cotal Desktop starts one `cotal` for
 * every request. The cache keeps the compiled form, so later starts skip that work.
 *
 * What lies in it runs as this program. So a start uses it only where nobody but this account can have written it, and never makes the folder
 * itself: the background service does (daemon/program-cache.ts). Where anything about the folder is unclear, `cotal` starts as without it.
 */
import { lstatSync, realpathSync } from "node:fs";
import { enableCompileCache, flushCompileCache } from "node:module";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";

/** Node writes the cache when a program ends by itself. One that runs on, as the background service, is ended by a signal, so it writes then. */
const WRITE_AFTER_MS = 10_000;

export interface ProgramCache {
  /** This account's own Cotal folder. */
  readonly user: string;
  /** The folder in it that Cotal's programs share for their caches. */
  readonly shared: string;
  /** The folder in that for this version of `cotal`. */
  readonly own: string;
}

const known = (name: string): unknown => Reflect.get(globalThis, Symbol.for(name));

/** Where this program's cache belongs, or undefined where it has none. */
export function programCache(): ProgramCache | undefined {
  // The person's own choice, which Node has followed by now.
  if (process.env.NODE_COMPILE_CACHE || process.env.NODE_DISABLE_COMPILE_CACHE) return;
  // On a Mac the app's permissions belong to its signed program, and the signature doesn't cover code from this folder.
  if (process.platform === "darwin") return;
  // Said by cotal.ts, for a program that is installed or built.
  const version = known("cotal.execution.loaded.version"), program = (known("cotal.execution.identity") as { loadedEntry?: unknown } | undefined)?.loadedEntry;
  if (typeof version !== "string" || !/^\d[\w.+-]{0,63}$/.test(version) || typeof program !== "string") return;
  const windows = process.platform === "win32";
  const user = windows && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Cotal") : join(homedir(), ".cotal");
  // Another home is a folder that somebody chose for records. It may lie anywhere.
  if (process.env.COTAL_HOME && resolve(process.env.COTAL_HOME) !== resolve(user)) return;
  // A program that is installed for every account would run code that one account can write.
  if (windows && !inProfile(program)) return;
  const shared = join(user, "compile-cache");
  return { user, shared, own: join(shared, `cotal-${version}`) };
}

/** Whether a file or folder of Windows really lies in this account's profile. */
function inProfile(path: string): boolean {
  return realpathSync.native(path).startsWith(realpathSync.native(homedir()) + sep);
}

/** Whether nobody but this account can have put anything into the folder. It throws where the folder isn't there. */
export function onlyThisAccount({ user, shared, own }: ProgramCache): boolean {
  const folders = [user, shared, own].map(path => lstatSync(path));
  // A link is no folder here, wherever it leads.
  if (!folders.every(info => info.isDirectory())) return false;
  // Who may write there is set by the background service at each of its starts.
  if (process.platform === "win32") return inProfile(own) && realpathSync.native(own) === join(realpathSync.native(user), relative(user, own));
  const account = process.getuid!();
  return process.geteuid!() === account && folders.every(({ uid, mode }) => uid === account && (mode & 0o022) === 0) && (folders[2]!.mode & 0o077) === 0;
}

/** Use the cache for everything this process loads from here on, where that is safe. */
export function useProgramCache(): void {
  try {
    const cache = programCache();
    if (!cache || !onlyThisAccount(cache)) return;
    enableCompileCache(cache.own);
    setTimeout(flushCompileCache, WRITE_AFTER_MS).unref();
  } catch { /* There is no such folder, or it can't be read. */ }
}
