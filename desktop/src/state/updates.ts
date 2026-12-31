import { appliedUpdateProgress, appOnlyUpdate, continuityLoss, handoverFact, hasReadableEmptyInventory, linuxRequestMessage, linuxResolveAction, occupiedUpdateReceipt, parseAppUpdate, parseLinuxUpdatePolicy, updateNeedsDownload, updateStoppedPartway, updateWentBack, withServiceRecord, type AppUpdate, type AppUpdateReceipt, type AutomaticUpdatePreference, type LinuxUpdatePolicy, type LinuxUpdateSchedule, type ServiceRecord } from "../app-update";
import type { Handover } from "../fixes-model";
import type { Handle, Operation } from "../lib/operations";
import { pause } from "../lib/pause";
import { Store } from "../lib/store";
import { installerLink, latestReleaseUrl, newerVersion, newestKnown, serviceUpdates, type ReleaseCheck } from "../updates";
import { uncertain } from "../lib/bridge";
import { DaemonRefusal } from "../model";
import type { Context } from "./context";
import { unsureOf, type Service } from "./service";

export interface UpdatesState {
  /** What the app's own updater last said. */
  readonly app?: AppUpdate;
  readonly auto: AutomaticUpdatePreference;
  /** Linux: whether the system updater installs by itself, in its own words. */
  readonly policy?: LinuxUpdatePolicy;
  readonly schedule?: LinuxUpdateSchedule;
  readonly notify?: boolean;
  /** Linux: a request whose result the system updater did not confirm. */
  readonly unconfirmed?: string;
  readonly checking: boolean;
  /** For a copy that can't update itself: the newest release. */
  readonly release?: ReleaseCheck;
  /** How the last update ended, until the next one starts. */
  readonly receipt?: AppUpdateReceipt;
  /** The update that stopped partway, for as long as this app runs: only installing again settles it. */
  readonly stopped?: AppUpdateReceipt;
  /** The installed update needs no more waiting: the new service was seen with everything back, or setup said that there is none. */
  readonly finished: boolean;
  /** By the last reading there is no service that an installed update could be waiting for. */
  readonly noService: boolean;
  /** The restarting service has not answered for longer than it usually takes. */
  readonly slow: boolean;
  /** `held`: a setup is replacing Cotal now. The others: Cotal can't learn how the last update ended. */
  readonly result?: "held" | "unknown" | "unreadable";
  /** What the last check or install that nobody asked for failed with. */
  readonly failed?: string;
  /** The refused update is being tried once more, by itself. */
  readonly retrying?: boolean;
  /** Linux: the person chose to install and the updater has not said yet that it worked, so Home keeps saying how it stands. */
  readonly tried?: boolean;
  /** What opening the installer led to. */
  readonly opened?: string;
  readonly dismissed?: string;
  /** How the last update ended, in the words that the person put away. */
  readonly read?: string;
  /** What a restart ends, asked before it goes ahead. */
  readonly asking?: readonly Ending[];
}

/** Something that runs in this window and that the restart cancels, once the person has seen it named: this run of it and no other. */
export type Ending = Pick<Operation, "id" | "key" | "label">;

/** Linux: a request that the system updater did not confirm, and what it showed before. `look`: nobody asked for it. */
interface Doubt { action: "install" | "switch" | "check"; look: boolean; was?: AppUpdate }
/** What the updater says about an update, without the time of its last check. */
const stand = (app?: AppUpdate): string => JSON.stringify(app && [app.phase, app.version, app.reason, app.installPause]);

/** One outcome, handed over once. `startup` was there when the app opened; a `late` one is shown and never acted on. */
interface Outcome { attempt?: string; taken: "startup" | "late"; result: AppUpdateReceipt | null | { unreadable: true } }

const CHECK_MS = 60 * 60_000, CHECK_AGAIN_MS = 5 * 60_000, UNCONFIGURED_MS = 24 * 60 * 60_000, APPLY_MS = 10 * 60_000, SLOW_MS = 30_000;
const KEY = "update", SHOWN = "shown-update-result", FINISHED = "finished-stopped-update", DISMISSED = "dismissed-update";

