import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, JetStreamApiError } from "@nats-io/jetstream";
import { createSpaceAuth, mintCreds, serverConfig } from "../src/provision.js";
import { newIdentity } from "../src/identity.js";
import { clearSpaceHistory, setupSpaceStreams, standaloneConnectOpts } from "../src/streams.js";
import { CotalEndpoint, isReachable } from "../src/endpoint.js";
import { EVENT_PAYLOAD_STOP_META_KEY, eventPayloadStream, eventPayloadSubject } from "../src/event-payloads.js";
import { chatSubject, mintLifecycleUid, unicastSubject } from "../src/subjects.js";
import { freePort, teardownOnSignal, SMOKE_BROKER_TOKEN } from "@cotal-ai/smoke-kit";

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}payload-grants-`));
const space = "payloadgrant";
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
const maxFileStore = 4 * 1024 * 1024;
writeFileSync(join(root, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(root, "js"), maxFileStore }));
const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-c", join(root, "server.conf")], { stdio: "ignore" });
const release = teardownOnSignal(broker);
const connections: Awaited<ReturnType<typeof connect>>[] = [];

async function checkPayloadRecovery(writer: CotalEndpoint, observer: CotalEndpoint, jsm: Awaited<ReturnType<typeof jetstreamManager>>, js: ReturnType<typeof jetstream>, owner: string): Promise<void> {
  const stream = eventPayloadStream(space);
  const subject = eventPayloadSubject(space, owner, "long");
  const chunk = "p".repeat(256 * 1024);
  for (let n = 0; (await jsm.getAccountInfo()).storage <= maxFileStore; n++) {
    assert.ok(n <= 16, "payloads reach the test broker's file cap");
    await js.publish(subject, chunk);
  }
  const before = (await jsm.streams.info(stream)).state;
  const reason = () => observer.getRoster().find(row => row.card.id === `${owner}.long`)?.card.meta?.[EVENT_PAYLOAD_STOP_META_KEY];
  const send = (seq: number) => writer.publishEventPayload({ id: "capacity-probe", parts: [{ kind: "text", text: "capacity probe" }], expectedLastSubjectSeq: seq });
  await assert.rejects(send(before.last_seq), (e: unknown) => e instanceof JetStreamApiError && e.code === 10023);
  await waitForReason("broker-storage");
  const purger = await mintCreds(auth, newIdentity(), "purger");
  const purgeConnection = await connect({ servers, ...standaloneConnectOpts({ creds: purger, tls: false }), reconnect: false });
  try { await assert.rejects(purgeConnection.request(`$JS.API.STREAM.MSG.GET.${stream}`), /permission/i); }
  finally { await purgeConnection.close(); }
  const result = await clearSpaceHistory({ servers, space, creds: purger, includePayloads: true });
  assert.equal(result.payloads, before.messages);
  assert.equal(result.dm, undefined, "DMs are not in a default clear");
  assert.equal((await jsm.streams.info(stream)).state.bytes, 0);
  await js.publish(chatSubject(space, owner, "long", "general"), "chat after purge");
  await js.publish(unicastSubject(space, owner, "reader", owner, "long"), "DM after purge");
  await assert.rejects(send(before.last_seq), (e: unknown) => e instanceof JetStreamApiError && e.code === 10071);
  await waitForReason("sequence");
  await send(0);
  await waitForReason(undefined);
  console.log("PASS scoped purge frees the shared store; old expectations still fail and fresh payload writes succeed");

  async function waitForReason(expected: string | undefined): Promise<void> {
    const signal = AbortSignal.timeout(5000);
    while (reason() !== expected) await once(observer, "roster", { signal });
  }
}
try {
  for (let n = 0; !(await isReachable(servers)); n++) { if (n > 100) throw Error("broker readiness"); await new Promise(r => setTimeout(r, 25)); }
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa", foreign = "u_bbbbbbbbbbbbbbbbbbbbbbbbbb";
  const subject = eventPayloadSubject(space, owner, "seat");
  const native = async (who: string, actor: string, read: string[], eventPayloads = true) => {
    const creds = await mintCreds(auth, newIdentity(), "agent", { principal: { owner: who, actor }, lifecycleUid: mintLifecycleUid(), allowSubscribe: read, allowPublish: ["general"], eventPayloads });
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
    connections.push(nc);
    return nc;
  };
  const writer = await native(owner, "seat", []);
  const own = await native(owner, "reader", []);
  const broad = await native(foreign, "broad", [">"]);
  const explicit = await native(foreign, "explicit", [`events.${owner}.seat`]);
  const a = own.subscribe(subject), b = broad.subscribe(subject), c = explicit.subscribe(subject);
  const denied: unknown[] = [];
  void (async () => { for await (const s of broad.status()) if (s.type === "error") denied.push(s); })();
  await Promise.all([own.flush(), broad.flush(), explicit.flush()]);
  writer.publish(subject, new TextEncoder().encode("payload-grant-probe"));
  await writer.flush();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(a.getReceived(), 1);
  assert.equal(b.getReceived(), 0);
  assert.equal(c.getReceived(), 1);
  assert.ok(denied.length > 0);
  const withheld = await native(owner, "withheld", [], false);
  const withheldErrors: unknown[] = [];
  void (async () => { for await (const s of withheld.status()) if (s.type === "error") withheldErrors.push(s); })();
  const withheldSubject = eventPayloadSubject(space, owner, "withheld");
  const withheldTap = own.subscribe(withheldSubject);
  await own.flush();
  withheld.publish(withheldSubject, new TextEncoder().encode("must-not-publish"));
  await withheld.flush();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(withheldTap.getReceived(), 0);
  assert.ok(withheldErrors.length > 0);
  console.log("PASS real minted broker grants: own owner reads, wildcard foreign denied, explicit foreign reads, withheld publisher denied");
  const observerCreds = await mintCreds(auth, newIdentity(), "observer", { principal: { owner, actor: "observer" } });
  const observer = new CotalEndpoint({ space, servers, creds: observerCreds, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "observer", kind: "endpoint" } });
  writer.publish(subject, new TextEncoder().encode(JSON.stringify({ id: "history-probe", space, ts: Date.now(), from: { id: `${owner}.seat`, name: "seat" }, parts: [{ kind: "text", text: "history-payload-canary" }] })));
  await writer.flush();
  const ids = Array.from({ length: 1001 }, (_, i) => `frame-${i}`);
  const longUid = mintLifecycleUid();
  const longPrincipal = { owner, actor: "long" };
  const longCreds = await mintCreds(auth, newIdentity(), "agent", { principal: longPrincipal, lifecycleUid: longUid, allowSubscribe: [] });
  const longWriter = new CotalEndpoint({ space, servers, creds: longCreds, lifecycleUid: longUid, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "long", kind: "endpoint", ...longPrincipal } });
  try {
    await longWriter.start();
    let expected = 0;
    for (const id of ids) {
      const { ack } = await longWriter.publishEventPayload({ id, parts: [{ kind: "text", text: id }], expectedLastSubjectSeq: expected });
      expected = ack.seq;
    }
  } finally { await longWriter.stop(); }
  try {
    await observer.start();
    const rows = await observer.eventPayloadHistory(owner, "seat", { limit: 10, signal: AbortSignal.timeout(5000) });
    assert.ok(rows.some(row => row.id === "history-probe"), "owner observer reads retained payload using scoped consumer create");
    console.log("PASS real observer retained payload history");
    const longRows = await observer.eventPayloadHistory(owner, "long", { limit: ids.length, signal: AbortSignal.timeout(15_000) });
    assert.deepEqual(longRows.map(row => row.id), ids, "the first payload frame survives more than 1,000 acknowledged writes");
    console.log("PASS all 1,001 payload frames retained and read in order");
  } finally { await observer.stop(); }
  const participantUid = mintLifecycleUid();
  const participant = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "agent", { principal: { owner, actor: "reader" }, lifecycleUid: participantUid, allowSubscribe: [] }), lifecycleUid: participantUid, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "reader", kind: "endpoint" } });
  try {
    await participant.start();
    const rows = await participant.eventPayloadHistory(owner, "seat", { limit: 10, signal: AbortSignal.timeout(5000) });
    assert.ok(rows.some(row => row.id === "history-probe"), "a participant reads its own owner's retained payload history");
    console.log("PASS participant retained payload history");
  } finally { await participant.stop(); }
  const foreignObserver = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "observer", { principal: { owner: foreign, actor: "observer" } }), channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "foreign-observer", kind: "endpoint" } });
  try {
    await foreignObserver.start();
    await assert.rejects(foreignObserver.eventPayloadHistory(owner, "seat", { limit: 10, signal: AbortSignal.timeout(5000) }), /permission/i);
    console.log("PASS foreign observer retained payload history denied");
  } finally { await foreignObserver.stop(); }
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  const provisioner = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
  connections.push(provisioner);
  const watcher = new CotalEndpoint({ space, servers, creds: observerCreds, channels: [], consume: false, registerPresence: false, watchChannels: false, card: { name: "observer", kind: "endpoint" } });
  try {
    await watcher.start();
    const publisher = new CotalEndpoint({ space, servers, creds: longCreds, lifecycleUid: longUid, channels: [], consume: false, watchPresence: false, watchChannels: false, card: { name: "long", kind: "endpoint", ...longPrincipal } });
    try {
      await publisher.start();
      await watcher.waitForPresenceSnapshot();
      await checkPayloadRecovery(publisher, watcher, await jetstreamManager(provisioner), jetstream(await native(owner, "long", [])), owner);
    } finally { await publisher.stop(); }
  } finally { await watcher.stop(); }
} finally {
  await Promise.all(connections.map(c => c.close()));
  broker.kill("SIGTERM"); await once(broker, "exit"); release();
}
