// The dynamic subscription region of CotalEndpoint (join, leave, channel listing and the membership
// feed watches), as an internal component. Moved verbatim from endpoint.ts; the endpoint keeps the
// public methods and forwards to them. Not re-exported by the index.
import type { DeliveryState } from "./endpoint-delivery-state.js";
import type { LifecycleState } from "./endpoint-lifecycle-state.js";
import type { ChannelRegistryState } from "./endpoint-channel-registry-state.js";
import type { ConnectionState } from "./endpoint-connection-state.js";
import { watchCleanupScope } from "./endpoint-reply-waits.js";
import type { EndpointIdentity } from "./endpoint-identity.js";
import type { EndpointParts } from "./endpoint-parts.js";
import type { RuntimeReplay } from "./endpoint-history.js";
import { CONNECTION_RECOVERY_MS, withDeadline } from "./deadline.js";
import { ClosedConnectionError, TimeoutError } from "@nats-io/transport-node";
import { jetstreamManager, JetStreamApiCodes, type JetStreamManager, type JsMsg, type PushConsumer } from "@nats-io/jetstream";
import { Kvm, type KV, type KvEntry } from "@nats-io/kv";
import { Bucket, KvWatchInclude } from "@nats-io/kv/internal";
import { effectiveDeliveryClass } from "./channels.js";
import { projectChannelGrants } from "./channel-grants.js";
import { isRoutedPluginChannel } from "./endpoint-channel-route.js";
import { isPublishPermissionDenied } from "./endpoint-dial.js";
import type { ChannelMember } from "./endpoint-options.js";
import { isJetStreamMissing } from "./jetstream-missing.js";
import { lastKvEntries } from "./kv-scan.js";
import { listMembers } from "./members.js";
import { PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import { chatStream, dmStream, isChannelFamily, isConcreteChannel, isPrincipalOwnerToken, membershipBucket, MEMBERSHIP_FEED_KEY, parseSubject, patternInAllow, subjectMatches } from "./subjects.js";
import type { ChannelConfig, ChannelMembership, MembershipChange, MembershipEntry, MembershipSnapshot, Presence } from "./types.js";

const PLUGIN_HISTORY_ONLY_REASON = "plugin channel posts are retained in channel history, not stored as individual copies";

/** One feed entry, decoded the way {@link CotalEndpoint.readMembership} decodes it: the reserved
 *  heartbeat key carries `asOf`, every other key is one agent's record, and an undecodable record
 *  is a member change with no record (never a crash in the consumer callback). */
function membershipChange(e: KvEntry, update: boolean): MembershipChange {
  const operation = e.operation;
  if (e.key === MEMBERSHIP_FEED_KEY) {
    let asOf: number | undefined;
    if (operation === "PUT") { try { asOf = e.json<{ observedAt: number }>().observedAt; } catch { /* heartbeat garbled; leave undefined */ } }
    return { type: "heartbeat", revision: e.revision, update, asOf };
  }
  let member: MembershipEntry | undefined;
  if (operation === "PUT") {
    try {
      const rec = e.json<ChannelMembership>();
      member = { id: e.key, live: rec.live ?? [], durable: rec.durable ?? [], observedAt: rec.observedAt };
    } catch { /* undecodable: delivered as a change with no record */ }
  }
  return { type: "member", id: e.key, operation, revision: e.revision, update, member };
}
/** How long a reconnect check leaves a watch to the client library while the library is recreating its consumer. The library
 *  retries a failed create after 0, 250, 250, 500, 500, 3000 and then 5000 ms, each jittered by 0.5 to 1.5 times, and each
 *  create waits at most the 5 s API timeout. A healthy recreate is one create, so even a slow one that takes the whole 5 s
 *  finishes well inside 30 s. A recreate that needs four timed-out creates first is done within 27 s even with every delay at
 *  its longest. Ten creates that the broker refuses at once take about 30 s (21 to 44 s). A watch still being recreated after
 *  30 s is not a recreate in flight but one that is not going to finish. */
export const MEMBERSHIP_RECREATE_GRACE_MS = 30_000;

/** The kind of a failure: the name, code and operation of the innermost error in its cause chain and the first six words of
 *  its message, so two plain errors with different messages are different kinds. A word that contains a digit is replaced by
 *  `#`, so counts and most ids do not make a new kind; a word without a digit is kept as it is. */
function errorClass(err: unknown): string {
  let inner = err as { name?: string; code?: unknown; message?: unknown; operation?: unknown; cause?: unknown } | undefined;
  for (let i = 0; i < 6 && inner?.cause !== undefined && inner.cause !== null; i++) inner = inner.cause as typeof inner;
  const words = String(inner?.message ?? "").toLowerCase().replace(/[0-9a-z_]*\d[0-9a-z_]*/g, "#").split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  return `${inner?.name ?? "Error"}/${String(inner?.code ?? "")}/${String(inner?.operation ?? "")}/${words}`;
}

export type MembershipFeedWatch = {
  onChange: (change: MembershipChange) => void;
  onClosed?: (err: Error) => void;
  iter?: { stop(): void };
  consumer?: PushConsumer;
  consumerStream?: string;
  consumerName?: string;
  stopped: boolean;
  arm: Promise<void>;
  streamCreated?: string;
  retired?: { stream: string; name: string }[];
  dirty?: boolean;
  retiredEpoch?: object;
  recreatingSince?: number;
  recheckAt?: number;
  recreatingName?: string;
  running?: boolean;
  wake?: AbortController;
  reportedClass?: string;
  stopPromise?: Promise<void>;
  resolveStop?: () => void;
  rejectStop?: (err: unknown) => void;
};
/** What the subscriptions component reads from its endpoint. State is read when it is used, never
 *  copied, and every method is looked up on the endpoint at call time, so a test that replaces one
 *  of those methods on the endpoint is seen here. A peer part is read from the parts record at call time. */
export interface EndpointSubscriptionsDeps {
  authed: () => boolean;
  notLiveMsg: () => string;
  armJoin: (channels: string[]) => Promise<Map<string, number>>;
  watchConsumerDeleteDenied: (stream: string, name: string, owner: object | undefined) => boolean;
  deleteMembershipConsumer: (jsm: JetStreamManager, stream: string, name: string) => Promise<boolean>;
  emit: (event: string, ...args: unknown[]) => boolean;
}

/** One endpoint's dynamic subscriptions: join and leave mid-session, the channel and retention
 *  listings, and the membership feed's snapshot read and watches with their consumer cleanup.
 *  Internal: `CotalEndpoint` keeps the public methods and forwards to it. */
export class EndpointSubscriptions {
  private readonly joining = new Map<string, Promise<{ joined: boolean; backfilled: number; durable: boolean; reason?: string }>>();
  private readonly replays = new Map<string, RuntimeReplay>();
  private readonly confirmedJoins = new Set<string>();

  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: ConnectionState, private readonly lifecycle: Readonly<LifecycleState>, private readonly channelRegistry: Readonly<ChannelRegistryState>, private readonly delivery: Readonly<DeliveryState>, private readonly deps: EndpointSubscriptionsDeps, private readonly parts: Pick<EndpointParts, "bootMemberships" | "channelDiscovery" | "connection" | "consumers" | "durable" | "durableBackstop" | "history" | "presence" | "reconnection">) {}

  private get authed() { return this.deps.authed(); }
  private notLiveMsg() { return this.deps.notLiveMsg(); }
  private armJoin(channels: string[]) { return this.deps.armJoin(channels); }
  private watchConsumerDeleteDenied(stream: string, name: string, owner: object | undefined) { return this.deps.watchConsumerDeleteDenied(stream, name, owner); }
  private deleteMembershipConsumer(jsm: JetStreamManager, stream: string, name: string) { return this.deps.deleteMembershipConsumer(jsm, stream, name); }
  private emit(event: string, ...args: unknown[]) { return this.deps.emit(event, ...args); }

  /** The channels this endpoint is currently subscribed to (live — reflects join/leave). */
  joinedChannels(): string[] {
    return [...this.identity.channels];
  }

  /**
   * Join a channel mid-session: open a native core subscription (manager-free live read, broker-
   * confirmed against `sub.allow`), capture the stream frontier as the join watermark, backfill its
   * history if replay is on, and — for a `durable`-class channel or a family such as `review.>` when a
   * delivery daemon is present — request a Plane-3 durable backstop (via `ctl.delivery`). Any other
   * pattern stays live only, with a `reason`. Idempotent: re-joining is a no-op (no
   * re-backfill). Returns the backfill count + whether the durable backstop is active (+ a `reason`
   * when a durable channel couldn't get one).
   */
  async joinChannel(
    channel: string,
  ): Promise<{ joined: boolean; backfilled: number; durable: boolean; reason?: string }> {
    const pending = this.joining.get(channel);
    if (pending) return pending;
    const join = this.completeJoin(channel);
    this.joining.set(channel, join);
    try { return await join; } finally {
      this.joining.delete(channel);
      this.confirmedJoins.delete(channel);
    }
  }

  private async completeJoin(channel: string) {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());
    const pluginHistoryOnly = isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel);
    if (this.identity.channels.includes(channel))
      return { joined: false, backfilled: 0, durable: this.delivery.plane3Channels.has(channel),
        ...(pluginHistoryOnly ? { reason: PLUGIN_HISTORY_ONLY_REASON } : {}) };
    // The delivery class below comes from the cache, so a seat reads it current before joining.
    if (this.parts.channelDiscovery.readsChannelsOnDemand) await this.parts.channelDiscovery.readChannels();
    if (pluginHistoryOnly) return this.completePluginJoin(channel);
    const retry = this.replays.get(channel);
    const replay = retry ?? { through: (await this.armJoin([channel])).get(channel)!, beganAt: Date.now(), seq: 0, liveIds: new Set<string>() };
    const startSeq = replay.seq;
    const originalNc = this.conn.nc;
    this.replays.set(channel, replay);
    // Live read (SPEC v0.3): open the native core subscription — MANAGER-FREE, broker-enforced by
    // sub.allow. This is what lets an agent join a channel's live feed on its own. The sub.allow
    // refusal is async — broker-confirm before committing local join state; the subscribe handler
    // ALSO drops a channel on ANY refusal (incl. a late one), so this is not a timing gamble (#13).
    let backfilled = 0;
    const pending = () => !this.lifecycle.stopped && this.replays.get(channel) === replay;
    const rememberLive = (id: string) => { if (pending()) replay.liveIds.add(id); };
    let confirmed = false;
    try {
      this.parts.consumers.subscribeChat(channel, rememberLive);
      await this.confirmJoin(channel);
      confirmed = true;
      this.confirmedJoins.add(channel);
      // Bind the live tail on the same epoch that supplies the replay policy and frontier.
      if (pending() && (this.lifecycle.rebuildPromise || this.conn.nc !== originalNc || originalNc?.isClosed()))
        await this.restoreConfirmedJoin(channel, pending, rememberLive);
      const nc = this.conn.nc;
      if ((retry || nc !== originalNc) && pending()) replay.through = (await this.armJoin([channel])).get(channel)!;
      if (pending()) backfilled = await this.parts.history.backfillRuntimeJoin(channel, replay, pending);
      if (pending() && (this.lifecycle.rebuildPromise || this.conn.nc !== nc || nc?.isClosed())) {
        if (retry || replay.seq !== startSeq)
          throw new Error(`channel history replay did not complete. Delivered ${backfilled} messages before the read ended.`);
        // An empty or disabled replay has no state to recover. Restore its confirmed live join.
        await this.restoreConfirmedJoin(channel, pending, rememberLive);
      }
      if (pending() && this.delivery.chatSubDenied.has(channel))
        throw new Error(`cannot join "${channel}": not within this agent's read ACL (allowSubscribe)`);
    } catch (e) {
      this.parts.consumers.unsubscribeChat(channel);
      if (pending() || !confirmed) {
        if (this.replays.get(channel) === replay && replay.seq === 0 && replay.liveIds.size === 0)
          this.replays.delete(channel);
        throw e;
      }
    }
    const commit = pending();
    this.replays.delete(channel);
    replay.liveIds.clear();
    if (commit) this.identity.channels.push(channel);
    return this.joinResult(channel, backfilled, commit);
  }

  private async completePluginJoin(channel: string) {
    // Capture the frontier only after the live subscription is confirmed. Plugin receipts
    // coalesce overlap with history on the same connection and route epoch.
    this.parts.consumers.subscribeChat(channel);
    try {
      await this.confirmJoin(channel);
      this.confirmedJoins.add(channel);
      const stillJoined = this.parts.consumers.pluginReplayFence(channel);
      const frontier = await this.parts.history.pluginJoinFrontier(channel);
      if (!stillJoined()) throw new Error(`cannot join "${channel}": live subscription could not be confirmed`);
      this.identity.channels.push(channel);
      const backfilled = frontier === undefined ? 0 : await this.parts.history.backfillPluginJoin(channel, frontier, stillJoined);
      return { joined: true, backfilled, durable: false, reason: PLUGIN_HISTORY_ONLY_REASON };
    } catch (error) {
      const i = this.identity.channels.indexOf(channel);
      if (i >= 0) this.identity.channels.splice(i, 1);
      this.parts.consumers.unsubscribeChat(channel);
      throw error;
    }
  }

  private async restoreConfirmedJoin(channel: string, pending: () => boolean, onLive: (id: string) => void): Promise<void> {
    const rebuild = this.lifecycle.rebuildPromise;
    if (rebuild || this.lifecycle.reestablishing || !this.conn.nc || this.conn.nc.isClosed()) {
      const ready = async () => {
        const bound = rebuild ? await rebuild.then(() => true, () => false) : !this.lifecycle.reestablishing;
        if (pending() && (!bound || !this.conn.nc || this.conn.nc.isClosed() || !this.conn.jsm))
          await this.parts.connection.reestablishLoop();
      };
      await withDeadline(ready(), CONNECTION_RECOVERY_MS, () => new Error(this.notLiveMsg()));
    }
    if (pending()) {
      if (!this.conn.nc || this.conn.nc.isClosed() || !this.conn.jsm) throw new Error(this.notLiveMsg());
      this.parts.consumers.subscribeChat(channel, onLive);
      await this.confirmJoin(channel);
    }
  }

  private async confirmJoin(channel: string): Promise<void> {
    try {
      await this.parts.consumers.confirmChatSub();
    } catch (e) {
      throw new Error(`cannot join "${channel}": live subscription could not be confirmed (${(e as Error).message})`);
    }
    if (this.delivery.chatSubDenied.has(channel))
      throw new Error(`cannot join "${channel}": not within this agent's read ACL (allowSubscribe)`);
  }

  private async joinResult(channel: string, backfilled: number, commit: boolean) {
    // Durable backstop. The live core-sub above already delivers (manager-free). For a `durable`-class
    // channel, request a Plane-3 per-member backstop from the server-side delivery daemon (durableJoin via ctl.delivery) so a post reaches a
    // busy/offline turn — the core-sub stays as the live wake-hint, dedup-coalesced with the Plane-3
    // copy by id-dedup. No manager (open dev / manager-less) ⇒ joined LIVE only, surfaced via `reason`
    // (never silent). A `live`-class channel takes no backstop (joined live is the contract). A family
    // (`review.>`) always asks for its row: each channel under it decides its own class at fan-out
    // (#5404). Any other pattern has no backstop, and says so.
    let durable = false;
    let reason: string | undefined;
    const family = isChannelFamily(channel);
    if (!family && !isConcreteChannel(channel))
      reason = "a pattern with * or the root > has no stored copies; follow a concrete channel or a family such as review.>";
    else if (commit && (family || effectiveDeliveryClass(this.channelRegistry.channelConfigs.get(channel), this.channelRegistry.channelDefaults) === "durable")) {
      try {
        const r = await this.parts.durable.durableJoinChannel(channel);
        if (r.durable) {
          this.delivery.plane3Channels.set(channel, r.generation ?? 0);
          durable = true;
        } else {
          reason = r.reason ?? "durable backstop unavailable";
        }
      } catch (e) {
        // No privileged writer (no delivery daemon) or the write was rejected — joined live, backstop
        // unavailable. NOT a join failure: the live subscription is up and authorized.
        reason = `durable backstop unavailable (${(e as Error).message})`;
      }
    }
    return { joined: true, backfilled, durable, ...(reason !== undefined ? { reason } : {}) };
  }

  /** Leave a channel mid-session — MANAGER-FREE for the live read: close the core subscription. Any
   *  Plane-3 membership is tombstoned FIRST at the leave cursor (SPEC §7: leave is
   *  a hard read boundary for the backstop — a pre-leave entry stays deliverable, `seq > leaveCursor` is
   *  denied). FAIL-CLOSED: if the tombstone can't be confirmed the call throws and the leave is NOT
   *  applied (live sub stays up, local mirror intact) so the caller can retry — never close the live
   *  read while the backstop keeps delivering. `legacyDiscoveryMessage` lets the caller supply the
   *  remedy when membership discovery predates lifecycle support, without changing the refusal. */
  async leaveChannel(channel: string, legacyDiscoveryMessage?: string): Promise<{ left: boolean }> {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());
    let left = this.identity.channels.includes(channel) || this.confirmedJoins.has(channel);
    // A concrete channel or family may still have a Plane-3 membership regardless of its current policy.
    // Discover the channel's rows across this principal's lifecycles, including memberships absent
    // from the local mirror. Keep each row's generation guard. fetchMemberships throws on a
    // responder-present error, so a leave whose
    // tombstone can't be confirmed propagates (live sub stays up, mirror intact) for the caller to retry
    // — reporting `left` while the trusted reader keeps transferring to DLV is the fail-open leak. A
    // genuine no-responder (open / no delivery daemon, no Plane-3) means there is no membership to tombstone.
    if (this.authed && !isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel) &&
        (isChannelFamily(channel) || isConcreteChannel(channel))) {
      const memberships = await this.parts.bootMemberships.fetchMemberships(channel);
      if (memberships === undefined && this.delivery.plane3Channels.has(channel))
        await this.parts.durable.durableLeaveChannel(channel, this.delivery.plane3Channels.get(channel));
      for (const member of memberships ?? []) {
        // A daemon before 0.166.0 answers with this lifecycle's rows and no lifecycleUid, so it cannot
        // show an earlier lifecycle's row. Refuse with the remedy rather than leave that row open.
        if (member.lifecycleUid === undefined)
          throw new Error(legacyDiscoveryMessage ?? "the delivery daemon predates lifecycle-aware membership discovery, so this durable leave was not applied and the channel stays joined; restart the daemon at this version (`cotal up` runs it)");
        await this.parts.durable.durableLeaveChannel(channel, member.generation, member.lifecycleUid);
        left = true;
      }
      if (memberships !== undefined) this.delivery.plane3Channels.delete(channel);
    }
    this.parts.consumers.unsubscribeChat(channel);
    this.replays.delete(channel);
    this.confirmedJoins.delete(channel);
    const i = this.identity.channels.indexOf(channel);
    if (i >= 0) this.identity.channels.splice(i, 1);
    return { left };
  }

  /**
   * What the chat stream still holds and what removes the rest. `perSender` is the stream's
   * per-subject cap: a subject is one sender on one channel, and past the cap that sender's oldest
   * message on the channel is discarded. `maxAgeMs` is the stream's age limit. Each is `null` when
   * the stream sets none. `senders` counts each sender's retained messages per channel, so a sender
   * at the cap marks a channel whose retained history has lost that sender's older messages while
   * other senders' messages from the same time remain. `stream` is false when the chat stream does
   * not exist, which holds nothing. `lastSeq` is the stream's newest sequence, 0 when it has none.
   */
  async chatRetention(): Promise<{ perSender: number | null; maxAgeMs: number | null; oldestAt: string | null; senders: { channel: string; sender: string; messages: number }[]; stream: boolean; lastSeq: number }> {
    if (!this.conn.nc) throw new Error(this.notLiveMsg());
    const mgr = await jetstreamManager(this.conn.nc);
    let info;
    try {
      info = await mgr.streams.info(chatStream(this.identity.space), { subjects_filter: ">" });
    } catch (e) {
      // As in listChannels: an absent CHAT stream holds nothing yet; any other failure stays loud.
      if (!isJetStreamMissing(e, JetStreamApiCodes.StreamNotFound)) throw e;
      return { perSender: null, maxAgeMs: null, oldestAt: null, senders: [], stream: false, lastSeq: 0 };
    }
    const senders: { channel: string; sender: string; messages: number }[] = [];
    for (const [subject, messages] of Object.entries(info.state.subjects ?? {})) {
      const p = parseSubject(subject);
      if (p?.kind === "chat" && isPrincipalOwnerToken(p.owner)) senders.push({ channel: p.rest, sender: p.sender, messages });
    }
    const cap = info.config.max_msgs_per_subject;
    const age = info.config.max_age;
    return {
      perSender: typeof cap === "number" && cap > 0 ? cap : null,
      maxAgeMs: typeof age === "number" && age > 0 ? Math.round(age / 1_000_000) : null,
      // The stream's oldest post, of any channel; every post sent before it is gone.
      oldestAt: info.state.messages > 0 ? info.state.first_ts : null,
      senders: senders.sort((a, b) => a.channel.localeCompare(b.channel) || a.sender.localeCompare(b.sender)),
      stream: true,
      lastSeq: info.state.last_seq,
    };
  }

  /** Whether this space's direct-message stream is on its broker. A missing stream is false.
   *  Any other failure, including a permission denial, is raised. */
  async dmStreamPresent(): Promise<boolean> {
    if (!this.conn.nc) throw new Error(this.notLiveMsg());
    try {
      await (await jetstreamManager(this.conn.nc)).streams.info(dmStream(this.identity.space));
      return true;
    } catch (e) {
      if (!isJetStreamMissing(e, JetStreamApiCodes.StreamNotFound)) throw e;
      return false;
    }
  }

  /** One coherent channel model for dashboards: every channel that has messages OR a registry
   *  entry (configured-but-empty), each tagged with its {@link ChannelConfig}. Works even on
   *  observer endpoints (no consumers needed). */
  async listChannels(): Promise<{ channel: string; messages: number; config?: ChannelConfig }[]> {
    const nc = this.conn.nc;
    if (!nc) throw new Error(this.notLiveMsg());
    if (this.parts.channelDiscovery.readsChannelsOnDemand) await this.parts.channelDiscovery.readChannels();
    const mgr = await jetstreamManager(nc);
    // Subjects carry the sender (chat.<sender>.<channel>), so collapse across senders: sum
    // each channel's counts regardless of who published.
    const counts = new Map<string, number>();
    try {
      const info = await mgr.streams.info(chatStream(this.identity.space), { subjects_filter: ">" });
      if (info.state.subjects) {
        for (const [subject, count] of Object.entries(info.state.subjects)) {
          const p = parseSubject(subject);
          // Same surfacing-boundary defense as the message guards: parseSubject splits only, so an
          // old-shape alias (`chat.<nkey>.team.backend`) structurally parses with a raw-nkey owner and a
          // misattributed channel. Reject a non-principal owner token here too, or retained pre-flip
          // subjects would inflate this channel-count surface with phantom channels.
          if (p?.kind === "chat" && isPrincipalOwnerToken(p.owner)) counts.set(p.rest, (counts.get(p.rest) ?? 0) + count);
        }
      }
    } catch (e) {
      // A genuinely absent CHAT stream means there are no retained message counts yet. Every other
      // failure, especially a STREAM.INFO permission denial, means the count view could not be read
      // and must stay loud rather than returning a valid-looking registry-only subset.
      if (!isJetStreamMissing(e, JetStreamApiCodes.StreamNotFound)) throw e;
    }
    if (this.conn.nc !== nc) throw new Error("connection changed while listing channels");
    const channels = new Set<string>([...counts.keys(), ...this.channelRegistry.channelConfigs.keys()]);
    const isolated = this.conn.pluginChannelsEnabled;
    if (isolated) for (const channel of channels) {
      if (isRoutedPluginChannel(true, channel)) channels.delete(channel);
    }
    const permissions = this.parts.connection.admittedPluginPermissions(nc);
    if (permissions) {
      const grants = projectChannelGrants(permissions, { space: this.identity.space, mode: "isolated" })
        .read.filter(({ kind }) => kind === PLUGIN_CHANNEL_ROOT).map(({ channel }) => channel);
      for (const grant of grants) channels.add(grant);
      for (const channel of [...(this.identity.allowSubscribe ?? []), ...this.identity.channels, ...this.delivery.plane3Channels.keys()]) {
        if (isRoutedPluginChannel(true, channel) && patternInAllow(grants, channel, true)) channels.add(channel);
      }
    }
    return [...channels]
      .map((channel) => ({
        channel,
        messages: isRoutedPluginChannel(isolated, channel) ? 0 : counts.get(channel) ?? 0,
        config: isRoutedPluginChannel(isolated, channel) ? undefined : this.channelRegistry.channelConfigs.get(channel),
      }))
      .sort((a, b) => a.channel.localeCompare(b.channel));
  }

  /**
   * Who is a durable member of a channel — read from the privileged members registry (Plane-3),
   * joined with presence for liveness (a member whose peer is gone but lingering shows `live:false`,
   * not a phantom). Only CURRENT, ACTIVATED members (non-tombstoned, and past activation catch-up — a
   * join still completing or that failed catch-up reported durable:false and stays hidden here until
   * confirmed, so this surface never overstates membership). A row is a concrete channel or a family
   * (`review.>`, #5404). Asked for one channel, a family row counts when the channel is durable-class
   * and under it, and a principal with several rows is listed once. The map of every channel keys each
   * row as recorded, so a family's members sit under the family itself (`review.>`), not under each
   * channel it covers. `live`-class channels carry no durable record — membership there
   * is the live core-sub, not tracked here. Privileged read (the members KV is manager-write/read; agents hold no grant), so
   * it is served by the manager, not an agent capability.
   */
  async channelMembers(channel: string): Promise<ChannelMember[]>;
  async channelMembers(): Promise<Map<string, ChannelMember[]>>;
  async channelMembers(
    channel?: string,
  ): Promise<ChannelMember[] | Map<string, ChannelMember[]>> {
    const members = (await listMembers(await this.parts.durableBackstop.membersRegistry())).filter(
      (r) => r.leaveCursor === undefined && r.activated === true,
    );
    const byId = new Map<string, Presence>();
    for (const p of this.parts.presence.values()) byId.set(p.card.id, p);
    const memberForId = (id: string): ChannelMember => {
      const p = byId.get(id);
      return p
        ? { id: p.card.id, name: p.card.name, role: p.card.role, live: p.status !== "offline" && p.status !== "asleep" }
        : { id, name: id, live: false };
    };
    const byName = (a: ChannelMember, b: ChannelMember) => a.name.localeCompare(b.name);

    if (channel !== undefined) {
      const stored = (await this.parts.durableBackstop.deliveryClassFresh(channel)) === "durable";
      const ids = new Set(
        members
          .filter((r) => r.channel === channel || (stored && isChannelFamily(r.channel) && subjectMatches(r.channel, channel)))
          .map((r) => r.owner),
      );
      return [...ids].map(memberForId).sort(byName);
    }

    const map = new Map<string, ChannelMember[]>();
    for (const r of members) {
      const arr = map.get(r.channel);
      const m = memberForId(r.owner);
      if (arr) {
        if (!arr.some((x) => x.id === m.id)) arr.push(m);
      } else {
        map.set(r.channel, [m]);
      }
    }
    for (const arr of map.values()) arr.sort(byName);
    return map;
  }

  /** Lazily open the DERIVED membership FEED KV (`cotal_membership_<space>`; admin/observer read, the
   *  delivery daemon writes it) — the display-only who-is-subscribed view. Distinct from the authoritative
   *  {@link membersRegistry} (`cotal_members_<space>`, the Plane-3 durable-membership source of truth): the
   *  two names look alike, so this one is explicitly "feed". Read-only here; agents hold no grant. */
  private async membershipFeedRegistry(): Promise<KV> {
    if (!this.conn.nc) throw new Error(this.notLiveMsg());
    this.conn.membershipFeedKv ??= await new Kvm(this.conn.nc).open(membershipBucket(this.identity.space));
    return this.conn.membershipFeedKv;
  }

  /**
   * Snapshot the broker-sourced channel-membership feed (admin/observer read): every agent's
   * `{live, durable}` record plus `asOf` — the feed's freshness heartbeat (epoch ms of the daemon's last
   * successful poll, from the reserved {@link MEMBERSHIP_FEED_KEY}). `live` patterns are kept as-is
   * (wildcards preserved); the consumer expands them against the channel registry. `asOf` is undefined
   * when the feed has never been written (no daemon → the dashboard degrades to traffic-only).
   */
  async readMembership(): Promise<MembershipSnapshot> {
    const kv = await this.membershipFeedRegistry();
    const members: MembershipEntry[] = [];
    let asOf: number | undefined;
    // Paged batched Direct Gets, as the on-demand presence read: a few round trips regardless of N,
    // a short page refused rather than reported as the whole feed, and no consumer bound. The scan
    // this replaced bound an ordered consumer per read whose delete the observer and admin profiles
    // may not send (#691), so every dashboard poll left a consumer to the broker's inactive threshold
    // and a refused `CONSUMER.DELETE` line in its log (#4123).
    let entries: KvEntry[];
    try {
      entries = await lastKvEntries(kv);
    } catch (e) {
      if (!isPublishPermissionDenied(e)) throw e;
      throw new Error(
        `membership read refused for ${this.identity.card.id}: this credential may not publish $JS.API.DIRECT.GET.KV_${membershipBucket(this.identity.space)}, the membership feed read (SPEC Appendix B). A credential minted by an older issuer can lack this grant even when newly minted; upgrade the manager or auth service that issues credentials, then mint a new credential. Reusing credentials or reconnecting does not add the grant.`,
        { cause: e },
      );
    }
    for (const e of entries) {
      if (e.key === MEMBERSHIP_FEED_KEY) {
        try { asOf = e.json<{ observedAt: number }>().observedAt; } catch { /* heartbeat garbled; leave undefined */ }
        continue;
      }
      try {
        const rec = e.json<ChannelMembership>();
        members.push({ id: e.key, live: rec.live ?? [], durable: rec.durable ?? [], observedAt: rec.observedAt });
      } catch { /* skip undecodable */ }
    }
    return { asOf, members };
  }

  /** Watch the membership feed for changes (admin/observer): `onChange` receives every KV entry as a
   *  {@link MembershipChange} — the decoded member record (or its deletion), or the feed heartbeat's
   *  `asOf` — so a caller keeps its snapshot current without re-reading the bucket; the entries replayed
   *  when the watch (re)arms carry `update: false` and end with a `replayed` change. The async stop
   *  handle disarms local delivery before resolving. It deletes the broker consumer when permitted;
   *  a known-ungranted delete leaves it to native inactivity reclamation. A feed the cred can't read
   *  (or absent) surfaces as an `error` event and the dashboard keeps its last snapshot. */
  async watchMembership(onChange: (change: MembershipChange) => void, onClosed?: (err: Error) => void): Promise<{ stop(): Promise<void> }> {
    if (this.lifecycle.stopped) throw new Error("endpoint stopped - cannot watch membership");
    const watch: MembershipFeedWatch = { onChange, onClosed, stopped: false, arm: Promise.resolve() };
    this.conn.membershipFeedWatches.add(watch);
    watch.arm = watch.arm.catch(() => {}).then(() => this.armMembershipWatch(watch));
    try { await watch.arm; }
    catch (err) {
      watch.stopped = true;
      this.conn.membershipFeedWatches.delete(watch);
      await this.disarmMembershipWatch(watch);
      throw err;
    }
    return { stop: async () => {
      if (watch.stopPromise) return watch.stopPromise;
      watch.stopped = true;
      watch.wake?.abort();
      watch.stopPromise = new Promise<void>((resolve, reject) => {
        watch.resolveStop = resolve;
        watch.rejectStop = reject;
      });
      watch.arm = watch.arm.catch(() => {}).then(async () => {
        await this.disarmMembershipWatch(watch);
        await this.deleteRetainedMembershipConsumer(watch);
        this.finishMembershipWatchStop(watch);
      }).catch((err) => {
        // A real authorization/server failure remains loud. A terminal close is retained rather than
        // rejected by the cleanup helpers, so its promise stays pending for fresh-epoch cleanup.
        watch.rejectStop?.(err);
      });
      return watch.stopPromise;
    } };
  }

  /** Bind one caller-owned membership-watch intent to the CURRENT connection. Arming is serialized
   *  per intent, so a public watch call cannot race a reconnect rearm into two consumers. */
  private async armMembershipWatch(watch: MembershipFeedWatch): Promise<void> {
    if (watch.stopped) return;
    const kv = await this.membershipFeedRegistry();
    await this.cleanUpBeforeArm(watch);
    if (!(kv instanceof Bucket)) throw new Error("membership watch needs the @nats-io/kv Bucket implementation");
    const { streamInfo: { created } } = await kv.status();
    const cc = kv._buildCC(">", KvWatchInclude.LastValue, { headers_only: false });
    const consumer = await kv.js.consumers.getPushConsumer(kv.stream, cc);
    const info = await consumer.info(true);
    this.parts.connection.recordOwnWatchConsumer(info);
    // The broker resource exists now. Record its identity BEFORE consume() so a concurrent stop or
    // connection close always leaves enough state for strict cleanup or fresh-epoch retry.
    watch.consumer = consumer;
    const permission = this.conn.nc && this.conn.watchDeletePermissions.get(this.conn.nc);
    if (permission) this.conn.watchDeletePermissions.set(consumer, permission);
    watch.consumerStream = info.stream_name;
    watch.consumerName = info.name;
    watch.streamCreated = created;
    // The replay is the bucket's last value per key, bound at `info`; it ends with the entry that
    // leaves nothing pending (the same rule as nats.js `watch()`'s `initializedFn`).
    let replaying = info.num_pending > 0;
    let iter: Awaited<ReturnType<PushConsumer["consume"]>>;
    try {
      iter = await consumer.consume({ callback: (jm: JsMsg) => {
        if (watch.stopped || watch.consumer !== consumer) return;
        const entry = kv.jmToWatchEntry(jm, !replaying);
        watch.onChange(membershipChange(entry, !replaying));
        if (replaying && jm.info.pending === 0) {
          replaying = false;
          watch.onChange({ type: "replayed", revision: entry.revision });
        }
      } });
      watch.iter = iter;
      if (watch.stopped) {
        await this.disarmMembershipWatch(watch);
        return;
      }
      if (!replaying) watch.onChange({ type: "replayed", revision: 0 }); // an empty feed replays nothing
    } catch (err) {
      await this.disarmMembershipWatch(watch);
      throw err;
    }
    iter.closed().then(() => {
      if (watch.stopped || watch.consumer !== consumer) return;
      const err = new Error("membership watch closed");
      watch.onClosed?.(err);
      this.emit("error", err);
    }).catch(() => {});
    void this.followMembershipConsumer(watch, kv, created, consumer, iter).catch(() => {});
  }

  /** Delete what earlier passes retired, then arm. A failed delete never stops an arm: the undeleted identity stays in
   *  the retired list, where a later pass tries it again, and the arm goes on. */
  private async cleanUpBeforeArm(watch: MembershipFeedWatch): Promise<void> {
    try { await this.deleteRetainedMembershipConsumer(watch); } catch { /* kept for a later pass */ }
    this.keepRetiredIdentity(watch, watch);
  }

  private async followMembershipConsumer(watch: MembershipFeedWatch, kv: Bucket, created: string, consumer: PushConsumer, iter: Awaited<ReturnType<PushConsumer["consume"]>>): Promise<void> {
    for await (const status of iter.status()) {
      if (status.type !== "ordered_consumer_recreated") continue;
      watch.arm = watch.arm.catch(() => {}).then(async () => {
        if (watch.stopped || watch.consumer !== consumer) return;
        watch.consumerName = status.name;
        // The native ordered consumer keeps its cursor through a reset. Only the same stream can
        // interpret that cursor; a replacement must replay its current last values instead.
        let current: string;
        try { current = (await kv.status()).streamInfo.created; }
        catch (err) {
          if (!isJetStreamMissing(err, JetStreamApiCodes.StreamNotFound)) throw err;
          return; // a missing stream can be checked again when the consumer is recreated on it
        }
        if (current === created || watch.stopped) return;
        await this.disarmMembershipWatch(watch);
        if (watch.stopped) return;
        try { await this.armMembershipWatch(watch); }
        catch (err) {
          watch.onClosed?.(err as Error);
          throw err;
        }
      });
      // Report the fault without ending the follower when the endpoint has no error listener.
      await watch.arm.catch((err) => this.emit("error", err)).catch(() => {});
    }
    // The library ends its status iterator when it gives up recreating the consumer (after 30 failed creates when it never
    // received anything) and when the consumer is stopped. A watch that was not stopped and still holds this consumer is not
    // alive: mark it so that a pass replaces it.
    if (!watch.stopped && watch.consumer === consumer) {
      watch.iter = undefined;
      this.requestMembershipWatchPass(watch);
    }
  }

  /** Delete identity retained across a failed/closed-epoch consumer object using the CURRENT connection. */
  async deleteRetainedMembershipConsumer(watch: MembershipFeedWatch): Promise<void> {
    await this.deleteRetiredMembershipConsumers(watch);
    if (!watch.consumerStream || !watch.consumerName) return;
    // A terminal close is not deletion success and not a public-stop failure. Keep the identity
    // endpoint-owned; rearmMembershipWatches retries it through the next live JetStream manager.
    if (!this.conn.nc || this.conn.nc.isClosed() || (this.lifecycle.stopped && !this.conn.nativeBound)) return;
    if (this.watchConsumerDeleteDenied(watch.consumerStream, watch.consumerName, this.conn.nc)) {
      watch.consumerStream = undefined; watch.consumerName = undefined;
      return;
    }
    const jsm = await jetstreamManager(this.conn.nc, { checkAPI: false });
    if (await this.deleteMembershipConsumer(jsm, watch.consumerStream, watch.consumerName)) {
      watch.consumerStream = undefined;
      watch.consumerName = undefined;
    }
  }

  private finishMembershipWatchStop(watch: MembershipFeedWatch): void {
    if (!watch.stopped || watch.consumer || watch.iter || watch.consumerStream || watch.consumerName || watch.retired?.length) return;
    this.conn.membershipFeedWatches.delete(watch);
    watch.resolveStop?.();
    watch.resolveStop = undefined;
    watch.rejectStop = undefined;
  }

  /** Stop the local iterator, then delete when permitted. A known-ungranted delete releases local
   *  cleanup custody without a request; the broker reclaims the consumer at its inactive threshold. */
  async disarmMembershipWatch(watch: MembershipFeedWatch): Promise<void> {
    const iter = watch.iter;
    const consumer = watch.consumer;
    watch.iter = undefined;
    watch.consumer = undefined;
    try { iter?.stop(); } catch { /* already closed */ }
    // During shutdown without a live transport, let the broker reclaim the ordered consumer.
    if (consumer && !(this.lifecycle.stopped && !this.conn.nativeBound)) {
      if (watch.consumerStream && watch.consumerName && this.watchConsumerDeleteDenied(watch.consumerStream, watch.consumerName, consumer)) {
        watch.consumerStream = undefined; watch.consumerName = undefined;
        return;
      }
      try {
        const nc = this.conn.nc ?? this.conn.retiringConnection?.nc;
        const deleted = await (nc ? watchCleanupScope.run(nc, () => consumer.delete()) : consumer.delete());
        if (deleted) { watch.consumerStream = undefined; watch.consumerName = undefined; }
      } catch (err) {
        if (membershipConsumerReleased(err)) {
          watch.consumerStream = undefined;
          watch.consumerName = undefined;
        } else {
          const closedEpoch = err instanceof ClosedConnectionError;
          const timeout = err instanceof TimeoutError;
          // Cleanup of an ordered consumer: a delete timeout means the broker did not answer in time,
          // not that the endpoint is unusable. The broker reaps an idle/ephemeral consumer anyway.
          // Throwing here killed a live observer over a slow VPN (#1047). Catch, surface, continue.
          if (timeout || closedEpoch) {
            this.emit("error", err as Error);
          } else {
            throw err;
          }
        }
        // A terminal close leaves stream/name intact. The endpoint-owned stopped intent is retried
        // through the fresh JetStream manager before its public stop promise may resolve.
      }
    }
  }

  /** Rebind every live membership-watch intent after a connection rebuild. */
  async rearmMembershipWatches(): Promise<void> {
    await Promise.all([...this.conn.membershipFeedWatches].map(async (watch) => {
      // clearConnectionScoped already resets a rejected prior arm before scheduling disarm. At this
      // point the queue is the completing cleanup promise; append fresh-epoch cleanup first.
      watch.arm = watch.arm.catch(() => {}).then(async () => {
        await this.disarmMembershipWatch(watch);
        await this.cleanUpBeforeArm(watch);
        if (!watch.stopped) await this.armMembershipWatch(watch);
      });
      try {
        await watch.arm;
        this.finishMembershipWatchStop(watch);
        watch.reportedClass = undefined;
        // A consumer that could not be deleted before the arm is tried again by the loop, paced by its pause.
        if (watch.retired?.length) this.requestMembershipWatchPass(watch);
      } catch (err) {
        // The retry is armed before anything is reported: an emit with no listener throws, and it must not be
        // able to stop the watch from being re-armed or fail the rebuild.
        watch.reportedClass = errorClass(err);
        this.requestMembershipWatchPass(watch);
        try { this.emit("error", err as Error); } catch { /* no error listener: the retry reports through warning */ }
      }
    }));
  }

  /** Check every membership watch after the transport reconnected on the same connection. A watch whose
   *  consumer is still on the broker, on the stream it was armed on, is left alone: the client library
   *  resubscribed it and nothing was lost. Otherwise the broker restarted and took the membership bucket
   *  and the consumer with it, and the bucket is back only once the space boot has run. The watch then
   *  keeps its current consumer until a replacement is armed, so a failed attempt leaves the client's own
   *  recovery in place. */
  rearmMembershipWatchesAfterReconnect(): void {
    for (const watch of this.conn.membershipFeedWatches) this.requestMembershipWatchPass(watch);
  }

  /** The one thing a trigger does: mark the watch dirty and wake its runner. A reconnect, a rebuild that
   *  failed to re-arm, and a failed pass that wants another one all come through here. It starts the runner
   *  when none is running and never compares connections. */
  private requestMembershipWatchPass(watch: MembershipFeedWatch): void {
    if (watch.stopped) return;
    watch.dirty = true;
    watch.wake?.abort();
    if (watch.running) return;
    watch.running = true;
    void this.runMembershipWatch(watch);
  }

  /** The runner of one watch: one loop, running while the watch is dirty. It clears `dirty` before each pass
   *  and clears `running` in the same synchronous step in which it reads `dirty` as false, so a trigger lands
   *  either before that step (and is read) or after it (and starts a new runner). A failed pass sets the
   *  watch dirty again and sleeps on the reconnection pause, which a trigger ends at once. */
  private async runMembershipWatch(watch: MembershipFeedWatch): Promise<void> {
    let failures = 0;
    try {
      for (;;) {
        if (!watch.dirty || watch.stopped || this.lifecycle.stopped || !this.conn.nc || this.conn.nc.isClosed() || this.conn.nc === watch.retiredEpoch) {
          // Without a usable connection, or on one a rebuild is tearing down, the rebuild re-arms the watch itself.
          watch.running = false;
          return;
        }
        watch.dirty = false;
        let failed = false;
        try {
          await this.reviveMembershipWatch(watch);
          failures = 0;
          watch.reportedClass = undefined;
        } catch (err) {
          failed = true;
          this.reportRearmFailure(watch, err);
        }
        if (watch.dirty) { failures = 0; continue; }
        if (!failed && watch.recheckAt !== undefined) {
          // A pass left the watch to the client library, which is recreating its consumer: check again when the grace ends.
          const wait = Math.max(0, watch.recheckAt - Date.now());
          watch.recheckAt = undefined;
          watch.dirty = true;
          watch.wake = new AbortController();
          await this.parts.reconnection.membershipPause(0, watch.wake.signal, wait);
          continue;
        }
        if (!failed) continue;
        watch.dirty = true;
        watch.wake = new AbortController();
        await this.parts.reconnection.membershipPause(failures++, watch.wake.signal);
        if (watch.wake.signal.aborted) failures = 0;
      }
    } catch (err) {
      watch.running = false;
      this.warn(err as Error);
    }
  }

  /** Report a failed re-arm once for a run of failures, and again when the kind of failure changes, so a
   *  permanent failure does not hide behind a transient one that came first. A success starts a new run. */
  private reportRearmFailure(watch: MembershipFeedWatch, err: unknown): void {
    if (watch.stopped) return;
    const kind = errorClass(err);
    if (watch.reportedClass === kind) return;
    watch.reportedClass = kind;
    const pendingDelete = watch.retired?.length && !watch.dirty ? " (the watch is armed; a retired consumer is still waiting to be deleted)" : "";
    this.warn(new Error(`membership watch not fully re-armed after the reconnect${pendingDelete}, retrying: ${(err as Error).message}`, { cause: err }));
  }

  private warn(err: Error): void {
    try { this.emit("warning", err); } catch { /* a throwing listener must not end the retry */ }
  }

  /** One pass: delete what an earlier pass retired and could not delete, arm a replacement when the consumer
   *  or the store is gone, and fail the pass while a retired consumer is still on the broker, so that the
   *  next pass deletes it. A consumer is never deleted twice in one pass. */
  private reviveMembershipWatch(watch: MembershipFeedWatch): Promise<void> {
    watch.arm = watch.arm.catch(() => {}).then(async () => {
      if (watch.stopped || (this.conn.nc && this.conn.nc === watch.retiredEpoch)) return;
      let leftover: unknown;
      if (watch.retired?.length) {
        try { await this.deleteRetiredMembershipConsumers(watch); } catch (err) { leftover = err; }
      }
      if (!(await this.membershipWatchIntact(watch))) await this.replaceMembershipWatch(watch);
      if (leftover !== undefined) throw leftover;
      if (watch.retired?.length) throw new Error("a retired membership consumer could not be deleted yet");
      const graceEnd = watch.recreatingSince === undefined ? undefined : watch.recreatingSince + MEMBERSHIP_RECREATE_GRACE_MS;
      if (graceEnd !== undefined && graceEnd > Date.now()) watch.recheckAt = graceEnd;
    });
    return watch.arm;
  }

  /** True when the watch's consumer is still on the broker and its stream is the one it was armed on. */
  private async membershipWatchIntact(watch: MembershipFeedWatch): Promise<boolean> {
    const { consumerStream, consumerName, streamCreated } = watch;
    if (!watch.iter || !consumerStream || !consumerName || !this.conn.nc) return false;
    const { streamInfo: { created } } = await (await this.membershipFeedRegistry()).status();
    if (created !== streamCreated) return false;
    // The client library renames its consumer when it starts to recreate it and reports the new name only once the broker
    // has answered the create. A different name is a recreate in flight on this store, which the follower reconciles, and it
    // is left to the library for MEMBERSHIP_RECREATE_GRACE_MS. After that the lookup below decides, so a recreate that keeps
    // failing ends in a replacement.
    // The library renames the consumer again on every retry, so the clock is keyed on the recorded name, which stays.
    const libraryName = (watch.consumer as { name?: string } | undefined)?.name;
    if (libraryName === undefined || libraryName === consumerName) watch.recreatingSince = watch.recreatingName = undefined;
    else {
      if (watch.recreatingName !== consumerName) { watch.recreatingSince = Date.now(); watch.recreatingName = consumerName; }
      if (Date.now() - (watch.recreatingSince ?? Date.now()) < MEMBERSHIP_RECREATE_GRACE_MS) return true;
      // The library has already moved its subscription to the new name, so a consumer that still exists under the recorded
      // name delivers to nobody, and its presence says nothing about the watch. It stays where the library's own delete of
      // it is refused, which is what a profile without the delete grant gets. The watch is replaced.
      return false;
    }
    try { await (await jetstreamManager(this.conn.nc, { checkAPI: false })).consumers.info(consumerStream, consumerName); return true; }
    catch (err) {
      if (isJetStreamMissing(err, JetStreamApiCodes.ConsumerNotFound, JetStreamApiCodes.StreamNotFound)) return false;
      throw err;
    }
  }

  /** Arm a replacement, then retire the old consumer. A failed arm puts the old one back and keeps the
   *  identity of any consumer it could not delete for a later pass.
   *
   *  What this does not delete: the client library creates its next consumer under a new name and records that name only when
   *  the broker has answered. A create that the library had already sent when the watch is replaced can land under that name
   *  after the replacement, and the retire step deletes the name this code recorded, not that one. The late consumer has no
   *  subscriber, because the library moved its subscription before it sent the create and the replacement stopped it. The
   *  broker removes it after its inactive threshold, 300 s as the broker reports it for these consumers. How many can exist
   *  at once is not bounded by one: the library calls `reset()` after a failed create, after two missed idle heartbeats and
   *  after a gap in delivery sequence, and the last two do not wait for a create that is still in flight. Each replacement can leave
   *  one such consumer per create the library had in flight at that moment, each for 300 s. Replacements of one watch are
   *  paced by the loop, but the number of creates in flight at one is not bounded by this code. */
  private async replaceMembershipWatch(watch: MembershipFeedWatch): Promise<void> {
    const previous = { iter: watch.iter, consumer: watch.consumer, consumerStream: watch.consumerStream, consumerName: watch.consumerName };
    watch.iter = watch.consumer = watch.consumerStream = watch.consumerName = undefined;
    watch.recreatingSince = watch.recreatingName = watch.recheckAt = undefined;
    try { await this.armMembershipWatch(watch); }
    catch (err) {
      this.keepRetiredIdentity(watch, watch);
      Object.assign(watch, previous);
      throw err;
    }
    const gone: MembershipFeedWatch = { ...watch, ...previous, retired: undefined };
    try {
      await this.disarmMembershipWatch(gone);
      if (!previous.consumer) await this.deleteRetainedMembershipConsumer(gone);
    } catch (err) { this.warn(err as Error); }
    this.keepRetiredIdentity(watch, gone);
  }

  /** Remember a consumer whose delete did not settle, so a later pass deletes it. */
  private keepRetiredIdentity(watch: MembershipFeedWatch, from: Pick<MembershipFeedWatch, "consumerStream" | "consumerName">): void {
    if (!from.consumerStream || !from.consumerName) return;
    (watch.retired ??= []).push({ stream: from.consumerStream, name: from.consumerName });
    if (from === watch) watch.consumerStream = watch.consumerName = undefined;
  }

  private async deleteRetiredMembershipConsumers(watch: MembershipFeedWatch): Promise<void> {
    const retired = watch.retired;
    if (!retired?.length || !this.conn.nc || this.conn.nc.isClosed() || (this.lifecycle.stopped && !this.conn.nativeBound)) return;
    const jsm = await jetstreamManager(this.conn.nc, { checkAPI: false });
    const kept: typeof retired = [];
    let failure: unknown;
    for (const one of retired) {
      if (this.watchConsumerDeleteDenied(one.stream, one.name, this.conn.nc)) continue;
      try { if (!(await this.deleteMembershipConsumer(jsm, one.stream, one.name))) kept.push(one); }
      catch (err) { kept.push(one); failure ??= err; }
    }
    watch.retired = kept;
    if (failure !== undefined) throw failure;
  }
}

/** Delete one membership-watch consumer, swallowing ONLY already-gone and a refused delete. */
export async function deleteMembershipConsumer(jsm: JetStreamManager, stream: string, name: string): Promise<boolean> {
  try { return await jsm.consumers.delete(stream, name); }
  catch (err) {
    if (membershipConsumerReleased(err)) return true;
    throw err;
  }
}

/** A membership-watch delete that leaves nothing to retry: the consumer or its stream is already
 *  gone, or the broker refused the delete because the reading profile holds no stream-wide
 *  CONSUMER.DELETE (#691) and reaps the consumer at its inactive threshold. */
export function membershipConsumerReleased(err: unknown): boolean {
  return (
    isJetStreamMissing(err, JetStreamApiCodes.ConsumerNotFound, JetStreamApiCodes.StreamNotFound)
    || isPublishPermissionDenied(err)
  );
}
