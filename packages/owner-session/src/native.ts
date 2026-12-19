/**
 * The revision 11 reader of an agent's native controls (SPEC 13.22 `native-controls`, `native-action`
 * and `native-action-state`): the catalog, one view per kind read in pages, and the actions the owner
 * sent, kept by the reader rules the schemas cannot state. Pure state with no I/O: the session reads
 * the agent and hands each reply here.
 *
 * - A view holds the pages of one revision, contiguous from the first. A next page is asked for with
 *   the cursor of the last page held and is taken only under the same revision, with no row the view
 *   already holds. A page of another revision, a cursor the agent refused, or a cursor older than its
 *   120 s on the reader's monotonic clock leaves the view to be read again from its first page.
 * - Every reply must come from the runtime it was pinned to and carry rows that pass the row rules.
 *   Another runtime in presence drops every view, and the actions sent to the old one become `gone`:
 *   their state is not read again, and one not settled reads `unknown`.
 * - An action's state is typed. A settled one (`applied`, `refused`, `preview`) never changes again.
 *   A sign-in link stays in this object's memory only until its expiry, and then the state reads
 *   `unknown`. {@link NativeView.state} never carries the link. A preview past its expiry is marked
 *   expired.
 * - Everything held is read again when the presence counter (`nativeControls.seq` under `runtime.id`)
 *   moves past the last refresh, after a settled write, and after a reconnect.
 */
import {
  AGENT_NATIVE_ACTION_KINDS, AGENT_NATIVE_CURSOR_TTL_MS, AGENT_NATIVE_KINDS, AGENT_NATIVE_PREVIEW_ACTION, AGENT_NATIVE_RECORDS_MAX,
  AGENT_NATIVE_SIGN_IN_ACTIONS, nativeRowDefect,
  type NativeActionName, type NativeActionState, type NativeCatalogItem, type NativeKind, type NativeRows,
} from "@cotal-ai/core/agent-contract";
import type { ProcessPin } from "./transport.js";

/** One kind's view as a UI draws it: the rows of one revision, contiguous from the first page. `more`
 *  says a next page follows under that revision. `stale` says why the view may be out of date, and
 *  `restart` that it can only be read again from its first page. */
export interface NativePanel<K extends NativeKind = NativeKind> {
  readonly kind: K;
  /** The session whose history the rows are, for `history` only. */
  readonly resourceId?: string;
  readonly runtime: string;
  readonly revision: string;
  readonly items: readonly NativeRows[K][];
  readonly more: boolean;
  readonly stale?: string;
  readonly restart?: true;
}

/** The kinds the seat serves, as its last `catalog` read listed them. */
export interface NativeCatalog {
  readonly runtime: string;
  readonly revision: string;
  readonly items: readonly NativeCatalogItem[];
  readonly stale?: string;
}

/** An action's state as a UI draws it: a sign-in names its expiry, never its link. */
export type NativeActionShown = Exclude<NativeActionState, { status: "authorizing" }> | { readonly status: "authorizing"; readonly expiresAt: string };

/** One action the owner sent from this session. `gone` says the process that took it was replaced,
 *  so its state is not read again; `expired` says a preview is past its expiry and restores nothing. */
export interface NativeActionItem {
  readonly key: string;
  readonly action: NativeActionName;
  readonly resourceId: string;
  readonly process: ProcessPin;
  readonly sentAt: number;
  readonly state: NativeActionShown;
  readonly gone?: true;
  readonly expired?: true;
}

/** What `runNativeAction` and `readNativeActionState` resolve with: the action's state, a live
 *  sign-in's link included, and the process that holds it. */
export interface NativeActionRead {
  readonly key: string;
  readonly process: ProcessPin;
  readonly state: NativeActionState;
  readonly gone?: true;
  readonly expired?: true;
}

/** The native controls of one seat, as a UI draws them. */
export interface NativeState {
  readonly catalog?: NativeCatalog;
  /** The views read so far, in the fixed kind order. */
  readonly panels: readonly NativePanel[];
  /** The actions sent from this session, oldest first. */
  readonly actions: readonly NativeActionItem[];
}

/** A `native-controls` reply, as the reader checks it. */
export interface NativePage {
  readonly runtime: { readonly id: string };
  readonly kind: NativeKind | "catalog";
  readonly revision: string;
  readonly items: readonly unknown[];
  readonly nextCursor?: string;
}

