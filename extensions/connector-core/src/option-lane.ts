/**
 * The option lane: a harness's session settings as `options` reads them and `set-option` writes
 * them. This module holds the rules and the state; the agent endpoint wires it to the handlers.
 *
 * The connector is the single authority on what the settings are: the lane keeps no copy of them.
 * Every `options` reply is a fresh connector read. The lane adds only what it alone knows: its
 * outstanding writes, as `unsettled` on a listed option or `unlisted` for one the read no longer
 * shows, and the `seq` it samples with them. `seq` rises when the connector reports a change it made
 * visible to reads and whenever a write record starts or ends, so presence's `options.seq` tells a
 * client to read again.
 *
 * Reads and writes take turns in one FIFO lane, shared with `set-model`: one operation at a time. A
 * write leaves the lane at its 10 s bound with its record kept; a read at its own bound. The
 * connector checks the option, the value and the lock against its own state at the moment it sends,
 * and refuses with a typed {@link OptionRefused} when it sends nothing. A record ends only on its own
 * write's late answer.
 */
import { EpEnvelopeError, type EpErrorCode } from "@cotal-ai/core";

/** How long a write's native call may take before it leaves the lane as unknown. */
export const OPTION_WRITE_MS = 10_000;
/** The longest a dispatcher read may take. */
export const OPTION_READ_MS = 5_000;
/** The part of the caller's budget the lane leaves for the reply. */
export const OPTION_REPLY_RESERVE_MS = 1_000;
/** The caller's budget a write needs to be admitted or taken: its bound plus the reply reserve. */
export const OPTION_WRITE_MIN_BUDGET_MS = OPTION_WRITE_MS + OPTION_REPLY_RESERVE_MS;
/** The detail kind of a write refused because an attempt on its option is outstanding. */
export const OPTION_UNSETTLED_DETAIL = "ai.cotal.agent.option-unsettled";
export const OPTIONS_MAX = 16;
export const CHOICES_MAX = 16;
/** How many write records (reserved, active or unsettled) the lane holds at once. */
export const OPTION_RECORDS_MAX = 16;

export type OptionValue = string | boolean;
interface OptionBase {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly applies: "now" | "next-turn";
  readonly locked?: string;
}
export interface SelectOption extends OptionBase {
  readonly type: "select";
  readonly value: string;
  readonly pending?: string;
  readonly unsettled?: string;
  readonly choices: readonly { readonly value: string; readonly name: string; readonly description?: string }[];
}
export interface BooleanOption extends OptionBase {
  readonly type: "boolean";
  readonly value: boolean;
  readonly pending?: boolean;
  readonly unsettled?: boolean;
}
export type SessionOption = SelectOption | BooleanOption;
/** An outstanding write on an option the connector's read does not list. */
export interface UnlistedAttempt {
  readonly id: string;
  readonly value: OptionValue;
}

export interface OptionRuntime {
  readonly id: string;
  readonly startedAt: number;
}
export type OptionsOutput =
  | { readonly supported: false; readonly runtime: OptionRuntime; readonly seq: number; readonly unlisted?: readonly UnlistedAttempt[] }
  | { readonly supported: true; readonly runtime: OptionRuntime; readonly seq: number; readonly options: readonly SessionOption[]; readonly unlisted?: readonly UnlistedAttempt[] };
export interface SetOptionOutput {
  readonly runtime: OptionRuntime;
  readonly seq: number;
  readonly written: string;
  readonly options: readonly SessionOption[];
  readonly unlisted?: readonly UnlistedAttempt[];
}

/** A proof that a write had no effect: the connector sent nothing, or the harness refused it. */
export class OptionRefused extends Error {
  override readonly name = "OptionRefused";
  constructor(message: string, readonly code: "failed-precondition" | "bad-request" | "not-found" | "unavailable" = "failed-precondition") {
    super(message);
  }
}

