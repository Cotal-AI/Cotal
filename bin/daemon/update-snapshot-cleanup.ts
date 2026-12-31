import { lstatSync, readdirSync, rmSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { acquireLock, claimExtensionMutationLock, claimGlobalNpmUpdateLock, claimUpdateClosureAccess, connectorConfigDir, homeCotalDir, inspectLock, localWriterGapWin32, protectedResolvedDirectory, readLocalRecordSource, readUpdateRecovery, type LockOwner } from "@cotal-ai/workspace";

function deadWriter(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) return;
  const bytes = readLocalRecordSource(path, 1024, true);
  if (!bytes) return;
  const owner = JSON.parse(bytes.toString()) as LockOwner;
  // Windows locks carry no process start time, so there the process id alone names the writer.
  const named = process.platform === "win32" ? owner.start === undefined : typeof owner.start === "string" && owner.start !== "";
  if (!named || !Number.isSafeInteger(owner.pid) || owner.pid < 2 ||
      typeof owner.nonce !== "string" || inspectLock(path).state !== "stale") return;
  return { stat, owner, bytes };
}

const matches = (path: string, bytes: Buffer) => readLocalRecordSource(path, 1024, true)?.equals(bytes);

/** A folder only this account can write. Windows has no numeric user id or mode, so its owner and access list are read there. */
function privateFolder(path: string, stat: BigIntStats): boolean {
  if (!stat.isDirectory()) return false;
  if (process.platform === "win32") return localWriterGapWin32(path, true) === undefined;
  return stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n;
}

/** Recover only copies that were created while the same, now dead, updater held both writers. */
export function reclaimInterruptedUpdateSnapshots(globalRoot: () => string): void {
  try {
    const config = protectedResolvedDirectory(connectorConfigDir(), "the Cotal config folder");
    const names = readdirSync(config).filter(name => /^\.update-snapshot-[A-Za-z0-9]{6}$/.test(name));
    if (!names.length || readUpdateRecovery()) return;
    const seed = join(config, "seed");
    if (protectedResolvedDirectory(seed) !== seed) return;
    const reconcile = join(seed, "reconcile.lock"), writer = join(config, ".extensions.lock");
    const closure = join(homeCotalDir(), ".update-closure.lock");
    const releaseGlobal = claimGlobalNpmUpdateLock(globalRoot());
    try {
      const outer = deadWriter(closure), a = deadWriter(reconcile), b = deadWriter(writer);
      if (!outer || !a || !b || [a, b].some(lock => lock.owner.pid !== outer.owner.pid || lock.owner.start !== outer.owner.start)) return;
      const releaseClosure = claimUpdateClosureAccess();
      try {
        if (readUpdateRecovery() || protectedResolvedDirectory(connectorConfigDir()) !== config || protectedResolvedDirectory(seed) !== seed) return;
        if (!matches(reconcile, a.bytes) || !matches(writer, b.bytes)) return;
        const lock = acquireLock(reconcile);
        try {
          if (!matches(writer, b.bytes)) return;
          const releaseWriter = claimExtensionMutationLock({}, config);
          try {
            for (const name of names) {
              const path = join(config, name);
              const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
              if (stat && stat.birthtimeNs > 0n && stat.birthtimeNs >= a.stat.mtimeNs && stat.birthtimeNs >= b.stat.mtimeNs &&
                  privateFolder(path, stat)) rmSync(path, { recursive: true, force: true });
            }
          } finally { releaseWriter(); }
        } finally { lock.release(); }
      } finally { releaseClosure(); }
    } finally { releaseGlobal(); }
  } catch { /* Cleanup never changes whether the update can proceed. */ }
}
