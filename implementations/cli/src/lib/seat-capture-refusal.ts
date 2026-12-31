/**
 * A refusal to capture one seat's checkpoint, with the reason as a closed word.
 *
 * The capture runs after the cut is committed, so a caller turns a refusal into the cut's own outcome and reads `reason` to know which cause it is. The message is the sentence a person reads.
 * Nothing else throws this class: a failure the capture did not classify stays an ordinary error.
 */
export const SEAT_CAPTURE_REFUSAL_REASONS = [
  "folder-absent",
  "folder-unreadable",
  "folder-not-a-directory",
  "git-missing",
  "git-not-run",
  "git-not-read",
  "git-entry-unreadable",
  "destination-not-a-folder",
  "destination-seat-missing",
  "destination-entry-unretained",
  "destination-record-unreadable",
  "destination-record-foreign",
] as const;

export type SeatCaptureRefusalReason = (typeof SEAT_CAPTURE_REFUSAL_REASONS)[number];

export class SeatCaptureRefusal extends Error {
  constructor(readonly reason: SeatCaptureRefusalReason, message: string) {
    super(message);
    this.name = "SeatCaptureRefusal";
  }
}
