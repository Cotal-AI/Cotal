/** Endpoint-family enumeration under the actual instance-bound executor profile.
 * Seed through the shipped gate adapter. Count native requests, not elapsed time, for the scaling
 * assertion. The truncated-iterator cell wraps a real consumer whose bind count is still real.
 * FAMILY_SCAN_EVIDENCE_DIR retains the owned broker state and non-secret measurements for a run.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { DeliverPolicy, jetstreamManager, type PushConsumer } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { PermissionViolationError } from "@nats-io/nats-core";
import { openPublishDenialWatch } from "../src/endpoint-publish-denial.js";
import type { Bucket } from "@nats-io/kv/internal";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  createBrokerAuth, createSpaceAccountAuth, mintCreds, mintPublicUserJwt, credsFromJwt, remoteManagerActors, newIdentity, serverConfig, setupSpaceStreams,
  isReachable, standaloneConnectOpts, mintLifecycleUid, principalKey, DEV_OWNER, epAuthBucket, recordsBucket,
  ARTIFACTS_ENDPOINT, EP_AUTH_MARKER_TTL_MS, markLedgerRowRevoked, recordLedgerRowKey, removeExpiredArtifactsRows, epgateKey, epcredRowKey, provisionEndpointGateOpen, serveIssuanceGateKv, endpointRegistrationBarrier,
  downloadStreamSnapshot, finalizeStreamRestore, uploadStreamRestoreChunk,
  IncompleteKvScan, rawDigest, type EndpointFamilyCopy, type EpServeLedgerRow,
} from "@cotal-ai/core";
import { pickFreePort } from "./_free-port.js";

const evidence = process.env.FAMILY_SCAN_EVIDENCE_DIR;
const dir = mkdtempSync(join(evidence ?? tmpdir(), SMOKE_BROKER_TOKEN));
const port = await pickFreePort(), servers = `nats://127.0.0.1:${port}`;
const space = "familyscan", otherSpace = "familyscanother", endpoint = "manager";
const brokerAuth = await createBrokerAuth(space);
const auth = { ...brokerAuth, ...await createSpaceAccountAuth(brokerAuth, space) };
const otherAuth = { ...brokerAuth, ...await createSpaceAccountAuth(brokerAuth, otherSpace) };
writeFileSync(join(dir, "server.conf"), serverConfig(brokerAuth, [auth, otherAuth], {
  host: "127.0.0.1", port, storeDir: join(dir, "js"), transport: { kind: "plaintext" },
}), { mode: 0o600 });
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const connections: NatsConnection[] = [];
let passed = 0;
const check = (name: string, ok: boolean): void => { assert.ok(ok, name); passed++; console.log(`  ✓ ${name}`); };
const record = (data: object): void => { if (evidence) appendFileSync(join(dir, "measurements.jsonl"), JSON.stringify(data) + "\n", { mode: 0o600 }); };

async function restoreCases(instanceId: string, rowFor: (id: string) => EpServeLedgerRow) {
  // Use a throwaway bucket on an open connection. The production grant is tested separately;
  // restoring the test stream here does not require adding privileges to a Manager executor.
  const port = await pickFreePort(), server = `nats://127.0.0.1:${port}`;
  const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const broker = spawn("nats-server", ["-js", "-sd", root, "-p", String(port)], { stdio: "ignore" });
  const release = teardownOnSignal(broker, root);
  let connection: NatsConnection | undefined;
  try {
    for (let i = 0; i < 100 && !(await isReachable(server)); i++) await new Promise(resolve => setTimeout(resolve, 50));
    const nc = connection = await connect({ servers: server });
    const kvm = new Kvm(nc), jsm = await jetstreamManager(nc);
    const kv = await kvm.create("restore_family_copy", { allow_direct: false });
    const { stream } = kv as Bucket;
    const args = { endpoint, instanceId, opId: mintLifecycleUid() };
    const issuance = serveIssuanceGateKv(kv, space, args);
    const old = rowFor(instanceId), lapsed = rowFor(instanceId), row = rowFor(instanceId);
    const drop = (of: EpServeLedgerRow) => jsm.streams.purge(stream, { filter: `${(kv as Bucket).prefix}.${epcredRowKey(endpoint, instanceId, of.credentialId)}` });
    const ids = (rows: EpServeLedgerRow[]) => rows.map(entry => entry.credentialId).sort();
    await provisionEndpointGateOpen(kv, { ...args, principal: row.holderPrincipal });
    for (const next of [old, lapsed, row]) await issuance.stage(next);
    const chunks: Uint8Array[] = [];
    const snapshot = await downloadStreamSnapshot(nc, stream, {
      deliverSubject: `_INBOX.family.${instanceId}`, onChunk: chunk => { chunks.push(chunk); },
    });
    let note: EndpointFamilyCopy | undefined, loads = 0;
    const barrier = endpointRegistrationBarrier(kv, space, { ...args, familyCopy: { load: () => { loads++; return note; }, save: copy => { note = copy; } } });
    const freeze = async () => {
      const token = await barrier.freeze((await barrier.observe())!.revision);
      assert.ok(token);
      return token;
    };
    const successor = { generation: 1, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0 };
    // The copy never sees the first row, which leaves without a marker after the snapshot.
    await drop(old);
    const token = await freeze();
    assert.deepEqual(ids(await barrier.enumerate()), ids([lapsed, row]));
    await barrier.revoke(row);
    assert.ok(await barrier.reopen(token, successor));
    const saved = note!, stored = saved.witness;
    await freeze();
    const warmReads: number[] = [];
    assert.deepEqual(ids(await barrier.enumerate(progress => warmReads.push(progress.received))), ids([lapsed, row]));
    assert.deepEqual(warmReads, [1]);
    await drop(lapsed);
    const afterPurge: number[] = [];
    const remaining = await barrier.enumerate(progress => afterPurge.push(progress.received));
    check("a marker-free stream purge forces a full family read", afterPurge.length === 2 && ids(remaining).join() === row.credentialId);
    await jsm.streams.delete(stream);
    const response = (await nc.request(`$JS.API.STREAM.RESTORE.${stream}`, JSON.stringify(snapshot))).json<{ deliver_subject: string }>();
    const session = { stream, deliverSubject: response.deliver_subject };
    for (const chunk of chunks) await uploadStreamRestoreChunk(nc, session, chunk);
    await finalizeStreamRestore(nc, session);
    // Repeat the same writes on the restored stream of the same broker run: every revision, byte and count
    // the copy knows comes out the same, and only the row it never saw differs.
    await drop(lapsed);
    await freeze();
    await barrier.revoke(row);
    const again = (await kv.get(epcredRowKey(endpoint, instanceId, row.credentialId)))!;
    assert.equal(again.revision, stored.revision);
    assert.equal(rawDigest(again.value), stored.digest);
    loads = 0;
    const restored = await barrier.enumerate();
    check("an older snapshot restored in the same broker run cannot hide a row the copy never saw", loads === 1
      && restored.find(entry => entry.credentialId === old.credentialId)?.state === "active" && ids(restored).join() === ids([old, row]).join());

    await jsm.streams.delete(stream);
    await kvm.create("restore_family_copy", { allow_direct: false });
    await provisionEndpointGateOpen(kv, { ...args, principal: row.holderPrincipal });
    await freeze();
    note = saved;
    check("a recreated stream cannot resurrect the copied family", (await barrier.enumerate()).length === 0);
    await rewrittenRowCase(kvm, rowFor);
  } finally {
    await connection?.close();
    if (broker.exitCode === null && broker.signalCode === null) {
      const exit = once(broker, "exit");
      broker.kill("SIGKILL");
      await exit;
    }
    release();
    rmSync(root, { force: true, recursive: true });
  }
}

/** A bucket may keep older revisions of a row. The removal decides over the current one: here the first row got its key
 *  and the second was revoked after they were written. */
