import { DaemonRefusal } from "../model";
import { uncertain } from "./bridge";
import { Store } from "./store";

export type Page = "home" | "apps" | "settings";

/** One thing the person started. It belongs to what it changes, so it never blocks anything else. */
export interface Operation {
  readonly key: string;
  /** This run and no other: the next one on the same row gets another id. */
  readonly id: number;
  readonly label: string;
  /** What to call it when it fails. */
  readonly failure: string;
  readonly state: "running" | "stopping" | "failed";
  readonly startedAt: number;
  readonly line?: string;
  readonly percent?: number;
  /** How the person gets out of it. `cancel` stops it. `leave` stops waiting for a change that goes on by itself. */
  readonly way: "cancel" | "leave";
  /** Where it takes the switch on its row. */
  readonly turns?: "on" | "off";
  /** This start was asked to try getting an agent app ready again. */
  readonly retriesApps?: true;
  /** It only reads how things stand. */
  readonly look?: true;
  readonly error?: unknown;
  /** Nobody saw how something ended here, and no look has told since. */
  readonly unseen?: true;
}

export interface Handle {
  readonly signal: AbortSignal;
  /** Whether it is still what runs here. Once the person stopped waiting or decided on something else, its end asks them nothing. */
  readonly live: () => boolean;
  /** `state` says that it goes on although it was told to stop, because the stop came too late. */
  update(patch: Pick<Partial<Operation>, "label" | "line" | "percent" | "way"> & { state?: "running" }): void;
}

/** `again` is what the button on the failure does where doing the same at once would be wrong. `look` only reads how things stand after a
 *  failure, so a look that fails or is stopped settles nothing about it. */
export interface Start { label: string; failure: string; way?: "leave"; turns?: "on" | "off"; again?: (error: unknown) => void; look?: true; retriesApps?: true }

/** How long the same words are gone before they are said again. */
export const GONE_MS = 1_000;

/** Runs what the person starts: one operation per thing, any number of things at once, each with its own way out. */
export class Operations extends Store<{ readonly all: Readonly<Record<string, Operation>>; /** What just ended, for a screen reader. The row shows it. */ readonly said?: { readonly id: number; readonly text: string } }> {
  private readonly open = new Map<string, { stop: AbortController; leave: () => void }>();
  /** Does again what failed, as it was asked for. */
  private readonly failed = new Map<string, () => void>();
  private runs = 0;
  private sentences = 0;
  constructor(private readonly now: () => number = Date.now) { super({ all: {} }); }

  of(key: string): Operation | undefined { return this.get().all[key]; }
  busy(key: string): boolean { return this.open.has(key); }
  running(): Operation[] { return Object.values(this.get().all).filter(operation => operation.state !== "failed"); }

  /** Answers what `work` returned, or nothing when it failed, was stopped or was left: a failure stays on the operation until it is
   *  dismissed or started again, and the others leave nothing behind. An end that isn't the stop itself is a failure even after
   *  Cancel, so a change that failed by itself, or whose end nobody saw, is never passed over in silence. */
  async run<T>(key: string, start: Start, work: (handle: Handle) => Promise<T>): Promise<T | undefined> {
    if (this.busy(key)) return undefined;
    const last = this.of(key), before = start.look && last?.state === "failed" ? last : undefined, redo = this.failed.get(key);
    this.failed.delete(key);
    const stop = new AbortController();
    let leave = () => {};
    const leaving = new Promise<undefined>(resolve => { leave = () => resolve(undefined); });
    const mine = { stop, leave };
    this.open.set(key, mine);
    this.put({ key, id: ++this.runs, label: start.label, failure: start.failure, state: "running", startedAt: this.now(), way: start.way ?? "cancel", ...(start.turns ? { turns: start.turns } : {}), ...(start.retriesApps ? { retriesApps: true as const } : {}), ...(start.look ? { look: true as const } : {}), ...(before?.unseen ? { unseen: true as const } : {}) });
    const update: Handle["update"] = patch => {
      const current = this.of(key);
      if (current && this.open.get(key) === mine) this.put({ ...current, ...patch });
    };
    // A step that throws before it waits for anything fails like any other.
    const working = (async () => work({ signal: stop.signal, live: () => this.open.get(key) === mine, update }))();
    working.catch(() => undefined);
    try {
      const result = await Promise.race([working, leaving]);
      if (this.open.get(key) === mine) this.drop(key);
      return result;
    } catch (error) {
      if (this.open.get(key) !== mine) return undefined;
      if (stop.signal.aborted && error === stop.signal.reason || error instanceof DaemonRefusal && error.native === "CANCELLED") {
        this.say(`${this.of(key)!.label.replace(/…$/, "")} was stopped.`);
        this.drop(key);
        if (before && redo) { this.failed.set(key, redo); this.put(before); }
      }
      else {
        this.failed.set(key, () => start.again ? start.again(error) : void this.run(key, start, work));
        this.put({ ...this.of(key)!, state: "failed", error, line: undefined, percent: undefined, ...(uncertain(error) ? { unseen: true as const } : {}) });
      }
      return undefined;
    } finally { if (this.open.get(key) === mine) this.open.delete(key); }
  }

