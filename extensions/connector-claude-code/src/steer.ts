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
 * - `queued` after it put the words in its queue for that turn, under the guard. The turn takes
 *   them as this plugin's note with its next request: after its next tool call, or at its end,
 *   which the mod holds open for them. Claude Code offers a plugin no other door into a running
 *   turn: a prompt submitted inside one waits for the turn to end.
 * - `refused` from a check made before the queue: no main turn runs, the turn began with another
 *   prompt, or the turn is ending. Nothing was queued.
 * - Anything else, a late answer and a closed socket leave the outcome unknown.
 */
import { SteerRefused, type DisplayedRun, type SteerDispatcher } from "@cotal-ai/connector-core";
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
    async steer(target, { text }): Promise<void> {
      const feed = host.feed();
      if (!feed || feed.unsupported() !== undefined) throw new SteerRefused("the command mod does not serve this session now");
      const answer = await feed.request({ op: "steer", text, prompt: target.promptId });
      if (answer.op === "steer" && answer.outcome === "queued") return;
      if (answer.op === "steer") throw new SteerRefused(answer.reason);
      throw new Error(answer.op === "error" ? `the command mod failed: ${answer.reason}` : `the command mod answered a steer request with ${answer.op}`);
    },
  };
}
