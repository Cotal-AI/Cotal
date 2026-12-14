/**
 * What the steer smokes share about a steer whose words wait in the connector's own list and not yet in
 * the harness's turn. The answer it gets is named here and nowhere else in the core smokes: the typed
 * error `unavailable`, outcome `unknown`, with one `steer-state` detail whose state is `pending`, which
 * keeps the steer output schema and its digest. The other shape is `ok` with `delivered: "pending"`.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerSettled } from "../src/steer-lane.js";

interface Probe {
  readonly ok?: boolean;
  readonly code?: string;
  readonly outcome?: string;
  readonly detail?: { readonly state?: string; readonly id?: string };
  readonly details?: readonly { readonly state?: string; readonly id?: string }[];
}

const detailOf = (answer: unknown): Probe["detail"] => {
  const a = answer as Probe;
  return a.detail ?? a.details?.[0];
};

/** Whether `answer` is the pending answer, as the lane returns it or as a handler throws it. A request
 *  that met a held key did nothing, so its outcome is `not-executed`; the request that handed the words
 *  over answers `unknown`. */
export function isPending(answer: unknown, outcome: "unknown" | "not-executed" = "unknown"): boolean {
  const a = answer as Probe;
  return a.ok !== true && a.code === "unavailable" && a.outcome === outcome && detailOf(answer)?.state === "pending";
}

/** The steer's id as a pending answer names it. */
export function pendingId(answer: unknown): string | undefined {
  return detailOf(answer)?.id;
}

/** How the connector says its words reached the harness's turn or did not. */
export type Settle = "appended" | "dropped";

/** One steer's words held as pending, until the suite settles them. `messageId`, with `appended`, is
 *  the id the connector names the words' message by. */
export interface PendingGate {
  settle(outcome: Settle, messageId?: string): void;
  fail(error: unknown): void;
}

/** A dispatcher whose `steer` resolves `{ pending }` at once, as a connector does that holds the words
 *  in its own list: `pending` settles `appended` once the harness has the row, `dropped` when the turn
 *  ended first, and rejects when the connector lost its way to the harness. Only `open` is a run it
 *  resolves; another is refused before any hand-over. */
export function pendingFake(open = "run-a", slow = false) {
  const gates: PendingGate[] = [];
  const calls: string[] = [];
  const releases: (() => void)[] = [];
  const dispatcher = {
    steerTarget: (run: DisplayedRun) => {
      if (run.runId !== open) throw new SteerRefused("that run is not the open one");
      return `native-${run.runId}`;
    },
    steer: (_handle: string, words: { id: string; text: string }) => {
      calls.push(words.text);
      const pending = new Promise<SteerSettled>((resolve, reject) => gates.push({
        settle: (outcome, messageId) => resolve(outcome === "appended" && messageId !== undefined ? { outcome, messageId } : { outcome }),
        fail: reject,
      }));
      // A lane that never reads `pending` must not turn a failed settle into an unhandled rejection.
      pending.catch(() => {});
      // With `slow`, the connector takes the words but resolves `steer` only when the suite releases it,
      // which lets the hand-over bound pass first.
      if (!slow) return Promise.resolve({ pending });
      return new Promise((resolve) => releases.push(() => resolve({ pending })));
    },
  } as unknown as SteerDispatcher<string>;
  return { dispatcher, gates, calls, releases };
}
