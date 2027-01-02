import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import { processStartMatches } from "@cotal-ai/core";
import { logicalExecutionEntry, processGroupMembers, protectedLocalDirectory, recoveryProcessStartToken } from "@cotal-ai/workspace";

const gateFileName = /^update-posix-gate\.m[jt]s$/;
const npmCacheName = /^cotal-update-npm-[a-zA-Z0-9]{6}$/;
const reconcileCacheName = /^cotal-update-reconcile-[a-zA-Z0-9]{6}$/;
const closureCacheName = /^cotal-closure-check-[a-zA-Z0-9]{6}$/;
const workerName = /^\.worker-[1-9]\d*$/;
const nativeCopyName = /^\.binding-[a-zA-Z0-9]{6}$/;
const npmrcCopyName = /^cotal-npmrc-[a-zA-Z0-9]{6}$/;
const windowsInstallNames = new Set(["install.log", "install.log.missing-version", "_cacache"]);
const compileIdleMs = 60 * 60_000;
const populatedReconcileIdleMs = 24 * 60 * 60_000;

export function updateCacheInstallKey(): string | undefined {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  try { return createHash("sha256").update(logicalExecutionEntry() ?? realpathSync(process.argv[1]!)).digest("hex"); }
  catch { return; }
}

function privateDirectory(info: Stats, uid: number | undefined): boolean {
  return info.isDirectory() && info.uid === uid && (info.mode & 0o077) === 0;
}

function idleCacheTree(directory: string, cutoff: number, uid?: number): boolean {
  return readdirSync(directory).every(name => {
    const path = join(directory, name);
    const info = lstatSync(path);
    return info.mtimeMs < cutoff && (uid === undefined || (info.uid === uid && (info.mode & 0o022) === 0)) &&
      (info.isDirectory() ? idleCacheTree(path, cutoff, uid) : info.isFile());
  });
}

function idleNpmCache(path: string, cutoff: number, uid: number | undefined): boolean {
  const info = lstatSync(path);
  return uid !== undefined && info.isDirectory() && info.uid === uid && (info.mode & 0o022) === 0 &&
    info.mtimeMs < cutoff && readdirSync(path).every(name =>
      (name === "content-v2" || name === "index-v5" || name === "tmp") && lstatSync(join(path, name)).isDirectory()) &&
    idleCacheTree(path, cutoff, uid);
}

/** Remove what a self-update on Windows left of its npm run when it was cut off. Its worker loads its own copy of the native file before npm
 *  starts, and npm runs in a job that ends with that worker. Windows does not delete a loaded file, so the copy goes first: when it can't go,
 *  this throws and nothing else is touched. What can hold a token goes next, because a later clean-up finds no copy and leaves the rest. */
