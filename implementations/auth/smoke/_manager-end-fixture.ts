/** One space on a real broker with its auth service and delivery daemon, and made-up people who run
 *  their own Managers in it: the ground for the end of a person's Manager instances (SPEC 13.1). */
import assert from "node:assert/strict";
import { cpSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { jetstreamManager, type StoredMsg } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  credsFromJwt, epAuthBucket, epgateKey, lifecycleHeadKey, managedRetirementOpId, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, openRecordsBucket, principalKey, remoteManagerActors, remoteManagerKeeperPrincipal,
  remoteManagerRegistrationProof, setupSpaceStreams, walkKvLatest, type Identity, type LifecycleMapping, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest,
} from "@cotal-ai/core";
import { revokeUserKeysAtBroker } from "@cotal-ai/workspace";
import { managerClusterArtifacts, registerRemoteManagerAuthority, remoteManagerClient, type RemoteManagerIdentityState } from "../../manager/dist/index.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { deriveOwnerForIdpSubject, endOwnManagers, ensurePinnedIdp, grantActor, loadOwnerSecret, ownManagerInstances, revokeActor, startAuthService, type AuthServiceHandle, type EndedManagers } from "../src/index.js";
import { openAuthorityClient, type AuthorityClient } from "../src/authority-client.js";
import { MANAGER_KEY_PREFIX, MANAGER_OWNER_ROW } from "../src/manager-keys.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

export const nowSec = (): number => Math.floor(Date.now() / 1000);
export const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const quiet = () => {};

/** One credential the authority plane signed: its key, whose it is and what connects with it. */
export interface Credential { name: string; id: string; principal: string; jwt: string; exp: number; creds: string }
export interface Person { name: string; owner: string; ask: (request: RemoteManagerAuthorityRequest) => Promise<RemoteManagerAuthorityMaterial> }
export interface OwnManager { state: RemoteManagerIdentityState; instanceId: string; credentials: Credential[] }
export interface RegisteredManager extends OwnManager { processEpoch: number; nextRegistrationProof: string }
/** A request for one credential on a fresh key. */
export interface Moment {
  name: "sessionServing" | "retirementRequester" | "presenceKeeper" | "transferReader";
  identity: Identity;
  principal: string;
  request: RemoteManagerAuthorityRequest;
}
export interface End extends EndedManagers { revoked: string[] }

const credentialOf = (name: string, principal: string, identity: Identity, issued: { jwt: string; exp: number } | undefined): Credential => {
  assert.ok(issued, `no ${name} credential`);
  return { name, id: identity.id, principal, jwt: issued.jwt, exp: issued.exp, creds: credsFromJwt(issued.jwt, identity) };
};

async function identityProvider() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "manager-end", alg: "EdDSA" };
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const signIn = (subject: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin)
    .setAudience(origin).setSubject(subject).setIssuedAt().setExpirationTime("30m").sign(privateKey);
  return { origin, signIn, close: () => server.close() };
}

