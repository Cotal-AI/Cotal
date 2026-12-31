/**
 * delivery reconnect-responder smoke (blocker 2). `serveControl(CONTROL_DELIVERY)` is bound via
 * `armPlane3`/`armDeliveryControl`, which runs on EVERY (re)connect — a reconnect drains the old
 * connection (the old sub dies, and `clearConnectionScoped` leaves caller-owned subs alone), so the
 * responder + the Plane-3 KV handles (`membersKv`/`aclKv`/`deliveryKv`) and the observer's derived
 * membership-feed handle must be re-bound/re-opened on the fresh connection. Old and stopped watches
 * must release their local subscription. Read-only consumers remain for native inactivity reclamation
 * without ungranted DELETE requests. Asserts these lifetimes beside durable join/leave/list checks.
 *
 * Run: pnpm smoke:delivery-reconnect:auth   (needs `nats-server` on PATH; auth/JetStream, local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { connect as connectSocket, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { DeliverPolicy, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { CotalEndpoint, isReachable, createSpaceAuth, mintCreds, provisionAgent, mintLifecycleUid, serverConfig, newIdentity, setupSpaceStreams, principalKey, DEV_OWNER, membershipBucket, MEMBERSHIP_FEED_KEY, standaloneConnectOpts, dlvDurable, type MembershipChange } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { openSigned } from "./_snapshot-ack.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { openChannelRegistry, readChannelRegistry } from "../src/channels.js";
import type { ConnectionState } from "../src/endpoint-connection-state.js";
import type { EndpointDurableBackstop } from "../src/endpoint-durable-backstop.js";
import type { EndpointHistory } from "../src/endpoint-history.js";
import { recordsBucket } from "../src/endpoint-records.js";
import { isPublishPermissionDenied } from "../src/endpoint-publish-denial.js";
import { PLUGIN_CHANNEL_PROJECTION_KEY, readPluginChannelRouteProjection } from "../src/plugin-channel-projection.js";
import { pluginChannelSpaceStateSubject, readPluginChannelSpaceAuthority } from "../src/plugin-channel-space-state.js";
import { PLUGIN_CHANNEL_ROOT } from "../src/plugin-channel-route.js";
import { CONTROL_DELIVERY, FANOUT_DURABLE, INBOX_READER_DURABLE, MENTION_NOTICE_KEY, chatStream, chatSubject, controlServiceSubject,
  dlvStream, dmStream, inboxStream, membersBucket, pluginFanoutDurableConfig, aclBucket, channelBucket, type CotalMessage, type Delivery, type MessageMeta, type PluginMentionPointer } from "../src/index.js";
import { PLUGIN_FANOUT_DURABLE, pluginChannelStream, pluginChannelSubject } from "../src/plugin-channel-route.js";
import { PLUGIN_MENTION_POINTER_KEY } from "../src/types.js";
import { isConsumerNotFound, isStreamNotFound } from "../src/jetstream-missing.js";
import { startEnabledPluginSpace } from "./fixtures/enabled-plugin-space.js";
import { checkEnabledUnreadableAuthority, checkPluginFirstFanout, checkPluginJoinReplay } from "./fixtures/plugin-join-replay.js";

const PORT = await pickFreePort();
const MON = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (proc: ReturnType<typeof spawn>, t = 3000): Promise<void> =>
  new Promise((resolve) => { if (proc.exitCode !== null || proc.signalCode !== null) return resolve(); proc.once("exit", () => resolve()); setTimeout(resolve, t); });
const reconnected = (ep: CotalEndpoint): Promise<void> => new Promise((resolve) => {
  const onConnection = (state: { connected: boolean }) => { if (state.connected) { ep.off("connection", onConnection); resolve(); } };
  ep.on("connection", onConnection);
});
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };
const until = async (condition: () => boolean | Promise<boolean>, attempts = 120) => {
  for (let i = 0; i < attempts; i++) {
    if (await condition()) return true;
    await wait(50);
  }
  return false;
};

function messageData(msg: CotalMessage, key: string): unknown {
  for (const p of msg.parts) {
    if (p.kind === "data" && typeof p.data === "object" && p.data !== null && Object.hasOwn(p.data, key))
      return (p.data as Record<string, unknown>)[key];
  }
}

async function checkEnabledPluginNativeRecovery() {
  const fixture = await startEnabledPluginSpace();
  const { channel, endpoint, mintAgent, servers } = fixture;
  const sockets = new Set<Socket>();
  const pending = new Set<Socket>();
  let cut = false;
  const port = Number(new URL(servers).port);
  const forward = (client: Socket) => {
    if (client.destroyed) return;
    const upstream = connectSocket(port, "127.0.0.1");
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => { sockets.delete(upstream); client.destroy(); });
    client.on("close", () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  };
  const proxy = createServer((client) => {
    sockets.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => { pending.delete(client); sockets.delete(client); });
    if (cut) pending.add(client);
    else forward(client);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
    const sender = await mintAgent({ post: [channel] });
    const recipient = await mintAgent({ read: [channel] });
    const writer = endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "native-writer" } });
    const wires: NatsConnection[] = [];
    const reader = endpoint({ servers: `nats://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
      creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "native-reader" },
      onConnection: (nc) => { wires.push(nc); } });
    const received: Array<{ id: string; historical: boolean; durable: boolean }> = [];
    const states: boolean[] = [];
    reader.on("transport", ({ connected }) => states.push(connected));
    reader.on("message", (msg, delivery, meta) => {
      if (meta.kind === "channel" && msg.channel === channel) received.push({ id: msg.id, historical: meta.historical, durable: delivery.durable });
      delivery.ack();
    });
    await Promise.all([reader.start(), writer.start()]);
    const before = await writer.multicast("live before native disconnect", { channel });
    if (!(await until(() => received.some(({ id }) => id === before.id)))) throw new Error("native recovery fixture never got its live control");
    const wire = wires[0]!;
    states.length = 0;
    cut = true;
    for (const socket of sockets) socket.destroy();
    if (!(await until(() => states.includes(false) && !wire.isClosed()))) throw new Error("reader did not enter native reconnect");
    const missed = await writer.multicast("missed while the reader transport is cut", { channel });
    const missedOnWire = !states.includes(true) && !received.some(({ id }) => id === missed.id);
    cut = false;
    for (const client of pending) forward(client);
    pending.clear();
    const recovered = await until(() => states.includes(true) && received.some(({ id }) => id === missed.id));
    const after = recovered ? await writer.multicast("live after native reconnect", { channel }) : undefined;
    check("enabled native reconnect recovers the missed EXT post once without rebinding or repeating the live receipt",
      missedOnWire && recovered && wires.length === 1 && !wire.isClosed() && reader.channelRoutingMode() === "isolated" &&
      !!after && await until(() => received.some(({ id }) => id === after.id)) &&
      received.filter(({ id }) => id === before.id).length === 1 && received.filter(({ id }) => id === missed.id).length === 1 &&
      received.some(({ id, historical, durable }) => id === missed.id && !historical && !durable), { received, states, wires: wires.length });
  } finally {
    for (const socket of sockets) socket.destroy();
    try { await fixture.close(); }
    finally { if (proxy.listening) await new Promise<void>((resolve) => proxy.close(() => resolve())); }
  }
}

async function checkEnabledPluginRecovery() {
  const fixture = await startEnabledPluginSpace();
  const { channel, endpoint, mintAgent, space } = fixture;
  try {
    const sender = await mintAgent({ post: [channel] });
    const recipient = await mintAgent({ read: [channel] });
    let writerWire: NatsConnection | undefined;
    const writer = endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recovery-writer" },
      onConnection: (nc) => { writerWire = nc; } });
    let readWire: NatsConnection | undefined;
    let hold: Promise<void> | undefined;
    let atBind = false;
    const reader = endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recovery-reader" },
      onConnection: (nc) => { readWire = nc; }, beforeBind: async () => { atBind = true; await hold; } });
    const capture = (ep: typeof reader) => {
      const deliveries: Array<{ id: string; historical: boolean; durable: boolean }> = [];
      ep.on("message", (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
        if (meta.kind === "channel" && msg.channel === channel) deliveries.push({ id: msg.id, historical: meta.historical, durable: delivery.durable });
        delivery.ack();
      });
      return deliveries;
    };
    const received = capture(reader);
    const waitFor = async (condition: () => boolean) => {
      for (let i = 0; i < 120 && !condition(); i++) await wait(50);
      return condition();
    };
    await Promise.all([reader.start(), writer.start()]);
    const live = await writer.multicast("received before rebinding", { channel });
    check("recovery control receives initial live post before disconnect", await waitFor(() => received.some(({ id }) => id === live.id)));
    const old = readWire;
    let releaseBind!: () => void;
    hold = new Promise<void>((resolve) => { releaseBind = resolve; });
    atBind = false;
    const rebinding = reader.reconnect();
    let recent: CotalMessage;
    const aged = { ...live, id: randomUUID(), ts: Date.now() - 6 * 60_000, parts: [{ kind: "text", text: "aged during rebind" }] };
    try {
      if (!(await waitFor(() => atBind)) || !old?.isClosed() || readWire === old) throw new Error("recovery reader did not reach a new transport before consumers bound");
      recent = await writer.multicast("fresh during rebind", { channel });
      await jetstream(writerWire!).publish(pluginChannelSubject(space, sender.owner, sender.actor, channel), JSON.stringify(aged),
        { msgID: aged.id, expect: { streamName: pluginChannelStream(space) } });
      check("neither retained post leaks onto the reader while its new bind is held",
        received.every(({ id }) => id !== recent.id && id !== aged.id));
    } finally {
      hold = undefined;
      releaseBind();
      await rebinding;
    }
    const of = (id: string) => received.filter((row) => row.id === id);
    check("same-process rebind emits fresh missed post as live and aged missed post as historical, with no copy ACK",
      of(recent.id).length === 1 && !of(recent.id)[0].historical && !of(recent.id)[0].durable &&
      of(aged.id).length === 1 && of(aged.id)[0].historical && !of(aged.id)[0].durable, received);
    check("same-process recovery does not re-emit a post already received on the previous live tail", of(live.id).length === 1, received);
    await reader.reconnect();
    check("another rebind without new rows does not replay the same missed window", of(recent.id).length === 1 && of(aged.id).length === 1, received);

    const left = await reader.leaveChannel(channel);
    const afterLeave = await writer.multicast("retained after leave", { channel });
    await reader.reconnect();
    check("leave removes the recovery subscription despite retained history still being readable", left.left &&
      !reader.joinedChannels().includes(channel) && of(afterLeave.id).length === 0 &&
      (await reader.channelHistory(channel, { limit: 10 })).some(({ id }) => id === afterLeave.id));
    await reader.stop();

    const replacement = endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [channel],
      backfillFloor: 10_000, registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recovery-reader" },
      beforeBind: async () => { atBind = true; await hold; } });
    const replayed = capture(replacement);
    await replacement.start();
    check("a replacement uses ordinary join replay on the plugin rail, not the prior frontier or the CHAT floor",
      [live.id, recent.id, aged.id, afterLeave.id].every((id) => replayed.filter((row) => row.id === id && row.historical && !row.durable).length === 1), replayed);
    const liveAgain = await writer.multicast("live after replacement replay", { channel });
    check("the replacement receives new posts through its live tail after replay", await waitFor(() =>
      replayed.some(({ id, historical, durable }) => id === liveAgain.id && !historical && !durable)));

    const saved = await replacement.channelFrontier(channel, { bindEpoch: true });
    const oldFrontier = await replacement.channelFrontier(channel);
    await fixture.recreatePluginHistoryAtNextEpoch();
    hold = new Promise<void>((resolve) => { releaseBind = resolve; });
    atBind = false;
    const epochRebind = replacement.reconnect();
    let onNewRail: CotalMessage;
    try {
      if (!(await waitFor(() => atBind))) throw new Error("epoch turnover did not reach the new bind");
      onNewRail = await writer.multicast("first in the recreated stream", { channel });
    } finally {
      hold = undefined;
      releaseBind();
      await epochRebind;
    }
    const nextFrontier = await replacement.channelFrontier(channel);
    check("an epoch change replays the new stream without comparing its sequence to the previous frontier",
      nextFrontier === 1 && oldFrontier > nextFrontier && replayed.filter(({ id, historical }) => id === onNewRail.id && historical).length === 1,
      { oldFrontier, nextFrontier, replayed });
    hold = new Promise<void>((resolve) => { releaseBind = resolve; });
    atBind = false;
    const sameEpochRebind = replacement.reconnect();
    let missedInNewEpoch: CotalMessage;
    try {
      if (!(await waitFor(() => atBind))) throw new Error("second epoch bind did not reach the subscription gate");
      missedInNewEpoch = await writer.multicast("missed after the epoch reset", { channel });
    } finally {
      hold = undefined;
      releaseBind();
      await sameEpochRebind;
    }
    check("same-epoch recovery resumes from the reset frontier without re-emitting join replay",
      replayed.filter(({ id }) => id === onNewRail.id).length === 1 &&
      replayed.filter(({ id, historical, durable }) => id === missedInNewEpoch.id && !historical && !durable).length === 1,
      replayed);

    const second = await replacement.channelFrontier(channel);
    for (let i = second; i < oldFrontier; i++) await writer.multicastWithAck("fill", { channel });
    const later = await writer.multicastWithAck("new history", { channel });
    check("replacement stream has passed the old cutoff", later.seq > oldFrontier);
    const stale = (position: typeof saved) => replacement.recallChannel(channel, position).then(
      () => false, (err) => err.message === "plugin channel position is no longer current");
    check("a reset refuses the saved cutoff instead of returning unrelated posts", await stale(saved));
    const beforeOff = await replacement.channelFrontier(channel, { bindEpoch: true });
    const { registry } = fixture;
    const next = await writer.multicastWithAck("same epoch", { channel, replyTo: later.msg.id });
    await replacement.reconnect();
    const rows = await replacement.recallChannel(channel, JSON.parse(JSON.stringify(beforeOff)));
    check("a saved position survives a same-epoch reconnect and returns the matching reply and broker sequence",
      beforeOff.space === space && beforeOff.channel === channel && beforeOff.epoch === 2 && beforeOff.seq === later.seq &&
      !rows.dropped && !rows.unanswered && rows.messages.length === 1 && rows.messages[0]?.id === next.msg.id &&
      rows.messages[0]?.replyTo === later.msg.id && rows.seqs[0] === next.seq);
    for (const invalid of [{ space: "elsewhere" }, { channel: fixture.hiddenChannel }, { seq: -1 }, { seq: 1.5 }])
      check("a foreign or malformed position is refused", await replacement.recallChannel(channel, { ...beforeOff, ...invalid })
        .then(() => false, err => err.message === "invalid plugin channel position"));
    const history = (replacement as unknown as { history: EndpointHistory }).history;
    const recall = history.recallChannel.bind(history);
    let readReply = false;
    history.recallChannel = async (...args) => {
      const page = await recall(...args);
      readReply = page.messages.some(m => m.id === next.msg.id);
      await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: false, epoch: 3 }));
      return page;
    };
    try {
      check("a switch after the broker read withholds even a matching reply", await stale(beforeOff) && readReply);
    } finally { history.recallChannel = recall; }
    check("a stale live bind cannot issue a new position while the projection is off",
      await replacement.channelFrontier(channel, { bindEpoch: true }).then(() => false, err => err.message === "plugin channel position is no longer current"));
    await fixture.writeAuthority({ version: 1, enabled: false, epoch: 3 });
    await fixture.writeAuthority({ version: 1, enabled: true, epoch: 4 });
    await registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled: true, epoch: 4 }));
    await replacement.reconnect();
    const afterOn = await writer.multicastWithAck("retained after switch", { channel });
    check("the retained stream advanced after Off/On", afterOn.seq > later.seq);
    check("Off/On refuses a saved cutoff on the same retained stream", await stale(beforeOff));
  } finally {
    await fixture.close();
  }
}

async function checkEnabledPluginDelivery() {
  const fixture = await startEnabledPluginSpace();
  const { channel, hiddenChannel, chatChannel, space, endpoint, mintAgent, jsm } = fixture;
  try {
    const daemon = await fixture.startDelivery();
    const daemonWire = (daemon as unknown as { conn: ConnectionState }).conn.nc!;
    const deliveryJsm = await jetstreamManager(daemonWire);
    const reader = await mintAgent({ read: [channel] });
    const writer = await mintAgent({ post: [channel] });
    const chatReader = await mintAgent({ read: [">"] });
    let readWire!: NatsConnection;
    const read = endpoint({ creds: reader.creds, lifecycleUid: reader.lifecycleUid, channels: [],
      allowSubscribe: [channel, hiddenChannel], card: { kind: "agent", name: "scoped-reader" }, onConnection: (nc) => { readWire = nc; } });
    const write = endpoint({ creds: writer.creds, lifecycleUid: writer.lifecycleUid, channels: [],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "scoped-writer" } });
    const chatRead = endpoint({ creds: chatReader.creds, lifecycleUid: chatReader.lifecycleUid, channels: [">"],
      watchPresence: false, card: { kind: "agent", name: "chat-only" } });
    const observer = endpoint({ creds: await fixture.mintObserver(), channels: [], consume: false,
      registerPresence: false,
      allowSubscribe: [channel, hiddenChannel], card: { kind: "endpoint", name: "chat-observer" } });
    const live: CotalMessage[] = [], tapped: CotalMessage[] = [], notices: CotalMessage[] = [];
    const writerDms: CotalMessage[] = [], chatMessages: CotalMessage[] = [];
    write.on("message", (msg, delivery) => { writerDms.push(msg); delivery.ack(); });
    chatRead.on("message", (msg, delivery) => { chatMessages.push(msg); delivery.ack(); });
    read.on("message", (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => {
      if (meta.kind === "channel" && !meta.historical && !delivery.durable) live.push(msg);
      if (messageData(msg, PLUGIN_MENTION_POINTER_KEY)) notices.push(msg);
      delivery.ack();
    });
    read.tap((_subject, msg) => { if (msg) tapped.push(msg); }, { subject: pluginChannelSubject(space, "*", "*", channel) });
    await Promise.all([read.start(), write.start(), chatRead.start(), observer.start()]);
    const replay = await observer.channelReplayPolicy(chatChannel);
    check("the fixture's ordinary CHAT channel has explicit replay enabled", replay.registered && replay.replay && replay.window === "1h", replay);
    const cachesReady = await until(() => read.getChannelConfig(chatChannel)?.replay === true);
    const readable = (await read.listChannels()).map((row) => row.channel);
    const rawRegistry = await readChannelRegistry({ servers: fixture.servers, space, creds: chatReader.creds, directGet: true });
    check("isolated discovery lists admitted grants and suppresses stale configured names",
      cachesReady && rawRegistry.channels?.[hiddenChannel]?.replay === false && readable.includes(channel) && !readable.includes(hiddenChannel),
      { readable });
    const membersStream = `KV_${membersBucket(space)}`;
    const membersSeq = async () => (await deliveryJsm.streams.info(membersStream)).state.last_seq;
    const membersBeforeJoin = await membersSeq();
    const durableJoin = await read.durableJoinChannel(channel);
    const joined = await read.joinChannel(channel);
    check("plugin durable join writes no membership and ordinary join is history-only", durableJoin.durable === false &&
      durableJoin.generation === undefined && joined.joined && !joined.durable &&
      joined.reason === "plugin channel posts are retained in channel history, not stored as individual copies" &&
      await membersSeq() === membersBeforeJoin, { durableJoin, joined });
    await fixture.seedMembership(reader.principal, { live: [chatChannel, channel], durable: [chatChannel] });
    const snapshot = await observer.readMembership();
    const member = snapshot.members.find(({ id }) => id === reader.principal);
    check("the fixture seeds both rails in the broker-backed raw membership snapshot",
      member?.live.join() === [chatChannel, channel].join() && member.durable.join() === chatChannel &&
      snapshot.asOf === member.observedAt, snapshot);
    const post = await write.multicast("retained plugin body", { channel });
    check("the real broker delivers the post to an exact scoped live subscriber and native tap",
      await until(() => live.some(({ id }) => id === post.id) && tapped.some(({ id }) => id === post.id)));
    check("the scoped reader reads the retained post from its named filtered consumer",
      (await read.channelHistory(channel, { limit: 10 })).some(({ id }) => id === post.id));
    const frontier = await read.channelFrontier(channel);
    check("a CHAT wildcard cannot read the frontier of an existing plugin channel",
      chatRead.channelRoutingMode() === "isolated" &&
      await chatRead.channelFrontier(channel).then(() => false, (err) => /permission/i.test(err.message)));
    check("an endpoint without opt-in cannot select the plugin route with a local channel list",
      observer.channelRoutingMode() === undefined &&
      await observer.channelFrontier(channel).then(() => false, (err) => err.message === "channel routing is not ready"));
    const state = async (name: string) => (await jsm.streams.info(name)).state;
    check("the plugin post advances only its own stream and yields no ordinary channel copies",
      frontier > 0 && (await state(pluginChannelStream(space))).last_seq === frontier &&
      (await state(chatStream(space))).messages === 0 && (await state(inboxStream(space))).messages === 0 &&
      (await state(dlvStream(space))).messages === 0);

    check("daemon sees both uniquely resolved recipients before the mentions", await until(() =>
      ["scoped-reader", "chat-only"].every((name) => daemon.getRoster().some(({ card }) => card.name === name))));
    const dmBefore = (await state(dmStream(space))).last_seq;
    const blocked = await write.multicast("not for a CHAT wildcard", { channel, mentions: ["chat-only"] });
    const unreadable = await until(() => writerDms.some((msg) => {
      const data = messageData(msg, MENTION_NOTICE_KEY) as { channel?: string; message?: string; names?: string[] } | undefined;
      return msg.to === writer.principal && data?.message === blocked.id && data.channel === channel && data.names?.join() === "chat-only";
    }));
    const blockedSeq = await read.channelFrontier(channel);
    check("a CHAT > mention notifies the sender and writes no pointer for the target", unreadable &&
      await until(async () => (await deliveryJsm.consumers.info(pluginChannelStream(space), PLUGIN_FANOUT_DURABLE)).ack_floor.stream_seq >= blockedSeq) &&
      (await state(dmStream(space))).last_seq === dmBefore + 1 &&
      !chatMessages.some((msg) => (messageData(msg, PLUGIN_MENTION_POINTER_KEY) as PluginMentionPointer | undefined)?.message === blocked.id || msg.id === blocked.id));
    const mention = await write.multicast("not inside the directed pointer", { channel, mentions: ["scoped-reader"] });
    const pointerArrived = await until(() => notices.length > 0);
    const notice = notices[0];
    const part = notice?.parts[0];
    const pointer = (part?.kind === "data" ? (part.data as Record<string, unknown>)[PLUGIN_MENTION_POINTER_KEY] : undefined) as PluginMentionPointer | undefined;
    check("the directed notice has only the daemon pointer and no body", pointerArrived && notice.parts.length === 1 &&
      pointer?.channel === channel && pointer.message === mention.id && pointer.seq > frontier &&
      !JSON.stringify(notice).includes("not inside the directed pointer"), notice);
    if (pointer) {
      check("daemon mediation fetches only the exact channel, message and sequence",
        (await read.readPluginMentionHistory(pointer))?.id === mention.id &&
        await read.readPluginMentionHistory({ ...pointer, message: post.id }) === undefined);
      await fixture.provisioner.commitAcl(reader.principal, reader.lifecycleUid, []);
      check("narrowing the live ACL refuses a later fetch of that same pointer",
        await read.readPluginMentionHistory(pointer).then(() => false, (error: unknown) => error instanceof Error &&
          error.message === "readPluginMentionHistory: access or delivery binding could not be verified"));
    }
    check("mention processing still leaves ordinary INBOX and DLV without plugin copies",
      (await state(inboxStream(space))).messages === 0 && (await state(dlvStream(space))).messages === 0);
    const deliverySubject = controlServiceSubject(space, CONTROL_DELIVERY, reader.owner, reader.actor);
    const request = readWire.request;
    const leaveOps: string[] = [];
    readWire.request = (...args: Parameters<NatsConnection["request"]>) => {
      if (args[0] === deliverySubject && typeof args[1] === "string") leaveOps.push(JSON.parse(args[1]).op);
      return request.apply(readWire, args);
    };
    try {
      const left = await read.leaveChannel(channel);
      check("plugin leave drops the live tail without membership discovery or tombstone", left.left &&
        !read.joinedChannels().includes(channel) && leaveOps.length === 0 && await membersSeq() === membersBeforeJoin, leaveOps);
    } finally { readWire.request = request; }

    const chatSeq = await checkStalePluginOnChat(fixture, daemon, deliveryJsm);
    await daemon.stop();
    await fixture.removePluginHistory();
    check("a removed plugin stream is broker-confirmed absence, not an empty page or a CHAT fallback",
      read.channelRoutingMode() === "isolated" &&
      await read.channelHistory(channel, { limit: 10 }).then(() => false, isStreamNotFound) &&
      (await state(chatStream(space))).last_seq === chatSeq);
  } finally {
    await fixture.close();
  }
}

async function checkStalePluginOnChat(fixture: Awaited<ReturnType<typeof startEnabledPluginSpace>>,
  daemon: CotalEndpoint, deliveryJsm: Awaited<ReturnType<typeof jetstreamManager>>): Promise<number> {
  const { channel, chatChannel, endpoint, mintAgent, servers, space, jsm } = fixture;
  const stream = chatStream(space);
  const target = await mintAgent({ read: [">"], legacy: true });
  const legacyRead = endpoint({ creds: target.creds, lifecycleUid: target.lifecycleUid, channels: [">"],
    watchPresence: false, card: { kind: "agent", name: "legacy-chat-reader" } });
  const seen: string[] = [], tapped: string[] = [];
  legacyRead.on("message", (msg, delivery, meta) => { if (meta.kind === "channel") seen.push(msg.id); delivery.ack(); });
  legacyRead.tap((_subject, msg) => { if (msg) tapped.push(msg.id); }, { subject: chatSubject(space, "*", "*", channel) });
  await legacyRead.start();
  if (!(await until(() => daemon.getRoster().some(({ card }) => card.name === "legacy-chat-reader"))))
    throw new Error("stale CHAT fixture could not resolve its mention target");

  const poster = await mintAgent({ post: [channel, chatChannel], legacy: true });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds: poster.creds, tls: false }) });
  let excludedRead: CotalEndpoint | undefined, historyRead: CotalEndpoint | undefined;
  try {
    const seq = async (name: string) => (await jsm.streams.info(name)).state.last_seq;
    const tracked = [dmStream(space), inboxStream(space), dlvStream(space)];
    const before = await Promise.all(tracked.map(seq));
    const publish = async (name: string, mentions: string[]) => {
      const msg: CotalMessage = { id: randomUUID(), ts: Date.now(), space, channel: name, mentions,
        from: { id: poster.principal, name: "legacy-chat-writer" }, parts: [{ kind: "text", text: "legacy CHAT test post" }] };
      const ack = await jetstream(nc).publish(chatSubject(space, poster.owner, poster.actor, name), JSON.stringify(msg),
        { msgID: msg.id, expect: { streamName: stream } });
      return { msg, ack };
    };
    const stale = await publish(channel, ["legacy-chat-reader"]);
    const control = await publish(chatChannel, []);
    check("the enabled CHAT subscription drops a stale ext post that really reached its wire", legacyRead.channelRoutingMode() === "isolated" &&
      await until(() => tapped.includes(stale.msg.id) && seen.includes(control.msg.id)) && !seen.includes(stale.msg.id), { seen, tapped });
    const acked = await until(async () => (await deliveryJsm.consumers.info(stream, FANOUT_DURABLE)).ack_floor.stream_seq >= control.ack.seq);
    const after = await Promise.all(tracked.map(seq));
    check("CHAT fan-out ACKs the stale ext post without a notice or copy", stale.ack.seq < control.ack.seq && acked &&
      after.every((value, i) => value === before[i]), { before, after, acked });
    const refusal = await legacyRead.multiChannelHistory([chatChannel, channel]).then(() => undefined, (error: Error) => error.message);
    check("multiChannelHistory refuses a plugin channel of an enabled space by name instead of reading CHAT for it",
      refusal === `multiChannelHistory reads the chat rail only; "${channel}" is a plugin channel in this space, read it with channelHistory`, refusal);
    // The multi-filter history read needs the bare CHAT consumer-create grant, which only the observer
    // profile holds, so this cell reads from an observer credential rather than widening legacyRead.
    historyRead = endpoint({ creds: await fixture.mintObserver(), channels: [], consume: false,
      watchPresence: false, registerPresence: false, card: { kind: "agent", name: "chat-history-reader" } });
    await historyRead.start();
    const chatRows = await historyRead.multiChannelHistory([chatChannel]).then((rows) => rows, (error: Error) => error.message);
    check("multiChannelHistory naming only chat channels in an enabled space still returns their rows",
      typeof chatRows !== "string" && historyRead.channelRoutingMode() === "isolated" &&
      chatRows.some((row) => row.channel === chatChannel && row.msg.id === control.msg.id) && chatRows.every((row) => row.channel === chatChannel), chatRows);
    const retained = Object.keys((await jsm.streams.info(stream, { subjects_filter: ">" })).state.subjects ?? {})
      .some((subject) => subject === chatSubject(space, poster.owner, poster.actor, channel));
    const excluded = await mintAgent({ read: [">"] });
    excludedRead = endpoint({ creds: excluded.creds, lifecycleUid: excluded.lifecycleUid, channels: [],
      watchPresence: false, card: { kind: "agent", name: "chat-grant-reader" } });
    await excludedRead.start();
    const listed = await excludedRead.listChannels().then((rows) => rows.map((row) => row.channel), (error: Error) => error.message);
    check("a retained CHAT post named like a plugin channel is not listed to a reader whose chat grant excludes it",
      retained && typeof listed !== "string" && listed.includes(chatChannel) && !listed.includes(channel), { retained, listed });
    return control.ack.seq;
  } finally {
    await nc.close();
    await excludedRead?.stop();
    await historyRead?.stop();
    await legacyRead.stop();
  }
}

async function checkPluginProjection(space: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, provisioner: string,
  creds: string, lifecycleUid: string, viewerCreds: string, probeCreds: string): Promise<void> {
  const writer = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: provisioner, tls: false }) });
  const key = PLUGIN_CHANNEL_PROJECTION_KEY;
  const legacyChannel = `${PLUGIN_CHANNEL_ROOT}.sample.replay`;
  await (await openChannelRegistry(writer, space)).put(legacyChannel, JSON.stringify({ replay: false, replayWindow: "1h" }));
  const recordWriter = await openSigned(SERVERS, auth, "projection_record_writer", {
    pub: { allow: [`$KV.${channelBucket(space)}.${key}`] }, sub: { allow: ["_INBOX_projection_record_writer.>"] },
  });
  const kv = await openChannelRegistry(recordWriter, space);
  const opened: NatsConnection[] = [];
  const ready: { wire: NatsConnection | undefined; epoch: number | undefined; enabled: boolean }[] = [];
  const warnings: string[] = [];
  const ep = new CotalEndpoint({
    space, servers: SERVERS, creds, lifecycleUid, card: { name: "projection-agent", kind: "agent" },
    channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
    onConnection: (nc) => { opened.push(nc); },
  });
  const state = (ep as unknown as { conn: ConnectionState }).conn;
  let viewerWire: NatsConnection | undefined;
  const viewer = new CotalEndpoint({ space, servers: SERVERS, creds: viewerCreds, card: { name: "projection-viewer", kind: "endpoint" },
    readChannelRoutingProjection: true, consume: false, watchPresence: true, registerPresence: false,
    onConnection: (nc) => { viewerWire = nc; } });
  viewer.on("error", (error) => { if (error instanceof Error) warnings.push(error.message); });
  ep.on("transport", (event) => {
    if (event.connected) ready.push({ wire: state.nc, epoch: state.pluginChannelEpoch, enabled: state.pluginChannelsEnabled });
  });
  ep.on("warning", (error) => { if (error instanceof Error) warnings.push(error.message); });
  ep.on("error", (error) => { if (error instanceof Error) warnings.push(error.message); });
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await wait(50);
    return condition();
  };
  const put = (enabled: boolean, epoch: number) => kv.put(key, JSON.stringify({ enabled, epoch }));
  try {
    check("public routing mode is undefined before the initial bind", ep.channelRoutingMode() === undefined);
    await ep.start();
    await viewer.start();
    check("scoped endpoint-kind observer reads legacy mode without plugin access", viewer.channelRoutingMode() === "legacy");
    const probe = new CotalEndpoint({ space, servers: SERVERS, creds: probeCreds, card: { name: "projection-ungranted", kind: "endpoint" },
      readChannelRoutingProjection: true, consume: false, watchPresence: false, registerPresence: false });
    try {
      await probe.start();
      check("endpoint without a projection grant binds without claiming legacy or isolated mode", probe.channelRoutingMode() === undefined);
      check("a reserved channel has no chat frontier while routing is unknown",
        await probe.channelFrontier(legacyChannel).then(() => false, (err) => err.message === "channel routing is not ready"));
    } finally { await probe.stop(); }
    check("off mode preserves the cached replay override on the legacy channel", await until(() => !viewer.channelReplay(legacyChannel)) &&
      viewer.channelReplayWindow(legacyChannel) === "1h");
    check("credentialed non-consuming agent binds absent projection as CHAT before ready", ready.length === 1 &&
      ready[0].epoch === 0 && !ready[0].enabled && ep.channelRoutingMode() === "legacy");
    const first = opened[0];
    await first.reconnect();
    check("same projection preserves the native connection and re-announces readiness", await until(() => ready.length === 2) &&
      ready[1].wire === first && ready[1].epoch === 0);

    // Delay a real CHAT reply until the replacement connection has admitted EXT.
    const original = first.request.bind(first);
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { resume = resolve; });
    let chatReads = 0;
    first.request = async (...args: Parameters<NatsConnection["request"]>) => {
      const reply = await original(...args);
      if (args[0] === `$JS.API.STREAM.INFO.${chatStream(space)}`) {
        chatReads++;
        await paused;
      }
      return reply;
    };
    const pending = ep.channelFrontier(legacyChannel).then(() => false,
      (err) => err.message === "channel routing changed during frontier read");
    try {
      if (!(await until(() => chatReads === 1))) throw new Error("fixture did not hold a CHAT frontier");
      await put(true, 1);
      const viewerBefore = viewerWire!;
      await viewerBefore.reconnect();
      check("endpoint-kind observer admits isolated mode only on its replacement wire", await until(() => viewer.channelRoutingMode() === "isolated") &&
        viewerWire !== viewerBefore && viewerBefore.isClosed());
      await first.reconnect();
      check("native reconnect with new epoch never announces ready on reused subscriptions", await until(() => ready.length >= 3) &&
        ready.length === 3 && ready[2].wire !== first && first.isClosed() && ready[2].epoch === 1 && ready[2].enabled && ep.channelRoutingMode() === "isolated");
    } finally { resume(); }
    check("a route change refuses the pending frontier instead of reusing a CHAT position", await pending && chatReads === 1);
    const old = ready[2]?.wire;
    if (!old) throw new Error("fixture did not establish a rebuilt transport");
    await kv.put(key, "{");
    await old.reconnect();
    check("corrupt reconnect refuses readiness and reports the validation error", await until(() => old.isClosed()) &&
      ready.length === 3 && warnings.some((message) => message.includes("malformed plugin channel route projection")));
    await put(true, 2);
    check("full bind can recover after a corrupt reconnect without reviving the old wire", await until(() => ready.length >= 4) &&
      ready.length === 4 && ready[3].epoch === 2 && ready[3].wire !== old);

    const view = await readChannelRegistry({ servers: SERVERS, space, creds, directGet: true });
    check("the public registry view does not expose routing metadata as a channel or warning",
      !Object.hasOwn(view.channels ?? {}, key) && !view.undecodable?.some((entry) => entry.key === key));
    const watchedView = await readChannelRegistry({ servers: SERVERS, space, creds: viewerCreds });
    check("the scanned registry also excludes routing metadata and warnings",
      !Object.hasOwn(watchedView.channels ?? {}, key) && !watchedView.undecodable?.some((entry) => entry.key === key));
    const stale = state.nc!;
    const request = stale.request.bind(stale);
    let readHeld = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    stale.request = async (...args: Parameters<NatsConnection["request"]>) => {
      const reply = await request(...args);
      if (args[0].startsWith("$JS.API.STREAM.MSG.GET.") && !readHeld) {
        readHeld = true;
        await held;
      }
      return reply;
    };
    try {
      await stale.reconnect();
      if (!(await until(() => readHeld))) throw new Error("fixture did not hold the native projection reply");
      check("public routing mode is undefined while native projection admission is pending", ep.channelRoutingMode() === undefined);
      await put(false, 3);
      await ep.reconnect();
    } finally { release(); }
    await wait(50);
    check("a delayed projection reply cannot overwrite or announce readiness for a replacement transport", ready.length === 5 &&
      ready[4].wire !== stale && ready[4].epoch === 3 && !ready[4].enabled && state.pluginChannelEpoch === 3 && ep.channelRoutingMode() === "legacy");
    await kv.delete(key);
    let bootReady = false;
    const refused = new CotalEndpoint({ space, servers: SERVERS, creds, lifecycleUid, card: { name: "projection-refused", kind: "agent" },
      consume: false, watchPresence: false, registerPresence: false, watchChannels: false });
    refused.on("transport", (event) => { if (event.connected) bootReady = true; });
    let failure: unknown;
    try { await refused.start(); } catch (error) { failure = error; } finally { await refused.stop(); }
    check("boot rejects deleted projection without publishing readiness", !bootReady &&
      failure instanceof Error && failure.message.includes("invalid plugin channel route projection record"));
    await put(false, 3);
  } finally {
    await viewer.stop();
    await ep.stop();
    await writer.close();
    await recordWriter.close();
  }
}

async function checkStopWithFailedMembershipDelete(servers: string, space: string): Promise<void> {
  let nc: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space, servers, consume: false, watchPresence: false, registerPresence: false,
    card: { name: "shutdown-observer", kind: "endpoint" }, onConnection: (connection) => { nc = connection; },
  });
  try {
    await ep.start();
    if (!nc) throw new Error("fixture did not open a transport");
    const failed = await ep.watchMembership(() => {});
    const healthy = await ep.watchMembership(() => {});
    const deleteRefused = new JetStreamApiError({ code: 503, err_code: 10008, description: "membership consumer delete unavailable" });
    const request = nc.request.bind(nc);
    const deletePrefix = `$JS.API.CONSUMER.DELETE.KV_${membershipBucket(space)}.`;
    let deletes = 0;
    let otherDeleteAnswered = false;
    nc.request = async (subject, payload, opts) => {
      if (!subject.startsWith(deletePrefix)) return request(subject, payload, opts);
      if (++deletes === 1) throw deleteRefused;
      const reply = await request(subject, payload, opts);
      otherDeleteAnswered = true;
      return reply;
    };

    const stop = ep.stop();
    const failedStop = failed.stop().catch((err: unknown) => err);
    const healthyStop = healthy.stop().catch((err: unknown) => err);
    const outcome = await stop.catch((err: unknown) => err);
    check("endpoint shutdown reports the original membership delete failure after closing", outcome === deleteRefused && nc.isClosed(), outcome);
    check("endpoint shutdown waits for the other membership consumer delete", otherDeleteAnswered && deletes === 2, { otherDeleteAnswered, deletes });
    check("repeated endpoint stop shares the result", ep.stop() === stop);
    check("watch stops concurrent with endpoint shutdown retain their own cleanup results",
      await failedStop === deleteRefused && await healthyStop === undefined);
  } finally {
    await nc?.close();
    await ep.stop().catch(() => {});
  }
}

async function checkOpenBrokerShutdown(dir: string, space: string): Promise<void> {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "redial")], { stdio: "ignore" });
  const release = teardownOnSignal(broker);
  let nc: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space, servers, consume: false, watchPresence: false, registerPresence: false,
    card: { name: "redial-observer", kind: "endpoint" }, onConnection: (connection) => { nc = connection; },
  });
  ep.on("error", () => {});
  try {
    // An open broker lets the watch attempt its consumer delete without a credential fence.
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await setupSpaceStreams({ servers, space });
    await checkStopWithFailedMembershipDelete(servers, space);
    await ep.start();
    await ep.watchMembership(() => {});
    let disconnected = false;
    ep.on("transport", (s) => { if (!s.connected) disconnected = true; });
    await killAndAwaitExit(broker);
    for (let i = 0; i < 40 && !disconnected; i++) await wait(50);
    if (!disconnected || !nc || nc.isClosed()) throw new Error("fixture did not observe a disconnected, open transport");
    const result = await Promise.race([
      ep.stop().then(() => "stopped", (err: Error) => err.message),
      wait(2000).then(() => "pending after 2 seconds"),
    ]);
    check("endpoint stops within two seconds with a membership watch while its transport redials", result === "stopped" && nc.isClosed(), result);
  } finally {
    await killAndAwaitExit(broker);
    await nc?.close();
    await ep.stop().catch(() => {});
    release();
  }
}

/** What one consuming endpoint saw: the highest delivery count per message text, and the total
 *  number of copies handed to the handler. The text is the key because a redelivery of a message
 *  carries the same id, and these cells ask which MESSAGE came back rather than how many copies did. */
