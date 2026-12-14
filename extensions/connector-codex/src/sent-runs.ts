/**
 * The tie between an owner's turn and the run it shows in (SPEC 13.22 `sent`, plan 5.3 O1), for Codex.
 *
 * Three ids meet here. The agent's read-back store keeps the owner's turn under the id `turn`
 * answered with. Codex answers `turn/start` with its own turn id. The event plane's mapper opens a
 * displayed run when the rollout's `task_started` names that same Codex turn (measured equal on
 * codex-cli 0.170.0, steer-probe-out.json). The tie is made when both halves are known, in either
 * order: the `turn/start` answer and the rollout record travel separately, and either may come first.
 *
 * Each half is held for a bounded time and a bounded count, then dropped. A run with no owner turn
 * waiting (a mesh turn, a TUI turn) is dropped at once, and an owner turn whose run never shows (no
 * event plane, or a turn Codex ended before writing `task_started`) is never reported, so its item
 * stays unplaced.
 */

/** How long one half waits for the other. */
export const SENT_RUN_WAIT_MS = 120_000;
/** How many halves of each kind are held at once. */
const HELD_MAX = 32;

export interface SentRunReport {
  readonly threadId: string;
  readonly runId: string;
}

export class CodexSentRuns {
  /** Owner turns started, by Codex turn id: the store id and when it was held. */
  private readonly turns = new Map<string, { id: string; at: number }>();
  /** Displayed runs opened, by Codex turn id: the run and when it was held. */
  private readonly runs = new Map<string, { run: SentRunReport; at: number }>();

  constructor(
    private readonly report: (id: string, run: SentRunReport) => void,
    private readonly now: () => number = Date.now,
  ) {}

  /** The owner's turn `id` started as Codex's turn `turnId`. */
  turnStarted(id: string, turnId: string): void {
    this.prune();
    const run = this.runs.get(turnId);
    if (run) {
      this.runs.delete(turnId);
      this.report(id, run.run);
      return;
    }
    this.turns.set(turnId, { id, at: this.now() });
    bound(this.turns);
  }

  /** The event plane opened `run` for Codex's turn `turnId`. */
  runOpened(turnId: string, run: SentRunReport): void {
    this.prune();
    const turn = this.turns.get(turnId);
    if (turn) {
      this.turns.delete(turnId);
      this.report(turn.id, run);
      return;
    }
    this.runs.set(turnId, { run, at: this.now() });
    bound(this.runs);
  }

  exportHandoff(): {
    turns: Array<[string, { id: string; at: number }]>;
    runs: Array<[string, { run: SentRunReport; at: number }]>;
  } {
    this.prune();
    return {
      turns: [...this.turns.entries()].map(([k, v]) => [k, { ...v }]),
      runs: [...this.runs.entries()].map(([k, v]) => [k, { run: { ...v.run }, at: v.at }]),
    };
  }

  restoreHandoff(state: {
    turns: ReadonlyArray<readonly [string, { id: string; at: number }]>;
    runs: ReadonlyArray<readonly [string, { run: SentRunReport; at: number }]>;
  }): void {
    this.turns.clear();
    this.runs.clear();
    for (const [k, v] of state.turns) this.turns.set(k, { ...v });
    for (const [k, v] of state.runs) this.runs.set(k, { run: { ...v.run }, at: v.at });
    this.prune();
  }

  private prune(): void {
    const old = this.now() - SENT_RUN_WAIT_MS;
    for (const [k, v] of this.turns) if (v.at < old) this.turns.delete(k);
    for (const [k, v] of this.runs) if (v.at < old) this.runs.delete(k);
  }
}

/** Drop the oldest entries past {@link HELD_MAX}. A Map keeps insertion order. */
function bound(m: Map<string, unknown>): void {
  while (m.size > HELD_MAX) m.delete(m.keys().next().value as string);
}
