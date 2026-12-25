import { failureOf } from "../failures";
import { Bridge } from "../lib/bridge";
import type { Native } from "../lib/native";
import { Operations, type Page } from "../lib/operations";
import { Store } from "../lib/store";
import { approvalUrl, canonicalProvider, COTAL_CLOUD_IDP, machinesUrl, onboardingLink, sameProvider } from "../model";
import type { ServiceAction } from "../service-manage";
import { accountsOf } from "../space-rows";
import { updateView, type UpdateStep, type UpdateView } from "../updates-view";
import { Accounts } from "./accounts";
import { Agents } from "./agents";
import { Approvals } from "./approvals";
import { Apps } from "./apps";
import type { Context, Facts } from "./context";
import { Fixes } from "./fixes";
import { Home } from "./home";
import { Logs } from "./logs";
import { Presence } from "./presence";
import { notRunning, Service } from "./service";
import { Spaces } from "./spaces";
import { Updates } from "./updates";

export interface Notice { readonly id: number; readonly text: string; readonly problem: boolean }
export interface WindowState {
  readonly page: Page;
  /** The page was opened by the app and not by a click in the sidebar, so the focus goes to it. */
  readonly moved: number;
  readonly started: boolean;
  readonly notices: readonly Notice[];
  /** A connection link that was opened: whose sign-in, and which space it is about. */
  readonly link?: { readonly provider: string; readonly space?: string };
  /** The question before the background service stops, restarts or is removed. */
  readonly ask?: ServiceAction;
}

const TICK_MS = 60_000, CLOSE_TICK_MS = 1_000;
const OS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };
const ARCH: Record<string, string> = { x64: "64-bit Intel / AMD", arm64: "ARM64", ia32: "32-bit Intel" };

/** Everything behind the window. Each part keeps its own state and none waits for another; this only introduces them. */
export class App implements Context {
  readonly facts = new Store<Facts>({ platform: "", arch: "", hidden: false });
  readonly window = new Store<WindowState>({ page: "home", moved: 0, started: false, notices: [] });
  readonly operations = new Operations();
  readonly bridge: Bridge;
  readonly service: Service;
  readonly approvals: Approvals;
  readonly fixes: Fixes;
  readonly spaces: Spaces;
  readonly accounts: Accounts;
  readonly apps: Apps;
  readonly agents: Agents;
  readonly presence: Presence;
  readonly logs: Logs;
  readonly updates: Updates;
  readonly home: Home;
  private ticker: ReturnType<typeof setTimeout> | undefined;
  private notices = 0;
  /** What the last look for a fix was about, so that each trouble is looked into once. */
  private trouble: unknown;
  private answered: (() => void) | undefined;
  private failedService: unknown;
  private askedForSpaces = false;

  constructor(readonly native: Native) {
    this.bridge = new Bridge(native);
    this.service = new Service(this);
    this.approvals = new Approvals(this);
    this.fixes = new Fixes(this, this.service);
    this.spaces = new Spaces(this, this.service, this.approvals, this.fixes);
    this.accounts = new Accounts(this, this.service, this.spaces, this.approvals, this.fixes);
    this.apps = new Apps(this);
    this.agents = new Agents(this, this.service);
    this.presence = new Presence(this);
    this.logs = new Logs(this);
    this.updates = new Updates(this, this.service);
    this.home = new Home(this, this.service, this.spaces, () => this.update());
    this.fixes.handover = () => this.updates.handover();
    this.fixes.label = space => this.spaces.label(space);
    this.fixes.applied = () => void this.apps.load().catch(() => undefined);
    const draw = () => this.home.refresh(this.operations.busy("spaces"));
    for (const store of [this.service, this.spaces, this.updates, this.facts]) store.subscribe(draw);
    this.service.subscribe(() => { this.lookIntoTrouble(); this.askForSpaces(); });
    this.operations.subscribe(() => this.lookIntoTrouble());
    this.updates.subscribe(() => this.showUpdate());
  }

  // What the window reads ---------------------------------------------------------------------------------------------------------

  update(): UpdateView {
    const move = this.operations.of("move");
    return updateView({ updates: this.updates.get(), facts: this.facts.get(), service: this.service.get(), busy: this.operations.busy("update"), ...(move?.state === "failed" ? { moveFailure: failureOf(move.error, move.failure) } : {}) });
  }

  tell(text: string, problem = false): void {
    const others = this.window.get().notices.filter(notice => notice.text !== text).slice(-2);
    this.window.set({ notices: [...others, { id: ++this.notices, text, problem }] });
  }
  untell(id: number): void { this.window.set({ notices: this.window.get().notices.filter(notice => notice.id !== id) }); }

  /** `moved` counts the openings that did not come from the sidebar. */
  open(page: Page, moved = true): void {
    this.window.set({ page, ...(moved ? { moved: this.window.get().moved + 1 } : {}) });
    if (page === "apps") void this.apps.open();
    if (page === "settings") { void this.service.look(); void this.presence.read().catch(() => undefined); }
  }

