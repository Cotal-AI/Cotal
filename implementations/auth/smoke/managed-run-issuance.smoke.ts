/** Managed-seat run issuance through the shipped auth service and native broker. */
// A remote Manager preflights the stock bearer command using this process's entrypoint.
// Serve that re-exec through the registered production command before creating any fixture.
if (process.argv[2] === "agent-bearer") {
  await import("../src/index.js");
  const { registry } = await import("@cotal-ai/core");
  const raw = process.argv.slice(3);
  const values: Record<string, string | boolean> = {};
  for (let i = 0; i < raw.length; i++) {
    const flag = raw[i]!;
    if (!flag.startsWith("--")) throw new Error("agent-bearer fixture takes flags only");
    const next = raw[i + 1];
    if (next !== undefined && !next.startsWith("--")) { values[flag.slice(2)] = next; i++; }
    else values[flag.slice(2)] = true;
  }
  await registry.resolve<import("@cotal-ai/core").Command>("command", "agent-bearer").run({ values, positionals: [], raw });
  process.exit(0);
}
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { setTimeout as deadline } from "node:timers/promises";
import { dirname, join } from "node:path";
import { mkdirSync, renameSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  displayLabelBucket, displayLabelStream, dmDurable, dmStream, isStreamNotFound, isJetStreamMissing, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, registryListingCaller, seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts,
  EpEnvelopeError, resolveService, invokeCommand, readRunAdmission, withIssuerSession, actorLedgerSource, contractDigest, importNativeSubjectPermissions,
  permissionsFor, connectionAcceptedToken, mintGeneration, writeAcceptedRow, EP_UNBOUND_CALLER_AUTHORITY,
  type EpCaller, type RemoteManagerAuthorityMaterial, type RemoteRunAdmissionResult, type RemoteRunAttemptResult, type RemoteRunCancelResult, type RemoteRunRevokeResult,
  type RunAdmission, type RunStatusView, type RunCancelResult, type EndpointReply, type RemoteManagedAgentEnrollmentRequest,
  registry, RUN_HOST_KIND, COTAL_LANG_RUN_HOST, type RunHost,
  identityFromCreds, credsFromJwt,
  provisionAgentDurables,
  CotalEndpoint, type Connector, type LaunchOpts, type RuntimeProvider, type AgentHandle,
  runDriverCaller, epRequestSubject, epCall, managedRetirementOpId, mintConnectionEvictorCreds, mintMembershipObserverCreds, type IssuedCaller,
  epAuthBucket, parsePrincipalKey, walkKvLatest,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import {
  deriveOwnerForIdpSubject, ensurePinnedIdp, grantActor, loadOwnerSecret, startAuthService,
  findManagedActor, grantManagedActor, newActorToken, revokeActor, revokeManagedActor, ledgerActorSourceIsLive,
  loadCalloutAuth, saveAuthServiceInfo,
  VERIFY_ENROLLMENT_PATH,
  type AuthServiceHandle,
} from "../src/index.js";
import { openAuthorityClient, remoteManagerRegistrationProof } from "../src/authority-client.js";
import { MANAGER_KEY_PREFIX, parseManagerKeyRow } from "../src/manager-keys.js";
import { resolveRemoteSpawner } from "../src/managed-agent-enrollment.js";
import { captureGrantOccurrence, readParentAdmission, runParentAdmissionKey } from "../src/managed-parent-admission.js";
import { assertWithinRunDelegation, SpawnerGrantRefusal, withManagedGrantTransaction } from "../src/ledger.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import { Manager, managerClusterArtifacts, managerGrantPolicyFor, registerRemoteManagerAuthority } from "../../manager/src/index.js";
import { hostedManagerGrantReader } from "../../manager/src/current-grant.js";
import { decideCurrentCapabilityGrant } from "../src/current-capability-grant.js";
import * as remote from "../../manager/src/remote-authority.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import "../../runtime/src/index.js";
import { startDeliveryService } from "../../delivery/src/index.js";
import { JetStreamApiCodes, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { decode, encodeUser, type AuthorizationRequest, type AuthorizationResponse } from "@nats-io/jwt";
import { fromCurveSeed, fromPublic, fromSeed } from "@nats-io/nkeys";
import { agentLifecycleSecretFilePaths, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, putSpaceAuth, recordMesh, userAuthStateDir } from "@cotal-ai/workspace";
import { decodeJwt } from "jose";
import { decodeDisplayLabelRecord } from "../../../packages/core/src/display-label-record.js";

const names = [
  "U1 eligible managed seat receives issued authority and accepted-row read",
  "U1 interactive user still starts answers and resumes",
  "U1 issued seat starts answers and resumes under its own admission",
  "U1 evidence ceiling equals the stock signed mint",
  "U1 persona without run receives no issuance",
  "U1 admin parent without run receives no issuance and stock refusal",
  "U1 same nonce renews only the identical ceiling",
  "U1 source is the managed actor lifecycle and respawn invalidates it",
  "U1 a seat may answer only an addressed relay after losing run, while a run holder can answer an open checkpoint",
  "U1 direct parent grant is read afresh at callout mint",
  "U1 absent malformed foreign and self parent cannot issue",
  "U1 seat-started run spawns only its owner and cross-owner launch is broker refused",
  "U1 a served spawn's helper is parented to the caller the host saw ask for it",
  "U1 a served spawn wider than its caller is refused by the host",
  "U1 an enrollment naming a spawn the host did not observe is refused",
  "U1 a run's helper is parented to the run's starter",
  "U1 a run's admission freezes its starter's grant and a later widening reaches no helper",
  "U1 the verify door answers the caller it observed as the parent, again for a retry, and refuses another enrollment of that spawn",
  "U1 the verify door refuses a served spawn wider than its caller",
  "U1 the verify door refuses a run's helper wider than the grant its admission froze",
  "U1 the verify door refuses an observed spawn's token digest under another actor",
  "U1 an observed spawn enrolls one helper: its token digest under another actor is refused",
  "U1 a run's saved persona is owned by the run's starter, and the run and the starter spawn it by name",
  "U1 same nonce renews a generation issued before the listing row existed",
  "U1 a served spawn whose subscribe set reads past its caller is refused by the host",
  "U1 the verify door refuses a served spawn whose subscribe set reads past its caller",
  "U1 a retried enrollment whose grant records no read set is refused before its subscribe set becomes the read",
  "U1 a no-read enrollment retried with a subscribe set is refused before that set becomes the read",
  "U1 the signerless Manager becomes ready while its run inventory credential is pending",
  "an enrolled child with verified original delegation adds a display label and the stored record names it as an agent",
  "U1 a run's helper wider than the grant its admission froze is refused with one message and status 403 on the verify door and on enrollment",
  "U1 a run's helper gets its starter's file permission, and after the starter loses some of it only what is left",
  "U1 a run whose starter lost its capabilities, or was revoked, starts no helper, also when it asks for less",
  "U1 a run starts a helper only while its starter, an agent or a person, may start one",
  "a helper that stays after its run completed can label only a readable channel until its starter grant changes",
  "label authority for a workflow helper walks through the starting agent to the person's original grant",
  "a run with no parent record enrolls a helper without a label-authorizing edge",
  "a helper whose run was revoked can edit until its starter is revoked; a fresh starter grant does not restore access",
  "a run needs an issued caller and recorded delegation to prove its helper's parent",
  "a hosted run turns a same-owner seat on another Manager and keeps that reach after its starter loses run",
  "a hosted run uses the same caller record at a local Manager",
  "a removed managed starter leaves a tombstone, can renew its run, and cannot enroll a helper",
  "a running workflow cannot enroll a helper after either a live spawn or a live run restriction on its starter",
  "a live run restriction refuses the managed starter's cancel but lets an authorized person cancel the same run",
  "a hosted workflow retries its default helper without files after a live cut, including when both file tokens were stored",
  "a hosted default helper retries a live file cut while an explicit file grant is refused",
  "local and hosted default helpers keep their starter's remaining channels after a live cut",
  "a run's helper whose first answer was lost is answered under the run's next start of it, and refused after the run was revoked",
  "an owner without the requested right sees and declines the ask without granting it",
  "a non-owner admin can take a right away only from a target the host lets them govern",
  "the same owner cannot approve a right they lack and the ask stays open",
  "a governing delegate without the requested right cannot see or decline the ask",
  "a person who holds the requested right approves the ask",
  "an owner sees both requested rights and can approve only the one they hold",
  "a governing delegate sees only the right they hold and cannot decline the whole ask",
  "a person whose sign-in was taken away reads no agent's session on the open connection",
  "failed service-checked enrollment cleans up, while identical retries keep the admitted lifecycle",
  "retiring the marked lifecycle lets the previous issuer serve native agents again",
];
const olderAuthEntry = process.env.COTAL_SMOKE_OLDER_AUTH_ENTRY;
let pass = 0, fail = 0;
async function cell(index: number, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`  ✓ ${names[index]}`); }
  catch (error) { fail++; console.error(`  ✗ FAIL: ${names[index]}`); console.error(error instanceof Error ? error.message : "unknown failure"); }
}

await cell(38, async () => {
  const space = "proof-fixture", runId = "run-fixture", instanceId = mintLifecycleUid();
  const owner = `u_${"a".repeat(26)}`;
  const caller: EpCaller = { owner, actor: "starter", uid: mintLifecycleUid() };
  const issued: IssuedCaller = { ...caller, generation: mintGeneration(Math.floor(Date.now() / 1000) + 600) };
  const delegation = { scope: ["tags"], allowSubscribe: ["general"], allowPublish: [] };
  const admission: RunAdmission = {
    version: 1, space, endpoint: "manager", runId, instanceId, caller: issued, admittedAt: Date.now(),
    ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
    provenance: { kind: "issued", ref: { space, ...issued }, resolvedRevision: 1 },
  };
  const served = epRequestSubject(space, { route: { mode: "inst", instanceId }, endpoint: "manager", command: "spawn",
    caller: runDriverCaller(runId, owner), nonce: mintLifecycleUid() });
  const request: RemoteManagedAgentEnrollmentRequest = {
    v: 1, kind: "manager-managed-agent-enrollment", space, actor: "manager", instanceId,
    managerLifecycleUid: mintLifecycleUid(), requestId: mintLifecycleUid(), registrationProof: `sha256:${"a".repeat(64)}`, serveEpoch: 1,
    identities: { supervisor: { id: "fixture-supervisor" }, executor: { id: "fixture-executor" },
      serve: { id: "fixture-serve" }, goalWriter: { id: "fixture-goals" }, sessionLedger: { id: "fixture-sessions" } },
    target: { actor: "helper", tokenHash: "a".repeat(64) }, spawn: { served, runId },
  };
  const resolve = (entry: RunAdmission) => resolveRemoteSpawner({ request, owner, takeObserved: async subject => subject === served,
    readAdmission: async id => id === runId ? entry : undefined });
  const delegated = { ...admission, delegation };
  const withStarter: RunAdmission = { ...delegated, starter: { kind: "person", id: owner } };
  for (const entry of [delegated, withStarter]) {
    const admitted = await resolve(entry);
    assert.equal(admitted.parent, `${owner}.${caller.actor}`);
    assert.deepEqual(admitted.proof, { caller: issued,
      occurrence: { kind: "run-admission", runId, admissionDigest: runParentAdmissionKey(entry) } });
    assert.deepEqual(admitted.run?.delegation, delegation);
  }
  const legacy = await resolve(admission);
  assert.equal(legacy.proof, undefined);
  const bound = legacy.run;
  assert.ok(bound);
  assert.deepEqual(bound.delegation, { scope: [], allowSubscribe: [], allowPublish: [] });
  assert.throws(() => assertWithinRunDelegation(bound.runId, bound.starter, bound.delegation,
    { owner, actor: "helper", scope: ["tags"], allowSubscribe: [], allowPublish: [] }), SpawnerGrantRefusal);
  const unissued = await resolve({ ...delegated, caller, provenance: { kind: "operator", by: "fixture", reason: "local run" } });
  assert.equal(unissued.proof, undefined);
});

const fx = await startHostedAuthFixture("u1", 1);
const a = fx.accounts[0]!;
const localRoot = join(fx.dir, "local-manager-root");
const localState = userAuthStateDir(localRoot, a.space);
mkdirSync(dirname(localState), { recursive: true });
renameSync(a.stateDir, localState);
a.stateDir = localState;
process.env.COTAL_HOME = join(fx.dir, "home");
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "u1-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
rmSync(join(a.stateDir, "idp.json"));
ensurePinnedIdp(a.stateDir, `${origin}/api/auth`);
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "u1-human");
const outsideAdminOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "u1-outside-admin");
const delegateSubject = "u1-rights-delegate";
const delegateOwner = deriveOwnerForIdpSubject(ownerSecret, origin, delegateSubject);
const cli = grantActor(a.stateDir, { owner, actor: "cli", scope: ["admin", "spawn", "run", "supervise", "tags"], allowSubscribe: [">"], allowPublish: [">"] });
const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "u1-idp" }).setSubject("u1-human").setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
let service: AuthServiceHandle | undefined;
let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
let checkedChannelReady = true;
let loseChannelReadinessAfterChoice = false;
let failedCheckedEnrollmentUid: string | undefined;
let manager: Manager | undefined;
let otherManager: Manager | undefined;
let localManager: Manager | undefined;
const testGrant = true;
let signedObserver: NatsConnection | undefined;
const signed = new Map<string, Record<string, unknown>>();
const conns: NatsConnection[] = [];
const endpoints: CotalEndpoint[] = [];
const launches = new Map<string, LaunchOpts>();
const connector: Connector = { kind: "connector", name: "u1-fixture", requires: [], serviceCheckedChannels: true, buildLaunch: (opts) => {
  launches.set(opts.name, opts); return { command: "fixture", args: [] };
} };
const runtime: RuntimeProvider = { kind: "runtime", name: "u1-fixture", available: () => true, create: () => ({
  kind: "u1-fixture", streamsTerminal: false, spawn: (name): AgentHandle => {
    const opts = launches.get(name)!;
    const closed = { value: false };
    void (async () => {
      assert.ok(opts.userAuth && opts.lifecycleUid);
      const files = agentLifecycleSecretFilePaths(opts.workspaceRoot!, a.space, name, opts.lifecycleUid);
      const actorToken = readFileSync(files.actorToken, "utf8");
      const exchange = await post<{ token: string }>("/exchange", { owner, actor: name, actorToken });
      const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer: exchange.token, sentinelCreds: a.sentinelCreds,
        ...(opts.userAuth.channelProfile === "service-checked" ? { mediatedChannels: true } : {}),
        lifecycleUid: opts.lifecycleUid, card: { owner, actor: name, name, kind: "agent" }, channels: [], consume: false, watchChannels: false });
      endpoints.push(ep); ep.on("error", () => {}); await ep.start();
    })().catch((error) => { console.error("managed endpoint fixture refused:", error instanceof Error ? error.message : "unknown"); closed.value = true; });
    return { name, kind: "u1-fixture", status: () => closed.value ? "exited" : "running", stop: () => { closed.value = true; }, release: () => {}, interrupt: () => {}, attach: () => { throw new Error("no terminal in endpoint fixture"); } };
  },
}) };
registry.register(connector, runtime);
const state = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "mgr"), a.space);
// Observe and release actual runtime drives through their published host contract. This is fault
// injection at a real pause, not an authored run status or a copied interpreter.
const drives = new Map<string, import("@cotal-ai/core").RunHostDrive>();
const mediators = new Map<string, import("@cotal-ai/core").RunHostPlanes>();
/** The enrollment request the manager sent for each helper, as a host platform would send it again. */
const enrollments = new Map<string, RemoteManagedAgentEnrollmentRequest>();
const realHost = registry.resolve<RunHost>(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
registry.unregister(RUN_HOST_KIND, COTAL_LANG_RUN_HOST);
const observingHost: RunHost = { ...realHost, drive: (planes, request, mediator) => {
  const drive = realHost.drive(planes, request, mediator);
  drives.set(request.runId, drive);
  mediators.set(request.runId, mediator);
  return drive;
} };
registry.register(observingHost);
function postRequest(path: string, body: unknown) {
  return fetch(`${service!.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
}
async function post<T>(path: string, body: unknown): Promise<T> {
  const response = await postRequest(path, body);
  const result = await response.json() as T & { error?: string };
  if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}: ${result.error ?? "refused"}`), { status: response.status });
  return result;
}
const authority = (request: import("@cotal-ai/core").RemoteManagerAuthorityRequest) => post<RemoteManagerAuthorityMaterial>("/manager-service-authority", { idpToken, request });
async function dial(actor: string, actorToken?: string, nonce = mintLifecycleUid(), managerInstanceId = state.instanceId) {
  const exchange = await post<{ token: string }>("/exchange", { ...(actorToken ? { owner, actorToken } : { idpToken }), actor, view: "manager-caller", managerInstanceId });
  const nc = await connect({ servers: fx.servers, authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(exchange.token)], name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000 });
  conns.push(nc);
  return { nc, nonce, token: exchange.token };
}

type LabelCommand = "label-add" | "label-list";
type StoredLabel = { seq: number; bytes: Buffer; value: unknown };
type LabelSession = {
  ask(command: LabelCommand, channel: string, tag?: string): Promise<EndpointReply>;
  read(channel: string): Promise<StoredLabel | undefined>;
};

function agentToken(root: string, actor: string, uid: string): string {
  return readFileSync(agentLifecycleSecretFilePaths(root, a.space, actor, uid).actorToken, "utf8");
}

