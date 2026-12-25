import { runningAgentNamesInSpaces } from "../agents";
import { codeOf, unknownToService, type Options } from "../lib/bridge";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { DaemonRefusal } from "../model";
import { readPortrait, stoppedNotice, type ServicePortrait } from "../service-manage";
import type { Status } from "../space-rows";
import { observeSilence, silenceDueAt, type Silence } from "../surface-hold";
import type { Context } from "./context";

/** `silent` is a service that is set up and does not answer. Nobody stopped it, so it may come back by itself. */
export type Phase = "checking" | "ready" | "not-set-up" | "stopped" | "silent" | "problem" | "setup-interrupted" | "setup-running";

export interface ServiceState {
  readonly phase: Phase;
  /** The last answer. It stays while the service is silent, so a short gap changes nothing on the screen. */
  readonly status?: Status;
  /** Counts the answers, so a reader can tell a new one from the one it acted on. */
  readonly reading: number;
  readonly error?: unknown;
  /** Silent for so long that waiting no longer helps. */
  readonly overdue: boolean;
  /** Silent because it was just set up or started, and has not answered yet. */
  readonly starting?: boolean;
  /** Who was signed in when the service stopped. */
  readonly account?: { readonly idpUrl: string; readonly label?: string };
  /** What the last stop could not confirm. */
  readonly notice?: string;
  readonly portrait?: ServicePortrait;
  /** The portrait is being read, so what it names may be out of date. */
  readonly looking?: boolean;
}

const POLL_MS = 5_000;
const ANSWER_MS = 15_000;
const REFRESH_MS = 600_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** The codes of a status read that got no answer. Every other refusal says what is wrong. */
const NO_ANSWER = ["OPERATION_FAILED", "NOT_ANSWERING", "DAEMON_LOST"];

/** It is certain that no service runs, whoever ended it. */
export const notRunning = (error: unknown): boolean => error instanceof DaemonRefusal && error.code === "NOT_RUNNING";

function phaseOf(error: unknown): Phase {
  if (!(error instanceof DaemonRefusal)) return "silent";
  if (error.code === "SETUP_INTERRUPTED") return "setup-interrupted";
  if (error.code === "SETUP_RUNNING") return "setup-running";
  if (notRunning(error)) return error.detail?.installed !== true ? "not-set-up" : error.detail.stopped === "by-you" ? "stopped" : "silent";
  return NO_ANSWER.includes(codeOf(error)!) ? "silent" : "problem";
}

/** The background service: what it last said, and the person's Start, Stop, Restart and Remove. */
export class Service extends Store<ServiceState> {
  private sequence = 0;
  private applied = 0;
  private silence: Silence | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private wake: (() => void) | undefined;
  private following = false;
  private refreshedAt = -Infinity;
  private looks = 0;

  constructor(private readonly app: Context) { super({ phase: "checking", reading: 0, overdue: false }); }

  /** Follow the service from now on: what it sends by itself, or a read every few seconds where it is too old to. */
  follow(): void {
    if (this.following) return;
    this.following = true;
    void this.loop();
  }