function saved(kind: "localStorage" | "sessionStorage", key: string): string | undefined {
  try { return globalThis[kind].getItem(key) ?? undefined; } catch { return undefined; }
}
function save(kind: "localStorage" | "sessionStorage", key: string, value: string): void {
  try { globalThis[kind].setItem(key, value); } catch { /* Only a repeated message depends on it. */ }
}
const words = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** What tells one record from the next. The deadlines in it change without a new outcome. */
const recordKey = (receipt: AppUpdateReceipt | null): string => JSON.stringify(receipt && [receipt.phase, receipt.from, receipt.target, receipt.reopen, receipt.reason, receipt.code, receipt.outcome]);

/** Updates of the app itself. Everything here runs beside the rest of the window; only the restart at the end is felt. */
export class Updates extends Store<UpdatesState> {
  /** Counts the choices that were saved. What was read before the last one is older than it. */
  private switches = 0;
  private looking: Promise<boolean> | undefined;
  private applying = false;
  private nextCheck = 0;
  private nextApply = 0;
  /** The refused update that was already tried once more after its agents finished. */
  private retried: AppUpdateReceipt | undefined;
  /** An update that waits for running agents, and the status reading it was refused at. */
  private agentWait: { version: string; after: number; retried: boolean } | undefined;
  /** The install that started by itself, while it runs. */
  private unasked: { version: string; work: Promise<unknown> } | undefined;
  /** The version whose download the person cancelled. It isn't downloaded by itself again until the app is opened again. */
  private declined: string | undefined;
  private lookedForService = false;
  /** The newer version that the service was last heard to run. */
  private overtaken: string | undefined;
  private asked = false;
  /** The request behind `unconfirmed`. What the updater says later can settle it. */
  private doubt: Doubt | undefined;
  private misses = 0;
  private bare: string | undefined;
  private shown: string | undefined;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  /** Reads again what a running setup had kept from this window. */
  ended: () => void = () => {};

  constructor(private readonly app: Context, private readonly service: Service) {
    super({ auto: undefined, checking: false, finished: false, noService: false, slow: false, dismissed: saved("localStorage", DISMISSED) });
    // The first reading without agents is the moment to try again. By the next tick another one may have started.
    service.subscribe(() => { this.settle(); if (this.freed()) void this.automatic(true); this.overtake(); });
  }

  private get linux(): boolean { return this.app.facts.get().platform === "linux"; }
  /** Whether this copy can update itself at all. */
  managed(): boolean { const { app } = this.get(); return app !== undefined && app.phase !== "unconfigured"; }
  /** Linux: the system's package updates it, and keeps the choice of whether that goes by itself. */
  private get system(): boolean { return this.linux && this.managed(); }
  offered(): string | undefined {
    const { app, release } = this.get();
    return this.managed() ? app!.version : newestKnown(release, serviceUpdates(this.service.get().status), this.app.facts.get().platform).version;
  }
  /** What a fix is told while an installed update may still be handing the service over. */
  handover(): Handover | undefined { return handoverFact(this.get().receipt, this.app.facts.get().version, Date.now()); }

  // How the last update ended ------------------------------------------------------------------------------------------------

  /** When the app opens: learn how the last update ended, and finish one that stopped partway once, by itself. The window says how the
   *  update stands before the service answers. Only finishing it waits for that answer. */
  async begin(known: Promise<void>): Promise<void> {
    const outcome = await this.ask();
    if (outcome) await this.present(outcome);
    await known;
    const { stopped } = this.get();
    if (outcome?.taken === "startup" && stopped && this.service.get().phase === "setup-interrupted" && saved("localStorage", FINISHED) !== stopped.target) {
      save("localStorage", FINISHED, stopped.target);
      void this.reinstall();
    } else void this.background();
  }

  /** On every tick: how a setup that ran meanwhile ended, a check when one is due, and an update that can install now. */
  async tick(): Promise<void> {
    await this.learn();
    if (Date.now() >= this.nextCheck) return this.background();
    const { app, auto } = this.get();
    if ((auto === "unreadable" || auto === "unknown") && this.managed() && app?.version && !app.moveRequired && ["available", "ready"].includes(app.phase)) await this.readPolicy();
    await this.automatic(true);
  }

  /** Linux: the system's updater works without this window, which first hears of it when the service goes over to the new version. How
   *  that update stands is read then, and not at the next tick. */
  private overtake(): void {
    const { phase, status } = this.service.get(), version = phase === "ready" ? String(status?.version) : undefined;
    if (!this.system || !version || version === this.overtaken || !newerVersion(version, this.app.facts.get().version ?? "")) return;
    this.overtaken = version;
    this.nextCheck = 0;
    void this.tick().catch(() => undefined);
  }

