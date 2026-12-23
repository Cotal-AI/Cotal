/** Plugin history reads advance only through rows the client received from the transient consumer. */
import { randomUUID } from "node:crypto";
import { connect as connectSocket, createServer, type AddressInfo, type Socket } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { jetstream, type ConsumerMessages, type FetchOptions } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { CotalEndpoint, CotalMessage, MessageMeta } from "../src/index.js";
import type { ConnectionState } from "../src/endpoint-connection-state.js";
import type { EndpointConsumers } from "../src/endpoint-consumers.js";
import { pluginChannelStream, pluginChannelSubject } from "../src/plugin-channel-route.js";
import { setHistoryLimit } from "../src/streams.js";
import { openChannelRegistry, writeChannelDefaults } from "../src/channels.js";
import { startEnabledPluginSpace } from "./fixtures/enabled-plugin-space.js";

type Position = { seq: number; epoch: number | undefined };
type Internals = {
  conn: ConnectionState;
  consumers: EndpointConsumers;
};
type Received = { seq: number; historical: boolean };
type ConsumerView = { pluginHistoryFrontiers: Map<string, Position> };

const HISTORY_LIMIT = { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1000 } as const;
const textOf = (message: CotalMessage): string => message.parts
  .filter((part): part is { kind: "text"; text: string } => part.kind === "text")
  .map(({ text }) => text).join(" ");
const internal = (endpoint: CotalEndpoint): Internals => endpoint as unknown as Internals;
const consumerView = (endpoint: CotalEndpoint): ConsumerView => internal(endpoint).consumers as unknown as ConsumerView;
const position = (endpoint: CotalEndpoint, channel: string): number | undefined =>
  consumerView(endpoint).pluginHistoryFrontiers.get(channel)?.seq;
const until = async (condition: () => boolean, attempts = 240): Promise<boolean> => {
  for (let i = 0; i < attempts; i++) {
    if (condition()) return true;
    await wait(25);
  }
  return false;
};
const untilRecovery = (condition: () => boolean): Promise<boolean> => until(condition, 800);

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  ✗ FAIL: ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

interface LossProxy {
  servers: string;
  arm(marker: string, onDrop?: () => void): void;
  disarm(): void;
  block(): void;
  unblock(): void;
  cut(): void;
  dropped(): number;
  close(): Promise<void>;
}

function framePayloadLength(line: string): number | undefined {
  const fields = line.trim().split(/\s+/);
  return fields[0] === "MSG" || fields[0] === "HMSG" ? Number(fields.at(-1)) : undefined;
}

