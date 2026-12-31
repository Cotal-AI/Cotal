/**
 * The observer and admin credentials: read-only live feed, history and presence. With no `governedRead`
 * they carry the stock rows. With it (SPEC 15.4) their chat rows are the compiled reads of one person:
 * no space-wide chat subscribe, no wide CHAT consumer create, and info and fetch rows that name only
 * their own `hist_<readerId>_<n>` readers.
 */
import { eventPayloadReadSubjects, eventPayloadStream, eventPayloadSubject } from "./event-payloads.js";
import { channelPolicy, routesClearOf } from "./channel-policy.js";
import { channelRoute } from "./plugin-channel-route.js";
import type { MintOpts, MintPrincipal } from "./provision-jwt.js";
import {
  channelBucket, chatStream, chatWildcard, deliveryBucket, dmStream, historyReaderConsumer, HISTORY_READERS, membershipBucket, presenceBucket, spacePrefix,
  subjectsOverlap,
} from "./subjects.js";

type Governed = {
  /** The live chat subscribe rows. */
  readonly live: string[];
  /** The filters a pinned history create may carry: the live rows no deny overlaps. */
  readonly creates: string[];
  /** The event payload subscribe rows. */
  readonly payload: string[];
  readonly deny: string[];
};

/** The rows one person's reads compile to. An admin reads the payload rail of the listed actors of its own owner and no wider. */
function governedRows(profile: "observer" | "admin", space: string, pr: MintPrincipal, governed: NonNullable<MintOpts["governedRead"]>, plugin: boolean | undefined): Governed {
  const mode = plugin ? "isolated" : "legacy";
  const policy = channelPolicy(space, pr, governed, mode);
  const routes = policy.subscribe.map(channel => channelRoute(space, "*", "*", channel, mode));
  if (routes.some(route => route.rail.kind !== "chat"))
    throw new Error("permissionsFor: governedRead names a plugin channel, and a governed observer or admin carries no plugin channel rows (SPEC 15.4)");
  const clear = (subject: string): boolean => !policy.payloadDeny.some(deny => subjectsOverlap(deny, subject));
  return {
    live: routes.map(route => route.subject),
    creates: routesClearOf(routes, policy.subscribeDeny).map(route => route.subject),
    payload: profile === "admin" ? [...new Set(governed.eventActors.map(actor => eventPayloadSubject(space, pr.owner, actor)))].filter(clear) : policy.payloadReads,
    deny: [...policy.subscribeDeny, ...policy.payloadDeny],
  };
}

