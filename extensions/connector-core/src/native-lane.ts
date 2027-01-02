/**
 * The native lane: a harness's native controls as `native-controls` reads them and `native-action`
 * acts on them (SPEC 13.22, revision 11). This module holds the rules and the state; the agent
 * endpoint wires it to the handlers.
 *
 * The connector is the one authority on native state: the lane keeps no copy of a view beyond the row
 * ids and offers of the latest revision of each kind, which it needs to refuse an action on a stale
 * or unknown row before anything reaches the harness. It owns what is generic: the runtime pin, the
 * cursors, the revision tokens, the single admission slot, the action records and their keys, and
 * the counter presence shows. A connector checks its native state again when it acts.
 *
 * One action is with the connector at a time per runtime. The slot is held from the hand-over until
 * the connector settles the action, and a timeout never frees it: an action whose outcome is not
 * known stays `unknown` and keeps the slot, so no second write can race a first that may still land.
 *
 * Every read runs under the generation it started in. A native change, an attach or a detach moves
 * the generation, so a read still in flight then answers a refusal and keeps nothing: no cursor, no
 * admission view. A page is fully validated, then measured, before the lane keeps anything of it,
 * and admission keeps frozen copies of the offers and choices, never the connector's own objects.
 * Connector text (an error, a refusal reason, an `unsupported()` cause) never reaches a reply or a
 * log: the lane names the rule that was broken, and a refusal carries its typed code.
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  AGENT_CONTRACTS, AGENT_NATIVE_ACTION_KINDS, AGENT_NATIVE_CURSOR_TTL_MS, AGENT_NATIVE_KINDS, AGENT_NATIVE_PREVIEW_ACTION,
  AGENT_NATIVE_PREVIEW_TTL_MS, AGENT_NATIVE_RECORDS_MAX, AGENT_NATIVE_REFUSAL_CODES, AGENT_NATIVE_ROW_MAX_BYTES,
  AGENT_NATIVE_SIGN_IN_ACTIONS, AGENT_NATIVE_SIGN_IN_TTL_MS, AGENT_NATIVE_SIGN_IN_URL_PATTERN, AGENT_NATIVE_URL_MAX_BYTES, nativeRowDefect,
  type EpErrorCode, type NativeActionInput, type NativeActionName, type NativeActionOutput, type NativeActionState, type NativeCatalogItem,
  type NativeControlsInput, type NativeControlsOutput, type NativeKind, type NativeRefusalCode, type NativeRow, type NativeRuntime,
} from "@cotal-ai/core";
import { AGENT_ASLEEP } from "./agent-asleep.js";

/** How long a read or an action's hand-over may take before the lane answers. */
export const NATIVE_HARNESS_MS = 10_000;
/** The part of the caller's budget the lane leaves for the reply. */
export const NATIVE_REPLY_RESERVE_MS = 1_000;
/** How many cursors one runtime keeps; the oldest goes first. */
export const NATIVE_CURSORS_MAX = 64;
/** How many rows of one kind's latest revision the lane remembers for admission. */
export const NATIVE_ROWS_KEPT = 4096;

/** What a connector's read is asked for. `position` is the connector's own token from an earlier
 *  page's `next`, never shown on the wire. */
export interface NativeReadQuery {
  readonly kind: NativeKind;
  readonly resourceId?: string;
  readonly position?: string;
  readonly limit: number;
}
/** One page of a connector read. `snapshot` names the native view the page was read from: two pages
 *  with the same snapshot come from one unchanged view, and a changed view has another snapshot.
 *  `next` is the connector's position for the following page, absent on the last one. `commit` holds
 *  the connector's own lookup writes for the page (row id to native object): the lane runs it once,
 *  after it admits the page, and never for a page it refuses or faults, so a connector's lookups
 *  change only with the view the lane holds. It is called with the page as receiver. `commit` is
 *  synchronous: if it throws, the page answers a fault with no cursor and the lane drops its view of
 *  that kind, since the lookup may be partly written; the next first page starts a fresh view. If it
 *  returns a thenable, the page faults the same way and the lane refuses that kind until the lane is
 *  replaced (the agent restarts): the lane cannot know when a thenable's work is done, so it never
 *  follows one. The type cannot say "synchronous" (TypeScript lets an async function stand for
 *  `() => void`), so the lane checks. */
export interface NativeReadPage {
  readonly snapshot: string;
  readonly items: readonly NativeRow[];
  readonly next?: string;
  readonly commit?: () => void;
}
/** What the connector is asked to do: one offered action on one row of the latest revision. */
export interface NativeActRequest {
  readonly action: NativeActionName;
  readonly kind: NativeKind;
  readonly resourceId: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly key: string;
}
/** How an action stands when the connector's `act` resolves. `applying` and `authorizing` are not
 *  settled: the connector later calls `settle` once with the native outcome. `expiresAt` is epoch ms. */