/** A dispatcher read: the connector's settings as reads see them now. */
export type OptionRead = { readonly supported: false } | { readonly supported: true; readonly options: readonly SessionOption[] };

/** What a connector provides to serve `options` and `set-option`. */
export interface OptionDispatcher {
  /** Read the harness's settings now. Carries no `unsettled`: the lane writes that. */
  options?(): Promise<OptionRead>;
  /** Write one setting. At the moment it sends, the connector checks against its own state that
   *  the option exists, the value fits its type and choices, and it is not locked; when one fails
   *  it sends nothing and rejects with {@link OptionRefused}. Resolves once the harness confirmed
   *  the write; rejects with {@link OptionRefused} when the harness proved it did not apply it, and
   *  with any other error when the outcome is unknown. */
  setOption?(id: string, value: OptionValue): Promise<void>;
  /** Called once when the lane opens: the connector calls `changed` after each change to the
   *  settings that a read would show, so the lane moves `seq` and presence. */
  watchOptions?(changed: () => void): void;
  /** Why the connector serves no settings now, or undefined while it does. */
  unsupported?(): string | undefined;
}

export interface OptionUnsettledDetail {
  readonly kind: typeof OPTION_UNSETTLED_DETAIL;
  readonly id: string;
  /** The value of the outstanding attempt, never the refused request's. */
  readonly value: OptionValue;
}
export type OptionOutcome = "not-executed" | "unknown" | "executed";
export type OptionFailure = { readonly ok: false; readonly code: EpErrorCode; readonly outcome: OptionOutcome; readonly message: string; readonly detail?: OptionUnsettledDetail };
export type OptionAnswer<T> = { readonly ok: true; readonly data: T } | OptionFailure;

export interface OptionBudget {
  readonly deadlineMs: number;
  readonly receivedAt: number;
}

export interface OptionLaneOptions {
  /** The runtime the lane's replies name. When absent, the first request that reaches the lane binds
   *  it with {@link OptionLane.bindRuntime}; a runtime-scoped lane never sees another. */
  readonly runtime?: OptionRuntime;
  /** The monotonic clock. Defaults to `performance.now()`. */
  readonly now?: () => number;
  /** Told why a read was refused as a connector fault, and about late write answers. */
  readonly warn?: (message: string) => void;
  /** Told each time `seq` moves, for presence's `options.seq`. */
  readonly onSeq?: (seq: number) => void;
}

/** The presence flags, and why a flag is false. `setOption` needs `options` and `watchOptions`: a
 *  write's record is shown on reads, and a change the write made must move `seq`. */
export function optionFlags(d: OptionDispatcher | undefined): { options: boolean; setOption: boolean; fault?: string } {
  const now = d !== undefined && d.unsupported?.() === undefined;
  const options = now && typeof d!.options === "function";
  const wantsWrite = d !== undefined && typeof d.setOption === "function";
  const setOption = options && wantsWrite && typeof d!.watchOptions === "function";
  const fault = wantsWrite && (typeof d!.options !== "function" || typeof d!.watchOptions !== "function")
    ? "the connector offers setOption without options and watchOptions, so set-option is not served"
    : undefined;
  return { options, setOption, ...(fault ? { fault } : {}) };
}

// ── shape ──

const ID = /^[a-z0-9-]{1,64}$/;
const text = (n: number) => new RegExp(`^[^\\p{Cc}\\p{Cs}\\p{Co}\\p{Cn}\\u2028\\u2029]{1,${n}}$`, "u");
const NAME = text(80);
const LONG = text(200);
const TOKEN = /^[^\s\p{C}]{1,64}$/u;
const REVERSE_DNS = /^[a-z0-9-]{1,63}\.[a-z0-9.-]{1,63}$/;
const SELECT_KEYS = new Set(["id", "name", "description", "category", "type", "applies", "value", "pending", "choices", "locked"]);
const BOOLEAN_KEYS = new Set(["id", "name", "description", "category", "type", "applies", "value", "pending", "locked"]);
const CHOICE_KEYS = new Set(["value", "name", "description"]);