  /** Ask again how the last update ended. */
  async learn(): Promise<void> {
    if (this.asked) return;
    this.asked = true;
    try {
      const unknownResult = this.get().result === "unknown";
      const outcome = await this.ask();
      if (outcome) await this.present(outcome);
      this.settle();
      // A late Linux receipt invalidates the last check, as does the first proof of installation after an unknown result.
      if (this.linux && outcome && (outcome.taken === "late" || unknownResult && this.get().receipt?.phase === "installed")) this.nextCheck = 0;
      if (outcome?.taken !== "late") return;
      this.ended();
    } finally { this.asked = false; }
  }

  /** The button where Cotal couldn't read how the last update ended. It only reads. */
  async again(): Promise<void> {
    const read = await this.app.operations.run(KEY, { label: "Checking the update result…", failure: "Cotal couldn't read the update result", way: "leave" }, async () => {
      await this.learn();
      return true;
    });
    if (read && this.linux && Date.now() >= this.nextCheck) await this.background();
  }

  private async ask(): Promise<Outcome | undefined> {
    let answer: Outcome | { deferred: "held" | "unknown" } | AppUpdateReceipt | null;
    try { answer = await this.app.native.invoke<typeof answer>("app_update_receipt") ?? null; } catch { this.missed(); return undefined; }
    if (answer && "deferred" in answer) {
      if (answer.deferred === "unknown") this.missed(); else { this.misses = 0; this.set({ result: "held" }); }
      return undefined;
    }
    this.misses = 0;
    if (this.get().result !== "unreadable") this.set({ result: undefined });
    if (!answer || !("taken" in answer)) {
      // Linux keeps its record in place, so only a changed one is news.
      const first = this.bare === undefined, key = recordKey(answer);
      if (key === this.bare || !first && !this.linux) return undefined;
      this.bare = key;
      return { taken: first ? "startup" : "late", result: answer };
    }
    return answer.attempt !== undefined && (answer.attempt === this.shown || answer.attempt === saved("sessionStorage", SHOWN)) ? undefined : answer;
  }

  private missed(): void { if (++this.misses >= 3 && this.get().result !== "unreadable") this.set({ result: "unknown" }); }

  private async present({ attempt, taken, result }: Outcome): Promise<void> {
    if (attempt !== undefined) { this.shown = attempt; save("sessionStorage", SHOWN, attempt); }
    if (result && "unreadable" in result) return this.set({ result: "unreadable", receipt: undefined, read: undefined });
    const receipt = withServiceRecord(result ?? undefined, await this.app.native.invoke<ServiceRecord | null>("app_update_service_record").catch(() => null));
    if (taken === "late" && this.doubt?.action === "install") this.settled();
    this.set({ receipt, read: undefined, result: undefined, finished: false, slow: false, ...(updateStoppedPartway(receipt) ? { stopped: receipt } : {}) });
    if (receipt?.phase === "failed") this.nextApply = Date.now() + APPLY_MS;
    this.settle();
  }

  /** The updater started the new service, and it never answered. */
  recorded(record: ServiceRecord): void { this.set({ receipt: withServiceRecord(this.get().receipt, record) }); }

  /** An installed update is over once the new service answers with everything back. Where none is set up there is nothing to wait for, for
   *  as long as that is what the readings say. */
  private settle(): void {
    const { receipt, finished, slow } = this.get(), service = this.service.get(), { phase, status } = service;
    const installed = receipt?.phase === "installed" && receipt.target === this.app.facts.get().version && !continuityLoss(receipt);
    // Not knowing whether a service is set up is no sign that there is none to wait for.
    const unseen = unsureOf(service);
    this.set({ noService: installed && phase === "not-set-up" && !unseen });
    if (!installed || finished) return;
    if (unseen && !this.lookedForService && !appOnlyUpdate(receipt)) { this.lookedForService = true; void this.service.look(); }
    if (appOnlyUpdate(receipt) || phase === "ready" && !appliedUpdateProgress(receipt, status)) this.set({ finished: true });
    if (phase !== "silent" && !unseen) { clearTimeout(this.slowTimer); this.slowTimer = undefined; this.set({ slow: false }); }
    else if (!slow) this.slowTimer ??= setTimeout(() => this.set({ slow: true }), SLOW_MS);
  }