/** At most this many action records are kept, as many as the agent holds for one runtime. Past it,
 *  the oldest settled or gone record leaves first. */
export const NATIVE_ACTIONS_KEPT = AGENT_NATIVE_RECORDS_MAX;

const isSettled = (s: { status: string }): boolean => s.status === "applied" || s.status === "refused" || s.status === "preview";
const RESTART = "read it again from the first page";

/** Why a page must not be used, or undefined: the runtime and kind it was asked for, the row rules,
 *  the page size, each row once, and a catalog's kinds known, once and in order. */
export function nativePageDefect(page: NativePage, want: { runtime: string; kind: NativeKind | "catalog"; limit: number }): string | undefined {
  if (page?.runtime?.id !== want.runtime) return `it came from runtime ${String(page?.runtime?.id)}, not ${want.runtime}`;
  if (page.kind !== want.kind) return `it answers kind ${String(page.kind)}, not ${want.kind}`;
  if (!Array.isArray(page.items)) return "it carries no rows";
  if (want.kind === "catalog") {
    const order = page.items.map((i) => AGENT_NATIVE_KINDS.indexOf((i as NativeCatalogItem)?.kind));
    if (order.some((n, i) => n < 0 || (i > 0 && n <= order[i - 1]!))) return "its kinds are unknown, repeated or out of order";
    return page.nextCursor === undefined ? undefined : "a catalog has no next page";
  }
  if (page.items.length > want.limit) return `it carries ${page.items.length} rows, over the limit ${want.limit}`;
  const ids = new Set<string>();
  for (const row of page.items) {
    const defect = nativeRowDefect(want.kind, row);
    if (defect) return defect;
    const id = (row as { id: string }).id;
    if (ids.has(id)) return `row ${id} is listed twice`;
    ids.add(id);
  }
  return undefined;
}

/** Whether `action` may answer `state`: only a sign-in answers `authorizing`, and only a checkpoint
 *  preview answers `preview`. */
export function nativeStateFits(action: NativeActionName, state: NativeActionState): boolean {
  if (state.status === "authorizing") return AGENT_NATIVE_SIGN_IN_ACTIONS.includes(action);
  if (state.status === "preview") return action === AGENT_NATIVE_PREVIEW_ACTION;
  return true;
}

interface Held {
  readonly kind: NativeKind;
  readonly resourceId?: string;
  readonly runtime: string;
  readonly revision: string;
  readonly limit: number;
  items: NativeRows[NativeKind][];
  cursor?: string;
  /** When the cursor arrived, on the monotonic clock. */
  cursorAt?: number;
  stale?: string;
  restart?: true;
}
interface ActionRecord {
  readonly key: string;
  readonly action: NativeActionName;
  readonly resourceId: string;
  readonly process: ProcessPin;
  readonly sentAt: number;
  state: NativeActionState;
  gone?: true;
}

/** Where a page read stands: the generation of its kind when it started, and for a next page the
 *  cursor it continues. */
export interface PageTicket {
  readonly runtime: string;
  readonly kind: NativeKind;
  readonly resourceId?: string;
  readonly limit: number;
  readonly generation: number;
  readonly after?: string;
}

/** The native controls of one seat. */
export class NativeView {
  private runtime?: string;
  private shownSeq?: number;
  private readSeq?: number;
  private generation = 0;
  private catalog?: { runtime: string; revision: string; items: NativeCatalogItem[]; stale?: string };
  private readonly panels = new Map<NativeKind, Held>();
  /** Bumped by each first-page read of a kind, so only the newest one installs. */
  private readonly reads = new Map<NativeKind, number>();
  private readonly records = new Map<string, ActionRecord>();

  /** `now` is the wall clock that expiries are read on; `elapsed` the monotonic clock a cursor's age
   *  is measured on. */
  constructor(private readonly now: () => number, private readonly elapsed: () => number) {}

  /** Record what presence shows: the process, and the native counter while the seat serves native
   *  controls. Another runtime drops every view and makes the actions of the old one `gone`. */
  presence(pin: ProcessPin | undefined, seq: number | undefined): void {
    if (pin && this.runtime !== undefined && pin.runtimeId !== this.runtime) {
      this.catalog = undefined;
      this.panels.clear();
      this.readSeq = undefined;
      for (const r of this.records.values()) {
        r.gone = true;
        if (!isSettled(r.state)) r.state = { status: "unknown" };
      }
    }
    if (pin) this.runtime = pin.runtimeId;
    this.shownSeq = seq;
  }

