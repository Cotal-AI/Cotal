/**
 * A direct message delivered before a manual reconnect is still acknowledged, and still kept by its
 * host, after it. A real MeshAgent with a short ack wait holds a message from a real sender on an
 * open JetStream broker. The agent then rebuilds its connection with `reconnect()`:
 *  - an exact drain of the copy it held reports no failed acknowledgement, and the broker does not
 *    deliver the message again once the ack wait has passed;
 *  - a host that holds the copy in flight after the reconnect keeps it, so the broker does not deliver
 *    it again for as long as the hold lasts, and the drain after the release is acknowledged;
 *  - a copy whose consumer was deleted and created again under the same name before the drain is
 *    not acknowledged: the drain reports it failed;
 *  - a copy held by an endpoint that was stopped stays unacknowledged with no error, as it always has
 *    (the drain throws nothing and the broker still counts the copy as pending);
 *  - a host that holds the copy inside the transport up edge of the reconnect, before the bind has
 *    finished, still gets it renewed once the bind has, and is not delivered it again while it holds it;
 *  - a copy a host surfaces while the reconnect has no connection is acknowledged once the bind has
 *    finished: the drain reports no failed acknowledgement and the broker does not deliver it again;
 *  - the same drain on a consumer that was deleted and created again before the rebind is never
 *    acknowledged on the new consumer: a later drain of it still reports it failed.
 *
 * Run: pnpm smoke:reconnect-held-delivery   (needs `nats-server` on PATH; local-only)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { CotalEndpoint, DEV_OWNER, dmDurable, dmStream, isReachable, mintLifecycleUid } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { MeshAgent, type InboxItem } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(read: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (read()) return true;
    await sleep(50);
  }
  return read();
}

/** Short, so a copy the broker was never told about comes back inside a cell. A held copy is renewed
 *  at half of it. */
const ACK_WAIT_MS = 6_000;

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "reconnectheld";
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const holderConfig: AgentConfig = {
  space,
  name: "Holder",
  id: "holder_held",
  servers,
  subscribe: [],
  allowSubscribe: [],
  allowPublish: [],
  kind: "agent",
  tls: false,
  lifecycleUid: mintLifecycleUid(),
  ackWaitMs: ACK_WAIT_MS,
};
const holder = new MeshAgent(holderConfig);
holder.on("error", () => {});
const incoming: InboxItem[] = [];
holder.on("incoming", (item) => incoming.push({ ...item }));

const sender = new CotalEndpoint({
  space,
  servers,
  card: { id: "sender_held", name: "Sender", kind: "agent" },
  channels: [],
  lifecycleUid: mintLifecycleUid(),
});
sender.on("error", () => {});

