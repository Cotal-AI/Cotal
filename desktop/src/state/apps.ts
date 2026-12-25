import { appManagementMessages, appManagementRefusals, DOWNLOADS, installedMessage, orderedApps, otherCopyMessage, parseApps, serviceOwnerOf, signInUrl, usesUv, type AgentApp, type AppManagement, type ServiceOwner, type ServiceRefresh } from "../agent-apps-model";
import type { Answer } from "../lib/bridge";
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
  /** What just finished, said on its own row. */
  readonly done: Readonly<Record<string, string>>;
  /** The page a sign-in waits on, to open again. */
  readonly pages: Readonly<Record<string, string>>;
  /** The older Codex that its installer would replace. It asks first. */
  readonly replace: Readonly<Record<string, string>>;
}

/** The service was starting or stopping, or this computer took too long to say. */
const CHECKING_MS = 3_000;
export const appKey = (name: string): string => `app:${name}`;
const without = <T>(all: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> => { const { [key]: _, ...rest } = all; return rest; };

/** The agent apps on this computer. Every row is changed by itself: any number install at once, and checking again never waits. */
export class Apps extends Store<AppsState> {
  private newest = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  private opening: Promise<void> | undefined;
  constructor(private readonly app: Context) { super({ done: {}, pages: {}, replace: {} }); }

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
    this.set({ error: undefined, apps: orderedApps(parseApps(result)), management: management as AppManagement, owner: serviceOwnerOf(result.serviceOwner) });
    if (refresh || result.serviceRefresh) this.picked(result);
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

  /** One change to an app. However it ends, the list is read again: a change that was stopped keeps what it had already done. */
  private to(app: AgentApp, start: Start, work: (handle: Handle) => Promise<void>): Promise<void> {
    this.clear(app.name);
    return this.app.operations.run(appKey(app.name), start, async handle => {
      try { await work(handle); }
      catch (error) { void this.load().catch(() => undefined); throw error; }
      await this.load().catch(() => undefined);
    });
  }

  install(app: AgentApp, replace?: true): Promise<void> {
    return this.to(app, { label: `Installing ${app.title}…`, failure: `${app.title} wasn't installed` }, async handle => {
      let result: Answer;
      try { result = await this.change({ op: "agent-app-install", name: app.name, ...(replace ? { replace } : {}) }, handle); }
      catch (error) {
        if (!(error instanceof DaemonRefusal) || error.native !== "CODEX_REPLACE_REQUIRED") throw error;
        this.set({ replace: { ...this.get().replace, [app.name]: String(error.detail?.folder ?? "") } });
        return;
      }
      const row = this.row(result);
      this.picked(result);
      const owner = serviceOwnerOf(result.serviceOwner);
      const said = (signedIn: boolean) => owner ? otherCopyMessage(owner, { title: app.title, uv: usesUv(app) }) : installedMessage(app.title, result as { serviceRefresh?: ServiceRefresh; pathAdded?: string }, signedIn, usesUv(app));
      this.finish(app.name, said(false));
      if (row?.state === "signed-out") {
        handle.update({ label: `Signing in to ${app.title}…`, line: undefined });
        await this.signingIn(row, handle, said(true));
      }
    });
  }

  signIn(app: AgentApp): Promise<void> {
    return this.to(app, { label: `Signing in to ${app.title}…`, failure: `You're not signed in to ${app.title}` }, handle => this.signingIn(app, handle));
  }

  private async signingIn(app: AgentApp, handle: Handle, ready = `${app.title} is ready.`): Promise<void> {
    handle.update({ line: "Finish signing in in your browser." });
    try {
      const row = this.row(await this.app.bridge.request({ op: "agent-app-sign-in", name: app.name }, { signal: handle.signal, onEvent: frame => {
        const page = frame.line && signInUrl(frame.line);
        if (page) this.set({ pages: { ...this.get().pages, [app.name]: page } });
      } }));
      if (row?.state === "signed-out") throw new DaemonRefusal("OPERATION_FAILED", `The sign-in ended, but ${app.title} still says it is signed out.`);
      if (row?.state === "signed-in") this.finish(app.name, ready);
    } finally { this.set({ pages: without(this.get().pages, app.name) }); }
  }

  /** Connect the app to the chats the person has open in it. */
  setUpChats(app: AgentApp, space?: string): Promise<void> {
    return this.to(app, { label: "Setting up chats…", failure: "Your chats weren't set up" }, async handle => {
      this.row(await this.change({ op: "agent-app-setup", name: app.name, ...(space ? { space } : {}) }, handle));
      this.finish(app.name, `${app.title} is set up for your chats.`);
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

  clear(name: string): void { this.set({ done: without(this.get().done, name), replace: without(this.get().replace, name) }); }

  private finish(name: string, text: string): void { this.set({ done: { ...this.get().done, [name]: text } }); }

  private async change(body: Request, { signal, update }: Handle): Promise<Answer> {
    try { return await this.app.bridge.request(body, { signal, onEvent: frame => { if (frame.line) update({ line: frame.line }); } }); }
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
    this.set({ apps: orderedApps([...(this.get().apps ?? []).filter(item => item.name !== row!.name), row!]) });
    return row;
  }
}
