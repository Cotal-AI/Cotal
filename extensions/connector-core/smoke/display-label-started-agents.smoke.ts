/** Hosted Auth/Manager and real broker, with the launched connector on an in-memory MCP transport. */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  CotalEndpoint, discardLaunchArtifacts, epRequestSubject, invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, parseEpSubject,
  newIdentity, provisionAgentDurables, registry, resolveService, runAgentBearer, seedChannelRegistry, setupSpaceStreams,
  type AgentHandle, type Connector, type LaunchOpts, type RemoteManagedAgentEnrollmentRequest,
  type RemoteManagedAgentEnrollmentResult, type RemoteManagerAuthorityMaterial, type RemoteManagerAuthorityRequest,
  type RuntimeProvider,
} from "@cotal-ai/core";
import { aclEnv, configFromEnv, materialEnv, MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import {
  cotalAuthProvider, deriveOwnerForIdpSubject, ensurePinnedIdp, findInteractiveActor, findManagedActor,
  grantActor, loadOwnerSecret, revokeActor, startAuthService, VERIFY_ENROLLMENT_PATH, type AuthServiceHandle,
} from "../../../implementations/auth/src/index.js";
import { runAgentBearerEntry } from "../../../implementations/auth/src/agent-bearer.js";
import { openAuthorityClient, remoteManagerRegistrationProof } from "../../../implementations/auth/src/authority-client.js";
import { Manager, managerClusterArtifacts, registerRemoteManagerAuthority } from "../../../implementations/manager/src/index.js";
import * as remote from "../../../implementations/manager/src/remote-authority.js";
import { registryService } from "../../../implementations/registry/src/host.js";

// The Manager re-execs its entrypoint for the stock bearer command at launch and on renewal.
if (process.argv[2] === "agent-bearer") {
  assert.ok(await runAgentBearerEntry(process.argv.slice(3)));
  process.exit(0);
}

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === "--integrated"), "only --integrated is supported");
const expected = args.length === 0
  ? { PASS: 4, "EXPECTED-FAIL": 2, SKIP: 4, FAIL: 0 }
  : { PASS: 10, "EXPECTED-FAIL": 0, SKIP: 0, FAIL: 0 };

const channels = ["labels.control", "labels.ordinary", "labels.renewal", "labels.race", "labels.parent",
  "labels.ancestor", "labels.alias", "labels.legacy", "labels.scope", "labels.read"];
const labelPermission = "You are not authorized to use display labels on that channel.";
const tag = "status:ready";
const harness = "label-fixture";
const stops: Array<() => Promise<unknown>> = [];
const fx = await startHostedAuthFixture("tags-started", 1);
const { space, stateDir, sentinelCreds, store, auth, accountPublicKey } = fx.accounts[0]!;
const { servers } = fx;
const root = join(fx.dir, "manager");
const launcher = "cli";
let service: AuthServiceHandle;
let owner: string;
let idpToken: string;
let manager: Manager;
let beforeEnroll: ((request: RemoteManagedAgentEnrollmentRequest) => Promise<void>) | undefined;

class HttpRefusal extends Error {
  constructor(readonly status: number, readonly body: unknown) {
    super(`HTTP ${status}: ${JSON.stringify(body)}`);
  }
}

async function post<T>(path: string, input: unknown): Promise<T> {
  const response = await fetch(`${service.url}${path}`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify(input), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as T;
  if (!response.ok) throw new HttpRefusal(response.status, result);
  return result;
}

// This is the operator grant operation used by Auth's grant command. Child grants come from hosted enrollment.
function grant(actor: string, scope: string[], allowSubscribe: string[], lifecycleUid?: string) {
  return grantActor(stateDir, { owner, actor, scope, allowSubscribe, allowPublish: [], lifecycleUid }).lifecycleUid!;
}

async function identity() {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "tags-started", alg: "EdDSA" };
  const idp = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  stops.push(() => new Promise<void>(resolve => idp.close(() => resolve())));
  await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  rmSync(join(stateDir, "idp.json"));
  ensurePinnedIdp(stateDir, `${origin}/api/auth`);
  owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, origin, "tags-owner");
  idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject("tags-owner")
    .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
}

