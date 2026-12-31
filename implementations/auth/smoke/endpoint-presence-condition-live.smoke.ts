import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isReachable, presenceBucket } from "@cotal-ai/core";
import { awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { openEndpointPresenceCondition } from "../src/endpoint-presence-condition.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const space = "presence-condition", bucket = presenceBucket(space);
const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", dir, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
let nc: NatsConnection | undefined;

const fenceAt = 10_000;
const gateHolder = "local.current", ledgerHolder = "local.old";
const window = { condition: "presence-window" };
const oldCredential = { condition: "old-publisher", credential: "old-serve-credential" };
const cardHold = { condition: "endpoint-card", principal: ledgerHolder };
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const card = (id: string, kind: "agent" | "endpoint") => encode({ card: { id, kind, name: "synthetic display name" }, status: "idle", ts: fenceAt });

async function checkNativeExpiry(kv: Awaited<ReturnType<Kvm["open"]>>, streams: Awaited<ReturnType<typeof jetstreamManager>>["streams"]) {
  const holder = "local.expiring";
  await kv.put(holder, card(holder, "endpoint"));
  const read = openEndpointPresenceCondition({ space, streams, fenceAt: Date.now(),
    readEvidence: async () => ({ gates: [{ principal: holder }], credentials: [], oldPublishers: [] }) });
  assert.deepEqual(await read(), [{ condition: "endpoint-card", principal: holder }, window], "RB23: a live card blocks the first native read");
  const expiresBy = performance.now() + 10_000;
  while (await kv.get(holder) && performance.now() < expiresBy) await delay(50);
  assert.equal(await kv.get(holder), null, "RB23: the native bucket expires the card without a reader write");
  assert.deepEqual(await read(), [window], "RB23: native expiry begins a fresh clean observation window");
  await delay(6_001);
  assert.deepEqual(await read(), [], "RB23: repeated native reads stay clean for a full TTL");
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  nc = await connect({ servers });
  const jsm = await jetstreamManager(nc);
  const kv = await new Kvm(nc).create(bucket, { ttl: 6000 });
  const endpointCard = card(ledgerHolder, "endpoint");
  await kv.put(ledgerHolder, endpointCard);
  assert.deepEqual((await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${ledgerHolder}` }))?.data, endpointCard,
    "synthetic presence bucket is readable and contains a serving holder card");
  assert.equal(await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${gateHolder}` }), null,
    "an absent key in a readable bucket reports no message");

  let time = fenceAt, wallOffset = 0, verifiedEndAt: number | null = null, readable = true;
  const clock = () => ({ unixMs: time + wallOffset, monotonicMs: time });
  const readEvidence = async () => {
    if (!readable) throw new Error("fixture evidence unavailable");
    return { gates: [{ principal: gateHolder }], credentials: [{ holderPrincipal: ledgerHolder }],
      oldPublishers: [{ credential: oldCredential.credential, verifiedEndAt }] };
  };
  const open = () => openEndpointPresenceCondition({ space, streams: jsm.streams, fenceAt, readEvidence, clock });
  const read = open();
  assert.deepEqual(await read(), [oldCredential, cardHold, window], "RB19: list the old credential and its card");
  time += 12_000;
  assert.deepEqual(await read(), [oldCredential, cardHold, window], "RB19: repeated reads cannot turn an unverified cut into completion");
  assert.deepEqual(await open()(), [oldCredential, cardHold, window], "RB19: a new reader still names the old credential");

  verifiedEndAt = time;
  assert.deepEqual(await read(), [cardHold, window], "RB23: a holder in the credential ledger is checked even when it differs from the gate holder");
  await kv.delete(ledgerHolder);
  await kv.put(gateHolder, card(gateHolder, "agent"));
  await kv.put("local.unrelated", card("local.unrelated", "endpoint"));
  assert.deepEqual(await read(), [window], "RB23: a delete marker, an agent card, and an unrelated endpoint card do not block the window");
  time += 5_999;
  assert.deepEqual(await read(), [window], "RB23: 5999 ms after verified eviction is still pending");
  wallOffset = 60_000;
  assert.deepEqual(await read(), [window], "RB23: a forward wall-clock adjustment does not complete the window");
  time++;
  assert.deepEqual(await read(), [], "RB23: repeated clean reads span one full TTL from the later publisher end");

  await kv.put(gateHolder, card(gateHolder, "endpoint"));
  assert.deepEqual(await read(), [{ condition: "endpoint-card", principal: gateHolder }, window], "RB23: a reappearing gate holder card resets the window");
  await kv.delete(gateHolder);
  time += 6000;
  assert.deepEqual(await read(), [window], "RB23: elapsed time after the last dirty read is not a clean window");
  await kv.put(ledgerHolder, encode({ card: { kind: "agent" } }));
  assert.deepEqual(await read(), [{ condition: "presence-unavailable" }, window], "RB23: malformed presence cannot count as absence");
  await kv.delete(ledgerHolder);

  readable = false;
  assert.deepEqual(await read(), [{ condition: "publisher-evidence-unavailable" }], "RB19: missing cut evidence is never an empty inventory");
  time = fenceAt;
  wallOffset = 0;
  const empty = openEndpointPresenceCondition({ space, streams: jsm.streams, fenceAt, clock,
    readEvidence: async () => ({ gates: [{ principal: ledgerHolder }], credentials: [], oldPublishers: [] }) });
  assert.deepEqual(await empty(), [window], "RB23: first clean read of a verified empty publisher set starts at the fence");
  time += 6000;
  assert.deepEqual(await empty(), [], "RB23: a second clean read one TTL after the fence completes the window");

  await checkNativeExpiry(kv, jsm.streams);
  await jsm.streams.delete(`KV_${bucket}`);
  assert.deepEqual(await empty(), [{ condition: "presence-unavailable" }, window], "RB23: a missing bucket is not a missing card");
  await new Kvm(nc).create(bucket, { ttl: 30_000 });
  assert.deepEqual(await empty(), [{ condition: "presence-unavailable" }, window], "RB23: a bucket with the wrong TTL cannot prove absence");
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  await nc?.close();
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  release();
}