/** Why one option from a connector read breaks the shape, or undefined. `unsettled` is the lane's
 *  to write, so a read carrying it is a fault. */
export function optionFault(o: unknown): string | undefined {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return "an option is not an object";
  const r = o as Record<string, unknown>;
  const at = typeof r.id === "string" ? `option ${JSON.stringify(r.id)}` : "an option";
  if (typeof r.id !== "string" || !ID.test(r.id)) return `${at}: id does not match ${ID.source}`;
  const keys = r.type === "select" ? SELECT_KEYS : r.type === "boolean" ? BOOLEAN_KEYS : undefined;
  if (!keys) return `${at}: type is neither select nor boolean`;
  const extra = Object.keys(r).find((k) => !keys.has(k));
  if (extra !== undefined) return `${at}: ${extra === "unsettled" ? "unsettled is the lane's to write" : `unknown field ${extra}`}`;
  if (typeof r.name !== "string" || !NAME.test(r.name)) return `${at}: name is not one line of 1 to 80 code points`;
  for (const f of ["description", "locked"] as const)
    if (r[f] !== undefined && (typeof r[f] !== "string" || !LONG.test(r[f] as string))) return `${at}: ${f} is not one line of 1 to 200 code points`;
  if (r.category !== undefined && (typeof r.category !== "string" || (r.category !== "mode" && !(r.category.length <= 64 && REVERSE_DNS.test(r.category)))))
    return `${at}: category is neither mode nor a name in the Cotal namespace grammar`;
  if (r.applies !== "now" && r.applies !== "next-turn") return `${at}: applies is neither now nor next-turn`;
  if (r.applies === "now" && r.pending !== undefined) return `${at}: pending with applies now`;
  const valueOk = (v: unknown) => (r.type === "select" ? typeof v === "string" && TOKEN.test(v) : typeof v === "boolean");
  if (!valueOk(r.value)) return `${at}: value is not a ${r.type === "select" ? "token" : "boolean"}`;
  if (r.pending !== undefined && !valueOk(r.pending)) return `${at}: pending is not a ${r.type === "select" ? "token" : "boolean"}`;
  if (r.type === "select") {
    if (!Array.isArray(r.choices) || r.choices.length < 1 || r.choices.length > CHOICES_MAX) return `${at}: choices is not 1 to ${CHOICES_MAX} entries`;
    const seen = new Set<string>();
    for (const c of r.choices as unknown[]) {
      if (typeof c !== "object" || c === null || Array.isArray(c)) return `${at}: a choice is not an object`;
      const cr = c as Record<string, unknown>;
      const cx = Object.keys(cr).find((k) => !CHOICE_KEYS.has(k));
      if (cx !== undefined) return `${at}: a choice has unknown field ${cx}`;
      if (typeof cr.value !== "string" || !TOKEN.test(cr.value)) return `${at}: a choice value is not a token`;
      if (typeof cr.name !== "string" || !NAME.test(cr.name)) return `${at}: choice ${JSON.stringify(cr.value)} name is not one line of 1 to 80 code points`;
      if (cr.description !== undefined && (typeof cr.description !== "string" || !LONG.test(cr.description))) return `${at}: choice ${JSON.stringify(cr.value)} description is not one line of 1 to 200 code points`;
      if (seen.has(cr.value)) return `${at}: choice value ${JSON.stringify(cr.value)} repeats`;
      seen.add(cr.value);
    }
  }
  return undefined;
}

/** Why a read's list breaks the shape or the rules the schema cannot say, or undefined. */
export function listFault(list: unknown): string | undefined {
  if (!Array.isArray(list)) return "the list is not an array";
  if (list.length > OPTIONS_MAX) return `the list has ${list.length} options, over ${OPTIONS_MAX}`;
  const ids = new Set<string>();
  for (const o of list) {
    const f = optionFault(o);
    if (f) return f;
    const id = (o as SessionOption).id;
    if (ids.has(id)) return `option id ${JSON.stringify(id)} repeats`;
    ids.add(id);
  }
  return undefined;
}

