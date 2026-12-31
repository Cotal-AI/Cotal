/** The only surface the agent's logic (inbox, channels, messaging, presence, turns, supervision)
 *  has onto the mesh. The owner of the connection implements it. Nothing here carries a credential,
 *  a bearer, a connection or a JetStream handle: a delivery reaches the logic as an opaque
 *  {@link DeliveryRef}, and every effect goes back through the owner. */
import type {
  AgentCard,
  AnycastStatus,
  AnycastTakeOutcome,
  AttentionMode,
  CardMetaChanges,
  ChannelConfig,
  ChannelMode,
  ChannelPostsOptions,
  ChannelPostsPage,
  ControlReply,
  CotalMessage,
  Delivery,
  DeliveryClass,
  DeliveryLeaseInfo,
  SessionDisplayLabelCommand,
  SessionDisplayLabelReply,
  EpArgsFit,
  EpAttributedReply,
  EpCaller,
  EpVerbTarget,
  MessageMeta,
  MulticastOptions,
  Part,
  PluginMentionPointer,
  Presence,
  PresenceCondition,
  PresenceStatus,
  RegistryEndpointsInput,
  RegistryEndpointsOutput,
  DiscoveredService,
  SubmitAndFollowGoalOptions,
} from "@cotal-ai/core";
import type { EmitterEndpoint } from "./emitter-endpoint.js";
import type { LiveRightsAskStatus, LiveRightsResult, RequestedRight } from "./live-rights-client.js";

/** What a manager command answered. `unsentArg` names an argument that this process refused itself, with nothing
 *  sent, because the manager's contract does not declare it. A refusal the manager returned never sets it.
 *  `fileNotice` says, on a spawn that started or may still be starting, that the spawner's file permission was not
 *  handed on in full. */
export type ManagerReply = ControlReply & { instanceId?: string; outcome?: "executed" | "not-executed" | "unknown"; unsentArg?: string; fileNotice?: string };

/** One delivered copy as the logic sees it. Its identity is the reference itself; settling it goes
 *  through {@link LogicPort.receipt} or {@link LogicPort.take}. */
export interface DeliveryRef {
  /** Whether a surfaced receipt commits this copy with the broker. A live copy commits nothing. */
  readonly durable: boolean;
  /** The broker's delivery count of a durable copy, 1 on the first delivery. */
  readonly deliveryCount?: number;
  /** How long the broker waits for a receipt before it may deliver the copy again. */
  readonly ackWaitMs?: number;
  /** A role request on an auth mesh, whose take must be recorded before it is shown (SPEC §8.1). */
  readonly takeable: boolean;
}

/** `surfaced`: the copy reached the host. `working`: restart its ack wait. `nak`: decline for now. */
export type ReceiptKind = "surfaced" | "working" | "nak";

/** `waiting`: the acknowledgement could not go out because a reconnect has the endpoint unbound, and
 *  the owner makes it once the bind is back; {@link LogicPort.onSettled} reports the outcome. */
export type ReceiptResult = "done" | "waiting";

/** A message the owner hands to the logic. */
export interface Inbound {
  message: CotalMessage;
  delivery: DeliveryRef;
  meta?: MessageMeta;
}

type Attributed = { msg: CotalMessage; ack: { seq: number; duplicate: boolean } };
type SendOpts = { parts?: Part[]; replyTo?: string; contextId?: string };

export interface LogicPort {
  /** Receive each copy delivered while this port is current. */
  onMessage(handler: (inbound: Inbound) => void): void;
  /** Learn the outcome of an acknowledgement {@link receipt} answered `waiting` for. */
  onSettled(handler: (delivery: DeliveryRef, outcome: "committed" | "failed") => void): void;
  /** Settle a delivered copy, once. Throws for a reference this port was not given, or one already
   *  settled, and when the receipt cannot be sent and will not be: the copy then stays with the
   *  broker, which may deliver it again. */
  receipt(delivery: DeliveryRef, kind: ReceiptKind): ReceiptResult;
  /** Record this reader's take of a role request before showing it. */
  take(delivery: DeliveryRef): Promise<AnycastTakeOutcome>;

