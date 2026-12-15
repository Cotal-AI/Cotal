/** Remote keeper issuance through the real human HTTP and pooled control doors, with native NATS
 * permission enforcement and delivery-admin eviction. Run with auth's tsx from the auth package. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  chatSubject, credentialIdOf, credsClaims, credsFromJwt, epAuthBucket, epcredRowKey, epgateKey,
  isPresenceRow, lifecycleHeadKey, managedRetirementOpId, mintCreds, mintLifecycleUid, newIdentity, openRecordsBucket,
  parseEndpointGate, parseLedgerRow, presenceAsleepKeySubject, presenceBucket, readRecordLeader,
  remoteManagerRegistrationProof,
  setupSpaceStreams, unicastSubject, type Identity, type LifecycleMapping, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest, type RemoteManagerMaintenanceRequest, type RemoteManagerMaintenanceResult,
} from "@cotal-ai/core";
import * as core from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { managerClusterArtifacts, registerRemoteManagerAuthority, remoteManagerClient } from "../../manager/dist/index.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, startAuthService } from "../src/index.js";
import { openAuthorityClient, remoteManagerIssuerGrants } from "../src/authority-client.js";
import { startHostedAuthFixture, type HostedAuthAccount } from "./_hosted-auth-fixture.js";

const fx = await startHostedAuthFixture("keep-presence", 1);
const account = fx.accounts[0]!;
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const dial = (creds: string, id: string) => connect({
  servers: fx.servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
  inboxPrefix: `_INBOX_${id}`, reconnect: false, timeout: 5000,
});
type Service = Awaited<ReturnType<typeof startAuthService>>;
type ManagerState = ReturnType<typeof remoteManagerClient.loadOrCreateRemoteManagerIdentity>;
type AuthorityCall = (request: RemoteManagerAuthorityRequest) => Promise<RemoteManagerAuthorityMaterial>;
type MaintenanceCall = (request: RemoteManagerMaintenanceRequest) => Promise<RemoteManagerMaintenanceResult>;

let pass = 0, fail = 0;
async function cell(name: string, run: () => Promise<void>) {
  try { await run(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.error(`  ✗ ${name}: ${error instanceof Error ? error.stack : String(error)}`); }
}

async function idpFor(account: HostedAuthAccount) {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "keeper-fixture", alg: "EdDSA" };
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    rmSync(join(account.stateDir, "idp.json"));
    ensurePinnedIdp(account.stateDir, `${origin}/api/auth`);
    const subject = "keeper-human";
    const secret = await loadOwnerSecret(account.store, account.space);
    assert.ok(secret);
    const owner = deriveOwnerForIdpSubject(secret, origin, subject);
    grantActor(account.stateDir, { owner, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] });
    const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
      .setAudience(origin).setSubject(subject).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    return { owner, idpToken, close: () => server.close() };
  } catch (error) {
    server.close();
    throw error;
  }
}

function humanDoor(service: Service, idpToken: string) {
  return async <T>(request: RemoteManagerAuthorityRequest | RemoteManagerMaintenanceRequest): Promise<T> => {
    const response = await fetch(`${service.url}/manager-service-authority`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
      body: JSON.stringify({ idpToken, request }), signal: AbortSignal.timeout(25_000),
    });
    const body = await response.json() as T & { error?: string };
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.error ?? "refused"}`);
    return body;
  };
}

async function provisionManager(state: ManagerState, call: AuthorityCall) {
  const prepared = await call(remoteManagerClient.remoteManagerAuthorityRequest(state, "cli", "prepare"));
  const owner = prepared.owner;
  const registered = await registerRemoteManagerAuthority({
    space: account.space, server: fx.servers, owner, instanceId: state.instanceId, serveActor: prepared.actors.serve,
    prepareCreds: remoteManagerClient.materialCredential(prepared, "executor", state.identities.executor),
    tlsRequired: false, evict: async (principals) => { assert.deepEqual(principals, []); return []; },
  });
  const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
  const active = await call(remoteManagerClient.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
  }));
  return { owner, serveEpoch: registered.processEpoch,
    serveCreds: remoteManagerClient.materialCredential(active, "serve", state.identities.serve) };
}

async function within<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(label)), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function rejectDm(nc: NatsConnection, subject: string) {
  let sub: ReturnType<NatsConnection["subscribe"]> | undefined;
  const refused = new Promise<Error>((resolve) => {
    sub = nc.subscribe(subject, { callback: error => { if (error) resolve(error); } });
  });
  try {
    const error = await within(refused, "no broker subscription refusal");
    assert.match(error.message, /permissions violation/i);
  } finally { sub?.unsubscribe(); }
}

async function verifyKeeper(args: {
  state: ManagerState; request: RemoteManagerAuthorityRequest; issued: RemoteManagerAuthorityMaterial;
  identity: Identity; owner: string; serveCreds: string; maintain: MaintenanceCall; reader: NatsConnection;
}) {
  const { state, request, issued, identity, owner, serveCreds, maintain, reader } = args;
  assert.ok(request.keeper);
  const target = request.keeper.target, { space } = account;
  const profile = issued.credentials.presenceKeeper;
  assert.ok(profile);
  const principal = core.remoteManagerKeeperPrincipal(owner, state.instanceId, target.actor);
  assert.equal(issued.owner, owner);
  assert.equal(issued.operation, "keepPresence");
  assert.equal(issued.serveEpoch, request.serveEpoch);
  assert.deepEqual(issued.keeper, request.keeper);
  assert.deepEqual(Object.keys(issued.credentials), ["presenceKeeper"]);
  const creds = credsFromJwt(profile.jwt, identity);
  const claims = credsClaims(creds);
  assert.equal(claims.sub, identity.id);
  assert.equal(profile.exp, claims.exp);
  assert.equal(issued.expiresAt, profile.exp * 1000);
  assert.ok(profile.exp > issued.issuedAt / 1000 && profile.exp <= Math.floor(issued.issuedAt / 1000) + 3600);
  const authKv = await new Kvm(reader).open(epAuthBucket(space));
  const key = epcredRowKey("manager", state.instanceId, credentialIdOf(profile.jwt));
  const row = await authKv.get(key);
  assert.ok(row, "issuance must be ledgered before returning the JWT");
  const ledger = parseLedgerRow(row.value, key);
  assert.equal(ledger.holderPrincipal, principal);
  assert.equal(ledger.credentialId, credentialIdOf(profile.jwt));
  assert.equal(ledger.exp, profile.exp);
  assert.equal(ledger.state, "active");

  const keeper = await dial(creds, identity.id);
  try {
    const serve = await dial(serveCreds, state.identities.serve.id);
    try {
      const ts = Date.now(), key = `${owner}.${target.actor}`;
      const asleep = { card: { id: key, name: target.actor, kind: "agent" }, status: "asleep",
        sleep: { at: ts }, ts, lifecycleUid: target.lifecycleUid };
      await keeper.request(presenceAsleepKeySubject(space, owner, target.actor), encode(asleep), { timeout: 2000 });
      const stored = await (await jetstreamManager(reader)).streams.getMessage(`KV_${presenceBucket(space)}`, {
        last_by_subj: presenceAsleepKeySubject(space, owner, target.actor),
      });
      assert.ok(stored);
      const observed = JSON.parse(new TextDecoder().decode(stored.data)) as unknown;
      assert.ok(isPresenceRow(observed, key));
      assert.deepEqual(observed, asleep);
      for (const subject of [presenceAsleepKeySubject(space, owner, "other"), chatSubject(space, owner, target.actor, "general")])
        await assert.rejects(() => keeper.request(subject, new Uint8Array(), { timeout: 2000 }), /permissions violation/i);
      await rejectDm(keeper, unicastSubject(space, owner, target.actor, owner, "other"));
      const eviction = await maintain(remoteManagerClient.remoteManagerMaintenanceRequest(state, "cli",
        "evict-family-principal", state.instanceId, [principal]));
      assert.equal(eviction.evictions?.length, 1);
      const result = eviction.evictions![0]!;
      assert.equal(result.principal, principal);
      assert.equal(result.verifiedGone, true, result.note);
      assert.equal(result.scanComplete, true);
      assert.equal(result.remaining, 0);
      assert.equal(result.kicked, 1);
      await within(keeper.closed(), "the keeper did not observe its broker disconnect");
      assert.ok(keeper.isClosed());
      await within(serve.flush(), "the serving connection did not answer after eviction");
      assert.ok(!serve.isClosed());
    } finally { await serve.close(); }
  } finally { await keeper.close(); }
}

async function exerciseKeeper(state: ManagerState, call: AuthorityCall, maintain: MaintenanceCall, reader: NatsConnection, platform: boolean) {
  const { owner, serveEpoch, serveCreds } = await provisionManager(state, call);
  const label = platform ? "platform" : "human";
  assert.ok(owner.startsWith(platform ? "p_" : "u_"));
  const records = await openRecordsBucket(reader, account.space);
  const identity = newIdentity();
  const target = { owner, actor: "sleeper", lifecycleUid: mintLifecycleUid() };
  for (const [actor, phase] of [[target.actor, "active"], ["retired", "retired"], ["retiring", "retiring"]] as const) {
    const lifecycleUid = actor === target.actor ? target.lifecycleUid : mintLifecycleUid();
    const head: LifecycleMapping = { owner, actor, lifecycleUid, managerInstance: state.instanceId, processEpoch: 1,
      ...(phase === "retiring" ? { state: phase, op: { kind: "retirement", opId: managedRetirementOpId(lifecycleUid) } } : { state: phase }) };
    await records.create(lifecycleHeadKey(owner, actor), encode(head));
  }
  const request = {
    ...remoteManagerClient.remoteManagerAuthorityRequest(state, "cli", "keepPresence", {
      registrationProof: remoteManagerRegistrationProof(owner, state),
    }), serveEpoch, keeper: { id: identity.id, target },
  };
  await cell(`${label} keeper is confined and verified-evicted without touching serve`, async () => {
    await verifyKeeper({ state, request, issued: await call(request), identity, owner, serveCreds, maintain, reader });
  });
  if (platform) return;

  const proof = remoteManagerRegistrationProof(`u_${"z".repeat(26)}`, state);
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["wrong registration proof", { registrationProof: proof }, /proof does not match/i],
    ["stale serve epoch", { serveEpoch: serveEpoch + 1 }, /epoch .* stale/i],
    ["negative serve epoch", { serveEpoch: -1 }, /non-negative safe serveEpoch/i],
    ["unsafe serve epoch", { serveEpoch: Number.MAX_SAFE_INTEGER + 1 }, /non-negative safe serveEpoch/i],
    ["missing serve epoch", { serveEpoch: undefined }, /non-negative safe serveEpoch/i],
    ["missing keeper", { keeper: undefined }, /requires keeper/i],
    ["foreign owner", { keeper: { id: identity.id, target: { ...target, owner: `u_${"z".repeat(26)}` } } }, /authenticated owner/i],
    ["missing lifecycle", { keeper: { id: identity.id, target: { ...target, actor: "missing" } } }, /current active lifecycle/i],
    ["mismatched lifecycle", { keeper: { id: identity.id, target: { ...target, lifecycleUid: mintLifecycleUid() } } }, /current active lifecycle/i],
    ["duplicate nkey", { keeper: { id: state.identities.serve.id, target } }, /identities must be distinct/i],
    ["bad keeper nkey", { keeper: { id: "invalid", target } }, /user nkey/i],
    ["unknown envelope field", { profile: "supervisor" }, /unknown field.*profile/i],
    ["unknown keeper field", { keeper: { id: identity.id, target, profile: "supervisor" } }, /requires keeper/i],
    ["unknown target field", { keeper: { id: identity.id, target: { ...target, profile: "supervisor" } } }, /exact target/i],
    ["keeper on another operation", { operation: "renew", serveEpoch: undefined }, /must not carry keeper/i],
    ["serve epoch on another operation", { operation: "renew", keeper: undefined }, /must not carry .*serveEpoch/i],
  ];
  const jsm = await jetstreamManager(reader);
  for (const actor of ["retired", "retiring"]) {
    const head = await readRecordLeader(jsm, account.space, lifecycleHeadKey(owner, actor));
    assert.ok(head);
    const { lifecycleUid } = head.value as LifecycleMapping;
    cases.push([`${actor} lifecycle`, { keeper: { id: identity.id, target: { owner, actor, lifecycleUid } } }, /current active lifecycle/i]);
  }
  for (const [name, patch, message] of cases)
    await cell(`${label} refuses ${name}`, async () => { await assert.rejects(() => call({ ...request, ...patch }), message); });

  const authKv = await new Kvm(reader).open(epAuthBucket(account.space));
  const key = epgateKey("manager", state.instanceId), gate = await authKv.get(key);
  assert.ok(gate);
  const current = parseEndpointGate(gate.value, key);
  assert.equal(current.state, "open");
  await authKv.update(key, encode({ ...current, state: "retired", op: { kind: "retirement", opId: managedRetirementOpId(state.lifecycleUid) } }), gate.revision);
  await cell("human refuses a retired manager gate", async () => {
    await assert.rejects(() => call(request), /no current open manager gate/i);
  });
  await cell("keeper principals are deterministic and separated by manager and target", async () => {
    const actor = core.remoteManagerKeeperActor(state.instanceId, target.actor);
    assert.equal(actor.length, 45);
    assert.equal(core.remoteManagerKeeperActor(state.instanceId, target.actor), actor);
    assert.notEqual(core.remoteManagerKeeperActor(mintLifecycleUid(), target.actor), actor);
    assert.notEqual(core.remoteManagerKeeperActor(state.instanceId, "other"), actor);
    assert.notEqual(core.remoteManagerKeeperPrincipal(owner, state.instanceId, target.actor), current.principal);
  });
}

let service: Service | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let idp: Awaited<ReturnType<typeof idpFor>> | undefined;
let reader: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
try {
  const { space, accountPublicKey, store, stateDir, auth } = account;
  idp = await idpFor(account);
  const human = remoteManagerClient.loadOrCreateRemoteManagerIdentity(join(fx.dir, "human"), space);
  const platform = remoteManagerClient.loadOrCreateRemoteManagerIdentity(join(fx.dir, "platform"), space);
  const assignment = { v: 1 as const, space, accountPublicKey, instanceId: platform.instanceId,
    lifecycleUid: platform.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
  await setupSpaceStreams({ servers: fx.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: fx.servers, auth, reloadStoreIdentity: store.identity });
  service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
    servers: fx.servers, stateDir, store, storeIdentity: store.identity, platformControl: { observeAssignment: async () => assignment } });
  reader = await openAuthorityClient({ server: fx.servers, space,
    dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! }, label: "keeper-fixture", log: () => {},
    grants: id => {
      const base = remoteManagerIssuerGrants(space, id);
      return { publish: [...base.publish, `$JS.API.STREAM.MSG.GET.KV_${presenceBucket(space)}`], subscribe: base.subscribe };
    } });
  const post = humanDoor(service, idp.idpToken);
  const door = service.platformControlAuthority;
  assert.ok(door);
  const pooled = <R extends RemoteManagerAuthorityRequest | RemoteManagerMaintenanceRequest>(request: R) =>
    door({ v: 1, kind: "platform-control-authority", space, accountPublicKey, assignmentRevision: 1, request });
  await exerciseKeeper(human, post, post, reader.nc, false);
  await exerciseKeeper(platform, pooled, pooled, reader.nc, true);
} finally {
  try {
    try { await reader?.close(); } finally { await service?.close(); }
  } finally {
    try { await delivery?.stop(); } finally {
      idp?.close();
      await fx.close();
    }
  }
}
console.log(`remote keepPresence: ${pass} passed, ${fail} failed`);
assert.equal(fail, 0);
assert.equal(pass, 22);
emitSentinel({ passed: pass, failed: fail });
