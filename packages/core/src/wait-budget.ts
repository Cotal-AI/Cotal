/**
 * A wait's budget counted in the time it spent waiting, not in wall-clock time between its start and
 * now. A computer that sleeps, a stopped process or a clock step moves the clock without the waiter
 * waiting; counting only its own pauses keeps a bounded wait from being spent all at once on a wake.
 * No clock's behaviour across a system sleep is relied on: whatever a pause appears to have taken, it
 * is charged at least what it asked for and at most that plus a grace.
 */

/** What one pause costs: the time it measured, but never less than it asked for (a clock that stepped
 *  back) and never more than that plus `graceMs` (a sleep, a stop or a forward step). */
export function sleepCharge(askedMs: number, measuredMs: number, graceMs: number): number {
  return Math.min(Math.max(measuredMs, askedMs), askedMs + graceMs);
}

/** A budget of `waitMs` spent pause by pause, with each pause's grace equal to the poll interval. */
export class WaitBudget {
  private spent = 0;
  constructor(private readonly waitMs: number, private readonly graceMs: number) {}

  /** Milliseconds of waiting left; zero or less when the budget is spent. */
  remaining(): number {
    return this.waitMs - this.spent;
  }

  /** Milliseconds of waiting charged so far. */
  waited(): number {
    return this.spent;
  }

  /** Charge a pause that asked for `askedMs` and ran from `startedAt` to `endedAt` (Date.now values). */
  charge(askedMs: number, startedAt: number, endedAt: number): void {
    this.spent += sleepCharge(askedMs, endedAt - startedAt, this.graceMs);
  }
}

/** A time limit that can be started again from nothing, or ended. */
export interface RunningTimer {
  /** Start the limit again from nothing. Does nothing once it came due or was cleared. */
  refresh(): void;
  /** End the limit; it never comes due. */
  clear(): void;
}

/** The length of one slice of a {@link runningTimer}, and the grace each slice is charged with. */
const SLICE_MS = 1000;

/**
 * Call `onExpire` once `limitMs` of the time this process ran has passed. The limit runs in one-second slices, each charged with
 * {@link sleepCharge} and a grace of one slice, so a sleep or a stop costs at most two seconds of it: a Node timer keeps counting
 * through a macOS system sleep, and a plain one would come due at the wake for a step that was never slow. Awake, it comes due
 * after `limitMs`, as a plain timer would. A `limitMs` of zero or less comes due on the first slice, as a plain timer does; one
 * that is not a finite number is refused with a RangeError before anything is armed.
 *
 * It is a budget of timer callbacks, each capped per slice. It is not processor time and not a wall-clock deadline. A long stall
 * of the event loop in a process that is awake is discounted like a pause. A child process keeps working while only this process
 * is stopped. Do not use it for the expiry of a grant, a credential or a lease: those must end on the clock, slept through or not.
 */
export function runningTimer(limitMs: number, onExpire: () => void): RunningTimer {
  if (!Number.isFinite(limitMs)) throw new RangeError(`a running timer needs a finite limit, not ${limitMs}`);
  let charged = 0, ended = false;
  let slice: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const asked = Math.min(SLICE_MS, limitMs - charged), started = Date.now();
    slice = setTimeout(() => {
      charged += sleepCharge(asked, Date.now() - started, SLICE_MS);
      if (charged < limitMs) return arm();
      ended = true;
      onExpire();
    }, asked);
  };
  arm();
  return {
    refresh() {
      if (ended) return;
      clearTimeout(slice);
      charged = 0;
      arm();
    },
    clear() {
      ended = true;
      clearTimeout(slice);
    },
  };
}
