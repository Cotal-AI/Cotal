/** Transcript receive and startup sweep against an owned, loopback-only broker. */
import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  CHUNK_HEADER, OFFSET_HEADER, ensureTransferStore, fetchTransfer, isCasLoss, isReachable, objectStoreStream,
  removeTransfer, transferChunkSubject, transferMetaSubject, writeTransfer,
} from "@cotal-ai/core";
import { awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { TranscriptReceiver } from "../src/transcript-receive.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-sd", root, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker);

function transcript(text: string) {
  const bytes = Buffer.from(text);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, input: { sha256, size: bytes.length, source: "smoke-session", sourceHost: "smoke-host" } };
}

async function exercise(nc: NatsConnection): Promise<void> {
  const space = "transfer-smoke";
  const instanceId = "receiver";
  const logs: string[] = [];
  const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: root, withReader: (fn) => fn(nc), log: (line) => logs.push(line) });
  const bucket = await ensureTransferStore(nc, space, instanceId);
  const stream = objectStoreStream(bucket);
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const badJson = transcript("bad-json");
  const nullJson = transcript("null-json");
  const good = transcript("good transfer");
  const badSubject = transferMetaSubject(bucket, badJson.input.sha256);
  const nullSubject = transferMetaSubject(bucket, nullJson.input.sha256);
  const badChunk = transferChunkSubject(bucket, badJson.input.sha256);
  const goodSubject = transferMetaSubject(bucket, good.input.sha256);
  const get = (subject: string) => jsm.streams.getMessage(stream, { last_by_subj: subject });

  try {
    await js.publish(badChunk, badJson.bytes);
    const bad = await js.publish(badSubject, "not json");
    const nil = await js.publish(nullSubject, "null");
    await delay(5);
    assert.equal((await writeTransfer(nc, bucket, good.bytes)).state, "committed");
    const goodMessage = await get(goodSubject);
    assert.ok(goodMessage);

    // At startup only the two malformed records are idle. Use JetStream's timestamps to pick the cutoff.
    const idleCutoff = Math.max((await get(badSubject))!.time.getTime(), (await get(nullSubject))!.time.getTime());
    assert.ok(goodMessage.time.getTime() > idleCutoff);
    const realNow = Date.now;
    Date.now = () => idleCutoff + 10 * 60_000;
    try { await receiver.start(); }
    finally { Date.now = realNow; receiver.stop(); }

    assert.ok(logs.some((line) => line.includes(badJson.input.sha256) && line.includes("not valid JSON")));
    assert.ok(logs.some((line) => line.includes(nullJson.input.sha256) && line.includes("not an object")));
    assert.equal(await get(badChunk), null, "startup sweeps the malformed transfer's chain");
    const badMarker = (await get(badSubject))!;
    const nullMarker = (await get(nullSubject))!;
    assert.ok(badMarker.seq > bad.seq && badMarker.json<{ deleted: boolean }>().deleted === true, "startup replaces the invalid JSON");
    assert.ok(nullMarker.seq > nil.seq && nullMarker.json<{ deleted: boolean }>().deleted === true, "startup replaces the null record");
    assert.equal((await get(goodSubject))?.seq, goodMessage.seq, "startup leaves a recent valid transfer intact");

    // A malformed record for the requested digest is reported before asking for a fresh upload.
    const requested = transcript("requested transfer");
    const requestedSubject = transferMetaSubject(bucket, requested.input.sha256);
    await js.publish(requestedSubject, goodMessage.data);
    assert.equal((await fetchTransfer(nc, bucket, requested.input.sha256)).state, "invalid");
    assert.equal((await writeTransfer(nc, bucket, requested.bytes)).state, "refused");
    assert.deepEqual(await receiver.receive(requested.input), { state: "upload" });
    assert.ok(logs.some((line) => line.includes(requested.input.sha256) && line.includes("invalid name")));
    assert.equal((await get(goodSubject))?.seq, goodMessage.seq, "a malformed record cannot remove another transfer");
    assert.equal((await writeTransfer(nc, bucket, requested.bytes)).state, "committed", "retry can reuse the same digest");
    const staged = await receiver.receive(requested.input);
    assert.ok(staged.state === "staged" && staged.fetched);
    assert.deepEqual(readFileSync(receiver.consume(staged.claim, requested.input.source).path), requested.bytes);
    const unrelated = await receiver.receive(good.input);
    assert.ok(unrelated.state === "staged" && unrelated.fetched);
  } finally { receiver.stop(); }
}