interface UnsettledSeen { byText: Map<string, number>; copies: number }

/** The endpoint's own record of the copies a handoff stop still has to NAK. Read through the `conn`
 *  field: `private` is compile-time only, and `.size` touches nothing. */
const unsettledEntries = (ep: CotalEndpoint): number =>
  (ep as unknown as { conn: ConnectionState }).conn.pendingDurableNaks.size;

/** A consuming endpoint on the open bookkeeping broker, with `ackWaitMs` setting how soon the broker
 *  redelivers a copy this one does not settle. `settle` decides what the handler does with each copy;
 *  the handler keeps no reference to a copy it does not settle, so anything still reachable after it
 *  returns is the endpoint's. */
function unsettledReceiver(space: string, servers: string, actor: string, lifecycleUid: string, ackWaitMs: number,
  settle: (text: string, d: Delivery) => void): { ep: CotalEndpoint; seen: UnsettledSeen; transport: () => NatsConnection | undefined } {
  const seen: UnsettledSeen = { byText: new Map(), copies: 0 };
  let transport: NatsConnection | undefined;
  const ep = new CotalEndpoint({
    space, servers, channels: [], consume: true, lifecycleUid, ackWaitMs,
    registerPresence: false, watchPresence: false, watchChannels: false,
    card: { name: actor, kind: "agent", owner: DEV_OWNER, actor },
    onConnection: (connection) => { transport = connection; },
  });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  ep.on("message", (m: CotalMessage, d: Delivery) => {
    const text = m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("");
    seen.copies++;
    seen.byText.set(text, Math.max(seen.byText.get(text) ?? 0, d.redelivery?.deliveryCount ?? 0));
    settle(text, d);
  });
  return { ep, seen, transport: () => transport };
}

