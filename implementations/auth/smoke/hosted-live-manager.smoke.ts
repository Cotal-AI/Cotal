/** Same-connection starts against a REAL Manager and REAL JWT broker in a private fixture.
 *
 *  With --opencode it also starts the OpenCode 2 that COTAL_OPENCODE_BIN names on the same fixture and reads which tools its model
 *  is offered while the owner changes the agent's rights. */
import nodeAssert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { connect, PermissionViolationError, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  callerRailTokens, CotalEndpoint, EpEnvelopeError, epCall, epRequestSubject, issuedUserCaller, LIVE_CHANNEL_ENDPOINT, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds,
  mintRequestReaderCreds, newIdentity, observeAccountLivenessWithCreds, parseEndpointReply, registry,
  resolvePublisherServer, setupSpaceStreams, standaloneConnectOpts, type Command, type Connector,
  provisionAgentDurables, type EndpointRequest, type IssuedCaller, type StatedPublisherConnection,
} from "@cotal-ai/core";
import { bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, liveChannelBootstrap, membershipObserverCredsKey,
  membershipRwCredsKey, recordMesh, saveRequestAccount, userAuthStateDir } from "@cotal-ai/workspace";
import { countedAssert, emitSentinel, privateUserHome } from "@cotal-ai/smoke-kit";
import { MANAGER_CONTRACTS, managerGrantPolicyFor } from "../../manager/src/manager-service-contract.js";
import { startDeliveryService } from "../../delivery/src/index.js";
import { fixtureSignIn, runConnectorStarts } from "../../../extensions/connector-claude-code/smoke/_live-manager-starts.js";
import { runOpenCodeToolList } from "../../../extensions/connector-opencode/smoke/_live-tool-list.js";
import { nativeRemoteManager } from "../../manager/smoke/_native-remote-manager.js";
import type { LiveManagerAuthority } from "@cotal-ai/manager";
import "../../runtime/src/index.js";
import {
  decideCurrentCapabilityGrant, deriveOwnerForIdpSubject, grantActor, grantManagedActor, liveChannelAuthority, loadOwnerSecret, newActorToken, observeLiveManagerIngress, startAuthService,
  type AuthServiceHandle, type LiveManagerAdmissionSource, type LiveRightsEdit, type LiveRightsEditResult,
} from "../src/index.js";
import { startHostedAuthFixture, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { findManagedActor, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, generationKey, readParentAdmission, removeEndedSignInNotes } from "../src/managed-parent-admission.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";

if (process.argv[2] === "agent-bearer") {
  const raw = process.argv.slice(3);
  const values: Record<string, string> = {};
  for (let i = 0; i < raw.length; i += 2) values[raw[i]!.slice(2)] = raw[i + 1]!;
  await registry.resolve<Command>("command", "agent-bearer").run({ values, positionals: [], raw });
  process.exit(0);
}

type Site = HostedAuthFixture["accounts"][number];
type Start = "spawn" | "run-start";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const { cells } = counted;
const commands = ["live-spawn", "live-run-start"] as const;
const life = () => mintLifecycleUid();
const text = new TextEncoder(), decode = new TextDecoder();
const makeConnector: Connector = { kind: "connector", name: "fixture", requires: ["node"],
  readinessTimeoutMs: 1_000,
  buildLaunch: opts => ({ command: process.execPath, args: ["-e", `setTimeout(() => {}, ${["worker", "cleanup_peer"].includes(opts.name) ? 60_000 : 4_000})`], env: {} }) };
registry.register(makeConnector);
process.env.COTAL_HOME = join(privateUserHome().dir, ".cotal");

async function localSignIn() {
  const key = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(key.publicKey), alg: "EdDSA", kid: "fixture" };
  const idp = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [jwk] })));
  await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  const sub = "owner";
  const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin)
    .setSubject(sub).setIssuedAt().setExpirationTime("10m").sign(key.privateKey);
  return { origin, sub, token, close: () => { idp.closeAllConnections(); return new Promise<void>(resolve => idp.close(() => resolve())); } };
}

async function requestReader(fx: HostedAuthFixture, site: Site) {
  const account = site.requestAccount!;
  const creds = await mintRequestReaderCreds(account, { endpoint: "manager", instanceId: life(), commands, classOnly: true }, newIdentity());
  const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
  return { nc, account: account.account.pub };
}

