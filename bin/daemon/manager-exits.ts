import type { ManagerStartFailureCode } from "./manager-start-failure.js";

/** The exits of one hosted Manager at start since it last answered, and the typed reason they all
 *  share. `code` is absent as soon as two of them differ, so a reason is never reported for an exit
 *  it does not belong to. */
export interface ExitRun {
  readonly count: number;
  readonly code?: ManagerStartFailureCode;
}

export function nextExitRun(run: ExitRun | undefined, code: ManagerStartFailureCode): ExitRun {
  if (!run) return { count: 1, code };
  return { count: run.count + 1, ...(run.code === code ? { code } : {}) };
}
