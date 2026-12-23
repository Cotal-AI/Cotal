/** Real broker expiry during registration must resume one freeze, never skip its family. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  commitSiblingIssuance, createSpaceAuth, credentialIdOf, credsClaims, epAuthBucket,
  endpointRegistrationBarrier, isReachable, mintCreds, mintLifecycleUid, newIdentity,
  remoteManagerActors, serverConfig, serveIssuanceGateKv, setupSpaceStreams, standaloneConnectOpts,
  mintMembershipObserverCreds, observePrincipalLiveness, MEMBERSHIP_INBOX_PREFIX,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { registerRemoteManagerAuthority } from "../src/remote-register.js";

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}registration-expiry-`));
for (const name of ["home", "config", "runtime", "cotal"]) mkdirSync(join(root, name), { mode: 0o700 });
process.env.HOME = join(root, "home");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.XDG_RUNTIME_DIR = join(root, "runtime");
process.env.COTAL_HOME = join(root, "cotal");
const space = `regexp${mintLifecycleUid().slice(0, 8)}`;
const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
const config = join(root, "server.conf");
writeFileSync(config, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(root, "js") }));
const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
const release = teardownOnSignal(broker, root);
const owner = `u_${"a".repeat(26)}`;
const instanceId = mintLifecycleUid();
const actors = remoteManagerActors(instanceId);
const executor = newIdentity();
const executorCreds = (ttl: number, identity = executor) => mintCreds(auth, identity, "remote-manager", {
  principal: { owner, actor: actors.executor },
  remoteManager: { instanceId, owner, actor: actors.executor }, expiresInSeconds: ttl,
});
const logged: string[] = [];
const originalError = console.error;
console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); originalError(...args); };
// The broker behind a slow link. The link takes everything the broker sends at once and passes on at most
// SLOW_BYTES_PER_TICK bytes each 100 ms while `slow` answers true, so the broker never sees a slow reader.
// While `stalled` answers true it passes on nothing and keeps the connection open.
const SLOW_BYTES_PER_TICK = 8 * 1024;
let slow = () => false;
let stalled = () => false;
const sockets = new Set<Socket>();
const link = createServer(client => {
  const upstream = tcpConnect(port, "127.0.0.1");
  let held = Buffer.alloc(0);
  const pass = (): void => {
    const size = stalled() ? 0 : slow() ? Math.min(SLOW_BYTES_PER_TICK, held.length) : held.length;
    if (size > 0) { client.write(held.subarray(0, size)); held = held.subarray(size); }
  };
  const tick = setInterval(pass, 100);
  upstream.on("data", chunk => { held = Buffer.concat([held, chunk]); if (!slow()) pass(); });
  client.on("data", chunk => upstream.write(chunk));
  for (const [socket, peer] of [[client, upstream], [upstream, client]] as const) {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => { clearInterval(tick); sockets.delete(socket); peer.destroy(); });
  }
});
let observer: Awaited<ReturnType<typeof connect>> | undefined;
let livenessObserver: Awaited<ReturnType<typeof connect>> | undefined;
let sampling: Promise<void> | undefined;
let sampleRunning = false;
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
  await setupSpaceStreams({ servers: server, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  observer = await connect({ servers: server, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId } }), tls: false }), maxReconnectAttempts: 0 });
  livenessObserver = await connect({ servers: server, ...standaloneConnectOpts({ creds: observerCreds, tls: false }), inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0 });
  const authKv = await new Kvm(observer).open(epAuthBucket(space));
  const gate = serveIssuanceGateKv(authKv, space, { endpoint: "manager", instanceId });
  const barrier = endpointRegistrationBarrier(authKv, space, { endpoint: "manager", instanceId, opId: instanceId });
  const base = { space, server, owner, instanceId, serveActor: actors.serve, tlsRequired: false };
  const first = await registerRemoteManagerAuthority({ ...base, prepareCreds: await executorCreds(60), evict: async holders => holders.map(() => true) });
  const sibling = newIdentity();
  const observed = (await gate.observe())!;
  for (let i = 0; i < 36; i++) {
    const creds = await mintCreds(auth, sibling, "goal-writer", {
      principal: { owner, actor: actors.goalWriter }, goalWriter: { endpoint: "manager" },
    });
    await commitSiblingIssuance(gate, (await gate.observe())!, {
      credentialId: credentialIdOf(creds), credentialKey: sibling.id,
      holderPrincipal: `${owner}.${actors.goalWriter}`, endpoint: "manager", lifecycleUid: instanceId,
      sourceChain: ["root"], state: "active", exp: credsClaims(creds).exp,
      generation: observed.generation, processEpoch: observed.processEpoch,
      registrationRevision: observed.registrationRevision, nameAuthorityRevision: observed.nameAuthorityRevision,
    });
  }
  const short = await executorCreds(5);
  const expiry = credsClaims(short).exp!;
  let evictions = 0, refreshes = 0;
  let frozenRevision: number | undefined;
  const samples: { start: string; end: string; state: string; sweepComplete: boolean }[] = [];
  const refreshClocks: { start?: string; end?: string } = {};
  sampleRunning = true;
  sampling = (async () => {
    while (sampleRunning) {
      const start = new Date().toISOString();
      const result = await observePrincipalLiveness(livenessObserver!, auth.account.pub, `${owner}.${actors.executor}`, { settleMs: 0, maxWaitMs: 1000 });
      samples.push({ start, end: new Date().toISOString(), state: result.state, sweepComplete: result.sweepComplete });
    }
  })();
  const registered = await registerRemoteManagerAuthority({ ...base, prepareCreds: short,
    refreshPrepareCreds: async () => {
      refreshClocks.start = new Date().toISOString();
      refreshes++;
      const frozen = (await gate.observe())!;
      assert.equal(frozen.state, "frozen");
      assert.equal(frozen.revision, frozenRevision);
      assert.equal(frozen.processEpoch, first.processEpoch);
      const refreshed = await executorCreds(60);
      refreshClocks.end = new Date().toISOString();
      return refreshed;
    },
    evict: async holders => {
      evictions++;
      const frozen = (await gate.observe())!;
      assert.equal(frozen.state, "frozen");
      frozenRevision ??= frozen.revision;
      assert.equal(frozen.revision, frozenRevision);
      assert.equal((await barrier.enumerate()).filter(row => row.state === "revoked").length, 36);
      if (evictions === 1) {
        // Expiry is enforced by the broker, not a simulated closed-connection exception.
        await new Promise(resolve => setTimeout(resolve, Math.max(0, (expiry + 1) * 1000 - Date.now())));
      }
      return holders.map(() => true);
    },
  });
  sampleRunning = false;
  await sampling;
  const firstLiveIndex = samples.findIndex(sample => sample.state === "live");
  const gapStartIndex = samples.findIndex((sample, index) => index > firstLiveIndex && Date.parse(sample.start) >= expiry * 1000 && sample.state === "gone" && sample.sweepComplete);
  const gapEndOffset = gapStartIndex < 0 ? -1 : samples.slice(gapStartIndex).findIndex(sample => sample.state === "live");
  const gapEndIndex = gapEndOffset < 0 ? -1 : gapStartIndex + gapEndOffset;
  const gapSamples = gapStartIndex < 0 ? [] : samples.slice(gapStartIndex, gapEndIndex < 0 ? undefined : gapEndIndex);
  console.log("EXECUTOR_REFRESH_INTERVAL", JSON.stringify({
    credentialExpiry: new Date(expiry * 1000).toISOString(), refreshClocks,
    sampleCount: samples.length, gapSampleCount: gapSamples.length,
    lastLiveBeforeGap: samples[gapStartIndex - 1], firstGone: gapSamples[0], lastGone: gapSamples.at(-1),
    firstLiveAfterGap: gapEndIndex < 0 ? undefined : samples[gapEndIndex],
    observedGoneSpanMs: gapSamples.length ? Date.parse(gapSamples.at(-1)!.start) - Date.parse(gapSamples[0]!.end) : null,
  }));
  assert.ok(firstLiveIndex >= 0 && gapSamples.length > 0 && gapEndIndex >= 0, "live sampling must bracket the real disconnected expiry interval with live observations");
  assert.equal(refreshes, 1);
  assert.equal(evictions, 2);
  assert.equal(registered.processEpoch, first.processEpoch + 1);
  assert.equal((await gate.observe())!.generation, observed.generation + 1);
  assert.equal((await gate.observe())!.state, "open");
  assert.equal((await barrier.enumerate()).filter(row => row.state === "active").length, 0);
  assert.ok(logged.some(line => /revoked 36 of 36/.test(line)));
  assert.ok(logged.some(line => /^manager registration: verified \d+ of \d+ contract artifacts$/.test(line)), "completed artifact batches report progress");
  assert.equal(logged.filter(line => line === "manager registration: verified eviction for 1 superseded holders").length, 1,
    "the same positively verified holder does not report progress again after executor renewal");
  assert.ok(logged.some(line => /executor expired; resuming/.test(line)));
  console.log("  ✓ broker expiry resumes the same freeze, preserves all revocations and advances one epoch");
  console.log("  ✓ registration reports numeric family progress and fresh-authority recovery");

  // A live connection's non-expiry refusal must not be hidden by the authority retry.
  await assert.rejects(registerRemoteManagerAuthority({ ...base, prepareCreds: await executorCreds(60),
    refreshPrepareCreds: async () => { throw new Error("unexpected refresh"); },
    evict: async () => { throw new Error("verified eviction refused"); },
  }), /verified eviction refused/);
  assert.equal((await gate.observe())!.state, "frozen");
  console.log("  ✓ a non-expiry failure refuses without requesting replacement authority");

  const refused = new Error("host denied prepare");
  await assert.rejects(registerRemoteManagerAuthority({ ...base, prepareCreds: short,
    refreshPrepareCreds: async () => { throw refused; }, evict: async holders => holders.map(() => true),
  }), error => error === refused);
  assert.equal((await gate.observe())!.state, "frozen");
  console.log("  ✓ a denied refresh propagates and leaves the operation frozen");

  await assert.rejects(registerRemoteManagerAuthority({ ...base, prepareCreds: short,
    refreshPrepareCreds: async () => short, evict: async holders => holders.map(() => true),
  }), /advance.*expiry/);
  await assert.rejects(registerRemoteManagerAuthority({ ...base, prepareCreds: short,
    refreshPrepareCreds: async () => executorCreds(60, newIdentity()), evict: async holders => holders.map(() => true),
  }), /same.*identity/);
  console.log("  ✓ replacement authority must advance expiry and keep the same executor identity");

  // A family large enough to take longer than two progress intervals over the slow link. The link is slow
  // only from the read of the family on, so the time below is the read's own.
  const retained = (await barrier.enumerate()).length;
  const ROWS = 2_000;
  for (let start = 0; start < ROWS; start += 16) await Promise.all(Array.from({ length: Math.min(16, ROWS - start) }, async () => {
    const row = { credentialId: mintLifecycleUid(), credentialKey: "", holderPrincipal: `${owner}.${actors.goalWriter}`, endpoint: "manager", lifecycleUid: instanceId,
      sourceChain: ["root"], state: "active" as const, exp: Math.floor(Date.now() / 1000) + 3600,
      generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0 };
    await gate.stage(row);
    await barrier.revoke(row);
  }));
  const total = retained + ROWS;
  await new Promise<void>(resolve => { link.listen(0, "127.0.0.1", resolve); });
  const address = link.address();
  assert.ok(address && typeof address === "object");
  const before = logged.length;
  const since = (): string[] => logged.slice(before);
  slow = () => since().some(line => /acquiring the serving registration$/.test(line)) && !since().some(line => /^manager registration: revoked /.test(line));
  await registerRemoteManagerAuthority({ ...base, server: `nats://127.0.0.1:${address.port}`, prepareCreds: await executorCreds(120), evict: async holders => holders.map(() => true) });
  const reads = since().flatMap(line => /^manager registration: read (\d+) of (\d+) retained credential rows$/.exec(line)?.slice(1).map(Number) ?? []);
  const received = reads.filter((_, i) => i % 2 === 0), totals = reads.filter((_, i) => i % 2 === 1);
  console.log("SLOW_FAMILY_READ", JSON.stringify({ total, received, totals }));
  assert.ok(received.length >= 2, "a slow read of the retained family reports its progress more than once");
  assert.ok(received.every((count, i) => count > (received[i - 1] ?? 0) && count <= total), "the reported count rises and stays within the family");
  assert.ok(totals.every(count => count === total), "each line names the size of the family");
  assert.ok(since().some(line => line === `manager registration: revoked ${total} of ${total} superseded credential rows`), "the read was complete before the revocation step");
  assert.equal((await gate.observe())!.state, "open");
  console.log("  ✓ a slow read of a large retained family reports its progress and the registration completes");

  // One stall longer than a contract read waits, from the moment the start asks for its contracts.
  const STALL_MS = 12_000;
  slow = () => false;
  const beforeStall = logged.length;
  const sinceStall = (): string[] => logged.slice(beforeStall);
  let stalledAt: number | undefined;
  stalled = () => {
    if (!sinceStall().some(line => /^manager registration: verifying \d+ contract artifacts/.test(line))) return false;
    return Date.now() - (stalledAt ??= Date.now()) < STALL_MS;
  };
  const beforeEpoch = (await gate.observe())!.processEpoch;
  await registerRemoteManagerAuthority({ ...base, server: `nats://127.0.0.1:${address.port}`, prepareCreds: await executorCreds(120), evict: async holders => holders.map(() => true) });
  assert.equal(sinceStall().filter(line => line === "manager registration: contract reads got no answer in time; asking again").length, 1,
    "the stall outlasted a contract read, and the start says once that it asks again");
  assert.ok(sinceStall().some(line => /^manager registration: verified (\d+) of \1 contract artifacts$/.test(line)), "every contract was read after the stall");
  assert.equal((await gate.observe())!.processEpoch, beforeEpoch + 1, "one registration came out of it");
  assert.equal((await gate.observe())!.state, "open");
  console.log("  ✓ a stall during the contract reads delays the registration and does not end it");

  // A connection that ends is not a timeout: its reads are not asked again.
  const beforeEnd = logged.length;
  const sinceEnd = (): string[] => logged.slice(beforeEnd);
  stalled = () => {
    if (!sinceEnd().some(line => /^manager registration: verifying \d+ contract artifacts/.test(line))) return false;
    for (const socket of sockets) socket.destroy();
    return true;
  };
  await assert.rejects(registerRemoteManagerAuthority({ ...base, server: `nats://127.0.0.1:${address.port}`, prepareCreds: await executorCreds(120), evict: async holders => holders.map(() => true) }),
    /the contract-store read for [0-9a-f]{64} failed/);
  assert.ok(!sinceEnd().some(line => /asking again$/.test(line)), "a read that failed for another reason is not asked again");
  console.log("  ✓ a contract read that fails for another reason is not asked again and ends the start");
} finally {
  console.error = originalError;
  sampleRunning = false;
  await sampling;
  await livenessObserver?.close();
  await observer?.close();
  for (const socket of sockets) socket.destroy();
  link.close();
  await killAndAwaitExit(broker);
  release();
}
console.log("remote-registration-expiry: 8 passed, 0 failed");
