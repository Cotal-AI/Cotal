/** Every change of this computer's spaces has its turn here, one after the other. The start of an agent host takes a turn for its beginning
 *  only and goes on beside the queue, so a space that takes long to connect holds up no change of another one. */
export class SpaceQueue {
  private queue: Promise<void> = Promise.resolve();
  private readonly running = new Set<Promise<unknown>>();
  /** For each space the last start that an account's list wants: whether it still counts, and when it is under way or has ended. */
  private readonly listed = new Map<string, { readonly still: () => boolean; readonly begins: Promise<void> }>();

  /** `ended` is called when a start ends that an account's list has begun. */
  constructor(private readonly ended: () => void) {}

  readonly serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = this.queue.then(work);
    this.queue = next.then(() => {}, () => {});
    return next;
  };

  /** Whether a start is under way. */
  busy(): boolean { return this.running.size > 0; }

  /** Once everything that is in the queue now has had its turn, and the starts have ended that are under way then. */
  async settled(): Promise<void> { await this.queue; await Promise.allSettled(this.running); }

  private track<T>(start: Promise<T>): Promise<T> {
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

  /** Whether the start that an account's list wants for this space still runs and still counts. */
  starting(space: string): boolean { return this.listed.get(space)?.still() === true; }

  /** Once the start that an account's list wants for this space is under way or has ended. At once where there is none. */
  async begun(space: string): Promise<void> { await this.listed.get(space)?.begins; }

  /** Begin what an account's list wants of a space. `still` says whether this is the last such start of the space and `counts` holds.
   *  `work` asks it after each wait, before it changes anything, and calls `begun` once the agent host's start is under way. */
  startListed(space: string, counts: () => boolean, work: (still: () => boolean, begun: () => void) => Promise<void>): void {
    let begun = () => {};
    const begins = new Promise<void>(resolve => { begun = resolve; });
    const entry = { still: (): boolean => this.listed.get(space) === entry && counts(), begins };
    this.listed.set(space, entry);
    void this.track(work(entry.still, begun).finally(() => { begun(); if (this.listed.get(space) === entry) this.listed.delete(space); this.ended(); })).catch(() => {});
  }
}
