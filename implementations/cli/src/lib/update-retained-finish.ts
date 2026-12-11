import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { CommandFailure, clearUpdateRecovery, readUpdateRecovery, recordUpdateCompletion, tryClaimUpdateClosure, updateSnapshotConfig, type UpdateRecovery } from "@cotal-ai/workspace";
import type { UpdateRuntime } from "../commands/update.js";

/** How long a finisher waits for the update closure another process holds before it leaves the record as it is. */
const FINISH_CLOSURE_WAIT_MS = 10_000;

const samePath = (a: string, b: string): boolean => {
  const canonical = (path: string) => existsSync(path) ? realpathSync.native(path) : resolve(path);
  return canonical(a) === canonical(b);
};

/** The paused retained decision this installation's update left. Undefined for any other record. */
export function retainedDecision(record: UpdateRecovery | undefined): UpdateRecovery | undefined {
  return record?.phase === "paused" && record.retainedPending ? record : undefined;
}

/** Finish a paused retained decision: recheck the retained Managers with the record still paused and the closure
 *  released; then, under a bounded hold of the closure, compare the record with the one rechecked and clear it as
 *  the commit point; then remove its snapshot. Anything less leaves the record and the snapshot as they are. No
 *  seat, connector or npm effect runs here. */
export async function finishRetainedDecision(rt: UpdateRuntime, record: UpdateRecovery, startup: boolean): Promise<void> {
  const pending = record.retainedPending!;
  const root = installationRoot(rt);
  if (!root || !samePath(join(root, "cotal-ai"), pending.installation)) {
    if (startup) return;
    throw new CommandFailure("refused", "CONFLICT", `The update recovery record belongs to the Cotal installation at ${pending.installation}. This installation leaves it as it is and changes nothing.`);
  }
  if (rt.version() !== pending.target || !rt.waitForInstalledGeneration) return;
  if (record.execution && rt.recoverExecution?.(record.execution).verifyPublished?.(pending.target) !== true) return;
  let answered: unknown;
  try { answered = await rt.waitForInstalledGeneration(pending.target); }
  catch { return; }
  if (answered !== undefined) return;
  const config = record.snapshot ? updateSnapshotConfig(record) : undefined;
  const release = tryClaimUpdateClosure(FINISH_CLOSURE_WAIT_MS);
  if (!release) return;
  try {
    if (JSON.stringify(readUpdateRecovery()) !== JSON.stringify(record)) return;
    clearUpdateRecovery();
  } finally { release(); }
  recordUpdateCompletion(pending.target, `updated to ${pending.target}; its retained Managers answer`, true);
  rt.out(`Cotal ${pending.target} is installed, its service is running and its retained Managers answer.`);
  reclaimSnapshot(record.snapshot, config);
}

function installationRoot(rt: UpdateRuntime): string | undefined {
  if (rt.executionGlobalRoot) return rt.executionGlobalRoot();
  const prefix = rt.installPrefix();
  const selected = rt.npm(["root", "-g", ...(prefix ? ["--prefix", prefix] : [])]);
  const root = selected.stdout.trim();
  return selected.status === 0 && isAbsolute(root) && !/[\r\n]/.test(root) ? root : undefined;
}

/** The snapshot is no longer referenced once the record is cleared: remove it only where the record placed it. */
function reclaimSnapshot(path: string | undefined, config: string | undefined): void {
  if (!path || !config || dirname(resolve(path)) !== resolve(config) || !basename(path).startsWith(".update-snapshot-")) return;
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isDirectory() && !info.isSymbolicLink()) rmSync(path, { recursive: true, force: true });
}
