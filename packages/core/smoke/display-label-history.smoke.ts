/** Ordered label history and credential scope against a REAL JWT broker with two data accounts. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstream, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, killAndAwaitExit, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import {
  clearDisplayLabels, composeSpaceAuth, createSpaceAccountAuth, createSpaceAuth, DEV_OWNER,
  DISPLAY_LABEL_KEY_PREFIX, DISPLAY_LABEL_KIND, DISPLAY_LABEL_RESTORE_EMPTY,
  DISPLAY_LABEL_RESTORE_PREFIX, DISPLAY_LABEL_RESTORE_UNKNOWN_CUT,
  displayLabelBucket, displayLabelHistoryEnd, displayLabelStream, displayLabelStreamConfig,
  downloadStreamSnapshot, finalizeStreamRestore, initiateStreamRestore, isPublishPermissionDenied,
  isReachable, isStreamNotFound, mintCreds, mintLifecycleUid, nativeCredsAuthenticator, newIdentity, openDisplayLabelBucket,
  readDisplayLabelHistory, serverConfig, uploadStreamRestoreChunk, writeDisplayLabels,
  type DisplayLabelAuthor, type DisplayLabelPosition, type DisplayLabelRestore, type SpaceAuth,
} from "../src/index.js";
import type { DisplayLabelRecord } from "../src/display-label-record.js";
import { openPublishDenialWatch } from "../src/endpoint-publish-denial.js";
import { pickFreePort } from "./_free-port.js";
import { openSigned } from "./_snapshot-ack.js";

const A = "historya";
const B = "historyb";
const stream = displayLabelStream(A);
const prefix = `$KV.${displayLabelBucket(A)}.`;
const key = (channel: string) => `${prefix}${DISPLAY_LABEL_KEY_PREFIX}${channel}`;
const writerName = "history_fixture";
const timeout = 5_000;
const limit = 256;
const cut = "2026-01-02T03:04:05.000Z";

type Store = Awaited<ReturnType<typeof openDisplayLabelBucket>>;

function author(kind: DisplayLabelAuthor["kind"], actor: string): DisplayLabelAuthor {
  return { kind, owner: DEV_OWNER, actor, uid: mintLifecycleUid() };
}

function record(space: string, channel: string, version: number, labels: string[], audit: DisplayLabelRecord["audit"]): DisplayLabelRecord {
  return { kind: DISPLAY_LABEL_KIND, v: 1, space, channel, version, labels, audit };
}

const person = author("person", "writer");
const agent = author("agent", "worker");
const legacy = author("endpoint-caller", "legacy");
const issued = { ...agent, generation: "a".repeat(32) };

function row(space: string, channel: string, version = 1): DisplayLabelRecord {
  return record(space, channel, version, ["ready"], { operation: "add", tag: "ready", principal: person });
}

async function write(store: Store, value: DisplayLabelRecord, revision = 0): Promise<void> {
  assert.equal(await writeDisplayLabels(store, value, revision), "stored");
}

async function reader(servers: string, auth: SpaceAuth): Promise<NatsConnection> {
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "display-label-history-reader");
  return await connect({ servers, authenticator: nativeCredsAuthenticator(creds), inboxPrefix: `_INBOX_${identity.id}`, reconnect: false });
}

async function writer(servers: string, auth: SpaceAuth): Promise<NatsConnection> {
  const name = displayLabelStream(auth.space);
  return await openSigned(servers, auth, writerName, {
    pub: { allow: ["$JS.API.INFO", `$KV.${displayLabelBucket(auth.space)}.>`,
      ...["INFO", "CREATE", "UPDATE", "DELETE", "MSG.GET", "SNAPSHOT", "RESTORE"].map(verb => `$JS.API.STREAM.${verb}.${name}`),
      `$JS.SNAPSHOT.ACK.${name}.>`, `$JS.SNAPSHOT.RESTORE.${name}.>`] },
    sub: { allow: [`_INBOX_${writerName}.>`] },
  });
}

async function page(nc: NatsConnection, after?: DisplayLabelPosition, size = limit, space = A) {
  const result = await readDisplayLabelHistory(nc, space, { after, limit: size });
  assert.ok(result.state === "read", `expected a history page; got ${result.state}`);
  return result;
}

let passed = 0, failed = 0;
async function cell(name: string, check: () => Promise<void>): Promise<void> {
  try { await check(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}`, error); }
}

async function checkAbsent(historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("d. a missing label stream is absent and reads never create it", async () => {
    await assert.rejects(admin.streams.info(stream), isStreamNotFound);
    assert.equal(await displayLabelHistoryEnd(historical, A), undefined);
    assert.deepEqual(await readDisplayLabelHistory(historical, A, { limit }), { state: "absent" });
    await assert.rejects(admin.streams.info(stream), isStreamNotFound);
  });
}

async function checkOrdered(historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("a. mixed changes and both purges are ordered with broker times and recorded authors", async () => {
    const expected = [
      { channel: "triage", version: 1, operation: "add", tag: "ready", author: person },
      { channel: "ops.queue", version: 1, operation: "set", tag: "status:open", author: agent },
      { channel: "triage", version: 2, operation: "remove", tag: "ready", author: legacy },
      { channel: "ops.queue", version: 2, operation: "purge", author: person },
      { channel: "triage", version: 3, operation: "purge" },
    ];
    const times = await Promise.all(expected.map(async (_, i) => {
      const message = await admin.streams.getMessage(stream, { seq: i + 1 });
      assert.ok(message);
      return message.time.toISOString();
    }));
    const full = await page(historical);
    assert.deepEqual(full.entries, expected.map((change, i) => ({ ...change, seq: i + 1, at: times[i] })));
    assert.ok(full.entries.every(entry => "at" in entry && /\.\d{3}Z$/.test(entry.at)));
    assert.equal(full.more, false);
  });
}

async function checkPaging(historical: NatsConnection, store: Store): Promise<void> {
  const before = await displayLabelHistoryEnd(historical, A);
  const full = await page(historical);
  await cell("b. paging returns 2, 2, 1 messages, then only the append; invalid limits throw", async () => {
    const first = await page(historical, undefined, 2);
    const second = await page(historical, first.position, 2);
    const third = await page(historical, second.position, 2);
    assert.deepEqual([first, second, third].map(p => [p.entries.length, p.position.seq, p.more]),
      [[2, 2, true], [2, 4, true], [1, 5, false]]);
    assert.deepEqual([...first.entries, ...second.entries, ...third.entries], full.entries);
    await write(store, row(A, "later"));
    const next = await page(historical, third.position, 2);
    assert.deepEqual(next.entries, (await page(historical)).entries.slice(5));
    assert.equal(next.entries.length, 1);
    assert.equal(next.position.seq, 6);
    assert.equal(next.more, false);
    for (const invalid of [0, 257, 1.5])
      await assert.rejects(readDisplayLabelHistory(historical, A, { limit: invalid }), /limit.*integer/);
  });
  await cell("l. an unusable position throws, whatever store it names", async () => {
    for (const store of [full.position.store, "other"])
      for (const seq of [undefined, null, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"])
        await assert.rejects(readDisplayLabelHistory(historical, A, { after: { store, seq } as DisplayLabelPosition, limit }), /invalid history position/);
    for (const after of [null, {}, { seq: 1 }])
      await assert.rejects(readDisplayLabelHistory(historical, A, { after: after as DisplayLabelPosition, limit }), /invalid history position/);
  });
  await cell("c. the end matches a full read both before and after the append", async () => {
    const after = await displayLabelHistoryEnd(historical, A);
    assert.deepEqual(before, { position: full.position });
    assert.deepEqual(after, { position: (await page(historical)).position });
    assert.deepEqual(after, { position: { store: full.position.store, seq: full.position.seq + 1 } });
  });
}

async function checkRefusals(a: NatsConnection, b: NatsConnection): Promise<void> {
  async function refused(subject: string, payload: string) {
    const watch = openPublishDenialWatch(a, subject, error => error, "history smoke request");
    try {
      await assert.rejects(Promise.race([a.request(subject, payload, { timeout }), watch.denied, watch.closed]), isPublishPermissionDenied);
    } finally { watch.release(); }
  }

  await cell("i. the broker refuses other-space reads and own-space writes, deletes, consumers and direct gets", async () => {
    const other = displayLabelStream(B);
    const own = await page(a);
    const foreign = await page(b, undefined, limit, B);
    assert.equal(foreign.entries.length, 1);
    for (const [verb, body] of [["INFO", "{}"], ["MSG.GET", '{"seq":1}']]) {
      const subject = `$JS.API.STREAM.${verb}`;
      for (const [nc, name] of [[a, stream], [b, other]] as const) {
        const reply = (await nc.request(`${subject}.${name}`, body, { timeout })).json<{ message?: { seq: number }; config?: { name: string } }>();
        if (verb === "INFO") assert.equal(reply.config?.name, name);
        else assert.equal(reply.message?.seq, 1);
      }
      await refused(`${subject}.${other}`, body);
    }
    assert.equal(own.entries.length, 6);
    for (const [subject, body] of [
      [key("mutation"), JSON.stringify(row(A, "mutation"))],
      [`$JS.API.STREAM.PURGE.${stream}`, "{}"],
      [`$JS.API.STREAM.DELETE.${stream}`, "{}"],
      [`$JS.API.STREAM.MSG.DELETE.${stream}`, '{"seq":1}'],
      [`$JS.API.CONSUMER.CREATE.${stream}.probe`, JSON.stringify({ stream_name: stream, config: { name: "probe" } })],
      [`$JS.API.DIRECT.GET.${stream}`, '{"seq":1}'],
    ]) await refused(subject, body);
    assert.deepEqual(await page(a), own);
    assert.deepEqual(await displayLabelHistoryEnd(a, A), { position: own.position });
  });
}

async function checkRestores(nc: NatsConnection, historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("e. snapshot restore preserves broker creation time and invalidates the old cursor, including unknown and empty cuts", async () => {
    const original = await page(historical);
    const start = await page(historical, undefined, 2);
    const before = await admin.streams.info(stream);
    const chunks: Uint8Array[] = [];
    const snapshot = await downloadStreamSnapshot(nc, stream, {
      deliverSubject: `_INBOX_${writerName}.snapshot`, onChunk: chunk => { chunks.push(chunk); },
    });
    assert.ok(chunks.length > 0);
    const unchanged = await page(historical, start.position);
    assert.deepEqual(unchanged.entries, original.entries.slice(2));
    assert.deepEqual(unchanged.position, original.position);
    const canonical = displayLabelStreamConfig(A);
    const cases: { description: string; restore: DisplayLabelRestore }[] = [
      { description: `${DISPLAY_LABEL_RESTORE_PREFIX}${cut}`, restore: { restored: true, readOnly: true, history: "snapshot", cut } },
      { description: DISPLAY_LABEL_RESTORE_UNKNOWN_CUT, restore: { restored: true, readOnly: true, history: "snapshot", cut: null } },
      { description: DISPLAY_LABEL_RESTORE_EMPTY, restore: { restored: true, readOnly: true, history: "empty", cut: null } },
    ];
    for (const { description, restore } of cases) {
      assert.equal(await admin.streams.delete(stream), true);
      const empty = restore.history === "empty";
      if (empty) await openDisplayLabelBucket(nc, A, true);
      else {
        const session = await initiateStreamRestore(nc, A, stream, canonical, { ...snapshot.state });
        for (const chunk of chunks) await uploadStreamRestoreChunk(nc, session, chunk);
        await finalizeStreamRestore(nc, session);
        assert.equal((await admin.streams.info(stream)).created, before.created);
      }
      const sealed = { ...canonical, sealed: true, description };
      await admin.streams.update(stream, sealed);
      assert.deepEqual(await readDisplayLabelHistory(historical, A, { after: start.position, limit }), { state: "position-lost", restore });
      const restored = await page(historical);
      assert.deepEqual(restored.entries, empty ? [] : original.entries);
      assert.deepEqual(restored.restore, restore);
      assert.notEqual(restored.position.store, start.position.store);
      assert.deepEqual(await displayLabelHistoryEnd(historical, A), { position: restored.position, restore });
    }
  });
}

async function checkTwoCopies(nc: NatsConnection, historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("k. two restored copies of one store without a recorded cut do not share a position", async () => {
    assert.equal(await admin.streams.delete(stream), true);
    const store = await openDisplayLabelBucket(nc, A, true);
    const canonical = displayLabelStreamConfig(A);
    const copy = async () => {
      const chunks: Uint8Array[] = [];
      const snapshot = await downloadStreamSnapshot(nc, stream, {
        deliverSubject: `_INBOX_${writerName}.snapshot`, onChunk: chunk => { chunks.push(chunk); },
      });
      return { chunks, state: { ...snapshot.state } };
    };
    const putBack = async ({ chunks, state }: Awaited<ReturnType<typeof copy>>) => {
      assert.equal(await admin.streams.delete(stream), true);
      const session = await initiateStreamRestore(nc, A, stream, canonical, state);
      for (const chunk of chunks) await uploadStreamRestoreChunk(nc, session, chunk);
      await finalizeStreamRestore(nc, session);
      const sealed = { ...canonical, sealed: true, description: DISPLAY_LABEL_RESTORE_UNKNOWN_CUT };
      await admin.streams.update(stream, sealed);
      return (await admin.streams.info(stream)).created;
    };
    for (const channel of ["first", "second"]) await write(store, row(A, channel));
    const earlier = await copy();
    for (const channel of ["third", "fourth"]) await write(store, row(A, channel));
    const later = await copy();
    const restore = { restored: true, readOnly: true, history: "snapshot", cut: null } as const;

    const laterCreated = await putBack(later);
    const { position } = await page(historical, undefined, 1);
    const rest = await page(historical, position);
    assert.deepEqual(rest.entries.map(entry => "seq" in entry && entry.channel), ["second", "third", "fourth"]);
    assert.equal(await putBack(earlier), laterCreated);
    assert.deepEqual(await readDisplayLabelHistory(historical, A, { after: position, limit }), { state: "position-lost", restore });
    assert.deepEqual((await page(historical)).entries.map(entry => "seq" in entry && entry.channel), ["first", "second"]);
  });
}

async function checkRecreated(nc: NatsConnection, historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("f. cursors for another store or past the end are refused even as recreated stores grow", async () => {
    assert.equal(await admin.streams.delete(stream), true);
    const original = await openDisplayLabelBucket(nc, A, true);
    for (const channel of ["first", "second"]) await write(original, row(A, channel));
    const { position: old } = await page(historical);
    assert.deepEqual(await readDisplayLabelHistory(historical, A, { after: { ...old, seq: old.seq + 1 }, limit }), { state: "position-lost" });
    for (const count of [1, 3]) {
      assert.equal(await admin.streams.delete(stream), true);
      const replacement = await openDisplayLabelBucket(nc, A, true);
      for (let i = 1; i <= count; i++) await write(replacement, row(A, `new.${i}`));
      const current = await page(historical);
      assert.equal(current.position.seq, count);
      assert.notEqual(current.position.store, old.store);
      assert.deepEqual(await readDisplayLabelHistory(historical, A, { after: old, limit }), { state: "position-lost" });
      assert.deepEqual(await page(historical, current.position), { ...current, entries: [] });
    }
  });
}

async function checkUnreadable(nc: NatsConnection, historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("g. foreign, corrupt and KV delete records form coalesced gaps between good records", async () => {
    assert.equal(await admin.streams.delete(stream), true);
    const store = await openDisplayLabelBucket(nc, A, true);
    const js = jetstream(nc);
    await write(store, row(A, "first"));
    await js.publish(key("foreign"), JSON.stringify(row(B, "foreign")));
    await js.publish(key("corrupt"), "not JSON");
    await js.publish(`${prefix}other.marker`, JSON.stringify(row(A, "marker")));
    await js.publish(key("different"), JSON.stringify(row(A, "marker")));
    const marker = headers();
    marker.set("KV-Operation", "DEL");
    await js.publish(key("deleted"), JSON.stringify(row(A, "deleted")), { headers: marker });
    await write(store, row(A, "last"));
    const result = await page(historical);
    assert.deepEqual(result.entries.map(entry => "gap" in entry ? entry : [entry.seq, entry.channel]),
      [[1, "first"], { gap: "unreadable", from: 2, through: 6 }, [7, "last"]]);
    const partial = await page(historical, undefined, 3);
    assert.deepEqual(partial.entries, [result.entries[0], { gap: "unreadable", from: 2, through: 3 }]);
    assert.equal(partial.more, true);
    assert.equal(partial.position.seq, 3);
    assert.equal(result.position.seq, 7);
  });
}

async function checkForeignConfig(historical: NatsConnection, admin: JetStreamManager): Promise<void> {
  await cell("j. the reader refuses a present stream with a foreign configuration", async () => {
    const canonical = displayLabelStreamConfig(A);
    assert.equal(await admin.streams.delete(stream), true);
    await admin.streams.add({ ...canonical, max_msgs: 100 });
    assert.equal((await admin.streams.info(stream)).config.max_msgs, 100);
    await assert.rejects(displayLabelHistoryEnd(historical, A), /max_msgs/);
    await assert.rejects(readDisplayLabelHistory(historical, A, { limit }), /max_msgs/);
    assert.equal(await admin.streams.delete(stream), true);
    await admin.streams.add(canonical);
    assert.equal((await page(historical)).position.seq, 0);
  });
}

async function writeLossFixture(nc: NatsConnection, historical: NatsConnection): Promise<DisplayLabelPosition> {
  const store = await openDisplayLabelBucket(nc, A, true);
  await write(store, row(A, "before"));
  const js = jetstream(nc);
  // Fill enough file blocks to remove a middle block with both ends still on disk.
  for (let i = 2; i <= 1301; i++)
    await js.publish(key("bulk"), JSON.stringify(row(A, "bulk", i - 1)).padEnd(15_000));
  await write(store, row(A, "after"));
  const preLoss = await page(historical, undefined, 2);
  assert.deepEqual(preLoss.entries.map(entry => "seq" in entry && entry.channel), ["before", "bulk"]);
  const end = await displayLabelHistoryEnd(historical, A);
  assert.ok(end);
  assert.equal(end.position.seq, 1302);
  const last = await page(historical, { ...end.position, seq: end.position.seq - 1 });
  assert.deepEqual(last.entries.map(entry => "seq" in entry && entry.channel), ["after"]);
  return end.position;
}

async function checkLost(historical: NatsConnection, old: DisplayLabelPosition): Promise<void> {
  const request = await historical.request(`$JS.API.STREAM.INFO.${stream}`, '{"deleted_details":true}', { timeout });
  const { state } = request.json<{ state: { lost?: { msgs: number[] } } }>();
  const missing = state.lost?.msgs.toSorted((a, b) => a - b);
  assert.ok(missing?.length);
  const first = missing[0];
  const last = missing[missing.length - 1];
  assert.ok(first > 1 && last < old.seq);
  const pageAfterLoss = await page(historical, { ...old, seq: first - 2 }, 2);
  assert.deepEqual(pageAfterLoss.entries.map(entry => "gap" in entry ? entry : entry.seq),
    [first - 1, { gap: "lost", from: first, through: last }, last + 1]);
  assert.deepEqual(Array.from({ length: last - first + 1 }, (_, i) => first + i), missing);
  assert.deepEqual(pageAfterLoss.position, { ...old, seq: last + 1 });
  assert.deepEqual(await displayLabelHistoryEnd(historical, A), { position: old });
  const tail = await page(historical, { ...old, seq: old.seq - 1 });
  assert.deepEqual(tail.entries.map(entry => "seq" in entry && entry.channel), ["after"]);
}

function brokerSession(configPath: string, servers: string) {
  const broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
  const release = teardownOnSignal(broker);
  return async <T>(use: () => Promise<T>): Promise<T> => {
    try {
      await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
      return await use();
    } finally {
      await killAndAwaitExit(broker);
      release();
    }
  };
}

async function run(): Promise<void> {
  const authA = await createSpaceAuth(A);
  const authB = composeSpaceAuth(authA, await createSpaceAccountAuth(authA, B));
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const releaseDir = teardownPathOnSignal(dir);
  const config = join(dir, "server.conf");
  const storeDir = join(dir, "js");
  try {
    writeFileSync(config, serverConfig(authA, [authA, authB], { port, host: "127.0.0.1", storeDir, transport: { kind: "plaintext" } }), { mode: 0o600 });
    const position = await brokerSession(config, servers)(async () => {
      const connections: NatsConnection[] = [];
      try {
        const a = await reader(servers, authA); connections.push(a);
        const b = await reader(servers, authB); connections.push(b);
        const nc = await writer(servers, authA); connections.push(nc);
        const other = await writer(servers, authB); connections.push(other);
        const admin = await jetstreamManager(nc);
        await checkAbsent(a, admin);
        const store = await openDisplayLabelBucket(nc, A, true);
        await write(store, row(A, "triage"));
        await write(store, record(A, "ops.queue", 1, ["status:open"], { operation: "set", tag: "status:open", principal: issued }));
        await write(store, record(A, "triage", 2, [], { operation: "remove", tag: "ready", principal: legacy }), 1);
        await clearDisplayLabels(store, A, "ops.queue", true, { ...person, generation: "b".repeat(32) });
        await clearDisplayLabels(store, A, "triage", true);
        await checkOrdered(a, admin);
        await checkPaging(a, store);
        await write(await openDisplayLabelBucket(other, B, true), row(B, "foreign"));
        await checkRefusals(a, b);
        await checkRestores(nc, a, admin);
        await checkTwoCopies(nc, a, admin);
        await checkRecreated(nc, a, admin);
        await checkUnreadable(nc, a, admin);
        await checkForeignConfig(a, admin);
        assert.equal(await admin.streams.delete(stream), true);
        return await writeLossFixture(nc, a);
      } finally { await Promise.all(connections.map(nc => nc.close())); }
    });
    await cell("h. a cold reopen reports a real middle block loss and keeps the changes on both sides", async () => {
      const messages = join(storeDir, "jetstream", authA.account.pub, "streams", stream, "msgs");
      const blocks = readdirSync(messages).filter(file => file.endsWith(".blk")).sort((a, b) => parseInt(a) - parseInt(b));
      assert.ok(blocks.length >= 3, `expected at least three blocks; found ${blocks.length}`);
      rmSync(join(messages, blocks[1]));
      await brokerSession(config, servers)(async () => {
        const historical = await reader(servers, authA);
        try { await checkLost(historical, position); }
        finally { await historical.close(); }
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    releaseDir();
  }
}

await run();
console.log(`display-label-history: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 12) process.exitCode = 1;
