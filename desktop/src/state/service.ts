import { runningAgentNamesInSpaces } from "../agents";
import { changesOver } from "../app-update";
import { codeOf, uncertain, unknownToService, type Answer, type Options } from "../lib/bridge";
import { pause, within } from "../lib/pause";
import { Store } from "../lib/store";
import { DaemonRefusal, type AskedRun } from "../model";
import { readPortrait, remainingComputers, servicePortraitLine, stoppedNotice, type RemainingComputerSpaces, type ServicePortrait } from "../service-manage";
import type { Status } from "../space-rows";
import { observeSilence, silenceDueAt, type Silence } from "../surface-hold";
import { newerVersion } from "../updates";
import type { Context, Facts } from "./context";

/** `silent` is a service that is set up and does not answer. Nobody stopped it, so it may come back by itself. */
export type Phase = "checking" | "ready" | "not-set-up" | "stopped" | "silent" | "problem" | "setup-interrupted" | "setup-running";

export interface ServiceState {
  readonly phase: Phase;
  /** Not set up, as far as anyone could tell: nothing runs, and whether something is set up couldn't be read. */
  readonly unsure?: boolean;
  /** The last answer. It stays while the service is silent, so a short gap changes nothing on the screen. */
  readonly status?: Status;
  /** Counts the answers, so a reader can tell a new one from the one it acted on. */
  readonly reading: number;
  readonly error?: unknown;
  /** Silent for so long that waiting no longer helps. */
  readonly overdue: boolean;
  /** Silent because it was just set up or started, and has not answered yet. */
  readonly starting?: boolean;
  /** Who was signed in when the service stopped. A service that only doesn't answer says nothing about that, so it stays. */
  readonly account?: { readonly idpUrl: string; readonly label?: string };
  /** What the last stop could not confirm. */
  readonly notice?: string;
  readonly portrait?: ServicePortrait;
  /** The portrait is being read, so what it names may be out of date. */
  readonly looking?: boolean;
  /** Why the older service that runs was not brought up to date when the app last asked for it. */
  readonly pickup?: { readonly reason: string };
}

const UPDATING = "Updating the background service…";
const POLL_MS = 5_000;
const ANSWER_MS = 15_000;
const CHECK_MS = 5_000;
const REFRESH_MS = 600_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
/** The codes of a status read that got no answer. Every other refusal says what is wrong. */
const NO_ANSWER = ["OPERATION_FAILED", "OPERATION_UNKNOWN", "NOT_ANSWERING", "DAEMON_LOST"];

/** It is certain that no service runs, whoever ended it. */
export const notRunning = (error: unknown): boolean => error instanceof DaemonRefusal && error.code === "NOT_RUNNING";
/** Nothing runs, nobody stopped it, and the package it is registered with was removed from a folder that is still there. */
export const programRemoved = (error: unknown): boolean => notRunning(error) && (error as DaemonRefusal).detail?.programRemoved === true;

/** Whether the service that answered runs another version than the app, and doesn't change over by itself. */
export const anotherVersion = (status: Status | undefined, { version }: Pick<Facts, "version">): boolean =>
  status !== undefined && version !== undefined && status.version !== version && status.compatibleServiceVersion !== true;

/** Which run of the service answered. Another one took its place when any of these changes. */
export const instanceOf = (status: Status | undefined): string | undefined => status && JSON.stringify([status.version, status.pid, status.startedAt]);

/** Names that run in a request. */
export const askedRun = (status: Status | undefined): AskedRun => typeof status?.version === "string" && typeof status.pid === "number" && typeof status.startedAt === "string"
  ? { version: status.version, pid: status.pid, startedAt: status.startedAt } : "none";

/** What the service says runs here, so that a change in it can be told from the same said again. */
export function listing(status: Status | undefined): string {
  const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object") : [];
  return JSON.stringify([list(status?.agents).map(row => [row.space, row.state, list(row.agents).map(agent => [agent.lifecycleUid, agent.name, agent.state])]), list(status?.managers).map(host => [host.space, host.state])]);
}

/** Nothing runs, and nobody could tell whether something is set up, so nothing may be said about that. */
export const unsureOf = ({ phase, unsure, portrait }: Pick<ServiceState, "phase" | "unsure" | "portrait">): boolean => phase === "not-set-up" && unsure === true && portrait?.availability !== "absent";

