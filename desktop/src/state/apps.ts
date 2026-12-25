import { appManagementMessages, appManagementRefusals, chatsState, DOWNLOADS, installedMessage, installerLine, orderedApps, otherCopyMessage, parseApps, serviceOwnerOf, signInUrl, usesUv, type AgentApp, type AppManagement, type ServiceOwner, type ServiceRefresh } from "../agent-apps-model";
import { uncertain, type Answer } from "../lib/bridge";
import type { Handle, Start } from "../lib/operations";
import { Store } from "../lib/store";
import { DaemonRefusal, type Request } from "../model";
import type { Context } from "./context";

export interface AppsState {
  /** Nothing until the first answer. */
  readonly apps?: readonly AgentApp[];
  /** Why there is no list to show. */
  readonly error?: unknown;
  readonly management?: AppManagement;
  readonly owner?: ServiceOwner;
  /** Why the service can't use the newest apps yet. */
  readonly pending?: "agents-running" | "unconfirmed" | "apps-changing";
  /** What just finished, said on its own row for as long as the app stays what it was then. */
  readonly done: Readonly<Record<string, Done>>;
  /** The page a sign-in waits on, to open again. */
  readonly pages: Readonly<Record<string, string>>;
  /** The older Codex that its installer would replace. It asks first, and the folder stays on the row for as long as it isn't replaced. */
  readonly replace: Readonly<Record<string, string>>;
  /** The spaces an app's chats can be set up for, while the person says which one. */
  readonly choose: Readonly<Record<string, readonly ChatSpace[]>>;
}

/** The space that an app's chats go to. */
export interface ChatSpace { readonly space: string; readonly label: string }

interface Done { readonly text: string; readonly app: string }
/** What an app's row says at the end of a change, from the row as it is then. Nothing where the row itself says it. */
type Say = (app: AgentApp) => string | undefined;
/** Another change to the same app follows at once, and closes this one too. */
const GOES_ON = "goes on";

/** Which app this is and how it stands. A list that says otherwise is about something else than what just finished. */
const standing = (app: AgentApp): string => JSON.stringify([app.package ?? "", app.state, chatsState(app) ?? ""]);