async function openConnector(config: AgentConfig) {
  const agent = new MeshAgent(config, {}, { eventsArmed: false });
  agent.on("error", error => console.error(`connector ${config.name}:`, error.message));
  stops.push(() => agent.stop());
  const server = new McpServer({ name: harness, version: "1" });
  const client = new Client({ name: harness, version: "1" });
  registerCotalTools(server, agent, config, undefined, {});
  const [caller, handler] = InMemoryTransport.createLinkedPair();
  stops.push(() => server.close(), () => client.close());
  await server.connect(handler);
  await client.connect(caller);
  await agent.start();
  await agent.waitUntilConnected(15_000);
  return { agent, tags: (action: "add" | "list", channel: string, value = tag) => client.callTool({ name: "cotal_tags",
    arguments: { action, channel, ...(action === "add" ? { tag: value } : {}) } }),
  invokeAdd: (channel: string) => client.callTool({ name: "cotal_invoke", arguments: {
    endpoint: "auth", command: "label-add", args: { channel, tag }, timeoutMs: 4000,
  } }) };
}

type Seat = Awaited<ReturnType<typeof openConnector>>;
type ToolReply = Awaited<ReturnType<Seat["tags"]>>;
const launched = new Map<string, Promise<Seat>>();

function registerHarness() {
  const connector: Connector = { kind: "connector", name: harness, requires: [], buildLaunch(opts: LaunchOpts) {
    assert.ok(opts.userAuth && opts.lifecycleUid);
    const artifacts: string[] = [];
    return { command: "fixture", args: [], artifacts, env: {
      ...materialEnv(opts, artifacts), ...aclEnv(opts), COTAL_SPACE: opts.space, COTAL_NAME: opts.name,
      COTAL_LIFECYCLE_UID: opts.lifecycleUid,
    } };
  } };
  const runtime: RuntimeProvider = { kind: "runtime", name: harness, available: () => true, create: () => ({
    kind: harness, streamsTerminal: false, spawn(name, spec): AgentHandle {
      let running = true;
      const seat = openConnector(configFromEnv(spec.env));
      launched.set(name, seat);
      void seat.catch(() => { running = false; });
      stops.push(async () => discardLaunchArtifacts(spec.artifacts));
      return { name, kind: harness, status: () => running ? "running" : "exited", stop: () => { running = false; },
        release: () => {}, interrupt: () => {}, attach: () => { throw new Error("fixture has no terminal"); } };
    },
  }) };
  registry.register(connector, runtime);
}

const state = remote.loadOrCreateRemoteManagerIdentity(join(fx.dir, "remote-identity"), space);
const authorityPath = "/manager-service-authority";

