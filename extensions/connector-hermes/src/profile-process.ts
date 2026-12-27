import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { processStartToken } from "@cotal-ai/core";

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const HOST_ID = /^[a-f\d]{64}$/;

function systemRead(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000, windowsHide: true,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }).trim();
}

/** Use the Manager's OS boot ID and host identity. These reads require no workspace package at launch. */
export function profileHost(): { boot: string; host: string } {
  const mac = process.platform === "darwin";
  const boot = mac ? systemRead("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]) : readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const machine = mac
    ? /"IOPlatformUUID"\s*=\s*"([a-f\d-]+)"/i.exec(systemRead("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"]))?.[1]
    : readFileSync("/etc/machine-id", "utf8").trim();
  if (!UUID.test(boot) || !machine || !(mac ? UUID : /^[a-f\d]{32}$/i).test(machine))
    throw new Error("Hermes could not verify the local boot and host identity");
  return { boot: boot.toLowerCase(), host: createHmac("sha256", machine.toLowerCase()).update("cotal manager host").digest("hex") };
}

function startToken(pid: number): string | undefined {
  if (process.platform !== "darwin") return processStartToken(pid);
  try { return systemRead("/bin/ps", ["-o", "lstart=", "-p", String(pid)]) || undefined; }
  catch { return undefined; }
}

function validPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff;
}

export type ProcessPin = { pid: number; start: string };
export type GatewayProcess = ProcessPin & { group: ProcessPin };

function pin(pid: number): ProcessPin {
  const start = startToken(pid);
  if (!start) throw new Error(`Hermes could not read the start identity of process ${pid}`);
  return { pid, start };
}

export function gatewayProcess(pid: number): GatewayProcess {
  const group = Number(systemRead("/bin/ps", ["-o", "pgid=", "-p", String(pid)]));
  if (!validPid(group)) throw new Error("Hermes could not identify the gateway's terminal process group");
  return { ...pin(pid), group: pin(group) };
}

/** The live members of a terminal's process group, each with its start, so that a reused number is another process.
 *  This launcher's own direct children are left out: uv is checked by itself, and the others read this list. */
export function terminalGroup(group: number): Set<string> {
  const rows = systemRead("/bin/ps", ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "stat="]).split("\n").map((line) => line.trim().split(/\s+/));
  if (!rows.every(([pid, parent, pgid, state]) => [pid, parent, pgid].every((value) => /^-?\d+$/.test(value ?? "")) && state))
    throw new Error("Hermes could not read the terminal's process group");
  const members = rows.filter(([, parent, pgid, state]) => Number(pgid) === group && Number(parent) !== process.pid && !state!.startsWith("Z"));
  return new Set(gatewayChildren(members.map(([pid]) => Number(pid))).map(({ pid, start }) => `${pid} ${start}`));
}

export function gatewayParentAlive(entry: ProcessPin): boolean {
  try {
    const state = systemRead("/bin/ps", ["-o", "stat=", "-p", String(entry.pid)]);
    return !!state && !/^[XZ]/.test(state) && startToken(entry.pid) === entry.start;
  } catch { return false; }
}

function validPin(value: unknown): value is ProcessPin {
  const entry = value as Partial<ProcessPin> | null | undefined;
  return validPid(entry?.pid) && typeof entry?.start === "string" && !!entry.start;
}

function pidZombie(entry: ProcessPin): boolean {
  try {
    const state = systemRead("/bin/ps", ["-o", "stat=", "-p", String(entry.pid)]);
    return state.startsWith("Z") && startToken(entry.pid) === entry.start;
  } catch { return false; }
}

function exited(entry: ProcessPin, group: boolean): boolean {
  let permitted = true;
  try { process.kill(group ? -entry.pid : entry.pid, 0); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
    if (code !== "EPERM") return false;
    permitted = false;
  }
  const start = startToken(entry.pid);
  // Absent start data alone proves nothing. A readable different start proves number reuse,
  // even when a foreign process now owns the number and signalling it returned EPERM.
  if (start !== undefined && start !== entry.start) return true;
  if (!permitted) return false;
  if (group) {
    // kill(0) also finds zombies. They cannot write the store or start any more descendants.
    try {
      const groups = systemRead("/bin/ps", ["-ax", "-o", "pgid=", "-o", "stat="]);
      if (!groups) return false;
      return groups.split("\n").every((line) => {
        const [pgid, state] = line.trim().split(/\s+/);
        return /^\d+$/.test(pgid) && !!state && (Number(pgid) !== entry.pid || state.startsWith("Z"));
      });
    } catch { return false; }
  }
  return start !== undefined && pidZombie(entry);
}

export function gatewayChildren(pids: number[]): ProcessPin[] {
  return pids.flatMap((pid) => {
    try { return [pin(pid)]; }
    catch (error) {
      try { process.kill(pid, 0); }
      catch (probe) { if ((probe as NodeJS.ErrnoException).code === "ESRCH") return []; }
      throw error;
    }
  });
}

export function gatewayChildrenGone(children: readonly ProcessPin[]): boolean {
  return children.every((entry) => exited(entry, false));
}

export function killGatewayChildren(children: readonly ProcessPin[]): void {
  for (const entry of [...children].reverse()) {
    if (startToken(entry.pid) !== entry.start) continue;
    try { process.kill(entry.pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

export function recordedGatewayExited(value: unknown, current: ReturnType<typeof profileHost>): boolean {
  const record = value as { boot?: unknown; host?: unknown; process?: unknown } | null;
  if (typeof record?.host !== "string" || !HOST_ID.test(record.host) || record.host !== current.host ||
      typeof record.boot !== "string" || !UUID.test(record.boot)) return false;
  if (record.process === null) return true;
  const earlierBoot = record.boot.toLowerCase() !== current.boot;
  if (record.process === "starting") return earlierBoot;
  const gateway = record.process as Partial<GatewayProcess> | null | undefined;
  const group = gateway?.group;
  // uv can exit before the Python gateway. An unclean stop also needs proof for the terminal group.
  return validPin(gateway) && validPin(group) && (earlierBoot || (exited(gateway, false) && exited(group, true)));
}