export type NativeActResult =
  | { readonly status: "applied" }
  | { readonly status: "applying" }
  | { readonly status: "authorizing"; readonly url: string; readonly expiresAt: number }
  | { readonly status: "preview"; readonly restorable: boolean; readonly filesAffected?: number; readonly reason?: string; readonly expiresAt?: number };
/** A late native outcome of an action that answered `applying` or `authorizing`, or that was left
 *  `unknown`: it applied, or the harness proved it had no effect. */
export type NativeSettlement = { readonly status: "applied" } | { readonly status: "refused"; readonly code: NativeRefusalCode; readonly reason: string };

/** The harness proved the action had no effect: nothing was changed. */
export class NativeRefused extends Error {
  override readonly name = "NativeRefused";
  constructor(message: string, readonly code: NativeRefusalCode = "failed-precondition") {
    super(message);
  }
}

/** What a connector provides to serve `native-controls`, `native-action` and `native-action-state`. */
export interface NativeDispatcher {
  /** The kinds the connector reads. Empty: it serves none. */
  readonly kinds: ReadonlySet<NativeKind>;
  /** The actions the connector can carry out. Absent or empty: `native-action` is `unimplemented`. A
   *  row may offer only an action of its own kind that is listed here. */
  readonly actions?: ReadonlySet<NativeActionName>;
  /** Why the connector serves no native controls now, or undefined while it does. The reason stays
   *  with the connector: the caller gets a fixed refusal (SPEC 13.22). */
  unsupported?(): string | undefined;
  /** Called once when the lane attaches the dispatcher: the connector calls `changed` after each native
   *  change it can detect. Every earlier revision is then stale and every cursor is forgotten. */
  watchNative?(changed: () => void): void;
  /** Read one page. A rejection is `unavailable`, never an empty page. */
  read(query: NativeReadQuery): Promise<NativeReadPage>;
  /** Carry out one action. The connector checks the row against native state at the moment it acts.
   *  Throw {@link NativeRefused} when the harness proved nothing changed; any other throw leaves the
   *  outcome unknown. `settle` takes the late outcome of an action that did not settle at once. */
  act?(request: NativeActRequest, settle: (outcome: NativeSettlement) => void): Promise<NativeActResult>;
}

export type NativeOutcome = "not-executed" | "unknown" | "executed";
export type NativeFailure = { readonly ok: false; readonly code: EpErrorCode; readonly outcome: NativeOutcome; readonly message: string };
export type NativeAnswer<T> = { readonly ok: true; readonly data: T } | NativeFailure;
export interface NativeBudget {
  readonly deadlineMs: number;
  readonly receivedAt: number;
}
/** Who asks and with which envelope. `caller` is the authenticated caller triple from the request
 *  subject (`owner.actor.uid`); a second delivery of an action is the same `caller` with the same
 *  `envelopeId`, never an equal id from another caller. */
export interface NativeCaller {
  readonly self: boolean;
  readonly caller: string;
  readonly envelopeId: string;
  readonly runtimeId: string;
  /** The reply's byte check on the serving connection, from the principal serve. */
  readonly fits?: (data: unknown) => boolean;
}

export interface NativeLaneOptions {
  readonly warn?: (message: string) => void;
  /** The monotonic clock, default `performance.now()`, and the wall clock, default `Date.now()`. */
  readonly now?: () => number;
  readonly wall?: () => number;
}

/** The presence flags of a dispatcher on a seat: `nativeControls` needs an authenticated owner, a
 *  kind and a `read`; `nativeActions` needs those and an action with `act`. */
export function nativeFlags(d: NativeDispatcher | undefined, authed: boolean): { nativeControls: boolean; nativeActions: boolean } {
  const nativeControls = authed && d !== undefined && d.unsupported?.() === undefined && d.kinds.size > 0 && typeof d.read === "function";
  const nativeActions = nativeControls && typeof d!.act === "function" && (d!.actions?.size ?? 0) > 0;
  return { nativeControls, nativeActions };
}

/** What admission keeps of a row: frozen copies of the fields it decides on, taken when the page
 *  was validated, so a connector that later changes its own row objects changes nothing here. */
interface Admitted {
  readonly offers: ReadonlyMap<NativeActionName, { readonly locked: boolean; readonly reason?: string }>;
  readonly choices?: readonly (string | boolean)[];
  /** The row's title. An MCP row's title is its server name. */
  readonly title: string;
}
interface Cursor { kind: NativeKind; resourceId?: string; limit: number; revision: string; snapshot: string; position: string; issuedAt: number; generation: number; parent?: string }
interface KindView { revision: string; rows: Map<string, Admitted> }
interface ActionRecord {
  readonly key: string;
  readonly coords: string;
  /** The caller triple and envelope that bound the key: only that pair is a second delivery. */
  readonly caller: string;
  readonly envelope: string;
  readonly action: NativeActionName;
  readonly resourceId: string;
  state: NativeActionState;
  /** Wall time a sign-in link or a preview stops counting, in ms. */
  expiresAt?: number;
  /** The hand-over's own answer came, or its bound passed: a later hand-over answer changes nothing. */
  answered: boolean;
  settled: boolean;
  expiry?: ReturnType<typeof setTimeout>;
}

