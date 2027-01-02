import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { macStartEvidence, processStartMatches, processStartToken } from "@cotal-ai/core";
import { probeLiveness } from "./liveness.js";
import { nativeWin32CreationToken, readWindowsBinding, windowsHolderEvidence } from "./win32-process.js";

export interface ConnectorHolder {
  v: 1;
  manager: string;
  agent: string;
  custody?: { pid: number; start: string; boot: string; darwinStartMs?: number };
  /** The connector copy the holding process loaded from. Older holders omit it and keep every copy in their set. */
  root?: string;
}

/** The current boot, so a holder from an earlier boot is known dead. Linux reads its boot id; macOS has a boot
 *  session id. Neither changes while a process lives, so it is read once. Elsewhere nothing is known. */
let bootRead: { value: string | undefined } | undefined;
export function isBootIdentity(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (process.platform === "win32") return /^(?:0|[1-9]\d{0,9})$/.test(value) && Number(value) <= 0xffffffff;
  return (process.platform === "linux" || process.platform === "darwin") &&
    /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

export function bootIdentity(): string | undefined {
  if (process.platform === "win32") {
    try {
      const value = String(readWindowsBinding(binding => binding.bootId(), null));
      return isBootIdentity(value) ? value : undefined;
    }
    catch { return undefined; }
  }
  if (bootRead) return bootRead.value;
  let value: string | undefined;
  try {
    value = process.platform === "darwin"
      ? execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim() || undefined
      : process.platform === "linux" ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined : undefined;
  } catch { value = undefined; }
  if (!isBootIdentity(value)) value = undefined;
  bootRead = { value };
  return value;
}

export function holderCustody(pid: number): ConnectorHolder["custody"] {
  const boot = bootIdentity(), start = holderStart(pid);
  return boot && start ? { pid, start, boot, ...macStartEvidence(pid) } : undefined;
}

function holderStart(pid: number): string | undefined {
  if (process.platform !== "win32") return processStartToken(pid);
  try { return nativeWin32CreationToken(pid); }
  catch { return undefined; }
}

/** Whether Windows shows that the process with this number and creation time has ended. The same number with the same creation time is the same
 *  process, whatever the boot number says: nothing shows that Windows keeps that number while a process lives. Without a creation time only a
 *  number that no process has shows it. What can't be read shows nothing. */
export function windowsProcessEnded(pid: number, start: string | undefined): boolean {
  try {
    const now = windowsHolderEvidence(pid);
    return now.exited || (!!start && !!now.start && now.start !== start);
  } catch { return false; }
}

export function holderDead(holder: ConnectorHolder): boolean {
  const c = holder.custody;
  if (!c || !Number.isSafeInteger(c.pid) || c.pid <= 0 || typeof c.start !== "string" || !c.start || !isBootIdentity(c.boot)) return false;
  if (process.platform === "win32") {
    if (!/^[1-9]\d{0,19}$/.test(c.start) || BigInt(c.start) > 0xffffffffffffffffn) return false;
    return windowsProcessEnded(c.pid, c.start);
  }
  const boot = bootIdentity()?.toLowerCase();
  const storedBoot = c.boot.toLowerCase();
  return (boot !== undefined && boot !== storedBoot) || probeLiveness(c.pid) === "dead" ||
    (boot === storedBoot && processStartMatches(c.pid, c.start, c.darwinStartMs) === false);
}
