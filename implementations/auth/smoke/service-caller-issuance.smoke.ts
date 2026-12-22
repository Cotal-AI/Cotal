/** Real owned broker/callout acceptance for generic user-auth endpoint caller issuance.
 * Fixture IdP and endpoint, no provider/Cloud traffic. --baseline expects missing caller reach.
 * This suite changes no shipped implementation and performs no mutation/reversion.
 * Boundary flags change only owned fixture authority while an actual observer callback is awaited. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { decodeJwt, generateKeyPair, exportJWK, SignJWT } from "jose";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { authorizeServeGrant, compileContract, contractArtifactCanonicalBytes, contractDigest, contractStoreContext, epAuthBucket,
  invokeCommand, mintCreds, newIdentity, publishContractArtifact, recordSpecKey, RECORD_KINDS, resolveService, serveEndpoint,
  setupSpaceStreams, singleDocumentClosure, type ServiceAuthorityRequest, type ServiceAuthorityResult, type ServicePrincipal, type ServiceRegistrationWitness } from "@cotal-ai/core";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { checkCallerAncestryRefusals } from "./_service-caller-ancestry-refusals.js";
import { servicePolicyKey } from "../src/service-caller-policy.js";
import { mintServiceCallerPayloadObserverCreds } from "../src/service-caller-payload-bootstrap.js";
import { SERVICE_CALLER_PAYLOAD_FLOOR } from "../src/service-caller-payload.js";
import { createHash } from "node:crypto";
import { grantActor, findInteractiveActor, revokeActor, grantManagedActor } from "../src/ledger.js";
import { ensurePinnedIdp, loadOwnerSecret, saveAuthServiceInfo } from "../src/store.js";
import { saveIdpSession } from "../src/login.js";
import { serviceEndpointHostCall, type ServiceEndpointValues } from "../src/service-host-client.js";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { startAuthService, type AuthServiceHandle } from "../src/service-host.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { credRowKey, parseLedgerRow } from "../src/credential-ledger.js";
import { checks } from "./_service-custody-fixture.js";
import { privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

const baseline = process.argv.includes("--baseline"), second = process.argv.includes("--second"), cli = process.argv.includes("--cli"), c = checks(), rid = () => randomBytes(16).toString("hex");
const ancestryRefusals = process.argv.length === 2 || process.argv.includes("--ancestry-refusals");
const siblings = process.argv.length === 2 || process.argv.includes("--managed-siblings");
const enc = new TextEncoder();
const fx = await startHostedAuthFixture("callerissue", 1, baseline ? {} : { maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR }), a = fx.accounts[0]!;
const { publicKey, privateKey } = await generateKeyPair("EdDSA"), jwk = { ...await exportJWK(publicKey), kid: "caller-fixture" };
const mintIdpToken = () => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject("human").setIssuedAt().setExpirationTime("10m").sign(privateKey);
// `/token` trades the owner's CLI login session for a fresh IdP JWT, as `cotal login` leaves it (--cli).
const idp = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url !== "/api/auth/token") return void res.end(JSON.stringify({ keys: [jwk] }));
  if (req.headers.authorization !== "Bearer session-human") { res.writeHead(401); return void res.end("{}"); }
  res.end(JSON.stringify({ token: await mintIdpToken() }));
});
await new Promise<void>(r => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
const stateDir = join(fx.dir, "caller-state"); mkdirSync(stateDir);
ensurePinnedIdp(stateDir, `${origin}/api/auth`);
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, origin, "human");
grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
const callerRow = grantActor(stateDir, { owner, actor: "caller", scope: [], allowSubscribe: [], allowPublish: [] });
const strangerRow = grantActor(stateDir, { owner, actor: "stranger", scope: [], allowSubscribe: [], allowPublish: [] });
const managedToken = rid(), managedUid = rid();
const managedRow = grantManagedActor(stateDir, { owner, actor: "managed", lifecycleUid: managedUid, parent: `${owner}.caller`,
  scope: [], allowSubscribe: [], allowPublish: [], tokenHash: createHash("sha256").update(managedToken).digest("hex"), custody: { kind: "foreground" } });
const managedTokens = new Map([["managed", managedToken]]);
const idpToken = await mintIdpToken();
let service: AuthServiceHandle | undefined, admin: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
const connections: NatsConnection[] = [];
let serve: ReturnType<typeof serveEndpoint> | undefined, runs = 0;
let beforeObserver: (() => Promise<void>) | undefined;
try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "caller-fixture" }, space: a.space,
    servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir, serviceEndpoints: { startup: { kind: "normal" }, ...(!baseline ? { callerPayload: { observerCreds: async () => { await beforeObserver?.(); return mintServiceCallerPayloadObserverCreds({ pub: a.auth.sys.pub, signingSeed: a.auth.sys.signingSeed! }); } } } : {}) } });
  // --cli: the owner's grants and revoke go through `cotal service-endpoint`'s own client, from a
  // separate root that knows the running service and holds the owner's login session.
  const clientDir = join(fx.dir, "caller-client"), cliHome = join(fx.dir, "caller-home");
  if (cli) {
    mkdirSync(clientDir); mkdirSync(cliHome);
    ensurePinnedIdp(clientDir, `${origin}/api/auth`);
    saveAuthServiceInfo(clientDir, { url: service.url, pid: process.pid, cap: service.cap });
    process.env.COTAL_HOME = cliHome;
    saveIdpSession(cliHome, `${origin}/api/auth`, { token: "session-human", expiresAt: Math.floor(Date.now() / 1000) + 600, sub: "human" });
  }
  const ownerCli = (positionals: string[], values: ServiceEndpointValues, showDiagnosis?: (lines: string[]) => void) => serviceEndpointHostCall(clientDir, a.space, positionals, values, showDiagnosis);
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${service!.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    const out = await r.json() as Record<string, any>;
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${out.error ?? out.reason ?? "refused"}`);
    return out;
  };
  let host = service.serviceEndpointHost!;
  const endpoint = second ? "org.example.calculator" : "org.example.generic-caller", instanceId = rid(), command = second ? "square" : "ping";
  const commands = siblings || ancestryRefusals ? [command, "x", "y", "w"] : [command];
  const schemaRoot = second ? { type: "object", additionalProperties: false, properties: { n: { type: "number" } }, required: ["n"] }
    : { type: "object", additionalProperties: false };
  const schema = singleDocumentClosure(schemaRoot), compiled = compileContract({ root: schemaRoot });
  const outputRoot = second ? { type: "object", additionalProperties: false, properties: { squared: { type: "number" } }, required: ["squared"] } : schemaRoot;
  const output = singleDocumentClosure(outputRoot), outputCompiled = compileContract({ root: outputRoot });
  const document = { urn: endpoint, revision: 1, attributes: [], events: [], commands: commands.map(name => ({ name, class: "ephemeral", targeted: false,
    capability: "read", inputDigest: schema.closureDigest, outputDigest: output.closureDigest })) };
  const cluster = singleDocumentClosure(document);
  const request = (operation: string, fields: object): ServiceAuthorityRequest => ({ v: 1, kind: "service-endpoint-authority", operation, requestId: rid(),
    accountPublicKey: a.accountPublicKey, space: a.space, endpoint, instanceId, ...fields }) as ServiceAuthorityRequest;
  const authority = async (request: ServiceAuthorityRequest) => await post("/service-endpoint-authority", { request, proof: { kind: "idp", token: idpToken } }) as ServiceAuthorityResult;
  const bind = await host({ v: 1, kind: "service-endpoint-host", operation: "name-bind", requestId: rid(), granter: { kind: "operator", auditId: "owned-fixture" },
    input: { endpoint, owner, expectedRevision: 0, claimReference: "owned-fixture-namespace" } });
  assert.equal(bind.state, "bound");
  const registration = request("register", { registration: { clusterDigests: [cluster.closureDigest], contractArtifacts: [cluster.manifest, document] }, expected: { state: "unregistered" } });
  const first = await authority(registration); assert.equal(first.state, "approval-required");
  if (first.state !== "approval-required" || bind.state !== "bound") throw new Error("fixture proposal");
  const proposal = await host({ v: 1, kind: "service-endpoint-host", operation: "proposal-read", requestId: rid(), granter: { kind: "owner", owner }, input: { proposalId: first.proposalId } });
  assert.equal(proposal.state, "present"); if (proposal.state !== "present") throw new Error("fixture proposal read");
  const capabilityFor = (command: string) => ({ endpoint, command, instanceId, instanceOnly: true });
  const capability = capabilityFor(command);
  const approved = await host({ v: 1, kind: "service-endpoint-host", operation: "decide", requestId: rid(), granter: { kind: "owner", owner }, input: {
    proposalId: first.proposalId, expectedProposalRevision: proposal.record.revision, expectedNameRevision: bind.binding.revision, decision: "approve", callerCeiling: commands.map(capabilityFor) } });
  assert.equal(approved.state, "approved");
  if (cli && approved.state === "approved") {
    let diagnostic: string[] = [];
    const read = await ownerCli(["proposal", first.proposalId], {}, (lines) => { diagnostic = lines; });
    assert.equal(read.answer.state, "present");
    c.check("the owner reads the root expiry in UTC from the exact approved instance",
      diagnostic.includes(`Root credential expiry: ${new Date(approved.approval.rootExpiresAt * 1000).toISOString()} (UTC).`), diagnostic);
    const hostUrl = service.url, hostCap = service.cap;
    let supplementalReads = 0;
    const server = createServer(async (req, res) => {
      try {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (JSON.parse(body).request.operation === "instance-read") {
          supplementalReads++;
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end('{"error":"operation not supported"}');
        }
        const answer = await fetch(`${hostUrl}${req.url}`, { method: "POST", body,
          headers: { "content-type": "application/json", authorization: `Bearer ${hostCap}` } });
        res.writeHead(answer.status, { "content-type": "application/json" });
        res.end(await answer.text());
      } catch { res.writeHead(502).end(); }
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    try {
      saveAuthServiceInfo(clientDir, { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, pid: process.pid, cap: hostCap });
      const legacy = await ownerCli(["proposal", first.proposalId], {}, () => assert.fail("an unsupported read has no diagnosis"));
      c.check("a host without the instance read still returns the proposal", legacy.answer.state === "present" && supplementalReads === 1, legacy.answer.state);
      await ownerCli(["proposal", first.proposalId], {});
      assert.equal(supplementalReads, 1, "the JSON caller does not ask for instance diagnostics");
    } finally {
      saveAuthServiceInfo(clientDir, { url: hostUrl, pid: process.pid, cap: hostCap });
      await new Promise<void>(r => server.close(() => r()));
    }
  }
  const registered = await authority(registration); assert.equal(registered.state, "registered"); if (registered.state !== "registered") throw new Error("fixture registration");
  const witness: ServiceRegistrationWitness = registered.witness;
  const credential = await authority(request("activate", { witness })); assert.equal(credential.state, "credential"); if (credential.state !== "credential") throw new Error("fixture activate");
  admin = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! },
    label: "caller-fixture-admin", grants: id => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  const store = await contractStoreContext(admin.nc, a.space);
  for (const artifact of [schema.manifest, schemaRoot, output.manifest, outputRoot]) await publishContractArtifact(store, contractArtifactCanonicalBytes(artifact));
  const snapshot = credential.snapshot, specKey = recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]);
  const grant = await authorizeServeGrant({ get: async key => key === specKey ? { operation: "PUT", value: enc.encode(JSON.stringify(snapshot.spec.value)), revision: snapshot.spec.revision } : null },
    { space: a.space, endpoint, instanceId, epoch: witness.processEpoch, holder: { owner }, authority: { authorize: () => ({ authorized: true, revision: snapshot.name.revision }) },
      readProcessEpoch: () => snapshot.processEpoch, readClusterArtifact: digest => digest === cluster.closureDigest ? cluster.manifest : digest === contractDigest(document) ? document : undefined });
  const nonce = rid(), serving = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0,
    authenticator: [credsAuthenticator(enc.encode(a.sentinelCreds)), tokenAuthenticator(credential.accessBearer)] }); connections.push(serving);
  serve = serveEndpoint(serving, a.space, grant, commands.map(command => ({ command, contract: { input: compiled, output: outputCompiled },
    handler: ctx => { runs++; return second ? { squared: Number((ctx.request.args as { n: number }).n) ** 2 } : {}; } })), { public: true });
  await serving.flush();
  await post("/service-endpoint-authority", { request: request("ready", { witness }), proof: { kind: "service-access", token: credential.accessBearer } });
  const grantee = { owner, actor: "caller", lifecycleUid: callerRow.lifecycleUid! };
  // Baseline seeds the already-existing native policy syntax, not substitute broker permissions.
  // Fixed acceptance uses the controlled host append below instead.
  const authKv = await new Kvm(admin.nc).open(epAuthBucket(a.space));
  let grantId = rid();
  if (baseline) {
    await authKv.create(`servicepolicy.${grantee.lifecycleUid}`, enc.encode(JSON.stringify({ v: 1, accountPublicKey: a.accountPublicKey, space: a.space, grantee, grants: [{
      grantId, endpoint, instanceId, serviceApprovalDigest: witness.approvalDigest, capabilities: [capability], parentRefs: [], status: { state: "active" },
      source: { kind: "service-owner", owner, approvalDigest: witness.approvalDigest, nameAuthorityRevision: witness.nameAuthorityRevision } }] })));
  } else {
    const asserted = await authKv.get("svchost.payload");
    const proof = asserted && JSON.parse(new TextDecoder().decode(asserted.value));
    c.check("actual host bootstrap records broker/config/claim-bound payload assertion", proof?.state === "asserted"
      && proof?.broker?.serverId === admin.nc.info?.server_id && typeof proof?.broker?.configDigest === "string");
    if (process.argv.includes("--reopen-payload")) {
      await service.close();
      service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "caller-fixture" }, space: a.space,
        servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir, serviceEndpoints: { startup: { kind: "normal" } } });
      host = service.serviceEndpointHost!;
      const stale = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-grant", granter: { kind: "owner", owner }, input: {
        grantee, service: { endpoint, instanceId, approvalDigest: witness.approvalDigest }, capabilities: [capability], expectedPolicyRevision: 0 } });
      c.check("reopened plane without bootstrap cannot append from prior-plane assertion", stale.state !== "granted" && await authKv.get(`servicepolicy.${grantee.lifecycleUid}`) === null, stale);
      assert.notEqual(stale.state, "granted", "prior-plane assertion unexpectedly authorized append");
      await service.close();
      service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "caller-fixture" }, space: a.space,
        servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir, serviceEndpoints: { startup: { kind: "normal" },
          callerPayload: { observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: a.auth.sys.pub, signingSeed: a.auth.sys.signingSeed! }) } } });
      host = service.serviceEndpointHost!;
    }
    const granted = cli ? (await ownerCli(["grant", first.proposalId], { to: `${owner}.caller`, lifecycle: grantee.lifecycleUid, commands: command })).answer
      : await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-grant", granter: { kind: "owner", owner }, input: {
        grantee, service: { endpoint, instanceId, approvalDigest: witness.approvalDigest }, capabilities: [capability], expectedPolicyRevision: 0 } });
    assert.equal(granted.state, "granted", JSON.stringify(granted)); if (granted.state !== "granted") throw new Error("caller grant"); grantId = granted.grant.grantId;
    if (!process.argv.includes("--managed-before")) {
      const managedGrant = cli ? (await ownerCli(["grant", first.proposalId], { to: `${owner}.managed`, lifecycle: managedRow.lifecycleUid!, commands: command })).answer
        : await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-grant", granter: { kind: "owner", owner }, input: {
          grantee: { owner, actor: "managed", lifecycleUid: managedRow.lifecycleUid! }, service: { endpoint, instanceId, approvalDigest: witness.approvalDigest }, capabilities: [capability], expectedPolicyRevision: 0 } });
      assert.equal(managedGrant.state, "granted", JSON.stringify(managedGrant));
      c.check("managed grant captures actual parent lifecycle and immutable covering grant", managedGrant.state === "granted" && managedGrant.grant.parentRefs.length === 1
        && managedGrant.grant.parentRefs[0]!.principal.lifecycleUid === grantee.lifecycleUid);
    }
    if (cli) {
      const before = (await authKv.get(`servicepolicy.${grantee.lifecycleUid}`))!.revision;
      const again = await ownerCli(["grant", first.proposalId], { to: `${owner}.caller`, lifecycle: grantee.lifecycleUid, commands: command });
      const after = (await authKv.get(`servicepolicy.${grantee.lifecycleUid}`))!.revision;
      c.check("CLI grant run again reads the covering grant and sends nothing", again.requestId === undefined && again.note?.includes(grantId) === true && after === before, { again, before, after });
      const listed = await ownerCli(["callers", first.proposalId], {});
      const records = listed.answer.state === "page" && listed.answer.operation === "caller-policy-list" ? listed.answer.records : [];
      c.check("CLI callers lists the two grantees of the approved instance", records.length === 2
        && records.map((r) => r.value.grantee.actor).sort().join() === "caller,managed", listed.answer);
    }
    if (process.argv.includes("--managed-before")) {
      const managedGrant = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-grant", granter: { kind: "owner", owner }, input: {
        grantee: { owner, actor: "managed", lifecycleUid: managedRow.lifecycleUid! }, service: { endpoint, instanceId, approvalDigest: witness.approvalDigest }, capabilities: [capability], expectedPolicyRevision: 0 } });
      console.log("MANAGED_BEFORE", managedGrant.state, "reason" in managedGrant ? managedGrant.reason : "");
      assert.equal(managedGrant.state, "denied");
    }
  }
  const dial = async (actor: string) => {
    const actorToken = managedTokens.get(actor);
    const exchange = await post("/exchange", actorToken ? { owner, actor, actorToken } : { idpToken, actor }); const nonce = rid();
    return dialToken(exchange.token as string, nonce);
  };
  const dialToken = async (token: string, nonce = rid()) => {
    const nc = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000,
      authenticator: [credsAuthenticator(enc.encode(a.sentinelCreds)), tokenAuthenticator(token)] }); connections.push(nc); return nc;
  };
  const invoke = async (actor: string, uid: string, requestedCommand = command) => {
    const nc = await dial(actor); const target = await resolveService(nc, a.space, endpoint, { owner, actor, uid }, { instanceId, deadlineMs: 3000 });
    const reply = await invokeCommand(nc, a.space, target, requestedCommand, second ? { n: 7 } : {}, { deadlineMs: 3000 });
    if (reply.reply.ok && second) assert.deepEqual(reply.reply.data, { squared: 49 });
    return reply;
  };
  const invokeToken = async (token: string, uid: string) => {
    const nc = await dialToken(token);
    const target = await resolveService(nc, a.space, endpoint, { owner, actor: "caller", uid }, { instanceId, deadlineMs: 3000 });
    return invokeCommand(nc, a.space, target, command, second ? { n: 7 } : {}, { deadlineMs: 3000 });
  };
  console.log(`CONTRACT endpoint=${endpoint} command=${command} input=${schema.closureDigest} output=${output.closureDigest}`);
  let reached = false;
  try { reached = (await invoke("caller", callerRow.lifecycleUid!)).reply.ok; } catch (e) { console.log(`CALLER_RESULT ${e instanceof Error ? e.message : String(e)}`); }
  c.check(baseline ? "BEFORE active exact policy still has no generic caller resolve/invoke" : "AFTER exact policy reaches endpoint through real user-auth callout resolve/invoke", baseline ? !reached && runs === 0 : reached && runs === 1);
  if (!baseline) {
    // The real service host and caller policy stay untouched while this fixture advances only the
    // grantee's root expiry. Recovery then goes through the ordinary IdP /exchange route.
    const firstExchange = await post("/exchange", { idpToken: await mintIdpToken(), actor: "caller" });
    const firstAct = decodeJwt(firstExchange.token as string).act as { lifecycleUid: string; credentialId: string };
    assert.equal(firstAct.lifecycleUid, callerRow.lifecycleUid);
    const rootKey = credRowKey(firstAct.lifecycleUid, firstAct.credentialId), rootEntry = await authKv.get(rootKey);
    if (!rootEntry) throw new Error(`caller renewal fixture has no root row ${rootKey}`);
    const rootRow = parseLedgerRow(rootEntry.value, rootKey);
    await authKv.update(rootKey, enc.encode(JSON.stringify({ ...rootRow, exp: Date.now() - 1 })), rootEntry.revision);
    let withoutSignIn = "";
    try { await invokeToken(firstExchange.token as string, callerRow.lifecycleUid!); } catch (e) { withoutSignIn = (e as Error).message; }
    c.check("expired interactive caller remains refused without a fresh sign-in",
      /authorization|authentication/i.test(withoutSignIn) && runs === 1, withoutSignIn);
    const renewed = await post("/exchange", { idpToken: await mintIdpToken(), actor: "caller" });
    const renewedAct = decodeJwt(renewed.token as string).act as { lifecycleUid: string; credentialId: string };
    c.check("ordinary exchange renews the service caller root without changing lifecycle", renewedAct.lifecycleUid === callerRow.lifecycleUid
      && renewedAct.credentialId !== firstAct.credentialId, renewedAct);
    let afterRenewal = false;
    try { afterRenewal = (await invokeToken(renewed.token as string, callerRow.lifecycleUid!)).reply.ok; } catch (e) { console.log("RENEWED_CALLER_RESULT", (e as Error).message); }
    c.check("the renewed interactive caller keeps its active endpoint caller grant", afterRenewal && runs === 2);
    let supersededDenied = "";
    try { await invokeToken(firstExchange.token as string, callerRow.lifecycleUid!); } catch (e) { supersededDenied = (e as Error).message; }
    c.check("the pre-renewal bearer stays denied after the head moves to the replacement",
      /authorization|authentication/i.test(supersededDenied) && runs === 2, supersededDenied);

    let reachedManaged = false; try { reachedManaged = (await invoke("managed", managedRow.lifecycleUid!)).reply.ok; } catch (e) { console.log("MANAGED_RESULT", (e as Error).message); }
    c.check("actual managed actor secret exchange and callout resolves/invokes generic endpoint", reachedManaged && runs === 3);
    let staleRefused = false; try { await invoke("managed", rid()); } catch { staleRefused = true; }
    c.check("managed connection cannot publish as a different caller lifecycle", staleRefused && runs === 3);
    // An unpinned call, the way `cotal_invoke` sends one: the grant holds only the instance rail.
    let reachedUnpinned = false;
    try {
      const nc = await dial("caller");
      const target = await resolveService(nc, a.space, endpoint, { owner, actor: "caller", uid: callerRow.lifecycleUid! }, { deadlineMs: 3000 });
      reachedUnpinned = (await invokeCommand(nc, a.space, target, command, second ? { n: 7 } : {}, { deadlineMs: 3000 })).reply.ok;
    } catch (e) { console.log("UNPINNED_RESULT", (e as Error).message); }
    c.check("an unpinned resolve/invoke reaches an instance-only grant on the instance that answered describe", reachedUnpinned && runs === 4);
    const expectedRuns = runs;
    let refused = false; try { await invoke("stranger", strangerRow.lifecycleUid!); } catch { refused = true; }
    c.check("ungranted lifecycle cannot invoke and handler count unchanged", refused && runs === expectedRuns);
    const boundary = process.argv.includes("--payload-withdraw") ? "withdrawal" : process.argv.includes("--policy-during-observe") ? "policy" : process.argv.includes("--close-during-observe") ? "close" : undefined;
    if (boundary) {
      let observations = 0;
      let closeFlight: Promise<void> | undefined;
      let heldClaim = undefined as { claimId: string; generation: number } | undefined;
      const lateToken = boundary === "close" ? (await post("/exchange", { idpToken, actor: "caller" })).token as string : undefined;
      beforeObserver = async () => {
        if (++observations !== 2) return;
        if (boundary === "withdrawal") {
          const row = (await authKv.get("svchost.payload"))!;
          await authKv.update("svchost.payload", enc.encode(JSON.stringify({ v: 1, kind: "service-caller-payload", state: "withdrawn", reason: "live-check", operationId: null, atMs: Date.now() })), row.revision);
        } else if (boundary === "close") {
          let ended = false;
          closeFlight = service!.close().then(() => { ended = true; });
          await new Promise(r => setTimeout(r, 150));
          const claim = JSON.parse(new TextDecoder().decode((await authKv.get("plane"))!.value));
          c.check("shutdown owns in-flight payload verification before plane claim release", !ended && claim.state === "held");
          heldClaim = { claimId: claim.claimId, generation: claim.generation };
        } else {
          const revision = (await authKv.get(`servicepolicy.${grantee.lifecycleUid}`))!.revision;
          const revoked = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-revoke", granter: { kind: "owner", owner }, input: { grantee, grantId, expectedPolicyRevision: revision } });
          assert.equal("denyNew" in revoked && revoked.denyNew, "landed");
        }
      };
      let refused = false; try { await invoke("caller", callerRow.lifecycleUid!); } catch { refused = true; }
      await closeFlight;
      if (boundary === "close") {
        // The drain answers a connect it admitted. The claim state at the instant of release is not read here: a
        // released JWT follows assertHeld("after") and readPlaneClaim in the payload verifier, which refuse a claim
        // this open does not hold, so the invoke succeeding is the evidence.
        c.check("close during the final observation answers the admitted connect", observations >= 2 && !refused && runs === expectedRuns + 1);
        const finalClaim = JSON.parse(new TextDecoder().decode((await authKv.get("plane"))!.value));
        c.check("the claim held during the observation is the one close released",
          heldClaim !== undefined && finalClaim.state === "released" && finalClaim.claimId === heldClaim.claimId && finalClaim.generation === heldClaim.generation);
        // The refusal the broker gives for a callout nobody answers depends on its version and is not pinned: it
        // may refuse the connect or leave it to the client timeout. Either way no connection resolves.
        let lateNc: NatsConnection | undefined; const nonce = rid();
        try {
          lateNc = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 4000,
            authenticator: [credsAuthenticator(enc.encode(a.sentinelCreds)), tokenAuthenticator(lateToken!)] });
          connections.push(lateNc);
        } catch { /* expected: no JWT is released after close */ }
        c.check("a new connect after close gets no JWT from this service", lateNc === undefined && runs === expectedRuns + 1);
      } else c.check(`${boundary} during final actual SYS observation denies native JWT release`, observations >= 2 && refused && runs === expectedRuns);
    } else {
    const revision = (await authKv.get(`servicepolicy.${grantee.lifecycleUid}`))!.revision;
    const revoked = cli ? (await ownerCli(["revoke", grantId], { to: `${owner}.caller`, lifecycle: grantee.lifecycleUid })).answer
      : await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-revoke", granter: { kind: "owner", owner }, input: { grantee, grantId, expectedPolicyRevision: revision } });
    c.check("controlled revoke confirms deny-new without claiming retirement", "denyNew" in revoked && revoked.denyNew === "landed", revoked);
    refused = false; try { await invoke("caller", callerRow.lifecycleUid!); } catch { refused = true; }
    c.check("revoked new issuance cannot invoke and handler count unchanged", refused && runs === expectedRuns);
    refused = false; try { await invoke("managed", managedRow.lifecycleUid!); } catch { refused = true; }
    c.check("revoked parent grant denies descendant managed issuance", refused && runs === expectedRuns);
    // A fresh actor lifecycle cannot inherit a predecessor policy. This is an ordinary ledger replacement, not a source mutation.
    const previous = findInteractiveActor(stateDir, owner, "caller")!;
    assert.equal(previous.lifecycleUid, grantee.lifecycleUid);
    revokeActor(stateDir, owner, "caller");
    const successor = grantActor(stateDir, { owner, actor: "caller", scope: [], allowSubscribe: [], allowPublish: [] });
    assert.notEqual(successor.lifecycleUid, grantee.lifecycleUid);
    refused = false; try { await invoke("caller", successor.lifecycleUid!); } catch { refused = true; }
    c.check("same-alias successor lifecycle does not inherit predecessor policy", refused && runs === expectedRuns);
    }
  }
  if (siblings || ancestryRefusals) {
    const selector = { endpoint, instanceId, approvalDigest: witness.approvalDigest };
    const managedChild = (actor: string, parent: ServicePrincipal): ServicePrincipal => {
      const actorToken = rid(), lifecycleUid = rid();
      grantManagedActor(stateDir, { owner, actor, lifecycleUid, parent: `${owner}.${parent.actor}`, scope: [], allowSubscribe: [], allowPublish: [],
        tokenHash: createHash("sha256").update(actorToken).digest("hex"), custody: { kind: "foreground" } });
      managedTokens.set(actor, actorToken);
      return { owner, actor, lifecycleUid };
    };
    const grantCommands = async (grantee: ServicePrincipal, commands: readonly string[]) => host({
      v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "caller-grant", granter: { kind: "owner", owner },
      input: { grantee, service: selector, capabilities: commands.map(capabilityFor),
        expectedPolicyRevision: (await authKv.get(servicePolicyKey(grantee.lifecycleUid)))?.revision ?? 0 },
    });
    const reaches = async (grantee: ServicePrincipal, command: string) => {
      try { return (await invoke(grantee.actor, grantee.lifecycleUid, command)).reply.ok; }
      catch { return false; }
    };
    if (siblings) for (const [label, initial, added] of [["xy", ["x"], "y"], ["yx", ["y"], "x"], ["later", ["x", "y"], "w"]] as const) {
      const actor = `${label}_cli`;
      const root = { owner, actor, lifecycleUid: grantActor(stateDir, { owner, actor, scope: [], allowSubscribe: [], allowPublish: [] }).lifecycleUid! };
      const parent = managedChild(`${label}_parent`, root);
      const first = managedChild(`${label}_${initial[0]}`, parent);
      const last = managedChild(`${label}_${added}`, parent);
      for (const principal of [root, parent]) {
        const answer = await grantCommands(principal, initial);
        assert.equal(answer.state, "granted", `${principal.actor}: ${JSON.stringify(answer)}`);
      }
      const firstGrant = await grantCommands(first, [initial[0]]);
      assert.equal(firstGrant.state, "granted", JSON.stringify(firstGrant));
      c.check(`${label}: first child invokes ${initial[0]} before the new grant`, await reaches(first, initial[0]));
      let sibling: ServicePrincipal | undefined;
      if (initial.length === 2) {
        sibling = managedChild(`${label}_${initial[1]}`, parent);
        const siblingGrant = await grantCommands(sibling, [initial[1]]);
        assert.equal(siblingGrant.state, "granted", JSON.stringify(siblingGrant));
        c.check(`${label}: child invokes ${initial[1]} using pre-granted ancestor coverage`, await reaches(sibling, initial[1]));
      }
      for (const principal of [root, parent]) {
        const answer = await grantCommands(principal, [added]);
        c.check(`${label}: ${principal.actor} gets new command ${added}`, answer.state === "granted", answer);
        assert.equal(answer.state, "granted", JSON.stringify(answer));
      }
      const result = await grantCommands(last, [added]);
      c.check(`${label}: owner grants ${last.actor} command ${added}`, result.state === "granted", result);
      c.check(`${label}: first child still invokes ${initial[0]}`, await reaches(first, initial[0]));
      if (sibling && initial.length === 2) c.check(`${label}: second pre-granted child still invokes ${initial[1]}`, await reaches(sibling, initial[1]));
      const before = runs;
      const reached = await reaches(last, added);
      c.check(`${label}: new child invocation agrees with the grant result`, result.state === "granted" ? reached && runs === before + 1 : !reached && runs === before);
    }
    if (ancestryRefusals) await checkCallerAncestryRefusals({ owner, stateDir, space: a.space, authKv, host, selector,
      capabilityFor, check: c.check, reaches, managedTokens });
  }
} finally {
  await serve?.stop().catch(() => {});
  for (const nc of connections) await nc.close().catch(() => {});
  await admin?.close().catch(() => {}); await service?.close(); await fx.close();
  await new Promise<void>(r => idp.close(() => r()));
}
c.finish(); process.exitCode = c.failed ? 1 : 0;
