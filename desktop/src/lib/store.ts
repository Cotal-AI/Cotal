/** State kept outside React, so everything except drawing runs, and is tested, without a window. */
export class Store<T extends object> {
  private readonly listeners = new Set<() => void>();
  constructor(private state: T) {}

  readonly get = (): T => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  set(patch: Partial<T>): void {
    if ((Object.keys(patch) as (keyof T)[]).every(key => Object.is(patch[key], this.state[key]))) return;
    this.state = { ...this.state, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
