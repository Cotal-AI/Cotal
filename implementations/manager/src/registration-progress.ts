import type { EpIssuanceBarrier } from "@cotal-ai/core";

/** The least time between two progress lines of one step. */
const PROGRESS_INTERVAL_MS = 5_000;

/** The lines a registration prints while it reads and then revokes the credential rows its instance has kept. The background
 *  service counts them as startup progress (bin/daemon/manager-start-progress.ts), so a slow step is not taken for a hung one. */
export function registrationProgress(): Required<Pick<EpIssuanceBarrier, "onFamilyRead" | "onRevocationProgress">> {
  let readAt = Date.now(), revokedAt = 0;
  return {
    onFamilyRead: ({ received, expected }) => {
      const now = Date.now();
      if (now - readAt < PROGRESS_INTERVAL_MS) return;
      // Rows written during the read are delivered too, so the count can pass the number expected at its start.
      console.error(`manager registration: read ${received} of ${Math.max(received, expected)} retained credential rows`);
      readAt = now;
    },
    onRevocationProgress: ({ revoked, total }) => {
      const now = Date.now();
      if (total > 0 && (revoked === total || now - revokedAt >= PROGRESS_INTERVAL_MS)) {
        console.error(`manager registration: revoked ${revoked} of ${total} superseded credential rows`);
        revokedAt = now;
      }
    },
  };
}