  /** Whether `runtimeId` is the process the views speak for. */
  holds(runtimeId: string): boolean {
    return this.runtime === runtimeId;
  }

  /** Something held must be read again: the counter moved past the last refresh, or a reconnect or a
   *  settled write asked for it. Nothing held, nothing to read. */
  get dirty(): boolean {
    if (this.shownSeq === undefined || this.readSeq === this.shownSeq) return false;
    return this.catalog !== undefined || this.panels.size > 0 || this.openKeys().length > 0;
  }

  /** The counter presence shows now. */
  get seq(): number | undefined {
    return this.shownSeq;
  }

  /** Read everything held again, whatever presence shows, as after a reconnect or a settled write. */
  invalidate(): void {
    this.readSeq = undefined;
    this.generation++;
  }

  /** What a refresh must hand back to {@link refreshed}: the generation it started in. */
  get ticket(): number {
    return this.generation;
  }

  /** A refresh that started at counter `seq` in generation `ticket` read everything held. One an
   *  invalidation overtook leaves the view dirty. */
  refreshed(seq: number | undefined, ticket: number): void {
    if (ticket === this.generation) this.readSeq = seq;
  }

  // ---- views ----

  /** Start a first-page read of `kind`: a later one supersedes it, and a next page in flight. */
  beginFirst(runtime: string, kind: NativeKind, resourceId: string | undefined, limit: number): PageTicket {
    const generation = (this.reads.get(kind) ?? 0) + 1;
    this.reads.set(kind, generation);
    return { runtime, kind, ...(resourceId !== undefined ? { resourceId } : {}), limit, generation };
  }

  /** Start a next-page read of the view of `kind`, or say why none may be sent. */
  beginNext(kind: NativeKind): { ticket: PageTicket; cursor: string } | { refused: string } {
    const held = this.panels.get(kind);
    if (!held) return { refused: `no ${kind} view is held to continue; read its first page` };
    if (held.restart) return { refused: `the ${kind} view must be read again from its first page: ${held.stale ?? "it changed"}` };
    if (held.cursor === undefined) return { refused: `the ${kind} view has no next page` };
    if (held.cursorAt !== undefined && this.elapsed() - held.cursorAt >= AGENT_NATIVE_CURSOR_TTL_MS) {
      this.restart(held, "its cursor expired");
      return { refused: `the ${kind} view's cursor expired; ${RESTART}` };
    }
    const ticket: PageTicket = { runtime: held.runtime, kind, ...(held.resourceId !== undefined ? { resourceId: held.resourceId } : {}), limit: held.limit, generation: this.reads.get(kind) ?? 0, after: held.cursor };
    return { ticket, cursor: held.cursor };
  }

  private restart(held: Held, why: string): void {
    held.stale = why;
    held.restart = true;
  }

  /** A page the agent answered for `at`. Returns why it was not taken, or undefined. A first page
   *  replaces the view unless a newer first-page read started since; a first page of the revision
   *  already held, equal to the rows it starts with, keeps the later pages held. A next page joins
   *  only the view it continues: the same revision, the cursor it was asked with, no row held. */
  takePage(page: NativePage, at: PageTicket): string | undefined {
    const held = this.panels.get(at.kind);
    const defect = nativePageDefect(page, { runtime: at.runtime, kind: at.kind, limit: at.limit });
    if (defect) {
      if (held) held.stale = `the agent's page was refused: ${defect}`;
      return `the agent's page was refused: ${defect}`;
    }
    if (!this.holds(at.runtime)) return "the page came from a process presence has replaced";
    if ((this.reads.get(at.kind) ?? 0) !== at.generation) return "a newer read of this view started";
    const items = page.items as NativeRows[NativeKind][];
    if (at.after === undefined) {
      const same = held !== undefined && !held.restart && held.revision === page.revision && held.resourceId === at.resourceId && held.limit === at.limit
        && held.items.length >= items.length && items.every((r, i) => JSON.stringify(r) === JSON.stringify(held.items[i]));
      if (same) {
        held.stale = undefined;
        return undefined;
      }
      this.panels.set(at.kind, {
        kind: at.kind, ...(at.resourceId !== undefined ? { resourceId: at.resourceId } : {}), runtime: at.runtime, revision: page.revision, limit: at.limit, items: [...items],
        ...(page.nextCursor !== undefined ? { cursor: page.nextCursor, cursorAt: this.elapsed() } : {}),
      });
      return undefined;
    }
    if (!held || held.cursor !== at.after) return "the view moved on while its next page was read";
    if (page.revision !== held.revision) {
      this.restart(held, "the next page came from another revision");
      return `the next page came from another revision; ${RESTART}`;
    }
    const ids = new Set(held.items.map((r) => r.id));
    const twice = items.find((r) => ids.has(r.id));
    if (twice) {
      this.restart(held, `row ${twice.id} came twice`);
      return `the next page repeats row ${twice.id}; ${RESTART}`;
    }
    held.items.push(...items);
    held.stale = undefined;
    held.cursor = page.nextCursor;
    held.cursorAt = page.nextCursor !== undefined ? this.elapsed() : undefined;
    return undefined;
  }