  readonly publish: {
    multicast(text: string, opts?: MulticastOptions): Promise<CotalMessage>;
    multicastWithAck(text: string, opts?: MulticastOptions): Promise<{ msg: CotalMessage; seq: number; duplicate: boolean }>;
    unicast(to: string, text: string, opts?: SendOpts & { addressFence?: { lifecycleUid: string; sequence: number } }): Promise<Attributed>;
    anycast(role: string, text: string, opts?: SendOpts): Promise<Attributed>;
    anycastStatus(seq: number, id?: string): Promise<AnycastStatus>;
    cancelAnycast(seq: number, id?: string): Promise<AnycastStatus>;
  };

  readonly presence: {
    setStatus(status: PresenceStatus, activity?: string): Promise<void>;
    setActivity(activity: string): Promise<void>;
    setCondition(condition: PresenceCondition | null): Promise<void>;
    noteActivity(at?: number): void;
    setCardModel(model: string, variant?: string, provider?: string): Promise<void>;
    setCardCwd(cwd: string): Promise<void>;
    setCardMeta(changes: CardMetaChanges): Promise<void>;
    setAttention(attention: AttentionMode): Promise<void>;
    setChannelModes(modes: Record<string, ChannelMode>): Promise<void>;
    /** Hold every presence write, heartbeats included, until released. The hold is the owner's: a
     *  newer port keeps it, and only the current port can release it. */
    hold(held: boolean): void;
    /** Write this agent's presence once now, whether or not it is held. */
    republish(): Promise<void>;
  };

  readonly read: {
    principal(): { owner: string; actor: string };
    card(): Readonly<AgentCard>;
    roster(): Presence[];
    readRoster(): Promise<Presence[]>;
    joinedChannels(): string[];
    pendingDurableLeaves(): string[];
    channelConfig(channel: string): ChannelConfig | undefined;
    channelReplay(channel: string): boolean;
    channelDeliveryClass(channel: string): DeliveryClass;
    refreshChannels(): Promise<void>;
    listChannels(): Promise<{ channel: string; messages: number; config?: ChannelConfig }[]>;
    memberships(channel?: string): Promise<{ channel: string; generation: number; activated: boolean; lifecycleUid?: string }[] | undefined>;
    deliveryLease(shard: number): Promise<DeliveryLeaseInfo | undefined>;
    deliveryLeaseHolder(shard: number): Promise<string | undefined>;
    chatFrontier(): Promise<number>;
    channelRoutingMode(): "legacy" | "isolated" | undefined;
    channelAccess(): import("@cotal-ai/core").ChannelAccess;
    mediatedChannels?(): boolean;
    channelFrontier(channel: string): Promise<number>;
    recallChannel(channel: string, sinceSeq: number): Promise<{ messages: CotalMessage[]; seqs: number[]; dropped: boolean; unanswered: boolean }>;
    /** One page of a channel's retained posts, as far back as the channel replays. */
    channelPosts(channel: string, options: ChannelPostsOptions): Promise<ChannelPostsPage>;
    /** The broker's live message limit. Throws when not connected. */
    maxPayload(): number;
  };

