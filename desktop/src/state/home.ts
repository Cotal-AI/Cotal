import { homeSurface, type HomeSurface, type HomeUpdate } from "../home-surface";
import { Store } from "../lib/store";
import type { SurfaceWord } from "../model";
import { accountsOf, type SpaceRow } from "../space-rows";
import { holdDueAt, holdSurface, type Held } from "../surface-hold";
import { ROW_COPY, surfaceOf } from "../surface-copy";
import type { Context } from "./context";
import { unsureOf, type Service } from "./service";
import { AppRetryFailed, type Spaces } from "./spaces";

export interface HomeState { readonly surface: HomeSurface; readonly rows: readonly SpaceRow[] }

type Shown = Pick<SpaceRow, "text" | "since" | "retryAt"> & { word: SurfaceWord };

/** What Home shows. A short drop is not worth a word, so a space that loses its connection says so once that has lasted a minute, and
 *  offers what can be done about it then. */
export class Home extends Store<HomeState> {
  private surface: Held<HomeSurface> | undefined;
  private rows = new Map<string, Held<Shown>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private sent: SurfaceWord | undefined;

  constructor(private readonly app: Context, private readonly service: Service, private readonly spaces: Spaces, private readonly update: () => HomeUpdate) {
    super({ surface: surfaceOf("checking"), rows: [] });
  }

  /** `now` shows everything as it is at this moment, because the person asked. So does a start they asked for. */
  refresh = (now = false): void => {
    const service = this.service.get(), at = Date.now(), status = service.status ?? {}, turns = this.service.turns(), begins = turns === "on";
    const quiet = begins ? ROW_COPY.waitsForService : service.phase === "stopped" || unsureOf(service) ? ROW_COPY.serviceStopped : service.phase === "not-set-up" ? ROW_COPY.serviceNotSetUp : ROW_COPY.waitsForService;
    // While the person restarts, starts or stops the service, a space that stopped did so with it. Nobody has to do anything about that.
    const changes = this.service.changes(), gone = service.phase !== "ready", read = this.spaces.rows(status, at).map((row): SpaceRow => {
      if (!(gone || changes && row.text === ROW_COPY.stopped) || row.group === "other" && !row.unsaid) return row;
      // The one button at the top puts the service right for all of them.
      const { fix: _, network: __, instanceId: ___, since: ____, retryAt: _____, ...rest } = row;
      return row.unsaid ? { ...rest, text: quiet } : { ...rest, word: "Reconnecting", text: ROW_COPY.waitsForService, works: false };
    });
    const held = new Map<string, Held<Shown>>();
    const rows = read.map(row => {
      const { word, text, since, retryAt } = row;
      if (!word || row.group !== "using") return row;
      const { surface, memory } = holdSurface(this.rows.get(row.space), { word, text, since, retryAt }, at, now || begins || !gone && !row.network);
      held.set(row.space, memory);
      return { ...row, ...surface, ...(surface.word === word ? {} : { fix: undefined }) };
    });
    this.rows = held;
    const operations = Object.values(this.app.operations.get().all);
    const connects = operations.some(item => item.key.startsWith("space:") && item.state === "running" && item.turns === "on");
    // A try that was refused or put off, or whose end nobody saw, says nothing about the agent apps.
    const appRetries = new Map(operations.filter(item => item.retriesApps && (item.state !== "failed" || item.error instanceof AppRetryFailed)).map(item => [item.key.slice("space:".length), item.state]));
    const next = homeSurface({ service, turns, connects, appRetries, rows: read, accounts: accountsOf(service.status), update: this.update() });
    // Where no space was in use, one that comes is no connection that was lost.
    const first = next.cause === "starting" && ["no-space", "account-only"].includes(String(this.surface?.shown.cause));
    // The daemon makes its account notice only after a quiet minute of its own, so the space-drop hold does not quiet it again.
    const { surface, memory } = holdSurface(this.surface, next, at, now || turns !== undefined || first || next.cause === "account-retrying");
    this.surface = memory;
    this.set({ surface, rows });
    clearTimeout(this.timer);
    const due = Math.min(...[memory, ...held.values()].map(item => holdDueAt(item) ?? Infinity));
    if (Number.isFinite(due)) this.timer = setTimeout(this.refresh, Math.max(0, due - at));
    if (this.sent !== surface.word && surface.cause !== "checking") {
      this.sent = surface.word;
      void this.app.native.invoke("set_connection_state", { connected: surface.word === "Working", label: surface.word }).catch(() => { this.sent = undefined; });
    }
  };
}
