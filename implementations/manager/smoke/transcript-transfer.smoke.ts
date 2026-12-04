/** Transcript receive and startup sweep against an owned, loopback-only broker. */
import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ensureTransferStore, fetchTransfer, isReachable, objectStoreStream, transferChunkSubject, transferMetaSubject, writeTransfer } from "@cotal-ai/core";
import { awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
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

async function exercise(nc: Awaited<ReturnType<typeof connect>>): Promise<void> {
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

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  assert.equal(broker.exitCode, null, "the owned broker must hold the listener");
  const nc = await connect({ servers, reconnect: false });
  try { await exercise(nc); }
  finally { await nc.close(); }
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
}
emitSentinel({ passed: counted.cells(), failed: 0 });