async function startManager() {
  const call = (request: RemoteManagerAuthorityRequest) => post<RemoteManagerAuthorityMaterial>(authorityPath, { idpToken, request });
  const prepared = await call(remote.remoteManagerAuthorityRequest(state, launcher, "prepare"));
  const executorCreds = remote.materialCredential(prepared, "executor", state.identities.executor);
  const { processEpoch, serveGrant } = await registerRemoteManagerAuthority({ space, server: servers, owner,
    instanceId: state.instanceId, serveActor: prepared.actors.serve, prepareCreds: executorCreds, tlsRequired: false, evict: async () => [] });
  const { document, manifest } = managerClusterArtifacts();
  const contractArtifacts = [document, manifest];
  const active = await call(remote.remoteManagerAuthorityRequest(state, launcher, "activate", {
    registrationProof: remoteManagerRegistrationProof(owner, state, contractArtifacts), contractArtifacts,
  }));
  assert.equal(active.owner, owner);
  const proof = remote.currentRegistrationProof(active);
  const supervisorCreds = remote.materialCredential(prepared, "supervisor", state.identities.supervisor);
  manager = new Manager({ space, servers, workspaceRoot: root, runtime: harness, remoteAuthority: {
    ...remote.remoteStandingBundleRenewal({ state, owner, registrationProof: proof, supervisorCreds, call }),
    owner, actors: prepared.actors, instanceId: state.instanceId, lifecycleUid: state.lifecycleUid, identities: state.identities,
    supervisorCreds, executorCreds, serveGrant,
    renewExecutor: async () => remote.materialCredential(await call(remote.remoteManagerAuthorityRequest(state, launcher, "renew", { registrationProof: proof })), "executor", state.identities.executor),
    serveCreds: remote.materialCredential(active, "serve", state.identities.serve),
    goalWriterCreds: remote.materialCredential(active, "goalWriter", state.identities.goalWriter),
    sessionLedgerCreds: remote.materialCredential(active, "sessionLedger", state.identities.sessionLedger),
    mintSessionServing: async () => { throw new Error("fixture has no terminal sessions"); },
    mintRetirementRequester: async () => { throw new Error("fixture has no remote retirements"); },
    prepareAgentRetirement: async () => { throw new Error("fixture has no remote retirements"); },
    validateRetainedAgent: async () => { throw new Error("fresh fixture has no retained seats"); },
    scanGoalIndex: async () => {
      const request = remote.remoteManagerGoalIndexScanRequest(state, launcher, proof, processEpoch);
      return remote.remoteManagerGoalIndexEntries(await post(authorityPath, { idpToken, request }), request, owner);
    },
    authorizeAdmin: async caller => {
      const request = remote.remoteManagerAdminAuthorizationRequest(state, launcher, proof, processEpoch, caller);
      return remote.remoteManagerAdminAuthorized(await post(authorityPath, { idpToken, request }), request, owner);
    },
    agentBearerExchangeUrl: service.publicUrl!,
    enrollManagedAgent: async ({ target, spawn, requestId }) => {
      const request = remote.remoteManagedAgentEnrollmentRequest(state, launcher, proof, processEpoch, target, spawn, requestId);
      await beforeEnroll?.(request);
      const enrolled = await post<RemoteManagedAgentEnrollmentResult>(authorityPath, { idpToken, request });
      return remote.remoteManagedAgentEnrollmentMaterial(enrolled, request);
    },
  } });
  stops.push(() => manager.stop());
  await manager.start();
}

async function startFixture() {
  await identity();
  grant(launcher, ["admin", "spawn", "run", "supervise", "tags"], channels);
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  await seedChannelRegistry({ space, servers, creds, file: { defaults: {}, channels: Object.fromEntries(channels.map(channel => [channel, {}])) } });
  service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
    servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false }, registry: registryService });
  stops.push(() => service.close());
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  registerHarness();
  await startManager();
  return creds;
}

async function operatorRoot(creds: string, channel: string) {
  const actor = "root_editor";
  const lifecycleUid = mintLifecycleUid();
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor,
    lifecycleUid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [], fresh: true, custody: { kind: "foreground" } });
  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false,
    watchChannels: false, watchPresence: false, card: { name: "label-provisioner", kind: "endpoint" } });
  await provisioner.start();
  try { await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] }); }
  finally { await provisioner.stop(); }
  const bearer = async () => (await post<{ token: string }>("/exchange", { owner, actor, actorToken })).token;
  assert.equal(findManagedActor(stateDir, owner, actor)?.parent, undefined);
  return openConnector({ space, servers, kind: "agent", name: actor, lifecycleUid, subscribe: [],
    allowSubscribe: [channel], allowPublish: [], capabilities: ["tags"], tls: false, userAuth: { owner, actor, sentinelCreds, bearer } });
}

async function managerCaller(actor: string, uid: string, options: { bearerCmd?: string[]; ttlSec?: number } = {}) {
  const { bearerCmd, ttlSec } = options;
  const token = bearerCmd
    ? await runAgentBearer([...bearerCmd, "--manager-call", "--manager-instance", state.instanceId])
    : (await post<{ token: string }>("/exchange", { idpToken, actor, view: "manager-caller", managerInstanceId: state.instanceId, ttlSec })).token;
  const nonce = mintLifecycleUid();
  const nc = await connect({ servers, authenticator: [credsAuthenticator(new TextEncoder().encode(sentinelCreds)), tokenAuthenticator(token)],
    name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000 });
  stops.push(() => nc.close());
  const caller = await issuedUserCaller(nc, space, nonce, { owner, actor, uid });
  const target = await resolveService(nc, space, "manager", caller, { instanceId: state.instanceId, deadlineMs: 10000,
    commands: ["spawn"] });
  const spawn = async (name: string, allowSubscribe: string[], capabilities: string[]) => {
    const { reply } = await invokeCommand(nc, space, target, "spawn", { name, agent: harness, events: false,
      persona: { prompt: "Label fixture", capabilities, allowSubscribe, allowPublish: [] } }, { deadlineMs: 30000, currentEpoch: async () => 0 });
    return reply;
  };
  return { caller, spawn, expires: decodeJwt(token).exp! * 1000, close: () => nc.close() };
}