function removeWindowsInstall(cache: string): boolean {
  const names = readdirSync(cache);
  const copies = names.filter(name => nativeCopyName.test(name));
  const configs = names.filter(name => npmrcCopyName.test(name));
  if (copies.length !== 1 || !names.every(name => nativeCopyName.test(name) || npmrcCopyName.test(name) || windowsInstallNames.has(name))) return false;
  const copy = join(cache, copies[0]!);
  const files = readdirSync(copy);
  if (files.length !== 1) return false;
  const native = join(copy, files[0]!);
  const info = lstatSync(native);
  if (!info.isFile() || info.nlink !== 1) return false;
  unlinkSync(native);
  for (const name of configs) rmSync(join(cache, name), { recursive: true, force: true, maxRetries: 3 });
  rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

function removeExpiredCompileScratch(
  scratch: string,
  mtimeMs: number,
  removeReconcileCache: (path: string, dayCutoff: number, scratchIdleDay: () => boolean) => boolean,
): boolean {
  const now = Date.now();
  const cutoff = now - compileIdleMs;
  if (mtimeMs >= cutoff) return false;
  const entries = readdirSync(scratch);
  const compile = "node-compile-cache";
  const pinnedGates = entries.filter(name => gateFileName.test(name));
  const others = entries.filter(name => name !== compile && !gateFileName.test(name));
  if (!entries.includes(compile) || others.length > 1) return false;
  const uid = process.getuid?.();
  for (const gate of pinnedGates) {
    const gateInfo = lstatSync(join(scratch, gate));
    if (!gateInfo.isFile() || gateInfo.mtimeMs >= cutoff || (uid !== undefined && (gateInfo.uid !== uid || (gateInfo.mode & 0o077) !== 0))) return false;
  }
  const cache = join(scratch, compile);
  const info = lstatSync(cache);
  if (!info.isDirectory() || info.mtimeMs >= cutoff || !idleCacheTree(cache, cutoff)) return false;

  const npm = others[0];
  const dayCutoff = now - populatedReconcileIdleMs;
  if (npm !== undefined && process.platform === "win32") {
    if (!npmCacheName.test(npm) || mtimeMs >= dayCutoff || !idleCacheTree(scratch, dayCutoff) || !removeWindowsInstall(join(scratch, npm))) return false;
  } else if (npm !== undefined) {
    if (process.platform !== "linux" || !reconcileCacheName.test(npm)) return false;
    const reconcile = join(scratch, npm);
    const scratchIdleDay = () => mtimeMs < dayCutoff && info.mtimeMs < dayCutoff && idleCacheTree(cache, dayCutoff);
    if (lstatSync(reconcile).mtimeMs >= cutoff || !removeReconcileCache(reconcile, dayCutoff, scratchIdleDay)) return false;
  }
  for (const gate of pinnedGates) rmSync(join(scratch, gate), { force: true });
  rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
  rmdirSync(scratch);
  return true;
}

/** Reclaim caches whose recorded workers have exited, and idle compile scratch. */
export function collectUpdateCaches(parent: string): void {
  const recorded = process.platform === "linux" || process.platform === "darwin";
  try { parent = realpathSync(parent); }
  catch { return; }
  const uid = process.getuid?.();
  const install = updateCacheInstallKey();
  const deadOwner = (cache: string, key?: string): boolean => {
    const file = join(cache, ".owner");
    const info = lstatSync(file);
    if (!info.isFile() || info.uid !== uid || info.size > 256 || (info.mode & 0o077) !== 0) return false;
    const owner = /^([1-9]\d*)\n([^\r\n]+)\n(?:([a-f0-9]{64})\n)?$/.exec(readFileSync(file, "utf8"));
    const pid = Number(owner?.[1]);
    if (!owner || owner[3] !== key || !Number.isSafeInteger(pid) || pid <= 1) return false;
    // The cache has only local start text. A different Mac display cannot prove PID reuse.
    const current = recoveryProcessStartToken(pid);
    return current === undefined || processStartMatches(pid, owner[2], undefined, current) === false;
  };
  const absentGroup = (pid: number): boolean => {
    if (!Number.isSafeInteger(pid) || pid < 2) return false;
    try {
      process.kill(-pid, 0);
      if (process.platform !== "linux") return false;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return /^[ZX] /.test(stat.slice(stat.lastIndexOf(") ") + 2)) && processGroupMembers(pid).length === 0;
    }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  const privateWorker = (cache: string, worker: string): boolean => {
    const info = lstatSync(join(cache, worker));
    return info.isFile() && info.uid === uid && info.size === 0 && (info.mode & 0o077) === 0;
  };
  function removeReconcileCache(cache: string, dayCutoff: number, scratchIdleDay: () => boolean): boolean {
    const cacheInfo = lstatSync(cache);
    if (!privateDirectory(cacheInfo, uid)) return false;
    protectedLocalDirectory(cache, "the update cache");
    const files = readdirSync(cache);
    const workers = files.filter(name => workerName.test(name));
    const hasData = files.includes("_cacache");
    if (workers.length !== 1 || files.length !== (hasData ? 3 : 2) || !files.includes(".owner") || !deadOwner(cache))
      return false;
    const worker = workers[0]!;
    const workerInfo = lstatSync(join(cache, worker));
    if (!workerInfo.isFile() || workerInfo.uid !== uid || workerInfo.size !== 0 || (workerInfo.mode & 0o077) !== 0 ||
        !absentGroup(Number(worker.slice(".worker-".length)))) return false;
    if (hasData) {
      if (cacheInfo.mtimeMs >= dayCutoff || workerInfo.mtimeMs >= dayCutoff ||
          lstatSync(join(cache, ".owner")).mtimeMs >= dayCutoff || !scratchIdleDay() ||
          !idleNpmCache(join(cache, "_cacache"), dayCutoff, uid)) return false;
      rmSync(join(cache, "_cacache"), { recursive: true, force: true, maxRetries: 3 });
    }
    rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
    return true;
  }
  function sweep(directory: string, closureInstall?: string): boolean {
    let collected = false;
    for (const name of readdirSync(directory)) {
      const staged = process.platform === "linux" && npmCacheName.test(name);
      const closure = closureInstall !== undefined && closureCacheName.test(name);
      if (!staged && !closure && !/^cotal-release-check-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const cache = join(directory, name);
      try {
        if (!privateDirectory(lstatSync(cache), uid)) continue;
        protectedLocalDirectory(cache, "the update cache");
        if (!deadOwner(cache, closure ? closureInstall : undefined)) continue;
        const workers = readdirSync(cache).filter(name => name.startsWith(".worker-"));
        if ((staged || closure) && workers.length !== 1) continue;
        if (workers.every(worker => {
          const match = /^\.worker-([1-9]\d*)$/.exec(worker);
          return !!match && (!closure || privateWorker(cache, worker)) && absentGroup(Number(match[1]));
        })) {
          rmSync(cache, { recursive: true, force: true, maxRetries: 3 });
          collected ||= workers.length > 0;
        }
      } catch { /* Unprovable or already collected scratch is left alone. */ }
    }
    return collected;
  }
  try {
    if (recorded) sweep(parent);
    for (const name of readdirSync(parent)) {
      if (!/^cotal-update-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const scratch = join(parent, name);
      try {
        const info = lstatSync(scratch);
        if (!info.isDirectory() || (uid !== undefined && !privateDirectory(info, uid))) continue;
        protectedLocalDirectory(scratch, "the update cache");
        if (removeExpiredCompileScratch(scratch, info.mtimeMs, removeReconcileCache)) continue;
        if (recorded && sweep(scratch, install) && readdirSync(scratch).every(name => name === "node-compile-cache" || gateFileName.test(name)))
          rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      }
      catch { /* Another command can retire its scratch during the scan. */ }
    }
  } catch { /* Temporary storage cleanup is best effort. */ }
}
