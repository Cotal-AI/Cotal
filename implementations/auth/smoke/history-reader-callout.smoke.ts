/**
 * An auth-callout connection's history-reader deletes are keyed on the server-assigned connection.
 *
 * The observer and admin profiles may delete their own history readers, `hist_<readerId>_<n>`. Under
 * the auth callout the client chooses the connection name, but the callout keys reader grants on
 * the server's id and the client id assigned by the server in INFO.
 *
 * The suite runs the shipped callout and permission builder with two admin-view principals. It reads
 * history through a user-mode endpoint and checks reader-deletion isolation both for a second
 * connection sharing the same principal and inbox name, and for a different principal on its own
 * legacy inbox. A bound name that does not match the bearer is refused at connect. After
 * reconnecting, the endpoint reads again using the new connection's reader names. A scoped `cli`
 * reader receives a live post without adding a census row, while a separate user-auth join counts.
 *
 * Run: pnpm smoke:history-reader-callout:auth   (needs nats-server on PATH; operator-mode callout, local-only)
 */
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { AckPolicy, StorageType, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import {
  CotalEndpoint, createSpaceAuth, isReachable, mintCreds, newIdentity, serverConfig, setupSpaceStreams,
  seedChannelRegistry, provisionAgent, mintLifecycleUid, chatStream, eventPayloadStream, userInboxConnId, type CotalMessage,
  chatSubject, chatHistDurable, idFromCreds, mintMembershipObserverCreds, provisionAgentDurables, startMembershipFeed,
  calloutReaderId, eventChannel, eventPayloadSubject, historyReaderConsumer, recordsBucket, remoteManagerServePrincipal,
  type RemoteManagedAgentEnrollmentRequest, type SecretStore,
} from "@cotal-ai/core";
import { PLUGIN_CHANNEL_ROOT, pluginChannelStream, pluginChannelFilter, pluginChannelSubject } from "../../../packages/core/src/plugin-channel-route.js";
import { pluginChannelSpaceStateSubject } from "../../../packages/core/src/plugin-channel-space-state.js";
import { authDir, meshFile, recordMesh, userAuthStateDir } from "@cotal-ai/workspace";
import { authServiceKeysKey, createCalloutAuth, calloutPermissions, cotalAuthProvider, deriveOwnerToken, ensureCalloutAuth, saveServiceKeys, startAuthCallout, USER_TOKEN_VER } from "../dist/index.js";
import { findManagedActor, grantActor, grantManagedActor, hashActorToken, ledgerAclResolver, ledgerAuthorizeConnect, ledgerRowFilename, managedActorLedgerDir, newActorToken, type ActorRow } from "../dist/ledger.js";
import { NO_AGENT_LINKS } from "../dist/agent-link-reader.js";
import { pluginChannelStateResolver } from "../dist/callout-authority.js";
import { managedAgentAuthority } from "../dist/service-managed-agents.js";
import type { UserTokenIssuer } from "../dist/issuer.js";
import { CHAT_PARENT_ACTOR } from "../dist/chat-parent-pin.js";
import { chatAwareAclResolver, chatHolderHash } from "../dist/chat-session-authority.js";
import { advanceChatSessionRow, chatSessionAliasPresent, createPendingChatSessionRow } from "../dist/chat-session-row.js";
import { handleExchange, LOOPBACK_POLICY } from "../dist/service-exchange-routes.js";
import { remoteManagerCurrentRegistrationProof } from "../dist/retained-manager-validation.js";
import type { HandlerCtx } from "../dist/service.js";
import { pickFreePort } from "./_free-port.js";
import { runSpawnDnsFixture } from "./_stalled-spawn-dns.js";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { matchesMainPermissions } from "../../../packages/core/smoke/_off-channel-main.js";
import { assertEventReadMintCensus } from "./_event-read-mint-census.js";
import { placeLiteralRows } from "../src/access-placement.js";
import { ConnectLimiter } from "../src/connect-limit.js";
import { rowsOf } from "./_access-placement-fixture.js";

const { check, finish } = createSuite();
check(assertEventReadMintCensus(), true);
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const textOf = (m: CotalMessage) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("");
const READS = 12;

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `hist-callout-${randomUUID().slice(0, 8)}`;
const smokeUid = mintLifecycleUid();
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = userAuthStateDir(root, space);
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
writeFileSync(join(root, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(root, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
let srv: ReturnType<typeof spawn> | undefined;
let brokerLog = "";
let releaseBroker: (() => void) | undefined;

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const ISS = "https://auth.cotal.test";
const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|history-reader");
const SPAWNER = "routed_parent";
const localChannel = `${PLUGIN_CHANNEL_ROOT}.linear.inbox`;
const parityUid = "p".repeat(26), parityScope = ["spawn"], paritySpace = "off-parity";
const parityDir = join(root, "parity");
grantManagedActor(parityDir, { owner: OWNER, actor: "worker", lifecycleUid: parityUid, scope: parityScope,
  allowSubscribe: ["general", localChannel], allowPublish: [localChannel], custody: { kind: "foreground" }, tokenHash: newActorToken().tokenHash });
const offRows = await calloutPermissions(ledgerAclResolver(parityDir, NO_AGENT_LINKS), undefined, undefined, undefined, undefined, undefined,
  async () => ({ version: 1, epoch: 0, enabled: false }))({
  owner: OWNER, space: paritySpace, scope: [], ver: USER_TOKEN_VER, exp: 2_000_000_000,
  act: { owner: OWNER, actor: "worker", scope: parityScope, lifecycleUid: parityUid },
}, "conn0123456789abcdef", "reader0123456789abcdef");
check("off-state user callout matches main's complete permission rows", matchesMainPermissions("userCallout", offRows));
/** An admin-view bearer for `actor`: the elevated read view a hosted dashboard connects with. */
async function adminBearer(actor: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: OWNER, ver: USER_TOKEN_VER, act: { owner: OWNER, actor, scope: ["admin"], lifecycleUid: smokeUid, view: "admin" } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(OWNER)
    .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 600)
    .sign(privateKey as CryptoKey);
}

const PAYLOAD_ACTOR = "payload_writer";
const FOREIGN = deriveOwnerToken("s".repeat(32), "better-auth|payload-foreign");
const participantRows = [
  grantActor(dir, { owner: OWNER, actor: "payload_reader", scope: [], allowSubscribe: [], allowPublish: [] }),
  grantActor(dir, { owner: FOREIGN, actor: "payload_explicit", scope: [], allowSubscribe: [`events.${OWNER}.${PAYLOAD_ACTOR}`], allowPublish: [] }),
  grantActor(dir, { owner: FOREIGN, actor: "payload_broad", scope: [], allowSubscribe: [">", "events.>"], allowPublish: [] }),
];
async function participantBearer(row: Pick<ActorRow, "owner" | "actor" | "lifecycleUid">): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ ver: USER_TOKEN_VER, act: { owner: row.owner, actor: row.actor, scope: [], lifecycleUid: row.lifecycleUid } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(row.owner)
    .setIssuedAt(now - 60).setNotBefore(now - 60).setExpirationTime(now + 600)
    .sign(privateKey as CryptoKey);
}

const endpoints: CotalEndpoint[] = [];
const raws: NatsConnection[] = [];
let routed = false;
let readPluginChannelState: ReturnType<typeof pluginChannelStateResolver>;
const resolveRouting: ReturnType<typeof pluginChannelStateResolver> = requestedSpace => readPluginChannelState(requestedSpace);
const calloutDenials: string[] = [];
let feed: Awaited<ReturnType<typeof startMembershipFeed>> | undefined;

function exchangeFixtureContext(issuer: Pick<UserTokenIssuer, "issue">, resolvePluginChannelState = resolveRouting): HandlerCtx {
  return { cap: "review-fixture", failures: [], badCaps: [], space, dir, resolvePluginChannelState,
    connectLimiter: new ConnectLimiter(), mintConnectCredential: async () => mintLifecycleUid(), issuer, log: () => {} } as unknown as HandlerCtx;
}

async function checkRoutedCallout(control: NatsConnection): Promise<void> {
  const stream = pluginChannelStream(space);
  const channel = localChannel;
  const filter = pluginChannelSubject(space, "*", "*", channel);
  const manager = await jetstreamManager(control);
  await manager.streams.add({ name: stream, subjects: [pluginChannelFilter(space)], storage: StorageType.Memory });
  const dial = async (row: ReturnType<typeof grantActor>, bearer?: string) => {
    const actor = row.actor;
    const nonce = userInboxConnId(row.owner, row.actor);
    const nc = await connect({ servers: SERVERS,
      authenticator: [credsAuthenticator(enc(callout.sentinelCreds)), tokenAuthenticator(bearer ?? await participantBearer(row))],
      name: nonce, inboxPrefix: `_INBOX_${nonce}`, reconnect: false,
    });
    raws.push(nc);
    return { nc, actor, history: chatHistDurable(row.owner, actor, row.lifecycleUid!) };
  };
  await checkDelegationDoors(channel, dial, control);
  const open = (actor: string, read: string[]) => dial(grantActor(dir, { owner: OWNER, actor, scope: [], allowSubscribe: read, allowPublish: read }));
  const broad = await open("routed_broad", [">"]);
  const scoped = await open("routed_plugin", [`${PLUGIN_CHANNEL_ROOT}.linear.>`]);
  const posted = await jetstream(scoped.nc).publish(pluginChannelSubject(space, OWNER, scoped.actor, channel), enc("callout history probe"));
  check("callout: an explicitly granted sender publishes to the plugin history stream", posted.stream === stream);
  const create = (reader: typeof scoped) => reader.nc.request(`$JS.API.CONSUMER.CREATE.${stream}.${reader.history}.${filter}`, enc(JSON.stringify({
    stream_name: stream, action: "create",
    config: { name: reader.history, filter_subject: filter, ack_policy: "none", deliver_policy: "all", inactive_threshold: 5_000_000_000 },
  })), { timeout: 1000 });
  const allowed = (await create(scoped)).json<{ error?: unknown; num_pending?: number }>();
  check("callout: an explicit plugin grant can open its own retained history", allowed.error === undefined && allowed.num_pending === 2, allowed);
  const denied = await create(broad).then(() => false, (error: unknown) => /permission/i.test(String(error)));
  check("callout: the broker refuses plugin history for a broad chat-only grant", denied);
}

async function checkDelegationDoors(channel: string, dial: (row: ReturnType<typeof grantActor>, token?: string) => Promise<{ nc: NatsConnection }>, control: NatsConnection) {
  const instanceId = mintLifecycleUid(), managerLifecycleUid = mintLifecycleUid(), serveEpoch = 4, registrationRevision = 9;
  const identities = { supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity() };
  const manager = { space, actor: SPAWNER, instanceId, managerLifecycleUid, identities: Object.fromEntries(Object.entries(identities).map(([k, { id }]) => [k, { id }])) as RemoteManagedAgentEnrollmentRequest["identities"] };
  const registrationProof = remoteManagerCurrentRegistrationProof(dataAccount.signingSeed, OWNER, manager, { registrationRevision, processEpoch: serveEpoch });
  const unexpectedRetirement = async () => { throw new Error("no retirement in the fixture"); };
  const authority = managedAgentAuthority({
    server: SERVERS, space, dataAccount, issuerAuth: () => auth, refuseIfFenced: () => {},
    composedSourceIsLive: () => async () => false,
    observeLegacyManagerGate: async () => ({ state: "open", space, endpoint: "manager", lifecycleUid: instanceId,
      principal: remoteManagerServePrincipal(OWNER, instanceId), registrationRevision, processEpoch: serveEpoch,
      generation: 1, nameAuthorityRevision: 1, revision: 1 }),
    resolvePluginChannelState: resolveRouting,
    opts: { server: SERVERS, space, dataAccount, dir, identityRoot: dir, log: () => {} },
    claimUid: async () => { throw new Error("no attested commit in the fixture"); },
    takeObservedSpawnRequest: async () => false, readRunStarterAdmission: async () => { throw new Error("no run in the fixture"); },
    deprovisionManagedFootprint: async () => {}, onConnection: undefined,
    managedRetirement: { retireManagedLifecycle: unexpectedRetirement, prepareManagedAgentRetirement: unexpectedRetirement, retireEndedSessionTransfers: unexpectedRetirement },
    serializedForAlias: async (_dir, _owner, _actor, fn) => fn(),
  });
  const ask = (actor: string, grant: string) => {
    const secret = newActorToken();
    const args = { owner: OWNER, scope: ["supervise"], sentinelCreds: callout.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1:9/unused",
      request: { ...manager, v: 1 as const, kind: "manager-managed-agent-enrollment" as const, requestId: `enroll${mintLifecycleUid()}`,
        registrationProof, serveEpoch, target: { actor, tokenHash: secret.tokenHash, subscribe: [], allowSubscribe: [grant], allowPublish: [grant] } } };
    return { ...secret, actor, args };
  };
  let exchangeRoutingReads = 0;
  const ctx = exchangeFixtureContext({ issue: async ({ actor }) => {
    const row = findManagedActor(dir, OWNER, actor);
    assert.ok(row);
    return participantBearer(row);
  } }, requestedSpace => { exchangeRoutingReads++; return resolveRouting(requestedSpace); });
  const http = createServer((req, res) => { void handleExchange(req, res, ctx, LOOPBACK_POLICY).catch(e => { res.statusCode = 500; res.end(String(e)); }); });
  await new Promise<void>(resolve => { http.listen(0, "127.0.0.1", resolve); });
  const port = (http.address() as { port: number }).port;
  const exchange = async ({ actor, actorToken }: { actor: string; actorToken: string }) => {
    const response = await fetch(`http://127.0.0.1:${port}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ctx.cap}` }, body: JSON.stringify({ owner: OWNER, actor, actorToken }) });
    return { status: response.status, ...await response.json() as { token?: string; error?: string } };
  };
  const parent = (channels: string[]) => grantActor(dir, { owner: OWNER, actor: manager.actor, scope: ["spawn"], allowSubscribe: channels, allowPublish: channels });
  try {
    await checkRegisteredLocalSpawns(control);
    const cached = [];
    for (const local of offlineGrants) {
      const bearer = await exchange(local);
      assert.equal(bearer.status, 200);
      assert.ok(bearer.token);
      const row = findManagedActor(dir, OWNER, local.actor)!;
      const old = await dial(row, bearer.token);
      await old.nc.close();
      cached.push({ local, row, token: bearer.token });
    }
    const legacy = ask("legacy_child", channel);
    await authority.enrollManagedAgent(legacy.args);
    const legacyRow = findManagedActor(dir, OWNER, legacy.actor)!;
    check("off: managed spawn writes the reserved-looking ordinary chat grant", legacyRow.allowSubscribe.includes(channel));
    const readsBeforeInvalid = exchangeRoutingReads;
    const invalid = await exchange({ ...legacy, actorToken: newActorToken().actorToken });
    check("off: the exchange refuses an invalid secret without reading protected routing state", invalid.status === 401 && exchangeRoutingReads === readsBeforeInvalid);
    const legacyBearer = await exchange(legacy);
    check("off: the legacy child exchanges its secret for a bearer", legacyBearer.status === 200 && !!legacyBearer.token);
    const old = await dial(legacyRow, legacyBearer.token);
    check("off: callout grants ordinary chat for the legacy child", (await jetstream(old.nc).publish(chatSubject(space, OWNER, legacy.actor, channel), enc("legacy"))).stream === chatStream(space));
    await setRoutingRecord(control, { version: 1, epoch: 1, enabled: true });
    routed = true;
    const issuerRouting = await readPluginChannelState(space);
    check("on: the shipped issuer routing reader returns the enabled record",
      issuerRouting.enabled === true, issuerRouting);
    for (const { local, row, token } of cached) {
      const denied = await exchange(local);
      check(`on: exchange refuses the ${local.condition} grant under a chat-only spawner`,
        denied.status === 401 && /exceeds its spawner's CURRENT grant/.test(denied.error ?? "") && !denied.token);
      const nativeDenied = await dial(row, token).then(() => false, () => true);
      const denial = () => calloutDenials.some(line => line.includes(` actor=${local.actor} `) && line.includes("exceeds its spawner's CURRENT grant") && line.includes(channel));
      for (let i = 0; i < 20 && !denial(); i++) await wait(20);
      check(`on: callout refuses the ${local.condition} grant's previously accepted bearer`, nativeDenied && denial());
    }
    const denied = ask("routed_denied", channel);
    const refusal = /exceed.*spawner.*grant/;
    await assert.rejects(authority.verifyManagedAgentEnrollment(denied.args), refusal);
    await assert.rejects(authority.enrollManagedAgent(denied.args), refusal);
    check("on: chat-only spawn and verification refuse before the child row is written", findManagedActor(dir, OWNER, denied.actor) === undefined);
    const badExchange = await exchange(legacy);
    check("on: exchange refuses the existing child under a chat-only spawner", badExchange.status === 401 && refusal.test(badExchange.error ?? "") && !badExchange.token);
    check("on: a still-valid cached bearer is refused by the same callout bound", await dial(legacyRow, legacyBearer.token).then(() => false, () => true));
    for (let i = 0; i < 20 && !calloutDenials.some(line => line.includes(channel)); i++) await wait(20);
    check("on: the broker denial names the current spawner grant", calloutDenials.some(line => line.includes("exceeds its spawner's CURRENT grant") && line.includes(channel)));
    parent([channel]);
    const wide = ask("routed_wide", `${PLUGIN_CHANNEL_ROOT}.linear.>`);
    await assert.rejects(authority.enrollManagedAgent(wide.args), refusal);
    check("on: an exact parent cannot delegate the wider plugin subtree", findManagedActor(dir, OWNER, wide.actor) === undefined);
    const scoped = ask("routed_scoped", channel);
    await authority.verifyManagedAgentEnrollment(scoped.args);
    await authority.enrollManagedAgent(scoped.args);
    const granted = await exchange(scoped);
    check("on: scoped spawn and HTTP exchange admit the exact plugin grant", granted.status === 200 && !!granted.token);
    const routedChild = await dial(findManagedActor(dir, OWNER, scoped.actor)!, granted.token);
    const stream = pluginChannelStream(space);
    check("on: callout permits the child to publish on that exact plugin rail", (await jetstream(routedChild.nc).publish(pluginChannelSubject(space, OWNER, scoped.actor, channel), enc("routed"))).stream === stream);
    const filter = pluginChannelSubject(space, "*", "*", channel);
    const history = chatHistDurable(OWNER, scoped.actor, findManagedActor(dir, OWNER, scoped.actor)!.lifecycleUid!);
    const retained = await routedChild.nc.request(`$JS.API.CONSUMER.CREATE.${stream}.${history}.${filter}`, enc(JSON.stringify({
      stream_name: stream, action: "create",
      config: { name: history, filter_subject: filter, ack_policy: "none", deliver_policy: "all", inactive_threshold: 5_000_000_000 },
    })), { timeout: 1000 });
    check("on: the delegated child has its explicit retained history", retained.json<{ num_pending?: number }>().num_pending === 1);
    parent([]);
    const narrowed = await exchange(scoped);
    check("on: narrowing the parent also stops the next exchange", narrowed.status === 401 && refusal.test(narrowed.error ?? ""));
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve, reject) => http.close(err => err ? reject(err) : resolve()));
  }
}

