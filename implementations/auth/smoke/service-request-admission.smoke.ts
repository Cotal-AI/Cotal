import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  acceptedReadGrant, compileContract, CotalEndpoint, epCall, EpEnvelopeError, epRequestSubject, issuedCallerOfToken, issuedPermitsSubject, listingAcceptedToken,
  mintCreds, mintGeneration, newIdentity, serveAuthenticityOf, setupSpaceStreams, singleDocumentClosure,
  withIssuerSession, type EpCaller, type ServiceAuthorityRequest, type ServiceAuthorityResult, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { putSpaceAuth, retainSystemSigningSeed } from "@cotal-ai/workspace";
import { grantActor, grantManagedActor, newActorToken } from "../src/ledger.js";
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

privateUserHome();
const id = () => randomBytes(16).toString("hex"), enc = new TextEncoder();
const owner = `u_${"a".repeat(26)}`, endpoint = "org.example.admit-fixture", instanceId = id();
const schemaRoot = { type: "object", additionalProperties: false }, schema = singleDocumentClosure(schemaRoot);
const compiled = compileContract({ root: schemaRoot }), contracts = { input: compiled, output: compiled };
const serviceDocument = (urn: string) => ({ urn, revision: 1, attributes: [], events: [], commands: ["ping", "other"].map(name => ({ name,
  class: "ephemeral", targeted: false, capability: "read", inputDigest: schema.closureDigest, outputDigest: schema.closureDigest })) });
const document = serviceDocument(endpoint);
const cluster = singleDocumentClosure(document);
const registration = { clusterDigests: [cluster.closureDigest], contractArtifacts: [document, cluster.manifest] };
const fixture = await startHostedAuthFixture("admitrequest", 1, { maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR });
const { accountPublicKey, space, auth, stateDir, store, sentinelCreds } = fixture.accounts[0]!;
const coordinates = { v: 1, kind: "service-endpoint-authority", accountPublicKey, space, endpoint, instanceId } as const;
let service: AuthServiceHandle | undefined, worker: ChildProcess | undefined;
const connections: NatsConnection[] = [];
const reads = { actor: 0, policy: 0 };
const results: string[] = [];
function pass(label: string) { results.push(label); console.log(`PASS ${label}`); }

async function start(enabled: boolean) {
  const option = await options(enabled);
  return startAuthService({ context: { accountPublicKey, lifecycleUid: id() }, space, servers: fixture.servers, stateDir, store, storeIdentity: store.identity,
    publicFace: { port: 0, trustedProxy: false },
    serviceEndpoints: option,
    probeServiceHost: { admitLedgerRead: kind => { reads[kind]++; } } });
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
  contractRegistration = registration, replaceBeforeActivation = true) {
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
    registration: { ...contractRegistration, contractArtifacts: [...contractRegistration.contractArtifacts, schemaRoot, schema.manifest] } } as const;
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

type WorkerEvent = { event: string; subject?: string; runs?: number; message?: string; fetches?: number };
const events: WorkerEvent[] = [];
async function waitEvent(name: string, from = 0) {
  const deadline = AbortSignal.timeout(8_000);
  while (!deadline.aborted) {
    const event = events.slice(from).find(event => event.event === name || event.event === "error");
    if (event) { assert.notEqual(event.event, "error", event.message); return event; }
    await once(worker!, "message", { signal: deadline });
  }
  throw new Error(`endpoint process did not report ${name}`);
}

async function configure(fault?: "hold" | "hold-between" | "port-probe" | "overlap", useAdmission = true, url = service!.url, probeUrl?: string) {
  const from = events.length;
  worker!.send({ op: "configure", fault, useAdmission, loopbackUrl: url, probeUrl });
  await waitEvent("configured", from);
}

const grantAddr = (caller: EpCaller, route = instanceId, command = "ping", requestSpace = space) =>
  epRequestSubject(requestSpace, { route: { mode: "inst", instanceId: route }, endpoint, command, caller, nonce: id() });

try {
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
} finally {
  if (worker?.connected) {
    worker.send({ op: "stop" });
    await once(worker, "exit", { signal: AbortSignal.timeout(2500) }).catch(async () => { await killAndAwaitExit(worker!); });
  }
  await Promise.allSettled(connections.map(nc => nc.close()));
  await service?.close();
  await fixture.close();
}
emitSentinel({ passed: results.length, failed: 0 });
