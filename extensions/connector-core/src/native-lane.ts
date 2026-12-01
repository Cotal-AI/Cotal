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
 */
import { createHmac, randomBytes } from "node:crypto";
import {
  AGENT_CONTRACTS, AGENT_NATIVE_ACTION_KINDS, AGENT_NATIVE_CURSOR_TTL_MS, AGENT_NATIVE_KINDS, AGENT_NATIVE_PREVIEW_ACTION,
  AGENT_NATIVE_PREVIEW_TTL_MS, AGENT_NATIVE_RECORDS_MAX, AGENT_NATIVE_REFUSAL_CODES, AGENT_NATIVE_ROW_MAX_BYTES,
  AGENT_NATIVE_SIGN_IN_ACTIONS, AGENT_NATIVE_SIGN_IN_TTL_MS, AGENT_NATIVE_URL_MAX_BYTES, nativeRowDefect,
  type EpErrorCode, type NativeActionInput, type NativeActionName, type NativeActionOutput, type NativeActionState, type NativeCatalogItem,
  type NativeControlsInput, type NativeControlsOutput, type NativeKind, type NativeRefusalCode, type NativeRow, type NativeRuntime,
} from "@cotal-ai/core";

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
 *  `next` is the connector's position for the following page, absent on the last one. */
export interface NativeReadPage {
  readonly snapshot: string;
  readonly items: readonly NativeRow[];
  readonly next?: string;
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
  /** Why the connector serves no native controls now, or undefined while it does. */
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
/** Who asks and with which envelope: the lane refuses the agent itself and remembers envelope ids. */
export interface NativeCaller {
  readonly self: boolean;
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

interface Cursor { kind: NativeKind; resourceId?: string; limit: number; revision: string; snapshot: string; position: string; issuedAt: number }
interface KindView { revision: string; rows: Map<string, NativeRow> }
interface ActionRecord {
  readonly key: string;
  readonly coords: string;
  /** The envelope that bound the key: a second delivery of it reads the record's state. */
  readonly envelope: string;
  readonly action: NativeActionName;
  readonly resourceId: string;
  state: NativeActionState;
  /** Wall time a sign-in link or a preview stops counting, in ms. */
  expiresAt?: number;
  settled: boolean;
}

const fail = (code: EpErrorCode, message: string, outcome: NativeOutcome = "not-executed"): NativeFailure => ({ ok: false, code, outcome, message });
const iso = (ms: number): string => new Date(ms).toISOString();
const utf8 = (s: string): number => new TextEncoder().encode(s).length;
const keyOf = (n = 24): string => randomBytes(n).toString("base64url");

/** The native lane of one runtime. */
export class NativeLane {
  private readonly now: () => number;
  private readonly wall: () => number;
  private readonly salt = randomBytes(32);
  private seqValue = 0;
  private attached = 0;
  private authed = false;
  private dispatcher: NativeDispatcher | undefined;
  private watched: NativeDispatcher | undefined;
  private runtime: NativeRuntime | undefined;
  private readonly views = new Map<NativeKind, KindView>();
  private readonly cursors = new Map<string, Cursor>();
  private readonly records = new Map<string, ActionRecord>();
  private slot: ActionRecord | undefined;
  private readonly listeners = new Set<(seq: number) => void>();

  constructor(private readonly opts: NativeLaneOptions = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.wall = opts.wall ?? (() => Date.now());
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
   *  re-serve of the same runtime shows the same states. */
  attach(dispatcher: NativeDispatcher | undefined, authed: boolean, onSeq?: (seq: number) => void): () => void {
    this.attached++;
    this.dispatcher = dispatcher;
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
    };
  }

