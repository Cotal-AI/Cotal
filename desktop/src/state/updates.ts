import { appliedUpdateProgress, appOnlyUpdate, continuityLoss, handoverFact, hasReadableEmptyInventory, linuxRequestMessage, linuxResolveAction, occupiedUpdateReceipt, parseAppUpdate, parseLinuxUpdatePolicy, updateStillClosing, updateStoppedPartway, withServiceRecord, type AppUpdate, type AppUpdateReceipt, type AutomaticUpdatePreference, type LinuxUpdatePolicy, type LinuxUpdateSchedule, type ServiceRecord } from "../app-update";
import type { Handover } from "../fixes-model";
import type { Handle } from "../lib/operations";
import { Store } from "../lib/store";
import { installerLink, latestReleaseUrl, type ReleaseCheck } from "../updates";
import type { Context } from "./context";
import type { Service } from "./service";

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
  /** The installed update needs no more waiting. */
  readonly finished: boolean;
  /** The restarting service has not answered for longer than it usually takes. */
  readonly slow: boolean;
  /** `held`: a setup is replacing Cotal now. The others: Cotal can't learn how the last update ended. */
  readonly result?: "held" | "unknown" | "unreadable";
  /** What opening the installer led to. */
  readonly opened?: string;
  readonly dismissed?: string;
  /** What a restart would end, asked before it goes ahead. */
  readonly asking?: readonly string[];
}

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
  /** Counts the automatic-update switches the Linux updater confirmed. What was read before the last one is older than it. */
  private switches = 0;
  private looking: Promise<void> | undefined;
  private applying = false;
  private nextCheck = 0;
  private nextApply = 0;
  /** The refused update that was already tried once more after its agents finished. */
  private retried: AppUpdateReceipt | undefined;
  /** An update that waits for running agents, and the status reading it was refused at. */
  private agentWait: { version: string; after: number; retried: boolean } | undefined;
  private asked = false;
  private misses = 0;
  private bare: string | undefined;
  private shown: string | undefined;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly app: Context, private readonly service: Service) {
    super({ auto: undefined, checking: false, finished: false, slow: false, dismissed: saved("localStorage", DISMISSED) });
    service.subscribe(() => this.settle());
  }

  private get linux(): boolean { return this.app.facts.get().platform === "linux"; }
  /** Whether this copy can update itself at all. */
  managed(): boolean { const { app } = this.get(); return app !== undefined && app.phase !== "unconfigured"; }
  /** Linux: the system's package updates it, and keeps the choice of whether that goes by itself. */
  private get system(): boolean { return this.linux && this.managed(); }
  offered(): string | undefined { const { app, release } = this.get(); return this.managed() ? app!.version : release?.version; }
  /** What a fix is told while an installed update may still be handing the service over. */
  handover(): Handover | undefined { return handoverFact(this.get().receipt, this.app.facts.get().version, Date.now()); }

  // How the last update ended ------------------------------------------------------------------------------------------------

  /** When the app opens: learn how the last update ended, and finish one that stopped partway once, by itself. */
  async begin(): Promise<void> {
    const outcome = await this.ask();
    if (outcome) await this.present(outcome);
    const { stopped } = this.get();
    if (outcome?.taken === "startup" && stopped && this.service.get().phase === "setup-interrupted" && saved("localStorage", FINISHED) !== stopped.target) {
      save("localStorage", FINISHED, stopped.target);
      void this.reinstall();
    } else void this.background();
  }

  /** On every tick: how a setup that ran meanwhile ended, a check when one is due, and an update that can install now. */
  async tick(): Promise<void> {
    await this.learn();
    const { app, auto } = this.get();
    if (Date.now() >= this.nextCheck) return this.background();
    if ((auto === "unreadable" || auto === "unknown") && this.managed() && app?.version && !app.moveRequired && ["available", "ready"].includes(app.phase)) await this.readPolicy();
    await this.automatic(true);
  }

  /** Ask again how the last update ended. */
  async learn(): Promise<void> {
    if (this.asked) return;
    this.asked = true;
    try { const outcome = await this.ask(); if (outcome) await this.present(outcome); this.settle(); } finally { this.asked = false; }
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

  private async present({ attempt, result }: Outcome): Promise<void> {
    if (attempt !== undefined) { this.shown = attempt; save("sessionStorage", SHOWN, attempt); }
    if (result && "unreadable" in result) return this.set({ result: "unreadable", receipt: undefined });
    const receipt = withServiceRecord(result ?? undefined, await this.app.native.invoke<ServiceRecord | null>("app_update_service_record").catch(() => null));
    this.set({ receipt, result: undefined, finished: false, slow: false, ...(updateStoppedPartway(receipt) ? { stopped: receipt } : {}) });
    if (receipt?.phase === "failed") this.nextApply = Date.now() + APPLY_MS;
    this.settle();
  }

  /** The updater started the new service, and it never answered. */
  recorded(record: ServiceRecord): void { this.set({ receipt: withServiceRecord(this.get().receipt, record) }); }

  /** An installed update is over once the new service answers with everything back, or when there is no service to wait for. */
  private settle(): void {
    const { receipt, finished, slow } = this.get(), { phase, status } = this.service.get();
    if (receipt?.phase !== "installed" || finished || receipt.target !== this.app.facts.get().version || continuityLoss(receipt)) return;
    if (appOnlyUpdate(receipt) || phase === "not-set-up" || phase === "ready" && !appliedUpdateProgress(receipt, status)) this.set({ finished: true });
    if (phase !== "silent") { clearTimeout(this.slowTimer); this.slowTimer = undefined; this.set({ slow: false }); }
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
    this.set({ app, ...(app.policy ? { policy: app.policy, auto: app.policy === "on" ? true : app.policy === "off" ? false : "unreadable" } : {}) });
    return app;
  }

  /** A view the updater sent by itself, while it downloads or installs. */
  pushed(raw: unknown): void {
    const app = this.accept(raw);
    if (!app) return;
    if (this.linux) this.set({ unconfirmed: undefined });
    else if (app.phase === "downloading" || app.phase === "installing") this.set({ receipt: undefined });
  }

  check(): Promise<void> {
    this.set({ opened: undefined, asking: undefined });
    return this.app.operations.run(KEY, { label: "Checking for updates…", failure: "Cotal couldn't check for updates", way: "leave" }, async () => {
      if (this.system) await this.ofSystem("check", () => this.look(true));
      else await this.look(true);
      this.app.operations.dismiss("move");
    }).then(() => this.automatic());
  }

  /** The check nobody asked for. Its failure is only said where it changes what the row can claim. */
  private async background(): Promise<void> {
    if (this.applying || this.app.operations.busy(KEY) || this.app.operations.busy("move")) return;
    try { await this.look(false); }
    catch (error) { if (this.system) this.set({ unconfirmed: linuxRequestMessage(error, "check") }); return; }
    if (this.get().app?.phase === "available" || this.freed()) await this.automatic(this.get().receipt?.phase === "failed");
  }

  /** One check at a time. Whoever asks while one runs gets its answer, except on Linux, where only an asked check looks past the saved result. */
  private async look(manual: boolean): Promise<void> {
    const running = this.looking;
    if (running) { await running; if (!manual || !this.linux) return; }
    this.looking = this.lookNow(manual);
    try { await this.looking; } finally { this.looking = undefined; }
  }

  private async lookNow(manual: boolean): Promise<void> {
    let next = CHECK_AGAIN_MS;
    this.set({ checking: true });
    try {
      const switches = this.switches;
      const app = this.accept(await this.app.native.invoke("app_update_check", { manual }), switches);
      if (!app) return;
      if (app.phase === "unconfigured") {
        next = UNCONFIGURED_MS;
        if (manual || !this.linux) { await this.readRelease(); next = this.get().release?.failure ? CHECK_AGAIN_MS : CHECK_MS; }
      } else if (["current", "available", "ready"].includes(app.phase)) next = CHECK_MS;
      const { receipt } = this.get();
      if (app.phase === "current" && receipt && (receipt.phase === "failed" || !this.linux && receipt.target !== this.app.facts.get().version)) this.set({ receipt: undefined });
    } finally { this.nextCheck = Date.now() + next; this.set({ checking: false }); }
    await this.readPolicy();
  }

  private async readRelease(): Promise<void> {
    let release: ReleaseCheck;
    try { release = await this.app.bridge.request({ op: "update-latest" }) as unknown as ReleaseCheck; }
    catch (error) { release = { failure: `Cotal could not check for updates. ${words(error)}`, checkedAt: Date.now() }; }
    const known = this.get().release?.version;
    this.set({ release: release.failure && known ? { ...release, version: known } : release });
  }

  // The preference --------------------------------------------------------------------------------------------------------------

  private async readPolicy(): Promise<void> {
    const switches = this.switches;
    try { this.keepPolicy(await this.app.bridge.request({ op: "update-policy" }, { background: true }), switches); }
    catch { if (switches === this.switches) this.set({ auto: "unreadable", ...(this.system ? { policy: "unknown", schedule: "unread" } as const : {}) }); }
  }

  private keepPolicy(answer: Record<string, unknown>, switches: number): void {
    if (this.system) {
      if (switches !== this.switches) return;
      const parsed = parseLinuxUpdatePolicy(answer);
      if (!parsed) throw new Error("request-unconfirmed");
      return this.set({ ...parsed, notify: parsed.notify, auto: parsed.policy === "on" ? true : parsed.policy === "off" ? false : "unreadable" });
    }
    if (typeof answer.auto !== "boolean" && answer.auto !== "unknown") throw new Error("The automatic update preference is unavailable.");
    this.set({ auto: answer.auto, notify: typeof answer.notify === "boolean" ? answer.notify : undefined });
  }

  /** Install updates by itself, or where this copy can't, say when there is one. */
  setPolicy(on: boolean): Promise<void> {
    return this.app.operations.run("update-policy", { label: "Saving…", failure: "This wasn't saved", way: "leave" }, async () => {
      if (this.system) return this.ofSystem("switch", async () => {
        const parsed = parseLinuxUpdatePolicy(await this.app.bridge.request({ op: "update-policy", auto: on }));
        // Saved only when the system updater answers with the choice that was made.
        if (parsed?.policy !== (on ? "on" : "off")) throw new Error("request-unconfirmed");
        this.switches++;
        this.keepPolicy({ ...parsed }, this.switches);
        const { app } = this.get();
        if (app) this.set({ app: { ...app, policy: parsed.policy } });
      });
      const answer = await this.app.bridge.request({ op: "update-policy", ...(this.managed() ? { auto: on } : { notify: on }) });
      if (typeof (this.managed() ? answer.auto : answer.notify) !== "boolean") throw new Error("Cotal couldn't confirm the choice.");
      this.keepPolicy({ auto: this.get().auto, ...answer }, this.switches);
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

  /** Install a waiting update without being asked, when that is what the person chose. The app itself refuses while the window is
   *  open or an agent would notice. */
  async automatic(tick = false): Promise<void> {
    const { app, auto } = this.get(), { operations } = this.app;
    if (this.linux || auto !== true || !app?.version || app.moveRequired || this.applying || this.looking || operations.busy(KEY) || operations.busy("move")) return;
    const retry = tick && this.app.facts.get().hidden && app.phase === "failed" && app.reasonCode === "status-timeout";
    if (!retry && app.phase !== "available" && app.phase !== "ready") return;
    const freed = this.freed();
    if (!freed && (tick || this.agentWait?.version === app.version) && Date.now() < this.nextApply) return;
    this.applying = true;
    if (freed && typeof freed !== "string") this.retried = freed;
    this.agentWait = typeof freed === "string" && this.agentWait ? { ...this.agentWait, retried: true } : undefined;
    try {
      const after = this.accept(await this.app.native.invoke("app_update_apply", { explicit: false }));
      if (!freed && this.app.facts.get().platform === "win32" && after?.reasonCode === "agents-running" && after.version) this.agentWait = { version: after.version, after: this.service.get().reading, retried: false };
    } catch (error) { if (this.get().app === app) this.set({ app: { ...app, reason: words(error), reasonCode: undefined } }); }
    finally { this.nextApply = Date.now() + APPLY_MS; this.applying = false; }
  }

  /** The update row's button: download it, then restart into it. */
  update(): Promise<void> {
    const { app, receipt } = this.get();
    if (!app?.version || app.moveRequired) return Promise.resolve();
    if (this.linux) return app.phase === "available" ? this.installLinux() : Promise.resolve();
    if (app.phase === "download-failed" || app.phase === "available" && !updateStillClosing(receipt) && !updateStoppedPartway(receipt)) return this.download(app.version);
    return this.restart();
  }

  private download(version: string): Promise<void> {
    this.set({ opened: undefined });
    return this.app.operations.run(KEY, { label: `Downloading Cotal ${version}…`, failure: "The update wasn't downloaded" }, handle => this.stoppable(handle, async () => {
      this.accept(await this.app.native.invoke("app_update_download"));
      handle.signal.throwIfAborted();
    }));
  }

  /** The download can be stopped at any time. What follows it replaces the app and goes on by itself. */
  private async stoppable({ signal, update }: Handle, work: () => Promise<void>): Promise<void> {
    const stop = () => void this.app.native.invoke("app_update_cancel").catch(() => undefined);
    const follow = () => {
      const { app } = this.get(), loading = app?.phase === "downloading";
      if (loading) update({ way: "cancel", percent: app.total ? Math.min(100, Math.floor((app.downloaded ?? 0) / app.total * 100)) : undefined });
      else if (app?.phase === "installing") update({ way: "leave", label: `Installing Cotal ${app.version}…`, percent: undefined });
    };
    signal.addEventListener("abort", stop, { once: true });
    const end = this.subscribe(follow);
    try { await work(); } finally { end(); signal.removeEventListener("abort", stop); }
  }

  /** Restart into the update. It ends what this window still runs, so that is asked about first. */
  restart(): Promise<void> {
    const ends = this.app.operations.running().filter(operation => operation.key !== KEY && operation.way === "cancel").map(operation => operation.label.replace(/…$/, ""));
    if (ends.length && !this.get().asking) { this.set({ asking: ends }); return Promise.resolve(); }
    this.set({ asking: undefined, opened: undefined });
    return this.app.operations.run(KEY, { label: "Getting the update ready…", failure: "Cotal wasn't updated", way: "leave" }, async handle => {
      // After a failure the release is looked up again: what is offered now installs, and nothing does when nothing is.
      if (this.get().app?.phase === "failed") { await this.look(true).catch(() => undefined); if (this.get().app?.phase === "current") return; }
      await this.apply(handle);
    });
  }

  keep(): void { this.set({ asking: undefined }); }

  private async apply(handle: Handle): Promise<void> {
    this.set({ receipt: undefined });
    this.applying = true;
    this.agentWait = undefined;
    const release = this.app.facts.get().platform === "win32" ? await this.app.bridge.quiet() : undefined;
    try { await this.stoppable(handle, async () => { this.accept(await this.app.native.invoke("app_update_apply", { explicit: true })); }); }
    finally { release?.(); this.applying = false; }
  }

  /** Setup stopped partway, so the service is off until the same update, or a newer one, installs. */
  reinstall(): Promise<void> {
    return this.app.operations.run(KEY, { label: "Checking for the update…", failure: "Cotal didn't finish updating", way: "leave" }, async handle => {
      const failed = this.get().app?.phase === "failed";
      if (!this.get().app?.version || !["available", "ready"].includes(this.get().app!.phase)) await this.look(true);
      const { app } = this.get();
      // Nothing offered: the card turns into the installer's download by itself.
      if (app?.phase === "current") return;
      if (!app?.version || !["available", "ready", "failed", ...(failed ? ["preparing"] : [])].includes(app.phase)) throw new Error("The update could not be checked. Try again.");
      await this.apply(handle);
      const after = this.get().app;
      if (after?.phase === "installing") return;
      handle.signal.throwIfAborted();
      throw new Error(after?.reason ?? "The update could not start. Choose Install again.");
    });
  }

  private installLinux(): Promise<void> {
    const { app, policy, auto } = this.get();
    if ((app?.policy ?? policy) === "unknown" || !(app?.policy ?? policy) && auto === "unreadable") {
      this.set({ unconfirmed: linuxRequestMessage("request-unconfirmed", "switch") });
      return Promise.resolve();
    }
    return this.app.operations.run(KEY, { label: `Installing Cotal ${app!.version}…`, failure: "Cotal wasn't updated", way: "leave" }, () => this.ofSystem("install", () => this.askSystem("app_update_apply", { explicit: true })));
  }

  /** The way out of paused installs: an administrator's install, which the system asks for. */
  resolve(): Promise<void> {
    const { app } = this.get();
    if (!app || !linuxResolveAction(app)) return Promise.resolve();
    return this.app.operations.run(KEY, { label: "Waiting for an administrator…", failure: "Cotal wasn't updated", way: "leave" }, () => this.ofSystem("install", () => this.askSystem("app_update_resolve")));
  }

  private async askSystem(command: string, args?: Record<string, unknown>): Promise<void> {
    const switches = this.switches;
    this.accept(await this.app.native.invoke(command, args), switches);
  }

  /** A request to the Linux system updater. One it doesn't confirm is said on the row, and what it knows is read again. */
  private async ofSystem(action: "install" | "switch" | "check", work: () => Promise<void>): Promise<void> {
    try { await work(); this.set({ unconfirmed: undefined }); }
    catch (error) {
      this.set({ unconfirmed: linuxRequestMessage(error, action) });
      if (action === "install" && !words(error).startsWith("unsupported:")) await this.askSystem("app_update_check", { manual: false }).catch(() => undefined);
    }
  }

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

  dismiss(): void {
    const version = this.offered();
    if (version) { this.set({ dismissed: version }); save("localStorage", DISMISSED, version); }
  }
}