async function rewrittenRowCase(kvm: Kvm, rowFor: (id: string) => EpServeLedgerRow) {
  const kv = await kvm.create("rewritten_rows", { allow_direct: false, history: 2, markerTTL: EP_AUTH_MARKER_TTL_MS });
  const files = { endpoint: ARTIFACTS_ENDPOINT, instanceId: mintLifecycleUid() }, issuance = serveIssuanceGateKv(kv, space, files);
  const exp = Math.floor(Date.now() / 1000) - 25 * 3600, iat = exp - 3600, keys = [newIdentity().id, newIdentity().id];
  const recovered = { ...rowFor(files.instanceId), endpoint: files.endpoint, exp }, revoked = { ...recovered, credentialId: mintLifecycleUid(), credentialKey: keys[1]!, iat };
  const at = (row: EpServeLedgerRow) => epcredRowKey(files.endpoint, files.instanceId, row.credentialId);
  await provisionEndpointGateOpen(kv, { ...files, principal: recovered.holderPrincipal });
  for (const row of [recovered, revoked]) await issuance.stage(row);
  await recordLedgerRowKey(kv, at(recovered), keys[0]!, iat);
  await markLedgerRowRevoked(kv, at(revoked));
  const released: string[] = [];
  const removed = await removeExpiredArtifactsRows(kv, files.instanceId, async (key) => { released.push(key); return true; }).catch((e: Error) => e.message);
  const left = (await Promise.all([recovered, revoked].map(async (row) => (await kv.get(at(row)))?.operation))).filter((operation) => operation !== "PURGE");
  check(`a removal asks once for the key of each row as it stands now, and removes it (removed: ${removed}, asked: ${released.length})`,
    removed === 2 && released.join() === keys.join() && left.length === 0);
}

