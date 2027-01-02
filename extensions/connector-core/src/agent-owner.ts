/** The owner of an agent's mesh presence: the endpoint, and through it the connection, the
 *  credentials and their renewal, the durable consumers, presence and the served agent endpoint.
 *  The agent's logic reaches the mesh only through the {@link LogicPort} this owner hands out, so the
 *  logic never holds the endpoint, a connection or a JetStream handle.
 *
 *  One port is current at a time. Every member of every port passes {@link AgentOwner.admit} before
 *  it touches the endpoint, so a port the owner retired, or one a newer port replaced, reaches
 *  nothing. The generation belongs to the port object, never to anything the caller passes. */
import type { CotalEndpoint, CotalMessage, Delivery, MessageMeta, TransportState } from "@cotal-ai/core";
import type { DeliveryRef, Inbound, LogicPort, ReceiptKind, ReceiptResult } from "./agent-port.js";
import { OwnerCalls } from "./agent-owner-calls.js";
import { emitterSurface } from "./agent-owner-events.js";
import { ASK_RIGHT_UNAVAILABLE, type LiveRightAskTransport, type LiveRightsResult } from "./live-rights-client.js";

/** One copy as the owner tracks it: the broker's handle, the port generation it was issued on, and
 *  how long this reader can still vouch that it holds the copy (its ack wait as last restarted). */
interface Issued {
  delivery: Delivery;
  generation: number | undefined;
  ownedUntil?: number;
  settled: boolean;
  id: string;
}

type Settled = (ref: DeliveryRef, outcome: "committed" | "failed") => void;

export interface AgentOwnerOptions {
  /** Where a refused use is reported. Defaults to the connector's diagnostic line on stderr. */
  log?: (message: string) => void;
  /** Whether the endpoint has finished its bind and its transport is up, as the agent tracks it.
   *  Defaults to the endpoint's own `transport` and `connection` edges. */
  bound?: () => boolean;
  /** The endpoint the port's members call, read at each call. Defaults to the one given. */
  endpoint?: () => CotalEndpoint;
  ownLiveRights?: () => LiveRightsResult;
  canAskLiveRight?: () => boolean;
  liveRightAskTransport?: LiveRightAskTransport;
}

export class AgentOwner {
  /** The owner's own record of each reference it issued. A receipt is matched here and never against
   *  the reference's fields. Held weakly: a reference the logic dropped needs no answer from here,
   *  and the broker delivers its copy again. */
  private readonly issuedRefs = new WeakMap<DeliveryRef, Issued>();
  private readonly generations = new WeakMap<LogicPort, number>();
  /** Every call the logic made through a port, from admission until it settles. */
  private readonly calls = new OwnerCalls();
  private readonly onMessage = new Map<number, (inbound: Inbound) => void>();
  private readonly onSettled = new Map<number, Settled>();
  /** Surfaced copies whose ack threw while a reconnect had the endpoint unbound. A copy the new
   *  connection delivered acks on it directly, so only copies of the closed connection wait here:
   *  at most what the logic had received and not yet settled when it closed. */
  private readonly waiting = new Map<DeliveryRef, Issued>();
  private readonly waitingById = new Map<string, DeliveryRef>();
  private connected = false;
  private transportConnected = false;
  private readonly bound: () => boolean;
  private readonly endpoint: () => CotalEndpoint;
  /** Whether the logic holds this agent's presence writes. */
  private presenceHeld = false;
  private readonly rawPublishPresence: () => Promise<void>;
  private stopped = false;
  private issued = 0;
  private current?: number;
  private readonly log: (message: string) => void;

  constructor(ep: CotalEndpoint, private readonly opts: AgentOwnerOptions = {}) {
    this.log = opts.log ?? ((message) => process.stderr.write(`[cotal-connector] ${message}\n`));
    this.bound = opts.bound ?? (() => this.connected && this.transportConnected);
    this.endpoint = opts.endpoint ?? (() => ep);
    this.rawPublishPresence = this.gatePresence(ep);
    ep.on("message", (m: CotalMessage, d: Delivery, meta?: MessageMeta) => this.deliver(m, d, meta));
    ep.on("transport", (e: TransportState) => { this.transportConnected = e.connected; });
    ep.on("connection", (e: { connected: boolean }) => {
      this.connected = e.connected;
      if (e.connected) this.retryWaiting();
    });
  }