async function openLossProxy(upstreamServers: string): Promise<LossProxy> {
  const upstreamPort = Number(new URL(upstreamServers).port);
  const clients = new Set<Socket>();
  const upstreams = new Set<Socket>();
  const pending = new Set<Socket>();
  const state = { buffer: Buffer.alloc(0), marker: undefined as Buffer | undefined,
    onDrop: undefined as (() => void) | undefined, dropped: 0 };
  let blocked = false;
  const forward = (client: Socket): void => {
    if (client.destroyed) return;
    const upstream = connectSocket(upstreamPort, "127.0.0.1");
    upstreams.add(upstream);
    client.on("data", (data) => upstream.write(data));
    upstream.on("data", (chunk) => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      while (state.buffer.length) {
        const lineEnd = state.buffer.indexOf("\r\n");
        if (lineEnd < 0) return;
        const line = state.buffer.subarray(0, lineEnd + 2);
        const payload = framePayloadLength(line.toString("utf8"));
        const length = payload === undefined ? line.length : line.length + payload + 2;
        if (state.buffer.length < length) return;
        const frame = state.buffer.subarray(0, length);
        state.buffer = state.buffer.subarray(length);
        if (payload !== undefined && state.marker && frame.includes(state.marker) && state.dropped === 0) {
          state.dropped++;
          state.onDrop?.();
        } else if (!client.destroyed) client.write(frame);
      }
    });
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => { upstreams.delete(upstream); client.destroy(); });
    client.on("close", () => upstream.destroy());
  };
  const server = createServer((client) => {
    clients.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => { clients.delete(client); pending.delete(client); });
    if (blocked) pending.add(client); else forward(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    servers: `nats://127.0.0.1:${address.port}`,
    arm: (marker, onDrop) => { state.marker = Buffer.from(marker); state.onDrop = onDrop; state.dropped = 0; },
    disarm: () => { state.marker = undefined; state.onDrop = undefined; state.dropped = 0; },
    block: () => { blocked = true; },
    unblock: () => { blocked = false; for (const client of pending) forward(client); pending.clear(); },
    cut: () => { for (const socket of [...clients, ...upstreams]) socket.destroy(); },
    dropped: () => state.dropped,
    close: async () => {
      for (const socket of [...clients, ...upstreams]) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function sendFive(writer: CotalEndpoint, channel: string) {
  const rows: Array<{ id: string; seq: number }> = [];
  for (let i = 1; i <= 5; i++) {
    const sent = await writer.multicastWithAck(`retained ${i}`, { channel });
    rows.push({ id: sent.msg.id, seq: sent.seq });
  }
  return rows;
}

function capture(endpoint: CotalEndpoint, channel: string, rows: ReadonlyMap<string, number>): Received[] {
  const received: Received[] = [];
  endpoint.on("message", (message, delivery, meta: MessageMeta) => {
    if (message.channel === channel) {
      const seq = rows.get(message.id);
      if (seq !== undefined) received.push({ seq, historical: meta.historical });
    }
    delivery.ack();
  });
  return received;
}

function traceStores(endpoint: CotalEndpoint, received: Received[]) {
  const frontiers = consumerView(endpoint).pluginHistoryFrontiers;
  const set = frontiers.set.bind(frontiers);
  const stores: Array<{ seq: number; received: number }> = [];
  frontiers.set = (channel: string, value: Position) => {
    stores.push({ seq: value.seq, received: received.length });
    return set(channel, value);
  };
  return { stores, restore: () => { Reflect.deleteProperty(frontiers, "set"); } };
}

async function interruptedJoin(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  const proxy = await openLossProxy(fixture.servers);
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "join-writer" } });
    await writer.start();
    const rows = await sendFive(writer, fixture.channel);
    const byId = new Map(rows.map(({ id, seq }) => [id, seq]));
    let wire!: NatsConnection;
    let reconnect: Promise<void> | undefined;
    const reader = fixture.endpoint({ servers: proxy.servers, creds: recipient.creds, lifecycleUid: recipient.lifecycleUid,
      channels: [fixture.channel], registerPresence: false, watchPresence: false,
      card: { kind: "agent", name: "join-reader" }, onConnection: (connection) => { wire = connection; } });
    const received = capture(reader, fixture.channel, byId);
    const stores = traceStores(reader, received);
    proxy.arm(rows[2]!.id, () => { reconnect = wire.reconnect(); });
    try {
      await reader.start();
      await reconnect;
      const complete = await until(() => received.length === 5 && position(reader, fixture.channel) === 5);
      check("an interrupted first replay is completed on the same reconnect", complete && proxy.dropped() === 1 &&
        received.map(({ seq }) => seq).join(",") === "1,2,3,4,5" && received.every(({ historical }) => historical),
      { received, position: position(reader, fixture.channel), dropped: proxy.dropped() });
      check("the first replay stores its frontier only after every retained row was surfaced",
        stores.stores.some(({ seq, received: count }) => seq === 5 && count === 5) &&
        stores.stores.every(({ seq, received: count }) => seq !== 5 || count === 5), stores.stores);
    } finally { stores.restore(); }
  } finally { await proxy.close(); await fixture.close(); }
}

async function interruptedRecovery(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  const proxy = await openLossProxy(fixture.servers);
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recovery-writer" } });
    let wire!: NatsConnection;
    const reader = fixture.endpoint({ servers: proxy.servers, creds: recipient.creds, lifecycleUid: recipient.lifecycleUid,
      channels: [fixture.channel], registerPresence: false, watchPresence: false,
      card: { kind: "agent", name: "recovery-reader" }, onConnection: (connection) => { wire = connection; } });
    const rowsById = new Map<string, number>();
    const received = capture(reader, fixture.channel, rowsById);
    const transports: boolean[] = [];
    reader.on("transport", ({ connected }) => transports.push(connected));
    await Promise.all([reader.start(), writer.start()]);
    transports.length = 0;
    proxy.block();
    proxy.cut();
    const disconnected = await until(() => !wire.isClosed() && !internal(reader).conn.nativeBound);
    const rows = await sendFive(writer, fixture.channel);
    for (const row of rows) rowsById.set(row.id, row.seq);
    let reconnect: Promise<void> | undefined;
    proxy.arm(rows[2]!.id, () => { reconnect = wire.reconnect(); });
    proxy.unblock();
    const triggered = await until(() => reconnect !== undefined);
    if (reconnect) await reconnect;
    const reconnected = await until(() => transports.includes(true));
    const complete = await untilRecovery(() => received.length === 5 && position(reader, fixture.channel) === 5);
    check("an interrupted recovery still resumes once in order", disconnected && triggered && reconnected &&
      !wire.isClosed() && complete && proxy.dropped() === 1 && transports.includes(false) &&
      received.map(({ seq }) => seq).join(",") === "1,2,3,4,5",
    { disconnected, triggered, reconnected, transports, dropped: proxy.dropped(), closed: wire.isClosed(),
      received, position: position(reader, fixture.channel) });
  } finally { await proxy.close(); await fixture.close(); }
}

