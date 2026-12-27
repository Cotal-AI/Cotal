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

/** How long a Cancel is remembered for a request that comes after it. The service gives a request up long before. */
const REMEMBERED_MS = 10 * 60_000;
const REMEMBERED = 1_000;
/** How long the account has to answer a take-back. A start of the space and everything behind it in the queue wait for that. */
const ANSWER_MS = 5_000;

export class SpaceSwitches {
  /** For each space the request that asked the account last, as long as nothing else has switched the space since. */
  private readonly last = new Map<string, Entry>();
  /** The requests that haven't asked the account yet. Each of them may still switch its space, or fail before it does. */
  private readonly waiting = new Set<Entry>();
  /** The number of every request that came for a space. A Cancel names its request by that, so it stands for one request only. */
  private readonly used = new Set<string>();
  /** When each request was cancelled, by its space and its number. */
  private readonly cancelled = new Map<string, number>();

  private wasCancelled(space: string, request: string): boolean {
    const at = this.cancelled.get(`${space}\n${request}`);
    return at !== undefined && performance.now() - at < REMEMBERED_MS;
  }

  /** Something else has just switched the space, in the queue's turn: what a request turned on before that isn't taken back any more. */
  switched(space: string): void { this.last.delete(space); }

  /** Turn the space on or off. `turn` answers false where the space's host keeps no record of this computer. The account isn't asked then, so
   *  there is nothing to take back. */
  async run(space: string, request: string | undefined, turn: (made: SwitchOn) => Promise<boolean>): Promise<boolean> {
    if (request !== undefined) {
      if (this.wasCancelled(space, request)) throw cancelledBefore();
      const number = `${space}\n${request}`;
      if (this.used.has(number)) throw new SwitchKept("A request with this number has come before, so this one changes nothing.");
      this.used.add(number);
    }
    const stop = new AbortController();
    const entry: Entry = { space, request, stop: () => { stop.abort(); }, made: { signal: stop.signal, asking: () => {
      if (stop.signal.aborted) throw cancelledBefore();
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
    const now = performance.now();
    for (const [key, at] of this.cancelled) if (now - at >= REMEMBERED_MS) this.cancelled.delete(key);
    if (this.cancelled.size >= REMEMBERED) throw new SwitchUnknown("Too many requests were cancelled within a few minutes. This one goes on.");
    this.cancelled.set(`${space}\n${request}`, now);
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
    return request !== undefined && this.wasCancelled(space, request) ? AbortSignal.abort() : this.last.get(space)?.made.signal;
  }
}
