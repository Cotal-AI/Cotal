/** The response deadline plus this margin and the broker clock tolerance precedes verification. */
const SPEC_MARGIN_MS = 2_000;

/** The longest delay a Node timer takes. A longer one fires after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Both timing values are required: signed responses need a positive lifetime and clocks can agree. */
export function releaseWindowMs({ responseDeadlineMs, brokerClockToleranceMs }: { responseDeadlineMs: number; brokerClockToleranceMs: number }): number {
  if (!Number.isFinite(responseDeadlineMs) || responseDeadlineMs <= 0)
    throw new Error(`release window: responseDeadlineMs must be a positive finite number of milliseconds, got ${String(responseDeadlineMs)}`);
  if (!Number.isFinite(brokerClockToleranceMs) || brokerClockToleranceMs < 0)
    throw new Error(`release window: brokerClockToleranceMs must be a finite number of milliseconds, zero or more, got ${String(brokerClockToleranceMs)}`);
  const total = responseDeadlineMs + SPEC_MARGIN_MS + brokerClockToleranceMs;
  if (total > MAX_TIMER_MS)
    throw new Error(`release window: responseDeadlineMs and brokerClockToleranceMs make a release window of ${total} ms, longer than a timer can wait`);
  return total;
}
