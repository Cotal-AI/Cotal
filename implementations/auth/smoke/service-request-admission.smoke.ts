import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator, headers, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  acceptedReadGrant, buildContractClosureManifest, compileContract, CotalEndpoint, epCall, EpEnvelopeError, epRequestSubject, issuedCallerOfToken, issuedPermitsSubject, listingAcceptedToken,
  mintCreds, mintGeneration, newIdentity, serveAuthenticityOf, serviceEndpointActor, setupSpaceStreams, singleDocumentClosure, standaloneConnectOpts,
  withIssuerSession, type EpCaller, type ServiceAuthorityRequest, type ServiceAuthorityResult, type ServiceRegistrationWitness,
  CHECKED_ENDPOINT_INGRESS, epResponderIssuedReplyPattern, exchangeCheckedEndpoint, issuedUserCaller, mintRequestReaderCreds,
  mintMembershipObserverCreds, newCheckedEndpointId, observeAccountLivenessWithCreds, resolvePublisherServer, type CheckedEndpointInvoke,
  contractDigest, epAuthBucket, epgateKey, parseEndpointGate, type CheckedEndpointDescription, type EndpointReply,
  epCallerReplyFilter, REQUEST_INFO_HEADER, type IssuedCaller, type SchemaBundle,
  credRowKey,
} from "@cotal-ai/core";
import { putSpaceAuth, retainSystemSigningSeed } from "@cotal-ai/workspace";
import { findInteractiveActor, grantActor, grantManagedActor, newActorToken, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import { CHECKED_CLAIM_RESERVE_MARGIN, checkedClaimStoreConfig } from "../src/checked-endpoint-claims.js";
import { authorityWriterGrants, openAuthorityClient } from "../src/authority-client.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { rotateRootCredential } from "../src/root-rotation.js";
import { loadCalloutAuth, loadIssuer, loadServiceKeys } from "../src/store.js";
import { startAuthService, type AuthServiceHandle } from "../src/service-host.js";
import { answerServiceAuthority, serviceAuthorityInfo } from "../src/service-endpoint-authority.js";
import { authServiceConfiguration, parseAuthHostManifest } from "../src/service-config.js";
import { serviceEndpointsOption } from "../src/own-broker-caller-payload.js";
import { openAuthAuthorityPlane, serviceHostEngineOf } from "../src/service.js";
import { startAuthCallout } from "../src/callout.js";
import { ledgerAclResolver } from "../src/ledger.js";
import { calloutPermissions } from "../src/permissions.js";
import { SERVICE_CALLER_PAYLOAD_FLOOR } from "../src/service-caller-payload.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { emitSentinel, privateUserHome, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { checkedEndpointTools } from "../../../extensions/connector-core/smoke/_checked-endpoint-tools.js";

privateUserHome();
const id = () => randomBytes(16).toString("hex"), enc = new TextEncoder();
const owner = `u_${"a".repeat(26)}`, endpoint = "org.example.admit-fixture", instanceId = id();
const schemaRoot = { type: "object", additionalProperties: false }, schema = singleDocumentClosure(schemaRoot);
const compiled = compileContract({ root: schemaRoot }), contracts = { input: compiled, output: compiled };
const serviceDocument = (urn: string, closureDigest = schema.closureDigest) => ({ urn, revision: 1, attributes: [], events: [], commands: ["ping", "other"].map(name => ({ name,
  class: "ephemeral", targeted: false, capability: "read", inputDigest: closureDigest, outputDigest: closureDigest })) });
const document = serviceDocument(endpoint);
const cluster = singleDocumentClosure(document);
const registration = { clusterDigests: [cluster.closureDigest], contractArtifacts: [document, cluster.manifest] };
const checkedOutage = process.argv.includes("--checked-outage");
const checkedCapacity = process.argv.includes("--checked-capacity");
const checkedMode = checkedOutage || checkedCapacity || process.argv.includes("--checked");
const fixture = await startHostedAuthFixture("admitrequest", checkedMode && !checkedOutage && !checkedCapacity ? 2 : 1, { maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR,
  ...(checkedMode ? { serverName: "checked-fixture", requestClassCommands: [CHECKED_ENDPOINT_INGRESS] } : {}) });
const { accountPublicKey, space, auth, stateDir, store, sentinelCreds } = fixture.accounts[0]!;
const coordinates = { v: 1, kind: "service-endpoint-authority", accountPublicKey, space, endpoint, instanceId } as const;
let service: AuthServiceHandle | undefined, worker: ChildProcess | undefined;
const extraWorkers: ChildProcess[] = [];
const connections: NatsConnection[] = [];
const reads = { actor: 0, policy: 0 };
const results: string[] = [];
function pass(label: string) { results.push(label); console.log(`PASS ${label}`); }
const baselineCell = process.argv.find(arg => arg.startsWith("--checked-baseline="))?.slice("--checked-baseline=".length);

async function start(enabled: boolean, runtime?: Partial<Parameters<typeof startAuthService>[0]>) {
  const option = await options(enabled);
  return startAuthService({ context: { accountPublicKey, lifecycleUid: id() }, space, servers: fixture.servers, stateDir, store, storeIdentity: store.identity,
    publicFace: { port: 0, trustedProxy: false },
    serviceEndpoints: option,
    probeServiceHost: { admitLedgerRead: kind => { reads[kind]++; } }, ...runtime });
}

async function options(enabled: boolean) {
  const settings = authServiceConfiguration({ positionals: [], raw: [], values: {
    space, server: fixture.servers, "service-endpoints": true, ...(enabled ? { "admit-service-requests": true } : {}),
  } });
  const { option } = await serviceEndpointsOption(store, space, settings.serviceEndpoints, settings.admitServiceRequests);
  assert.ok(option?.callerPayload);
  assert.equal(option.admitRequests, enabled ? true : undefined);
  return option;
}

// Stock has no see activation switch yet. Exercise the real callout and issuer with that policy
// input pinned for this synthetic space; the endpoint under test is unmodified.
async function activatedCallout(enabled: boolean, attempts: string[], denials: string[]) {
  const { dataAccount } = (await loadServiceKeys(store, space))!;
  const issuer = (await loadIssuer(store, space))!, callout = (await loadCalloutAuth(store, space))!;
  const plane = await openAuthAuthorityPlane({ space, server: fixture.servers, dir: stateDir, identityRoot: stateDir,
    dataAccount, localManager: () => undefined, log: () => {}, serviceEndpoints: await options(enabled) });
  let nc: NatsConnection | undefined;
  try {
    nc = await connect({ servers: fixture.servers, authenticator: credsAuthenticator(enc.encode(callout.calloutCreds)) });
    const handler = startAuthCallout(nc as never, {
      space, dataAccount, xkeySeed: callout.xkey.seed, authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
      token: { key: issuer.localKeySet(), issuer: issuer.issuer }, authorizeActor: plane.authorizeConnect, links: plane.links, recordIssuance: plane.recordIssuance,
      permissionsFor: calloutPermissions(ledgerAclResolver(stateDir, plane.links), plane.authorizeManagerCaller, plane.verifySession,
        plane.issueUserCaller, plane.resolveEndpointCaller, args => {
          attempts.push(args.connId);
          return plane.issueListing({ ...args, seeActivation: "activated" });
        }, plane.resolvePluginChannelState),
      log: line => { if (line.includes("outcome=denied")) denials.push(line); },
    });
    await nc.flush();
    return async () => { try { await handler.drain(); } finally { await nc?.close(); await plane.close(); } };
  } catch (error) {
    await nc?.close(); await plane.close(); throw error;
  }
}

async function post(path: string, value: unknown, operator = false) {
  const response = await fetch(`${service!.url}${path}`, { method: "POST", signal: AbortSignal.timeout(5_000),
    headers: { "content-type": "application/json", ...(operator ? { authorization: `Bearer ${service!.cap}` } : {}) }, body: JSON.stringify(value) });
  return { status: response.status, body: await response.json() as unknown };
}

const authorityUrl = () => `${service!.url}/service-endpoint-authority`;
const admissionEnvelope = (subject: string, token: string) =>
  ({ request: { operation: "admit-request", subject }, proof: { kind: "service-access", token } });
function ask(subject: string, token: string) {
  return post("/service-endpoint-authority", admissionEnvelope(subject, token));
}

async function observeAdmissionFaces(host: AuthServiceHandle, subject: string) {
  assert.ok(host.publicUrl);
  assert.notEqual(host.publicUrl, host.url);
  const body = JSON.stringify(admissionEnvelope(subject, "not-a-token"));
  const request = async (url: string) => {
    const response = await fetch(`${url}/service-endpoint-authority`, { method: "POST", signal: AbortSignal.timeout(5_000),
      headers: { "content-type": "application/json" }, body });
    return { status: response.status, body: await response.text() };
  };
  return { public: await request(host.publicUrl), loopback: await request(host.url) };
}

async function open(token: string, nonce = id()) {
  const nc = await connect({ servers: fixture.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, reconnect: false, timeout: 5000,
    authenticator: [credsAuthenticator(enc.encode(sentinelCreds)), tokenAuthenticator(token)] });
  connections.push(nc);
  return nc;
}

async function agent(actor: string, parent: string) {
  const { actorToken, tokenHash } = newActorToken(), lifecycleUid = id();
  grantManagedActor(stateDir, { owner, actor, lifecycleUid, parent: `${owner}.${parent}`, scope: [], allowSubscribe: [], allowPublish: [], tokenHash,
    custody: { kind: "foreground" } });
  const result = await post("/exchange", { owner, actor, actorToken }, true);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { token, exp } = result.body as { token: string; exp: number };
  return { token, exp, principal: { owner, actor, lifecycleUid }, caller: { owner, actor, uid: lifecycleUid } };
}

async function register(address: Pick<ServiceAuthorityRequest, "v" | "kind" | "accountPublicKey" | "space" | "endpoint" | "instanceId"> = coordinates,
  contractRegistration = registration, replaceBeforeActivation = true, schemaArtifacts: unknown[] = [schemaRoot, schema.manifest]) {
  const { endpoint, instanceId } = address;
  const host = service!.serviceEndpointHost!, engine = serviceHostEngineOf(host)!, issuer = (await loadIssuer(store, space))!;
  const door = { space, accountPublicKey, engine, material: issuer };
  const hostOwner = { kind: "owner", owner } as const;
  const hostBasis = { v: 1, kind: "service-endpoint-host" } as const;
  const bind = await host({ ...hostBasis, operation: "name-bind", requestId: id(), granter: { kind: "operator", auditId: "owned-fixture" },
    input: { endpoint, owner, expectedRevision: 0, claimReference: "owned-fixture" } });
  assert.equal(bind.state, "bound");
  const authority = async (request: ServiceAuthorityRequest) => {
    const result = await answerServiceAuthority(door, request, { kind: "idp", owner });
    assert.ok(result.status < 300, JSON.stringify(result.body));
    return result.body as ServiceAuthorityResult;
  };
  const initial = { ...address, operation: "register", requestId: id(), expected: { state: "unregistered" },
    registration: { ...contractRegistration, contractArtifacts: [...contractRegistration.contractArtifacts, ...schemaArtifacts] } } as const;
  const request = { ...initial, registration: { clusterDigests: [...initial.registration.clusterDigests], contractArtifacts: [...initial.registration.contractArtifacts] } };
  const proposed = await authority(request);
  assert.equal(proposed.state, "approval-required");
  const proposal = await host({ ...hostBasis, operation: "proposal-read", requestId: id(), granter: hostOwner, input: { proposalId: proposed.proposalId } });
  assert.equal(proposal.state, "present");
  const capability = { endpoint, instanceId, instanceOnly: true, command: "ping" } as const;
  const approved = await host({ ...hostBasis, operation: "decide", requestId: id(), granter: hostOwner,
    input: { proposalId: proposed.proposalId, expectedProposalRevision: proposal.record.revision, expectedNameRevision: bind.binding.revision,
      decision: "approve", callerCeiling: [capability] } });
  assert.equal(approved.state, "approved");
  const first = await authority(request);
  assert.equal(first.state, "registered");
  const replacement = replaceBeforeActivation
    ? await authority({ ...request, requestId: id(), expected: { state: "registered", witness: first.witness } }) : first;
  assert.equal(replacement.state, "registered");
  const { witness } = replacement;
  if (replaceBeforeActivation) assert.notEqual(witness.registrationRequestId, first.witness.registrationRequestId);
  const activated = await authority({ ...address, operation: "activate", requestId: id(), witness });
  assert.equal(activated.state, "credential");
  const staleProof = await issuer.issueServiceAccess({ witness: first.witness, expiresAt: activated.accessExpiresAt });
  return { activated, staleProof, authenticity: serveAuthenticityOf(serviceAuthorityInfo(door, issuer)) };
}

async function grantCaller(grantee: { owner: string; actor: string; lifecycleUid: string }, witness: ServiceRegistrationWitness, rev = 0) {
  const { endpoint, instanceId } = witness;
  const result = await service!.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-grant", requestId: id(), granter: { kind: "owner", owner },
    input: { grantee, service: { endpoint, instanceId, approvalDigest: witness.approvalDigest },
      capabilities: [{ endpoint, instanceId, instanceOnly: true, command: "ping" }], expectedPolicyRevision: rev } });
  assert.equal(result.state, "granted", JSON.stringify(result));
  return result;
}