  /** A native change: every revision is stale and every cursor forgotten. */
  private changed(): void {
    this.views.clear();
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

  /** The refusals every command shares, in order: the agent itself, another runtime, nothing served,
   *  a stopping serve. */
  private gate(c: NativeCaller, runtimeId: string, what: string): NativeFailure | undefined {
    if (c.self) return fail("permission-denied", `an agent never ${what} its own native controls`);
    if (runtimeId !== c.runtimeId) return fail("failed-precondition", `runtime ${runtimeId} is not the one serving this request; read presence and ask the current runtime`);
    const d = this.dispatcher;
    if (!this.authed) return fail("unimplemented", "native controls are served only where the mesh authenticates the agent's owner");
    const cause = d?.unsupported?.();
    if (cause !== undefined) return fail("unimplemented", `this agent's connector serves no native controls now: ${cause}`);
    if (!this.flags().nativeControls) return fail("unimplemented", "this agent's connector serves no native controls");
    if (this.attached === 0) return fail("unavailable", "this agent is stopping");
    return undefined;
  }

  private revisionOf(kind: string, snapshot: string): string {
    return createHmac("sha256", this.salt).update(`${kind}\u0000${snapshot}`).digest("base64url").slice(0, 32);
  }

  private fault(why: string): NativeFailure {
    this.opts.warn?.(`native-controls: the connector's read was refused: ${why}`);
    return fail("internal", `the connector's read broke the native controls contract: ${why}`);
  }

  /** `native-controls`. */
  async read(input: NativeControlsInput, budget: NativeBudget, c: NativeCaller): Promise<NativeAnswer<NativeControlsOutput>> {
    const early = this.gate(c, input.runtimeId, "reads");
    if (early) return early;
    const d = this.dispatcher!;
    const runtime = this.runtime ?? { id: c.runtimeId, startedAt: 0 };
    if (input.kind === "catalog") {
      const items: NativeCatalogItem[] = AGENT_NATIVE_KINDS.filter((k) => d.kinds.has(k)).map((kind) => ({ kind, writable: this.writable(kind) }));
      return { ok: true, data: { runtime, kind: "catalog", revision: this.revisionOf("catalog", JSON.stringify(items)), items } };
    }
    const kind = input.kind;
    if (!d.kinds.has(kind)) return fail("unimplemented", `this agent's connector does not read ${kind}`);
    const resourceId = "resourceId" in input ? input.resourceId : undefined;
    if (resourceId !== undefined && !this.views.get("sessions")?.rows.has(resourceId))
      return fail("not-found", "the latest sessions view has no such session; read sessions again");
    let position: string | undefined;
    let limit = input.limit ?? 20;
    let held: Cursor | undefined;
    if (input.cursor !== undefined) {
      held = this.cursors.get(input.cursor);
      if (!held || this.wall() - held.issuedAt > AGENT_NATIVE_CURSOR_TTL_MS) {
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
    let page: NativeReadPage;
    try {
      page = await withBound(d.read({ kind, ...(resourceId ? { resourceId } : {}), ...(position !== undefined ? { position } : {}), limit }), bound);
    } catch (e) {
      return fail("unavailable", `the harness did not answer the read: ${String((e as Error)?.message ?? e)}`);
    }
    const why = this.pageFault(kind, page, limit);
    if (why) return this.fault(why);
    if (held && page.snapshot !== held.snapshot) return fail("failed-precondition", "the view changed since the first page; read from the first page");
    if (this.attached === 0) return fail("unavailable", "this agent is stopping");
    const revision = this.revisionOf(`${kind}\u0000${resourceId ?? ""}`, page.snapshot);
    const out = { runtime, kind, revision, items: [...page.items], ...(page.next !== undefined ? { nextCursor: this.mintCursor({ kind, resourceId, limit, revision, snapshot: page.snapshot, position: page.next }) } : {}) } as NativeControlsOutput;
    if (!AGENT_CONTRACTS["native-controls"].output.validate(out)) return this.fault("the page does not match the row schema of its kind");
    if (c.fits && !c.fits(out)) return fail("resource-exhausted", "the page does not fit one reply; read it with a smaller limit");
    if (kind !== "history") this.remember(kind, revision, page.items, held === undefined);
    return { ok: true, data: out };
  }

  /** A kind is writable when the connector carries out at least one of its actions other than the
   *  read-only checkpoint preview. */
  private writable(kind: NativeKind): boolean {
    const d = this.dispatcher;
    if (typeof d?.act !== "function") return false;
    return [...(d.actions ?? [])].some((a) => AGENT_NATIVE_ACTION_KINDS[a] === kind && a !== AGENT_NATIVE_PREVIEW_ACTION);
  }

  private pageFault(kind: NativeKind, page: NativeReadPage, limit: number): string | undefined {
    if (typeof page !== "object" || page === null || !Array.isArray(page.items)) return "the page is not an object with items";
    if (typeof page.snapshot !== "string" || page.snapshot.length === 0) return "the page names no snapshot";
    if (page.next !== undefined && (typeof page.next !== "string" || page.next.length === 0)) return "the page's next position is not a string";
    if (page.items.length > limit) return `the page carries ${page.items.length} rows, over the limit ${limit}`;
    const ids = new Set<string>();
    for (const row of page.items) {
      const id = (row as { id?: unknown })?.id;
      if (typeof id === "string" && ids.has(id)) return `row ${id} is listed twice`;
      if (typeof id === "string") ids.add(id);
      const defect = nativeRowDefect(kind, row);
      if (defect) return defect;
      for (const o of row.actions) if (!this.dispatcher?.actions?.has(o.action)) return `a row offers ${o.action}, which the connector does not declare`;
      if (utf8(JSON.stringify(row)) > AGENT_NATIVE_ROW_MAX_BYTES) return `row ${row.id} is over ${AGENT_NATIVE_ROW_MAX_BYTES} bytes`;
    }
    return undefined;
  }

  private mintCursor(c: Omit<Cursor, "issuedAt">): string {
    const token = keyOf(24);
    this.cursors.set(token, { ...c, issuedAt: this.wall() });
    while (this.cursors.size > NATIVE_CURSORS_MAX) this.cursors.delete(this.cursors.keys().next().value!);
    return token;
  }

  /** Keep the ids and offers of the latest revision of a kind, for admission. A first page starts the
   *  view; a later page adds to it only while it is still the latest. */
  private remember(kind: NativeKind, revision: string, rows: readonly NativeRow[], first: boolean): void {
    let view = this.views.get(kind);
    if (!view || view.revision !== revision) {
      if (!first) return;
      view = { revision, rows: new Map() };
      this.views.set(kind, view);
    }
    for (const row of rows) {
      view.rows.delete(row.id);
      view.rows.set(row.id, row);
    }
    while (view.rows.size > NATIVE_ROWS_KEPT) view.rows.delete(view.rows.keys().next().value!);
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
    this.expire(r);
    return { runtime: this.runtime ?? { id: "unbound", startedAt: 0 }, key: r.key, state: r.state };
  }

  /** A sign-in link past its expiry is gone: its state reads `unknown` until the harness settles. */
  private expire(r: ActionRecord): void {
    if (r.state.status === "authorizing" && r.expiresAt !== undefined && this.wall() >= r.expiresAt) {
      r.state = { status: "unknown" };
      this.bump();
    }
  }

  /** `native-action`. */
  async act(input: NativeActionInput, budget: NativeBudget, c: NativeCaller): Promise<NativeAnswer<NativeActionOutput>> {
    const early = this.gate(c, input.runtimeId, "acts on");
    if (early) return early;
    const coords = JSON.stringify([input.action, input.resourceId, input.revision, input.args]);
    const held = this.records.get(input.key);
    if (held) {
      if (held.coords !== coords) return fail("bad-request", "this key names an earlier action with other coordinates");
      if (held.envelope === c.envelopeId) return { ok: true, data: this.output(held) };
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
    if (!view || view.revision !== input.revision) return fail("failed-precondition", `revision ${input.revision} is not the latest view of ${kind}; read it again`);
    const row = view.rows.get(input.resourceId);
    if (!row) return fail("not-found", `the latest view of ${kind} has no row ${input.resourceId}`);
    const offer = row.actions.find((o) => o.action === input.action);
    if (!offer) return fail("failed-precondition", `row ${input.resourceId} does not offer ${input.action}`);
    if (offer.availability === "locked") return fail("failed-precondition", `${input.action} is locked on this row: ${offer.reason}`);
    const args = this.argsRefusal(input, row);
    if (args) return args;
    if (this.slot) return fail("unavailable", "another native action is still with the harness; read its state and try again once it settled");
    if (this.remaining(budget) < NATIVE_HARNESS_MS + NATIVE_REPLY_RESERVE_MS) return fail("unavailable", "too little of the request's time is left to hand the action over");
    return undefined;
  }

  private argsRefusal(input: NativeActionInput, row: NativeRow): NativeFailure | undefined {
    const args = input.args as Record<string, unknown>;
    if (input.action === "setting-set") {
      const s = row as Extract<NativeRow, { setting: string }>;
      if (!s.choices || !(s.choices as unknown[]).includes(args.value)) return fail("bad-request", "the value is not one of the setting's choices");
    }
    if (input.action === "checkpoint-restore") {
      const p = this.records.get(args.previewKey as string);
      const ok = p && p.action === AGENT_NATIVE_PREVIEW_ACTION && p.resourceId === input.resourceId && p.state.status === "preview" && p.state.restorable
        && p.expiresAt !== undefined && this.wall() < p.expiresAt;
      if (!ok) return fail("failed-precondition", "previewKey names no live, restorable preview of this checkpoint; preview it again");
    }
    return undefined;
  }

  private handOver(input: NativeActionInput, budget: NativeBudget, c: NativeCaller, coords: string): Promise<NativeAnswer<NativeActionOutput>> {
    const record: ActionRecord = { key: input.key, coords, envelope: c.envelopeId, action: input.action, resourceId: input.resourceId, state: { status: "applying" }, settled: false };
    this.records.set(input.key, record);
    this.slot = record;
    this.bump();
    const d = this.dispatcher!;
    const request: NativeActRequest = { action: input.action, kind: AGENT_NATIVE_ACTION_KINDS[input.action], resourceId: input.resourceId, args: input.args, key: input.key };
    const settle = (o: NativeSettlement): void => this.settle(record, o);
    let call: Promise<NativeActResult>;
    try {
      call = d.act!(request, settle);
    } catch (e) {
      call = Promise.reject(e);
    }
    const bound = Math.min(NATIVE_HARNESS_MS, this.remaining(budget) - NATIVE_REPLY_RESERVE_MS);
    return new Promise((resolve) => {
      let answered = false;
      const answer = (): void => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        resolve({ ok: true, data: this.output(record) });
      };
      const timer = setTimeout(() => {
        if (!record.settled && record.state.status === "applying") { record.state = { status: "unknown" }; this.bump(); }
        answer();
      }, Math.max(0, bound));
      timer.unref?.();
      call.then((r) => { this.took(record, r); answer(); }, (e: unknown) => { this.failed(record, e); answer(); });
    });
  }

  /** The connector's answer to the hand-over. */
  private took(r: ActionRecord, result: NativeActResult): void {
    if (r.settled) return;
    const s = result?.status;
    if (s === "applied") return this.end(r, { status: "applied" });
    if (s === "applying") return void (r.state.status !== "applying" && this.mark(r, { status: "applying" }));
    if (s === "authorizing" && AGENT_NATIVE_SIGN_IN_ACTIONS.includes(r.action)) {
      const why = urlFault(result.url);
      if (why) {
        this.opts.warn?.(`native-action ${r.action}: the sign-in link was refused: ${why}`);
        return this.mark(r, { status: "unknown" });
      }
      const at = Math.min(result.expiresAt, this.wall() + AGENT_NATIVE_SIGN_IN_TTL_MS);
      r.expiresAt = at;
      return this.mark(r, { status: "authorizing", url: result.url, expiresAt: iso(at) });
    }
    if (s === "preview" && r.action === AGENT_NATIVE_PREVIEW_ACTION) {
      const at = Math.min(result.expiresAt ?? Infinity, this.wall() + AGENT_NATIVE_PREVIEW_TTL_MS);
      r.expiresAt = at;
      const state: NativeActionState = { status: "preview", restorable: result.restorable === true, expiresAt: iso(at),
        ...(result.filesAffected !== undefined ? { filesAffected: result.filesAffected } : {}), ...(result.reason !== undefined ? { reason: result.reason } : {}) };
      if (!AGENT_CONTRACTS["native-action-state"].output.validate({ runtime: { id: "x", startedAt: 0 }, key: r.key, state })) {
        this.opts.warn?.(`native-action ${r.action}: the preview breaks the state schema`);
        return this.mark(r, { status: "unknown" });
      }
      return this.end(r, state);
    }
    this.opts.warn?.(`native-action ${r.action}: the connector answered ${String(s)}, which this action cannot answer`);
    this.mark(r, { status: "unknown" });
  }

  private failed(r: ActionRecord, e: unknown): void {
    if (r.settled) return;
    if (e instanceof NativeRefused && (AGENT_NATIVE_REFUSAL_CODES as readonly string[]).includes(e.code))
      return this.end(r, { status: "refused", code: e.code, reason: reasonOf(e.message) });
    this.opts.warn?.(`native-action ${r.action}: the harness failed: ${String((e as Error)?.message ?? e)}`);
    this.mark(r, { status: "unknown" });
  }

  /** A late native outcome. It ends the record and frees the slot, once. */
  private settle(r: ActionRecord, o: NativeSettlement): void {
    if (r.settled) return;
    if (o?.status === "applied") return this.end(r, { status: "applied" });
    if (o?.status === "refused" && (AGENT_NATIVE_REFUSAL_CODES as readonly string[]).includes(o.code))
      return this.end(r, { status: "refused", code: o.code, reason: reasonOf(o.reason) });
    this.opts.warn?.(`native-action ${r.action}: a settlement that is neither applied nor a typed refusal was ignored`);
  }

  private mark(r: ActionRecord, state: NativeActionState): void {
    r.state = state;
    this.bump();
  }

  private end(r: ActionRecord, state: NativeActionState): void {
    r.settled = true;
    r.state = state;
    if (state.status !== "preview") r.expiresAt = undefined;
    if (this.slot === r) this.slot = undefined;
    this.bump();
  }
}

/** Why a sign-in link may not be shown, or undefined: an HTTPS URL of at most 2048 bytes with no
 *  user info and no fragment. */
export function urlFault(url: unknown): string | undefined {
  if (typeof url !== "string") return "it is not a string";
  if (utf8(url) > AGENT_NATIVE_URL_MAX_BYTES) return `it is over ${AGENT_NATIVE_URL_MAX_BYTES} bytes`;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "it does not parse";
  }
  if (u.protocol !== "https:") return "it is not https";
  if (u.username || u.password) return "it carries user info";
  if (u.hash || url.includes("#")) return "it carries a fragment";
  if (/[\s\p{C}]/u.test(url)) return "it carries white space or a control character";
  return undefined;
}

/** One line of at most 240 code points, the reason a refused state carries. */
function reasonOf(message: string): string {
  const line = String(message ?? "").replace(/[\p{C}\u2028\u2029]+/gu, " ").trim();
  const points = Array.from(line.length ? line : "the harness refused the action");
  return points.length > 240 ? points.slice(0, 239).join("") + "\u2026" : points.join("");
}

function withBound<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer within ${Math.round(ms)} ms`)), ms);
    t.unref?.();
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