type Starter = Awaited<ReturnType<typeof managerCaller>>;
const parentScope = ["spawn", "run", "tags"];

async function startChild(starter: Starter, name: string, read: string[], scope = ["tags"]) {
  const reply = await starter.spawn(name, read, scope);
  if (!reply.ok) throw new Error(`expected ${name} to launch: ${JSON.stringify(reply.error)}`);
  const seat = await launched.get(name);
  const row = findManagedActor(stateDir, owner, name);
  assert.ok(seat && row?.lifecycleUid && row.originalDelegation, `${name}: stocked enrollment must record its original edge`);
  assert.equal(seat.agent.config.lifecycleUid, row.lifecycleUid);
  assert.equal(row.parent, `${owner}.${starter.caller.actor}`);
  const edge = row.originalDelegation;
  assert.equal(edge.space, space);
  assert.equal(edge.occurrence.kind, "issued-spawn");
  assert.deepEqual(edge.child, { owner, actor: name, lifecycleUid: row.lifecycleUid });
  const { grantOccurrence, ...parent } = edge.parent;
  assert.match(grantOccurrence, /^[0-9a-f]{32}$/);
  assert.deepEqual(parent, { owner, actor: starter.caller.actor, lifecycleUid: starter.caller.uid, generation: starter.caller.generation });
  assert.deepEqual(edge.ceiling, { scope, allowSubscribe: read, allowPublish: [] });
  return { seat, row };
}