async function issuerSource(fx: HostedAuthFixture, site: Site) {
  const credentials = await mintMembershipObserverCreds(site.auth, newIdentity());
  const { nc } = await requestReader(fx, site);
  const brokerIds = new Set([nc.info!.server_id!]);
  await nc.close();
  const resolve: LiveManagerAdmissionSource["serverIdFor"] = async (publisher: StatedPublisherConnection) => resolvePublisherServer(await observeAccountLivenessWithCreds({
    servers: fx.servers, observerCreds: credentials, accountId: site.accountPublicKey, options: { settleMs: 35, maxWaitMs: 500 },
  }), brokerIds, publisher);
  return observeLiveManagerIngress(site.space, site.accountPublicKey, resolve);
}

async function startConnectorDelivery(fx: HostedAuthFixture, site: Site, rights: NonNullable<AuthServiceHandle["liveRights"]>) {
  const { space, auth, store, stateDir, accountPublicKey } = site;
  await saveRequestAccount(store, site.requestAccount!);
  const composition = { injected: true as const };
  const observer = await mintMembershipObserverCreds(auth, newIdentity());
  await Promise.all([
    store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery")),
    store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw")),
    store.put(membershipObserverCredsKey(space, composition), observer),
    store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity())),
  ]);
  const { nc } = await requestReader(fx, site);
  const serverId = nc.info!.server_id!;
  await nc.close();
  const delivery = await startDeliveryService({ space, servers: fx.servers, stateDir, store, storeIdentity: store.identity,
    context: { accountPublicKey, lifecycleUid: life() }, endpoints: [LIVE_CHANNEL_ENDPOINT],
    liveChannels: { authority: liveChannelAuthority(rights), rights, expectedServerIds: [serverId] } });
  try {
    await bootstrapDaemonEndpoint({ auth, servers: fx.servers, space, store, log: () => {} }, liveChannelBootstrap());
    return delivery;
  } catch (error) { await delivery.close(); throw error; }
}

async function provisionStarterInbox(fx: HostedAuthFixture, site: Site, ...targets: { owner: string; actor: string; lifecycleUid: string }[]) {
  const ep = new CotalEndpoint({ servers: fx.servers, space: site.space, channels: [],
    creds: await mintCreds(site.auth, newIdentity(), "provisioner"), card: { name: "provisioner", kind: "endpoint" },
    consume: false, registerPresence: false, watchPresence: false });
  await ep.start();
  try { for (const target of targets) await provisionAgentDurables(ep, target, { durableMembership: false }); }
  finally { await ep.stop(); }
}

async function post<T>(service: AuthServiceHandle, path: string, value: unknown): Promise<T> {
  const response = await fetch(`${service.url}${path}`, { method: "POST",
    headers: { authorization: `Bearer ${service.cap}`, "content-type": "application/json" }, body: JSON.stringify(value) });
  const result = await response.json() as { error?: string; code?: ConstructorParameters<typeof EpEnvelopeError>[0]; outcome?: "not-executed" } & T;
  if (!response.ok) throw new EpEnvelopeError(result.code ?? (response.status === 403 ? "permission-denied" : "unavailable"), result.error ?? `HTTP ${response.status}`, undefined, result.outcome);
  return result;
}

async function call(nc: NatsConnection, space: string, caller: IssuedCaller, command: Start, native = false, name = "worker") {
  const nonce = randomBytes(24).toString("base64url");
  const wireCommand = native ? command : `live-${command}`;
  const contract = MANAGER_CONTRACTS[command];
  const envelope: EndpointRequest = { v: 1, id: life(), class: "ephemeral", replyExpected: true, deadlineMs: 20_000,
    op: { endpoint: "manager", command: wireCommand, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest },
    from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
    args: command === "spawn" ? { name, agent: "fixture", events: false } : { source: 'log("live grant");' },
  };
  const subject = epRequestSubject(space, { endpoint: "manager", command: wireCommand, route: { mode: "one" }, caller, nonce });
  if (native) {
    const status = nc.status()[Symbol.asyncIterator]();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const expired = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the native publish was not broker-denied")), 3000); });
      nc.publish(subject, text.encode(JSON.stringify(envelope)));
      for (;;) {
        const { value, done } = await Promise.race([status.next(), expired]);
        if (done) assert.fail("the caller closed during the native check");
        if (value.type === "error" && value.error instanceof PermissionViolationError && value.error.subject === subject) return;
      }
    } finally { clearTimeout(timer); void status.return?.(); }
  }
  const tail = `${callerRailTokens(caller).join(".")}.${nonce}`;
  const prefix = `cotal.${space}.ep.v1.reply`;
  const subscription = nc.subscribe(`${prefix}.*.*.*.${tail}`, { max: 1, timeout: envelope.deadlineMs });
  nc.publish(subject, text.encode(JSON.stringify(envelope)), { reply: `${prefix}._nr._nr._nr.${tail}` });
  for await (const msg of subscription) {
    assert.notEqual(msg.headers?.code, 503, "the dedicated Manager has no broker responder");
    const reply = parseEndpointReply(JSON.parse(decode.decode(msg.data)));
    assert.equal(reply.id, envelope.id);
    return reply;
  }
  throw new Error("the dedicated Manager did not reply");
}

