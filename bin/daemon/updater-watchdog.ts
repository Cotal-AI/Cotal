import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";

/** The same bound the Windows helper gives its updater. */
export const UPDATER_EXPIRED = "updater did not finish within 30 minutes and was stopped";

export interface UpdaterEnd { code: number | null; error?: Error; expired: boolean }

/** Wait for an updater this process started. At the deadline only that child is killed; its journal stays for recovery. */
export function superviseUpdater(child: ChildProcess): Promise<UpdaterEnd> {
  return new Promise(resolve => {
    let expired = false;
    const timer = setTimeout(() => { expired = true; child.kill("SIGKILL"); }, 30 * 60_000);
    timer.unref();
    const settle = (code: number | null, error?: Error) => { clearTimeout(timer); resolve({ code, error, expired }); };
    child.once("error", error => settle(null, error));
    child.once("close", code => settle(code));
  });
}

/** The attempt result for an updater that ended without recording its own outcome. */
export function updaterEndResult(ended: UpdaterEnd, logPath: string): string {
  let output: string;
  try { output = ended.error?.message ?? readFileSync(logPath, "utf8").slice(-4000); } catch { output = "update log unavailable"; }
  const tail = output.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400);
  if (ended.expired) return tail ? `${UPDATER_EXPIRED}: ${tail}` : UPDATER_EXPIRED;
  return `updater ended with ${ended.code ?? "a signal"}: ${tail}`;
}