/** Cell: redeliveries of one unsettled message are one entry, not one per delivery.
 *
 *  The cell reads the bound only after every message has been delivered three times, and asserts
 *  that count, so a run where the broker happened not to redeliver cannot pass it. The control is
 *  the same traffic acked: its bookkeeping is empty and nothing comes back. */
async function checkUnsettledBound(space: string, servers: string, sender: CotalEndpoint): Promise<void> {
  const messages = 6;
  const rounds = 3;
  const hold = unsettledReceiver(space, servers, "unsettled_hold", mintLifecycleUid(), 1_200, () => {});
  const acked = unsettledReceiver(space, servers, "unsettled_ack", mintLifecycleUid(), 1_200, (_t, d) => { d.ack(); });
  try {
    await hold.ep.start();
    await acked.ep.start();
    for (let i = 0; i < messages; i++) {
      await sender.unicast(hold.ep.card.id, `hold-${i}`);
      await sender.unicast(acked.ep.card.id, `ack-${i}`);
    }
    const delivered = (seen: UnsettledSeen) => seen.byText.size === messages && [...seen.byText.values()].every((n) => n >= rounds);
    await until(() => delivered(hold.seen), 300);
    const held = { entries: unsettledEntries(hold.ep), texts: hold.seen.byText.size, copies: hold.seen.copies, counts: [...hold.seen.byText.values()] };
    check("every unsettled message came back twice before the bound is read", delivered(hold.seen) && held.copies >= messages * rounds, held);
    check("the unsettled bookkeeping holds one entry per message, not one per delivery",
      held.entries === messages && held.entries < held.copies, held);
    const settled = { entries: unsettledEntries(acked.ep), texts: acked.seen.byText.size, copies: acked.seen.copies, counts: [...acked.seen.byText.values()] };
    check("acking every copy leaves the bookkeeping empty and brings none of them back",
      settled.entries === 0 && settled.texts === messages && settled.copies === messages, settled);
  } finally {
    await hold.ep.stop().catch(() => {});
    await acked.ep.stop().catch(() => {});
  }
}