/** The age of an `artifacts` row is measured by the broker's clock: on a host two days ahead, a credential the broker
 *  still accepts stays in the barrier and keeps its row and its key's record. */
async function clockCases(execFor: (id: string, of: string) => Promise<{ kv: KV }>, rowFor: (id: string) => EpServeLedgerRow, principal: string) {
  const files = { endpoint: ARTIFACTS_ENDPOINT, instanceId: mintLifecycleUid() }, { kv } = await execFor(files.instanceId, files.endpoint);
  const rowOf = (exp: number): EpServeLedgerRow => ({ ...rowFor(files.instanceId), endpoint: files.endpoint, credentialKey: newIdentity().id, iat: exp - 3600, exp });
  const operation = async (row: EpServeLedgerRow) => (await kv.get(epcredRowKey(files.endpoint, files.instanceId, row.credentialId)))?.operation;
  const hostNow = Date.now, now = Math.floor(hostNow() / 1000), old = rowOf(now - 25 * 3600), live = rowOf(now + 3600);
  const issuance = serveIssuanceGateKv(kv, space, files), released: string[] = [];
  await provisionEndpointGateOpen(kv, { ...files, principal });
  for (const row of [old, live]) await issuance.stage(row);
  let listed: EpServeLedgerRow[], removed: number;
  Date.now = () => hostNow() + 2 * 86_400_000;
  try {
    listed = await endpointRegistrationBarrier(kv, space, { ...files, opId: mintLifecycleUid() }).enumerate();
    removed = await removeExpiredArtifactsRows(kv, files.instanceId, async (key) => { released.push(key); return true; });
  } finally { Date.now = hostNow; }
  check("a host clock two days ahead hides no live artifacts credential from the barrier", listed.map(row => row.credentialId).join() === live.credentialId);
  check("a host clock two days ahead removes only the row that expired a day ago by the broker's clock",
    removed === 1 && released.join() === old.credentialKey && await operation(old) === "PURGE" && await operation(live) === "PUT");
}