const arrived = (text: string) => holder.peekInbox().find((i) => i.text === text);
const announced = (text: string) => incoming.filter((i) => i.text === text).length;
let admin: NatsConnection | undefined;
const extra: MeshAgent[] = [];

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await sender.start();
  await holder.start();
  check("sender and holder connected to a private broker", holder.connected === true);

  // ── 1. an acknowledgement after the reconnect ───────────────────────────────────────────────
  console.log("[1] a copy delivered before a manual reconnect is acknowledged after it");
  const textAck = "delivered before the reconnect, drained after it";
  await sender.unicast(holder.id, textAck);
  check("1a the holder has the message before the reconnect", await until(() => arrived(textAck) !== undefined));
  const keyAck = arrived(textAck)?.recvKey ?? "";
  const reconnectAck = await holder.reconnect();
  check("1b the manual reconnect succeeds", reconnectAck.ok === true && holder.connected === true, reconnectAck);
  const drainedAck = holder.drainInboxDeliveries([keyAck]);
  check(
    "1c an exact drain of that copy reports no failed acknowledgement",
    drainedAck.items.length === 1 && (drainedAck.failedAckKeys ?? []).length === 0,
    { items: drainedAck.items.length, failedAckKeys: drainedAck.failedAckKeys },
  );
  await sleep(ACK_WAIT_MS + 1_500);
  check(
    "1d once its ack wait has passed the message is not delivered again",
    arrived(textAck) === undefined && announced(textAck) === 1,
    { announced: announced(textAck), again: arrived(textAck)?.deliveryCount },
  );

  // ── 2. a working signal after the reconnect ─────────────────────────────────────────────────
  console.log("[2] a copy a host holds in flight after a manual reconnect is kept by the broker");
  const textHold = "delivered before the reconnect, held after it";
  await sender.unicast(holder.id, textHold);
  check("2a the holder has the message before the reconnect", await until(() => arrived(textHold) !== undefined));
  const keyHold = arrived(textHold)?.recvKey ?? "";
  const reconnectHold = await holder.reconnect();
  check("2b the manual reconnect succeeds", reconnectHold.ok === true && holder.connected === true, reconnectHold);
  const held = holder.holdInFlight([keyHold]);
  check("2c the host holds the copy in flight", held === true && holder.isInFlight(keyHold), { held });
  await sleep(ACK_WAIT_MS + 3_500);
  check(
    "2d the broker does not deliver it again while it is held, past one ack wait",
    arrived(textHold)?.deliveryCount === 1 && announced(textHold) === 1,
    { announced: announced(textHold), deliveryCount: arrived(textHold)?.deliveryCount },
  );
  holder.releaseInFlight([keyHold]);
  const drainedHold = holder.drainInboxDeliveries([keyHold]);
  check(
    "2e once released it drains with its acknowledgement accepted",
    drainedHold.items.length === 1 && (drainedHold.failedAckKeys ?? []).length === 0,
    { items: drainedHold.items.length, failedAckKeys: drainedHold.failedAckKeys },
  );

  // ── 3. a consumer replaced between delivery and acknowledgement ─────────────────────────────
  console.log("[3] a copy whose consumer was deleted and created again is not acknowledged");
  const replacedUid = mintLifecycleUid();
  const replacedActor = "replaced_held";
  const replaced = new MeshAgent({ ...holderConfig, name: "Replaced", id: replacedActor, lifecycleUid: replacedUid });
  replaced.on("error", () => {});
  extra.push(replaced);
  await replaced.start();
  const textReplaced = "delivered, then its consumer was replaced";
  await sender.unicast(replaced.id, textReplaced);
  check("3a the agent has the message", await until(() => replaced.peekInbox().some((i) => i.text === textReplaced)));
  const keyReplaced = replaced.peekInbox().find((i) => i.text === textReplaced)?.recvKey ?? "";
  admin = await connect({ servers });
  const jsm = await jetstreamManager(admin);
  const stream = dmStream(space);
  const durable = dmDurable(DEV_OWNER, replacedActor, replacedUid);
  const createdBefore = (await jsm.consumers.info(stream, durable)).created;
  await jsm.consumers.delete(stream, durable);
  const reconnectReplaced = await replaced.reconnect();
  const createdAfter = (await jsm.consumers.info(stream, durable)).created;
  check(
    "3b the consumer was created again under the same name before the rebind read it",
    reconnectReplaced.ok === true && createdAfter !== createdBefore,
    { createdBefore, createdAfter, reconnect: reconnectReplaced },
  );
  const drainedReplaced = replaced.drainInboxDeliveries([keyReplaced]);
  check(
    "3c the acknowledgement of the old copy is refused when the creation time changed before the rebind read it",
    (drainedReplaced.failedAckKeys ?? []).includes(keyReplaced),
    { failedAckKeys: drainedReplaced.failedAckKeys },
  );

  // ── 4. an endpoint stopped for good ─────────────────────────────────────────────────────────
  console.log("[4] a copy held by an endpoint that was stopped stays unacknowledged, with no error");
  const stoppedUid = mintLifecycleUid();
  const stopped = new MeshAgent({ ...holderConfig, name: "Stopped", id: "stopped_held", lifecycleUid: stoppedUid });
  stopped.on("error", () => {});
  extra.push(stopped);
  await stopped.start();
  const textStopped = "delivered, then the endpoint was stopped";
  await sender.unicast(stopped.id, textStopped);
  check("4a the agent has the message", await until(() => stopped.peekInbox().some((i) => i.text === textStopped)));
  const keyStopped = stopped.peekInbox().find((i) => i.text === textStopped)?.recvKey ?? "";
  await stopped.stop();
  let drainStopped: { items: unknown[]; failedAckKeys?: string[] } | undefined;
  let drainStoppedError: unknown;
  try { drainStopped = stopped.drainInboxDeliveries([keyStopped]); } catch (e) { drainStoppedError = e; }
  const pendingStopped = (await jsm.consumers.info(stream, dmDurable(DEV_OWNER, "stopped_held", stoppedUid))).num_ack_pending;
  check(
    "4b after the stop the drain returns the held copy and throws nothing, and the broker still counts it as unacknowledged",
    drainStoppedError === undefined && keyStopped !== "" && drainStopped?.items.length === 1 &&
      (drainStopped?.failedAckKeys ?? []).length === 0 && pendingStopped === 1,
    { error: String(drainStoppedError), key: keyStopped, items: drainStopped?.items.length, failedAckKeys: drainStopped?.failedAckKeys, pendingStopped },
  );

  // ── 5. a host that holds the copy at the link's up edge ─────────────────────────────────────
  console.log("[5] a host that holds a copy inside the transport up edge of a manual reconnect keeps it");
  const edge = new MeshAgent({ ...holderConfig, name: "Edge", id: "edge_held", lifecycleUid: mintLifecycleUid() });
  edge.on("error", () => {});
  extra.push(edge);
  const edgeIncoming: InboxItem[] = [];
  edge.on("incoming", (item) => edgeIncoming.push({ ...item }));
  await edge.start();
  const textEdge = "delivered, then held at the up edge of the reconnect";
  await sender.unicast(edge.id, textEdge);
  check("5a the agent has the message", await until(() => edge.peekInbox().some((i) => i.text === textEdge)));
  const keyEdge = edge.peekInbox().find((i) => i.text === textEdge)?.recvKey ?? "";
  let heldAtEdge: boolean | undefined;
  edge.on("transport", (e) => { if (e.connected && heldAtEdge === undefined) heldAtEdge = edge.holdInFlight([keyEdge]); });
  const reconnectEdge = await edge.reconnect();
  check("5b the reconnect succeeds and the host held the copy inside the up edge", reconnectEdge.ok === true && heldAtEdge === true, { reconnect: reconnectEdge, heldAtEdge });
  await sleep(ACK_WAIT_MS + 3_500);
  const againEdge = edge.peekInbox().find((i) => i.text === textEdge);
  check(
    "5c the copy is renewed after the bind and not delivered again while held",
    againEdge?.deliveryCount === 1 && edgeIncoming.filter((i) => i.text === textEdge).length === 1,
    { deliveryCount: againEdge?.deliveryCount, announced: edgeIncoming.filter((i) => i.text === textEdge).length },
  );
  edge.releaseInFlight([keyEdge]);
  const drainedEdge = edge.drainInboxDeliveries([keyEdge]);
  check(
    "5d once released it is shown once and its acknowledgement is accepted",
    drainedEdge.items.length === 1 && (drainedEdge.failedAckKeys ?? []).length === 0,
    { items: drainedEdge.items.length, failedAckKeys: drainedEdge.failedAckKeys },
  );

  // ── 6. an acknowledgement made while the reconnect has no connection ────────────────────────
  console.log("[6] a copy surfaced while the reconnect has no connection is acknowledged once it is bound");
  const gap = new MeshAgent({ ...holderConfig, name: "Gap", id: "gap_held", lifecycleUid: mintLifecycleUid() });
  gap.on("error", () => {});
  extra.push(gap);
  const gapIncoming: InboxItem[] = [];
  gap.on("incoming", (item) => gapIncoming.push({ ...item }));
  await gap.start();
  const textGap = "delivered, then surfaced while the reconnect had no connection";
  await sender.unicast(gap.id, textGap);
  check("6a the agent has the message", await until(() => gap.peekInbox().some((i) => i.text === textGap)));
  const keyGap = gap.peekInbox().find((i) => i.text === textGap)?.recvKey ?? "";
  let drainedGap: { items: unknown[]; failedAckKeys?: string[] } | undefined;
  const drainInGap = (e: { connected: boolean }) => { if (!e.connected && drainedGap === undefined) drainedGap = gap.drainInboxDeliveries([keyGap]); };
  gap.on("transport", drainInGap);
  const reconnectGap = await gap.reconnect();
  gap.off("transport", drainInGap);
  check(
    "6b the drain inside the outage returned the copy and reported no failed acknowledgement",
    reconnectGap.ok === true && drainedGap?.items.length === 1 && (drainedGap.failedAckKeys ?? []).length === 0,
    { reconnect: reconnectGap, items: drainedGap?.items.length, failedAckKeys: drainedGap?.failedAckKeys },
  );
  await sleep(ACK_WAIT_MS + 1_500);
  check(
    "6c once its ack wait has passed the message is not delivered again",
    !gap.peekInbox().some((i) => i.text === textGap) && gapIncoming.filter((i) => i.text === textGap).length === 1,
    { announced: gapIncoming.filter((i) => i.text === textGap).length },
  );

  // ── 7. the same, on a consumer replaced before the rebind ───────────────────────────────────
  console.log("[7] a copy surfaced in the outage is not acknowledged on a consumer created again before the rebind");
  const swapUid = mintLifecycleUid();
  const swap = new MeshAgent({ ...holderConfig, name: "Swap", id: "swap_held", lifecycleUid: swapUid });
  swap.on("error", () => {});
  extra.push(swap);
  await swap.start();
  const textSwap = "delivered, surfaced in the outage, and its consumer was replaced";
  await sender.unicast(swap.id, textSwap);
  check("7a the agent has the message", await until(() => swap.peekInbox().some((i) => i.text === textSwap)));
  const keySwap = swap.peekInbox().find((i) => i.text === textSwap)?.recvKey ?? "";
  admin ??= await connect({ servers });
  const jsmSwap = await jetstreamManager(admin);
  const durableSwap = dmDurable(DEV_OWNER, "swap_held", swapUid);
  const createdSwap = (await jsmSwap.consumers.info(dmStream(space), durableSwap)).created;
  await jsmSwap.consumers.delete(dmStream(space), durableSwap);
  let drainedSwap: { items: unknown[] } | undefined;
  const drainSwap = (e: { connected: boolean }) => { if (!e.connected && drainedSwap === undefined) drainedSwap = swap.drainInboxDeliveries([keySwap]); };
  swap.on("transport", drainSwap);
  const reconnectSwap = await swap.reconnect();
  swap.off("transport", drainSwap);
  const recreatedSwap = (await jsmSwap.consumers.info(dmStream(space), durableSwap)).created;
  check(
    "7b the drain inside the outage returned the copy and the consumer was created again",
    reconnectSwap.ok === true && drainedSwap?.items.length === 1 && recreatedSwap !== createdSwap,
    { reconnect: reconnectSwap, items: drainedSwap?.items.length, createdSwap, recreatedSwap },
  );
  const laterSwap = swap.drainInboxDeliveries([keySwap]);
  check(
    "7c after the bind a drain of that copy still reports it failed, so it was never marked handled",
    (laterSwap.failedAckKeys ?? []).includes(keySwap),
    { later: laterSwap },
  );
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  await admin?.close().catch(() => {});
  for (const agent of extra) await agent.stop().catch(() => {});
  await holder.stop().catch(() => {});
  await sender.stop().catch(() => {});
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  finish();
}
