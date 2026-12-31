import { lstatSync, readFileSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { processStartToken } from "@cotal-ai/core";

const CURRENT = /^\.cotal-copy-([a-f0-9]{32})-(\d+)-(\d+)-(\d+)-cfr1_[A-Za-z0-9_-]{24}\.tmp$/;
const OLD = /^\.cotal-cfr1_[A-Za-z0-9_-]{24}\.json\.tmp$/;
const LEGACY_GRACE_MS = 60 * 60_000;

function hostIdentity(): { boot: string; pidNamespace: string; start: string } {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().replaceAll("-", "");
  const pidNamespace = /^pid:\[(\d+)\]$/.exec(readlinkSync("/proc/self/ns/pid"))?.[1];
  const start = processStartToken(process.pid);
  if (!/^[a-f0-9]{32}$/.test(boot) || !pidNamespace || !start) throw new Error("unable to identify the local Claude copy process");
  return { boot, pidNamespace, start };
}

export function newClaudeCopyTemp(ref: string): string {
  const { boot, pidNamespace, start } = hostIdentity();
  return `.cotal-copy-${boot}-${pidNamespace}-${process.pid}-${start}-${ref}.tmp`;
}

export function reapClaudeCopyTemps(project: string): void {
  const host = hostIdentity();
  for (const entry of readdirSync(project)) {
    const owner = CURRENT.exec(entry);
    if (!owner && !OLD.test(entry)) continue;
    const path = join(project, entry);
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!info?.isFile() || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n) !== 0n) continue;
    // A different boot also describes another host on a shared profile. Give its writer the same grace as a legacy file.
    const aged = Date.now() - Number(info.mtimeMs) >= LEGACY_GRACE_MS;
    const abandoned = owner && owner[1] === host.boot
      ? owner[2] === host.pidNamespace && gone(Number(owner[3]), owner[4])
      : aged;
    if (!abandoned) continue;
    try { unlinkSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

function gone(pid: number, start: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  const current = processStartToken(pid);
  if (current !== undefined) return current !== start;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}