// ── the lane ──

interface WriteRecord {
  readonly id: string;
  readonly value: OptionValue;
  phase: "reserved" | "active" | "unsettled";
}
interface Job {
  readonly kind: "read" | "write" | "model";
  readonly budget: OptionBudget;
  /** Start the operation; it calls `release` when it leaves the lane. */
  readonly start: (release: () => void) => void;
  /** Refuse it without starting: its budget ran out while it waited, or the lane closed. */
  readonly refuse: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

const fail = (code: EpErrorCode, message: string, outcome: OptionOutcome = "not-executed", detail?: OptionUnsettledDetail): OptionFailure =>
  ({ ok: false, code, outcome, message, ...(detail ? { detail } : {}) });

/** The option lane of one runtime. */
export class OptionLane {
  private readonly now: () => number;
  private seqValue = 0;
  private readonly records = new Map<string, WriteRecord>();
  private readonly fifo: Job[] = [];
  private busy = false;
  private attached = 0;
  /** The dispatcher whose `watchOptions` the lane registered with, so a re-serve that wraps the
   *  harness afresh registers again. */
  private watched: OptionDispatcher | undefined;
  private watching = false;
  private runtime: OptionRuntime | undefined;
  /** The connector the latest serve attached with. One serve of a runtime runs at a time (SPEC 13.21),
   *  so the latest is the live one; a serve that is still draining keeps its handlers on this lane. */
  private dispatcher: OptionDispatcher | undefined;
  private readonly seqListeners = new Set<(seq: number) => void>();

  constructor(private readonly opts: OptionLaneOptions) {
    this.now = opts.now ?? (() => performance.now());
    this.runtime = opts.runtime;
  }

  /** Name the runtime the replies carry, once: the process runtime of the first request served. */
  bindRuntime(runtime: OptionRuntime): void {
    this.runtime ??= { id: runtime.id, startedAt: runtime.startedAt };
  }

  /** The `seq` presence shows now. */
  get seq(): number {
    return this.seqValue;
  }

  /** Whether a serve is attached: the fence a write checks before it reaches the harness. */
  get open(): boolean {
    return this.attached > 0;
  }

  /** The presence flags. */
  flags(): { options: boolean; setOption: boolean } {
    const { options, setOption } = optionFlags(this.dispatcher);
    return { options, setOption };
  }

  /** A serve attaches before it subscribes, with its own connector (undefined when it serves no
   *  settings) and a listener for `seq`, and calls the returned detach when its close starts. While
   *  nothing is attached the lane admits nothing and refuses what waits; the writes still outstanding
   *  keep their records, so a re-serve of the same runtime shows them. */
  attach(dispatcher: OptionDispatcher | undefined, onSeq?: (seq: number) => void): () => void {
    this.attached++;
    this.dispatcher = dispatcher;
    if (onSeq) this.seqListeners.add(onSeq);
    const d = this.dispatcher;
    if (!this.watching || this.watched !== d) {
      this.watching = true;
      this.watched = d;
      const f = optionFlags(d);
      if (f.fault) this.opts.warn?.(f.fault);
      d?.watchOptions?.(() => this.bump());
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.attached--;
      if (onSeq) this.seqListeners.delete(onSeq);
      if (this.attached === 0) for (const j of this.fifo.splice(0)) { clearTimeout(j.timer); j.refuse(); }
    };
  }

  private bump(): void {
    this.seqValue++;
    this.opts.onSeq?.(this.seqValue);
    for (const f of this.seqListeners) f(this.seqValue);
  }

  private remaining(b: OptionBudget): number {
    return b.deadlineMs - (this.now() - b.receivedAt);
  }

