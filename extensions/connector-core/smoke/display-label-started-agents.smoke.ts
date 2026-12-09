/** Hosted Auth/Manager and real broker, with the launched connector on an in-memory MCP transport. Pins what display labels do for started agents today. */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  dialerFor, discardLaunchArtifacts, EpEnvelopeError, epRequestSubject, invokeCommand, isStreamNotFound, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity,
  parseEpSubject, registry, resolveDisplayLabelCall, resolveService, runAgentBearer, seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts,
  type AgentHandle, type Connector, type EpCaller, type LaunchOpts, type RemoteManagedAgentEnrollmentResult, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest, type RuntimeProvider,
} from "@cotal-ai/core";
import { aclEnv, configFromEnv, materialEnv, MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import {
  cotalAuthProvider, deriveOwnerForIdpSubject, ensurePinnedIdp, findInteractiveActor, findManagedActor,
  grantActor, loadOwnerSecret, startAuthService, type AuthServiceHandle,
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

const channels = ["labels.person", "labels.control", "labels.started", "labels.legacy", "labels.scope", "labels.read", "labels.invoke"];
const denial = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to use display labels on that channel." };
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
  return { agent, invokeAdd: (channel: string) => client.callTool({ name: "cotal_invoke", arguments: {
    endpoint: "auth", command: "label-add", args: { channel, tag }, timeoutMs: 4000,
  } }) };
}

type Seat = Awaited<ReturnType<typeof openConnector>>;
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
}

// A principal's own caller triple and the bearer that principal's own credential yields.
type Principal = { caller: EpCaller; token: string };

async function managerCaller(actor: string, uid: string) {
  const token = (await post<{ token: string }>("/exchange", { idpToken, actor, view: "manager-caller", managerInstanceId: state.instanceId })).token;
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
  return { caller, spawn };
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

// A started agent's own credential: the bearer command its launch wrote into its configuration.
async function startedPrincipal(seat: Seat, actor: string, uid: string): Promise<Principal> {
  const bearerCmd = seat.agent.config.userAuth?.bearerCmd;
  assert.ok(bearerCmd, `${actor}: the launched configuration carries its own bearer command`);
  return { caller: { owner, actor, uid }, token: await runAgentBearer(bearerCmd) };
}

// The label call as the shipped client makes it, on a connection that carries the principal's own bearer.
async function addLabel({ caller, token }: Principal, channel: string) {
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(servers)({ ...opts, servers, reconnect: false });
  stops.push(() => nc.close());
  const call = await resolveDisplayLabelCall(nc, space, { bearer: token, connId: String(opts.name), caller }, "add", 4000);
  return (await call({ channel, tag })).reply;
}

function showReply(reply: Awaited<ReturnType<Seat["invokeAdd"]>>) {
  if (!Array.isArray(reply.content)) return JSON.stringify(reply);
  const head = reply.content[0];
  return head?.type === "text" && typeof head.text === "string" ? head.text : JSON.stringify(reply);
}

// The stored record is read by a separate reader. A label stream that does not exist yet holds no record.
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
      if (isStreamNotFound(error) || (error instanceof JetStreamApiError && error.code === 10037)) return undefined;
      throw error;
    }
  };
}

let audit: Awaited<ReturnType<typeof openAudit>>;
let checked = 0;

async function checkDenied(who: Principal, channel: string) {
  const before = await audit(channel);
  const reply = await addLabel(who, channel);
  assert.ok(!reply.ok, `expected a refusal: ${JSON.stringify(reply)}`);
  assert.deepEqual(reply.error, denial);
  assert.deepEqual(await audit(channel), before, "refusal must not change the stored record");
  checked++;
  return JSON.stringify(reply.error);
}

const counts = { PASS: 0, FAIL: 0 };

async function cell(name: string, run: () => Promise<string>) {
  let kind: keyof typeof counts = "PASS";
  let detail: string;
  try { detail = await run(); }
  catch (error) { kind = "FAIL"; detail = error instanceof Error ? error.message : String(error); }
  counts[kind]++;
  console.log(`${kind} ${name}: ${detail}`);
}

