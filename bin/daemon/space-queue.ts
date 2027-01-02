/** Every change of this computer's spaces has its turn here, one after the other. The start of an agent host takes a turn for its beginning
 *  only and goes on beside the queue, so a space that takes long to connect holds up no change of another one. */
export class SpaceQueue {
  private queue: Promise<void> = Promise.resolve();
  private readonly running = new Set<Promise<unknown>>();
  /** For each space the start that an account's list wants now, and the row it is for. One that left this map never counts again. */
  private readonly listed = new Map<string, { readonly row: string; readonly counts: () => boolean; readonly begins: Promise<void>; readonly ended: Promise<void> }>();

  /** `ended` is called when a start ends that an account's list has begun. */
  constructor(private readonly ended: () => void) {}

  readonly serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = this.queue.then(work).finally(() => { this.forget(); });
    this.queue = next.then(() => {}, () => {});
    return next;
  };

  /** A start that doesn't count now never counts again, also when its space is on again just as before. Every turn ends with this, also one that
   *  failed. So does taking a space off this computer, which can be on again before its turn ends, and an account that is gone, which takes none. */
  forget(): void { for (const [space, start] of this.listed) if (!start.counts()) this.listed.delete(space); }

  /** Whether a start is under way. */
  busy(): boolean { return this.running.size > 0; }

  /** Once everything that is in the queue now has had its turn, and the starts have ended that are under way then. */
  async settled(): Promise<void> { await this.queue; await Promise.allSettled(this.running); }

  /** Do this in its turn while no start is under way. Where one began before that turn came, it waits for that one too, twice at most:
   *  then a space that is still starting is taken as it is, so that spaces which keep trying can't hold this up for ever. */
  async quiet<T>(work: () => Promise<T>): Promise<T> {
    for (let again = 2; ; again--) {
      await this.settled();
      const done = await this.serial(async () => again > 0 && this.busy() ? undefined : { result: await work() });
      if (done) return done.result;
    }
  }

  /** Count the start until its own work ends, even if the request that began it answers first. */
  track<T>(start: Promise<T>): Promise<T> {
    const gone = () => { this.running.delete(start); };
    this.running.add(start);
    start.then(gone, gone);
    return start;
  }

  /** Begin a start when its turn comes. It says when it has begun: from then on whatever has the next turn finds it, and can end it. */
  start<T>(work: (begun: () => void) => Promise<T>): Promise<T> {
    return this.track((async () => {
      const { result } = await this.serial(async () => {
        let begun = () => {};
        const begins = new Promise<void>(resolve => { begun = resolve; }), result = work(begun);
        await Promise.race([begins, result.then(() => {}, () => {})]);
        return { result };
      });
      return await result;
    })());
  }

  /** Whether the start that an account's list wants for this very row of the space still runs and still counts. */
  starting(space: string, row: string): boolean {
    const start = this.listed.get(space);
    return start?.row === row && start.counts();
  }

  /** The list has another row for the space. What the start for the old one finds from here on counts for nothing. Says when it has ended,
   *  where there was one. */
  drop(space: string): Promise<void> | undefined {
    const ended = this.listed.get(space)?.ended;
    this.listed.delete(space);
    return ended;
  }

  /** Once the start that an account's list wants for this space is under way or has ended. At once where there is none that counts. */
  async begun(space: string): Promise<void> { this.forget(); await this.listed.get(space)?.begins; }

  /** Begin what an account's list wants of a space. `still` says whether this start counts: `counts` holds and did at the end of every turn,
   *  the list has no other row for the space, and no later start has taken its place. `work` asks that after each wait, before it changes
   *  anything, and calls `begun` once the agent host's start is under way. */
  startListed(space: string, row: string, counts: () => boolean, work: (still: () => boolean, begun: () => void) => Promise<void>): void {
    let begun = () => {}, over = () => {};
    const begins = new Promise<void>(resolve => { begun = resolve; }), ended = new Promise<void>(resolve => { over = resolve; });
    const entry = { row, counts, begins, ended };
    this.listed.set(space, entry);
    const still = (): boolean => this.listed.get(space) === entry && counts();
    void this.track(work(still, begun).finally(() => { begun(); if (this.listed.get(space) === entry) this.listed.delete(space); over(); this.ended(); })).catch(() => {});
  }
}
