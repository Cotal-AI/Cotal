import { appManagementMessages, appManagementRefusals, appStatus, chatsState, DOWNLOADS, finishedMessage, installerLine, orderedApps, otherCopyMessage, parseApps, serviceOwnerOf, signInUrl, type AgentApp, type AppManagement, type AppStatus, type Done, type OwnSignIn, type ServiceOwner, type SignInAgent, type SignOutResult } from "../agent-apps-model";
import { shownAgentName } from "../agents";
import { uncertain, type Answer } from "../lib/bridge";
import type { Handle, Operation, Start } from "../lib/operations";
import { Store } from "../lib/store";
import { DaemonRefusal, holdsSignIn, signInService, type AppMaintenanceRequest, type ComputerAccount, type Request } from "../model";
import { accountsOf, accountsUnread } from "../space-rows";
import type { Context } from "./context";
import type { Service } from "./service";

export interface AppsState {
  /** Nothing until the first answer. */
  readonly apps?: readonly AgentApp[];
  /** Why there is no list to show. */
  readonly error?: unknown;
  readonly management?: AppManagement;
  readonly owner?: ServiceOwner;
  /** What just finished, said on its own row for as long as the app stays what it was then. */
  readonly done: Readonly<Record<string, Done & { readonly standing: string }>>;
  /** The page a sign-in waits on, to open again. */
  readonly pages: Readonly<Record<string, string>>;
  /** The older Codex that its installer would replace. It asks first, and the folder stays on the row for as long as it isn't replaced. */
  readonly replace: Readonly<Record<string, string>>;
  /** The apps whose row asks which space their chats go to. */
  readonly choose: Readonly<Record<string, true>>;
  readonly signedOut: Readonly<Record<string, SignOutResult | undefined>>;
}

/** The space that an app's chats go to. */
export interface ChatSpace { readonly space: string; readonly label: string }
/** The spaces used here, the ones that work first. `matters` says that the app's chats are about one of them, so the person picks it. */
export interface ChatSpaces { readonly list: readonly ChatSpace[]; readonly matters: boolean }

type Change = "install" | "replace" | "sign-in" | "chats" | "update" | "remove";
type SignIn = Pick<ComputerAccount, "idpUrl" | "sub" | "mode">;
/** A question or another change to the same app follows at once, and closes this one too. */
const GOES_ON = "goes on";

/** Which app this is and how it stands. A list that says otherwise is about something else than what just finished. */
const standing = (app: AgentApp, done: Done): string => JSON.stringify([app.package ?? "", app.state, chatsState(app) ?? "", done.did === "maintenance-update" ? app.version : undefined]);