async function hostedPair(actor: string, child: string, channel: string) {
  const uid = grant(actor, parentScope, [channel]);
  const starter = await managerCaller(actor, uid);
  return { uid, starter, ...(await startChild(starter, child, [channel])) };
}

async function person(channel: string) {
  const row = findInteractiveActor(stateDir, owner, launcher);
  assert.ok(row?.lifecycleUid);
  const who = { caller: { owner, actor: launcher, uid: row.lifecycleUid },
    token: (await post<{ token: string }>("/exchange", { idpToken, actor: launcher })).token };
  assert.equal(await audit(channel), undefined);
  const reply = await addLabel(who, channel);
  assert.ok(reply.ok);
  assert.deepEqual(reply.data, { channel, labelVersion: 1, status: "stored" });
  const record = await audit(channel) as { audit: { principal: { kind: string; generation: string } } };
  const { generation, ...principal } = record.audit.principal;
  assert.match(generation, /^[0-9a-f]{32}$/);
  assert.deepEqual({ ...record, audit: { ...record.audit, principal } },
    { kind: "channel-display-labels", v: 1, space, channel, version: 1, labels: [tag],
      audit: { operation: "add", tag, principal: { kind: "person", owner, actor: launcher, uid: row.lifecycleUid } } });
  checked++;
  return `${JSON.stringify(reply)}; stored record ${JSON.stringify(record)}`;
}

async function operatorRoot(channel: string) {
  const actor = "root_editor";
  const uid = mintLifecycleUid();
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor,
    lifecycleUid: uid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [], fresh: true, custody: { kind: "foreground" } });
  assert.equal(findManagedActor(stateDir, owner, actor)?.parent, undefined);
  assert.equal(await audit(channel), undefined);
  return checkDenied({ caller: { owner, actor, uid }, token: (await post<{ token: string }>("/exchange", { owner, actor, actorToken })).token }, channel);
}

async function legacy(channel: string) {
  const actor = "legacy_child";
  writeFileSync(join(root, ".cotal", "agents", `${actor}.md`), `---\nname: ${actor}\nagent: ${harness}\ncapabilities: [tags]\nallowSubscribe: [${channel}]\n---\n`);
  const reply = await manager.startAgent({ name: actor, events: false }, `${owner}.${launcher}`);
  assert.ok(reply.ok, reply.error);
  const row = findManagedActor(stateDir, owner, actor);
  const seat = await launched.get(actor);
  assert.ok(row?.lifecycleUid && seat);
  assert.equal(row.parent, `${owner}.${launcher}`);
  assert.equal(row.originalDelegation, undefined);
  assert.deepEqual(row.scope, ["tags"]);
  assert.deepEqual(row.allowSubscribe, [channel]);
  return checkDenied(await startedPrincipal(seat, actor, row.lifecycleUid), channel);
}

async function missingTags(channel: string) {
  const uid = grant("scope_parent", parentScope, [channel]);
  const starter = await managerCaller("scope_parent", uid);
  const { seat, row } = await startChild(starter, "no_tags", [channel], []);
  const who = await startedPrincipal(seat, "no_tags", row.lifecycleUid!);
  const error = await addLabel(who, channel).then(reply => assert.fail(`expected a refusal: ${JSON.stringify(reply)}`), (e: unknown) => e);
  assert.ok(error instanceof EpEnvelopeError, String(error));
  const subject = /publishing to "([^"]+)"/.exec(error.message)?.[1];
  const parsed = subject && parseEpSubject(subject);
  assert.ok(parsed && parsed.plane === "request" && parsed.route === "one" && parsed.rail, String(error));
  assert.deepEqual({ owner: parsed.caller.owner, actor: parsed.caller.actor, uid: parsed.caller.uid }, who.caller);
  assert.equal(subject, epRequestSubject(space, { route: { mode: "one" }, endpoint: "auth", command: "label-add", caller: parsed.caller, nonce: parsed.nonce }));
  const reason = `the call for auth.label-add was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${subject}". The responder may be perfectly healthy. The current credential did not authorize this route, command or target, and the broker does not say which; either no grant covers it, or it was granted after this connection authenticated, which still has its earlier permissions: reconnect and retry (SPEC 13.2)`;
  assert.deepEqual({ code: error.code, outcome: error.outcome, message: error.message }, { code: "permission-denied", outcome: "not-executed", message: reason });
  assert.equal(await audit(channel), undefined);
  checked++;
  return error.message;
}