  /** Route every presence write of `ep`, the heartbeat's included, through the hold. Returns the
   *  write itself, for a republish that does not wait for the hold. */
  private gatePresence(ep: CotalEndpoint): () => Promise<void> {
    const presence = (ep as unknown as { presence?: { publishPresence?: () => Promise<void> } }).presence;
    if (!presence || typeof presence.publishPresence !== "function") return async () => {};
    const raw = presence.publishPresence.bind(presence);
    presence.publishPresence = async () => {
      if (this.presenceHeld) return;
      await raw();
    };
    return raw;
  }

  /** Terminal: drop every acknowledgement still waiting for a bind, unsent. */
  stop(): void {
    this.stopped = true;
    this.waiting.clear();
    this.waitingById.clear();
  }

  /** Hand a delivered copy to the current port. A fresh copy of a message whose acknowledgement waits
   *  for the bind is not shown again: a durable one becomes the copy that acknowledgement answers. */
  private deliver(message: CotalMessage, delivery: Delivery, meta?: MessageMeta): void {
    const waitingRef = message.id === "" ? undefined : this.waitingById.get(message.id);
    const waiting = waitingRef && this.waiting.get(waitingRef);
    if (waiting) {
      if (delivery.durable) {
        waiting.delivery = delivery;
        waiting.ownedUntil = delivery.redelivery && Date.now() + delivery.redelivery.ackWaitMs;
      }
      return;
    }
    const handler = this.current === undefined ? undefined : this.onMessage.get(this.current);
    if (!handler) return;
    handler({ message, delivery: this.issue(delivery, message.id), meta });
  }

  /** Stop admitting `port`. Its calls already admitted still answer their callers; with `drainMs`,
   *  each still open after it is answered as unknown. In production no port is retired. */
  retire(port: LogicPort, opts: { drainMs?: number } = {}): void {
    const generation = this.generations.get(port);
    if (generation === undefined) return;
    if (generation === this.current) this.current = undefined;
    this.calls.retire(generation, opts.drainMs);
  }

  /** Calls made through `port` that have not settled. */
  inFlight(port: LogicPort): number {
    const generation = this.generations.get(port);
    return generation === undefined ? 0 : this.calls.open(generation);
  }

  /** Resolves once `port` is retired and every call made through it has settled. */
  drained(port: LogicPort): Promise<void> {
    const generation = this.generations.get(port);
    return generation === undefined ? Promise.resolve() : this.calls.drained(generation);
  }

  /** The single admission point: a use of a port of `generation`, named `use`, may reach the
   *  endpoint only while that generation is the current one. A refusal is logged and thrown. */
  private admit(generation: number, use: string): void {
    if (generation === this.current) return;
    const message = `refused ${use} from the agent logic's port of generation ${generation}: that port was retired${this.current === undefined ? "" : ` (generation ${this.current} is current)`}`;
    this.log(message);
    throw new Error(message);
  }

  /** The reference the logic gets for one delivered copy, issued on the current port. */
  refer(delivery: Delivery): DeliveryRef {
    return this.issue(delivery, "");
  }

  private issue(delivery: Delivery, id: string): DeliveryRef {
    const ref: DeliveryRef = Object.freeze({
      durable: delivery.durable,
      deliveryCount: delivery.redelivery?.deliveryCount,
      ackWaitMs: delivery.redelivery?.ackWaitMs,
      takeable: delivery.take !== undefined,
    });
    const ownedUntil = delivery.redelivery && Date.now() + delivery.redelivery.ackWaitMs;
    this.issuedRefs.set(ref, { delivery, generation: this.current, ownedUntil, settled: false, id });
    return ref;
  }

  /** The owner's record of `ref`, issued on the port of `generation` and still open. */
  private lookup(generation: number, ref: DeliveryRef): Issued {
    const issued = this.issuedRefs.get(ref);
    if (!issued || issued.generation !== generation) throw new Error("this delivery was not handed to this port by the agent's owner");
    return issued;
  }

  private receipt(generation: number, ref: DeliveryRef, kind: ReceiptKind): ReceiptResult {
    const issued = this.lookup(generation, ref);
    if (issued.settled) {
      if (kind === "working") return "done";
      throw new Error("this delivery was already settled");
    }
    if (kind === "working") {
      issued.delivery.redelivery?.working();
      if (issued.delivery.redelivery) issued.ownedUntil = Date.now() + issued.delivery.redelivery.ackWaitMs;
      return "done";
    }
    if (kind === "nak") {
      issued.settled = true;
      issued.delivery.nak();
      return "done";
    }
    try {
      issued.delivery.ack();
    } catch (e) {
      if (!this.ackMayWait(issued)) throw e;
      this.waiting.set(ref, issued);
      if (issued.id !== "") this.waitingById.set(issued.id, ref);
      return "waiting";
    }
    issued.settled = true;
    return "done";
  }

