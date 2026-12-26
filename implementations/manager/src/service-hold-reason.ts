/**
 * What a refused lifecycle request is told while a background service holds this Manager for `reason`, or undefined
 * for a hold with no reason this Manager knows, which keeps the refusal every other hold gives.
 *
 * The only reason is `update`: setup replaces the service's files, or Repair moves the service to another copy. This
 * Manager and its seats keep running, and the next service releases the hold when it adopts them. The hold can outlast
 * the work itself, so its refusal says what to run then: the installer after an update, whose unfinished work only it can
 * read, and Repair after a move. Repair only shows a plan until it is applied, and the plan either finishes the move or
 * puts the service from before back. An older service sends no reason, and an older Manager unit drops it.
 */
export function serviceHoldRefusal(reason: unknown): string | undefined {
  return reason === "update" ? "Cotal is being updated or moved on this computer. New agents can start once that finishes. If an update stopped partway, run the Cotal installer again. If a move stopped partway, run `cotal daemon repair` and apply the plan it shows." : undefined;
}
