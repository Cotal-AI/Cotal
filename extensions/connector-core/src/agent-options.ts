/**
 * The `options` and `set-option` handlers (SPEC 13.22): the agent endpoint's wire face of the option
 * lane. The lane holds the rules; this module turns requests into lane calls and lane answers into
 * replies with their outcome and at most one `details[]` entry.
 *
 * The lane is runtime-scoped, like the steer lane: every agent endpoint the process opens shares the
 * one lane for its dispatcher, and `set-model` runs through the same lane so a model switch and a
 * setting write never overlap. An endpoint attaches before it serves and detaches after its serve
 * stopped.
 */
import {
  AGENT_CONTRACTS, EpEnvelopeError, processRuntime,
  type EpPrincipalCommandDef, type EpPrincipalServeContext,
} from "@cotal-ai/core";
import { OptionLane, type OptionAnswer, type OptionDispatcher, type OptionValue } from "./option-lane.js";

const lanes = new WeakMap<object, OptionLane>();
const noDispatcher = {};

/** The process's option lane for `dispatcher`, made on first use. */
export function optionLaneFor(dispatcher: OptionDispatcher | undefined, o: { warn(m: string): void; onSeq(seq: number): void }): OptionLane {
  const key = dispatcher ?? noDispatcher;
  let lane = lanes.get(key);
  if (!lane) {
    lane = new OptionLane({ dispatcher, warn: o.warn, onSeq: o.onSeq });
    lanes.set(key, lane);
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

/** The `options` and `set-option` commands for one served endpoint, wired to `lane`. */
export function optionHandlers(lane: OptionLane): EpPrincipalCommandDef[] {
  return [
    {
      command: "options",
      contract: AGENT_CONTRACTS.options,
      handler: async (ctx) => {
        bind(lane, ctx);
        return reply(await lane.options(budget(ctx), self(ctx)));
      },
    },
    {
      command: "set-option",
      contract: AGENT_CONTRACTS["set-option"],
      handler: async (ctx) => {
        bind(lane, ctx);
        const { id, value } = ctx.request.args as unknown as { id: string; value: OptionValue };
        return reply(await lane.setOption(id, value, budget(ctx), self(ctx)));
      },
    },
  ];
}
