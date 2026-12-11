import type { EpIssuanceBarrier } from "@cotal-ai/core";

/** How often a long walk reports, at most, besides its last batch. */
const PROGRESS_INTERVAL_MS = 5_000;

/** The registration barrier's progress callbacks as startup lines: `revoked <n> of <total> superseded
 *  credential rows` and `verified eviction for <n> superseded holders` (or keys, with the broker step). The background service reads
 *  each increasing count as startup progress (bin/daemon/manager-start-progress.ts), so a long family
 *  walk is not stopped for silence. A line is printed at most every five seconds, and always for the
 *  last batch. */
export function registrationProgressLines(
  print: (line: string) => void = (line) => console.error(line),
  now: () => number = () => Date.now(),
): Pick<EpIssuanceBarrier, "onRevocationProgress" | "onEvictionProgress"> {
  let revokedAt = 0, verifiedAt = 0;
  return {
    onRevocationProgress: ({ revoked, total }) => {
      if (total === 0 || (revoked !== total && now() - revokedAt < PROGRESS_INTERVAL_MS)) return;
      revokedAt = now();
      print(`manager registration: revoked ${revoked} of ${total} superseded credential rows`);
    },
    onEvictionProgress: ({ verified, total, unit }) => {
      if (total === 0 || (verified !== total && now() - verifiedAt < PROGRESS_INTERVAL_MS)) return;
      verifiedAt = now();
      print(`manager registration: verified eviction for ${verified} superseded ${unit === "keys" ? "keys" : "holders"}`);
    },
  };
}
