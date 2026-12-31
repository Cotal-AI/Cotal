/**
 * Steer for a pi session (SPEC 13.22): an owner's words handed to the turn pi is running,
 * bound to both the in-process turn token and the displayed AG-UI `(threadId, runId)`, held until
 * that exact turn reaches its boundary, and confirmed when pi dequeues the steered message.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerPending, type SteerSettled } from "@cotal-ai/connector-core";
import type { PiOpenRun } from "./events.js";

export const PI_STEER_CUSTOM_TYPE = "cotal-steer";

export interface PiSteerDetails {
  readonly version: 1;
  readonly steerId: string;
  readonly runId: string;
}

export interface PiSteerTarget {
  readonly turn: object;
  readonly threadId: string;
  readonly runId: string;
}

export interface PiSteerHost {
  /** Whether this seat publishes its activity, so a run is displayed for a steer to name. */
  readonly armed: boolean;
  /** The run the event plane currently displays as open, with the turn token that produced it. */
  openRun(): PiOpenRun | undefined;
  /** The active pi turn token, undefined when pi is idle or aborting. */
  activeTurn(): object | undefined;
  /** Enqueue the steered message into pi's active turn at the turn boundary. */
  send(message: { customType: string; content: string; display: boolean; details: PiSteerDetails }): void;
}

export interface PiSteer {
  readonly dispatcher: SteerDispatcher<PiSteerTarget>;
  /** True while words are held for the running turn or awaiting pi's dequeue confirmation. */
  readonly pending: boolean;
  onTurnBoundary(turn: object | undefined, stopReason: string | undefined, aborted: boolean): void;
  onMessageStart(message: unknown, turn: object | undefined): void;
  onAgentEnd(): void;
}

interface HeldSteer {
  readonly id: string;
  readonly text: string;
  readonly turn: object;
  readonly threadId: string;
  readonly runId: string;
  dispatched: boolean;
  readonly settle: (outcome: SteerSettled) => void;
  readonly reject: (error: Error) => void;
}

function steerDetailsOf(message: unknown): PiSteerDetails | undefined {
  if (!message || typeof message !== "object") return undefined;
  const value = message as { role?: unknown; customType?: unknown; details?: unknown };
  if (value.role !== "custom" || value.customType !== PI_STEER_CUSTOM_TYPE || !value.details || typeof value.details !== "object")
    return undefined;
  const details = value.details as Partial<PiSteerDetails>;
  return details.version === 1 && typeof details.steerId === "string" && typeof details.runId === "string"
    ? (details as PiSteerDetails) : undefined;
}

function matchesOpen(open: PiOpenRun | undefined, turn: object, threadId: string, runId: string): boolean {
  return open !== undefined && open.turn === turn && open.threadId === threadId && open.runId === runId;
}

/** Build the owner steer controller and its `SteerDispatcher` for one pi runtime. */
export function createPiSteer(host: PiSteerHost): PiSteer {
  const held: HeldSteer[] = [];
  const endEntry = (entry: HeldSteer): void => {
    if (entry.dispatched) entry.reject(new Error("pi did not confirm the dispatched steer in its active turn"));
    else entry.settle({ outcome: "dropped" });
  };
  const endWhere = (match: (entry: HeldSteer) => boolean): void => {
    for (let i = held.length - 1; i >= 0; i--) {
      if (!match(held[i]!)) continue;
      const [entry] = held.splice(i, 1);
      endEntry(entry!);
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
      if (!matchesOpen(open, turn, run.threadId, run.runId)) throw new SteerRefused("the run open now is another one");
      return { turn, threadId: open.threadId, runId: open.runId };
    },
    async steer(target, { id, text }): Promise<SteerPending> {
      if (host.activeTurn() !== target.turn || !matchesOpen(host.openRun(), target.turn, target.threadId, target.runId))
        throw new SteerRefused("that run is not the active turn");
      const pending = new Promise<SteerSettled>((resolve, reject) => {
        held.push({
          id, text, turn: target.turn, threadId: target.threadId, runId: target.runId,
          dispatched: false, settle: resolve, reject,
        });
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
      const open = host.openRun();
      endWhere((entry) => !turn || entry.turn !== turn || !matchesOpen(open, entry.turn, entry.threadId, entry.runId));
      if (!turn || aborted || stopReason === "error" || stopReason === "aborted") return;
      for (const entry of [...held]) {
        if (entry.dispatched) continue;
        try {
          host.send({
            customType: PI_STEER_CUSTOM_TYPE,
            content: entry.text,
            display: true,
            details: { version: 1, steerId: entry.id, runId: entry.runId },
          });
          entry.dispatched = true;
        } catch {
          endWhere((candidate) => candidate.id === entry.id);
        }
      }
    },
    onMessageStart(message, turn) {
      const details = steerDetailsOf(message);
      if (!details) return;
      const index = held.findIndex((entry) => entry.id === details.steerId);
      if (index < 0) return;
      const [entry] = held.splice(index, 1);
      const open = host.openRun();
      if (!turn || entry!.turn !== turn || entry!.runId !== details.runId || !matchesOpen(open, entry!.turn, entry!.threadId, entry!.runId)) {
        entry!.reject(new Error("pi dequeued a steer outside its expected active turn"));
        return;
      }
      entry!.settle({ outcome: "appended" });
    },
    onAgentEnd() {
      for (const entry of held.splice(0)) endEntry(entry);
    },
  };
}
