import { failureOf } from "../failures";
import { Bridge, codeOf, uncertain } from "../lib/bridge";
import type { Native } from "../lib/native";
import { Operations, progressing, type Page } from "../lib/operations";
import { Store } from "../lib/store";
import { approvalUrl, canonicalProvider, COTAL_CLOUD_IDP, hasDashboard, holdsSignIn, hostOf, isCotalCloudIdp, machinesUrl, onboardingLink, sameProvider, type Frame } from "../model";
import type { RemainingComputerSpaces, ServiceAction } from "../service-manage";
import { accountsOf, refusedConnectors, type Status } from "../space-rows";
import { releaseUrl, serviceInstall, serviceUpdates } from "../updates";
import { updateView, type UpdateStep, type UpdateView } from "../updates-view";
import { Accounts } from "./accounts";
import { Agents } from "./agents";
import { Approvals } from "./approvals";
import { Apps } from "./apps";
import { Cloud } from "./cloud";
import type { Context, Facts } from "./context";
import { Fixes } from "./fixes";
import { FullAccess } from "./full-access";
import { Hidden, type Keeper } from "./hidden";
import { Home } from "./home";
import { Logs } from "./logs";
import { Presence } from "./presence";
import { askedRun, instanceOf, listing, notRunning, programRemoved, Service } from "./service";
import { Spaces } from "./spaces";
import { Updates } from "./updates";