  // What the person can do from more than one place --------------------------------------------------------------------------------

  openDashboard(): void {
    const { status } = this.service.get();
    const signedIn = accountsOf(status).find(account => account.mode === "account" && account.hostSupport === "supported");
    const row = this.home.get().rows.find(item => item.works && item.provider && item.catalogId && item.instanceId);
    const provider = signedIn?.idpUrl ?? this.home.get().rows.find(item => item.provider)?.provider;
    if (signedIn?.idpUrl) this.browse(new URL("/machines", approvalUrl(signedIn.idpUrl)).href);
    else if (row) this.browse(machinesUrl(row.provider!, row.catalogId!, row.instanceId!));
    else if (provider) this.browse(new URL("/", approvalUrl(provider)).href);
    else { this.open("home"); this.tell("Sign in first. The dashboard opens with your account."); }
  }

  browse(url: string): void { void this.native.invoke("open_browser", { url }).catch(error => this.tell(String(error), true)); }

  /** Stop, Restart and Remove ask first, in the one place that names the agents they stop, wherever the person chose them. */
  ask(what?: ServiceAction, answered?: () => void): void {
    this.answered = answered;
    this.window.set({ ask: what });
    if (!what) return;
    if (this.window.get().page === "settings") void this.service.look(); else this.open("settings");
  }
  answer(): void {
    const { ask } = this.window.get(), { answered } = this;
    this.ask();
    if (!ask) return;
    answered?.();
    // What still runs for the service gives way, so the person's answer is never dropped.
    this.operations.giveWay("service");
    if (ask === "stop") void this.service.stop();
    else if (ask === "restart") void this.service.restart();
    else if (ask === "remove") void this.service.remove();
  }

  /** The update row's button, wherever it stands. */
  updateStep(step: UpdateStep): void {
    switch (step) {
      case "update": return void this.updates.update();
      case "reinstall": return void this.updates.reinstall();
      case "resolve": return void this.updates.resolve();
      case "installer": return void this.updates.openInstaller();
      case "move": return void this.presence.move({ forUpdate: true });
      case "open": return void this.presence.openInstalled();
      case "restart-service": return this.ask("restart");
      case "check": return void this.updates.check();
    }
  }

  rename(name: string): Promise<boolean | undefined> {
    return this.operations.run("name", { label: "Saving the name…", failure: "The name wasn't changed" }, async ({ signal }) => {
      try { this.facts.set({ computer: String((await this.bridge.request({ op: "name", name }, { signal })).computer) }); }
      // It may have been saved all the same, so the row shows what the computer is called now.
      catch (error) { await this.readFacts(); throw error; }
      return true;
    });
  }

  /** Another copy of Cotal runs the service. Look at what moving it here takes, and ask first where agents would stop. */
  takeOver(): void { void this.fixes.settle("", "Use this app", "Checking the background service…"); }

  /** Where nothing says whose sign-in it is, it is the one Home asks for, or else Cotal Cloud's. */
  signIn(provider = this.home.get().surface.action?.provider ?? COTAL_CLOUD_IDP): void { this.window.set({ link: undefined }); void this.accounts.signIn(provider); }