/** Cell: a handoff stop still NAKs what is unsettled, so the next bind on the same durable gets it
 *  long before the ack wait would have expired. The control is a copy acked before the stop, which
 *  the same bind must not see.
 *
 *  The ack wait is a minute and the whole cell runs in seconds, so an arrival inside the window is
 *  the stop's NAK and cannot be the broker's own redelivery timer. */
async function checkUnsettledStopNak(space: string, servers: string, sender: CotalEndpoint): Promise<void> {
  const lifecycleUid = mintLifecycleUid();
  const first = unsettledReceiver(space, servers, "unsettled_handoff", lifecycleUid, 60_000,
    (text, d) => { if (text === "handoff-acked") d.ack(); });
  const next = unsettledReceiver(space, servers, "unsettled_handoff", lifecycleUid, 60_000, (_t, d) => { d.ack(); });
  try {
    await first.ep.start();
    await sender.unicast(first.ep.card.id, "handoff-held");
    await sender.unicast(first.ep.card.id, "handoff-acked");
    await until(() => first.seen.byText.size >= 2, 300);
    check("the endpoint holds only the copy its host left unsettled",
      first.seen.byText.size === 2 && unsettledEntries(first.ep) === 1, { entries: unsettledEntries(first.ep), texts: [...first.seen.byText.keys()] });
    await first.ep.stop({ publishOffline: false });
    check("the handoff stop drains the bookkeeping it NAKed", unsettledEntries(first.ep) === 0, unsettledEntries(first.ep));
    await next.ep.start();
    const back = await until(() => next.seen.byText.has("handoff-held"), 80);
    await wait(1_000); // the acked copy gets the same chance to appear before the control is read
    const seen = [...next.seen.byText.keys()];
    check("a copy left unsettled at a handoff stop reaches the next bind inside four seconds", back, seen);
    check("the copy acked before the stop is not redelivered to the next bind", !next.seen.byText.has("handoff-acked"), seen);
  } finally {
    await first.ep.stop({ publishOffline: false }).catch(() => {});
    await next.ep.stop().catch(() => {});
  }
}

/** Cell: the host answers the handle of a delivery that a later delivery already took the endpoint's
 *  record over from. An ack addresses the stream sequence rather than one delivery of it, so the
 *  broker settles that message and the endpoint keeps no record for it. A nak leaves the message
 *  waiting, so the later delivery's record stays.
 *
 *  Three messages on one receiver, every count read at the same checkpoint:
 *    `stale-ack`   the first handle is acked after the second delivery arrived.
 *    `stale-nak`   the first handle is nakked after the second delivery arrived.
 *    `stale-hold`  nothing is answered. This is the control: it holds the record count above zero,
 *                  so a reading of one cannot come from a record set that was emptied wholesale.
 *  The acked message leaves no record and stops coming back; the nakked and the held message each
 *  keep one, so the expected count after both answers is two. */
async function checkUnsettledStaleHandleAnswer(space: string, servers: string, sender: CotalEndpoint): Promise<void> {
  const ackWaitMs = 2_000;
  const first = new Map<string, Delivery>();
  const r = unsettledReceiver(space, servers, "unsettled_stale", mintLifecycleUid(), ackWaitMs,
    (text, d) => { if (!first.has(text)) first.set(text, d); });
  const texts = ["stale-ack", "stale-nak", "stale-hold"];
  try {
    await r.ep.start();
    for (const text of texts) await sender.unicast(r.ep.card.id, text);
    const twice = () => texts.every((t) => (r.seen.byText.get(t) ?? 0) >= 2);
    await until(() => twice(), 300);
    check("every message in the stale-handle cell was redelivered before its handle is answered",
      twice() && first.size === 3, { rounds: [...r.seen.byText], handles: first.size });
    check("the three redelivered messages are three records, one each",
      unsettledEntries(r.ep) === 3, { entries: unsettledEntries(r.ep), rounds: [...r.seen.byText] });
    const roundsAt = new Map(texts.map((t) => [t, r.seen.byText.get(t) ?? 0]));
    let threw: unknown;
    try { first.get("stale-ack")!.ack(); first.get("stale-nak")!.nak(); } catch (e) { threw = e; }
    await wait(500);
    const afterAnswers = unsettledEntries(r.ep);
    check("answering a handle a later delivery took the record over from does not throw", threw === undefined,
      { threw: (threw as Error | undefined)?.message });
    check("acking through the older handle drops that message's record and naking through it keeps the later delivery's",
      afterAnswers === 2, { afterAnswers, expected: 2, rounds: [...r.seen.byText] });
    // Two more ack waits: the acked message must stay away and the other two must come back, or the
    // count above was read from a broker that had stopped redelivering rather than from a settlement.
    await until(() => (r.seen.byText.get("stale-hold") ?? 0) >= roundsAt.get("stale-hold")! + 1, 300);
    const cameBack = (t: string) => (r.seen.byText.get(t) ?? 0) > roundsAt.get(t)!;
    check("the message acked through the older handle stops coming back", !cameBack("stale-ack"),
      { rounds: [...r.seen.byText], roundsAtAnswer: [...roundsAt] });
    check("the nakked and the never-answered message both keep coming back", cameBack("stale-nak") && cameBack("stale-hold"),
      { rounds: [...r.seen.byText], roundsAtAnswer: [...roundsAt] });
    check("the record count stays at the two messages still waiting", unsettledEntries(r.ep) === 2,
      { entries: unsettledEntries(r.ep), rounds: [...r.seen.byText] });
  } finally {
    first.clear();
    await r.ep.stop().catch(() => {});
  }
}

/** Cell: `ack` on a Delivery the host held across an in-place reconnect of the resident connection
 *  still settles its copy, which is what a bearer renewal's `nc.reconnect()` does to a held copy. The
 *  control is a copy held across the same reconnect and never acked: the broker brings that one back,
 *  so a quiet run cannot read as a successful ack.
 *
 *  The ack wait is long enough that the reconnect and the ack both land inside the first delivery,
 *  which the cell asserts: the handle being acked has to be one the host received before the
 *  reconnect, and the entry it clears has to be the one that delivery registered. */