  // Checking ------------------------------------------------------------------------------------------------------------------

  /** `switches` is the count when the request for this view was sent. */
  private accept(raw: unknown, switches = this.switches): AppUpdate | undefined {
    const app = parseAppUpdate(raw, this.app.facts.get().platform);
    if (!app) {
      // Only the updater itself may say that its record can't be read, so this is a reason of the window's own.
      if (this.linux) this.set({ app: { phase: "failed", reason: "rejected-view" } });
      return undefined;
    }
    if (!this.linux) { this.set({ app }); return app; }
    if (switches !== this.switches) app.policy = this.get().policy;
    const { doubt } = this;
    // An answer that got lost is over once the updater shows what it was about: a newer check, or how the update stands by now.
    if (doubt?.action === "check" && (app.checkedAt ?? 0) > (doubt.was?.checkedAt ?? 0)
      || doubt?.action === "install" && stand(app) !== stand(doubt.was) && !(app.phase === "installing" && !app.version)) this.settled();
    this.set({ app, ...(app.policy ? { policy: app.policy, auto: app.policy === "on" ? true : app.policy === "off" ? false : "unreadable" } : {}) });
    return app;
  }

  /** A view the updater sent by itself, while it downloads or installs. */
  pushed(raw: unknown): void {
    const app = this.accept(raw);
    if (!app) return;
    if (this.linux) {
      this.settled();
      if (app.phase === "ready" || app.phase === "current") this.set({ tried: false });
    } else if (app.phase === "downloading" || app.phase === "installing") this.set({ receipt: undefined });
    if (app.phase === "downloading" && this.unasked && !this.app.operations.busy(KEY)) void this.show(this.unasked);
  }

  /** A download that started by itself has its row and its Cancel, like one the person started. */
  private show({ version, work }: { version: string; work: Promise<unknown> }): Promise<void> {
    return this.app.operations.run(KEY, { label: `Downloading Cotal ${version}…`, failure: "The update wasn't downloaded" }, handle => this.stoppable(handle, async () => {
      // `automatic` says how it ended.
      await work.catch(() => undefined);
      this.cancelled(handle, version);
    }));
  }

  /** Only a check that came to its end here may install what it found. One that failed, or that the person stopped waiting for, may not. */
  async check(): Promise<void> {
    if (this.app.operations.busy(KEY)) return;
    this.set({ opened: undefined, asking: undefined });
    const looked = await this.app.operations.run(KEY, { label: "Checking for updates…", failure: "Cotal couldn't check for updates", way: "leave" }, async () => {
      let accepted = false;
      // Linux: only the first answer says whether the system updates this copy, and a refused request is told by that.
      if (this.linux && !this.get().app) await this.look(false).catch(() => undefined);
      if (this.system) await this.ofSystem("check", async () => { accepted = await this.look(true); });
      else accepted = await this.look(true);
      if (accepted) { this.app.operations.dismiss("move"); this.set({ tried: false }); }
      return accepted;
    });
    await this.readPolicy();
    if (looked) await this.automatic();
  }

  /** The check nobody asked for. */
  private async background(): Promise<void> {
    if (this.applying || this.app.operations.busy(KEY) || this.app.operations.busy("move")) return;
    // An update that timed out waits its ten minutes, also when a check finds it again meanwhile.
    const waits = this.timedOut();
    try { await this.look(false); }
    catch (error) {
      if (!this.system) this.set({ failed: words(error) });
      else if (!this.doubt || this.doubt.look) this.unsure(error, "check", true);
      return;
    }
    await this.readPolicy();
    const { app, receipt } = this.get();
    if (app?.phase === "available" || app?.phase === "ready" || this.freed()) await this.automatic(waits || app?.phase === "ready" || receipt?.phase === "failed");
  }

  /** One check at a time. A check nobody asked for takes the answer of the one that runs. The person's own is always sent. Answers whether
   *  the updater gave a view that can be shown. */
  private async look(manual: boolean): Promise<boolean> {
    if (this.looking && !manual) return this.looking;
    while (this.looking) await this.looking.catch(() => undefined);
    this.looking = this.lookNow(manual);
    try { return await this.looking; } finally { this.looking = undefined; }
  }