async function exerciseConcurrentAppend(nc: NatsConnection): Promise<void> {
  const { bytes, input: { sha256 } } = transcript("abcdef");
  const bucket = await ensureTransferStore(nc, "transfer-smoke", "concurrent-append");
  const stream = objectStoreStream(bucket);
  const chunkSubject = transferChunkSubject(bucket, sha256);
  const metaSubject = transferMetaSubject(bucket, sha256);
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const append = (index: number, previous: number) => {
    const h = headers();
    h.set(OFFSET_HEADER, String(index + 1));
    h.set(CHUNK_HEADER, String(index + 1));
    h.set("Nats-Expected-Last-Subject-Sequence", String(previous));
    return js.publish(chunkSubject, bytes.subarray(index, index + 1), { headers: h });
  };
  const first = await append(0, 0);
  await js.publish(metaSubject, "not json");

  // Let the in-flight writer append just before the manager publishes the delete marker.
  const request = nc.request.bind(nc);
  let appendedSeq: number | undefined;
  nc.request = async (subject, payload, opts) => {
    if (subject === metaSubject && appendedSeq === undefined) appendedSeq = (await append(1, first.seq)).seq;
    return request(subject, payload, opts);
  };
  try { await removeTransfer(nc, bucket, sha256); }
  finally { nc.request = request; }

  assert.ok(appendedSeq !== undefined, "the broker acknowledged the concurrent append before the marker");
  assert.equal(await jsm.streams.getMessage(stream, { last_by_subj: chunkSubject }), null, "removal leaves no headless chain");
  await assert.rejects(append(2, appendedSeq), isCasLoss, "the in-flight writer cannot extend the removed chain");
  const retry = await writeTransfer(nc, bucket, bytes);
  assert.equal(retry.state, "committed");
  assert.equal(retry.sent, bytes.length, "the next writer starts from byte zero");
  const fetched = await fetchTransfer(nc, bucket, sha256);
  assert.ok(fetched.state === "fetched");
  assert.deepEqual(Buffer.from(fetched.bytes), bytes);
}

async function exerciseCommitAfterMarker(nc: NatsConnection): Promise<void> {
  const { bytes, input: { sha256 } } = transcript("commit after the delete marker");
  const bucket = await ensureTransferStore(nc, "transfer-smoke", "commit-after-marker");
  const js = jetstream(nc);
  const metaSubject = transferMetaSubject(bucket, sha256);
  const h = headers();
  h.set(OFFSET_HEADER, String(bytes.length));
  h.set(CHUNK_HEADER, "1");
  await js.publish(transferChunkSubject(bucket, sha256), bytes, { headers: h });
  await js.publish(metaSubject, "not json");

  // Run a real writer after each metadata publish, before removal can issue its next request.
  const request = nc.request;
  const attempts: Awaited<ReturnType<typeof writeTransfer>>[] = [];
  const intercept: NatsConnection["request"] = async (subject, payload, opts) => {
    const reply = await request.call(nc, subject, payload, opts);
    if (subject === metaSubject) {
      nc.request = request;
      try { attempts.push(await writeTransfer(nc, bucket, bytes)); }
      finally { nc.request = intercept; }
    }
    return reply;
  };
  nc.request = intercept;
  try { await Promise.all([removeTransfer(nc, bucket, sha256), removeTransfer(nc, bucket, sha256)]); }
  finally { nc.request = request; }

  const fetched = await fetchTransfer(nc, bucket, sha256);
  assert.ok(fetched.state === "fetched", "a commit made after the delete marker stays fetchable");
  assert.deepEqual(Buffer.from(fetched.bytes), bytes);
  assert.deepEqual(attempts, [
    { state: "refused", sent: 0, chunks: 0 },
    { state: "committed", sent: bytes.length, chunks: 1 },
  ]);
}

async function exerciseInterruptedPurge(nc: NatsConnection): Promise<void> {
  const { bytes, input } = transcript("interrupted purge");
  const space = "transfer-smoke";
  const instanceId = "interrupted-purge";
  const bucket = await ensureTransferStore(nc, space, instanceId);
  const stream = objectStoreStream(bucket);
  const chunkSubject = transferChunkSubject(bucket, input.sha256);
  assert.equal((await writeTransfer(nc, bucket, bytes)).state, "committed");

  const interrupted = new Error("purge request interrupted");
  const request = nc.request;
  nc.request = (subject, payload, opts) => subject === `$JS.API.STREAM.PURGE.${stream}`
    ? Promise.reject(interrupted)
    : request.call(nc, subject, payload, opts);
  try { await assert.rejects(removeTransfer(nc, bucket, input.sha256), interrupted); }
  finally { nc.request = request; }
  assert.deepEqual(await writeTransfer(nc, bucket, bytes), { state: "refused", sent: 0, chunks: 0 });
  const jsm = await jetstreamManager(nc);
  assert.ok(await jsm.streams.getMessage(stream, { last_by_subj: chunkSubject }), "interrupted purge left chunks to clean up");

  const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: root, withReader: (fn) => fn(nc), log: () => {} });
  try {
    await receiver.start();
    assert.equal(await jsm.streams.getMessage(stream, { last_by_subj: chunkSubject }), null, "startup finishes the recent purge");
    const retry = await writeTransfer(nc, bucket, bytes);
    assert.equal(retry.state, "committed");
    assert.equal(retry.sent, bytes.length);
    const staged = await receiver.receive(input);
    assert.ok(staged.state === "staged" && staged.fetched);
  } finally { receiver.stop(); }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  assert.equal(broker.exitCode, null, "the owned broker must hold the listener");
  const nc = await connect({ servers, reconnect: false });
  try {
    await exercise(nc);
    await exerciseConcurrentAppend(nc);
    await exerciseCommitAfterMarker(nc);
    await exerciseInterruptedPurge(nc);
  }
  finally { await nc.close(); }
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
}
emitSentinel({ passed: counted.cells(), failed: 0 });