async function checkUnsettledAckAcrossReconnect(space: string, servers: string, sender: CotalEndpoint): Promise<void> {
  const ackWaitMs = 8_000;
  const handles = new Map<string, Delivery>();
  const r = unsettledReceiver(space, servers, "unsettled_reconnect", mintLifecycleUid(), ackWaitMs,
    (text, d) => { if (!handles.has(text)) handles.set(text, d); });
  try {
    await r.ep.start();
    await sender.unicast(r.ep.card.id, "reconnect-acked");
    await sender.unicast(r.ep.card.id, "reconnect-held");
    await until(() => handles.size >= 2, 300);
    const transport = r.transport();
    if (!transport) throw new Error("fixture did not open a transport for the reconnect cell");
    let transports = 0;
    r.ep.on("transport", (state: { connected: boolean }) => { if (state.connected) transports++; });
    await transport.reconnect();
    await until(() => transports > 0, 200);
    const sameConnection = transport === (r.ep as unknown as { conn: ConnectionState }).conn.nc;
    const afterReconnect = unsettledEntries(r.ep);
    const roundsFrom = (text: string) => r.seen.byText.get(text) ?? 0;
    // Read both counts at the moment of the ack, so a redelivery that beat it cannot read as one the
    // ack failed to stop, and the control is measured over the same window.
    const ackedAtAck = roundsFrom("reconnect-acked");
    const heldAtAck = roundsFrom("reconnect-held");
    let threw: unknown;
    try { handles.get("reconnect-acked")!.ack(); } catch (e) { threw = e; }
    await until(() => roundsFrom("reconnect-held") >= heldAtAck + 1, 300);
    check("an in-place reconnect keeps the resident connection and one entry per unsettled message",
      sameConnection && transports > 0 && afterReconnect === 2, { sameConnection, transports, afterReconnect });
    check("the reconnect and the ack both land inside the acked copy's first delivery",
      ackedAtAck === 1 && heldAtAck === 1, { ackedAtAck, heldAtAck });
    check("acking a copy held across an in-place reconnect does not throw and stops its redelivery",
      threw === undefined && roundsFrom("reconnect-acked") === ackedAtAck,
      { threw: (threw as Error | undefined)?.message, ackedAtAck, rounds: [...r.seen.byText] });
    check("the copy held across the same reconnect and never acked keeps coming back",
      roundsFrom("reconnect-held") >= heldAtAck + 1, { heldAtAck, rounds: [...r.seen.byText] });
    check("settling the acked copy leaves only the unsettled one in the bookkeeping",
      unsettledEntries(r.ep) === 1, { entries: unsettledEntries(r.ep), rounds: [...r.seen.byText] });
  } finally {
    await r.ep.stop().catch(() => {});
  }
}

/** A durable copy the host neither acks nor naks, and what the endpoint itself keeps for it.
 *
 *  `ConnectionState.pendingDurableNaks` records the copies a handoff stop still has to NAK. It used
 *  to hold one entry per DELIVERY, each closing over the delivered message, so every redelivery of
 *  the same unsettled copy added another entry and another payload. The cells below assert the bound
 *  it holds now, one entry per unsettled message however often the broker redelivered it, and the
 *  three behaviours that record exists for.
 *
 *  They do not weigh the retained bytes. That reading needs a forced collection, and the gate runs
 *  every suite as plain `tsx <file>` with no `--expose-gc`, so the structural bound is what a suite
 *  can assert and the memory measurement belongs to a run of its own.
 *
 *  An open broker, so the receiver's own `ackWaitMs` sets how soon the broker redelivers. */
async function checkUnsettledDurableBookkeeping(dir: string, space: string): Promise<void> {
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "unsettled")], { stdio: "ignore" });
  const release = teardownOnSignal(broker);
  // Everything after the spawn is inside the try, the endpoint construction included. A throw above
  // the try leaves this broker running, and a live child keeps the suite's process alive until the
  // step's own time limit kills it, which reads as a hang rather than as the throw it was.
  let sender: CotalEndpoint | undefined;
  try {
    sender = new CotalEndpoint({
      space, servers, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
      card: { name: "unsettled_sender", kind: "endpoint", owner: DEV_OWNER, actor: "unsettled_sender" },
    });
    sender.on("error", () => {});
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
    await setupSpaceStreams({ servers, space });
    await sender.start();
    await checkUnsettledBound(space, servers, sender);
    await checkUnsettledStopNak(space, servers, sender);
    await checkUnsettledAckAcrossReconnect(space, servers, sender);
    await checkUnsettledStaleHandleAnswer(space, servers, sender);
  } finally {
    await sender?.stop().catch(() => {});
    await killAndAwaitExit(broker);
    release();
  }
}

async function checkOffOnlyDeliveryCredential() {
  const fixture = await startEnabledPluginSpace();
  const { channel, chatChannel, endpoint, jsm, mintAgent, space } = fixture;
  try {
    const warnings: string[] = [];
    const attempts: number[] = [];
    let bindError: Error | undefined;
    const daemon = await fixture.startDelivery(async (ep) => {
      ep.on("warning", (error: Error) => {
        warnings.push(error.message);
        if (error.cause instanceof Error) bindError = error.cause;
      });
      const { nc } = (ep as unknown as { conn: ConnectionState }).conn;
      const request = nc!.request.bind(nc);
      nc!.request = (...args) => {
        if (args[0].startsWith(`$JS.API.CONSUMER.CREATE.${pluginChannelStream(space)}.`)) attempts.push(performance.now());
        return request(...args);
      };
    }, false);
    const lease = await daemon.acquireDeliveryLease(0);
    const ready = await daemon.markDeliveryLeaseReady(0, lease);
    const writerCreds = await mintAgent({ read: [chatChannel], post: [chatChannel, channel], legacy: true });
    let writerWire: NatsConnection | undefined;
    const writer = endpoint({ creds: writerCreds.creds, lifecycleUid: writerCreds.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "off-only-delivery-writer" },
      onConnection: (nc) => { writerWire = nc; } });
    const readerCreds = await mintAgent({ read: [chatChannel] });
    const reader = endpoint({ creds: readerCreds.creds, lifecycleUid: readerCreds.lifecycleUid, channels: [],
      watchPresence: false, card: { kind: "agent", name: "off-only-delivery-reader" } });
    const delivered = new Set<string>();
    reader.on("message", (msg, delivery) => { if (delivery.durable) delivered.add(msg.id); delivery.ack(); });
    await Promise.all([writer.start(), reader.start()]);
    if (!(await until(() => daemon.getRoster().some(({ card }) => card.name === "off-only-delivery-reader"))))
      throw new Error("off-only delivery fixture did not see its chat reader");
    const control = await writer.multicast("chat with an off-only delivery credential", { channel: chatChannel, mentions: ["off-only-delivery-reader"] });
    check("CHAT remains ready when the isolated fan-out grant is refused", ready > 0 && await until(() => delivered.has(control.id)));
    const refused = await writer.multicast("plugin post refused by the off-only credential", { channel })
      .then(() => false, (error: Error) => /permission|acl/i.test(error.message));
    check("an off-only credential is refused publishing to EXT after the daemon binds",
      writer.channelRoutingMode() === "isolated" && refused);
    // Let more than one attempt pass so a repeated permission refusal would show up.
    await until(() => attempts.length >= 3);
    check("the refused EXT bind logs one warning naming the space and broker refusal", warnings.length === 1 &&
      warnings[0]?.includes(`plugin channel fan-out refused in space ${space}; chat delivery continues:`) && /permission/i.test(warnings[0]), warnings);
    console.log(`  broker denied EXT consumer create: ${bindError?.constructor.name}: ${bindError?.message}`);
    check("the refused EXT bind backs off across repeated broker denials", attempts.length >= 3 &&
      attempts[1]! - attempts[0]! >= 200 && attempts[2]! - attempts[1]! >= 450, attempts);
    const stream = pluginChannelStream(space);
    check("an off-only delivery credential leaves no EXT consumer", (await jsm.streams.info(stream)).state.consumer_count === 0);
    const stale: CotalMessage = { ...control, id: randomUUID(), channel, to: undefined, toService: undefined };
    const staleSubject = chatSubject(space, writerCreds.owner, writerCreds.actor, channel);
    await jetstream(writerWire!).publish(staleSubject, JSON.stringify(stale), { msgID: stale.id });
    const queued = { ...stale, id: randomUUID() };
    const backstop = (daemon as unknown as { durableBackstop: EndpointDurableBackstop }).durableBackstop;
    await backstop.publishDinbox(reader.ref().id, readerCreds.lifecycleUid, { msg: queued, channel, seq: 0, reason: "live-mention", generation: 0 });
    const next = await writer.multicast("ordinary CHAT after stale legacy work", { channel: chatChannel, mentions: ["off-only-delivery-reader"] });
    const { jsm: offJsm } = (daemon as unknown as { conn: ConnectionState }).conn;
    const acked = await until(async () => {
      const fanout = await offJsm!.consumers.info(chatStream(space), FANOUT_DURABLE);
      const inbox = await offJsm!.consumers.info(inboxStream(space), INBOX_READER_DURABLE);
      return fanout.num_pending === 0 && fanout.num_ack_pending === 0 && inbox.num_pending === 0 && inbox.num_ack_pending === 0;
    });
    check("stale reserved CHAT and inbox work are acknowledged without delaying ordinary CHAT",
      acked && await until(() => delivered.has(next.id)) && !delivered.has(stale.id) && !delivered.has(queued.id));
    await daemon.releaseDeliveryLease(0, ready);
    await daemon.stop();
    const permitted = await fixture.startDelivery();
    const { jsm: deliveryJsm } = (permitted as unknown as { conn: ConnectionState }).conn;
    check("a later permitted bind leaves exactly one canonical EXT fan-out consumer",
      (await jsm.streams.info(stream)).state.consumer_count === 1 &&
      (await deliveryJsm!.consumers.info(stream, PLUGIN_FANOUT_DURABLE)).name === PLUGIN_FANOUT_DURABLE);
  } finally { await fixture.close(); }
}

async function checkConflictingPluginFanout() {
  const fixture = await startEnabledPluginSpace();
  try {
    const stream = pluginChannelStream(fixture.space);
    const rejected = await fixture.startDelivery(async (ep) => {
      const { nc } = (ep as unknown as { conn: ConnectionState }).conn;
      const manager = await jetstreamManager(nc!);
      await manager.consumers.add(stream, {
        ...pluginFanoutDurableConfig(fixture.space), deliver_policy: DeliverPolicy.New,
        filter_subject: pluginChannelSubject(fixture.space, "*", "*", fixture.channel),
      });
    }).then(() => false, (error: Error) => /noncanonical filter|consumer already exists/i.test(error.message));
    check("an unrelated EXT bind error aborts startup when the durable has a conflicting filter", rejected);
  } finally { await fixture.close(); }
}

async function connectShippedProvisioner({ servers, auth }: Awaited<ReturnType<typeof startEnabledPluginSpace>>) {
  return connect({ servers, ...standaloneConnectOpts({
    creds: await mintCreds(auth, newIdentity(), "provisioner", { pluginChannelsEnabled: true }), tls: false }) });
}

/** Needs a real nats-server 2.12 or newer. */
async function checkPluginRecordWriters() {
  const fixture = await startEnabledPluginSpace();
  const { space, recordWriter } = fixture;
  const serverRecord = pluginChannelSpaceStateSubject(space);
  const clientRecord = `$KV.${channelBucket(space)}.${PLUGIN_CHANNEL_PROJECTION_KEY}`;
  const otherCard = `$KV.${channelBucket(space)}.record-writer-control`;
  const refused = (nc: NatsConnection, subject: string, body: string) =>
    jetstream(nc).publish(subject, body).then(() => false, isPublishPermissionDenied);
  const acked = (nc: NatsConnection, subject: string, body: string) =>
    jetstream(nc).publish(subject, body).then(() => true, () => false);
  let provisioner: NatsConnection | undefined;
  try {
    const served = await readPluginChannelSpaceAuthority(await jetstreamManager(recordWriter, { checkAPI: false }), space);
    const routed = await readPluginChannelRouteProjection(recordWriter, space);
    check("the fixture leaves both plugin channel records on at one epoch, read from the leader",
      served.state.enabled && routed.enabled && served.state.epoch === 1 && routed.epoch === 1, { served, routed });

    await fixture.writeAuthority({ version: 1, enabled: false, epoch: 1 });
    await jetstream(recordWriter).publish(clientRecord, JSON.stringify({ enabled: false, epoch: 1 }));
    const servedOff = await readPluginChannelSpaceAuthority(await jetstreamManager(recordWriter, { checkAPI: false }), space);
    const routedOff = await readPluginChannelRouteProjection(recordWriter, space);
    check("control: the same two leader reads say off once both records are written off",
      !servedOff.state.enabled && !routedOff.enabled && servedOff.state.epoch === 1 && routedOff.epoch === 1, { servedOff, routedOff });

    // These two acknowledged writes also switch both records back on.
    let own = 0, foreign = 0;
    if (await acked(recordWriter, serverRecord, JSON.stringify(served.state))) own++;
    if (await acked(recordWriter, clientRecord, JSON.stringify(routed))) own++;
    for (const subject of [otherCard, `$KV.${recordsBucket(space)}.record-writer-control`])
      if (await refused(recordWriter, subject, "{}")) foreign++;
    check("the fixture's record writer is acknowledged on its 2 records and refused 1 other key in each bucket",
      own === 2 && foreign === 2, { own, foreign });

    provisioner = await connectShippedProvisioner(fixture);
    const jsm = await jetstreamManager(provisioner);
    const last = async (stream: string) => (await jsm.streams.info(stream)).state.last_seq;
    // The provisioner writes no key of the records bucket, so its second control is a read-ACL key.
    const writes = [
      { stream: `KV_${channelBucket(space)}`, record: clientRecord, value: { enabled: false, epoch: 2 }, control: otherCard },
      { stream: `KV_${recordsBucket(space)}`, record: serverRecord, value: { version: 1, enabled: false, epoch: 2 },
        control: `$KV.${aclBucket(space)}.record-writer-control` },
    ];
    let refusals = 0, acknowledgements = 0;
    const moved: number[] = [];
    for (const { stream, record, value, control } of writes) {
      const before = await last(stream);
      if (await refused(provisioner, record, JSON.stringify(value))) refusals++;
      moved.push(await last(stream) - before);
      if (await acked(provisioner, control, "{}")) acknowledgements++;
    }
    check("a shipped provisioner is refused both plugin channel records, which do not move, and acknowledged on 2 other keys",
      refusals === 2 && acknowledgements === 2 && moved.length === 2 && moved.every((n) => n === 0),
      { refusals, acknowledgements, moved });
  } finally {
    await provisioner?.close();
    await fixture.close();
  }
}