async function copyCases(execFor: (id: string) => Promise<{ nc: NatsConnection; kv: KV }>,
  rowFor: (id: string) => EpServeLedgerRow, principal: string) {
  const instanceId = mintLifecycleUid(), { nc, kv } = await execFor(instanceId);
  const opId = mintLifecycleUid(), args = { endpoint, instanceId, opId };
  const cold = endpointRegistrationBarrier(kv, space, args);
  const keyOf = (row: EpServeLedgerRow) => epcredRowKey(endpoint, instanceId, row.credentialId);
  let note: EndpointFamilyCopy | undefined, saves = 0;
  const familyCopy = { load: () => note, save: (copy: EndpointFamilyCopy) => { note = copy; saves++; } };
  const cached = endpointRegistrationBarrier(kv, space, { ...args, familyCopy });
  const freeze = async () => {
    const gate = (await cached.observe())!;
    const token = await cached.freeze(gate.revision);
    assert.ok(token);
    return { token, successor: { generation: gate.generation + 1, processEpoch: gate.processEpoch,
      registrationRevision: gate.registrationRevision, nameAuthorityRevision: gate.nameAuthorityRevision } };
  };
  await provisionEndpointGateOpen(kv, { endpoint, instanceId, principal });
  const issuance = serveIssuanceGateKv(kv, space, args);
  const active = rowFor(instanceId), unkeyed = rowFor(instanceId), deleted = rowFor(instanceId);
  const purged = rowFor(instanceId), expired = rowFor(instanceId), bare = rowFor(instanceId);
  for (const row of [active, unkeyed, deleted, purged, expired, bare]) await issuance.stage(row);
  await cold.revoke(unkeyed);
  const historical = Number(process.env.FAMILY_COPY_ROWS ?? 512);
  assert.ok(Number.isInteger(historical) && historical > 0);
  const witness = rowFor(instanceId);
  for (let offset = 0; offset < historical; offset += 32) {
    await Promise.all(Array.from({ length: Math.min(32, historical - offset) }, async () => {
      const row = rowFor(instanceId);
      await issuance.stage(row);
      await cold.revoke(row);
    }));
  }
  await issuance.stage(witness);
  const first = await freeze();
  await cached.enumerate();
  await cached.revoke(witness);
  assert.equal(saves, 0);
  assert.equal(await cached.reopen(first.token - 1, first.successor), false);
  assert.equal(saves, 0);
  assert.equal(await cached.reopen(first.token, first.successor), true);
  assert.equal(saves, 1);
  assert.equal(note!.witness.key, keyOf(witness));
  assert.ok(note!.witness.revision > note!.through);
  const fresh = rowFor(instanceId);
  await issuance.stage(fresh);
  await cold.revoke(active);
  await cold.recordRecoveredKey!(unkeyed.credentialId, newIdentity().id, 1);
  await kv.delete(keyOf(deleted));
  await kv.purge(keyOf(purged));
  const second = await freeze();
  const read = async (barrier: typeof cached) => {
    let rowsRead = 0;
    const { inMsgs, inBytes } = nc.stats(), before = performance.now();
    const rows = await barrier.enumerate(() => { rowsRead++; });
    const after = nc.stats();
    return { rows, rowsRead, inMsgs: after.inMsgs - inMsgs, inBytes: after.inBytes - inBytes, ms: performance.now() - before };
  };
  const full = await read(cold), warm = await read(cached);
  assert.deepEqual(warm.rows, full.rows);
  check("copy reads only six tail entries while retaining the whole updated family", full.rowsRead === historical + 8 && warm.rowsRead === 6
    && full.inMsgs > warm.inMsgs && full.inBytes > warm.inBytes);
  const counts = ({ rows, ...counts }: typeof full) => ({ ...counts, rows: rows.length });
  console.log(JSON.stringify({ historical, full: counts(full), warm: counts(warm) }));

  const compare = async (label: string, barrier = cached) => {
    const actual = await read(barrier), expected = await read(cold);
    assert.deepEqual(actual.rows, expected.rows, label);
    check(label, actual.rowsRead >= expected.rowsRead);
  };
  const original = note!;
  note = { ...original, serverId: `${original.serverId}-other` };
  await compare("another broker run reads the whole family");
  note = { ...original, through: original.witness.revision };
  await compare("a witness that is not newer than the copied read reads the whole family");
  note = undefined;
  await compare("missing or unreadable copy reads the whole family");
  const copied = original.entries.find(entry => entry.key === keyOf(bare));
  assert.ok(copied);
  note = { ...original, entries: original.entries.filter(entry => entry !== copied) };
  await compare("incomplete prefix reads the whole family");
  for (const damaged of [{ exp: undefined }, { state: "unknown" }]) {
    note = { ...original, entries: original.entries.map(entry => entry !== copied ? entry : {
      key: entry.key, operation: entry.operation, revision: entry.revision,
      value: new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(entry.value)), ...damaged })),
    }) };
    await assert.rejects(async () => cached.enumerate(), /does not validate \(id\/holder\/uid\/state\/exp\)/, JSON.stringify(damaged));
  }
  check("copied rows go through the same required expiry and state validation", saves === 1);
  note = original;
  await kv.purge(keyOf(expired), { ttl: "1s" });
  for (let i = 0; i < 40 && await kv.get(keyOf(expired)); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await kv.get(keyOf(expired)), null);
  await compare("expired purge marker forces a complete read");

  const native = kv as Bucket;
  const realGet = native.js.consumers.getPushConsumer.bind(native.js.consumers);
  const interrupted = Object.create(native) as KV;
  let interrupt = false;
  Object.defineProperty(interrupted, "update", { value: kv.update.bind(kv) });
  Object.defineProperty(interrupted, "js", { value: { ...native.js, consumers: { ...native.js.consumers,
    getPushConsumer: async (...args: Parameters<typeof realGet>) => {
      const consumer = await realGet(...args);
      const options = args[1];
      if (!interrupt || (note && (typeof options !== "object" || options.deliver_policy !== DeliverPolicy.StartSequence))) return consumer;
      return Object.assign(Object.create(consumer), { consume: async () => Object.assign((async function* () {})(), { close: async () => {} }) });
    },
  } } });
  // Each barrier has read the whole family once and revokes a row at the end, so it would save any copy left behind.
  const refuseCopy = async (read: string, frozen: typeof second, copy: EndpointFamilyCopy | undefined, row: EpServeLedgerRow) => {
    const cut = endpointRegistrationBarrier(interrupted, space, { ...args, familyCopy });
    interrupt = false;
    await cut.enumerate();
    interrupt = true;
    note = copy;
    await assert.rejects(async () => cut.enumerate(), IncompleteKvScan);
    await cut.revoke(row);
    check(`an interrupted ${read} read saves no copy`, await cut.reopen(frozen.token, frozen.successor) && saves === 1);
  };
  await refuseCopy("tail", second, original, fresh);
  const later = rowFor(instanceId);
  await issuance.stage(later);
  await refuseCopy("full", await freeze(), undefined, later);

  const renewed = rowFor(instanceId);
  await issuance.stage(renewed);
  const third = await freeze();
  await cached.enumerate();
  await cached.revoke(renewed);
  assert.equal(await cached.reopen(third.token, third.successor), true);
  const copy = note!;
  assert.equal(copy.witness.key, keyOf(renewed));
  const fourth = await freeze();
  assert.equal(await cold.reopen(fourth.token, fourth.successor), true);
  await issuance.stage(rowFor(instanceId));
  const fifth = await freeze();
  const kept = await read(cached), whole = await read(cold);
  assert.deepEqual(kept.rows, whole.rows);
  check("a gate that an older version reopened in between keeps the copy exact", kept.rowsRead === 2 && whole.rowsRead > 2);
  assert.equal(await cached.reopen(fifth.token, fifth.successor), true);
  check("a registration that revokes nothing leaves the earlier copy as it is", note === copy);
  const unsaved = rowFor(instanceId);
  await issuance.stage(unsaved);
  const sixth = await freeze();
  let attempts = 0;
  const failing = endpointRegistrationBarrier(kv, space, { ...args,
    familyCopy: { load: () => undefined, save: () => { attempts++; throw new Error("no space left"); } } });
  await failing.enumerate();
  await failing.revoke(unsaved);
  check("a copy that cannot be saved does not stop the reopen", await failing.reopen(sixth.token, sixth.successor) && attempts === 1);
  await freeze();
  const elsewhere = mintLifecycleUid(), other = (await execFor(elsewhere)).kv;
  await provisionEndpointGateOpen(other, { endpoint, instanceId: elsewhere, principal });
  const issuing = serveIssuanceGateKv(other, space, { endpoint, instanceId: elsewhere });
  let busy = true, others = 0;
  const writing = (async () => { for (; busy; others++) await issuing.stage(rowFor(elsewhere)); })();
  while (others < 3) await new Promise(resolve => setTimeout(resolve, 5));
  const before = others, beside = await read(cached), during = others - before;
  busy = false;
  await writing;
  const alone = await read(cold);
  assert.deepEqual(beside.rows, alone.rows);
  check(`rows that another agent writes during the read leave the copy in use (${during} written)`, during > 0 && beside.rowsRead < alone.rowsRead);
  const racing = Object.create(native) as KV;
  const originalDecode = native.jmToWatchEntry.bind(native);
  let purge: Promise<unknown> | undefined;
  Object.defineProperty(racing, "jmToWatchEntry", { value: (...args: Parameters<typeof originalDecode>) => {
    purge ??= kv.purge(keyOf(bare));
    return originalDecode(...args);
  } });
  const raced = endpointRegistrationBarrier(racing, space, { ...args, familyCopy });
  const got = await read(raced);
  await purge;
  const expected = await read(cold);
  assert.deepEqual(got.rows, expected.rows);
  check("a purge while the tail is delivered forces a complete read", !!purge && got.rowsRead > expected.rowsRead);
  const witnessKey = copy.witness.key;
  const witnessed = (await kv.get(witnessKey))!;
  await kv.update(witnessKey, witnessed.value, witnessed.revision);
  await compare("rewritten witness forces a complete read");
}
try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await new Promise(resolve => setTimeout(resolve, 50));
  check("owned loopback broker answers", await isReachable(servers));
  for (const a of [auth, otherAuth]) await setupSpaceStreams({ servers, space: a.space, creds: await mintCreds(a, newIdentity(), "provisioner") });
  const open = async (creds: string): Promise<NatsConnection> => {
    const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
    connections.push(nc); return nc;
  };
  const provisioner = await open(await mintCreds(auth, newIdentity(), "provisioner"));
  const jsm = await jetstreamManager(provisioner);
  const other = await open(await mintCreds(otherAuth, newIdentity(), "provisioner"));
  await (await new Kvm(other).open(epAuthBucket(otherSpace))).status();
  check("other account's auth bucket genuinely exists", true);
  const execFor = async (instanceId: string, of = endpoint) => {
    const nc = await open(await mintCreds(auth, newIdentity(), "endpoint-serve-executor", {
      endpointServeExecutor: { endpoint: of, instanceId }, expiresInSeconds: 60,
    }));
    return { nc, kv: await new Kvm(nc).open(epAuthBucket(space)) };
  };
  // Same seedless signer/profile/options as auth service prepare: the remote side keeps its seed.
  const remoteFor = async (instanceId: string) => {
    const identity = newIdentity(), owner = `u_${"a".repeat(26)}`, actor = remoteManagerActors(instanceId).executor;
    const issued = await mintPublicUserJwt(auth, identity.id, "remote-manager", {
      remoteManager: { instanceId, owner, actor }, principal: { owner, actor },
      lifecycleUid: mintLifecycleUid(), expiresInSeconds: 5 * 60,
    });
    const nc = await open(credsFromJwt(issued.jwt, identity));
    return { nc, kv: await new Kvm(nc).open(epAuthBucket(space)) };
  };
  const principal = principalKey(DEV_OWNER, "holder").key;
  const rowFor = (instanceId: string): EpServeLedgerRow => ({
    credentialId: mintLifecycleUid(), credentialKey: "", holderPrincipal: principal, endpoint, lifecycleUid: instanceId,
    sourceChain: ["root"], state: "active", exp: Math.floor(Date.now() / 1000) + 3600,
    generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
  });
  const foreignId = mintLifecycleUid(), foreign = await execFor(foreignId);
  await provisionEndpointGateOpen(foreign.kv, { endpoint, instanceId: foreignId, principal });
  await serveIssuanceGateKv(foreign.kv, space, { endpoint, instanceId: foreignId }).stage(rowFor(foreignId));
  const measure = async (nc: NatsConnection, work: () => EpServeLedgerRow[] | Promise<EpServeLedgerRow[]>) => {
    const request = nc.request.bind(nc); let rpcRequests = 0;
    nc.request = (...args: Parameters<typeof request>) => { rpcRequests++; return request(...args); };
    const before = nc.stats().outMsgs, wall = performance.now(), cpu = process.cpuUsage();
    try {
      const rows = await work(), elapsed = process.cpuUsage(cpu), totalPublishes = nc.stats().outMsgs - before;
      return { rows, rpcRequests, totalPublishes, nonRpcPublishes: totalPublishes - rpcRequests,
        wallMs: performance.now() - wall, cpuMs: (elapsed.user + elapsed.system) / 1000 };
    } finally { nc.request = request; }
  };
  const deniedPublish = async (nc: NatsConnection, subject: string, name: string) => {
    const watch = openPublishDenialWatch(nc, subject, error => error, name);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      nc.publish(subject);
      const error = await Promise.race([watch.denied.catch(error => error), new Promise<unknown>(resolve => {
        timer = setTimeout(() => resolve(new Error("broker denial not observed")), 5000);
      })]);
      check(name, error instanceof PermissionViolationError && error.subject === subject);
    } finally { clearTimeout(timer); watch.release(); }
  };
  const costs: number[] = [], remoteCosts: number[] = [];
  for (const count of [0, 7905, 12753]) {
    const instanceId = mintLifecycleUid(), setup = await execFor(instanceId);
    await provisionEndpointGateOpen(setup.kv, { endpoint, instanceId, principal });
    const writer = serveIssuanceGateKv(setup.kv, space, { endpoint, instanceId });
    const barrier = endpointRegistrationBarrier(setup.kv, space, { endpoint, instanceId, opId: mintLifecycleUid() });
    const expected = new Set<string>();
    for (let start = 0; start < count; start += 16) await Promise.all(Array.from({ length: Math.min(16, count - start) }, async () => {
      const row = rowFor(instanceId); expected.add(row.credentialId); await writer.stage(row); await barrier.revoke(row);
    }));
    const before = await setup.kv.get(epgateKey(endpoint, instanceId));
    const consumersBefore = (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count;
    const reads: { received: number; expected: number }[] = [];
    const measured = await measure(setup.nc, () => barrier.enumerate(progress => { reads.push(progress); })), { rows } = measured;
    check(`${count}: enumeration reports each row as it arrives`, reads.length === count && reads.every((read, i) => read.received === i + 1 && read.expected === count));
    record({ count, ...measured, rows: rows.length });
    costs.push(measured.rpcRequests);
    check(`${count}: exact retained family including revoked rows`, rows.length === count && new Set(rows.map(row => row.credentialId)).size === count && rows.every(row => expected.has(row.credentialId) && row.state === "revoked" && row.endpoint === endpoint && row.lifecycleUid === instanceId));
    const after = await setup.kv.get(epgateKey(endpoint, instanceId));
    check(`${count}: enumeration leaves the gate unchanged`, before?.revision === after?.revision && Buffer.from(before!.value).equals(Buffer.from(after!.value)));
    check(`${count}: scan reclaims its native consumer`, (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count === consumersBefore);
    const remote = await remoteFor(instanceId);
    const remoteMeasured = await measure(remote.nc, () => endpointRegistrationBarrier(remote.kv, space, { endpoint, instanceId, opId: mintLifecycleUid() }).enumerate());
    const remoteRows = remoteMeasured.rows;
    remoteCosts.push(remoteMeasured.rpcRequests); record({ count, profile: "remote-manager-executor", ...remoteMeasured, rows: remoteRows.length });
    check(`${count}: host-signed remote executor sees the same exact family`, remoteRows.length === count && new Set(remoteRows.map(value => value.credentialId)).size === count && remoteRows.every(value => expected.has(value.credentialId) && value.state === "revoked"));
    check(`${count}: remote executor deletes its scan consumer`, (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count === consumersBefore);
    let remoteDenied: unknown;
    try { await (await new Kvm(remote.nc).open(epAuthBucket(otherSpace))).status(); } catch (error) { remoteDenied = error; }
    check(`${count}: remote executor cannot read the other account`, remoteDenied instanceof Error && /Permissions Violation/.test(remoteDenied.message));
    await deniedPublish(setup.nc, `$JS.FC.KV_${recordsBucket(space)}.probe`, `${count}: CLI flow control cannot reach another stream`);
    await deniedPublish(setup.nc, `$JS.FC.KV_${epAuthBucket(otherSpace)}.probe`, `${count}: CLI flow control cannot reach another account`);
    let foreignWrite: unknown;
    try { await provisionEndpointGateOpen(setup.kv, { endpoint, instanceId: foreignId, principal }); } catch (error) { foreignWrite = error; }
    check(`${count}: CLI data writes stay instance-key-pinned`, foreignWrite instanceof Error && /Permissions Violation/.test(foreignWrite.message));
    let denied: unknown;
    try { await (await new Kvm(setup.nc).open(epAuthBucket(otherSpace))).status(); } catch (error) { denied = error; }
    check(`${count}: native broker refuses another account's stream`, denied instanceof Error && /Permissions Violation/.test(denied.message));
  }
  check("large retained families do not add per-row API requests", costs[2]! <= costs[1]! + 2);

  check("remote executor also avoids per-row API requests", remoteCosts[2]! <= remoteCosts[1]! + 2);

  const instanceId = mintLifecycleUid(), active = await remoteFor(instanceId);
  await provisionEndpointGateOpen(active.kv, { endpoint, instanceId, principal });
  const writer = serveIssuanceGateKv(active.kv, space, { endpoint, instanceId });
  const row = rowFor(instanceId); await writer.stage(row);
  const barrier = endpointRegistrationBarrier(active.kv, space, { endpoint, instanceId, opId: mintLifecycleUid() });
  const observed = await barrier.observe(); assert.ok(observed);
  const frozen = await barrier.freeze(observed.revision); assert.notEqual(frozen, null);
  check("freeze still defeats an earlier mint commit", !await writer.commit(observed.revision));
  check("frozen family retains active credential evidence", (await barrier.enumerate()).some(value => value.credentialId === row.credentialId && value.state === "active"));
  await Promise.all([barrier.enumerate(), barrier.revoke(row)]);
  check("fresh scan observes concurrent revoke after it settles", (await barrier.enumerate()).every(value => value.state === "revoked"));
  check("missing evictor still refuses verification", (await barrier.evict([principal])).every(value => value === false));
  check("stale freeze token still loses reopen", !await barrier.reopen(frozen! - 1, { generation: 1, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0 }));

  // A real consumer and bind count; only the clean premature end is a detector seam, as in kv-scan.smoke.
  const bucket = active.kv as Bucket, realGet = bucket.js.consumers.getPushConsumer.bind(bucket.js.consumers);
  const victim = Object.create(bucket) as KV;
  Object.defineProperty(victim, "js", { value: { ...bucket.js, consumers: { ...bucket.js.consumers,
    getPushConsumer: async (...args: Parameters<typeof realGet>): Promise<PushConsumer> => {
      const oc = await realGet(...args);
      return Object.assign(Object.create(oc), { consume: async () => Object.assign((async function* () {})(), { close: async () => {} }) });
    },
  } } });
  const beforeCut = (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count;
  let cut: unknown;
  try { await endpointRegistrationBarrier(victim, space, { endpoint, instanceId, opId: mintLifecycleUid() }).enumerate(); } catch (error) { cut = error; }
  check("incomplete family never becomes a complete empty answer", cut instanceof IncompleteKvScan && cut.expected > 0);
  check("incomplete family scan cleans up its consumer", (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count === beforeCut);
  const malformedId = mintLifecycleUid();
  await active.kv.create(epcredRowKey(endpoint, instanceId, malformedId), new TextEncoder().encode("{}"));
  let malformed: unknown;
  try { await barrier.enumerate(); } catch (error) { malformed = error; }
  check("malformed family evidence still refuses", malformed instanceof Error);
  check("parsing refusal leaves no scan consumer", (await jsm.streams.info(`KV_${epAuthBucket(space)}`)).state.consumer_count === beforeCut);
  await clockCases(execFor, rowFor, principal);
  await copyCases(remoteFor, rowFor, principal);
  await restoreCases(mintLifecycleUid(), rowFor);
} finally {
  for (const nc of connections) await nc.close().catch(() => {});
  const exited = broker.exitCode === null && broker.signalCode === null ? once(broker, "exit") : Promise.resolve();
  broker.kill("SIGKILL"); await exited; releaseBroker();
  if (evidence) writeFileSync(join(dir, "OUTCOME.json"), JSON.stringify({ passed, port, brokerExited: true }) + "\n", { mode: 0o600 });
  else rmSync(dir, { recursive: true, force: true });
}
assert.equal(passed, 67, "all family scan cells ran");
// A tally the shard runner reads, so `smoke:ep-serve-gate`, which runs this after its own tally,
// does not end on check rows that no tally covers.
console.log(`ENDPOINT FAMILY SCAN: ${passed} checks passed`);
