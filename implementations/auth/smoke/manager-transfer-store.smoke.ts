/** Transfer store issuance through the public auth route on a REAL JWT broker. */
import assert from "node:assert/strict";
import { mock } from "node:test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect as connectSocket, createServer as createProxy, type AddressInfo, type Socket } from "node:net";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DiscardPolicy, JetStreamApiError, StoreCompression, jetstreamManager, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  credsFromJwt, ensureTransferStore, EpEnvelopeError, fetchTransfer, isStreamNotFound, mintCreds, mintLifecycleUid, newIdentity, objectStoreStream,
  recordStatusKey, recordsBucket, RECORD_KINDS, remoteManagerRegistrationProof, setupSpaceStreams, transferBucket, writeTransfer,
  type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest,
} from "@cotal-ai/core";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, startAuthService } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import * as remote from "../../manager/src/remote-authority.js";
import { registerRemoteManagerAuthority } from "../../manager/src/remote-register.js";
import { managerClusterArtifacts } from "../../manager/src/manager-service-contract.js";
import { TranscriptReceiver } from "../../manager/src/transcript-receive.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const fixture = await startHostedAuthFixture("transfer-store", 1);
const account = fixture.accounts[0]!;
const { space, auth, stateDir, store, accountPublicKey } = account;
const brokerPort = Number(new URL(fixture.servers).port);
let brokerAvailable = true;
let brokerSilent = false;
let unreadableStatus: string | undefined;
let statusReadBlocked = false;
let incompleteInfoFor: string | undefined;
let incompleteInfoDelivered = false;
let pauseStoreInfo: { stream: string; reached: () => void; resume: Promise<void> } | undefined;
const proxyClients = new Set<Socket>();

function sendIncompleteInfo(broker: Socket, client: Socket, stream: string): void {
  let pending = Buffer.alloc(0);
  broker.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    for (let end = pending.indexOf("\r\n"); end >= 0; end = pending.indexOf("\r\n")) {
      const line = pending.subarray(0, end);
      pending = pending.subarray(end + 2);
      if (line[0] === 123 && line.includes(`"name":"${stream}"`)) {
        const reply = JSON.parse(line.toString()) as { config?: { name?: string } };
        if (reply.config?.name === stream) {
          reply.config = {};
          incompleteInfoDelivered = true;
          const bytes = Buffer.from(JSON.stringify(reply));
          client.write(Buffer.concat([bytes, Buffer.alloc(line.length - bytes.length, " "), Buffer.from("\r\n")]));
          continue;
        }
      }
      client.write(line);
      client.write("\r\n");
    }
  });
}

