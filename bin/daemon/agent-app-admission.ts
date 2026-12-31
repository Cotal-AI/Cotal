import { closeSync, constants, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { inspectLock } from "@cotal-ai/core";
import { cloudAppChanges, CommandFailure } from "@cotal-ai/workspace";
import { pause, stopIfCancelled } from "./cancelled.js";
import { ensureStateDir, type DaemonPaths } from "./endpoint.js";
import { appOperationJournalExists, appOperationJournalFile, withAppOperationJournal } from "./remote-agent-app-journal.js";

export const APP_CHANGE_RUNNING = "APP_CHANGE_RUNNING";

/** The same app or the service is still being changed. No native code: a remote repair reads a missing one as "still waiting". */
export class AppChangeRunning extends CommandFailure {
  constructor(message = "Wait for the current change to finish, then try again.") { super("refused", "LIFECYCLE_BLOCKED", message); }
}

const SERVICE_CHANGE = "agent-app.lock";
const APP_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The lock of a change, and the one of a request that hands a change to the service. An app's name holds no dot, so neither is another app's. */
const APP_CHANGE = /^agent-app-[a-z0-9][a-z0-9-]{0,63}(?:\.asked)?\.lock$/;
/** A service change takes up to a minute: the service restarts and answers again. */
const SERVICE_CHANGE_WAIT_MS = 60_000;
/** The end of a stopped change of the same app, whose installer is still going away. */
const APP_CHANGE_WAIT_MS = 5_000;

function tryLock(file: string): (() => void) | undefined {
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    if (lockExclusiveNb(fd)) return () => closeSync(fd);
  } catch (error) { closeSync(fd); throw error; }
  closeSync(fd);
  return undefined;
}

async function takeLock(file: string, waitMs: number, signal?: AbortSignal): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    stopIfCancelled(signal);
    const release = tryLock(file);
    if (release) return release;
    if (Date.now() >= deadline) throw new AppChangeRunning();
    await pause(Math.min(100, Math.max(1, deadline - Date.now())), signal);
  }
}

/** A local repair that cannot safely place its lock inside the folder it repairs. */
export async function withPrivateRepairLock<T>(file: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const release = await takeLock(file, SERVICE_CHANGE_WAIT_MS, signal);
  try { return await run(); } finally { release(); }
}

function locked(file: string): boolean {
  const release = tryLock(file);
  release?.();
  return release === undefined;
}

/** Change the background service: one change at a time, across processes. A second one waits for the first. The service's own
 *  startup does not take this lock, since the change that restarts it waits for it while holding the lock. */
export async function withServiceChange<T>(paths: DaemonPaths, run: () => Promise<T>, { signal, waitMs = SERVICE_CHANGE_WAIT_MS }: { signal?: AbortSignal; waitMs?: number } = {}): Promise<T> {
  ensureStateDir(paths);
  const release = await takeLock(join(paths.state, SERVICE_CHANGE), waitMs, signal);
  try { return await run(); } finally { release(); }
}

/** Whether this computer once kept a record of the changes from Cotal Cloud. A list that can't be read counts as one. */
export const hadCloudAppChanges = (): boolean => cloudAppChanges()?.length !== 0;

/** Change one agent app. Changes of different apps run side by side; a second change of the same app is refused. It starts once
 *  no service change runs. A service change that must not end a running app change looks for one with `appChangeRunning` after it
 *  has its own lock, and this looks for a service change after it has its own, so one of the two always sees the other. The lock ends
 *  with its process. An installer that a crashed service left behind does not, so the record of the changes from Cotal Cloud is asked for one. */
export function withAppChange<T>(paths: DaemonPaths, app: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return holdApp(paths, app, "", async () => {
    const file = appOperationJournalFile(paths.state);
    const left = appOperationJournalExists(file) && await withAppOperationJournal(file, hadCloudAppChanges, journal => {
      journal.settleEnded(Date.now(), app);
      return journal.dispatched(app);
    });
    if (left) throw new AppChangeRunning("An earlier change of this app, which Cotal Cloud asked for, may still be running. Wait for it to end, then try again. If it doesn't end, restart this computer.");
    return await run();
  }, signal);
}

/** Hand a change of one app to the service. The service takes the app's lock itself, once the request has reached it. A service change that
 *  begins before that would end the request, so it counts as a running change from here on, under a lock of its own. */
export function withAppRequest<T>(paths: DaemonPaths, app: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return holdApp(paths, app, ".asked", run, signal);
}

async function holdApp<T>(paths: DaemonPaths, app: string, kind: "" | ".asked", run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!APP_NAME.test(app)) throw new Error("invalid agent app name");
  ensureStateDir(paths);
  const release = await takeLock(join(paths.state, `agent-app-${app}${kind}.lock`), APP_CHANGE_WAIT_MS, signal);
  try {
    (await takeLock(join(paths.state, SERVICE_CHANGE), SERVICE_CHANGE_WAIT_MS, signal))();
    return await run();
  } finally { release(); }
}

/** Change the account's PATH: read it, then write it, with no other change of Cotal's in between. */
export async function withPathChange<T>(paths: DaemonPaths, run: () => Promise<T>): Promise<T> {
  ensureStateDir(paths);
  const release = await takeLock(join(paths.state, "account-path.lock"), SERVICE_CHANGE_WAIT_MS);
  try { return await run(); } finally { release(); }
}

/** Whether any agent app is being changed right now, by any process. */
export function appChangeRunning(paths: DaemonPaths): boolean {
  ensureStateDir(paths);
  return readdirSync(paths.state).some(name => APP_CHANGE.test(name) && locked(join(paths.state, name)));
}

/** Whether another process is changing the background service right now. */
export function repairLockHeld(paths: Pick<DaemonPaths, "state">): boolean {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  const held = inspectLock(join(paths.state, "service-repair.lock"));
  return held.state === "active" && held.owner.pid !== process.pid;
}

/** Whether a restart of the service holds its repair lock, which keeps every start out until the restart ends. */
export function serviceRestarting(paths: DaemonPaths): boolean {
  if (process.platform !== "linux") return false;
  const repair = inspectLock(join(paths.state, "service-repair.lock"));
  return repair.state === "active" && repair.owner.label === "service-restart";
}

/** Hold across the native operation so a replacement daemon can answer without starting Managers. */
export function tryServiceAdmission(paths: DaemonPaths): (() => void) | undefined {
  ensureStateDir(paths);
  return serviceRestarting(paths) ? undefined : tryLock(join(paths.state, "service-admission.lock"));
}

/** Whether the service or an agent app is being changed right now. */
export function appMutationBusy(paths: DaemonPaths): boolean {
  ensureStateDir(paths);
  return locked(join(paths.state, SERVICE_CHANGE)) || appChangeRunning(paths);
}
