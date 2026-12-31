/**
 * The update's wait on the window in which the background service moves itself to a newly installed
 * version.
 *
 * The running service polls the installed version and activates a newly installed one on its own.
 * While it switches its worker, its owner answers every change request with
 * `DEPENDENCY_UNAVAILABLE` and reports that the request was not started. An update run right after a
 * package manager replaced the files lands in that window, so it waits for the service to finish and
 * sends the request again. The refusal says the request was never started, so repeating it cannot
 * duplicate an effect. Every other refusal is left to the caller.
 */
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { queryDaemon } from "./client.js";
import type { DaemonPaths } from "./endpoint.js";
import { DAEMON_GENERATION_WAIT_MS } from "./update-generation.js";

/** The owner's refusal of a change request it did not start because its worker is changing. */
const WORKER_SWITCHING = "the daemon worker is changing or unavailable; the request was not started";

/** Whether `error` is that refusal, whichever update request met it. */
export function daemonWorkerSwitching(error: unknown): boolean {
  return isCommandFailure(error) && error.native?.code === "DEPENDENCY_UNAVAILABLE" && error.message.endsWith(WORKER_SWITCHING);
}

/** How the waiting line starts. Smoke checks that look for the line match on this. */
export const switchWaitLineStart = "machine daemon: waiting for the background service to finish switching versions";

/** The line printed once while an update waits for the service to finish switching. */
export function switchWaitLine(boundMs: number): string {
  return `${switchWaitLineStart} (${Math.round(boundMs / 1000)}s)`;
}

/**
 * Send one update-path request, repeating it while the background service is switching versions.
 *
 * `boundMs` is how long the switch may last. A caller with its own deadline passes what remains of
 * it, so this never waits past that deadline.
 */
export async function whileWorkerSwitches<T>(paths: DaemonPaths, request: () => Promise<T>, boundMs = DAEMON_GENERATION_WAIT_MS): Promise<T> {
  const deadline = performance.now() + boundMs;
  let announced = false;
  for (;;) {
    try { return await request(); }
    catch (error) {
      if (!daemonWorkerSwitching(error)) throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw await switchStillRunning(paths, boundMs);
      if (!announced) {
        console.log(switchWaitLine(boundMs));
        announced = true;
      }
      await delay(Math.min(250, remaining));
    }
  }
}

/** The refusal an update reports when the service is still switching at the end of the wait. */
async function switchStillRunning(paths: DaemonPaths, boundMs: number): Promise<CommandFailure> {
  const remedy = "run `cotal daemon status` to read the service's pending generation, then run `cotal update` again";
  return new CommandFailure("refused", "LIFECYCLE_BLOCKED",
    `the background service is still switching versions or its worker is unavailable after ${Math.round(boundMs / 1000)}s: ${await pendingGeneration(paths)}`,
    { native: { code: "DEPENDENCY_UNAVAILABLE" }, remedy });
}

/** What the service's own status says about the version it is activating, or why it cannot say. */
async function pendingGeneration(paths: DaemonPaths): Promise<string> {
  try {
    const reply = await queryDaemon({ paths, timeoutMs: 5_000 });
    if (!reply.ok) return `its status answered ${reply.error.code} ${reply.error.message}`;
    const generation = reply.result.generation;
    return generation
      ? `it reports Cotal ${generation.installed} ${generation.waiting}`
      : `it reports Cotal ${reply.result.version} and no pending generation`;
  } catch (error) {
    return `its status could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}
