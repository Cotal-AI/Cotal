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

  /** Why the list on hand may be out of date, after a read failed. */
  get stale(): string | undefined {
    return this.dirty ? this.failedRead : undefined;
  }

  /** Take a `prompts` reply. False when it was dropped: older than one taken for its runtime, or
   *  from a runtime presence does not show now. */
  take(reply: PromptsOutput): boolean {
    if (this.shown && reply.runtime.id !== this.shown.runtime) return false;
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) return false;
    this.highest.set(reply.runtime.id, reply.seq);
    this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    for (const s of [...reply.open, ...reply.closed]) this.states.set(s.id, laterState(this.states.get(s.id), s.state));
    this.list = reply;
    return true;
  }

  /** A read that failed: the list stays as it was, and dirty. */
  failed(why: string): void {
    this.failedRead = why;
  }

  /** Take a state from any other reply about one prompt: `prompt`, `prompt-answer`, or the details
   *  of a `conflict` or `failed-precondition`. Returns the state kept. */
  observe(id: string, state: PromptState): PromptState {
    const kept = laterState(this.states.get(id), state);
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