const fail = (code: EpErrorCode, message: string, outcome: NativeOutcome = "not-executed"): NativeFailure => ({ ok: false, code, outcome, message });
const utf8 = (s: string): number => new TextEncoder().encode(s).length;
const keyOf = (n = 24): string => randomBytes(n).toString("base64url");
const SIGN_IN_URL = new RegExp(AGENT_NATIVE_SIGN_IN_URL_PATTERN);
/** The latest wall time an expiry may name: the timestamp form has a four-digit year. */
const LATEST_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
/** A connector-given expiry as epoch ms, or undefined when it is not a finite time this lane can show. */
const validMs = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= LATEST_MS ? v : undefined);
const iso = (ms: number): string => new Date(ms).toISOString();

/** The native lane of one runtime. */
export class NativeLane {
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly salt = randomBytes(32);
  private seqValue = 0;
  private attached = 0;
  private authed = false;
  /** Moves on every native change and every attach. A read started under an earlier generation
   *  remembers nothing, mints nothing and answers nothing but a refusal. */
  private generation = 0;
  private dispatcher: NativeDispatcher | undefined;
  private watched: NativeDispatcher | undefined;
  private runtime: NativeRuntime | undefined;
  private readonly views = new Map<NativeKind, KindView>();
  /** Per kind, the issue number of the newest first page whose view admission holds: an older first
   *  page that finishes later never replaces it. */
  private readonly viewTicket = new Map<NativeKind, number>();
  /** Kinds whose commit returned a thenable: no read of them is admitted for the life of the lane. */
  private readonly refusedKinds = new Set<NativeKind>();
  private ticket = 0;
  private readonly cursors = new Map<string, Cursor>();
  private readonly records = new Map<string, ActionRecord>();
  private slot: ActionRecord | undefined;
  private asleep: () => boolean = () => false;
  private readonly listeners = new Set<(seq: number) => void>();

  constructor(private readonly opts: NativeLaneOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.wall = opts.wall ?? (() => Date.now());
  }

  /** An owner's change is with the harness and has not settled. A preview changes nothing. */
  get changing(): boolean {
    return this.slot !== undefined && this.slot.action !== AGENT_NATIVE_PREVIEW_ACTION;
  }

  /** The counter presence shows now. */
  get seq(): number {
    return this.seqValue;
  }

  /** The presence flags of the attached dispatcher. */
  flags(): { nativeControls: boolean; nativeActions: boolean } {
    return nativeFlags(this.dispatcher, this.authed);
  }

  /** Name the runtime the replies carry, once. */
  bindRuntime(runtime: NativeRuntime): void {
    this.runtime ??= { id: runtime.id, startedAt: runtime.startedAt };
  }

