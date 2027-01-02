import { linuxUpdateTimeout } from "./update-linux.js";

/** The suffix every automatic update failure that the daemon will retry on its own already carries. */
export const UPDATE_RETRY_SUFFIX = "; retrying automatically";
/** A macOS or Windows hand-off that outlived its limit: the Linux timeout's words with the shared retry suffix. */
export const UPDATE_HANDOFF_TIMEOUT = `${linuxUpdateTimeout}${UPDATE_RETRY_SUFFIX}`;

/** The time the automatic updater may run once it is handed to an OS job, the same as the Linux unit's runtime limit. */
export const UPDATE_HANDOFF_LIMIT_MS = 30 * 60_000;

/** How long the Windows helper allows itself between Task Scheduler starting it and launching the updater. */
export const WINDOWS_HELPER_STARTUP_ALLOWANCE_MS = 2 * 60_000;
/** How long the Windows helper waits for its job to drain once the updater has ended or been given up on. */
export const WINDOWS_HELPER_DRAIN_MS = 20_000;
/** How long the Windows helper waits for the updater itself. With startup and drain it ends a minute
 *  before Task Scheduler's limit, so the helper, not the task's stop, settles the attempt. */
export const WINDOWS_HELPER_UPDATE_LIMIT_MS = UPDATE_HANDOFF_LIMIT_MS - WINDOWS_HELPER_STARTUP_ALLOWANCE_MS - WINDOWS_HELPER_DRAIN_MS - 60_000;
/** What the helper still finishes before: the receipt's deadline less the drain, a minute's margin
 *  and the time Task Scheduler's stop is given after the limit. */
const WINDOWS_HELPER_RESERVE_MS = WINDOWS_HELPER_DRAIN_MS + 60_000 + 8000;

/** How long a helper admitted at `now` may wait for the updater: the time its receipt's deadline
 *  leaves after the drain and a margin, never more than the fixed limit. Undefined when that time
 *  cannot cover them, so the helper launches nothing. A receipt with no deadline keeps the limit. */
export function windowsHelperBudget(deadline: number | undefined, now = Date.now()): number | undefined {
  if (deadline === undefined) return WINDOWS_HELPER_UPDATE_LIMIT_MS;
  const left = deadline - now - WINDOWS_HELPER_RESERVE_MS;
  return left > 0 ? Math.min(left, WINDOWS_HELPER_UPDATE_LIMIT_MS + WINDOWS_HELPER_STARTUP_ALLOWANCE_MS) : undefined;
}

/** The monotonic time by which the helper's updater must have ended, fixed once when its budget is
 *  computed: `monoNow` plus that budget. Every later step measures against this one end. */
export function windowsHelperEnd(deadline: number | undefined, wallNow = Date.now(), monoNow = performance.now()): number | undefined {
  const budget = windowsHelperBudget(deadline, wallNow);
  return budget === undefined ? undefined : monoNow + budget;
}

/** The time left until `end`, or undefined when none is left; the drain and margin are already
 *  outside `end`, so any time left still covers them. */
export function windowsHelperLeft(end: number, monoNow = performance.now()): number | undefined {
  const left = end - monoNow;
  return left > 0 ? left : undefined;
}

/** How long the Windows helper waits for the old service to end before it leaves the next start to the service's own minute timer. */
export const WINDOWS_SERVICE_START_WAIT_MS = 2 * 60_000;
/** The part of that wait which still ends half a minute before the receipt's deadline, so the helper is never stopped in the middle of a start. */
export function windowsServiceStartWait(deadline: number | undefined, now = Date.now()): number {
  return deadline === undefined ? WINDOWS_SERVICE_START_WAIT_MS : Math.max(0, Math.min(WINDOWS_SERVICE_START_WAIT_MS, deadline - now - 30_000));
}

/** Task Scheduler's execution limit for a task that must never be stopped for running long, such as the Manager's. */
export const WINDOWS_TASK_NO_LIMIT = "PT0S";

/** An ISO-8601 duration in whole minutes, the form Task Scheduler records for an execution limit. */
export function windowsTaskLimit(limitMs: number): string {
  if (!Number.isSafeInteger(limitMs) || limitMs <= 0 || limitMs % 60_000 !== 0) throw new Error("a Windows task time limit is a positive whole number of minutes");
  return `PT${limitMs / 60_000}M`;
}

/** The deadline a hand-off receipt records: its job's limit plus the time a stop at that limit takes to be observed. */
export function handoffDeadline(limitMs: number, now = Date.now()): number {
  return now + limitMs + 8000;
}

/** Past the deadline a receipt records; a receipt with no deadline never expires. */
export function handoffExpired(deadline: number | undefined, now = Date.now()): boolean {
  return deadline !== undefined && now > deadline;
}

/** A receipt written before limits existed has neither field and keeps its meaning; one field without the other is invalid. */
export function validHandoffLimit(limitMs: unknown, deadline: unknown): boolean {
  if (limitMs === undefined && deadline === undefined) return true;
  return Number.isSafeInteger(limitMs) && (limitMs as number) > 0 && Number.isSafeInteger(deadline) && (deadline as number) > 0;
}
