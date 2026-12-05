import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStartToken } from "./advisory-lock.js";
import { probeLiveness } from "./liveness.js";
import { nativeWin32CreationToken, readWindowsBinding, windowsHolderEvidence } from "./win32-process.js";

export interface ConnectorHolder {
  v: 1;
  manager: string;
  agent: string;
  custody?: { pid: number; start: string; boot: string };
  /** A PID-less standalone seat is conservatively live for the rest of this boot. */
  reservationBoot?: string;
  /** The connector copy the holding process loaded from. Older holders omit it and keep every copy in their set. */
  root?: string;
}

/** A private Manager runtime can still be needed by a seat after its Manager exits. */
export function holdStandaloneRuntime(root: string, name: "manager" | "seat", pid?: number): string {
  const boot = bootIdentity(), start = pid === undefined ? undefined : holderStart(pid);
  const custody = pid !== undefined && boot && start ? { pid, start, boot } : undefined;
  if (name === "manager" && !custody) throw new Error("the retained runtime holder's process identity is unavailable");
  const file = join(root, `standalone-hold-${name}-${randomBytes(8).toString("hex")}.json`);
  writeFileSync(file, JSON.stringify({ v: 1, manager: "standalone", agent: name, custody, reservationBoot: custody ? undefined : boot } satisfies ConnectorHolder), { flag: "wx", mode: 0o600 });
  return file;
}

/** Hold before a runtime starts a seat; replace the conservative hold only after recording its PID. */
export function holdStandaloneSeat(root: string): { launched(pid?: number): void; ended(): void } {
  let file = holdStandaloneRuntime(root, "seat");
  const ended = () => { try { unlinkSync(file); } catch { /* An unknown holder keeps its runtime. */ } };
  return {
    launched(pid) {
      if (pid === undefined || !bootIdentity() || !holderStart(pid)) return;
      try {
        const next = holdStandaloneRuntime(root, "seat", pid);
        ended();
        file = next;
      } catch { /* The original reservation remains conservative. */ }
    },
    ended,
  };
}

/** The current boot, so a holder from an earlier boot is known dead. Linux reads its boot id; macOS has a boot
 *  session id. Neither changes while a process lives, so it is read once. Elsewhere nothing is known. */
let bootRead: { value: string | undefined } | undefined;
export function bootIdentity(): string | undefined {
  if (process.platform === "win32") {
    try { return String(readWindowsBinding(binding => binding.bootId(), null)); }
    catch { return undefined; }
  }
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

export function holderStart(pid: number): string | undefined {
  if (process.platform !== "win32") return processStartToken(pid);
  try { return nativeWin32CreationToken(pid); }
  catch { return undefined; }
}

export function holderDead(holder: ConnectorHolder): boolean {
  const c = holder.custody;
  if (!c && process.platform === "linux" && holder.manager === "standalone" && holder.agent === "seat" &&
      typeof holder.reservationBoot === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(holder.reservationBoot)) {
    const boot = bootIdentity();
    return boot !== undefined && boot !== holder.reservationBoot;
  }
  if (!c || !Number.isSafeInteger(c.pid) || c.pid <= 0 || typeof c.start !== "string" || !c.start || typeof c.boot !== "string" || !c.boot) return false;
  if (process.platform === "win32") {
    if (!/^(?:0|[1-9]\d{0,9})$/.test(c.boot) || Number(c.boot) > 0xffffffff || !/^[1-9]\d{0,19}$/.test(c.start) || BigInt(c.start) > 0xffffffffffffffffn) return false;
    try {
      const { boot, start, exited } = windowsHolderEvidence(c.pid);
      return !!start && (String(boot) !== c.boot || start !== c.start || exited);
    } catch { return false; }
  }
  const boot = bootIdentity();
  const start = processStartToken(c.pid);
  return (boot !== undefined && boot !== c.boot) || probeLiveness(c.pid) === "dead" ||
    (boot === c.boot && start !== undefined && start !== c.start);
}
