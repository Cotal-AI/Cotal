// The connection a CotalEndpoint holds and every handle opened on it, in one object the endpoint's
// internal parts read by reference. Not re-exported by the index.
import type { NatsConnection } from "@nats-io/transport-node";
import type { JetStreamClient, JetStreamManager } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import type { IssuedSubjectPermission } from "./issued-authority.js";
import type { MembershipFeedWatch } from "./endpoint-subscriptions.js";

/** Created by the `CotalEndpoint` before its parts. The connection part opens and clears it; the rebuild
 *  and the parts that open a handle lazily (`??=`) also write it. Every other part takes it as `Readonly`
 *  and reads a field when it uses it, never a copy. */
export interface ConnectionState {
  nc?: NatsConnection;
  js?: JetStreamClient;
  jsm?: JetStreamManager;
  kv?: KV;
  channelKv?: KV;
  channelWatchIter?: Awaited<ReturnType<KV["watch"]>>;
  /** Plane-3 durable-membership registry KV — lazily opened by the privileged delivery daemon (or a
   *  short-lived provisioner). */
  membersKv?: KV;
  aclKv?: KV;
  managerLeaseKv?: KV;
  /** Our revision of the per-space daemon-credential renewal lease (#1634), or undefined when we do
   *  not hold it. Cleared with the bound KV handle: a revision from a dead connection is not a lease
   *  we can prove we still hold. */
  daemonRenewalLeaseRevision?: number;
  membershipFeedKv?: KV;
  /** Caller-owned membership watches survive a connection rebuild as INTENT. Their iterators are
   *  connection-scoped and are stopped/re-created around the epoch swap. */
  readonly membershipFeedWatches: Set<MembershipFeedWatch>;
  /** Publish permissions presented on each watch's connection, refreshed only when it authenticates.
   *  Missing context preserves broker-checked cleanup for other supported authentication forms. */
  readonly watchDeletePermissions: WeakMap<object, () => IssuedSubjectPermission | undefined>;
  /** Includes detached predecessors until their actual connection reports closed. */
  readonly ownedConnections: Set<NatsConnection>;
  readonly requestsAwaitingReply: Map<NatsConnection, Map<(error: Error) => void, { reply: string; settled: Promise<void> }>>;
  /** Detached connection owned by the rebuild until its bounded reply wait ends. */
  retiringConnection?: { nc: NatsConnection; stop: AbortController };
  /** The issuer-bound generation, learned once per connection from the accepted row. */
  issuedGeneration?: string;
  /** Routing metadata from the last validated agent transport. Not a broker grant. */
  pluginChannelsEnabled: boolean;
  pluginChannelEpoch?: number;
  /** Whether the current connection has a binding to report: the last `transport` edge, cleared
   *  when a reconnect is requested on it. Read by {@link nativeConnections}. */
  nativeBound: boolean;
  /** The last acknowledgement the broker refused for its longer form, and the connection it was sent on.
   *  Cleared when that connection comes back, because the broker can have been configured meanwhile. */
  ackRefusal?: { nc: NatsConnection; at: number; reason: string };
  /** The durable consumers the current connection bound, by stream and name: the broker's creation
   *  time of each and the connection that bound it. A copy is answered only for a consumer recorded
   *  here on the connection the answer goes out on. */
  boundConsumers: Map<string, { created: string; nc: NatsConnection }>;
  /** The connection whose bind completed: set where the endpoint announces the connection bound, and
   *  cleared with the rest of the connection's state, so a bind that failed or is still running never
   *  has it. */
  bound?: NatsConnection;
  /** The NAK that answers each durable copy still waiting on this endpoint, keyed by the consumer
   *  that delivered it and the message's stream sequence. One entry per message, so a redelivery of
   *  a message already held replaces its entry instead of adding one, and an entry holds the copy's
   *  acknowledgement subject rather than its payload. An entry goes when the message is acked through
   *  any of its delivery handles, and when the handle that owns it naks it. Drained only after pull
   *  consumers have unsubscribed during a handoff stop (`publishOffline: false`). */
  pendingDurableNaks: Map<string, () => void>;
}

/** A state with no connection: every handle unset and every collection empty. */
export function newConnectionState(): ConnectionState {
  return {
    membershipFeedWatches: new Set<MembershipFeedWatch>(),
    watchDeletePermissions: new WeakMap<object, () => IssuedSubjectPermission | undefined>(),
    ownedConnections: new Set<NatsConnection>(),
    requestsAwaitingReply: new Map(),
    pluginChannelsEnabled: false,
    nativeBound: false,
    boundConsumers: new Map(),
    pendingDurableNaks: new Map(),
  };
}