async function checkEdit(service: AuthServiceHandle, nc: NatsConnection, space: string, caller: IssuedCaller, idpToken: string,
  holdAtIssuer: (hook: (() => Promise<void>) | undefined) => void) {
  const target = { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid };
  const { server_id: serverId, client_id: cid } = nc.info!;
  assert.ok(serverId && cid);
  const edit = (value: Omit<Extract<LiveRightsEdit, { kind: "add" }>, "operationId" | "expectedRevision"> | { kind: "remove"; grantId: string }, expectedRevision: number) =>
    post<LiveRightsEditResult>(service, "/live-rights/edit", { idpToken, target, edit: { ...value, expectedRevision, operationId: randomBytes(16).toString("hex") } });
  let { revision } = await post<{ revision: number }>(service, "/live-rights/review", { idpToken, target });
  for (const [command, capability] of [["spawn", "spawn"], ["run-start", "run"]] as const) {
    const beforeGrant = await call(nc, space, caller, command);
    assert.equal(beforeGrant?.error?.code, "permission-denied", JSON.stringify(beforeGrant));
    const added = await edit({ kind: "add", rights: [{ kind: "capability", capability }], expiresAt: Date.now() + 60_000 }, revision);
    assert.ok(added.grantId);
    await call(nc, space, caller, command, true);
    const allowed = await call(nc, space, caller, command);
    assert.equal(allowed?.ok, true, JSON.stringify(allowed));
    ({ revision } = await edit({ kind: "remove", grantId: added.grantId }, added.revision));
    const removed = await call(nc, space, caller, command);
    assert.equal(removed?.error?.code, "permission-denied", JSON.stringify(removed));
    assert.deepEqual([nc.info?.server_id, nc.info?.client_id], [serverId, cid]);
    assert.equal((await service.liveRights!.resolveLiveRightsCaller({ ...target, serverId, cid, generation: caller.generation })).lifecycleUid, caller.uid);
    console.log(`PASS owner's edit grants and removes ${command} on the same connection and lifecycle; native publish stays denied`);

    const queued = await edit({ kind: "add", rights: [{ kind: "capability", capability }], expiresAt: Date.now() + 60_000 }, revision);
    assert.ok(queued.grantId);
    let checked = false;
    holdAtIssuer(async () => {
      checked = true;
      ({ revision } = await edit({ kind: "remove", grantId: queued.grantId! }, queued.revision));
    });
    try {
      const refused = await call(nc, space, caller, command, false, "revoked");
      assert.equal(refused?.error?.code, "permission-denied", JSON.stringify(refused));
      assert.equal(refused?.error?.outcome, "not-executed");
      assert.ok(checked, "revocation happened after the Manager dispatched to the issuer");
    } finally { holdAtIssuer(undefined); }
    console.log(`PASS the issuer refuses ${command} after removal between dispatch and the hosted write`);
  }
}