  private async lookNow(manual: boolean): Promise<boolean> {
    let next = CHECK_AGAIN_MS;
    this.set({ checking: true });
    try {
      const switches = this.switches;
      const app = this.accept(await this.app.native.invoke("app_update_check", { manual }), switches);
      if (!app) return false;
      if (manual || this.doubt?.look) this.settled();
      this.set({ failed: undefined });
      if (app.phase === "unconfigured") {
        next = UNCONFIGURED_MS;
        if (manual || !this.linux) { await this.readRelease(); next = this.get().release?.failure ? CHECK_AGAIN_MS : CHECK_MS; }
      } else if (["current", "available", "ready"].includes(app.phase)) next = CHECK_MS;
      // A Linux check in progress has no candidate yet. Read its result on the next progress tick.
      else if (this.linux && app.phase === "installing" && app.version === undefined) next = 0;
      const { receipt } = this.get();
      // Setup went back to the version before: that stands until the person puts it away, also where the release was withdrawn meanwhile.
      if (app.phase === "current" && receipt && !updateWentBack(receipt) && (receipt.phase === "failed" || !this.linux && receipt.target !== this.app.facts.get().version)) this.set({ receipt: undefined });
      return true;
    } finally { this.nextCheck = Date.now() + next; this.set({ checking: false }); }
  }

  private async readRelease(): Promise<void> {
    let release: ReleaseCheck;
    try { release = await this.app.bridge.request({ op: "update-latest" }) as unknown as ReleaseCheck; }
    catch (error) { release = { failure: `Cotal could not check for updates. ${words(error)}`, checkedAt: Date.now() }; }
    const known = this.get().release?.version;
    this.set({ release: release.failure && known ? { ...release, version: known } : release });
  }

  // The preference --------------------------------------------------------------------------------------------------------------

  /** The choice is one for the whole computer, and the terminal can change it too. It is read again when Settings opens. */
  async reread(): Promise<void> { if (this.get().app && !this.app.operations.busy("update-policy")) await this.readPolicy(); }

  private async readPolicy(): Promise<void> {
    const switches = this.switches;
    try { this.keepPolicy(await this.app.bridge.request({ op: "update-policy" }, { background: true }), switches); }
    catch { if (switches === this.switches) this.set({ auto: "unreadable", ...(this.system ? { policy: "unknown", schedule: "unread" } as const : {}) }); }
  }

  private keepPolicy(answer: Record<string, unknown>, switches: number): void {
    if (switches !== this.switches) return;
    if (this.system) {
      const parsed = parseLinuxUpdatePolicy(answer);
      if (!parsed) throw new Error("request-unconfirmed");
      if (parsed.policy !== "unknown" && this.doubt?.action === "switch") this.settled();
      return this.set({ ...parsed, notify: parsed.notify, auto: parsed.policy === "on" ? true : parsed.policy === "off" ? false : "unreadable" });
    }
    if (typeof answer.auto !== "boolean" && answer.auto !== "unknown") throw new Error("The automatic update preference is unavailable.");
    this.set({ auto: answer.auto, notify: typeof answer.notify === "boolean" ? answer.notify : undefined });
  }

  /** Whether a choice nobody saw the end of was saved: read where that choice is kept. A service that has only just started answers before
   *  it knows, and that settles nothing. */
  private checkPolicy(): Promise<void> {
    return this.app.operations.run("update-policy", { label: "Checking…", failure: "This couldn't be checked", way: "leave" }, async () => {
      if (!this.linux || this.managed()) return this.readPolicy();
      const known = await this.service.read() ? serviceUpdates(this.service.get().status) : undefined;
      if (!known || known.lastResult === "starting" || typeof (known.channel === "npm" ? known.automatic : known.notify) !== "boolean") throw new DaemonRefusal("OPERATION_UNKNOWN", "The background service hasn't said what is chosen.");
    });
  }

