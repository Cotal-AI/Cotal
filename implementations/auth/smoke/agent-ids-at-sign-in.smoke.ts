/**
 * Every managed agent gets its permanent agent ID at its sign-in (SPEC 13.1), on a real nats-server with the
 * shipped auth service, its exchange route and its callout. The people and agents are made up.
 *
 * A stop is simulated on the authority's own two stores: the write lands and every later write of that sign-in
 * fails, as when the process dies there. The sign-in after it runs untouched.
 *
 * Run: pnpm smoke:agent-ids-at-sign-in   (needs nats-server on PATH)
 */
import nodeAssert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  agentChainKey, agentIdentityKey, canonicalJson, contractDigest, epAuthBucket, mintAgentUid, mintCreds, mintLifecycleUid, newIdentity,
  parseAgentIdentityRecord, recordsBucket, setupSpaceStreams, standaloneConnectOpts, type AgentIdentityRecord,
} from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import {
  deriveOwnerForIdpSubject, findManagedActor, grantActor, grantManagedActor, loadOwnerSecret, newActorToken, revokeManagedActor, startAuthService,
} from "../src/index.js";
import { adoptAgentLink, reserveAgentLinkJournal } from "../src/agent-link-authority.js";
import type { LinkTarget } from "../src/agent-link-rows.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { credRowKey, markLedgerRowRevoked } from "../src/credential-ledger.js";
import { managedActorLedgerDir, narrowAttestedManagedChild, restoreAttestedManagedChannels, withManagedGrantTransaction } from "../src/ledger.js";
import {
  beginHeadRetirementWithinBarrier, completeHeadRetirementWithinBarrier, freezeGate, observeGate, openLifecycleRegistry,
  readLifecycleHeadForOperation, registryStores, retireGate, type LifecycleRegistry,
} from "../src/lifecycle-registry.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { rootCredentialPlane } from "../src/root-credential-plane.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
type Agent = { actor: string; uid: string; actorToken: string };
const team = "ids.team", side = "ids.side";
const decode = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

async function signInProvider() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), alg: "EdDSA", kid: "agent-ids" };
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] })));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin)
    .setSubject("person").setIssuedAt().setExpirationTime("30m").sign(privateKey);
  return { origin, token, close: () => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); } };
}