const localRecord = { space, server: SERVERS, root, mode: "user" as const,
  ts: new Date().toISOString(), userAuth: { provider: "cotal", idp: { url: ISS, issuer: ISS, audience: space } } };
const offlineGrants: { condition: string; actor: string; actorToken: string }[] = [];

async function checkSilentRegisteredBroker(grant: (actor: string) => Promise<unknown>): Promise<void> {
  const sockets = new Set<Socket>();
  let accepted = 0;
  const silent = createTcpServer(socket => {
    accepted++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    silent.once("error", reject);
    silent.listen(0, "127.0.0.1", resolve);
  });
  try {
    const { port } = silent.address() as { port: number };
    recordMesh({ ...localRecord, server: `nats://127.0.0.1:${port}` });
    const started = performance.now();
    await grant("silent_broker_child");
    const elapsed = Math.round(performance.now() - started);
    for (let i = 0; i < 50 && sockets.size; i++) await wait(20);
    check("local spawn: a silent broker writes within 5 seconds and closes its probe socket",
      accepted > 0 && elapsed >= 2_500 && elapsed < 5_000 && sockets.size === 0, { accepted, elapsed, sockets: sockets.size });
    console.log(`  silent registered broker grant: ${elapsed} ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => silent.close(() => resolve()));
  }
}

async function localSpawnFixture() {
  const values = new Map<string, string>();
  let serviceKeyReads = 0;
  const store: SecretStore = {
    get: async key => { if (key === authServiceKeysKey(space)) serviceKeyReads++; return values.get(key); },
    put: async (key, value) => { values.set(key, value); },
    create: async (key, value) => { if (values.has(key)) return false; values.set(key, value); return true; },
    delete: async key => { values.delete(key); },
  };
  await ensureCalloutAuth(store, { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  await saveServiceKeys(store, space, { dataAccount });
  const args = (actor: string) => ({ store, dir, space, owner: OWNER, actor, parent: `${OWNER}.${SPAWNER}`, scope: [],
    allowSubscribe: [localChannel], allowPublish: [localChannel], lifecycleUid: mintLifecycleUid(), custody: { kind: "foreground" as const } });
  const grant = async (actor: string) => {
    const input = args(actor);
    const { actorToken } = await cotalAuthProvider.grantAgent(input);
    assertRow(input);
    return { actor, actorToken };
  };
  const assertRow = (input: ReturnType<typeof args>) => {
    const row = findManagedActor(dir, OWNER, input.actor);
    assert.ok(row);
    assert.equal(row.parent, input.parent);
    assert.equal(row.lifecycleUid, input.lifecycleUid);
    assert.deepEqual(row.allowSubscribe, input.allowSubscribe);
    assert.deepEqual(row.allowPublish, input.allowPublish);
  };
  return { args, assertRow, grant, keys: () => Object.fromEntries(values), reads: () => serviceKeyReads };
}

async function exchangePayloadFixture(row: ActorRow, actorToken: string): Promise<string> {
  const { owner, actor, lifecycleUid } = row;
  assert.ok(lifecycleUid);
  const ctx = exchangeFixtureContext({ issue: async () => participantBearer(row) });
  const server = createServer((req, res) => { void handleExchange(req, res, ctx, LOOPBACK_POLICY).catch(e => { res.statusCode = 500; res.end(String(e)); }); });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/exchange`;
    const headers = { "content-type": "application/json", authorization: `Bearer ${ctx.cap}` };
    const bearer = await fetch(url, { method: "POST", headers, body: JSON.stringify({ owner, actor, actorToken }) });
    assert.equal(bearer.status, 200);
    const issued: unknown = await bearer.json();
    assert.ok(issued && typeof issued === "object" && "token" in issued && typeof issued.token === "string");
    const grant = { scope: row.scope, role: row.role ?? null, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish, subscribe: [], endpoints: [] };
    const resume = await fetch(url, { method: "POST", headers: { ...headers, "cotal-conversation-resume": "1" },
      body: JSON.stringify({ owner, actor, actorToken, conversationResume: { v: 1, lifecycleUid, grant } }) });
    assert.equal(resume.status, 200);
    assert.deepEqual(await resume.json(), { v: 1, lifecycleUid, status: "resumed" });
    return issued.token;
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function checkStartGrantNotices() {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  const patternParent = grantActor(dir, { owner: FOREIGN, actor: "payload_pattern_parent", scope: ["spawn"], allowSubscribe: [">"], allowPublish: [] });
  const { args } = await localSpawnFixture();
  const start = { ...args("payload_started_agent"), owner: FOREIGN, parent: `${FOREIGN}.${patternParent.actor}`,
    allowSubscribe: [channel], allowPublish: [], broker: { server: SERVERS } };
  const patternGrant = await cotalAuthProvider.grantAgent(start);
  assert.deepEqual(patternGrant.activityOnlySubscribe, [channel]);
  const started = findManagedActor(dir, FOREIGN, start.actor);
  assert.ok(started);
  const filename = join(managedActorLedgerDir(dir), ledgerRowFilename(start.owner, start.actor));
  const bytes = readFileSync(filename);
  mock.timers.enable({ apis: ["Date"], now: Date.parse(started.grantedAt) });
  try {
    grantManagedActor(dir, {
      owner: start.owner, actor: start.actor, scope: start.scope, allowSubscribe: start.allowSubscribe,
      allowPublish: start.allowPublish, parent: start.parent, tokenHash: hashActorToken(patternGrant.actorToken),
      lifecycleUid: start.lifecycleUid, custody: start.custody,
    }, routed);
  } finally { mock.timers.reset(); }
  assert.deepEqual(readFileSync(filename), bytes);

  const ownParent = grantActor(dir, { owner: OWNER, actor: "payload_own_parent", scope: ["spawn"], allowSubscribe: [">"], allowPublish: [] });
  const ownStart = { ...start, owner: OWNER, actor: "payload_own_child", parent: `${OWNER}.${ownParent.actor}`, lifecycleUid: mintLifecycleUid() };
  assert.equal(Object.hasOwn(await cotalAuthProvider.grantAgent(ownStart), "activityOnlySubscribe"), false);
  const own = findManagedActor(dir, OWNER, ownStart.actor);
  assert.ok(own);
  assert.deepEqual(own.allowSubscribe, [channel]);

  const exactParent = grantActor(dir, { owner: FOREIGN, actor: "payload_exact_parent", scope: ["spawn"], allowSubscribe: [channel, "events.>"], allowPublish: [] });
  const exactStart = { ...start, actor: "payload_exact_child", parent: `${FOREIGN}.${exactParent.actor}`, lifecycleUid: mintLifecycleUid() };
  assert.equal(Object.hasOwn(await cotalAuthProvider.grantAgent(exactStart), "activityOnlySubscribe"), false);
  const exact = findManagedActor(dir, FOREIGN, exactStart.actor);
  assert.ok(exact);

  const admin = grantActor(dir, { owner: FOREIGN, actor: "payload_admin_parent", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
  const adminStart = { ...start, actor: "payload_admin_child", parent: `${FOREIGN}.${admin.actor}`, lifecycleUid: mintLifecycleUid() };
  assert.equal(Object.hasOwn(await cotalAuthProvider.grantAgent(adminStart), "activityOnlySubscribe"), false);
  const adminChild = findManagedActor(dir, FOREIGN, adminStart.actor);
  assert.ok(adminChild);
  check("start reports only the pattern-backed activity read and writes the same grant bytes", true);
  return { start, started, own, exactParent, exact, adminChild };
}

async function checkStartedPayloadReaders(payloadWriter: CotalEndpoint, lastPayloadSeq: number, control: NatsConnection) {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  const { start, started, own, exactParent, exact, adminChild } = await checkStartGrantNotices();
  const secret = newActorToken();
  const legacyInput = { owner: FOREIGN, actor: `pa_${"p".repeat(26)}`, lifecycleUid: mintLifecycleUid(), tokenHash: secret.tokenHash,
    scope: [], allowSubscribe: [channel], allowPublish: [], custody: start.custody, parent: start.parent };
  const path = join(managedActorLedgerDir(dir), ledgerRowFilename(FOREIGN, legacyInput.actor));
  writeFileSync(path, JSON.stringify({ ...legacyInput, ver: 1, grantedAt: new Date().toISOString() }), { mode: 0o600 });
  const legacy = findManagedActor(dir, FOREIGN, legacyInput.actor);
  assert.ok(legacy);
  const rewritten = grantManagedActor(dir, { ...legacyInput, label: "retained" }, false, legacy);
  assert.equal(findManagedActor(dir, FOREIGN, legacy.actor)?.label, "retained");
  assert.deepEqual(rewritten.allowSubscribe, [channel]);
  const person = participantRows.find(row => row.actor === "payload_explicit");
  assert.ok(person);
  const before = readFileSync(path, "utf8");
  const child = (actor: string, parent: string | undefined, allowSubscribe: string[], scope: string[] = []) =>
    grantManagedActor(dir, { owner: FOREIGN, actor, parent, allowSubscribe, allowPublish: [], scope, custody: { kind: "foreground" },
      lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash });
  const parentless = child("payload_operator_child", undefined, [channel]);
  const middle = child("payload_middle", `${FOREIGN}.${exactParent.actor}`, ["events.>"], ["spawn"]);
  const leaf = child("payload_leaf", `${FOREIGN}.${middle.actor}`, [channel]);
  const completeMiddle = child("payload_complete_middle", `${FOREIGN}.${exactParent.actor}`, [channel], ["spawn"]);
  const completeLeaf = child("payload_complete_leaf", `${FOREIGN}.${completeMiddle.actor}`, [channel]);
  const patterns = [">", "events.>", `events.${OWNER}.>`].map((pattern, i) => child(`payload_child_pattern_${i}`, start.parent, [pattern]));
  const readers = await Promise.all([
    ...[own, exact, person, adminChild, parentless, completeLeaf].map(async row => ({ row, bearer: await participantBearer(row), details: true })),
    ...[started, leaf, ...patterns].map(async row => ({ row, bearer: await participantBearer(row), details: false })),
    exchangePayloadFixture(rewritten, secret.actorToken).then(bearer => ({ row: rewritten, bearer, details: false })),
  ]);
  const live = await connectPayloadReaders(readers);
  const seq = await checkPayloadReads(payloadWriter, lastPayloadSeq, "fresh", live);
  assert.equal(readFileSync(path, "utf8"), before);
  check("foreign tool details follow exact starter grants while activity follows channel grants", true);
  check("a rewritten grant still exchanges, resumes and reads activity for the stored name", true);

  const { grantedAt: _grantedAt, ...middleGrant } = middle;
  assert.ok(middle.lifecycleUid && middle.tokenHash && middle.custody);
  grantManagedActor(dir, { ...middleGrant, lifecycleUid: middle.lifecycleUid, tokenHash: middle.tokenHash, custody: middle.custody, allowSubscribe: [channel] });
  const reconnect = live.filter(item => item.details || item.actor === leaf.actor);
  await Promise.all(reconnect.map(item => item.reader.reconnect()));
  const reconnected = await checkPayloadReads(payloadWriter, seq, "reconnected", reconnect.map(item => item.actor === leaf.actor ? { ...item, details: true } : item));
  check("the full starter chain and the own-owner and admin grants retain live and historical reads on reconnect", true);

  const exactReader = reconnect.find(item => item.actor === exact.actor);
  const info = exactReader?.connection.current?.info;
  assert.ok(exactReader && info);
  const stream = eventPayloadStream(space), oldName = historyReaderConsumer(calloutReaderId(info.server_id, info.client_id), 0);
  const inspector = await jetstreamManager(control);
  await inspector.consumers.add(stream, { name: oldName, ack_policy: AckPolicy.None, mem_storage: true,
    filter_subject: eventPayloadSubject(space, OWNER, PAYLOAD_ACTOR), inactive_threshold: 60_000_000_000 });
  grantActor(dir, { ...exactParent, allowSubscribe: ["events.>"] });
  const revoked = reconnect.filter(item => item.actor === exact.actor || item.actor === leaf.actor || item.actor === person.actor);
  await Promise.all(revoked.map(item => item.reader.reconnect()));
  const next = await checkPayloadReads(payloadWriter, reconnected, "narrowed", revoked.map(item => ({ ...item, details: item.actor === person.actor })));
  const current = exactReader.connection.current;
  assert.ok(current?.info && current.info.client_id !== info.client_id);
  await assert.rejects(() => current.request(`$JS.API.CONSUMER.MSG.NEXT.${stream}.${oldName}`, enc(JSON.stringify({ batch: 1, no_wait: true })), { timeout: 1500 }), /permission/i);
  assert.equal((await inspector.consumers.info(stream, oldName)).name, oldName);
  await inspector.consumers.delete(stream, oldName);
  check("at the next connect a narrowed starter hands on activity only", true);
  await Promise.all(live.map(item => item.reader.stop()));
  const afterChat = await checkChatPayloadReaders(payloadWriter, next);
  await checkOtherPayloadMints(payloadWriter, afterChat);
}

async function connectPayloadReaders(readers: { row: Pick<ActorRow, "actor" | "lifecycleUid"> & { owner?: string }; bearer?: string; creds?: string; observer?: boolean; details: boolean }[]) {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  return Promise.all(readers.map(async ({ row, bearer, creds, observer, details }) => {
    const connection: { current?: NatsConnection } = {};
    const reader = new CotalEndpoint({ space, servers: SERVERS, ...(bearer ? { bearer, sentinelCreds: callout.sentinelCreds } : { creds }),
      lifecycleUid: row.lifecycleUid, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
      onConnection: nc => { connection.current = nc; },
      card: { name: row.actor, kind: "endpoint", ...(row.owner !== undefined ? { owner: row.owner, actor: row.actor } : {}) } });
    endpoints.push(reader);
    reader.on("error", () => {});
    const activity = new Set<string>(), payloads = new Set<string>();
    reader.tap((_subject, message) => { if (message) activity.add(textOf(message)); },
      { subject: chatSubject(space, OWNER, PAYLOAD_ACTOR, channel) });
    reader.tap((_subject, message) => { if (message) payloads.add(message.id); },
      { subject: eventPayloadSubject(space, OWNER, PAYLOAD_ACTOR) });
    await reader.start();
    return { reader, connection, activity, payloads, observer, details, actor: row.actor };
  }));
}

async function checkPayloadReads(payloadWriter: CotalEndpoint, lastPayloadSeq: number, phase: string,
  live: Awaited<ReturnType<typeof connectPayloadReaders>>): Promise<number> {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  const activityText = `payload-rule activity ${phase}`, id = `payload-rule-${phase}`;
  await wait(500);
  await payloadWriter.multicast(activityText, { channel });
  const { ack } = await payloadWriter.publishEventPayload({ id, expectedLastSubjectSeq: lastPayloadSeq, parts: [{ kind: "text", text: "live payload" }] });
  for (let i = 0; i < 100 && !live.every(({ activity, payloads, details }) => activity.has(activityText) && (payloads.has(id) || !details)); i++) await wait(20);
  for (const { reader, activity, payloads, observer, details, actor } of live) {
    const options = { limit: 10, signal: AbortSignal.timeout(5000) };
    const history = observer ? await reader.channelHistory(channel, options) : (await reader.channelHistoryPage(channel, options)).items;
    assert.ok(history.some(message => textOf(message) === activityText), `${actor} reads retained activity`);
    const read = () => reader.eventPayloadHistory(OWNER, PAYLOAD_ACTOR, { limit: 10, signal: AbortSignal.timeout(5000) });
    if (details) assert.ok((await read()).some(message => message.id === id), `${actor} reads retained payload`);
    else await assert.rejects(read, /permission/i);
    assert.deepEqual([activity.has(activityText), payloads.has(id)], [true, details], `${actor} live events`);
  }
  return ack.seq;
}

async function checkChatPayloadReaders(payloadWriter: CotalEndpoint, lastPayloadSeq: number) {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  const chat = async (subject: string, allowSubscribe: string[], details: boolean) => {
    const owner = deriveOwnerToken("s".repeat(32), subject);
    const parentUid = mintLifecycleUid(), lifecycleUid = mintLifecycleUid(), actor = `chat_${"b".repeat(26)}`;
    grantActor(dir, { owner, actor: CHAT_PARENT_ACTOR, scope: [], allowSubscribe, allowPublish: [], lifecycleUid: parentUid });
    const now = Date.now();
    createPendingChatSessionRow(dir, { owner, actor, lifecycleUid, allowSubscribe: [channel], allowPublish: [], scope: [],
      holderHash: chatHolderHash(actor), admittedAt: now, expiresAt: now + 60_000, state: "pending",
      parentPin: { actor: CHAT_PARENT_ACTOR, lifecycleUid: parentUid, headRevision: 1, rowDigest: "e".repeat(64) } });
    advanceChatSessionRow(dir, { owner, actor, lifecycleUid }, { state: "active" });
    const row = { owner, actor, lifecycleUid };
    return { row, bearer: await participantBearer(row), details };
  };
  // The host-side fixture seeds active chat rows; the broker still mints via the shipped chat resolver.
  const live = await connectPayloadReaders([
    await chat("chat-pattern", ["events.>"], false), await chat("chat-exact", [channel], true),
  ]);
  const seq = await checkPayloadReads(payloadWriter, lastPayloadSeq, "chat", live);
  await Promise.all(live.map(item => item.reader.stop()));
  check("signed-in chats read activity, and only the exact starter grant gives tool details", true);
  return seq;
}

async function checkOtherPayloadMints(payloadWriter: CotalEndpoint, lastPayloadSeq: number) {
  const channel = eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR });
  const compiled = async (actor: string, exact: boolean) => {
    const placement = await placeLiteralRows({ rows: rowsOf(exact ? { exact: [channel] } : { literals: [channel] }),
      previousRead: [], existingChannels: [channel], protectedRead: [], checks: [{ label: "fixture", max: 64_000, measure: lists => JSON.stringify(lists).length }] });
    if (placement.kind !== "accept") throw new Error("fixture grant did not fit");
    const lifecycleUid = mintLifecycleUid();
    const creds = await mintCreds(auth, newIdentity(), "agent", { ...placement.lists, lifecycleUid, principal: { owner: FOREIGN, actor } });
    return { row: { actor, lifecycleUid, owner: FOREIGN }, creds, details: exact };
  };
  const live = await connectPayloadReaders([
    await compiled("compiled_literal", false), await compiled("compiled_exact", true),
  ]);
  const seq = await checkPayloadReads(payloadWriter, lastPayloadSeq, "compiled", live);
  await Promise.all(live.map(item => item.reader.stop()));
  check("compiled literal and exact policies mint their recorded event reads", true);

  // Static seats use the default local principal. Elevated views use their own read policy.
  const staticUid = mintLifecycleUid(), identity = newIdentity();
  const staticCreds = await mintCreds(auth, identity, "agent", { lifecycleUid: staticUid, allowSubscribe: ["events.>"] });
  const view = async (profile: "observer" | "admin") => ({ row: { actor: profile, lifecycleUid: mintLifecycleUid() },
    creds: await mintCreds(auth, newIdentity(), profile), observer: true, details: profile === "admin" });
  const governed = async (profile: "observer" | "admin") => ({ row: { actor: profile, lifecycleUid: mintLifecycleUid() }, observer: true,
    creds: await mintCreds(auth, newIdentity(), profile, { governedRead: { allowSubscribe: [channel], literalSubscribe: [], denySubscribe: [], eventActors: [] } }),
    details: profile === "observer" });
  const other = await connectPayloadReaders([
    { row: { actor: identity.id, lifecycleUid: staticUid }, creds: staticCreds, details: false }, await view("observer"), await view("admin"),
    await governed("observer"), await governed("admin"),
  ]);
  await checkPayloadReads(payloadWriter, seq, "profiles", other);
  await Promise.all(other.map(item => item.reader.stop()));
  check("static agent, observer and admin mints keep their event read policy", true);
}

async function withLocalRegistry<T>(fn: () => Promise<T>): Promise<T> {
  const home = process.env.COTAL_HOME;
  process.env.COTAL_HOME = join(root, "registry-home");
  try { return await fn(); }
  finally {
    if (home === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = home;
  }
}

async function checkMalformedRegisteredBrokers(grant: (actor: string) => Promise<unknown>): Promise<void> {
  const cases = [
    ["bad hostname", "nats://bad host:4222", "bad_hostname_child"],
    ["out-of-range port", "nats://127.0.0.1:99999", "bad_port_child"],
    ["free text", "not a url at all", "free_text_child"],
  ] as const;
  for (const [label, server, actor] of cases) {
    recordMesh({ ...localRecord, server });
    const out = process.stdout.write, err = process.stderr.write;
    let writes = 0;
    const capture = () => { writes++; return true; };
    process.stdout.write = capture;
    process.stderr.write = capture;
    try { await grant(actor); }
    finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
    check(`local spawn: registered ${label} preserves the row without output`, writes === 0, { writes });
  }
}

async function checkOfflineLocalSpawns(): Promise<void> {
  grantActor(dir, { owner: OWNER, actor: SPAWNER, scope: ["spawn"], allowSubscribe: [">"], allowPublish: [">"] });
  await withLocalRegistry(async () => {
    const { args, assertRow, grant, keys, reads } = await localSpawnFixture();
    offlineGrants.push({ condition: "no-record", ...await grant("local_child") });
    check("local spawn: no broker registration preserves the legacy grant", reads() === 0);
    recordMesh({ ...localRecord, stoppedByDown: true });
    offlineGrants.push({ condition: "stopped-registration", ...await grant("stopped_child") });
    check("local spawn: stopped registration preserves the ledger write without opening authority", reads() === 0);
    recordMesh(localRecord);
    offlineGrants.push({ condition: "unreachable-broker", ...await grant("unreachable_child") });
    check("local spawn: connection refused preserves the ledger write after trying the recorded broker", reads() === 1);
    writeFileSync(meshFile(space), "not JSON");
    await grant("damaged_registry_child");
    check("local spawn: a damaged registry record preserves the ledger write without opening authority", reads() === 1);
    recordMesh(localRecord);
    const legacy = join(authDir(root), encodeURIComponent(space));
    const pin = join(legacy, "idp.json");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(pin, "{}");
    try {
      await grant("legacy_layout_child");
      check("local spawn: legacy user-auth state preserves the ledger write without migrating or opening authority", reads() === 1 && existsSync(pin));
    } finally { rmSync(legacy, { recursive: true, force: true }); }

    const explicit = { ...args("explicit_unreachable_child"), broker: { server: SERVERS } };
    await assert.rejects(cotalAuthProvider.grantAgent(explicit), /connection refused/);
    check("local spawn: an explicit broker still reports dial failure", findManagedActor(dir, OWNER, explicit.actor) === undefined);

    recordMesh({ ...localRecord, server: "nats://plugin-routing-test.invalid:4222" });
    const beforeDns = reads();
    offlineGrants.push({ condition: "unresolved-broker", ...await grant("unresolved_child") });
    check("local spawn: a registered .invalid hostname preserves the grant without a transport error", reads() === beforeDns + 1);
    const stalled = args("stalled_dns_child");
    const { actorToken, ...timing } = await runSpawnDnsFixture(server => {
      recordMesh({ ...localRecord, server });
      const { store: _store, ...wireArgs } = stalled;
      return { args: wireArgs, keys: keys() };
    });
    assertRow(stalled);
    offlineGrants.push({ condition: "stalled-dns", actor: stalled.actor, actorToken });
    check("local spawn: unanswered DNS writes the grant within 5 seconds", timing.requests > 0 && timing.reads > 0
      && timing.elapsed >= 2_500 && timing.elapsed < 5_000, timing);
    check("local spawn: the built provider process exits within 5 seconds of its last line", timing.exitMs < 5_000, timing);
    console.log(`  stalled DNS grant: ${timing.elapsed} ms, exit after output: ${timing.exitMs} ms`);
    await checkSilentRegisteredBroker(grant);
    await checkMalformedRegisteredBrokers(grant);
    recordMesh(localRecord);
  });
}

async function setRoutingRecord(control: NatsConnection, state: object): Promise<void> {
  await jetstream(control).publish(pluginChannelSpaceStateSubject(space), enc(JSON.stringify(state)));
}

async function checkRegisteredLocalSpawns(control: NatsConnection): Promise<void> {
  await withLocalRegistry(async () => {
    const { args, assertRow, grant, keys } = await localSpawnFixture();
    const stateSubject = pluginChannelSpaceStateSubject(space);
    let observed = 0;
    const requests = control.subscribe(`$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`, { callback: (error, msg) => {
      if (!error && msg.json<{ last_by_subj?: string }>().last_by_subj === stateSubject) observed++;
    } });
    try {
      await control.flush();
      await setRoutingRecord(control, { version: 1, epoch: 1, enabled: false });
      await grant("registered_child");
      await control.flush();
      check("local spawn: registered off space reads the exact protected key and writes without a broker argument", observed === 1);
      const named = args("registered_named_child");
      const result = await runSpawnDnsFixture(server => {
        recordMesh({ ...localRecord, server });
        const { store: _store, ...wireArgs } = named;
        return { args: wireArgs, keys: keys() };
      }, PORT);
      assertRow(named);
      await control.flush();
      check("local spawn: a DNS-resolved registered hostname reads the exact protected key", result.requests > 0 && observed === 2);
      // A malformed first entry must not choose WebSocket transport for the valid TCP entry.
      recordMesh({ ...localRecord, server: `ws://bad host:4222, ${SERVERS}` });
      await grant("registered_mixed_child");
      await control.flush();
      check("local spawn: a mixed list skips the malformed address and reads once from the valid broker", observed === 3);
      recordMesh(localRecord);
    } finally { requests.unsubscribe(); }

    await setRoutingRecord(control, { version: 1, epoch: 1, enabled: true });
    const on = args("registered_on_child");
    await assert.rejects(cotalAuthProvider.grantAgent(on), /would exceed its spawner's grant - delegation only narrows:/);
    check("local spawn: a read of enabled state refuses only the overreaching child", findManagedActor(dir, OWNER, on.actor) === undefined);
    const chat = args("registered_on_chat");
    await cotalAuthProvider.grantAgent({ ...chat, allowSubscribe: ["general"], allowPublish: ["general"] });
    check("local spawn: a granted ordinary chat child still writes while routing is enabled", findManagedActor(dir, OWNER, chat.actor)?.allowPublish[0] === "general");

    recordMesh({ ...localRecord, server: `nats://127.0.0.1:${await pickFreePort()}` });
    const explicit = { ...args("explicit_broker_child"), broker: { server: SERVERS } };
    await assert.rejects(cotalAuthProvider.grantAgent(explicit), /would exceed its spawner's grant - delegation only narrows:/);
    check("local spawn: the explicit broker's enabled state takes precedence over the unreachable registration", findManagedActor(dir, OWNER, explicit.actor) === undefined);
    recordMesh(localRecord);

    await setRoutingRecord(control, { version: 1, epoch: 1, enabled: "invalid" });
    const invalid = args("invalid_state_child");
    await assert.rejects(cotalAuthProvider.grantAgent(invalid), /invalid or unsupported plugin channel space state/);
    check("local spawn: an invalid protected broker record still refuses the write", findManagedActor(dir, OWNER, invalid.actor) === undefined);
    await setRoutingRecord(control, { version: 1, epoch: 1, enabled: false });
  });
}

try {
  await checkOfflineLocalSpawns();
  srv = spawn("nats-server", ["-c", join(root, "server.conf")], { env, stdio: ["ignore", "ignore", "pipe"] });
  srv.stderr?.on("data", (chunk: Buffer) => { brokerLog += chunk.toString(); });
  releaseBroker = teardownOnSignal(srv, root);
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);

  const mgrCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: mgrCreds });
  const routingNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(mgrCreds)), inboxPrefix: `_INBOX_${idFromCreds(mgrCreds)}`, reconnect: false });
  raws.push(routingNc);
  readPluginChannelState = pluginChannelStateResolver(await jetstreamManager(routingNc, { checkAPI: false }), space);
  await seedChannelRegistry({ servers: SERVERS, space, creds: mgrCreds, file: { defaults: { replay: true }, channels: {
    general: { replay: true, deliveryClass: "live" }, [eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR })]: { replay: true, deliveryClass: "live" },
  } } });
  const mgr = new CotalEndpoint({ space, servers: SERVERS, creds: mgrCreds, channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "prov", role: "manager", kind: "endpoint" } });
  mgr.on("error", () => {}); await mgr.start(); endpoints.push(mgr);
  const pId = newIdentity(), uidP = mintLifecycleUid();
  const pCreds = await provisionAgent(mgr, auth, pId, { allowSubscribe: ["general"], allowPublish: ["general"], subscribe: [], lifecycleUid: uidP });
  const poster = new CotalEndpoint({ space, servers: SERVERS, creds: pCreds, lifecycleUid: uidP, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false, card: { id: pId.id, name: "poster", kind: "agent" } });
  poster.on("error", () => {}); await poster.start(); endpoints.push(poster);
  for (let i = 1; i <= 10; i++) await poster.multicast(`general ${i}`, { channel: "general" });

  // The shipped callout and permission builder. The ledger row grants the admin scope the view needs.
  const calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  raws.push(calloutNc);
  const ledgerAcl = ledgerAclResolver(dir, NO_AGENT_LINKS);
  const chatAcl = chatAwareAclResolver(dir, ledgerAcl), routedChatAcl = chatAwareAclResolver(dir, token => ledgerAcl(token, true));
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space,
    token: { key: publicKey as never, issuer: ISS },
    recordIssuance: async () => {},
    authorizeActor: async (t) => { if (!t.act.view && !chatSessionAliasPresent(dir, t.owner, t.act.actor)) await ledgerAuthorizeConnect(dir, NO_AGENT_LINKS)(t); },
    permissionsFor: calloutPermissions((t, enabled) => t.act.view
      ? { allowSubscribe: ["general"], allowPublish: [], lifecycleUid: smokeUid, scope: ["admin"] }
      : (enabled ? routedChatAcl : chatAcl)(t), undefined, undefined, undefined, undefined, undefined, resolveRouting),
    log: (l) => {
      if (routed && l.includes("outcome=denied")) calloutDenials.push(l);
      if (/denied|drop|fail/i.test(l)) console.log("  [callout]", l);
    },
  });
  await calloutNc.flush();

  // A test-only allow-all inspector in the data account: it counts consumers and sees the endpoint's
  // JetStream requests, reply subjects included, as any subscriber to those subjects would.
  const inspId = newIdentity();
  const inspJwt = await encodeUser("history-inspector", fromPublic(inspId.id), fromPublic(auth.account.pub),
    { pub: { allow: [">"] }, sub: { allow: [">"] } }, { signer: fromSeed(enc(auth.account.signingSeed)) });
  const control = await connect({ servers: SERVERS, authenticator: credsAuthenticator(fmtCreds(inspJwt, fromSeed(enc(inspId.seed)))), maxReconnectAttempts: 0 });
  raws.push(control);
  const jsm = await jetstreamManager(control);
  const CHAT = chatStream(space);
  const count = async () => (await jsm.streams.info(CHAT)).state.consumer_count;
  const exists = async (name: string) => jsm.consumers.info(CHAT, name).then(() => true, () => false);
  /** Each history-reader create on CHAT: the consumer name and the inbox nonce its reply names. */
  const seen: { name: string; nonce: string }[] = [];
  for (const subject of [`$JS.API.CONSUMER.CREATE.${CHAT}`, `$JS.API.CONSUMER.CREATE.${CHAT}.>`])
    control.subscribe(subject, { callback: (err, m) => {
      if (err || !m.reply) return;
      const name = (m.json<{ config?: { name?: string } }>().config?.name) ?? "";
      if (name.startsWith("hist_") || name.startsWith("chathist_"))
        seen.push({ name, nonce: m.reply.slice("_INBOX_".length, m.reply.indexOf(".")) });
    } });
  await control.flush();

  const dashBearer = await adminBearer("dashboard");
  const dash = new CotalEndpoint({
    space, servers: SERVERS, bearer: dashBearer, sentinelCreds: callout.sentinelCreds,
    card: { name: "dashboard", kind: "endpoint" },
    channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
  });
  dash.on("error", () => {}); await dash.start(); endpoints.push(dash);
  const base = await count();

  // 1. The callout's grant and the endpoint's reader names agree: every read deletes its readers.
  const page = await dash.channelHistory("general", { limit: 5 }).then((r) => r.map(textOf).join("|"), (e: Error) => e.message);
  check("positive control: the user-mode admin endpoint reads the newest page through the callout",
    page === "general 6|general 7|general 8|general 9|general 10", page);
  let answered = 0;
  let first: string | undefined;
  for (let i = 0; i < READS; i++)
    await dash.channelHistory("general", { limit: 5 }).then((r) => { if (r.length === 5) answered++; }, (e: Error) => { first ??= e.message; });
  const afterReads = await count();
  check(`user mode: ${READS} sequential reads all answer and leave no consumer`, answered === READS && afterReads === base, { answered, first, base, afterReads });

  // 2. Two connections of the same principal can share an inbox name but never a reader grant.
  const victim = seen[0];
  check("positive control: the endpoint's reader name and bound inbox name were seen on the wire",
    victim !== undefined && new RegExp(`^${OWNER}-dashboard-[a-z0-9]{25}$`).test(victim.nonce), seen.slice(0, 1));
  await jsm.consumers.add(CHAT, { name: victim.name, ack_policy: AckPolicy.None, mem_storage: true, inactive_threshold: 60_000_000_000 });
  const dialAdmin = async (bearer: string, name: string) => {
    const nc = await connect({
      servers: SERVERS, name, inboxPrefix: `_INBOX_${name}`, reconnect: false, maxReconnectAttempts: 0,
      authenticator: [credsAuthenticator(enc(callout.sentinelCreds)), tokenAuthenticator(bearer)],
    });
    raws.push(nc);
    return nc;
  };
  const checkReaderIsolation = async (bearer: string, name: string, label: string) => {
    const nc = await dialAdmin(bearer, name);
    const otherJsm = await jetstreamManager(nc);
    const admitted = await otherJsm.streams.info(CHAT).then(() => true, () => false);
    check(`positive control: ${label} can read stream info`, admitted);
    const outcome = await otherJsm.consumers.delete(CHAT, victim.name).then(() => "deleted", (e: Error) => e.message);
    const survives = await exists(victim.name);
    check(`user mode: ${label} cannot delete another connection's reader`,
      /permission/i.test(outcome) && survives, { outcome, survives });
    return { outcome, survives };
  };
  const { outcome, survives } = await checkReaderIsolation(dashBearer, victim.nonce, "same principal on a shared bound inbox");
  const otherBearer = await adminBearer("intruder");
  const mismatched = await dialAdmin(otherBearer, userInboxConnId(OWNER, "dashboard")).then(
    () => "admitted", (e: Error) => e.message,
  );
  check("user mode: a different principal is refused a bound name outside its principal",
    /authorization violation/i.test(mismatched), mismatched);
  await checkReaderIsolation(otherBearer, `ibx${randomUUID().replaceAll("-", "")}`, "different principal on its own legacy inbox");
  await jsm.consumers.delete(CHAT, victim.name).catch(() => {});

  // 3. A reconnect is a new connection, so its reader names are new, and reads go on.
  const dashNc = (dash as unknown as { conn: { nc: NatsConnection } }).conn.nc;
  const cidBefore = dashNc.info?.client_id;
  await dashNc.reconnect();
  // The client clears its INFO when it starts to dial and sets it again when the new server's INFO arrives.
  for (let i = 0; i < 50 && (!dashNc.info || dashNc.info.client_id === cidBefore); i++) await wait(100);
  const seenBefore = seen.length;
  const again = await dash.channelHistory("general", { limit: 5 }).then((r) => r.length, (e: Error) => e.message);
  const afterReconnect = await count();
  const moved = seen.slice(seenBefore).map((s) => s.name.slice(0, s.name.lastIndexOf("_")));
  check("user mode: after a reconnect the read answers and leaves no consumer", again === 5 && afterReconnect === base, { again, afterReconnect, base, cidBefore, cidAfter: dashNc.info?.client_id });
  check("user mode: ...under reader names of the new connection, not the old one",
    moved.length > 0 && moved.every((p) => p !== victim.name.slice(0, victim.name.lastIndexOf("_"))), { moved, before: victim.name });

  const chat = chatSubject(space, "*", "*", "general");
  const readerUid = mintLifecycleUid();
  const readerRow = grantActor(dir, { owner: OWNER, actor: "cli", scope: [], lifecycleUid: readerUid, allowSubscribe: ["general"], allowPublish: [] });
  const memberUid = mintLifecycleUid();
  const joinRow = grantActor(dir, { owner: FOREIGN, actor: "general_member", scope: [], lifecycleUid: memberUid, allowSubscribe: ["general"], allowPublish: [] });
  await provisionAgentDurables(mgr, { owner: joinRow.owner, actor: joinRow.actor, lifecycleUid: memberUid }, { subscribe: ["general"] });
  const member = new CotalEndpoint({
    space, servers: SERVERS, bearer: await participantBearer(joinRow), sentinelCreds: callout.sentinelCreds,
    lifecycleUid: memberUid, channels: ["general"], watchPresence: false, registerPresence: false,
    card: { name: joinRow.actor, kind: "agent" },
  });
  endpoints.push(member);
  await member.start();

  let observerNc: NatsConnection | undefined;
  const observer = new CotalEndpoint({
    space, servers: SERVERS, bearer: await participantBearer(readerRow), sentinelCreds: callout.sentinelCreds,
    lifecycleUid: readerUid, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
    omitFromLiveMembership: true, card: { name: "history", kind: "endpoint" },
    onConnection: (nc) => { observerNc = nc; },
  });
  endpoints.push(observer);
  observer.on("error", () => {});
  await observer.start();
  let sawPost = false;
  observer.tap((_subject, message) => { if (message && textOf(message) === "observer follow probe") sawPost = true; }, { subject: chat });
  await observerNc!.flush();
  const followingAt = Date.now();
  const { items } = await observer.channelHistoryPage("general", { limit: 1 });
  check("user mode: the scoped observer reads history using a bound, marked reply inbox", items.length === 1
    && textOf(items[0]!) === "general 10"
    && seen.some(({ nonce }) => new RegExp(`^${OWNER}-cli-_[a-z0-9]{25}$`).test(nonce)));
  await poster.multicast("observer follow probe", { channel: "general" });
  for (let i = 0; i < 100 && !sawPost; i++) await wait(20);
  check("user mode: the bound history observer receives the live post", sawPost);

  feed = await startMembershipFeed({ servers: SERVERS, tls: false, space, accountId: auth.account.pub,
    observerCreds: await mintMembershipObserverCreds(auth, newIdentity()),
    rwCreds: await mintCreds(auth, newIdentity(), "membership-rw") });
  await feed.poll();
  const census = await dash.readMembership();
  check("user mode: a fresh census includes the joined participant but has no row for the scoped observer",
    (census.asOf ?? 0) >= followingAt && census.members.some((m) => m.id === member.card.id && m.live.includes("general"))
    && !census.members.some((m) => m.id === observer.card.id), census);

  const payloadUid = mintLifecycleUid();
  const payloadWriter = new CotalEndpoint({
    space, servers: SERVERS, lifecycleUid: payloadUid,
    creds: await mintCreds(auth, newIdentity(), "agent", { principal: { owner: OWNER, actor: PAYLOAD_ACTOR }, lifecycleUid: payloadUid,
      allowPublish: [eventChannel({ owner: OWNER, actor: PAYLOAD_ACTOR })] }),
    channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
    card: { name: "payload_writer", kind: "endpoint", owner: OWNER, actor: PAYLOAD_ACTOR },
  });
  endpoints.push(payloadWriter);
  await payloadWriter.start();
  const retainedPayload = await payloadWriter.publishEventPayload({ id: "participant-payload-probe", expectedLastSubjectSeq: 0, parts: [{ kind: "text", text: "retained payload" }] });
  const PAYLOAD = eventPayloadStream(space);
  const payloadBase = (await jsm.streams.info(PAYLOAD)).state.consumer_count;
  for (const row of participantRows) {
    const participant = new CotalEndpoint({
      space, servers: SERVERS, bearer: await participantBearer(row), sentinelCreds: callout.sentinelCreds,
      channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
      card: { name: row.actor, kind: "endpoint" },
    });
    endpoints.push(participant);
    await participant.start();
    const read = () => participant.eventPayloadHistory(OWNER, PAYLOAD_ACTOR, { limit: 10, signal: AbortSignal.timeout(5000) });
    if (row.actor === "payload_broad") {
      const logStart = brokerLog.length;
      await assert.rejects(read(), /permission/i);
      // The permission reply and the broker's stderr pipe arrive independently.
      let refused: string | undefined;
      const logDeadline = Date.now() + 5000;
      do {
        refused = brokerLog.slice(logStart).split("\n").find(line => line.includes("Publish Violation")
          && line.includes(`$JS.API.CONSUMER.CREATE.${PAYLOAD}.hist_`) && line.includes(`.evp.${OWNER}.${PAYLOAD_ACTOR}`));
        if (refused || Date.now() >= logDeadline) break;
        await wait(20);
      } while (true);
      assert.ok(refused, `the broker logs the foreign payload history permission violation; broker log tail:\n${brokerLog.slice(-8000)}`);
      console.log(refused);
      console.log("PASS participant foreign payload history denied despite chat and event wildcards, with broker permission violation");
    } else {
      for (const rows of await Promise.all([read(), read()]))
        assert.ok(rows.some(message => message.id === "participant-payload-probe"), `${row.actor} reads retained payload history`);
      console.log(`PASS ${row.actor}: concurrent participant payload history reads`);
    }
    assert.equal((await jsm.streams.info(PAYLOAD)).state.consumer_count, payloadBase, "payload history leaves no consumer behind");
    await participant.stop();
  }

  await checkStartedPayloadReaders(payloadWriter, retainedPayload.ack.seq, control);
  await checkRoutedCallout(control);
  console.log(`  counts ${JSON.stringify({ reads: READS, answered, base, afterReads, outcome, survives, again, afterReconnect })}`);
} finally {
  await feed?.stop();
  for (const nc of raws) await nc.close().catch(() => {});
  for (const ep of endpoints.reverse()) await ep.stop().catch(() => {});
  srv?.kill("SIGKILL");
  await wait(200);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  releaseBroker?.();
}
finish();
