/**
 * The `steer` handler (SPEC 13.22): the agent endpoint's wire face of the steer lane. The lane holds
 * the rules; this module turns a request into a lane call and a lane answer into a reply, with
 * `error.outcome` and at most one `details[]` entry as the lane gave them.
 *
 * The lane is runtime-scoped: every agent endpoint the process opens shares the one lane for its
 * dispatcher, so a second delivery of one request to an old and a new serve gets one reply and the
 * harness one hand-over. An endpoint attaches before it serves and detaches after its serve stopped.
 */
import { AGENT_CONTRACTS, EpEnvelopeError, type EpPrincipalCommandDef, type EpPrincipalServeContext, type SteerInput, type SteerOutput } from "@cotal-ai/core";
import { SteerLane, type SteerDispatcher } from "./steer-lane.js";

const lanes = new WeakMap<object, SteerLane<unknown>>();
const noDispatcher = {};

/** The process's steer lane for `dispatcher`, made on first use. */
export function steerLaneFor<H>(dispatcher: SteerDispatcher<H> | undefined, warn: (m: string) => void): SteerLane<H> {
  const key = dispatcher ?? noDispatcher;
  let lane = lanes.get(key) as SteerLane<H> | undefined;
  if (!lane) {
    lane = new SteerLane<H>({ dispatcher, warn });
    lanes.set(key, lane as SteerLane<unknown>);
  }
  return lane;
}

/** The `steer` command for one served endpoint, wired to `lane`. */
export function steerHandler<H>(lane: SteerLane<H>): EpPrincipalCommandDef {
  return {
    command: "steer",
    contract: AGENT_CONTRACTS.steer,
    handler: async (ctx: EpPrincipalServeContext): Promise<SteerOutput> => {
      const args = ctx.request.args as unknown as SteerInput;
      // As `notSelf`: an agent never steers its own turn, whatever its row.
      const self = ctx.caller.owner === ctx.principal.owner && ctx.caller.actor === ctx.principal.actor;
      const answer = await lane.steer(
        { text: args.text, run: args.run, key: args.key, envelopeId: ctx.request.id, self },
        { deadlineMs: ctx.request.deadlineMs ?? 30_000, receivedAt: ctx.receivedAtMonotonicMs },
      );
      if (answer.ok) return { id: answer.id, delivered: answer.delivered };
      throw new EpEnvelopeError(answer.code, answer.message, answer.detail ? [answer.detail as unknown as { kind: string }] : undefined, answer.outcome);
    },
  };
}
