import {
  assertMediatedPostContent, authorizeLiveChannel, EpEnvelopeError, LIVE_CHANNEL_ENDPOINT, liveChannelContracts, MEDIATED_POST_MAX_PAYLOAD, mediatedPostMessage, principalKey,
  LIVE_RIGHTS_ASK_COMMAND, requireLiveChannelRight, type CotalEndpoint, type EpServeContext, type LiveChannelAdmission, type LiveRightsTarget,
  type LiveRightsWireAsk, type LiveRightsWireQuery, type LiveRightsWireAuthority, type ReadRulesWork,
} from "@cotal-ai/core";
import type { DaemonServedEndpoint, ServeScope } from "./endpoint-bind.js";
import { LiveRightsRequests } from "./live-rights-requests.js";
import { LiveChannelMemberships } from "./live-channel-memberships.js";

type Delivery = Pick<CotalEndpoint, "chatFrontier" | "channelHistory" | "retainedChannelAfter" | "publishMediatedPost" | "maxPayload" | "getRoster">;
type ChannelArgs = { channel: string; generation?: string; after?: number; limit?: number };
type PostArgs = { channel: string; id: string; content: string };

const key = (target: LiveRightsTarget) => `${principalKey(target.owner, target.actor).key}.${target.lifecycleUid}`;

