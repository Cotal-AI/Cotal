/** The macOS runner's updater child, held to the hand-off limit. */
import { spawn, type SpawnOptions } from "node:child_process";
import { processBirth } from "./lifetime.js";

export type UpdaterExit = { code: number | null; timedOut: boolean };

/**
 * Run the updater and resolve with its exit. The child stays in the launchd job's process group, so
 * booting out the job, or launchd ending the job's group when the runner exits, still reaches it and
 * anything it started. The verdict is the child's own exit: a descendant that keeps inherited output
 * open past it changes nothing, and every timer is cleared then. At `limitMs` the child is sent
 * SIGTERM, then SIGKILL after `graceMs`, by pid, only while its exit has not been observed and its pid
 * still reads the start token it had at spawn. That check and the signal are two steps, not an atomic
 * pin; nothing is signalled after an observed exit.
 * When the start token cannot be read, or a signal fails, termination is uncertain: the promise
 * rejects, and the runner keeps its result receipt unfinished instead of recording completion.
 */
export function runUpdaterWithLimit(command: string, args: readonly string[], options: SpawnOptions, limitMs: number, graceMs = 5000): Promise<UpdaterExit> {
  if (!Number.isSafeInteger(limitMs) || limitMs <= 0) return Promise.reject(new Error("updater time limit is invalid"));
  return new Promise<UpdaterExit>((resolve, reject) => {
    const child = spawn(command, [...args], { ...options, detached: false });
    const pid = child.pid;
    const start = pid !== undefined && pid > 1 ? processBirth(pid) : undefined;
    let timedOut = false, exited = false, settled = false;
    const timers = new Set<NodeJS.Timeout>();
    const clear = () => { for (const timer of timers) clearTimeout(timer); timers.clear(); };
    const settle = (outcome: () => void) => { if (settled) return; settled = true; clear(); outcome(); };
    const later = (ms: number, run: () => void) => {
      const timer = setTimeout(() => { timers.delete(timer); try { run(); } catch (error) { settle(() => reject(error)); } }, ms);
      timers.add(timer);
    };
    const end = (signal: NodeJS.Signals) => {
      if (exited || settled) return;
      if (pid === undefined || pid <= 1 || start === undefined || processBirth(pid) !== start) throw new Error("updater termination is uncertain: its start token cannot be confirmed");
      try { process.kill(pid, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw new Error("updater termination is uncertain: the signal was not delivered", { cause: error }); }
    };
    child.once("error", error => settle(() => reject(error)));
    // The child's own exit is the verdict; a later close of inherited output adds nothing.
    child.once("exit", (code, signal) => { exited = true; settle(() => resolve({ code: signal ? null : code, timedOut })); });
    if (pid !== undefined && start === undefined) {
      try { child.kill("SIGKILL"); } catch { /* It already exited. */ }
      settle(() => reject(new Error("updater start token is unavailable")));
      return;
    }
    later(limitMs, () => {
      timedOut = true;
      end("SIGTERM");
      later(graceMs, () => end("SIGKILL"));
    });
  });
}
