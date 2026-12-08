/** Run with pnpm smoke:initial-dm-batch-cluster. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstream, jetstreamManager, JetStreamApiError, type Consumer, type JetStreamManager } from "@nats-io/jetstream";
import { connect, type Msg, type NatsConnection } from "@nats-io/transport-node";
import { createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { CotalEndpoint, DEV_OWNER, dmDurable, dmStream, mintLifecycleUid, type CotalMessage, type Delivery } from "../src/index.js";
import { dmDurableConfig, spaceMessageStreamConfigs } from "../src/streams.js";

const { check, finish, passed, failed } = createSuite();
const root = await mkdtemp(join(tmpdir(), SMOKE_BROKER_TOKEN));
const brokers: ChildProcess[] = [];
const releases: Array<() => void> = [];
const endpoints: CotalEndpoint[] = [];
let nc: NatsConnection | undefined;

type EndpointOptions = ConstructorParameters<typeof CotalEndpoint>[0];
type BatchCase = { name: string; ready: number; held: number; stepDown?: boolean };
type SentDm = Awaited<ReturnType<CotalEndpoint["unicastAttributed"]>>;

/** Watch the endpoint's own fetch, including the status and the number of copies preceding it. */
function watchFetch(nc: NatsConnection, stream: string, durable: string, actor: string) {
  const pulls: Array<{ reply: string; batch: number }> = [];
  const replies: Array<{ subject: string; data: boolean; code: number; description?: string; messages?: string; bytes?: string }> = [];
  const requests = nc.subscribe(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${durable}`, {
    callback: (error, msg) => {
      if (!error && msg.reply) pulls.push({ reply: msg.reply, batch: msg.json<{ batch: number }>().batch });
    },
  });
  const inbox = nc.subscribe(`_INBOX_${actor}.>`, {
    callback: (error, msg) => {
      if (error) return;
      const h = msg.headers;
      // Delivery is routed to the inbox but carries the original DM subject and the consumer's ACK reply.
      const data = msg.reply?.includes(`.${stream}.${durable}.`) ?? false;
      replies.push({ subject: msg.subject, data, code: h?.code ?? 0, description: h?.description,
        messages: h?.get("Nats-Pending-Messages"), bytes: h?.get("Nats-Pending-Bytes") });
    },
  });
  return {
    read() {
      const pull = pulls[0];
      const frames = replies.filter((reply) => reply.data || reply.subject === pull?.reply);
      const status = frames.findIndex((reply) => reply.code >= 400);
      return {
        batch: pull?.batch,
        deliveredBeforeStatus: frames.slice(0, status < 0 ? undefined : status).filter((reply) => reply.data).length,
        status: frames[status],
      };
    },
    close() { requests.unsubscribe(); inbox.unsubscribe(); },
  };
}

async function postDms(sender: CotalEndpoint, recipient: string, prefix: string, count: number) {
  const copies: SentDm[] = [];
  for (let i = 0; i < count; i++) copies.push(await sender.unicastAttributed(recipient, `${prefix} ${i}`));
  return copies;
}

async function leaveAckPending(nc: NatsConnection, stream: string, durable: string, sender: CotalEndpoint,
  recipient: string, count: number) {
  const dead = await connect({ servers: nc.getServer() });
  try {
    const copies = await postDms(sender, recipient, "held", count);
    const consumer = await jetstream(dead).consumers.get(stream, durable);
    const deliveries: number[] = [];
    for await (const msg of await consumer.fetch({ max_messages: count, expires: 2_000 })) deliveries.push(msg.seq);
    assert.deepEqual(deliveries, copies.map(({ ack }) => ack.seq));
    return copies;
  } finally {
    // The dead reader disappears without an ACK or a NAK; its copies are still on their ack wait.
    await dead.close();
  }
}

async function confirmLeader(jsm: JetStreamManager, stream: string, durable: string, leader: string) {
  // The advisory can arrive before the new leader starts serving requests.
  const deadline = performance.now() + 500;
  for (;;) {
    try {
      assert.equal((await jsm.consumers.info(stream, durable)).cluster?.leader, leader);
      return;
    } catch (error) {
      if (!(error instanceof JetStreamApiError) || error.apiError().code !== 503 || performance.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

async function electBeforeFetch(nc: NatsConnection, jsm: JetStreamManager, stream: string, durable: string) {
  const previous = (await jsm.consumers.info(stream, durable)).cluster?.leader;
  assert.ok(previous);
  const election = nc.subscribe(`$JS.EVENT.ADVISORY.CONSUMER.LEADER_ELECTED.${stream}.${durable}`);
  try {
    await nc.flush();
    const result = await nc.request(`$JS.API.CONSUMER.LEADER.STEPDOWN.${stream}.${durable}`, undefined, { timeout: 1_000 });
    assert.equal(result.json<{ success: boolean }>().success, true, result.string());
    const elected = await withDeadline(election[Symbol.asyncIterator]().next(), 1_000, "consumer leader election");
    const announcement: Msg | undefined = elected?.value;
    const leader = announcement?.json<{ leader: string }>().leader;
    assert.ok(leader && leader !== previous, `expected a new consumer leader after ${previous}, got ${leader}`);
    await confirmLeader(jsm, stream, durable, leader);
    return `${previous} -> ${leader}`;
  } finally {
    election.unsubscribe();
  }
}

async function assertHeldCopies(jsm: JetStreamManager, stream: string, durable: string, held: SentDm[]) {
  const ackDeadline = performance.now() + 1_000;
  let after = await jsm.consumers.info(stream, durable);
  while (after.num_ack_pending + after.num_pending > held.length && performance.now() < ackDeadline) {
    await delay(10);
    after = await jsm.consumers.info(stream, durable);
  }
  assert.equal(after.num_ack_pending + after.num_pending, held.length);
  for (const { ack } of held) assert.equal((await jsm.streams.getMessage(stream, { seq: ack.seq }))?.seq, ack.seq);
}

async function waitForPending(jsm: JetStreamManager, stream: string, durable: string, ready: number) {
  // The publish ack can beat the consumer leader's notification of the stream commit.
  const deadline = performance.now() + 1_000;
  let info = await jsm.consumers.info(stream, durable);
  while (info.num_pending < ready && performance.now() < deadline) {
    await delay(10);
    info = await jsm.consumers.info(stream, durable);
  }
  return info;
}

async function probeWake(nc: NatsConnection, jsm: JetStreamManager, opts: EndpointOptions, sender: CotalEndpoint,
  cell: BatchCase, iteration: number) {
  const actor = `${cell.name}${iteration}`;
  const stream = dmStream(opts.space);
  const lifecycleUid = mintLifecycleUid();
  const durable = dmDurable(DEV_OWNER, actor, lifecycleUid);
  const limit = cell.ready + cell.held;
  const waking = new CotalEndpoint({ ...opts, lifecycleUid, initialDmBatch: limit, card: { ...opts.card, id: actor } });
  await jsm.consumers.add(stream, { ...dmDurableConfig(opts.space, DEV_OWNER, actor, lifecycleUid), num_replicas: 3 });
  try {
    const held = await leaveAckPending(nc, stream, durable, sender, waking.ref().id, cell.held);
    const ready = await postDms(sender, waking.ref().id, "ready", cell.ready);
    const before = await waitForPending(jsm, stream, durable, cell.ready);
    assert.equal(before.config.num_replicas, 3);
    assert.equal(before.cluster?.replicas?.length, 2);
    assert.equal(before.num_pending, cell.ready);
    assert.equal(before.num_ack_pending, cell.held);

    const received: Array<[string, number | undefined]> = [];
    waking.on("message", (msg: CotalMessage, delivery: Delivery) => {
      received.push([msg.id, delivery.redelivery?.deliveryCount]);
      delivery.ack();
    });
    const wire = watchFetch(nc, stream, durable, actor);
    let leaderChange: string | undefined;
    let restoreFetch: (() => void) | undefined;
    if (cell.stepDown) {
      const prototype: Pick<Consumer, "fetch"> = Object.getPrototypeOf(await jetstream(nc).consumers.get(stream, durable));
      const fetch = prototype.fetch;
      // Fetch entry is after the endpoint's last consumer.info(); let the new leader take the real pull.
      prototype.fetch = async function (this: Consumer, options) {
        leaderChange = await electBeforeFetch(nc, jsm, stream, durable);
        return fetch.call(this, options);
      };
      restoreFetch = () => { prototype.fetch = fetch; };
    }
    try {
      await nc.flush();
      const start = performance.now();
      let refusal: unknown;
      try { await waking.start(); } catch (error) { refusal = error; }
      const elapsed = performance.now() - start;
      const firstTurn = received.slice();
      await waking.stop({ beforeClose: () => {} });
      await nc.flush();
      const evidence = wire.read();
      try {
        if (refusal !== undefined) throw refusal;
        assert.ok(elapsed < 2_500, `start took ${elapsed.toFixed(1)} ms`);
        assert.deepEqual(firstTurn, ready.map(({ msg }) => [msg.id, 1]));
        assert.deepEqual(received, firstTurn, "a ready DM arrived again after startup");
        await assertHeldCopies(jsm, stream, durable, held);
        assert.equal(evidence.batch, limit);
        assert.equal(evidence.deliveredBeforeStatus, cell.ready);
        assert.equal(evidence.status?.code, 408);
        assert.equal(evidence.status?.messages, String(cell.held));
        assert.equal(evidence.status?.bytes, "0");
        if (cell.stepDown) assert.ok(leaderChange);
        return { elapsed, evidence, leaderChange };
      } catch (cause) {
        throw new Error(JSON.stringify({ elapsed, evidence, leaderChange }), { cause });
      }
    } finally {
      restoreFetch?.();
      wire.close();
    }
  } finally {
    await waking.stop();
    await jsm.consumers.delete(stream, durable);
  }
}

async function runBatchCase(nc: NatsConnection, jsm: JetStreamManager, opts: EndpointOptions, sender: CotalEndpoint,
  cell: BatchCase, loops: number) {
  let passed = 0;
  let slowest = 0;
  for (let iteration = 0; iteration < loops; iteration++) {
    try {
      const result = await probeWake(nc, jsm, opts, sender, cell, iteration);
      passed++;
      slowest = Math.max(slowest, result.elapsed);
      if (iteration === 0) console.log(`${cell.name} first pull: ${JSON.stringify(result)}`);
    } catch (error) {
      console.error(`${cell.name} iteration ${iteration + 1}/${loops}`, error);
    }
  }
  check(`${cell.name}: partial replicated wake in order before the deadline`, passed === loops,
    { passed, loops, slowest });
  console.log(`${cell.name}: ${passed}/${loops} passed, slowest successful start ${slowest.toFixed(1)} ms`);
}

try {
  const ports: number[] = [];
  const clusterPorts: number[] = [];
  for (let i = 0; i < 3; i++) {
    ports.push(await freePort());
    clusterPorts.push(await freePort());
  }
  const routes = clusterPorts.map((port) => `nats://127.0.0.1:${port}`);
  for (let i = 0; i < 3; i++) {
    const config = join(root, `n${i}.conf`);
    await writeFile(config, [
      `listen: 127.0.0.1:${ports[i]}`,
      `server_name: n${i}`,
      `jetstream { store_dir: "${join(root, `store${i}`)}" }`,
      `cluster { name: C3, listen: 127.0.0.1:${clusterPorts[i]}, routes: ${JSON.stringify(routes)} }`,
    ].join("\n"));
    const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-c", config], { stdio: "ignore" });
    brokers.push(broker);
    releases.push(teardownOnSignal(broker, root));
  }

  const space = "wakeprobe";
  const actor = "sleeper";
  const lifecycleUid = mintLifecycleUid();
  const stream = dmStream(space);
  const durable = dmDurable(DEV_OWNER, actor, lifecycleUid);
  const definition = spaceMessageStreamConfigs(space).find((config) => config.name === stream)!;
  const servers = `nats://127.0.0.1:${ports[0]}`;
  const deadline = Date.now() + 30_000;
  let jsm: Awaited<ReturnType<typeof jetstreamManager>>;
  for (;;) {
    try {
      nc ??= await connect({ servers: ports.map((port) => `127.0.0.1:${port}`), timeout: 500 });
      jsm = await jetstreamManager(nc, { timeout: 1_000 });
      await jsm.streams.add({ ...definition, num_replicas: 3 });
      await jsm.consumers.add(stream, { ...dmDurableConfig(space, DEV_OWNER, actor, lifecycleUid), num_replicas: 3 });
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
  const consumerInfo = await jsm.consumers.info(stream, durable);
  check("DM stream and consumer both have three replicas", (await jsm.streams.info(stream)).config.num_replicas === 3 &&
    consumerInfo.config.num_replicas === 3 && consumerInfo.cluster?.replicas?.length === 2, consumerInfo.cluster);

  const opts = { space, servers, channels: [], watchPresence: false, registerPresence: false,
    card: { id: actor, name: actor, kind: "agent" as const }, lifecycleUid };
  const old = new CotalEndpoint(opts);
  const sender = new CotalEndpoint({ ...opts, card: { ...opts.card, id: "sender", name: "sender" }, lifecycleUid: mintLifecycleUid() });
  endpoints.push(old, sender);
  await old.start().catch((cause) => { throw new Error("starting the old endpoint", { cause }); });
  await sender.start().catch((cause) => { throw new Error("starting the sender", { cause }); });
  const held = new Promise<Delivery>((resolve) => {
    old.once("message", (_message, delivery: Delivery) => resolve(delivery));
  });
  await sender.unicastAttributed(old.ref().id, "held during sleep");
  const heldDelivery = await withDeadline(held, 5_000, "old endpoint receiving the held DM");
  assert.ok(heldDelivery?.durable);
  await old.stop({ beforeClose: () => heldDelivery.nak() });
  await sender.unicastAttributed(old.ref().id, "first while asleep");
  await sender.unicastAttributed(old.ref().id, "second while asleep");
  const counts = await waitForPending(jsm, stream, durable, 2);
  check("wake begins with one ack-pending and two never-delivered DMs", counts.num_ack_pending === 1 && counts.num_pending === 2,
    { ackPending: counts.num_ack_pending, pending: counts.num_pending });

  const waking = new CotalEndpoint({ ...opts, initialDmBatch: 32 });
  endpoints.push(waking);
  const received = new Map<string, number[]>();
  waking.on("message", (message: CotalMessage, delivery: Delivery) => {
    const text = message.parts.find((part) => part.kind === "text")?.text ?? "";
    const attempts = received.get(text) ?? [];
    attempts.push(delivery.redelivery!.deliveryCount);
    received.set(text, attempts);
    delivery.ack();
  });
  let refusal: unknown;
  try { await waking.start(); } catch (error) { refusal = error; }
  check("wake connects after a partial replicated batch", refusal === undefined, refusal);
  check("wake startup sees all three DMs once, including the handed-back DM", received.size === 3 &&
    received.get("held during sleep")?.join() === "2" && received.get("first while asleep")?.join() === "1" &&
    received.get("second while asleep")?.join() === "1", Object.fromEntries(received));

  if (refusal === undefined) {
    // The first listener acknowledges the initial batch only. Leave this later DM unacknowledged
    // to model a copy the old process couldn't hand back.
    waking.removeAllListeners("message");
    const unreturned = new Promise<boolean>((resolve) => {
      waking.once("message", () => resolve(true));
    });
    await sender.unicastAttributed(old.ref().id, "ack wait still running");
    assert.ok(await withDeadline(unreturned, 5_000, "old endpoint receiving the unreturned DM"));
    await waking.stop();
    await sender.unicastAttributed(old.ref().id, "ready despite the unreturned DM");
    const beforeExpiry = Date.now();
    const short = new CotalEndpoint({ ...opts, initialDmBatch: 32 });
    endpoints.push(short);
    const texts: string[] = [];
    short.on("message", (message: CotalMessage, delivery: Delivery) => {
      texts.push(message.parts.find((part) => part.kind === "text")?.text ?? "");
      delivery.ack();
    });
    await short.start();
    const elapsed = Date.now() - beforeExpiry;
    check("wake with an overestimated backlog sees the ready DM without waiting for redelivery",
      texts.join() === "ready despite the unreturned DM" && elapsed < 5_000, { texts, elapsed });
    await short.stop();
  }

  const loops = Number(process.env.COTAL_DM_BATCH_LOOPS ?? 1);
  assert.ok(Number.isSafeInteger(loops) && loops > 0);
  const observer = await connect({ servers });
  try {
    for (const cell of [
      { name: "small", ready: 3, held: 2 },
      { name: "large", ready: 40, held: 10 },
      { name: "stepdown", ready: 3, held: 2, stepDown: true },
    ]) await runBatchCase(observer, jsm, opts, sender, cell, loops);
  } finally {
    await observer.close();
  }
} finally {
  await Promise.allSettled(endpoints.map((endpoint) => endpoint.stop()));
  await nc?.close();
  await Promise.all(brokers.map((broker) => killAndAwaitExit(broker)));
  for (const release of releases) release();
  await rm(root, { recursive: true, force: true });
}
assert.equal(passed() + failed(), 8, "initial-dm-batch-cluster check count");
finish();
