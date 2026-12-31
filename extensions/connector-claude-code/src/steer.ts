/**
 * Steer for the Claude Code seat (SPEC 13.22): an owner's words handed to the turn Claude Code is
 * running, through the command mod (`hooks/commands.js`).
 *
 * The run a steer names is the one the event plane displays, so the map from a displayed run to
 * Claude Code's turn is the plane's: the run open now and the id of the prompt whose transcript
 * record opened it. The mod checks that id against the prompt the session is on while a main turn
 * runs, which is the expected-turn guard. Without an event plane no run is displayed and there is
 * nothing to name, so steer is unsupported then.
 *
 * What the mod answers, measured on Claude Code 2.1.333:
 * - `queued` after it put the words in its own list for that turn, under the guard. That is not yet
 *   the turn's queue: the turn takes them as this plugin's note with its next request, after its
 *   next tool call or at its end, which the mod holds open for them. Claude Code offers a plugin no
 *   other door into a running turn: a prompt submitted inside one waits for the turn to end.
 * - `refused` from a check made before the queue: no main turn runs, the turn began with another
 *   prompt, or the turn is ending. Nothing was queued.
 * - Anything else, a late answer and a closed socket leave the outcome unknown.
 *
 * So `steer` resolves once the mod holds the words, and says they are pending: it asks the mod to
 * `settle` them, a request the mod parks until Claude Code accepted the words as a row for the turn's
 * next request (`appended`, which does not say a request carried it) or the
 * turn ended without them (`dropped`). A mod that does not hold the steer, a reader that leaves with
 * the settle parked and a failed mod leave the words unknown, never appended.
 *
 * Appended words name the id Claude Code stored their row under. The event mapper shows that row's
 * words under {@link steerMessageId}, so the read-back row names them by the same id.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerPending, type SteerSettled } from "@cotal-ai/connector-core";
import { steerMessageId } from "./agui-map.js";
import type { CommandFeed } from "./command-feed.js";

/** The prompt a displayed run began with, on the session the event plane reads. */
export interface ClaudeSteerTarget {
  readonly threadId: string;
  readonly runId: string;
  readonly promptId: string;
}

/** What the steer dispatcher reads, each at each call: the plane and the socket open after the
 *  agent that owns the dispatcher. */
export interface ClaudeSteerHost {
  /** The seat's command socket. Undefined when the session names no Claude Code process. */
  readonly feed: () => CommandFeed | undefined;
  /** The run the event plane displays as open, with the prompt that opened it. */
  readonly openTurn: () => ClaudeSteerTarget | undefined;
  /** Whether this seat publishes its activity, so a run is displayed at all. */
  readonly armed: () => boolean;
}

/** Claude Code's `steer`. On a seat that publishes no activity, or whose command mod is not
 *  connected, it names that as its `unsupported` cause. */
export function claudeSteer(host: ClaudeSteerHost): SteerDispatcher<ClaudeSteerTarget> {
  return {
    reach: "tool-boundary",
    as: "note",
    unsupported: () => {
      if (!host.armed()) return "this Claude Code seat publishes no activity, so no run is displayed for a steer to name";
      const feed = host.feed();
      return feed ? feed.unsupported() : "this session serves no command socket";
    },
    steerTarget(run: DisplayedRun): ClaudeSteerTarget {
      const open = host.openTurn();
      if (!open) throw new SteerRefused("no run a prompt began is open");
      if (open.threadId !== run.threadId || open.runId !== run.runId) throw new SteerRefused("the run open now is another one");
      return open;
    },
    async steer(target, { text }): Promise<SteerPending> {
      const feed = host.feed();
      if (!feed || feed.unsupported() !== undefined) throw new SteerRefused("the command mod does not serve this session now");
      const answer = await feed.request({ op: "steer", text, prompt: target.promptId });
      if (answer.op === "steer" && answer.outcome === "queued") return { pending: settled(feed, answer.id) };
      if (answer.op === "steer") throw new SteerRefused(answer.reason);
      throw new Error(answer.op === "error" ? `the command mod failed: ${answer.reason}` : `the command mod answered a steer request with ${answer.op}`);
    },
  };
}

/** Ask the mod what became of the words it queued under request `steer`, once it knows. */
async function settled(feed: CommandFeed, steer: string): Promise<SteerSettled> {
  const answer = await feed.request({ op: "settle", steer });
  if (answer.op === "settle" && answer.outcome === "appended") return { outcome: "appended", messageId: steerMessageId(answer.row) };
  if (answer.op === "settle" && answer.outcome === "dropped") return { outcome: "dropped" };
  if (answer.op === "settle") throw new Error("the command mod holds no such steer, so it cannot say whether the turn took the words");
  throw new Error(answer.op === "error" ? `the command mod failed: ${answer.reason}` : `the command mod answered a settle request with ${answer.op}`);
}
