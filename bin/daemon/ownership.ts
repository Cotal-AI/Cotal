/** Whether the installed background service started this program: what a stop, an automatic update and a newer installed version ask before they act. */
import { setTimeout as delay } from "node:timers/promises";
import type { DaemonPaths } from "./endpoint.js";
import { observeDaemonOwnedService, type DaemonOwnershipObservation } from "./install.js";
import type { DaemonPeerLifetime } from "./lifetime.js";

type Ownership = DaemonOwnershipObservation["state"];

/**
 * "Unknown" is not a no: while the service moves to another copy of Cotal, or its supervisor doesn't answer, nothing can be read. So it is asked again after a
 * minute and then with growing pauses up to an hour, until the answer is a yes or a no, or `signal` ends it. The wait never keeps the process alive.
 */
export async function askUntilKnown(ask: () => Promise<Ownership>, signal: AbortSignal, pause = 60_000, longest = 3_600_000): Promise<Ownership> {
  for (;;) {
    const answer = await ask().catch((): Ownership => "unknown");
    if (answer !== "unknown" || signal.aborted) return answer;
    try { await delay(pause, undefined, { signal, ref: false }); } catch { return answer; }
    pause = Math.min(pause * 2, longest);
  }
}

export function trackOwnership(paths: DaemonPaths, home: string | undefined, look = observeDaemonOwnedService) {
  let owned = false, pending = process.env.COTAL_DAEMON_NATIVE_SERVICE === "1";
  let provenance = new AbortController();
  const loggedReasons = new Set<string>();
  const observe = async (stopPeer?: DaemonPeerLifetime): Promise<DaemonOwnershipObservation> => {
    const signal = provenance.signal;
    const result = await look(paths, home, signal, stopPeer).catch((): DaemonOwnershipObservation => ({ state: "unknown", reason: "worker-failed" }));
    if (!signal.aborted) pending = result.state === "unknown";
    if (result.state === "owned" && !result.stopPeerOwnsLock) owned = true;
    if (!loggedReasons.has(result.reason)) {
      loggedReasons.add(result.reason);
      process.stderr.write(`daemon: native ownership ${result.state}: ${result.reason}\n`);
    }
    return result;
  };
  let asking: { key: string; result: Promise<DaemonOwnershipObservation> } | undefined;
  const stopAllowed = (peer?: DaemonPeerLifetime): Promise<DaemonOwnershipObservation> => {
    if (owned) return Promise.resolve({ state: "owned", reason: "verified" });
    const key = peer ? `${peer.pid}:${peer.birth}` : "";
    if (asking?.key === key) return asking.result;
    // One stop waits for another's answer.
    if (asking?.key) return asking.result.then(() => stopAllowed(peer));
    // Replace the unfinished startup check, and any look that no stop waits for, rather than stacking two 65-second waits.
    provenance.abort();
    provenance = new AbortController();
    const mine: typeof asking = { key, result: observe(peer).finally(() => { if (asking === mine) asking = undefined; }) };
    asking = mine;
    return mine.result;
  };
  return {
    observe, stopAllowed,
    owned: () => owned,
    /** For automatic updates: only `true` is a yes, and "pending" says that it is being checked. */
    eligible: (): boolean | "pending" => owned || (pending ? "pending" : false),
    abort: () => { provenance.abort(); },
    /** The startup check, whose own answer this returns. An unknown one is asked again, until `signal` ends. */
    start(signal: AbortSignal): Promise<DaemonOwnershipObservation> {
      const startup = observe();
      let first: typeof startup | undefined = startup;
      void askUntilKnown(async () => { const looked = first ?? stopAllowed(); first = undefined; return (await looked).state; }, signal);
      return startup;
    },
  };
}