  /** Install updates by itself, or where this copy can't, say when there is one. On Linux without a package the background service keeps
   *  both choices, and where npm installed it, it updates itself. */
  setPolicy(on: boolean): Promise<void> {
    return this.app.operations.run("update-policy", { label: "Saving…", failure: "This wasn't saved", way: "leave", again: error => void (uncertain(error) ? this.checkPolicy() : this.setPolicy(on)) }, async () => {
      if (this.linux && !this.managed()) {
        await this.app.bridge.request({ op: "update-settings", ...(serviceUpdates(this.service.get().status)?.channel === "npm" ? { auto: on } : { notify: on }) });
        await this.service.read();
        return;
      }
      if (this.system) return this.ofSystem("switch", async () => {
        const parsed = parseLinuxUpdatePolicy(await this.app.bridge.request({ op: "update-policy", auto: on }));
        // Saved only when the system updater answers with the choice that was made.
        if (parsed?.policy !== (on ? "on" : "off")) throw new Error("request-unconfirmed");
        this.switches++;
        this.keepPolicy({ ...parsed }, this.switches);
        const { app } = this.get();
        if (app) this.set({ app: { ...app, policy: parsed.policy } });
      });
      const managed = this.managed(), { auto, notify } = await this.app.bridge.request({ op: "update-policy", ...(managed ? { auto: on } : { notify: on }) });
      if (typeof (managed ? auto : notify) !== "boolean") throw new Error("Cotal couldn't confirm the choice.");
      this.switches++;
      // The answer leaves out a choice that can't be read any more. That takes nothing from the one that was saved.
      this.set({ auto: typeof auto === "boolean" || auto === "unknown" ? auto : "unreadable", notify: typeof notify === "boolean" ? notify : undefined });
    });
  }

  // Installing ------------------------------------------------------------------------------------------------------------------

  /** Whether the agents an update waited for are gone, read after it was refused. */
  private freed(): AppUpdateReceipt | string | undefined {
    const { platform, hidden } = this.app.facts.get(), { app, receipt } = this.get(), { phase, status, reading } = this.service.get();
    if (platform !== "win32" || !hidden || phase !== "ready" || !hasReadableEmptyInventory(status)) return undefined;
    const wait = this.agentWait;
    if (wait && !wait.retried && wait.version === app?.version && reading > wait.after) return wait.version;
    return occupiedUpdateReceipt(receipt, this.retried, app?.version);
  }

  /** Waiting for the service took too long, which passes by itself. */
  private timedOut(): boolean { const { app } = this.get(); return app?.phase === "failed" && app.reasonCode === "status-timeout"; }

  /** Install a waiting update without being asked, when that is what the person chose. The app itself refuses while the window is
   *  open or an agent would notice. */
  async automatic(tick = false): Promise<void> {
    const { app, auto } = this.get(), { operations } = this.app;
    if (this.linux || auto !== true || !app?.version || app.moveRequired || this.applying || this.looking || operations.busy(KEY) || operations.busy("move")) return;
    const retry = tick && this.app.facts.get().hidden && this.timedOut();
    if (!retry && app.phase !== "available" && app.phase !== "ready") return;
    if (app.phase === "available" && app.version === this.declined) return;
    const freed = this.freed();
    if (!freed && (tick || this.agentWait?.version === app.version) && Date.now() < this.nextApply) return;
    this.applying = true;
    if (freed || retry) this.set({ retrying: true });
    if (freed && typeof freed !== "string") this.retried = freed;
    this.agentWait = typeof freed === "string" && this.agentWait ? { ...this.agentWait, retried: true } : undefined;
    const work = this.app.native.invoke("app_update_apply", { explicit: false });
    this.unasked = { version: app.version, work };
    try {
      const after = this.accept(await work);
      this.set({ failed: undefined });
      if (!freed && this.app.facts.get().platform === "win32" && after?.reasonCode === "agents-running" && after.version) this.agentWait = { version: after.version, after: this.service.get().reading, retried: false };
    } catch (error) {
      const now = this.get().app, said = words(error);
      if (now === app) this.set({ app: { ...app, reason: said, reasonCode: undefined } });
      // The updater may have said the same by itself before the install came back with it.
      else if (now?.phase !== "failed" || now.reason !== said) this.set({ failed: said });
    }
    finally { this.nextApply = Date.now() + APPLY_MS; this.applying = false; this.unasked = undefined; this.set({ retrying: false }); }
  }

  /** The update row's button: download it, then restart into it. */
  update(): Promise<void> {
    const { app, receipt } = this.get();
    if (!app?.version || app.moveRequired) return Promise.resolve();
    if (this.linux) return app.phase === "available" ? this.installLinux() : Promise.resolve();
    if (updateNeedsDownload(app, receipt)) return this.download(app.version);
    return this.restart();
  }