async function withLabelSession(root: string, actor: string, uid: string, commands: LabelCommand[], use: (session: LabelSession) => Promise<void>) {
  const actorToken = agentToken(root, actor, uid);
  const { token } = await post<{ token: string }>("/exchange", { owner, actor, actorToken });
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds: a.sentinelCreds, tls: false });
  const child = await connect({ ...opts, servers: fx.servers, reconnect: false });
  try {
    const caller = { owner, actor, uid };
    const issued = await registryListingCaller(child, a.space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
    assert.ok(issued);
    const labels = await resolveService(child, a.space, "auth", caller, { commands });
    const stream = displayLabelStream(a.space), bucket = displayLabelBucket(a.space);
    const reader = await openAuthorityClient({ server: fx.servers, space: a.space, log: console.error,
      dataAccount: { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed }, label: "smoke:attested-label-reader",
      grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
    try {
      const jsm = await jetstreamManager(reader.nc);
      await use({
        ask: async (command, channel, tag) => (await invokeCommand(child, a.space, labels, command,
          { channel, ...(tag !== undefined && { tag }) }, { caller: issued, noInstanceRepair: true })).reply,
        read: async channel => {
          const stored = await jsm.streams.getMessage(stream, { last_by_subj: `$KV.${bucket}.channel.${channel}` })
            .catch(error => { if (!isStreamNotFound(error) && !isJetStreamMissing(error, JetStreamApiCodes.NoMessageFound)) throw error; });
          return stored ? { seq: stored.seq, bytes: Buffer.from(stored.data), value: stored.json() } : undefined;
        },
      });
    } finally { await reader.close(); }
  } finally { await child.close(); }
}

async function addAndCheckLabel(session: LabelSession, actor: string, uid: string, parentUid: string, channel: string, tag: string,
  version = 1, labels = [tag]) {
  const reply = await session.ask("label-add", channel, tag);
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.deepEqual(reply.data, { channel, labelVersion: version, status: "stored" });
  const stored = await session.read(channel);
  assert.ok(stored, `${channel}: no stored label record`);
  const record = decodeDisplayLabelRecord(stored.value, a.space, channel);
  assert.ok(typeof record !== "string", `stored record does not decode: ${record}`);
  assert.ok(record.audit.operation === "add" && record.audit.principal);
  const { generation, ...principal } = record.audit.principal;
  assert.match(generation ?? "", /^[0-9a-f]{32}$/);
  assert.deepEqual(principal, { kind: "agent", owner, actor, uid });
  assert.notEqual(principal.uid, parentUid);
  assert.deepEqual({ channel: record.channel, labels: record.labels, version: record.version, operation: record.audit.operation, tag: record.audit.tag },
    { channel, labels, version, operation: "add", tag });
  return stored;
}

const labelsDenied = "You are not authorized to use display labels on that channel.";
const startUnrecorded = "This agent can't use channel tags: there is no record of who started it. A signed-in person, or an agent with such a record, must start it through a Manager.";

function expectLabelRefusal(reply: EndpointReply, message: string): void {
  assert.equal(reply.ok, false);
  assert.deepEqual(reply.error, { code: "permission-denied", outcome: "not-executed", message });
  assert.equal(reply.data, undefined);
}

async function checkLabelRefusals(session: LabelSession, channel: string, tag: string, stored?: StoredLabel, message = labelsDenied) {
  expectLabelRefusal(await session.ask("label-add", channel, tag), message);
  assert.deepEqual(await session.read(channel), stored);
  expectLabelRefusal(await session.ask("label-list", channel), message);
  assert.deepEqual(await session.read(channel), stored);
}

try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  // Passive auth-account witness. The native signed, sealed response is decoded without modifying
  // the production callout or authoring a permission rule. Nothing here responds to a request.
  const quarantine = (await loadCalloutAuth(a.store, a.space))!;
  const identity = identityFromCreds(quarantine.calloutCreds);
  const observerJwt = await encodeUser("u1-passive-audit", fromPublic(identity.id), fromPublic(quarantine.account.pub),
    { sub: { allow: [">"] }, pub: { allow: ["_INBOX.>"] } }, { signer: fromSeed(new TextEncoder().encode(quarantine.account.signingSeed)) });
  signedObserver = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: credsFromJwt(observerJwt, identity), tls: false }) });
  const curve = fromCurveSeed(new TextEncoder().encode(quarantine.xkey.seed));
  signedObserver.subscribe("$SYS.REQ.USER.AUTH", { callback: (error, msg) => {
    if (error || !msg.reply) return;
    const serverKey = msg.headers?.get("Nats-Server-Xkey");
    if (!serverKey) return;
    const requestBytes = curve.open(msg.data, serverKey);
    if (!requestBytes) return;
    const request = decode(new TextDecoder().decode(requestBytes)) as { nats: AuthorizationRequest };
    const nonce = request.nats.connect_opts?.name;
    if (!nonce) return;
    signedObserver!.subscribe(msg.reply, { max: 1, callback: (replyError, reply) => {
      if (replyError) return;
      const responseBytes = curve.open(reply.data, serverKey);
      if (!responseBytes) return;
      const response = decode(new TextDecoder().decode(responseBytes)) as { nats: AuthorizationResponse };
      if (response.nats.jwt) signed.set(nonce, (decode(response.nats.jwt) as { nats: Record<string, unknown> }).nats);
    } });
  } });
  await signedObserver.flush();
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false },
    liveRightsChannelPolicy: async () => ({
      mediatedChannels: true, isCurrent: () => true, permits: () => true,
      governs: (person, target) => person.owner === target.owner ||
        (person.owner === outsideAdminOwner && target.owner === owner && target.actor === "governed_file_peer") ||
        (person.owner === delegateOwner && target.owner === owner && ["delegate_file_request", "channel_starter"].includes(target.actor)),
    }),
    liveChannelAdmission: {
      issuerTopology: "single",
      mayStartMediated: async target => target.actor === "channel_starter" || target.actor === "partial_rights_peer" || target.actor.startsWith("checked_retry"),
      ready: async target => {
        if (target.actor === "channel_starter" || target.actor === "partial_rights_peer") return true;
        const ready = target.actor.startsWith("checked_retry") && checkedChannelReady;
        if (ready && loseChannelReadinessAfterChoice) {
          failedCheckedEnrollmentUid = target.lifecycleUid;
          checkedChannelReady = loseChannelReadinessAfterChoice = false;
        }
        return ready;
      },
    },
    ...(testGrant ? { managerCapabilityAuthority: { policyFor: managerGrantPolicyFor,
      read: ({ query, deadline, signal }) => decideCurrentCapabilityGrant(a.stateDir, query, { deadline, signal }) } } : {}),
  });
  // A helper's retirement ends only once this service has checked its connections and memberships.
  for (const [key, creds] of [
    [deliveryCredsKey, await mintCreds(a.auth, newIdentity(), "delivery")],
    [membershipRwCredsKey, await mintCreds(a.auth, newIdentity(), "membership-rw")],
    [membershipObserverCredsKey, await mintMembershipObserverCreds(a.auth, newIdentity())],
    [connectionEvictorCredsKey, await mintConnectionEvictorCreds(a.auth, newIdentity())],
  ] as const) await a.store.put(key(a.space, { injected: true }), creds);
  delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
  for (const until = Date.now() + 10_000; (await delivery.readiness()).state !== "ready" && Date.now() < until;) await deadline(100);
  const prepared = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "prepare"));
  const registered = await registerRemoteManagerAuthority({ space: a.space, server: fx.servers, owner, instanceId: state.instanceId, serveActor: prepared.actors.serve, prepareCreds: remote.materialCredential(prepared, "executor", state.identities.executor), tlsRequired: false, evict: async () => [] });
  const cluster = managerClusterArtifacts();
  const contractArtifacts = [cluster.document, cluster.manifest];
  const activated = await authority(remote.remoteManagerAuthorityRequest(state, "cli", "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
    ...(prepared.managerCapabilityAuthorizationVersion === 1 ? { managerCapabilityAuthorizationVersion: 1 } : {}),
  }));
  const serveClaims = decodeJwt(activated.credentials.serve!.jwt) as { nats?: { pub?: { allow?: string[] } } };
  const servedRows = serveClaims.nats?.pub?.allow;
  assert.ok(servedRows?.length);
  assert.ok(servedRows.every(row => !/\.ep(?:\.v1)?\.(?:one|inst|all)\.manager\./.test(row)), "endpoint-serve publishes no Manager requests");
  assert.ok(Number.isSafeInteger(registered.processEpoch) && registered.processEpoch >= 0);
  assert.equal(activated.owner, owner);
  const proof = remote.currentRegistrationProof(activated);
  const supervisorCreds = remote.materialCredential(prepared, "supervisor", state.identities.supervisor);
  const standing = remote.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call: authority });
  const managerRoot = join(fx.dir, "manager-root");
  mkdirSync(join(managerRoot, ".cotal", "agents"), { recursive: true });
  let markInventoryRequested!: () => void;
  let releaseInventory!: () => void;
  const inventoryRequested = new Promise<void>((resolve) => { markInventoryRequested = resolve; });
  const inventoryReleased = new Promise<void>((resolve) => { releaseInventory = resolve; });
  const attempts = new Map<string, NonNullable<import("@cotal-ai/core").RemoteRunAttemptRequest["attempt"]>>();
  const operatorKeys: string[] = [];
  const runHosting = remote.remoteRunHosting({ state, owner, registrationProof: proof, accountPublicKey: a.accountPublicKey, processEpoch: registered.processEpoch,
    requestRunAdmission: (request) => post<RemoteRunAdmissionResult>("/manager-service-authority", { idpToken, request }),
    requestRunAttempt: async request => {
      const result = await post<RemoteRunAttemptResult>("/manager-service-authority", { idpToken, request });
      if (request.attempt) attempts.set(request.attempt.runId, request.attempt);
      if (request.operator) operatorKeys.push(request.operator.id);
      return result;
    },
    requestRunCancel: (request) => post<RemoteRunCancelResult>("/manager-service-authority", { idpToken, request }),
    requestRunRevoke: (request) => post<RemoteRunRevokeResult>("/manager-service-authority", { idpToken, request }), call: authority });
  manager = new Manager({ space: a.space, servers: fx.servers, workspaceRoot: managerRoot, runtime: "u1-fixture", remoteAuthority: {
    ...standing, owner, actors: prepared.actors, instanceId: state.instanceId, lifecycleUid: state.lifecycleUid,
    identities: state.identities, supervisorCreds,
    executorCreds: remote.materialCredential(prepared, "executor", state.identities.executor),
    renewExecutor: async () => remote.materialCredential(await authority(remote.remoteManagerAuthorityRequest(state, "cli", "renew", { registrationProof: proof })), "executor", state.identities.executor),
    serveCreds: remote.materialCredential(activated, "serve", state.identities.serve),
    goalWriterCreds: remote.materialCredential(activated, "goalWriter", state.identities.goalWriter),
    sessionLedgerCreds: remote.materialCredential(activated, "sessionLedger", state.identities.sessionLedger),
    serveGrant: registered.serveGrant,
    mintSessionServing: async () => { throw new Error("this suite opens no terminal session"); },
    mintRetirementRequester: async ({ identity, target, opId, serveEpoch }) => remote.materialCredential(await authority(
      remote.remoteManagerAuthorityRequest(state, "cli", "retire", { registrationProof: remoteManagerRegistrationProof(owner, state), retirement: { id: identity.id, target, opId, serveEpoch } })), "retirementRequester", identity),
    prepareAgentRetirement: async ({ target, opId }) => {
      const request = remote.remoteManagedAgentPrepareRetirementRequest(state, "cli", proof, registered.processEpoch, target, opId);
      remote.remoteManagedAgentRetirementPrepared(await post("/manager-service-authority", { idpToken, request }), request);
    },
    validateRetainedAgent: async () => { throw new Error("this fresh manager retains no seat"); },
    scanGoalIndex: async () => {
      const request = remote.remoteManagerGoalIndexScanRequest(state, "cli", proof, registered.processEpoch);
      return remote.remoteManagerGoalIndexEntries(await post("/manager-service-authority", { idpToken, request }), request, owner);
    },
    authorizeAdmin: async (caller) => {
      const request = remote.remoteManagerAdminAuthorizationRequest(state, "cli", proof, registered.processEpoch, caller);
      return remote.remoteManagerAdminAuthorized(await post("/manager-service-authority", { idpToken, request }), request, owner);
    },
    agentBearerExchangeUrl: service.publicUrl!,
    enrollManagedAgent: async ({ target, spawn }) => {
      const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch, target, spawn);
      enrollments.set(target.actor, request);
      // A refusal reaches the Manager as `enrollRemoteManagedAgent` passes it on.
      const answer = await post<import("@cotal-ai/core").RemoteManagedAgentEnrollmentResult>("/manager-service-authority", { idpToken, request }).catch((error: Error & { status?: number }) => {
        throw error.status !== undefined && error.status < 500 && error.status !== 409 ? new EpEnvelopeError("permission-denied", error.message, undefined, "not-executed") : error;
      });
      const enrolled = remote.remoteManagedAgentEnrollmentMaterial(answer, request);
      if (target.actor === "attested") {
        const retried = remote.remoteManagedAgentEnrollmentMaterial(await post("/manager-service-authority", { idpToken, request }), request);
        assert.equal(retried.lifecycleUid, enrolled.lifecycleUid);
      }
      return enrolled;
    },
    runHosting: { ...runHosting, issueOperator: async (args) => {
      if (args.runId === undefined) {
        markInventoryRequested();
        await inventoryReleased;
      }
      return runHosting.issueOperator(args);
    } },
    ...(testGrant ? { readCurrentGrant: hostedManagerGrantReader({ state, actor: "cli", owner, registrationProof: proof,
      accountPublicKey: a.accountPublicKey, request: request => post("/manager-service-authority", { idpToken, request }) }) } : {}),
  } });
  const ready = manager.start();
  void ready.catch(() => {});
  await cell(28, async () => {
    try {
      await Promise.race([Promise.all([inventoryRequested, ready]), deadline(15_000, undefined, { ref: false }).then(() => {
        throw new Error("signerless Manager did not become ready with inventory issuance held");
      })]);
    } finally { releaseInventory(); }
  });
  await ready;
  const call = async (d: Awaited<ReturnType<typeof dial>>, caller: EpCaller, command: string, args?: Record<string, unknown>, instanceId = state.instanceId): Promise<EndpointReply> => {
    const target = await resolveService(d.nc, a.space, "manager", caller, { instanceId, deadlineMs: 10000 });
    return (await invokeCommand(d.nc, a.space, target, command, args, { deadlineMs: 30000,
      ...(command !== "run-cancel" ? { currentEpoch: async () => 0 } : {}),
      ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) })).reply;
  };
  const placement = JSON.stringify({ endpoint: "manager", instanceId: state.instanceId });
  const renewRun = (runId: string) => {
    const { takeoverId, epoch, fencingToken, driverId, mediatorId } = attempts.get(runId)!;
    return authority({ ...remote.remoteManagerAuthorityRequest(state, "cli", "renewRunDriver", { registrationProof: proof }),
      accountPublicKey: a.accountPublicKey, processEpoch: registered.processEpoch,
      run: { runId, takeoverId, epoch, fencingToken, driverId, mediatorId, holder: `${state.identities.supervisor.id}.${takeoverId}` } });
  };
  const readyStatus = async (d: Awaited<ReturnType<typeof dial>>, caller: EpCaller, runId: string, wanted: string, stepKey?: string, instanceId = state.instanceId): Promise<RunStatusView> => {
    for (let n = 0; n < 100; n++) {
      const reply = await call(d, caller, "run-status", { runId }, instanceId);
      assert.ok(reply.ok, reply.error?.message);
      const view = reply.data as RunStatusView;
      if ((stepKey === undefined && view.status?.state === wanted) || view.journal.some((r) => r.kind === "step" && r.state === wanted && (stepKey === undefined || r.step === stepKey))) return view;
      if (view.status?.state === "failed") throw new Error(`the real run failed before reaching its requested step: ${view.status.failure?.message ?? "no recorded cause"}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`run never reached ${wanted}`);
  };
  const labelStarter = async (actor: string, channels: string[]) => {
    const creds = await mintCreds(a.auth, newIdentity(), "channel-writer");
    await seedChannelRegistry({ servers: fx.servers, space: a.space, tls: false, creds,
      file: { channels: Object.fromEntries(channels.map(channel => [channel, { description: "Workflow label fixture" }])) } });
    const grant = grantActor(a.stateDir, { owner, actor, scope: ["spawn", "run", "tags"], allowSubscribe: channels, allowPublish: [] });
    assert.ok(grant.lifecycleUid);
    const conn = await dial(actor);
    const caller = await issuedUserCaller(conn.nc, a.space, conn.nonce, { owner, actor, uid: grant.lifecycleUid });
    return { grant, conn, caller };
  };

  type LabelStarter = Pick<Awaited<ReturnType<typeof labelStarter>>, "caller" | "conn">;
  const labelSpawn = (actor: string, channel: string, retain = false) => {
    writeFileSync(join(managerRoot, ".cotal", "agents", `${actor}.md`),
      `---\nname: ${actor}\nagent: u1-fixture\ncapabilities: [tags]\nallowSubscribe: [${channel}]\nallowPublish: []\n---\n`);
    return `await spawn(${JSON.stringify(actor)}, { events: false${retain ? ', onFork: "adopt"' : ""} });`;
  };

  const withLabelRun = async ({ conn, caller }: LabelStarter, source: string,
    use: (runId: string, finish: () => Promise<void>) => Promise<void>) => {
    const started = await call(conn, caller, "run-start", { source });
    assert.ok(started.ok, started.error?.message);
    assert.ok(started.data && typeof started.data === "object" && "runId" in started.data && typeof started.data.runId === "string");
    const { runId } = started.data;
    let completed = false;
    const finish = async () => {
      const answer = await call(conn, caller, "run-answer", { runId, stepKey: "/checkpoint:finish#0", value: true });
      assert.ok(answer.ok, answer.error?.message);
      await readyStatus(conn, caller, runId, "completed");
      completed = true;
    };
    try { await use(runId, finish); }
    finally {
      const drive = drives.get(runId);
      // A released drive stops at its next effect, which a run parked at its checkpoint does not reach.
      // Only a completed run is waited for; the Manager's stop closes the others.
      if (completed) await drive?.done;
      else drive?.release("label authority fixture finished");
    }
  };

  const runHelperRow = (starter: IssuedCaller, actor: string, channel: string) => {
    const row = findManagedActor(a.stateDir, owner, actor);
    assert.ok(row?.lifecycleUid);
    assert.equal(row.parent, `${owner}.${starter.actor}`);
    assert.deepEqual(row.scope, ["tags"]);
    assert.deepEqual(row.allowSubscribe, [channel]);
    return { ...row, lifecycleUid: row.lifecycleUid };
  };

  const attestedRunHelper = (starter: IssuedCaller, actor: string, channel: string, runId: string) => {
    const row = runHelperRow(starter, actor, channel);
    const edge = row.originalDelegation;
    assert.ok(edge && edge.occurrence.kind === "run-admission");
    assert.equal(edge.occurrence.runId, runId);
    assert.equal(edge.parent.lifecycleUid, starter.uid);
    assert.equal(edge.parent.generation, starter.generation);
    assert.equal(edge.parent.grantOccurrence, captureGrantOccurrence(a.stateDir, starter)?.grantOccurrence);
    return row;
  };

  const checkTagsWithdrawal = async (session: LabelSession, person: Awaited<ReturnType<typeof labelStarter>>,
    channel: string, stored: StoredLabel) => {
    const { grant, caller } = person;
    const original = captureGrantOccurrence(a.stateDir, caller);
    assert.ok(original);
    let previous = original.grantOccurrence;
    for (const scope of [grant.scope.filter(capability => capability !== "tags"), grant.scope]) {
      const updated = grantActor(a.stateDir, { ...grant, scope, lifecycleUid: caller.uid });
      assert.equal(updated.lifecycleUid, caller.uid);
      assert.deepEqual(updated.scope, scope);
      const current = captureGrantOccurrence(a.stateDir, caller);
      assert.ok(current);
      assert.notEqual(current.grantOccurrence, previous);
      assert.notEqual(current.grantOccurrence, original.grantOccurrence);
      previous = current.grantOccurrence;
      await checkLabelRefusals(session, channel, "after-change", stored);
    }
  };
  const checkChannelHelpers = async (local: Manager) => {
    const starterName = "channel_starter";
    const cutChannel = "review", keptChannel = "general";
    const persona = (root: string, name: string, fields: string) => writeFileSync(join(root, ".cotal", "agents", `${name}.md`),
      `---\nname: ${name}\nagent: u1-fixture\n${fields}---\n`);
    persona(managerRoot, starterName, "capabilities: [spawn, run]\nallowSubscribe: [general, review]\nallowPublish: [general, review]\n");
    const started = await manager!.startAgent({ name: starterName, events: false }, `${owner}.cli`);
    assert.ok(started.ok, started.error);
    const row = findManagedActor(a.stateDir, owner, starterName)!;
    assert.equal(row.channelProfile, "service-checked");
    assert.equal(launches.get(starterName)?.userAuth?.channelProfile, "service-checked");
    const target = { owner, actor: starterName, lifecycleUid: row.lifecycleUid! };
    const token = readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, starterName, target.lifecycleUid).actorToken, "utf8");
    const peer = await dial(starterName, token);
    const caller = await issuedUserCaller(peer.nc, a.space, peer.nonce, { owner, actor: starterName, uid: target.lifecycleUid });
    const cut = await post<{ revision: number; grantId: string }>("/live-rights/edit", { idpToken, target, edit: {
      kind: "restrict", expectedRevision: 0, operationId: randomBytes(16).toString("hex"),
      rights: [{ kind: "channel", action: "read", channel: cutChannel }, { kind: "channel", action: "post", channel: cutChannel }],
    } });
    try {
      const current = await service!.liveRights!.current({ ...target, space: a.space });
      const callerAcl = { allowSubscribe: current.allowSubscribe, allowPublish: current.allowPublish };
      assert.deepEqual(callerAcl, { allowSubscribe: [keptChannel], allowPublish: [keptChannel] });
      for (const [mode, root] of [["local", localRoot], ["hosted", managerRoot]] as const) {
        const name = `${mode}_live_channels`;
        persona(root, name, "channelAccess: starter\n");
        const reply = mode === "local"
          ? await local.startAgent({ name, owner, events: false }, `${owner}.${starterName}`)
          : await call(peer, caller, "spawn", { name, events: false, callerAcl });
        assert.ok(reply.ok, JSON.stringify(reply.error));
        const helper = findManagedActor(a.stateDir, owner, name);
        assert.deepEqual(helper?.allowSubscribe, [keptChannel]);
        assert.deepEqual(helper?.allowPublish, [keptChannel]);
        const explicit = `${name}_explicit`;
        persona(root, explicit, "allowSubscribe: [review]\n");
        const refusal = mode === "local"
          ? await local.startAgent({ name: explicit, owner, events: false }, `${owner}.${starterName}`)
          : await call(peer, caller, "spawn", { name: explicit, events: false, callerAcl });
        assert.equal(refusal.ok, false);
        assert.equal(findManagedActor(a.stateDir, owner, explicit), undefined);
      }
    } finally {
      await post("/live-rights/edit", { idpToken, target, edit: { kind: "remove", grantId: cut.grantId, expectedRevision: cut.revision, operationId: randomBytes(16).toString("hex") } });
    }
  };
  let prepareOtherManagerAnswer: ((actor: string, actorToken: string, uid: string) => Promise<() => Promise<EndpointReply>>) | undefined;
  let otherManagerRoute: { instanceId: string; epoch: number } | undefined;
  await cell(39, async () => {
    const root = join(fx.dir, "second-manager-root");
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    const second = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "second-manager"), a.space);
    const offered = await authority(remote.remoteManagerAuthorityRequest(second, "cli", "prepare"));
    const bound = await registerRemoteManagerAuthority({ space: a.space, server: fx.servers, owner, instanceId: second.instanceId,
      serveActor: offered.actors.serve, prepareCreds: remote.materialCredential(offered, "executor", second.identities.executor), tlsRequired: false, evict: async () => [] });
    otherManagerRoute = { instanceId: second.instanceId, epoch: bound.processEpoch };
    const material = await authority(remote.remoteManagerAuthorityRequest(second, "cli", "activate", {
      registrationProof: remoteManagerRegistrationProof(owner, second, contractArtifacts), contractArtifacts,
      ...(offered.managerCapabilityAuthorizationVersion === 1 ? { managerCapabilityAuthorizationVersion: 1 } : {}),
    }));
    assert.equal(material.managerCapabilityAuthorizationVersion, testGrant ? 1 : undefined);
    const registrationProof = remote.currentRegistrationProof(material);
    const unused = async (): Promise<never> => { throw new Error("second Manager fixture opens no agent or terminal"); };
    const supervisorCreds = remote.materialCredential(offered, "supervisor", second.identities.supervisor);
    otherManager = new Manager({ space: a.space, servers: fx.servers, workspaceRoot: root, runtime: "u1-fixture", remoteAuthority: {
      ...remote.remoteStandingBundleRenewal({ state: second, owner, registrationProof, supervisorCreds, call: authority }),
      owner, actors: offered.actors, instanceId: second.instanceId, lifecycleUid: second.lifecycleUid, identities: second.identities, supervisorCreds,
      executorCreds: remote.materialCredential(offered, "executor", second.identities.executor),
      renewExecutor: async () => remote.materialCredential(await authority(remote.remoteManagerAuthorityRequest(second, "cli", "renew", { registrationProof })), "executor", second.identities.executor),
      serveCreds: remote.materialCredential(material, "serve", second.identities.serve), serveGrant: bound.serveGrant,
      goalWriterCreds: remote.materialCredential(material, "goalWriter", second.identities.goalWriter),
      sessionLedgerCreds: remote.materialCredential(material, "sessionLedger", second.identities.sessionLedger),
      mintSessionServing: unused, mintRetirementRequester: unused, prepareAgentRetirement: unused, validateRetainedAgent: unused,
      scanGoalIndex: async () => {
        const request = remote.remoteManagerGoalIndexScanRequest(second, "cli", registrationProof, bound.processEpoch);
        return remote.remoteManagerGoalIndexEntries(await post("/manager-service-authority", { idpToken, request }), request, owner);
      },
      authorizeAdmin: async caller => {
        const request = remote.remoteManagerAdminAuthorizationRequest(second, "cli", registrationProof, bound.processEpoch, caller);
        return remote.remoteManagerAdminAuthorized(await post("/manager-service-authority", { idpToken, request }), request, owner);
      },
      agentBearerExchangeUrl: service!.publicUrl!,
      enrollManagedAgent: async ({ target, spawn }) => {
        const request = remote.remoteManagedAgentEnrollmentRequest(second, "cli", registrationProof, bound.processEpoch, target, spawn);
        return remote.remoteManagedAgentEnrollmentMaterial(await post("/manager-service-authority", { idpToken, request }), request);
      },
      runHosting: remote.remoteRunHosting({ state: second, owner, registrationProof, accountPublicKey: a.accountPublicKey, processEpoch: bound.processEpoch,
        requestRunAdmission: request => post<RemoteRunAdmissionResult>("/manager-service-authority", { idpToken, request }),
        requestRunAttempt: request => post<RemoteRunAttemptResult>("/manager-service-authority", { idpToken, request }),
        requestRunRevoke: request => post<RemoteRunRevokeResult>("/manager-service-authority", { idpToken, request }), call: authority }),
      ...(testGrant ? { readCurrentGrant: hostedManagerGrantReader({ state: second, actor: "cli", owner, registrationProof,
        accountPublicKey: a.accountPublicKey, request: request => post("/manager-service-authority", { idpToken, request }) }) } : {}),
    } });
    await otherManager.start();
    prepareOtherManagerAnswer = async (actor, token, uid) => {
      const human = await dial("cli", undefined, mintLifecycleUid(), second.instanceId);
      const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
      const started = await call(human, humanCaller, "run-start", { source: 'await checkpoint("other", "Other Manager");' }, second.instanceId);
      assert.ok(started.ok, JSON.stringify(started));
      const { runId } = started.data as { runId: string };
      await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:other#0", second.instanceId);
      const seat = await dial(actor, token, mintLifecycleUid(), second.instanceId);
      const seatCaller = await issuedUserCaller(seat.nc, a.space, seat.nonce, { owner, actor, uid });
      const answer = { runId, stepKey: "/checkpoint:other#0", value: true };
      return async () => {
        const reply = await call(seat, seatCaller, "run-answer", answer, second.instanceId);
        if (!reply.ok) {
          const resolved = await call(human, humanCaller, "run-answer", answer, second.instanceId);
          assert.ok(resolved.ok, JSON.stringify(resolved));
        }
        await readyStatus(human, humanCaller, runId, "completed", undefined, second.instanceId);
        return reply;
      };
    };
    writeFileSync(join(root, ".cotal", "agents", "cross_host.md"), "---\nname: cross_host\nagent: u1-fixture\n---\n");
    const seat = await otherManager.startAgent({ name: "cross_host", events: false }, `${owner}.cli`);
    assert.ok(seat.ok, seat.error);
    let targetActor = "cross_host";
    let lifecycleUid = findManagedActor(a.stateDir, owner, targetActor)!.lifecycleUid!;
    const starterRow = grantActor(a.stateDir, { owner, actor: "cross_starter", scope: ["run"], allowPublish: [], allowSubscribe: [] });
    const human = await dial(starterRow.actor);
    const starter = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: starterRow.actor, uid: starterRow.lifecycleUid! });
    const started = await call(human, starter, "run-start", { source: 'await checkpoint("other", "Second Manager");' });
    assert.ok(started.ok, JSON.stringify(started));
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(human, starter, runId, "pending");
    const mediator = mediators.get(runId)!;
    const caller = runDriverCaller(runId, owner);
    const discovery = await resolveService(mediator.nc, a.space, "manager", caller, { deadlineMs: 10000 });
    const pinned = { mode: "inst" as const, instanceId: state.instanceId, epoch: registered.processEpoch };
    const onHost = (command: string, args: Record<string, unknown>) => epCall(mediator.nc, a.space, pinned, {
      endpoint: "manager", command, caller, args, contract: discovery.commands.get(command)!.contract,
    }, { deadlineMs: 10000 });
    const ask = (command: string) => invokeCommand(mediator.nc, a.space, discovery, command,
      command === "inspect" ? { name: targetActor } : command === "turn"
        ? { payload: "cross-Manager workflow grant fixture", deadlineAt: Date.now() + 30_000 } : { graceful: false },
      { deadlineMs: 10000, currentEpoch: async iid => iid === second.instanceId ? bound.processEpoch : registered.processEpoch,
        ...(command === "inspect" ? {} : { target: { mode: "owner" as const, owner, actor: targetActor, lifecycleUid } }) });
    const onSecond = async (command: string) => {
      for (let attempt = 0; attempt < 30; attempt++) {
        const answer = await ask(command);
        if (answer.responder.instanceId === second.instanceId) return answer.reply;
        assert.equal(answer.reply.ok, false, "the first Manager does not own the second Manager's seat");
      }
      throw new Error(`class request ${command} never reached the second Manager`);
    };
    const file = join(a.stateDir, "run-callers", `${caller.uid}.${caller.owner}.${caller.actor}.json`);
    const original = readFileSync(file, "utf8");
    const beforeCut = await onSecond("turn");
    assert.ok(beforeCut.ok, JSON.stringify(beforeCut));
    const narrowed = grantActor(a.stateDir, { ...starterRow, scope: ["spawn"] });
    assert.equal(narrowed.lifecycleUid, starterRow.lifecycleUid);
    assert.deepEqual(narrowed.scope, ["spawn"]);
    const afterCut = await onSecond("turn");
    assert.ok(afterCut.ok, JSON.stringify(afterCut));
    if (testGrant) {
      const { operation: _operation, ...coordinates } = remote.remoteManagerAuthorityRequest(second, "cli", "renew");
      const request = { ...coordinates, kind: "manager-capability-authorization",
        registrationProof, accountPublicKey: a.accountPublicKey, serveEpoch: bound.processEpoch,
        subject: epRequestSubject(a.space, { route: { mode: "one" }, endpoint: "manager", command: "inspect", caller, nonce: mintLifecycleUid() }) };
      assert.equal((await post<{ authority: string }>("/manager-service-authority", { idpToken, request })).authority, "run-driver");
      for (const wrong of [{ ...caller, uid: mintLifecycleUid() }, { ...caller, owner: `u_${"z".repeat(26)}` }]) {
        const subject = epRequestSubject(a.space, { route: { mode: "one" }, endpoint: "manager", command: "inspect", caller: wrong, nonce: mintLifecycleUid() });
        assert.equal((await post<{ decision: string }>("/manager-service-authority", { idpToken, request: { ...request, subject } })).decision, "denied");
      }
      try {
        writeFileSync(file, "unreadable workflow record");
        const unreadable = await onSecond("inspect");
        assert.equal(unreadable.error?.code, "unavailable");
        assert.equal(unreadable.error?.outcome, "not-executed");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(original), exp: 1 }));
        assert.equal((await onSecond("inspect")).error?.code, "permission-denied");
        const { placement: _placement, ...unplaced } = JSON.parse(original) as { placement: string; exp: number };
        const askedCwd = join(managerRoot, "not-created-by-resolve-cwd");
        for (const record of [unplaced, { ...unplaced, placement: second.instanceId }]) {
          writeFileSync(file, JSON.stringify(record));
          const refused = await onHost("resolve-cwd", { cwd: askedCwd });
          assert.equal(refused.reply.error?.code, "permission-denied");
          assert.equal(refused.reply.error?.outcome, "not-executed");
          assert.ok(!refused.reply.error?.message.includes(second.instanceId));
        }
      } finally { writeFileSync(file, original); }
      // Reproduce an unchanged mediator connection from before the writer was upgraded.
      rmSync(file);
      const missing = await onSecond("inspect");
      assert.equal(missing.error?.code, "permission-denied");
      assert.equal(missing.error?.outcome, "not-executed");
      assert.match(missing.error?.message ?? "", /no record for this run's credential yet; restart or update the Manager that hosts the run/);
      await renewRun(runId);
      assert.ok((await onSecond("inspect")).ok, "the same connection works once renewal records the run caller");
    }
    if (testGrant) {
      assert.equal(revokeActor(a.stateDir, owner, starterRow.actor), true);
      const renewed = await renewRun(runId);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).exp, renewed.credentials.runMediator!.exp);
      const spawn = await onHost("spawn", { name: "no_starter_helper", agent: "u1-fixture", persona: { prompt: "Fixture helper." }, events: false, runId });
      assert.match(spawn.reply.error?.message ?? "", /starter lifecycle is no longer active/);
      assert.equal(findManagedActor(a.stateDir, owner, "no_starter_helper"), undefined);
      assert.ok((await onHost("resolve-cwd", { cwd: managerRoot })).reply.ok);
    }
    const turned = await onSecond("turn");
    const inspected = await onSecond("inspect");
    const stopped = await onSecond("despawn");
    console.log(`same-owner seat started outside the run, check=${testGrant}: turn=${turned.ok ? "accepted" : `${turned.error?.code}: ${turned.error?.message}`}; inspect=${inspected.ok ? "accepted" : `${inspected.error?.code}: ${inspected.error?.message}`}; despawn=${stopped.ok ? "accepted" : `${stopped.error?.code}: ${stopped.error?.message}`}`);
    assert.ok(turned.ok, JSON.stringify(turned));
    assert.ok(inspected.ok, JSON.stringify(inspected));
    assert.ok(stopped.ok || stopped.error?.message.includes("second Manager fixture"), JSON.stringify(stopped));
    if (testGrant) {
      targetActor = "cross_host_remaining";
      writeFileSync(join(root, ".cotal", "agents", `${targetActor}.md`), `---\nname: ${targetActor}\nagent: u1-fixture\n---\n`);
      const remainingSeat = await otherManager.startAgent({ name: targetActor, events: false }, `${owner}.cli`);
      assert.ok(remainingSeat.ok, remainingSeat.error);
      lifecycleUid = findManagedActor(a.stateDir, owner, targetActor)!.lifecycleUid!;
      await runHosting.revokeRun({ runId, reason: "cross-Manager record test" });
      assert.ok(JSON.parse(readFileSync(file, "utf8")).revokedUntil > Math.floor(Date.now() / 1000));
      await assert.rejects(renewRun(runId), /revoked/);
      for (const command of ["inspect", "turn", "despawn"])
        assert.equal((await onSecond(command)).error?.code, "permission-denied", command);
      const afterMarker = await onHost("spawn", { name: "revoked_run_helper", agent: "u1-fixture", events: false, runId });
      assert.equal(afterMarker.reply.error?.code, "permission-denied");
    } else assert.ok((await call(human, starter, "run-answer", { runId, stepKey: "/checkpoint:other#0", value: true })).ok);
  });
  await cell(40, async () => {
    await putSpaceAuth(a.store, a.auth);
    recordMesh({ space: a.space, server: fx.servers, root: localRoot, mode: "user", ts: new Date().toISOString(),
      userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: origin } } });
    saveAuthServiceInfo(a.stateDir, { url: service!.url, cap: service!.cap, pid: process.pid });
    mkdirSync(join(localRoot, ".cotal", "agents"), { recursive: true });
    writeFileSync(join(localRoot, ".cotal", "agents", "cross_local.md"), "---\nname: cross_local\nagent: u1-fixture\n---\n");
    localManager = new Manager({ space: a.space, servers: fx.servers, workspaceRoot: localRoot, runtime: "u1-fixture", secretStore: a.store });
    await localManager.start();
    const registration = localManager.localServiceObservation()!.registration;
    const seat = await localManager.startAgent({ name: "cross_local", owner, events: false }, `${owner}.cli`);
    assert.ok(seat.ok, seat.error);
    const lifecycleUid = findManagedActor(a.stateDir, owner, "cross_local")!.lifecycleUid!;
    const human = await dial("cli");
    const starter = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const started = await call(human, starter, "run-start", { source: 'await checkpoint("local", "Local Manager");' });
    assert.ok(started.ok, JSON.stringify(started));
    const { runId } = started.data as { runId: string };
    await readyStatus(human, starter, runId, "pending");
    const { nc } = mediators.get(runId)!;
    const caller = runDriverCaller(runId, owner);
    const discovery = await resolveService(nc, a.space, "manager", caller, { deadlineMs: 10000 });
    const currentEpoch = (id: string) => {
      if (id === state.instanceId) return registered.processEpoch;
      if (id === registration.instanceId) return registration.epoch;
      return otherManagerRoute?.instanceId === id ? otherManagerRoute.epoch : -1;
    };
    for (const command of ["inspect", "turn", "despawn"]) {
      const targeted = command !== "inspect";
      const args = command === "inspect" ? { name: "cross_local" } : command === "turn"
        ? { payload: "local workflow caller fixture", deadlineAt: Date.now() + 30_000 } : { graceful: false };
      let accepted = false;
      for (let attempt = 0; attempt < 30 && !accepted; attempt++) {
        const answer = await invokeCommand(nc, a.space, discovery, command, args, { currentEpoch,
          ...(targeted ? { target: { mode: "owner", owner, actor: "cross_local", lifecycleUid } } : {}) });
        if (answer.responder.instanceId !== registration.instanceId) continue;
        assert.ok(answer.reply.ok, JSON.stringify(answer.reply));
        accepted = true;
      }
      assert.ok(accepted, `${command} never reached the local Manager`);
    }
    assert.ok((await call(human, starter, "run-answer", { runId, stepKey: "/checkpoint:local#0", value: true })).ok);
  });
  await cell(46, async () => {
    assert.ok(localManager);
    await checkChannelHelpers(localManager);
  });
  await localManager?.stop();
  localManager = undefined;
  if (testGrant) await cell(41, async () => {
    const actor = "retired_starter";
    writeFileSync(join(managerRoot, ".cotal", "agents", `${actor}.md`), `---\nname: ${actor}\nagent: u1-fixture\ncapabilities: [run]\n---\n`);
    const seat = await manager!.startAgent({ name: actor, events: false }, `${owner}.cli`);
    assert.ok(seat.ok, seat.error);
    const uid = findManagedActor(a.stateDir, owner, actor)!.lifecycleUid!;
    const actorToken = readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, actor, uid).actorToken, "utf8");
    const peer = await dial(actor, actorToken);
    const starter = await issuedUserCaller(peer.nc, a.space, peer.nonce, { owner, actor, uid });
    const started = await call(peer, starter, "run-start", { source: 'await checkpoint("retired", "Removed starter");' });
    assert.ok(started.ok, JSON.stringify(started));
    const { runId } = started.data as { runId: string };
    await readyStatus(peer, starter, runId, "pending");
    assert.equal(revokeManagedActor(a.stateDir, owner, actor), true);
    assert.equal(JSON.parse(readFileSync(join(a.stateDir, "managed-revocations", `${uid}.json`), "utf8")).lifecycleUid, uid);
    assert.ok((await renewRun(runId)).credentials.runMediator);
    const { nc } = mediators.get(runId)!;
    const caller = runDriverCaller(runId, owner);
    const discovery = await resolveService(nc, a.space, "manager", caller, { deadlineMs: 10000 });
    const spawn = await epCall(nc, a.space, { mode: "inst", instanceId: state.instanceId, epoch: registered.processEpoch }, {
      endpoint: "manager", command: "spawn", caller, contract: discovery.commands.get("spawn")!.contract,
      args: { name: "retired_starter_helper", agent: "u1-fixture", persona: { prompt: "Fixture helper." }, events: false, runId },
    }, { deadlineMs: 10000 });
    assert.match(spawn.reply.error?.message ?? "", /starter lifecycle is no longer active/);
    assert.equal(findManagedActor(a.stateDir, owner, "retired_starter_helper"), undefined);
    await runHosting.revokeRun({ runId, reason: "removed starter fixture" });
  });
  const workflow = async (d: Awaited<ReturnType<typeof dial>>, caller: EpCaller) => {
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("approve", "Continue?"); await checkpoint("finish", "Finish?"); log("done");' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    const waiting = await readyStatus(d, caller, runId, "pending");
    const step = waiting.journal.find((r) => r.kind === "step" && r.state === "pending");
    assert.ok(step && step.kind === "step");
    const drive = drives.get(runId);
    assert.ok(drive);
    drive.release("native resume fixture releases the first attempt");
    const answer = await call(d, caller, "run-answer", { runId, stepKey: step.step, value: true });
    assert.ok(answer.ok, answer.error?.message);
    assert.equal((await drive.done).status, "released");
    await readyStatus(d, caller, runId, "released");
    const resumed = await call(d, caller, "run-resume", { runId });
    assert.ok(resumed.ok, resumed.error?.message);
    await readyStatus(d, caller, runId, "pending", "/checkpoint:finish#0");
    const finished = await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:finish#0", value: true });
    assert.ok(finished.ok, finished.error?.message);
    await readyStatus(d, caller, runId, "completed");
    return runId;
  };
  writeFileSync(join(managerRoot, ".cotal", "agents", "runner.md"), "---\nname: runner\nagent: u1-fixture\ncapabilities: [spawn, run]\n---\n");
  writeFileSync(join(managerRoot, ".cotal", "agents", "baseline.md"), "---\nname: baseline\nagent: u1-fixture\ncapabilities: []\n---\n");
  const startedRunner = await manager.startAgent({ name: "runner", events: false }, `${owner}.cli`);
  assert.ok(startedRunner.ok, startedRunner.error);
  const runnerRow = findManagedActor(a.stateDir, owner, "runner")!;
  assert.deepEqual(runnerRow.scope, ["spawn", "run"]);
  assert.equal(runnerRow.parent, `${owner}.cli`);
  const uid = runnerRow.lifecycleUid!;
  const grant = { actorToken: readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "runner", uid).actorToken, "utf8") };
  await cell(55, async () => {
    const reader = grantActor(a.stateDir, { owner, actor: "session_reader", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
    assert.ok(reader.lifecycleUid);
    const conn = await dial("session_reader");
    const person = await issuedUserCaller(conn.nc, a.space, conn.nonce, { owner, actor: "session_reader", uid: reader.lifecycleUid });
    const surface = await resolveService(conn.nc, a.space, "manager", person, { instanceId: state.instanceId, deadlineMs: 10000 });
    const ask = async () => (await invokeCommand(conn.nc, a.space, surface, "agent-session", {}, { deadlineMs: 30000, currentEpoch: async () => 0,
      target: { mode: "owner", owner, actor: "runner", lifecycleUid: uid } })).reply;
    const allowed = await ask();
    assert.ok(allowed.ok, JSON.stringify(allowed));
    assert.deepEqual(allowed.data, { name: "runner", lifecycleUid: uid });
    assert.equal(revokeActor(a.stateDir, owner, "session_reader"), true);
    const refused = await ask();
    assert.deepEqual({ ok: refused.ok, code: refused.error?.code, outcome: refused.error?.outcome, data: refused.data },
      { ok: false, code: "permission-denied", outcome: "not-executed", data: undefined });
  });
  let d: Awaited<ReturnType<typeof dial>> | undefined;
  let caller: import("@cotal-ai/core").IssuedCaller | undefined;
  await cell(0, async () => {
    d = await dial("runner", grant.actorToken);
    const expected: EpCaller = { owner, actor: "runner", uid };
    caller = await issuedUserCaller(d.nc, a.space, d.nonce, expected);
    assert.match(caller.generation, /^[0-9a-f]{32}$/);
    assert.deepEqual({ owner: caller.owner, actor: caller.actor, uid: caller.uid }, expected);
  });
  await cell(1, async () => {
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const ordinary = await call(human, humanCaller, "spawn", { name: "attested", agent: "u1-fixture", events: false,
      persona: { prompt: "Bound helper", allowSubscribe: ["general"], allowPublish: ["general"] } });
    assert.ok(ordinary.ok, ordinary.error?.message);
    const edge = findManagedActor(a.stateDir, owner, "attested")?.originalDelegation;
    assert.equal(edge?.parent.lifecycleUid, humanCaller.uid);
    assert.deepEqual(edge?.ceiling.allowPublish, ["general"]);
    assert.equal(edge?.occurrence.kind, "issued-spawn");
    await workflow(human, humanCaller);
    writeFileSync(join(managerRoot, ".cotal", "agents", "attestedrun.md"),
      "---\nname: attestedrun\nagent: u1-fixture\nallowPublish: [general]\n---\n");
    const started = await call(human, humanCaller, "run-start", { source: `await spawn("attestedrun", { events: false, placement: ${placement} }); await checkpoint("child", "Child ready?");` });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:child#0");
    const runEdge = findManagedActor(a.stateDir, owner, "attestedrun")?.originalDelegation;
    assert.equal(runEdge?.parent.lifecycleUid, humanCaller.uid);
    assert.equal(runEdge?.occurrence.kind, "run-admission");
    assert.ok((await call(human, humanCaller, "run-answer", { runId, stepKey: "/checkpoint:child#0", value: true })).ok);
    await readyStatus(human, humanCaller, runId, "completed");
    // The plane recorded each key it signed for this Manager's runs before it answered (SPEC 13.1).
    const { driverId, mediatorId } = attempts.get(runId)!, bucket = epAuthBucket(a.space);
    const reader = await openAuthorityClient({ server: fx.servers, space: a.space, log: console.error,
      dataAccount: { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed! }, label: "smoke:manager-key-reader",
      grants: id => ({ publish: [`$JS.API.STREAM.MSG.GET.KV_${bucket}`], subscribe: [`_INBOX_${id}.>`] }) });
    try {
      const prefix = `${MANAGER_KEY_PREFIX}${state.instanceId}.`;
      const recorded = new Map((await walkKvLatest(await new Kvm(reader.nc).open(bucket, { allow_direct: false }), `${prefix}*`))
        .map(entry => [entry.key.slice(prefix.length), parseManagerKeyRow(entry)]));
      assert.ok(operatorKeys.length > 0);
      for (const key of [driverId, mediatorId, ...operatorKeys]) assert.equal(parsePrincipalKey(recorded.get(key)?.principal ?? "")?.owner, owner, key);
    } finally { await reader.close(); }
  });
  // The person's `cli` (explicit `tags` and read of every channel) asks the real Manager to spawn a child with `tags` and
  // read of one channel. The child exchanges its own secret and calls `label-add` on that channel with its own credential.
  // The row's edge is read from the ledger, the reply is the Auth label service's, and the stored record is read from the
  // broker's label stream: it must name the child as an agent, not the starter.
  await cell(29, async () => {
    const actor = "attested_labels";
    await seedChannelRegistry({ servers: fx.servers, space: a.space, tls: false,
      creds: await mintCreds(a.auth, newIdentity(), "channel-writer"), file: { channels: { [actor]: { description: "Attested label fixture" } } } });
    const human = await dial("cli");
    const parent = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const spawned = await call(human, parent, "spawn", { name: actor, agent: "u1-fixture", events: false,
      persona: { prompt: "Check label authority", allowSubscribe: [actor], allowPublish: [], capabilities: ["tags"] } });
    assert.ok(spawned.ok, spawned.error?.message);
    const row = findManagedActor(a.stateDir, owner, actor);
    assert.ok(row?.lifecycleUid);
    assert.equal(row.originalDelegation?.parent.lifecycleUid, parent.uid);
    assert.equal(row.originalDelegation?.parent.generation, parent.generation);
    assert.equal(row.originalDelegation?.occurrence.kind, "issued-spawn");
    assert.deepEqual(row.scope, ["tags"]);
    const uid = row.lifecycleUid;
    await withLabelSession(managerRoot, actor, uid, ["label-add"], async session => {
      await addAndCheckLabel(session, actor, uid, parent.uid, actor, "attested");
    });
  });
  await cell(2, async () => {
    assert.ok(d && caller);
    const runId = await workflow(d, caller);
    const reader = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, newIdentity(), "run-mediator",
      { runMediator: { endpoint: "manager", runId, takeoverId: "a".repeat(16), instanceId: state.instanceId, epoch: 2 } }), tls: false }) });
    try {
      const admission = (await readRunAdmission(await jetstreamManager(reader), a.space, "manager", runId)).admission;
      assert.deepEqual(admission.caller, caller);
      assert.equal(admission.provenance.kind, "issued");
    } finally { await reader.close(); }
  });
  await cell(3, async () => {
    assert.ok(d && caller);
    await withIssuerSession({ servers: fx.servers, space: a.space, auth: a.auth, tls: false }, async (session) => {
      const ref = { space: a.space, ...caller! };
      const evidence = (await session.store.resolve(ref, async (source) => ledgerActorSourceIsLive(a.stateDir)(source))).evidence;
      const expected = permissionsFor("manager-caller", a.space, { owner, actor: "runner", connId: d!.nonce, lifecycleUid: uid },
        { capabilities: ["spawn", "run"], lifecycleUid: uid, managerInstanceId: state.instanceId, issued: { generation: caller!.generation, acceptedToken: connectionAcceptedToken(d!.nonce), listing: true } });
      assert.deepEqual(evidence.permissions, importNativeSubjectPermissions(expected));
      assert.ok(signed.has(d!.nonce), "passive witness must observe this connection's signed reply");
      const actual = signed.get(d!.nonce)!;
      assert.deepEqual(evidence.permissions, importNativeSubjectPermissions({ pub: actual.pub, sub: actual.sub }));
    });
  });
  await cell(4, async () => {
    const started = await manager!.startAgent({ name: "baseline", events: false }, `${owner}.cli`);
    assert.ok(started.ok, started.error);
    const baselineUid = findManagedActor(a.stateDir, owner, "baseline")!.lifecycleUid!;
    const actorToken = readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "baseline", baselineUid).actorToken, "utf8");
    const conn = await dial("baseline", actorToken);
    await assert.rejects(issuedUserCaller(conn.nc, a.space, conn.nonce, { owner, actor: "baseline", uid: baselineUid }), /Permissions Violation/);
    const target = await resolveService(conn.nc, a.space, "manager", { owner, actor: "baseline", uid: baselineUid }, { instanceId: state.instanceId });
    assert.equal(target.responder.instanceId, state.instanceId);
    await assert.rejects(call(conn, { owner, actor: "baseline", uid: baselineUid }, "run-start", { source: 'log("denied");' }),
      (error: Error & { code?: string }) => error.code === "permission-denied" && /REFUSED BY THE BROKER/.test(error.message));
  });
  await cell(8, async () => {
    assert.ok(d && caller);
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("outside", "Outside relay?");' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(d, caller, runId, "pending", "/checkpoint:outside#0");
    const row = findManagedActor(a.stateDir, owner, "baseline")!;
    const baseline = await dial("baseline", readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "baseline", row.lifecycleUid!).actorToken, "utf8"));
    const refused = await call(baseline, { owner, actor: "baseline", uid: row.lifecycleUid! }, "run-answer", { runId, stepKey: "/checkpoint:outside#0", value: true });
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, "permission-denied");
    assert.match(refused.error?.message ?? "", /baseline seat only for a pending ask or escalation/);
    const answer = await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:outside#0", value: true });
    assert.ok(answer.ok, answer.error?.message);
    await readyStatus(d, caller, runId, "completed");
    writeFileSync(join(managerRoot, ".cotal", "agents", "answerer.md"), "---\nname: answerer\nagent: u1-fixture\ncapabilities: [run]\n---\n");
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const addressed = await call(human, humanCaller, "run-start", {
      source: `const seat = await spawn("answerer", { events: false, placement: ${placement} }); await ask(seat, { name: "answer", schema: { estimate: "number" }, deadline: "2m" });`,
    });
    assert.ok(addressed.ok, addressed.error?.message);
    const askRun = (addressed.data as { runId: string }).runId;
    await readyStatus(human, humanCaller, askRun, "pending", "/ask:answer#0");
    const answerer = findManagedActor(a.stateDir, owner, "answerer")!;
    const uid = answerer.lifecycleUid!;
    const token = readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "answerer", uid).actorToken, "utf8");
    const open = await dial("answerer", token);
    const answeredAs = await issuedUserCaller(open.nc, a.space, open.nonce, { owner, actor: "answerer", uid });
    assert.ok(prepareOtherManagerAnswer);
    const answerOtherManager = await prepareOtherManagerAnswer("answerer", token, uid);
    const cid = open.nc.info?.client_id;
    await post("/live-rights/edit", { idpToken, target: { owner, actor: "answerer", lifecycleUid: uid }, edit: {
      kind: "restrict", expectedRevision: 0, operationId: "8".repeat(32), rights: [{ kind: "capability", capability: "run" }],
    } });
    // The run ends once its ask is answered, and its end stops this seat. So the seat asks the other Manager first.
    const other = await answerOtherManager();
    assert.deepEqual([other.ok, other.error?.code, other.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(other));
    const accepted = await call(open, answeredAs, "run-answer", { runId: askRun, stepKey: "/ask:answer#0", value: { estimate: 4 } });
    assert.ok(accepted.ok, JSON.stringify(accepted));
    assert.equal(open.nc.info?.client_id, cid);
    await readyStatus(human, humanCaller, askRun, "completed");
  });
  // The runs below need one Manager, also after a red cell.
  await otherManager?.stop();
  otherManager = undefined;
  await cell(11, async () => {
    assert.ok(d && caller);
    writeFileSync(join(managerRoot, ".cotal", "agents", "owned.md"), "---\nname: owned\nagent: u1-fixture\ncapabilities: []\n---\n");
    const started = await call(d, caller, "run-start", { source: 'await spawn("owned", { events: false }); await checkpoint("owned", "Owner boundary?");' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(d, caller, runId, "pending", "/checkpoint:owned#0");
    const child = findManagedActor(a.stateDir, owner, "owned");
    assert.ok(child);
    assert.equal(child.owner, owner);
    const mediator = mediators.get(runId)!;
    const runCaller = runDriverCaller(runId, owner);
    const target = await resolveService(mediator.nc, a.space, "manager", runCaller);
    const spec = { apiVersion: "cotal-launch/v1", space: a.space, runId: "foreignlaunch", owner: `u_${"z".repeat(26)}`,
      agents: [{ name: "foreign", agent: "u1-fixture", hash: "fixture", capabilities: [], subscribe: [], allowSubscribe: [], allowPublish: [] }] };
    await assert.rejects(invokeCommand(mediator.nc, a.space, target, "launch", { runId: spec.runId, name: "foreign", spec }, { deadlineMs: 5000, currentEpoch: async () => 0 }),
      (error: Error) => /REFUSED BY THE BROKER/.test(error.message));
    assert.equal(findManagedActor(a.stateDir, spec.owner, "foreign"), undefined);
    drives.get(runId)!.release("owned spawn boundary fixture complete");
    assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:owned#0", value: true })).ok);
  });
  await cell(15, async () => {
    // The run's driver sent the spawn, and the host records the run's starter as the parent.
    assert.equal(findManagedActor(a.stateDir, owner, "owned")?.parent, `${owner}.runner`);
  });
  await cell(12, async () => {
    assert.ok(d && caller);
    const reply = await call(d, caller, "spawn", { name: "asked", agent: "u1-fixture", persona: { prompt: "A helper the runner asked for." }, events: false });
    assert.ok(reply.ok, reply.error?.message);
    assert.equal(findManagedActor(a.stateDir, owner, "asked")?.parent, `${owner}.runner`);
  });
  await cell(13, async () => {
    assert.ok(d && caller);
    const reply = await call(d, caller, "spawn", { name: "toowide", agent: "u1-fixture", persona: { prompt: "A helper wider than the runner.", allowPublish: ["secret"] }, events: false });
    assert.equal(reply.ok, false);
    assert.match(reply.error?.message ?? "", /would exceed its spawner's grant/);
    assert.match(reply.error?.message ?? "", /post \[secret\]/);
    assert.equal(findManagedActor(a.stateDir, owner, "toowide"), undefined);
  });
  await cell(14, async () => {
    assert.ok(caller);
    const served = epRequestSubject(a.space, { route: { mode: "inst", instanceId: state.instanceId }, endpoint: "manager", command: "spawn", caller, nonce: `forged${mintLifecycleUid()}` });
    const secret = newActorToken();
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "forged", tokenHash: secret.tokenHash, label: "forged", allowSubscribe: [] }, { served });
    await assert.rejects(post("/manager-service-authority", { idpToken, request }), /did not observe this spawn request/);
    assert.equal(findManagedActor(a.stateDir, owner, "forged"), undefined);
  });
  await cell(16, async () => {
    assert.ok(d && caller);
    writeFileSync(join(managerRoot, ".cotal", "agents", "late.md"), "---\nname: late\nagent: u1-fixture\ncapabilities: []\nallowPublish: [secret]\n---\n");
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("widen", "Widen the starter?"); await spawn("late", { events: false });' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(d, caller, runId, "pending", "/checkpoint:widen#0");
    const row = findManagedActor(a.stateDir, owner, "runner")!;
    const reader = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, newIdentity(), "run-mediator",
      { runMediator: { endpoint: "manager", runId, takeoverId: "a".repeat(16), instanceId: state.instanceId, epoch: 2 } }), tls: false }) });
    try {
      const admission = (await readRunAdmission(await jetstreamManager(reader), a.space, "manager", runId)).admission;
      assert.deepEqual(admission.delegation, { scope: row.scope, allowSubscribe: row.allowSubscribe, allowPublish: row.allowPublish });
    } finally { await reader.close(); }
    // The starter gains `secret` after the run began. The walk over its current row now passes, so
    // only the admission's frozen grant refuses the helper.
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, allowPublish: [...row.allowPublish, "secret"], tokenHash: row.tokenHash! });
    try {
      assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:widen#0", value: true })).ok);
      let view: RunStatusView | undefined;
      for (let n = 0; n < 100 && view?.status?.state !== "failed"; n++) {
        const reply = await call(d, caller, "run-status", { runId });
        assert.ok(reply.ok, reply.error?.message);
        view = reply.data as RunStatusView;
        if (view.status?.state !== "failed") await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(view?.status?.state, "failed");
      assert.match(JSON.stringify(view), /held when the run was admitted/);
      assert.equal(findManagedActor(a.stateDir, owner, "late"), undefined);
    } finally {
      grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, tokenHash: row.tokenHash! });
    }
  });
  // A host platform that writes its own grants asks the loopback verify door, which decides the
  // parent and the bound as the enrollment above does. Each observed request carries an empty body:
  // the manager refuses it, and the host still saw who sent it.
  const observeSpawn = async (nc: NatsConnection, from: EpCaller, nonce: string) => {
    const served = epRequestSubject(a.space, { route: { mode: "inst", instanceId: state.instanceId }, endpoint: "manager", command: "spawn", caller: from, nonce });
    nc.publish(served, new TextEncoder().encode("{}"));
    await nc.flush();
    return served;
  };
  const verify = (request: RemoteManagedAgentEnrollmentRequest) => post<{ parent?: string }>(VERIFY_ENROLLMENT_PATH, { owner, request });
  await cell(17, async () => {
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `verify${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "verified", tokenHash: newActorToken().tokenHash, label: "verified", allowSubscribe: [] }, { served });
    assert.equal((await verify(request)).parent, `${owner}.runner`);
    // The host platform retries the same request after a lost answer.
    assert.equal((await verify(request)).parent, `${owner}.runner`);
    const other = { ...request, requestId: `enroll${mintLifecycleUid()}`, target: { ...request.target, tokenHash: newActorToken().tokenHash } };
    await assert.rejects(verify(other), /taken by another enrollment/);
  });
  await cell(18, async () => {
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `verifywide${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "verifywide", tokenHash: newActorToken().tokenHash, label: "verifywide", allowSubscribe: [], allowPublish: ["secret"] }, { served });
    await assert.rejects(verify(request), (error: Error) => /would exceed its spawner's grant/.test(error.message) && /post \[secret\]/.test(error.message));
  });
  await cell(19, async () => {
    assert.ok(d && caller);
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("verifywiden", "Widen the starter?");' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(d, caller, runId, "pending", "/checkpoint:verifywiden#0");
    // The starter gains `secret` after the run began, so only the admission's frozen grant refuses.
    const row = findManagedActor(a.stateDir, owner, "runner")!;
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, allowPublish: [...row.allowPublish, "secret"], tokenHash: row.tokenHash! });
    try {
      const served = await observeSpawn(mediators.get(runId)!.nc, runDriverCaller(runId, owner), `verifyrun${mintLifecycleUid()}`);
      const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
        { actor: "verifyrun", tokenHash: newActorToken().tokenHash, label: "verifyrun", allowSubscribe: [], allowPublish: ["secret"] }, { served, runId });
      await assert.rejects(verify(request), /held when the run was admitted/);
    } finally {
      grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, tokenHash: row.tokenHash! });
    }
    assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:verifywiden#0", value: true })).ok);
    await readyStatus(d, caller, runId, "completed");
  });
  // The answer to a run's overreach is pinned whole, status included, on both doors that reach the run check: the verify door and enrollment.
  await cell(30, async () => {
    assert.ok(d && caller);
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("pinwiden", "Widen the starter?");' });
    assert.ok(started.ok, started.error?.message);
    const runId = (started.data as { runId: string }).runId;
    await readyStatus(d, caller, runId, "pending", "/checkpoint:pinwiden#0");
    const row = findManagedActor(a.stateDir, owner, "runner")!;
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, allowPublish: [...row.allowPublish, "secret"], tokenHash: row.tokenHash! });
    try {
      const refusal = new RegExp(`^HTTP 403: agent "(pinverify|pinenroll)" would exceed what run ${runId}'s starter "${owner}\\.runner" held when the run was admitted - a run hands on only that: post \\[secret\\] beyond \\[[^\\]]*\\] - start the run from a caller that holds these, or spawn the helper without them$`);
      for (const [actor, door] of [["pinverify", verify], ["pinenroll", (request: RemoteManagedAgentEnrollmentRequest) => post("/manager-service-authority", { idpToken, request })]] as const) {
        const served = await observeSpawn(mediators.get(runId)!.nc, runDriverCaller(runId, owner), `${actor}${mintLifecycleUid()}`);
        const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
          { actor, tokenHash: newActorToken().tokenHash, label: actor, allowSubscribe: [], allowPublish: ["secret"] }, { served, runId });
        const outcome = await door(request).then(() => "enrolled", (error: Error) => error.message);
        assert.match(outcome, refusal, `${actor}: ${outcome}`);
        assert.equal(findManagedActor(a.stateDir, owner, actor), undefined);
      }
    } finally {
      grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, tokenHash: row.tokenHash! });
    }
    assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:pinwiden#0", value: true })).ok);
    await readyStatus(d, caller, runId, "completed");
  });
  const filePersona = (name: string, list = "") => writeFileSync(join(managerRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: u1-fixture\n${list}---\n`);
  const hold = (row: NonNullable<ReturnType<typeof findManagedActor>>, scope: string[]) => grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, scope, tokenHash: row.tokenHash! });
  await cell(31, async () => {
    assert.ok(d && caller);
    for (const name of ["files_all", "files_read", "files_none"]) filePersona(name);
    const row = findManagedActor(a.stateDir, owner, "runner")!, held = (name: string) => findManagedActor(a.stateDir, owner, name)?.scope;
    hold(row, [...row.scope, "artifacts"]);
    try {
      const started = await call(d, caller, "run-start", { source: 'await spawn("files_all", { events: false }); await checkpoint("narrow", "Only opening files?"); await spawn("files_read", { events: false }); await checkpoint("lose", "No files?"); await spawn("files_none", { events: false }); await checkpoint("end", "Done?");' });
      assert.ok(started.ok, started.error?.message);
      const runId = (started.data as { runId: string }).runId;
      // The admission keeps `artifacts` throughout. Only the starter's current row changes.
      for (const [step, scope] of [["narrow", [...row.scope, "artifacts-read"]], ["lose", row.scope]] as const) {
        await readyStatus(d, caller, runId, "pending", `/checkpoint:${step}#0`);
        hold(row, [...scope]);
        assert.ok((await call(d, caller, "run-answer", { runId, stepKey: `/checkpoint:${step}#0`, value: true })).ok);
      }
      // A finished run ends its helpers, so their rows are read before.
      await readyStatus(d, caller, runId, "pending", "/checkpoint:end#0");
      assert.deepEqual([held("files_all"), held("files_read"), held("files_none")], [["artifacts"], ["artifacts-read"], []]);
      assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:end#0", value: true })).ok);
      await readyStatus(d, caller, runId, "completed");
    } finally { hold(row, row.scope); }
  });
  await cell(32, async () => {
    filePersona("leaver", "capabilities: [spawn, run, artifacts]\n");
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const leaver = await manager!.startAgent({ name: "leaver", events: false }, `${owner}.cli`);
    assert.ok(leaver.ok, leaver.error);
    const row = findManagedActor(a.stateDir, owner, "leaver")!;
    const dialed = await dial("leaver", readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "leaver", row.lifecycleUid!).actorToken, "utf8"));
    const starter = await issuedUserCaller(dialed.nc, a.space, dialed.nonce, { owner, actor: "leaver", uid: row.lifecycleUid! });
    for (const [name, lose, refusal] of [["files_stripped", () => hold(row, ["tags"]), "may not start agents now"], ["files_revoked", () => revokeManagedActor(a.stateDir, owner, "leaver"), ""]] as const) {
      filePersona(name);
      hold(row, row.scope);
      const started = await call(dialed, starter, "run-start", { source: `await checkpoint("lose", "Take it away?"); await spawn("${name}", { events: false });` });
      assert.ok(started.ok, started.error?.message);
      const runId = (started.data as { runId: string }).runId;
      await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:lose#0");
      lose();
      assert.ok((await call(human, humanCaller, "run-answer", { runId, stepKey: "/checkpoint:lose#0", value: true })).ok);
      await assert.rejects(readyStatus(human, humanCaller, runId, "completed"), new RegExp(`the real run failed.*spawn\\(${name}\\) was refused.*${refusal}`));
      assert.equal(findManagedActor(a.stateDir, owner, name), undefined);
    }
  });
  await cell(33, async () => {
    const agents = join(managerRoot, ".cotal", "agents");
    writeFileSync(join(agents, "starting.md"), "---\nname: starting\nagent: u1-fixture\ncapabilities: [run]\n---\n");
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const launched = await manager!.startAgent({ name: "starting", events: false }, `${owner}.cli`);
    assert.ok(launched.ok, launched.error);
    const agent = findManagedActor(a.stateDir, owner, "starting")!;
    const person = grantActor(a.stateDir, { owner, actor: "startingperson", scope: ["run"], allowSubscribe: [], allowPublish: [] });
    // Both hold `run` alone, which carries the right to start an agent.
    for (const [row, token, hold] of [
      [agent, readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, "starting", agent.lifecycleUid!).actorToken, "utf8"),
        (scope: string[]) => grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...agent, scope, tokenHash: agent.tokenHash! })],
      [person, undefined, (scope: string[]) => grantActor(a.stateDir, { ...person, scope })],
    ] as const) {
      const dialed = await dial(row.actor, token);
      const starter = await issuedUserCaller(dialed.nc, a.space, dialed.nonce, { owner, actor: row.actor, uid: row.lifecycleUid! });
      const [first, second] = [`${row.actor}_first`, `${row.actor}_second`];
      for (const name of [first, second]) writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\nagent: u1-fixture\n---\n`);
      const started = await call(dialed, starter, "run-start", { source: `await spawn("${first}", { events: false }); await checkpoint("cut", "Go on?"); await spawn("${second}", { events: false });` });
      assert.ok(started.ok, started.error?.message);
      const runId = (started.data as { runId: string }).runId;
      await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:cut#0");
      assert.equal(findManagedActor(a.stateDir, owner, first)?.parent, `${owner}.${row.actor}`);
      const served = await observeSpawn(mediators.get(runId)!.nc, runDriverCaller(runId, owner), `doorcut${mintLifecycleUid()}`);
      const ask = () => verify(remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch, next, { served, runId }));
      const next = { actor: second, tokenHash: newActorToken().tokenHash, label: second, allowSubscribe: [] };
      for (const scope of [["run"], ["spawn"], ...(row === person ? [["admin"]] : [])]) {
        hold(scope);
        assert.equal((await ask()).parent, `${owner}.${row.actor}`, `a starter that holds ${scope} may start a helper`);
      }
      hold(["tags"]);
      // The host platform asks again for the helper that runs: neither door takes that for a further one.
      const again = enrollments.get(first)!, standing = findManagedActor(a.stateDir, owner, first)!;
      assert.equal((await verify(again)).parent, `${owner}.${row.actor}`);
      const enroll = async () => remote.remoteManagedAgentEnrollmentMaterial(await post("/manager-service-authority", { idpToken, request: again }), again).lifecycleUid;
      // `cotal actor grant` replaced the person's grant, and an attested helper is bound to the grant it was started under.
      if (row === person) await assert.rejects(enroll(), /^Error: HTTP 403: Managed parent delegation no longer names the original parent grant\.$/);
      else assert.equal(await enroll(), standing.lifecycleUid);
      const refusal = `run ${runId}'s starter "${owner}\\.${row.actor}" may not start agents now, so this start is refused - its scope \\[tags\\] holds none of \`spawn\`, \`run\` and \`admin\``;
      await assert.rejects(ask(), new RegExp(`^Error: HTTP 403: ${refusal}`));
      assert.ok((await call(human, humanCaller, "run-answer", { runId, stepKey: "/checkpoint:cut#0", value: true })).ok);
      await assert.rejects(readyStatus(human, humanCaller, runId, "completed"),
        new RegExp(`the real run failed.*spawn\\(${second}\\) was refused.*${refusal}`));
      assert.equal(findManagedActor(a.stateDir, owner, second), undefined);
      // The host kept the first helper enrolled. The run did not catch the refusal, so it failed, and that ends its helpers.
      for (const until = Date.now() + 30_000; findManagedActor(a.stateDir, owner, first) !== undefined && Date.now() < until;) await deadline(100);
      assert.equal(findManagedActor(a.stateDir, owner, first), undefined, "a failed run ends the helper it started before");
      if (row !== person) continue;
      revokeActor(a.stateDir, owner, row.actor);
      await assert.rejects(ask(), (error: Error & { status?: number }) => error.status === 403 &&
        error.message === `HTTP 403: run ${runId}'s starter lifecycle is no longer active; no helper was enrolled`);
      assert.equal(findManagedActor(a.stateDir, owner, second), undefined);
    }
  });
  await cell(20, async () => {
    assert.ok(d && caller);
    // The same digest under another actor is another helper, so the observation it took refuses it.
    const served = await observeSpawn(d.nc, caller, `oneactor${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "oneactor", tokenHash: newActorToken().tokenHash, label: "oneactor", allowSubscribe: [] }, { served });
    assert.equal((await verify(request)).parent, `${owner}.runner`);
    const renamed = { ...request, requestId: `enroll${mintLifecycleUid()}`, target: { ...request.target, actor: "oneactor2", label: "oneactor2" } };
    await assert.rejects(verify(renamed), /taken by another enrollment/);
  });
  await cell(21, async () => {
    assert.ok(d && caller);
    const servedRow = await observeSpawn(d.nc, caller, `onerow${mintLifecycleUid()}`);
    const { tokenHash } = newActorToken();
    const enroll = (actor: string) => post("/manager-service-authority", { idpToken, request: remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof,
      registered.processEpoch, { actor, tokenHash, label: actor, allowSubscribe: [] }, { served: servedRow }) });
    await enroll("onerow");
    assert.equal(findManagedActor(a.stateDir, owner, "onerow")?.parent, `${owner}.runner`);
    await assert.rejects(enroll("onerow2"), /taken by another enrollment/);
    assert.equal(findManagedActor(a.stateDir, owner, "onerow2"), undefined);
  });
  await cell(22, async () => {
    assert.ok(d && caller);
    // An inline persona names no harness, so the manager's default stands in for the fixture's pin.
    process.env.COTAL_DEFAULT_AGENT = "u1-fixture";
    try {
      const started = await call(d, caller, "run-start", { source: 'await spawn({ name: "runsaved", prompt: "A helper a run saved.", save: true }, { events: false }); await spawn("runsaved", { events: false }); await checkpoint("saved", "Saved?");' });
      assert.ok(started.ok, started.error?.message);
      const runId = (started.data as { runId: string }).runId;
      await readyStatus(d, caller, runId, "pending", "/checkpoint:saved#0");
      assert.match(readFileSync(join(managerRoot, ".cotal", "agents", "runsaved.md"), "utf8"), new RegExp(`^owner: ${owner}\\.runner$`, "m"));
      // While the run's helpers still hold the name, so the starter's helper is numbered beside them
      // rather than waiting on their retirement.
      const reply = await call(d, caller, "spawn", { name: "runsaved", agent: "u1-fixture", events: false });
      assert.ok(reply.ok, reply.error?.message);
      assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:saved#0", value: true })).ok);
      await readyStatus(d, caller, runId, "completed");
    } finally {
      delete process.env.COTAL_DEFAULT_AGENT;
    }
  });
  // A subscribe set with no read list reads that set, so it is measured as the helper's read.
  await cell(24, async () => {
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `subwide${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "subwide", tokenHash: newActorToken().tokenHash, label: "subwide", subscribe: ["secret"] }, { served });
    await assert.rejects(post("/manager-service-authority", { idpToken, request }),
      (error: Error) => /would exceed its spawner's grant/.test(error.message) && /read \[secret\]/.test(error.message));
    assert.equal(findManagedActor(a.stateDir, owner, "subwide"), undefined);
  });
  await cell(25, async () => {
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `verifysub${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "verifysub", tokenHash: newActorToken().tokenHash, label: "verifysub", subscribe: ["secret"], allowSubscribe: [] }, { served });
    await assert.rejects(verify(request), (error: Error) => /would exceed its spawner's grant/.test(error.message) && /read \[secret\]/.test(error.message));
  });
  // A retry provisions the read it resolves to. A grant an older host wrote for a target that named
  // only a subscribe set records no read, so a retry naming that set is refused.
  await cell(26, async () => {
    assert.ok(caller);
    const secret = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(a.stateDir, { custody: { kind: "remote-manager", instanceId: state.instanceId }, owner, actor: "legacyread", scope: [],
      allowSubscribe: [], allowPublish: [], parent: `${owner}.runner`, lifecycleUid, tokenHash: secret.tokenHash });
    const served = epRequestSubject(a.space, { route: { mode: "inst", instanceId: state.instanceId }, endpoint: "manager", command: "spawn", caller, nonce: `legacyread${mintLifecycleUid()}` });
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "legacyread", tokenHash: secret.tokenHash, label: "legacyread", subscribe: ["secret"] }, { served });
    const outcome = await post("/manager-service-authority", { idpToken, request }).then(() => "enrolled", (error: Error) => error.message);
    assert.match(outcome, /to read \[\], and this retry reads \[secret\]/);
    assert.match(outcome, /enroll it again/);
    assert.deepEqual(findManagedActor(a.stateDir, owner, "legacyread")?.allowSubscribe, []);
  });
  // A grant this host wrote for a no-read helper records no read either.
  await cell(27, async () => {
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `noread${mintLifecycleUid()}`);
    const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor: "noread", tokenHash: newActorToken().tokenHash, label: "noread", allowSubscribe: [] }, { served });
    await post("/manager-service-authority", { idpToken, request });
    assert.deepEqual(findManagedActor(a.stateDir, owner, "noread")?.allowSubscribe, []);
    const retry = { ...request, target: { ...request.target, subscribe: ["secret"] } };
    const outcome = await post("/manager-service-authority", { idpToken, request: retry }).then(() => "enrolled", (error: Error) => error.message);
    assert.match(outcome, /to read \[\], and this retry reads \[secret\]/);
    assert.match(outcome, /enroll it again/);
  });
  await cell(55, async () => {
    assert.ok(d && caller);
    const actor = "checked_retry";
    const attempt = async (secret: ReturnType<typeof newActorToken>) => {
      const served = await observeSpawn(d!.nc, caller!, `checked${mintLifecycleUid()}`);
      const request = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
        { actor, tokenHash: secret.tokenHash, allowSubscribe: [] }, { served });
      return async () => remote.remoteManagedAgentEnrollmentMaterial(await post("/manager-service-authority", { idpToken, request }), request);
    };
    const exchange = (actorToken: string) => post<{ token: string; channelProfile?: string }>("/exchange", { owner, actor, actorToken });
    const failed = newActorToken();
    const firstAttempt = await attempt(failed);
    loseChannelReadinessAfterChoice = true;
    try {
      await assert.rejects(firstAttempt, /service-checked channel service is not ready/);
      await assert.rejects(exchange(failed.actorToken));
    } finally { checkedChannelReady = true; loseChannelReadinessAfterChoice = false; }
    assert.equal(findManagedActor(a.stateDir, owner, actor), undefined);
    assert.ok(failedCheckedEnrollmentUid);
    const stream = dmStream(a.space), durable = dmDurable(owner, actor, failedCheckedEnrollmentUid);
    const reader = await openAuthorityClient({ server: fx.servers, space: a.space, log: console.error,
      dataAccount: { pub: a.accountPublicKey, signingSeed: a.auth.account.signingSeed! }, label: "smoke:failed-checked-enrollment-reader",
      grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.CONSUMER.INFO.${stream}.${durable}`], subscribe: [`_INBOX_${id}.>`] }) });
    try {
      const jsm = await jetstreamManager(reader.nc);
      await assert.rejects(jsm.consumers.info(stream, durable), error => isJetStreamMissing(error, JetStreamApiCodes.ConsumerNotFound));
    } finally { await reader.close(); }
    const { actorToken, tokenHash } = newActorToken();
    const enroll = await attempt({ actorToken, tokenHash });
    const [first, second] = await Promise.all([enroll(), enroll()]);
    assert.equal(first.channelProfile, "service-checked");
    assert.notEqual(first.lifecycleUid, failedCheckedEnrollmentUid);
    assert.deepEqual(second, first);
    const admission = join(a.stateDir, "channel-admissions", `${first.lifecycleUid}.${owner}.${actor}.json`);
    // Model the durable row left by a process exit before it publishes admission or any bearer.
    rmSync(admission);
    await assert.rejects(exchange(actorToken), /service-checked enrollment is missing/);
    checkedChannelReady = false;
    try { await assert.rejects(enroll, /service-checked channel service is not ready/); }
    finally { checkedChannelReady = true; }
    assert.equal(findManagedActor(a.stateDir, owner, actor)?.lifecycleUid, first.lifecycleUid);
    assert.deepEqual(await enroll(), first);
    const bearer = await exchange(actorToken);
    assert.equal(bearer.channelProfile, "service-checked");
    checkedChannelReady = false;
    try { await assert.rejects(exchange(actorToken), /service-checked channel profile is unavailable/); }
    finally { checkedChannelReady = true; }
    const renewed = await exchange(actorToken);
    assert.equal(renewed.channelProfile, "service-checked");
    assert.equal((decodeJwt(renewed.token).act as { credentialId: string }).credentialId,
      (decodeJwt(bearer.token).act as { credentialId: string }).credentialId);
    writeFileSync(admission, "{");
    await assert.rejects(exchange(actorToken));
    const nonce = mintLifecycleUid();
    await assert.rejects(connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0,
      authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(bearer.token)] }), /Authorization Violation/);
    const retire = remote.remoteManagedAgentPrepareRetirementRequest(state, "cli", proof, registered.processEpoch,
      { owner, actor, lifecycleUid: first.lifecycleUid }, managedRetirementOpId(first.lifecycleUid));
    remote.remoteManagedAgentRetirementPrepared(await post("/manager-service-authority", { idpToken, request: retire }), retire);
    assert.equal(findManagedActor(a.stateDir, owner, actor), undefined);
    await assert.rejects(exchange(actorToken));
  });
  await cell(5, async () => {
    grantActor(a.stateDir, { owner, actor: "norun", scope: ["admin", "spawn"], allowSubscribe: [], allowPublish: [] });
    const secret = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner, actor: "denied", scope: ["run"], allowSubscribe: [], allowPublish: [], parent: `${owner}.norun`, lifecycleUid, tokenHash: secret.tokenHash });
    const conn = await dial("denied", secret.actorToken);
    const expected = { owner, actor: "denied", uid: lifecycleUid };
    await assert.rejects(issuedUserCaller(conn.nc, a.space, conn.nonce, expected), /Permissions Violation/);
    const result = await call(conn, expected, "run-start", { source: 'log("not admitted");' });
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "permission-denied");
    assert.ok(result.error?.details?.some((detail) => detail.kind === EP_UNBOUND_CALLER_AUTHORITY));
    const exchange = await post<{ token: string }>("/exchange", { owner, actor: "denied", actorToken: secret.actorToken, view: "manager-caller", managerInstanceId: state.instanceId });
    grantActor(a.stateDir, { owner, actor: "norun", scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
    const nonce = mintLifecycleUid();
    await assert.rejects(connect({ servers: fx.servers, authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(exchange.token)],
      name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0 }), /Authorization Violation/);
  });
  await cell(9, async () => {
    const parent = grantActor(a.stateDir, { owner, actor: "changing", scope: ["admin", "run"], allowSubscribe: [], allowPublish: [] });
    const secret = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner, actor: "freshparent", scope: ["run"], allowSubscribe: [], allowPublish: [], parent: `${owner}.changing`, lifecycleUid, tokenHash: secret.tokenHash });
    const exchange = await post<{ token: string }>("/exchange", { owner, actor: "freshparent", actorToken: secret.actorToken, view: "manager-caller", managerInstanceId: state.instanceId });
    grantActor(a.stateDir, { ...parent, scope: ["admin"] });
    const nonce = mintLifecycleUid();
    const nc = await connect({ servers: fx.servers, authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(exchange.token)],
      name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0 });
    conns.push(nc);
    await assert.rejects(issuedUserCaller(nc, a.space, nonce, { owner, actor: "freshparent", uid: lifecycleUid }), /Permissions Violation/);
    const result = await call({ nc, nonce, token: exchange.token }, { owner, actor: "freshparent", uid: lifecycleUid }, "run-start", { source: 'log("refused");' });
    assert.equal(result.error?.code, "permission-denied");
    assert.ok(result.error?.details?.some((detail) => detail.kind === EP_UNBOUND_CALLER_AUTHORITY));
  });
  await cell(10, async () => {
    const foreignOwner = `u_${"z".repeat(26)}`;
    grantActor(a.stateDir, { owner: foreignOwner, actor: "foreignparent", scope: ["admin", "run"], allowSubscribe: [], allowPublish: [] });
    for (const [actor, parent] of [["no_parent", undefined], ["bad_parent", "malformed"], ["foreign_parent", `${foreignOwner}.foreignparent`], ["self_parent", `${owner}.self_parent`], ["missing_parent", `${owner}.absent`]] as const) {
      const secret = newActorToken(), lifecycleUid = mintLifecycleUid();
      grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner, actor, scope: ["run"], allowSubscribe: [], allowPublish: [], lifecycleUid, tokenHash: secret.tokenHash });
      const exchanged = await post<{ token: string }>("/exchange", { owner, actor, actorToken: secret.actorToken, view: "manager-caller", managerInstanceId: state.instanceId });
      // Simulate a changed trusted row between exchange and mint, without copying any eligibility rule.
      const file = join(a.stateDir, "managed-actors", `${owner}.${actor}.json`);
      const row = JSON.parse(readFileSync(file, "utf8"));
      if (parent !== undefined) row.parent = parent;
      writeFileSync(file, JSON.stringify(row));
      const nonce = mintLifecycleUid();
      const opening = connect({ servers: fx.servers, authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(exchanged.token)], name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0 });
      if (parent !== undefined && actor !== "foreign_parent") await assert.rejects(opening, /Authorization Violation/);
      else {
        const nc = await opening;
        conns.push(nc);
        await assert.rejects(issuedUserCaller(nc, a.space, nonce, { owner, actor, uid: lifecycleUid }), /Permissions Violation/);
      }
    }
  });
  await cell(6, async () => {
    assert.ok(d && caller);
    const same = await dial("runner", grant.actorToken, d.nonce);
    assert.deepEqual(await issuedUserCaller(same.nc, a.space, same.nonce, { owner, actor: "runner", uid }), caller);
    const row = findManagedActor(a.stateDir, owner, "runner")!;
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, scope: ["run"], tokenHash: row.tokenHash! });
    await assert.rejects(dial("runner", grant.actorToken, d.nonce), /Authorization Violation/);
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, tokenHash: row.tokenHash! });
  });
  await cell(23, async () => {
    // The generation and accepted row a callout without the listing row issued for this nonce.
    const nonce = mintLifecycleUid();
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const generation = mintGeneration(expiresAt);
    const ref = { space: a.space, owner, actor: "runner", uid, generation };
    const acceptedToken = connectionAcceptedToken(nonce);
    const before = permissionsFor("manager-caller", a.space, { owner, actor: "runner", connId: nonce, lifecycleUid: uid },
      { capabilities: ["spawn", "run"], lifecycleUid: uid, managerInstanceId: state.instanceId, issued: { generation, acceptedToken } });
    await withIssuerSession({ servers: fx.servers, space: a.space, auth: a.auth, tls: false }, async (session) => {
      const prepared = await session.store.stage({ version: 1, ref, sources: [actorLedgerSource(a.space, owner, "runner", uid)],
        permissions: importNativeSubjectPermissions(before), expiresAt });
      await session.store.release(prepared, async () => {});
      await writeAcceptedRow(session.accepted, acceptedToken, ref);
    });
    const again = await dial("runner", grant.actorToken, nonce);
    assert.deepEqual(await issuedUserCaller(again.nc, a.space, nonce, { owner, actor: "runner", uid }), { owner, actor: "runner", uid, generation });
    assert.ok(signed.has(nonce), "passive witness must observe this connection's signed reply");
    const actual = signed.get(nonce)!;
    assert.deepEqual(importNativeSubjectPermissions({ pub: actual.pub, sub: actual.sub }), importNativeSubjectPermissions(before));
  });
  await cell(42, async () => {
    assert.ok(d && caller);
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("cut", "Cut before spawn");' });
    assert.ok(started.ok, JSON.stringify(started));
    const { runId } = started.data as { runId: string };
    await readyStatus(d, caller, runId, "pending", "/checkpoint:cut#0");
    const target = { owner, actor: "runner", lifecycleUid: uid };
    const mediator = mediators.get(runId)!;
    const driver = runDriverCaller(runId, owner);
    const discovery = await resolveService(mediator.nc, a.space, "manager", driver, { instanceId: state.instanceId });
    for (const capability of ["spawn", "run"] as const) {
      const { revision } = await post<{ revision: number }>("/live-rights/review", { idpToken, target });
      const cut = await post<{ revision: number; grantId: string }>("/live-rights/edit", { idpToken, target, edit: {
        kind: "restrict", expectedRevision: revision, operationId: randomBytes(16).toString("hex"), rights: [{ kind: "capability", capability }],
      } });
      try {
        const { reply } = await invokeCommand(mediator.nc, a.space, discovery, "spawn", {
          name: "cut_helper", agent: "u1-fixture", persona: { prompt: "Fixture helper." }, events: false, runId,
        }, { deadlineMs: 30_000, currentEpoch: async () => registered.processEpoch });
        assert.equal(reply.ok, false, `with only ${capability} restricted: ${JSON.stringify(reply)}`);
        assert.match(reply.error?.message ?? "", /starter .* has a spawn restriction/);
        assert.equal(findManagedActor(a.stateDir, owner, "cut_helper"), undefined);
      } finally {
        await post("/live-rights/edit", { idpToken, target, edit: {
          kind: "remove", grantId: cut.grantId, expectedRevision: cut.revision, operationId: randomBytes(16).toString("hex"),
        } });
      }
    }
    assert.ok((await call(d, caller, "run-answer", { runId, stepKey: "/checkpoint:cut#0", value: true })).ok);
    await readyStatus(d, caller, runId, "completed");
  });
  await cell(43, async () => {
    assert.ok(d && caller);
    const operator = grantActor(a.stateDir, { owner, actor: "cancel_operator", scope: ["run"], allowSubscribe: [], allowPublish: [] });
    const human = await dial(operator.actor);
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: operator.actor, uid: operator.lifecycleUid! });
    const started = await call(d, caller, "run-start", { source: 'await checkpoint("cancel", "Keep this pause");' });
    assert.ok(started.ok, JSON.stringify(started));
    const { runId } = started.data as { runId: string };
    await readyStatus(d, caller, runId, "pending", "/checkpoint:cancel#0");
    const target = { owner, actor: "runner", lifecycleUid: uid };
    const view = await post<{ revision: number }>("/live-rights/review", { idpToken, target });
    const cut = await post<{ revision: number; grantId: string }>("/live-rights/edit", { idpToken, target, edit: {
      kind: "restrict", expectedRevision: view.revision, operationId: "b".repeat(32), rights: [{ kind: "capability", capability: "run" }],
    } });
    const cid = d.nc.info?.client_id;
    assert.ok(cid);
    try {
      const refused = await call(d, caller, "run-cancel", { runId, reason: "current right required" });
      assert.deepEqual([refused.ok, refused.error?.code, refused.error?.outcome], [false, "permission-denied", "not-executed"], JSON.stringify(refused));
      assert.equal(refused.error?.message, "the caller's current grant does not permit this request");
      assert.equal((await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:cancel#0")).revoked, undefined);
      const cancelled = await call(human, humanCaller, "run-cancel", { runId, reason: "authorized person cancels" });
      assert.ok(cancelled.ok, JSON.stringify(cancelled));
      assert.equal((cancelled.data as RunCancelResult).authority, "owner-interactive");
      assert.equal((cancelled.data as RunCancelResult).revocation?.by, `${owner}.${operator.actor}`);
      await readyStatus(human, humanCaller, runId, "released");
      await d.nc.flush();
      assert.equal(d.nc.info?.client_id, cid);
    } finally {
      await post("/live-rights/edit", { idpToken, target, edit: { kind: "remove", grantId: cut.grantId, expectedRevision: cut.revision, operationId: "c".repeat(32) } });
    }
  });
  const fileCutStarter = async (actor: string, fileScope: readonly string[]) => {
    filePersona(actor, `capabilities: ${JSON.stringify(["spawn", "run", ...fileScope])}\n`);
    const started = await manager!.startAgent({ name: actor, events: false }, `${owner}.cli`);
    assert.ok(started.ok, started.error);
    const row = findManagedActor(a.stateDir, owner, actor);
    assert.ok(row?.lifecycleUid);
    assert.deepEqual(row.scope, ["spawn", "run", ...fileScope], "the starter holds its file grant at admission");
    const target = { owner, actor, lifecycleUid: row.lifecycleUid };
    const token = readFileSync(agentLifecycleSecretFilePaths(managerRoot, a.space, actor, row.lifecycleUid).actorToken, "utf8");
    const peer = await dial(actor, token);
    const caller = await issuedUserCaller(peer.nc, a.space, peer.nonce, { owner, actor, uid: row.lifecycleUid });
    return { target, peer, caller };
  };
  const restrictStarterFiles = async (target: Awaited<ReturnType<typeof fileCutStarter>>["target"]) => {
    await post("/live-rights/edit", { idpToken, target, edit: {
      kind: "restrict", expectedRevision: 0, operationId: randomBytes(16).toString("hex"), rights: [{ kind: "capability", capability: "artifacts" }],
    } });
  };
  await cell(44, async () => {
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    for (const [fileScope, name] of [[["artifacts"], "live_files_lone"], [["artifacts", "artifacts-read"], "live_files_both"]] as const) {
      const { target, peer, caller } = await fileCutStarter(`${name}_starter`, fileScope);
      filePersona(name);
      const source = `await checkpoint("cut", "Cut before spawn"); await spawn("${name}", { events: false }); await checkpoint("child", "Check its grant");`;
      const started = await call(peer, caller, "run-start", { source });
      assert.ok(started.ok, started.error?.message);
      const { runId } = started.data as { runId: string };
      await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:cut#0");
      const { admission } = await readRunAdmission(await jetstreamManager(mediators.get(runId)!.nc), a.space, "manager", runId);
      assert.deepEqual(admission.delegation?.scope, ["spawn", "run", ...fileScope], "the workflow's admission froze the original file grant");
      await restrictStarterFiles(target);
      const answer = await call(human, humanCaller, "run-answer", { runId, stepKey: "/checkpoint:cut#0", value: true });
      assert.ok(answer.ok, answer.error?.message);
      await readyStatus(human, humanCaller, runId, "pending", "/checkpoint:child#0");
      assert.deepEqual(findManagedActor(a.stateDir, owner, name)?.scope, []);
      assert.ok((await call(human, humanCaller, "run-answer", { runId, stepKey: "/checkpoint:child#0", value: true })).ok);
      await readyStatus(human, humanCaller, runId, "completed");
    }
  });
  await cell(45, async () => {
    const { target, peer, caller } = await fileCutStarter("live_file_peer", ["artifacts", "artifacts-read"]);
    filePersona("live_file_default");
    filePersona("live_file_explicit", "capabilities: [artifacts-read]\n");
    await restrictStarterFiles(target);
    for (const capability of ["artifacts", "artifacts-read"]) {
      const refused = await call(peer, caller, "spawn", { name: "live_file_default", events: false, callerCapabilities: [capability] });
      assert.equal(refused.error?.code, "permission-denied", refused.error?.message);
      assert.equal(refused.error?.outcome, "not-executed");
      assert.match(refused.error.message, new RegExp(`scope \\[${capability}\\] beyond`));
      assert.equal(findManagedActor(a.stateDir, owner, "live_file_default"), undefined);
    }
    const spawned = await call(peer, caller, "spawn", { name: "live_file_default", events: false });
    assert.ok(spawned.ok, spawned.error?.message);
    assert.deepEqual(findManagedActor(a.stateDir, owner, "live_file_default")?.scope, []);
    const explicit = await call(peer, caller, "spawn", { name: "live_file_explicit", events: false });
    assert.equal(explicit.error?.code, "permission-denied", explicit.error?.message);
    assert.equal(findManagedActor(a.stateDir, owner, "live_file_explicit"), undefined);
  });
  const fileRight = { kind: "capability", capability: "artifacts" } as const;
  const fileAsk = async (actor: string) => {
    const { target } = await fileCutStarter(actor, []);
    const lifecycle = { ...target, space: a.space };
    const ask = await service!.liveRights!.ask(lifecycle, [fileRight], "Open a file");
    assert.equal(ask.state, "pending");
    return { target, lifecycle, ask };
  };
  await cell(48, async () => {
    const { target, lifecycle, ask } = await fileAsk("file_request_peer");
    const review = await post<{ pending: { id: string; requested: (typeof fileRight)[]; approvable: (typeof fileRight)[] }[] }>("/live-rights/review", { idpToken, target });
    const response = await postRequest("/live-rights/edit", { idpToken, target, edit: {
      kind: "decide", decision: "deny", askId: ask.id, expectedRevision: ask.revision, operationId: randomBytes(16).toString("hex"),
    } });
    const declined = await response.json() as { grantId?: string };
    assert.deepEqual({ requested: review.pending.find(row => row.id === ask.id)?.requested, status: response.status },
      { requested: [fileRight], status: 200 }, "the owner can see and decline the requested right");
    assert.deepEqual(review.pending.find(row => row.id === ask.id)?.approvable, []);
    assert.equal(declined.grantId, undefined);
    assert.deepEqual((await service!.liveRights!.current(lifecycle)).grants, []);
    assert.equal((await service!.liveRights!.ownAsk(lifecycle, ask.id)).state, "denied");
  });
  await cell(50, async () => {
    const { target, lifecycle, ask } = await fileAsk("owner_approve_request");
    await assert.rejects(post("/live-rights/edit", { idpToken, target, edit: {
      kind: "decide", decision: "approve", askId: ask.id, expectedRevision: ask.revision, operationId: randomBytes(16).toString("hex"),
      rights: [fileRight], expiresAt: Date.now() + 60_000,
    } }), { status: 403, message: "HTTP 403: A signed-in person who governs the target and holds the affected rights is required." });
    assert.deepEqual(await service!.liveRights!.ownAsk(lifecycle, ask.id), ask);
  });
  await cell(51, async () => {
    const { target, lifecycle, ask } = await fileAsk("delegate_file_request");
    grantActor(a.stateDir, { owner: delegateOwner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
    const delegateToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "u1-idp" })
      .setSubject(delegateSubject).setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const review = await post<{ revision: number; pending: unknown[] }>("/live-rights/review", { idpToken: delegateToken, target });
    assert.equal(review.revision, ask.revision);
    assert.deepEqual(review.pending, []);
    await assert.rejects(post("/live-rights/edit", { idpToken: delegateToken, target, edit: {
      kind: "decide", decision: "deny", askId: ask.id, expectedRevision: ask.revision, operationId: randomBytes(16).toString("hex"),
    } }), { status: 403 });
    assert.deepEqual(await service!.liveRights!.ownAsk(lifecycle, ask.id), ask);
  });
  await cell(52, async () => {
    const actor = "approved_run_peer";
    const human = await dial("cli");
    const humanCaller = await issuedUserCaller(human.nc, a.space, human.nonce, { owner, actor: "cli", uid: cli.lifecycleUid! });
    const spawned = await call(human, humanCaller, "spawn", { name: actor, agent: "u1-fixture", events: false,
      persona: { prompt: "Ask for run access", allowSubscribe: [], allowPublish: [], capabilities: ["spawn"] } });
    assert.ok(spawned.ok, spawned.error?.message);
    const row = findManagedActor(a.stateDir, owner, actor);
    assert.ok(row?.lifecycleUid && row.originalDelegation, "approval needs an attested parent edge");
    assert.deepEqual(row.scope, ["spawn"]);
    const target = { owner, actor, lifecycleUid: row.lifecycleUid };
    const lifecycle = { ...target, space: a.space };
    const right = { kind: "capability", capability: "run" } as const;
    const ask = await service!.liveRights!.ask(lifecycle, [right], "Start a run");
    assert.equal(ask.state, "pending");
    const approved = await post<{ grantId: string }>("/live-rights/edit", { idpToken, target, edit: {
      kind: "decide", decision: "approve", askId: ask.id, expectedRevision: ask.revision, operationId: randomBytes(16).toString("hex"),
      rights: [right], expiresAt: Date.now() + 60_000,
    } });
    assert.ok(approved.grantId);
    const after = await service!.liveRights!.current(lifecycle);
    assert.deepEqual(after.grants.map(({ id, rights }) => ({ id, rights })), [{ id: approved.grantId, rights: [right] }]);
    assert.equal((await service!.liveRights!.ownAsk(lifecycle, ask.id)).state, "approved");
  });
  await cell(53, async () => {
    const subject = "u1-partial-rights-owner", channel = "review";
    const partialOwner = deriveOwnerForIdpSubject(ownerSecret, origin, subject);
    const person = grantActor(a.stateDir, { owner: partialOwner, actor: "cli", scope: ["spawn"], allowSubscribe: [channel], allowPublish: [] });
    const parent = captureGrantOccurrence(a.stateDir, { owner: partialOwner, actor: "cli", uid: person.lifecycleUid! });
    assert.ok(parent);
    const target = { owner: partialOwner, actor: "partial_rights_peer", lifecycleUid: mintLifecycleUid() };
    const lifecycle = { ...target, space: a.space };
    const { actorToken, tokenHash } = newActorToken();
    const ceiling = { scope: [], allowSubscribe: [], allowPublish: [] };
    withManagedGrantTransaction(a.stateDir, tx => {
      tx.grantManaged({ ...target, ...ceiling, tokenHash, parent: `${partialOwner}.cli`,
        custody: { kind: "remote-manager", instanceId: state.instanceId } }, false, { v: 1, space: a.space, child: target,
        grantOccurrence: randomBytes(16).toString("hex"), parent: { ...parent, generation: "a".repeat(32) },
        occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }, "service-checked");
      recordServiceCheckedEnrollment(a.stateDir, lifecycle);
    });
    const provisioner = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner"),
      channels: [], registerPresence: false, watchPresence: false, consume: false, card: { name: "provisioner", kind: "endpoint" } });
    try {
      await provisioner.start();
      await provisionAgentDurables(provisioner, target, { subscribe: [], allowSubscribe: [] });
    } finally { await provisioner.stop(); }
    const { token } = await post<{ token: string }>("/exchange", { owner: partialOwner, actor: target.actor, actorToken });
    conns.push(await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false }));
    assert.equal(await service!.liveRights!.channelProfile(lifecycle), "mediated");
    const ownerToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "u1-idp" })
      .setSubject(subject).setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const read = { kind: "channel", action: "read", channel } as const;
    const publish = { kind: "channel", action: "post", channel } as const;
    const rights = [publish, read];
    const reason = "Read and post in review";
    const ask = await service!.liveRights!.ask(lifecycle, rights, reason);
    assert.equal(ask.state, "pending");
    type Review = { revision: number; pending: { id: string; requested: typeof rights; approvable: typeof rights; reason?: string }[] };
    const review = () => post<Review>("/live-rights/review", { idpToken: ownerToken, target });
    const before = await review();
    const pending = before.pending.find(row => row.id === ask.id);
    assert.ok(pending, "the owner can see the ask");
    assert.deepEqual(pending.requested, rights);
    assert.deepEqual(pending.approvable, [read]);
    assert.equal(pending.reason, reason);
    const approve = (approved: typeof rights) => post<{ grantId: string }>("/live-rights/edit", { idpToken: ownerToken, target, edit: {
      kind: "decide", decision: "approve", askId: ask.id, expectedRevision: before.revision, operationId: randomBytes(16).toString("hex"),
      rights: approved, expiresAt: Date.now() + 60_000,
    } });
    await assert.rejects(approve(rights), { status: 403 });
    assert.deepEqual(await review(), before);
    assert.deepEqual((await service!.liveRights!.current(lifecycle)).grants, []);
    const approved = await approve([read]);
    assert.ok(approved.grantId);
    const after = await service!.liveRights!.current(lifecycle);
    assert.deepEqual(after.grants.map(({ id, rights }) => ({ id, rights })), [{ id: approved.grantId, rights: [read] }]);
    assert.equal((await service!.liveRights!.ownAsk(lifecycle, ask.id)).state, "approved");
  });
  await cell(54, async () => {
    const channel = "review", actor = "channel_starter";
    const starter = findManagedActor(a.stateDir, owner, actor);
    assert.ok(starter?.lifecycleUid);
    const target = { owner, actor, lifecycleUid: starter.lifecycleUid };
    const lifecycle = { ...target, space: a.space };
    assert.equal(await service!.liveRights!.channelProfile(lifecycle), "mediated");
    grantActor(a.stateDir, { owner: delegateOwner, actor: "cli", scope: [], allowSubscribe: [channel], allowPublish: [] });
    const delegateToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "u1-idp" })
      .setSubject(delegateSubject).setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const read = { kind: "channel", action: "read", channel } as const;
    const publish = { kind: "channel", action: "post", channel } as const;
    const ask = await service!.liveRights!.ask(lifecycle, [read, publish], "Read and post in review");
    assert.equal(ask.state, "pending");
    const review = await post<{ revision: number; pending: unknown[] }>("/live-rights/review", { idpToken: delegateToken, target });
    assert.equal(review.revision, ask.revision);
    assert.deepEqual(review.pending, [{ ...ask, requested: [read], approvable: [read] }], "partial visibility hides the reason and the other right");
    await assert.rejects(post("/live-rights/edit", { idpToken: delegateToken, target, edit: {
      kind: "decide", decision: "deny", askId: ask.id, expectedRevision: ask.revision, operationId: randomBytes(16).toString("hex"),
    } }), { status: 403 });
    assert.deepEqual(await service!.liveRights!.ownAsk(lifecycle, ask.id), ask);
  });
  await cell(49, async () => {
    grantActor(a.stateDir, { owner: outsideAdminOwner, actor: "cli", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
    const outsideToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "u1-idp" })
      .setSubject("u1-outside-admin").setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const { target: governed } = await fileCutStarter("governed_file_peer", ["artifacts"]);
    const { target: other } = await fileCutStarter("ungoverned_file_peer", ["artifacts"]);
    const restrict = (target: typeof governed) => post<{ grantId: string }>("/live-rights/edit", { idpToken: outsideToken, target, edit: {
      kind: "restrict", expectedRevision: 0, operationId: randomBytes(16).toString("hex"), rights: [{ kind: "capability", capability: "artifacts" }],
    } });
    const visible = await post<{ scope: string[] }>("/live-rights/review", { idpToken: outsideToken, target: governed });
    assert.ok(visible.scope.includes("artifacts"));
    await assert.rejects(post("/live-rights/review", { idpToken: outsideToken, target: other }), { status: 403 });
    await assert.rejects(restrict(other), { status: 403 });
    const cut = await restrict(governed);
    const after = await service!.liveRights!.current({ ...governed, space: a.space });
    assert.ok(!after.scope.includes("artifacts"));
    assert.deepEqual(after.restrictions, [{ id: cut.grantId, rights: [{ kind: "capability", capability: "artifacts" }] }]);
    const untouched = await service!.liveRights!.current({ ...other, space: a.space });
    assert.ok(untouched.scope.includes("artifacts"));
    assert.equal(untouched.revision, 0);
  });
  await cell(7, async () => {
    const fresh = await dial("runner", grant.actorToken);
    try {
      const freshCaller = await issuedUserCaller(fresh.nc, a.space, fresh.nonce, { owner, actor: "runner", uid });
      await withIssuerSession({ servers: fx.servers, space: a.space, auth: a.auth, tls: false }, async (session) => {
        const ref = { space: a.space, ...freshCaller };
        const sourceIsLive = async (source: import("@cotal-ai/core").IssuedSourceRef) => ledgerActorSourceIsLive(a.stateDir)(source);
        const before = await session.store.resolve(ref, sourceIsLive);
        assert.deepEqual(before.evidence.sources, [actorLedgerSource(a.space, owner, "runner", uid)]);
        const row = findManagedActor(a.stateDir, owner, "runner")!;
        revokeManagedActor(a.stateDir, owner, "runner");
        await assert.rejects(session.store.resolve(ref, sourceIsLive), /no longer live/);
        grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, ...row, lifecycleUid: mintLifecycleUid(), tokenHash: row.tokenHash! });
        await assert.rejects(session.store.resolve(ref, sourceIsLive), /no longer live/);
      });
    } finally {
      await fresh.nc.close();
    }
  });
  const checkOlderIssuerRollback = async (entry: string) => {
    const older = await import(pathToFileURL(entry).href) as typeof import("../src/index.js");
    const actor = "checked_retry_rollback", secret = newActorToken();
    assert.ok(d && caller);
    const served = await observeSpawn(d.nc, caller, `rollback${mintLifecycleUid()}`);
    const enroll = remote.remoteManagedAgentEnrollmentRequest(state, "cli", proof, registered.processEpoch,
      { actor, tokenHash: secret.tokenHash, allowSubscribe: [] }, { served });
    const enrolled = remote.remoteManagedAgentEnrollmentMaterial(await post("/manager-service-authority", { idpToken, request: enroll }), enroll);
    assert.equal(enrolled.channelProfile, "service-checked");
    const keeper = { owner, actor: "rollback_native", lifecycleUid: mintLifecycleUid() };
    const native = newActorToken();
    grantManagedActor(a.stateDir, { ...keeper, tokenHash: native.tokenHash, custody: { kind: "foreground" }, scope: [], allowSubscribe: [], allowPublish: [] });
    const openNative = async () => {
      const { token } = await post<{ token: string }>("/exchange", { owner, actor: keeper.actor, actorToken: native.actorToken });
      const nonce = mintLifecycleUid();
      const nc = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0,
        authenticator: [credsAuthenticator(new TextEncoder().encode(a.sentinelCreds)), tokenAuthenticator(token)] });
      try { await nc.flush(); assert.ok(nc.info?.client_id); } finally { await nc.close(); }
    };
    await openNative();
    assert.throws(() => older.loadActorLedger(a.stateDir), /unknown actor-grant version 4/);
    for (const name of [actor, "channel_starter"]) {
      const marked = findManagedActor(a.stateDir, owner, name);
      if (!marked) continue;
      const retire = remote.remoteManagedAgentPrepareRetirementRequest(state, "cli", proof, registered.processEpoch,
        { owner, actor: name, lifecycleUid: marked.lifecycleUid! }, managedRetirementOpId(marked.lifecycleUid!));
      remote.remoteManagedAgentRetirementPrepared(await post("/manager-service-authority", { idpToken, request: retire }), retire);
    }
    await localManager?.stop(); localManager = undefined;
    await otherManager?.stop(); otherManager = undefined;
    await manager?.stop(); manager = undefined;
    await service?.close(); service = undefined;
    assert(older.loadActorLedger(a.stateDir).some(row => row.lifecycleUid === keeper.lifecycleUid));
    service = await older.startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space,
      servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    await openNative();
    await assert.rejects(post("/exchange", { owner, actor, actorToken: secret.actorToken }));
  };
  await cell(34, async () => {
    const actor = "person_run_helper", channel = "workflow.person", unreadable = "workflow.unreadable";
    const person = await labelStarter("labels_run_person", [channel, unreadable]);
    // The run marks this helper for adoption. Completion retires an ordinary helper.
    const source = `${labelSpawn(actor, channel, true)} await checkpoint("finish", "Finish?");`;
    await withLabelRun(person, source, async (runId, finish) => {
      await readyStatus(person.conn, person.caller, runId, "pending", "/checkpoint:finish#0");
      const { lifecycleUid } = attestedRunHelper(person.caller, actor, channel, runId);
      await withLabelSession(managerRoot, actor, lifecycleUid, ["label-add", "label-list"], async session => {
        await addAndCheckLabel(session, actor, lifecycleUid, person.caller.uid, channel, "workflow");
        const list = await session.ask("label-list", channel);
        assert.ok(list.ok, JSON.stringify(list));
        assert.deepEqual(list.data, { channel, labelVersion: 1, labels: ["workflow"] });
        assert.equal(await session.read(unreadable), undefined);
        await checkLabelRefusals(session, unreadable, "workflow");
        await finish();
        const stored = await addAndCheckLabel(session, actor, lifecycleUid, person.caller.uid, channel, "completed", 2, ["completed", "workflow"]);
        await checkTagsWithdrawal(session, person, channel, stored);
      });
    });
  });
  await cell(35, async () => {
    const middle = "label_run_starter", actor = "agent_run_helper", channel = "workflow.agent";
    const sibling = "agent_run_sibling", otherChannel = "workflow.sibling";
    const person = await labelStarter("labels_chain_person", [channel, otherChannel]);
    const start = await call(person.conn, person.caller, "spawn", { name: middle, agent: "u1-fixture", events: false,
      persona: { prompt: "Start a workflow helper", allowSubscribe: [channel, otherChannel], allowPublish: [], capabilities: ["spawn", "run", "tags"] } });
    assert.ok(start.ok, start.error?.message);
    const row = findManagedActor(a.stateDir, owner, middle);
    assert.ok(row?.lifecycleUid && row.originalDelegation);
    assert.equal(row.originalDelegation.occurrence.kind, "issued-spawn");
    assert.equal(row.originalDelegation.parent.lifecycleUid, person.caller.uid);
    assert.equal(row.originalDelegation.parent.generation, person.caller.generation);
    assert.equal(row.originalDelegation.parent.grantOccurrence, captureGrantOccurrence(a.stateDir, person.caller)?.grantOccurrence);
    assert.deepEqual(row.scope, ["spawn", "run", "tags"]);
    const conn = await dial(middle, agentToken(managerRoot, middle, row.lifecycleUid));
    const caller = await issuedUserCaller(conn.nc, a.space, conn.nonce, { owner, actor: middle, uid: row.lifecycleUid });
    const source = `${labelSpawn(actor, channel)} ${labelSpawn(sibling, otherChannel)} await checkpoint("finish", "Finish?");`;
    await withLabelRun({ conn, caller }, source, async runId => {
      await readyStatus(conn, caller, runId, "pending", "/checkpoint:finish#0");
      const { lifecycleUid } = attestedRunHelper(caller, actor, channel, runId);
      const siblingRow = attestedRunHelper(caller, sibling, otherChannel, runId);
      await withLabelSession(managerRoot, actor, lifecycleUid, ["label-add", "label-list"], async session => {
        const first = await addAndCheckLabel(session, actor, lifecycleUid, caller.uid, channel, "workflow");
        await withLabelSession(managerRoot, sibling, siblingRow.lifecycleUid, ["label-add", "label-list"], async revoked => {
          const stored = await addAndCheckLabel(revoked, sibling, siblingRow.lifecycleUid, caller.uid, otherChannel, "workflow");
          assert.equal(revokeManagedActor(a.stateDir, owner, sibling), true);
          assert.equal(findManagedActor(a.stateDir, owner, sibling), undefined);
          await checkLabelRefusals(revoked, otherChannel, "after-revoke", stored);
        });
        assert.deepEqual(await session.read(channel), first);
        const stored = await addAndCheckLabel(session, actor, lifecycleUid, caller.uid, channel, "sibling-revoked", 2, ["sibling-revoked", "workflow"]);
        await checkTagsWithdrawal(session, person, channel, stored);
        assert.deepEqual(findManagedActor(a.stateDir, owner, middle), row);
      });
    });
  });
  await cell(36, async () => {
    const actor = "unproved_run_helper", channel = "workflow.unproved";
    const person = await labelStarter("labels_unproved_person", [channel]);
    const source = `await checkpoint("spawn", "Spawn the helper?"); ${labelSpawn(actor, channel)} await checkpoint("finish", "Finish?");`;
    await withLabelRun(person, source, async runId => {
      await readyStatus(person.conn, person.caller, runId, "pending", "/checkpoint:spawn#0");
      const mediator = mediators.get(runId);
      assert.ok(mediator);
      const { admission, revoked } = await readRunAdmission(mediator.jsm, a.space, "manager", runId);
      assert.equal(revoked, undefined);
      assert.deepEqual(admission.caller, person.caller);
      const key = runParentAdmissionKey(admission);
      const evidence = readParentAdmission(a.stateDir, a.space, "run", key);
      assert.ok(evidence?.ceiling);
      assert.equal(evidence.lifecycleUid, person.caller.uid);
      assert.equal(findManagedActor(a.stateDir, owner, actor), undefined);
      // Remove only the test run's parent proof, leaving its admission and the seen marker in place.
      rmSync(join(a.stateDir, "parent-evidence", `run.${contractDigest([a.space, key]).slice(7)}.json`));
      assert.equal(readParentAdmission(a.stateDir, a.space, "run", key), undefined);
      const answer = await call(person.conn, person.caller, "run-answer", { runId, stepKey: "/checkpoint:spawn#0", value: true });
      assert.ok(answer.ok, answer.error?.message);
      await readyStatus(person.conn, person.caller, runId, "pending", "/checkpoint:finish#0");
      const row = runHelperRow(person.caller, actor, channel);
      assert.equal(row.originalDelegation, undefined);
      await withLabelSession(managerRoot, actor, row.lifecycleUid, ["label-add", "label-list"], async session => {
        assert.equal(await session.read(channel), undefined);
        await checkLabelRefusals(session, channel, "unproved", undefined, startUnrecorded);
      });
    });
  });
  await cell(37, async () => {
    const actor = "revoked_run_helper", channel = "workflow.revoked";
    const person = await labelStarter("labels_revoked_person", [channel]);
    const source = `${labelSpawn(actor, channel)} await checkpoint("finish", "Finish?");`;
    await withLabelRun(person, source, async runId => {
      await readyStatus(person.conn, person.caller, runId, "pending", "/checkpoint:finish#0");
      const { lifecycleUid } = attestedRunHelper(person.caller, actor, channel, runId);
      const mediator = mediators.get(runId);
      assert.ok(mediator);
      await withLabelSession(managerRoot, actor, lifecycleUid, ["label-add", "label-list"], async session => {
        await addAndCheckLabel(session, actor, lifecycleUid, person.caller.uid, channel, "workflow");
        // The revocation marker leaves the run parked at its open checkpoint.
        const reason = "Withdraw workflow approval";
        const revocation = await runHosting.revokeRun({ runId, reason });
        const { revoked } = await readRunAdmission(mediator.jsm, a.space, "manager", runId);
        assert.deepEqual(revoked, revocation);
        assert.equal(revocation.runId, runId);
        assert.equal(revocation.by, `${owner}.cli`);
        assert.equal(revocation.reason, reason);
        assert.equal(attestedRunHelper(person.caller, actor, channel, runId).lifecycleUid, lifecycleUid);
        const stored = await addAndCheckLabel(session, actor, lifecycleUid, person.caller.uid, channel, "run-revoked", 2, ["run-revoked", "workflow"]);
        assert.equal(revokeActor(a.stateDir, owner, person.caller.actor), true);
        await checkLabelRefusals(session, channel, "after-revoke", stored);
        const { scope, allowSubscribe, allowPublish } = person.grant;
        const replacement = grantActor(a.stateDir, { owner, actor: person.caller.actor, scope, allowSubscribe, allowPublish });
        assert.ok(replacement.lifecycleUid);
        assert.notEqual(replacement.lifecycleUid, person.caller.uid);
        await checkLabelRefusals(session, channel, "after-new-grant", stored);
      });
    });
  });
  await cell(47, async () => {
    const actor = "repeated_run_helper", channel = "workflow.repeated";
    const person = await labelStarter("labels_repeated_person", [channel]);
    const source = `${labelSpawn(actor, channel)} await checkpoint("finish", "Finish?");`;
    await withLabelRun(person, source, async runId => {
      await readyStatus(person.conn, person.caller, runId, "pending", "/checkpoint:finish#0");
      const { lifecycleUid } = attestedRunHelper(person.caller, actor, channel, runId);
      const sent = enrollments.get(actor), row = findManagedActor(a.stateDir, owner, actor);
      assert.ok(sent?.spawn);
      // The Manager sends the enrollment it kept with the start request it serves now.
      const again = (spawn: { runId?: string } = { runId }) => post<{ material: { lifecycleUid: string } }>("/manager-service-authority", { idpToken, request: { ...sent, spawn: { ...spawn,
        served: epRequestSubject(a.space, { route: { mode: "inst", instanceId: sent.instanceId }, endpoint: "manager", command: "spawn", caller: runDriverCaller(runId, owner), nonce: mintLifecycleUid() }) } } });
      const answer = await again();
      assert.equal(answer.material.lifecycleUid, lifecycleUid);
      await assert.rejects(again({}), /does not match the admitted child handoff/);
      await runHosting.revokeRun({ runId, reason: "Withdraw the repeated start" });
      await assert.rejects(again(), new RegExp(`run ${runId} was revoked`));
      assert.deepEqual(findManagedActor(a.stateDir, owner, actor), row);
    });
  });
  if (olderAuthEntry) await cell(56, () => checkOlderIssuerRollback(olderAuthEntry));
} finally {
  await localManager?.stop();
  await otherManager?.stop();
  await manager?.stop();
  for (const ep of endpoints) await ep.stop();
  for (const nc of conns) await nc.close();
  await service?.close();
  await delivery?.close();
  await signedObserver?.close();
  await new Promise<void>((resolve) => idp.close(() => resolve()));
  await fx.close();
}
console.log(`managed run issuance: ${pass} passed, ${fail} failed, cells=${pass + fail}`);
emitSentinel({ passed: pass, failed: fail });
process.exitCode = fail || pass !== names.length - (testGrant ? 0 : 1) - (olderAuthEntry ? 0 : 1) ? 1 : 0;
