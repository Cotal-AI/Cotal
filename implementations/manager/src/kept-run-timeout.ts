/**
 * The default checkpoint timeout of the runs this manager drives, kept for its next boot. The run record has no
 * place for it, so a manager in another folder that takes such a run over applies the ordinary default. One file per
 * run, only for a run whose default was set, and gone once the run's attempt ends.
 */
import { assertIdToken, mkSecretDir, rejectionText, writeSecretFileAtomic } from "@cotal-ai/core";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** What a run applies when its start or resume names no timeout. */
export const DEFAULT_CHECKPOINT_TIMEOUT = "1h";

const keptIn = (dir: string, runId: string): string => join(dir, "run-timeouts", assertIdToken(runId, "runId"));

/** Keep `timeout` for the run, or forget what was kept when it is the ordinary default. A file that cannot be
 *  written is logged and does not stop the run. */
export function keepRunTimeout(dir: string | undefined, runId: string, timeout: string, log: (line: string) => void): void {
  if (dir === undefined) return;
  try {
    if (timeout === DEFAULT_CHECKPOINT_TIMEOUT) return rmSync(keptIn(dir, runId), { force: true });
    mkSecretDir(join(dir, "run-timeouts"));
    writeSecretFileAtomic(keptIn(dir, runId), `${timeout}\n`);
  } catch (error) {
    log(`! run ${runId}: its checkpoint timeout ${timeout} could not be kept, so a restart of this manager applies ${DEFAULT_CHECKPOINT_TIMEOUT}: ${rejectionText(error)}`);
  }
}

/** The timeout kept for the run, or the ordinary default where none was. */
export function keptRunTimeout(dir: string | undefined, runId: string, log: (line: string) => void): string {
  if (dir === undefined) return DEFAULT_CHECKPOINT_TIMEOUT;
  try {
    return readFileSync(keptIn(dir, runId), "utf8").trim() || DEFAULT_CHECKPOINT_TIMEOUT;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      log(`! run ${runId}: its kept checkpoint timeout cannot be read, so ${DEFAULT_CHECKPOINT_TIMEOUT} applies: ${rejectionText(error)}`);
    return DEFAULT_CHECKPOINT_TIMEOUT;
  }
}
