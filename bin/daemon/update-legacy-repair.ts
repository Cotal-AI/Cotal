import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { processBirth } from "./lifetime.js";

const parentOf = (pid: number): number => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
};

/** Refuse while any process of this account other than this updater's ancestors, the systemd user
 *  manager, its sd-pam and dbus-daemon is alive. */
export function assertNoOtherAccountProcess(managerPid: number, managerStart: string): void {
  const ancestors = new Set<number>();
  for (let pid = process.pid; pid > 1 && !ancestors.has(pid);) {
    ancestors.add(pid);
    pid = parentOf(pid);
  }
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || ancestors.has(Number(entry))) continue;
    const pid = Number(entry);
    try {
      if (statSync(`/proc/${pid}`).uid !== process.getuid!()) continue;
      if (pid === managerPid && processBirth(pid) === managerStart) continue;
      if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "(sd-pam)") {
        const parent = parentOf(pid);
        if (parent === managerPid && processBirth(parent) === managerStart) continue;
      }
      const executable = readlinkSync(`/proc/${pid}/exe`);
      if (executable !== "/usr/bin/dbus-daemon")
        throw new Error(`ambiguous update repair is waiting for process ${pid} to exit; no marker was cleared`);
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "") && !existsSync(`/proc/${pid}`)) continue;
      throw error;
    }
  }
}
