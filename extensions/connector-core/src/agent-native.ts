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
  AGENT_CONTRACTS, AGENT_MCP_CHANGE_DETAIL, AGENT_NATIVE_REPLY_MAX_BYTES, EpEnvelopeError, processRuntime,
  type EpPrincipalCommandDef, type EpPrincipalServeContext, type McpChangeInput, type McpConsent, type NativeActionInput, type NativeActionStateInput, type NativeControlsInput,
} from "@cotal-ai/core";
import { McpLane, type McpAnswer } from "./mcp-lane.js";
import { NativeLane, type NativeAnswer, type NativeCaller } from "./native-lane.js";

const lanes = new Map<string, NativeLane>();
const mcpLanes = new Map<string, McpLane>();

/** The MCP change lane of runtime `runtimeId`, made on first use beside its native lane. `consent` is
 *  the connector's value for this launch, and `denied` looks at the setting again; the lane reads no env. */
export function mcpLaneFor(runtimeId: string, native: NativeLane, o: { warn(m: string): void; consent: McpConsent; denied?: () => boolean }): McpLane {
  let lane = mcpLanes.get(runtimeId);
  if (!lane) {
    const consent = o.consent;
    lane = new McpLane(native, { warn: o.warn, consent: () => consent, denied: o.denied });
    mcpLanes.set(runtimeId, lane);
  }
  return lane;
}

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

/** An MCP refusal carries only its fixed reason (SPEC 13.22). */
function mcpReply<T>(a: McpAnswer<T>): T {
  if (a.ok) return a.data;
  throw new EpEnvelopeError(a.code, "refused", [{ kind: AGENT_MCP_CHANGE_DETAIL, reason: a.reason }], a.outcome);
}

/** The three revision 17 commands for one served endpoint, wired to `lane`. */
export function mcpHandlers(lane: McpLane): EpPrincipalCommandDef[] {
  const pin = (ctx: EpPrincipalServeContext): void => lane.bindRuntime({ id: ctx.principal.runtimeId, startedAt: processRuntime(ctx.principal.uid).startedAt });
  return [
    { command: "mcp-templates", contract: AGENT_CONTRACTS["mcp-templates"], handler: (ctx) => {
      pin(ctx);
      return mcpReply(lane.templates(ctx.request.args as { runtimeId: string }, caller(ctx)));
    } },
    { command: "mcp-change", contract: AGENT_CONTRACTS["mcp-change"], handler: async (ctx) => {
      pin(ctx);
      return mcpReply(await lane.change(ctx.request.args as unknown as McpChangeInput, budget(ctx), caller(ctx)));
    } },
    { command: "mcp-change-state", contract: AGENT_CONTRACTS["mcp-change-state"], handler: (ctx) => {
      pin(ctx);
      return mcpReply(lane.state(ctx.request.args as { runtimeId: string; key: string }, caller(ctx)));
    } },
  ];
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