  /** A read of `at` that failed. A refused next page (`not-found` for a forgotten or expired cursor,
   *  `failed-precondition` for a view that changed) leaves the view to be read from its first page;
   *  any other failure leaves it as it was, stale. Never an empty view. */
  readFailed(at: PageTicket, why: string, cursorRefused: boolean): void {
    const held = this.panels.get(at.kind);
    if (!held || held.runtime !== at.runtime) return;
    if (at.after !== undefined && cursorRefused) this.restart(held, why);
    else held.stale = why;
  }

  /** A `catalog` reply. Returns why it was not taken, or undefined. */
  takeCatalog(page: NativePage, runtime: string): string | undefined {
    const defect = nativePageDefect(page, { runtime, kind: "catalog", limit: AGENT_NATIVE_KINDS.length });
    if (defect) {
      if (this.catalog) this.catalog.stale = `the agent's catalog was refused: ${defect}`;
      return `the agent's catalog was refused: ${defect}`;
    }
    if (!this.holds(runtime)) return "the catalog came from a process presence has replaced";
    this.catalog = { runtime, revision: page.revision, items: [...(page.items as NativeCatalogItem[])] };
    return undefined;
  }

  /** A catalog read that failed: the catalog held stays, stale. */
  catalogFailed(why: string): void {
    if (this.catalog) this.catalog.stale = why;
  }

  /** What a refresh reads again: the catalog when one was read, and each view's first page. */
  heldReads(): { catalog: boolean; panels: { kind: NativeKind; resourceId?: string; limit: number }[] } {
    return {
      catalog: this.catalog !== undefined,
      panels: [...this.panels.values()].map((p) => ({ kind: p.kind, ...(p.resourceId !== undefined ? { resourceId: p.resourceId } : {}), limit: p.limit })),
    };
  }

  /** The view of `kind`. */
  panel(kind: NativeKind): NativePanel | undefined {
    const p = this.panels.get(kind);
    return p && this.shown(p);
  }

  private shown(p: Held): NativePanel {
    return {
      kind: p.kind, ...(p.resourceId !== undefined ? { resourceId: p.resourceId } : {}), runtime: p.runtime, revision: p.revision, items: [...p.items],
      more: p.cursor !== undefined && !p.restart, ...(p.stale !== undefined ? { stale: p.stale } : {}), ...(p.restart ? { restart: true as const } : {}),
    };
  }

  /** The revision `action` on row `resourceId` is sent under, or why it must not be sent: the view of
   *  its kind held from the process `pin` names must hold the row, offering the action enabled. */
  offer(action: NativeActionName, resourceId: string, pin: ProcessPin): { revision: string } | { refused: string } {
    if (!Object.hasOwn(AGENT_NATIVE_ACTION_KINDS, action)) return { refused: `${String(action)} is not a native action` };
    const kind = AGENT_NATIVE_ACTION_KINDS[action];
    const held = this.panels.get(kind);
    if (!held || held.runtime !== pin.runtimeId) return { refused: `no ${kind} view of this process is held; read it first` };
    const row = held.items.find((r) => r.id === resourceId);
    if (!row) return { refused: `the ${kind} view holds no row ${resourceId}` };
    const offer = row.actions.find((o) => o.action === action);
    if (!offer) return { refused: `row ${resourceId} does not offer ${action}` };
    if (offer.availability === "locked") return { refused: `${action} is locked on row ${resourceId}: ${offer.reason}` };
    return { revision: held.revision };
  }

