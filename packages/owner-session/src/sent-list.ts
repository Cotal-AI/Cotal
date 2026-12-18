/**
 * The revision 8 reader of what the owner sent a seat (SPEC 13.22): the `sent` list kept by its
 * freshness rules, and `sent-item` details checked against it. Rows come only from a list. A list
 * is taken only when it passes the checks the schema cannot make, and when its `seq` is not below the
 * highest already taken for its runtime; a lower one is dropped, an equal one with other content is
 * the agent's fault and the first is kept, and one from another runtime starts the reader over. A row
 * shown before and missing from a later valid list is marked evicted. A read that fails changes no
 * row: it leaves the list stale. Nothing is ever sent again.
 */
import { sentItemDefect, sentListDefect, type SentItem as WireSentItem, type SentItemOutput, type SentOutput } from "@cotal-ai/core/agent-contract";
import { boundRuntimes, type PromptCursor } from "./prompts.js";
import { sameValue as same } from "./same.js";

/** One row of the read-back list as a reader shows it: the agent's row, or the last row known for an
 *  item the agent has evicted. */
export type SentRow = { readonly item: WireSentItem; readonly kept: true } | { readonly item: WireSentItem; readonly kept: false };

/** A detail as a reader may show it: the bodies, and the state message only when the detail agrees
 *  with the list the reader holds. */
export interface SentDetail {
  readonly id: string;
  readonly text?: string;
  readonly output?: string;
  readonly cut?: SentItemOutput["cut"];
  /** The state message, when the detail's state agrees with the row. Otherwise the list is read
   *  again and the view says it changed. */
  readonly message?: string;
  readonly agrees: boolean;
}

/** At most this many evicted rows stay shown, oldest dropped first. */
export const SENT_GONE_ROWS_MAX = 128;

/** The read-back list of one seat. */
export class SentList {
  private shown?: PromptCursor;
  private read?: PromptCursor;
  private list?: SentOutput;
  private readonly highest = new Map<string, number>();
  private gone: WireSentItem[] = [];
  private failedRead?: string;
  private generation = 0;
  private conflicted = false;

  /** Record what presence shows now: the seat's runtime and its store's `seq`, or undefined while it
   *  serves no `sent`. */
  presence(cursor: PromptCursor | undefined): void {
    this.shown = cursor;
    if (cursor && this.list && this.list.runtime.id !== cursor.runtime) this.reset();
  }

  /** Whether a reply from `runtime` speaks for the list on hand: presence shows that runtime now. */
  holds(runtime: string): boolean {
    return this.shown?.runtime === runtime && (this.list === undefined || this.list.runtime.id === runtime);
  }

  /** The list must be read again. */
  get dirty(): boolean {
    return this.shown !== undefined && (this.read?.runtime !== this.shown.runtime || this.read.seq !== this.shown.seq);
  }

  /** Why the list on hand may be out of date, after a read failed or a reply was refused. */
  get stale(): string | undefined {
    return this.dirty ? this.failedRead : undefined;
  }

  /** Take a `sent` reply. Returns why it was not taken, or undefined when it was. `ticket` is
   *  {@link ticket} when the read started: a reply to a read an invalidation overtook is taken but
   *  leaves the list dirty. */
  take(reply: SentOutput, ticket = this.generation): string | undefined {
    const refuse = (why: string): string => (this.failedRead = why);
    this.conflicted = false;
    if (this.shown && reply.runtime.id !== this.shown.runtime) return refuse("the agent answered from a runtime presence does not show now");
    const defect = sentListDefect(reply);
    if (defect) return refuse(`the agent's list was refused: ${defect}`);
    if (this.list && this.list.runtime.id !== reply.runtime.id) this.reset();
    const top = this.highest.get(reply.runtime.id);
    if (top !== undefined && reply.seq < top) return refuse(`the agent answered seq ${reply.seq}, below ${top} already taken`);
    if (top !== undefined && reply.seq === top && this.list && !same(this.list, reply)) {
      // SPEC 13.22: the agent's fault. The first list stays and the list is read again.
      this.conflicted = true;
      return refuse(`the agent answered two different lists at seq ${top}`);
    }
    const now = new Set(reply.items.map((i) => i.id));
    for (const old of this.list?.items ?? []) if (!now.has(old.id) && !this.gone.some((g) => g.id === old.id)) this.gone.push(old);
    this.gone = this.gone.filter((g) => !now.has(g.id)).slice(-SENT_GONE_ROWS_MAX);
    this.highest.set(reply.runtime.id, reply.seq);
    boundRuntimes(this.highest);
    if (ticket === this.generation) this.read = { runtime: reply.runtime.id, seq: reply.seq };
    this.failedRead = undefined;
    this.list = reply;
    return undefined;
  }

  /** The last reply was refused as a second, different list at a `seq` already taken: the reader
   *  keeps the first and must read again (SPEC 13.22). */
  get conflict(): boolean {
    return this.conflicted;
  }

  /** What a read must hand back to {@link take}: the generation it started in. */
  get ticket(): number {
    return this.generation;
  }

  /** A read that failed: every row stays as it was, and the list stays dirty. */
  failed(why: string): void {
    this.failedRead = why;
  }

  /** The list must be read again whatever presence shows, as after a reconnect (SPEC 13.22). */
  invalidate(): void {
    this.read = undefined;
    this.generation++;
  }

  /** The rows to show, oldest first: the evicted ones, then the kept list. */
  rows(): SentRow[] {
    return [...this.gone.map((item) => ({ item, kept: false as const })), ...(this.list?.items ?? []).map((item) => ({ item, kept: true as const }))];
  }

  snapshot(): SentOutput | undefined {
    return this.list;
  }

  /** The kept row for `id`, if the list on hand has one. */
  row(id: string): WireSentItem | undefined {
    return this.list?.items.find((i) => i.id === id);
  }

  /** Check a `sent-item` reply for `id` against its own rules and the list on hand. Throws when the
   *  reply must not be used. A detail that disagrees with the row is returned with `agrees: false`,
   *  no message, and the list marked dirty so it is read again. */
  detail(id: string, reply: SentItemOutput): SentDetail {
    const row = this.row(id);
    const preview = row && row.kind !== "command" ? row.preview : undefined;
    const defect = sentItemDefect(reply, id, preview);
    if (defect) throw new Error(`the agent's detail for ${id} was refused: ${defect}`);
    const answerBytes = reply.output === undefined ? undefined : reply.cut?.output?.of ?? new TextEncoder().encode(reply.output).length;
    const agrees = row !== undefined && row.status === reply.state.kind
      && row.code === ("code" in reply.state ? reply.state.code : undefined)
      && (row.kind !== "command" || (row.output?.bytes ?? undefined) === answerBytes);
    if (!agrees) this.read = undefined;
    const message = agrees && "message" in reply.state ? (reply.state as { message?: string }).message : undefined;
    return {
      id, agrees,
      ...(reply.text !== undefined ? { text: reply.text } : {}),
      ...(reply.output !== undefined ? { output: reply.output } : {}),
      ...(reply.cut ? { cut: reply.cut } : {}),
      ...(message !== undefined ? { message } : {}),
    };
  }

  private reset(): void {
    this.list = undefined;
    this.read = undefined;
    this.gone = [];
  }
}
