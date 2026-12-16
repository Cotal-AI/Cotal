import { randomBytes } from "node:crypto";

type CallOptions = { untimed?: true; onSent?: () => void };

/** The part of a worker connection a swap and its recovery read and call. */
interface Recoverable {
  readonly generation: { token: string };
  readonly calls: { call(method: string, args: readonly unknown[], options?: CallOptions): Promise<unknown> };
}

export interface Recovery<P> {
  readonly from: P;
}

export interface RecoveryHost<P> {
  active(): P | undefined;
  closed(): boolean;
  current(): Recovery<P> | undefined;
  setCurrent(recovery: Recovery<P> | undefined): void;
  /** Give the writer to this worker, or take it from every worker. */
  grant(from: P): void;
  revoke(): void;
  onFailedClosed?(): void;
  log(line: string): void;
}

/**
 * The control calls of one swap to the old worker. Each keeps its entry until the worker answers or the
 * channel closes, so a late answer is not dropped, while its caller waits only `ms`, as a timed call did.
 * `owed` says whether the worker was told to pause, which is what the resume undoes.
 */
export function controls<P extends Recoverable>(from: P, ms: number) {
  let paused = false;
  let last: Promise<unknown> | undefined;
  return {
    call(method: string, args: readonly unknown[] = []): Promise<unknown> {
      const answer = from.calls.call(method, args, { untimed: true, onSent: () => { if (method === "quiesce") paused = true; } });
      last = answer.then(() => undefined, () => undefined);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Daemon worker ${method} timed out`)), ms);
        answer.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
      });
    },
    owed: (): boolean => paused,
    outstanding: (): Promise<unknown> | undefined => last,
  };
}

/**
 * Bring the old worker back after a swap that failed, once, and only after the last control call sent to it has
 * been answered. The swap that failed does not wait for this: it returns its own error at once. The recovery
 * ends on the answer, on the old worker's channel closing, or on the owner closing. No call is re-sent and no
 * timer ends the wait, because a worker that has not answered may be in the middle of a request.
 */
export function recover<P extends Recoverable>(host: RecoveryHost<P>, from: P, owed: boolean, outstanding: Promise<unknown> | undefined): void {
  if (!owed) { host.log("daemon: recovery=none reason=not-sent"); return; }
  if (host.active() !== from || host.closed()) return;
  const recovery: Recovery<P> = { from };
  host.setCurrent(recovery);
  from.generation.token = randomBytes(32).toString("hex");
  host.revoke();
  const stale = (): boolean => host.current() !== recovery || host.active() !== from || host.closed();
  const resume = (): void => {
    if (stale()) return;
    // The grant hangs on the resume's own promise: one reaction, with no helper, race or second await between
    // the answer frame and the assignment, so a call the worker makes next in the same chunk meets the writer.
    from.calls.call("resume", [from.generation.token], { untimed: true }).then(
      () => {
        if (stale()) return;
        host.grant(from);
        host.setCurrent(undefined);
      },
      () => {
        if (stale()) return;
        host.revoke();
        host.onFailedClosed?.();
        host.log("daemon: recovery=failed-closed");
      },
    );
  };
  if (outstanding) outstanding.then(resume); else resume();
}
