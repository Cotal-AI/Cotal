/**
 * The `options` and `set-option` handlers (SPEC 13.22): the agent endpoint's wire face of the option
 * lane. The lane holds the rules; this module turns requests into lane calls and lane answers into
 * replies with their outcome and at most one `details[]` entry.
 *
 * The lane is runtime-scoped, like the steer lane: one per runtime id (the OS process and its
 * lifecycle UID, SPEC §6), so the writes a serve left outstanding still show after a re-serve of
 * that runtime, also one that wraps the harness afresh, and two runtimes in one process never share
 * records or `seq`. `set-model` runs through the same lane so a model switch and a setting write never
 * overlap. A serve attaches before it subscribes, with its connector and its presence listener, and
 * detaches when its close starts, so nothing new reaches the harness while the serve drains.
 */
import {
  AGENT_CONTRACTS, EpEnvelopeError, processRuntime,
  type EpPrincipalCommandDef, type EpPrincipalServeContext,
} from "@cotal-ai/core";
import { OptionLane, type OptionAnswer, type OptionValue } from "./option-lane.js";

const lanes = new Map<string, OptionLane>();

/** The option lane of runtime `runtimeId`, made on first use. It lives as long as the process, as the
 *  runtime id does. */
export function optionLaneFor(runtimeId: string, o: { warn(m: string): void }): OptionLane {
  let lane = lanes.get(runtimeId);
  if (!lane) {
    lane = new OptionLane({ warn: o.warn });
    lanes.set(runtimeId, lane);
  }
  return lane;
}

const self = (ctx: EpPrincipalServeContext): boolean => ctx.caller.owner === ctx.principal.owner && ctx.caller.actor === ctx.principal.actor;
const budget = (ctx: EpPrincipalServeContext) => ({ deadlineMs: ctx.request.deadlineMs ?? 30_000, receivedAt: ctx.receivedAtMonotonicMs });
const bind = (lane: OptionLane, ctx: EpPrincipalServeContext): void =>
  lane.bindRuntime({ id: ctx.principal.runtimeId, startedAt: processRuntime(ctx.principal.uid).startedAt });

function reply<T>(a: OptionAnswer<T>): T {
  if (a.ok) return a.data;
  throw new EpEnvelopeError(a.code, a.message, a.detail ? [a.detail as unknown as { kind: string }] : undefined, a.outcome);
}

/** The `options` and `set-option` commands for one served endpoint, wired to `lane`. Each passes the
 *  serve's abort signal, so a request still waiting when the serve stops is refused, also when the
 *  endpoint itself is stopped rather than the connector's close. */
export function optionHandlers(lane: OptionLane): EpPrincipalCommandDef[] {
  return [
    {
      command: "options",
      contract: AGENT_CONTRACTS.options,
      handler: async (ctx) => {
        bind(lane, ctx);
        return reply(await lane.options(budget(ctx), self(ctx), ctx.signal));
      },
    },
    {
      command: "set-option",
      contract: AGENT_CONTRACTS["set-option"],
      handler: async (ctx) => {
        bind(lane, ctx);
        const { id, value } = ctx.request.args as unknown as { id: string; value: OptionValue };
        return reply(await lane.setOption(id, value, budget(ctx), self(ctx), ctx.signal));
      },
    },
  ];
}