function stored(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }, { type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function denied(message = labelPermission, code = "permission-denied", outcome = "not-executed") {
  return { content: [{ type: "text", text: `label-add: ${code} (outcome ${outcome}): ${message}` }], isError: true };
}

function isAuthorityDenial(reply: ToolReply) {
  return showReply(reply) === denied().content[0]!.text;
}

function showReply(reply: ToolReply) {
  if (!Array.isArray(reply.content)) return JSON.stringify(reply);
  const head = reply.content[0];
  return head?.type === "text" && typeof head.text === "string" ? head.text : JSON.stringify(reply);
}

async function openAudit() {
  const bucket = `cotal_display_labels_${space}`;
  const stream = `KV_${bucket}`;
  const reader = await openAuthorityClient({ server: servers, space, dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! },
    label: "smoke:label-started-audit", log: console.error,
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  stops.push(() => reader.close());
  const jsm = await jetstreamManager(reader.nc);
  return async (channel: string): Promise<unknown> => {
    try { return (await jsm.streams.getMessage(stream, { last_by_subj: `$KV.${bucket}.channel.${channel}` }))?.json(); }
    catch (error) {
      if (error instanceof JetStreamApiError && error.code === 10037) return undefined;
      throw error;
    }
  };
}

let audit: Awaited<ReturnType<typeof openAudit>>;

async function checkStored(seat: Seat, channel: string, reply: ToolReply) {
  assert.deepEqual(reply, stored({ channel, labelVersion: 1, status: "stored" }));
  const listing = await seat.agent.ep.listingCaller();
  assert.ok(listing);
  const { owner: callerOwner, actor, uid, generation } = listing;
  assert.deepEqual({ owner: callerOwner, actor, uid }, { owner, actor: seat.agent.config.name, uid: seat.agent.config.lifecycleUid });
  assert.deepEqual(await seat.tags("list", channel), stored({ channel, labelVersion: 1, labels: [tag] }));
  assert.deepEqual(await audit(channel), { kind: "channel-display-labels", v: 1, space, channel, version: 1, labels: [tag],
    audit: { operation: "add", tag, principal: { kind: "agent", owner, actor, uid, generation } } });
  return `${showReply(reply)}; exact list and audit match ${actor} run ${uid} generation ${generation}`;
}

async function checkDenied(seat: Seat, channel: string, value = tag) {
  const before = await audit(channel);
  const reply = await seat.tags("add", channel, value);
  assert.deepEqual(reply, denied());
  assert.deepEqual(await audit(channel), before, "refusal must not change the stored record or audit");
  return showReply(reply);
}

const counts = { PASS: 0, "EXPECTED-FAIL": 0, SKIP: 0, FAIL: 0 };
type Cell = { kind: keyof typeof counts; detail: string };
const pass = (detail: string): Cell => ({ kind: "PASS", detail });

async function cell(name: string, run: () => Promise<Cell>) {
  let result: Cell;
  try { result = await run(); }
  catch (error) { result = { kind: "FAIL", detail: error instanceof Error ? error.message : String(error) }; }
  counts[result.kind]++;
  console.log(`${result.kind} ${name}: ${result.detail}`);
  return result;
}

async function positive(seat: Seat, channel: string): Promise<Cell> {
  const reply = await seat.tags("add", channel);
  if (isAuthorityDenial(reply)) {
    assert.deepEqual(reply, denied());
    assert.equal(await audit(channel), undefined);
    return { kind: "EXPECTED-FAIL", detail: showReply(reply) };
  }
  return pass(await checkStored(seat, channel, reply));
}

async function hostedPair(actor: string, child: string, channel: string) {
  const uid = grant(actor, parentScope, [channel]);
  const starter = await managerCaller(actor, uid);
  return { uid, starter, ...(await startChild(starter, child, [channel])) };
}

async function renewal(channel: string): Promise<Cell> {
  const actor = "renewing";
  const uid = grant(actor, parentScope, [channel]);
  const old = await managerCaller(actor, uid, { ttlSec: 30 });
  let renewals = 0;
  const bearer = async () => {
    const { token } = await post<{ token: string }>("/exchange", { idpToken, actor, ttlSec: 30 });
    renewals++;
    return token;
  };
  const endpoint = new CotalEndpoint({ space, servers, bearer, sentinelCreds, lifecycleUid: uid, tls: false,
    card: { owner, actor, name: actor, kind: "agent" }, channels: [], consume: false,
    registerPresence: false, watchPresence: false, watchChannels: false });
  endpoint.on("error", error => console.error("parent renewal:", error.message));
  stops.push(() => endpoint.stop());
  await endpoint.start();
  const before = await endpoint.listingCaller();
  assert.ok(before);
  const grantBefore = findInteractiveActor(stateDir, owner, actor);
  const { seat, row } = await startChild(old, "renewed_child", [channel]);
  const retained = retainConnection(seat);
  await old.close();
  const until = old.expires + 25_000;
  let rebound;
  while (Date.now() < until) {
    const current = await endpoint.listingCaller();
    if (Date.now() >= old.expires && renewals > 1 && current && current.generation !== before.generation) {
      rebound = current;
      break;
    }
    await delay(200);
  }
  assert.ok(rebound, "stock timed renewal did not rebind the parent's accepted generation");
  assert.deepEqual({ owner: rebound.owner, actor: rebound.actor, uid: rebound.uid }, { owner, actor, uid });
  assert.deepEqual(findInteractiveActor(stateDir, owner, actor), grantBefore);
  assert.deepEqual(findManagedActor(stateDir, owner, "renewed_child")?.originalDelegation, row.originalDelegation);
  const result = await positive(seat, channel);
  retained();
  return { ...result, detail: `${result.detail}; parent rebound after original spawn credential expired; grant unchanged` };
}

function retainConnection(seat: Seat) {
  const original = seat.agent.ep.presentedUserConnection();
  const bindings = seat.agent.ep.nativeConnections();
  assert.ok(original);
  assert.equal(bindings.length, 1);
  return () => {
    assert.ok(seat.agent.transportConnected && original.isCurrent(), "child must stay on the original authenticated connection");
    assert.deepEqual(seat.agent.ep.nativeConnections(), bindings);
  };
}

async function afterWithdrawal(seat: Seat, channel: string, changes: Array<[string, () => void]>): Promise<Cell> {
  const retained = retainConnection(seat);
  const before = await positive(seat, channel);
  const observed = [];
  for (const [phase, change] of changes) {
    change();
    retained();
    observed.push(`${phase}: ${await checkDenied(seat, channel, `status:${phase}`)}`);
    retained();
  }
  if (before.kind === "EXPECTED-FAIL")
    return { kind: "SKIP", detail: `same child's pre-change edit did not succeed (${before.detail}); ${observed.join("; ")}` };
  return pass(observed.join("; "));
}

function narrowAndRestore(actor: string, uid: string, channel: string): Array<[string, () => void]> {
  return [["removed", () => assert.equal(grant(actor, ["spawn", "run"], [channel], uid), uid)],
    ["regranted", () => assert.equal(grant(actor, parentScope, [channel], uid), uid)]];
}

async function replaceDuringStart(channel: string, ordinary: Cell): Promise<Cell> {
  const actor = "racing";
  const child = "racing_child";
  const uid = grant(actor, parentScope, [channel]);
  const starter = await managerCaller(actor, uid);
  let sawOriginal = false;
  beforeEnroll = async request => {
    assert.equal(request.target.actor, child);
    assert.ok(request.spawn?.served);
    const verified = await post(VERIFY_ENROLLMENT_PATH, { owner, request });
    assert.deepEqual(verified, { authorized: true, owner, actor: child, instanceId: state.instanceId,
      serveEpoch: request.serveEpoch, parent: `${owner}.${actor}` });
    assert.equal(findManagedActor(stateDir, owner, child), undefined);
    assert.notEqual(grant(actor, parentScope, [channel]), uid);
    sawOriginal = true;
  };
  const reply = await starter.spawn(child, [channel], ["tags"]).finally(() => { beforeEnroll = undefined; });
  assert.ok(sawOriginal, "Auth must verify the observation before the parent changes");
  if (reply.ok) {
    const seat = await launched.get(child);
    assert.ok(seat);
    assert.equal(findManagedActor(stateDir, owner, child)?.originalDelegation, undefined, "must not attach the successor as the original parent");
    const refused = await checkDenied(seat, channel);
    const detail = `enrollment kept an alias-only child after the replacement; ${refused}`;
    if (ordinary.kind !== "PASS") return { kind: "SKIP", detail: `${detail}; POSITIVE 1 did not establish the unchanged hosted-start precondition (${ordinary.detail})` };
    return pass(detail);
  }
  assert.equal(findManagedActor(stateDir, owner, child), undefined);
  assert.equal(launched.has(child), false);
  assert.equal(await audit(channel), undefined);
  assert.equal(reply.error.code, "failed-precondition");
  assert.match(reply.error.message, /no longer names the original parent grant|no longer live/);
  return pass(`issuance refused: ${JSON.stringify(reply.error)}; no child grant, connector or label record`);
}

async function legacy(channel: string): Promise<Cell> {
  const actor = "legacy_child";
  writeFileSync(join(root, ".cotal", "agents", `${actor}.md`), `---\nname: ${actor}\nagent: ${harness}\ncapabilities: [tags]\nallowSubscribe: [${channel}]\n---\n`);
  const reply = await manager.startAgent({ name: actor, events: false }, `${owner}.${launcher}`);
  assert.ok(reply.ok, reply.error);
  const row = findManagedActor(stateDir, owner, actor);
  const seat = await launched.get(actor);
  assert.ok(row && seat);
  assert.equal(row.parent, `${owner}.${launcher}`);
  assert.equal(row.originalDelegation, undefined);
  assert.deepEqual(row.scope, ["tags"]);
  assert.deepEqual(row.allowSubscribe, [channel]);
  return pass(await checkDenied(seat, channel));
}

async function missingTags(channel: string): Promise<Cell> {
  const uid = grant("scope_parent", parentScope, [channel]);
  const starter = await managerCaller("scope_parent", uid);
  const { seat } = await startChild(starter, "no_tags", [channel], []);
  const reply = await seat.invokeAdd(channel);
  const listing = await seat.agent.ep.listingCaller();
  const subject = /publishing to "([^"]+)"/.exec(showReply(reply))?.[1];
  const parsed = subject && parseEpSubject(subject);
  assert.ok(listing && parsed && parsed.plane === "request");
  assert.equal(subject, epRequestSubject(space, { route: { mode: "one" }, endpoint: "auth", command: "label-add", caller: listing, nonce: parsed.nonce }));
  const reason = `the call for auth.label-add was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${subject}". The responder may be perfectly healthy. The current credential did not authorize this route, command or target, and the broker does not say which; either no grant covers it, or it was granted after this connection authenticated, which still has its earlier permissions: reconnect and retry (SPEC 13.2)`;
  assert.deepEqual(reply, { content: [{ type: "text", text: `Couldn't invoke auth.label-add: permission-denied (outcome not-executed): ${reason}` }], isError: true });
  assert.equal(await audit(channel), undefined);
  return pass(showReply(reply));
}

