import type { OpenCode2Context, OpenCode2Event } from "./opencode2-types.js";

/** What one context's event loop asks the takeover. Only the context that owns the seat dispatches events. */
export interface LoopGate {
  owns(): boolean;
  /** The owner's loop saw a `location.shutdown` event. */
  shutdown(ev: OpenCode2Event): void;
  /** The context's event stream ended. */
  ended(): void;
}

export interface TakeoverHooks {
  /** Aborted when the seat stops. */
  signal: AbortSignal;
  /** The seat's directory, once its session root is known. Until then nothing is adopted. */
  directory(): string | undefined;
  /** Register the seat's hooks and tools on a context. */
  register(ctx: OpenCode2Context): Promise<void>;
  /** Run one context's event loop until its stream or `signal` ends. */
  run(ctx: OpenCode2Context, signal: AbortSignal, gate: LoopGate): Promise<void>;
  /** Wait for a promise up to the teardown bound. */
  settle(done: Promise<unknown>, what: string): Promise<unknown>;
  /** End the seat the way the owner's cleanup would. */
  endSeat(): void;
  log(line: string): void;
}

/** What a host reload leaves a seat when OpenCode sets the plugin up again before the old teardown has run. The owner's loop
 *  sees its own location's shutdown event first. A second setup that finds the seat closing, for the same location, is a
 *  replacement and takes the seat over: the agent, the launch and the session stay, and only the hooks and the event loop
 *  move. One setup that arrives before the event waits in a single slot, and the event hands the seat to it. */
export interface Takeover {
  /** Start a context's event loop. */
  start(ctx: OpenCode2Context): void;
  /** A second setup arrives for a seat that is already complete. */
  arrive(ctx: OpenCode2Context): Promise<"adopt" | "park" | "refuse">;
  /** A context's cleanup runs. True when it owned the seat, so the cleanup is the seat's full teardown. */
  leave(ctx: OpenCode2Context): Promise<boolean>;
  /** The loop of the context that owns the seat. */
  owned(): Promise<void>;
}

/** Whether a location is the seat's own. The seat lives in a directory with no workspace, so the same directory under a workspace is another location. */
function isSeatLocation(at: { directory?: unknown; workspaceID?: unknown } | undefined, directory: string | undefined): boolean {
  return directory !== undefined && at?.directory === directory && (at.workspaceID === undefined || at.workspaceID === "");
}

/** Whether an event is the shutdown of the location the seat lives in. */
function isOwnShutdown(ev: OpenCode2Event, directory: string | undefined): boolean {
  return ev.type === "location.shutdown" && isSeatLocation(ev.location, directory);
}

export function createTakeover(first: OpenCode2Context, hooks: TakeoverHooks): Takeover {
  const loops = new Map<OpenCode2Context, { own: AbortController; done: Promise<void> }>();
  let owner = first;
  let closing = false;
  let orphan = false;
  let leaving = false;
  let parked: OpenCode2Context | undefined;

  const drop = (ctx: OpenCode2Context): void => {
    loops.get(ctx)?.own.abort();
    loops.delete(ctx);
  };
  const hand = (ctx: OpenCode2Context, withCleanup: boolean): void => {
    owner = ctx;
    closing = false;
    parked = undefined;
    orphan = !withCleanup;
  };
  /** The seat goes back to the owner that was closing, so its own cleanup ends it. */
  const handBack = (previous: OpenCode2Context, failed: OpenCode2Context, error: Error): void => {
    hooks.log(`seat takeover could not register its hooks: ${error.message}`);
    if (owner !== failed) return;
    owner = previous;
    orphan = false;
    closing = true;
    drop(failed);
  };

  const gateFor = (ctx: OpenCode2Context): LoopGate => ({
    owns: () => owner === ctx,
    ended: () => { if (parked === ctx) parked = undefined; },
    shutdown: (ev) => {
      if (leaving || !isOwnShutdown(ev, hooks.directory())) return;
      const next = parked;
      parked = undefined;
      if (next && isSeatLocation(next.location, hooks.directory())) {
        const previous = owner;
        hand(next, false);
        hooks.register(next).catch((error: Error) => handBack(previous, next, error));
      } else if (orphan) {
        leaving = true;
        hooks.endSeat();
      } else closing = true;
    },
  });

  const start = (ctx: OpenCode2Context): void => {
    const own = new AbortController();
    loops.set(ctx, { own, done: hooks.run(ctx, AbortSignal.any([hooks.signal, own.signal]), gateFor(ctx)) });
  };

  return {
    start,
    async arrive(ctx) {
      if (leaving || !isSeatLocation(ctx.location, hooks.directory())) return "refuse";
      if (!closing) {
        if (parked && parked !== ctx) drop(parked);
        parked = ctx;
        start(ctx);
        return "park";
      }
      const previous = owner;
      hand(ctx, true);
      start(ctx);
      try { await hooks.register(ctx); }
      catch (error) { handBack(previous, ctx, error as Error); throw error; }
      return "adopt";
    },
    async leave(ctx) {
      if (owner === ctx) {
        leaving = true;
        return true;
      }
      const loop = loops.get(ctx);
      drop(ctx);
      if (loop) await hooks.settle(loop.done, "opencode 2.x event loop of a replaced context");
      return false;
    },
    owned: () => loops.get(owner)?.done ?? Promise.resolve(),
  };
}
