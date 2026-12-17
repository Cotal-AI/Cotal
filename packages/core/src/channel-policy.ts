/**
 * The channel rows an issuer compiled from access rules, folded into one agent credential (SPEC 15.4).
 * Plain data in, plain data out: core knows no rule, tag or evaluator. With none of the policy
 * fields set every list here equals what the agent arm built from `allowPublish` and `allowSubscribe`
 * alone.
 */
import { EVENT_CHANNEL_PREFIX } from "./event-channel.js";
import { eventPayloadReadSubjects, eventPayloadSubject } from "./event-payloads.js";
import { channelRoute } from "./plugin-channel-route.js";
import { assertValidChannel, chatSubject, spacePrefix, subjectsOverlap } from "./subjects.js";
import type { MintOpts } from "./provision-jwt.js";

const OWNER_TOKEN = /^[A-Za-z0-9_]+$/;

/** The `evp` subjects a `read` deny on `channel` (a name or a pattern) also denies (SPEC 15.4). */
function payloadDenySubjects(space: string, channel: string): string[] {
  const evp = `${spacePrefix(space)}.evp`;
  if (channel === ">" || channel === `${EVENT_CHANNEL_PREFIX}>`) return [`${evp}.>`];
  const [root, owner, actor, ...deeper] = channel.split(".");
  if (`${root}.` !== EVENT_CHANNEL_PREFIX || owner === undefined || actor === undefined || deeper.length > 0) return [];
  const actorToken = actor === ">" ? "*" : actor;
  const fits = (token: string): boolean => token === "*" || OWNER_TOKEN.test(token);
  return fits(owner) && fits(actorToken) ? [`${evp}.${owner}.${actorToken}`] : [];
}

/** The payload reader subjects a credential keeps: a row a deny overlaps is omitted, and the wide own-owner row is replaced by one row per actor the deny leaves open. */
function payloadReadsUnder(space: string, owner: string, reads: readonly string[], denied: readonly string[], actors: readonly string[]): string[] {
  const out = new Set<string>();
  const clear = (subject: string): boolean => !denied.some(deny => subjectsOverlap(deny, subject));
  for (const row of reads) {
    if (clear(row)) out.add(row);
    else if (row === eventPayloadSubject(space, owner, "*"))
      for (const actor of actors) if (clear(eventPayloadSubject(space, owner, actor))) out.add(eventPayloadSubject(space, owner, actor));
  }
  return [...out];
}

export interface ChannelPolicy {
  /** Channel names and patterns the credential may post to. */
  readonly publish: string[];
  /** Channel names and patterns the credential may read live and from history. */
  readonly subscribe: string[];
  readonly publishDeny: string[];
  readonly subscribeDeny: string[];
  /** The `evp` subjects the credential reads, and the ones its read forbids deny. */
  readonly payloadReads: string[];
  readonly payloadDeny: string[];
  /** An interactive row's event subscribes: the wide row, or one per actor a deny leaves open. */
  readonly ownEvents: string[];
}

/** Fold the agent options into the lists the agent arm mints rows from. `allowSubscribe` alone confers foreign payload reads: literal and pattern rows never do. */
export function channelPolicy(space: string, pr: { owner: string; actor: string }, opts: MintOpts, mode: "legacy" | "isolated"): ChannelPolicy {
  const exact = opts.allowSubscribe ?? [];
  const policy = {
    publish: [...(opts.allowPublish ?? []), ...(opts.literalPublish ?? [])],
    subscribe: [...exact, ...(opts.literalSubscribe ?? [])],
    denyPublish: opts.denyPublish ?? [],
    denySubscribe: opts.denySubscribe ?? [],
  };
  for (const channel of [...policy.subscribe, ...policy.publish, ...policy.denySubscribe, ...policy.denyPublish]) assertValidChannel(channel);
  const subscribeDeny = policy.denySubscribe.map(channel => channelRoute(space, "*", "*", channel, mode).subject);
  const payloadDeny = policy.denySubscribe.flatMap(channel => payloadDenySubjects(space, channel));
  const actors = opts.eventActors ?? [];
  return {
    publish: policy.publish,
    subscribe: policy.subscribe,
    publishDeny: policy.denyPublish.map(channel => channelRoute(space, pr.owner, pr.actor, channel, mode).subject),
    subscribeDeny,
    payloadReads: payloadReadsUnder(space, pr.owner, eventPayloadReadSubjects(space, pr.owner, exact), payloadDeny, actors),
    payloadDeny,
    ownEvents: opts.ledgerKind === "interactive" ? ownEventRows(space, pr.owner, subscribeDeny, actors) : [],
  };
}

/** An interactive row's own-owner event subscribe: the wide row, or one per actor when a read deny overlaps it. */
function ownEventRows(space: string, owner: string, denied: readonly string[], actors: readonly string[]): string[] {
  const clear = (subject: string): boolean => !denied.some(deny => subjectsOverlap(deny, subject));
  const wide = chatSubject(space, owner, "*", `${EVENT_CHANNEL_PREFIX}${owner}.*`);
  if (clear(wide)) return [wide];
  return actors.map(actor => chatSubject(space, owner, "*", `${EVENT_CHANNEL_PREFIX}${owner}.${actor}`)).filter(clear);
}