  // Starting ------------------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    const { native } = this, tell = (problem: boolean) => (text: string) => this.tell(text, problem);
    this.facts.set({ platform: await native.invoke<string>("app_platform").catch(() => "") });
    const commandLine = native.invoke<string | null>("prepare_command_line").catch(() => null);
    await Promise.all([
      native.listen("desktop-close-explained", tell(false)),
      native.listen("desktop-presence-error", tell(true)),
      native.listen("desktop-open-settings", () => this.open("settings")),
      native.listen("desktop-open-dashboard", () => this.openDashboard()),
      native.listen("desktop-stop-service", () => this.ask("stop")),
      native.listen("desktop-update", view => this.updates.pushed(view)),
      native.listen("desktop-update-service", record => this.updates.recorded(record as never)),
      native.listen("desktop-hidden", () => { this.facts.set({ hidden: true }); void this.updates.automatic(); }),
      native.listen("desktop-shown", () => this.shown()),
      native.listen("desktop-tray-open", () => { if (this.facts.get().hidden) void this.service.read({ background: true }); }),
    ]);
    const relocated = await native.invoke<string | null>("take_relocated_setup").catch(() => null);
    this.receive(await native.links(urls => this.receive(urls)).catch(() => []));
    void this.presence.read().catch(() => undefined);
    // Each of these starts a process of its own, which takes seconds on a slow computer, so none waits for another.
    this.service.follow();
    void this.apps.open();
    await Promise.all([this.readFacts(), this.service.known()]);
    await Promise.all([this.updates.begin(), this.spaces.load(false)]);
    this.window.set({ started: true });
    this.askForSpaces();
    this.schedule();
    void this.adoptTerminal(commandLine);
    // The person chose to set this computer up and had to move the app first. Go on where they left off.
    if (relocated) void this.continueSetup(relocated);
  }

  /** The accounts are asked for their spaces once the service first answers, which may be long after the window opened. */
  private askForSpaces(): void {
    if (this.askedForSpaces || !this.window.get().started || this.service.get().phase !== "ready") return;
    this.askedForSpaces = true;
    void this.spaces.load(true);
  }

  private async continueSetup(space: string): Promise<void> {
    if (this.service.get().phase !== "ready") await this.service.start();
    // The service's own row says why it didn't start.
    if (this.service.get().phase !== "ready") return;
    const find = () => this.home.get().rows.find(item => item.space === space);
    // The saved lists may not have been readable, or may be older than the space.
    if (!find()) await this.spaces.load(true);
    const row = find();
    if (!row) this.tell("Cotal moved, but it couldn't find the space you chose. Refresh your spaces, then choose Add.", true);
    else if (row.group === "other") await this.spaces.add(row);
  }

  private async readFacts(): Promise<void> {
    const { native } = this;
    this.facts.set({ version: await native.invoke<string>("app_version").catch(() => undefined) });
    try {
      const { version, platform, arch, machine, memoryBytes } = await this.bridge.request({ op: "about" });
      const chip = platform === "darwin" && arch === "arm64" ? "Apple silicon" : ARCH[String(arch)] ?? String(arch);
      this.facts.set({ version: String(version), platform: String(platform), arch: String(arch), computer: String(machine), details: `${OS[String(platform)] ?? platform} · ${chip} · ${Math.round(Number(memoryBytes) / 1024 ** 3)} GB` });
    } catch { /* The next tick asks again. */ }
    if (this.facts.get().platform === "linux" && !this.facts.get().linuxPackage) {
      const format = await native.invoke<string | null>("linux_package_format").catch(() => null);
      this.facts.set({ linuxPackage: format === "deb" || format === "rpm" ? format : "unknown" });
    }
  }

  /** One computer runs one Cotal, so the terminal's command becomes this app's. */
  private async adoptTerminal(prepared: Promise<string | null>): Promise<void> {
    const shell = await prepared;
    if (shell && await this.native.invoke<boolean>("take_command_line_note").catch(() => false)) this.tell(`The cotal terminal command isn't set up for your shell (${shell}). Everything in Cotal works without it.`);
    await this.bridge.request({ op: "command-line" }).catch(() => undefined);
  }

  private shown(): void {
    const { hidden } = this.facts.get();
    this.facts.set({ hidden: false });
    if (hidden) void this.tick();
  }

  private schedule(): void {
    clearTimeout(this.ticker);
    this.ticker = setTimeout(() => void this.tick(), this.update().progress ? CLOSE_TICK_MS : TICK_MS);
  }

  private async tick(): Promise<void> {
    clearTimeout(this.ticker);
    if (!this.facts.get().computer) await this.readFacts();
    await this.updates.tick().catch(() => undefined);
    this.home.refresh();
    this.schedule();
  }

  /** Connection links the person opened. A link fills in what to do and never does it by itself. */
  private receive(urls: string[]): void {
    if (!urls.length) return;
    if (urls.length > 1) return this.tell("Open one connection link at a time.", true);
    try {
      const { idp, space } = onboardingLink(urls[0]!), provider = canonicalProvider(idp);
      this.window.set({ link: { provider, ...(space ? { space } : {}) } });
      this.open("home");
      // A space added a moment ago is not on the saved list yet.
      if (accountsOf(this.service.get().status).some(account => account.mode === "account" && sameProvider(account.idpUrl, provider))) void this.spaces.refresh();
    } catch (error) { this.tell(error instanceof Error ? error.message : String(error), true); }
  }

  // What happens by itself --------------------------------------------------------------------------------------------------------------

  /** When the service can't settle something alone, look for what puts it right. Looking changes nothing. One that isn't running only
   *  needs its start, so it is looked into once that fails. */
  private lookIntoTrouble(): void {
    const { phase, error, overdue, status } = this.service.get(), operation = this.operations.of("service");
    const failed = operation?.state === "failed" ? operation.error : undefined;
    const now = phase === "problem" ? error instanceof Error ? error.message : String(error) : overdue && !notRunning(error) ? "overdue" : status?.recovery != null && phase === "ready" ? "recovery" : undefined;
    const fresh = now !== undefined && now !== this.trouble || failed !== undefined && failed !== this.failedService;
    this.trouble = now;
    this.failedService = failed;
    if (fresh && !this.operations.busy("fix")) void this.fixes.look().catch(() => undefined);
  }

  private offered: string | null | undefined;
  private showUpdate(): void {
    const version = this.update().offer?.version ?? null;
    if (version !== this.offered) { this.offered = version; void this.native.invoke("set_update_notice", { version }).catch(() => undefined); }
    if (this.window.get().started) this.schedule();
  }
}
