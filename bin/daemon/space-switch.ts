/** Turning a space on belongs to the request that asked for it. Its own Cancel may take back what that request changed, and nothing else may. */

/** The space stays as it is, and that is known. */
export class SwitchKept extends Error {}
export const changedSince = (): SwitchKept => new SwitchKept("The space was changed after it was turned on, so it stays as it is.");

/** What one request that turns a space on has done so far. */
export interface SwitchOn {
  readonly request: string;
  /** What it hasn't asked the account for yet, it doesn't ask for any more. */
  cancelled: boolean;
  /** The account was asked for it and hasn't refused. */
  asked: boolean;
  /** Ends with the request's turn in the queue, however that went. */
  written: Promise<unknown>;
  /** Takes back what it changed. Unset where the space was on before. */
  takeBack?: () => Promise<void>;
}

/** Right before the account is asked. */
export function askAccount(made: SwitchOn | undefined): void {
  if (!made) return;
  if (made.cancelled) throw new SwitchKept("This was cancelled before the space was turned on.");
  made.asked = true;
}

/** The last request that turned each space on. It is only kept in memory: after a restart nobody can say what else has happened since. */
export class SpaceSwitches {
  private readonly last = new Map<string, SwitchOn>();

  /** Turn the space on or off. A newer switch of it ends what an earlier request could still take back. `turn` answers false where the space's
   *  host keeps no record of this computer, so there is nothing to take back. */
  async run(space: string, request: string | undefined, turn: (made: SwitchOn | undefined) => Promise<boolean>): Promise<boolean> {
    this.last.delete(space);
    const made: SwitchOn | undefined = request === undefined ? undefined : { request, cancelled: false, asked: false, written: Promise.resolve() };
    if (made) this.last.set(space, made);
    const recorded = await turn(made);
    if (!recorded && this.last.get(space) === made) this.last.delete(space);
    return recorded;
  }

  /** Cancel that request. Answers how to take back what it changed, or nothing where it changed nothing and won't any more. */
  async cancel(space: string, request: string): Promise<(() => Promise<void>) | undefined> {
    const made = this.last.get(space);
    if (made?.request !== request) throw changedSince();
    made.cancelled = true;
    if (made.asked) await made.written;
    if (!made.asked) return undefined;
    const { takeBack } = made;
    if (!takeBack) throw new SwitchKept("The space was on before this request, or the account didn't confirm the change. It stays as it is.");
    return async () => {
      if (this.last.get(space) !== made) throw changedSince();
      this.last.delete(space);
      await takeBack();
    };
  }
}
