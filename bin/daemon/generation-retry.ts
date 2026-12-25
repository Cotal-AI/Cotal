import type { HostedManagerChildren } from "./manager-children.js";
import type { ManagerChild } from "./manager-unit.js";

type Retry = { abort: () => Promise<void>; ended: () => void };
type Kept = { attemptId: string; space: string; failures: number; dueAt: number; asking: boolean; retry?: Retry };

/** Rollbacks a hosted Manager did not confirm. Each is asked again on its own backoff, outside the
 *  health check and the pending gate, one request at a time, and is bound to its Manager occurrence and
 *  attempt id: an answer clears only the entry it names. Attempts the health check or the idle mover
 *  made are local: they hold their own Manager and do not count as a service-wide transition. */
export function generationRetries(attempts: Map<ManagerChild, string>, generationCall: HostedManagerChildren["generationCall"],
  queue: (operation: () => Promise<void>) => Promise<void>, spaceOf: (child: ManagerChild) => string | undefined, describe: (error: unknown) => string, settled: () => void) {
  const kept = new Map<ManagerChild, Kept>();
  const local = new Set<string>();
  const backoff = (failures: number) => Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
  /** Ends the exact attempt. `confirmed` is false when the Manager exited rather than answered. */
  const settle = (child: ManagerChild, attemptId: string, confirmed = true) => {
    if (attempts.get(child) === attemptId) attempts.delete(child);
    const entry = kept.get(child);
    if (entry?.attemptId !== attemptId) return;
    kept.delete(child);
    entry.retry?.ended();
    if (confirmed) console.log(`machine daemon: the hosted Manager for ${entry.space} confirmed the rollback`);
  };
  const ask = (child: ManagerChild, entry: Kept) => {
    entry.asking = true;
    // Queued with the restart preparation and rollback, so a retry never overlaps another owner's step.
    void queue(async () => {
      if (kept.get(child) !== entry) return;
      // The entry ended another way (its Manager exited, or a newer attempt replaced it): only this entry is dropped.
      if (attempts.get(child) !== entry.attemptId) { settle(child, entry.attemptId, false); settled(); return; }
      try {
        if (entry.retry) await entry.retry.abort();
        else await generationCall(child, entry.attemptId, "abort");
        settle(child, entry.attemptId);
        settled();
      } catch { entry.dueAt = Date.now() + backoff(++entry.failures); }
    }).finally(() => { entry.asking = false; });
  };
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [child, entry] of kept) if (!entry.asking && now >= entry.dueAt) ask(child, entry);
  }, 1000);
  timer.unref();
  const keep = (child: ManagerChild, attemptId: string, error?: unknown, retry?: Retry) => {
    const space = spaceOf(child);
    if (space === undefined || attempts.get(child) !== attemptId || kept.get(child)?.attemptId === attemptId) return;
    kept.set(child, { attemptId, space, failures: 0, dueAt: Date.now() + backoff(0), asking: false, retry });
    console.log(`machine daemon: the hosted Manager for ${space} did not confirm a rollback${error === undefined ? "" : ` (${describe(error)})`}; the background service asks it again`);
  };
  return {
    settle,
    keep,
    local: (attemptId: string) => { local.add(attemptId); },
    /** An update that takes over a local attempt id makes it part of its service-wide transition. */
    shared: (attemptId: string) => { local.delete(attemptId); },
    /** Once no owner of the service-wide transition is alive, its kept attempts hold only their own Manager. */
    release: () => { for (const attemptId of attempts.values()) local.add(attemptId); },
    serviceWide: (): boolean => {
      const current = new Set(attempts.values());
      for (const attemptId of local) if (!current.has(attemptId)) local.delete(attemptId);
      return [...current].some(attemptId => !local.has(attemptId));
    },
    close: () => clearInterval(timer),
  };
}

export type GenerationRetries = ReturnType<typeof generationRetries>;
