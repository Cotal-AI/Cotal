/**
 * The `native-controls`, `native-action` and `native-action-state` handlers (SPEC 13.22, revision
 * 11): the agent endpoint's wire face of the native lane. The lane holds the rules; this module turns
 * requests into lane calls and lane answers into replies with their outcome.
 *
 * The lane is runtime-scoped, like the steer and option lanes: one per runtime id, so the records a
 * serve left with the harness still answer `native-action-state` after a re-serve of that runtime,
 * and two runtimes in one process never share keys, revisions or cursors.
 */
import {
  AGENT_CONTRACTS, AGENT_NATIVE_REPLY_MAX_BYTES, EpEnvelopeError, processRuntime,
  type EpPrincipalCommandDef, type EpPrincipalServeContext, type NativeActionInput, type NativeActionStateInput, type NativeControlsInput,
} from "@cotal-ai/core";
import { NativeLane, type NativeAnswer, type NativeCaller } from "./native-lane.js";

const lanes = new Map<string, NativeLane>();

/** The native lane of runtime `runtimeId`, made on first use. It lives as long as the process, as the
 *  runtime id does. */
export function nativeLaneFor(runtimeId: string, o: { warn(m: string): void }): NativeLane {
  let lane = lanes.get(runtimeId);
  if (!lane) {
    lane = new NativeLane({ warn: o.warn });
    lanes.set(runtimeId, lane);
  }
  return lane;
}

const caller = (ctx: EpPrincipalServeContext): NativeCaller => ({
  self: ctx.caller.owner === ctx.principal.owner && ctx.caller.actor === ctx.principal.actor,
  // The caller triple comes from the request subject the broker authorized, never from the envelope.
  caller: `${ctx.caller.owner}.${ctx.caller.actor}.${ctx.caller.uid}`,
  envelopeId: ctx.request.id,
  runtimeId: ctx.principal.runtimeId,
  fits: (data) => ctx.replyFits(data, AGENT_NATIVE_REPLY_MAX_BYTES),
});
const budget = (ctx: EpPrincipalServeContext) => ({ deadlineMs: ctx.request.deadlineMs ?? 30_000, receivedAt: ctx.receivedAtMonotonicMs });
const bind = (lane: NativeLane, ctx: EpPrincipalServeContext): void =>
  lane.bindRuntime({ id: ctx.principal.runtimeId, startedAt: processRuntime(ctx.principal.uid).startedAt });

function reply<T>(a: NativeAnswer<T>): T {
  if (a.ok) return a.data;
  throw new EpEnvelopeError(a.code, a.message, undefined, a.outcome);
}

/** The three revision 11 commands for one served endpoint, wired to `lane`. */
export function nativeHandlers(lane: NativeLane): EpPrincipalCommandDef[] {
  return [
    {
      command: "native-controls",
      contract: AGENT_CONTRACTS["native-controls"],
      handler: async (ctx) => {
        bind(lane, ctx);
        return reply(await lane.read(ctx.request.args as unknown as NativeControlsInput, budget(ctx), caller(ctx)));
      },
    },
    {
      command: "native-action",
      contract: AGENT_CONTRACTS["native-action"],
      handler: async (ctx) => {
        bind(lane, ctx);
        return reply(await lane.act(ctx.request.args as unknown as NativeActionInput, budget(ctx), caller(ctx)));
      },
    },
    {
      command: "native-action-state",
      contract: AGENT_CONTRACTS["native-action-state"],
      handler: (ctx) => {
        bind(lane, ctx);
        return reply(lane.state(ctx.request.args as unknown as NativeActionStateInput, caller(ctx)));
      },
    },
  ];
}
