// The connection bind and teardown of CotalEndpoint, as an internal component: open a connection and bind
// everything that hangs off it, clear the connection-scoped state, close a failed bind, tear down a bind
// that lost a race with stop, stop the endpoint, and report its native connections. It owns its timers,
// the taps, watch consumers and reported subscription denials, the status watch, the supervisor and the
// retry loop, and the KV watch binds and retirements, and it opens and clears the endpoint's
// ConnectionState. Not re-exported by the index.
import type { DeliveryState } from "./endpoint-delivery-state.js";
import type { LifecycleState } from "./endpoint-lifecycle-state.js";
import type { CredentialState } from "./endpoint-credential-state.js";
import type { ChannelRegistryState } from "./endpoint-channel-registry-state.js";
import type { ConnectionState } from "./endpoint-connection-state.js";
import { OBSERVER_CONN_NAME_PREFIX, type EndpointIdentity } from "./endpoint-identity.js";
import type { EndpointParts } from "./endpoint-parts.js";
import { lostPresenceBucketAdvice } from "./endpoint-presence.js";
import { requireBrokerFloor } from "./broker-floor.js";
import { ownsDescribeSentinelReadRefusal } from "./endpoint-caller.js";
import { openChannelRegistry } from "./channels.js";
import { drainAndClose } from "./connection-cleanup.js";
import { withDeadline } from "./deadline.js";
import { watchCleanupScope } from "./endpoint-reply-waits.js";
import { bearerExpiryMs, bearerRenewalDeadlineMs, RepeatedRefusal, dialerFor, authOpts, decodeBearerScope, describeStatusError, expiryAwareErrorEvent, isAuthRejection, isPublishPermissionDenied, kvWatchConsumer, refusedAcknowledgement } from "./endpoint-dial.js";
import type { TransportState } from "./endpoint-options.js";
import { credsRenewalDelayMs } from "./identity.js";
import { connectionAcceptedToken, type IssuedSubjectPermissions, issuedPermitsSubject, readAcceptedRow } from "./issued-authority.js";
import { isJetStreamMissing, isStreamNotFound } from "./jetstream-missing.js";
import { type NativeConnectionBinding, nativeBindingAfter, nativeConnectionBinding, watchNativeConnection } from "./native-connection.js";
import { nextHeartbeat } from "./presence-heartbeat.js";
import { ChannelRegistryReadRefusedError, projectionReadSubject, readPluginChannelRouteProjection } from "./plugin-channel-projection.js";
import { PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import { acceptedChannelAccess, declaredChannelAccess, readPresentedCredential, type AcceptedChannelAccess, type ChannelAccess, type PresentedCredential } from "./endpoint-channel-access.js";
import { PRESENCE_STORAGE } from "./streams.js";
import { presenceBucket, dmStream, dmDurable, parseSubject } from "./subjects.js";
import { isFromSubjectSender, authenticatedMessage, isReadableMessagePart } from "./endpoint-messages.js";
import { hasStoredOrigin } from "./endpoint-provenance.js";
import type { CotalMessage } from "./types.js";
import { type Consumer, type ConsumerInfo, type PushConsumer, JetStreamApiCodes, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { type KV, Kvm } from "@nats-io/kv";
import { PermissionViolationError, RequestError, type NatsConnection } from "@nats-io/transport-node";

/** How long a refused acknowledgement describes the connection. The broker delivers an unacknowledged
 *  message again within this time, so a refusal that lasts renews itself. */
const ACK_REFUSAL_CURRENT_MS = 5 * 60_000;

/** A Direct Get cannot distinguish a missing bucket from an unanswered read. Ask for the
 *  bucket's status and accept only a broker-confirmed absence. */
async function bucketExists(kv: KV): Promise<boolean> {
  try {
    await kv.status();
    return true;
  } catch (error) {
    if (isStreamNotFound(error)) return false;
    throw error;
  }
}

/** What the connection component reads from its endpoint. State is read when it is used, never copied, a
 *  field it reassigns is written back through its setter, and every method is looked up on the endpoint
 *  at call time, so a member a caller replaced on the endpoint is the one that runs. A peer part is read
 *  from the parts record at call time. */
export interface EndpointConnectionDeps {
  authed: () => boolean;
  requireLifecycleUid: (what: string) => string;
  emitRecoverable: (err: Error) => void;
  emit: (event: string, ...args: unknown[]) => boolean;
  listenerCount: (event: string) => number;
}

/** One endpoint's connection bind and teardown. Internal: it owns its timers, taps and watch-consumer
 *  records and writes the shared {@link ConnectionState}, and `CotalEndpoint` keeps the other shared
 *  fields and forwards to it. */
export class EndpointConnection {
  /** Whether the expired-bearer refusal has been surfaced for this outage. */
  private bearerRefusalSurfaced = false;
  private startFailed = false;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private reestablishFlight?: Promise<void>;
  /** The observer feeds {@link tap} was asked for. This is INTENT, re-subscribed by {@link bindTap}
   *  on every (re)connect: a rebuild after an outage the library could not ride out closes the old
   *  connection and every subscription on it, so a tap bound once went silent while the endpoint
   *  reported itself connected again. */
  private readonly taps: { readonly handler: (subject: string, msg: CotalMessage | undefined) => void; readonly subject: string }[] = [];
  /** `$JS.API.CONSUMER.DELETE.<stream>.<prefix>_` for each of this connection's own KV watches and
   *  running membership scans (see {@link recordOwnWatchConsumer}). */
  private readonly ownWatchDeletePrefixes = new Set<string>();
  /** Service iterators and connection status can receive the same subscription denial. */
  private readonly reportedSubRefusals = new WeakSet<PermissionViolationError>();
  /** Consumer deletes of retired presence and channel-registry watches still in flight. A stop
   *  alone leaves each watch's ordered consumer on the broker for its five-minute inactive
   *  threshold (#3914), so {@link stop} and a live-epoch rebuild await these before they close the
   *  connection that carries them, as they do for the lease watch. */
  private readonly kvWatchDeletes = new Set<Promise<void>>();
  /** Presence and channel-registry watch binds still awaiting the broker. One that lands after
   *  {@link stop} or a rebuild moved the epoch retires its watch and starts that delete itself, so
   *  the same two paths wait for these first. */
  private readonly kvWatchBinds = new Set<Promise<unknown>>();
  private readonly projectionWires = new WeakMap<NatsConnection, ReturnType<typeof watchNativeConnection>>();
  private readonly admittedProjection = new WeakMap<NatsConnection, NativeConnectionBinding & { permissions?: IssuedSubjectPermissions }>();
  private userChannelAccess?: { view: ChannelAccess; current: () => boolean };
  /** The rights the presented credential states: no `permissions` when it states none, `undefined` when they cannot be read. */
  private readonly presentedPermissions = new WeakMap<NatsConnection, () => PresentedCredential["rights"]>();
  private readonly presentedScope = new WeakMap<NatsConnection, () => readonly string[] | undefined>();
  /** What the last admitted credential says about channels. No `access` means that it states no rights, or
   *  with `unreadable` that they could not be read. */
  private lastChannelAccess?: { access?: AcceptedChannelAccess; unreadable?: true; current: () => boolean };
  /** The connection whose stored-copy pump a disconnect stopped while its bind was still running. The
   *  bind starts the pump again before it completes. */
  private dlvOwed?: NatsConnection;

  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: ConnectionState, private readonly lifecycle: LifecycleState, private readonly cred: CredentialState, private readonly channelRegistry: ChannelRegistryState, private readonly delivery: Readonly<DeliveryState>, private readonly deps: EndpointConnectionDeps, private readonly parts: Pick<EndpointParts, "anycastRail" | "channelDiscovery" | "consumers" | "credentials" | "deliveryLease" | "deliveryPlane" | "liveness" | "presence" | "principalServe" | "provisioning" | "reconnection" | "subscriptions">) {}

  private get authed() { return this.deps.authed(); }

  private get mayCreatePresenceBucket(): boolean { return !this.authed && !this.identity.readOnce; }

  private createPresenceBucket(kvm: Kvm): Promise<KV> {
    return kvm.create(presenceBucket(this.identity.space), { ttl: this.identity.ttlMs, storage: PRESENCE_STORAGE });
  }

  async restorePresenceBucket(kv: KV, epoch: number): Promise<boolean> {
    const nc = this.conn.nc;
    const current = () => !this.lifecycle.stopped && this.lifecycle.presenceEpoch === epoch && this.conn.kv === kv;
    if (!nc || !this.mayCreatePresenceBucket || !current()) return false;
    // A publish with no responders also looks this way when JetStream is unavailable. Only
    // broker-confirmed stream absence authorizes a create; never alter an existing bucket.
    if (!await bucketExists(kv)) {
      if (!current()) return false;
      await this.createPresenceBucket(new Kvm(nc));
    }
    return current();
  }
  private requireLifecycleUid(what: string): string { return this.deps.requireLifecycleUid(what); }
  private emitRecoverable(err: Error): void { return this.deps.emitRecoverable(err); }
  private emit(event: string, ...args: unknown[]) { return this.deps.emit(event, ...args); }

  /** True only after this exact wire has a valid route. A native reconnect cannot install a new
   *  rail or epoch over the old subscriptions. That requires the full bind path. */
  private async validatePluginChannelProjection(nc: NatsConnection): Promise<boolean> {
    if (this.lifecycle.stopped || this.conn.nc !== nc || nc.isClosed()) return false;
    const optional = this.identity.card.kind === "endpoint";
    if (!this.authed || this.identity.dmOnly || (optional && !this.identity.readChannelRoutingProjection)) return true;
    // A scoped observer can bind without a route, but cannot reuse subscriptions from a known route.
    const mayOmit = optional && !this.admittedProjection.has(nc);
    const publish = this.conn.watchDeletePermissions.get(nc)?.();
    if (mayOmit && publish && !issuedPermitsSubject(publish, projectionReadSubject(this.identity.space))) return true;
    let wire = this.projectionWires.get(nc);
    if (!wire) {
      wire = watchNativeConnection(nc, "plugin channel projection");
      this.projectionWires.set(nc, wire);
    }
    const { serverId, cid } = wire.binding();
    const presented = this.presentedPermissions.get(nc)?.();
    const permissions = presented?.permissions;
    const result = await readPluginChannelRouteProjection(nc, this.identity.space).then(
      (projection) => ({ projection }),
      (error: unknown) => ({ error }),
    );
    if (this.lifecycle.stopped || this.conn.nc !== nc) return false;
    // This status reader keeps moving while the endpoint's status handler awaits the KV read.
    try {
      const current = wire.binding();
      if (current.serverId !== serverId || current.cid !== cid) return false;
    } catch {
      return false;
    }
    if ("error" in result) {
      if (mayOmit && result.error instanceof ChannelRegistryReadRefusedError) return true;
      throw result.error;
    }
    const { enabled, epoch } = result.projection;
    if (this.conn.pluginChannelEpoch !== undefined &&
        (epoch !== this.conn.pluginChannelEpoch || enabled !== this.conn.pluginChannelsEnabled))
      throw new Error("plugin channel routing changed; a full endpoint bind is required");
    this.conn.pluginChannelsEnabled = enabled;
    this.conn.pluginChannelEpoch = epoch;
    const admitted = { serverId, cid, permissions };
    this.admittedProjection.set(nc, admitted);
    if (!this.identity.userMode) {
      const last: NonNullable<EndpointConnection["lastChannelAccess"]> = {
        ...(presented ? { access: permissions && acceptedChannelAccess(this.identity, permissions, enabled) } : { unreadable: true as const }),
        current: () => (presented?.exp === undefined || Date.now() < presented.exp * 1_000) && this.isAdmittedWire(nc, admitted),
      };
      // The credential before it is retired only here, once the broker admitted this one, expired since or not.
      this.lastChannelAccess = last;
      if (last.unreadable && this.identity.doConsume) this.emit("warning", new Error("the channel permissions of this connection's credential could not be read, so its channel rights are unknown and stored channel copies wait; connect with a credential whose permissions this client can read"));
    }
    return true;
  }

  private isAdmittedWire(nc: NatsConnection, admitted: NativeConnectionBinding): boolean {
    if (this.conn.nc !== nc || this.lifecycle.stopped || this.admittedProjection.get(nc) !== admitted) return false;
    try {
      const current = this.projectionWires.get(nc)?.binding();
      return current?.serverId === admitted.serverId && current.cid === admitted.cid;
    } catch { return false; }
  }

  channelAccess(): ChannelAccess {
    const user = this.userChannelAccess;
    if (user) return user.current() ? user.view : { ...user.view, state: "last-known", canRead: () => false, canPost: () => false };
    const last = this.lastChannelAccess;
    const ended = last && !last.current() ? { ended: true as const } : undefined;
    if (last?.access) return ended ? { ...last.access.view, ...ended, state: "last-known", canRead: () => false, canPost: () => false } : last.access.view;
    // Neither the launch lists nor an earlier credential's rights stand in for rights that could not be read.
    if (last?.unreadable) return { ...declaredChannelAccess([], [], "unknown"), unreadable: true, ...ended };
    // A bound credential that states no rights leaves the launch lists as the only ones known, as a bearer does.
    if (!this.authed || ((last || this.identity.userMode) && this.identity.allowSubscribe !== undefined && this.identity.allowPublish !== undefined))
      return { ...declaredChannelAccess(this.identity.allowSubscribe ?? [], this.identity.allowPublish ?? [], this.authed ? "last-known" : "open"), ...ended };
    return { ...declaredChannelAccess([], [], "unknown"), ...ended };
  }

  installChannelAccess(binding: NativeConnectionBinding, permissions: IssuedSubjectPermissions): boolean {
    const nc = this.conn.nc;
    const admitted = nc && this.admittedProjection.get(nc);
    if (!this.identity.userMode || !nc || !admitted || admitted.serverId !== binding.serverId || admitted.cid !== binding.cid ||
        !this.isAdmittedWire(nc, admitted)) return false;
    this.userChannelAccess = { view: acceptedChannelAccess(this.identity, permissions, this.conn.pluginChannelsEnabled).view,
      current: () => this.isAdmittedWire(nc, admitted) };
    return true;
  }

  acceptedChannelAccess(): (AcceptedChannelAccess & { current: () => boolean }) | undefined {
    const last = this.lastChannelAccess;
    if (last?.access && last.current()) return { ...last.access, current: last.current };
  }

  /** Whether the last admitted credential's rights decide about stored copies, those it could not be read for included. */
  hasChannelAccessObservation(): boolean {
    return this.lastChannelAccess?.access !== undefined || this.lastChannelAccess?.unreadable === true;
  }

  /** Whether a static credential's rights start and stop this endpoint's stored-copy pump. */
  private get rightsDriveCopies(): boolean { return this.lastChannelAccess !== undefined && this.identity.doConsume; }

  channelRoutingMode(): "legacy" | "isolated" | undefined {
    const nc = this.conn.nc;
    if (!nc || nc.isClosed() || this.lifecycle.stopped || !this.conn.nativeBound || this.identity.dmOnly) return undefined;
    if (!this.authed) return "legacy";
    const admitted = this.admittedProjection.get(nc);
    return admitted && this.isAdmittedWire(nc, admitted)
      ? this.conn.pluginChannelsEnabled ? "isolated" : "legacy"
      : undefined;
  }

  /** Authenticated publishers may share reserved names only on a confirmed legacy connection. */
  withholdPluginModes(): boolean {
    return this.authed && this.channelRoutingMode() !== "legacy";
  }

  /** Only the credential presented on this admitted wire can contribute plugin discovery rows. */
  admittedPluginPermissions(nc: NatsConnection): IssuedSubjectPermissions | undefined {
    if (this.conn.nc !== nc || this.channelRoutingMode() !== "isolated") return undefined;
    return this.admittedProjection.get(nc)?.permissions;
  }

  private recoverPluginChannelsOnNativeReconnect(nc: NatsConnection): void {
    const wire = this.projectionWires.get(nc);
    if (!this.conn.pluginChannelsEnabled || !wire) return;
    let validated: NativeConnectionBinding;
    try { validated = wire.binding(); }
    catch { return; }
    const epoch = this.conn.pluginChannelEpoch;
    const stillCurrent = () => {
      if (this.lifecycle.stopped || this.conn.nc !== nc || this.conn.pluginChannelEpoch !== epoch) return false;
      try {
        const binding = wire.binding();
        return binding.serverId === validated.serverId && binding.cid === validated.cid;
      } catch {
        return false;
      }
    };
    void this.parts.consumers.recoverPluginChannels(stillCurrent).catch((error: Error) => {
      if (stillCurrent()) this.emitRecoverable(error);
    });
  }

  async bindConnection(refreshStatic = false): Promise<void> {
    this.clearConnectionScoped();
    // Bearer-source endpoints fetch before the FIRST connect, and renew first on a rebuild whose
    // cached token is past its renewal window (a rebuild after a long outage would otherwise
    // present a dead bearer). While renewals are failing, their retry timer owns the source: a
    // fetch here too would add one call to the exchange per rebuild attempt.
    if (this.identity.bearerSource) {
      if (!this.cred.currentBearer) await this.parts.credentials.refreshBearer(true);
      else if (this.cred.bearerRenewalFailures === 0 && Date.now() >= bearerRenewalDeadlineMs(this.cred.currentBearer, this.cred.bearerAdoptedAtMs)) await this.parts.credentials.refreshBearer();
    }
    // Creds-source endpoints likewise fetch before the FIRST connect, and re-fetch on a rebuild
    // whose cached cred is expired or inside its renewal window.
    if (this.identity.credsSource) {
      const stale = !this.cred.currentCreds || credsRenewalDelayMs(this.cred.currentCreds) <= 0;
      if (stale || (refreshStatic && this.identity.doConsume && this.identity.allowPublish !== undefined))
        await this.parts.credentials.refreshCreds(!this.cred.currentCreds);
    }
    // Never dial with material we can already prove is dead. The refresh above is best-effort (a
    // failed renewal emits and retries rather than throwing, so a dead auth service does not
    // instantly drop a still-live mesh), which used to leave the connect below presenting an
    // EXPIRED bearer: a guaranteed denial that still costs a full auth-callout round trip, repeated
    // by the reestablish loop at a flat rate for as long as the process lives. Refuse here instead.
    // The loop's capped backoff paces the retries and re-enters this method, and a renewal that
    // starts working ends its wait; an endpoint with no bearer source cannot renew at all, and says
    // so. The refusal is surfaced once per outage: the loop retries a repeat without a notice.
    if (this.identity.userMode) {
      try {
        this.parts.credentials.bearerForWire();
        this.bearerRefusalSurfaced = false;
      } catch (e) {
        if (!this.bearerRefusalSurfaced) {
          this.bearerRefusalSurfaced = true;
          throw e;
        }
        throw new RepeatedRefusal((e as Error).message);
      }
    }
    // The CREDS refusal is NOT repeated here. It lives on the supply itself ({@link credsForWire}),
    // which the authenticator below re-reads per attempt, so it covers this dial AND the reconnects
    // nats.js runs on its own. Raising it early here too would only duplicate it on the one path
    // that was already covered, and a fourth dial site added later would silently miss the copy.
    // The refusal still surfaces on this path: the authenticator throws during the CONNECT, the
    // library closes that attempt, and the reestablish loop's capped backoff re-enters here — where
    // the source re-fetch above is what recovers a renewable endpoint.
    let presented: PresentedCredential = {};
    let scope: readonly string[] | undefined;
    this.conn.nc = await dialerFor(this.identity.servers)({
      servers: this.identity.servers,
      // Keep native failures without eagerly capturing a request-origin stack on every operation.
      noAsyncTraces: true,
      // User-auth names carry the principal-bound connId, with a nonce marker for observers.
      // Static observers carry a marker outside the display-name grammar.
      name: this.identity.userMode ? this.identity.connId : `${this.identity.omitFromLiveMembership ? OBSERVER_CONN_NAME_PREFIX : "cotal:"}${this.identity.card.name}`,
      // The inbox is scoped by the connection nkey in static mode and by the principal and nonce
      // in user mode. nats.js routes ALL generated inboxes: request replies, JetStream
      // pull delivery, kv.watch ordered-consumer delivery — through this prefix. Paired with
      // sub.allow=[_INBOX_<connId>.>] it stops a peer from subscribing the wildcard inbox to sniff
      // others' DM deliveries. Set unconditionally so the prefix can never drift from the ACL.
      inboxPrefix: `_INBOX_${this.identity.connId}`,
      ...(this.identity.transportPingIntervalMs === undefined ? {} : { pingInterval: this.identity.transportPingIntervalMs }),
      ...(this.identity.transportMaxPingOut === undefined ? {} : { maxPingOut: this.identity.transportMaxPingOut }),
      ...(this.identity.transportConnectTimeoutMs === undefined ? {} : { timeout: this.identity.transportConnectTimeoutMs }),
      // The bearer rides the CHECKED getter: nats.js re-evaluates the token authenticator per
      // (re)connect attempt, so internal reconnects present whatever refreshBearer last fetched,
      // and refuse a token that has expired since, as the creds getter does.
      // Creds ALWAYS ride the CHECKED getter, renewed or static, so every attempt — including the
      // reconnects nats.js performs on its own (the one the broker forces at JWT `exp`, and a dial
      // loop from an earlier drop that crosses `exp` mid-retry) — re-reads a credential that has
      // just been proven unexpired rather than whatever the cache happens to hold.
      // The gate is `!== undefined`, NOT truthiness. An EMPTY creds string is a caller that meant to
      // authenticate and supplied nothing; on a truthiness gate it fell through to `creds: undefined`
      // and dialed ANONYMOUSLY, so the broker answered `Authorization Violation` and the real fault
      // (an empty credential) was never named. Routing it into the checked getter fails it loud
      // instead. Anonymous access stays reachable the only way it should be: by passing no creds.
      ...authOpts({ token: this.identity.token, user: this.identity.user, pass: this.identity.pass, creds: this.cred.currentCreds !== undefined || this.identity.credsSource ? () => this.parts.credentials.presentCreds() : undefined, bearer: this.identity.userMode ? () => this.parts.credentials.presentBearer() : undefined, sentinelCreds: this.identity.sentinelCreds, tls: this.identity.tls,
        onCreds: (creds) => { presented = readPresentedCredential(creds); },
        onBearer: (bearer) => { scope = decodeBearerScope(bearer); },
      }),
    });
    // SPEC §13.12: the control surface requires nats-server >= 2.12; this runs on every
    // fresh connection, including the reconnects the library performs on its own here.
    this.conn.watchDeletePermissions.set(this.conn.nc, () => presented.watchDelete);
    this.presentedPermissions.set(this.conn.nc, () => presented.rights);
    this.presentedScope.set(this.conn.nc, () => scope);
    this.conn.ownedConnections.add(this.conn.nc);
    const owned = this.conn.nc;
    void owned.closed().then(() => this.conn.ownedConnections.delete(owned));
    this.identity.onConnection?.(this.conn.nc);
    requireBrokerFloor(this.conn.nc);
    this.parts.credentials.armAuthExpiryReconnectFence(this.conn.nc);
    if (!(await this.validatePluginChannelProjection(this.conn.nc))) {
      if (this.lifecycle.stopped) return;
      throw new Error("transport changed during plugin channel projection validation");
    }
    this.watchStatus();
    this.conn.js = jetstream(this.conn.nc);

    // DM-only (EndpointOptions.dmOnly): the own DM durable is the whole binding. Nothing below runs:
    // no accepted-row read, presence, channel registry, JetStream manager, lease, membership,
    // Plane-3 or liveness responder, so the credential needs no row for any of them.
    if (this.identity.dmOnly) {
      await this.identity.beforeBind?.();
      if (this.lifecycle.stopped) return;
      await this.parts.consumers.bindDmOnly(this.identity.dmOnly);
      if (this.lifecycle.stopped) return;
      this.emit("connection", { connected: true });
      return;
    }

    // Discovery of the issued generation (SPEC 13.15): the ISSUER wrote the accepted reference
    // under the token this launch was handed; the broker admits the read only under this
    // connection's own per-key grant. What comes back must name this incarnation, and a fresh
    // connection re-reads it: the generation is bound to the credential the transport presented,
    // never to a file that may have been replaced under it.
    await this.readIssuedGeneration(this.conn.nc);

    await this.identity.beforeBind?.();
    if (this.lifecycle.stopped) return;

    // A one-shot observer must not initialize an open space just to read it.
    const createBuckets = !this.authed && !this.identity.readOnce;
    if (this.identity.doWatch || this.identity.doRegister) {
      const kvm = new Kvm(this.conn.nc);
      this.conn.kv = this.mayCreatePresenceBucket
        ? await this.createPresenceBucket(kvm)
        : await kvm.open(presenceBucket(this.identity.space));
      if (!this.authed && this.identity.readOnce && !(await bucketExists(this.conn.kv))) this.conn.kv = undefined;
    }

    if (this.identity.doWatch && this.identity.readOnce) await this.parts.presence.readPresenceOnce();
    else if (this.identity.doWatch) {
      await this.parts.presence.startPresenceWatch();
      this.sweepTimer = setInterval(
        () => this.parts.presence.sweep(),
        Math.max(500, Math.floor(this.identity.ttlMs / 3)),
      );
    }

    // Open the channel registry bucket when we either watch it (live cache for the connector's
    // pull/display) or consume (the join-time replay decision reads it fresh). A presence-only
    // supervisor (watchChannels:false, consume:false) skips it entirely — it needs no channel cache,
    // so its scoped cred holds no channel-registry read (residual 2). Auth mode OPENs the bucket
    // pre-created at `cotal up`; an open live endpoint can lazily create it.
    const watchChannels = this.identity.doWatch && this.identity.doWatchChannels;
    if (watchChannels || this.identity.doConsume) {
      this.conn.channelKv = await openChannelRegistry(this.conn.nc, this.identity.space, { create: createBuckets });
      if (!this.authed && this.identity.readOnce && !(await bucketExists(this.conn.channelKv))) this.conn.channelKv = undefined;
      if (watchChannels) await (this.identity.readOnce ? this.parts.channelDiscovery.readChannelsOnce() : this.parts.channelDiscovery.startChannelWatch());
      // A seat reads the registry on demand, as it reads the roster; this first read fills the cache
      // its boot briefing renders from.
      else if (this.parts.channelDiscovery.readsChannelsOnDemand) await this.parts.channelDiscovery.readChannels();
    }

    // Rebind the daemon's lease-loss watch onto the fresh connection (#1596). The intent survived
    // clearConnectionScoped; a bind that completes after a stop or another rebuild finds the epoch
    // moved and retires itself. The replay re-delivers the row's current state, so a change that
    // landed in the null window still reaches the trigger.
    if (this.parts.deliveryLease.hasWatchIntent) await this.parts.deliveryLease.bindDeliveryLeaseWatch();

    // FAIL BEFORE PRESENCE (SPEC 13.1): an AUTHED endpoint that will register on the roster or
    // bind lifecycle-keyed consumers must hold its launcher-supplied lifecycle uid BEFORE anything
    // makes it visible - a missing uid must never leave a roster ghost that could not bind (false
    // readiness). Non-registering, non-consuming infra endpoints (a provisioner window, the
    // delivery daemon, one-shot CLI probes) bind no lifecycle-keyed names and stay outside the
    // rule; open/token mode self-minted at construction, so this only ever throws for a
    // mis-launched AUTH endpoint.
    if (this.authed && (this.identity.doConsume || this.identity.doRegister))
      this.requireLifecycleUid(this.identity.doConsume ? "an authed consuming endpoint" : "an authed presence-registering endpoint");

    // Consumers bind BEFORE presence publishes: the durable bind is the broker's proof that this
    // incarnation's lifecycle-keyed names match its minted grants, so a wrong-uid launch dies
    // with NO presence ghost instead of advertising an agent that can never receive.
    if (this.identity.doConsume) {
      this.conn.jsm = await jetstreamManager(this.conn.nc);
      // Open mode: lazily create the streams on the first endpoint. Auth mode: they are
      // pre-created at `cotal up` and STREAM.CREATE is denied to agents, so skip.
      if (!this.authed) await this.parts.provisioning.ensureStreams();
      await this.parts.consumers.startConsumers();
    }

    // The register-only broker proof: a consuming agent proved its lifecycle by binding a
    // durable above, but an authed AGENT that only REGISTERS presence (consume:false) has bound
    // nothing yet, so a wrong-but-valid uid would grammar-pass requireLifecycleUid and then
    // advertise a ghost that can receive nothing. Prove the incarnation at the broker FIRST — an
    // exact info on this agent's own pre-provisioned dm_<owner>-<actor>-<uid> durable (the
    // manager/self-provision minted it under the SAME uid). A wrong uid names a durable that
    // does not exist, so the info throws and presence never publishes. Only for `kind: "agent"`
    // (a peer on the roster); pure `kind: "endpoint"` infra (manager, delivery, feedback intake)
    // holds no dm_ durable and stays exempt.
    if (this.identity.doRegister && !this.identity.doConsume && this.authed && this.identity.card.kind === "agent") {
      const jsm = this.conn.jsm ?? (this.conn.jsm = await jetstreamManager(this.conn.nc));
      const uid = this.requireLifecycleUid("an authed presence-registering agent");
      try {
        await jsm.consumers.info(dmStream(this.identity.space), dmDurable(this.identity.owner, this.identity.actor, uid));
      } catch (e) {
        throw new Error(
          `lifecycle proof failed for ${this.identity.card.id} (uid ${uid}): its dm_ durable is not present at the broker, so this incarnation's uid does not match its provisioned resources - refusing to publish presence (SPEC 13.1 fail-before-presence): ${(e as Error)?.message ?? String(e)}`,
        );
      }
    }

    if (this.identity.doRegister) {
      // #1356: this await is bounded already — a refused presence write returns no response at all,
      // so it surfaces as the JetStream request TIMEOUT (~5s), once, with no retry here. What it did
      // NOT do was say what failed: the bare `timeout` names no bucket, no space and no subsystem,
      // and a launcher that catches it has nothing to act on. The lifecycle-proof failure a few lines
      // above throws a fully explanatory message; this one is held to the same standard. Still fails
      // rather than degrading — SPEC 13.1 fail-before-presence means a registering agent that cannot
      // publish presence must not come up as though it had.
      try {
        await this.parts.presence.publishPresence();
      } catch (e) {
        const detail = (e as Error)?.message ?? String(e);
        throw new Error(
          `presence registration failed for ${this.identity.card.id}: the space's presence KV bucket "${presenceBucket(this.identity.space)}" did not accept this endpoint's first write (${detail}). ${lostPresenceBucketAdvice(e) ?? "The bucket can be OPENED and WATCHED while refusing every write, so a healthy-looking connection does not rule this out; a broker whose store has latched refuses until it is restarted, and no client can clear it (#1356)"}`,
        );
      }
      // Beat at this endpoint's own phase. A repeating timer re-arms from the instant its callback
      // ran, and every timer run in one timers pass re-arms to the same instant, so the heartbeats of
      // many endpoints in one process that once coincided stay coincident and the loop takes the whole
      // batch in one tick (5088 endpoints in one process: 1 to 2 s stalls, with the put deadlines
      // expiring inside them). Re-arming from the scheduled beat keeps each endpoint's phase.
      const phase = Date.now();
      let beat = 0;
      const arm = () => {
        const next = nextHeartbeat(phase, this.identity.heartbeatMs, beat, Date.now());
        beat = next.beat;
        const handle = setTimeout(() => {
          this.parts.presence.publishPresence().catch((e) => this.emitRecoverable(e as Error));
          if (this.heartbeatTimer === handle) arm();
        }, next.delayMs);
        this.heartbeatTimer = handle;
      };
      arm();
    }

    // Caller-owned membership watches are INTENT rather than one-connection iterators. Re-open them
    // before reporting the endpoint connected, so a successful reconnect does not leave the graph stale.
    await this.parts.subscriptions.rearmMembershipWatches();

    // Re-arm Plane-3 (delivery-daemon-hosted fan-out + trusted reader + ctl.delivery) on every (re)connect — no-op unless this
    // endpoint hosts it. The first arm comes from startPlane3 (after start()); this re-binds the loops
    // a reconnect's clearConnectionScoped() tore down, so a broker blip doesn't silently kill the backstop.
    await this.parts.deliveryPlane.armPlane3();

    // Re-bind the liveness responders on this connection, for armPlane3's reason: the rebuild closed
    // the old connection and the responders with it.
    for (const plane of this.delivery.livenessResponders.keys()) this.parts.liveness.bindLiveness(plane);
    // The principal serves subscribe again on the new connection and run their check again.
    this.parts.principalServe.rebindPrincipalServes(false);
    for (const tap of this.taps) this.bindTap(tap);

    while (this.dlvOwed !== undefined && this.dlvOwed === this.conn.nc) {
      this.dlvOwed = undefined;
      await this.parts.deliveryPlane.pumpDlv();
    }

    // Bound and live — covers initial start, manual reconnect, AND background self-heal (every
    // path lands here). The single signal an in-process agent's connected flag tracks.
    //
    // The stopped guard: stop() can land in any await above. Both callers tear the fresh
    // connection back down (tearDownIfStopped), but an event has no undo, so a late
    // `connection: true` would be the last edge a listener ever sees on a stopped endpoint and
    // nothing follows it to correct the record. It belongs here rather than in a consumer because
    // every listener reads the same edge; MeshAgent carries its own `stopping` guard and so was
    // never the one exposed, which is the point.
    //
    // Measured for the start() caller by the broker suite's mid-bind cell. doRebuild is
    // also measured, by a separate cell that holds the rebuild's connectAndBind at
    // armPlane3 after a successful first bind and lands stop() in that window (#1028).
    // Shared-line reasoning is no longer the rebuild proof.
    if (this.lifecycle.stopped) return;
    this.conn.bound = this.conn.nc;
    this.emit("connection", { connected: true });
    if (this.conn.nc) {
      for (const follower of this.delivery.activeGoalFollowers) {
        follower.reconnected(this.conn.nc);
      }
    }
  }

  /** Keep `tap` as intent and subscribe it on the current connection. */
  addTap(tap: (typeof this.taps)[number]): void {
    this.taps.push(tap);
    this.bindTap(tap);
  }

  /** Subscribe one {@link tap} on the current connection; with none, the next bind subscribes it. */
  private bindTap(tap: (typeof this.taps)[number]): void {
    const nc = this.conn.nc;
    if (!nc) return;
    const sub = nc.subscribe(tap.subject);
    this.delivery.subs.push(sub);
    void (async () => {
      for await (const m of sub) {
        if (this.conn.nc !== nc) break;
        if (hasStoredOrigin(m.headers)) continue;
        let decoded: CotalMessage | undefined;
        try {
          decoded = m.json<CotalMessage>();
        } catch {
          decoded = undefined;
        }
        const parsed = parseSubject(m.subject);
        if (parsed?.kind === PLUGIN_CHANNEL_ROOT && (this.channelRoutingMode() !== "isolated" || decoded === undefined)) continue;
        if (decoded !== undefined && (parsed?.kind === PLUGIN_CHANNEL_ROOT || parsed?.kind === "chat" || parsed?.kind === "evp" || parsed?.kind === "inst" || parsed?.kind === "svc")) {
          if (!isFromSubjectSender(decoded, parsed)) continue;
          // A message whose parts cannot be read is dropped, as history drops it (#7060).
          if (parsed.kind !== "evp" && (!Array.isArray(decoded.parts) || !decoded.parts.every(isReadableMessagePart))) continue;
          decoded = authenticatedMessage(decoded, parsed);
        }
        // A handler that throws is reported and the feed goes on. Leaving this loop would stop every
        // later frame while the process keeps running (#7060).
        try {
          tap.handler(m.subject, decoded);
        } catch (e) {
          this.emit("error", e as Error);
        }
      }
    })().catch((e) => this.emit("error", e as Error));
  }

  /** Record the consumer behind one of this connection's own KV watches or membership scans, and
   *  return the delete-subject prefix it recorded. nats.js names it `<prefix>_<serial>` and,
   *  rebuilding it after a stall or a sequence gap, deletes the predecessor itself with no hook before
   *  the send, so a profile without the delete row (#691) has that delete refused. A stalled link can
   *  time that delete out before its refusal arrives, and nats.js then hands the refusal to no request,
   *  so {@link trackRequestDenials} cannot own it and the consumer's name has to. A watch's prefix
   *  stays recorded for the connection because a retired watch's last rebuild can be refused after
   *  the watch has stopped; {@link readMembership} retires its scan's after its own last delete,
   *  which goes out once nats.js has stopped the consumer and so is answered after every predecessor
   *  delete. */
  recordOwnWatchConsumer({ stream_name, name }: ConsumerInfo): string {
    const prefix = `$JS.API.CONSUMER.DELETE.${stream_name}.${name.slice(0, name.lastIndexOf("_") + 1)}`;
    this.ownWatchDeletePrefixes.add(prefix);
    return prefix;
  }

  /** Whether `subject` deletes `<prefix>_<serial>` of a consumer {@link recordOwnWatchConsumer} recorded. */
  isOwnWatchDelete(subject: string): boolean {
    const cut = subject.lastIndexOf("_") + 1;
    return /^\d+$/.test(subject.slice(cut)) && this.ownWatchDeletePrefixes.has(subject.slice(0, cut));
  }

  /** Report a subscription denial once by error identity, whichever reporting path receives it first. */
  reportSubscriptionDenial(error: unknown): boolean {
    if (!(error instanceof PermissionViolationError) || error.operation !== "subscription") return false;
    if (!this.reportedSubRefusals.has(error)) {
      this.reportedSubRefusals.add(error);
      this.emit("error", describeStatusError(error));
    }
    return true;
  }

  start(): Promise<void> {
    if (this.lifecycle.startPromise) return this.lifecycle.startPromise;
    if (this.startFailed && !this.lifecycle.stopped) this.parts.reconnection.rotateUserInbox();
    this.startFailed = false;
    const flight = this.startOnce().catch((error: unknown) => {
      this.startFailed = true;
      throw error;
    }).finally(() => {
      if (this.lifecycle.startPromise === flight) this.lifecycle.startPromise = undefined;
    });
    this.lifecycle.startPromise = flight;
    return flight;
  }

  private async startOnce(): Promise<void> {
    // A stopped dial is not a teardown failure. The stopped fence still closes any late epoch.
    try {
      await this.connectAndBind();
    } catch (error) {
      if (!this.lifecycle.stopped) throw error;
    }
    // stop() can finish while the INITIAL connectAndBind is still awaiting its broker work. The
    // rebuild path already closes that race; initial start needs the same fence or the late bind
    // leaves a fresh nc, heartbeat, consumers, and presence live on an endpoint already stopped.
    // superviseConnection below: nats.js auto-reconnects transient drops, and when it exhausts its
    // attempts and the connection closes for good we rebuild from scratch, so an in-process agent
    // (e.g. the OpenCode plugin) recovers without a host respawn. Armed only after a successful
    // first connect; a first-connect failure throws to the caller's connect-retry loop instead.
    if (await this.tearDownIfStopped()) return;
    this.superviseConnection();
  }

  /** Open the connection and bind everything that hangs off it: status watch, presence
   *  watch + heartbeat, channel registry, and the durable consumers. Re-runnable — a
   *  reconnect calls it again after {@link EndpointConnection.clearConnectionScoped}; every binding is
   *  idempotent (durables bind by name, JetStream dedups by msgID, KV opens are idempotent). */
  async connectAndBind(refreshStatic = false): Promise<void> {
    try {
      await this.bindConnection(refreshStatic);
      this.lifecycle.signInRefusal = undefined;
      if (!this.lifecycle.stopped) this.parts.reconnection.resetRetryDelay();
    } catch (error) {
      this.lifecycle.signInRefusal = this.parts.credentials.signInRefusal(error);
      if (isAuthRejection(error) || error instanceof PermissionViolationError) this.parts.reconnection.blockRetryHint();
      await this.closeFailedBind();
      throw error;
    }
  }

  /** Watch for a terminal close (nats.js has exhausted its own reconnect) and rebuild.
   *  Our own stop()/drain also resolves closed(), so the `stopped` guard keeps a clean
   *  shutdown from re-establishing. The identity guard (`this.nc !== nc`) no-ops a STALE
   *  supervisor — one whose connection reconnect()/rebuild already replaced — so only a
   *  close of the CURRENT connection triggers a rebuild. The rebuild itself is serialized
   *  with the manual path via {@link EndpointReconnect.rebuild}. */
  superviseConnection(): void {
    const nc = this.conn.nc;
    if (!nc) return;
    void nc.closed().then((err) => {
      if (this.lifecycle.stopped) return;
      if (this.conn.nc !== nc) return; // epoch-stale — a rebuild already swapped this connection
      if (isAuthRejection(err) || err instanceof PermissionViolationError) this.parts.reconnection.blockRetryHint();
      const refusal = this.cred.currentBearer && this.cred.bearerRenewalRefusal && bearerExpiryMs(this.cred.currentBearer) <= Date.now() ? this.cred.bearerRenewalRefusal : undefined;
      // ORDER IS PART OF THE DIAGNOSTIC CONTRACT. MeshAgent retains endpoint errors only while it is
      // not bound, so readiness must turn false before the matching terminal-close error is emitted.
      // Reversing these two lines silently loses the only post-drop reason an agent can report.
      this.emit("connection", { connected: false });
      this.emit(
        expiryAwareErrorEvent(err, this.deps.listenerCount("error") > 0),
        new Error(refusal ?? `mesh connection closed${err ? `: ${err.message || err.name}` : ""} - re-establishing`),
      );
      void this.reestablishLoop();
    });
  }

  /** Rebuild with backoff until it sticks or we're stopped. Interruptible: a manual
   *  {@link reconnect} kicks the backoff so the next attempt runs immediately instead of
   *  awaiting the full delay. Concurrent callers share the recovery flight and its final bind. */
  reestablishLoop(): Promise<void> {
    return this.reestablishFlight ??= Promise.resolve().then(() => this.reestablish())
      .finally(() => { this.reestablishFlight = undefined; });
  }

  private async reestablish(): Promise<void> {
    this.lifecycle.reestablishing = true;
    try {
      while (!this.lifecycle.stopped) {
        try {
          await this.parts.reconnection.rebuild();
          return; // success — re-armed; the supervisor re-triggers on the next terminal close
        } catch (e) {
          const delay = this.parts.reconnection.nextRetryDelayMs();
          // The broker never says why the auth callout refused a bearer, so a user-mode refusal is
          // named as one, with where the reason is, and paced like any other failure.
          if (!this.lifecycle.stopped && !(e instanceof RepeatedRefusal))
            this.emitRecoverable(this.identity.userMode && isAuthRejection(e)
              ? new Error(`the broker refused this endpoint's bearer for ${this.identity.owner}.${this.identity.actor} - retrying in ${Math.ceil(delay / 1000)}s; the space's auth service logs why`, { cause: e })
              : e as Error);
          // A warning listener may stop the endpoint. A backoff armed after that holds the process
          // open for the whole delay, because the stop has already kicked the backoff it saw.
          if (this.lifecycle.stopped) return;
          await this.parts.reconnection.backoff(delay);
        }
      }
    } finally {
      this.lifecycle.reestablishing = false;
    }
  }

  /**
   * Surface the connection's async status errors on our `error` event. NATS reports
   * publish permission violations *only* here (subscription ones too), never on the
   * failing call — so without this an over-tight ACL silently drops the agent's
   * traffic and it just looks "absent". A denied request is the exception: nats.js also
   * rejects that request with the denial, so its caller owns it (see {@link trackRequestDenials}).
   * So is a refused channel subscription, whose callback owns it (see {@link EndpointConsumers.subscribeChat}).
   * We annotate permission denials explicitly so a denial is never mistaken for absence
   * (which already has a benign cause: MCP reconnect).
   */
  private watchStatus(): void {
    const nc = this.conn.nc;
    if (!nc) return;
    const handedToRequest = this.trackRequestDenials(nc);
    void (async () => {
      for await (const s of nc.status()) {
        // A rebuild can replace `this.nc` before the old iterator finishes. Late disconnect/close
        // from that old epoch says nothing about the replacement and must not flip its liveness.
        if (this.conn.nc !== nc) continue;
        if (s.type === "error" && isAuthRejection(s.error)) this.parts.reconnection.blockRetryHint();
        // A requested reconnect is reported before the socket closes and `disconnect` follows.
        if (nativeBindingAfter(s.type) === false) {
          this.conn.nativeBound = false;
          if (this.rightsDriveCopies) this.parts.deliveryPlane.stopDlv();
        }
        if (s.type === "disconnect") {
          this.emit("transport", { connected: false, server: s.server } satisfies TransportState);
          continue;
        }
        if (s.type === "reconnect") {
          this.conn.ackRefusal = undefined;
          this.parts.credentials.armAuthExpiryReconnectFence(nc);
          try {
            if (this.identity.issuedUserAuthority) await this.readIssuedGeneration(nc);
            if (!(await this.validatePluginChannelProjection(nc))) continue;
            if (!(await this.parts.deliveryPlane.validateDaemonPluginRoute(nc))) continue;
          } catch (error) {
            if (this.lifecycle.stopped || this.conn.nc !== nc) continue;
            this.conn.nativeBound = false;
            this.emitRecoverable(error as Error);
            // Close rather than reuse subscriptions bound under an unproved route. The terminal
            // supervisor owns the full bind and retry backoff. A failed read cannot throw out of
            // this status loop or fire a ready event.
            await this.parts.credentials.closeWithoutLibraryReconnect(nc).catch((e: Error) => this.emitRecoverable(e));
            continue;
          }
          if (this.lifecycle.stopped || this.conn.nc !== nc || nc.isClosed()) continue;
          const admitted = this.admittedProjection.get(nc);
          if (this.rightsDriveCopies && this.conn.bound !== nc) this.dlvOwed = nc;
          else if (this.rightsDriveCopies) {
            await this.parts.deliveryPlane.pumpDlv().catch((error: Error) => {
              if (admitted && this.isAdmittedWire(nc, admitted)) this.emitRecoverable(error);
            });
            if (!admitted || !this.isAdmittedWire(nc, admitted)) continue;
          }
          this.recoverPluginChannelsOnNativeReconnect(nc);
          if (this.mayCreatePresenceBucket) this.parts.presence.presenceTransportReconnected();
          // A broker that restarted takes its consumers with it, and the client notices only after
          // two missed idle heartbeats. Bind the membership watches again now.
          this.parts.subscriptions.rearmMembershipWatchesAfterReconnect();
          // The library re-subscribed on a connection the broker authorized again: re-run the check.
          this.parts.principalServe.rebindPrincipalServes(true);
          this.parts.reconnection.resetRetryDelay();
          this.emit("transport", { connected: true, server: s.server } satisfies TransportState);
          this.publishBearerScope(nc);
          for (const follower of this.delivery.activeGoalFollowers) {
            follower.reconnected(nc);
          }
          continue;
        }
        if (s.type === "close") {
          this.emit("transport", { connected: false } satisfies TransportState);
          continue;
        }
        if (s.type !== "error") continue;
        if (ownsDescribeSentinelReadRefusal(s.error)) continue;
        if (s.error instanceof PermissionViolationError && this.parts.consumers.ownsChatSubRefusal(s.error)) continue;
        // A refused principal-route request publish or subscription belongs to the call that throws
        // it or the serve that ends on it (SPEC 13.21). A refused reply publish has no owner, so it
        // is reported below.
        if (s.error instanceof PermissionViolationError && this.parts.principalServe.ownedPrincipalRouteRefusal(s.error)) continue;
        if (s.error instanceof PermissionViolationError && handedToRequest.has(s.error)) continue;
        // The predecessor nats.js deleted while rebuilding one of this connection's watches, scans or
        // history reads, whose refusal can arrive after that delete timed out.
        if (s.error instanceof PermissionViolationError && s.error.operation === "publish"
          && this.isOwnWatchDelete(s.error.subject))
          continue;
        const ackRefused = refusedAcknowledgement(s.error, nc.info?.version);
        if (ackRefused !== undefined) {
          const known = this.acknowledgementRefusal() !== undefined;
          this.conn.ackRefusal = { nc, at: Date.now(), reason: ackRefused };
          // One line for the condition. The broker refuses every further acknowledgement the same way.
          if (!known) this.emit("error", new Error(ackRefused, { cause: s.error }));
          continue;
        }
        if (!this.reportSubscriptionDenial(s.error)) this.emit(expiryAwareErrorEvent(s.error, this.deps.listenerCount("error") > 0), describeStatusError(s.error));
      }
    })().catch((e) => {
      // Defensive symmetry with the reachable in-loop epoch guard above. Measured against five real
      // broker loss/reconnect/terminal-close cycles on pinned nats.js 3.4.0: status iterators ended
      // normally and this catch never fired. Keep an old epoch from surfacing an error if a runtime or
      // future client version can reject here, but do not treat this as a currently reachable edge.
      if (!this.lifecycle.stopped && this.conn.nc === nc) this.emit("error", e as Error);
    });
    // The transport is already live when connect() returns, while the Cotal bind below is still in
    // progress. Seed this contract explicitly rather than requiring consumers to combine it with the
    // later, differently-scoped `connection:true` event.
    //
    // The same stopped race as the readiness emit at the end of connectAndBind, and it reaches here
    // FIRST: connectAndBind calls watchStatus right after the dial, so a stop() landing while the
    // dial is still pending has this seed fire on an endpoint that is already stopped. Measured
    // through a real pending dial, a stopped endpoint announced a live transport it never had.
    if (this.lifecycle.stopped) return;
    this.emit("transport", { connected: true, server: nc.getServer() } satisfies TransportState);
    this.publishBearerScope(nc);
  }

  /** Why the broker refuses the acknowledgements of the current connection, while the last refusal is
   *  recent. A refusal for any other reason is an ordinary permission error and is not reported here. */
  acknowledgementRefusal(): string | undefined {
    const last = this.conn.ackRefusal;
    return last !== undefined && last.nc === this.conn.nc && Date.now() - last.at < ACK_REFUSAL_CURRENT_MS ? last.reason : undefined;
  }

  private publishBearerScope(nc: NatsConnection): void {
    const scope = this.presentedScope.get(nc)?.();
    if (this.conn.nc === nc && !this.lifecycle.stopped && scope !== undefined) this.emit("bearer-scope", scope);
  }

  private async readIssuedGeneration(nc: NatsConnection): Promise<void> {
    const token = this.identity.issuedUserAuthority ? connectionAcceptedToken(this.identity.connId) : this.identity.acceptedToken;
    if (token === undefined) return;
    const ref = await readAcceptedRow(nc, this.identity.space, token);
    const uid = this.requireLifecycleUid("an issued endpoint");
    if (ref.owner !== this.identity.owner || ref.actor !== this.identity.actor || ref.uid !== uid)
      throw new Error(`the accepted row names ${ref.owner}.${ref.actor} (uid ${ref.uid}), not this endpoint ${this.identity.owner}.${this.identity.actor} (uid ${uid}); refusing to ride a foreign issuance (SPEC 13.15)`);
    if (this.conn.nc === nc && !this.lifecycle.stopped) this.conn.issuedGeneration = ref.generation;
  }

  /** Wrap `nc.request` to record each publish denial nats.js rejects one of this connection's requests
   *  with, and to keep one class of request off the wire. nats.js rejects the pending request on the
   *  denied subject with the denial and then dispatches that same error instance on the connection
   *  status, so the caller that received it (an empty history read, a refused consumer delete) owns it
   *  and the status loop skips it. nats.js settles the request before it dispatches the status and this
   *  reaction sits directly on the promise it returns, so it runs before the status loop body, which is
   *  further microtasks away behind the status iterator. Any other denial is a different instance and is
   *  not recorded, including one on the same subject and one that arrives after its request timed out.
   *  A refused request inbox is rejected into every pending request but breaks every later one, so it
   *  is not recorded either.
   *
   *  The request that never reaches the broker is a delete of this connection's own watch consumer
   *  whose subject the credential's publish claims exclude (#4123). nats.js rebuilds an ordered
   *  consumer after a stall or a delivery gap by deleting its predecessor itself, with no hook before
   *  the send and the refusal ignored, so the endpoint's own cleanup checks never see it. The claims
   *  that exclude the subject are the same ones {@link watchConsumerDeleteDenied} reads, and unknown
   *  claims still send: the broker remains the authority for every request that leaves. The rejection
   *  handed back is the one a broker refusal produces, so the caller that ignores a refusal ignores
   *  this one and the status loop treats it as a refusal it already owns. */
  private trackRequestDenials(nc: NatsConnection): WeakSet<PermissionViolationError> {
    const handed = new WeakSet<PermissionViolationError>();
    const request = nc.request.bind(nc);
    nc.request = (subject, payload, opts) => {
      if (typeof subject === "string" && this.ungrantedOwnWatchDelete(subject)) {
        const violation = new PermissionViolationError(
          `Permissions Violation for Publish to "${subject}"`, "publish", subject,
        );
        handed.add(violation);
        return Promise.reject(new RequestError("permissions violation", { cause: violation }));
      }
      const reply = request(subject, payload, opts);
      reply.catch(({ cause }: Error) => {
        if (cause instanceof PermissionViolationError && cause.operation === "publish") handed.add(cause);
      });
      return reply;
    };
    return handed;
  }

  /** A delete of one of this connection's own recorded watch consumers that its publish claims
   *  exclude. Any other subject, and a delete whose claims are unknown, is sent. */
  private ungrantedOwnWatchDelete(subject: string): boolean {
    if (!this.isOwnWatchDelete(subject)) return false;
    const nc = this.conn.nc ?? this.conn.retiringConnection?.nc;
    const permission = nc && this.conn.watchDeletePermissions.get(nc)?.();
    return Boolean(permission && !issuedPermitsSubject(permission, subject));
  }

  /** Skip only a delete the authenticated connection's well-formed publish claims exclude.
   *  This is request avoidance, not authority: the broker still enforces every request we send. */
  watchConsumerDeleteDenied(stream: string, name: string, owner: object | undefined): boolean {
    const permission = owner && this.conn.watchDeletePermissions.get(owner)?.();
    return Boolean(permission && !issuedPermitsSubject(permission, `$JS.API.CONSUMER.DELETE.${stream}.${name}`));
  }

  /** Delete one of this connection's own KV-watch consumers. If the broker refuses the delete,
   *  it reaps the consumer at its inactive threshold. */
  async deleteOwnConsumer(consumer: Consumer | PushConsumer): Promise<void> {
    const { stream_name, name } = await consumer.info(true);
    if (this.watchConsumerDeleteDenied(stream_name, name, consumer)) return;
    try { await consumer.delete(); }
    catch (e) {
      if (!isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound) && !isPublishPermissionDenied(e)) throw e;
    }
  }

  /** Stop a presence or channel-registry watch and delete its ordered consumer, which the stop
   *  alone leaves on the broker until its five-minute inactive threshold (#3914). A connection
   *  that closed on its own cannot carry the delete, so that consumer is left to the threshold. A
   *  failed delete is a warning: the broker still reaps the consumer, and a rejected {@link stop}
   *  would read as unproved consumer custody. */
  retireKvWatch(iter: Awaited<ReturnType<KV["watch"]>>, nc = this.conn.nc ?? this.conn.retiringConnection?.nc): void {
    try { iter.stop(); } catch { /* already closed with its connection */ }
    if (!nc || nc.isClosed()) return;
    const deleting = watchCleanupScope.run(nc, () => this.deleteOwnConsumer(kvWatchConsumer(iter))).catch((e: Error) => this.emitRecoverable(
      new Error(`a retired KV watch consumer was not deleted (${e.message}); the broker reaps it at its inactive threshold`),
    ));
    this.kvWatchDeletes.add(deleting);
    void deleting.then(() => this.kvWatchDeletes.delete(deleting));
  }

  /** Wait for the presence and channel-registry watch binds still in flight, then for every retired
   *  watch's consumer delete. {@link stop} and a live-epoch rebuild run this before they close the
   *  connection those deletes need (#3914). */
  async settleKvWatches(): Promise<void> {
    await Promise.allSettled(this.kvWatchBinds);
    await Promise.all(this.kvWatchDeletes);
  }

  /** Bind a watch on `kv` for the current epoch and record its consumer as this connection's own.
   *  A bind that {@link stop} or a rebuild overtook retires its late watch, consumer delete
   *  included, and resolves undefined: the epoch that asked for it is gone, and the one that
   *  replaced it binds its own through {@link connectAndBind}. A stopped endpoint binds nothing,
   *  because its teardown may already have settled the flights it waits for. */
  bindKvWatch(kv: KV): Promise<{ iter: Awaited<ReturnType<KV["watch"]>>; info: ConsumerInfo } | undefined> {
    if (this.lifecycle.stopped) return Promise.resolve(undefined);
    const epoch = this.lifecycle.presenceEpoch;
    const binding = (async () => {
      const nc = this.conn.nc;
      const permission = nc && this.conn.watchDeletePermissions.get(nc);
      const iter = await kv.watch();
      const consumer = kvWatchConsumer(iter);
      if (permission) this.conn.watchDeletePermissions.set(consumer, permission);
      if (epoch !== this.lifecycle.presenceEpoch || this.lifecycle.stopped) {
        this.retireKvWatch(iter, nc);
        return undefined;
      }
      const info = await consumer.info(true);
      this.recordOwnWatchConsumer(info);
      if (epoch === this.lifecycle.presenceEpoch && !this.lifecycle.stopped) return { iter, info };
      this.retireKvWatch(iter, nc);
      return undefined;
    })();
    const settled = () => { this.kvWatchBinds.delete(binding); };
    this.kvWatchBinds.add(binding);
    void binding.then(settled, settled);
    return binding;
  }

  /** Disarm connection timers, consumers and watches. A connection kept for replies also
   *  disarms its serve and tap subscriptions before waiting. */
  clearConnectionScoped(): void {
    if (this.conn.nc) this.admittedProjection.delete(this.conn.nc);
    this.parts.deliveryPlane.stopDlv();
    this.conn.pluginChannelsEnabled = false;
    this.conn.pluginChannelEpoch = undefined;
    if (this.cred.authExpiryReconnectTimer) {
      clearTimeout(this.cred.authExpiryReconnectTimer);
      this.cred.authExpiryReconnectTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const msgs of this.delivery.streamMsgs) {
      try {
        msgs.stop();
      } catch {
        /* already closed with the connection */
      }
    }
    this.delivery.streamMsgs.length = 0;
    this.conn.boundConsumers.clear();
    this.conn.pendingDurableNaks.clear();
    this.conn.bound = undefined;
    this.lifecycle.presenceEpoch++;
    this.parts.presence.cancelRebind();
    this.parts.presence.retireWatch();
    if (this.conn.channelWatchIter) this.retireKvWatch(this.conn.channelWatchIter);
    this.conn.channelWatchIter = undefined;
    this.parts.deliveryLease.stopDeliveryLeaseWatch();
    for (const sub of this.delivery.chatSubs.values()) {
      try {
        sub.unsubscribe();
      } catch {
        /* already closed with the connection */
      }
    }
    if (this.conn.retiringConnection) {
      this.parts.anycastRail.dropAnycastRequests();
      for (const sub of this.delivery.subs) sub.unsubscribe();
      this.delivery.subs.length = 0;
      for (const intent of this.delivery.principalServes.values()) {
        void intent.binding?.handle.stop();
      }
    }
    this.delivery.chatSubs.clear();
    this.delivery.chatSubDenied.clear();
    this.ownWatchDeletePrefixes.clear();
    this.parts.presence.resetConnection();
    this.channelRegistry.channelConfigs.clear();
    this.channelRegistry.channelDefaults = {};
    // A read in flight on the old connection must not land in the new connection's cache.
    this.channelRegistry.channelRead = undefined;
    this.channelRegistry.channelReadGeneration++;
    this.channelRegistry.channelReadApplied = this.channelRegistry.channelReadGeneration;
    for (const watch of this.conn.membershipFeedWatches) {
      watch.retiredEpoch = this.conn.nc;
      watch.wake?.abort();
      watch.arm = watch.arm.catch(() => {}).then(() => this.parts.subscriptions.disarmMembershipWatch(watch)).catch((err) => { this.emit("error", err as Error); });
    }
  }

  /** A transport can connect before a later JetStream/KV/subscription bind fails. The caller will
   * retry the whole start, so release that partial epoch first instead of overwriting `nc` and
   * leaving one established socket behind per retry. `close()` is deliberate: a failed bind has no
   * graceful delivery contract to drain, and cleanup itself must not extend the retry failure.
   *
   * A throwing `close()` is not hypothetical: nats.js `NatsConnectionImpl.close()` awaits the
   * protocol close, which itself flushes outbound + tears down subscription state; any of those
   * that reject leaves the underlying TCP transport ESTABLISHED even though every client handle
   * on this endpoint has been cleared. The next `start()` on the same object then dials a fresh
   * connection while the old socket stays live on the broker (`/varz.connections` climbs once per
   * failed attempt). The recovery path is layered, from most graceful to most surgical, matching
   * nats-core's public surface (nats.d.ts: `close`, `drain`, `isClosed`; protocol.d.ts owns the
   * `transport` handle whose `close(err?)` is the socket teardown; transport.d.ts exposes a
   * synchronous `disconnect()` for the case where even close rejects). We only touch a private
   * (`nc.protocol.transport`) when the public API has already refused, and the ORIGINAL bind
   * error is re-raised at every layer. The close error is diagnostic noise. The bind error is
   * what the caller must see.
   *
   * The delivery-serve subs and `this.subs` array are handles created by a successful
   * `armDeliveryControl` on a PREVIOUS epoch; a bind failure on the retry never rewrites them
   * because arming is a late step. Left in place they point at a dead protocol and survive into
   * the next retry. The reviewer flagged this as an untested handle class. Zero them here so a
   * retry starts with the same empty state as a first attempt. */
  async closeFailedBind(): Promise<void> {
    const failedNc = this.conn.nc;
    if (failedNc) this.parts.credentials.disableLibraryReconnect(failedNc);
    this.clearConnectionScoped();
    this.conn.nc = undefined;
    this.conn.js = undefined;
    this.conn.jsm = undefined;
    this.conn.kv = undefined;
    this.conn.channelKv = undefined;
    this.conn.membersKv = undefined;
    this.conn.aclKv = undefined;
    this.conn.membershipFeedKv = undefined;
    this.parts.deliveryLease.resetConnection();
    this.conn.managerLeaseKv = undefined;
    this.conn.daemonRenewalLeaseRevision = undefined;
    // Handles that armDeliveryControl created on a previous connection: null them so a rebind
    // does not carry a dead protocol's subs forward. Best-effort unsubscribe first (the sub is
    // dead with its connection either way; unsubscribing an already-dead sub is a noop).
    if (this.parts.deliveryPlane.deliveryServeSub) {
      try { this.parts.deliveryPlane.deliveryServeSub.unsubscribe(); } catch { /* dead with the old connection */ }
      this.parts.deliveryPlane.deliveryServeSub = undefined;
    }
    if (this.parts.deliveryPlane.deliveryAdminServeSub) {
      try { this.parts.deliveryPlane.deliveryAdminServeSub.unsubscribe(); } catch { /* dead with the old connection */ }
      this.parts.deliveryPlane.deliveryAdminServeSub = undefined;
    }
    this.parts.anycastRail.dropAnycastRequests();
    for (const sub of this.delivery.subs) {
      try { sub.unsubscribe(); } catch { /* dead with the old connection */ }
    }
    this.delivery.subs.length = 0;
    if (!failedNc) return;
    // The old status iterator is stale after nc is cleared, so its close cannot report this edge.
    // As in doRebuild, teardown itself must announce the no-nc window before closing the socket.
    this.emit("transport", { connected: false } satisfies TransportState);
    this.emit("connection", { connected: false });
    // Layered teardown, comments kept OUT of the code span below on purpose: the mutation fixture
    // bin/smoke/mutations/failed-bind-cleanup.json anchors on that span verbatim and the fixture
    // census (bin/smoke/mutation-fixtures.smoke.ts) reddens an anchor that crosses a comment line.
    //   Fast path: the public close resolved, the broker drops the connection on its own.
    //   Layer 1: nats.js exposes drain() as the sanctioned "close on error" path. It flushes
    //   outbound then closes, and unlike close() has its own idempotent guard against a half-closed
    //   protocol. If drain resolves the socket is gone.
    //   Layer 2: last resort. nats.js `NatsConnectionImpl.protocol.transport` (see
    //   node_modules/@nats-io/nats-core/lib/{nats,protocol,transport}.d.ts) is the TCP socket the
    //   dialer produced. Its `close(err?)` returns a Promise once the socket is torn down; its
    //   synchronous `disconnect()` forces the FIN without waiting. Reached only after the public
    //   API has already refused, guarded only against the shape not being what the pinned version
    //   documents.
    try {
      await failedNc.close();
      return;
    } catch { /* fall through to the layered fallback */ }
    if (!failedNc.isClosed?.()) {
      try {
        await drainAndClose(failedNc);
        return;
      } catch { /* both graceful paths refused, drop to the transport */ }
    }
    const proto = (failedNc as unknown as { protocol?: { transport?: {
      close?: (err?: Error) => Promise<void>;
      disconnect?: () => void;
      isClosed?: boolean;
    } } }).protocol;
    const transport = proto?.transport;
    if (transport && !transport.isClosed) {
      try {
        await transport.close?.();
      } catch { /* transport close itself threw, force it down synchronously below */ }
      if (!transport.isClosed) {
        try { transport.disconnect?.(); } catch { /* nothing left to try */ }
      }
    }
  }

  /** If stop() ran during a rebuild's `await connectAndBind`, the just-bound connection +
   *  heartbeat + supervisor would be left live on a stopped endpoint. Tear that fresh
   *  connection back down and report it. Reads `this.nc` in its own scope (a bare `this.nc`
   *  in doRebuild narrows to `never` via TS inlining connectAndBind's assignment). Returns
   *  true iff it tore something down (caller bails out of the rebuild). */
  async tearDownIfStopped(): Promise<boolean> {
    if (!this.lifecycle.stopped) return false;
    const nc = this.conn.nc;
    if (nc) this.parts.credentials.disableLibraryReconnect(nc);
    this.clearConnectionScoped();
    await this.parts.credentials.closeWithoutLibraryReconnect(nc);
    this.conn.nc = undefined;
    return true;
  }

  async stopOnce(publishOffline = true): Promise<void> {
    if (this.conn.nc) this.parts.credentials.disableLibraryReconnect(this.conn.nc);
    this.lifecycle.stopped = true;
    this.parts.deliveryPlane.clearPluginRouteRetry();
    this.conn.retiringConnection?.stop.abort();
    for (const follower of this.delivery.activeGoalFollowers) {
      follower.cancel();
    }
    this.delivery.activeGoalFollowers.clear();
    this.lifecycle.presenceEpoch++;
    // Every principal serve ends now, so a `ready` still waiting for the broker rejects and no new
    // request is taken. Its handlers in flight finish below, before the connection they reply on
    // closes, or their requests' deadlines pass.
    const principalStops = [...this.delivery.principalServes.values()].map((intent) => this.parts.principalServe.stopPrincipalServe(intent, false));
    this.parts.presence.cancelRebind();
    // Wake a reestablishLoop sitting in backoff so it sees `stopped` and exits instead of
    // sleeping out retryMs; also clears the timer so it can't fire later.
    this.parts.reconnection.kickBackoff();
    for (const wake of [...this.lifecycle.membershipPauses]) wake();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.cred.cancelBearerRenewal?.();
    this.parts.credentials.cancelCredsRefresh();
    if (this.cred.authExpiryReconnectTimer) clearTimeout(this.cred.authExpiryReconnectTimer);
    // A terminal endpoint has no future epoch to retry a watch delete. Keep each result for its
    // stop handle, and defer the endpoint's rejection until shutdown is complete.
    for (const watch of this.conn.membershipFeedWatches) {
      watch.stopped = true;
      watch.arm = watch.arm.catch(() => {}).then(async () => {
        await this.parts.subscriptions.disarmMembershipWatch(watch);
        await this.parts.subscriptions.deleteRetainedMembershipConsumer(watch);
      }).catch((err) => {
        if (!this.conn.nc || this.conn.nc.isClosed()) return;
        watch.rejectStop?.(err);
        throw err;
      });
      watch.stopPromise ??= watch.arm;
    }
    const membershipStops = await Promise.allSettled([...this.conn.membershipFeedWatches].map((watch) => watch.arm));
    for (const watch of this.conn.membershipFeedWatches) {
      watch.resolveStop?.();
      watch.resolveStop = undefined;
      watch.rejectStop = undefined;
    }
    this.conn.membershipFeedWatches.clear();
    if (!publishOffline) {
      await Promise.allSettled(this.delivery.streamMsgs.map((msgs) => msgs.close()));
    } else {
      for (const msgs of this.delivery.streamMsgs) {
        try {
          msgs.stop();
        } catch {
          /* already closed */
        }
      }
    }
    this.parts.presence.retireWatch();
    if (this.conn.channelWatchIter) this.retireKvWatch(this.conn.channelWatchIter);
    this.conn.channelWatchIter = undefined;
    this.parts.deliveryLease.stopDeliveryLeaseWatch();
    await Promise.all(principalStops);
    try {
      if (this.identity.doRegister && publishOffline) {
        await this.parts.presence.publishOffline();
      }
    } catch {
      /* best-effort graceful leave */
    }
    await Promise.all([this.parts.deliveryLease.settleDeliveryLeaseWatches(), this.settleKvWatches()]);
    // DM-only: the pull above is stopped, so no new copy reaches the handler. Let a running handler
    // settle while the connection is still open, so its ack can reach the broker; close either way.
    let dmOnlyUnsettled = false;
    if (this.identity.dmOnly && this.delivery.dmOnlyInFlight) {
      const settleMs = this.identity.dmOnly.settleTimeoutMs ?? 30_000;
      dmOnlyUnsettled = await withDeadline(this.delivery.dmOnlyInFlight.then(() => false), settleMs, () => new Error("unsettled"))
        .catch(() => true);
    }
    if (!publishOffline && this.conn.nc && !this.conn.nc.isClosed()) {
      // Flush UNSUBs from closed pull consumers before sending -NAK so nats-server cannot re-deliver to this socket.
      await this.conn.nc.flush().catch(() => {});
      const naks = [...this.conn.pendingDurableNaks.values()];
      this.conn.pendingDurableNaks.clear();
      for (const nak of naks) {
        try { nak(); } catch { /* closing */ }
      }
      if (naks.length > 0) await this.conn.nc.flush().catch(() => {});
    } else {
      this.conn.pendingDurableNaks.clear();
    }
    await this.parts.credentials.closeWithoutLibraryReconnect(this.conn.nc);
    // #1356: stop() does its own teardown and never runs clearConnectionScoped, so clear here too —
    // AFTER the best-effort offline publish above, which would otherwise re-record a refusal on its
    // way out. A stopped endpoint has no live basis for "this bucket is refusing writes", and the
    // duration is computed from `Date.now()`, so a retained record does not merely go stale: it keeps
    // COUNTING UP for as long as the dead object is held.
    this.parts.presence.clearPresenceWriteFailure();
    // Custody callers must not observe stop completion while a concurrent rebind can still
    // publish a late consuming connection. doRebuild closes its stopped epoch before resolving.
    await this.lifecycle.rebuildPromise;
    await this.lifecycle.startPromise;
    await this.parts.credentials.waitForServingSwap();
    if ([...this.conn.ownedConnections].some((nc) => !nc.isClosed()))
      throw new Error("endpoint stop could not prove its connection closed; local consumer custody must be retained");
    if (dmOnlyUnsettled)
      throw new Error(`endpoint stop closed the connection but the DM-only handler did not settle within ${this.identity.dmOnly?.settleTimeoutMs ?? 30_000}ms; its copy stays unacked and handler custody must be retained`);
    const membershipFailure = membershipStops.find((result) => result.status === "rejected");
    if (membershipFailure) throw membershipFailure.reason;
  }

  /** The native binding of every connection this endpoint holds. A host compares the list with a
   *  complete native census of the account to show that no other connection uses it. The list
   *  proves neither liveness nor the absence of other connections. A stopped endpoint whose
   *  connections all closed reports none. It throws while there is no settled answer: before
   *  start, during a start, rebuild or stop, while a credential transaction or its connection swap
   *  is pending, and while the connection is down or redialing. */
  nativeConnections(): NativeConnectionBinding[] {
    const unsettled = (why: string) => new Error(`endpoint connection inventory is unsettled: ${why}`);
    if (this.lifecycle.startPromise !== undefined || this.lifecycle.rebuildPromise !== undefined || this.lifecycle.reconnecting)
      throw unsettled("a start or rebuild is in flight");
    const open = [...this.conn.ownedConnections].filter((nc) => !nc.isClosed());
    if (this.lifecycle.stopped) {
      if (open.length > 0) throw unsettled("the endpoint stopped but a connection has not closed");
      return [];
    }
    if (this.cred.credsTxnsRunning > 0 || this.cred.residentSwap !== undefined)
      throw unsettled("a credential adoption is in flight");
    if (!this.conn.nc || !this.conn.nativeBound) throw unsettled("the connection is down or redialing");
    return open.map((nc) => nativeConnectionBinding(nc, "endpoint connection"));
  }
}