function shortenedMessages(inner: ConsumerMessages, skip: number): ConsumerMessages {
  const output = (async function* () {
    let index = 0;
    for await (const message of inner) if (index++ !== skip) yield message;
  })();
  return Object.assign(output, { close: () => inner.close(), closed: () => inner.closed(), status: () => inner.status() }) as unknown as ConsumerMessages;
}

async function incompletePositivePending(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "short-writer" } });
    await writer.start();
    await sendFive(writer, fixture.channel);
    let shortened = false;
    let fetches = 0;
    let reader!: CotalEndpoint;
    reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "short-reader" }, beforeBind: async () => {
        const api = internal(reader).conn.js!.consumers;
        const get = api.get.bind(api);
        api.get = async (...args) => {
          const consumer = await get(...args);
          if (args[0] !== pluginChannelStream(fixture.space)) return consumer;
          const fetch = consumer.fetch.bind(consumer);
          consumer.fetch = async (options?: FetchOptions) => {
            if ((options?.max_messages ?? 0) < 5 || shortened) return fetch(options);
            shortened = true;
            fetches++;
            return shortenedMessages(await fetch({ ...options, max_messages: 2 }), 0);
          };
          return consumer;
        };
      } });
    const warnings: string[] = [];
    reader.on("warning", (error) => warnings.push(error.message));
    await reader.start();
    check("a short incomplete page with messages still pending does not advance history",
      shortened && fetches === 1 && position(reader, fixture.channel) === undefined &&
      warnings.includes("plugin channel history read ended before the requested window was complete"),
    { shortened, fetches, position: position(reader, fixture.channel), warnings });
  } finally { await fixture.close(); }
}

async function legitimateRecount(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recount-writer" } });
    await writer.start();
    const rows = await sendFive(writer, fixture.channel);
    let shortened = false;
    let reader!: CotalEndpoint;
    reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recount-reader" }, beforeBind: async () => {
        const api = internal(reader).conn.js!.consumers;
        const get = api.get.bind(api);
        api.get = async (...args) => {
          const consumer = await get(...args);
          const fetch = consumer.fetch.bind(consumer);
          consumer.fetch = (options?: FetchOptions) => {
            if (args[0] !== pluginChannelStream(fixture.space) || shortened || (options?.max_messages ?? 0) < 2) return fetch(options);
            shortened = true;
            return fetch({ ...options, max_messages: 1 });
          };
          return consumer;
        };
      } });
    const received = capture(reader, fixture.channel, new Map(rows.map(({ id, seq }) => [id, seq])));
    await reader.start();
    check("a legitimate short page recounts pending rows and completes", shortened && received.length === 5 &&
      received.every(({ historical }) => historical) && position(reader, fixture.channel) === 5,
    { shortened, received, position: position(reader, fixture.channel) });
  } finally { await fixture.close(); }
}

async function emptyControl(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "empty-reader" } });
    let received = 0;
    reader.on("message", (_message, delivery) => { received++; delivery.ack(); });
    await reader.start();
    check("an empty plugin channel completes and stores its empty frontier", received === 0 && position(reader, fixture.channel) === 0,
      { received, position: position(reader, fixture.channel) });
  } finally { await fixture.close(); }
}

async function retentionShrinkControl(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "retention-writer" } });
    await writer.start();
    const rows = await sendFive(writer, fixture.channel);
    let shrunk = false;
    let reader!: CotalEndpoint;
    reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "retention-reader" }, beforeBind: async () => {
        const api = internal(reader).conn.js!.consumers;
        const get = api.get.bind(api);
        api.get = async (...args) => {
          const consumer = await get(...args);
          const fetch = consumer.fetch.bind(consumer);
          consumer.fetch = async (options?: FetchOptions) => {
            if (args[0] === pluginChannelStream(fixture.space) && !shrunk && (options?.max_messages ?? 0) > 1) {
              shrunk = true;
              await setHistoryLimit(fixture.jsm, fixture.space, "plugin-history",
                { ...HISTORY_LIMIT, perSubject: 1 }, HISTORY_LIMIT);
            }
            return fetch(options);
          };
          return consumer;
        };
      } });
    const received = capture(reader, fixture.channel, new Map(rows.map(({ id, seq }) => [id, seq])));
    await reader.start();
    check("retention shrink counts only rows the broker delivered", shrunk &&
      JSON.stringify(received) === JSON.stringify([{ seq: 5, historical: true }]) && position(reader, fixture.channel) === 5,
    { shrunk, received, position: position(reader, fixture.channel) });
  } finally { await fixture.close(); }
}