  private async loop(): Promise<never> {
    for (let failures = 0; ;) {
      let wait = 1_000, told = false;
      try {
        await this.app.bridge.request({ op: "status-watch" }, { background: true, onEvent: frame => {
          if (frame.event !== "status" || !frame.result) return;
          told = true;
          failures = 0;
          this.accept(frame.result, ++this.sequence);
        } });
        // A watch that ended before it said anything is no watch, so the service is read instead.
        if (!told) { wait = POLL_MS; await this.read({ background: true }); }
      } catch (error) {
        if (unknownToService(error)) {
          wait = POLL_MS;
          if (!this.carried(error)) await this.read({ background: true });
        } else if (codeOf(error) !== "APP_READ_CANCELLED") {
          this.fail(error, ++this.sequence);
          wait = BACKOFF_MS[Math.min(failures++, BACKOFF_MS.length - 1)]!;
        }
      }
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, wait); this.wake = () => { clearTimeout(timer); resolve(); }; });
    }
  }

  /** Waits for the first answer, whatever it says. */
  known(): Promise<void> {
    return new Promise(resolve => {
      if (this.get().phase !== "checking") return resolve();
      const stop = this.subscribe(() => { if (this.get().phase !== "checking") { stop(); resolve(); } });
    });
  }

  /** Read the service once, now. Answers whether it is ready. */
  async read(options: Options = {}): Promise<boolean> {
    const n = ++this.sequence;
    try { this.accept(await this.app.bridge.request({ op: "status" }, options), n); }
    catch (error) {
      if (options.signal?.aborted) throw error;
      if (!this.carried(error)) this.fail(error, n);
    }
    this.wake?.();
    return this.get().phase === "ready";
  }

  /** A service of another version refuses, and sends its status along. */
  private carried(error: unknown): boolean {
    const status = error instanceof DaemonRefusal ? error.result?.status : undefined;
    if (!status || typeof status !== "object" || Array.isArray(status)) return false;
    this.accept(status as Status, ++this.sequence);
    return true;
  }

  private accept(status: Status, n: number): void {
    if (n < this.applied) return;
    this.applied = n;
    this.observe(false);
    this.moved("ready");
    this.set({ phase: "ready", status, reading: n, starting: false, error: undefined, account: undefined, notice: undefined });
    this.bringUpToDate();
  }

  private fail(error: unknown, n: number): void {
    if (n < this.applied) return;
    this.applied = n;
    const phase = phaseOf(error), before = this.get();
    const starting = phase === "silent" && (before.phase === "not-set-up" || before.phase === "stopped" || before.starting === true);
    this.observe(phase === "silent");
    const detail = error instanceof DaemonRefusal ? error.detail?.account as { idpUrl?: unknown; label?: unknown } | undefined : undefined;
    const account = typeof detail?.idpUrl === "string" ? { idpUrl: detail.idpUrl, ...(typeof detail.label === "string" ? { label: detail.label } : {}) } : undefined;
    this.moved(phase);
    this.set({ phase, error, account, starting, ...(phase === "not-set-up" || phase === "stopped" ? { status: undefined } : {}) });
  }

  /** What Settings read about the service holds until the service starts, stops or goes silent. Then it is read again, if anyone looked. */
  private moved(phase: Phase): void {
    if (!this.looks || phase === this.get().phase) return;
    this.set({ portrait: undefined });
    void this.look();
  }

  private observe(silent: boolean): void {
    clearTimeout(this.silenceTimer);
    const { expired, memory } = observeSilence(this.silence, silent, Date.now());
    this.silence = memory;
    this.set({ overdue: expired });
    const due = silenceDueAt(memory);
    if (due !== undefined && !expired) this.silenceTimer = setTimeout(() => this.observe(true), Math.max(0, due - Date.now()));
  }

  /** Whether the service runs another version than the app and does not change over by itself. */
  older(): boolean {
    const { status } = this.get(), { version } = this.app.facts.get();
    return status !== undefined && version !== undefined && status.version !== version && status.compatibleServiceVersion !== true;
  }

  /** The names of the agents that run now, or nothing when they can't be read. */
  agents(): string[] | undefined { return runningAgentNamesInSpaces(this.get().status ?? {}); }

  /** After an app update the service still runs the version before. It is brought up to date once no agent would notice. */
  private bringUpToDate(): void {
    if (!this.older() || this.app.operations.busy("service") || Date.now() - this.refreshedAt < REFRESH_MS || this.agents()?.length !== 0) return;
    this.refreshedAt = Date.now();
    void this.app.operations.run("service", { label: "Updating the background service…", failure: "Cotal couldn't finish updating its background service" }, async ({ signal }) => {
      try { await this.app.bridge.request({ op: "install", acceptsPending: true }, { signal }); }
      catch (error) { if (codeOf(error) !== "SEATS_ACTIVE") throw error; }
      await this.read({ signal });
    });
  }

  /** Set the service up where there is none, and start it where it is stopped. */
  async up(signal: AbortSignal): Promise<void> {
    const { phase } = this.get();
    if (phase === "ready" || phase === "checking" && await this.read({ signal })) return;
    const { phase: now, error } = this.get();
    await this.app.bridge.request(now === "stopped" || now === "silent" && notRunning(error) ? { op: "start" } : { op: "install", acceptsPending: true }, { signal });
    await this.answer(signal);
  }

  private async answer(signal: AbortSignal): Promise<void> {
    for (const end = Date.now() + ANSWER_MS; !await this.read({ signal });) {
      if (Date.now() >= end) throw new DaemonRefusal("NOT_ANSWERING", "The background service has not answered.");
      await pause(500, signal);
    }
  }

  start(): Promise<void> {
    return this.app.operations.run("service", { label: "Starting the background service…", failure: "The background service didn't start" }, ({ signal }) => this.up(signal));
  }

  /** The person has seen which agents stop. It stops whatever runs by then. */
  stop(): Promise<void> {
    return this.app.operations.run("service", { label: "Stopping the background service…", failure: "The background service is still running", way: "leave" }, async () => {
      const result = await this.app.bridge.request({ op: "stop", confirm: true, agents: [] });
      await this.read();
      const notice = stoppedNotice(result);
      if (notice) this.set({ notice });
    });
  }

  /** Only after the person answered what it stops, also when they try a failed one again. A service that answers restarts itself and may
   *  keep its agents. One that does not is ended and started again. */
  restart(): Promise<void> {
    return this.app.operations.run("service", { label: "Restarting the background service…", failure: "The background service didn't restart", again: () => this.app.ask("restart") }, async ({ signal, update }) => {
      if (this.get().phase === "ready") await this.app.bridge.request({ op: "restart", confirm: true, agents: [] }, { signal });
      else {
        update({ way: "leave" });
        await this.app.bridge.request({ op: "stop", confirm: true, agents: [] });
        update({ way: "cancel" });
        await this.app.bridge.request({ op: "start" }, { signal });
      }
      await this.answer(signal);
      if (this.looks) await this.look();
    });
  }

  /** Only after the person answered what it stops, also when they try a failed one again. */
  remove(): Promise<void> {
    return this.app.operations.run("service", { label: "Removing the background service…", failure: "The background service is still set up", way: "leave", again: () => this.app.ask("remove") }, async () => {
      const { state } = await this.app.bridge.request({ op: "remove-service", confirm: true, agents: [] });
      if (state === "kept") throw new DaemonRefusal("CONFLICT", "Another copy of Cotal set it up, so this app left it in place.");
      await this.read();
      await this.look();
    });
  }

  /** Read what set the service up, for Settings. */
  async look(): Promise<void> {
    const n = ++this.looks;
    this.set({ looking: true });
    const portrait = await this.app.bridge.request({ op: "service" }).then(readPortrait).catch(() => undefined);
    if (n === this.looks) this.set({ portrait, looking: false });
  }
}