  private download(version: string): Promise<void> {
    this.set({ opened: undefined });
    return this.app.operations.run(KEY, { label: `Downloading Cotal ${version}…`, failure: "The update wasn't downloaded" }, handle => this.stoppable(handle, async () => {
      this.accept(await this.app.native.invoke("app_update_download"));
      this.cancelled(handle, version);
    }));
  }

  /** Ends what the person cancelled. The app offers the update again where the stop reached it. A download that was complete before is here,
   *  and one that failed by itself is no stop: the row says either. */
  private cancelled({ signal }: Handle, version: string): void {
    const phase = this.get().app?.phase;
    if (!signal.aborted || phase === "ready") return;
    this.declined = version;
    if (phase === "available") throw signal.reason;
  }

  /** The download can be stopped at any time. What follows it replaces the app and goes on by itself, also where Cancel came too late. */
  private async stoppable({ signal, update }: Handle, work: () => Promise<void>): Promise<void> {
    let over = false;
    // The app only takes the stop once the download runs, so it is told until it has.
    const tell = async () => { while (!over && !await this.app.native.invoke<boolean>("app_update_cancel").catch(() => false)) await pause(100); };
    const stop = () => void tell();
    const follow = () => {
      const { app } = this.get(), loading = app?.phase === "downloading";
      if (loading) update({ way: "cancel", percent: app.total ? Math.min(100, Math.floor((app.downloaded ?? 0) / app.total * 100)) : undefined });
      else if (app?.phase === "installing") update({ state: "running", way: "leave", label: `Installing Cotal ${app.version}…`, percent: undefined });
    };
    signal.addEventListener("abort", stop, { once: true });
    const end = this.subscribe(follow);
    // A download that began by itself is already on its way.
    follow();
    try { await work(); } finally { over = true; end(); signal.removeEventListener("abort", stop); }
  }

  /** Asks about what runs in this window now, unless the person has seen all of it. Answers whether it asked. */
  private asks(seen: readonly Ending[] = []): boolean {
    const ends = this.app.operations.running().filter(operation => operation.key !== KEY && operation.way === "cancel");
    if (ends.every(operation => seen.some(item => item.id === operation.id))) return false;
    this.set({ asking: ends.map(({ id, key, label }) => ({ id, key, label: label.replace(/…$/, "") })) });
    return true;
  }