export function liveChannelEndpoint(
  delivery: Delivery, admission: LiveChannelAdmission, options: { post?: true; rights?: LiveRightsWireAuthority; ask?: true; readWork?: ReadRulesWork } = {},
): DaemonServedEndpoint {
  if (options.ask && !options.rights?.ask) throw new Error("right requests require a trusted ask authority");
  const { cluster, contracts } = liveChannelContracts(options.post === true, options.ask === true);
  const rights = options.rights && new LiveRightsRequests(admission, options.rights);
  const memberships = new LiveChannelMemberships();
  const authorize = (ctx: EpServeContext, channel: string, action?: "read" | "post") => authorizeLiveChannel(admission, ctx, action, channel);
  const guard = (scope: ServeScope) => scope.fence.check(scope.generation, "the channel operation");

  const join = async (ctx: EpServeContext, scope: ServeScope) => {
    const { channel } = ctx.request.args as ChannelArgs;
    const before = await authorize(ctx, channel);
    const previous = await requireLiveChannelRight(admission.authority, before, "read", channel);
    const cursor = await delivery.chatFrontier();
    const target = await authorize(ctx, channel);
    const decision = await requireLiveChannelRight(admission.authority, target, "read", channel);
    if (previous.cutRevision !== decision.cutRevision || previous.expiredGrants !== decision.expiredGrants)
      throw new EpEnvelopeError("unavailable", "the channel right changed during join; retry the join", undefined, "not-executed");
    guard(scope);
    const membership = memberships.join(key(target), channel, cursor, decision);
    ctx.beforeReply?.(async () => {
      try {
        const current = await authorize(ctx, channel);
        const right = await requireLiveChannelRight(admission.authority, current, "read", channel);
        memberships.require(key(current), channel, membership.generation, membership.cursor, right);
      } catch (error) {
        memberships.leave(key(target), channel, membership.generation);
        throw error;
      }
      return () => { guard(scope); memberships.requireOpen(key(target), channel, membership.generation); };
    });
    return membership;
  };

  const leave = async (ctx: EpServeContext, scope: ServeScope) => {
    const { channel, generation } = ctx.request.args as ChannelArgs;
    const target = await authorize(ctx, channel);
    guard(scope);
    memberships.leave(key(target), channel, generation);
    return {};
  };

  const list = async (ctx: EpServeContext, scope: ServeScope) => {
    const query = ctx.request.args as ChannelArgs | { rights: LiveRightsWireQuery };
    if ("rights" in query) return rights === undefined ? { rights: "unavailable" } : rights.list(ctx, query.rights, () => guard(scope));
    const { channel, limit = 25, after, generation } = query;
    const target = await authorize(ctx, channel);
    const check = async (target: LiveRightsTarget) => {
      try {
        const decision = await requireLiveChannelRight(admission.authority, target, "read", channel);
        if (after !== undefined) memberships.require(key(target), channel, generation, after, decision);
      } catch (error) {
        if (after !== undefined && error instanceof EpEnvelopeError && error.code === "permission-denied")
          memberships.leave(key(target), channel, generation);
        throw error;
      }
    };
    await check(target);
    guard(scope);
    ctx.beforeReply?.(async () => {
      const current = await authorize(ctx, channel);
      await check(current);
      return () => { guard(scope); if (after !== undefined) memberships.requireOpen(key(target), channel, generation); };
    });
    if (after === undefined) {
      const history = await delivery.channelHistory(channel, { limit: limit + 1 });
      return limitPage(ctx, history.slice(-limit).map(message => ({ sequence: 0, message: JSON.stringify(message) })), 0, history.length <= limit, true);
    }
    const page = await delivery.retainedChannelAfter(channel, after, limit);
    return limitPage(ctx, page.entries.map(entry => ({ ...entry, message: JSON.stringify(entry.message) })), page.cursor, page.complete, false);
  };

  const post = async (ctx: EpServeContext, scope: ServeScope) => {
    if (!options.post) throw new EpEnvelopeError("unimplemented", "live channel posting is not enabled", undefined, "not-executed");
    const args = ctx.request.args as PostArgs | { channel: string; check: true };
    const { channel } = args;
    if (!ctx.request.replyExpected)
      throw new EpEnvelopeError("bad-request", "a channel post requires a reply", undefined, "not-executed");
    if ("check" in args) {
      await authorize(ctx, channel, "post");
      guard(scope);
      return { decision: "allowed" };
    }
    const { id, content } = args;
    const material = assertMediatedPostContent(id, content);
    const { owner, actor, uid } = ctx.subject.caller;
    const sender = principalKey(owner, actor).key;
    const name = delivery.getRoster().find(row => row.card.id === sender)?.card.name ?? actor;
    const message = mediatedPostMessage({ space: admission.space, owner, actor, lifecycleUid: uid }, channel, material, name);
    const wire = JSON.stringify(message);
    if (Buffer.byteLength(wire) > delivery.maxPayload || !ctx.replyFits?.({ sequence: Number.MAX_SAFE_INTEGER, duplicate: false, message: wire }, delivery.maxPayload))
      throw new EpEnvelopeError("resource-exhausted", "the channel post or receipt exceeds the delivery budget", undefined, "not-executed");
    await authorize(ctx, channel, "post");
    guard(scope);
    const ack = await delivery.publishMediatedPost(message, uid).catch(error => {
      if (error instanceof EpEnvelopeError) throw error;
      throw new EpEnvelopeError("unavailable", "the broker did not confirm the channel post", undefined, "unknown");
    });
    return { ...ack, message: wire };
  };

  const { readWork } = options;
  return { endpoint: LIVE_CHANNEL_ENDPOINT, cluster, ...(readWork ? { beginWork: () => readWork.begin() } : {}), close: async () => { rights?.close(); }, defs: (scope) => [
    { command: "join", contract: contracts.join!, handler: ctx => join(ctx, scope) },
    { command: "leave", contract: contracts.leave!, handler: ctx => leave(ctx, scope) },
    { command: "list", contract: contracts.list!, handler: ctx => list(ctx, scope) },
    ...(options.post ? [{ command: "post", contract: contracts.post!, handler: (ctx: EpServeContext) => post(ctx, scope) }] : []),
    ...(options.ask && rights ? [{ command: LIVE_RIGHTS_ASK_COMMAND, contract: contracts[LIVE_RIGHTS_ASK_COMMAND]!,
      handler: (ctx: EpServeContext) => rights.ask(ctx, ctx.request.args as unknown as LiveRightsWireAsk, () => guard(scope)) }] : []),
  ] };
}

function limitPage(ctx: EpServeContext, entries: { sequence: number; message: string }[], cursor: number, complete: boolean, history: boolean) {
  for (let count = entries.length; count >= 0; count--) {
    const items = history ? entries.slice(entries.length - count) : entries.slice(0, count);
    const wholePage = count === entries.length;
    const result = { entries: items, cursor: wholePage || history ? cursor : items.at(-1)?.sequence, complete: wholePage && complete };
    if ((count > 0 || entries.length === 0) && items.every(item => item.message.length <= MEDIATED_POST_MAX_PAYLOAD) && ctx.replyFits?.(result, MEDIATED_POST_MAX_PAYLOAD)) return result;
  }
  throw new EpEnvelopeError("resource-exhausted", "a retained channel message exceeds the delivery reply budget", undefined, "not-executed");
}
