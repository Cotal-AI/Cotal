/** Turning a space on belongs to the request that asked for it. Its own Cancel may take back what that request changed, and nothing else may.
 *  The record is only kept in memory: after a restart nobody can say what else has happened since, so nothing is taken back then. */
import { unlessStopped } from "./cancelled.js";

/** The space stays as it is, and that is known. */
export class SwitchKept extends Error {}
export const changedSince = (): SwitchKept => new SwitchKept("The space was changed after it was turned on, so it stays as it is.");

/** Nobody can say here how that request left the space. The account's next list does. */
export class SwitchUnknown extends Error {}

/** The last request that turned a space on. */
export interface SwitchOn {
  readonly request: string;
  /** Aborted by its Cancel. What it hasn't done by then, it doesn't do any more. */
  readonly signal: AbortSignal;
  /** The account was asked for it. */
  asked: boolean;
  /** Takes back what it changed, as long as `still` holds right before that and `limit` hasn't passed. Unset while nobody knows what it changed. */
  takeBack?: (still: () => boolean, limit: AbortSignal) => Promise<void>;
}

/** Right before the account is asked. */
export function askAccount(made: SwitchOn | undefined): void {
  if (!made) return;
  if (made.signal.aborted) throw new SwitchKept("This was cancelled before the space was turned on.");
  made.asked = true;
}

/** How long a Cancel is remembered for a request that comes after it. The service gives a request up long before. */
const REMEMBERED_MS = 10 * 60_000;
const REMEMBERED = 1_000;
/** How long the account has to answer a take-back. A start of the space and everything behind it in the queue wait for that. */
const ANSWER_MS = 5_000;

export class SpaceSwitches {
  private readonly last = new Map<string, { readonly made: SwitchOn; readonly stop: () => void }>();
  /** When each request was cancelled, by its space and its number. */
  private readonly cancelled = new Map<string, number>();

  private wasCancelled(space: string, request: string): boolean {
    const at = this.cancelled.get(`${space}\n${request}`);
    return at !== undefined && performance.now() - at < REMEMBERED_MS;
  }

  private end(space: string): void { this.last.delete(space); }

  /** Something else has just switched the space, in the queue's turn: what a request turned on before that isn't taken back any more. A request
   *  that still waits for its turn switches the space after this, so its Cancel keeps its right. */
  switched(space: string): void { if (this.last.get(space)?.made.asked) this.end(space); }

  /** Turn the space on or off. `turn` answers false where the space's host keeps no record of this computer, so there is nothing to take back. */
  async run(space: string, request: string | undefined, turn: (made: SwitchOn | undefined) => Promise<boolean>): Promise<boolean> {
    if (request !== undefined && this.wasCancelled(space, request)) throw new SwitchKept("This was cancelled before the space was turned on.");
    this.end(space);
    if (request === undefined) return await turn(undefined);
    const stop = new AbortController(), made: SwitchOn = { request, signal: stop.signal, asked: false };
    this.last.set(space, { made, stop: () => { stop.abort(); } });
    const recorded = await turn(made);
    if (!recorded && this.last.get(space)?.made === made) this.end(space);
    return recorded;
  }

  /** Cancel that request. `undo` runs in the queue's turn and gets how to take back what the request changed. It isn't called where the account
   *  wasn't asked yet: then the request changes nothing. */
  async cancel(space: string, request: string, inTurn: (work: () => Promise<void>) => Promise<void>, undo: (takeBack: (still: () => boolean) => Promise<void>) => Promise<void>): Promise<void> {
    const now = performance.now();
    for (const [key, at] of this.cancelled) if (now - at >= REMEMBERED_MS) this.cancelled.delete(key);
    if (this.cancelled.size >= REMEMBERED) throw new SwitchUnknown("Too many requests were cancelled within a few minutes. This one goes on.");
    this.cancelled.set(`${space}\n${request}`, now);
    const last = this.last.get(space), still = () => this.last.get(space) === last;
    if (last?.made.request !== request) throw new SwitchUnknown("This request isn't the last one that turned the space on here, or it hasn't come yet. If it still comes, it changes nothing.");
    const { made } = last;
    last.stop();
    if (!made.asked) return this.end(space);
    await inTurn(async () => {
      if (!still()) throw changedSince();
      try {
        const { takeBack } = made;
        if (!takeBack) throw new SwitchUnknown("The account didn't confirm whether this request turned the space on.");
        const limit = AbortSignal.timeout(ANSWER_MS);
        await undo(free => unlessStopped(takeBack(() => !limit.aborted && still() && free(), limit), limit));
      } catch (error) {
        throw error instanceof SwitchKept || error instanceof SwitchUnknown ? error : new SwitchUnknown("The account didn't confirm that the space is off again.", { cause: error });
      } finally { if (still()) this.end(space); }
    });
  }

  /** What stops a start of the space: the Cancel of the request that turned it on last, or of the request that asks for this start. */
  signal(space: string, request?: string): AbortSignal | undefined {
    return request !== undefined && this.wasCancelled(space, request) ? AbortSignal.abort() : this.last.get(space)?.made.signal;
  }
}
