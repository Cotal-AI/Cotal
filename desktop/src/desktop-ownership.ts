/** Keep the latest completed ownership observation for this window. A failed or superseded read
 * cannot replace the warning it shows, and daemon status replies never supply it. Only the current
 * read publishes, after it is no longer pending: `changed` when the warning flips, then `settled`.
 * An inspection is the same read without `settled`, so a person's check starts nothing by itself. `valid` runs for every current
 * read that answers this copy, no record or another copy, also when the warning does not flip. */
export function desktopOwnershipReader(read: () => Promise<Record<string, unknown>>, changed: () => void, settled: () => void = () => {},
  valid: () => void = () => {}) {
  let generation = 0;
  let anotherInstallation: boolean | undefined;
  /** How the latest current read ended: this copy runs the service (an explicit same-installation or
   *  not-recorded answer), another copy does, or the read failed or answered something unreadable. */
  let outcome: "confirmed" | "other" | "unknown" | undefined;
  let pending = false;
  /** Checks waiting for the read that is out: the current read wakes them when it ends, so a superseded read never holds them. */
  let waiting: (() => void)[] = [];
  let retried = false;
  async function refresh(observeOnly = false): Promise<void> {
    const current = ++generation;
    pending = true;
    let answered = false, flipped = false;
    try {
      const result = await read().catch(() => undefined);
      if (current !== generation) return;
      const state = (result?.ownership as { state?: unknown } | undefined)?.state;
      outcome = state === "same-installation" || state === "not-recorded" ? "confirmed" : state === "another-installation" ? "other" : "unknown";
      answered = true;
      if (outcome === "unknown") return;
      retried = false;
      const other = outcome === "other";
      if (anotherInstallation !== other) { anotherInstallation = other; flipped = true; }
    } finally {
      if (current === generation) {
        pending = false;
        // Waiting checks are released before the calls below, so none of them can keep a check waiting; their continuations still
        // run after these calls, so they read the answer as published.
        const woken = waiting; waiting = [];
        for (const wake of woken) wake();
        if (flipped) changed();
        if (answered && outcome !== "unknown") valid();
        if (answered && !observeOnly) settled();
      }
    }
  }
  /** Whether a settled answer says this copy runs the service. After a failed or unreadable answer, `retry`
   *  reads once more, and not again until a read answers. */
  function confirmed(retry: boolean): boolean {
    if (pending) return false;
    if (outcome === "unknown" && retry && !retried) { retried = true; void refresh(); }
    return outcome === "confirmed";
  }
  /** Wait until no read is out, without starting one: the current read's end wakes it, whichever read that turns out to be. */
  function latest(): Promise<void> {
    return pending ? new Promise(resolve => { waiting.push(resolve); }) : Promise.resolve();
  }
  return Object.assign(() => refresh(), {
    anotherInstallation: () => anotherInstallation, confirmed, pending: () => pending,
    /** Read ownership to show what is true now, without the follow-up a settled answer starts. */
    inspect: () => refresh(true),
    latest,
    /** Whether the latest finished read was failed or unreadable. */
    unknown: () => !pending && outcome === "unknown",
  });
}