/** The service was starting or stopping, or this computer took too long to say. */
const CHECKING_MS = 3_000;
export const appKey = (name: string): string => `app:${name}`;
const without = <T>(all: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> => { const { [key]: _, ...rest } = all; return rest; };

/** The agent apps on this computer. Every row is changed by itself: any number install at once, and checking again never waits. */
export class Apps extends Store<AppsState> {
  private newest = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private opening: Promise<void> | undefined;
  constructor(private readonly app: Context) { super({ done: {}, pages: {}, replace: {}, choose: {} }); }

  /** Read the list quietly, for the page and after each change. While it says that it is checking, it is read again by itself. */
  async load(refresh = false, signal?: AbortSignal): Promise<void> {
    try { await this.read(refresh, signal); }
    finally {
      clearTimeout(this.again);
      if (this.get().management === "checking") this.again = setTimeout(() => void this.open(), CHECKING_MS);
    }
  }

  private async read(refresh: boolean, signal?: AbortSignal): Promise<void> {
    const mine = ++this.newest;
    const result = await this.app.bridge.request({ op: "agent-apps", ...(refresh ? { refresh: true } : {}) }, { signal });
    // A later read knows more than this one.
    if (mine !== this.newest) return;
    const { management } = result;
    if (management !== "local" && management !== "service" && !(typeof management === "string" && Object.hasOwn(appManagementMessages, management))) throw new DaemonRefusal("OPERATION_FAILED", "The background service returned an unsupported list.");
    this.take(parseApps(result));
    this.set({ error: undefined, management: management as AppManagement, owner: serviceOwnerOf(result.serviceOwner) });
    if (refresh || result.serviceRefresh) this.picked(result);
  }

  /** What was said about an app, and what failed for it, goes with the app it was about. */
  private take(apps: readonly AgentApp[]): void {
    const now = new Map(apps.map(app => [app.name, app])), { apps: before = [], done } = this.get();
    for (const app of before) if (now.get(app.name)?.package !== app.package || !now.has(app.name)) this.app.operations.dismiss(appKey(app.name));
    // Once the update took, or the list itself says that it isn't finished, there is nothing left to ask about.
    const replace = Object.fromEntries(Object.entries(this.get().replace).filter(([name]) => { const app = now.get(name); return app && !app.pendingCodexUpdate && (app.selectedByUpdate !== true || app.state === "missing"); }));
    this.set({ apps: orderedApps(apps), replace, done: Object.fromEntries(Object.entries(done).filter(([name, { app }]) => now.has(name) && standing(now.get(name)!) === app)) });
  }

  private picked({ serviceRefresh }: Answer): void {
    const refresh = serviceRefresh as ServiceRefresh | undefined;
    this.set({ pending: refresh?.state === "pending" ? refresh.reason ?? "unconfirmed" : undefined });
  }

  /** Read the list for the page. One that is already on its way will do, and a list that is already there stays when a read fails. */
  open(): Promise<void> {
    return this.opening ??= this.load().catch(error => { if (!this.get().apps) this.set({ error }); }).finally(() => { this.opening = undefined; });
  }

  check(): Promise<void> {
    return this.app.operations.run("apps", { label: "Checking your agent apps…", failure: "Your agent apps couldn't be checked" }, ({ signal }) => this.load(true, signal));
  }

  /** What stands above the list when this copy can't change the apps by itself. */
  notice(): string | undefined {
    const { management, owner, pending } = this.get();
    if (management === "other-copy" && owner) return otherCopyMessage(owner);
    if (management && management !== "local" && management !== "service") return appManagementMessages[management];
    if (pending === "agents-running") return "Your spaces can use the new apps once the running agents finish.";
    if (pending === "apps-changing") return "Your spaces can use the new apps once the other installs finish.";
    if (pending === "unconfirmed") return "Cotal couldn't confirm that your spaces can use the new apps. Choose Check again.";
    return undefined;
  }

  private of(name: string): AgentApp | undefined { return this.get().apps?.find(app => app.name === name); }

  /** One change to an app. However it ends, the list is read again: a change that was stopped keeps what it had already done. What the row
   *  says then comes from that list. Where nobody saw the end, the button on the failure looks where it stands and changes nothing. */
  private to(app: AgentApp, start: Start, redo: (app: AgentApp) => void, work: (handle: Handle) => Promise<Say | typeof GOES_ON | undefined>): Promise<void> {
    this.clear(app.name);
    const again = (error: unknown) => uncertain(error) || error instanceof DaemonRefusal && error.detail?.recovery === "check-again" ? void this.recheck(app) : redo(this.of(app.name) ?? app);
    return this.app.operations.run(appKey(app.name), { ...start, again }, async handle => {
      let say: Say | typeof GOES_ON | undefined;
      try { say = await work(handle); }
      catch (error) { void this.load().catch(() => undefined); throw error; }
      if (say === GOES_ON) return;
      await this.load().catch(() => undefined);
      const row = this.of(app.name), text = row && say?.(row);
      if (text) this.set({ done: { ...this.get().done, [app.name]: { text, app: standing(row) } } });
    });
  }

  private recheck({ name, title }: AgentApp): Promise<void> {
    return this.app.operations.run(appKey(name), { label: `Checking ${title}…`, failure: `${title} couldn't be checked` }, ({ signal }) => this.load(true, signal));
  }

  async install(app: AgentApp, replace?: true): Promise<void> {
    const next: { signIn?: () => Promise<void> } = {}, older = this.get().replace[app.name] ?? app.pendingCodexUpdate;
    const start = replace ? { label: `Updating ${app.title}…`, failure: `${app.title} wasn't updated` } : { label: `Installing ${app.title}…`, failure: `${app.title} wasn't installed` };
    await this.to(app, start, now => void this.install(now, replace), async handle => {
      const keep = (folder: string) => this.set({ replace: { ...this.get().replace, [app.name]: folder } });
      let result: Answer;
      try { result = await this.change({ op: "agent-app-install", name: app.name, ...(replace ? { replace } : {}) }, handle); }
      catch (error) {
        if (!(error instanceof DaemonRefusal) || error.native !== "CODEX_REPLACE_REQUIRED") { if (replace && older !== undefined) keep(older); throw error; }
        keep(String(error.detail?.folder ?? ""));
        return undefined;
      }
      const row = this.row(result);
      this.picked(result);
      const owner = serviceOwnerOf(result.serviceOwner);
      const said = (signedIn: boolean) => owner ? otherCopyMessage(owner, { title: app.title, uv: usesUv(app) }) : installedMessage(app.title, result as { serviceRefresh?: ServiceRefresh; pathAdded?: string }, signedIn, usesUv(app));
      // Its sign-in is a step of its own, with its own way out and its own way to try again.
      if (row?.state === "signed-out") { next.signIn = () => this.signIn(row, said(true)); return GOES_ON; }
      return now => now.state === "missing" ? undefined : said(false);
    });
    await next.signIn?.();
  }

  signIn(app: AgentApp, ready?: string): Promise<void> {
    return this.to(app, { label: `Signing in to ${app.title}…`, failure: `You're not signed in to ${app.title}` }, now => void this.signIn(now, ready), async handle => {
      handle.update({ line: "Finish signing in in your browser." });
      try {
        const row = this.row(await this.app.bridge.request({ op: "agent-app-sign-in", name: app.name }, { signal: handle.signal, onEvent: frame => {
          const page = frame.line && signInUrl(frame.line);
          if (page) this.set({ pages: { ...this.get().pages, [app.name]: page } });
        } }));
        if (row?.state === "signed-out") throw new DaemonRefusal("OPERATION_FAILED", `The sign-in ended, but ${app.title} still says it is signed out.`);
        return now => now.state === "signed-in" ? ready ?? this.signedIn(now) : undefined;
      } finally { this.set({ pages: without(this.get().pages, app.name) }); }
    });
  }

  /** A sign-in says nothing about the background service, which may not have found the app yet. */
  private signedIn({ title }: AgentApp): string {
    const { management, pending } = this.get();
    return pending ? installedMessage(title, { serviceRefresh: { state: "pending", reason: pending } }, true) : management === "local" ? `${title} is ready.` : `${title} is signed in.`;
  }

  /** Ask which space the app's chats go to. The first one is what Cotal suggests. */
  askSpace(app: AgentApp, spaces: readonly ChatSpace[]): void {
    this.app.operations.dismiss(appKey(app.name));
    this.clear(app.name);
    this.set({ choose: { ...this.get().choose, [app.name]: spaces } });
  }

  /** Connect the app to the chats the person has open in it. They go to `space`, for an app whose chats are about one. */
  setUpChats(app: AgentApp, space?: ChatSpace, named = space !== undefined): Promise<void> {
    const where = named && space ? ` for ${space.label}` : "";
    return this.to(app, { label: `Setting up chats${where}…`, failure: "Your chats weren't set up" }, now => void this.setUpChats(now, space, named), async handle => {
      this.row(await this.change({ op: "agent-app-setup", name: app.name, ...(space ? { space: space.space } : {}) }, handle));
      return now => chatsState(now) === "set-up" ? where ? `Chats you open in ${app.title} can use ${space!.label} now.` : `${app.title} is set up for your chats.` : undefined;
    });
  }

  openPage(name: string): void {
    const page = this.get().pages[name] ?? DOWNLOADS[name];
    if (page) void this.app.native.invoke("open_browser", { url: page }).catch(error => this.app.tell(String(error), true));
  }

  /** Windows keeps files of its own beside an older Codex. They have to go before it can be replaced. */
  async openCodexFolder(): Promise<void> {
    await this.app.native.invoke("open_codex_recovery").then(() => this.app.tell("The Codex folder is open. Move files that aren't Codex's out of it, then try again."), error => this.app.tell(String(error), true));
  }

  clear(name: string): void { this.set({ done: without(this.get().done, name), replace: without(this.get().replace, name), choose: without(this.get().choose, name) }); }

  private async change(body: Request, { signal, update }: Handle): Promise<Answer> {
    try { return await this.app.bridge.request(body, { signal, onEvent: frame => { const line = frame.line && installerLine(frame.line); if (line) update({ line }); } }); }
    catch (error) {
      const management = error instanceof DaemonRefusal && error.native ? appManagementRefusals[error.native] : undefined;
      if (management) this.set({ management, owner: serviceOwnerOf((error as DaemonRefusal).detail?.owner) });
      throw error;
    }
  }

  /** Take in the row an operation answered with. */
  private row(result: Answer): AgentApp | undefined {
    if (!result.app) return undefined;
    const [row] = parseApps({ apps: [result.app] });
    this.newest++;
    this.take([...(this.get().apps ?? []).filter(item => item.name !== row!.name), row!]);
    return row;
  }
}