async function checkLateDeliveryAuthority() {
  const fixture = await startEnabledPluginSpace();
  const { channel, endpoint, mintAgent, space } = fixture;
  try {
    await fixture.writeAuthority({ version: 1, enabled: true, epoch: "invalid" });
    const daemon = await fixture.startDelivery();
    const state = (daemon as unknown as { conn: ConnectionState }).conn;
    const wire = state.nc!;
    const cid = wire.info!.client_id;
    let transportChanges = 0;
    daemon.on("transport", () => { transportChanges++; });
    const absent = await state.jsm!.consumers.info(pluginChannelStream(space), PLUGIN_FANOUT_DURABLE)
      .then(() => false, (error) => isConsumerNotFound(error));
    const sender = await mintAgent({ post: [channel] });
    const target = await mintAgent({ read: [channel] });
    const writer = endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "late-authority-writer" } });
    const reader = endpoint({ creds: target.creds, lifecycleUid: target.lifecycleUid, channels: [],
      watchPresence: false, card: { kind: "agent", name: "late-authority-target" } });
    const pointers: unknown[] = [];
    reader.on("message", (msg, delivery) => {
      const pointer = messageData(msg, PLUGIN_MENTION_POINTER_KEY);
      if (pointer !== undefined) pointers.push(pointer);
      delivery.ack();
    });
    await Promise.all([writer.start(), reader.start()]);
    if (!(await until(() => daemon.getRoster().some(({ card }) => card.name === "late-authority-target"))))
      throw new Error("late authority fixture never saw its mention target");
    const post = await writer.multicast("mention retained before authority is readable", { channel, mentions: ["late-authority-target"] });
    const seq = await reader.channelFrontier(channel);
    await wait(10_000);
    const unavailable = state.pluginChannelEpoch === undefined && pointers.length === 0;
    await fixture.writeAuthority({ version: 1, enabled: true, epoch: 1 });
    const recovered = await until(() => pointers.length !== 0);
    check("authority readable ten seconds after startup binds EXT and sends the pending pointer on the original native wire",
      absent && unavailable && recovered && state.pluginChannelEpoch === 1 && state.nc === wire && wire.info?.client_id === cid &&
      transportChanges === 0 && JSON.stringify(pointers) === JSON.stringify([{ channel, message: post.id, seq }]),
      { absent, unavailable, pointers, transportChanges, epoch: state.pluginChannelEpoch });
  } finally { await fixture.close(); }
}

async function checkHistoryDuringDaemonRouteRead(daemon: CotalEndpoint, reader: CotalEndpoint, channel: string, id: string, records: string,
  publishWhileBlocked: () => Promise<boolean>) {
  const { conn, history } = daemon as unknown as { conn: ConnectionState; history: EndpointHistory };
  const wire = conn.nc!;
  const cid = wire.info!.client_id;
  const read = history.channelHistory;
  const request = wire.request;
  let releasePage!: () => void, releaseAuthority!: () => void;
  const pageGate = new Promise<void>((resolve) => { releasePage = resolve; });
  const authorityGate = new Promise<void>((resolve) => { releaseAuthority = resolve; });
  let hasPage = false, hasAuthority = false, ready = false;
  const onTransport = (event: { connected: boolean }) => { if (event.connected) ready = true; };
  daemon.on("transport", onTransport);
  history.channelHistory = async (...args) => {
    const page = await read.apply(history, args);
    if (args[0] === channel) { hasPage = true; await pageGate; }
    return page;
  };
  wire.request = async (...args) => {
    const reply = await request.apply(wire, args);
    if (args[0] === `$JS.API.STREAM.MSG.GET.${records}`) { hasAuthority = true; await authorityGate; }
    return reply;
  };
  try {
    const result = reader.readHistory(channel).then((page) => page.items.some((item) => item.id === id), (error: Error) => error.message);
    if (!(await until(() => hasPage))) throw new Error("legacy history fixture did not complete the broker pull");
    await wire.reconnect();
    if (!(await until(() => hasAuthority))) throw new Error("legacy history fixture did not hold the native authority read");
    releasePage();
    const matched = await Promise.race([result, wait(1_500).then(() => "waiting for plugin authority")]);
    check("known-off reserved CHAT readHistory returns the retained page while native authority validation is blocked",
      matched === true && !ready && conn.nc === wire && wire.info?.client_id !== cid && conn.pluginChannelEpoch === 0,
      { matched, ready, cid, current: wire.info?.client_id });
    check("known-off reserved CHAT fans out during native authority validation without a deferred delivery",
      await publishWhileBlocked() && !ready);
  } finally {
    history.channelHistory = read;
    wire.request = request;
    releasePage();
    releaseAuthority();
    await until(() => ready || wire.isClosed());
    daemon.off("transport", onTransport);
  }
}

async function checkKnownOffDeliveryAuthority(space: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>,
  provisioner: CotalEndpoint, daemon: CotalEndpoint) {
  const chat = "authority-chat", reserved = `${PLUGIN_CHANNEL_ROOT}.notes`;
  const readerId = newIdentity(), readerUid = mintLifecycleUid(), writerId = newIdentity(), writerUid = mintLifecycleUid();
  const reader = new CotalEndpoint({ space, servers: SERVERS, lifecycleUid: readerUid,
    creds: await provisionAgent(provisioner, auth, readerId, { lifecycleUid: readerUid, allowSubscribe: [chat, reserved] }),
    channels: [], registerPresence: false, watchPresence: false, card: { name: "authority-reader", kind: "agent" } });
  const writer = new CotalEndpoint({ space, servers: SERVERS, lifecycleUid: writerUid,
    creds: await mintCreds(auth, writerId, "agent", { lifecycleUid: writerUid, allowPublish: [chat, reserved] }),
    channels: [], consume: false, registerPresence: false, watchPresence: false, card: { name: "authority-writer", kind: "agent" } });
  const authorityWriter = await openSigned(SERVERS, auth, "authority_record_writer", {
    pub: { allow: [pluginChannelSpaceStateSubject(space)] }, sub: { allow: ["_INBOX_authority_record_writer.>"] },
  });
  const warnings: Error[] = [];
  const recordWarning = (error: Error) => { warnings.push(error); };
  const refused = (error: unknown) => error instanceof Error && error.message === "readHistory: plugin channel authority is unavailable";
  const records = `KV_${recordsBucket(space)}`;
  const subject = pluginChannelSpaceStateSubject(space);
  const publish = (body: string, marker?: ReturnType<typeof headers>) => jetstream(authorityWriter).publish(subject, body,
    { expect: { streamName: records }, ...(marker ? { headers: marker } : {}) });
  const received = new Map<string, number>();
  let replacement: CotalEndpoint | undefined;
  reader.on("error", () => {});
  writer.on("error", () => {});
  reader.on("message", (msg, delivery) => {
    if (delivery.durable) received.set(msg.id, (received.get(msg.id) ?? 0) + 1);
    delivery.ack();
  });

  const startDaemon = async () => {
    const next = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "delivery"),
      channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name: "authority-delivery", kind: "endpoint" } });
    replacement = next;
    next.on("error", () => {});
    next.on("warning", recordWarning);
    await next.start();
    await next.startPlane3((owner, uid) => next.aclForOwner(owner, uid), { readPluginChannelAuthority: true });
    return (next as unknown as { conn: ConnectionState }).conn;
  };
  const chatWorks = async (phase: string) => {
    const msg = await writer.multicast(phase, { channel: chat });
    return await until(() => received.has(msg.id)) && (await reader.readHistory(chat)).items.some(({ id }) => id === msg.id);
  };
  try {
    await Promise.all([reader.start(), writer.start()]);
    const legacy = await writer.multicast("reserved authority control", { channel: reserved });
    if (!(await reader.durableJoinChannel(chat)).durable || !(await reader.readHistory(reserved)).items.some(({ id }) => id === legacy.id))
      throw new Error("known-off authority fixture did not establish CHAT membership and legacy reserved history");
    await reader.durableJoinChannel(reserved);
    await checkHistoryDuringDaemonRouteRead(daemon, reader, reserved, legacy.id, records, async () => {
      const start = performance.now();
      const post = await writer.multicast("ordinary reserved CHAT during a held revalidation", { channel: reserved });
      return await until(() => received.has(post.id), 18) && performance.now() - start < 1_000;
    });

    // The same native wire rereads a real broker tombstone, not a mocked API failure.
    const state = (daemon as unknown as { conn: ConnectionState }).conn;
    const wire = state.nc!;
    let ready = 0;
    const onTransport = ({ connected }: { connected: boolean }) => { if (connected && state.nc === wire) ready++; };
    daemon.on("transport", onTransport);
    daemon.on("warning", recordWarning);
    try {
      const tombstone = headers();
      tombstone.set("KV-Operation", "DEL");
      await publish("", tombstone);
      await wire.reconnect();
      const recovered = await until(() => ready === 1 || wire.isClosed());
      check("native unreadable authority preserves CHAT on the same wire but withholds reserved history", recovered && ready === 1 &&
        state.nc === wire && !wire.isClosed() && state.pluginChannelEpoch === undefined && !state.pluginChannelsEnabled &&
        warnings.some(({ message }) => message === "plugin channel authority unavailable; continuing CHAT delivery: invalid plugin channel space authority record or deletion marker") &&
        await reader.readHistory(reserved).then(() => false, refused) && await chatWorks("CHAT after unreadable authority on native reconnect"), warnings);
      const retry = await reader.durableJoinChannel(reserved).then(() => undefined, (error: unknown) => (error as Error).message);
      check("withheld legacy durableJoin names a transient unavailable channel instead of an ACL refusal",
        retry === `durableJoin: channel "${reserved}" is not available yet. Retry the join.`, retry);

      const fanout = await writer.multicast("reserved CHAT post made while the mode is unknown", { channel: reserved });
      const queued = { ...fanout, id: `${fanout.id}-already-in-inbox` };
      const durable = (daemon as unknown as { durableBackstop: EndpointDurableBackstop }).durableBackstop;
      await durable.publishDinbox(reader.ref().id, readerUid, { msg: queued, channel: reserved, seq: 0, reason: "live-mention", generation: 0 });
      // Flush normal CHAT through both shared consumers while the two reserved units are pending.
      // A single wait spans a delayed NAK on each rail before we make the record readable.
      const unaffected = await chatWorks("ordinary CHAT passes deferred reserved work");
      await wait(1_100);
      const withheld = !received.has(fanout.id) && !received.has(queued.id);
      await publish(JSON.stringify({ version: 1, enabled: false, epoch: 0 }));
      const delivered = await until(() => received.has(fanout.id) && received.has(queued.id));
      await wait(1_100);
      check("reserved CHAT fan-out and its queued inbox copy are each delivered once after off authority returns",
        unaffected && withheld && delivered && ready === 1 && state.nc === wire && state.pluginChannelEpoch === 0 &&
        received.get(fanout.id) === 1 && received.get(queued.id) === 1,
        { unaffected, withheld, delivered, ready, fanout: received.get(fanout.id), queued: received.get(queued.id) });
    } finally {
      daemon.off("transport", onTransport);
      daemon.off("warning", recordWarning);
    }
    await daemon.stop();

    warnings.length = 0;
    await publish(JSON.stringify({ version: 1, enabled: false, epoch: "invalid" }));
    const malformed = await startDaemon();
    check("malformed off authority arms CHAT but does not admit reserved history", malformed.pluginChannelEpoch === undefined &&
      !malformed.pluginChannelsEnabled && warnings.some(({ message }) =>
        message === "plugin channel authority unavailable; continuing CHAT delivery: invalid or unsupported plugin channel space state") &&
      await reader.readHistory(reserved).then(() => false, refused) && await chatWorks("CHAT after malformed authority on boot"), warnings);
    await replacement?.stop();

    warnings.length = 0;
    const teardown = await connect({ servers: SERVERS, ...standaloneConnectOpts({
      creds: await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid() }), tls: false }) });
    try {
      if (!(await (await jetstreamManager(teardown)).streams.delete(records))) throw new Error("fixture did not delete the records stream");
    } finally { await teardown.close(); }
    const missing = await startDaemon();
    check("broker-confirmed missing records is known-off and preserves both ordinary and reserved CHAT", missing.pluginChannelEpoch === 0 &&
      !missing.pluginChannelsEnabled && warnings.length === 0 &&
      (await reader.readHistory(reserved)).items.some(({ id }) => id === legacy.id) && await chatWorks("CHAT after missing records on boot"), warnings);
  } finally {
    await Promise.allSettled([replacement?.stop(), reader.stop(), writer.stop(), authorityWriter.close()]);
  }
}

