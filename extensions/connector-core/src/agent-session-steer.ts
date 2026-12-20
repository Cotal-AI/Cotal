/**
 * The `session-steer` handler (SPEC 13.22): the agent endpoint's wire face of the session-steer lane.
 * The lane is the runtime's, as the steer lane is, so a re-serve keeps its keys.
 */
import { AGENT_CONTRACTS, EpEnvelopeError, type EpPrincipalCommandDef, type EpPrincipalServeContext, type SessionSteerInput, type SessionSteerOutput } from "@cotal-ai/core";
import { SessionSteerLane, sessionSteerConflict, type SessionSteerAnswer, type SessionSteerAttachment } from "./session-steer-lane.js";

const lanes = new Map<string, SessionSteerLane>();

/** The session-steer lane of runtime `runtimeId`, made on first use. */
export function sessionSteerLaneFor(runtimeId: string, warn: (m: string) => void): SessionSteerLane {
  let lane = lanes.get(runtimeId);
  if (!lane) {
    lane = new SessionSteerLane({ warn });
    lanes.set(runtimeId, lane);
  }
  return lane;
}

const STOPPED: SessionSteerAnswer = { ok: false, code: "unavailable", outcome: "unknown", message: "the agent stopped before it could say whether the words arrived" };

/** The `session-steer` command for one served endpoint, wired to its attachment. */
export function sessionSteerHandler(lane: () => SessionSteerAttachment): EpPrincipalCommandDef {
  return {
    command: "session-steer",
    contract: AGENT_CONTRACTS["session-steer"],
    handler: async (ctx: EpPrincipalServeContext): Promise<SessionSteerOutput> => {
      const args = ctx.request.args as unknown as SessionSteerInput;
      const p = ctx.principal;
      const sent = lane().send({
        text: args.text, key: args.key,
        caller: `${ctx.caller.owner}.${ctx.caller.actor}`, lifecycle: p.uid, runtime: p.runtimeId,
        self: ctx.caller.owner === p.owner && ctx.caller.actor === p.actor,
        deadlineMs: ctx.request.deadlineMs ?? 30_000, receivedAt: ctx.receivedAtMonotonicMs,
        ...(args.lookup === true ? { lookup: true } : {}),
      }, ctx.signal);
      // A dispatch already made is answered by the lane; a serve that stops first answers unknown.
      // The listener goes when the race settles, whichever side wins, so finished calls leave none.
      let onStop!: () => void;
      const stopped = new Promise<SessionSteerAnswer>((resolve) => {
        onStop = () => resolve(STOPPED);
        ctx.signal.addEventListener("abort", onStop, { once: true });
      });
      const answer = await Promise.race([sent, stopped]).finally(() => ctx.signal.removeEventListener("abort", onStop));
      if (answer.ok) return answer.output;
      throw new EpEnvelopeError(answer.code, answer.message, answer.heldId !== undefined ? [sessionSteerConflict(answer.heldId)] : undefined, answer.outcome);
    },
  };
}
