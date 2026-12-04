/** Run with pnpm exec tsx packages/core/smoke/initial-dm-batch-cluster.smoke.ts. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { CotalEndpoint, DEV_OWNER, dmDurable, dmStream, mintLifecycleUid, type CotalMessage, type Delivery } from "../src/index.js";
import { dmDurableConfig, spaceMessageStreamConfigs } from "../src/streams.js";

const { check, finish } = createSuite();
const root = await mkdtemp(join(tmpdir(), SMOKE_BROKER_TOKEN));
const brokers: ChildProcess[] = [];
const releases: Array<() => void> = [];
const endpoints: CotalEndpoint[] = [];
let nc: NatsConnection | undefined;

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
  const held = Promise.withResolvers<Delivery>();
  old.once("message", (_message, delivery) => held.resolve(delivery));
  await sender.unicastAttributed(old.ref().id, "held during sleep");
  const heldDelivery = await withDeadline(held.promise, 5_000, "old endpoint receiving the held DM");
  assert.ok(heldDelivery?.durable);
  await old.stop({ beforeClose: () => heldDelivery.nak() });
  await sender.unicastAttributed(old.ref().id, "first while asleep");
  await sender.unicastAttributed(old.ref().id, "second while asleep");
  const counts = await jsm.consumers.info(stream, durable);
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
    const unreturned = Promise.withResolvers<boolean>();
    // The first listener acknowledges the initial batch only. Leave this later DM unacknowledged
    // to model a copy the old process couldn't hand back.
    waking.removeAllListeners("message");
    waking.once("message", () => unreturned.resolve(true));
    await sender.unicastAttributed(old.ref().id, "ack wait still running");
    assert.ok(await withDeadline(unreturned.promise, 5_000, "old endpoint receiving the unreturned DM"));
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
  }
} finally {
  await Promise.allSettled(endpoints.map((endpoint) => endpoint.stop()));
  await nc?.close();
  await Promise.all(brokers.map((broker) => killAndAwaitExit(broker)));
  for (const release of releases) release();
  await rm(root, { recursive: true, force: true });
}
finish();