async function missingRead(channel: string) {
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
  const { seat, row } = await startChild(starter, "no_read", []);
  return `over-wide issuance: ${JSON.stringify(reply.error)}; no-read child: ${await checkDenied(await startedPrincipal(seat, "no_read", row.lifecycleUid!), channel)}`;
}

async function genericInvoke(channel: string) {
  const { seat, row } = await hostedPair("invoker", "invoke_child", channel);
  const reply = await seat.invokeAdd(channel);
  const subject = /publishing to "([^"]+)"/.exec(showReply(reply))?.[1];
  const parsed = subject && parseEpSubject(subject);
  assert.ok(parsed && parsed.plane === "request" && parsed.route === "inst" && parsed.instanceId, JSON.stringify(reply));
  assert.equal(subject, epRequestSubject(space, { route: { mode: "inst", instanceId: parsed.instanceId }, endpoint: "auth", command: "label-add",
    caller: { owner, actor: "invoke_child", uid: row.lifecycleUid! }, nonce: parsed.nonce }));
  const reason = `the call for auth.label-add was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${subject}" (the instance rail for ${parsed.instanceId}). The responder may be perfectly healthy. The current credential did not authorize this route, command or target, and the broker does not say which; either no grant covers it, or it was granted after this connection authenticated, which still has its earlier permissions: reconnect and retry (SPEC 13.2)`;
  assert.deepEqual(reply, { content: [{ type: "text", text: `Couldn't invoke auth.label-add: permission-denied (outcome not-executed): ${reason}` }], isError: true });
  assert.equal(await audit(channel), undefined);
  checked++;
  return showReply(reply);
}

try {
  await startFixture();
  audit = await openAudit();
  await cell("CONTROL a person stores a label on this service", () => person("labels.person"));
  await cell("CONTROL a managed root that nobody started is refused", () => operatorRoot("labels.control"));
  // The step that lets a verified started agent edit labels turns this cell into the positive case.
  await cell("TODAY a started child with a recorded original edge is refused", async () => {
    const channel = "labels.started";
    const { seat, row } = await hostedPair("started", "started_child", channel);
    assert.equal(await audit(channel), undefined);
    return checkDenied(await startedPrincipal(seat, "started_child", row.lifecycleUid!), channel);
  });
  await cell("REFUSAL an alias-only child from an agent file is not a root", () => legacy("labels.legacy"));
  // The broker answers this one: the child holds no label publish right, and the client throws its refusal.
  await cell("REFUSAL a child whose own grant lacks tags is refused", () => missingTags("labels.scope"));
  await cell("REFUSAL a parent that holds tags but not the channel read cannot hand it on", () => missingRead("labels.read"));
  await cell("TODAY the generic invoke tool cannot reach a label command", () => genericInvoke("labels.invoke"));
} finally {
  try { for (const stop of stops.reverse()) await stop().catch(error => { counts.FAIL++; console.error("FAIL cleanup:", error.message); }); }
  finally { await fx.close(); }
}

console.log(`STARTED AGENT DISPLAY LABELS: ${JSON.stringify(counts)}; ${checked} stored-record comparisons`);
emitSentinel({ passed: counts.PASS, failed: counts.FAIL });
if (counts.FAIL) process.exitCode = 1;
assert.deepEqual(counts, { PASS: 7, FAIL: 0 });
assert.equal(checked, 7);