  readonly call: {
    ownLiveRights(): LiveRightsResult;
    askLiveRight(right: RequestedRight, reason: string, signal?: AbortSignal): Promise<LiveRightsAskStatus>;
    readPluginMentionHistory(pointer: PluginMentionPointer): Promise<CotalMessage | undefined>;
    joinChannel(channel: string): Promise<{ joined: boolean; backfilled: number; durable: boolean; reason?: string }>;
    leaveChannel(channel: string, legacyDiscoveryMessage?: string): Promise<{ left: boolean }>;
    invokeService(
      endpoint: string,
      command: string,
      args?: Record<string, unknown>,
      opts?: { target?: EpVerbTarget; deadlineMs?: number; follow?: boolean; signal?: AbortSignal; instanceId?: string; classInstanceId?: string; fitArgs?: EpArgsFit },
    ): Promise<EpAttributedReply>;
    invokeLiveArtifact(command: string, args: Record<string, unknown>, opts?: { fitArgs?: EpArgsFit; signal?: AbortSignal }): Promise<EpAttributedReply>;
    displayLabels<Command extends SessionDisplayLabelCommand>(command: Command, args: Record<string, unknown>): Promise<SessionDisplayLabelReply<Command>>;
    followServiceGoal(
      endpoint: string,
      submit: (signal?: AbortSignal) => Promise<EpAttributedReply>,
      deadlineMs?: number,
      opts?: Pick<SubmitAndFollowGoalOptions, "reconcile" | "signal" | "prepare">,
    ): Promise<EpAttributedReply>;
    serviceRailCaller(): EpCaller;
    /** Observe frames on `subject` (a turn-notice filter); the handler gets no handle to answer them. */
    tap(handler: (subject: string, msg: CotalMessage | undefined) => void, subject: string): void;
    /** The registry's listing as this session's credential sees it. */
    listEndpoints(input: RegistryEndpointsInput): Promise<{ unbound: true } | { unbound?: false; reply: EpAttributedReply; page?: RegistryEndpointsOutput }>;
    /** The resolved command surface of `endpoint`: compiled contracts and the caller, data only. */
    describeService(endpoint: string, opts?: { refresh?: boolean; instanceId?: string }): Promise<DiscoveredService>;
    describeCheckedService?(endpoint: string, instanceId: string): Promise<DiscoveredService>;
    invokeCheckedService?(endpoint: string, instanceId: string, command: string, args?: Record<string, unknown>,
      opts?: { deadlineMs?: number; signal?: AbortSignal }): Promise<EpAttributedReply>;
  };

  /** The event plane's view of the endpoint: exactly the members the event emitter uses, each
   *  admitted when used. Nothing in it leads back to the endpoint. */
  events(): EmitterEndpoint;
}

/** A {@link Delivery}-shaped view of `ref` for logic written against core's delivery: every answer is
 *  a receipt through `port`, never a broker answer. An answer the port accepted is not sent again, as
 *  a broker handle ignores a second one. `ack` returns what the receipt returned, which the inbox's
 *  commits read as `Pending["ack"]`. */
export function receiptDelivery(port: LogicPort, ref: DeliveryRef): Delivery {
  let answered = false;
  const once = (kind: ReceiptKind): ReceiptResult | void => {
    if (answered) return;
    const result = port.receipt(ref, kind);
    answered = true;
    return result;
  };
  const redelivery = ref.ackWaitMs === undefined ? undefined
    : { deliveryCount: ref.deliveryCount ?? 1, ackWaitMs: ref.ackWaitMs, working: () => { if (!answered) port.receipt(ref, "working"); } };
  return {
    durable: ref.durable,
    ack: () => once("surfaced"),
    nak: () => { once("nak"); },
    ...(redelivery ? { redelivery } : {}),
    ...(ref.takeable ? { take: () => port.take(ref) } : {}),
  };
}

/** Feed each copy the port delivers to `sink.message` as a receipt-backed delivery, and report an
 *  acknowledgement the owner held for a bind by the `ack` function that copy carried. */
export function receiveThrough(port: LogicPort, sink: {
  message: (message: CotalMessage, delivery: Delivery, meta?: MessageMeta) => void;
  settled: (ack: Delivery["ack"] | undefined, outcome: "committed" | "failed") => void;
}): void {
  const acks = new WeakMap<DeliveryRef, Delivery["ack"]>();
  port.onMessage(({ message, delivery: ref, meta }) => {
    const delivery = receiptDelivery(port, ref);
    acks.set(ref, delivery.ack);
    sink.message(message, delivery, meta);
  });
  port.onSettled((ref, outcome) => sink.settled(acks.get(ref), outcome));
}