const space = `delivery-reconnect-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }) + `
http: "127.0.0.1:${MON}"
`);
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

let mgr: CotalEndpoint | undefined, daemon: CotalEndpoint | undefined, agent: CotalEndpoint | undefined, observer: CotalEndpoint | undefined, sup: CotalEndpoint | undefined;
try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`auth nats-server did not come up on ${PORT}`);
  const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: mgrCreds });

  mgr = new CotalEndpoint({ space, servers: SERVERS, creds: mgrCreds, channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "prov", role: "manager", kind: "endpoint" } });
  mgr.on("error", () => {}); await mgr.start();

  daemon = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: true, registerPresence: false, card: { name: "delivery", role: "delivery", kind: "endpoint" } });
  daemon.on("error", () => {}); await daemon.start();
  await daemon.startPlane3((owner, lifecycleUid) => daemon!.aclForOwner(owner, lifecycleUid), { readPluginChannelAuthority: true });
  const daemonState = (daemon as unknown as { conn: ConnectionState }).conn;
  const initialDaemonWire = daemonState.nc!;
  check("scoped delivery credential reads absent authority before Plane-3 starts",
    daemonState.pluginChannelEpoch === 0 && !daemonState.pluginChannelsEnabled);
  let nativeReady = 0;
  daemon.on("transport", (event) => { if (event.connected && daemonState.nc === initialDaemonWire) nativeReady++; });
  const request = initialDaemonWire.request;
  const authorityApi = `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`;
  let leaderReplyHeld = false;
  let releaseLeaderReply!: () => void;
  const leaderReply = new Promise<void>((resolve) => { releaseLeaderReply = resolve; });
  initialDaemonWire.request = async (...args: Parameters<NatsConnection["request"]>) => {
    if (args[0] !== authorityApi) return request.apply(initialDaemonWire, args);
    try { return await request.apply(initialDaemonWire, args); }
    finally { leaderReplyHeld = true; await leaderReply; }
  };
  try {
    await initialDaemonWire.reconnect();
    for (let i = 0; i < 100 && !leaderReplyHeld && !initialDaemonWire.isClosed(); i++) await wait(50);
    check("native delivery readiness waits for the current wire's records leader reply", leaderReplyHeld && nativeReady === 0);
  } finally {
    initialDaemonWire.request = request;
    releaseLeaderReply();
  }
  for (let i = 0; i < 100 && nativeReady === 0 && !initialDaemonWire.isClosed(); i++) await wait(50);
  check("same authority admits the same native delivery connection after reconnect",
    nativeReady === 1 && daemonState.nc === initialDaemonWire && daemonState.pluginChannelEpoch === 0);

  // The dashboard/observer is the membership-feed reader in production. Use its real admin grant:
  // the delivery cred writes the feed but deliberately cannot create the ordered consumer a KV watch needs.
  observer = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "admin"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "observer", role: "observer", kind: "endpoint" } });
  observer.on("error", () => {}); await observer.start();

  const aId = newIdentity();
  const uidA = mintLifecycleUid(); // alice's one lifecycle uid (SPEC §13.1)
  const aCreds = await provisionAgent(mgr, auth, aId, { allowSubscribe: ["review", "ops"], subscribe: ["review"], lifecycleUid: uidA });
  agent = new CotalEndpoint({ space, servers: SERVERS, creds: aCreds, channels: [], consume: false, lifecycleUid: uidA, watchPresence: false, registerPresence: false, card: { id: aId.id, name: "alice", kind: "agent" } });
  agent.on("error", () => {}); await agent.start();

  // Pre-reconnect: the responder works + the daemon holds a (ready) lease (so the deliveryKv reopen is
  // exercised post-reconnect).
  const leaseRev = await daemon.acquireDeliveryLease(0);
  const readyLeaseRev = await daemon.markDeliveryLeaseReady(0, leaseRev);
  const pre = await agent.durableJoinChannel("review");
  check("durableJoin works before reconnect", pre.durable === true);
  const reviewGen = pre.generation ?? 0;
  await observer.readMembership(); // open the membership-feed KV on the old connection before rebuilding
  const membershipStream = `KV_${membershipBucket(space)}`;
  // PUSH-BOUND consumers only. The admin cred holds no consumer delete on this bucket (#691), so a
  // stopped or superseded watch leaves its unbound consumer to the broker's inactive threshold.
  const membershipConsumers = async (): Promise<string[]> => {
    const j = await (await fetch(`http://127.0.0.1:${MON}/jsz?consumers=true&streams=true&accounts=true`)).json() as
      { account_details?: { stream_detail?: { name: string; consumer_detail?: { name: string; push_bound?: boolean }[] }[] }[] };
    const out: string[] = [];
    for (const acc of j.account_details ?? []) for (const st of acc.stream_detail ?? [])
      if (st.name === membershipStream) for (const c of st.consumer_detail ?? []) if (c.push_bound) out.push(c.name);
    return out.sort();
  };
  let membershipChanges = 0;
  const membershipDelivered: MembershipChange[] = [];
  const membershipWatch = await observer.watchMembership((change) => { membershipChanges++; membershipDelivered.push(change); });
  await wait(200); // drain the watch's initial replay before measuring the post-reconnect write
  // #4904: the watch delivers the entries, not a bare tick, and the replay ends with one marker.
  check("the watch's initial replay ends with exactly one replayed marker", membershipDelivered.filter((c) => c.type === "replayed").length === 1, membershipDelivered);
  check("every replayed entry is marked update: false", membershipDelivered.every((c) => c.type === "replayed" || c.update === false), membershipDelivered);
  membershipChanges = 0;
  membershipDelivered.length = 0;
  const beforeMembershipConsumers = await membershipConsumers();
  check("the pre-reconnect membership watch owns exactly one live broker consumer", beforeMembershipConsumers.length === 1, beforeMembershipConsumers);
  const predecessorMembershipConsumerName = beforeMembershipConsumers[0];

  // A supervisor holding its manager liveness lease, so the lease KV handle is cached before the rebuild.
  // Its renew after the reconnect is the cell: the handle is bound to the connection, and a rebuild that
  // keeps it leaves every later renew and re-read timing out on a dead connection for good.
  sup = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "supervisor"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "sup", role: "manager", kind: "endpoint" } });
  sup.on("error", () => {}); await sup.start();
  const leaseInfo = { holder: sup.ref().id, instanceId: `iid-${randomUUID().slice(0, 8)}`, runtime: "pty", root: dir, pid: process.pid };
  const supRev = await sup.acquireManagerLease(leaseInfo);

  // Force the roles to drain + rebuild. The daemon exercises its responder/Plane-3 handles; the
  // observer exercises the cached read-only membership-feed handle that triggered #800; the
  // supervisor exercises the cached manager-lease handle.
  await Promise.all([daemon.reconnect(), observer.reconnect(), sup.reconnect()]);
  await wait(400);
  // The rearmed watch replays the bucket again before any new write: the feed is empty here, so the
  // replay is its marker alone, and it must not count as the write below arriving.
  const rearmReplay = membershipDelivered.splice(0);
  membershipChanges = 0;
  check("the rearmed watch replays the feed again: one replayed marker and nothing marked update: true", rearmReplay.filter((c) => c.type === "replayed").length === 1 && rearmReplay.every((c) => c.type === "replayed" || !c.update), rearmReplay);

  let renewedRev: number | undefined, renewErr: string | undefined;
  try { renewedRev = await sup.renewManagerLease(leaseInfo, supRev); } catch (e) { renewErr = (e as Error).message; }
  const reread = await sup.readOwnManagerLease(leaseInfo.instanceId).catch((e: Error) => e.message);
  check("the manager lease renews after reconnect (managerLeaseKv reopened on the fresh connection)", renewedRev !== undefined && renewedRev > supRev, { renewErr, supRev, renewedRev });
  check("and the manager lease reads back as its own after reconnect", typeof reread === "object" && reread?.revision === renewedRev, reread);

  // Post-reconnect, ALL ctl.delivery ops + every Plane-3 KV handle must work on the fresh connection:
  // join (aclKv read + membersKv write), list (membersKv read), leave (membersKv tombstone), and the
  // lease read (deliveryKv) — the exact set the blocker covered (responder rebind + stale KV reopen).
  let postJoin: { durable: boolean } | undefined;
  try { postJoin = await agent.durableJoinChannel("ops"); } catch (e) { console.log(`    (post-reconnect join threw: ${(e as Error).message})`); }
  check("durableJoin works after reconnect (responder + aclKv + membersKv re-bound)", postJoin?.durable === true);

  const members = await daemon.ownerMemberships(principalKey(DEV_OWNER, aId.id).key, uidA);
  check("listMemberships works after reconnect (membersKv reopened)", members.some((m) => m.channel === "review") && members.some((m) => m.channel === "ops"));

  let leftOk = false;
  try { await agent.durableLeaveChannel("review", reviewGen); leftOk = true; } catch (e) { console.log(`    (post-reconnect leave threw: ${(e as Error).message})`); }
  check("durableLeave works after reconnect (membersKv tombstone)", leftOk);

  const lease = await daemon.readDeliveryLease(0);
  check("the delivery lease is still readable after reconnect (deliveryKv reopened)", lease?.ready === true);
  let membershipReadOk = false;
  try { await observer.readMembership(); membershipReadOk = true; }
  catch (e) { console.log(`    (post-reconnect membership read threw: ${(e as Error).message})`); }
  check("the membership feed read re-opens on the fresh connection", membershipReadOk);

  const membershipRwCreds = await mintCreds(auth, newIdentity(), "membership-rw");
  const membershipNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: membershipRwCreds, tls: false }) });
  try {
    const feed = await new Kvm(membershipNc).open(membershipBucket(space));
    const probeObservedAt = Date.now();
    await feed.put("reconnect-probe", JSON.stringify({ live: ["ops"], durable: [], observedAt: probeObservedAt }));
    for (let i = 0; i < 20 && membershipChanges === 0; i++) await wait(50);
    check("the membership feed watch stays live across reconnect", membershipChanges > 0, { membershipChanges });
    // The write is delivered as a decoded member record; a heartbeat write arrives as its `asOf`, and
    // a delete as a member change with no record — the shapes a caller needs to keep its snapshot
    // current without re-reading the bucket (#4904).
    const probeChange = membershipDelivered.find((c) => c.type === "member" && c.id === "reconnect-probe");
    check("the post-reconnect write is delivered as a decoded member change", probeChange?.type === "member" && probeChange.operation === "PUT" && probeChange.update && probeChange.member?.observedAt === probeObservedAt && probeChange.member.live[0] === "ops" && probeChange.revision > 0, membershipDelivered);
    const seen = membershipDelivered.length;
    const heartbeatAt = Date.now();
    await feed.put(MEMBERSHIP_FEED_KEY, JSON.stringify({ observedAt: heartbeatAt }));
    await feed.delete("reconnect-probe");
    const later = () => membershipDelivered.slice(seen);
    const deletion = () => later().find((c) => c.type === "member" && c.id === "reconnect-probe");
    for (let i = 0; i < 40 && !deletion(); i++) await wait(50);
    const heartbeat = later().find((c) => c.type === "heartbeat");
    check("a heartbeat write is delivered as the feed's asOf, not as a member", heartbeat?.type === "heartbeat" && heartbeat.asOf === heartbeatAt && heartbeat.update, later());
    const deleted = deletion();
    check("a deleted member is delivered as a member change with no record", deleted?.type === "member" && deleted.operation === "DEL" && deleted.member === undefined && deleted.update === true, later());
  } finally {
    await membershipNc.drain();
  }
  const afterMembershipConsumers = await membershipConsumers();
  const successorMembershipConsumerName = afterMembershipConsumers.find((n) => n !== predecessorMembershipConsumerName);
  check("reconnect creates exactly one successor membership consumer", afterMembershipConsumers.length === 1 && successorMembershipConsumerName !== undefined, { predecessorMembershipConsumerName, afterMembershipConsumers });
  check("reconnect leaves no bound predecessor membership consumer", !afterMembershipConsumers.includes(predecessorMembershipConsumerName), { predecessorMembershipConsumerName, afterMembershipConsumers });
  await membershipWatch.stop();
  for (let i = 0; i < 20 && (await membershipConsumers()).length !== 0; i++) await wait(50);
  check("stopping the membership watch unbinds its broker consumer", (await membershipConsumers()).length === 0, await membershipConsumers());

  // Invoke the public stop while its broker consumer is live, then terminal-close that epoch.
  // Read-only cleanup must settle and unbind without attempting an ungranted delete on either epoch.
  const raceNc = (observer as unknown as { conn: { nc: import("@nats-io/transport-node").NatsConnection } }).conn.nc;
  const raceFeed = await new Kvm(raceNc).open(membershipBucket(space));
  const raceBucket = raceFeed as unknown as { js: { consumers: { getPushConsumer: (...a: unknown[]) => Promise<import("@nats-io/jetstream").PushConsumer> } } };
  const raceGet = raceBucket.js.consumers.getPushConsumer.bind(raceBucket.js.consumers);
  let raceConsumer: import("@nats-io/jetstream").PushConsumer | undefined;
  raceBucket.js.consumers.getPushConsumer = async (...args: unknown[]) => {
    raceConsumer = await raceGet(...args);
    return raceConsumer;
  };
  (observer as unknown as { conn: { membershipFeedKv: unknown } }).conn.membershipFeedKv = raceFeed;
  const raceHandle = await observer.watchMembership(() => {});
  // The broker marks the consumer push-bound only once it sees the subscribe, which can trail the watch.
  for (let i = 0; i < 20 && (await membershipConsumers()).length !== 1; i++) await wait(50);
  const raceConsumers = await membershipConsumers();
  check("the public stop/close race starts with one membership consumer", raceConsumers.length === 1 && raceConsumer !== undefined, raceConsumers);
  if (!raceConsumer) throw new Error("public stop/close race did not capture broker consumer creation");
  const raceDelete = raceConsumer.delete;
  let raceDeleteCalls = 0;
  raceConsumer.delete = function () { raceDeleteCalls++; return raceDelete.call(this); };
  const raceDeletePrefix = `$JS.API.CONSUMER.DELETE.${membershipStream}.`;
  const ncPrototype = Object.getPrototypeOf(raceNc) as typeof raceNc;
  const ncRequest = ncPrototype.request;
  const raceRequest = raceNc.request;
  let raceDeleteRequests = 0;
  // Existing connections already bind request; the prototype observes the fresh connection too.
  raceNc.request = function (this: typeof raceNc, ...args: Parameters<typeof raceRequest>) {
    if (args[0].startsWith(raceDeletePrefix)) raceDeleteRequests++;
    return raceRequest.apply(this, args);
  };
  ncPrototype.request = function (this: typeof raceNc, ...args: Parameters<typeof ncRequest>) {
    if (args[0].startsWith(raceDeletePrefix)) raceDeleteRequests++;
    return ncRequest.apply(this, args);
  };
  try {
    const raceStop = raceHandle.stop();
    void raceStop.catch(() => {});
    const raceHealed = reconnected(observer).then(() => true);
    void raceNc.close();
    await raceNc.closed();
    const raceStopSettled = await Promise.race([raceStop.then(() => true, () => false), wait(5000).then(() => false)]);
    // Observe fresh-epoch requests before restoring the spies or starting another watch.
    const raceReconnected = await Promise.race([raceHealed, wait(5000).then(() => false)]);
    for (let i = 0; i < 40 && (await membershipConsumers()).length !== 0; i++) await wait(50);
    check("public stop concurrent with terminal close resolves without ungranted deletes", raceStopSettled && raceReconnected && raceDeleteCalls === 0 && raceDeleteRequests === 0 && (await membershipConsumers()).length === 0, { raceStopSettled, raceReconnected, raceDeleteCalls, raceDeleteRequests, consumers: await membershipConsumers() });
  } finally {
    raceConsumer.delete = raceDelete;
    raceNc.request = raceRequest;
    ncPrototype.request = ncRequest;
  }

  const shutdownWatch = await observer.watchMembership(() => {});
  await wait(200);
  const shutdownConsumer = await membershipConsumers();
  check("the shutdown-order control starts with one membership consumer", shutdownConsumer.length === 1, shutdownConsumer);
  await shutdownWatch.stop();
  await observer.stop();
  for (let i = 0; i < 20 && (await membershipConsumers()).length !== 0; i++) await wait(50);
  check("awaited watch stop before endpoint stop unbinds the broker consumer", (await membershipConsumers()).length === 0, await membershipConsumers());

  // Permanent endpoint shutdown has no future cleanup epoch. If the broker connection is already
  // terminal, an outstanding public stop must not hang the process waiting for an impossible rebuild.
  observer = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "admin"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "observer-broker-down", role: "observer", kind: "endpoint" } });
  observer.on("error", () => {}); await observer.start();
  const brokerDownWatch = await observer.watchMembership(() => {});
  await (observer as unknown as { conn: { nc: import("@nats-io/transport-node").NatsConnection } }).conn.nc.close();
  const brokerDownStop = brokerDownWatch.stop();
  void brokerDownStop.catch(() => {});
  const endpointStopped = await Promise.race([observer.stop().then(() => true), wait(2000).then(() => false)]);
  const brokerDownWatchStopped = await Promise.race([brokerDownStop.then(() => true, () => false), wait(1000).then(() => false)]);
  check("endpoint shutdown while broker is down settles the public membership stop", endpointStopped && brokerDownWatchStopped, { endpointStopped, brokerDownWatchStopped });
  // This terminal boundary leaves broker expiry to retire the unreachable consumer, which the bound-only
  // census no longer counts, so later cells grade their own ownership rather than this exception.
  for (let i = 0; i < 20 && (await membershipConsumers()).length !== 0; i++) await wait(50);
  check("the broker-down shutdown exception is isolated before later lifecycle cells", (await membershipConsumers()).length === 0, await membershipConsumers());

  // Restart a fresh observer for the terminal-close arm: endpoint stop is permanent by contract.
  observer = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "admin"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "observer-2", role: "observer", kind: "endpoint" } });
  observer.on("error", () => {}); await observer.start();

  // Terminal self-heal starts after the old connection closes. The read-only predecessor becomes
  // unbound for native inactivity reclamation; the fresh connection must own one successor watch.
  let terminalChanges = 0;
  const terminalWatch = await observer.watchMembership(() => { terminalChanges++; });
  await wait(200);
  terminalChanges = 0;
  const terminalBefore = await membershipConsumers();
  check("the terminal-close control starts with one membership consumer", terminalBefore.length === 1, terminalBefore);
  const healed = reconnected(observer);
  await (observer as unknown as { conn: { nc: import("@nats-io/transport-node").NatsConnection } }).conn.nc.close();
  await Promise.race([healed, wait(5000)]);
  await wait(200);
  const terminalAfter = await membershipConsumers();
  check("terminal self-heal creates one successor and leaves no bound closed-epoch predecessor", terminalAfter.length === 1 && !terminalAfter.some((n) => terminalBefore.includes(n)), { terminalBefore, terminalAfter });
  const terminalNc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: membershipRwCreds, tls: false }) });
  try {
    const feed = await new Kvm(terminalNc).open(membershipBucket(space));
    await feed.put("terminal-reconnect-probe", JSON.stringify({ live: [], durable: [], observedAt: Date.now() }));
    for (let i = 0; i < 20 && terminalChanges === 0; i++) await wait(50);
  } finally { await terminalNc.drain(); }
  check("the membership watch stays live after terminal self-heal", terminalChanges > 0, { terminalChanges });

  // A transient failed arm leaves a rejected promise in the per-watch queue. A later rebuild must
  // reset that rejection before appending cleanup/rearm work, or this watch is poisoned forever.
  const terminalIntent = [...(observer as unknown as { conn: { membershipFeedWatches: Set<{ arm: Promise<void> }> } }).conn.membershipFeedWatches][0];
  terminalIntent.arm = Promise.reject(new Error("transient membership arm failure"));
  void terminalIntent.arm.catch(() => {}); // handled, but intentionally still the rejected queue value
  let recoveredFromRejectedArm = false;
  try { await observer.reconnect(); recoveredFromRejectedArm = true; } catch { /* cell below names it */ }
  check("a later rebuild recovers a membership watch after a transient arm rejection", recoveredFromRejectedArm);

  // A watch iterator closed under a live connection must reach the caller through onClosed,
  // not just the generic endpoint error event.
  const closedReasons: string[] = [];
  const watchesBeforeClosedCell = new Set([...(observer as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { stop(): void } }> } }).conn.membershipFeedWatches]);
  const closedWatch = await observer.watchMembership(() => {}, (err) => { closedReasons.push(err.message); });
  await wait(200);
  const closedWatchIntent = [...(observer as unknown as { conn: { membershipFeedWatches: Set<{ iter?: { stop(): void } }> } }).conn.membershipFeedWatches]
    .find((w) => !watchesBeforeClosedCell.has(w));
  closedWatchIntent?.iter?.stop();
  for (let i = 0; i < 40 && closedReasons.length === 0; i++) await wait(50);
  check("a watch iterator closed under a live connection reaches the caller's closed callback", JSON.stringify(closedReasons) === JSON.stringify(["membership watch closed"]), closedReasons);
  await closedWatch.stop();

  await terminalWatch.stop();

  const durable = dlvDurable(DEV_OWNER, aId.id, uidA);
  const probeDlvBind = async () => {
    const errors: Error[] = [];
    const warnings: Error[] = [];
    let messages = 0;
    const probe = new CotalEndpoint({ space, servers: SERVERS, creds: aCreds, channels: [], lifecycleUid: uidA, watchPresence: false, registerPresence: false, card: { id: aId.id, name: "alice-bind-probe", kind: "agent" } });
    probe.on("error", (e) => errors.push(e));
    probe.on("warning", (e) => warnings.push(e));
    probe.on("message", () => { messages++; });
    let startError: Error | undefined;
    try { await probe.start(); await wait(100); }
    catch (e) { startError = e as Error; }
    finally { try { await probe.stop(); } catch { /* isolate probe cleanup from the named bind cells */ } }
    return { errors, warnings, messages, startError };
  };

  const quiet = await probeDlvBind();
  check("a quiet delivery durable binds while the plane holds a ready lease without raising a warning", quiet.startError === undefined && quiet.errors.length === 0 && quiet.warnings.length === 0, quiet);
  check("the ready-lease control delivers no message on a genuinely quiet plane", quiet.messages === 0, quiet);

  await daemon.releaseDeliveryLease(0, readyLeaseRev);
  const missingLease = await probeDlvBind();
  const missingLeaseWarning = missingLease.warnings[0];
  check("a delivery durable binds and warns when the plane has no ready delivery lease", missingLease.startError === undefined && missingLease.errors.length === 0 && missingLease.warnings.length === 1, missingLease);
  check("the missing-lease warning names the durable, space, condition, and reconnect repair", missingLeaseWarning?.message.includes(durable) === true && missingLeaseWarning.message.includes(space) && missingLeaseWarning.message.includes("no ready delivery lease") && missingLeaseWarning.message.includes("reconnect against it"), missingLeaseWarning?.message);
  check("the warned missing-lease bind delivers no message", missingLease.messages === 0, missingLease);

  const notReadyRev = await daemon.acquireDeliveryLease(0);
  const notReadyLease = await probeDlvBind();
  const notReadyWarning = notReadyLease.warnings[0];
  check("a delivery durable binds and warns when the delivery lease is not ready", notReadyLease.startError === undefined && notReadyLease.errors.length === 0 && notReadyLease.warnings.length === 1, notReadyLease);
  check("the not-ready warning names the durable, space, condition, and reconnect repair", notReadyWarning?.message.includes(durable) === true && notReadyWarning.message.includes(space) && notReadyWarning.message.includes("no ready delivery lease") && notReadyWarning.message.includes("reconnect against it"), notReadyWarning?.message);
  check("the warned not-ready bind delivers no message", notReadyLease.messages === 0, notReadyLease);
  await daemon.releaseDeliveryLease(0, notReadyRev);

  await checkOpenBrokerShutdown(dir, space);
  await checkPluginProjection(space, auth, mgrCreds, aCreds, uidA,
    await mintCreds(auth, newIdentity(), "observer"), await mintCreds(auth, newIdentity(), "probe"));
  await checkKnownOffDeliveryAuthority(space, auth, mgr, daemon);
  await checkEnabledPluginDelivery();
  await checkEnabledPluginRecovery();
  await checkEnabledPluginNativeRecovery();
  await checkPluginJoinReplay(check);
  await checkPluginFirstFanout(check);
  await checkEnabledUnreadableAuthority(check);
  await checkOffOnlyDeliveryCredential();
  await checkConflictingPluginFanout();
  await checkPluginRecordWriters();
  await checkLateDeliveryAuthority();
  // Last: this one owns a broker of its own, and a throw inside it would otherwise end the run
  // before the cells below it, which reads as a shorter suite instead of a failure.
  await checkUnsettledDurableBookkeeping(dir, space);

  console.log(`\nDELIVERY-RECONNECT SMOKE ${fail === 0 ? "OK ✅" : "FAILED ❌"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ scenario threw:", (e as Error).message);
  process.exitCode = 1;
} finally {
  try { await agent?.stop(); } catch { /* ignore */ }
  try { await observer?.stop(); } catch { /* ignore */ }
  try { await daemon?.stop(); } catch { /* ignore */ }
  try { await sup?.stop(); } catch { /* ignore */ }
  try { await mgr?.stop(); } catch { /* ignore */ }
  srv.kill("SIGKILL");
  await awaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