/** The service was starting or stopping, or this computer took too long to say. */
const CHECKING_MS = 3_000;
/** Between two tries for the first list. */
const AGAIN_MS = 30_000;
export const appKey = (name: string): string => `app:${name}`;
const without = <T>(all: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> => { const { [key]: _, ...rest } = all; return rest; };
/** Only a fresh look says how things stand now. */
const looksOnly = (error: unknown): boolean => uncertain(error) || error instanceof DaemonRefusal && error.detail?.recovery === "check-again";

/** The agent apps on this computer. Every row is changed by itself: any number install at once, and checking again never waits. */
export class Apps extends Store<AppsState> {
  /** Which spaces an app's chats can go to now. */
  spaces: (app: AgentApp) => ChatSpaces = () => ({ list: [], matters: false });
  /** Every question gets a number, so what an older one says never takes the place of a newer answer: to the list, about who runs the
   *  service, and about one app. */
  private asked = 0;
  private listed = 0;
  private owned = 0;
  private readonly changed = new Map<string, number>();
  private readAt = -Infinity;
  /** What was last tried on an app, and which Codex update waited to be verified by then. */
  private readonly tried = new Map<string, { change: Change; pending: string }>();
  private again: ReturnType<typeof setTimeout> | undefined;
  private opening: Promise<void> | undefined;
  /** Who was signed in to each sign-in service when the service last named somebody there. */
  private readonly people = new Map<string, ReadonlySet<string>>();
  private signInGeneration = 0;
  constructor(private readonly app: Context, private readonly service: Service) {
    super({ done: {}, pages: {}, replace: {}, choose: {}, signedOut: {} });
    service.subscribe(() => {
      const { phase, status } = service.get();
      const account = status?.account as { sessions?: SignIn[] } | undefined;
      if (phase === "ready" && account && !accountsUnread(status)) this.observeSignIns(Array.isArray(account.sessions) ? account.sessions : accountsOf(status));
    });
  }

  /** Only a named replacement ends the notice. A provider absent from a reading may still have the same sign-in. */
  private observeSignIns(people: readonly SignIn[]): void {
    const named = new Map<string, Set<string>>();
    for (const { idpUrl, sub, mode } of people) {
      if (!idpUrl || !sub || !holdsSignIn({ mode })) continue;
      const service = signInService(idpUrl);
      named.set(service, (named.get(service) ?? new Set<string>()).add(sub));
    }
    let changed = false;
    for (const [service, subs] of named) {
      const before = this.people.get(service);
      if (before && ![...subs].some(sub => before.has(sub))) changed = true;
      this.people.set(service, subs);
    }
    if (!changed) return;
    this.signInGeneration++;
    const { done } = this.get(), keep = Object.entries(done).filter(([, result]) => result.did !== "signed in");
    if (keep.length !== Object.keys(done).length) this.set({ done: Object.fromEntries(keep) });
  }

  /** Read the list quietly, for the page and after each change. While it says that it is checking, it is read again by itself. */
  async load(signal?: AbortSignal): Promise<void> {
    const mine = ++this.asked;
    try {
      const result = await this.app.bridge.request({ op: "agent-apps" }, { signal });
      const management = result.management as AppManagement;
      if (management !== "local" && management !== "service" && !(typeof management === "string" && Object.hasOwn(appManagementMessages, management))) throw new DaemonRefusal("OPERATION_FAILED", "The background service returned an unsupported list.");
      const apps = parseApps(result);
      // A later answer knows more than this one.
      if (mine > this.listed) {
        this.listed = mine;
        this.readAt = Date.now();
        this.set({ error: undefined });
        const { apps: before = [] } = this.get();
        if (mine > this.owned) this.manage(management, serviceOwnerOf(result.serviceOwner), mine);
        // A change that answered since then knows its own app better than this list, also where the list doesn't have the app at all.
        const newer = new Map(before.filter(({ name }) => (this.changed.get(name) ?? 0) > mine).map(app => [app.name, app]));
        this.take([...apps.filter(({ name }) => !newer.has(name)), ...newer.values()]);
      }
    } finally { this.next(); }
  }

  private manage(management: AppManagement, owner: ServiceOwner | undefined, mine = ++this.asked): void {
    this.owned = mine;
    this.set({ management, owner });
  }

  /** What was said about an app, and what failed for it, goes with the app it was about. */
  private take(apps: readonly AgentApp[]): void {
    const now = new Map(apps.map(app => [app.name, app])), { apps: before = [], done, replace, choose, signedOut } = this.get();
    const other = (name: string) => { const was = before.find(app => app.name === name); return !now.has(name) || was !== undefined && was.package !== now.get(name)!.package; };
    const kept = <T>(all: Readonly<Record<string, T>>, stays: (app: AgentApp, value: T) => boolean) => Object.fromEntries(Object.entries(all).filter(([name, value]) => !other(name) && stays(now.get(name)!, value)));
    for (const { name } of before) if (other(name)) this.app.operations.dismiss(appKey(name));
    this.set({
      apps: orderedApps(apps),
      done: kept(done, (app, result) => standing(app, result) === result.standing),
      // Once the update took, or the list itself says that it isn't finished, there is nothing left to ask about. Another Codex that turns
      // up settles nothing about this folder.
      replace: kept(replace, app => app.selectedByUpdate !== true && !app.pendingCodexUpdate),
      choose: kept(choose, app => this.offered(app) === "chats"),
      signedOut: kept(signedOut, app => app.signOut === true),
    });
    for (const app of apps) if (!this.stands(app)) this.app.operations.dismiss(appKey(app.name));
  }

  /** What an app's row says when nothing runs on it. */
  status(app: AgentApp): AppStatus { return appStatus(app, this.app.facts.get().platform, this.get().replace[app.name], this.tried.get(app.name)?.change === "replace"); }
  private offered(app: AgentApp): string | undefined { return this.status(app).action?.kind; }

  /** Whether what failed for an app would still be tried again: the row would offer the same, or its button only looks. */
  private stands(app: AgentApp): boolean {
    const failed = this.app.operations.of(appKey(app.name)), last = this.tried.get(app.name);
    if (failed?.state !== "failed" || !last || looksOnly(failed.error)) return true;
    const offered = this.offered(app);
    if (last.change === "sign-in") return offered === "sign-in" || offered === "check";
    if (last.change === "replace") return offered === "replace" && (app.pendingCodexUpdate ?? last.pending).toLowerCase() === last.pending.toLowerCase();
    if (last.change === "update" || last.change === "remove") return app[last.change] === true;
    return offered === last.change;
  }

  /** The first list, and one that says that it is checking, are read again by themselves. */
  private next(): void {
    clearTimeout(this.again);
    const { apps, management } = this.get(), checking = apps !== undefined && management === "checking";
    if (!apps || checking) this.again = setTimeout(() => void this.open(), checking ? CHECKING_MS : AGAIN_MS);
  }

  /** Agent hosts look for new apps whenever the service is asked how it is, so a space that had none works from then on. */
  private tell(): void { if (this.get().management === "service") void this.service.read({ background: true }); }

  /** Whether every agent host that answers says that it can start this app. */
  private usable({ name }: AgentApp): boolean {
    const hosts = this.service.get().status?.managers;
    return Array.isArray(hosts) && hosts.every(({ state, connectors }) => state !== "answering" || Array.isArray(connectors) && connectors.some(one => one?.agent === name && one.state === "available"));
  }

  private rows(): Operation[] { return Object.values(this.app.operations.get().all).filter(({ key }) => ["apps", "service", "fix"].includes(key) || key.startsWith("app:")); }
  private changing(): boolean { return this.rows().some(({ key, state }) => key !== "apps" && state !== "failed"); }

  /** Read the list for the page. One that is already on its way will do, and a list that is already there stays when a read fails. */
  open(): Promise<void> {
    return this.opening ??= this.load().catch(error => { if (!this.get().apps) this.set({ error }); }).finally(() => { this.opening = undefined; });
  }

  /** The person came back to the window, and may have changed an app somewhere else. */
  refocus(seen: boolean): void {
    if (!this.changing() && (seen || Date.now() - this.readAt > AGAIN_MS)) void this.open();
  }

  /** The person wants a fresh look at every app, so what had failed by then gives way to it. It changes nothing. The button on the row of `one`
   *  app leaves what failed for the others where it is, unless the new list doesn't offer them what had failed any more. */
  async check(one?: string): Promise<void> {
    const before = this.rows().filter(({ key, state }) => (one === undefined ? key.startsWith("app:") : key === appKey(one)) && state === "failed");
    await this.app.operations.run("apps", { label: "Checking your agent apps…", failure: "Your agent apps couldn't be checked", again: () => void this.check(one), look: true }, async ({ signal }) => {
      await this.load(signal);
      for (const { key, id } of before) if (this.app.operations.of(key)?.id === id) this.app.operations.dismiss(key);
    });
    this.tell();
  }

  /** The same for one app, whose last change ended in a way that only a look can settle. It changes nothing. */
  private recheck({ name, title }: AgentApp): Promise<void> {
    return this.app.operations.run(appKey(name), { label: `Checking ${title}…`, failure: `${title} couldn't be checked`, look: true }, async ({ signal }) => {
      await this.load(signal);
      this.clear(name);
    });
  }

  /** What stands above the list when this copy can't change the apps by itself. */
  notice(): string | undefined {
    const { management, owner } = this.get();
    if (management === "other-copy" && owner) return otherCopyMessage(owner);
    return management && management !== "service" && management !== "local" ? appManagementMessages[management] : undefined;
  }

  /** What just finished for an app, as it stands now. */
  finished(app: AgentApp): string | undefined {
    const { done: { [app.name]: done }, management, owner } = this.get();
    return done && finishedMessage(app, done, { ...(management ? { management } : {}), ...(owner ? { owner } : {}), usable: this.usable(app) });
  }

  private of(name: string): AgentApp | undefined { return this.get().apps?.find(app => app.name === name); }

  /** One change to an app. However it ends, the list is read again: a change that was stopped keeps what it had already done. What the row
   *  says then comes from that list. Where nobody saw the end, the button on the failure looks where it stands and changes nothing. */
  private async to(app: AgentApp, change: Change, start: Start, redo: (app: AgentApp) => void, work: (handle: Handle) => Promise<Done | typeof GOES_ON>): Promise<void> {
    const { name, title } = app, { operations } = this.app;
    if (operations.busy(appKey(name))) return;
    this.clear(name);
    this.tried.set(name, { change, pending: this.of(name)?.pendingCodexUpdate ?? "" });
    const signInGeneration = this.signInGeneration;
    let over = false;
    const again = (error: unknown) => looksOnly(error) ? void this.recheck(app) : redo(this.of(name) ?? app);
    await operations.run(appKey(name), { ...start, again }, async handle => {
      const done = await work(handle);
      if (done === GOES_ON) { over = true; return; }
      // What was asked for is done by now, so Cancel only ends this look. An install answers with the app it found. A setup says only that
      // it ran.
      try { await this.load(handle.signal); }
      catch { if (done.did === "chats") throw new DaemonRefusal("OPERATION_UNKNOWN", `The setup ran, but Cotal couldn't read how ${title} stands now.`); }
      over = true;
      const row = this.of(name);
      const chats = done.did === "chats" && row && row.state !== "missing" ? chatsState(row) ?? "unknown" : undefined;
      if (chats === "not-set-up") throw new DaemonRefusal("OPERATION_FAILED", `The setup ended, but ${title} still says that it isn't set up.`);
      if (chats === "unknown") throw new DaemonRefusal("OPERATION_UNKNOWN", `The setup ran, but Cotal can't tell whether ${title} is set up for your chats now.`);
      // Only what the list says of the very thing that was done is said. Another copy of Codex says nothing about the update.
      if (!row || (row.state === "missing") !== (done.did === "removed" && !done.otherCopy)) return;
      if ((done.did === "maintenance-update" && row.version !== done.version) || (done.did === "updated" && row.selectedByUpdate !== true)) return;
      if ((done.did === "signed in" && row.state !== "signed-in") || (done.did === "chats" && chatsState(row) !== "set-up")) return;
      if (done.did === "signed in" && signInGeneration !== this.signInGeneration) return;
      this.set({ done: { ...this.get().done, [name]: { ...done, standing: standing(row, done) } } });
      operations.say(this.finished(row)!);
    });
    if (!over) void this.load().catch(() => undefined);
    this.tell();
  }

  async install(app: AgentApp, replace?: true): Promise<void> {
    const next: { step?: () => void | Promise<void> } = {}, older = this.get().replace[app.name] ?? app.pendingCodexUpdate;
    const start = replace ? { label: `Updating ${app.title}…`, failure: `${app.title} wasn't updated` } : { label: `Installing ${app.title}…`, failure: `${app.title} wasn't installed` };
    await this.to(app, replace ? "replace" : "install", start, now => void this.install(now, replace), async handle => {
      const keep = (folder: string) => this.set({ replace: { ...this.get().replace, [app.name]: folder } });
      // A line from the start, so the row doesn't grow under the pointer when the installer says its first one.
      handle.update({ line: "Getting ready…" });
      let result: Answer;
      try { result = await this.change({ op: "agent-app-install", name: app.name, ...(replace ? { replace } : {}) }, handle); }
      catch (error) {
        if (!(error instanceof DaemonRefusal) || error.native !== "CODEX_REPLACE_REQUIRED") { if (replace && older !== undefined) keep(older); throw error; }
        keep(String(error.detail?.folder ?? ""));
        return GOES_ON;
      }
      const row = this.row(result), foreign = serviceOwnerOf(result.serviceOwner);
      if (replace && (!row || row.state === "missing")) {
        if (older !== undefined) keep(older);
        throw new DaemonRefusal("OPERATION_FAILED", `Cotal couldn't verify the new ${app.title}. Choose Check again.`, undefined, undefined, { recovery: "check-again" });
      }
      const path = typeof result.pathAdded === "string" ? { pathAdded: result.pathAdded } : {};
      if (foreign) this.manage("other-copy", foreign);
      // Its sign-in is a step of its own, with its own way out and its own way to try again. An update asked for no sign-in, and where
      // another copy runs the service the person first reads what that means.
      if (row?.state === "signed-out" && !replace && !foreign) {
        next.step = () => this.signIn(row, path);
        return GOES_ON;
      }
      return { did: replace ? "updated" : "installed", ...path };
    });
    await next.step?.();
  }

  /** `installed` is what the install that this sign-in follows left to say. */
  signIn(app: AgentApp, installed: Pick<Done, "pathAdded"> = {}): Promise<void> {
    return this.to(app, "sign-in", { label: `Signing in to ${app.title}…`, failure: `You're not signed in to ${app.title}` }, now => void this.signIn(now, installed), async handle => {
      handle.update({ line: "Finish signing in in your browser." });
      try {
        const row = this.row(await this.app.bridge.request({ op: "agent-app-sign-in", name: app.name }, { signal: handle.signal, onEvent: frame => {
          const page = frame.line && signInUrl(frame.line);
          if (page) this.set({ pages: { ...this.get().pages, [app.name]: page } });
        } }));
        if (row?.state === "signed-out") throw new DaemonRefusal("OPERATION_FAILED", `The sign-in ended, but ${app.title} still says it is signed out.`);
        if (row?.state === "signed-in") this.set({ signedOut: without(this.get().signedOut, app.name) });
        return { did: "signed in", ...installed };
      } finally { this.set({ pages: without(this.get().pages, app.name) }); }
    });
  }

  /** `stop` names the agents the person agreed to stop. After a refusal the same is asked again, and the service compares it with what runs
   *  by then. Without `stop` it only looks, and so does the button after an end that nobody saw. */
  signOut(app: AgentApp, stop?: readonly SignInAgent[]): Promise<void> {
    return this.app.operations.run(appKey(app.name), { label: stop ? `Signing out of ${app.title}…` : `Checking ${app.title}…`, failure: "Sign-out is incomplete", ...(stop ? {} : { look: true as const }),
      again: error => void this.signOut(app, looksOnly(error) ? undefined : stop) }, async handle => {
      const answer = await this.change({ op: "agent-app-sign-out", name: app.name, ...(stop ? { stop } : { check: true as const }) }, handle);
      const result = answer.signOut as SignOutResult | undefined;
      if (!result || !Array.isArray(result.remaining) || !result.remaining.every(label => typeof label === "string") || !Array.isArray(result.running) || typeof result.inventoryUnknown !== "boolean")
        throw new DaemonRefusal("OPERATION_UNKNOWN", "Cotal couldn't confirm the sign-out. Choose Check again.");
      this.row(answer);
      this.set({ signedOut: { ...this.get().signedOut, [app.name]: result } });
    });
  }

  /** Sign out of what one agent has for itself. The service ends that agent first, and goes on with it when nobody waits any more. */
  signOutOwn(app: AgentApp, own: OwnSignIn): Promise<void> {
    const agent = shownAgentName(own.agent);
    return this.app.operations.run(appKey(app.name), { label: `Signing out of ${app.title} for ${agent}…`, failure: `The ${app.title} sign-in of ${agent} is still there`, way: "leave",
      again: error => looksOnly(error) ? void this.recheck(app) : void this.signOutOwn(app, own) }, async handle => {
      this.row(await this.change({ op: "agent-app-sign-out", name: app.name, own: own.id }, handle));
      await this.service.read();
    });
  }

  maintain(app: AgentApp, change: "update" | "remove"): Promise<void> {
    const updating = change === "update", { title, name } = app;
    if ((this.of(name) ?? app)[change] !== true) return Promise.resolve();
    return this.to(app, change, { label: `${updating ? "Updating" : "Removing"} ${title}…`, failure: `${title} wasn't ${updating ? "updated" : "removed"}` },
      now => void this.maintain(now, change), async handle => {
        handle.update({ line: "Getting ready…" });
        const request: AppMaintenanceRequest = { op: updating ? "agent-app-update" : "agent-app-remove", name };
        let answer: Answer;
        try { answer = await this.change(request, handle); }
        catch (error) {
          if (updating || !(error instanceof DaemonRefusal) || uncertain(error) || error.native === "CANCELLED") throw error;
          throw new DaemonRefusal(error.code, error.message, error.native, error.remedy, { ...error.detail, recovery: "check-again" });
        }
        const row = this.row(answer);
        if (updating && row?.state !== "missing" && row?.version) return { did: "maintenance-update", version: row.version };
        if (!updating && row?.state === "missing") return { did: "removed" };
        if (!updating && row && answer.otherCopy === true) return { did: "removed", otherCopy: true };
        throw new DaemonRefusal("OPERATION_UNKNOWN", `Cotal couldn't confirm the ${updating ? "update" : "removal"}. Choose Check again.`);
      });
  }

  /** Connect the app to the chats the person has open in it. Claude's chats are set up for one space that is used here, and an app that
   *  isn't Cotal's own may do the same. Where there are several, the person says which one, and says it again when that one is gone. */
  async setUpChats(app: AgentApp, chosen?: string): Promise<void> {
    if (this.offered(this.of(app.name) ?? app) !== "chats") return this.clear(app.name);
    const { list, matters } = this.spaces(app), found = list.find(({ space }) => space === chosen), space = found ?? list[0];
    if (matters && (chosen === undefined ? list.length > 1 : !found)) {
      this.app.operations.dismiss(appKey(app.name));
      this.clear(app.name);
      return list.length ? this.set({ choose: { ...this.get().choose, [app.name]: true } }) : undefined;
    }
    const named = matters ? space : undefined, where = named ? ` for ${named.label}` : "";
    await this.to(app, "chats", { label: `Setting up chats${where}…`, failure: "Your chats weren't set up" }, now => void this.setUpChats(now, named?.space), async handle => {
      await this.change({ op: "agent-app-setup", name: app.name, ...(space ? { space: space.space } : {}) }, handle);
      handle.update({ label: `Checking ${app.title}…` });
      return { did: "chats", ...(named ? { space: named.label } : {}) };
    });
  }

  openPage(name: string): void {
    const page = this.get().pages[name] ?? DOWNLOADS[name];
    if (page) void this.app.native.invoke("open_browser", { url: page }).catch(error => this.app.tell(String(error), true));
  }

  /** Open the page of Windows Settings with the one setting that is in the way. Only the person changes it there, and the list is read again
   *  when they come back. */
  openDeveloperSettings(): void {
    void this.app.native.invoke("open_developer_settings").catch(error => this.app.tell(String(error), true));
  }

  /** Windows keeps files of its own beside an older Codex. They have to go before it can be replaced, so the row asks about that update
   *  again once the folder is open. Where it can't be opened, only a fresh look says whether there still is one. */
  openCodexFolder(app: AgentApp): Promise<void> {
    return this.app.operations.run(appKey(app.name), { label: "Opening the Codex folder…", failure: "The Codex folder couldn't be opened", way: "leave", again: () => void this.recheck(app) }, async () => {
      try { await this.app.native.invoke("open_codex_recovery"); }
      catch (error) { throw new DaemonRefusal("OPERATION_FAILED", String(error), undefined, undefined, { recovery: "check-again" }); }
      this.app.tell("The Codex folder is open. Move files that aren't Codex's out of it, then choose Update Codex.");
    });
  }

  clear(name: string): void { this.set({ done: without(this.get().done, name), replace: without(this.get().replace, name), choose: without(this.get().choose, name) }); }

  private async change(body: Request, { signal, update }: Handle): Promise<Answer> {
    try { return await this.app.bridge.request(body, { signal, onEvent: frame => { const line = frame.line && installerLine(frame.line); if (line) update({ line }); } }); }
    catch (error) {
      const management = error instanceof DaemonRefusal
        ? appManagementRefusals[error.native ?? ""] ?? (["agent-app-sign-out", "agent-app-update", "agent-app-remove"].includes(body.op) && ["UNKNOWN_OP", "UNKNOWN_FIELD"].includes(error.code) ? "older-service" : undefined)
        : undefined;
      if (management) this.manage(management, serviceOwnerOf((error as DaemonRefusal).detail?.owner));
      throw error;
    }
  }

  /** Take in the row an operation answered with. */
  private row(result: Answer): AgentApp | undefined {
    const mine = ++this.asked;
    if (!result.app) return undefined;
    const [row] = parseApps({ apps: [result.app] });
    this.changed.set(row!.name, mine);
    this.take([...(this.get().apps ?? []).filter(item => item.name !== row!.name), row!]);
    return row;
  }
}
