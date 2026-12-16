/**
 * Steer for a pi session (SPEC 13.22): an owner's words handed to the turn pi is running,
 * held until pi reaches its turn boundary and confirmed when pi dequeues the steered message.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerPending, type SteerSettled } from "@cotal-ai/connector-core";

export const PI_STEER_CUSTOM_TYPE = "cotal-steer";

export interface PiSteerDetails {
  readonly version: 1;
  readonly steerId: string;
}

export interface PiSteerTarget {
  readonly turn: object;
  readonly threadId: string;
  readonly runId: string;
}

export interface PiSteerHost {
  /** Whether this seat publishes its activity, so a run is displayed for a steer to name. */
  readonly armed: boolean;
  /** The run the event plane currently displays as open. */
  openRun(): DisplayedRun | undefined;
  /** The active pi turn handle, undefined when pi is idle or aborting. */
  activeTurn(): object | undefined;
  /** Enqueue the steered message into pi's active turn at the turn boundary. */
  send(message: { customType: string; content: string; display: boolean; details: PiSteerDetails }): void;
}

export interface PiSteer {
  readonly dispatcher: SteerDispatcher<PiSteerTarget>;
  /** True while words are held for the running turn or awaiting pi's dequeue confirmation. */
  readonly pending: boolean;
  onTurnBoundary(turn: object | undefined, stopReason: string | undefined, aborted: boolean): void;
  onMessageStart(message: unknown): void;
  onAgentEnd(): void;
}

interface HeldSteer {
  readonly id: string;
  readonly text: string;
  readonly turn: object;
  dispatched: boolean;
  readonly settle: (outcome: SteerSettled) => void;
}

function steerIdOf(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const value = message as { role?: unknown; customType?: unknown; details?: unknown };
  if (value.role !== "custom" || value.customType !== PI_STEER_CUSTOM_TYPE || !value.details || typeof value.details !== "object")
    return undefined;
  const details = value.details as Partial<PiSteerDetails>;
  return details.version === 1 && typeof details.steerId === "string" ? details.steerId : undefined;
}

/** Build the owner steer controller and its `SteerDispatcher` for one pi runtime. */
export function createPiSteer(host: PiSteerHost): PiSteer {
  const held: HeldSteer[] = [];
  const dropWhere = (match: (entry: HeldSteer) => boolean): void => {
    for (let i = held.length - 1; i >= 0; i--) {
      if (!match(held[i]!)) continue;
      const [entry] = held.splice(i, 1);
      entry!.settle({ outcome: "dropped" });
    }
  };
  const dispatcher: SteerDispatcher<PiSteerTarget> = {
    reach: "tool-boundary",
    as: "note",
    unsupported: () => (host.armed ? undefined : "this pi seat publishes no activity, so no run is displayed for a steer to name"),
    steerTarget(run: DisplayedRun): PiSteerTarget {
      const turn = host.activeTurn();
      if (!turn) throw new SteerRefused("no turn is running");
      const open = host.openRun();
      if (!open) throw new SteerRefused("no run is open");
      if (open.threadId !== run.threadId || open.runId !== run.runId) throw new SteerRefused("the run open now is another one");
      return { turn, threadId: open.threadId, runId: open.runId };
    },
    async steer(target, { id, text }): Promise<SteerPending> {
      if (host.activeTurn() !== target.turn) throw new SteerRefused("that turn is not running");
      const open = host.openRun();
      if (!open || open.threadId !== target.threadId || open.runId !== target.runId)
        throw new SteerRefused("the run open now is another one");
      const pending = new Promise<SteerSettled>((resolve) => {
        held.push({ id, text, turn: target.turn, dispatched: false, settle: resolve });
      });
      pending.catch(() => {});
      return { pending };
    },
  };

  return {
    dispatcher,
    get pending(): boolean {
      return held.length > 0;
    },
    onTurnBoundary(turn, stopReason, aborted) {
      dropWhere((entry) => entry.turn !== turn);
      if (!turn || aborted || stopReason === "error" || stopReason === "aborted") return;
      for (const entry of [...held]) {
        if (entry.dispatched) continue;
        entry.dispatched = true;
        try {
          host.send({ customType: PI_STEER_CUSTOM_TYPE, content: entry.text, display: true, details: { version: 1, steerId: entry.id } });
        } catch {
          dropWhere((candidate) => candidate.id === entry.id);
        }
      }
    },
    onMessageStart(message) {
      const id = steerIdOf(message);
      if (!id) return;
      const index = held.findIndex((entry) => entry.id === id);
      if (index < 0) return;
      const [entry] = held.splice(index, 1);
      entry!.settle({ outcome: "appended" });
    },
    onAgentEnd() {
      for (const entry of held.splice(0)) entry.settle({ outcome: "dropped" });
    },
  };
}
