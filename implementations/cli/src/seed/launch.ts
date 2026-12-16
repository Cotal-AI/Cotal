import { writeSync } from "node:fs";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { seedDir } from "./paths.js";
import { reconcileSeededConnectors, seedStoreMoved } from "./reconcile.js";

/** `up` and `backup restore` defer connector reconciliation to startup, so refusals before launch
 *  leave the operator-global store as they found it. */
let deferred: { localLaunch?: (after?: { selected?: string }) => boolean } | undefined;
let moveReported = false;
let selectedRoot: string | undefined;

/** `up` records the `--root` it changed into and verified, for the seed it runs once it has returned
 *  to the invoking folder. */
export function noteSelectedUpRoot(root: string): void {
  selectedRoot = root;
}

/** Called by the dispatcher in place of the boot-gate reconcile for startup commands. `localLaunch`
 *  says whether this run starts a local stack that may use connectors already reconciled beside
 *  another installation's interrupted update, as a local `spawn --detach` may. */
export function deferSeedToLaunch(localLaunch?: (after?: { selected?: string }) => boolean): void {
  deferred = { localLaunch };
}

/** Reconcile the deferred seed once, before the first process this run starts. A no-op for every
 *  command the dispatcher already seeded. Once it moved the store, a run that then exits non-zero
 *  says so, also on the routes that print their own failure and exit. `returned` marks the call `up`
 *  makes after it has returned to the invoking folder, which decides from the root `up` recorded. */
export async function seedBeforeLaunch(returned = false): Promise<void> {
  if (!deferred) return;
  const { localLaunch } = deferred;
  deferred = undefined;
  try {
    await reconcileSeededConnectors(false, false, localLaunch && (() => localLaunch(returned ? { selected: selectedRoot } : undefined)));
  } catch (error) {
    throw new CommandFailure("failed", "OPERATION_FAILED", `the connector seed failed, so up started no further process: ${(error as Error).message}`, {
      cause: error,
      ...(isCommandFailure(error) && error.remedy ? { remedy: error.remedy } : {}),
    });
  }
  if (seedStoreMoved()) process.once("exit", (code) => {
    const note = code === 0 ? undefined : seedMoveNote();
    if (note) writeSync(2, `  ${note}\n`);
  });
}

/** The sentence a failed `up` adds once its seed moved the store, or undefined when it moved none or
 *  the sentence was already given. */
export function seedMoveNote(): string | undefined {
  const moved = seedStoreMoved();
  if (!moved || moveReported) return undefined;
  moveReported = true;
  return `the connector seed store ${seedDir()} had already moved to generation ${moved.to}${moved.from === undefined ? "" : ` from ${moved.from}`}`;
}
