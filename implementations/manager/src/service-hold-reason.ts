/**
 * What a refused lifecycle request is told while a background service holds this Manager for `reason`, or undefined
 * for a hold with no reason this Manager knows, which keeps the refusal every other hold gives.
 *
 * The only reason is an update: the service that set out to replace itself keeps this Manager and its seats running,
 * and the next service releases the hold when it adopts them. The hold can outlast the update itself, so its refusal
 * says how to end it. An older service sends no reason, and an older Manager unit drops it.
 */
export function serviceHoldRefusal(reason: unknown): string | undefined {
  return reason === "update" ? "A Cotal update didn't finish. Run the Cotal installer again; new agents can start once it finishes." : undefined;
}