  /** Queue a job; it is refused when its budget falls under `need` before its turn. */
  private enqueue(job: Job, need: number): void {
    job.timer = setTimeout(() => {
      const i = this.fifo.indexOf(job);
      if (i < 0) return;
      this.fifo.splice(i, 1);
      job.refuse();
    }, Math.max(0, this.remaining(job.budget) - need));
    job.timer.unref?.();
    this.fifo.push(job);
    this.next();
  }

  private next(): void {
    while (!this.busy && this.fifo.length > 0) {
      const job = this.fifo.shift()!;
      clearTimeout(job.timer);
      const need = job.kind === "write" ? OPTION_WRITE_MIN_BUDGET_MS : job.kind === "read" ? OPTION_REPLY_RESERVE_MS : 0;
      if (job.kind !== "model" && this.remaining(job.budget) < need) { job.refuse(); continue; }
      this.busy = true;
      let released = false;
      job.start(() => {
        if (released) return;
        released = true;
        this.busy = false;
        this.next();
      });
    }
  }

  /** Run `fn` as one operation in the lane, as `set-model` does: in FIFO order with reads and
   *  writes, with no deadline of its own. */
  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.fifo.push({
        kind: "model", budget: { deadlineMs: Number.MAX_SAFE_INTEGER, receivedAt: this.now() },
        start: (release) => { fn().then(resolve, reject).finally(release); },
        refuse: () => reject(new EpEnvelopeError("unavailable", "this agent is stopping", undefined, "not-executed")),
      });
      this.next();
    });
  }

  /** The lane's overlay on a connector read, sampled together with `seq` in one step. */
  private sample(): { seq: number; unsettled: Map<string, OptionValue> } {
    const unsettled = new Map<string, OptionValue>();
    for (const r of this.records.values()) if (r.phase === "unsettled") unsettled.set(r.id, r.value);
    return { seq: this.seqValue, unsettled };
  }

  private overlay(read: OptionRead, s: { seq: number; unsettled: Map<string, OptionValue> }): OptionsOutput {
    const listed = new Set<string>();
    const options = read.supported
      ? read.options.map((o) => {
          listed.add(o.id);
          const u = s.unsettled.get(o.id);
          return u === undefined || typeof u !== typeof o.value ? o : ({ ...o, unsettled: u } as SessionOption);
        })
      : [];
    const unlisted = [...s.unsettled].filter(([id]) => !listed.has(id)).map(([id, value]) => ({ id, value }));
    const base = { runtime: this.runtime ?? { id: "unbound", startedAt: 0 }, seq: s.seq, ...(unlisted.length ? { unlisted } : {}) };
    return read.supported ? { supported: true, ...base, options } : { supported: false, ...base };
  }

  /** One dispatcher read with its bound; a connector fault is `internal`. */
  private async readOnce(bound: number): Promise<OptionAnswer<OptionsOutput>> {
    const d = this.dispatcher!;
    if (bound <= 0) return fail("unavailable", "too little of the request's time is left to read the settings");
    const s = this.sample();
    let read: OptionRead;
    try {
      read = await withBound(d.options!(), bound);
    } catch (e) {
      return fail("unavailable", `the harness did not answer the read: ${String((e as Error)?.message ?? e)}`);
    }
    if (typeof read !== "object" || read === null || (read.supported !== true && read.supported !== false))
      return this.fault("the read is neither supported nor unsupported");
    if (read.supported) {
      const f = listFault(read.options);
      if (f) return this.fault(f);
    }
    return { ok: true, data: this.overlay(read, s) };
  }

  private fault(why: string): OptionFailure {
    this.opts.warn?.(`options: the connector's read was refused: ${why}`);
    return fail("internal", `the connector's read broke the settings contract: ${why}`);
  }

  private refusalBefore(self: boolean | undefined, what: string): OptionFailure | undefined {
    if (self) return fail("permission-denied", `an agent never ${what} its own settings`);
    const d = this.dispatcher;
    const cause = d?.unsupported?.();
    if (cause !== undefined) return fail("unimplemented", `this agent's connector cannot read or write its settings now: ${cause}`);
    if (d === undefined || typeof d.options !== "function") return fail("unimplemented", "this agent's connector does not serve settings");
    if (this.attached === 0) return fail("unavailable", "this agent is stopping");
    return undefined;
  }

  /** `options`: steps 1 to 3, then a read in its turn. */
  options(budget: OptionBudget, self?: boolean): Promise<OptionAnswer<OptionsOutput>> {
    const early = this.refusalBefore(self, "reads");
    if (early) return Promise.resolve(early);
    if (this.remaining(budget) - OPTION_REPLY_RESERVE_MS <= 0) return Promise.resolve(fail("unavailable", "too little of the request's time is left to read the settings"));
    return new Promise((resolve) => {
      this.enqueue({
        kind: "read", budget,
        start: (release) => {
          const bound = Math.min(OPTION_READ_MS, this.remaining(budget) - OPTION_REPLY_RESERVE_MS);
          void this.readOnce(bound).then((a) => { release(); resolve(a); });
        },
        refuse: () => resolve(fail("unavailable", "the settings were not read in time")),
      }, OPTION_REPLY_RESERVE_MS);
    });
  }

  /** `set-option`: admission in order, a reserved record, then the write in its turn. */
  setOption(id: string, value: OptionValue, budget: OptionBudget, self?: boolean): Promise<OptionAnswer<SetOptionOutput>> {
    const early = this.refusalBefore(self, "writes");
    if (early) return Promise.resolve(early);
    const d = this.dispatcher!;
    if (!optionFlags(d).setOption) return Promise.resolve(fail("unimplemented", "this agent's connector reads its settings but does not write them"));
    const held = this.records.get(id);
    if (held) return Promise.resolve(fail("failed-precondition", "an earlier write to this option is not settled yet", "not-executed", { kind: OPTION_UNSETTLED_DETAIL, id, value: held.value }));
    if (this.records.size >= OPTION_RECORDS_MAX) return Promise.resolve(fail("resource-exhausted", `this agent holds ${OPTION_RECORDS_MAX} unsettled writes`));
    if (this.remaining(budget) < OPTION_WRITE_MIN_BUDGET_MS) return Promise.resolve(fail("unavailable", "too little of the request's time is left to write the setting"));
    const record: WriteRecord = { id, value, phase: "reserved" };
    this.records.set(id, record);
    return new Promise((resolve) => {
      const drop = () => { if (this.records.get(id) === record) { this.records.delete(id); } };
      this.enqueue({
        kind: "write", budget,
        start: (release) => this.take(record, budget, release, resolve),
        refuse: () => { drop(); resolve(fail("unavailable", "the write did not get its turn in time")); },
      }, OPTION_WRITE_MIN_BUDGET_MS);
    });
  }

  private take(record: WriteRecord, budget: OptionBudget, release: () => void, resolve: (a: OptionAnswer<SetOptionOutput>) => void): void {
    const d = this.dispatcher!;
    // A write whose turn comes after the last serve began to stop never reaches the harness.
    if (!this.open) {
      if (this.records.get(record.id) === record) this.records.delete(record.id);
      release();
      resolve(fail("unavailable", "this agent is stopping"));
      return;
    }
    record.phase = "active";
    let replied = false;
    const end = () => { if (this.records.get(record.id) === record) { this.records.delete(record.id); this.bump(); } };
    const leaveUnknown = (why: string) => {
      if (replied) return;
      replied = true;
      if (record.phase === "active") { record.phase = "unsettled"; this.bump(); }
      release();
      resolve(fail("internal", `${why}; the setting may change later`, "unknown"));
    };
    const timer = setTimeout(() => leaveUnknown("the harness did not confirm the write in time"), Math.min(OPTION_WRITE_MS, this.remaining(budget) - OPTION_REPLY_RESERVE_MS));
    timer.unref?.();
    let call: Promise<void>;
    try {
      call = d.setOption!(record.id, record.value);
    } catch (e) {
      call = Promise.reject(e);
    }
    call.then(
      async () => {
        clearTimeout(timer);
        if (replied) { this.opts.warn?.(`set-option ${record.id}: a late confirmation ended its record`); end(); return; }
        replied = true;
        end();
        // The snapshot: a read in the same lane slot, so nothing runs between the write and it.
        const s = this.sample();
        let read: OptionRead | undefined;
        try { read = await withBound(d.options!(), Math.max(1, Math.min(OPTION_READ_MS, this.remaining(budget) - OPTION_REPLY_RESERVE_MS))); } catch { read = undefined; }
        release();
        const fault = read === undefined || (read.supported && listFault(read.options) !== undefined);
        if (fault || !read!.supported || !read!.options.some((o) => o.id === record.id)) {
          resolve(fail("internal", "the harness confirmed the write, but the settings could not be read back", "executed"));
          return;
        }
        const out = this.overlay(read!, s) as Extract<OptionsOutput, { supported: true }>;
        resolve({ ok: true, data: { runtime: out.runtime, seq: out.seq, written: record.id, options: out.options, ...(out.unlisted ? { unlisted: out.unlisted } : {}) } });
      },
      (e: unknown) => {
        clearTimeout(timer);
        if (e instanceof OptionRefused) {
          if (replied) { this.opts.warn?.(`set-option ${record.id}: a late refusal ended its record`); end(); return; }
          replied = true;
          end();
          release();
          resolve(fail(e.code, `the harness refused the write: ${e.message}`));
          return;
        }
        this.opts.warn?.(`set-option ${record.id}: the harness failed: ${String((e as Error)?.message ?? e)}`);
        leaveUnknown("the harness failed");
      },
    );
  }
}

