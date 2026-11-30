/**
 * The reader rules of SPEC 13.22 for the questions a seat's harness stops to ask: check the digest
 * before anything is shown, rank the states a reader receives and never go back from `closed`, keep
 * the prompt list dirty by `(runtime.id, seq)`, classify each option, and neutralise hidden
 * characters in what is shown.
 */
import { agentPromptDigestAsync, type AgentPrompt, type PromptOption, type PromptState, type PromptsOutput } from "@cotal-ai/core/agent-contract";

/** Direction overrides, isolates and invisible format characters, which a renderer neutralises
 *  (SPEC 13.22). The digest covers the exact content, so only the shown text changes. */
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;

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
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const EFFECTS = new Set(["proceed", "refuse", "cancel"]);

function answerDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "its answer is not an object";
  const by = v.by;
  if (!isRecord(by) || !isText(by.id) || !isText(by.uid) || !isText(by.authority)) return "its answer does not name who answered";
  if (!isText(v.option) || !EFFECTS.has(v.effect as string) || !isText(v.at)) return "its answer lacks an option, effect or time";
  return undefined;
}

function seenDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "what was seen is not an object";
  if (v.tie === "none") return undefined;
  return (v.tie === "prompt" || v.tie === "subject") && EFFECTS.has(v.effect as string) ? undefined : "what was seen has no known tie and effect";
}

function outcomeDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "its outcome is not an object";
  switch (v.kind) {
    case "answered": case "undelivered": return answerDefect(v.answer);
    case "unconfirmed": return answerDefect(v.answer) ?? seenDefect(v.seen);
    case "local": return seenDefect(v.seen) ?? (v.late === undefined ? undefined : answerDefect(v.late));
    case "withdrawn": return seenDefect(v.seen);
    case "expired": return undefined;
    default: return `its outcome kind ${JSON.stringify(v.kind)} is not one a prompt closes with`;
  }
}

/** Why a value is not a prompt state (SPEC 13.22), or undefined when it is one. A reader applies it
 *  to a state that reached it outside a reply the host checked against its schema, as the `details`
 *  of a refusal do: a value that is not a state must never rank as one. */
export function promptStateDefect(v: unknown): string | undefined {
  if (!isRecord(v)) return "the state is not an object";
  switch (v.kind) {
    case "open": return undefined;
    case "sent": return v.delivery === "unconfirmed" || v.delivery === "delivered" ? answerDefect(v.answer) : "a sent state has no known delivery";
    case "closed": return isText(v.at) ? outcomeDefect(v.outcome) : "a closed state has no time";
    default: return `the state kind ${JSON.stringify(v.kind)} is not a prompt state`;
  }
}

/** Of two snapshots of one prompt's state, the one further along. Ties keep `held`, so a closed
 *  state is never replaced (SPEC 13.22). */
export function laterState(held: PromptState | undefined, next: PromptState): PromptState {
  return held !== undefined && rank(held) >= rank(next) ? held : next;
}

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

  /** Record what presence shows now; undefined while the seat serves no prompts. */
  presence(cursor: PromptCursor | undefined): void {
    this.shown = cursor;
    if (cursor && this.list && this.list.runtime.id !== cursor.runtime) {
      this.list = undefined;
      this.states.clear();
    }
  }

  /** The list must be read again. */
  get dirty(): boolean {
    return this.shown !== undefined && (this.read?.runtime !== this.shown.runtime || this.read.seq !== this.shown.seq);
  }

  /** Why the list on hand may be out of date, after a read failed or a reply was dropped. */
  get stale(): string | undefined {
    return this.dirty ? this.failedRead : undefined;
  }

  /** The list must be read again whatever presence shows, as after a reconnect (SPEC 13.22). */
  invalidate(): void {
    this.read = undefined;
  }

  /** Take a `prompts` reply. False when it was dropped: older than one taken for its runtime, or
   *  from a runtime presence does not show now. A dropped reply leaves the list dirty and says why. */
  take(reply: PromptsOutput): boolean {
    if (this.shown && reply.runtime.id !== this.shown.runtime) {
      this.failedRead = "the agent answered from a runtime presence does not show now";
      return false;
    }
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) {
      this.failedRead = `the agent answered seq ${reply.seq}, below ${top} already taken`;
      return false;
    }
    this.highest.set(reply.runtime.id, reply.seq);
    boundRuntimes(this.highest);
    this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    // States are kept for the prompts this list names. A prompt the list does not name has left the
    // seat's lists, and its state is not needed to rank a later snapshot of it.
    const named = new Set([...reply.open, ...reply.closed].map((s) => s.id));
    for (const id of [...this.states.keys()]) if (!named.has(id)) this.states.delete(id);
    for (const s of [...reply.open, ...reply.closed]) this.states.set(s.id, laterState(this.states.get(s.id), s.state));
    this.list = reply;
    return true;
  }

  /** A read that failed: the list stays as it was, and dirty. */
  failed(why: string): void {
    this.failedRead = why;
  }

  /** Take a state from any other reply about one prompt: `prompt`, `prompt-answer`, or the details
   *  of a `conflict` or `failed-precondition`. A value that is not a prompt state is dropped. Returns
   *  the state kept. */
  observe(id: string, state: unknown): PromptState | undefined {
    if (promptStateDefect(state) !== undefined) return this.states.get(id);
    const kept = laterState(this.states.get(id), state as PromptState);
    this.states.set(id, kept);
    return kept;
  }

  /** The prompts the last reply listed as open whose kept state is still open or sent. */
  open(): { id: string; digest: string; title: string; state: PromptState }[] {
    return (this.list?.open ?? [])
      .map((s) => ({ id: s.id, digest: s.digest, title: s.title, state: this.states.get(s.id) ?? s.state }))
      .filter((s) => s.state.kind !== "closed");
  }

  /** The runtime the list belongs to. */
  get runtime(): string | undefined {
    return this.list?.runtime.id;
  }
}