  /** A serve attaches once the broker accepted it, with its connector, whether its connection
   *  authenticates the owner, and a listener for the counter; it detaches when its close starts.
   *  While nothing is attached the lane admits nothing. Records and the slot outlive a detach, so a
   *  re-serve of the same runtime shows the same states. While `asleep` answers true, the
   *  agent agreed to sleep and no action but a preview is taken. */
  attach(dispatcher: NativeDispatcher | undefined, authed: boolean, onSeq?: (seq: number) => void, asleep: () => boolean = () => false): () => void {
    this.attached++;
    this.dispatcher = dispatcher;
    this.asleep = asleep;
    this.authed = authed;
    if (onSeq) this.listeners.add(onSeq);
    if (dispatcher && this.watched !== dispatcher) {
      this.watched = dispatcher;
      dispatcher.watchNative?.(() => { if (this.watched === dispatcher) this.changed(); });
    }
    this.changed();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.attached--;
      if (onSeq) this.listeners.delete(onSeq);
      // A detach is a fence too: a read in flight under this serve answers nothing usable.
      this.generation++;
    };
  }

  /** A native change: every revision is stale, every cursor forgotten, and every read in flight
   *  fenced off. */
  private changed(): void {
    this.generation++;
    this.views.clear();
    this.viewTicket.clear();
    this.cursors.clear();
    this.bump();
  }

  private bump(): void {
    this.seqValue++;
    for (const f of this.listeners) f(this.seqValue);
  }

  private remaining(b: NativeBudget): number {
    return b.deadlineMs - (this.now() - b.receivedAt);
  }

  /** Tell the operator about a connector fault. Connector text never reaches the log either: the
   *  message names the rule, never the connector's words. */
  private warn(message: string): void {
    this.opts.warn?.(message);
  }

  /** The refusals every command shares, in order: the agent itself, another runtime, nothing served,
   *  a stopping serve. A connector's own `unsupported()` cause is not repeated to the caller. */
  private gate(c: NativeCaller, runtimeId: string, what: string): NativeFailure | undefined {
    if (c.self) return fail("permission-denied", `an agent never ${what} its own native controls`);
    if (runtimeId !== c.runtimeId) return fail("failed-precondition", "the runtime named is not the one serving this request; read presence and ask the current runtime");
    const d = this.dispatcher;
    if (!this.authed) return fail("unimplemented", "native controls are served only where the mesh authenticates the agent's owner");
    if (d?.unsupported?.() !== undefined) return fail("unimplemented", "this agent's connector serves no native controls now");
    if (!this.flags().nativeControls) return fail("unimplemented", "this agent's connector serves no native controls");
    if (this.attached === 0) return fail("unavailable", "this agent is stopping");
    return undefined;
  }

  /** A revision names one view of one generation: a snapshot the connector reuses after a detected
   *  change gets a revision no earlier reply carried. */
  private revisionOf(scope: string, snapshot: string, generation: number): string {
    return createHmac("sha256", this.salt).update(`${generation}\u0000${scope}\u0000${snapshot}`).digest("base64url").slice(0, 32);
  }

  private fault(why: string): NativeFailure {
    this.warn(`native-controls: the connector's read was refused: ${why}`);
    return fail("internal", `the connector's read broke the native controls contract: ${why}`);
  }

  /** `native-controls`. */
  async read(input: NativeControlsInput, budget: NativeBudget, c: NativeCaller): Promise<NativeAnswer<NativeControlsOutput>> {
    const early = this.gate(c, input.runtimeId, "reads");
    if (early) return early;
    const d = this.dispatcher!;
    const runtime = this.runtime ?? { id: c.runtimeId, startedAt: 0 };
    const generation = this.generation;
    if (input.kind === "catalog") {
      const items: NativeCatalogItem[] = AGENT_NATIVE_KINDS.filter((k) => d.kinds.has(k)).map((kind) => ({ kind, writable: this.writable(kind) }));
      return { ok: true, data: { runtime, kind: "catalog", revision: this.revisionOf("catalog", JSON.stringify(items), generation), items } };
    }
    const kind = input.kind;
    if (!d.kinds.has(kind)) return fail("unimplemented", "this agent's connector does not read that kind");
    if (this.refusedKinds.has(kind)) return this.fault(KIND_REFUSED);
    const resourceId = "resourceId" in input ? input.resourceId : undefined;
    // History belongs to one row of the latest sessions view, and stays tied to that view.
    const parent = resourceId === undefined ? undefined : this.views.get("sessions");
    if (resourceId !== undefined && !parent?.rows.has(resourceId))
      return fail("not-found", "the latest sessions view has no such session; read sessions again");
    let position: string | undefined;
    let limit = input.limit ?? 20;
    let held: Cursor | undefined;
    if (input.cursor !== undefined) {
      held = this.cursors.get(input.cursor);
      if (!held || held.generation !== generation || this.wall() - held.issuedAt > AGENT_NATIVE_CURSOR_TTL_MS || (held.parent !== undefined && held.parent !== parent?.revision)) {
        this.cursors.delete(input.cursor);
        return fail("not-found", "the cursor expired or the view changed; read from the first page");
      }
      if (held.kind !== kind || held.resourceId !== resourceId || (input.limit !== undefined && input.limit !== held.limit))
        return fail("bad-request", "the cursor belongs to another kind, resource or page size");
      position = held.position;
      limit = held.limit;
    }
    const bound = Math.min(NATIVE_HARNESS_MS, this.remaining(budget) - NATIVE_REPLY_RESERVE_MS);
    if (bound <= 0) return fail("unavailable", "too little of the request's time is left to read the harness");
    const ticket = ++this.ticket;
    let page: NativeReadPage;
    try {
      page = await withBound(d.read({ kind, ...(resourceId ? { resourceId } : {}), ...(position !== undefined ? { position } : {}), limit }), bound);
    } catch {
      return fail("unavailable", "the harness did not answer the read");
    }
    // A change, a detach or a re-attach since the read began: its page belongs to no current view.
    if (generation !== this.generation) return fail("failed-precondition", "the view changed while it was read; read from the first page");
    if (this.attached === 0) return fail("unavailable", "this agent is stopping");
    if (resourceId !== undefined && this.views.get("sessions") !== parent) return fail("failed-precondition", "the sessions view changed while the history was read; read sessions again");
    // Validate the whole page before anything is kept: shape, schema, rules, then size.
    const shaped = this.pageFault(kind, page, limit);
    if (shaped) return this.fault(shaped);
    if (held && page.snapshot !== held.snapshot) return fail("failed-precondition", "the view changed since the first page; read from the first page");
    const revision = held?.revision ?? this.revisionOf(`${kind}\u0000${resourceId ?? ""}\u0000${parent?.revision ?? ""}`, page.snapshot, generation);
    const items = structuredClone([...page.items]) as NativeRow[];
    const body = { runtime, kind, revision, items } as NativeControlsOutput;
    if (!AGENT_CONTRACTS["native-controls"].output.validate(body)) return this.fault("the page does not match the row schema of its kind");
    const rules = this.rulesFault(kind, items);
    if (rules) return this.fault(rules);
    // The size check counts a cursor of the longest form the reply could carry, before one exists.
    const sized = page.next !== undefined ? { ...body, nextCursor: "c".repeat(96) } : body;
    if (c.fits && !c.fits(sized)) return fail("resource-exhausted", "the page does not fit one reply; read it with a smaller limit");
    // Only now is state committed: the admission view, the connector's lookups, then the cursor.
    if (this.refusedKinds.has(kind)) return this.fault(KIND_REFUSED);
    if (kind !== "history" && !this.remember(kind, revision, items, held === undefined, ticket)) {
      // A newer first page of this kind already holds admission, so this page is not the latest view.
      return fail("failed-precondition", "a newer view of this kind was read meanwhile; read from the first page");
    }
    if (!this.committed(kind, page)) return this.fault("the page's commit failed or was not synchronous");
    const out = page.next === undefined ? body
      : { ...body, nextCursor: this.mintCursor({ kind, resourceId, limit, revision, snapshot: page.snapshot, position: page.next, generation, ...(parent ? { parent: parent.revision } : {}) }) } as NativeControlsOutput;
    return { ok: true, data: out };
  }

  /** Run a page's commit, if it has one, with the page as receiver, and answer whether the page may be
   *  admitted. It never throws: every touch of the page's commit and of what it returns is inside a
   *  guard, so no connector text can escape into a reply. A commit that throws or is not a function may
   *  have left the connector's lookup partly written, so the view of that kind is dropped. A commit
   *  whose result is a thenable, or whose result throws when its `then` is read, also refuses the kind
   *  until the lane is replaced. */
  private committed(kind: NativeKind, page: NativeReadPage): boolean {
    let returned: unknown;
    try {
      const commit: unknown = page.commit;
      if (commit === undefined) return true;
      if (typeof commit !== "function") throw new TypeError("not a function");
      // Read once and called with the page as receiver, as a method expects. Reflect.apply, not the
      // callable's own `call`, which a connector could replace.
      returned = Reflect.apply(commit, page, []);
    } catch {
      this.views.delete(kind);
      return false;
    }
    if (returned === null || (typeof returned !== "object" && typeof returned !== "function")) return true;
    let then: unknown;
    try { then = (returned as { then?: unknown }).then; } catch { return this.refuseKind(kind); }
    if (typeof then !== "function") return true;
    // The kind is refused first, so connector code that runs inside `then` meets no view of it. Then
    // `then` is called once with two no-op handlers, so a rejection is observed and never surfaces as
    // unhandled. Nothing is resolved with the result, so no chain is followed and no cycle can form.
    this.refuseKind(kind);
    try { Reflect.apply(then, returned, [NOOP, NOOP]); } catch { /* the kind is refused already */ }
    return false;
  }

  /** Drop the view of a kind whose commit broke the synchronous contract, and refuse that kind for the
   *  life of the lane. Answers false, for `committed`. */
  private refuseKind(kind: NativeKind): false {
    this.views.delete(kind);
    this.refusedKinds.add(kind);
    return false;
  }

  /** A kind is writable when the connector carries out at least one of its actions other than the
   *  read-only checkpoint preview. */
  private writable(kind: NativeKind): boolean {
    const d = this.dispatcher;
    if (typeof d?.act !== "function") return false;
    return [...(d.actions ?? [])].some((a) => AGENT_NATIVE_ACTION_KINDS[a] === kind && a !== AGENT_NATIVE_PREVIEW_ACTION);
  }

  /** Why the page's frame or a row's size is wrong, before the schema reads it. Names no row text. */
  private pageFault(kind: NativeKind, page: NativeReadPage, limit: number): string | undefined {
    if (typeof page !== "object" || page === null || !Array.isArray(page.items)) return "the page is not an object with items";
    if (typeof page.snapshot !== "string" || page.snapshot.length === 0) return "the page names no snapshot";
    if (page.next !== undefined && (typeof page.next !== "string" || page.next.length === 0)) return "the page's next position is not a string";
    if (page.items.length > limit) return `the page carries ${page.items.length} rows, over the limit ${limit}`;
    for (const row of page.items) {
      let bytes: number;
      try {
        bytes = utf8(JSON.stringify(row));
      } catch {
        return "a row does not serialize";
      }
      if (bytes > AGENT_NATIVE_ROW_MAX_BYTES) return `a ${kind} row is over ${AGENT_NATIVE_ROW_MAX_BYTES} bytes`;
    }
    return undefined;
  }

  /** The rules the schema cannot say, run on rows the schema already accepted. Names no row text. */
  private rulesFault(kind: NativeKind, items: readonly NativeRow[]): string | undefined {
    const ids = new Set<string>();
    for (const row of items) {
      if (ids.has(row.id)) return "a row id is listed twice";
      ids.add(row.id);
      const defect = nativeRowDefect(kind, row);
      if (defect) return defect;
      for (const o of row.actions) {
        if (!this.dispatcher?.actions?.has(o.action) || typeof this.dispatcher.act !== "function")
          return `a row offers ${o.action}, which the connector does not carry out`;
      }
    }
    return undefined;
  }

  private mintCursor(c: Omit<Cursor, "issuedAt">): string {
    const token = keyOf(24);
    this.cursors.set(token, { ...c, issuedAt: this.wall() });
    while (this.cursors.size > NATIVE_CURSORS_MAX) this.cursors.delete(this.cursors.keys().next().value!);
    return token;
  }

  /** Keep frozen admission copies of the latest revision of a kind. A first page started before the
   *  latest first page is refused; any other first page takes the admission ticket, whether or not its
   *  revision changed, and starts a new view only when the revision differs. A later page adds to the
   *  view only while it is still the latest. Answers whether the page belongs to the view admission
   *  now holds. */
  private remember(kind: NativeKind, revision: string, rows: readonly NativeRow[], first: boolean, ticket: number): boolean {
    let view = this.views.get(kind);
    if (first) {
      if (ticket < (this.viewTicket.get(kind) ?? 0)) return false;
      this.viewTicket.set(kind, ticket);
    }
    if (!view || view.revision !== revision) {
      if (!first) return false;
      view = { revision, rows: new Map() };
      this.views.set(kind, view);
    }
    for (const row of rows) {
      view.rows.delete(row.id);
      view.rows.set(row.id, admitted(row));
    }
    while (view.rows.size > NATIVE_ROWS_KEPT) view.rows.delete(view.rows.keys().next().value!);
    return true;
  }

  /** Whether `resourceId` is a row of the latest MCP view under `revision`. */
  mcpRow(revision: string, resourceId: string): "ok" | "stale" | "not-found" {
    const view = this.views.get("mcp");
    if (!view || view.revision !== revision) return "stale";
    return view.rows.has(resourceId) ? "ok" : "not-found";
  }

  /** `native-action-state`. */
  state(input: { runtimeId: string; key: string }, c: NativeCaller): NativeAnswer<NativeActionOutput> {
    const early = this.gate(c, input.runtimeId, "reads");
    if (early && !(early.code === "unavailable" && this.records.has(input.key))) return early;
    const r = this.records.get(input.key);
    if (!r) return fail("not-found", "this runtime holds no action under that key");
    return { ok: true, data: this.output(r) };
  }

  private output(r: ActionRecord): NativeActionOutput {
    return { runtime: this.runtime ?? { id: "unbound", startedAt: 0 }, key: r.key, state: r.state };
  }

  /** `native-action`. */
  async act(input: NativeActionInput, budget: NativeBudget, c: NativeCaller): Promise<NativeAnswer<NativeActionOutput>> {
    const early = this.gate(c, input.runtimeId, "acts on");
    if (early) return early;
    const coords = JSON.stringify([input.action, input.resourceId, input.revision, input.args]);
    const held = this.records.get(input.key);
    if (held) {
      if (held.coords !== coords) return fail("bad-request", "this key names an earlier action with other coordinates");
      if (held.caller === c.caller && held.envelope === c.envelopeId) return { ok: true, data: this.output(held) };
      return fail("failed-precondition", "this key names an earlier action; read its state with native-action-state");
    }
    const refused = this.admit(input, budget);
    if (refused) return refused;
    return this.handOver(input, budget, c, coords);
  }

  /** Every refusal before the hand-over, in order. None binds the key. */
  private admit(input: NativeActionInput, budget: NativeBudget): NativeFailure | undefined {
    const d = this.dispatcher!;
    const kind = AGENT_NATIVE_ACTION_KINDS[input.action];
    if (!this.flags().nativeActions || !d.actions?.has(input.action)) return fail("unimplemented", `this agent's connector does not carry out ${input.action}`);
    if (this.records.size >= AGENT_NATIVE_RECORDS_MAX) return fail("resource-exhausted", `this runtime holds ${AGENT_NATIVE_RECORDS_MAX} action records`);
    const view = this.views.get(kind);
    if (!view || view.revision !== input.revision) return fail("failed-precondition", `that revision is not the latest view of ${kind}; read it again`);
    const row = view.rows.get(input.resourceId);
    if (!row) return fail("not-found", `the latest view of ${kind} has no such row`);
    const offer = row.offers.get(input.action);
    if (!offer) return fail("failed-precondition", `the row does not offer ${input.action}`);
    if (offer.locked) return fail("failed-precondition", `${input.action} is locked on this row`);
    // The connector's own MCP server is never changed from Cloud, through any action.
    if (kind === "mcp" && input.action !== "mcp-sign-in" && RESERVED_MCP.test(row.title))
      return fail("failed-precondition", "this MCP server belongs to Cotal and is not changed from here");
    const args = this.argsRefusal(input, row);
    if (args) return args;
    if (this.asleep() && input.action !== AGENT_NATIVE_PREVIEW_ACTION) return fail("unavailable", AGENT_ASLEEP);
    if (this.slot) return fail("unavailable", "another native action is still with the harness; read its state and try again once it settled");
    if (this.remaining(budget) < NATIVE_HARNESS_MS + NATIVE_REPLY_RESERVE_MS) return fail("unavailable", "too little of the request's time is left to hand the action over");
    return undefined;
  }

  private argsRefusal(input: NativeActionInput, row: Admitted): NativeFailure | undefined {
    const args = input.args as Record<string, unknown>;
    if (input.action === "setting-set" && !row.choices?.includes(args.value as string | boolean))
      return fail("bad-request", "the value is not one of the setting's choices");
    if (input.action === "checkpoint-restore") {
      const p = this.records.get(args.previewKey as string);
      const ok = p && p.action === AGENT_NATIVE_PREVIEW_ACTION && p.resourceId === input.resourceId && p.state.status === "preview" && p.state.restorable
        && p.expiresAt !== undefined && this.wall() < p.expiresAt;
      if (!ok) return fail("failed-precondition", "previewKey names no live, restorable preview of this checkpoint; preview it again");
    }
    return undefined;
  }

  private handOver(input: NativeActionInput, budget: NativeBudget, c: NativeCaller, coords: string): Promise<NativeAnswer<NativeActionOutput>> {
    const record: ActionRecord = {
      key: input.key, coords, caller: c.caller, envelope: c.envelopeId, action: input.action, resourceId: input.resourceId,
      state: { status: "applying" }, answered: false, settled: false,
    };
    this.records.set(input.key, record);
    this.slot = record;
    this.bump();
    const d = this.dispatcher!;
    const request: NativeActRequest = Object.freeze({
      action: input.action, kind: AGENT_NATIVE_ACTION_KINDS[input.action], resourceId: input.resourceId, args: structuredClone(input.args), key: input.key,
    });
    const settle = (o: NativeSettlement): void => this.settle(record, o);
    let call: Promise<NativeActResult>;
    try {
      call = d.act!(request, settle);
    } catch (e) {
      call = Promise.reject(e);
    }
    const bound = Math.min(NATIVE_HARNESS_MS, this.remaining(budget) - NATIVE_REPLY_RESERVE_MS);
    return new Promise((resolve) => {
      let replied = false;
      const reply = (): void => {
        if (replied) return;
        replied = true;
        clearTimeout(timer);
        resolve({ ok: true, data: this.output(record) });
      };
      const timer = setTimeout(() => {
        // The hand-over has no answer in time: unknown, and a later answer of the hand-over is ignored.
        // Only a settlement moves it on.
        record.answered = true;
        if (!record.settled) this.mark(record, { status: "unknown" });
        reply();
      }, Math.max(0, bound));
      timer.unref?.();
      const after = (step: () => void): void => {
        try {
          step();
        } catch {
          this.warn(`native-action ${record.action}: the connector's answer could not be applied`);
          if (!record.settled && !record.answered) { record.answered = true; this.mark(record, { status: "unknown" }); }
        }
        reply();
      };
      call.then((r) => after(() => this.took(record, r)), (e: unknown) => after(() => this.failed(record, e)));
    });
  }

  /** The connector's answer to the hand-over. It counts only before the bound passed. */
  private took(r: ActionRecord, result: NativeActResult): void {
    if (r.answered || r.settled) return;
    r.answered = true;
    const s = (result as { status?: unknown } | null | undefined)?.status;
    if (s === "applied") return this.end(r, { status: "applied" });
    if (s === "applying") return; // already applying
    if (s === "authorizing" && AGENT_NATIVE_SIGN_IN_ACTIONS.includes(r.action)) {
      const res = result as Extract<NativeActResult, { status: "authorizing" }>;
      const why = urlFault(res.url);
      const until = validMs(res.expiresAt);
      if (why || until === undefined) {
        this.warn(`native-action ${r.action}: the sign-in answer was refused: ${why ?? "its expiry is not a time"}`);
        return this.mark(r, { status: "unknown" });
      }
      const at = Math.min(until, this.wall() + AGENT_NATIVE_SIGN_IN_TTL_MS);
      if (at <= this.wall()) return this.mark(r, { status: "unknown" });
      r.expiresAt = at;
      this.mark(r, { status: "authorizing", url: res.url, expiresAt: iso(at) });
      this.expireAt(r, at);
      return;
    }
    if (s === "preview" && r.action === AGENT_NATIVE_PREVIEW_ACTION) {
      const res = result as Extract<NativeActResult, { status: "preview" }>;
      const until = res.expiresAt === undefined ? Infinity : validMs(res.expiresAt);
      const at = until === undefined ? undefined : Math.min(until, this.wall() + AGENT_NATIVE_PREVIEW_TTL_MS);
      const state = at === undefined || typeof res.restorable !== "boolean" ? undefined : {
        status: "preview" as const, restorable: res.restorable, expiresAt: iso(at),
        ...(res.filesAffected !== undefined ? { filesAffected: res.filesAffected } : {}), ...(res.reason !== undefined ? { reason: res.reason } : {}),
      };
      if (!state || !AGENT_CONTRACTS["native-action-state"].output.validate({ runtime: { id: "x", startedAt: 0 }, key: r.key, state })) {
        this.warn(`native-action ${r.action}: the preview answer breaks the state schema`);
        return this.mark(r, { status: "unknown" });
      }
      r.expiresAt = at;
      return this.end(r, state);
    }
    this.warn(`native-action ${r.action}: the connector's answer is not one this action takes`);
    this.mark(r, { status: "unknown" });
  }

  private failed(r: ActionRecord, e: unknown): void {
    if (r.answered || r.settled) return;
    r.answered = true;
    if (e instanceof NativeRefused && (AGENT_NATIVE_REFUSAL_CODES as readonly string[]).includes(e.code))
      return this.end(r, { status: "refused", code: e.code, reason: REFUSED_REASON });
    this.warn(`native-action ${r.action}: the harness failed`);
    this.mark(r, { status: "unknown" });
  }

  /** A sign-in link stops counting at its expiry, whether or not anyone reads it: the state becomes
   *  `unknown`, the link is dropped, and the counter moves. */
  private expireAt(r: ActionRecord, at: number): void {
    clearTimeout(r.expiry);
    r.expiry = setTimeout(() => {
      if (!r.settled && r.state.status === "authorizing") this.mark(r, { status: "unknown" });
    }, Math.max(0, at - this.wall()));
    r.expiry.unref?.();
  }

  /** A late native outcome. It ends the record and frees the slot, once. */
  private settle(r: ActionRecord, o: NativeSettlement): void {
    if (r.settled) return;
    if (o?.status === "applied") return this.end(r, { status: "applied" });
    if (o?.status === "refused" && (AGENT_NATIVE_REFUSAL_CODES as readonly string[]).includes(o.code))
      return this.end(r, { status: "refused", code: o.code, reason: REFUSED_REASON });
    this.warn(`native-action ${r.action}: a settlement that is neither applied nor a typed refusal was ignored`);
  }

  private mark(r: ActionRecord, state: NativeActionState): void {
    r.state = state;
    if (state.status !== "authorizing") { clearTimeout(r.expiry); r.expiry = undefined; }
    this.bump();
  }

  private end(r: ActionRecord, state: NativeActionState): void {
    r.settled = true;
    r.answered = true;
    if (state.status !== "preview") r.expiresAt = undefined;
    if (this.slot === r) this.slot = undefined;
    this.mark(r, state);
  }
}