export function observerPermissions(profile: "observer" | "admin", space: string, pr: MintPrincipal, opts: MintOpts): Record<string, unknown> {
  const CHAT = chatStream(space), DM = dmStream(space), PAYLOAD = eventPayloadStream(space);
  const KV = `KV_${presenceBucket(space)}`;
  const CHKV = `KV_${channelBucket(space)}`; // channel registry (read-only for everyone)
  const MEMKV = `KV_${membershipBucket(space)}`; // derived graph membership feed (read-only — dashboard)
  const DLVKV = `KV_${deliveryBucket(space)}`; // delivery lease/readiness (read-only — Component 6 health)
  const inbox = `_INBOX_${pr.connId}.>`;
  const governed = opts.governedRead === undefined ? undefined : governedRows(profile, space, pr, opts.governedRead, opts.pluginChannelsEnabled);
  // Read-only: live feed via tap, history + presence via ephemeral/ordered consumers it
  // creates on CHAT + the presence KV. No chat/inst/svc/ctl publish → can't post.
  //   observer — sub chat.> only; DM_<space>/svc never named → DMs + anycast structurally
  //     invisible (step-6 inbox scoping means it can't sniff deliveries either).
  //   admin — sub widened to the MESSAGING plane, enumerated (SPEC 13.9/13.11): the
  //     dashboard's tap also sees DMs (inst.>) and anycast (svc.>) live, PLUS DM-stream read
  //     verbs so it can backfill DM history. A deliberate god-view over messaging only: a
  //     space-wide `>` would additionally plain-subscribe every v0.4 endpoint request rail
  //     (collecting the reply nonces the queue-qualified-only rule protects) and every
  //     core-only session frame, so the ep/epe/epf/epj/ept/epr/epw/eps/epc planes are
  //     deliberately excluded. DMs are plaintext + ACL-gated, so mint this only for a
  //     trusted audit dashboard. CONSUMER.CREATE on DM_<space> is the DM-confidentiality
  //     surface — granted here ONLY for this elevated read-only profile, never to agents.
  const payload = governed?.payload ?? eventPayloadReadSubjects(space, pr.owner, [], profile === "admin");
  const chatSub = governed?.live ?? [chatWildcard(space)];
  const sub = [
    ...payload,
    ...(profile === "admin" ? [...chatSub, `${spacePrefix(space)}.inst.>`, `${spacePrefix(space)}.svc.>`, inbox] : [...chatSub, inbox]),
  ];
  // History readers (channelHistory, multiChannelHistory, dmHistory) are named consumers keyed on
  // this connection's reader id (see MintPrincipal.readerId). The profile may delete exactly those
  // names and no other consumer: each read deletes its readers when it ends, so polling no
  // longer fills the stream's consumer limit.
  const readerId = pr.readerId ?? pr.connId;
  const readers = Array.from({ length: HISTORY_READERS }, (_, i) => historyReaderConsumer(readerId, i));
  const readerDeletes = (stream: string) => readers.map(name => `$JS.API.CONSUMER.DELETE.${stream}.${name}`);
  // history reader consumer: a multi-filter create can't encode its filter in the subject → bare
  // form; the .> form covers the single-filter named create. A governed credential holds neither: its
  // creates are pinned to its own reader names and one allowed filter each, and its info and fetch rows
  // name only those readers.
  const chatReads = governed === undefined ? [
    `$JS.API.CONSUMER.CREATE.${CHAT}`,
    `$JS.API.CONSUMER.CREATE.${CHAT}.>`,
    `$JS.API.CONSUMER.INFO.${CHAT}.>`,
    `$JS.API.CONSUMER.MSG.NEXT.${CHAT}.>`,
  ] : readers.flatMap(name => [
    ...governed.creates.map(subject => `$JS.API.CONSUMER.CREATE.${CHAT}.${name}.${subject}`),
    `$JS.API.CONSUMER.INFO.${CHAT}.${name}`,
    `$JS.API.CONSUMER.MSG.NEXT.${CHAT}.${name}`,
  ]);
  const allow = [
    `$JS.API.STREAM.INFO.${PAYLOAD}`,
    ...payload.flatMap(subject => readers.map(name => `$JS.API.CONSUMER.CREATE.${PAYLOAD}.${name}.${subject}`)),
    ...readers.flatMap(name => [
      `$JS.API.CONSUMER.INFO.${PAYLOAD}.${name}`,
      `$JS.API.CONSUMER.MSG.NEXT.${PAYLOAD}.${name}`,
    ]),
    ...readerDeletes(PAYLOAD),
    "$JS.API.INFO",
    `$JS.API.STREAM.INFO.${CHAT}`,
    `$JS.API.STREAM.INFO.${KV}`,
    // NO stream-wide CONSUMER.DELETE on any stream this profile reads. Its watch consumers
    // are client-named ordered consumers (`oc_<nuid>_<serial>`, the serial bumped on every
    // rebuild), so the only expressible grant for them is stream-wide, and stream-wide let one
    // observer delete another principal's live watch cursors and the delivery daemon's fan-out
    // durable. The broker reaps those consumers at their inactive threshold instead, and the
    // client treats a refused delete of its own watch consumer as that designed outcome.
    ...chatReads,
    ...readerDeletes(CHAT),
    `$JS.ACK.${CHAT}.>`,
    `$JS.API.CONSUMER.CREATE.${KV}.>`, // kv.watch ordered consumer (roster is public)
    `$JS.API.CONSUMER.INFO.${KV}.>`,
    // Channel registry read (watch + direct kv.get + enriched listChannels) — config is
    // world-readable. STREAM.MSG.GET is the verb kv.get() rides (the bucket has no allow_direct).
    `$JS.API.STREAM.INFO.${CHKV}`,
    `$JS.API.STREAM.MSG.GET.${CHKV}`,
    `$JS.API.CONSUMER.CREATE.${CHKV}.>`,
    `$JS.API.CONSUMER.INFO.${CHKV}.>`,
    // Derived graph-membership feed (broker-sourced who-is-subscribed) — watch + direct kv.get. The
    // silent-reader set is sensitive, so read is admin/observer-only (this elevated profile), never an
    // agent. Read-only: no `$KV.${membershipBucket}` publish — only the `membership-rw` cred writes it.
    `$JS.API.STREAM.INFO.${MEMKV}`,
    `$JS.API.STREAM.MSG.GET.${MEMKV}`,
    // The snapshot read (`readMembership`) is paged batched Direct Gets whose request subject is the
    // bare stream, binding no consumer: this profile may not delete a scan's consumer, so a
    // consumer per read stayed to the inactive threshold and each refused delete was a broker log
    // line. The reply subject is caller-chosen, the same vector the consumer create below already
    // grants on this bucket, so the read reaches no byte the watch could not.
    `$JS.API.DIRECT.GET.${MEMKV}`,
    `$JS.API.CONSUMER.CREATE.${MEMKV}.>`,
    `$JS.API.CONSUMER.INFO.${MEMKV}.>`,
    // Delivery lease/readiness: READ-ONLY (STREAM.INFO + kv.get), the same pair the `agent` arm
    // carries for its non-gating `cotal_channels` health surface. A read-only
    // DIAGNOSTIC profile needs this axis for the same reason an agent does, and more: without it
    // an operator-facing surface can only report the daemon's PROCESS, which is green while the
    // responder is unbound. No `$KV.${deliveryBucket(space)}` publish — the lease has
    // exactly one writer, the `delivery` cred, and that is unchanged here.
    `$JS.API.STREAM.INFO.${DLVKV}`,
    `$JS.API.STREAM.MSG.GET.${DLVKV}`,
    "$JS.FC.>", // ordered-consumer flow control
  ];
  if (profile === "admin") {
    // DM history backfill (dmHistory): same bare-form gotcha as CHAT — filter_subjects is
    // plural so the create lands on the bare subject; the .> form covers named consumers.
    allow.push(
      `$JS.API.STREAM.INFO.${DM}`,
      `$JS.API.CONSUMER.CREATE.${DM}`,
      `$JS.API.CONSUMER.CREATE.${DM}.>`,
      `$JS.API.CONSUMER.INFO.${DM}.>`,
      `$JS.API.CONSUMER.MSG.NEXT.${DM}.>`,
      ...readerDeletes(DM),
      `$JS.ACK.${DM}.>`,
    );
  }
  const deny = governed?.deny ?? [];
  return { sub: { allow: sub, ...(deny.length ? { deny } : {}) }, pub: { allow } };
}