  /** Restart into the update. It cancels what this window still runs, so the person is asked about that first, and again about anything
   *  that started after the question. `seen` is what the question named, and only its own button hands it over. */
  restart(seen: readonly Ending[] = []): Promise<void> {
    if (this.asks(seen)) return Promise.resolve();
    this.set({ asking: undefined, opened: undefined });
    return this.app.operations.run(KEY, { label: "Getting the update ready…", failure: "Cotal wasn't updated", again: () => void this.restart() }, async handle => {
      const { signal } = handle;
      for (const { id, key } of seen) if (this.app.operations.of(key)?.id === id) this.app.operations.end(key);
      await Promise.race([this.app.operations.over(seen.map(({ id }) => id)), new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
      if (this.asks()) return;
      handle.update({ way: "leave" });
      // After a failure the release is looked up again: what is offered now installs, and nothing does when nothing is.
      if (this.get().app?.phase === "failed") { await this.look(true).catch(() => undefined); if (this.get().app?.phase === "current") return; }
      await this.apply(handle);
      this.cancelled(handle, this.get().app?.version ?? "");
    });
  }

  keep(): void { this.set({ asking: undefined }); }

  private async apply(handle: Handle): Promise<void> {
    this.set({ receipt: undefined, failed: undefined, read: undefined });
    this.applying = true;
    this.agentWait = undefined;
    const release = this.app.facts.get().platform === "win32" ? await this.app.bridge.quiet() : undefined;
    try { await this.stoppable(handle, async () => { this.accept(await this.app.native.invoke("app_update_apply", { explicit: true })); }); }
    finally { release?.(); this.applying = false; }
  }

  /** Setup stopped partway, so the service is off until the same update, or a newer one, installs. */
  reinstall(): Promise<void> {
    return this.app.operations.run(KEY, { label: "Checking for the update…", failure: "The update wasn't installed", way: "leave" }, async handle => {
      const failed = this.get().app?.phase === "failed";
      if (!this.get().app?.version || !["available", "ready"].includes(this.get().app!.phase)) await this.look(true);
      const { app } = this.get();
      // Nothing offered: the card turns into the installer's download by itself.
      if (app?.phase === "current") return;
      if (!app?.version || !["available", "ready", "failed", ...(failed ? ["preparing"] : [])].includes(app.phase)) throw new Error(app?.reason ?? "The update could not be checked. Choose Install again.");
      await this.apply(handle);
      const after = this.get().app;
      if (after?.phase === "installing") return;
      handle.signal.throwIfAborted();
      throw new Error(after?.reason ?? "The update could not start. Choose Install again.");
    });
  }

  private installLinux(): Promise<void> {
    const { app, policy, auto } = this.get();
    this.set({ tried: true, read: undefined });
    if ((app?.policy ?? policy) === "unknown" || !(app?.policy ?? policy) && auto === "unreadable") {
      this.unsure("request-unconfirmed", "switch");
      return Promise.resolve();
    }
    return this.app.operations.run(KEY, { label: `Installing Cotal ${app!.version}…`, failure: "Cotal wasn't updated", way: "leave" }, () => this.ofSystem("install", () => this.askSystem("app_update_apply", { explicit: true })));
  }

  /** The way out of paused installs: an administrator's install, which the system asks for. */
  resolve(): Promise<void> {
    const { app } = this.get();
    if (!app || !linuxResolveAction(app)) return Promise.resolve();
    this.set({ tried: true, read: undefined });
    return this.app.operations.run(KEY, { label: "Waiting for an administrator…", failure: "Cotal wasn't updated", way: "leave" }, () => this.ofSystem("install", () => this.askSystem("app_update_resolve")));
  }

  private async askSystem(command: string, args?: Record<string, unknown>): Promise<void> {
    const switches = this.switches;
    this.accept(await this.app.native.invoke(command, args), switches);
  }

  /** A request to the Linux system updater, which takes back what was said about the one before. One it doesn't confirm is said on the row,
   *  and what it knows is read again. */
  private async ofSystem(action: "install" | "switch" | "check", work: () => Promise<void>): Promise<void> {
    const was = this.get().app;
    this.settled();
    try { await work(); this.settled(); }
    catch (error) {
      this.unsure(error, action, false, was);
      if (action === "install" && !words(error).startsWith("unsupported:")) await this.askSystem("app_update_check", { manual: false }).catch(() => undefined);
    }
  }

  private unsure(error: unknown, action: Doubt["action"], look = false, was = this.get().app): void {
    this.doubt = { action, look, was };
    this.set({ unconfirmed: linuxRequestMessage(error, action) });
  }

  private settled(): void { this.doubt = undefined; this.set({ unconfirmed: undefined }); }

  /** Open the installer for this computer in the browser, or the release page when there is no sure file. */
  openInstaller(): Promise<void> {
    return this.app.operations.run(KEY, { label: "Opening the download…", failure: "The download didn't open", way: "leave" }, async () => {
      const { platform, arch, linuxPackage } = this.app.facts.get(), version = this.offered();
      const unknown = platform === "linux" && linuxPackage === "unknown";
      let url = latestReleaseUrl, opened = "Opening the release page in your browser.";
      if (version) {
        const files = await this.app.bridge.request({ op: "update-release", version }).then(answer => answer.assets as { name: string; url: string }[], () => undefined);
        const link = installerLink(version, platform, arch, files ?? [], linuxPackage === "unknown" ? undefined : linuxPackage);
        url = link.url;
        opened = link.available ? "Opening the installer download in your browser." : unknown ? "Cotal couldn't tell how it was installed, so it opened the release page. Choose the .deb or .rpm there."
          : files ? "No installer for this computer is on this release. Opening its release page." : "Cotal couldn't confirm the installer. Opening the release page.";
      }
      await this.app.native.invoke("open_browser", { url });
      this.set({ opened });
    });
  }

  /** Put away how the last update ended. A new outcome is shown again, also in the same words. */
  putAway(text: string): void { this.set({ read: text }); }

  dismiss(): void {
    const version = this.offered();
    this.set({ tried: false });
    if (version) { this.set({ dismissed: version }); save("localStorage", DISMISSED, version); }
  }
}
