/**
 * What a refused lifecycle request is told while a background service holds this Manager for `reason`, or undefined
 * for a hold with no reason this Manager knows, which keeps the refusal every other hold gives.
 *
 * The only reason is `update`: setup replaces the service's files, or Repair moves the service to another copy. This
 * Manager and its seats keep running, and the next service releases the hold when it adopts them. The hold can outlast
 * the work itself, so its refusal says what to run then: the installer after an update, and Repair after a move. Repair
 * only shows a plan until it is applied. The plan is for finishing the move or going back to the service from before, and
 * it can end without either. An older service sends no reason, and an older Manager unit drops it.
 */
export function serviceHoldRefusal(reason: unknown): string | undefined {
  return reason === "update" ? "Cotal is being updated or moved on this computer. New agents can start once that finishes. If an update stopped partway, run the Cotal installer again. If a move stopped partway, run `cotal daemon repair` and apply the plan it shows." : undefined;
}