function withBound<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms); timer.unref?.(); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** The prompt reader's rule for the options list (SPEC 13.22): the list is dirty while presence
 *  shows a `(runtime, seq)` other than the last taken reply's; a reply is taken only when its runtime
 *  is the one presence shows and its `seq` is not below the highest taken for that runtime; a failed
 *  read keeps the list stale, never empty. A selection change clears everything. */
export class OptionView {
  private shown?: { runtime: string; seq: number };
  private read?: { runtime: string; seq: number };
  private readonly highest = new Map<string, number>();
  private generation = 0;
  current: OptionsOutput | undefined;
  failedRead?: string;

  /** The agent shown changed: start over; replies to earlier requests are dropped. */
  select(): number {
    this.generation++;
    this.shown = this.read = undefined;
    this.highest.clear();
    this.current = undefined;
    this.failedRead = undefined;
    return this.generation;
  }

  /** What presence shows now; undefined while the agent serves no settings. */
  presence(cursor: { runtime: string; seq: number } | undefined): void {
    this.shown = cursor;
    if (cursor && this.current && this.current.runtime.id !== cursor.runtime) this.current = undefined;
  }

  get dirty(): boolean {
    return this.shown !== undefined && (this.read?.runtime !== this.shown.runtime || this.read.seq !== this.shown.seq);
  }

  /** Take a reply to a request sent under `generation`. False when dropped. */
  take(reply: OptionsOutput | SetOptionOutput, generation: number): boolean {
    if (generation !== this.generation) return false;
    if (this.shown === undefined || reply.runtime.id !== this.shown.runtime) return false;
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) return false;
    this.highest.set(reply.runtime.id, reply.seq);
    this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    this.current = "written" in reply ? { supported: true, runtime: reply.runtime, seq: reply.seq, options: reply.options, ...(reply.unlisted ? { unlisted: reply.unlisted } : {}) } : reply;
    return true;
  }

  /** A read failed: the list stays as it was, marked stale. */
  failed(why: string): void {
    this.failedRead = why;
  }
}
