/**
 * The seat's own settings (SPEC 13.22 `options` and `set-option`, agent cluster revision 10), kept by
 * the same reader rule as the prompt list: the list is read again whenever the presence counter
 * (`options.seq` under `runtime.id`) moves past the last list taken, a reply older than one already
 * taken for its runtime is dropped, two different lists under one `seq` are refused, and a failed
 * read leaves the list stale, never empty.
 */
import { boundRuntimes, type PromptCursor } from "./prompts.js";
import { sameValue as same } from "./same.js";

/** One choice of a select setting. */
export interface OptionChoice {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

/** One setting as `options` and `set-option` list it. `pending` is the value the next turn runs, only
 *  with `applies: "next-turn"`. `unsettled` is a write the agent handed the harness and has no
 *  answer for yet. `locked` says why it cannot change now. */
export type SessionOption = {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly category?: string;
  readonly applies: "now" | "next-turn";
  readonly locked?: string;
} & (
  | { readonly type: "select"; readonly value: string; readonly pending?: string; readonly unsettled?: string; readonly choices: readonly OptionChoice[] }
  | { readonly type: "boolean"; readonly value: boolean; readonly pending?: boolean; readonly unsettled?: boolean }
);

/** A write the agent handed the harness for a setting the list does not carry, or carries with a type that does not fit the value. */
export interface UnlistedWrite {
  readonly id: string;
  readonly value: string | boolean;
}

/** What `options` answers. `supported: false` lists no settings. */
export interface OptionsOutput {
  readonly supported: boolean;
  readonly runtime: { readonly id: string; readonly startedAt: number };
  readonly seq: number;
  readonly options?: readonly SessionOption[];
  readonly unlisted?: readonly UnlistedWrite[];
}

/** What `set-option` answers: the settings after the write. */
export interface SetOptionOutput {
  readonly runtime: { readonly id: string; readonly startedAt: number };
  readonly seq: number;
  readonly written: string;
  readonly options: readonly SessionOption[];
  readonly unlisted?: readonly UnlistedWrite[];
}

/** Why a list must not be used: an id listed twice. */
function listDefect(options: readonly SessionOption[]): string | undefined {
  const ids = new Set<string>();
  for (const o of options) {
    if (ids.has(o.id)) return `setting ${o.id} is listed twice`;
    ids.add(o.id);
  }
  return undefined;
}

/** The settings of one seat. */
export class OptionList {
  private shown?: PromptCursor;
  private read?: PromptCursor;
  private list?: { runtime: string; seq: number; supported: boolean; options: readonly SessionOption[]; unlisted: readonly UnlistedWrite[] };
  private readonly highest = new Map<string, number>();
  private failedRead?: string;
  private generation = 0;
  private conflicted = false;

  /** Record what presence shows now: the seat's runtime and its settings counter, or undefined while
   *  it serves no `options`. Another runtime's list is dropped. */
  presence(cursor: PromptCursor | undefined): void {
    this.shown = cursor;
    if (cursor && this.list && this.list.runtime !== cursor.runtime) this.list = undefined;
  }

  /** The list must be read again: presence shows another runtime, or a counter past the last list
   *  taken. A `set-option` reply can be ahead of presence, and then nothing needs reading. */
  get dirty(): boolean {
    return this.shown !== undefined && (this.read?.runtime !== this.shown.runtime || this.read.seq < this.shown.seq);
  }

  /** Why the list on hand may be out of date, after a read failed or a reply was refused. */
  get stale(): string | undefined {
    return this.dirty ? this.failedRead : undefined;
  }

  /** Take an `options` or `set-option` reply. Returns why it was not taken, or undefined when it was.
   *  `ticket` is {@link ticket} when the read started: a reply to a read an invalidation overtook is
   *  taken but leaves the list dirty. */
  take(reply: OptionsOutput | SetOptionOutput, ticket = this.generation): string | undefined {
    const refuse = (why: string): string => (this.failedRead = why);
    this.conflicted = false;
    if (this.shown && reply.runtime.id !== this.shown.runtime) return refuse("the agent answered from a runtime presence does not show now");
    const supported = !("supported" in reply) || reply.supported;
    const next = { runtime: reply.runtime.id, seq: reply.seq, supported, options: supported ? reply.options ?? [] : [], unlisted: reply.unlisted ?? [] };
    const defect = listDefect(next.options);
    if (defect) return refuse(`the agent's settings were refused: ${defect}`);
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) return refuse(`the agent answered seq ${reply.seq}, below ${top} already taken`);
    if (top !== undefined && reply.seq === top && this.list && !same(this.list, next)) {
      this.conflicted = true;
      return refuse(`the agent answered two different settings lists at seq ${top}`);
    }
    this.highest.set(reply.runtime.id, reply.seq);
    boundRuntimes(this.highest);
    // A `set-option` reply may carry a seq presence has not shown yet: it is the newer read.
    if (ticket === this.generation && (!this.read || this.read.runtime !== reply.runtime.id || reply.seq >= this.read.seq)) this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    this.list = next;
    return undefined;
  }

  /** A read that failed: the list stays as it was, and dirty. */
  failed(why: string): void {
    this.failedRead = why;
  }

  /** The list must be read again whatever presence shows, as after a reconnect. */
  invalidate(): void {
    this.read = undefined;
    this.generation++;
  }

  /** The last reply was refused as a second, different list at a `seq` already taken. */
  get conflict(): boolean {
    return this.conflicted;
  }

  /** What a read must hand back to {@link take}: the generation it started in. */
  get ticket(): number {
    return this.generation;
  }

  /** The settings on hand, empty before any list or when the harness reads none. */
  options(): readonly SessionOption[] {
    return this.list?.options ?? [];
  }

  /** Writes the agent handed over for settings the list does not carry, or carries with a type that does not fit the value. */
  unlisted(): readonly UnlistedWrite[] {
    return this.list?.unlisted ?? [];
  }

  /** Whether the harness reads settings, once a list was taken. */
  get supported(): boolean | undefined {
    return this.list?.supported;
  }
}