/** The title of the service's own row. While it is being started, stopped or restarted, a silence is part of that, and so is that it is
 *  stopped. The row says what runs, so the title only names the service then. */
export function serviceTitle(service: Pick<ServiceState, "phase" | "unsure" | "portrait" | "status">, busy: boolean): string {
  const { phase, portrait, status } = service;
  if (busy && (phase === "stopped" || portrait?.availability === "stopped" && phase !== "ready")) return "Background service";
  if (portrait) return servicePortraitLine(portrait);
  switch (phase) {
    case "ready": return `Running · version ${String(status?.version ?? "unknown")}`;
    case "not-set-up": return unsureOf(service) ? "It isn't running." : "No background service is set up.";
    case "stopped": return "Stopped";
    case "checking": return "Reading the background service…";
    default: return busy ? "Background service" : "It isn't answering.";
  }
}

function phaseOf(error: unknown): Phase {
  if (!(error instanceof DaemonRefusal)) return "silent";
  if (error.code === "SETUP_INTERRUPTED") return "setup-interrupted";
  if (error.code === "SETUP_RUNNING") return "setup-running";
  if (notRunning(error)) return error.detail?.installed !== true ? "not-set-up" : error.detail.stopped === "by-you" ? "stopped" : "silent";
  return NO_ANSWER.includes(codeOf(error)!) ? "silent" : "problem";
}

/** How each of these is called when it fails. */
export const FAILED = { start: "The background service didn't start", stop: "The background service is still running", restart: "The background service didn't restart",
  remove: "The background service is still set up", check: "Cotal couldn't check the background service" };

const unheard = (what: string): DaemonRefusal => new DaemonRefusal("OPERATION_UNKNOWN", `The background service hasn't answered yet, so Cotal can't tell ${what}.`);

/** The background service: what it last said, and the person's Start, Stop, Restart and Remove. */
export class Service extends Store<ServiceState> {
  private sequence = 0;
  private applied = 0;
  /** The service couldn't tell whether the run that was heard last is still there. */
  private untold = false;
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
      let wait = 1_000, told = false, heard = ++this.sequence;
      const opened = heard;
      try {
        await this.app.bridge.request({ op: "status-watch" }, { background: true, onEvent: frame => {
          if (frame.event !== "status" || !frame.result) return;
          told = true;
          failures = 0;
          heard = ++this.sequence;
          this.accept(frame.result, heard);
        } });
        // A watch that ended before it said anything is no watch, so the service is read instead.
        if (!told) { wait = POLL_MS; await this.read({ background: true }); }
      } catch (error) {
        if (unknownToService(error)) {
          wait = POLL_MS;
          if (!this.carried(error, opened)) await this.read({ background: true });
        } else if (codeOf(error) !== "APP_READ_CANCELLED") {
          // The end of an old watch says nothing about a service that was read since, so that one is asked itself. And a watch that got
          // no answer doesn't say why, while a service that answers a plain question has its own words for what is wrong.
          if (this.applied > heard) await this.read({ background: true });
          // The plain question may still be answered after that wait, and anything that was heard since the watch counts for more than its end.
          else if (phaseOf(error) !== "silent" || notRunning(error) || await within(CHECK_MS, this.read({ background: true })) === undefined) this.fail(error, heard);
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
      if (!this.carried(error, n)) this.fail(error, n);
    }
    this.wake?.();
    return this.get().phase === "ready";
  }

  /** Read how things stand now, or refuse while the service doesn't say, so that nothing is done for what was true before. */
  async fresh(signal?: AbortSignal): Promise<void> {
    if (!await this.read({ signal })) throw this.get().error ?? new DaemonRefusal("NOT_RUNNING", "The background service doesn't answer.");
  }

  /** A service of another version refuses, and sends its status along. */
  private carried(error: unknown, n: number): boolean {
    const status = error instanceof DaemonRefusal ? error.result?.status : undefined;
    if (!status || typeof status !== "object" || Array.isArray(status)) return false;
    this.accept(status as Status, n);
    return true;
  }

