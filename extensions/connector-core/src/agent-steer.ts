/**
 * The `steer` handler (SPEC 13.22): the agent endpoint's wire face of the steer lane. The lane holds
 * the rules; this module turns a request into a lane call and a lane answer into a reply, with
 * `error.outcome` and at most one `details[]` entry as the lane gave them.
 *
 * The lane is runtime-scoped: one per runtime id (the OS process and its lifecycle UID, SPEC §6), the
 * id the principal-route subject names. Every serve that runtime opens shares it, each through its own
 * attachment with its own dispatcher, so a second delivery of one request to an old and a new serve
 * gets one reply and the harness one hand-over, also when the new serve wraps the harness afresh. Two
 * runtimes in one process never share keys. A serve attaches before it subscribes and detaches when it
 * starts to stop; the handler passes the serve's abort signal too, so nothing is handed over once the
 * serve stops.
 */
import { AGENT_CONTRACTS, EpEnvelopeError, type EpPrincipalCommandDef, type EpPrincipalServeContext, type SteerInput, type SteerOutput } from "@cotal-ai/core";
import { SteerLane, type SteerAttachment } from "./steer-lane.js";

const lanes = new Map<string, SteerLane<unknown>>();

/** The steer lane of runtime `runtimeId`, made on first use. It lives as long as the process, as the
 *  runtime id does. */
export function steerLaneFor(runtimeId: string, warn: (m: string) => void): SteerLane<unknown> {
  let lane = lanes.get(runtimeId);
  if (!lane) {
    lane = new SteerLane<unknown>({ warn });
    lanes.set(runtimeId, lane);
  }
  return lane;
}

/** The `steer` command for one served endpoint, wired to its attachment. */
export function steerHandler(steer: SteerAttachment<unknown>): EpPrincipalCommandDef {
  return {
    command: "steer",
    contract: AGENT_CONTRACTS.steer,
    handler: async (ctx: EpPrincipalServeContext): Promise<SteerOutput> => {
      const args = ctx.request.args as unknown as SteerInput;
      // As `notSelf`: an agent never steers its own turn, whatever its row.
      const self = ctx.caller.owner === ctx.principal.owner && ctx.caller.actor === ctx.principal.actor;
      const answer = await steer.steer(
        { text: args.text, run: args.run, key: args.key, envelopeId: ctx.request.id, self },
        { deadlineMs: ctx.request.deadlineMs ?? 30_000, receivedAt: ctx.receivedAtMonotonicMs },
        ctx.signal,
      );
      if (answer.ok) return { id: answer.id, delivered: answer.delivered };
      throw new EpEnvelopeError(answer.code, answer.message, answer.detail ? [answer.detail as unknown as { kind: string }] : undefined, answer.outcome);
    },
  };
}
