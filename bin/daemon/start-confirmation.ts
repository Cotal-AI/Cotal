import { dirname } from "node:path";
import { logicalExecutionEntry } from "@cotal-ai/workspace";
import { confirmExecutionStart, watchExecutionStart } from "../cotal.js";
import { retireSupersededGenerations } from "../execution-retire.js";
import { queryDaemon } from "./client.js";
import type { DaemonPaths } from "./endpoint.js";

/** The retained runtime replaces the process image, which drops the bootstrap's exit handler: register it again. */
export function watchStartExit(): void {
  const entry = logicalExecutionEntry();
  if (!entry) return;
  try { watchExecutionStart(dirname(dirname(entry))); }
  catch (error) { process.stderr.write(`the start guard is not watching this start: ${error instanceof Error ? error.message : String(error)}\n`); }
}

const RETIRE_AFTER_MS = 60_000;

/** The owner has served, told its service manager, and answered one status: this generation starts. Older
 *  generations are removed a minute later, so the removal never delays a start. */
export async function confirmStart(paths: DaemonPaths): Promise<void> {
  const entry = logicalExecutionEntry();
  if (!entry) return;
  const installed = dirname(dirname(entry));
  try {
    const reply = await queryDaemon({ paths, timeoutMs: 10_000 });
    if (!reply.ok) return;
    confirmExecutionStart(installed);
    setTimeout(() => retireSupersededGenerations(installed), RETIRE_AFTER_MS).unref();
  } catch (error) { process.stderr.write(`start confirmation was not recorded: ${error instanceof Error ? error.message : String(error)}\n`); }
}
