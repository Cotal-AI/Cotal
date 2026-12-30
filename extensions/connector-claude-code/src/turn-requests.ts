import type { MeshAgent } from "@cotal-ai/connector-core";

/** How long a turn may go without a hook before its role requests are let go, so that a turn whose end nobody reported
 *  does not keep them for ever. Every tool call and every subagent's tool call runs a hook. */
const SILENT_TURN_MS = 60 * 60_000;

/** The role requests the open turn answers for. A frame that reached Claude Code hands them over, and they stay this
 *  agent's at the broker until the turn ends. A turn that finished, or that a person stopped, completes them. A turn that
 *  failed, or a session that ended inside its turn, leaves them to the queue, which hands them out again. */
export class TurnRequests {
  private keys: readonly string[] = [];
  /** Counts the turns that ended, so that a late receipt is not taken for the next turn's. */
  private turn = 0;
  /** How the last of them ended. */
  private finished = true;
  private heardAt = Date.now();

  /** `asking`: the turn waits for a person, however long that takes. `running`: Claude Code itself still runs. */
  constructor(private readonly asking: () => boolean, private readonly running: () => boolean) {}

  get open(): boolean {
    return this.keys.length > 0;
  }

  /** The turn a frame is built in. */
  get mark(): number {
    return this.turn;
  }

  /** A hook ran, so the turn is alive. */
  heard(): void {
    this.heardAt = Date.now();
  }

  /** The frame built in turn `mark` reached Claude Code with `ids`. Returns the ones that are settled now: all but the
   *  role requests, and those too when that turn has finished. How a turn before the last one ended is not known here, so
   *  a receipt that comes that late leaves its role requests to the queue. */
  shown(agent: MeshAgent, mark: number, ids: readonly string[]): readonly string[] {
    if (mark === this.turn - 1 && this.finished) return ids;
    const rest = agent.carryRequests(ids, () => mark === this.turn && this.running() && (this.asking() || Date.now() - this.heardAt < SILENT_TURN_MS));
    const carried = ids.filter((id) => !rest.includes(id));
    if (mark !== this.turn) agent.releaseInFlight(carried);
    else this.keys = [...new Set([...this.keys, ...carried])];
    return rest;
  }

  /** The turn ended. `finished` is false when it failed or the session ended inside it. */
  end(agent: MeshAgent, finished: boolean): void {
    const keys = this.keys;
    this.keys = [];
    this.turn++;
    this.finished = finished;
    if (!keys.length) return;
    try {
      if (finished) agent.drainInboxDeliveries(keys);
    } catch {
      // An ack that could not be sent leaves the request to the queue.
    } finally {
      agent.releaseInFlight(keys);
    }
  }
}