async function openHost(idp: Awaited<ReturnType<typeof signInProvider>>) {
  const fx = await startHostedAuthFixture("agentids", 1, { idpUrl: `${idp.origin}/api/auth` });
  const { space, stateDir: dir, store, auth, accountPublicKey, sentinelCreds } = fx.accounts[0]!;
  const { servers } = fx, open = new Set<NatsConnection>();
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, idp.origin, "person");
  const person = grantActor(dir, { owner, actor: "cli", scope: ["spawn", "tags"], allowSubscribe: [team, side], allowPublish: [team] });
  const ensureStreams = async () => setupSpaceStreams({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  await ensureStreams();
  const start = () => startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space, servers,
    stateDir: dir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false } });
  let service = await start();
  const client = await openAuthorityClient({ server: servers, space, dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! },
    label: "smoke:agent-ids", grants: id => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  const jsm = await jetstreamManager(client.nc);
  let registry = await openLifecycleRegistry(client.nc, space);

  const post = async (body: unknown) => {
    const response = await fetch(`${service.url}/exchange`, { method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
      headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` } });
    const answer = await response.json() as { token?: string; error?: string };
    return { status: response.status, ...answer };
  };
  const row = async (key: string): Promise<unknown> => {
    const found = await registryStores(registry).authKv.get(key);
    return found?.operation === "PUT" ? decode(found.value) : undefined;
  };
  const keys = async (prefix: string): Promise<string[]> => {
    const found: string[] = [];
    for await (const key of await registryStores(registry).authKv.keys(prefix.endsWith(".") ? `${prefix}>` : ">")) if (key.startsWith(prefix)) found.push(key);
    return found.sort();
  };
  const host = {
    space, dir, owner, person, idp, jsm,
    registry: () => registry,
    openRegistry: () => openLifecycleRegistry(client.nc, space),
    row, keys,
    setSwitch: (enabled: boolean) => registryStores(registry).authKv.put("agentlink.enable", JSON.stringify({ v: 1, enabled })),
    /** A managed grant as a start writes it. `starter` is an agent; without one the person started it. */
    grant(actor: string, options: { starter?: Agent; uid?: string } = {}): Agent {
      const { starter, uid = mintLifecycleUid() } = options, { actorToken, tokenHash } = newActorToken();
      grantManagedActor(dir, { owner, actor, scope: starter ? [] : ["spawn"], allowSubscribe: [team], allowPublish: [team], tokenHash, lifecycleUid: uid,
        parent: `${owner}.${starter?.actor ?? "cli"}`, custody: { kind: "foreground" } });
      return { actor, uid, actorToken };
    },
    /** A hosted grant with its recorded edge, as an attested enrollment writes it. */
    attested(actor: string): Agent {
      const uid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
      const parent = captureGrantOccurrence(dir, { owner, actor: "cli", uid: person.lifecycleUid! });
      assert.ok(parent, "the person's grant occurrence is recorded");
      const child = { owner, actor, lifecycleUid: uid }, ceiling = { scope: ["tags"], allowSubscribe: [team, side], allowPublish: [] };
      withManagedGrantTransaction(dir, tx => tx.grantManaged({ ...child, ...ceiling, parent: `${owner}.cli`, tokenHash,
        custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false,
      { v: 1, space, child, grantOccurrence: randomBytes(16).toString("hex"), parent: { ...parent, generation: randomBytes(16).toString("hex") },
        occurrence: { kind: "issued-spawn", subject: `fixture.${actor}` }, ceiling }));
      return { actor, uid, actorToken };
    },
    exchange: (agent: Agent) => post({ owner, actor: agent.actor, actorToken: agent.actorToken }),
    personExchange: () => post({ idpToken: idp.token, actor: "cli" }),
    /** Sign in through the exchange and return the bearer. */
    async signIn(agent: Agent): Promise<string> {
      const answer = await host.exchange(agent);
      assert.equal(answer.status, 200, `${agent.actor}: ${answer.error}`);
      return answer.token!;
    },
    async connect(bearer: string): Promise<NatsConnection> {
      const nc = await connect({ servers, ...standaloneConnectOpts({ bearer, sentinelCreds, tls: false }), reconnect: false });
      open.add(nc);
      return nc;
    },
    /** The three records of an ID, read as the authority reads them. */
    async linkOf(agentUid: string) {
      const identity = await row(agentIdentityKey(agentUid));
      return {
        identity: identity === undefined ? undefined : parseAgentIdentityRecord(agentIdentityKey(agentUid), identity),
        chain: await row(agentChainKey(agentUid)) as { startChain?: unknown } | undefined,
        winner: await row(`agentlinkwinner.${agentUid}`) as { lifecycleUid?: string; operationId?: string } | undefined,
      };
    },
    /** Every identity record that names this run. */
    async identitiesOf(agent: Agent): Promise<AgentIdentityRecord[]> {
      const rows = await Promise.all((await keys("agentid.")).map(async key => parseAgentIdentityRecord(key, await row(key))));
      return rows.filter(record => record.current.lifecycleUid === agent.uid);
    },
    async retire(agent: Agent): Promise<void> {
      const run = { owner, actor: agent.actor, lifecycleUid: agent.uid }, opId = mintLifecycleUid();
      const gate = await observeGate(registry, agent.uid);
      assert.ok(gate);
      const frozen = await freezeGate(registry, { lifecycleUid: agent.uid, revision: gate.revision, op: { opId, kind: "retirement" } });
      await beginHeadRetirementWithinBarrier(registry, { ...run, opId });
      await retireGate(registry, { lifecycleUid: agent.uid, revision: frozen.revision, opId });
      await completeHeadRetirementWithinBarrier(registry, { ...run, opId });
    },
    /** What a full restore leaves on a mesh where people sign in: the grants stay, both authority stores come back empty. */
    async restoreEmpty(): Promise<void> {
      await service.close();
      for (const nc of open) await nc.close();
      open.clear();
      for (const bucket of [epAuthBucket(space), recordsBucket(space)]) await jsm.streams.delete(`KV_${bucket}`);
      await ensureStreams();
      service = await start();
      registry = await openLifecycleRegistry(client.nc, space);
    },
    async stop(): Promise<void> {
      for (const nc of open) await nc.close();
      await service.close();
      await client.close();
      await fx.close();
    },
  };
  return host;
}
type Host = Awaited<ReturnType<typeof openHost>>;

const rowOf = (host: Host, agent: Agent) => {
  const row = findManagedActor(host.dir, host.owner, agent.actor);
  assert.ok(row, `${agent.actor} has a row`);
  return row;
};
const rootOf = async (host: Host, agent: Agent) => (await readLifecycleHeadForOperation(host.registry(), host.owner, agent.actor))?.mapping.currentCredentialId;

/** The row names an ID, and every record of the authority agrees with it. Returns the ID. */
async function hasOneId(host: Host, agent: Agent): Promise<string> {
  const row = rowOf(host, agent), agentUid = row.agentUid;
  assert.ok(agentUid, `${agent.actor}'s row records an ID`);
  const { identity, chain, winner } = await host.linkOf(agentUid);
  assert.deepEqual([identity?.owner, identity?.state, identity?.linkSeq, identity?.current.via, identity?.current.actor, identity?.current.lifecycleUid],
    [host.owner, "active", 1, "mint", agent.actor, agent.uid]);
  assert.deepEqual([winner?.lifecycleUid, winner?.operationId], [agent.uid, row.linkOperationId]);
  assert.equal(canonicalJson(chain?.startChain), canonicalJson(row.startChain));
  assert.equal((await host.identitiesOf(agent)).length, 1, `${agent.actor} has one identity record`);
  return agentUid;
}

async function switchOff(host: Host) {
  const agent = host.grant("off_agent");
  const nc = await host.connect(await host.signIn(agent));
  assert.equal(rowOf(host, agent).agentUid, undefined);
  assert.deepEqual([...await host.keys("agentid."), ...await host.keys("agentlinkbinding."), ...await host.keys("agentlinkjournal.")], []);
  assert.equal(nc.isClosed(), false);
}

async function runningAgent(host: Host) {
  const agent = host.grant("running_agent"), before = await host.signIn(agent);
  const nc = await host.connect(before), root = await rootOf(host, agent);
  await host.setSwitch(true);
  const after = await host.signIn(agent), agentUid = await hasOneId(host, agent);
  assert.equal(await rootOf(host, agent), root, "the run keeps its root");
  await nc.flush();
  assert.equal(nc.isClosed(), false, "the connection from before never dropped");
  const claims = decodeJwt(after) as { ver?: number; act?: { agentUid?: string } };
  assert.deepEqual([claims.ver, claims.act?.agentUid], [1, undefined], "the bearer stays version 1 and names no ID");
  assert.equal((await host.connect(after)).isClosed(), false);
  assert.equal((await host.connect(before)).isClosed(), false, "a bearer from before the ID still connects");
  await host.signIn(agent);
  assert.equal(rowOf(host, agent).agentUid, agentUid, "the next sign-in keeps the ID");
}

async function newAgentAndHelper(host: Host) {
  const agent = host.grant("new_agent");
  await host.connect(await host.signIn(agent));
  const agentUid = await hasOneId(host, agent);
  assert.deepEqual((await host.linkOf(agentUid)).chain?.startChain, [{ kind: "person", id: host.owner }]);
  const helper = host.grant("new_helper", { starter: agent });
  await host.connect(await host.signIn(helper));
  const helperUid = await hasOneId(host, helper);
  assert.notEqual(helperUid, agentUid);
  assert.deepEqual((await host.linkOf(helperUid)).chain?.startChain, [{ kind: "agent", id: agentUid }, { kind: "person", id: host.owner }]);
}

async function together(host: Host) {
  await host.setSwitch(false);
  const running = host.grant("together_running");
  await host.signIn(running);
  await host.setSwitch(true);
  for (const agent of [running, host.grant("together_new")]) {
    const answers = await Promise.all(Array.from({ length: 4 }, () => host.exchange(agent)));
    assert.deepEqual(answers.map(answer => answer.status), [200, 200, 200, 200], answers.map(answer => answer.error).join("; "));
    await hasOneId(host, agent);
    assert.ok(await host.row(`agentlinkbinding.${agent.uid}`));
  }
}

/** The authority's stores for one sign-in whose process dies once `writes` writes have landed. */
async function dying(host: Host, writes: number) {
  const reg: LifecycleRegistry = await host.openRegistry(), { authKv, recordsKv } = registryStores(reg);
  let left = writes, died = false;
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    if (died) throw new Error("the process is gone");
    const landed = await run();
    if (--left === 0) { died = true; throw new Error("the process stopped here"); }
    return landed;
  };
  for (const kv of [authKv, recordsKv]) {
    // The library's update calls put, and a sign-in writes with nothing else.
    const put = kv.put.bind(kv);
    kv.put = (...args: Parameters<typeof put>) => guard(() => put(...args));
  }
  const plane = rootCredentialPlane(reg, reg, () => {}, host.dir, host.space, (_owner, _actor, run) => run());
  return { died: () => died, signIn: (agent: Agent) => plane.mintConnectCredential({ owner: host.owner, actor: agent.actor, lifecycleUid: agent.uid }) };
}

/** One agent for each write of the sign-in: it stops there, and the next sign-in finishes with one ID. */
async function stopAtEach(host: Host, label: string, prepare: (agent: Agent) => Promise<string | undefined>) {
  let stops = 0;
  for (let writes = 1; ; writes++) {
    assert.ok(writes < 60, "the sign-in ends");
    const agent = host.grant(`${label}_${writes}`), expected = await prepare(agent), first = await dying(host, writes);
    const stopped = await first.signIn(agent).then(() => false, () => true);
    if (!first.died()) { assert.equal(stopped, false, "a sign-in that never stops succeeds"); break; }
    stops++;
    await host.connect(await host.signIn(agent));
    const agentUid = await hasOneId(host, agent);
    if (expected !== undefined) assert.equal(agentUid, expected, `stopped after write ${writes}: the row's own ID`);
  }
  // The link alone: proof, reservation, journal, binding, journal, chain, identity, journal, winner.
  assert.ok(stops >= 9, `the sign-in was stopped at ${stops} writes`);
  console.log(`  ${label}: stopped after each of ${stops} writes`);
}

async function people(host: Host) {
  const answer = await host.personExchange();
  assert.equal(answer.status, 200, answer.error);
  await host.connect(answer.token!);
  assert.equal(await host.row(`agentlinkbinding.${host.person.lifecycleUid}`), undefined);
  assert.equal((await host.keys("agentid.")).length > 0, true, "the control: agents have IDs in this space");
}

async function channelEdits(host: Host) {
  const agent = host.attested("edited_agent");
  await host.signIn(agent);
  const agentUid = await hasOneId(host, agent), target = { owner: host.owner, actor: agent.actor, lifecycleUid: agent.uid };
  narrowAttestedManagedChild(host.dir, target, rowOf(host, agent), { allowSubscribe: [team] });
  assert.deepEqual([rowOf(host, agent).agentUid, rowOf(host, agent).allowSubscribe], [agentUid, [team]]);
  await host.signIn(agent);
  restoreAttestedManagedChannels(host.dir, target, rowOf(host, agent), { allowSubscribe: [team, side] }, false);
  assert.deepEqual([rowOf(host, agent).agentUid, rowOf(host, agent).allowSubscribe], [agentUid, [team, side]]);
  await host.connect(await host.signIn(agent));
  await hasOneId(host, agent);
}

async function startedAgain(host: Host) {
  const first = host.grant("again_agent");
  await host.signIn(first);
  const agentUid = await hasOneId(host, first), record = canonicalJson((await host.linkOf(agentUid)).identity);
  await host.retire(first);
  const ended = await host.exchange(first);
  assert.notEqual(ended.status, 200, "an ended run signs in no more");
  assert.equal((await host.identitiesOf(first)).length, 1);
  revokeManagedActor(host.dir, host.owner, first.actor);
  const second = host.grant("again_agent");
  await host.connect(await host.signIn(second));
  assert.notEqual(await hasOneId(host, second), agentUid);
  assert.equal(canonicalJson((await host.linkOf(agentUid)).identity), record, "the old ID keeps its record");
}

async function endedRuns(host: Host) {
  await host.setSwitch(false);
  const agent = host.grant("revoked_root");
  await host.signIn(agent);
  await host.setSwitch(true);
  await markLedgerRowRevoked(registryStores(host.registry()).authKv, credRowKey(agent.uid, (await rootOf(host, agent))!));
  assert.notEqual((await host.exchange(agent)).status, 200);
  assert.equal(await host.row(`agentlinkbinding.${agent.uid}`), undefined, "a run whose root was revoked gets no ID");
  assert.equal(rowOf(host, agent).agentUid, undefined);
}

async function noSecondLink(host: Host) {
  const agent = host.grant("second_link");
  await host.signIn(agent);
  const target = { space: host.space, agentUid: rowOf(host, agent).agentUid!, operationId: randomBytes(16).toString("hex"), owner: host.owner, actor: agent.actor, lifecycleUid: agent.uid };
  const before = await host.keys("agentlink");
  assert.ok(before.length > 0);
  await assert.rejects(reserveAgentLinkJournal(host.registry(), { ...target, linkSeq: 2, expectedIdentityRevision: 1,
    authorization: { kind: "mint", principalRef: "auth-service", requestDigest: contractDigest(target), proofDigest: contractDigest({ target }) },
    custody: { incarnation: agent.uid, custodianId: "foreground", managerInstance: `auth-service:${host.space}`, originalDelegation: { kind: "independent" } },
  }), /cannot be a second link/);
  assert.deepEqual(await host.keys("agentlink"), before, "nothing was written");
}

async function switchOffWithId(host: Host) {
  const agent = host.grant("kept_agent");
  await host.signIn(agent);
  const agentUid = await hasOneId(host, agent);
  await host.setSwitch(false);
  await host.connect(await host.signIn(agent));
  assert.equal(await hasOneId(host, agent), agentUid, "a row that has an ID is held to it whatever the switch says");
  const other = host.grant("unnumbered_agent");
  await host.connect(await host.signIn(other));
  assert.equal(rowOf(host, other).agentUid, undefined, "the switch decides whether an ID is drawn");
  await host.setSwitch(true);
}

async function lostBinding(host: Host) {
  const agent = host.grant("damaged_agent"), beside = host.grant("undamaged_agent");
  await host.signIn(agent);
  const agentUid = await hasOneId(host, agent), bucket = epAuthBucket(host.space);
  await host.jsm.streams.purge(`KV_${bucket}`, { filter: `$KV.${bucket}.agentlinkbinding.${agent.uid}` });
  const refused = await answerOf(host, agent);
  assert.match(refused, unconfirmed);
  assert.equal(await host.row(`agentlinkbinding.${agent.uid}`), undefined, "a finished link whose binding is gone is never linked again");
  await host.connect(await host.signIn(beside));
  await host.retire(agent);
  revokeManagedActor(host.dir, host.owner, agent.actor);
  const again = host.grant("damaged_agent");
  await host.connect(await host.signIn(again));
  assert.notEqual(await hasOneId(host, again), agentUid);
}

const unconfirmed = /^401 .*permanent ID can't be confirmed.*Stop the agent and start it again/;
const answerOf = async (host: Host, agent: Agent) => { const answer = await host.exchange(agent); return `${answer.status} ${answer.error}`; };
/** The link a managed row records, as the adoption of an empty store records it. */
const linkIn = (host: Host, agent: Agent): LinkTarget => {
  const { agentUid, linkOperationId } = rowOf(host, agent);
  assert.ok(agentUid && linkOperationId);
  return { space: host.space, agentUid, operationId: linkOperationId, owner: host.owner, actor: agent.actor, lifecycleUid: agent.uid };
};

/** Every record of the ID is gone with the store, and the row still names it. The same run goes on with the same ID once
 *  the operator adopted the empty store, and nothing else does. */
async function restored(host: Host) {
  const running = host.grant("restored_running"), two = host.grant("restored_two"), again = host.grant("restored_again");
  const mixed = host.grant("restored_mixed"), older = host.grant("restored_older");
  for (const agent of [running, two, again, mixed, older]) await host.signIn(agent);
  const ids = await Promise.all([running, two, again].map(agent => hasOneId(host, agent)));
  // An older copy of the ledger: the first run's row, kept from before that run ended and the name was started again.
  const fileOf = (agent: Agent) => join(managedActorLedgerDir(host.dir), `${host.owner}.${agent.actor}.json`);
  const olderRow = readFileSync(fileOf(older), "utf8"), olderLink = linkIn(host, older);
  await host.retire(older);
  revokeManagedActor(host.dir, host.owner, older.actor);
  const newer = host.grant("restored_older");
  await host.signIn(newer);
  await host.restoreEmpty();
  assert.deepEqual(await host.keys("agent"), [], "no record of any ID is left, nor the switch");

  assert.match(await answerOf(host, running), unconfirmed, "an empty store alone is no restore");
  assert.deepEqual(await host.keys("agent"), [], "the refused sign-in wrote nothing");

  const adopt = (link: LinkTarget) => adoptAgentLink(host.registry(), link);
  for (const agent of [running, two, newer]) await adopt(linkIn(host, agent));
  await adopt({ ...linkIn(host, mixed), agentUid: mintAgentUid() });
  await host.connect(await host.signIn(running));
  assert.equal(await hasOneId(host, running), ids[0]);
  const answers = await Promise.all(Array.from({ length: 4 }, () => host.exchange(two)));
  assert.deepEqual(answers.map(answer => answer.status), [200, 200, 200, 200], answers.map(answer => answer.error).join("; "));
  assert.equal(await hasOneId(host, two), ids[1], "two sign-ins at once end with one binding for the same ID");
  assert.match(await answerOf(host, mixed), unconfirmed, "the adoption recorded another ID for this run");
  assert.match(await answerOf(host, again), unconfirmed, "the adoption did not record this run");

  const newerRow = readFileSync(fileOf(newer), "utf8");
  const { linkOperationId: _operation, ...incomplete } = JSON.parse(newerRow) as Record<string, unknown>;
  writeFileSync(fileOf(newer), JSON.stringify(incomplete));
  assert.match(await answerOf(host, newer), /^401 .*unknown agent or wrong secret/, "an incomplete row");
  writeFileSync(fileOf(newer), olderRow);
  assert.match(await answerOf(host, older), unconfirmed, "the row of an ended run from an older copy");
  await adopt(olderLink);
  assert.match(await answerOf(host, older), unconfirmed, "the ledger's own removal record refuses it, adopted or not");
  assert.equal(await host.row(`agentlinkbinding.${older.uid}`), undefined);
  writeFileSync(fileOf(newer), newerRow);
  await host.connect(await host.signIn(newer));

  await host.retire(running);
  assert.notEqual((await host.exchange(running)).status, 200, "a run retired after the restore signs in no more");
  await host.setSwitch(true);
  revokeManagedActor(host.dir, host.owner, again.actor);
  const fresh = host.grant("restored_again");
  await host.connect(await host.signIn(fresh));
  assert.notEqual(await hasOneId(host, fresh), ids[2], "a new start gets a new ID");
}

const recordedOnly = (host: Host) => async (agent: Agent) => {
  const agentUid = mintAgentUid();
  withManagedGrantTransaction(host.dir, tx => tx.recordAgentId({ owner: host.owner, actor: agent.actor, lifecycleUid: agent.uid },
    { agentUid, linkOperationId: randomBytes(16).toString("hex") }));
  await adoptAgentLink(host.registry(), linkIn(host, agent));
  return agentUid;
};
const runningBefore = (host: Host) => async (agent: Agent) => {
  await host.setSwitch(false);
  await host.signIn(agent);
  await host.setSwitch(true);
  return undefined;
};

const cells: Array<[string, (host: Host) => Promise<void>]> = [
  ["switch off: no record is written and an agent signs in as before", switchOff],
  ["a running agent gets its ID at its next sign-in, with the same run, root and connection", runningAgent],
  ["a new agent gets one ID, and its helper's chain names it", newAgentAndHelper],
  ["sign-ins at the same time end with one ID", together],
  ["a stop after each write of a first sign-in is finished with one ID", host => stopAtEach(host, "stopped_new", async () => undefined)],
  ["a stop after each write for a running agent is finished with one ID", host => stopAtEach(host, "stopped_running", runningBefore(host))],
  ["a stop after each write of the link that follows an adopted restore keeps the row's ID", host => stopAtEach(host, "stopped_again", recordedOnly(host))],
  ["a person gets none", people],
  ["a channel taken away and given back leaves the ID", channelEdits],
  ["the same name started again is a new agent", startedAgain],
  ["a run whose root was revoked gets no credential and no ID", endedRuns],
  ["an ID drawn at a sign-in is never linked to a second run", noSecondLink],
  ["a row with an ID is served and held to it while the switch is off", switchOffWithId],
  ["a finished link whose binding is gone is refused, and a new start works", lostBinding],
  ["after a restore the same run keeps its ID once the empty store was adopted, and nothing else is linked again", restored],
];

let failed = 0;
const idp = await signInProvider();
try {
  const host = await openHost(idp);
  try {
    for (const [name, run] of cells) {
      try { await run(host); console.log(`PASS ${name}`); }
      catch (error) { failed++; console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
    }
  } finally { await host.stop(); }
} finally { await idp.close(); }
emitSentinel({ passed: counted.cells(), failed });
if (failed) process.exitCode = 1;