  private accept(status: Status, n: number): void {
    if (n < this.applied) return;
    this.applied = n;
    this.untold = false;
    this.observe(false);
    const { status: before } = this.get();
    const replaced = before !== undefined && instanceOf(before) !== instanceOf(status);
    this.moved("ready", replaced);
    this.set({ phase: "ready", status, reading: n, starting: false, unsure: false, error: undefined, account: undefined, notice: undefined });
    this.over(FAILED.start, FAILED.check, ...replaced ? [FAILED.restart] : []);
    if (!this.older()) {
      this.set({ pickup: undefined });
      // However it got to this version, a try that failed before says nothing any more.
      if (this.app.operations.of("service")?.label === UPDATING) this.app.operations.dismiss("service");
    }
    this.bringUpToDate();
  }

  private fail(error: unknown, n: number): void {
    if (n < this.applied) return;
    this.applied = n;
    const phase = phaseOf(error), before = this.get();
    const starting = phase === "silent" && (before.phase === "not-set-up" || before.phase === "stopped" || before.starting === true);
    this.observe(phase === "silent");
    const detail = error instanceof DaemonRefusal ? error.detail?.account as { idpUrl?: unknown; label?: unknown } | undefined : undefined;
    const account = typeof detail?.idpUrl === "string" ? { idpUrl: detail.idpUrl, ...(typeof detail.label === "string" ? { label: detail.label } : {}) }
      : phase === "silent" && !notRunning(error) ? before.account : undefined;
    this.moved(phase);
    const unsure = phase === "not-set-up" && (error as DaemonRefusal).detail?.installed !== false;
    this.set({ phase, error, account, starting, unsure, ...(phase === "not-set-up" || phase === "stopped" ? { status: undefined } : {}) });
    if (phase === "stopped") this.over(FAILED.stop);
    else if (phase === "not-set-up" && !unsure) this.over(FAILED.stop, FAILED.remove);
  }

  /** The service is as the person wanted it, however it got there, so a try that failed before says nothing any more. */
  private over(...failures: string[]): void {
    const failed = this.app.operations.of("service");
    if (failed && failures.includes(failed.failure)) this.app.operations.dismiss("service");
  }

  /** Something was put right on this computer. A refusal from before can name a reason that is gone, and its button is on the row again. */
  putRight(): void {
    const failed = this.app.operations.of("service");
    if (failed?.state === "failed" && !uncertain(failed.error)) this.app.operations.dismiss("service");
  }

