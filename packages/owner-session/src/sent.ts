/**
 * What the owner sent: each `turn` and `command` followed by the id its reply named to a final
 * state (SPEC 13.22). A command only moves forward, so a state that ranks below the one held is a
 * stale read and is dropped. When `command-state` or `command-cancel` finds no process to answer,
 * for a command never seen to end, its outcome is unknown: the reader says so and never sends it
 * again.
 */
import type { CommandState } from "@cotal-ai/core/agent-contract";

/** What the owner sent. */
export type SentKind = "turn" | "command";

/** Where one sent item stands. `lost` is the reader's own state: no process answered for it and it
 *  was never seen to end, so it may or may not have run. */
export type SentState = CommandState | { readonly kind: "lost"; readonly message: string };

export interface SentItem {
  /** The id the seat's reply named, or `local-<n>` for an item the seat may have taken but whose
   *  reply named no usable id. The seat never knows a local id, so nothing is read for it. */
  readonly id: string;
  readonly kind: SentKind;
  /** The turn's text or the command's name, as the owner sent it. */
  readonly label: string;
  readonly state: SentState;
  /** When the reply named the id, epoch ms of this reader's clock. */
  readonly at: number;
}

const FINAL = new Set(["started", "cancelled", "refused", "unknown", "lost"]);
const rank = (s: SentState): number => (s.kind === "queued" ? 0 : s.kind === "taken" ? 1 : 2);

/** True when nothing more will happen to the item. */
export function isFinal(state: SentState): boolean {
  return FINAL.has(state.kind);
}

/** The items the owner sent this session, by id, in the order they were sent. */
export class SentTracker {
  private readonly items = new Map<string, SentItem>();
  private locals = 0;

  /** Record an id a `turn` or `command` reply named. An id already held keeps its item: a seat never
   *  names one id twice, so a caller checks {@link get} first and records a repeat with
   *  {@link unconfirmed}. */
  sent(id: string, kind: SentKind, label: string, at: number): SentItem {
    const item: SentItem = { id, kind, label, state: { kind: "queued" }, at };
    if (!this.items.has(id)) this.items.set(id, item);
    return this.items.get(id)!;
  }

  /** Take a state from `command-state` or `command-cancel`. A state at or below the one held is
   *  dropped, and a final state is never replaced. Returns the item as kept. */
  update(id: string, state: CommandState): SentItem | undefined {
    const item = this.items.get(id);
    if (!item || isFinal(item.state) || rank(state) <= rank(item.state)) return item;
    const next = { ...item, state };
    this.items.set(id, next);
    return next;
  }

  /** No process answered `command-state` or `command-cancel` for the item. One never seen to end is
   *  `lost`; one already final keeps its state. */
  unanswered(id: string, message: string): SentItem | undefined {
    const item = this.items.get(id);
    if (!item || isFinal(item.state)) return item;
    const next: SentItem = { ...item, state: { kind: "lost", message } };
    this.items.set(id, next);
    return next;
  }

  /** Record something the owner sent that the seat may have taken with no usable id to follow it
   *  by: a refusal whose effect is `executed` or `unknown`, or a reply naming no id or one already
   *  held. It is `lost` from the start, under a local id, so it shows and is never sent again. */
  unconfirmed(kind: SentKind, label: string, at: number, message: string): SentItem {
    const item: SentItem = { id: `local-${++this.locals}`, kind, label, state: { kind: "lost", message }, at };
    this.items.set(item.id, item);
    return item;
  }

  get(id: string): SentItem | undefined {
    return this.items.get(id);
  }

  /** Every item, oldest first. */
  list(): SentItem[] {
    return [...this.items.values()];
  }

  /** The items still waiting to start. */
  pending(): SentItem[] {
    return this.list().filter((i) => !isFinal(i.state));
  }
}
