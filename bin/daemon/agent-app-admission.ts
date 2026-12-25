import { closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { inspectLock } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";
import { ensureStateDir, type DaemonPaths } from "./endpoint.js";

export const APP_CHANGE_RUNNING = "APP_CHANGE_RUNNING";

/** Another change holds the agent-app gate. No native code: a remote repair reads a missing one as "still waiting". */
export class AppChangeRunning extends CommandFailure {
  constructor() { super("refused", "LIFECYCLE_BLOCKED", "Wait for the current change to finish, then try again."); }
}

/** Serialize app changes and desktop service handoff across processes. Startup itself does not
 * take this lock, since the handoff caller waits for a ready service while holding it. */
export async function withAppMutation<T>(paths: DaemonPaths, run: () => Promise<T>): Promise<T> {
  ensureStateDir(paths);
  const fd = openSync(join(paths.state, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    if (!lockExclusiveNb(fd)) throw new AppChangeRunning();
    return await run();
  } finally { closeSync(fd); }
}

/** Whether another process is changing the background service right now. */
export function repairLockHeld(paths: Pick<DaemonPaths, "state">): boolean {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  const held = inspectLock(join(paths.state, "service-repair.lock"));
  return held.state === "active" && held.owner.pid !== process.pid;
}

/** Hold across the native operation so a replacement daemon can answer without starting Managers. */
export function tryServiceAdmission(paths: DaemonPaths): (() => void) | undefined {
  ensureStateDir(paths);
  if (process.platform === "linux") {
    const repair = inspectLock(join(paths.state, "service-repair.lock"));
    if (repair.state === "active" && repair.owner.label === "service-restart") return undefined;
  }
  const fd = openSync(join(paths.state, "service-admission.lock"), constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    if (lockExclusiveNb(fd)) return () => closeSync(fd);
  } catch (error) { closeSync(fd); throw error; }
  closeSync(fd);
  return undefined;
}

/** Whether another change holds the agent-app admission gate right now. Takes and releases it at once. */
export function appMutationBusy(paths: DaemonPaths): boolean {
  ensureStateDir(paths);
  const fd = openSync(join(paths.state, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try { return !lockExclusiveNb(fd); } finally { closeSync(fd); }
}
