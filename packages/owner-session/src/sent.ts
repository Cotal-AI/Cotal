/**
 * What the owner sent: each `turn`, `command` and `steer` followed by the id its reply named to a final
 * state (SPEC 13.22). A command only moves forward, so a state that ranks below the one held is a
 * stale read and is dropped. When `command-state` or `command-cancel` finds no process to answer,
 * for a command never seen to end, its outcome is unknown: the reader says so and never sends it
 * again. A steer keeps its key and run, so the owner can ask the agent again with the same key, which
 * hands nothing new over and answers what the first request did.
 */
import type { CommandState } from "@cotal-ai/core/agent-contract";
import type { SteerRun } from "./steer.js";

/** What the owner sent. */
export type SentKind = "turn" | "command" | "steer";

/** Where one sent item stands. `lost` is the reader's own state: no process answered for it and it
 *  was never seen to end, so it may or may not have run. */
export type SentState = CommandState | { readonly kind: "lost"; readonly message: string };

export interface SentItem {
  /** The id the seat's reply named, or `local-<n>` for an item the seat may have taken but whose
   *  reply named no usable id. The seat never knows a local id, so nothing is read for it. */
  readonly id: string;
  readonly kind: SentKind;
  /** The turn's or steer's text or the command's name, as the owner sent it. */
  readonly label: string;
  readonly state: SentState;
  /** When the reply named the id, epoch ms of this reader's clock. */
  readonly at: number;
  /** A steer's key, the run it was for, the process it went to (`pin`, the runtime whose steer lane
   *  holds the key) and when it was first sent, epoch ms of this reader's clock. */
  readonly steer?: { readonly key: string; readonly run: SteerRun; readonly pin?: { readonly uid: string; readonly runtimeId: string }; readonly sentAt?: number };
}

const FINAL = new Set(["started", "cancelled", "refused", "unknown", "lost"]);
const rank = (s: SentState): number => (s.kind === "queued" ? 0 : s.kind === "taken" ? 1 : 2);

/** At most this many items are kept: the oldest final ones go first, and only when every item is
 *  still waiting do the oldest waiting ones go. */
export const SENT_ITEMS_MAX = 256;
/** A label keeps at most this many code points, the rest cut and marked. The words themselves stay
 *  with the seat, which `sent-item` reads back. */
export const SENT_LABEL_MAX = 2000;

const shortLabel = (label: string): string => {
  const points = Array.from(label);
  return points.length <= SENT_LABEL_MAX ? label : `${points.slice(0, SENT_LABEL_MAX).join("")}…`;
};

/** True when nothing more will happen to the item. */
export function isFinal(state: SentState): boolean {
  return FINAL.has(state.kind);
}

/** The items the owner sent this session, by id, in the order they were sent. Past
 *  {@link SENT_ITEMS_MAX} items the oldest final ones are dropped, then the oldest waiting ones, and each
 *  label keeps at most {@link SENT_LABEL_MAX} code points. */
export class SentTracker {
  private readonly items = new Map<string, SentItem>();
  private locals = 0;

  constructor(private readonly max = SENT_ITEMS_MAX, private readonly onDrop: (id: string) => void = () => {}) {}

  /** Drop the oldest final items past the bound. When every item is still waiting and the tracker is
   *  past the bound anyway, the oldest waiting ones go as well: a bound that holds only while the
   *  seat answers is no bound. A dropped waiting item is still the seat's to report; the read-back
   *  list (`sent`) shows it. */
  private bound(): void {
    if (this.items.size <= this.max) return;
    for (const [id, item] of this.items) {
      if (this.items.size <= this.max) break;
      if (!isFinal(item.state)) continue;
      this.items.delete(id);
      this.onDrop(id);
    }
    for (const id of this.items.keys()) {
      if (this.items.size <= this.max) break;
      this.items.delete(id);
      this.onDrop(id);
    }
  }

  /** Take the states the seat's read-back list shows for items this tracker holds (SPEC 13.22: only
   *  a list changes an item's status). Each moves forward only, as with `command-state`, so an item
   *  the seat has seen end is final here too, and can be dropped by the bound. */
  reconcile(rows: Iterable<{ readonly id: string; readonly status: string; readonly code?: string }>): void {
    for (const r of rows) {
      if (!this.items.has(r.id)) continue;
      const state: CommandState | undefined =
        r.status === "queued" || r.status === "taken" || r.status === "started" || r.status === "cancelled" ? { kind: r.status }
          : r.status === "refused" && (r.code === "not-found" || r.code === "failed-precondition" || r.code === "unavailable") ? { kind: "refused", code: r.code, message: "the agent refused it" }
          : r.status === "unknown" ? { kind: "unknown", code: "internal", message: "the agent does not know whether it ran" }
          : undefined;
      if (state) this.update(r.id, state);
    }
    this.bound();
  }

  /** Record an id a `turn` or `command` reply named. An id already held keeps its item: a seat never
   *  names one id twice, so a caller checks {@link get} first and records a repeat with
   *  {@link unconfirmed}. */
  sent(id: string, kind: SentKind, label: string, at: number): SentItem {
    const item: SentItem = { id, kind, label: shortLabel(label), state: { kind: "queued" }, at };
    if (!this.items.has(id)) this.items.set(id, item);
    const kept = this.items.get(id)!;
    this.bound();
    return kept;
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
   *  held. It is `lost` from the start, under a local id, so it shows and is never sent again. A
   *  steer keeps its key, so a later answer for that key replaces it. */
  unconfirmed(kind: SentKind, label: string, at: number, message: string, steer?: SentItem["steer"]): SentItem {
    const item: SentItem = { id: `local-${++this.locals}`, kind, label: shortLabel(label), state: { kind: "lost", message }, at, ...(steer ? { steer } : {}) };
    this.items.set(item.id, item);
    this.bound();
    return item;
  }

  /** Record a steer the agent named, with the state its answer or its `steer-state` detail gave. A
   *  local item for the same key is replaced in place, since the agent has now said what became of
   *  it; an item already held under `id` only moves forward. Returns the item as kept. */
  steered(id: string, label: string, at: number, state: CommandState, steer: NonNullable<SentItem["steer"]>): SentItem {
    const held = this.items.get(id);
    if (held) return this.update(id, state) ?? held;
    const local = [...this.items.values()].find((i) => i.id.startsWith("local-") && i.steer?.key === steer.key);
    const item: SentItem = { id, kind: "steer", label: shortLabel(label), state, at: local?.at ?? at, steer };
    if (!local) {
      this.items.set(id, item);
      this.bound();
      return item;
    }
    // Keep the owner's order: the item takes the local one's place.
    const entries = [...this.items.entries()].map(([k, v]): [string, SentItem] => (k === local.id ? [id, item] : [k, v]));
    this.items.clear();
    for (const [k, v] of entries) this.items.set(k, v);
    return item;
  }

  /** The steer item held for `key`, if any. */
  byKey(key: string): SentItem | undefined {
    return [...this.items.values()].find((i) => i.steer?.key === key);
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
