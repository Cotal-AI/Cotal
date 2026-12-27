/** Turning a space on belongs to the request that asked for it. Its own Cancel may take back what that request changed, and nothing else may.
 *  The one record of that request is here. A Cancel is written down first, also where its request hasn't come yet, and every step that turns
 *  the space on or starts something in it asks this record before it acts. */

/** The space stays as it is, and that is known. */
export class SwitchKept extends Error {}
export const changedSince = (): SwitchKept => new SwitchKept("The space was changed after it was turned on, so it stays as it is.");

/** No request of that name has come here. If it still comes, it changes nothing. */
export class SwitchUnseen extends Error {}

/** What one request that turns a space on has done so far. */
export interface SwitchOn {
  /** Aborted by its Cancel. What it hasn't done by then, it doesn't do any more. */
  readonly signal: AbortSignal;
  readonly cancel: () => void;
  /** The account was asked for it and hasn't refused. */
  asked: boolean;
  /** Ends with the request's turn in the queue, however that went. */
  written: Promise<unknown>;
  /** Takes back what it changed, as long as `still` holds right before that. Unset where the space was on before. */
  takeBack?: (still: () => boolean) => Promise<void>;
}

/** Right before the account is asked. */
export function askAccount(made: SwitchOn | undefined): void {
  if (!made) return;
  if (made.signal.aborted) throw new SwitchKept("This was cancelled before the space was turned on.");
  made.asked = true;
}

/** How many requests are remembered. A request is over long before that many others have come. */
const REMEMBERED = 100;

/** It is only kept in memory: after a restart nobody can say what else has happened since. */
export class SpaceSwitches {
  private readonly requests = new Map<string, SwitchOn>();
  /** The last request that turned each space on, until something else switches the space or its Cancel has ended. */
  private readonly last = new Map<string, SwitchOn>();

  private record(request: string): SwitchOn {
    const stop = new AbortController(), made: SwitchOn = { signal: stop.signal, cancel: () => { stop.abort(); }, asked: false, written: Promise.resolve() };
    for (const oldest of this.requests.keys()) { if (this.requests.size < REMEMBERED) break; this.requests.delete(oldest); }
    this.requests.set(request, made);
    return made;
  }

  /** Turn the space on or off. A newer switch of it ends what an earlier request could still take back. `turn` answers false where the space's
   *  host keeps no record of this computer, so there is nothing to take back. */
  async run(space: string, request: string | undefined, turn: (made: SwitchOn | undefined) => Promise<boolean>): Promise<boolean> {
    const made = request === undefined ? undefined : this.requests.get(request) ?? this.record(request);
    if (made?.signal.aborted) askAccount(made);
    this.last.delete(space);
    if (made) this.last.set(space, made);
    const recorded = await turn(made);
    if (!recorded && this.last.get(space) === made) this.last.delete(space);
    return recorded;
  }

  /** Cancel that request. `undo` gets how to take back what it changed, and isn't called where it changed nothing. That works only while this is
   *  still the last request for the space and what `undo` gives holds, up to the moment the account is asked. */
  async cancel(space: string, request: string, undo: (takeBack: (still: () => boolean) => Promise<void>) => Promise<void>): Promise<void> {
    const seen = this.requests.get(request), made = seen ?? this.record(request), last = () => this.last.get(space) === made;
    made.cancel();
    if (!seen) throw new SwitchUnseen("No request of that name turned the space on here. If it still comes, it changes nothing.");
    if (!last()) throw changedSince();
    try {
      if (made.asked) await made.written;
      if (!made.asked) return;
      const { takeBack } = made;
      if (!takeBack) throw new SwitchKept("The space was on before this request, or the account didn't confirm the change. It stays as it is.");
      await undo(still => takeBack(() => last() && still()));
    } finally { if (last()) this.last.delete(space); }
  }

  /** What stops a start of the space: the Cancel of the request that the start belongs to. That is the one named `request`, or else the last one
   *  that turned the space on. */
  signal(space: string, request?: string): AbortSignal | undefined {
    return ((request === undefined ? undefined : this.requests.get(request)) ?? this.last.get(space))?.signal;
  }
}
