import { dirname } from "node:path";
import { logicalExecutionEntry } from "@cotal-ai/workspace";
import { confirmExecutionStart, dismissExecutionStart, watchExecutionStart } from "../cotal.js";
import { retireSupersededGenerations } from "../execution-retire.js";
import { queryDaemon } from "./client.js";
import type { DaemonPaths } from "./endpoint.js";
import type { StopRequests } from "./stop-requests.js";

/** The retained runtime replaces the process image, which drops the bootstrap's exit handler: register it again. */
export function watchStartExit(): void {
  const entry = logicalExecutionEntry();
  if (!entry) return;
  try { watchExecutionStart(dirname(dirname(entry))); }
  catch (error) { process.stderr.write(`the start guard is not watching this start: ${error instanceof Error ? error.message : String(error)}\n`); }
}

/** This start is refused because another process already serves this home, so it isn't counted as a failed start of this release. */
export function dismissStart(): void {
  const entry = logicalExecutionEntry();
  if (!entry) return;
  try { dismissExecutionStart(dirname(dirname(entry))); }
  catch (error) { process.stderr.write(`this refused start is counted as a failed one: ${error instanceof Error ? error.message : String(error)}\n`); }
}

const RETIRE_AFTER_MS = 60_000;

/** The owner has served, told its service manager, and answered one status: this generation starts. Older
 *  generations are removed a minute later, so the removal never delays a start. A stop that arrives first
 *  ends the wait and confirms nothing: the stopped start is neither confirmed nor counted as failed. */
export async function confirmStart(paths: DaemonPaths, stop: StopRequests): Promise<void> {
  const entry = logicalExecutionEntry();
  if (!entry || stop.isRequested()) return;
  const installed = dirname(dirname(entry));
  try {
    const reply = await Promise.race([queryDaemon({ paths, timeoutMs: 10_000 }), stop.requested]);
    if (!reply || !reply.ok || stop.isRequested()) return;
    confirmExecutionStart(installed);
    setTimeout(() => retireSupersededGenerations(installed), RETIRE_AFTER_MS).unref();
  } catch (error) { process.stderr.write(`start confirmation was not recorded: ${error instanceof Error ? error.message : String(error)}\n`); }
}