  // ---- actions ----

  /** Record an action sent under `key`, before its answer: `unknown` until the agent answers. */
  sent(r: { key: string; action: NativeActionName; resourceId: string; process: ProcessPin }): void {
    this.records.set(r.key, { key: r.key, action: r.action, resourceId: r.resourceId, process: { uid: r.process.uid, runtimeId: r.process.runtimeId }, sentAt: this.now(), state: { status: "unknown" } });
    while (this.records.size > NATIVE_ACTIONS_KEPT) {
      const drop = [...this.records.values()].find((x) => x.gone || isSettled(x.state)) ?? this.records.values().next().value!;
      this.records.delete(drop.key);
    }
  }

  /** Drop the record of an action the agent refused before the hand-over: nothing ran. */
  forget(key: string): void {
    this.records.delete(key);
  }

  /** Take a state the agent answered for `key`. A settled state never changes again, and a state the
   *  action cannot answer reads `unknown`. An action whose process was replaced takes only a settled
   *  state: a link or a pending state of a process that is gone is no use. Returns the read, or
   *  undefined for a key this session never sent. */
  observe(key: string, state: NativeActionState): NativeActionRead | undefined {
    const r = this.records.get(key);
    if (!r) return undefined;
    const next: NativeActionState = nativeStateFits(r.action, state) ? state : { status: "unknown" };
    // The agent sends a sign-in link in one reply only and later reads answer `applying`, so a link
    // this session holds stays until it expires or the sign-in settles.
    const keepsLink = r.state.status === "authorizing" && next.status === "applying";
    if (!isSettled(r.state) && !keepsLink && (!r.gone || isSettled(next))) r.state = next;
    return this.read(r);
  }

  /** The state of `key` as held now, or undefined. */
  held(key: string): NativeActionRead | undefined {
    const r = this.records.get(key);
    return r && this.read(r);
  }

  /** The keys whose state may still change and can be read: not settled and not gone. */
  openKeys(): string[] {
    return [...this.records.values()].filter((r) => !r.gone && !isSettled(r.state)).map((r) => r.key);
  }

  private read(r: ActionRecord): NativeActionRead {
    this.expire(r);
    const expired = r.state.status === "preview" && this.passed(r.state.expiresAt);
    return { key: r.key, process: { uid: r.process.uid, runtimeId: r.process.runtimeId }, state: r.state, ...(r.gone ? { gone: true as const } : {}), ...(expired ? { expired: true as const } : {}) };
  }

  /** A sign-in past its expiry is `unknown`, and its link is dropped from memory. */
  private expire(r: ActionRecord): void {
    if (r.state.status === "authorizing" && this.passed(r.state.expiresAt)) r.state = { status: "unknown" };
  }

  private passed(at: string): boolean {
    const t = Date.parse(at);
    return !Number.isFinite(t) || this.now() >= t;
  }

  /** The next sign-in or preview expiry the session wakes for, in wall-clock ms. */
  nextExpiry(): number | undefined {
    let next: number | undefined;
    for (const r of this.records.values()) {
      const at = r.state.status === "authorizing" || r.state.status === "preview" ? Date.parse(r.state.expiresAt) : NaN;
      if (Number.isFinite(at) && at > this.now() && (next === undefined || at < next)) next = at;
    }
    return next;
  }

  /** What a UI draws. No sign-in link is in it. */
  state(): NativeState {
    const actions = [...this.records.values()].map((r): NativeActionItem => {
      const read = this.read(r);
      const state: NativeActionShown = read.state.status === "authorizing" ? { status: "authorizing", expiresAt: read.state.expiresAt } : read.state;
      return { key: r.key, action: r.action, resourceId: r.resourceId, process: read.process, sentAt: r.sentAt, state, ...(read.gone ? { gone: true as const } : {}), ...(read.expired ? { expired: true as const } : {}) };
    });
    const order = (k: NativeKind) => AGENT_NATIVE_KINDS.indexOf(k);
    const panels = [...this.panels.values()].sort((a, b) => order(a.kind) - order(b.kind)).map((p) => this.shown(p));
    const c = this.catalog;
    return { ...(c ? { catalog: { runtime: c.runtime, revision: c.revision, items: [...c.items], ...(c.stale ? { stale: c.stale } : {}) } } : {}), panels, actions };
  }
}