export interface Notice { readonly id: number; readonly text: string; readonly problem: boolean; /** What the person can run, to copy. */ readonly command?: string }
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
  /** Another run of the service took its place while the question was open, so its answer doesn't count any more. */
  readonly expired?: boolean;
  /** The space to bring into view, and the how manieth time. */
  readonly show?: { readonly space: string; readonly n: number };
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
  readonly fullAccess: FullAccess;
  readonly cloud: Cloud;
  readonly logs: Logs;
  readonly updates: Updates;
  readonly home: Home;
  readonly hidden: Hidden;
  private ticker: ReturnType<typeof setTimeout> | undefined;
  /** How long the next tick was set to take. There is none while a tick runs, because it sets the next one itself. */
  private pace: number | undefined;
  private notices = 0;
  /** What the last look for a fix was about, so that each trouble is looked into once. */
  private trouble: unknown;
  private answered: (() => void) | undefined;
  /** What the service had said when the open question was asked, or "none" where none answered. Unset while that isn't known. */
  private askedAbout: Status | "none" | undefined;
  private failedService: unknown;
  private denied: unknown;
  private lookedOnce = false;
  /** What the service last said runs here. */
  private listed: string | undefined;
  /** The accounts, spaces and agent hosts that the service last named. */
  private joined: string | undefined;
  /** The app was told whether its window is on the screen. */
  private placed = false;

  constructor(readonly native: Native, keeper?: Keeper) {
    this.bridge = new Bridge(native);
    this.service = new Service(this);
    this.approvals = new Approvals(this);
    this.fixes = new Fixes(this, this.service);
    this.spaces = new Spaces(this, this.service, this.approvals, this.fixes);
    this.accounts = new Accounts(this, this.service, this.spaces, this.approvals, this.fixes);
    this.apps = new Apps(this, this.service);
    this.agents = new Agents(this, this.service);
    this.presence = new Presence(this);
    this.fullAccess = new FullAccess(this);
    this.cloud = new Cloud(this, this.service, url => this.browse(url));
    this.logs = new Logs(this);
    this.updates = new Updates(this, this.service);
    this.home = new Home(this, this.service, this.spaces, () => this.update());
    this.hidden = new Hidden(this, keeper);
    this.home.subscribe(() => this.hidden.used(this.home.get().rows));
    this.fixes.handover = () => this.updates.handover();
    this.fixes.label = space => this.spaces.label(space);
    this.fixes.applied = () => void this.apps.load().catch(() => undefined);
    this.apps.spaces = app => {
      const used = this.home.get().rows.filter(row => row.group === "using");
      return { list: [...used.filter(row => row.works), ...used.filter(row => !row.works)].map(({ space, label }) => ({ space, label })), matters: app.name === "claude" || app.package !== undefined };
    };
    const draw = () => this.home.refresh(this.operations.busy("spaces"));
    for (const store of [this.service, this.spaces, this.updates, this.facts]) store.subscribe(draw);
    this.service.subscribe(() => {
      this.accounts.readSignInFile();
      this.accounts.readSignIns();
      this.nameComputer(); this.expire(); this.lookAgain(); this.lookIntoTrouble();
      if (programRemoved(this.service.get().error)) void this.fixes.takeOverRemoved();
      this.askForSpaces(); this.readPresence();
    });
    this.operations.subscribe(() => { this.lookIntoTrouble(); this.askForSpaces(); });
    // A space's row stays while something runs for it, so it comes and goes with that. Home also says that the service starts, stops or
    // restarts, that a space is being turned on, and that an update goes on, while it is.
    let busy = "";
    this.operations.subscribe(() => {
      const now = [...Object.values(this.operations.get().all).filter(({ key }) => key.startsWith("space:")).map(({ key, state, turns, retriesApps }) => `${key} ${state} ${turns} ${retriesApps}`), this.service.turns(), this.service.changes(), progressing(this.operations.of("update"))].join();
      if (now !== busy) { busy = now; draw(); }
    });
    this.apps.subscribe(() => this.lookIntoTrouble());
    // What the tray says also depends on what the service keeps, and on which copy this is.
    for (const store of [this.updates, this.service, this.facts]) store.subscribe(() => this.showUpdate());
    // Nobody can answer what they don't see, so the question about Full access is over once it is out of sight.
    this.window.subscribe(() => { if (this.window.get().page !== "settings") this.fullAccess.close(); });
    this.facts.subscribe(() => { if (this.facts.get().hidden) this.fullAccess.close(); });
    // A setup that ran meanwhile kept the service and this app's own facts from this window.
    this.updates.ended = () => { void this.service.read({ background: true }); if (!this.facts.get().details) void this.readFacts(); };
    this.presence.recheck = () => void this.updates.check();
    this.spaces.settled = space => { if (this.linked(space)) this.window.set({ link: undefined }); };
  }

  // What the window reads ---------------------------------------------------------------------------------------------------------

  update(): UpdateView {
    const move = this.operations.of("move"), failed = move?.state === "failed" && this.presence.get().forUpdate;
    return updateView({ updates: this.updates.get(), facts: this.facts.get(), service: this.service.get(), busy: progressing(this.operations.of("update")), ...(failed ? { moveFailure: failureOf(move.error, move.failure) } : {}) });
  }

  /** Whether the open connection link is about this space, in the account that the link names. */
  linked(space: string): boolean {
    const { link } = this.window.get(), row = link?.space === undefined ? undefined : this.home.get().rows.find(item => item.space === space);
    return row !== undefined && sameProvider(row.provider ?? COTAL_CLOUD_IDP, link!.provider) && (row.catalogId ?? row.space) === link!.space;
  }

  tell(text: string, problem = false, command?: string): number {
    const others = this.window.get().notices.filter(notice => notice.text !== text).slice(-2);
    this.window.set({ notices: [...others, { id: ++this.notices, text, problem, ...(command ? { command } : {}) }] });
    return this.notices;
  }
  untell(id: number): boolean {
    const { notices } = this.window.get(), others = notices.filter(notice => notice.id !== id);
    this.window.set({ notices: others });
    return others.length < notices.length;
  }

  /** `moved` counts the openings that did not come from the sidebar. */
  open(page: Page, moved = true): void {
    this.window.set({ page, show: undefined, ...(moved ? { moved: this.window.get().moved + 1 } : {}) });
    if (page === "apps") void this.apps.open();
    if (page !== "settings") return;
    void this.service.look();
    void this.presence.read().catch(() => undefined);
    void this.updates.reread();
    void this.fullAccess.look();
    // A service that isn't running only needs its start, which stands right here.
    const { phase, overdue, error } = this.service.get();
    if (phase === "ready" || phase === "problem" || overdue && !notRunning(error)) void this.fixes.watch();
  }

  /** Bring a space's row into view, on the page that has it. */
  show(space: string): void { this.window.set({ page: "home", show: { space, n: (this.window.get().show?.n ?? 0) + 1 } }); }

  /** What the status in the sidebar leads to: Home, and there the space that needs the person where there is one. */
  showStatus(): void {
    this.open("home");
    const row = this.home.get().rows.find(item => item.word === "Needs you");
    if (row) this.show(row.space);
  }

  // What the person can do from more than one place --------------------------------------------------------------------------------

  /** The dashboard's page for this computer, or why there is none yet. A host that knows computers by account has one page for all of them.
   *  Another one has a page for each space, once that works here. `anywhere` is a request that has nothing to do with what the window shows. */
  dashboard(anywhere = false): { readonly url: string } | { readonly why: string } {
    const { phase, status, account } = this.service.get(), { rows } = this.home.get(), pages = rows.filter(item => item.works && item.provider && item.catalogId && item.instanceId);
    const added = anywhere ? undefined : pages.find(item => item.space === this.spaces.added), row = added ?? pages[0];
    const accounts = accountsOf(status), supported = accounts.filter(hasDashboard), signedIn = added ? supported.find(item => sameProvider(item.idpUrl, added.provider)) : supported[0];
    if (signedIn) {
      const url = new URL("/machines", approvalUrl(signedIn.idpUrl));
      if (added) url.searchParams.set("space", added.catalogId!);
      return { url: url.href };
    }
    if (row) return { url: machinesUrl(row.provider!, row.catalogId!, row.instanceId!) };
    // Cotal Cloud has that page for every account, also while nothing here can say how this computer stands.
    const cloud = [...rows.map(item => item.provider), ...accounts.map(item => item.idpUrl), account?.idpUrl].find(isCotalCloudIdp);
    if (cloud) return { url: new URL("/machines", approvalUrl(cloud)).href };
    const using = rows.filter(item => item.group !== "other");
    return { why: using.some(item => item.works) ? "Cotal doesn't know a dashboard page for this space."
      : using.length ? `Cotal can't open the dashboard until ${using.length === 1 ? "this space is connected. Its row says" : "one of these spaces is connected. Their rows say"} what it's waiting for.`
      : accounts.some(holdsSignIn) ? rows.length ? "Connect this computer to a space first, then open the dashboard." : this.noSpaces()
      : account && phase !== "ready" ? "Cotal can't tell where your dashboard is while the background service isn't running."
      : "Sign in first. The dashboard opens with your account." };
  }
  private noSpaces(): string {
    switch (this.spaces.empty()) {
      case "none": return `You have no spaces yet. ${this.whoGives()}`;
      case "unread": return "Your spaces couldn't be read. Choose Refresh, then open the dashboard.";
      case "reading": return "Cotal is still reading your spaces. Open the dashboard once they are listed.";
    }
  }
  /** How a person comes to their first space where no dashboard is known that could make one. */
  whoGives(): string {
    const hosts = accountsOf(this.service.get().status).filter(holdsSignIn).map(({ idpUrl }) => hostOf(idpUrl!));
    return `Ask whoever runs ${new Intl.ListFormat("en", { type: "disjunction" }).format(new Set(hosts))} for one, then choose Refresh.`;
  }
  openDashboard(anywhere = false): void {
    const page = this.dashboard(anywhere);
    if ("url" in page && !this.cloud.takes(page.url)) return this.browse(page.url);
    // How it goes stands on Home.
    if (anywhere || !("url" in page)) this.open("home");
    if ("url" in page) void this.cloud.open(page.url); else this.tell(page.why);
  }
  /** Whether that page opens in the app itself. */
  dashboardIsHere(): boolean { const page = this.dashboard(); return "url" in page && this.cloud.takes(page.url); }

  browse(url: string): void { void this.native.invoke("open_browser", { url }).catch(error => this.tell(String(error), true)); }

  /** Stop, Restart and Remove ask first, in the one place that names the agents they stop, wherever the person chose them. */
  ask(what?: ServiceAction, answered?: () => void): void {
    const { phase } = this.service.get();
    this.answered = answered;
    this.askedAbout = phase === "checking" ? undefined : this.service.run() ?? "none";
    this.window.set({ ask: what, expired: undefined });
    if (!what) return;
    if (this.window.get().page === "settings") void this.service.look(); else this.open("settings");
  }
  answer(): void {
    const { ask, expired } = this.window.get(), { answered, askedAbout } = this, agents = this.service.shown(), run = askedRun(askedAbout === "none" ? undefined : askedAbout);
    if (expired) return;
    const remaining = ask === "remove" ? this.spacesStillListingComputer() : undefined;
    this.ask();
    if (!ask) return;
    answered?.();
    // What still runs for the service gives way, so the person's answer is never dropped.
    this.operations.giveWay("service");
    if (ask === "stop") void this.service.stop(agents);
    else if (ask === "restart") void this.service.restart(agents, run);
    else if (ask === "remove") void this.service.remove(agents, run, remaining);
  }

  /** Use the current service answer's confirmed account lists, never the saved list from an earlier answer. */
  spacesStillListingComputer(): RemainingComputerSpaces | undefined {
    const { phase, status } = this.service.get();
    if (phase !== "ready" || !status || this.service.run() !== status) return;
    const scope = status.account as { unread?: unknown } | undefined;
    const accounts = accountsOf(status);
    if (!accounts.length || scope?.unread) return;
    if (accounts.some(account => account.mode !== "account" || account.hostSupport !== "supported" || account.message || account.cloud || !Number.isSafeInteger(account.desiredRevision) || !Array.isArray(account.spaces))) return;
    // The desired rows carry slugs, but no account-bound display names. An older catalog can name a different space.
    const listed = new Map<string, { slug: string; cloud: boolean }>();
    for (const account of accounts) for (const row of account.spaces) {
      if (row.desired !== true) continue;
      let provider: string;
      try { provider = canonicalProvider(account.idpUrl ?? ""); } catch { return; }
      if (row.provider != null && !sameProvider(row.provider, provider)) return;
      listed.set(JSON.stringify([provider, row.space]), { slug: row.space, cloud: isCotalCloudIdp(provider) });
    }
    const spaces = [...listed.values()];
    const cloud = spaces.some(space => space.cloud) ? spaces.every(space => space.cloud) ? "only" : "some" : undefined;
    return { names: spaces.map(space => space.slug).sort(), cloud };
  }
  /** Ask the same about the service that runs now. */
  askAgain(): void { this.ask(this.window.get().ask, this.answered); }
  /** The service itself found that another run took its place, before the window heard of it. A question that is open by then stays. */
  changed(what: ServiceAction): boolean {
    if (this.window.get().ask) return false;
    this.ask(what);
    this.window.set({ expired: true });
    return true;
  }

  /** Restart and Remove are for the service that ran when they were asked about. Stop is for whatever runs. */
  private expire(): void {
    const { ask, expired } = this.window.get(), { phase, status } = this.service.get(), { askedAbout } = this;
    if (!ask || ask === "stop" || expired || !status || phase !== "ready") return;
    if (askedAbout === undefined) this.askedAbout = status;
    else if (askedAbout === "none" || instanceOf(status) !== instanceOf(askedAbout)) { this.window.set({ expired: true }); void this.service.look(); }
  }

  /** What Settings says about the service is read again when other agents run in it. */
  private lookAgain(): void {
    const { phase, status } = this.service.get(), before = this.listed;
    if (phase !== "ready") return;
    this.listed = listing(status);
    if (before !== undefined && before !== this.listed && this.window.get().page === "settings") void this.service.look();
  }

  /** The person came back to the window. */
  focused(): void {
    const { page } = this.window.get();
    this.apps.refocus(page === "apps");
    // It may have been decided in a terminal meanwhile.
    if (page === "settings") void this.fullAccess.look();
  }

  /** The app turns Open at login on, and may offer its taskbar pin, once this computer is connected. It does so before the window hears of it. */
  private readPresence(): void {
    const { phase, status } = this.service.get();
    if (phase !== "ready") return;
    const account = status?.account as { hostSupport?: unknown; lastRegistration?: unknown } | undefined, hosts = Array.isArray(status?.managers) ? status.managers : [];
    const now = JSON.stringify([account?.hostSupport, Boolean(account?.lastRegistration), hosts.map(host => host?.state), accountsOf(status).map(({ idpUrl, mode, spaces }) => [idpUrl, mode, (spaces ?? []).map(({ space, desired, observed }) => [space, desired, observed])])]);
    if (now === this.joined) return;
    this.joined = now;
    void this.presence.read().catch(() => undefined);
  }

  /** The update row's button, wherever it stands. */
  updateStep(step: UpdateStep): void {
    switch (step) {
      case "update": return void this.updates.update();
      case "reinstall": return void this.updates.reinstall();
      case "resolve": return void this.updates.resolve();
      case "installer": return void this.updates.openInstaller();
      case "release": {
        const stopped = serviceInstall(serviceUpdates(this.service.get().status));
        return stopped && this.browse(releaseUrl(stopped.version));
      }
      case "move": return void this.presence.move({ forUpdate: true });
      case "open": return void this.presence.openInstalled({ forUpdate: true });
      case "restart-service": return this.ask("restart");
      case "start-service": return void this.service.start();
      case "take-over": return this.takeOver();
      case "connectors": return void this.fixes.settle("", "Set up agent apps again", "Setting up agent apps…", () => this.update().progress?.action?.step === step);
      case "finish-setup": return void this.fixes.settle("", "Set up background service", "Setting up the background service…");
      case "result": return void this.updates.again();
      case "check": return void this.updates.check();
    }
  }

  rename(name: string): Promise<boolean | undefined> {
    const check = () => this.operations.run("name", { label: "Checking the name…", failure: "The name couldn't be checked" }, async ({ signal }) => { await this.service.read({ signal }); });
    return this.operations.run("name", { label: "Saving the name…", failure: "The name wasn't changed", again: error => void (uncertain(error) ? check() : this.rename(name)) }, async ({ signal }) => {
      try { this.facts.set({ computer: String((await this.bridge.request({ op: "name", name }, { signal })).computer) }); }
      // It may have been saved all the same, so the row shows what the computer is called now.
      catch (error) { await this.service.read(); throw error; }
      return true;
    });
  }

  /** The service knows what the person called this computer. Until it first says so, it goes by its own name. */
  private nameComputer(): void {
    const name = this.service.get().status?.computer;
    if (typeof name === "string" && name) this.facts.set({ computer: name });
  }


  /** Another copy of Cotal runs the service. Look at what moving it here takes, and ask first where agents would stop. */
  takeOver(): void { void this.fixes.settle("", "Use this app", "Checking the background service…"); }

  /** Where nothing says whose sign-in it is, it is the one Home asks for, or else Cotal Cloud's. */
  signIn(provider = this.home.get().surface.action?.provider ?? COTAL_CLOUD_IDP): void {
    // A link still says which space it was about, after the sign-in that it asks for.
    if (!sameProvider(this.window.get().link?.provider, provider)) this.window.set({ link: undefined });
    void this.accounts.signIn(provider);
  }

  // Starting ------------------------------------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    const { native } = this, tell = (problem: boolean) => (text: string) => this.tell(text, problem);
    this.facts.set({ platform: await native.invoke<string>("app_platform").catch(() => "") });
    const commandLine = native.invoke<string | null>("prepare_command_line").catch(() => null);
    await Promise.all([
      native.listen("desktop-close-explained", tell(false)),
      native.listen("desktop-presence-error", tell(true)),
      native.listen("desktop-open-settings", () => this.open("settings")),
      native.listen("desktop-open-dashboard", () => this.openDashboard(true)),
      native.listen<Frame>("desktop-cloud-closed", said => { this.open("home"); this.cloud.closed(said); }),
      native.listen("desktop-stop-service", () => this.ask("stop")),
      native.listen("desktop-update", view => this.updates.pushed(view)),
      native.listen("desktop-update-service", record => this.updates.recorded(record as never)),
      native.listen("desktop-hidden", () => { this.placed = true; this.facts.set({ hidden: true }); void this.updates.automatic(); }),
      native.listen("desktop-shown", () => this.shown()),
      native.listen("desktop-tray-open", () => { if (this.facts.get().hidden) void this.service.read({ background: true }); }),
    ]);
    const relocated = await native.invoke<string | null>("take_relocated_setup").catch(() => null);
    this.receive(await native.links(urls => this.receive(urls)).catch(() => []));
    void this.presence.read().catch(() => undefined);
    // Each of these starts a process of its own, which takes seconds on a slow computer, so none waits for another.
    this.service.follow();
    void this.apps.open();
    const known = this.service.known();
    await this.readFacts();
    await Promise.all([this.updates.begin(known), known.then(() => this.spaces.load(false))]);
    this.window.set({ started: true });
    this.askForSpaces();
    this.schedule();
    void this.adoptTerminal(commandLine);
    // The person chose to set this computer up and had to move the app first. Go on where they left off.
    if (relocated) void this.continueSetup(relocated);
  }

  /** The accounts are asked for their spaces once the service first answers, which may be long after the window opened, and again when one of
   *  them owes its list. A Refresh asks them itself, and what is owed after it is asked for when it ends. */
  private askForSpaces(): void {
    if (!this.window.get().started || this.service.get().phase !== "ready" || this.operations.running().some(({ key }) => key === "spaces") || !this.spaces.owed()) return;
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
    if (!row) this.tell("Cotal moved, but it couldn't find the space you chose. Refresh your spaces, then turn it on.", true);
    else if (row.group === "other") await this.spaces.add(row);
  }

  private async readFacts(): Promise<void> {
    const { native } = this;
    this.facts.set({ version: await native.invoke<string>("app_version").catch(() => undefined) });
    try {
      const { version, platform, arch, machine, memoryBytes } = await this.bridge.request({ op: "about" });
      const chip = platform === "darwin" && arch === "arm64" ? "Apple silicon" : ARCH[String(arch)] ?? String(arch);
      this.facts.set({ version: String(version), platform: String(platform), arch: String(arch), computer: this.facts.get().computer ?? String(machine), details: `${OS[String(platform)] ?? platform} · ${chip} · ${Math.round(Number(memoryBytes) / 1024 ** 3)} GB` });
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

  /** The window is drawn, and the app says whether it is on the screen. It may have started without showing it. */
  painted(visible: boolean): void { if (!this.placed) this.facts.set({ hidden: !visible }); }

  private shown(): void {
    const { hidden } = this.facts.get();
    this.placed = true;
    this.facts.set({ hidden: false });
    if (hidden) void this.tick();
  }

  private schedule(): void {
    clearTimeout(this.ticker);
    this.pace = this.update().progress ? CLOSE_TICK_MS : TICK_MS;
    this.ticker = setTimeout(() => void this.tick(), this.pace);
  }

  private async tick(): Promise<void> {
    clearTimeout(this.ticker);
    this.pace = undefined;
    if (!this.facts.get().details) await this.readFacts();
    await this.updates.tick().catch(() => undefined);
    this.home.refresh();
    this.schedule();
  }

  /** Connection links the person opened. A link fills in what to do and never does it by itself. */
  private receive(urls: string[]): void {
    if (!urls.length) return;
    if (urls.length > 1) { this.tell("Open one connection link at a time.", true); return; }
    try {
      const { idp, space } = onboardingLink(urls[0]!), provider = canonicalProvider(idp);
      this.window.set({ link: { provider, ...(space ? { space } : {}) } });
      this.open("home");
      // A space added a moment ago is not on the saved list yet.
      if (accountsOf(this.service.get().status).some(account => holdsSignIn(account) && sameProvider(account.idpUrl, provider))) void this.spaces.refresh();
    } catch (error) { this.tell(error instanceof Error ? error.message : String(error), true); }
  }

  // What happens by itself --------------------------------------------------------------------------------------------------------------

  /** When the service can't settle something alone, look for what puts it right. Looking changes nothing. One that isn't running only
   *  needs its start, so it is looked into once that fails. A service that answers is looked at once too: what an earlier move or
   *  sign-out left behind is nothing it says by itself. */
  private lookIntoTrouble(): void {
    // What comes up while a fix runs is looked into once that is over.
    if (this.operations.running().some(operation => operation.key === "fix")) return;
    const { phase, error, overdue, status } = this.service.get(), operation = this.operations.of("service");
    const failed = operation?.state === "failed" ? operation.error : undefined;
    // A folder on this computer kept something from being done. What the row can't say, the look names.
    const denied = Object.values(this.operations.get().all).find(({ state, error }) => state === "failed" && codeOf(error) === "PERMISSION_DENIED")?.error;
    const connectors = refusedConnectors(status).join();
    const now = phase === "problem" ? error instanceof Error ? error.message : String(error) : overdue && !notRunning(error) ? "overdue" : phase !== "ready" ? undefined
      : status?.recovery != null ? "recovery" : connectors ? `connectors: ${connectors}` : this.apps.get().management === "other-copy" ? "other-copy" : "";
    const fresh = now !== undefined && now !== this.trouble && (now !== "" || !this.lookedOnce || this.trouble !== undefined || this.fixes.of() !== undefined) || failed !== undefined && failed !== this.failedService || denied !== undefined && denied !== this.denied;
    this.trouble = now;
    this.failedService = failed;
    this.denied = denied;
    if (phase === "ready") this.lookedOnce = true;
    if (fresh) void this.fixes.watch();
  }

  private offered: string | null | undefined;
  private showUpdate(): void {
    const { offer, progress } = this.update(), version = offer?.version ?? null;
    if (version !== this.offered) { this.offered = version; void this.native.invoke("set_update_notice", { version }).catch(() => undefined); }
    // Only the pace is this method's business. The service speaks often, and a clock that starts over each time never rings.
    if (this.pace !== undefined && this.pace !== (progress ? CLOSE_TICK_MS : TICK_MS)) this.schedule();
  }
}
