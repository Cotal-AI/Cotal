// The durable consumers of CotalEndpoint, as an internal component: the JetStream manager, binding the DM
// inbox, chat and task consumers and pumping them, the DM-only bind, the per-channel chat subscriptions, and
// the consumer and stream reads. Moved verbatim from endpoint.ts. It owns the task epoch, the first-connect
// flag and the chat subscription refusals; the endpoint keeps the shared fields and forwards
// to these. Not re-exported by the index.
import type { DeliveryState } from "./endpoint-delivery-state.js";
import type { LifecycleState } from "./endpoint-lifecycle-state.js";
import type { ConnectionState } from "./endpoint-connection-state.js";
import type { EndpointIdentity } from "./endpoint-identity.js";
import type { EndpointParts } from "./endpoint-parts.js";
import { withDeadline } from "./deadline.js";
import { endpointChannelRoute, isRoutedPluginChannel } from "./endpoint-channel-route.js";
import { ackWaitOf, durableDelivery, isRecord, recordBound } from "./endpoint-inbound.js";
import { authenticatedMessage, kindFromParsed, isUsableMessageId, isFromSubjectSender, dmOnlyDelivery } from "./endpoint-messages.js";
import { readDlvCopy } from "./endpoint-delivery-frame.js";
import { hasStoredOrigin } from "./endpoint-provenance.js";
import { DlvBindRefusedError, DmDurableMissingError, type DmOnlyOptions, DmBindRefusedError } from "./endpoint-options.js";
import { isConsumerNotFound, isJetStreamMissing, isStreamNotFound } from "./jetstream-missing.js";
import { taskDurableConfig } from "./streams.js";
import { dlvDurable, dlvStream, dmDurable, dmStream, taskStream, taskDurable, type ParsedSubject, parseSubject, chatStream, subjectMatches } from "./subjects.js";
import type { MessageMeta, CotalMessage, Delivery } from "./types.js";
import { type JetStreamManager, type ConsumerMessages, jetstreamManager, type Consumer, type JsMsg, JetStreamApiCodes, type ConsumerInfo } from "@nats-io/jetstream";
import { PermissionViolationError } from "@nats-io/transport-node";

const PLUGIN_RECENT_RECEIPTS = 8192;

/** What the consumers component reads from its endpoint. State is read when it is used, never copied, a
 *  field it reassigns is written back through its setter, and every method is looked up on the endpoint
 *  at call time, so a member a caller replaced on the endpoint is the one that runs. A peer part is read
 *  from the parts record at call time. */
export interface EndpointConsumersDeps {
  authed: () => boolean;
  notLiveMsg: () => string;
  requireLifecycleUid: (what: string) => string;
  armJoin: (channels: string[]) => Promise<Map<string, number>>;
  emitRecoverable: (err: Error) => void;
  emit: (event: string, ...args: unknown[]) => boolean;
}

/** One endpoint's durable consumers. Internal: it owns its task epoch, first-connect flag and chat
 *  subscription refusals, and `CotalEndpoint` keeps the shared fields and forwards to it. */