async function missingRead(channel: string): Promise<Cell> {
  const uid = grant("read_parent", parentScope, []);
  const starter = await managerCaller("read_parent", uid);
  const reply = await starter.spawn("too_wide", [channel], ["tags"]);
  assert.ok(!reply.ok);
  assert.equal(reply.error.code, "failed-precondition");
  assert.match(reply.error.message, /HTTP 403:/);
  assert.match(reply.error.message, /would exceed.*(?:held when|spawner's grant)/);
  assert.ok(reply.error.message.includes(`read [${channel}]`));
  assert.equal(findManagedActor(stateDir, owner, "too_wide"), undefined);
  assert.equal(launched.has("too_wide"), false);
  const { seat } = await startChild(starter, "no_read", []);
  return pass(`over-wide issuance: ${JSON.stringify(reply.error)}; no-read child: ${await checkDenied(seat, channel)}`);
}

try {
  const creds = await startFixture();
  audit = await openAudit();
  await cell("CONTROL unproved managed root cannot tag through the connector", async () => {
    const channel = "labels.control";
    const seat = await operatorRoot(creds, channel);
    assert.equal(await audit(channel), undefined);
    return pass(await checkDenied(seat, channel));
  });
  const ordinary = await cell("POSITIVE 1 ordinary hosted child edits through its own connector", async () => {
    const channel = "labels.ordinary";
    const { seat } = await hostedPair("ordinary", "ordinary_child", channel);
    return positive(seat, channel);
  });
  await cell("POSITIVE 2 ordinary child edits after uninterrupted renewal", () => renewal("labels.renewal"));
  await cell("REFUSAL 1 starter replaced after observed spawn and before commit", () => replaceDuringStart("labels.race", ordinary));
  await cell("REFUSAL 2 parent tags removed and regranted; child stays connected", async () => {
    const channel = "labels.parent";
    const actor = "parent";
    const { seat, uid } = await hostedPair(actor, "parent_child", channel);
    return afterWithdrawal(seat, channel, narrowAndRestore(actor, uid, channel));
  });
  await cell("REFUSAL 3 grandparent tags removed and regranted; grandchild stays connected", async () => {
    const channel = "labels.ancestor";
    const actor = "ancestor";
    const uid = grant(actor, parentScope, [channel]);
    const parent = await startChild(await managerCaller(actor, uid), "middle", [channel], parentScope);
    const bearerCmd = parent.seat.agent.config.userAuth?.bearerCmd;
    assert.ok(bearerCmd);
    const child = await startChild(await managerCaller("middle", parent.row.lifecycleUid!, { bearerCmd }), "grandchild", [channel]);
    return afterWithdrawal(child.seat, channel, narrowAndRestore(actor, uid, channel));
  });
  await cell("REFUSAL 4 successor takes parent's alias; child stays connected", async () => {
    const channel = "labels.alias";
    const actor = "alias_parent";
    const { seat, uid } = await hostedPair(actor, "alias_child", channel);
    return afterWithdrawal(seat, channel, [["successor", () => {
      assert.equal(revokeActor(stateDir, owner, actor), true);
      assert.notEqual(grant(actor, parentScope, [channel]), uid);
    }]]);
  });
  await cell("REFUSAL 5 alias-only hosted child is not a root", () => legacy("labels.legacy"));
  await cell("REFUSAL 6a child's own issued grant lacks tags", () => missingTags("labels.scope"));
  await cell("REFUSAL 6b parent has tags but lacks channel read", () => missingRead("labels.read"));
} finally {
  try { for (const stop of stops.reverse()) await stop().catch(error => { counts.FAIL++; console.error("FAIL cleanup:", error.message); }); }
  finally { await fx.close(); }
}

console.log(`HOSTED DISPLAY LABELS: ${JSON.stringify(counts)}`);
emitSentinel({ passed: counts.PASS, failed: counts["EXPECTED-FAIL"] + counts.FAIL });
// The integrated run changes the expected tally only; every cell follows the same path.
assert.deepEqual(counts, expected);
if (counts["EXPECTED-FAIL"] || counts.FAIL) process.exitCode = 1;