const proxy = createProxy(client => {
  proxyClients.add(client);
  client.once("close", () => proxyClients.delete(client));
  client.on("error", () => client.destroy());
  if (!brokerAvailable) { client.destroy(); return; }
  if (brokerSilent) { client.resume(); return; }
  const broker = connectSocket({ port: brokerPort, host: "127.0.0.1" });
  client.on("error", () => broker.destroy());
  broker.on("error", () => client.destroy());
  client.on("close", () => broker.destroy());
  broker.on("close", () => client.destroy());
  const pause = pauseStoreInfo;
  client.on("data", (chunk: Buffer) => {
    if (unreadableStatus && chunk.includes(unreadableStatus)) { statusReadBlocked = true; return; }
    if (!pause || !chunk.includes(`$JS.API.STREAM.INFO.${pause.stream} `)) { broker.write(chunk); return; }
    pause.reached();
    void pause.resume.then(() => { if (!broker.destroyed) broker.write(chunk); });
  });
  if (incompleteInfoFor) sendIncompleteInfo(broker, client, incompleteInfoFor);
  else broker.pipe(client);
});
await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
const hostBroker = `nats://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "transfer-store", alg: "EdDSA" };
const idp = createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let admin: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
async function post(idpToken: string, request: unknown) {
  const res = await fetch(`${service!.publicUrl}/manager-service-authority`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }),
    signal: AbortSignal.timeout(15_000),
  });
  return { status: res.status, body: await res.json() as RemoteManagerAuthorityMaterial & { error?: string; code?: string; outcome?: string } };
}

type Answer = Awaited<ReturnType<typeof post>>;
type ManagerState = ReturnType<typeof remote.loadOrCreateRemoteManagerIdentity>;
type StoreConfig = Partial<StreamConfig> & { name: string };
function stockCreate(bucket: string): StoreConfig {
  return {
    max_age: 0, max_bytes: -1, name: objectStoreStream(bucket), allow_direct: true, allow_rollup_hdrs: true,
    num_replicas: 1, discard: DiscardPolicy.New, subjects: [`$O.${bucket}.C.>`, `$O.${bucket}.M.>`],
  };
}
const canary = "TRANSFER_FIXTURE";
const configs: [string, Partial<StreamConfig>][] = [
  ["sources", { sources: [{ name: canary }] }],
  ["mirror", { subjects: [], mirror: { name: canary } }],
  ["republish", { republish: { src: ">", dest: "fixture.republished.>" } }],
  ["subjects", { subjects: ["fixture.transfer.other"] }],
];

const dial = (creds: string, id: string) => connect({ servers: fixture.servers, reconnect: false, inboxPrefix: `_INBOX_${id}`,
  authenticator: credsAuthenticator(new TextEncoder().encode(creds)) });

function assertIssued(answer: Answer) {
  assert.equal(answer.status, 200, answer.body.error);
  const issued = answer.body.credentials.transferReader;
  assert.ok(issued);
  assert.ok(issued.exp * 1_000 <= answer.body.issuedAt + 300_000);
  return issued;
}

function assertUnavailable(answer: Answer) {
  assert.equal(answer.status, 503, answer.body.error);
  assert.equal(answer.body.code, "unavailable");
  assert.equal(answer.body.outcome, "not-executed");
  assert.equal(answer.body.credentials, undefined);
}

async function checkTransfer(bucket: string, reader: NatsConnection, instanceId: string) {
  const bytes = Buffer.from("A transcript fixture\n".repeat(16_384));
  const hex = createHash("sha256").update(bytes).digest("hex");
  const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: fixture.dir, withReader: fn => fn(reader), log: console.log });
  const input = { sha256: hex, size: bytes.length, source: "fixture-session", sourceHost: "fixture" };
  try {
    assert.deepEqual(await receiver.receive(input), { state: "upload" });
    const identity = newIdentity();
    const creds = await mintCreds(auth, identity, "transfer-writer", { transferWriter: { instanceId, hex } });
    const writer = await dial(creds, identity.id);
    try { assert.equal((await writeTransfer(writer, bucket, bytes)).state, "committed"); }
    finally { await writer.close(); }
    const staged = await receiver.receive(input);
    assert.equal(staged.state, "staged");
    assert.equal(staged.fetched, true);
    assert.deepEqual(readFileSync(receiver.consume(staged.claim, input.source).path), bytes);
    assert.equal((await fetchTransfer(reader, bucket, hex)).state, "absent");
  } finally { receiver.stop(); }
}

async function checkReaderRecovery(reader: NatsConnection, instanceId: string) {
  let now = 0;
  const clock = mock.method(performance, "now", () => now);
  const input = { sha256: "b".repeat(64), size: 1, source: "fixture", sourceHost: "fixture" };
  try {
    for (const status of [503, 409]) {
      let attempts = 0;
      const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: fixture.dir, remoteReader: true, log: () => {},
        withReader: async fn => {
          attempts++;
          if (attempts === 1 || status === 409) throw new Error(status === 409 ? "The transfer store has another configuration." : "The transfer store could not be verified.");
          return fn(reader);
        } });
      const unavailable = (error: unknown) => error instanceof EpEnvelopeError && error.code === "unavailable" && error.outcome === "not-executed";
      try {
        await receiver.start();
        now += 29_999;
        await assert.rejects(async () => receiver.receive(input), unavailable);
        assert.equal(attempts, 1);
        now++;
        const answers = [receiver.receive(input), receiver.receive({ ...input, sha256: "c".repeat(64) })];
        if (status === 503) assert.deepEqual(await Promise.all(answers), [{ state: "upload" }, { state: "upload" }]);
        else {
          await Promise.all(answers.map(answer => assert.rejects(answer, unavailable)));
          await assert.rejects(async () => receiver.receive(input), unavailable);
        }
        assert.equal(attempts, 2);
      } finally { receiver.stop(); }
    }
  } finally { clock.mock.restore(); }
}

async function checkSweepRecovery(reader: NatsConnection, bucket: string, instanceId: string) {
  const bytes = Buffer.from("idle transfer fixture");
  const hex = createHash("sha256").update(bytes).digest("hex");
  const identity = newIdentity();
  const creds = await mintCreds(auth, identity, "transfer-writer", { transferWriter: { instanceId, hex } });
  const writer = await dial(creds, identity.id);
  try { await writeTransfer(writer, bucket, bytes); }
  finally { await writer.close(); }
  let now = 0, attempts = 0;
  const clock = mock.method(performance, "now", () => now);
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let swept!: () => void;
  const sweepFinished = new Promise<void>(resolve => { swept = resolve; });
  const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: fixture.dir, remoteReader: true, log: () => {},
    withReader: async fn => {
      attempts++;
      if (attempts === 2) throw new Error("transfer reader temporarily unavailable");
      const result = await fn(reader);
      if (attempts === 3) swept();
      return result;
    } });
  try {
    await receiver.start();
    await assert.rejects(async () => receiver.receive({ sha256: hex, size: bytes.length, source: "fixture", sourceHost: "fixture" }), /temporarily unavailable/);
    mock.timers.tick(600_001);
    await Promise.resolve();
    assert.equal(attempts, 2);
    now = 30_000;
    mock.timers.tick(30_001);
    await sweepFinished;
    assert.equal(attempts, 3);
    assert.equal((await fetchTransfer(reader, bucket, hex)).state, "absent");
  } finally { receiver.stop(); mock.timers.reset(); clock.mock.restore(); }
}

async function checkSweepStop(reader: NatsConnection, instanceId: string) {
  let now = 0;
  const clock = mock.method(performance, "now", () => now);
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let failSweep!: (error: Error) => void;
  let attempts = 0;
  const receiver = new TranscriptReceiver({ space, instanceId, workspaceRoot: fixture.dir, remoteReader: true, log: () => {},
    withReader: async fn => {
      attempts++;
      if (attempts === 3) return new Promise((_, reject) => { failSweep = reject; });
      return fn(reader);
    } });
  try {
    await receiver.start();
    await receiver.receive({ sha256: "d".repeat(64), size: 1, source: "fixture", sourceHost: "fixture" });
    mock.timers.tick(600_001);
    await Promise.resolve();
    assert.equal(attempts, 3);
    receiver.stop();
    failSweep(new Error("reader closed during shutdown"));
    await new Promise<void>(resolve => setImmediate(resolve));
    now += 60_000;
    mock.timers.tick(60_000);
    await Promise.resolve();
    assert.equal(attempts, 3);
  } finally { receiver.stop(); mock.timers.reset(); clock.mock.restore(); }
}

async function checkReader(issued: ReturnType<typeof assertIssued>, identity: ReturnType<typeof newIdentity>, bucket: string, instanceId: string) {
  const reader = await dial(credsFromJwt(issued.jwt, identity), identity.id);
  const stock = stockCreate(bucket);
  try {
    const manager = await jetstreamManager(reader);
    const before = await manager.streams.info(stock.name);
    assert.deepEqual((await manager.streams.add({ ...stock })).config, before.config);
    console.log("  ✓ same transfer store configuration is accepted");
    for (const [field, patch] of configs) {
      await assert.rejects(() => manager.streams.add({ ...stock, ...patch }),
        (error: unknown) => error instanceof JetStreamApiError && error.code === 10058, field);
      console.log(`  ✓ transfer reader is refused a different ${field} configuration`);
    }
    assert.deepEqual((await manager.streams.info(stock.name)).config, before.config);
    assert.equal(await ensureTransferStore(reader, space, instanceId), bucket);
    await checkTransfer(bucket, reader, instanceId);
    await checkReaderRecovery(reader, instanceId);
    await checkSweepRecovery(reader, bucket, instanceId);
    await checkSweepStop(reader, instanceId);
  } finally { await reader.close(); }
}

async function checkOtherConfigurations(jsm: JetStreamManager, prepare: (label: string) => Promise<ManagerState>, issue: (state: ManagerState) => Promise<Answer>) {
  const variants: [string, Partial<StreamConfig>][] = [...configs, ["subject transform", { subject_transform: { src: ">", dest: "fixture.transformed.>" } }],
    ["limits", { max_bytes: 4096 }], ["age", { max_age: 60_000_000_000 }], ["sealed", {}]];
  for (const [label, patch] of variants) {
    const state = await prepare(label);
    const bucket = transferBucket(space, state.instanceId);
    const stock = stockCreate(bucket);
    await jsm.streams.add({ ...stock, ...patch });
    if (label === "sealed") {
      const sealed = { ...stock, sealed: true };
      await jsm.streams.update(stock.name, sealed);
    }
    const before = await jsm.streams.info(stock.name);
    const refused = await issue(state);
    assert.equal(refused.status, 409, `${label}: ${refused.body.error}; inspected fields: ${Object.keys(before.config).join(", ")}`);
    assert.equal(refused.body.code, "failed-precondition");
    assert.equal(refused.body.outcome, "not-executed");
    assert.equal(refused.body.credentials, undefined);
    assert.match(refused.body.error ?? "", /has another configuration.*administrator/);
    const after = await jsm.streams.info(stock.name);
    assert.equal(after.created, before.created);
    assert.deepEqual(after.config, before.config);
    console.log(`  ✓ host refuses issuance for a transfer store with a different ${label} configuration`);
  }
}

try {
  await setupSpaceStreams({ space, servers: fixture.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  rmSync(join(stateDir, "idp.json"));
  ensurePinnedIdp(stateDir, `${origin}/api/auth`);
  const oidcSubject = "transfer-owner";
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, origin, oidcSubject);
  grantActor(stateDir, { owner, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
  const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
    .setAudience(origin).setSubject(oidcSubject).setIssuedAt().setExpirationTime("10m").sign(privateKey);
  const platform = remote.loadOrCreateRemoteManagerIdentity(join(fixture.dir, "pooled"), space);
  const assignment = { v: 1 as const, space, accountPublicKey, instanceId: platform.instanceId,
    lifecycleUid: platform.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
  const hostLogs: string[] = [];
  service = await startAuthService({ space, servers: hostBroker, stateDir, store, storeIdentity: store.identity,
    context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, publicFace: { port: 0, trustedProxy: false },
    platformControl: { observeAssignment: async () => assignment }, log: line => hostLogs.push(line) });
  admin = await openAuthorityClient({ server: fixture.servers, space,
    dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! }, label: "transfer-store-fixture",
    grants: () => ({ publish: [">"], subscribe: [">"] }), log: () => {} });
  const jsm = await jetstreamManager(admin.nc);
  await jsm.streams.add({ name: canary, subjects: ["fixture.transfer.canary"] });
  const register = async (state: ManagerState, prepared: RemoteManagerAuthorityMaterial, takeover = false) => {
    assert.ok(prepared.credentials.executor);
    await registerRemoteManagerAuthority({ space, server: fixture.servers, owner: prepared.owner, instanceId: state.instanceId,
      serveActor: prepared.actors.serve, prepareCreds: remote.materialCredential(prepared, "executor", state.identities.executor),
      tlsRequired: false, evict: async (principals) => {
        // The takeover fixture never connects any of the activated duties.
        assert.deepEqual(principals.length, takeover ? 3 : 0);
        return principals.map(() => true);
      } });
  };
  const prepare = async (label: string) => {
    const state = remote.loadOrCreateRemoteManagerIdentity(join(fixture.dir, label), space);
    const prepared = await post(idpToken, remote.remoteManagerAuthorityRequest(state, "cli", "prepare"));
    assert.equal(prepared.status, 200, prepared.body.error);
    await register(state, prepared.body);
    return state;
  };
  const identity = newIdentity();
  const activate = async (state: ManagerState) => {
    const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
    const answer = await post(idpToken, remote.remoteManagerAuthorityRequest(state, "cli", "activate", {
      registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
    }));
    assert.equal(answer.status, 200, answer.body.error);
    return remote.currentRegistrationProof(answer.body);
  };
  const issue = (state: ManagerState, registrationProof = remoteManagerRegistrationProof(owner, state), id = newIdentity().id) =>
    post(idpToken, { ...remote.remoteManagerAuthorityRequest(state, "cli", "transferReader", { registrationProof }), transferReader: { id } });
  const unregistered = remote.loadOrCreateRemoteManagerIdentity(join(fixture.dir, "unregistered"), space);
  const prepared = await post(idpToken, remote.remoteManagerAuthorityRequest(unregistered, "cli", "prepare"));
  assert.equal(prepared.status, 200, prepared.body.error);
  const early = await issue(unregistered);
  assert.equal(early.status, 403, early.body.error);
  assert.match(early.body.error ?? "", /requires a registered Manager instance/);
  assert.equal(early.body.credentials, undefined);
  await assert.rejects(() => jsm.streams.info(objectStoreStream(transferBucket(space, unregistered.instanceId))), isStreamNotFound);

  const pooled = service.platformControlAuthority;
  assert.ok(pooled);
  const pooledCall = (request: RemoteManagerAuthorityRequest) => pooled({ v: 1, kind: "platform-control-authority", space, accountPublicKey,
    assignmentRevision: assignment.assignmentRevision, request });
  const platformPrepared = await pooledCall(remote.remoteManagerAuthorityRequest(platform, "cli", "prepare"));
  await register(platform, platformPrepared);
  const pooledBucket = transferBucket(space, platform.instanceId);
  const pooledStock = stockCreate(pooledBucket);
  await jsm.streams.add({ ...pooledStock, max_bytes: 4096 });
  await assert.rejects(() => pooledCall({ ...remote.remoteManagerAuthorityRequest(platform, "cli", "transferReader", {
    registrationProof: remoteManagerRegistrationProof(platformPrepared.owner, platform),
  }), transferReader: { id: identity.id } }), (error: unknown) =>
    error instanceof EpEnvelopeError && error.code === "failed-precondition" && error.outcome === "not-executed" && /another configuration/.test(error.message));

  const state = await prepare("manager");
  const bucket = transferBucket(space, state.instanceId);
  const stream = objectStoreStream(bucket);
  await assert.rejects(() => jsm.streams.info(stream), isStreamNotFound);
  const foreignSpace = `${space}-other`;
  const foreign = await post(idpToken, { ...remote.remoteManagerAuthorityRequest({ ...state, space: foreignSpace }, "cli", "transferReader", {
    registrationProof: remoteManagerRegistrationProof(owner, { ...state, space: foreignSpace }),
  }), transferReader: { id: identity.id } });
  assert.equal(foreign.status, 403, foreign.body.error);
  assert.match(foreign.body.error ?? "", /names another space/);
  assert.equal(foreign.body.credentials, undefined);
  await assert.rejects(() => jsm.streams.info(stream), isStreamNotFound);
  const legacyMissing = await issue(state);
  assert.equal(legacyMissing.status, 409, legacyMissing.body.error);
  assert.equal(legacyMissing.body.credentials, undefined);
  await assert.rejects(() => jsm.streams.info(stream), isStreamNotFound);
  const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
  const refusedActivation = await post(idpToken, remote.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: `sha256:${"0".repeat(64)}`, contractArtifacts,
  }));
  assert.equal(refusedActivation.status, 403, refusedActivation.body.error);
  await assert.rejects(() => jsm.streams.info(stream), isStreamNotFound);
  const proof = await activate(state);
  const initial = await jsm.streams.info(stream).catch(error => {
    throw new Error("the host must make the transfer stream during activation", { cause: error });
  });
  const issued = assertIssued(await issue(state, undefined, identity.id));
  assert.deepEqual(initial.config.subjects, [`$O.${bucket}.C.>`, `$O.${bucket}.M.>`]);
  const repeated = await Promise.all([issue(state), issue(state, proof)]);
  for (const answer of repeated) assertIssued(answer);
  incompleteInfoFor = stream;
  try { assertUnavailable(await issue(state)); }
  finally { incompleteInfoFor = undefined; }
  assert.ok(incompleteInfoDelivered, "the incomplete INFO reached the issuance connection");
  assertIssued(await issue(state));
  await checkReader(issued, identity, bucket, state.instanceId);
  assert.equal((await jsm.streams.info(stream)).created, initial.created);

  const existing = await prepare("existing");
  const existingBucket = transferBucket(space, existing.instanceId);
  const stock = stockCreate(existingBucket);
  const { config, created } = await jsm.streams.add({ ...stock, num_replicas: 1, compression: StoreCompression.S2, description: "Transfer fixture" });
  assertIssued(await issue(existing));
  assert.equal((await jsm.streams.info(stock.name)).created, created);
  assert.deepEqual((await jsm.streams.info(stock.name)).config, config);
  await checkOtherConfigurations(jsm, prepare, issue);

  const localInstance = mintLifecycleUid();
  const localIdentity = newIdentity();
  const localCreds = await mintCreds(auth, localIdentity, "transfer-reader", { transferReader: { instanceId: localInstance } });
  const localReader = await dial(localCreds, localIdentity.id);
  try { assert.equal(await ensureTransferStore(localReader, space, localInstance), transferBucket(space, localInstance)); }
  finally { await localReader.close(); }

  const concurrent = await prepare("concurrent");
  const oldProof = await activate(concurrent);
  const concurrentStream = objectStoreStream(transferBucket(space, concurrent.instanceId));
  await jsm.streams.delete(concurrentStream);
  await assert.rejects(() => jsm.streams.info(concurrentStream), isStreamNotFound);
  const statusKey = recordStatusKey(RECORD_KINDS.svc, ["manager", concurrent.instanceId]);
  const records = await new Kvm(admin.nc).open(recordsBucket(space), { allow_direct: false });
  await records.delete(statusKey);
  const statusMissing = await issue(concurrent, oldProof);
  assert.equal(statusMissing.status, 403, statusMissing.body.error);
  assert.match(statusMissing.body.error ?? "", /requires status/);
  await assert.rejects(() => jsm.streams.info(concurrentStream), isStreamNotFound);
  const renewed = await post(idpToken, remote.remoteManagerAuthorityRequest(concurrent, "cli", "prepare"));
  await register(concurrent, renewed.body, true);
  const obsolete = await issue(concurrent, oldProof);
  assert.equal(obsolete.status, 403, obsolete.body.error);
  assert.match(obsolete.body.error ?? "", /proof does not match/);
  await assert.rejects(() => jsm.streams.info(concurrentStream), isStreamNotFound);
  const renewedProof = await activate(concurrent);
  await jsm.streams.delete(concurrentStream);
  unreadableStatus = `$KV.${recordsBucket(space)}.${statusKey}`;
  try { assertUnavailable(await issue(concurrent, renewedProof)); }
  finally { unreadableStatus = undefined; }
  assert.ok(statusReadBlocked, "the relay withheld the service status read");
  await assert.rejects(() => jsm.streams.info(concurrentStream), isStreamNotFound);
  const goodStatus = await records.get(statusKey);
  assert.ok(goodStatus);
  await records.put(statusKey, new TextEncoder().encode("not JSON"));
  const corrupt = await issue(concurrent, renewedProof);
  assert.equal(corrupt.status, 403, corrupt.body.error);
  assert.match(corrupt.body.error ?? "", /does not decode as JSON/);
  await assert.rejects(() => jsm.streams.info(concurrentStream), isStreamNotFound);
  await records.put(statusKey, goodStatus.value);
  for (const answer of await Promise.all([issue(concurrent, renewedProof), issue(concurrent, renewedProof)])) assertIssued(answer);
  assert.equal((await jsm.streams.info(concurrentStream)).config.name, concurrentStream);
  await jsm.streams.update(concurrentStream, { max_bytes: 4096 });
  const changed = await issue(concurrent);
  assert.equal(changed.status, 409, changed.body.error);
  assert.equal(changed.body.credentials, undefined);
  assert.equal((await jsm.streams.info(concurrentStream)).config.max_bytes, 4096);

  const moving = await prepare("moving");
  const movingStream = objectStoreStream(transferBucket(space, moving.instanceId));
  let releaseInfo!: () => void;
  const resumedInfo = new Promise<void>(resolve => { releaseInfo = resolve; });
  let signalInfo!: () => void;
  const heldInfo = new Promise<void>(resolve => { signalInfo = resolve; });
  pauseStoreInfo = { stream: movingStream, reached: signalInfo, resume: resumedInfo };
  let activationSettled = false;
  const activated = activate(moving).finally(() => { activationSettled = true; });
  try {
    await Promise.race([heldInfo, activated.then(() => assert.fail("activation made no transfer INFO request"))]);
    const prep = await post(idpToken, remote.remoteManagerAuthorityRequest(moving, "cli", "prepare"));
    assert.equal(prep.status, 200, prep.body.error);
    await register(moving, prep.body, true);
    assert.equal(activationSettled, false, "activation must still be waiting for INFO when the gate moves");
  } finally {
    pauseStoreInfo = undefined;
    releaseInfo();
    await activated;
  }
  const movingLog = hostLogs.find(line => line.includes(`Manager ${moving.instanceId}: transfer store preparation did not finish:`));
  assert.match(movingLog ?? "", /serve epoch .* is stale|gate moved before store creation/);
  await assert.rejects(() => jsm.streams.info(movingStream), isStreamNotFound);

  brokerAvailable = false;
  assertUnavailable(await issue(state));
  brokerAvailable = true;
  brokerSilent = true;
  assertUnavailable(await issue(state));
  brokerSilent = false;
  assertIssued(await issue(state));
} finally {
  try { await admin?.close(); } finally {
    try { await service?.close(); } finally {
      await new Promise<void>(resolve => idp.close(() => resolve()));
      for (const client of proxyClients) client.destroy();
      await new Promise<void>(resolve => proxy.close(() => resolve()));
      await fixture.close();
    }
  }
}
console.log("manager transfer store: issuance, compatible repeat, transfer, configuration checks and outage passed");
emitSentinel({ passed: 1, failed: 0 });