export class EndpointConsumers {
  /** The TASK stream's creation time for the role consumer this endpoint pumps, stamped on each copy
   *  it delivers and carried by that copy's take (SPEC §8.1). */
  private taskEpoch?: string;
  /** True until the first successful connect completes its boot backfill — distinguishes first-connect
   *  (backfill the boot channels' history) from a reconnect (reopen the core-subs, no re-backfill).
   *  Persists across reconnect (NOT connection-scoped). Replaces the legacy chat-durable consumed-cursor
   *  signal now that there is no per-instance chat durable. */
  private firstConnect = true;
  private readonly pluginHistoryFrontiers = new Map<string, { seq: number; epoch: number | undefined }>();
  private readonly pluginReceipts = new Map<string, Set<string>>();
  private pluginReceiptEpoch?: number;
  private pluginHistoryRecovery?: Promise<void>;
  /** The refusals a channel's live subscription callback received. nats.js hands a subscription
   *  refusal to the refused subscription's callback and then dispatches that same instance on the
   *  connection status, so the callback owns it (see {@link EndpointConsumers.subscribeChat}) and watchStatus skips it. */
  private readonly chatSubRefusals = new WeakSet<PermissionViolationError>();

  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: ConnectionState, private readonly lifecycle: Readonly<LifecycleState>, private readonly delivery: DeliveryState, private readonly deps: EndpointConsumersDeps, private readonly parts: Pick<EndpointParts, "anycastRail" | "bootMemberships" | "deliveryPlane" | "durable" | "history" | "provisioning">) {}

  private get authed() { return this.deps.authed(); }
  private notLiveMsg(): string { return this.deps.notLiveMsg(); }
  private requireLifecycleUid(what: string): string { return this.deps.requireLifecycleUid(what); }
  private armJoin(channels: string[]): Promise<Map<string, number>> { return this.deps.armJoin(channels); }
  private emitRecoverable(err: Error): void { return this.deps.emitRecoverable(err); }
  private emit(event: string, ...args: unknown[]) { return this.deps.emit(event, ...args); }

  /** Whether a live chat subscription's own callback already received this refusal. */
  ownsChatSubRefusal(err: PermissionViolationError): boolean {
    return this.chatSubRefusals.has(err);
  }

  pluginReplayFence(channel: string): () => boolean {
    const sub = this.delivery.chatSubs.get(channel);
    return () => sub !== undefined && this.delivery.chatSubs.get(channel) === sub && !this.lifecycle.stopped;
  }

  /** Lazily obtain a JetStream manager — so a non-consuming endpoint (e.g. the supervisor,
   *  consume:false) can still pre-create others' durables. */
  async manager(): Promise<JetStreamManager> {
    if (!this.conn.nc) throw new Error(this.notLiveMsg());
    this.conn.jsm ??= await jetstreamManager(this.conn.nc);
    return this.conn.jsm;
  }

  /** Bind this endpoint's durable consumers: DM inbox, chat, and (if a role) the task queue. */
  async startConsumers(): Promise<void> {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());

    // Unicast: this instance's private DM inbox, keyed on this endpoint's owner+actor principal. Open
    // mode self-creates; auth mode BINDS a durable the provisioner pre-created (agents are denied
    // CONSUMER.CREATE on DM_<space>, since the create-time filter_subject is the attack surface).
    const ownUid = this.requireLifecycleUid("consuming the DM inbox");
    if (!this.authed) {
      // Open-mode self-create rides the SAME per-lifecycle ensure as the privileged pre-create: an
      // existing `dm_…-<uid>` durable (this lifecycle's own restart) is kept with its ORIGINAL
      // activation frontier; a fresh lifecycle captures its frontier at creation.
      await this.parts.provisioning.ensureDmDurable(this.identity.owner, this.identity.actor, ownUid, {
        ackWaitMs: this.identity.ackWaitMs,
        inactiveThresholdMs: this.identity.inactiveThresholdMs,
      });
    }
    const dm = dmDurable(this.identity.owner, this.identity.actor, ownUid);
    try {
      await this.pump(dmStream(this.identity.space), dm, { inbox: true });
    } catch (e) {
      // Auth mode cannot create the durable, so every rebind fails the same way until the session is
      // replaced. The typed error lets a caller name that route instead of a bare "consumer not found".
      if (this.authed && isConsumerNotFound(e)) throw new DmDurableMissingError(dmStream(this.identity.space), dm);
      throw e;
    }

    // Plane-3 (SPEC §8): bind + pump our per-member DELIVER durable (`dlv_<id>`) — the re-authorized
    // durable-backstop channel copies the trusted reader transfers to us. No-op when it isn't present
    // (open mode / un-provisioned). Auth-only feature; the pump self-guards on the durable's existence.
    await this.parts.deliveryPlane.pumpDlv();

    // Multicast: open a native CORE subscription for each channel (live, manager-free, broker-enforced
    // by sub.allow) — boot + runtime joins use the SAME path; there is no per-instance chat durable.
    // The durable backstop (a busy/offline turn) is Plane-3 (auth: membership established by the agent's
    // self-join, the delivery daemon's fan-out writer + trusted reader deliver via the `dlv_<id>` pump
    // above; open dev mode is live-only — the durable plane needs the daemon's trusted reader, the
    // security boundary). Per-
    // channel history is replay-gated backfill. Reconnect uses the existing CHAT backstop and the
    // plugin history position only when it belongs to this route epoch.
    if (this.identity.channels.length) {
      const plugin = (channel: string) => isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel);
      const armed = await this.armJoin(this.firstConnect ? this.identity.channels.filter((ch) => !plugin(ch)) : []);
      for (const ch of this.identity.channels) this.subscribeChat(ch);
      await this.confirmChatSub();
      if (this.firstConnect) {
        for (const ch of this.identity.channels.filter(plugin)) {
          const stillJoined = this.pluginReplayFence(ch);
          if (!stillJoined()) continue;
          const frontier = await this.parts.history.pluginJoinFrontier(ch);
          if (frontier !== undefined && stillJoined()) armed.set(ch, frontier);
        }
        await this.parts.history.backfillArmed(armed, this.identity.backfillFloor);
      } else {
        await this.recoverPluginChannels();
      }
    }
    // First connect, auth mode: self-join BOOT durable channels via the server-side delivery daemon
    // (it owns membership now — there is no manager-written boot membership). Seeds plane3Channels so a
    // later leave can tombstone the §7 boundary; idempotent on relaunch. Open mode has no Plane-3.
    if (this.firstConnect && this.authed && this.identity.channels.length)
      await this.parts.bootMemberships.armBootDurableMemberships((channel) => isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel));
    this.firstConnect = false;

    // Anycast: a shared work-queue consumer for our role — one instance grabs each task.
    // Open mode self-creates; auth mode BINDS the provisioner-pre-created svc_<role>
    // durable (agents are denied CONSUMER.CREATE on TASK_<space>, since the create-time
    // filter is the cross-role-drain attack surface — see provisionTaskQueue).
    if (this.identity.card.role) {
      if (!this.authed) {
        await this.conn.jsm.consumers.add(
          taskStream(this.identity.space),
          taskDurableConfig(this.identity.space, this.identity.card.role, { ackWaitMs: this.identity.ackWaitMs }),
        );
      }
      await this.pump(taskStream(this.identity.space), taskDurable(this.identity.card.role), this.authed ? { takeRole: this.identity.card.role } : {});
    }
  }

  rememberPluginHistory(channel: string, frontier: number): void {
    if (isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel) && !this.delivery.chatSubDenied.has(channel))
      this.pluginHistoryFrontiers.set(channel, { seq: frontier, epoch: this.conn.pluginChannelEpoch });
  }

  /** A live core message has no stream sequence. Coalesce by authenticated subject and ID
   * instead of moving the recovery cursor past rows that might never have been delivered. */
  recordPluginReceipt(channel: string, subject: string, id: string): boolean {
    if (id === "") return true;
    if (this.pluginReceiptEpoch !== this.conn.pluginChannelEpoch) {
      this.pluginReceiptEpoch = this.conn.pluginChannelEpoch;
      this.pluginReceipts.clear();
    }
    const key = JSON.stringify([subject, id]);
    let receipts = this.pluginReceipts.get(channel);
    if (!receipts) this.pluginReceipts.set(channel, receipts = new Set());
    if (receipts.has(key)) return false;
    let first = true;
    for (const other of this.pluginReceipts.values()) {
      if (other !== receipts && other.has(key)) { first = false; break; }
    }
    receipts.add(key);
    if (receipts.size > PLUGIN_RECENT_RECEIPTS) receipts.delete(receipts.values().next().value!);
    return first;
  }

  /** Pin the recent live receipts during replay, so replay itself cannot evict a live overlap. */
  pluginReceiptSnapshot(channel: string): ReadonlySet<string> {
    return new Set(this.pluginReceiptEpoch === this.conn.pluginChannelEpoch ? this.pluginReceipts.get(channel) : undefined);
  }

  recoverPluginChannels(stillCurrent: () => boolean = () => true): Promise<void> {
    const nc = this.conn.nc;
    const epoch = this.conn.pluginChannelEpoch;
    const onSameRoute = () => this.conn.nc === nc && this.conn.pluginChannelEpoch === epoch &&
      this.conn.pluginChannelsEnabled && !this.lifecycle.stopped && stillCurrent();
    const previous = this.pluginHistoryRecovery?.catch(() => {});
    const recovery = Promise.resolve(previous).then(() => this.recoverPluginHistoryWindows(onSameRoute));
    this.pluginHistoryRecovery = recovery;
    const clear = () => { if (this.pluginHistoryRecovery === recovery) this.pluginHistoryRecovery = undefined; };
    void recovery.then(clear, clear);
    return recovery;
  }

  private async recoverPluginHistoryWindows(stillCurrent: () => boolean): Promise<void> {
    for (const channel of [...this.identity.channels]) {
      if (!stillCurrent()) return;
      if (!isRoutedPluginChannel(this.conn.pluginChannelsEnabled, channel)) continue;
      const from = this.pluginHistoryFrontiers.get(channel);
      const replayFence = this.pluginReplayFence(channel);
      const stillJoined = () => stillCurrent() && replayFence() && this.pluginHistoryFrontiers.get(channel) === from;
      if (!stillJoined()) continue;
      const through = await this.parts.history.pluginJoinFrontier(channel);
      if (through === undefined || !stillJoined()) continue;
      if (!from || from.epoch !== this.conn.pluginChannelEpoch) {
        // No usable position yet: finish replay with the join policy, not an unbounded recovery from zero.
        await this.parts.history.backfillPluginJoin(channel, through, stillJoined);
        continue;
      }
      if (through <= from.seq) continue;
      const complete = await this.parts.history.recoverPluginHistory(channel, from.seq, through, stillJoined);
      if (complete && stillJoined()) this.pluginHistoryFrontiers.set(channel, { ...from, seq: through });
    }
  }

  /** Drive one consumer: decode and hand each message to listeners with ack control. Our own sends are
   *  delivered too: on the DM inbox and the role queue they were addressed to us, so none is an echo,
   *  and acking one unseen on the work queue would delete the only copy of the request. */
  private async pump(stream: string, durable: string, opts: { inbox?: boolean; takeRole?: string } = {}): Promise<void> {
    if (!this.conn.js) throw new Error(this.notLiveMsg());
    const nc = this.conn.nc;
    const consumer = opts.takeRole === undefined
      ? await this.conn.js.consumers.get(stream, durable)
      : await this.bindTaskConsumer(stream, durable);
    const ackWaitMs = await ackWaitOf(consumer);
    const bound = await recordBound(this.conn, nc, consumer);
    const msgs = await consumer.consume();
    this.delivery.streamMsgs.push(msgs);
    if (opts.inbox) this.watchInbox(msgs, stream, durable);
    void (async () => {
      for await (const m of msgs) {
        if (this.conn.nc !== nc) break;
        const authed = this.authenticateStreamMsg(m);
        if (!authed) continue;
        const { msg, parsed } = authed;
        const delivery = durableDelivery(m, ackWaitMs, this.conn, bound, nc, () => this.lifecycle.stopped);
        // On an auth mesh a role request carries its take: the holder records it with the delivery
        // daemon before showing the request, so its sender can cancel it until then (SPEC §8.1).
        // The copy carries the creation time of the stream it came from, read at bind.
        const role = opts.takeRole;
        if (role !== undefined) {
          const epoch = this.taskEpoch!;
          delivery.take = () => this.parts.anycastRail.takeAnycast(role, m.seq, msg.id, m.info.deliveryCount, epoch, delivery.nak);
        }
        this.emit("message", authenticatedMessage(msg, parsed), delivery, {
          historical: false,
          kind: kindFromParsed(parsed.kind),
        } satisfies MessageMeta);
      }
    })().catch((e) => {
      if (!this.lifecycle.stopped) this.emit("error", e as Error);
    });
  }

  /** Bind the role consumer and read the TASK stream's creation time on both sides of the bind, so
   *  the time belongs to the stream the consumer was bound on (SPEC §8.1). */
  private async bindTaskConsumer(stream: string, durable: string): Promise<Consumer> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = await this.readTaskEpoch();
      const consumer = await this.conn.js!.consumers.get(stream, durable);
      if (before === (await this.readTaskEpoch())) return consumer;
    }
    throw new Error(`the ${stream} stream was recreated while its role consumer was binding; reconnect to bind it again`);
  }

  /** Read the TASK stream's creation time into {@link taskEpoch}. */
  async readTaskEpoch(): Promise<string> {
    const epoch = (await (await this.manager()).streams.info(taskStream(this.identity.space))).created;
    this.taskEpoch = epoch;
    return epoch;
  }

  /** Warn once when the broker reports this endpoint's own DM inbox missing while the connection is
   *  up, as after a store reset that the client's reconnect rode through, or after a manager restart
   *  deletes the inbox. nats.js keeps checking and resumes pulling if the inbox comes back, so this
   *  only reports. A `consumer_deleted` status is the consumer going away, so it warns at once. A
   *  not-found can be a passing state, so that warning waits for a second report; the several 409s a
   *  delete answers pending pulls with count once. A pull means the consumer was found again, which
   *  re-arms the warning. The loop ends when the consumer is stopped, by `stop()` or by a rebuild
   *  replacing this connection. */
  private watchInbox(msgs: ConsumerMessages, stream: string, durable: string): void {
    const boundNc = this.conn.nc;
    void (async () => {
      let absences = 0;
      let deleted = false;
      for await (const s of msgs.status()) {
        if (this.lifecycle.stopped || this.conn.nc !== boundNc) break;
        if (s.type === "next") {
          absences = 0;
          deleted = false;
          continue;
        }
        if (s.type === "consumer_deleted") {
          if (deleted) continue;
          deleted = true;
          absences = 1; // the deletion itself is the second report: warn on this one
        } else if (s.type !== "consumer_not_found" && s.type !== "stream_not_found") continue;
        if (++absences === 2)
          this.emitRecoverable(new Error(
            `DM inbox missing: the broker reports consumer "${durable}" on stream "${stream}" missing, so direct ` +
              "messages to this endpoint are not delivered. The endpoint keeps checking; if the inbox does not " +
              "come back, end this session and start a new one",
          ));
      }
    })().catch((e) => {
      if (!this.lifecycle.stopped) this.emit("error", e as Error);
    });
  }

  /** Decode one stream copy and apply the authenticity guard (fail closed): the sender is encoded in
   *  the subject, which the server policed who could publish. The payload `from` is advisory — it
   *  must match, and a missing `from` or an unparseable subject on a delivery is itself an anomaly.
   *  A rejected copy is `term()`ed (permanently invalid, never redelivered) and reported, and
   *  `undefined` returns, so no handler ever sees it. */
  private authenticateStreamMsg(m: JsMsg): { msg: CotalMessage; parsed: ParsedSubject } | undefined {
    if (hasStoredOrigin(m.headers)) {
      m.term();
      this.emit("error", new Error("dropped message carrying stored-message headers. Send a fresh message without those headers."));
      return undefined;
    }
    let msg: CotalMessage;
    try {
      msg = m.json<CotalMessage>();
    } catch (e) {
      m.term(); // undecodable — never redeliver
      this.emit("error", e as Error);
      return undefined;
    }
    if (!isRecord(msg) || !isUsableMessageId(msg.id)) {
      m.term(); // malformed envelope (SPEC sec 5): absent/non-string id — permanently invalid
      this.emit("error", new Error(`dropped message on ${m.subject}: absent or non-string id`));
      return undefined;
    }
    const parsed = parseSubject(m.subject);
    if (!parsed || !isFromSubjectSender(msg, parsed)) {
      m.term();
      this.emit(
        "error",
        new Error(
          `dropped message on ${m.subject}: payload from ${msg.from?.id ?? "(none)"} ` +
            `does not match subject sender ${parsed?.sender ?? "(unparseable)"}`,
        ),
      );
      return undefined;
    }
    return { msg, parsed };
  }

  /** Bind this endpoint's own existing DM durable (and optionally its DLV durable for mentions)
   *  and drive each serially (EndpointOptions.dmOnly). */
  async bindDmOnly(mode: DmOnlyOptions): Promise<void> {
    if (!this.conn.js) throw new Error(this.notLiveMsg());
    const uid = this.requireLifecycleUid("consuming the DM inbox");
    const stream = dmStream(this.identity.space);
    const durable = dmDurable(this.identity.owner, this.identity.actor, uid);
    let consumer: Consumer;
    try {
      consumer = await this.conn.js.consumers.get(stream, durable);
    } catch (e) {
      if (isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound)) throw new DmDurableMissingError(stream, durable);
      throw new DmBindRefusedError(stream, durable, e);
    }
    const ackWaitMs = await ackWaitOf(consumer); // cached by the bind's own CONSUMER.INFO, no request
    let dlvConsumer: Consumer | undefined;
    let dlvAckWaitMs = 0;
    if (mode.mentions) {
      const dlvS = dlvStream(this.identity.space);
      const dlvD = dlvDurable(this.identity.owner, this.identity.actor, uid);
      try {
        dlvConsumer = await this.conn.js.consumers.get(dlvS, dlvD);
        dlvAckWaitMs = await ackWaitOf(dlvConsumer);
      } catch (e) {
        // ConsumerNotFound means this lifecycle has no channel reads, so there is no mention binding.
        if (!isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound)) {
          throw new DlvBindRefusedError(dlvS, dlvD, e);
        }
      }
    }
    // A rebind after reconnect must not overlap the previous epoch's running handlers.
    const settleMs = mode.settleTimeoutMs ?? 30_000;
    const pending = [this.delivery.dmOnlyInFlight, this.delivery.dmOnlyMentionsInFlight].filter(
      (p): p is Promise<void> => p !== undefined,
    );
    if (pending.length > 0) {
      await withDeadline(Promise.all(pending), settleMs, () =>
        new Error(`DM-only rebind waited ${settleMs}ms for the previous handler to settle; not reading the next copy yet`));
    }
    const msgs = await consumer.consume({ max_messages: 1 });
    this.delivery.streamMsgs.push(msgs);
    const boundNc = this.conn.nc;
    const retired = (): boolean => this.lifecycle.stopped || this.conn.nc !== boundNc || !boundNc || boundNc.isClosed();
    this.pumpDmOnlyLoop(msgs, ackWaitMs, boundNc, retired, mode);
    if (dlvConsumer && mode.mentions) {
      const dlvMsgs = await dlvConsumer.consume({ max_messages: 1 });
      this.delivery.streamMsgs.push(dlvMsgs);
      this.pumpDmOnlyMentionsLoop(dlvMsgs, dlvAckWaitMs, boundNc, retired, mode.mentions.handler);
    }
  }

  private pumpDmOnlyLoop(
    msgs: ConsumerMessages,
    ackWaitMs: number,
    boundNc: ConnectionState["nc"],
    retired: () => boolean,
    mode: DmOnlyOptions,
  ): void {
    void (async () => {
      for await (const m of msgs) {
        if (retired()) break;
        const authed = this.authenticateStreamMsg(m);
        if (!authed) continue;
        if (authed.parsed.kind !== "inst") {
          m.term(); // the DM stream filter admits only inst.* subjects; anything else is not a DM
          continue;
        }
        const run = Promise.resolve().then(() => mode.handler(authenticatedMessage(authed.msg, authed.parsed), dmOnlyDelivery(m, ackWaitMs, boundNc), {
          historical: false,
          kind: "dm",
        } satisfies MessageMeta));
        const flight = run.then(() => {}, () => {});
        this.delivery.dmOnlyInFlight = flight;
        try {
          await run;
        } catch (e) {
          this.emit("error", e instanceof Error ? e : new Error(String(e)));
        } finally {
          if (this.delivery.dmOnlyInFlight === flight) this.delivery.dmOnlyInFlight = undefined;
        }
      }
    })().catch((e) => {
      if (!this.lifecycle.stopped) this.emit("error", e as Error);
    });
  }

  private pumpDmOnlyMentionsLoop(
    msgs: ConsumerMessages,
    ackWaitMs: number,
    boundNc: ConnectionState["nc"],
    retired: () => boolean,
    handler: DmOnlyOptions["handler"],
  ): void {
    void (async () => {
      for await (const m of msgs) {
        if (retired()) break;
        const copy = readDlvCopy(m, {
          pluginChannelsEnabled: this.conn.pluginChannelsEnabled,
          ownCardId: this.identity.card.id,
          onError: (e) => this.emit("error", e),
          onWarning: (e) => this.emit("warning", e),
        });
        if (copy.kind !== "deliver") continue;
        if (copy.deliveryReason !== "mention") {
          m.ack();
          continue;
        }
        const run = Promise.resolve().then(() => handler(copy.msg, dmOnlyDelivery(m, ackWaitMs, boundNc), {
          historical: false,
          kind: "channel",
          deliveryReason: "mention",
        } satisfies MessageMeta));
        const flight = run.then(() => {}, () => {});
        this.delivery.dmOnlyMentionsInFlight = flight;
        try {
          await run;
        } catch (e) {
          this.emit("error", e instanceof Error ? e : new Error(String(e)));
        } finally {
          if (this.delivery.dmOnlyMentionsInFlight === flight) this.delivery.dmOnlyMentionsInFlight = undefined;
        }
      }
    })().catch((e) => {
      if (!this.lifecycle.stopped) this.emit("error", e as Error);
    });
  }

  /** Open a native core subscription to a channel's live feed (the manager-free live read path,
   *  broker-enforced by `sub.allow`). At-most-once — no replay, no ack; it is the live delivery for
   *  every channel (boot + runtime). For a `durable` channel it is also the low-latency wake-hint
   *  alongside the Plane-3 durable copy, coalesced by the receiver's id-dedup. Drops our own echo +
   *  spoofed senders. */
  subscribeChat(channel: string, onLive?: (id: string) => void): void {
    if (!this.conn.nc || this.delivery.chatSubs.has(channel)) return;
    this.delivery.chatSubDenied.delete(channel);
    const route = endpointChannelRoute(this.identity.space, this.conn.pluginChannelsEnabled, channel);
    const subject = route.subject("*", "*");
    const nc = this.conn.nc;
    const epoch = this.conn.pluginChannelEpoch;
    const sub = nc.subscribe(subject, {
      callback: (err, m) => {
        if (route.kind !== "chat" && (this.conn.nc !== nc || !this.conn.pluginChannelsEnabled ||
          this.conn.pluginChannelEpoch !== epoch || this.delivery.chatSubs.get(channel) !== sub || this.lifecycle.stopped)) return;
        if (err) {
          // async sub.allow refusal (or sub error): the live feed for this channel is dead — never a
          // leak (the broker refused it). Drop the channel from local joined state even if it was
          // already treated as joined — a LATE refusal beyond the confirm window: conformance #13
          // "drop on late refusal". (During the join's own confirm the channel isn't pushed yet, so
          // this fires nothing then; joinChannel reads `chatSubDenied` and throws cleanly.) Either way
          // the refusal is reported from here, by that throw or the leave below, so watchStatus skips it.
          if (err instanceof PermissionViolationError) this.chatSubRefusals.add(err);
          this.delivery.chatSubDenied.add(channel);
          this.delivery.chatSubs.delete(channel);
          this.pluginHistoryFrontiers.delete(channel);
          this.pluginReceipts.delete(channel);
          const i = this.identity.channels.indexOf(channel);
          if (i >= 0) {
            this.identity.channels.splice(i, 1);
            // A late sub.allow refusal forces this agent out of the channel (the broker revoked its live
            // read). If it held a Plane-3 durable membership, the §7 boundary must close too. This sub
            // callback can't await, so a fail-closed async helper RETRIES the tombstone (backoff) UNTIL it
            // succeeds, clearing the mirror only then; while pending it is surfaced via cotal_channels —
            // never a silent drop, never lost retry state.
            const gen = this.delivery.plane3Channels.get(channel);
            if (gen !== undefined) void this.parts.durable.closeRefusedMembership(channel, gen);
            this.emit(
              "error",
              new Error(`left channel "${channel}": its live subscription was refused by the broker`, { cause: err }),
            );
          }
          return;
        }
        const parsed = parseSubject(m.subject);
        if (!parsed || parsed.kind !== route.kind || !subjectMatches(subject, m.subject) || hasStoredOrigin(m.headers)) return;
        if (route.kind === "chat" && isRoutedPluginChannel(this.conn.pluginChannelsEnabled, parsed.rest)) return;
        let msg: CotalMessage;
        try {
          msg = m.json<CotalMessage>();
        } catch (e) {
          this.emit("error", e as Error);
          return;
        }
        if (!isRecord(msg) || !isUsableMessageId(msg.id)) return; // malformed envelope (SPEC sec 5) — live is at-most-once: drop
        if (!isFromSubjectSender(msg, parsed)) return; // spoof/malformed/old-shape-alias — drop (at-most-once)
        if (msg.from.id === this.identity.card.id) return; // our own echo
        if (route.kind !== "chat" && !this.recordPluginReceipt(channel, m.subject, msg.id)) return;
        onLive?.(msg.id);
        const delivery: Delivery = { ack: () => {}, nak: () => {}, durable: false }; // live = at-most-once, not acked
        this.emit("message", authenticatedMessage(msg, parsed), delivery, {
          historical: false,
          kind: kindFromParsed(parsed.kind),
        } satisfies MessageMeta);
      },
    });
    this.delivery.chatSubs.set(channel, sub);
  }

  /** Close a channel's core subscription (manager-free leave). */
  unsubscribeChat(channel: string): void {
    this.pluginHistoryFrontiers.delete(channel);
    this.pluginReceipts.delete(channel);
    const sub = this.delivery.chatSubs.get(channel);
    if (sub) {
      try {
        sub.unsubscribe();
      } catch {
        /* closing with the connection */
      }
      this.delivery.chatSubs.delete(channel);
    }
    this.delivery.chatSubDenied.delete(channel);
  }

  /** Confirm a just-opened core subscription was accepted by the broker. A `sub.allow` violation is
   *  async in NATS, so flush (round-trips the SUB) then settle briefly to let the refusal land — a
   *  denied subscribe must not read as a successful join (SPEC conformance #13). */
  async confirmChatSub(): Promise<void> {
    if (!this.conn.nc) throw new Error("connection not established");
    // flush() is the deterministic boundary: the broker's -ERR for an out-of-ACL SUB arrives BEFORE the
    // PONG, so once flush resolves the subscribe callback has already recorded any denial. A flush
    // FAILURE means the connection drained/closed mid-join — we have no confirmation, so let it throw
    // (joinChannel fails closed) instead of swallowing it and continuing as if confirmed.
    await this.conn.nc.flush();
    await new Promise((r) => setTimeout(r, 50));
  }

  /** The durable's info (rebind) or null (fresh — 404). Gates create/backfill to the join event
   *  and exposes the current `filter_subjects` for restart reconciliation. */
  async consumerInfo(stream: string, durable: string): Promise<ConsumerInfo | null> {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());
    try {
      return await this.conn.jsm.consumers.info(stream, durable);
    } catch (e) {
      if (isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound))
        return null; // structured absence — fresh durable
      throw e;
    }
  }

  /** Delete one named consumer, swallowing ONLY structured consumer/stream absence. */
  async deleteConsumerIfPresent(stream: string, durable: string): Promise<void> {
    if (!this.conn.jsm) throw new Error(this.notLiveMsg());
    try {
      await this.conn.jsm.consumers.delete(stream, durable);
    } catch (e) {
      if (!isJetStreamMissing(e, JetStreamApiCodes.ConsumerNotFound, JetStreamApiCodes.StreamNotFound)) throw e;
    }
  }

  /** Current frontier (last sequence) of the chat stream, read through the lazily obtained
   *  {@link manager}. */
  async chatFrontier(): Promise<number> {
    const jsm = await this.manager();
    return (await jsm.streams.info(chatStream(this.identity.space))).state.last_seq;
  }

  /** Whether this connection's account has a JetStream stream of this name. A missing stream is
   *  false. Any other failure is thrown, so a caller does not treat an unread broker as absence. */
  async streamRecorded(name: string): Promise<boolean> {
    try {
      await (await this.manager()).streams.info(name);
      return true;
    } catch (e) {
      if (isStreamNotFound(e)) return false;
      throw e;
    }
  }

  /** The bytes this connection's account holds in JetStream file storage, as `$JS.API.INFO`
   *  reports them. A broker's `max_file_store` cap counts every account it serves, so this is a
   *  lower bound on what that cap measures. */
  async storedBytes(): Promise<number> {
    return (await (await this.manager()).getAccountInfo()).storage;
  }
}