const idp = await localSignIn();
let fx: HostedAuthFixture | undefined, source: Awaited<ReturnType<typeof issuerSource>> | undefined;
let service: AuthServiceHandle | undefined, delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
let remote: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined, callerNc: NatsConnection | undefined;
let beforeIssuerRead: (() => Promise<void>) | undefined;
let beforeConnectorIssuerRead: (() => Promise<void>) | undefined;
let connectorCells: number;
let openCode = { passed: 0, failed: 0 };
try {
  fx = await startHostedAuthFixture("live-start", 1, { idpUrl: `${idp.origin}/api/auth`, serverName: "fixture-broker",
    requestClassCommands: commands.map(command => ({ endpoint: "manager", command })), requestEndpoints: ["artifacts", LIVE_CHANNEL_ENDPOINT] });
  const site = fx.accounts[0]!, { space, stateDir, accountPublicKey, store } = site;
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, idp.origin, idp.sub);
  const launcher = grantActor(stateDir, { owner, actor: "cli", scope: ["run", "spawn", "supervise"], allowSubscribe: [], allowPublish: [] });
  const actor = "starter", uid = life(), { actorToken, tokenHash } = newActorToken();
  const legacy = { owner, actor: "legacy", lifecycleUid: life(), ...newActorToken() };
  grantManagedActor(stateDir, { owner, actor: legacy.actor, lifecycleUid: legacy.lifecycleUid, tokenHash: legacy.tokenHash,
    scope: ["spawn"], allowSubscribe: [], allowPublish: [], custody: { kind: "foreground" } });
  const viewSeat = { owner, actor: "view_seat", lifecycleUid: life(), ...newActorToken() };
  withManagedGrantTransaction(stateDir, tx => {
    tx.grantManaged({ ...viewSeat, scope: ["spawn"], allowSubscribe: [], allowPublish: [], custody: { kind: "foreground" } }, false, undefined, "service-checked");
    recordServiceCheckedEnrollment(stateDir, { space, ...viewSeat });
  });
  const ceiling = { scope: [], allowSubscribe: [], allowPublish: [] };
  const parent = captureGrantOccurrence(stateDir, { owner, actor: "cli", uid: launcher.lifecycleUid! });
  assert.ok(parent);
  withManagedGrantTransaction(stateDir, tx => {
    tx.grantManaged({ ...ceiling, owner, actor, lifecycleUid: uid, parent: `${owner}.cli`,
    custody: { kind: "remote-manager", instanceId: life() }, tokenHash }, false, { v: 1, space, child: { owner, actor, lifecycleUid: uid },
    grantOccurrence: randomBytes(16).toString("hex"), parent: { ...parent, generation: "a".repeat(32) },
    occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }, "service-checked");
    recordServiceCheckedEnrollment(stateDir, { space, owner, actor, lifecycleUid: uid });
  });
  await setupSpaceStreams({ space, servers: fx.servers, creds: await mintCreds(site.auth, newIdentity(), "provisioner") });
  const admissionSource = await issuerSource(fx, site);
  source = admissionSource;
  const isMediated = (target: { owner: string; actor: string; lifecycleUid: string }) => target.owner === owner &&
    ((target.actor === actor && target.lifecycleUid === uid) || (target.actor === viewSeat.actor && target.lifecycleUid === viewSeat.lifecycleUid));
  const liveChannelAdmission = { issuerTopology: "single" as const, managerIngress: true as const,
    mayStartMediated: async (target: Parameters<typeof isMediated>[0]) => isMediated(target),
    ready: async (target: Parameters<typeof isMediated>[0]) => isMediated(target) && remote !== undefined };
  const startService = (serveMediated: boolean) => startAuthService({ context: { accountPublicKey, lifecycleUid: life() }, space, servers: fx!.servers,
    stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false },
    managerCapabilityAuthority: { policyFor: managerGrantPolicyFor,
      read: ({ query, deadline, signal }) => decideCurrentCapabilityGrant(stateDir, query, { deadline, signal }) },
    liveManagerAdmissionSource: { ...admissionSource, read: async subject => {
      await beforeIssuerRead?.();
      const observed = await admissionSource.read(subject);
      if (observed && beforeConnectorIssuerRead) {
        const { args } = JSON.parse(decode.decode(observed.data)) as EndpointRequest;
        if (args?.name === "connector_revoked" || args?.source === 'log("connector revoked");') await beforeConnectorIssuerRead();
      }
      return observed;
    } },
    liveChannelAdmission,
    liveRightsChannelPolicy: async target => ({ ...(serveMediated && isMediated(target) ? { mediatedChannels: true } : {}),
      isCurrent: target => target.owner === owner && [uid, viewSeat.lifecycleUid, legacy.lifecycleUid, launcher.lifecycleUid].includes(target.lifecycleUid),
      governs: person => person.owner === owner, permits: () => true }) });
  await assert.rejects(async () => { const unexpected = await startService(false); await unexpected.close(); },
    /This host cannot serve an existing mediated channel lifecycle/);
  service = await startService(true);
  assert.ok(service.liveRights);
  delivery = await startConnectorDelivery(fx, site, service.liveRights);
  const root = join(fx.dir, "manager");
  const dir = userAuthStateDir(root, space);
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  for (const name of ["worker", "revoked", "connector_worker", "connector_revoked", "cleanup_peer"])
    writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: fixture\n---\nFixture.\n`);
  const sentinelCredsPath = join(dir, "sentinel.creds");
  writeFileSync(sentinelCredsPath, site.sentinelCreds, { mode: 0o600 });
  recordMesh({ space, server: fx.servers, root, mode: "user", origin: "manual",
    userAuth: { provider: "cotal", remote: true, idp: { url: `${idp.origin}/api/auth`, issuer: idp.origin, audience: idp.origin }, endpoints: { url: service.publicUrl! }, sentinelCredsPath },
    ts: new Date().toISOString() });
  const claimNonce = service.liveRights.claimManagerNonce;
  assert.ok(claimNonce);
  const liveManagerAuthority: LiveManagerAuthority = { space, callerOwner: owner, dataAccount: accountPublicKey,
    requestAccount: site.requestAccount!.account.pub, commands: ["spawn", "run-start"],
    openRequestConnection: () => requestReader(fx!, site), resolveBrokerServer: source.serverIdFor, observeRequest: source.observe,
    resolveLiveRightsCaller: input => service!.liveRights!.resolveLiveRightsCaller({ ...input, mediatedManagerIngress: true }),
    readLiveCapability: service.liveRights.readLiveCapability,
    claimNonce };
  remote = await nativeRemoteManager({ space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", liveManagerAuthority,
    call: request => post(service!, "/manager-service-authority", { idpToken: idp.token, request }) });
  assert.equal(remote.owner, owner);
  const { token } = await post<{ token: string }>(service, "/exchange", { owner, actor, actorToken });
  const options = standaloneConnectOpts({ bearer: token, sentinelCreds: site.sentinelCreds, tls: false });
  callerNc = await connect({ servers: fx.servers, ...options, reconnect: false });
  const caller = await issuedUserCaller(callerNc, space, String(options.name), { owner, actor, uid });
  const starterConnectionId = callerNc.info?.client_id;
  await removeEndedSignInNotes(stateDir);
  await checkEdit(service, callerNc, space, caller, idp.token, hook => { beforeIssuerRead = hook; });
  assert.equal(findManagedActor(stateDir, owner, "revoked"), undefined);
  const helper = findManagedActor(stateDir, owner, "worker");
  assert.equal(helper?.originalDelegation?.parent.lifecycleUid, uid);
  assert.deepEqual(helper?.scope, []);
  console.log("PASS hosted helper keeps the starter's base scope and immutable parent edge");
  const start = helper?.originalDelegation?.occurrence;
  assert.ok(start?.kind === "issued-spawn");
  const startNote = () => readParentAdmission(stateDir, space, "spawn", start.subject);
  const signInNote = () => readParentAdmission(stateDir, space, "generation", generationKey(caller));
  const recorded = startNote(), notes = join(stateDir, "parent-evidence"), old = new Date(Date.now() - 2 * 60 * 60_000);
  assert.ok(recorded && signInNote());
  for (const name of readdirSync(notes)) utimesSync(join(notes, name), old, old); // STAND-IN: the age is set by hand.
  await removeEndedSignInNotes(stateDir);
  assert.equal(signInNote(), undefined);
  assert.deepEqual(startNote(), recorded);
  console.log("PASS a start keeps its own note when the notes of its starter's sign-in are removed");
  assert.ok(helper?.lifecycleUid);
  const peerStart = await remote.manager.startAgent({ name: "cleanup_peer", events: false }, `${owner}.cli`);
  assert.ok(peerStart.ok || /launch status uncertain/.test(peerStart.error ?? ""), peerStart.error);
  const peerUid = findManagedActor(stateDir, owner, "cleanup_peer")?.lifecycleUid;
  assert.ok(peerUid);
  const { instanceId } = remote.state;
  const { epoch } = remote;
  const dialViewSeat = async (view?: "manager-caller") => {
    const { token } = await post<{ token: string }>(service!, "/exchange", {
      owner, actor: viewSeat.actor, actorToken: viewSeat.actorToken, ...(view ? { view, managerInstanceId: instanceId } : {}),
    });
    return connect({ servers: fx!.servers, ...standaloneConnectOpts({ bearer: token, sentinelCreds: site.sentinelCreds, tls: false }), reconnect: false });
  };
  const viewBeforeAdmission = await dialViewSeat("manager-caller");
  await viewBeforeAdmission.close();
  const main = await dialViewSeat();
  try {
    assert.equal(await liveChannelAuthority(service.liveRights).channelProfile({ space, owner, actor: viewSeat.actor, lifecycleUid: viewSeat.lifecycleUid }), "mediated");
    const view = await dialViewSeat("manager-caller");
    try {
      const { reply } = await epCall(view, space, { mode: "inst", instanceId, epoch }, {
        endpoint: "manager", command: "status", caller: { owner, actor: viewSeat.actor, uid: viewSeat.lifecycleUid },
        contract: MANAGER_CONTRACTS.status!,
      }, { deadlineMs: 8_000, currentEpoch: iid => iid === instanceId ? epoch : -1 });
      assert.ok(reply.ok, JSON.stringify(reply));
      console.log("PASS a mediated agent uses its scoped Manager view after opening its main connection");
    } finally { await view.close(); }
  } finally { await main.close(); }
  const cleanup = async (targetActor: string, targetUid: string) => (await epCall(callerNc!, space, { mode: "one" }, {
    endpoint: "manager", command: "despawn", caller, contract: MANAGER_CONTRACTS.despawn!, args: { graceful: false },
    target: { mode: "owner", owner, actor: targetActor, lifecycleUid: targetUid },
  }, { deadlineMs: 8_000, currentEpoch: iid => iid === instanceId ? epoch : -1 })).reply;
  const peer = await cleanup("cleanup_peer", peerUid);
  assert.equal(peer.error?.code, "permission-denied", JSON.stringify(peer));
  const own = await cleanup("worker", helper.lifecycleUid);
  assert.equal(own.ok, true, JSON.stringify(own));
  assert.equal(callerNc.info?.client_id, starterConnectionId);
  console.log("PASS a starter may stop its own helper after losing spawn, but not a same-owner peer");
  await callerNc.close(); callerNc = undefined;
  await provisionStarterInbox(fx, site, { owner, actor, lifecycleUid: uid }, legacy);
  const connectors: Parameters<typeof runConnectorStarts>[0] = { dir: fx.dir, space, servers: fx.servers, sentinelCredsPath, managerInstanceId: remote.state.instanceId,
    live: { owner, actor, lifecycleUid: uid, actorToken }, legacy, exchangeUrl: `${service.url}/exchange`, exchangeCap: service.cap,
    review: target => post(service!, "/live-rights/review", { idpToken: idp.token, target }),
    edit: (target, edit) => post(service!, "/live-rights/edit", { idpToken: idp.token, target, edit }),
    observe: async target => {
      const creds = await mintMembershipObserverCreds(site.auth, newIdentity());
      const live = await observeAccountLivenessWithCreds({ servers: fx!.servers, observerCreds: creds, accountId: accountPublicKey,
        options: { settleMs: 35, maxWaitMs: 500 } });
      nodeAssert.ok(live.sweepComplete); // not counted: a wait reads as often as it takes
      return live.conns.filter(row => row.principal === `${target.owner}.${target.actor}`).map(row => ({ serverId: row.serverId, cid: row.cid }));
    },
    beforeIssuerRead: hook => { beforeConnectorIssuerRead = hook; },
    isRevokedSpawnAbsent: () => findManagedActor(stateDir, owner, "connector_revoked") === undefined };
  connectorCells = await runConnectorStarts(connectors);
  if (process.argv.includes("--opencode")) {
    const { userAuth, env } = fixtureSignIn(connectors, connectors.live);
    openCode = await runOpenCodeToolList({ space, servers: fx.servers, managerInstanceId: connectors.managerInstanceId, target: { owner, actor, lifecycleUid: uid },
      userAuth: { ...userAuth, mediatedManagerIngress: true }, env, review: connectors.review, edit: connectors.edit, observe: connectors.observe });
  }
} finally {
  try { await remote?.manager.stop({ withAgents: true }); }
  finally {
    await Promise.allSettled([callerNc?.close(), service?.close()]);
    await delivery?.close();
    await fx?.close();
    await idp.close();
  }
}
emitSentinel({ passed: cells() + connectorCells + openCode.passed, failed: openCode.failed });
if (openCode.failed) process.exitCode = 1;