/** The names reserved for Cotal's own MCP server. */
const RESERVED_MCP = /^cotal(?:-|$)/;

/** The one reason a refused state carries. The harness's own words stay with the connector, which
 *  may hold paths, accounts or secrets; the code says which kind of refusal it was. */
const REFUSED_REASON = "the harness refused the action and nothing changed";
const KIND_REFUSED = "a page of this kind broke the commit contract; this kind is refused until the agent restarts";
const NOOP = (): void => {};

/** The admission copy of a validated row: its offers and, for a setting, its choices, frozen. */
function admitted(row: NativeRow): Admitted {
  const offers = new Map<NativeActionName, { readonly locked: boolean; readonly reason?: string }>();
  for (const o of row.actions) offers.set(o.action, Object.freeze(o.availability === "locked" ? { locked: true, reason: o.reason } : { locked: false }));
  const choices = (row as { choices?: (string | boolean)[] }).choices;
  return Object.freeze({ offers, title: row.title, ...(choices ? { choices: Object.freeze([...choices]) } : {}) });
}

/** Why a sign-in link may not be shown, or undefined. It is the wire schema's own rule
 *  (`AGENT_NATIVE_SIGN_IN_URL_PATTERN`, at most 2048 bytes), so the agent never stores a link the
 *  schema would then refuse to send. */
export function urlFault(url: unknown): string | undefined {
  if (typeof url !== "string") return "it is not a string";
  if (utf8(url) > AGENT_NATIVE_URL_MAX_BYTES) return `it is over ${AGENT_NATIVE_URL_MAX_BYTES} bytes`;
  if (!SIGN_IN_URL.test(url)) return "it is not an https link with a plain host and no user info or fragment";
  try {
    if (new URL(url).protocol !== "https:") return "it is not https";
  } catch {
    return "it does not parse";
  }
  return undefined;
}

function withBound<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms)} ms`)), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
