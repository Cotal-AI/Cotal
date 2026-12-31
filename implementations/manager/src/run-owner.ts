/** Which Manager has a run that is recorded `running`, as another one sees it when it starts. */
import type { ManagerLeaseInfo } from "@cotal-ai/core";

/** How long a run is left alone when another Manager started it and no live one has it. A live Manager writes its
 *  liveness row again within seconds of a broker restart, and a restarted one takes back its own runs at boot. */
export const ORPHAN_WAIT_MS = 60_000;

/**
 * `elsewhere`: another live Manager drives the run, or started it and is live again. `own`: this Manager started it and
 * nobody else has it. `orphan`: another Manager started it, and no live one has it.
 *
 * `holder` is the run's recorded holder. Its first part names the Manager process that drives the run, as the
 * `holder` of that process's liveness row does, and a restarted Manager has a new one.
 */
export function runOwner(run: { startedOn: string; holder: string }, own: string, live: readonly ManagerLeaseInfo[]): "own" | "elsewhere" | "orphan" {
  if (live.some((m) => m.instanceId !== own && (m.instanceId === run.startedOn || run.holder.startsWith(`${m.holder}.`)))) return "elsewhere";
  return run.startedOn === own ? "own" : "orphan";
}