  /** What Settings read about the service holds until the service starts, stops, goes silent or another run takes its place. Then it is read
   *  again, if anyone looked. */
  private moved(phase: Phase, replaced = false): void {
    if (!this.looks || phase === this.get().phase && !replaced) return;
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

  /** Whether the service runs a version before the app's and does not change over by itself. */
  older(): boolean {
    const { status } = this.get(), facts = this.app.facts.get();
    return anotherVersion(status, facts) && !newerVersion(String(status!.version), facts.version!);
  }

  /** The run that was heard last, unless nobody can tell whether it is still there. A question is then about whatever runs. */
  run(): Status | undefined { return this.untold ? undefined : this.get().status; }

  /** The names of the agents that run now, or nothing when they can't be read. */
  agents(): string[] | undefined { return runningAgentNamesInSpaces(this.get().status ?? {}); }

  /** After an app update the service still runs the version before. It is brought up to date once no agent would notice, and only where it
   *  doesn't change over by itself: two of them at once make one fail. */
  private bringUpToDate(): void {
    if (!this.older() || changesOver(this.get().status) || this.app.operations.busy("service") || Date.now() - this.refreshedAt < REFRESH_MS || this.agents()?.length !== 0) return;
    this.refreshedAt = Date.now();
    void this.pickUp();
  }

  /** Nobody asked for this, so it only goes ahead for a service that this copy of Cotal set up. */
  private async pickUp(): Promise<void> {
    const portrait = await this.app.bridge.request({ op: "service" }, { background: true }).then(readPortrait).catch(() => undefined);
    if (!portrait || portrait.identityKnown === false || portrait.availability === "absent") return;
    if (!portrait.own) return this.set({ pickup: { reason: "another-installation" } });
    // It began to by itself meanwhile. Should that come to nothing, it is asked then.
    if (changesOver(this.get().status)) this.refreshedAt = -Infinity;
    else if (this.older() && this.agents()?.length === 0) await this.refresh();
  }

  private refresh(again = false): Promise<void> {
    return this.app.operations.run("service", { label: UPDATING, failure: "Cotal couldn't finish updating its background service", again: error => void (uncertain(error) ? this.check() : this.refresh(true)) }, async ({ signal }) => {
      // The try before may have got there after all.
      if (again && await this.read({ signal }) && !this.older()) return;
      let reason: string | undefined;
      try {
        const { serviceRefresh } = await this.app.bridge.request({ op: "install", acceptsPending: true }, { signal }), refresh = serviceRefresh as { state?: unknown; reason?: unknown } | undefined;
        if (refresh?.state === "pending") reason = String(refresh.reason);
      } catch (error) {
        if (codeOf(error) === "SEATS_ACTIVE") reason = "agents-running";
        else if (await this.changedOver(signal)) return;
        else throw error;
      }
      await this.read({ signal });
      // The request has ended. Whether the service changed over is another matter, and its row says why it did not.
      if (this.older()) this.set({ pickup: { reason: reason ?? "unconfirmed" } });
    });
  }

  /** Whether the service got to this version by itself, or is on its way. It restarts for that, so its answer can take a moment. */
  private async changedOver(signal: AbortSignal): Promise<boolean> {
    try { await this.answer(signal); } catch { signal.throwIfAborted(); return false; }
    return !this.older() || changesOver(this.get().status);
  }

  /** Set the service up where there is none, and start it where it is stopped. */
  async up(signal: AbortSignal): Promise<void> {
    const { phase } = this.get();
    if (phase === "ready" || phase === "checking" && await this.read({ signal })) return;
    const { phase: now, error } = this.get();
    await this.app.bridge.request(now === "stopped" || now === "silent" && notRunning(error) ? { op: "start" } : { op: "install", acceptsPending: true }, { signal });
    await this.answer(signal);
  }

  /** Waits until the service answers, for as long as a start may take. A read that is still open by then doesn't hold this up. */
  async answer(signal: AbortSignal): Promise<void> {
    for (const end = Date.now() + ANSWER_MS; ;) {
      const ready = await within(end - Date.now(), this.read({ signal }));
      if (ready) return;
      if (ready === undefined || Date.now() + 500 >= end) throw new DaemonRefusal("NOT_ANSWERING", "The background service has not answered.");
      await pause(500, signal);
    }
  }

  /** Look how it is. The page says it, and reads by itself who runs it. While the service doesn't say, nobody knows more than before. */
  private check(): Promise<void> {
    return this.app.operations.run("service", { label: "Checking the background service…", failure: FAILED.check, look: true }, async ({ signal }) => {
      const ready = await this.read({ signal });
      if (this.looks) void this.look();
      if (!ready && !notRunning(this.get().error)) throw unheard("how this ended");
    });
  }

  /** The change is done when the service says so. Any other answer proves nothing. */
  private async done({ state }: Answer, ends: readonly unknown[]): Promise<void> {
    if (ends.includes(state)) return;
    await this.read();
    throw new DaemonRefusal("OPERATION_UNKNOWN", "The background service didn't say how this ended.");
  }

  /** Whether the person's start of it is under way, or their stop. */
  turns(): "on" | "off" | undefined { const running = this.app.operations.of("service"); return running?.state === "running" ? running.turns : undefined; }

  /** Whether the person restarts, starts or stops it just now. */
  changes(): boolean { const running = this.app.operations.of("service"); return running?.state === "running" && !running.look; }

  start(again = false): Promise<void> {
    return this.app.operations.run("service", { label: "Starting the background service…", failure: FAILED.start, turns: "on", again: error => void (uncertain(error) ? this.check() : this.start(true)) }, async ({ signal }) => {
      // The try before may have got there after all.
      if (again) await this.read({ signal });
      await this.up(signal);
    });
  }

  /** What the question showed. The service gets it with the answer, and does what was asked whatever runs by then. */
  shown(): string[] {
    const { portrait, looking } = this.get();
    return looking ? [] : portrait?.lines?.map(line => line.id) ?? [];
  }

  /** The person has seen which agents stop. It stops whatever runs by then. */
  stop(agents: readonly string[] = []): Promise<void> {
    return this.app.operations.run("service", { label: "Stopping the background service…", failure: FAILED.stop, way: "leave", turns: "off", again: () => void this.stopAgain() }, async () => {
      const result = await this.app.bridge.request({ op: "stop", confirm: true, agents: [...agents] });
      await this.done(result, ["stopped"]);
      await this.read();
      const notice = stoppedNotice(result);
      if (notice) this.set({ notice });
    });
  }

  /** The button on a stop that didn't finish. It looks whether the service stopped after all, and asks about the agents that run now
   *  where it did not. Only what the service says now counts: while nobody can say, the button looks again. */
  private stopAgain(): Promise<void> {
    return this.app.operations.run("service", { label: "Checking whether it stopped…", failure: FAILED.stop, again: error => void (uncertain(error) ? this.stopAgain() : this.app.ask("stop")), look: true }, async ({ signal }) => {
      const before = this.applied;
      await within(CHECK_MS, this.read({ signal }));
      signal.throwIfAborted();
      const { phase, error } = this.get();
      if (this.applied === before || phase !== "ready" && !notRunning(error)) throw unheard("whether it stopped");
      if (phase === "ready") this.app.ask("stop");
    });
  }

  /** Only after the person answered what it stops, also when they try a failed one again. The service that was asked about decides itself
   *  how: one that answers may keep its agents, and one that hangs is ended and started again. Another copy's service is left alone. Once it
   *  is under way nothing takes it back, so the way out only stops waiting for it. */
  restart(agents: readonly string[] = [], run: AskedRun = "none"): Promise<void> {
    return this.app.operations.run("service", { label: "Restarting the background service…", failure: FAILED.restart, way: "leave", again: error => void (uncertain(error) ? this.check() : this.app.ask("restart")) }, async ({ signal, live }) => {
      const restarted = this.app.bridge.request({ op: "restart", confirm: true, agents: [...agents], run });
      if (await this.replaced("restart", restarted, live)) return;
      await this.done(await restarted, ["restarted"]);
      await this.answer(signal);
      if (this.looks) await this.look();
    });
  }

  /** Only after the person answered what it stops, also when they try a failed one again. */
  remove(agents: readonly string[] = [], run: AskedRun = "none", remaining?: RemainingComputerSpaces): Promise<void> {
    return this.app.operations.run("service", { label: "Removing the background service…", failure: FAILED.remove, way: "leave", turns: "off", again: error => void (uncertain(error) ? this.check() : this.app.ask("remove")) }, async ({ live }) => {
      const removed = this.app.bridge.request({ op: "remove-service", confirm: true, agents: [...agents], run });
      if (await this.replaced("remove", removed, live)) return;
      if ((await removed).state === "kept") throw new DaemonRefusal("CONFLICT", "Another copy of Cotal set it up, so this app left it in place.", "SERVICE_KEPT");
      await this.done(await removed, ["removed", "absent"]);
      await this.read();
      await this.look();
      if (live()) this.app.tell(["The background service was removed.", remainingComputers(remaining, true)].filter(Boolean).join(" "));
    });
  }

  /** Whether the service refused because another run of it took the place of the one that was asked about. Nothing was changed then, and
   *  the person is asked about the one that runs now, unless they stopped waiting for this. */
  private async replaced(what: "restart" | "remove", request: Promise<unknown>, live: () => boolean): Promise<boolean> {
    try { await request; return false; }
    catch (error) {
      if (codeOf(error) === "SERVICE_RUN_UNREAD") this.untold = true;
      if (codeOf(error) !== "SERVICE_CHANGED") throw error;
      await this.read();
      if (live() && !this.app.changed(what)) throw error;
      return true;
    }
  }

  /** Read what set the service up, for Settings. */
  async look(): Promise<void> {
    const n = ++this.looks;
    this.set({ looking: true });
    const portrait = await this.app.bridge.request({ op: "service" }).then(readPortrait).catch(() => undefined);
    if (n === this.looks) this.set({ portrait, looking: false });
  }
}
