/**
 * Hermes lifecycle hooks → Cotal presence.
 *
 * The in-gateway Python plugin registers Hermes hooks (`ctx.register_hook`) and forwards each one
 * to this session's connector over connector-core's control socket — the same relay.ts pattern the
 * Claude Code connector uses, just driven from Python instead of a spawned hook binary. All this
 * handle does is move presence: content delivery rides the adapter (see bridge.ts), so hooks never
 * inject or ack — they only set `idle | working | waiting | offline`, and the condition of a model
 * request that failed.
 *
 * Presence is coarse; only events that cross a state boundary move it. The plugin normalizes its
 * Hermes hook names into the `hook_event_name` values switched on below.
 */
import type { HookEvent, MeshAgent } from "@cotal-ai/connector-core";
import { reportedCondition, type PresenceConditionCode } from "@cotal-ai/core";
import type { BridgeServer } from "./bridge.js";

/** Last tool the turn started — so `waiting` (approval) and `working` can name what it's doing. */
let pendingTool: string | undefined;

/** The reasons Hermes gives for a failed model request that name one category. Any other is `failed`. */
const REASON_CODES = new Map<unknown, PresenceConditionCode>([
  ["auth", "auth"],
  ["auth_permanent", "auth"],
  ["billing", "billing"],
  ["rate_limit", "rate_limit"],
  ["upstream_rate_limit", "rate_limit"],
  ["overloaded", "overloaded"],
  ["server_error", "server"],
  ["context_overflow", "context"],
  ["payload_too_large", "context"],
  ["model_not_found", "model"],
  ["format_error", "request"],
  ["content_policy_blocked", "request"],
  ["provider_policy_blocked", "request"],
]);

/** Why Hermes says a model request failed. `source` is Hermes's own reason. */
export const requestFailure = (reported: { source: unknown; status?: unknown; since?: number }) =>
  reportedCondition(REASON_CODES.get(reported.source) ?? "failed", reported);

/** The model request that failed last in each chat whose turn still runs, by Hermes's session id. Hermes runs several
 *  chats at once, and an answer in one says nothing of another. */
const failedRequests = new Map<unknown, ReturnType<typeof reportedCondition>>();
const lastFailure = () => [...failedRequests.values()].at(-1);

async function clearFailure(agent: MeshAgent, session: unknown): Promise<void> {
  if (failedRequests.delete(session)) await agent.setCondition(lastFailure() ?? null);
}

/** A turn whose last model request failed ended without an answer, so its run turns yield `blocked`. */
async function endTurn(agent: MeshAgent, failure: ReturnType<typeof lastFailure>): Promise<void> {
  pendingTool = undefined;
  if (failure) await agent.setCondition(failure).catch(() => {});
  await agent.setStatus("idle", undefined, failure?.message);
  // Now idle: if ambient messages were held while busy, ask the bridge to flush them.
  if (agent.pendingWake() > 0) agent.requestWake();
}

/**
 * Run when the bridge may have gone idle. With no Cotal message or turn in progress, a turn still
 * working has ended without `post_llm_call` or `on_session_end`: a run Hermes gave up on, as when its
 * provider refused the request, returns before both. One that ended through them is idle already.
 */
export async function gatewayIdle(agent: MeshAgent, bridge: Pick<BridgeServer, "idle"> | undefined): Promise<void> {
  if (!bridge?.idle()) return;
  try {
    if (agent.status === "working") await endTurn(agent, lastFailure());
  } catch {
    // presence is best effort, as in every hook
  }
  failedRequests.clear();
}

/** A control-server handler that never reads the hook's connection. */
export const hermesHookHandle = async (agent: MeshAgent, ev: HookEvent, bridge?: Pick<BridgeServer, "idle">): Promise<Record<string, unknown>> => {
  const event = String(ev.hook_event_name ?? "");
  try {
    if (event === "pre_llm_call" || event === "pre_tool_call" || event === "post_llm_call") agent.noteActivity();
    switch (event) {
      case "gateway_startup": // gateway up / adapter connected — present and free
      case "on_session_start":
        // NOT a turn ending. `setStatus` reads working→idle as the seat finishing its turn and
        // auto-yields `done` for every surfaced run turn; a gateway reconnect or a session start
        // that lands mid-turn is a lifecycle event, and routing it through the boundary yielded
        // work the model had not finished (the same defect Claude Code's SessionStart had).
        await agent.resetStatus("idle");
        return {};
      case "pre_llm_call": // a turn is running the model
        await clearFailure(agent, ev.session).catch(() => {});
        await agent.setStatus("working", pendingTool);
        return {};
      case "pre_tool_call": // name the tool without publishing its arguments
        pendingTool = typeof ev.tool_name === "string" && ev.tool_name ? ev.tool_name : undefined;
        await agent.setStatus("working", pendingTool);
        return {};
      case "api_request_error": // a model request failed; Hermes may send it again by itself
        const reported = { source: ev.reason, status: ev.status, since: failedRequests.get(ev.session)?.since };
        const failed = requestFailure(reported);
        failedRequests.delete(ev.session);
        failedRequests.set(ev.session, failed);
        await agent.setCondition(ev.retry === true ? reportedCondition("retrying", reported) : failed);
        return {};
      case "api_request_answered": // a chat's first answer after a failed request
        await clearFailure(agent, ev.session);
        return {};
      case "approval_wait": // Hermes asked for command approval — blocked on a human/peer
        await agent.setStatus("waiting", pendingTool);
        return {};
      case "approval_done": // the approval stopped waiting, and the tool goes on or is refused
        await agent.setStatus("working", pendingTool);
        return {};
      case "post_llm_call": // turn done
      case "on_session_end": {
        const own = failedRequests.get(ev.session);
        // Hermes tells no end of a turn it gave up on. While another chat's request stands failed, the gateway going
        // idle ends this turn, so that the other chat's run turn does not yield `done`.
        if (failedRequests.size > (own ? 1 : 0) && bridge && !bridge.idle()) return {};
        failedRequests.delete(ev.session);
        await endTurn(agent, own);
        return {};
      }
      case "gateway_shutdown":
        await agent.setStatus("offline");
        return {};
      default:
        return {};
    }
  } catch {
    return {}; // never block the gateway
  }
};
