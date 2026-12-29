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
/** Reads that the update itself ends: a watch, and the plain list of agent apps. Waiting for one would only hold the update up. */
const endedByUpdate = (body: Request): boolean => body.op === "status-watch" || body.op === "agent-apps" && body.refresh !== true;

const READS: ReadonlySet<string> = new Set(["about", "full-access", "log", "logout-review", "repair-plan", "service", "service-disconnect-review", "status", "status-watch", "update-latest", "update-policy", "update-release"]);
/** Whether a request that this window sends leaves everything as it was. The app sorts these the same way (`changes_nothing` in lib.rs). */
const changesNothing = ({ op, refresh, choice, auto, notify, check }: Request): boolean =>
  op === "agent-apps" || op === "spaces" ? refresh !== true : op === "agent-app-sign-out" ? check === true : READS.has(op) && choice === undefined && auto === undefined && notify === undefined;

/** Requests to the background service. Every one runs by itself and can be stopped by itself. */
export class Bridge {
  private id = 0;
  private readonly open = new Set<Promise<unknown>>();
  private held: Promise<void> | undefined;
  constructor(private readonly native: Native) {}

  /** After Cancel a read is over, also when its answer was on the way already. A change still tells how it ended. */
  async request(body: Request, { signal, onEvent, background }: Options = {}): Promise<Answer> {
    while (background && this.held) await this.held;
    const answered = this.numbered(signal, id => {
      const answer = this.native.invoke<Frame>("daemon_request", { request: body, id, onEvent: this.native.channel<Frame>(frame => onEvent?.(frame)) });
      if (!endedByUpdate(body)) {
        this.open.add(answer);
        const settled = () => { this.open.delete(answer); };
        void answer.then(settled, settled);
      }
      return answer;
    });
    return signal && changesNothing(body) ? answered.finally(() => signal.throwIfAborted()) : answered;
  }

  /** A command of the app itself that answers like the service does, and is stopped like a request to it. */
  command(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Answer> {
    return this.numbered(signal, id => this.native.invoke<Frame>(name, { ...args, id }));
  }

  /** Sends something under a number of its own, which names it when the person stops it. */
  private async numbered(signal: AbortSignal | undefined, send: (id: number) => Promise<Frame>): Promise<Answer> {
    signal?.throwIfAborted();
    const id = ++this.id;
    let ended = false;
    // The app may not have taken it in yet when it is stopped, so ask until it has.
    const stop = async () => {
      while (!ended && !await this.native.invoke<boolean>("cancel_request", { id }).catch(() => true)) await pause(100);
    };
    const onAbort = () => void stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    try { return requireResult(await send(id).catch(error => { throw unseen(error); })); }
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

const UNSEEN = "OPERATION_UNKNOWN: ";
/** The app lost sight of a request that could change something before it ended. It says so in front of its own words. */
function unseen(error: unknown): unknown {
  const text = error instanceof Error ? error.message : error;
  return typeof text === "string" && text.startsWith(UNSEEN) ? new DaemonRefusal("OPERATION_UNKNOWN", "Cotal lost sight of it before it ended.", undefined, undefined, { output: text.slice(UNSEEN.length) }) : error;
}

/** The code a refusal carries: the background service's own where it gave one. */
export function codeOf(error: unknown): string | undefined {
  return error instanceof DaemonRefusal ? error.native ?? error.code : undefined;
}

/** Nobody saw how it ended, so where things stand has to be read before anything is done again. A code of the service's own beside it
 *  says what it knows, and doesn't make the end any surer. */
export const uncertain = (error: unknown): boolean => error instanceof DaemonRefusal && (error.code === "OPERATION_UNKNOWN" || error.native === "OPERATION_UNKNOWN");

/** A request the running background service is too old to know. */
export function unknownToService(error: unknown): boolean {
  return error instanceof DaemonRefusal && ["UNKNOWN_OP", "UNKNOWN_FIELD", "VERSION_MISMATCH"].includes(error.code);
}