  /** A reconnect drops the connection for a moment, and an ack then throws although the consumer that
   *  delivered the copy is still there. It waits for the bind while this reader holds the copy. The
   *  rebuild reports the transport down before the endpoint unbound and a host can drain between the
   *  two, so either edge qualifies. Every such loss ends in a bind or in stop. */
  private ackMayWait(issued: Issued): boolean {
    return !this.stopped && !this.bound() && holds(issued);
  }

  /** The bind is done. The handle acks only on the consumer incarnation that delivered the copy, so a
   *  consumer created again in the meantime refuses it, and so does a copy whose ack wait has run out.
   *  Either is a failed ack, as one made while bound is. */
  private retryWaiting(): void {
    if (this.stopped) return;
    const waiting = [...this.waiting];
    this.waiting.clear();
    this.waitingById.clear();
    for (const [ref, issued] of waiting) {
      issued.settled = true;
      let outcome: "committed" | "failed" = "failed";
      if (holds(issued)) {
        try {
          issued.delivery.ack();
          outcome = "committed";
        } catch { /* reported to the logic as failed */ }
      }
      const settled = issued.generation === this.current && issued.generation !== undefined ? this.onSettled.get(issued.generation) : undefined;
      settled?.(ref, outcome);
    }
  }

  private take(generation: number, ref: DeliveryRef): ReturnType<LogicPort["take"]> {
    try {
      const take = this.lookup(generation, ref).delivery.take;
      if (!take) throw new Error("this delivery is not a role request with a take");
      return take();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** A new port for the agent's logic, which becomes the current one and retires any earlier port.
   *  Every member is admitted when it is called and then reads the endpoint. */
  port(): LogicPort {
    if (this.current !== undefined) this.calls.retire(this.current);
    const generation = ++this.issued;
    this.current = generation;
    const port = this.admitted(generation, this.members(generation));
    this.generations.set(port, generation);
    return port;
  }

  /** `members` with every function wrapped in {@link admit}. A refused async member rejects, so a
   *  caller that only handles the promise still sees the refusal; a refused sync member throws. */
  private admitted(generation: number, members: LogicPort): LogicPort {
    const wrap = <T extends object>(group: T, prefix: string): T => {
      const out: Record<string, unknown> = {};
      for (const [name, member] of Object.entries(group)) {
        const use = `${prefix}${name}`;
        out[name] = typeof member === "function"
          ? (...args: unknown[]) => {
            try {
              this.admit(generation, use);
            } catch (e) {
              if (ASYNC_MEMBERS.has(use)) return Promise.reject(e);
              throw e;
            }
            const result = (member as (...a: unknown[]) => unknown)(...args);
            return result instanceof Promise ? this.calls.track(generation, use, result) : result;
          }
          : wrap(member as object, `${use}.`);
      }
      return Object.freeze(out) as T;
    };
    return wrap(members, "");
  }

  private members(generation: number): LogicPort {
    const ep = () => this.endpoint();
    return {
      onMessage: (handler) => { this.onMessage.set(generation, handler); },
      onSettled: (handler) => { this.onSettled.set(generation, handler); },
      receipt: (ref, kind) => this.receipt(generation, ref, kind),
      take: (ref) => this.take(generation, ref),
      events: () => emitterSurface(ep, (use) => this.admit(generation, use),
        <T>(use: string, started: Promise<T>) => this.calls.track(generation, use, started) as Promise<T>),
      publish: {
        multicast: (text, opts) => ep().multicast(text, opts),
        multicastWithAck: (text, opts) => ep().multicastWithAck(text, opts),
        unicast: (to, text, opts) => ep().unicastAttributed(to, text, opts),
        anycast: (role, text, opts) => ep().anycastAttributed(role, text, opts),
        anycastStatus: (seq, id) => ep().anycastStatus(seq, id),
        cancelAnycast: (seq, id) => ep().cancelAnycast(seq, id),
      },
      presence: {
        setStatus: (status, activity) => ep().setStatus(status, activity),
        setActivity: (activity) => ep().setActivity(activity),
        setCondition: (condition) => ep().setCondition(condition),
        noteActivity: (at) => ep().noteActivity(at),
        setCardModel: (model, variant, provider) => ep().setCardModel(model, variant, provider),
        setCardCwd: (cwd) => ep().setCardCwd(cwd),
        setCardMeta: (changes) => ep().setCardMeta(changes),
        setAttention: (attention) => ep().setAttention(attention),
        setChannelModes: (modes) => ep().setChannelModes(modes),
        hold: (held) => { this.presenceHeld = held; },
        republish: () => this.rawPublishPresence(),
      },
      read: {
        principal: () => ep().principal,
        card: () => ep().card,
        roster: () => ep().getRoster(),
        readRoster: () => ep().readPresence(),
        joinedChannels: () => ep().joinedChannels(),
        pendingDurableLeaves: () => ep().pendingDurableLeaves(),
        channelConfig: (channel) => ep().getChannelConfig(channel),
        channelReplay: (channel) => ep().channelReplay(channel),
        channelDeliveryClass: (channel) => ep().channelDeliveryClass(channel),
        refreshChannels: () => ep().readChannels(),
        listChannels: () => ep().listChannels(),
        memberships: (channel) => ep().fetchMemberships(channel),
        deliveryLease: (shard) => ep().readDeliveryLease(shard),
        deliveryLeaseHolder: (shard) => ep().deliveryLeaseHolder(shard),
        chatFrontier: () => ep().chatFrontier(),
        channelRoutingMode: () => ep().channelRoutingMode(),
        channelAccess: () => ep().channelAccess(),
        mediatedChannels: () => ep().mediatedChannels,
        channelFrontier: (channel) => ep().channelFrontier(channel),
        recallChannel: (channel, sinceSeq) => ep().recallChannel(channel, sinceSeq),
        channelPosts: (channel, options) => ep().channelPosts(channel, options),
        maxPayload: () => ep().maxPayload,
      },
      call: {
        ownLiveRights: () => this.opts.ownLiveRights?.(),
        askLiveRight: (right, reason, signal) => this.opts.canAskLiveRight?.() && this.opts.liveRightAskTransport
          ? this.opts.liveRightAskTransport.ask(ep(), { rights: [right], reason }, signal) : Promise.reject(new Error(ASK_RIGHT_UNAVAILABLE)),
        readPluginMentionHistory: (pointer) => ep().readPluginMentionHistory(pointer),
        joinChannel: (channel) => ep().joinChannel(channel),
        leaveChannel: (channel, legacy) => ep().leaveChannel(channel, legacy),
        invokeService: (endpoint, command, args, opts) => ep().invokeService(endpoint, command, args, opts),
        invokeLiveArtifact: async (command, args, opts) => ep().invokeLiveArtifact(command, args, opts),
        displayLabels: (command, args) => ep().displayLabels(command, args),
        followServiceGoal: (endpoint, submit, deadlineMs, opts) => ep().followServiceGoal(endpoint, submit, deadlineMs, opts),
        serviceRailCaller: () => ep().serviceRailCaller(),
        tap: (handler, subject) => ep().tap(handler, { subject }),
        listEndpoints: (input) => ep().listEndpoints(input),
        describeService: (endpoint, opts) => ep().discoverService(endpoint, opts),
        describeCheckedService: (endpoint, instanceId) => ep().checkedEndpoints().describe({ endpoint, instanceId }),
        invokeCheckedService: (endpoint, instanceId, command, args, opts) => ep().checkedEndpoints().invoke({ endpoint, instanceId }, command, args, opts),
      },
    };
  }
}

function holds(issued: Issued): boolean {
  return issued.ownedUntil !== undefined && Date.now() < issued.ownedUntil;
}

/** The port members that return a promise, so a refusal of one rejects instead of throwing. */
const ASYNC_MEMBERS = new Set([
  "take",
  "publish.multicast", "publish.multicastWithAck", "publish.unicast", "publish.anycast", "publish.anycastStatus", "publish.cancelAnycast",
  "presence.setStatus", "presence.setActivity", "presence.setCondition", "presence.setCardModel", "presence.setCardCwd",
  "presence.setCardMeta", "presence.setAttention", "presence.setChannelModes", "presence.republish",
  "read.readRoster", "read.refreshChannels", "read.listChannels", "read.memberships", "read.deliveryLease",
  "read.deliveryLeaseHolder", "read.chatFrontier", "read.channelFrontier", "read.recallChannel", "read.channelPosts",
  "call.readPluginMentionHistory", "call.joinChannel", "call.leaveChannel", "call.invokeService", "call.followServiceGoal",
  "call.listEndpoints", "call.describeService", "call.describeCheckedService", "call.invokeCheckedService", "call.displayLabels",
  "call.askLiveRight", "call.invokeLiveArtifact",
]);
