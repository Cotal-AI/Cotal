/** A step of a staged update that the updating process stopped itself when the step's time limit came. The
 *  reason is the step's fixed words; the message can carry values and is never read for telemetry. */
export class UpdateStepTimeout extends Error {
  constructor(message: string, readonly reason: "entry verification timed out" | "target pre-install checks timed out") {
    super(message);
  }
}

const notes = new WeakMap<object, { reason?: string }>();

/** Print a failure line and name its fixed reason for this update run, where the update decided to fail. The
 *  first reason of a run wins, and an rt with no open run keeps nothing. */
export function failUpdate(rt: { err(line: string): void }, reason: string, line: string): void {
  const own = notes.get(rt);
  if (own && own.reason === undefined) own.reason = reason;
  rt.err(line);
}

/** The reason of a refused staged pre-install check: a subtype only from the parent's own typed timeout. */
export function stagedRefusalReason(error: unknown): string {
  if (!(error instanceof UpdateStepTimeout)) return "staged pre-install check refused";
  return error.reason === "entry verification timed out"
    ? "staged pre-install check refused: entry verification timed out"
    : "staged pre-install check refused: target pre-install checks timed out";
}

/** Open one update run's notes on `rt`. The returned function closes the run, restores any outer run on the
 *  same object, and returns this run's reason. */
export function openUpdateFailureNotes(rt: object): () => string | undefined {
  const outer = notes.get(rt), own: { reason?: string } = {};
  notes.set(rt, own);
  return () => {
    if (outer) notes.set(rt, outer);
    else notes.delete(rt);
    return own.reason;
  };
}