  /** The person decided on something else for the same thing. What runs is told to stop, and nothing waits for its end. */
  giveWay(key: string): void {
    const mine = this.open.get(key);
    if (!mine) return;
    this.open.delete(key);
    this.drop(key);
    mine.stop.abort(new DOMException("You stopped this.", "AbortError"));
    mine.leave();
  }

  /** The person wants out. */
  end(key: string): void {
    const mine = this.open.get(key), current = this.of(key);
    if (!mine || !current) return;
    if (current.way === "leave") return mine.leave();
    if (mine.stop.signal.aborted) return;
    this.put({ ...current, state: "stopping" });
    mine.stop.abort(new DOMException("You stopped this.", "AbortError"));
  }

  /** Resolves once none of these runs any more, however each of them ended. What starts on the same row later isn't one of them. */
  over(ids: readonly number[]): Promise<void> {
    const ended = () => !this.running().some(operation => ids.includes(operation.id));
    return new Promise(resolve => {
      if (ended()) return resolve();
      const stop = this.subscribe(() => { if (ended()) { stop(); resolve(); } });
    });
  }

  /** Say how something ended to a person who can't see the row change. A failure has an alert of its own. */
  say(text: string): void {
    const said = { id: ++this.sentences, text };
    if (this.get().said?.text !== text) return this.set({ said });
    // A screen reader hears a change, and the same words in the same place are none. So the ones before go first, for as long as
    // VoiceOver needs to see that they are gone.
    this.set({ said: undefined });
    setTimeout(() => { if (this.sentences === said.id) this.set({ said }); }, GONE_MS);
  }

  /** The button on what failed. */
  again(key: string): void { if (!this.busy(key)) this.failed.get(key)?.(); }

  /** Clears a failure the person has read, or that no longer applies. */
  dismiss(key: string): void { if (this.of(key)?.state === "failed") this.drop(key); }

  private put(operation: Operation): void { this.set({ all: { ...this.get().all, [operation.key]: operation } }); }
  private drop(key: string): void {
    const { [key]: _, ...all } = this.get().all;
    this.failed.delete(key);
    this.set({ all });
  }
}

/** It runs, or is being stopped. */
export const progressing = (operation: Operation | undefined): boolean => operation !== undefined && operation.state !== "failed";

/** The pages whose own rows show an operation. The sidebar counts it on those pages, so it is never out of sight. */
export function pagesOf(key: string): readonly Page[] {
  const [kind] = key.split(":");
  switch (kind) {
    case "service": case "account": case "fix": return ["home", "settings"];
    case "space": case "spaces": case "taken": case "agent": case "cloud": return ["home"];
    case "app": case "apps": return ["apps"];
    case "move": return ["home", "settings"];
    default: return ["settings"];
  }
}
