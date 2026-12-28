import { TimeoutError } from "@nats-io/transport-node";
import type { EndpointFamilyRead, EpIssuanceBarrier } from "@cotal-ai/core";

export function logCredentialHistory({ mode, fromCopy, fromBroker }: EndpointFamilyRead): void {
  const rows = (n: number) => `${n} ${n === 1 ? "row" : "rows"}`;
  const source = mode === "copy" ? `${rows(fromCopy)} from this computer's verified copy, ${fromBroker} new from the broker`
    : `full read, ${rows(fromBroker)} from the broker`;
  console.error(`manager registration: credential history: ${source}`);
}

/** The least time between two progress lines of one step. */
const PROGRESS_INTERVAL_MS = 5_000;

const QUIET_READ_MS = 10_000;
const PACE_KNOWN_MS = 15_000;
const SLOW_REST_MS = 60_000;

/** Runs one read of the retained credential rows. It calls `onSlow` when nothing came for ten seconds, also before the first
 *  row and after the last, when the rest would take more than a minute at the pace so far, or when a request got no answer. */
export async function watchFamilyRead<T>(
  read: (row: (progress: { received: number; expected: number }) => void) => Promise<T> | T,
  onSlow: () => void,
): Promise<T> {
  let heardAt = Date.now(), firstAt = 0, received = 0, expected = 0;
  const timer = setInterval(() => {
    const now = Date.now(), reading = now - firstAt;
    const crawls = received > 0 && reading >= PACE_KNOWN_MS && (expected - received) * reading / received > SLOW_REST_MS;
    if (now - heardAt < QUIET_READ_MS && !crawls) return;
    clearInterval(timer);
    onSlow();
  }, 1_000);
  try {
    return await read(progress => {
      ({ received, expected } = progress);
      heardAt = Date.now();
      firstAt ||= heardAt;
    });
  } catch (error) {
    if (error instanceof TimeoutError) onSlow();
    throw error;
  } finally {
    clearInterval(timer);
  }
}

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
