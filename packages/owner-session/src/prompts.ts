/**
 * The reader rules of SPEC 13.22 for the questions a seat's harness stops to ask: check the digest
 * before anything is shown, rank the states a reader receives and never go back from `closed`, keep
 * the prompt list dirty by `(runtime.id, seq)`, classify each option, and neutralise hidden
 * characters in what is shown.
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptOption, type PromptState, type PromptsOutput } from "@cotal-ai/core/agent-contract";

/** Direction marks (U+061C ARABIC LETTER MARK, U+200E, U+200F), overrides, isolates and invisible
 *  format characters, which a renderer neutralises (SPEC 13.22). The digest covers the exact
 *  content, so only the shown text changes. */
const HIDDEN = /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

/** `text` as a renderer shows it: each hidden character as a visible `<U+XXXX>`. */
export function neutralise(text: string): string {
  return text.replace(HIDDEN, (c) => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}>`);
}

/** Why a prompt may not be shown or answered, or undefined when it may: its options repeat an id, or
 *  its content does not hash to the digest it carries. */
export async function promptRefusal(prompt: AgentPrompt): Promise<string | undefined> {
  const ids = prompt.content.options.map((o) => o.id);
  if (new Set(ids).size !== ids.length) return "two of its options share an id";
  if ((await agentPromptDigestAsync(prompt.content)) !== prompt.digest) return "its content does not match its digest";
  return undefined;
}

/** What choosing an option does, as a client needs it to draw and gate the option. */
export interface OptionClass {
  readonly effect: PromptOption["effect"];
  /** The choice changes something beyond this prompt, and `persists` says what. */
  readonly persists: boolean;
  /** A note must go with the answer. */
  readonly needsNote: boolean;
  /** The answer carries `values` for the prompt's form. */
  readonly submitsForm: boolean;
}

export function classifyOption(option: PromptOption): OptionClass {
  return { effect: option.effect, persists: option.persists !== undefined, needsNote: option.note === "required", submitsForm: option.form === "required" };
}

/** The options a client that sends neither a note nor form values can answer. */
export function plainOptions(prompt: AgentPrompt): PromptOption[] {
  return prompt.content.options.filter((o) => o.note !== "required" && o.form !== "required");
}

const rank = (s: PromptState): number => (s.kind === "open" ? 0 : s.kind === "sent" ? (s.delivery === "unconfirmed" ? 1 : 2) : 3);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const EFFECTS = new Set(["proceed", "refuse", "cancel"]);

// The patterns of the closed prompt-state schema (core `agent-endpoint-schema.ts`): a state that
// reached the reader outside a reply the host checked is read against the same contract.
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const ANSWERER_ID = /^[A-Za-z0-9_]{1,64}\.[A-Za-z0-9_]{1,64}$/;
const ANSWERER_UID = /^[a-z0-9]{26,32}$/;
const OPTION_ID = /^[a-z0-9-]{1,32}$/;

/** Why `v` is not an object with exactly the `required` members and at most the `optional` ones. */
function shapeDefect(v: unknown, what: string, required: readonly string[], optional: readonly string[] = []): string | undefined {
  if (!isRecord(v)) return `${what} is not an object`;
  for (const k of required) if (!(k in v)) return `${what} has no ${k}`;
  for (const k of Object.keys(v)) if (!required.includes(k) && !optional.includes(k)) return `${what} carries ${k}, which the closed schema does not allow`;
  return undefined;
}

const matches = (v: unknown, re: RegExp): boolean => typeof v === "string" && re.test(v);

function answerDefect(v: unknown): string | undefined {
  const shape = shapeDefect(v, "its answer", ["by", "option", "effect", "at"]);
  if (shape) return shape;
  const a = v as Record<string, unknown>;
  const by = shapeDefect(a.by, "who answered", ["id", "uid", "authority"]);
  if (by) return by;
  const b = a.by as Record<string, unknown>;
  if (!matches(b.id, ANSWERER_ID) || !matches(b.uid, ANSWERER_UID) || (b.authority !== "owner" && b.authority !== "grant")) return "its answer does not name who answered";
  if (!matches(a.option, OPTION_ID) || !EFFECTS.has(a.effect as string) || !matches(a.at, TIMESTAMP)) return "its answer lacks a valid option, effect or time";
  return undefined;
}

function seenDefect(v: unknown): string | undefined {
  if (isRecord(v) && v.tie === "none") return shapeDefect(v, "what was seen", ["tie"]);
  const shape = shapeDefect(v, "what was seen", ["tie", "effect"]);
  if (shape) return shape;
  const s = v as Record<string, unknown>;
  return (s.tie === "prompt" || s.tie === "subject") && EFFECTS.has(s.effect as string) ? undefined : "what was seen has no known tie and effect";
}

function outcomeDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "its outcome is not an object";
  switch (v.kind) {
    case "answered": case "undelivered": return shapeDefect(v, "its outcome", ["kind", "answer"]) ?? answerDefect(v.answer);
    case "unconfirmed": return shapeDefect(v, "its outcome", ["kind", "answer", "seen"]) ?? answerDefect(v.answer) ?? seenDefect(v.seen);
    case "local": return shapeDefect(v, "its outcome", ["kind", "seen"], ["late"]) ?? seenDefect(v.seen) ?? (v.late === undefined ? undefined : answerDefect(v.late));
    case "withdrawn": return shapeDefect(v, "its outcome", ["kind", "seen"]) ?? seenDefect(v.seen);
    case "expired": return shapeDefect(v, "its outcome", ["kind"]);
    default: return `its outcome kind ${JSON.stringify(v.kind)} is not one a prompt closes with`;
  }
}

/** Why a value is not a prompt state (SPEC 13.22), or undefined when it is one: the closed schema of
 *  core's prompt state, members, patterns and all. A reader applies it to a state that reached it
 *  outside a reply the host checked against its schema, as the `details` of a refusal do: a value
 *  that is not a state must never rank as one. */
export function promptStateDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "the state is not an object";
  switch (v.kind) {
    case "open": return shapeDefect(v, "an open state", ["kind"]);
    case "sent":
      return shapeDefect(v, "a sent state", ["kind", "answer", "delivery"])
        ?? (v.delivery === "unconfirmed" || v.delivery === "delivered" ? answerDefect(v.answer) : "a sent state has no known delivery");
    case "closed":
      return shapeDefect(v, "a closed state", ["kind", "at", "outcome"]) ?? (matches(v.at, TIMESTAMP) ? outcomeDefect(v.outcome) : "a closed state has no valid time");
    default: return `the state kind ${JSON.stringify(v.kind)} is not a prompt state`;
  }
}

/** Of two snapshots of one prompt's state, the one further along. Ties keep `held`, so a closed
 *  state is never replaced (SPEC 13.22). */
export function laterState(held: PromptState | undefined, next: PromptState): PromptState {
  return held !== undefined && rank(held) >= rank(next) ? held : next;
}

/** What a reader shows for a prompt it can no longer reach: presence stopped showing the agent's
 *  prompts, or a call answered `unavailable`. Neither says anything about the agent's process, and
 *  the same runtime may come back with the prompt still open. The words are the same on every harness. */
export const PROMPT_UNREACHABLE_LABEL = "This agent's prompts can't be reached right now. If it is still asking, answer where it runs.";
/** What a reader shows once presence shows the agent under another runtime. A runtime id names Cotal's
 *  endpoint process and the seat's lifecycle together (SPEC 6), and changes when either changes, also
 *  while the harness process keeps running. So a new one proves neither a restart nor an exit: only
 *  that Cotal's connection to the agent was replaced. */
export const PROMPT_REPLACED_LABEL = "Cotal's connection to this agent was replaced. If it is still asking, answer where it runs.";

/**
 * The words a reader shows for a closed prompt's outcome. Each says only what the state carries: an
 * accepted answer is never shown as withdrawn; no label names where an answer was given, since a
 * harness's own answer may come from a terminal, an app or a rule; no label orders two answers; and
 * none says "your", since the answerer may be another owner session or a grantee. Undefined for a prompt still `open`
 * or `sent`, which a reader draws as such.
 */
export function promptOutcomeLabel(state: PromptState): string | undefined {
  if (state.kind !== "closed") return undefined;
  switch (state.outcome.kind) {
    case "answered": return "Answered.";
    case "unconfirmed": return "Submitted. The agent did not confirm it applied.";
    case "undelivered": return "Cotal accepted the answer but could not pass it on.";
    case "local": return state.outcome.late ? "Answered outside Cotal. The answer sent from Cotal was not used." : "Answered outside Cotal.";
    case "expired": return "Expired.";
    case "withdrawn": return "Closed with no answer from Cotal.";
  }
}

/** A prompt that was `open` or `sent` when the reader lost the agent's prompts, kept with the words
 *  that say what is known. Its state follows every later state seen for it, so an answer accepted
 *  while it was away shows. It is not offered for an answer from here. */
export interface UnreachablePrompt {
  readonly id: string;
  readonly title: string;
  readonly runtime: string;
  /** The most advanced state the reader has seen for it (`laterState`). */
  readonly state: PromptState;
  /** `unreachable` until presence shows another runtime, then `replaced`. */
  readonly why: "unreachable" | "replaced";
  /** {@link PROMPT_UNREACHABLE_LABEL} or {@link PROMPT_REPLACED_LABEL}. */
  readonly label: string;
}

/** A prompt whose outcome the reader knows: a list named it closed, or its kept state closed. */
export interface ClosedPrompt {
  readonly id: string;
  readonly title: string;
  readonly runtime: string;
  /** Its closed state, the most advanced one seen (`laterState`). */
  readonly state: PromptState;
  /** {@link promptOutcomeLabel} of `state`. */
  readonly label: string;
}

/** At most this many closed prompts are kept, the oldest dropped first: the number of closed prompts
 *  a seat keeps in its own lists (SPEC 13.22). */
export const CLOSED_PROMPTS_MAX = 32;
/** At most this many known outcomes are remembered for prompts the last list taken does not name.
 *  An outcome for a prompt that list names is always kept, so the memory holds at most this many plus
 *  one list. Past the bound, the outcome that closed earliest (by `at`, learning order breaking a tie)
 *  is forgotten first. */
export const OUTCOMES_KEPT_MAX = 256;

/** At most this many unreachable prompts are kept, the oldest dropped first. */
export const UNREACHABLE_PROMPTS_MAX = 32;

/** A `(runtime.id, seq)` pair from presence or from a `prompts` reply. */
export interface PromptCursor {
  readonly runtime: string;
  readonly seq: number;
}

/** At most this many runtimes keep their highest `seq` in a reader's list, oldest dropped first. A
 *  runtime that has gone does not come back, so only the recent ones fence a late reply. */
export const RUNTIMES_KEPT_MAX = 8;



/** Keep the last {@link RUNTIMES_KEPT_MAX} runtimes of a `highest` map, by insertion. */
export function boundRuntimes(highest: Map<string, number>): void {
  while (highest.size > RUNTIMES_KEPT_MAX) highest.delete(highest.keys().next().value!);
}

/**
 * The prompt list of one seat, kept by the reader rule of SPEC 13.22. It is dirty while the cursor
 * presence shows differs from the one the last successful `prompts` reply carried. A failed read
 * leaves it dirty and the list stale, never empty. A list is taken only when its `seq` is not below
 * the highest already taken for that runtime, and a reply from a runtime presence does not show now is
 * dropped.
 */
export class PromptList {
  private shown?: PromptCursor;
  private read?: PromptCursor;
  private readonly highest = new Map<string, number>();
  private readonly states = new Map<string, PromptState>();
  private list?: PromptsOutput;
  private failedRead?: string;
  private generation = 0;
  /** Per runtime a call found gone (`unavailable`), the generation that finding started: a list read
   *  of that runtime sent before it is not taken, so a read already out when its process went cannot
   *  bring its prompts back. A read sent after it is taken as usual, since presence may still show
   *  the process and `unavailable` can be passing. */
  private readonly retired = new Map<string, number>();
  /** Reads of one prompt (`prompt`, `prompt-answer`) still out: its number, and the prompt it is about. */
  private readonly outstanding = new Map<number, string>();
  private reads = 0;
  /** States a list dropped (the prompt left the seat's bounded lists) while a read of that prompt that
   *  started before was still out: that read may still answer an older snapshot, which must not take
   *  it back from `closed` (SPEC 13.22). One per prompt such a read is out for, so there is no cap to
   *  overflow: a tombstone goes only when the last read that needs it ends. */
  private readonly tombstones = new Map<string, { state: PromptState; after: number }>();
  /** Prompts that were open or sent when the list on hand was dropped, by id. */
  private readonly away = new Map<string, UnreachablePrompt>();
  /** Every known closed state, by id, oldest learned first, with what a shown row needs. It is rank
   *  memory, kept past a dropped list, so a later list or reply always ranks against it and a closed
   *  prompt never shows open again. An outcome for a prompt the last list taken names is always kept;
   *  of the others, the {@link OUTCOMES_KEPT_MAX} most recently closed. What is shown is derived from it
   *  and the current list by {@link closed}. */
  private readonly outcomes = new Map<string, { state: PromptState; title: string; runtime: string }>();
  /** The ids the last list taken named, open or closed. It survives a presence gap, and only the next
   *  list taken replaces it: an outcome for one of these is never forgotten. */
  private lastNamed = new Set<string>();

  /** The runtime the prompts on hand belong to: the one presence shows, which is the newest the
   *  reader has seen, else the list's. */
  private get current(): string | undefined {
    return this.shown?.runtime ?? this.list?.runtime.id;
  }

  /** A read of prompt `id` starts: the number it gets is handed back to {@link endRead} and to
   *  {@link observe}. */
  beginRead(id: string): number {
    const n = ++this.reads;
    this.outstanding.set(n, id);
    return n;
  }

  /** The read numbered `n` is over: a tombstone no read still out of that prompt can need is let go. */
  endRead(n: number): void {
    const id = this.outstanding.get(n);
    this.outstanding.delete(n);
    if (id === undefined) return;
    const t = this.tombstones.get(id);
    if (t && ![...this.outstanding].some(([m, other]) => other === id && m <= t.after)) this.tombstones.delete(id);
  }

  /** Whether a read of `id` that started at or before `after` is still out. */
  private readOut(id: string, after: number): boolean {
    for (const [m, other] of this.outstanding) if (other === id && m <= after) return true;
    return false;
  }

  private holdsRead(runtime: string, ticket: number): boolean {
    const gone = this.retired.get(runtime);
    return gone === undefined || ticket >= gone;
  }

  /** Whether a reply from `runtime`, to a call sent at generation `ticket`, speaks for the prompts on
   *  hand: it is the runtime they belong to, and no call found it gone after that call was sent. */
  holds(runtime: string, ticket = this.generation): boolean {
    return runtime === this.current && this.holdsRead(runtime, ticket);
  }

  /** Record what presence shows now; `cursor` is undefined while the seat serves no prompts, and
   *  `runtime` is the runtime presence shows whether or not it serves prompts. Presence that shows no
   *  prompts, or another runtime, drops the list on hand: the reader can no longer reach those
   *  prompts (SPEC 13.22). */
  presence(cursor: PromptCursor | undefined, runtime: string | undefined = cursor?.runtime): void {
    this.shown = cursor;
    if (this.list && (!cursor || this.list.runtime.id !== cursor.runtime)) this.drop(runtime);
    // Another runtime means Cotal's connection was replaced, also before it serves prompts again.
    if (runtime !== undefined) this.replaced(runtime);
    // A gap in presence says nothing about the runtime: it may come back at the same runtime and
    // counter (SPEC 13.22). What was dropped for the gap is read again then, so the cursor goes too.
    if (!cursor) this.read = undefined;
  }

  /** A call to `runtime` answered `unavailable`: the reader can't reach that runtime's prompts now
   *  (SPEC 13.22). It is no evidence that a process exited. Only that runtime's prompts are dropped: a
   *  refusal from a runtime presence has already replaced changes nothing the current one shows. The
   *  list ticket is retired, so a list read of that runtime already out is not taken when it lands. */
  gone(runtime: string, why: string): void {
    if (this.current !== runtime) return;
    this.drop();
    this.invalidate();
    this.retired.delete(runtime);
    this.retired.set(runtime, this.generation);
    while (this.retired.size > RUNTIMES_KEPT_MAX) this.retired.delete(this.retired.keys().next().value!);
    this.failedRead = why;
  }

  /** Presence shows `runtime`: Cotal's connection to every kept prompt of another runtime was
   *  replaced. */
  private replaced(runtime: string): void {
    for (const [id, row] of this.away) if (row.runtime !== runtime && row.why !== "replaced")
      this.away.set(id, { ...row, why: "replaced", label: PROMPT_REPLACED_LABEL });
  }

  /** Remember a known outcome for ranking. A closed state is final, so an outcome already known is
   *  left as it is, in its place. */
  private closedSeen(id: string, title: string, runtime: string, state: PromptState): void {
    if (state.kind !== "closed" || this.outcomes.has(id)) return;
    this.outcomes.set(id, { state, title, runtime });
    this.boundOutcomes();
  }

  /** Apply the bound to the outcomes the last list taken does not name: past it, forget the one that
   *  closed earliest, the earliest learned among equals. An outcome the last list names is never
   *  forgotten, so a prompt that list still shows can never reopen. */
  private boundOutcomes(): void {
    let unnamed = 0;
    for (const id of this.outcomes.keys()) if (!this.lastNamed.has(id)) unnamed++;
    while (unnamed > OUTCOMES_KEPT_MAX) {
      let first: string | undefined, firstAt = "";
      for (const [key, known] of this.outcomes) {
        if (this.lastNamed.has(key)) continue;
        const at = known.state.kind === "closed" ? known.state.at : "";
        if (first === undefined || at < firstAt) { first = key; firstAt = at; }
      }
      this.outcomes.delete(first!);
      unnamed--;
    }
  }

  /** `state` ranked with the outcome known for `id`, if any. */
  private withKnown(id: string, state: PromptState | undefined): PromptState | undefined {
    const known = this.outcomes.get(id)?.state;
    return known === undefined ? state : laterState(state, known);
  }

  /** Drop the list on hand. The rank of a prompt with a read of it still out is kept as a tombstone,
   *  as when a list leaves the prompt out: that read may land once presence shows the same process
   *  again, and must not take the prompt back from `closed` (SPEC 13.22). */
  private drop(shownRuntime?: string): void {
    // A prompt still open or sent is not dropped from view: the reader lost it, and nothing says how
    // its native dialog ended. It stays, not offered for an answer, until its runtime lists it again.
    const runtime = this.list?.runtime.id;
    if (runtime !== undefined) for (const p of this.open()) {
      const kept = laterState(this.away.get(p.id)?.state, p.state);
      this.away.delete(p.id);
      this.away.set(p.id, { id: p.id, title: p.title, runtime, state: kept, why: "unreachable", label: PROMPT_UNREACHABLE_LABEL });
    }
    while (this.away.size > UNREACHABLE_PROMPTS_MAX) this.away.delete(this.away.keys().next().value!);
    if (shownRuntime !== undefined) this.replaced(shownRuntime);
    this.list = undefined;
    for (const [id, state] of this.states) this.tombstone(id, state);
    this.states.clear();
  }

  /** Keep `state` for `id` while a read of it started before now is out. */
  private tombstone(id: string, state: PromptState): void {
    if (this.readOut(id, this.reads)) this.tombstones.set(id, { state: laterState(this.tombstones.get(id)?.state, state), after: this.reads });
  }

  /** The list must be read again. */
  get dirty(): boolean {
    return this.shown !== undefined && (this.read?.runtime !== this.shown.runtime || this.read.seq !== this.shown.seq);
  }

  /** Why the list on hand may be out of date, after a read failed or a reply was dropped. */
  get stale(): string | undefined {
    return this.dirty ? this.failedRead : undefined;
  }

  /** The list must be read again whatever presence shows, as after a reconnect (SPEC 13.22). A read
   *  already out when this is called answers for before it, so its reply does not make the list clean. */
  invalidate(): void {
    this.read = undefined;
    this.generation++;
  }

  /** What a read must hand back to {@link take}: the generation it started in. */
  get ticket(): number {
    return this.generation;
  }

  /** Take a `prompts` reply. False when it was dropped: older than one taken for its runtime, from a
   *  runtime presence does not show now, or while presence shows no prompts at all. A dropped reply
   *  leaves the list dirty and says why. `ticket` is {@link ticket} when the read started: a reply to
   *  a read that an invalidation overtook is taken but leaves the list dirty, so it is read again. */
  take(reply: PromptsOutput, ticket = this.generation): boolean {
    if (!this.shown) {
      this.failedRead = "the agent answered while presence shows it serves no prompts";
      return false;
    }
    if (reply.runtime.id !== this.shown.runtime) {
      this.failedRead = "the agent answered from a runtime presence does not show now";
      return false;
    }
    if (!this.holdsRead(reply.runtime.id, ticket)) {
      this.failedRead = "the agent answered for a process that a call found gone after this read was sent";
      return false;
    }
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) {
      this.failedRead = `the agent answered seq ${reply.seq}, below ${top} already taken`;
      return false;
    }
    this.highest.set(reply.runtime.id, reply.seq);
    boundRuntimes(this.highest);
    if (ticket === this.generation) this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    // States are kept for the prompts this list names. A prompt the list does not name has left the
    // seat's lists, and its state is not needed to rank a later snapshot of it.
    const named = new Set([...reply.open, ...reply.closed].map((s) => s.id));
    // The ids this list names replace the last list's: an outcome for one of them is never forgotten,
    // and the bound applies to the rest, here and whenever an outcome is learned.
    this.lastNamed = named;
    for (const [id, state] of [...this.states]) if (!named.has(id)) {
      this.states.delete(id);
      // A read of it started before now may still bring an older snapshot of it.
      this.tombstone(id, state);
    }
    // The same runtime came back and listed its prompts. A prompt kept while it was away keeps the
    // most advanced state seen for it: an older list never takes it back from `sent` or `closed`. One
    // that closed meanwhile is kept as a known outcome, never dropped from view.
    for (const [id, row] of [...this.away]) if (row.runtime === reply.runtime.id) {
      this.states.set(id, laterState(this.states.get(id), row.state));
      this.away.delete(id);
      this.closedSeen(id, row.title, row.runtime, this.states.get(id)!);
    }
    // An outcome already known for a listed prompt outranks any older snapshot, also after a dropped
    // list cleared the ranks.
    for (const s of [...reply.open, ...reply.closed]) {
      const kept = this.withKnown(s.id, laterState(this.states.get(s.id), s.state))!;
      this.states.set(s.id, kept);
      this.closedSeen(s.id, s.title, reply.runtime.id, kept);
    }
    this.list = reply;
    this.boundOutcomes();
    return true;
  }

  /** A read that failed: the list stays as it was, and dirty. */
  failed(why: string): void {
    this.failedRead = why;
  }

  /** Record a valid state from a reply of `runtime` about a prompt the reader keeps while it can't
   *  reach that runtime, so an answer accepted meanwhile shows on the kept row, and the runtime
   *  listing it again restores that state. A kept row whose state becomes closed is a known outcome:
   *  it moves to the closed rows at once, since a replaced runtime never lists it again. It answers
   *  nothing: whether the state is the agent's current one is {@link observe}'s decision. A reply of
   *  another runtime changes nothing. */
  record(id: string, state: unknown, runtime: string): void {
    if (promptStateDefect(state) !== undefined) return;
    const row = this.away.get(id);
    if (row === undefined || row.runtime !== runtime) return;
    const kept = laterState(row.state, state as PromptState);
    const tomb = this.tombstones.get(id);
    if (tomb) tomb.state = laterState(tomb.state, kept);
    if (kept.kind === "closed") {
      this.away.delete(id);
      this.closedSeen(id, row.title, row.runtime, kept);
      return;
    }
    this.away.set(id, { ...row, state: kept });
  }

  /** Take a state from any other reply about one prompt: `prompt`, `prompt-answer`, or the details
   *  of a `conflict` or `failed-precondition`, from the process at `runtime`. A value that is not a
   *  prompt state, or a state from a runtime other than the one whose prompts are on hand, is dropped,
   *  and nothing is returned for it. Returns the state kept for the prompt, the most advanced one seen
   *  (SPEC 13.22). A caller that also wants a kept row to follow the reply calls {@link record} first. */
  observe(id: string, state: unknown, runtime?: string, ticket?: number, read?: number): PromptState | undefined {
    // A declined reply says nothing about the prompts on hand, and nothing is returned for it.
    if (promptStateDefect(state) !== undefined) return undefined;
    if (runtime !== undefined && !this.holds(runtime, ticket)) return undefined;
    const tomb = this.tombstones.get(id);
    if (!this.states.has(id) && tomb && read !== undefined && read <= tomb.after) {
      // The prompt left the lists while this read was out: its reply ranks against the state it had
      // then, the rank is kept for the next read still out, and the prompt is not listed again.
      tomb.state = this.withKnown(id, laterState(tomb.state, state as PromptState))!;
      return tomb.state;
    }
    // A kept row of this same runtime, not listed again yet, holds the rank this reply meets.
    const row = this.away.get(id);
    const base = row?.runtime === this.current && row !== undefined ? laterState(this.states.get(id), row.state) : this.states.get(id);
    const kept = this.withKnown(id, laterState(base, state as PromptState))!;
    this.states.set(id, kept);
    const listed = [...(this.list?.open ?? []), ...(this.list?.closed ?? [])].find((s) => s.id === id);
    if (listed && this.list) this.closedSeen(id, listed.title, this.list.runtime.id, kept);
    return kept;
  }

  /** The prompts the last reply listed as open whose kept state is still open or sent. A prompt whose
   *  outcome is known is never among them. */
  open(): { id: string; digest: string; title: string; state: PromptState }[] {
    return (this.list?.open ?? [])
      .filter((s) => !this.outcomes.has(s.id))
      .map((s) => ({ id: s.id, digest: s.digest, title: s.title, state: this.states.get(s.id) ?? s.state }))
      .filter((s) => s.state.kind !== "closed");
  }

  /** The prompts that were open or sent when the reader lost them, oldest first, each with the words
   *  for what is known. A reader shows them and offers no answer. */
  unreachable(): UnreachablePrompt[] {
    return [...this.away.values()];
  }

  /** The prompts whose outcome the reader knows, each with its outcome words, derived each time and
   *  at most {@link CLOSED_PROMPTS_MAX}. First the closed prompts the current list names, in the list's
   *  order (the seat lists them oldest closed first), each ranked with what is known, followed by those
   *  it still names open whose outcome a reply has since made known, which closed after that list; when
   *  these exceed the bound, the oldest go. Then, while room is left, the known outcomes for prompts the
   *  current list does not name (a replaced runtime's kept prompt, a reply that closed a prompt), newest
   *  closed first by the closed state's `at`, the order they were learned in breaking a tie. Learning
   *  older outcomes later, as from a delayed list, never pushes a newer one out. `outcomes` decides
   *  only ranks and this order, never which row a list's own rows lose to: re-reading an unchanged
   *  list gives the same rows. */
  closed(): ClosedPrompt[] {
    const fromList: ClosedPrompt[] = [];
    const named = new Set<string>();
    const row = (id: string, title: string, runtime: string, state: PromptState): ClosedPrompt =>
      ({ id, title, runtime, state, label: promptOutcomeLabel(state)! });
    const list = this.list;
    if (list) {
      for (const s of [...list.closed, ...list.open]) named.add(s.id);
      for (const s of list.closed) fromList.push(row(s.id, s.title, list.runtime.id, this.withKnown(s.id, laterState(this.states.get(s.id), s.state))!));
      for (const s of list.open) {
        const known = this.outcomes.get(s.id);
        if (known) fromList.push(row(s.id, s.title, list.runtime.id, known.state));
      }
    }
    const rows = fromList.slice(-CLOSED_PROMPTS_MAX);
    // Newest closed first. `at` is one fixed-width UTC form (SPEC 13.22), so it sorts as text; a tie
    // keeps the later-learned outcome first.
    const closedAt = (st: PromptState): string => (st.kind === "closed" ? st.at : "");
    const rest = [...this.outcomes].map(([id, known], order) => ({ id, known, order })).filter((x) => !named.has(x.id))
      .sort((a, b) => (closedAt(a.known.state) < closedAt(b.known.state) ? 1 : closedAt(a.known.state) > closedAt(b.known.state) ? -1 : b.order - a.order));
    for (const { id, known } of rest) {
      if (rows.length >= CLOSED_PROMPTS_MAX) break;
      rows.push(row(id, known.title, known.runtime, known.state));
    }
    return rows;
  }

  /** The runtime the list belongs to. */
  get runtime(): string | undefined {
    return this.list?.runtime.id;
  }
}
