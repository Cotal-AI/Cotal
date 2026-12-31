/** Whether the work of an app change can still change something on this computer. A change is started by one service process, and may
 *  run one installer beside it. Both are named by process number and start time, so another process with the same number never counts. */
import { setTimeout as delay } from "node:timers/promises";
import { bootIdentity, win32ProcessBinding } from "@cotal-ai/workspace";
import { stopTree } from "./agent-app-status.js";
import { processBirth } from "./lifetime.js";

/** Told around each program that an app change starts, so that a crash leaves its name behind. */
export interface ChangeWork {
  starting(): void;
  started(pid: number): void;
}

export interface AppChangeWork {
  readonly boot: string | null;
  readonly workerPid: number;
  readonly workerBirth: string | null;
  /** `starting` means that a program may run that nobody has named yet. */
  readonly child: "none" | "starting" | "running";
  readonly childPid: number | null;
  readonly childBirth: string | null;
}

export const ownWork = (): Pick<AppChangeWork, "boot" | "workerPid" | "workerBirth"> =>
  ({ boot: bootIdentity() ?? null, workerPid: process.pid, workerBirth: processBirth(process.pid) ?? null });

/** The computer was started again since, so nothing of it can still run. */
const beforeRestart = ({ boot }: AppChangeWork): boolean => { const now = bootIdentity(); return now !== undefined && boot !== null && now !== boot; };
const byThisProcess = ({ workerPid, workerBirth }: AppChangeWork): boolean => workerPid === process.pid && workerBirth === (processBirth(process.pid) ?? null);
/** The service process that began it is there. */
const workerRuns = ({ workerPid, workerBirth }: AppChangeWork): boolean => { const birth = processBirth(workerPid); return birth !== undefined && (workerBirth === null || birth === workerBirth); };

/** `mine` says that this process still works on the change. Whatever can't be told counts as still running. */
export function workEnded(work: AppChangeWork, mine: boolean): boolean {
  if (mine) return false;
  if (beforeRestart(work)) return true;
  if (!byThisProcess(work) && workerRuns(work)) return false;
  if (work.child === "none") return true;
  return work.child === "running" && work.childPid !== null && installerEnded(work.childPid, work.childBirth);
}

/** End the program that a service left behind when it was ended in the middle, and only that one: its number and its start time have to be the
 *  recorded ones. It resolves once the program is gone, or after a moment. */
export async function endLeftProgram(work: AppChangeWork, waitMs = 3_000): Promise<void> {
  const { child, childPid, childBirth } = work;
  if (child !== "running" || childPid === null || childBirth === null || beforeRestart(work) || byThisProcess(work) || workerRuns(work)) return;
  if (processBirth(childPid) !== childBirth) return;
  stopTree(childPid);
  for (const end = Date.now() + waitMs; !installerEnded(childPid, childBirth) && Date.now() < end;) await delay(50);
}

/** The installer leads a process group of its own on Linux and macOS, and its number is not given out while that group has a member. Windows
 *  has no such group: there the installer and every program that it started itself have to be gone. */
function installerEnded(pid: number, birth: string | null): boolean {
  const now = processBirth(pid);
  if (process.platform !== "win32") {
    if (now !== undefined && birth !== null && now !== birth) return true;
    try { process.kill(-pid, 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  }
  if (now !== undefined && (birth === null || now === birth)) return false;
  try { return !win32ProcessBinding().processes().some(row => row.parent === pid); }
  catch { return false; }
}
