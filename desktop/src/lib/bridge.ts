import { DaemonRefusal, requireResult, type Frame, type Request } from "../model.js";
import type { Native } from "./native.js";
import { pause } from "./pause.js";

export type Answer = Record<string, unknown>;
export interface Options {
  readonly signal?: AbortSignal;
  readonly onEvent?: (frame: Frame) => void;
  /** A read nobody waits for. It is kept back while an update is replacing the app. */
  readonly background?: boolean;
}

const UPDATE_WAIT_MS = 30_000;

/** Requests to the background service. Every one runs by itself and can be stopped by itself. */
export class Bridge {
  private id = 0;
  private readonly open = new Set<Promise<unknown>>();
  private held: Promise<void> | undefined;
  constructor(private readonly native: Native) {}

  async request(body: Request, { signal, onEvent, background }: Options = {}): Promise<Answer> {
    while (background && this.held) await this.held;
    signal?.throwIfAborted();
    const id = ++this.id;
    let ended = false;
    // The app may not have taken the request in yet when it is stopped, so ask until it has.
    const stop = async () => {
      while (!ended && !await this.native.invoke<boolean>("cancel_request", { id }).catch(() => true)) await pause(100);
    };
    const onAbort = () => void stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    const answer = this.native.invoke<Frame>("daemon_request", { request: body, id, onEvent: this.native.channel<Frame>(frame => onEvent?.(frame)) });
    // The update itself ends a watch, so it is never waited for.
    if (body.op !== "status-watch") {
      this.open.add(answer);
      const settled = () => { this.open.delete(answer); };
      void answer.then(settled, settled);
    }
    try { return requireResult(await answer); }
    finally { ended = true; signal?.removeEventListener("abort", onAbort); }
  }

  /** Before an update replaces the app: keep background reads back and give what is running a moment to finish. */
  async quiet(): Promise<() => void> {
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    this.held = held;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.open]), new Promise(resolve => { timer = setTimeout(resolve, UPDATE_WAIT_MS); })]);
    clearTimeout(timer);
    return () => { if (this.held === held) this.held = undefined; release(); };
  }
}

/** The code a refusal carries: the background service's own where it gave one. */
export function codeOf(error: unknown): string | undefined {
  return error instanceof DaemonRefusal ? error.native ?? error.code : undefined;
}

/** A request the running background service is too old to know. */
export function unknownToService(error: unknown): boolean {
  return error instanceof DaemonRefusal && ["UNKNOWN_OP", "UNKNOWN_FIELD", "VERSION_MISMATCH"].includes(error.code);
}