type WorkerEvent = { event: string; subject?: string; runs?: number; message?: string; fetches?: number; receiver?: string; digest?: string };
const events: WorkerEvent[] = [];
async function waitEvent(name: string, from = 0, child = worker!, workerEvents = events) {
  const deadline = AbortSignal.timeout(8_000);
  while (!deadline.aborted) {
    const event = workerEvents.slice(from).find(event => event.event === name || event.event === "error");
    if (event) { assert.notEqual(event.event, "error", event.message); return event; }
    await once(child, "message", { signal: deadline });
  }
  throw new Error(`endpoint process did not report ${name}`);
}

async function configure(fault?: "hold" | "hold-between" | "port-probe" | "overlap" | "hold-dispatch" | "hold-reply", useAdmission = true, url = service!.url, probeUrl?: string) {
  const from = events.length;
  worker!.send({ op: "configure", fault, useAdmission, loopbackUrl: url, probeUrl });
  await waitEvent("configured", from);
}

const grantAddr = (caller: EpCaller, route = instanceId, command = "ping", requestSpace = space) =>
  epRequestSubject(requestSpace, { route: { mode: "inst", instanceId: route }, endpoint, command, caller, nonce: id() });

/** Direct-rail controls. No part of this fixture substitutes for the checked path. */
async function checkedBaseline(cell: string): Promise<void> {
  assert.ok(["grant", "withdraw", "held", "replay", "restart"].includes(cell), "unknown checked baseline cell");
  await putSpaceAuth(store, auth);
  await retainSystemSigningSeed(store, auth);
  await setupSpaceStreams({ servers: fixture.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const parent = grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
  service = await start(true);
  const { activated, authenticity } = await register(coordinates, registration, false);
  const { witness, accessBearer } = activated;
  await grantCaller({ owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid! }, witness);
  const caller = await agent("checked_worker", parent.actor);
  const initialGrant = cell === "grant" ? undefined : await grantCaller(caller.principal, witness);
  const n = id(), nc = await open(caller.token, n);
  const issued = await issuedCallerOfToken(nc, space, listingAcceptedToken(n, caller.exp), caller.caller);
  const cid = nc.info?.client_id, serverId = nc.info?.server_id;
  assert.ok(cid !== undefined && serverId, "the caller has observable broker connection coordinates");
  const observeCeiling = () => withIssuerSession({ servers: fixture.servers, space, auth, tls: false }, async ({ store }) =>
    (await store.observe({ space, ...caller.caller, generation: issued.generation })).evidence.permissions.publish);
  const ceiling = await observeCeiling();
  assert.equal(issuedPermitsSubject(ceiling, grantAddr(issued)), cell !== "grant");
  const effects = () => events.filter(event => event.event === "effect").length;
  const invoke = async (requestId = id(), deadlineMs = 4_000) => (await epCall(nc, space,
    { mode: "inst", instanceId, epoch: witness.processEpoch },
    { endpoint, command: "ping", caller: issued, args: {}, contract: contracts, id: requestId }, { deadlineMs })).reply;
  const startWorker = async () => {
    const from = events.length;
    worker = fork(fileURLToPath(new URL("./service-request-admission-worker.ts", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    worker.on("message", (value: WorkerEvent) => events.push(value));
    worker.send({ servers: fixture.servers, space, sentinelCreds, loopbackUrl: service!.url, credential: activated, registration, authenticity, schemaRoot });
    await waitEvent("ready", from);
  };
  const restartWorker = async () => {
    const exiting = worker!;
    const exited = once(exiting, "exit", { signal: AbortSignal.timeout(5_000) });
    exiting.send({ op: "stop" });
    assert.deepEqual(await exited, [0, null], "the original service child exited before replacement");
    await startWorker();
    assert.notEqual(worker!.pid, exiting.pid);
  };
  await startWorker();
  const ready = await post("/service-endpoint-authority", { request: { ...coordinates, operation: "ready", requestId: id(), witness },
    proof: { kind: "service-access", token: accessBearer } });
  assert.equal(ready.status, 200);
  assert.equal((ready.body as ServiceAuthorityResult).state, "ready");

  if (cell === "grant") {
    const brokerRefusal = (error: unknown) => error instanceof EpEnvelopeError && error.code === "permission-denied" && error.outcome === "not-executed";
    await assert.rejects(invoke(), brokerRefusal);
    assert.equal(effects(), 0);
    await grantCaller(caller.principal, witness);
    await assert.rejects(invoke(), brokerRefusal);
    assert.equal(effects(), 0);
    pass("stock grant control: the added policy is recorded but the old direct broker row remains absent");
  } else {
    assert.ok(initialGrant);
    const requestId = id();
    assert.ok((await invoke(requestId)).ok);
    await waitEvent("effect");
    assert.equal(effects(), 1);
    if (cell === "withdraw" || cell === "held") {
      if (cell === "held") await configure("hold");
      const from = events.length;
      const pending = cell === "held" ? invoke(id(), 12_000) : undefined;
      void pending?.catch(() => {});
      if (pending) await waitEvent("held", from);
      const revoked = await service.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-revoke", requestId: id(), granter: { kind: "owner", owner },
        input: { grantee: caller.principal, grantId: initialGrant.grant.grantId, expectedPolicyRevision: initialGrant.revision } });
      assert.ok("denyNew" in revoked && revoked.denyNew === "landed");
      if (pending) worker!.send({ op: "release" });
      const denied = await (pending ?? invoke());
      assert.equal(denied.error?.code, "permission-denied");
      assert.equal(denied.error?.outcome, "not-executed");
      assert.equal(effects(), 1);
      pass(`stock ${cell} control: fresh service-side admission refuses before the effect`);
    } else {
      await restartWorker();
      const from = events.length;
      assert.ok((await invoke(cell === "replay" ? requestId : id())).ok);
      await waitEvent("effect", from);
      assert.equal(effects(), 2);
      pass(cell === "replay" ? "stock replay witness: the same request ID ran again after the receiver restarted" :
        "stock restart control: the same grant and registration still serve after a receiver process restart");
    }
  }
  assert.equal(nc.isClosed(), false);
  assert.equal(nc.info?.client_id, cid);
  assert.equal(nc.info?.server_id, serverId);
  assert.deepEqual(await observeCeiling(), ceiling);
}

async function openCheckedFixture() {
  await putSpaceAuth(store, auth);
  await retainSystemSigningSeed(store, auth);
  const provisioner = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: fixture.servers, space, creds: provisioner });
  const config = checkedClaimStoreConfig(space), stream = config.name;
  assert.ok(stream, "checked claim store must have a stream name");
  const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed! };
  const setup = await openAuthorityClient({ server: fixture.servers, space, label: "checked-claim-setup", log: () => {}, dataAccount,
    grants: connId => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.CREATE.${stream}`, `$JS.API.STREAM.INFO.${stream}`], subscribe: [`_INBOX_${connId}.>`] }) });
  const serverId = setup.nc.info!.server_id, account = fixture.accounts[0]!.requestAccount!;
  const claimStore = await (await jetstreamManager(setup.nc)).streams.add({ ...config, name: stream }).finally(() => setup.close());
  const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
  const checker = { instanceId: id(), epoch: 0 };
  const scoped = await openAuthorityClient({ server: fixture.servers, space, label: "checked-fixture", log: () => {},
    dataAccount, grants: connId => ({
      publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`, `$KV.${stream.slice(3)}.*`,
        epResponderIssuedReplyPattern(space, CHECKED_ENDPOINT_INGRESS.endpoint, checker.instanceId, checker.epoch)], subscribe: [`_INBOX_${connId}.>`],
    }) });
  const { actorToken, tokenHash } = newActorToken(), actor = "checked_worker", lifecycleUid = id();
  let claimFault: "stale-info" | "unknown-read" | undefined;
  let ingressConnection: NatsConnection | undefined;
  let loseClaimAck = false;
  let reportRoomAtCapacity = false, filler = 0;
  const ingressLog: string[] = [];
  const other = { owner, actor: "checked_other", lifecycleUid: id() };
  const enrolled = new Set([lifecycleUid]);
  const serviceChecked = (target: { lifecycleUid: string }) => enrolled.has(target.lifecycleUid);
  let stalled: { count: number; release: Promise<void>; principals: ReadonlySet<string> } | undefined;
  try {
    service = await start(true, {
      log: line => {
        if (/^checked-endpoint-ingress\.handle code=[a-z-]+$/.test(line)) ingressLog.push(line);
        else console.error(line);
      },
      liveRightsChannelPolicy: async target => ({ isCurrent: () => true, governs: () => true, permits: () => true,
        mediatedChannels: serviceChecked(target) }),
      liveChannelAdmission: { issuerTopology: "single", mayStartMediated: async target => serviceChecked(target),
        ready: async target => serviceChecked(target), checkedEndpointReady: async () => true },
      checkedEndpointIngress: { ...checker, requestAccount: account.account.pub, claimHistory: { bucket: stream.slice(3), created: claimStore.created },
        open: async () => {
          const creds = await mintRequestReaderCreds(account, { ...checker, endpoint: CHECKED_ENDPOINT_INGRESS.endpoint,
            classOnly: true, commands: [CHECKED_ENDPOINT_INGRESS.command] }, newIdentity());
          const requests = await connect({ servers: fixture.servers, authenticator: credsAuthenticator(enc.encode(creds)), reconnect: false });
          ingressConnection = requests;
          connections.push(requests);
          const claims = await jetstreamManager(scoped.nc);
          const info = claims.streams.info.bind(claims.streams), read = claims.streams.getMessage.bind(claims.streams);
          claims.streams.info = async (...args) => {
            const result = await info(...args);
            if (claimFault === "stale-info") return { ...result, state: { ...result.state, last_seq: 0 } };
            return reportRoomAtCapacity ? { ...result, state: { ...result.state, messages: config.max_msgs! - CHECKED_CLAIM_RESERVE_MARGIN - 1 } } : result;
          };
          claims.streams.getMessage = async (...args) => {
            if (claimFault === "unknown-read") throw new Error("fixture: claim read unavailable");
            return read(...args);
          };
          const js = claims.jetstream(), publish = js.publish.bind(js);
          js.publish = async (...args) => {
            if (!loseClaimAck) return publish(...args);
            loseClaimAck = false;
            await publish(...args);
            throw new Error("fixture: a stored reservation lost its publish acknowledgement");
          };
          claims.jetstream = () => js;
          return { requests, replies: scoped.nc, claims };
        },
        serverIdFor: async publisher => {
          if (stalled?.principals.has(publisher.principal)) { stalled.count++; await stalled.release; }
          return resolvePublisherServer(await observeAccountLivenessWithCreds({ servers: fixture.servers,
            accountId: accountPublicKey, observerCreds }), new Set([serverId]), publisher);
        },
      },
    });
    const parent = grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
    const externalOwner = `u_${"b".repeat(26)}`;
    const ceiling = { scope: [], allowSubscribe: [], allowPublish: [] };
    const child = { owner, actor, lifecycleUid };
    async function enroll(grantee: typeof child, hash: string): Promise<void> {
      const { owner, actor, lifecycleUid } = grantee;
      const parent = findInteractiveActor(stateDir, owner, "cli") ?? grantActor(stateDir, { owner, actor: "cli", ...ceiling });
      const parentProof = captureGrantOccurrence(stateDir, { owner, actor: parent.actor, uid: parent.lifecycleUid! });
      assert.ok(parentProof);
      withManagedGrantTransaction(stateDir, tx => {
        tx.grantManaged({ ...grantee, ...ceiling, tokenHash: hash, parent: `${owner}.${parent.actor}`,
          custody: { kind: "remote-manager", instanceId: id() } }, false, { v: 1, space, child: grantee, grantOccurrence: id(),
          parent: { ...parentProof!, generation: "a".repeat(32) }, occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }, "service-checked");
        recordServiceCheckedEnrollment(stateDir, { space, ...grantee });
      });
      const inboxProvisioner = new CotalEndpoint({ servers: fixture.servers, space, creds: provisioner, channels: [],
        card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
      try {
        await inboxProvisioner.start();
        await inboxProvisioner.provisionDmInbox(owner, actor, lifecycleUid);
      } finally { await inboxProvisioner.stop(); }
      enrolled.add(lifecycleUid);
    }
    await enroll(child, tokenHash);
    const result = await post("/exchange", { owner, actor, actorToken }, true);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { token } = result.body as { token: string };
    const exchangeChild = async (ttlSec?: number) => {
      const exchanged = await post("/exchange", { owner, actor, actorToken, ttlSec }, true);
      assert.equal(exchanged.status, 200, JSON.stringify(exchanged.body));
      return (exchanged.body as { token: string }).token;
    };
    return { parent, child, token, scoped, exchangeChild, observerCreds, ingressLog, setClaimFault: (fault?: typeof claimFault) => { claimFault = fault; },
      loseNextClaimAck() { loseClaimAck = true; },
      readBelowCapacity(enabled: boolean) { reportRoomAtCapacity = enabled; },
      async fillClaimStore(room = 0) {
        const jsm = await jetstreamManager(scoped.nc), js = jsm.jetstream();
        const target = config.max_msgs! - room;
        const remaining = target - (await jsm.streams.info(stream)).state.messages;
        for (let start = 0; start < remaining; start += 128) {
          await Promise.all(Array.from({ length: Math.min(128, remaining - start) }, () =>
            js.publish(`$KV.${stream.slice(3)}.fixture-${filler++}`, "{}", { ttl: "25s" })));
        }
        assert.equal((await jsm.streams.info(stream)).state.messages, target);
      },
      async markClaimDeleted(request: CheckedEndpointInvoke, caller: IssuedCaller) {
        const bucket = stream.slice(3);
        const digest = contractDigest([space, accountPublicKey, request.target.endpoint, request.target.instanceId,
          caller.owner, caller.actor, caller.uid, request.id]);
        const subject = `$KV.${bucket}.${digest.slice(7)}`;
        const jsm = await jetstreamManager(scoped.nc);
        const marker = headers();
        marker.set("KV-Operation", "DEL");
        await jsm.jetstream().publish(subject, new Uint8Array(), { headers: marker, ttl: "25s" });
        const stored = await jsm.streams.getMessage(stream, { last_by_subj: subject });
        assert.ok(stored);
        assert.equal(stored.header?.get("KV-Operation"), "DEL");
      },
      async waitForClaimRoom() {
        const jsm = await jetstreamManager(scoped.nc), end = Date.now() + 35_000;
        while (Date.now() < end) {
          if ((await jsm.streams.info(stream)).state.messages < config.max_msgs! - CHECKED_CLAIM_RESERVE_MARGIN) return;
          await delay(50);
        }
        throw new Error("fixture claim rows did not expire");
      },
      holdCaller(principals: readonly string[] = [`${owner}.${actor}`]) {
        let resume!: () => void;
        const row = { count: 0, release: new Promise<void>(resolve => { resume = resolve; }), principals: new Set(principals) };
        stalled = row;
        return { count: () => row.count, release: () => { stalled = undefined; resume(); } };
      },
      async otherCaller(grantee = other) {
        const fresh = newActorToken();
        await enroll(grantee, fresh.tokenHash);
        const exchange = await post("/exchange", { owner: grantee.owner, actor: grantee.actor, actorToken: fresh.actorToken }, true);
        assert.equal(exchange.status, 200);
        const nonce = id(), nc = await open((exchange.body as { token: string }).token, nonce);
        return { nc, grantee, caller: await issuedUserCaller(nc, space, nonce, { owner: grantee.owner, actor: grantee.actor, uid: grantee.lifecycleUid }) };
      },
      externalOwner,
      async stopIngress() { assert.ok(ingressConnection); await ingressConnection.close(); assert.ok(ingressConnection.isClosed()); } };
  } catch (error) { await scoped.close(); throw error; }
}

async function proveCheckedOpenUnwinds() {
  await putSpaceAuth(store, auth);
  await retainSystemSigningSeed(store, auth);
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: fixture.servers, space, creds });
  const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed! };
  const account = fixture.accounts[0]!.requestAccount!, checker = { instanceId: id(), epoch: 0 };
  const requestCreds = await mintRequestReaderCreds(account, { ...checker, endpoint: CHECKED_ENDPOINT_INGRESS.endpoint,
    classOnly: true, commands: [CHECKED_ENDPOINT_INGRESS.command] }, newIdentity());
  const requests = await connect({ servers: fixture.servers, authenticator: credsAuthenticator(enc.encode(requestCreds)), reconnect: false });
  try {
    const replies = await connect({ servers: fixture.servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
    try {
      const claims = await jetstreamManager(replies);
      const historyFailure = new Error("fixture: checked claim history read failed");
      const { name: stream } = checkedClaimStoreConfig(space);
      assert.ok(stream, "checked claim store must have a stream name");
      claims.streams.info = async () => { throw historyFailure; };
      await assert.rejects(openAuthAuthorityPlane({ space, server: fixture.servers, dir: stateDir, identityRoot: stateDir,
        dataAccount, localManager: () => undefined, log: () => {}, serviceEndpoints: await options(true),
        liveChannelAdmission: { issuerTopology: "single", mayStartMediated: async () => false, ready: async () => false, checkedEndpointReady: async () => true },
        liveRightsChannelPolicy: async () => ({ isCurrent: () => true, governs: () => false, permits: () => false }),
        checkedEndpointIngress: { ...checker, requestAccount: account.account.pub,
          claimHistory: { bucket: stream.slice(3), created: new Date().toISOString() },
          open: async () => ({ requests, replies, claims }), serverIdFor: async () => undefined },
      }), error => error === historyFailure);
      assert.ok(requests.isClosed() && replies.isClosed(), "both checked ingress connections must close on failed history read");
      pass("a failed checked claim history read unwinds both ingress connections");
    } finally { await replies.close(); }
  } finally { await requests.close(); }
}

async function runCheckedSmoke() {
  if (!checkedOutage && !checkedCapacity) await proveCheckedOpenUnwinds();
  const { parent, child, token, scoped, setClaimFault, stopIngress, holdCaller, otherCaller, externalOwner, exchangeChild, observerCreds, ingressLog,
    loseNextClaimAck, readBelowCapacity, fillClaimStore, waitForClaimRoom, markClaimDeleted } = await openCheckedFixture();
  try {
    const { activated, authenticity } = await register(coordinates, registration, false), { witness } = activated;
    const parentPrincipal = { owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid! };
    const parentGrant = await grantCaller(parentPrincipal, witness);
    const ncName = id(), nc = await open(token, ncName);
    const caller = await issuedUserCaller(nc, space, ncName, { owner, actor: child.actor, uid: child.lifecycleUid });
    const socket = { server: nc.info!.server_id, cid: nc.info!.client_id };
    const courier = async (checked = true, credential = activated) => {
      const from = events.length;
      worker = fork(fileURLToPath(new URL("./service-request-admission-worker.ts", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
      worker.on("message", (value: WorkerEvent) => events.push(value));
      worker.send({ servers: fixture.servers, space, sentinelCreds, loopbackUrl: service!.url, credential, registration, authenticity, schemaRoot, ...(checked ? { checked: true } : {}) });
      await waitEvent("ready", from);
    };
    const make = (change: Partial<CheckedEndpointInvoke["target"]> = {}): CheckedEndpointInvoke => {
      const now = Date.now();
      return { v: 1, id: newCheckedEndpointId(now), deadline: now + 15_000, op: "invoke", target: { endpoint, instanceId,
        command: "ping", registrationRevision: witness.registrationRevision, processEpoch: witness.processEpoch, ...change },
        inputDigest: schema.closureDigest, outputDigest: schema.closureDigest, args: {} };
    };
    const description = async (target = { endpoint, instanceId }) => {
      const now = Date.now();
      return exchangeCheckedEndpoint(nc, space, caller, { v: 1, id: newCheckedEndpointId(now), deadline: now + 4_000, op: "describe", target });
    };
    const invoke = (request = make()) => exchangeCheckedEndpoint(nc, space, caller, request);
    const effects = () => events.filter(event => event.event === "effect").length;
    const knownRefusal = (reply: Awaited<ReturnType<typeof invoke>>) => {
      assert.equal(reply.ok, false);
      assert.equal(reply.error?.code, "not-found");
      assert.equal(reply.error?.outcome, "not-executed");
      return reply.error;
    };
    const ceiling = () => withIssuerSession({ servers: fixture.servers, space, auth, tls: false }, async ({ store }) =>
      (await store.observe({ space, ...caller })).evidence.permissions.publish);
    const originalCeiling = await ceiling();
    assert.equal(issuedPermitsSubject(originalCeiling, grantAddr(caller)), false);
    await courier(false);
    const ready = await post("/service-endpoint-authority", { request: { ...coordinates, operation: "ready", requestId: id(), witness },
      proof: { kind: "service-access", token: activated.accessBearer } });
    assert.equal(ready.status, 200);
    const refusalTimes: number[][] = [[], []];
    for (let i = 0; i < 10; i++) {
      const start = performance.now(), denied = knownRefusal(await description());
      refusalTimes[0]!.push(performance.now() - start);
      const absent = performance.now();
      assert.deepEqual(knownRefusal(await description({ endpoint, instanceId: id() })), denied);
      refusalTimes[1]!.push(performance.now() - absent);
    }
    const timings = refusalTimes.map(values => {
      const ordered = values.sort((a, b) => a - b);
      return `p50=${ordered[4]!.toFixed(1)} ms p95=${ordered[9]!.toFixed(1)} ms`;
    });
    pass(`uniform checked refusal: ungranted ${timings[0]}; absent ${timings[1]}`);
    knownRefusal(await invoke());
    assert.equal(effects(), 0);
    const oldTools = !checkedOutage && !checkedCapacity ? await checkedEndpointTools({ servers: fixture.servers, space, token, sentinelCreds, ...child, endpoint, instanceId }) : undefined;
    try {
      const oldGrant = await grantCaller(child, witness);
      const request = make(), logStart = ingressLog.length;
      const old = await invoke(request);
      if (old.error?.code !== "unimplemented" || old.error?.outcome !== "not-executed") {
        const { code, outcome, message } = old.error ?? {};
        const safeMessage = message?.replaceAll(request.id, "<request-id>");
        const replyMessages = [
          "Checked endpoint ingress is unavailable. Try again later.",
          "The call may have run. Do not send it again yourself. No outcome lookup is available on this path; keep request ID <request-id> for diagnosis.",
          "The service has not advertised this checked command.",
        ];
        console.error("checked legacy invoke diagnostic", {
          code, outcome,
          message: safeMessage === undefined || replyMessages.includes(safeMessage)
            ? safeMessage : "<unrecognized reply message withheld>",
          ingress: ingressLog.slice(logStart),
        });
      }
      assert.equal(old.error?.code, "unimplemented");
      assert.equal(old.error?.outcome, "not-executed");
      assert.equal(effects(), 0);
      if (oldTools) await provePinnedDirectTools(oldTools, effects);
      await withdrawCheckedGrant(child, oldGrant);
    } finally { await oldTools?.stop(); }
    await restartCheckedWorker(courier);
    pass("older service was never called as the checker");
    if (checkedOutage) {
      const grant = await grantCaller(child, witness, await checkedPolicyRevision(child));
      await proveCheckerOutage(parent.actor, witness, description, invoke, effects, stopIngress);
      assert.equal(await checkedPolicyRevision(child), grant.revision);
      assert.deepEqual({ server: nc.info!.server_id, cid: nc.info!.client_id }, socket);
      assert.deepEqual(await issuedUserCaller(nc, space, ncName, caller), caller);
      return;
    }
    if (checkedCapacity) {
      await grantCaller(child, witness, await checkedPolicyRevision(child));
      await proveClaimCapacity(description, invoke, make, effects, loseNextClaimAck, fillClaimStore, readBelowCapacity, waitForClaimRoom);
      return;
    }
    const hidden = await startHiddenCheckedFixture();
    const tools = await checkedEndpointTools({ servers: fixture.servers, space, token, sentinelCreds, ...child, endpoint, instanceId });
    try { await proveShippedCheckedTools(tools, child, witness, hidden); }
    finally { await tools.stop(); }
    const grant = await grantCaller(child, witness, await checkedPolicyRevision(child));
    await proveCheckedClosure(description, invoke, { root: schemaRoot, members: {} }, schema.closureDigest);
    await proveMalformedCheckedInput(nc, caller, invoke, effects);
    const neighbour = await otherCaller();
    await grantCaller(neighbour.grantee, witness);
    await proveCallerLimit(holdCaller, description, () => exchangeCheckedEndpoint(neighbour.nc, space, neighbour.caller, make()), effects);
    const external = await otherCaller({ owner: externalOwner, actor: "checked_external", lifecycleUid: id() });
    const externalParent = findInteractiveActor(stateDir, externalOwner, "cli")!;
    await grantCaller({ owner: externalOwner, actor: "cli", lifecycleUid: externalParent.lifecycleUid! }, witness);
    await grantCaller(external.grantee, witness);
    const crowd = [neighbour, ...await Promise.all([0, 1, 2, 3].map(index => otherCaller({ owner, actor: `checked_crowd${index}`, lifecycleUid: id() })))];
    await proveOwnerLimit(holdCaller, crowd, () => exchangeCheckedEndpoint(external.nc, space, external.caller, make()), effects);
    const repeated = make();
    assert.ok((await invoke(repeated)).ok);
    await waitEvent("effect", events.findLastIndex(event => event.event === "ready"));
    const beforeRestart = effects();
    await restartCheckedWorker(courier);
    assert.equal((await invoke(repeated)).error?.outcome, "unknown");
    assert.equal(effects(), beforeRestart);
    const marked = make();
    await markClaimDeleted(marked, caller);
    const markedReply = await invoke(marked);
    assert.equal(markedReply.error?.code, "unavailable");
    assert.equal(markedReply.error?.outcome, "unknown");
    assert.equal(effects(), beforeRestart);
    pass("a checked claim deletion marker is not absence and allows no effect");
    const advanced = await proveSyntheticSuccessor(activated, courier, description, invoke, make, knownRefusal, effects, token);
    const invokeCurrent = (request = make({ processEpoch: advanced.processEpoch, registrationRevision: advanced.registrationRevision })) => invoke(request);
    pass("checked grant on the original connection; repeated ID refused after real receiver restart");
    await proveClaimHistory(setClaimFault, invokeCurrent, effects);
    await configure("hold-reply");
    const lostReply = { ...make({ processEpoch: advanced.processEpoch, registrationRevision: advanced.registrationRevision }), deadline: Date.now() + 5_000 };
    const uncertain = invokeCurrent(lostReply);
    void uncertain.catch(() => undefined);
    await waitEvent("held-reply", events.findLastIndex(event => event.event === "configured"));
    const lost = await uncertain.catch((error: unknown) => {
      assert.ok(error instanceof EpEnvelopeError && error.outcome === "unknown");
      return { error: error.toEpError() };
    });
    assert.equal(lost.error?.outcome, "unknown");
    assert.match(lost.error?.message ?? "", new RegExp(lostReply.id));
    const completedEffects = effects();
    worker!.send({ op: "release" });
    await configure();
    assert.equal(effects(), completedEffects);
    pass("a lost result reports unknown with its request ID and no automatic retry");
    const revoke = (g: Awaited<ReturnType<typeof grantCaller>>) => withdrawCheckedGrant(child, g);
    await proveCheckedWithdrawal("hold-dispatch", "held-dispatch", grant, revoke, invokeCurrent, knownRefusal, effects);
    const second = await grantCaller(child, advanced, await checkedPolicyRevision(child));
    await proveCheckedWithdrawal("hold", "held", second, revoke, invokeCurrent, knownRefusal, effects);
    knownRefusal(await invokeCurrent());
    knownRefusal(await description());
    assert.deepEqual(await ceiling(), originalCeiling);
    assert.deepEqual({ server: nc.info!.server_id, cid: nc.info!.client_id }, socket);
    assert.deepEqual(await issuedUserCaller(nc, space, ncName, caller), caller);
    await assert.rejects(epCall(nc, space, { mode: "inst", instanceId, epoch: witness.processEpoch },
      { endpoint, command: "ping", caller, args: {}, contract: contracts }, { deadlineMs: 2000 }),
      (error: unknown) => error instanceof EpEnvelopeError && error.code === "permission-denied" && error.outcome === "not-executed");
    pass("withdrawal before queue, dispatch and effect refused; same caller transport and broker rows retained");
    await configure();
    await grantCaller(child, advanced, await checkedPolicyRevision(child));
    await proveCredentialRotation(child, exchangeChild, observerCreds, effects);
    await proveReferencedCheckedClosure(parentPrincipal, parentGrant.revision, otherCaller);
    console.log(`checked policy reads=${reads.policy}; actor reads=${reads.actor}; total effects=${effects()}`);
  } finally { await scoped.close(); }
}

async function startHiddenCheckedFixture() {
  const address = { ...coordinates, endpoint: "org.example.hidden-fixture", instanceId: id() };
  const document = serviceDocument(address.endpoint), cluster = singleDocumentClosure(document);
  const registration = { clusterDigests: [cluster.closureDigest], contractArtifacts: [document, cluster.manifest] };
  const { activated, authenticity } = await register(address, registration, false);
  const child = fork(fileURLToPath(new URL("./service-request-admission-worker.ts", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  extraWorkers.push(child);
  const ready = once(child, "message", { signal: AbortSignal.timeout(8_000) });
  child.send({ servers: fixture.servers, space, sentinelCreds, loopbackUrl: service!.url, credential: activated, registration, authenticity, schemaRoot, hidden: true });
  const [message] = await ready as [WorkerEvent];
  assert.equal(message.event, "ready", message.message);
  return { endpoint: address.endpoint, instance: address.instanceId };
}

async function withdrawCheckedGrant(child: { owner: string; actor: string; lifecycleUid: string }, grant: Awaited<ReturnType<typeof grantCaller>>) {
  const revoked = await service!.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-revoke", requestId: id(),
    granter: { kind: "owner", owner }, input: { grantee: child, grantId: grant.grant.grantId, expectedPolicyRevision: grant.revision } });
  assert.ok("denyNew" in revoked && revoked.denyNew === "landed");
  return revoked;
}

async function checkedPolicyRevision(child: { owner: string; actor: string; lifecycleUid: string }) {
  const policy = await service!.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-policy-read",
    requestId: id(), granter: { kind: "owner", owner }, input: { grantee: child, service: { endpoint, instanceId } } });
  assert.equal(policy.state, "present");
  return policy.record.revision;
}

async function proveShippedCheckedTools(tools: Awaited<ReturnType<typeof checkedEndpointTools>>,
  child: { owner: string; actor: string; lifecycleUid: string }, witness: ServiceRegistrationWitness, hidden: { endpoint: string; instance: string }) {
  assert.match((await tools.describe({ instance: undefined })).text, /explicit instance/);
  assert.match((await tools.invoke({ instance: undefined })).text, /explicit instance/);
  assert.match((await tools.invoke({ self: true })).text, /target agent/);
  await assert.rejects(tools.invokeFollowing, /no goal follow/);
  const hint = "If this was granted while you were connected, use checked: true with the same instance.";
  for (const selector of [{}, { instance: id() }, hidden]) {
    assert.ok((await tools.describe({ checked: false, ...selector })).text.endsWith(hint));
    assert.ok((await tools.invoke({ checked: false, ...selector })).text.endsWith(hint));
  }
  assert.match((await tools.describe()).text, /not-found/);
  const grant = await grantCaller(child, witness, await checkedPolicyRevision(child));
  let described = await tools.describe();
  for (let i = 0; described.isError && /unimplemented/.test(described.text) && i < 10; i++) {
    await delay(50);
    described = await tools.describe();
  }
  assert.equal(described.isError, undefined, described.text);
  assert.match(described.text, /ping/);
  assert.doesNotMatch(described.text, /other/);
  const answer = await tools.invoke();
  assert.equal(answer.isError, undefined, answer.text);
  await withdrawCheckedGrant(child, grant);
  assert.match((await tools.describe()).text, /not-found/);
  assert.match((await tools.invoke()).text, /not-executed/);
  await tools.assertSameConnection();
  pass("ordinary agent uses shipped cotal_describe and cotal_invoke across grant and withdrawal on one connection");
}

async function provePinnedDirectTools(tools: Awaited<ReturnType<typeof checkedEndpointTools>>, effects: () => number) {
  const before = effects(), binding = await tools.binding();
  const denied = await tools.invoke({ checked: false });
  assert.match(denied.text, /If this was granted while you were connected/);
  const checked = await tools.invoke();
  assert.match(checked.text, /unimplemented/);
  assert.ok(checked.text.includes("This service does not take this as a checked call. Call it without checked. If you got the grant while connected, use cotal_reconnect first."), checked.text);
  assert.equal(effects(), before);
  await tools.assertSameConnection();
  const reconnect = await tools.reconnect();
  assert.equal(reconnect.isError, undefined, reconnect.text);
  const reconnected = await tools.binding();
  assert.notDeepEqual(reconnected.native, binding.native);
  assert.equal(reconnected.caller.uid, binding.caller.uid);
  const desc = await tools.describe({ checked: undefined });
  assert.equal(desc.isError, undefined, desc.text);
  const from = events.length, direct = await tools.invoke({ checked: undefined });
  assert.equal(direct.isError, undefined, direct.text);
  await waitEvent("effect", from);
  assert.equal(effects(), before + 1);
  pass("the older service’s checked refusal explained reconnect; the running agent then used the newly issued direct grant");
}

/** Rotate on the owned broker, then let the same running connector's bearer timer redial. */
async function proveCredentialRotation(child: { owner: string; actor: string; lifecycleUid: string }, exchange: (ttlSec?: number) => Promise<string>,
  observerCreds: string, effects: () => number) {
  const initial = await exchange(15);
  const from = (JSON.parse(Buffer.from(initial.split(".")[1]!, "base64url").toString("utf8")) as { act: { credentialId: string } }).act.credentialId;
  const agent = await checkedEndpointTools({ servers: fixture.servers, space, token: initial, sentinelCreds, ...child, endpoint, instanceId, renew: exchange });
  const label = async (wire: Awaited<ReturnType<typeof agent.binding>>["native"][number]) => {
    const sweep = await observeAccountLivenessWithCreds({ servers: fixture.servers, observerCreds, accountId: accountPublicKey });
    assert.ok(sweep.sweepComplete);
    return sweep.conns.find(row => row.cid === wire.cid && row.serverId === wire.serverId && row.principal === `${child.owner}.${child.actor}`)?.label;
  };
  try {
    const previous = await agent.binding(), oldName = await label(previous.native[0]!);
    assert.ok(oldName);
    const writer = await openAuthorityClient({ server: fixture.servers, space, label: "checked-rotation-fixture", log: () => {},
      dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! }, grants: connId => authorityWriterGrants(space, connId) });
    let replacement: string;
    try { replacement = await rotateRootCredential(await openLifecycleRegistry(writer.nc, space), { ...child, from, widening: true }); }
    finally { await writer.close(); }
    assert.notEqual(replacement, from);
    const end = Date.now() + 35_000;
    let successor;
    while (Date.now() < end) {
      const next = await agent.binding();
      const name = next.native.length === 1 && next.native[0]!.cid !== previous.native[0]!.cid ? await label(next.native[0]!) : undefined;
      if (name && name !== oldName) {
        successor = next; break;
      }
      await delay(100);
    }
    assert.ok(successor, "the connector rebuilt on a new named connection without cotal_reconnect");
    assert.equal(successor.caller.uid, previous.caller.uid);
    const issued = successor.caller as IssuedCaller;
    assert.notEqual(issued.generation, (previous.caller as IssuedCaller).generation);
    const evidence = await withIssuerSession({ servers: fixture.servers, space, auth, tls: false }, async ({ store }) =>
      (await store.observe({ space, ...issued })).evidence);
    assert.ok(evidence.sources.some(source => source.bucket === epAuthBucket(space) && source.key === credRowKey(child.lifecycleUid, replacement)));
    assert.ok(!evidence.sources.some(source => source.key === credRowKey(child.lifecycleUid, from)));
    const before = effects(), start = events.length, result = await agent.invoke({ checked: undefined });
    assert.equal(result.isError, undefined, result.text);
    await waitEvent("effect", start);
    assert.equal(effects(), before + 1);
    pass("root rotated; the running agent redialed under a new name and generation and called direct with the same lifecycle");
  } finally { await agent.stop(); }
}

async function restartCheckedWorker(start: () => Promise<void>): Promise<void> {
  await stopCheckedWorker();
  await start();
}

async function stopCheckedWorker(): Promise<void> {
  const exited = once(worker!, "exit", { signal: AbortSignal.timeout(5_000) });
  worker!.send({ op: "stop" });
  assert.deepEqual(await exited, [0, null]);
}

async function proveCheckerOutage(parent: string, witness: ServiceRegistrationWitness, describe: () => Promise<EndpointReply>,
  invoke: () => Promise<EndpointReply>, effects: () => number, stopIngress: () => Promise<void>): Promise<void> {
  const direct = await agent("direct_control", parent);
  await grantCaller(direct.principal, witness);
  const nonce = id(), nc = await open(direct.token, nonce);
  const caller = await issuedCallerOfToken(nc, space, listingAcceptedToken(nonce, direct.exp), direct.caller);
  const directCall = async () => (await epCall(nc, space, { mode: "inst", instanceId, epoch: witness.processEpoch },
    { endpoint, command: "ping", caller, args: {}, contract: contracts }, { deadlineMs: 4_000 })).reply;
  const proveEffect = async (call: () => Promise<EndpointReply>) => {
    const from = events.length, before = effects();
    assert.ok((await call()).ok);
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  };
  let advertised = await describe();
  for (let i = 0; advertised.error?.code === "unimplemented" && i < 10; i++) { await delay(50); advertised = await describe(); }
  assert.ok(advertised.ok, JSON.stringify(advertised));
  await proveEffect(invoke);
  const checkedSubject = epRequestSubject(space, { ...CHECKED_ENDPOINT_INGRESS, caller, nonce: id(), route: { mode: "one" } });
  const evidence = await withIssuerSession({ servers: fixture.servers, space, auth, tls: false }, async ({ store }) =>
    (await store.observe({ space, ...caller })).evidence);
  assert.equal(issuedPermitsSubject(evidence.permissions.publish, checkedSubject), false);
  const issuedAt = Date.now();
  // This listing generation gives the fixture its direct rows, but its standing reply rail is legacy.
  // Attempt only the checked publish under the issued coordinate; epCall's denial watch proves refusal.
  await assert.rejects(epCall(nc, space, { mode: "one" }, { ...CHECKED_ENDPOINT_INGRESS, caller, args: {}, contract: contracts,
    id: newCheckedEndpointId(issuedAt) }, { deadlineMs: 4_000, currentEpoch: () => 0 }), (error: unknown) => error instanceof EpEnvelopeError &&
      error.code === "permission-denied" && error.outcome === "not-executed");
  await proveEffect(directCall);
  pass("the ready checker minted no ingress for an unmarked lifecycle; its existing direct grant still worked");
  await stopIngress();
  const before = effects();
  const unavailable = (error: unknown) => error instanceof EpEnvelopeError && error.code === "unavailable" &&
    error.outcome === "not-executed" && /try again later/i.test(error.message);
  await assert.rejects(describe, unavailable);
  await assert.rejects(invoke, unavailable);
  assert.equal(effects(), before);
  await proveEffect(directCall);
  pass("the checked route had an effect before ingress loss, then refused without an effect; the same direct connection still worked");
}

async function proveCallerLimit(hold: () => { count(): number; release(): void }, describe: () => Promise<EndpointReply>,
  neighbour: () => Promise<EndpointReply>, effects: () => number) {
  const held = hold(), before = effects(), pending = Array.from({ length: 4 }, describe);
  const settled = Promise.allSettled(pending);
  try {
    for (let i = 0; held.count() < pending.length && i < 80; i++) await delay(10);
    assert.equal(held.count(), pending.length);
    const refused = await describe();
    assert.equal(refused.error?.code, "unavailable");
    assert.equal(refused.error?.outcome, "not-executed");
    assert.match(refused.error?.message ?? "", /try again later/i);
    assert.equal(held.count(), pending.length);
    assert.equal(effects(), before);
    const from = events.length;
    assert.ok((await neighbour()).ok);
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  } finally { held.release(); }
  const recovered = await settled;
  assert.ok(recovered.every(reply => reply.status === "fulfilled" && reply.value.ok));
  pass("the fifth concurrent call from one caller was refused before admission; another caller got an effect while all four were held");
}

async function proveOwnerLimit(hold: Awaited<ReturnType<typeof openCheckedFixture>>["holdCaller"],
  crowd: readonly { nc: NatsConnection; caller: IssuedCaller }[],
  outside: () => Promise<EndpointReply>, effects: () => number) {
  const request = ({ nc, caller }: (typeof crowd)[number]) => {
    const now = Date.now();
    return exchangeCheckedEndpoint(nc, space, caller, { v: 1, id: newCheckedEndpointId(now), deadline: now + 8_000,
      op: "describe", target: { endpoint, instanceId } });
  };
  const held = hold(crowd.map(({ caller }) => `${caller.owner}.${caller.actor}`));
  const pending = Promise.allSettled(crowd.slice(0, 4).flatMap(agent => Array.from({ length: 4 }, () => request(agent))));
  const before = effects();
  try {
    for (let i = 0; held.count() < 16 && i < 120; i++) await delay(10);
    assert.equal(held.count(), 16);
    const refused = await request(crowd[4]!);
    assert.equal(refused.error?.code, "unavailable");
    assert.equal(refused.error?.outcome, "not-executed");
    assert.match(refused.error?.message ?? "", /try again later/i);
    assert.equal(held.count(), 16);
    assert.equal(effects(), before);
    const from = events.length;
    assert.ok((await outside()).ok);
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  } finally { held.release(); await pending; }
  pass("the seventeenth call from one owner was refused while another owner's agent got an effect");
}

async function proveCheckedClosure(describe: () => Promise<EndpointReply>, invoke: () => Promise<EndpointReply>, bundle: SchemaBundle,
  digest: string, child = worker!, workerEvents = events) {
  let described = await describe();
  for (let i = 0; described.error?.code === "unimplemented" && i < 10; i++) { await delay(50); described = await describe(); }
  assert.ok(described.ok, JSON.stringify(described));
  const { commands } = described.data as CheckedEndpointDescription;
  assert.deepEqual(commands.map(({ command, inputDigest, outputDigest, input, output }) => ({ command, inputDigest, outputDigest, input, output })),
    [{ command: "ping", inputDigest: digest, outputDigest: digest, input: bundle, output: bundle }]);
  const from = workerEvents.length, reply = await invoke();
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.deepEqual(reply.data, {});
  await waitEvent("effect", from, child, workerEvents);
  pass(Object.keys(bundle.members ?? {}).length ? "checked describe and invoke resolve a referenced schema document" :
    "checked describe and invoke resolve a standalone root schema");
}

async function proveReferencedCheckedClosure(parent: { owner: string; actor: string; lifecycleUid: string }, parentRevision: number,
  otherCaller: Awaited<ReturnType<typeof openCheckedFixture>>["otherCaller"]) {
  const address = { ...coordinates, endpoint: `${endpoint}-schema-ref`, instanceId: id() };
  const member = { ...schemaRoot, properties: { note: { type: "string" } } }, memberDigest = contractDigest(member);
  const root = { $ref: `cotal:${memberDigest}` }, members = { [memberDigest]: member };
  const manifest = buildContractClosureManifest(contractDigest(root), [memberDigest]), digest = contractDigest(manifest);
  const document = serviceDocument(address.endpoint, digest), cluster = singleDocumentClosure(document);
  const registration = { clusterDigests: [cluster.closureDigest], contractArtifacts: [document, cluster.manifest] };
  const { activated, authenticity } = await register(address, registration, false, [root, member, manifest]);
  const { witness, accessBearer } = activated;
  await grantCaller(parent, witness, parentRevision);
  const { nc, caller, grantee } = await otherCaller({ owner, actor: "checked_schema", lifecycleUid: id() });
  await grantCaller(grantee, witness);
  const child = fork(fileURLToPath(new URL("./service-request-admission-worker.ts", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  extraWorkers.push(child);
  const workerEvents: WorkerEvent[] = [];
  child.on("message", (value: WorkerEvent) => workerEvents.push(value));
  child.send({ servers: fixture.servers, space, sentinelCreds, loopbackUrl: service!.url, credential: activated, registration, authenticity,
    schemaRoot: root, schemaMembers: members, checked: true });
  await waitEvent("ready", 0, child, workerEvents);
  const ready = await post("/service-endpoint-authority", { request: { ...address, operation: "ready", requestId: id(), witness },
    proof: { kind: "service-access", token: accessBearer } });
  assert.equal(ready.status, 200);
  const target = { endpoint: address.endpoint, instanceId: address.instanceId };
  const describe = () => {
    const now = Date.now();
    return exchangeCheckedEndpoint(nc, space, caller, { v: 1, id: newCheckedEndpointId(now), deadline: now + 4_000, op: "describe", target });
  };
  const invoke = () => {
    const now = Date.now();
    const { registrationRevision, processEpoch } = witness;
    return exchangeCheckedEndpoint(nc, space, caller, { v: 1, id: newCheckedEndpointId(now), deadline: now + 15_000, op: "invoke",
      target: { ...target, command: "ping", registrationRevision, processEpoch }, inputDigest: digest, outputDigest: digest, args: {} });
  };
  await proveCheckedClosure(describe, invoke, { root, members }, digest, child, workerEvents);
}

/** Same fixture runs on the prior ingress implementation with production files unchanged. */
async function proveMalformedCheckedInput(nc: NatsConnection, caller: IssuedCaller, invoke: () => Promise<EndpointReply>, effects: () => number) {
  const nonce = id(), now = Date.now(), subject = epRequestSubject(space, { ...CHECKED_ENDPOINT_INGRESS, caller, nonce, route: { mode: "one" } });
  const replies: string[] = [];
  const subscription = nc.subscribe(epCallerReplyFilter(space, caller), { callback: (error, msg) => { if (!error) replies.push(msg.subject); } });
  const body = enc.encode(JSON.stringify({ v: 1, id: newCheckedEndpointId(now), deadline: now + 4_000, op: "describe", target: { endpoint, instanceId } }));
  const bad = headers();
  bad.set("Nats-Stream", "fixture-not-stored");
  bad.set(REQUEST_INFO_HEADER, "not-json");
  const before = effects(), from = events.length;
  try {
    await nc.flush();
    nc.publish(subject.slice(0, -nonce.length) + "bad", body);
    nc.publish(subject, body, { headers: bad });
    await nc.flush();
    assert.ok((await invoke()).ok);
    await waitEvent("effect", from);
    await nc.flush();
    assert.equal(replies.length, 1, JSON.stringify(replies));
    assert.notEqual(replies[0]!.split(".").at(-1), nonce);
    assert.notEqual(replies[0]!.split(".").at(-1), "bad");
    assert.equal(effects(), before + 1);
  } finally { subscription.unsubscribe(); }
  pass("malformed nonce and headers made no reply; the next checked call produced an effect");
}

async function proveClaimCapacity(describe: () => Promise<EndpointReply>, invoke: (request?: CheckedEndpointInvoke) => Promise<EndpointReply>,
  make: () => CheckedEndpointInvoke, effects: () => number, loseNextAck: () => void, fill: (room?: number) => Promise<void>,
  readBelowCapacity: (enabled: boolean) => void, waitForRoom: () => Promise<void>) {
  let advertised = await describe();
  for (let i = 0; advertised.error?.code === "unimplemented" && i < 10; i++) { await delay(50); advertised = await describe(); }
  assert.ok(advertised.ok, JSON.stringify(advertised));
  const before = effects(), request = make();
  loseNextAck();
  const lost = await invoke(request);
  assert.equal(lost.error?.code, "unavailable");
  assert.equal(lost.error?.outcome, "unknown");
  assert.equal((await invoke(request)).error?.outcome, "unknown");
  assert.equal(effects(), before);
  const from = events.length;
  assert.ok((await invoke()).ok);
  await waitEvent("effect", from);
  assert.equal(effects(), before + 1);
  pass("the same checked route works after a lost reservation acknowledgement reported unknown without dispatch");

  await proveClaimReserveMargin(invoke, fill, effects);
  await fill();
  for (const race of [false, true]) {
    readBelowCapacity(race);
    try {
      const refused = await invoke();
      assert.equal(refused.error?.code, "unavailable");
      assert.equal(refused.error?.outcome, "not-executed");
      assert.match(refused.error?.message ?? "", /try again later/i);
      assert.equal(effects(), before + 2);
    } finally { readBelowCapacity(false); }
  }
  assert.ok((await describe()).ok);
  await waitForRoom();
  const recovered = events.length;
  assert.ok((await invoke()).ok);
  await waitEvent("effect", recovered);
  assert.equal(effects(), before + 3);
  pass("full claim store refuses without dispatch, including when the broker rejects a write after a below-capacity observation");
}

async function proveClaimReserveMargin(invoke: () => Promise<EndpointReply>, fill: (room?: number) => Promise<void>, effects: () => number) {
  await fill(CHECKED_CLAIM_RESERVE_MARGIN + 1);
  await configure("hold-dispatch");
  const from = events.length, before = effects(), pending = invoke();
  void pending.catch(() => undefined);
  try {
    await waitEvent("held-dispatch", from);
    const refused = await invoke();
    assert.equal(refused.error?.code, "unavailable");
    assert.equal(refused.error?.outcome, "not-executed");
    assert.equal(effects(), before);
    worker!.send({ op: "release" });
    assert.ok((await pending).ok);
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  } finally { worker!.send({ op: "release" }); await configure(); }
  pass("the claim margin refused a new call and kept room for the already reserved call to run");
}

async function proveClaimHistory(setFault: (fault?: "stale-info" | "unknown-read") => void, invoke: () => Promise<EndpointReply>, effects: () => number) {
  const positive = async () => {
    const from = events.length, before = effects();
    assert.ok((await invoke()).ok);
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  };
  const unknown = (reply: EndpointReply) => {
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "unavailable");
    assert.equal(reply.error?.outcome, "unknown");
  };
  await positive();
  let before = effects();
  setFault("stale-info");
  try { unknown(await invoke()); assert.equal(effects(), before); }
  finally { setFault(); }
  await positive();
  pass("stale claim history refused without an effect; the next call used healthy history on the same route");

  const from = events.length;
  before = effects();
  await configure("hold-dispatch");
  const pending = invoke();
  void pending.catch(() => undefined);
  await waitEvent("held-dispatch", from);
  setFault("unknown-read");
  try {
    worker!.send({ op: "release" });
    unknown(await pending);
    assert.equal(effects(), before);
  } finally { setFault(); await configure(); }
  await positive();
  pass("unknown reservation at receiver dispatch refused without an effect; a fresh call used the same route");
}

type ActivatedService = Extract<ServiceAuthorityResult, { state: "credential" }>;

async function advanceSyntheticEpoch(credential: ActivatedService): Promise<ActivatedService> {
  const { witness } = credential, key = epgateKey(witness.endpoint, witness.instanceId), bucket = epAuthBucket(space);
  const subject = `$KV.${bucket}.${key}`, stream = `KV_${bucket}`;
  const writer = await openAuthorityClient({ server: fixture.servers, space, label: "synthetic-checked-epoch", log: () => {},
    dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! }, grants: connId => ({
      publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`, subject], subscribe: [`_INBOX_${connId}.>`],
    }) });
  try {
    const jsm = await jetstreamManager(writer.nc);
    const saved = await jsm.streams.getMessage(stream, { last_by_subj: subject });
    assert.ok(saved);
    const gate = parseEndpointGate(saved.data, key), authority = gate.serviceAuthority, stamp = authority?.registration;
    assert.ok(gate.state === "open" && authority?.activationIssued && stamp);
    assert.equal(stamp.registrationProof, witness.registrationProof);
    const processEpoch = witness.processEpoch + 1;
    const registrationStamp = { operationId: id(), requestId: id(), requestDigest: contractDigest(["synthetic epoch", witness.registrationProof]),
      processEpoch, registrationRevision: stamp.registrationRevision, nameAuthorityRevision: stamp.nameAuthorityRevision };
    const registrationProof = contractDigest({ v: 1, kind: "service-registration", space, endpoint, instanceId,
      assignmentDigest: authority.assignmentDigest, principal: gate.principal, lifecycleUid: authority.lifecycleUid,
      rootCredentialId: authority.rootCredentialId, approvalDigest: authority.approvalDigest, ...registrationStamp });
    // This isolated broker injects the successor stamp; stock activated re-registration still refuses.
    const next = { ...gate, generation: gate.generation + 1, processEpoch,
      serviceAuthority: { ...authority, registration: { ...registrationStamp, registrationProof } } };
    const bytes = enc.encode(JSON.stringify(next));
    parseEndpointGate(bytes, key);
    await jsm.jetstream().publish(subject, bytes, { expect: { streamName: stream, lastSubjectSequence: saved.seq } });
    const successor = { ...witness, processEpoch, registrationRequestId: registrationStamp.requestId, registrationProof };
    const issuer = (await loadIssuer(store, space))!;
    return { ...credential, witness: successor, snapshot: { ...credential.snapshot, processEpoch },
      accessBearer: await issuer.issueServiceAccess({ witness: successor, expiresAt: credential.accessExpiresAt }) };
  } finally { await writer.close(); }
}

async function proveSyntheticSuccessor(activated: ActivatedService, start: (checked: boolean, credential: ActivatedService) => Promise<void>,
  describe: () => Promise<EndpointReply>, invoke: (request: CheckedEndpointInvoke) => Promise<EndpointReply>,
  make: (change?: Partial<CheckedEndpointInvoke["target"]>) => CheckedEndpointInvoke, refuse: (reply: EndpointReply) => unknown,
  effects: () => number, agentBearer: string): Promise<ServiceRegistrationWitness> {
  await stopCheckedWorker();
  const next = await advanceSyntheticEpoch(activated);
  await start(true, next);
  const before = effects();
  refuse(await invoke(make()));
  assert.equal(effects(), before);
  let desc = await describe();
  for (let i = 0; desc.error?.code === "unimplemented" && i < 10; i++) { await delay(50); desc = await describe(); }
  assert.ok(desc.ok, JSON.stringify(desc));
  const { processEpoch, registrationRevision } = desc.data as CheckedEndpointDescription;
  assert.equal(processEpoch, next.witness.processEpoch);
  assert.equal(registrationRevision, next.witness.registrationRevision);
  const since = events.length;
  assert.ok((await invoke(make({ processEpoch, registrationRevision }))).ok);
  await waitEvent("effect", since);
  assert.equal(effects(), before + 1);
  pass("synthetic successor epoch: old witness refused without an effect; fresh checked describe and call kept the original grant");
  await proveCheckedReceiverRefusals(activated, next, agentBearer, () => invoke(make({ processEpoch, registrationRevision })), effects);
  return next.witness;
}

async function proveCheckedReceiverRefusals(ended: ActivatedService, current: ActivatedService, agentBearer: string,
  invoke: () => Promise<EndpointReply>, effects: () => number): Promise<void> {
  const localIssuer = (await loadIssuer(store, space))!;
  const foreign = fixture.accounts[1]!;
  const issuer = (await loadIssuer(foreign.store, foreign.space))!;
  const expiresAt = Math.floor(Date.now() / 1000) + 60;
  const endedBearer = await localIssuer.issueServiceAccess({ witness: ended.witness, expiresAt });
  const { endpoint, instanceId, principal } = current.witness;
  const foreignTuple = { accountPublicKey: foreign.accountPublicKey, space: foreign.space, owner: principal.owner, endpoint, instanceId };
  const foreignBearer = await issuer.issueServiceAccess({
    witness: { ...current.witness, accountPublicKey: foreign.accountPublicKey, space: foreign.space,
      principal: { ...principal, actor: serviceEndpointActor(foreignTuple) } },
    expiresAt,
  });
  const attempts = [[agentBearer, "a valid agent without a service registration"], [foreignBearer, "a service of another space"],
    [endedBearer, "a service whose registration has ended"]] as const;
  const ask = (bearer: string, action: object) => post("/service-endpoint-authority",
    { request: { operation: "checked-receiver", ...action }, proof: { kind: "service-access", token: bearer } });
  await configure("hold-dispatch");
  const from = events.length, before = effects();
  const pending = invoke();
  void pending.catch(() => undefined);
  try {
    const held = await waitEvent("held-dispatch", from);
    assert.ok(held.receiver && held.digest, "the valid receiver must have a pending dispatch");
    for (const [bearer, label] of attempts) {
      const refused = await ask(bearer, { action: "dispatch", handoff: held.receiver, digest: held.digest });
      assert.equal(refused.status, 403);
      assert.deepEqual(refused.body, { error: "checked receiver refused" });
      assert.equal(effects(), before);
      pass(`checked receiver refuses ${label} without touching the pending call`);
    }
    worker!.send({ op: "release" });
    assert.ok((await pending).ok, "the valid receiver can still finish the pending call");
    await waitEvent("effect", from);
    assert.equal(effects(), before + 1);
  } finally { worker!.send({ op: "release" }); await configure(); }
}

async function proveCheckedWithdrawal(fault: "hold-dispatch" | "hold", event: string, grant: Awaited<ReturnType<typeof grantCaller>>,
  revoke: (g: typeof grant) => ReturnType<NonNullable<AuthServiceHandle["serviceEndpointHost"]>>, invoke: () => Promise<import("@cotal-ai/core").EndpointReply>,
  refused: (reply: import("@cotal-ai/core").EndpointReply) => unknown, effects: () => number) {
  const from = events.length, before = effects();
  await configure(fault);
  const pending = invoke();
  void pending.catch(() => undefined);
  await waitEvent(event, from);
  const revoked = await revoke(grant);
  assert.ok("denyNew" in revoked && revoked.denyNew === "landed");
  worker!.send({ op: "release" });
  refused(await pending);
  assert.equal(effects(), before);
}

async function runAdmissionSmoke(): Promise<void> {
  const manifest = (...entries: object[]) => parseAuthHostManifest(JSON.stringify({ version: 2, spaces: entries }));
  assert.equal(manifest({ space, serviceEndpoints: true, admitServiceRequests: true }).settings.get(space)?.admitServiceRequests, true);
  assert.equal(manifest({ space, serviceEndpoints: true }).settings.get(space)?.admitServiceRequests, undefined);
  assert.throws(() => manifest({ space, admitServiceRequests: true }), /requires serviceEndpoints/);
  assert.throws(() => manifest({ space, serviceEndpoints: true, admitServiceRequests: "true" }), /must be true or false/);
  const config = (values: Record<string, string | boolean>) => authServiceConfiguration({ positionals: [], raw: [], values: { server: fixture.servers, ...values } });
  assert.throws(() => config({ space, "admit-service-requests": true }), /requires --service-endpoints/);
  assert.throws(() => config({ spaces: "spaces.json", "admit-service-requests": true }), /takes request admission per space/);
  assert.throws(() => config({ space, "callout-only": true, "admit-service-requests": true }), /serves no HTTP/);
  pass("the manifest opts in one space and refuses invalid or incomplete settings");
  await putSpaceAuth(store, auth);
  await retainSystemSigningSeed(store, auth);
  await setupSpaceStreams({ servers: fixture.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const parent = grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
  service = await start(false);
  const { activated, staleProof, authenticity } = await register();
  const secondAddress = { ...coordinates, endpoint: `${endpoint}-second`, instanceId: id() };
  const secondDocument = serviceDocument(secondAddress.endpoint), secondCluster = singleDocumentClosure(secondDocument);
  const second = await register(secondAddress, { clusterDigests: [secondCluster.closureDigest], contractArtifacts: [secondDocument, secondCluster.manifest] }, false);
  const { witness, accessBearer } = activated;
  const parentPrincipal = { owner, actor: parent.actor, lifecycleUid: parent.lifecycleUid! };
  const parentGrant = await grantCaller(parentPrincipal, witness);
  await grantCaller(parentPrincipal, second.activated.witness, parentGrant.revision);
  const caller = await agent("worker", parent.actor);
  const firstGrant = await grantCaller(caller.principal, witness);
  const savedGrant = await grantCaller(caller.principal, second.activated.witness, firstGrant.revision);
  const nonce = id(), old = await open(caller.token, nonce), acceptedToken = listingAcceptedToken(nonce, caller.exp);
  const oldIssued = await issuedCallerOfToken(old, space, acceptedToken, caller.caller);
  const issuerOpts = { servers: fixture.servers, space, auth, tls: false };
  const acceptedRow = async (nc: NatsConnection) => {
    const reply = await nc.request(acceptedReadGrant(space, acceptedToken), new Uint8Array(), { timeout: 3000 });
    assert.ok(reply.data.length);
    return { data: reply.data, sequence: reply.headers?.get("Nats-Sequence") };
  };
  const before = await acceptedRow(old);
  const ceiling = (generation: string) => withIssuerSession(issuerOpts, async ({ store }) =>
    (await store.observe({ space, ...caller.caller, generation })).evidence);
  const beforeCeiling = await ceiling(oldIssued.generation);
  worker = fork(fileURLToPath(new URL("./service-request-admission-worker.ts", import.meta.url)), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  worker.on("message", (value: WorkerEvent) => events.push(value));
  worker.send({ servers: fixture.servers, space, sentinelCreds, loopbackUrl: service.url, credential: activated, registration, authenticity, schemaRoot });
  await waitEvent("ready");
  const ready = await post("/service-endpoint-authority", { request: { ...coordinates, operation: "ready", requestId: id(), witness },
    proof: { kind: "service-access", token: accessBearer } });
  assert.equal(ready.status, 200);
  assert.equal((ready.body as ServiceAuthorityResult).state, "ready");
  const invoke = async (nc: NatsConnection, from: EpCaller, deadlineMs = 4_000) => (await epCall(nc, space, { mode: "inst", instanceId, epoch: witness.processEpoch },
    { endpoint, command: "ping", caller: from, args: {}, contract: contracts }, { deadlineMs })).reply;
  const refusedCall = (reply: Awaited<ReturnType<typeof invoke>>, code: "unavailable" | "permission-denied") => {
    assert.equal(reply.error?.code, code);
    assert.equal(reply.error?.outcome, "not-executed");
    assert.equal(reply.error?.message, code === "unavailable" ? "could not ask for request admission" : "request admission refused");
  };
  const count = (event: string) => events.filter(value => value.event === event).length;
  await configure(undefined, false);
  assert.ok((await invoke(old, caller.caller)).ok);
  assert.deepEqual(await ask(grantAddr(oldIssued), accessBearer), { status: 422, body: { error: "unsupported" } });
  assert.equal(count("question"), 0);
  const faceSubject = grantAddr(oldIssued);
  const facesOff = await observeAdmissionFaces(service, faceSubject);

  await service.close();
  service = await start(true);
  const facesOn = await observeAdmissionFaces(service, faceSubject);
  console.log("admit-request without exchange capability (switch off/on):", JSON.stringify({ off: facesOff, on: facesOn }));
  assert.deepEqual(facesOn.public, facesOff.public, "public admit-request status and body must not depend on the admission switch");
  assert.equal(facesOn.public.status, 422);
  assert.deepEqual(JSON.parse(facesOn.public.body), { error: "unsupported" });
  pass("public admit-request returns the same unsupported response with admission off and on");
  const renewed = await open(caller.token, nonce);
  // Core keeps per-connection history rows pinned to the broker CID. Main already refuses to
  // reuse a listing on a new CID when that changes the full ceiling; the old connection still has it.
  await assert.rejects(issuedCallerOfToken(renewed, space, acceptedToken, caller.caller), /Permissions Violation/);
  const after = await acceptedRow(old);
  assert.deepEqual(after, before);
  assert.deepEqual(await ceiling(oldIssued.generation), beforeCeiling);
  assert.ok((await invoke(renewed, caller.caller)).ok);
  pass("A9 switch off works on the legacy rail; a new CID leaves the old accepted row and ceiling byte-identical");

  const freshNonce = id(), fresh = await open(caller.token, freshNonce);
  const current = await issuedCallerOfToken(fresh, space, listingAcceptedToken(freshNonce, caller.exp), caller.caller);
  assert.notEqual(current.generation, oldIssued.generation);
  assert.equal(issuedPermitsSubject(beforeCeiling.permissions.publish, grantAddr(oldIssued)), false);
  const freshEvidence = await ceiling(current.generation);
  assert.equal(issuedPermitsSubject(freshEvidence.permissions.publish, grantAddr(current)), true);
  assert.equal(issuedPermitsSubject(freshEvidence.permissions.publish, grantAddr(caller.caller)), true);
  const cid = fresh.info?.client_id;
  await configure();
  const effectStart = count("effect"), beforeQuestion = count("question");
  const firstCall = await invoke(fresh, current);
  assert.ok(firstCall.ok, JSON.stringify({ firstCall, events: events.slice(-5) }));
  assert.equal(count("effect") - effectStart, 1);
  assert.equal(count("question") - beforeQuestion, 1);
  pass("A1 published versioned request is admitted and reaches the endpoint effect once");

  const secondSubject = epRequestSubject(space, { route: { mode: "inst", instanceId: secondAddress.instanceId },
    endpoint: secondAddress.endpoint, command: "ping", caller: current, nonce: id() });
  assert.deepEqual(await ask(secondSubject, second.activated.accessBearer), { status: 200, body: { decision: "admitted", subject: secondSubject } });
  const beforeForeign = { ...reads };
  assert.deepEqual(await ask(secondSubject, accessBearer), { status: 200, body: { decision: "refused", subject: secondSubject } });
  assert.deepEqual(reads, beforeForeign);
  pass("the same authorized subject is admitted for service B and plainly refused to service A");

  const sibling = await agent("sibling", parent.actor);
  const siblingNonce = id(), siblingConnection = await open(sibling.token, siblingNonce);
  const siblingListing = await issuedCallerOfToken(siblingConnection, space, listingAcceptedToken(siblingNonce, sibling.exp), sibling.caller);
  const ownCall = grantAddr(siblingListing);
  assert.deepEqual(await ask(ownCall, accessBearer), { status: 200, body: { decision: "refused", subject: ownCall } });
  const siblingEvidence = await withIssuerSession(issuerOpts, async ({ store }) =>
    (await store.observe({ space, ...sibling.caller, generation: siblingListing.generation })).evidence);
  assert.equal(issuedPermitsSubject(siblingEvidence.permissions.publish, ownCall), false);
  await assert.rejects(invoke(siblingConnection, siblingListing), (error: unknown) =>
    error instanceof EpEnvelopeError && error.code === "permission-denied" && error.outcome === "not-executed");
  assert.equal(count("effect") - effectStart, 1);
  pass("another agent of the same owner is refused by the authority and the real broker");

  const portProbeFrom = events.length;
  await configure("port-probe", true, service.url, "http://127.0.0.1:80");
  assert.ok((await invoke(fresh, current)).ok);
  assert.equal((await waitEvent("port-probe", portProbeFrom)).fetches, 1);
  const missingPortProbeFrom = events.length;
  await configure("port-probe", true, service.url, "http://127.0.0.1");
  refusedCall(await invoke(fresh, current), "unavailable");
  assert.equal((await waitEvent("port-probe", missingPortProbeFrom)).fetches, 0);
  assert.equal(count("effect") - effectStart, 2);
  await configure();
  pass("explicit port 80 reaches fetch on the normalized URL; an omitted port is refused");

  const refused = (subject: string) => ({ status: 200, body: { decision: "refused", subject } });
  const positive = async () => {
    const subject = grantAddr(current);
    assert.deepEqual(await ask(subject, accessBearer), { status: 200, body: { decision: "admitted", subject } });
  };
  for (const [label, subject] of [
    ["A4 same lifecycle, old generation without command row", grantAddr(oldIssued)],
    ["A5 made-up generation", grantAddr({ ...current, generation: mintGeneration(caller.exp) } as typeof current)],
    ["A5 foreign space", grantAddr(current, instanceId, "ping", "foreign-admission")],
    ["A5 foreign instance", grantAddr(current, id())],
    ["A5 unheld command", grantAddr(current, instanceId, "other")],
    ["A5 legacy rail", grantAddr(caller.caller)],
  ] as const) {
    await positive();
    assert.deepEqual(await ask(subject, accessBearer), refused(subject));
    pass(label);
  }

  for (const [label, proof] of [["invalid access proof", "not-a-token"], ["superseded preactivation registration", staleProof]]) {
    await positive();
    const subject = grantAddr(current);
    assert.deepEqual(await ask(subject, proof!), { status: 403, body: { decision: "refused", subject } });
    pass(`A6 ${label} has no usable answer`);
  }
  for (const fault of ["unreachable", "late", "wrong-subject", "malformed", "redirect", "proof-refused"] as const) {
    assert.ok((await invoke(fresh, current)).ok);
    const effects = count("effect");
    let forwarded = 0;
    let actualDecision: unknown;
    let redirected = 0;
    const proxy = createServer(async (req, res) => {
      try {
        if (req.url === "/redirected") { redirected++; res.writeHead(500).end(); return; }
        if (fault === "redirect") { res.writeHead(307, { location: "/redirected" }).end(); return; }
        if (fault === "malformed") { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end("{"); return; }
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk);
        const body = Buffer.concat(parts);
        const forwardedBody = fault === "proof-refused" ? JSON.stringify(admissionEnvelope((JSON.parse(body.toString()) as { request: { subject: string } }).request.subject, "not-a-token")) : body;
        const upstream = await fetch(authorityUrl(), { method: "POST", headers: { "content-type": "application/json" }, body: forwardedBody });
        const answer = await upstream.json() as { decision: string; subject: string };
        actualDecision = answer.decision;
        forwarded++;
        if (fault === "late") await delay(850);
        if (fault === "wrong-subject") answer.subject = grantAddr(current);
        res.writeHead(upstream.status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(answer));
      } catch { res.writeHead(502).end(); }
    });
    await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    if (fault === "unreachable") await new Promise<void>(resolve => proxy.close(() => resolve()));
    try {
      await configure(undefined, true, url);
      const reply = await invoke(fresh, current);
      refusedCall(reply, fault === "proof-refused" ? "permission-denied" : "unavailable");
      assert.equal(count("effect"), effects);
      if (fault === "late" || fault === "wrong-subject") { assert.equal(forwarded, 1); assert.equal(actualDecision, "admitted"); }
      if (fault === "redirect") assert.equal(redirected, 0);
    } finally {
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
    }
    await configure();
    pass(`the ${fault} answer prevents the effect and returns only its outcome class`);
  }
  const mark = events.length;
  for (let i = 0; i < 2; i++) assert.ok((await invoke(fresh, current)).ok);
  const questions = events.slice(mark).filter(event => event.event === "question");
  assert.equal(questions.length, 2);
  assert.notEqual(questions[0]!.subject, questions[1]!.subject);
  pass("A8 two calls make two independent admission requests");

  const beforeReads = { ...reads }, times: number[] = [];
  for (let i = 0; i < 50; i++) {
    const before = { ...reads }, started = performance.now();
    await positive();
    times.push(performance.now() - started);
    assert.deepEqual({ actor: reads.actor - before.actor, policy: reads.policy - before.policy }, { actor: 6, policy: 3 });
  }
  times.sort((a, b) => a - b);
  pass(`A10 50 questions: p50=${times[24]!.toFixed(2)} ms, p95=${times[47]!.toFixed(2)} ms, max=${times[49]!.toFixed(2)} ms; actor=${reads.actor - beforeReads.actor}, policy=${reads.policy - beforeReads.policy} ledger reads`);

  await configure("hold");
  const queuedFrom = events.length;
  const queued = invoke(fresh, current, 12_000);
  await waitEvent("held", queuedFrom);
  const effects = count("effect");
  const revoked = await service.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-revoke", requestId: id(), granter: { kind: "owner", owner },
    input: { grantee: caller.principal, grantId: firstGrant.grant.grantId, expectedPolicyRevision: savedGrant.revision } });
  assert.ok("denyNew" in revoked && revoked.denyNew === "landed", JSON.stringify(revoked));
  worker.send({ op: "release" });
  refusedCall(await queued, "permission-denied");
  assert.equal(count("effect"), effects);
  pass("A3 request already held by the service is refused after deny-new lands");
  await configure();
  refusedCall(await invoke(fresh, current), "permission-denied");
  assert.equal(fresh.info?.client_id, cid);
  assert.equal(count("effect"), effects);
  pass("A2 same connected agent's next call is refused before effect");

  const secondCaller = await agent("second_worker", parent.actor);
  const secondGrant = await grantCaller(secondCaller.principal, witness);
  const secondNonce = id(), secondConnection = await open(secondCaller.token, secondNonce);
  const secondListing = await issuedCallerOfToken(secondConnection, space, listingAcceptedToken(secondNonce, secondCaller.exp), secondCaller.caller);
  await configure("hold-between");
  const from = events.length;
  const repeated = invoke(secondConnection, secondListing, 12_000);
  await waitEvent("held-between", from);
  assert.equal(count("effect"), effects + 1);
  const secondRevoked = await service.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-revoke", requestId: id(), granter: { kind: "owner", owner },
    input: { grantee: secondCaller.principal, grantId: secondGrant.grant.grantId, expectedPolicyRevision: secondGrant.revision } });
  assert.ok("denyNew" in secondRevoked && secondRevoked.denyNew === "landed");
  worker.send({ op: "release" });
  const secondRefusal = await repeated;
  assert.equal(secondRefusal.error?.code, "permission-denied");
  assert.equal(secondRefusal.error?.outcome, "unknown");
  const sameRequest = events.slice(from).filter(event => event.event === "question");
  assert.equal(sameRequest.length, 2);
  assert.equal(sameRequest[0]!.subject, sameRequest[1]!.subject);
  assert.equal(count("effect"), effects + 1);
  pass("one request asks again after the wait before a second effect; the intervening withdrawal blocks it");

  const thirdCaller = await agent("third_worker", parent.actor);
  const thirdGrant = await grantCaller(thirdCaller.principal, witness);
  const thirdNonce = id(), thirdConnection = await open(thirdCaller.token, thirdNonce);
  const thirdListing = await issuedCallerOfToken(thirdConnection, space, listingAcceptedToken(thirdNonce, thirdCaller.exp), thirdCaller.caller);
  const unavailableFrom = events.length;
  const twice = invoke(thirdConnection, thirdListing, 12_000);
  await waitEvent("held-between", unavailableFrom);
  worker.send({ op: "release", loopbackUrl: "http://127.0.0.1" });
  const secondUnavailable = await twice;
  assert.equal(secondUnavailable.error?.code, "unavailable");
  assert.equal(secondUnavailable.error?.outcome, "unknown");
  assert.equal(count("effect"), effects + 2);
  pass("the wire reports unknown when a later check is unavailable after the first effect");

  await configure("overlap");
  const overlapFrom = events.length;
  const overlapping = invoke(thirdConnection, thirdListing, 12_000);
  const held = await waitEvent("held-overlap", overlapFrom);
  await waitEvent("effect", overlapFrom);
  assert.equal(count("effect"), effects + 3);
  const overlapRevoked = await service.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", operation: "caller-revoke", requestId: id(), granter: { kind: "owner", owner },
    input: { grantee: thirdCaller.principal, grantId: thirdGrant.grant.grantId, expectedPolicyRevision: thirdGrant.revision } });
  assert.ok("denyNew" in overlapRevoked && overlapRevoked.denyNew === "landed");
  worker.send({ op: "release" });
  const overlapReply = await overlapping;
  assert.deepEqual(events.slice(overlapFrom).filter(event => event.event === "question").map(event => event.subject), [held.subject, held.subject]);
  assert.equal(count("effect"), effects + 3);
  assert.equal(overlapReply.error?.code, "permission-denied");
  assert.equal(overlapReply.error?.outcome, "unknown", "the first check returned a refusal after the second check's effect");
  pass("the wire reports unknown when the first of two overlapping checks refuses after the other's effect");

  // Use a fresh refusal window so elapsed time in earlier cells cannot change the boundary.
  await service.close();
  service = await start(true);
  const statusRequest = { ...coordinates, operation: "status", target: { kind: "instance" } } as const;
  const askStatus = () => post("/service-endpoint-authority", { request: { ...statusRequest, requestId: id() },
    proof: { kind: "service-access", token: "not-a-token" } });
  const firstStatus = await askStatus();
  assert.equal(firstStatus.status, 401);
  assert.equal((firstStatus.body as { reason?: string }).reason, "unauthenticated");
  for (let i = 0; i < 29; i++)
    assert.deepEqual(await ask(secondSubject, "not-a-token"), { status: 403, body: { decision: "refused", subject: secondSubject } });
  assert.deepEqual(await ask(secondSubject, "not-a-token"), { status: 429, body: { error: "rate-limited" } });
  const throttledStatus = await askStatus();
  assert.equal(throttledStatus.status, 429);
  assert.equal((throttledStatus.body as { reason?: string }).reason, "rate-limited");
  assert.deepEqual(await ask(secondSubject, second.activated.accessBearer), { status: 200, body: { decision: "admitted", subject: secondSubject } });
  assert.deepEqual(await ask(ownCall, accessBearer), refused(ownCall));
  pass("status and admission proofs share one refusal budget; verified proofs still get decisions");

  await service.close();
  service = await start(false);
  await configure();
  refusedCall(await invoke(fresh, current), "unavailable");
  assert.equal(count("effect"), effects + 3);
  assert.deepEqual((await observeAdmissionFaces(service, faceSubject)).public, facesOff.public);
  pass("the real switch-off answer is unavailable for a guarded command and the public response stays byte-identical");

  const reconnectCaller = await agent("reconnect_worker", parent.actor);
  await grantCaller(reconnectCaller.principal, witness);
  await service.close();
  service = undefined;
  const attempts: string[] = [], denials: string[] = [];
  let stopCallout = await activatedCallout(true, attempts, denials);
  let originalWire: NatsConnection | undefined, latestWire: NatsConnection | undefined, bearerReads = 0;
  const client = new CotalEndpoint({ servers: fixture.servers, space, sentinelCreds,
    bearer: async () => { bearerReads++; return reconnectCaller.token; },
    card: { ...reconnectCaller.principal, name: "reconnect_worker", kind: "agent" }, lifecycleUid: reconnectCaller.principal.lifecycleUid,
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    onConnection: nc => { latestWire = nc; },
  });
  client.on("error", () => {});
  let bound = false;
  client.on("connection", event => { bound = event.connected; });
  try {
    await client.start();
    originalWire = latestWire;
    assert.ok(originalWire);
    const originalName = attempts.at(-1), listing = await client.listingCaller();
    assert.ok(listing);
    const evidence = async (generation: string) => withIssuerSession(issuerOpts, async ({ store }) =>
      (await store.observe({ space, ...reconnectCaller.caller, generation })).evidence);
    assert.equal(issuedPermitsSubject((await evidence(listing.generation)).permissions.publish, grantAddr(listing)), true);
    await stopCallout();
    stopCallout = async () => {};
    stopCallout = await activatedCallout(false, attempts, denials);
    const start = performance.now(), attemptsBefore = attempts.length;
    void originalWire.reconnect().catch(() => {});
    for (let i = 0; i < 160 && (latestWire === originalWire || !bound); i++) await delay(50);
    assert.notEqual(latestWire, originalWire);
    assert(bound);
    const restarted = await client.listingCaller();
    assert.ok(restarted);
    assert.equal(bearerReads, 1);
    assert.equal(attempts[attemptsBefore], originalName);
    assert.notEqual(attempts.at(-1), originalName);
    assert(denials.some(line => line.includes("cannot reuse a live listing generation")), denials.join("\n"));
    assert.notEqual(restarted.generation, listing.generation);
    assert.equal(issuedPermitsSubject((await evidence(restarted.generation)).permissions.publish, grantAddr(restarted)), false);
    pass(`same-client switch-off recovery: same-name broker retry refused; automatic fresh-name rebuild used the same bearer and minted the shorter listing in ${Math.round(performance.now() - start)} ms`);
  } finally { await client.stop(); await stopCallout(); }
}

try {
  if (checkedMode) await runCheckedSmoke();
  else if (baselineCell === undefined) await runAdmissionSmoke();
  else await checkedBaseline(baselineCell);
} finally {
  await Promise.all(extraWorkers.map(child => killAndAwaitExit(child)));
  if (worker?.connected) {
    worker.send({ op: "stop" });
    await once(worker, "exit", { signal: AbortSignal.timeout(2500) }).catch(async () => { await killAndAwaitExit(worker!); });
  }
  await Promise.allSettled(connections.map(nc => nc.close()));
  await service?.close();
  await fixture.close();
}
emitSentinel({ passed: results.length, failed: 0 });
