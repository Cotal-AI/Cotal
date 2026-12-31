/** Turning a space on belongs to the request that asked for it. Its own Cancel may take back what that request changed, and nothing else may.
 *  The record is only kept in memory: after a restart nobody can say what else has happened since, so nothing is taken back then. */
import { unlessStopped } from "./cancelled.js";

/** The space stays as it is, and that is known. */
export class SwitchKept extends Error {}
export const changedSince = (): SwitchKept => new SwitchKept("The space was changed after it was turned on, so it stays as it is.");

/** Nobody can say here how that request left the space. The account's next list does. */
export class SwitchUnknown extends Error {}

/** A request that turns a space on or off. */
export interface SwitchOn {
  /** Aborted by its Cancel. What it hasn't done by then, it doesn't do any more. */
  readonly signal: AbortSignal;
  /** The account is asked for it now. From here on it counts as what switched the space last. */
  readonly asking: () => void;
  /** Takes back what it changed, as long as `still` holds right before that and `limit` hasn't passed. Unset while nobody knows what it changed. */
  takeBack?: (still: () => boolean, limit: AbortSignal) => Promise<void>;
}

/** Right before the account is asked. */
export function askAccount(made: SwitchOn | undefined): void { made?.asking(); }

/** Only a request with a number can be cancelled. It turns the space on. */
interface Entry { readonly space: string; readonly request?: string; readonly made: SwitchOn; readonly stop: () => void }
const cancelledBefore = (): SwitchKept => new SwitchKept("This was cancelled before the space was turned on.");

/** How long the number of a request is remembered. The service gives a request up long before. */
const REMEMBERED_MS = 10 * 60_000;
const REMEMBERED = 1_000;

/** Requests by their space and their number. None is dropped for another one. */
class Remembered {
  private readonly at = new Map<string, number>();

  has(space: string, request: string): boolean {
    const at = this.at.get(`${space}\n${request}`);
    return at !== undefined && performance.now() - at < REMEMBERED_MS;
  }

  /** False where there is no room for it. */
  add(space: string, request: string): boolean {
    const now = performance.now();
    for (const [key, at] of this.at) if (now - at >= REMEMBERED_MS) this.at.delete(key);
    if (!this.has(space, request) && this.at.size >= REMEMBERED) return false;
    this.at.set(`${space}\n${request}`, now);
    return true;
  }
}

/** How long the account has to answer a take-back. A start of the space and everything behind it in the queue wait for that. */
const ANSWER_MS = 5_000;

export class SpaceSwitches {
  /** For each space the request that asked the account last, as long as nothing else has switched the space since. */
  private readonly last = new Map<string, Entry>();
  /** The requests that haven't asked the account yet. Each of them may still switch its space, or fail before it does. */
  private readonly waiting = new Set<Entry>();
  /** The requests that asked the account. A Cancel names its request by the number, so another one can't have the same. */
  private readonly asked = new Remembered();
  private readonly cancelled = new Remembered();

  /** Something else has just switched the space, in the queue's turn: what a request turned on before that isn't taken back any more. */
  switched(space: string): void { this.last.delete(space); }

  /** Turn the space on or off. `turn` answers false where the space's host keeps no record of this computer. The account isn't asked then, so
   *  there is nothing to take back. */
  async run(space: string, request: string | undefined, turn: (made: SwitchOn) => Promise<boolean>): Promise<boolean> {
    if (request !== undefined) {
      const named = (entry: Entry | undefined) => entry?.space === space && entry.request === request;
      if (this.cancelled.has(space, request)) throw cancelledBefore();
      if (this.asked.has(space, request) || [...this.waiting].some(named)) throw new SwitchKept("A request with this number has come before, so this one changes nothing.");
      // From here on the number is this request's. What an older one of that number changed stays.
      if (named(this.last.get(space))) this.last.delete(space);
    }
    const stop = new AbortController();
    const entry: Entry = { space, request, stop: () => { stop.abort(); }, made: { signal: stop.signal, asking: () => {
      if (stop.signal.aborted) throw cancelledBefore();
      if (request !== undefined && !this.asked.add(space, request)) throw new SwitchKept("Too many requests turned a space on within a few minutes. This one changes nothing.");
      this.waiting.delete(entry);
      this.last.set(space, entry);
    } } };
    this.waiting.add(entry);
    try { return await turn(entry.made); }
    finally { this.waiting.delete(entry); }
  }

  /** Cancel that request. While it waits, it changes nothing any more, whatever else was asked for since. Where the account was asked, `undo`
   *  runs in the queue's turn and gets how to take back what the request changed. */
  async cancel(space: string, request: string, inTurn: (work: () => Promise<void>) => Promise<void>, undo: (takeBack: (still: () => boolean) => Promise<void>) => Promise<void>): Promise<void> {
    if (!this.cancelled.add(space, request)) throw new SwitchUnknown("Too many requests were cancelled within a few minutes. This one goes on.");
    const named = (entry: Entry) => entry.space === space && entry.request === request;
    const waited = [...this.waiting].filter(named);
    for (const entry of waited) entry.stop();
    if (waited.length) return;
    const last = this.last.get(space);
    if (!last || !named(last)) throw new SwitchUnknown("This request isn't the last one that turned the space on here, or it hasn't come yet. If it still comes, it changes nothing.");
    last.stop();
    // A request that still waits for its turn is about to switch the space, so this one leaves the space to it.
    const coming = () => [...this.waiting].some(entry => entry.space === space && !entry.made.signal.aborted);
    const still = () => this.last.get(space) === last && !coming();
    await inTurn(async () => {
      try {
        if (!still()) throw changedSince();
        const { takeBack } = last.made;
        if (!takeBack) throw new SwitchUnknown("The account didn't confirm whether this request turned the space on.");
        const limit = AbortSignal.timeout(ANSWER_MS);
        await undo(free => unlessStopped(takeBack(() => !limit.aborted && still() && free(), limit), limit));
      } catch (error) {
        throw error instanceof SwitchKept || error instanceof SwitchUnknown ? error : new SwitchUnknown("The account didn't confirm that the space is off again.", { cause: error });
      } finally { if (this.last.get(space) === last) this.last.delete(space); }
    });
  }

  /** What stops a start of the space: the Cancel of the request that turned it on last, or of the request that asks for this start. */
  signal(space: string, request?: string): AbortSignal | undefined {
    return request !== undefined && this.cancelled.has(space, request) ? AbortSignal.abort() : this.last.get(space)?.made.signal;
  }
}