export async function startManagerEndFixture() {
  const fx = await startHostedAuthFixture("manager-end", 1, { fullResolver: true });
  const { space, accountPublicKey, store, stateDir, auth } = fx.accounts[0]!;
  const bucket = epAuthBucket(space), dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed! };
  const idp = await identityProvider();
  const secret = await loadOwnerSecret(store, space);
  assert.ok(secret);
  rmSync(join(stateDir, "idp.json"));
  ensurePinnedIdp(stateDir, `${idp.origin}/api/auth`);
  await setupSpaceStreams({ servers: fx.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  let service: AuthServiceHandle | undefined, delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let harness: AuthorityClient | undefined, store_: KV | undefined;
  const open = new Set<NatsConnection>();
  /** Runs when the delivery daemon is about to evict. A throw makes that eviction fail. */
  const hooks: { evict?: () => void } = {};

  const kv = (): KV => { assert.ok(store_); return store_; };
  const startService = async () => {
    service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space, servers: fx.servers,
      stateDir, store, storeIdentity: store.identity });
  };
  const start = async () => {
    delivery = await bootDeliveryDaemon({ space, servers: fx.servers, auth, reloadStoreIdentity: store.identity, onEvict: () => hooks.evict?.() });
    await startService();
    harness = await openAuthorityClient({ server: fx.servers, space, dataAccount, label: `harness:${space}`,
      grants: () => ({ publish: [">"], subscribe: [">"] }), log: quiet });
    store_ = await new Kvm(harness.nc).open(bucket, { allow_direct: false });
  };
  const stop = async () => {
    for (const nc of open) await nc.close();
    open.clear();
    await harness?.close();
    await service?.close();
    await delivery?.stop();
    harness = service = delivery = store_ = undefined;
  };

  const dial = async (creds: string, id: string): Promise<NatsConnection> => {
    const nc = await connect({ servers: fx.servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
      inboxPrefix: `_INBOX_${id}`, reconnect: false, timeout: 5000 });
    open.add(nc);
    return nc;
  };
  const fixture = {
    space, bucket, servers: fx.servers, dataAccount, auth, hooks, kv, startService, dial,
    nc: (): NatsConnection => { assert.ok(harness); return harness.nc; },
    stopService: async () => { await service?.close(); service = undefined; },

    ownerOf: (name: string): string => deriveOwnerForIdpSubject(secret, idp.origin, name),
    join: ({ owner }: { owner: string }) => { grantActor(stateDir, { owner, actor: "cli", scope: ["supervise"], allowSubscribe: [], allowPublish: [] }); },
    leave: ({ owner }: { owner: string }) => { assert.ok(revokeActor(stateDir, owner, "cli")); },
    /** A signed-in person who may run Managers here. */
    async person(name: string): Promise<Person> {
      const owner = fixture.ownerOf(name), idpToken = await idp.signIn(name);
      fixture.join({ owner });
      return { name, owner, ask: async (request) => {
        assert.ok(service);
        const response = await fetch(`${service.url}/manager-service-authority`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
          body: JSON.stringify({ idpToken, request }), signal: AbortSignal.timeout(25_000),
        });
        const body = await response.json() as RemoteManagerAuthorityMaterial & { error?: string; refusal?: string };
        if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${body.error ?? "refused"}`), { refusal: body.refusal });
        return body;
      } };
    },
    request: (manager: { state: RemoteManagerIdentityState }, operation: RemoteManagerAuthorityRequest["operation"],
      coordinates: Parameters<typeof remoteManagerClient.remoteManagerAuthorityRequest>[3] = {}): RemoteManagerAuthorityRequest =>
      remoteManagerClient.remoteManagerAuthorityRequest(manager.state, "cli", operation, coordinates),

    /** What a computer records before its Manager asks for anything. */
    identity: (label: string): RemoteManagerIdentityState => remoteManagerClient.loadOrCreateRemoteManagerIdentity(join(fx.dir, label), space),
    /** A Manager instance of this person that prepared: its gate is open and it holds two credentials. */
    async prepare(person: Person, label: string): Promise<OwnManager> {
      const state = fixture.identity(label), { instanceId } = state;
      const { credentials } = await person.ask(fixture.request({ state }, "prepare")), actors = remoteManagerActors(instanceId);
      return { state, instanceId, credentials: (["supervisor", "executor"] as const).map((name) =>
        credentialOf(name, principalKey(person.owner, actors[name]).key, state.identities[name], credentials[name])) };
    },
    /** Its registration too: all five standing credentials, and what a renewal has to prove. */
    async register(person: Person, label: string): Promise<RegisteredManager> {
      const manager = await fixture.prepare(person, label), { state, instanceId, credentials } = manager, actors = remoteManagerActors(instanceId);
      const { processEpoch } = await registerRemoteManagerAuthority({
        space, server: fx.servers, owner: person.owner, instanceId, serveActor: actors.serve,
        prepareCreds: credentials.find(({ name }) => name === "executor")!.creds, tlsRequired: false,
        evict: async (principals) => { assert.deepEqual(principals, []); return []; },
      });
      const cluster = managerClusterArtifacts(), contractArtifacts = [cluster.document, cluster.manifest];
      const active = await person.ask(fixture.request(manager, "activate", {
        registrationProof: remoteManagerRegistrationProof(person.owner, state, contractArtifacts), contractArtifacts,
      }));
      assert.ok(active.nextRegistrationProof);
      for (const name of ["serve", "goalWriter", "sessionLedger"] as const)
        credentials.push(credentialOf(name, principalKey(person.owner, actors[name]).key, state.identities[name], active.credentials[name]));
      return { ...manager, processEpoch, nextRegistrationProof: active.nextRegistrationProof };
    },
    /** The four requests for a credential on a key of its own, each naming one fresh key. */
    async moments(person: Person, manager: RegisteredManager): Promise<Moment[]> {
      const { owner } = person, { state, instanceId, processEpoch: serveEpoch } = manager;
      const target = { owner, actor: "helper", lifecycleUid: mintLifecycleUid() }, serve = principalKey(owner, remoteManagerActors(instanceId).serve).key;
      const head: LifecycleMapping = { ...target, managerInstance: instanceId, processEpoch: 1, state: "active" };
      await (await openRecordsBucket(fixture.nc(), space)).put(lifecycleHeadKey(owner, target.actor), encode(head));
      const registrationProof = remoteManagerRegistrationProof(owner, state);
      const [session, requester, keeper, transfer] = [newIdentity(), newIdentity(), newIdentity(), newIdentity()];
      return [
        { name: "sessionServing", identity: session, principal: serve, request: fixture.request(manager, "session", { registrationProof,
          session: { id: session.id, endpoint: "manager", sessionId: mintLifecycleUid(), epoch: serveEpoch, exp: nowSec() + 3600 } }) },
        { name: "retirementRequester", identity: requester, principal: serve, request: fixture.request(manager, "retire", { registrationProof,
          retirement: { id: requester.id, target, opId: managedRetirementOpId(target.lifecycleUid), serveEpoch } }) },
        { name: "presenceKeeper", identity: keeper, principal: remoteManagerKeeperPrincipal(owner, instanceId, target.actor),
          request: fixture.request(manager, "keepPresence", { registrationProof, serveEpoch, keeper: { id: keeper.id, target } }) },
        { name: "transferReader", identity: transfer, principal: serve, request: fixture.request(manager, "transferReader", { registrationProof,
          transferReader: { id: transfer.id } }) },
      ];
    },
    async issueMoments(person: Person, manager: RegisteredManager): Promise<Credential[]> {
      const issued: Credential[] = [];
      for (const { name, identity, principal, request } of await fixture.moments(person, manager))
        issued.push(credentialOf(name, principal, identity, (await person.ask(request)).credentials[name]));
      return issued;
    },

    /** The key rows of one instance, by key, as the store holds them. */
    async rows(instanceId: string): Promise<Map<string, unknown>> {
      const entries = await walkKvLatest(kv(), `${MANAGER_KEY_PREFIX}${instanceId}.*`);
      return new Map(entries.filter(({ operation }) => operation === "PUT").map((entry) =>
        [entry.key.slice(`${MANAGER_KEY_PREFIX}${instanceId}.`.length), JSON.parse(new TextDecoder().decode(entry.value)) as unknown] as const)
        .filter(([key]) => key !== MANAGER_OWNER_ROW));
    },
    ownerRow: (instanceId: string): string => `${MANAGER_KEY_PREFIX}${instanceId}.${MANAGER_OWNER_ROW}`,
    async gate(instanceId: string): Promise<{ state?: string; principal?: string; op?: { opId: string; kind: string } }> {
      const entry = await kv().get(epgateKey("manager", instanceId));
      assert.ok(entry);
      return JSON.parse(new TextDecoder().decode(entry.value)) as { state?: string };
    },
    async storedMessage(key: string): Promise<StoredMsg> {
      const message = await (await jetstreamManager(fixture.nc())).streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
      assert.ok(message);
      return message;
    },
    async since(): Promise<{ v: number; at: number; generation: number } | undefined> {
      const entry = await kv().get("epkey.since");
      return entry?.operation === "PUT" ? JSON.parse(new TextDecoder().decode(entry.value)) as { v: number; at: number; generation: number } : undefined;
    },
    /** Move the recorded start to `at`, as if the plane had written the rows since then. */
    async recordedSince(at: number): Promise<void> {
      const row = await fixture.since();
      assert.ok(row);
      await kv().put("epkey.since", encode({ ...row, at }));
    },

    /** The list a host saves before the person may join again. */
    instances: ({ owner }: { owner: string }): Promise<string[]> => ownManagerInstances({ space, server: fx.servers, dataAccount, log: quiet, owner }),
    /** The end of this person's Managers, or of `instances`, with the broker step that stock ships. `before` runs right before that step. */
    async end({ owner }: { owner: string }, before?: () => Promise<void>, instances?: readonly string[]): Promise<End> {
      const revoked: string[] = [];
      const ended = await endOwnManagers({ space, server: fx.servers, dataAccount, log: quiet, owner, ...(instances ? { instances } : {}), revokeAtBroker: async (keys) => {
        await before?.();
        await revokeUserKeysAtBroker({ space, servers: fx.servers, store, auth, log: quiet, observerCreds: await mintMembershipObserverCreds(auth, newIdentity()) },
          keys.map((key) => ({ ...key, raise: true as const })));
        revoked.push(...keys.map(({ key }) => key));
      } });
      return { ...ended, revoked };
    },
    /** The broker takes no connection with this credential. */
    async assertRefused({ name, creds, id }: Credential): Promise<void> {
      await assert.rejects(() => dial(creds, id), /authori[sz]ation|authentication/i, `${name} still connects`);
    },
    async assertClosed(nc: NatsConnection, name: string): Promise<void> {
      await Promise.race([nc.closed(), wait(5000)]);
      assert.ok(nc.isClosed(), `the ${name} connection is still open`);
    },

    start, stop,
    /** Everything down, then the broker's files as they are now. */
    async copyBroker(to: string) {
      await stop();
      await fx.stopBroker();
      cpSync(join(fx.dir, "js-primary"), join(fx.dir, to), { recursive: true });
      await fx.restartBroker();
      await start();
    },
    /** Everything down, then the broker again on an earlier copy of its files. `before` runs on it before a plane opens. */
    async restoreBroker(from: string, before: (at: { space: string; server: string; dataAccount: typeof dataAccount; log: (line: string) => void }) => Promise<void>) {
      await stop();
      await fx.stopBroker();
      rmSync(join(fx.dir, "js-primary"), { recursive: true });
      cpSync(join(fx.dir, from), join(fx.dir, "js-primary"), { recursive: true });
      await fx.restartBroker();
      await before({ space, server: fx.servers, dataAccount, log: quiet });
      await start();
    },
    async close() {
      try { await stop(); } finally { idp.close(); await fx.close(); }
    },
  };
  return fixture;
}

export type ManagerEndFixture = Awaited<ReturnType<typeof startManagerEndFixture>>;
