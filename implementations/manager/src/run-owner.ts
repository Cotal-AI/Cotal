/** Which Manager has a run that is recorded `running`, as another one sees it when it starts. */
import type { ManagerLeaseInfo } from "@cotal-ai/core";

/** How long a run is left alone when another Manager started it and no live one drives it. A live Manager writes its
 *  liveness row again within seconds of a broker restart, and a restarted one takes back its own runs at boot. */
export const ORPHAN_WAIT_MS = 60_000;

/**
 * `elsewhere`: another live Manager drives the run. `own`: this Manager started it and no other live one drives it.
 * `orphan`: another Manager started it, and no live one drives it. That the starter is live decides nothing: it looks
 * at its runs once, at its own start, and leaves one that another Manager drives by then. When that one goes away,
 * nobody else would look again.
 *
 * `holder` is the run's recorded holder. Its first part names the Manager process that drives the run, as the
 * `holder` of that process's liveness row does, and a restarted Manager has a new one.
 */
export function runOwner(run: { startedOn: string; holder: string }, own: string, live: readonly ManagerLeaseInfo[]): "own" | "elsewhere" | "orphan" {
  if (live.some((m) => m.instanceId !== own && run.holder.startsWith(`${m.holder}.`))) return "elsewhere";
  return run.startedOn === own ? "own" : "orphan";
}