async function filteredControl(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    let wire!: NatsConnection;
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "filtered-writer" },
      onConnection: (connection) => { wire = connection; } });
    await writer.start();
    const js = jetstream(wire);
    const subject = pluginChannelSubject(fixture.space, sender.owner, sender.actor, fixture.channel);
    const publishFiltered = (text: string) => js.publish(subject, JSON.stringify({ id: randomUUID(), ts: Date.now(),
      space: fixture.space, channel: fixture.channel, from: { id: recipient.principal, name: "other" },
      parts: [{ kind: "text", text }] }));
    const seqs = [(await publishFiltered("filtered one")).seq, (await publishFiltered("filtered two")).seq];
    let shortened = false;
    let reader!: CotalEndpoint;
    reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.channel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "filtered-reader" }, beforeBind: async () => {
        const api = internal(reader).conn.js!.consumers;
        const get = api.get.bind(api);
        api.get = async (...args) => {
          const consumer = await get(...args);
          const fetch = consumer.fetch.bind(consumer);
          consumer.fetch = (options?: FetchOptions) => {
            if (args[0] !== pluginChannelStream(fixture.space) || shortened || (options?.max_messages ?? 0) < 2) return fetch(options);
            shortened = true;
            return fetch({ ...options, max_messages: 1 });
          };
          return consumer;
        };
      } });
    let received = 0;
    reader.on("message", (_message, delivery) => { received++; delivery.ack(); });
    await reader.start();
    check("a filtered short page recounts and completes the history window", shortened && received === 0 &&
      seqs.join(",") === "1,2" && position(reader, fixture.channel) === 2,
    { shortened, received, seqs, position: position(reader, fixture.channel) });
  } finally { await fixture.close(); }
}

async function replayOffControl(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  try {
    const registry = await openChannelRegistry(internal(fixture.provisioner).conn.nc!, fixture.space);
    await writeChannelDefaults(registry, { replay: false });
    const sender = await fixture.mintAgent({ post: [fixture.hiddenChannel] });
    const recipient = await fixture.mintAgent({ read: [fixture.hiddenChannel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "replay-off-writer" } });
    await writer.start();
    const sent = await writer.multicastWithAck("not replayed", { channel: fixture.hiddenChannel });
    const reader = fixture.endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [fixture.hiddenChannel],
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "replay-off-reader" } });
    let received = 0;
    reader.on("message", (_message, delivery) => { received++; delivery.ack(); });
    await reader.start();
    check("replay-off policy stores the frontier without reading history", received === 0 &&
      position(reader, fixture.hiddenChannel) === sent.seq, { received, position: position(reader, fixture.hiddenChannel) });
  } finally { await fixture.close(); }
}

async function recallControl(): Promise<void> {
  const fixture = await startEnabledPluginSpace();
  const proxy = await openLossProxy(fixture.servers);
  try {
    const sender = await fixture.mintAgent({ post: [fixture.channel] });
    const recipient = await fixture.mintAgent({ read: [fixture.channel] });
    const writer = fixture.endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
      registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recall-writer" } });
    const reader = fixture.endpoint({ servers: proxy.servers, creds: recipient.creds, lifecycleUid: recipient.lifecycleUid,
      channels: [fixture.channel], registerPresence: false, watchPresence: false,
      card: { kind: "agent", name: "recall-reader" } });
    reader.on("message", (_message, delivery) => delivery.ack());
    await Promise.all([reader.start(), writer.start()]);
    const rows = await sendFive(writer, fixture.channel);
    proxy.arm(rows[2]!.id);
    const interrupted = await reader.recallChannel(fixture.channel, 0);
    check("an interrupted recall keeps its existing unanswered result", proxy.dropped() === 1 && interrupted.dropped &&
      interrupted.unanswered && interrupted.messages.length === 0 && interrupted.seqs.length === 0, interrupted);
    proxy.disarm();
    const complete = await reader.recallChannel(fixture.channel, 0);
    check("a complete recall keeps its existing answer", !complete.dropped && !complete.unanswered &&
      complete.seqs.join(",") === "1,2,3,4,5" && complete.messages.map(textOf).join(",") ===
        "retained 1,retained 2,retained 3,retained 4,retained 5", complete);
  } finally { await proxy.close(); await fixture.close(); }
}

await interruptedJoin();
await interruptedRecovery();
await incompletePositivePending();
await legitimateRecount();
await emptyControl();
await retentionShrinkControl();
await filteredControl();
await replayOffControl();
await recallControl();

const EXPECTED = 11;
console.log(`PLUGIN HISTORY INTERRUPTED READ ${failed === 0 && passed === EXPECTED ? "OK" : "FAILED"} (${passed} passed, ${failed} failed)`);
console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
if (failed > 0 || passed !== EXPECTED) process.exitCode = 1;
