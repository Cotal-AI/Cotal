/** Hosted Auth/Manager and real broker, with the launched connector on an in-memory MCP transport. Pins what display labels do for started agents today. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  channelBucket, chatStream, contractDigest, dialerFor, displayLabelBucket, displayLabelStream, discardLaunchArtifacts, DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE, EpEnvelopeError, epReplySubject, epRequestSubject, invokeCommand, isStreamNotFound, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity,
  parseEpSubject, registry, registryListingCaller, resolveDisplayLabelCall, resolveService, runAgentBearer, seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts,
  type AgentHandle, type Connector, type EpCaller, type EndpointReply, type IssuedCaller, type LaunchOpts, type RemoteManagedAgentEnrollmentResult, type RemoteManagerAuthorityMaterial,
  type RemoteManagerAuthorityRequest, type RuntimeProvider,
} from "@cotal-ai/core";
import { aclEnv, configFromEnv, materialEnv, MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import {
  actorLedgerDir, cotalAuthProvider, deriveOwnerForIdpSubject, ensurePinnedIdp, findActorUnified, findInteractiveActor, findManagedActor,
  grantActor, ledgerRowFilename, loadOwnerSecret, managedActorLedgerDir, narrowAttestedManagedChild, narrowManagedActor, newActorToken,
  restoreAttestedManagedChannels, revokeActor, revokeManagedActor, startAuthService, type ActorRow, type AuthServiceHandle,
} from "../../../implementations/auth/src/index.js";
import { runAgentBearerEntry } from "../../../implementations/auth/src/agent-bearer.js";
import { chatHolderHash } from "../../../implementations/auth/src/chat-session-authority.js";
import { currentDisplayLabelGrant } from "../../../implementations/auth/src/display-label-authority.js";
import { assertWithinRunDelegation, SpawnerGrantRefusal, withManagedGrantTransaction } from "../../../implementations/auth/src/ledger.js";
import { captureGrantOccurrence } from "../../../implementations/auth/src/managed-parent-admission.js";
import { assertManagedParentContinuity, captureManagedParent, type ManagedParentEdge } from "../../../implementations/auth/src/managed-parent-edge.js";
import { openAuthorityClient, remoteManagerRegistrationProof } from "../../../implementations/auth/src/authority-client.js";
import { Manager, managerClusterArtifacts, registerRemoteManagerAuthority } from "../../../implementations/manager/src/index.js";
import * as remote from "../../../implementations/manager/src/remote-authority.js";
import { registryService } from "../../../implementations/registry/src/host.js";
import { rightsUnanswered } from "./_unanswered-rights.js";

// The Manager re-execs its entrypoint for the stock bearer command at launch and on renewal.
if (process.argv[2] === "agent-bearer") {
  assert.ok(await runAgentBearerEntry(process.argv.slice(3)));
  process.exit(0);
}

const channels = ["labels.person", "labels.control", "labels.started", "labels.legacy", "labels.scope", "labels.read", "labels.invoke",
  "labels.withdrawn", "labels.ancestor", "labels.successor", "labels.lists", "labels.unreadchild", "labels.unreadparent", "labels.runedge", "labels.spawnedge",
  "labels.foreground", "labels.supplied", "labels.chat", "labels.ownrevoke", "labels.adminstarter", "labels.listperson", "labels.listown",
  "labels.malentry", "labels.malgrammar", "labels.malrole", "labels.malchild", "labels.malpair",
  "labels.midtags", "labels.midread", "labels.revokedroot", "labels.foreignroot", "labels.tool", "labels.toolrights", "labels.toolwithdrawn", "labels.toolclosed",
  "labels.readtags", "labels.readheld", "labels.unreadlistchild", "labels.unreadlistparent", "labels.batchfirst", "labels.batchsecond",
  "labels.hiddenvisible", "labels.hiddenexisting", "labels.adminsecond", "labels.midtagsecond", "labels.midreadsecond",
  "labels.cutownx", "labels.cutowny", "labels.cutchainx", "labels.cutchainy", "labels.restorex", "labels.restorey",
  "labels.cutscopex", "labels.cutscopey", "labels.cutfilex", "labels.cutfiley", "labels.localstart", "labels.localcut"];
const denial = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to use display labels on that channel." };
const unrecorded = { ...denial, message: "This agent can't use channel tags: there is no record of who started it. A signed-in person, or an agent with such a record, must start it through a Manager." };
const unreadableGrant = { code: "unavailable", outcome: "not-executed", message: "Display label authority could not be checked." };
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
let recording: string[] | undefined;
let afterLabelRead: ((subject: string, data: Uint8Array | string | undefined) => Promise<void>) | undefined;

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
    .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("1h").sign(privateKey);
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
  return {
    agent,
    invokeAdd: (channel: string) => client.callTool({ name: "cotal_invoke", arguments: {
      endpoint: "auth", command: "label-add", args: { channel, tag }, timeoutMs: 4000,
    } }),
    listTools: () => client.listTools(),
    listTags: (channels: string[]) => client.callTool({ name: "cotal_tags", arguments: { action: "list", channels } }),
    editTag: (action: EditAction, channel: string, value: string) => client.callTool({
      name: "cotal_tags", arguments: { action, channel, tag: value },
    }),
  };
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
  // Every agent this suite starts stays until the suite ends.
  manager = new Manager({ space, servers, workspaceRoot: root, runtime: harness, maxAgents: 100, remoteAuthority: {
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
    servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false }, registry: registryService,
    probeDisplayLabelWriter: recordLabelConnection });
  stops.push(() => service.close());
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  registerHarness();
  await startManager();
}

// A principal's own caller triple and the bearer that principal's own credential yields.
type Principal = { caller: EpCaller; token: string };

// A started agent that starts another uses its own bearer command with the manager-caller view.
async function managerCaller(actor: string, uid: string, bearerCmd?: string[], actorToken?: string) {
  const token = bearerCmd ? await runAgentBearer([...bearerCmd, "--manager-call", "--manager-instance", state.instanceId])
    : (await post<{ token: string }>("/exchange", { ...(actorToken === undefined ? { idpToken } : { owner, actorToken }), actor, view: "manager-caller", managerInstanceId: state.instanceId })).token;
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
  return { seat, row: { ...row, lifecycleUid: row.lifecycleUid } };
}

// A started agent's own credential: the bearer command its launch wrote into its configuration.
async function startedPrincipal(seat: Seat, actor: string, uid: string): Promise<Principal> {
  const bearerCmd = seat.agent.config.userAuth?.bearerCmd;
  assert.ok(bearerCmd, `${actor}: the launched configuration carries its own bearer command`);
  return { caller: { owner, actor, uid }, token: await runAgentBearer(bearerCmd) };
}

async function labelConnection(token: string) {
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(servers)({ ...opts, servers, reconnect: false });
  stops.push(() => nc.close());
  return { nc, connId: String(opts.name) };
}

type AuditAction = "add" | "remove" | "set";
type EditAction = AuditAction | "claim";

// The label call as the shipped client makes it, on a connection that carries the principal's own bearer.
async function prepareLabelCall({ caller, token }: Principal, action: EditAction) {
  const { nc, connId } = await labelConnection(token);
  return resolveDisplayLabelCall(nc, space, { bearer: token, connId, caller }, action, 4000);
}

async function addLabel(who: Principal, channel: string, action: EditAction = "add", value = tag) {
  return (await (await prepareLabelCall(who, action))({ channel, tag: value })).reply;
}

async function labelCommandContext({ caller, token }: Principal, commands: readonly string[]) {
  const { nc, connId } = await labelConnection(token);
  const issued = await registryListingCaller(nc, space, caller, { connId, exp: decodeJwt(token).exp });
  assert.ok(issued, "the credential's accepted row must be listed");
  const service = await resolveService(nc, space, "auth", caller, { commands, deadlineMs: 4000 });
  return { nc, issued, service };
}

async function prepareCommands(who: Principal, commands: readonly string[]) {
  const { nc, issued, service } = await labelCommandContext(who, commands);
  return (command: string, args: Record<string, unknown>) =>
    invokeCommand(nc, space, service, command, args, { caller: issued, noInstanceRepair: true, deadlineMs: 4000 })
      .then(result => ({ reply: result.reply }), (thrown: unknown) => ({ thrown }));
}

const brokerRefused = (thrown: unknown) => thrown instanceof EpEnvelopeError && thrown.code === "permission-denied" &&
  thrown.outcome === "not-executed" && thrown.message.includes("REFUSED BY THE BROKER");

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

type Send = (value: string) => Promise<EndpointReply>;

// A call prepared while the credential is current: it keeps the connection the child already holds.
async function heldSend(who: Principal, channel: string): Promise<Send> {
  const call = await prepareLabelCall(who, "add");
  return async value => (await call({ channel, tag: value })).reply;
}

// With `nonEmpty` the refusal starts from a stored record that holds a label; its labels, version and audit are compared afterwards.
async function checkRefused(send: Send, channel: string, { value = tag, nonEmpty = false, expected = denial } = {}) {
  const before = await audit(channel) as { labels: string[]; version: number; audit: unknown } | undefined;
  if (nonEmpty) assert.ok(before && before.version >= 1 && before.labels.length > 0, `the refusal must start from a non-empty record: ${JSON.stringify(before)}`);
  const reply = await send(value);
  assert.ok(!reply.ok, `expected a refusal: ${JSON.stringify(reply)}`);
  assert.deepEqual(reply.error, expected);
  await assertUnchanged(channel, before);
  return JSON.stringify(reply.error);
}

const checkDenied = (who: Principal, channel: string, options: { value?: string; nonEmpty?: boolean; expected?: typeof denial } = {}) =>
  checkRefused(value => addLabel(who, channel, "add", value), channel, options);

async function assertUnchanged(channel: string, before: { labels: string[]; version: number; audit: unknown } | undefined) {
  const after = await audit(channel) as typeof before;
  assert.deepEqual(after?.labels, before?.labels, "refusal must not change the labels");
  assert.deepEqual(after?.version, before?.version, "refusal must not change the version");
  assert.deepEqual(after?.audit, before?.audit, "refusal must not change the audit");
  assert.deepEqual(after, before, "refusal must not change the stored record");
  checked++;
}

// The stored record as the separate reader sees it, with the audit generation checked and set aside.
async function storedRecord(channel: string) {
  const record = await audit(channel) as { audit: { principal: { generation: string } } } | undefined;
  assert.ok(record, `${channel}: no stored record`);
  const { generation, ...principal } = record.audit.principal;
  assert.match(generation, /^[0-9a-f]{32}$/);
  return { ...record, audit: { ...record.audit, principal } };
}

async function assertStored(who: { caller: EpCaller }, channel: string, version: number, operation: AuditAction, value: string, labels: string[]) {
  assert.deepEqual(await storedRecord(channel), { kind: "channel-display-labels", v: 1, space, channel, version, labels,
    audit: { operation, tag: value, principal: { kind: "agent", ...who.caller } } });
  checked++;
}

// The precondition of every refusal after an edit: the child's own add succeeds and leaves a non-empty record.
async function firstEdit(who: Principal, channel: string, send: Send = value => addLabel(who, channel, "add", value)) {
  assert.equal(await audit(channel), undefined);
  const reply = await send(tag);
  assert.ok(reply.ok, `precondition: the child's own add must succeed first: ${JSON.stringify(reply)}`);
  assert.deepEqual(reply.data, { channel, labelVersion: 1, status: "stored" });
  await assertStored(who, channel, 1, "add", tag, [tag]);
}

// STAND-IN: wrap the label service's own broker connection to record subjects and, when armed, hold a completed row read.
function recordLabelConnection(nc: NatsConnection) {
  const request = nc.request.bind(nc), publish = nc.publish.bind(nc);
  nc.request = async (subject, data, opts) => {
    recording?.push(subject);
    const hold = afterLabelRead;
    if (!hold) return request(subject, data, opts);
    const reply = await request(subject, data, opts);
    await hold(subject, data);
    return reply;
  };
  nc.publish = ((subject: string, ...rest: unknown[]) => {
    recording?.push(subject);
    return (publish as (...args: unknown[]) => unknown)(subject, ...rest);
  }) as typeof nc.publish;
}

const labelClasses = ["discovery", "store state", "row read", "write", "other"] as const;
type LabelClass = typeof labelClasses[number];

function labelClassOf(subject: string): LabelClass {
  const stream = displayLabelStream(space);
  if (subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}` || subject === `$JS.API.STREAM.INFO.${chatStream(space)}`) return "discovery";
  if (subject === `$JS.API.STREAM.INFO.${stream}`) return "store state";
  if (subject === `$JS.API.STREAM.MSG.GET.${stream}`) return "row read";
  if (subject.startsWith(`$KV.${displayLabelBucket(space)}.`)) return "write";
  return "other";
}

// Every request subject the label service sent on its own connection while `run` was going, sorted by class.
async function observed<T>(run: () => Promise<T>) {
  const seen: string[] = [];
  recording = seen;
  const result = await run().finally(() => { recording = undefined; });
  const byClass = Object.fromEntries(labelClasses.map(name => [name, seen.filter(subject => labelClassOf(subject) === name)])) as Record<LabelClass, string[]>;
  const counted = Object.fromEntries(labelClasses.map(name => [name, byClass[name].length])) as Record<LabelClass, number>;
  const text = labelClasses.map(name => `${name}: ${byClass[name].length ? byClass[name].join(", ") : "none"}`).join("; ");
  return { result, byClass, counted, text };
}

async function launcherPrincipal(): Promise<Principal> {
  const row = findInteractiveActor(stateDir, owner, launcher);
  assert.ok(row?.lifecycleUid);
  return { caller: { owner, actor: launcher, uid: row.lifecycleUid },
    token: (await post<{ token: string }>("/exchange", { idpToken, actor: launcher })).token };
}

const listCommands = [DISPLAY_LABEL_COMMANDS.list, DISPLAY_LABEL_LIST_MANY] as const;
const listArgs = (own: string, second?: string) => [[DISPLAY_LABEL_COMMANDS.list, { channel: own }],
  [DISPLAY_LABEL_LIST_MANY, { channels: second === undefined ? [own] : [own, second] }]] as const;
type Ask = Awaited<ReturnType<typeof prepareCommands>>;

// The label service in Auth answers with the uniform denial and, on its own connection, sends no discovery, store-state or row-read request.
async function listsRefusedAtEntry(ask: Ask, own: string, second?: string, expected = denial) {
  for (const [command, args] of listArgs(own, second)) {
    const { result: answered, counted, text } = await observed(() => ask(command, args));
    assert.ok("reply" in answered && !answered.reply.ok, `${command}: ${JSON.stringify(answered)}; ${text}`);
    assert.deepEqual(answered.reply.error, expected);
    assert.equal(answered.reply.data, undefined);
    assert.deepEqual({ discovery: counted.discovery, "store state": counted["store state"], "row read": counted["row read"], write: counted.write },
      { discovery: 0, "store state": 0, "row read": 0, write: 0 }, `${command}: ${text}`);
    console.log(`  ${command}: ${answered.reply.error.code}; ${text}`);
  }
  return `both lists answered ${expected.code} before channel and label reads`;
}

async function listed(ask: Ask, command: typeof listCommands[number], args: Record<string, unknown>): Promise<unknown> {
  const answer = await ask(command, args);
  assert.ok("reply" in answer && answer.reply.ok, `${command}: ${JSON.stringify(answer)}`);
  return answer.reply.data;
}

async function bothLists(ask: Ask, channel: string, value: string) {
  const expected = { channel, labelVersion: 1, labels: [value] };
  for (const [command, args] of listArgs(channel)) {
    const { result, counted, text } = await observed(() => listed(ask, command, args));
    assert.deepEqual(result, command === "label-list" ? expected : { channels: [expected] });
    assert.ok(counted.discovery > 0 && counted["row read"] > 0, text);
  }
}

async function startedLists(seat: Seat, row: { actor: string; lifecycleUid: string }) {
  return prepareCommands(await startedPrincipal(seat, row.actor, row.lifecycleUid), listCommands);
}

async function comparePersonList(channel: string) {
  await seed(channel);
  const person = await prepareCommands(await launcherPrincipal(), listCommands);
  const expected = { channel, labelVersion: 1, labels: [personTag] };
  const personData = await listed(person, "label-list", { channel });
  assert.deepEqual(personData, expected);
  const { seat, row } = await hostedPair("tag_list_parent", "tag_list_child", channel);
  assert.deepEqual(await listed(await startedLists(seat, row), "label-list", { channel }), personData);
  const reply = await seat.listTags([`#${channel}`]);
  assert.deepEqual(reply, { content: [{ type: "text", text: `#${channel}: ${personTag}` }] });
  return "the MCP tool and direct list show the person's label; the direct reply also matches its version";
}

async function orderedBatch(first: string, second: string) {
  await seed(first);
  await seed(second);
  const person = await prepareCommands(await launcherPrincipal(), listCommands);
  const names = [second, first];
  const rows: unknown[] = [];
  for (const channel of names) {
    const data = await listed(person, "label-list", { channel });
    assert.deepEqual(data, { channel, labelVersion: 1, labels: [personTag] });
    rows.push(data);
  }
  const { seat, row } = await hostedPair("tag_batch_parent", "tag_batch_child", names);
  assert.deepEqual(await listed(await startedLists(seat, row), "label-list-many", { channels: names }), { channels: rows });
  assert.deepEqual(await seat.listTags(names), { content: [{ type: "text", text: names.map(channel => `#${channel}: ${personTag}`).join("\n") }] });
  return "both visible rows came back in request order";
}

// Match the person batch fixture: pin the same envelope id and compare the broker's reply bytes before parsing.
async function listWire({ nc, issued, service }: Awaited<ReturnType<typeof labelCommandContext>>,
  command: typeof listCommands[number], args: Record<string, unknown>) {
  const { endpoint, responder } = service;
  const contract = service.commands.get(command)?.contract;
  assert.ok(contract);
  const nonce = randomBytes(18).toString("base64url");
  const request = epRequestSubject(space, { endpoint, command, caller: issued, nonce, route: { mode: "one" } });
  const reply = epReplySubject(space, { endpoint, ...responder, caller: issued, nonce });
  const body = JSON.stringify({ v: 1, id: "label-hidden-names", class: "ephemeral", replyExpected: true,
    op: { endpoint, command, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest },
    from: { id: `${issued.owner}.${issued.actor}`, name: issued.actor }, bind: responder, args, deadlineMs: 4000 });
  const replies = nc.subscribe(reply, { max: 1, timeout: 4000 });
  try {
    nc.publish(request, new TextEncoder().encode(body));
    for await (const response of replies) return response.data;
    return assert.fail("the list did not answer");
  } finally { replies.unsubscribe(); }
}

async function hiddenNames(visible: string, hidden: string) {
  const absent = "labels.absent", alsoAbsent = "labels.absent-two";
  await seed(visible);
  await seed(hidden);
  const person = await prepareCommands(await launcherPrincipal(), listCommands);
  await bothLists(person, hidden, personTag);
  const { seat, row } = await hostedPair("tag_hidden_parent", "tag_hidden_child", visible);
  const context = await labelCommandContext(await startedPrincipal(seat, row.actor, row.lifecycleUid), listCommands);
  const ask = (command: typeof listCommands[number], args: Record<string, unknown>) => listWire(context, command, args);
  const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));
  assert.deepEqual(json(await ask("label-list", { channel: visible })), {
    v: 1, id: "label-hidden-names", ok: true, data: { channel: visible, labelVersion: 1, labels: [personTag] },
  });
  assert.deepEqual(json(await ask("label-list-many", { channels: [visible, hidden, absent] })), {
    v: 1, id: "label-hidden-names", ok: true, data: { channels: [{ channel: visible, labelVersion: 1, labels: [personTag] }] },
  });
  const { result, counted } = await observed(async () => ({
    existing: await ask("label-list", { channel: hidden }),
    missing: await ask("label-list", { channel: absent }),
    mixed: await ask("label-list-many", { channels: [hidden, absent] }),
    missingOnly: await ask("label-list-many", { channels: [absent, alsoAbsent] }),
  }));
  assert.deepEqual(json(result.existing), { v: 1, id: "label-hidden-names", ok: false, error: denial });
  assert.deepEqual(result.missing, result.existing);
  assert.deepEqual(json(result.mixed), { v: 1, id: "label-hidden-names", ok: true, data: { channels: [] } });
  assert.deepEqual(result.missingOnly, result.mixed);
  assert.deepEqual([counted.discovery, counted["row read"]], [0, 0]);
  return "unreadable names give the same answer whether present or absent";
}

async function afterStoredRead<T>(channel: string, run: () => Promise<T>, during: () => void | Promise<void>): Promise<T> {
  let pause: (() => void) | undefined, resume: (() => void) | undefined;
  const paused = new Promise<void>(resolve => { pause = resolve; });
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  const key = `$KV.${displayLabelBucket(space)}.channel.${channel}`;
  afterLabelRead = async (subject, data) => {
    if (subject !== `$JS.API.STREAM.MSG.GET.${displayLabelStream(space)}`) return;
    const body = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (!body.includes(key)) return;
    pause?.();
    await resumed;
  };
  try {
    const pending = run();
    await Promise.race([paused, pending.then(reply => assert.fail(`the list answered before its row read was held: ${JSON.stringify(reply)}`))]);
    try { await during(); }
    finally { resume?.(); }
    return await pending;
  } finally {
    afterLabelRead = undefined;
    resume?.();
  }
}

async function revokeDuringList(channel: string, remove: "tags" | "read") {
  const discarded = `${channel}-discarded`, remaining = `${channel}-remaining`;
  const { first, second: { seat, row } } = await narrowingChain(`held_${remove}`, [channel, discarded, remaining], ["admin", ...parentScope]);
  await seed(channel);
  const ask = await startedLists(seat, row);
  await bothLists(ask, channel, personTag);
  const before = await audit(channel);
  assert.ok(seat.agent.transportConnected);
  const [command, args] = listArgs(channel)[remove === "tags" ? 0 : 1];
  const identity = { owner, actor: first.row.actor, uid: first.row.lifecycleUid };
  const occurrence = captureGrantOccurrence(stateDir, identity)?.grantOccurrence;
  assert.ok(occurrence);
  const control = await afterStoredRead(channel, () => ask(command, args), () => changeAttestedReads(first.row, [channel, remaining]));
  assert.ok("reply" in control && control.reply.ok, JSON.stringify(control));
  const label = labelView(channel, [personTag]);
  assert.deepEqual(control.reply.data, remove === "tags" ? label : { channels: [label] });

  const reply = await afterStoredRead(channel, () => ask(command, args), () => remove === "tags"
    ? changeAttestedReads(first.row, [channel, remaining], "remove-tags")
    : changeAttestedReads(first.row, [remaining]));
  assert.ok("reply" in reply && !reply.reply.ok, JSON.stringify(reply));
  assert.deepEqual(reply.reply.error, denial);
  assert.equal(reply.reply.data, undefined);
  assert.equal(findManagedActor(stateDir, owner, first.row.actor)?.lifecycleUid, identity.uid);
  assert.equal(captureGrantOccurrence(stateDir, identity)?.grantOccurrence, occurrence);
  assert.ok(seat.agent.transportConnected);
  assert.deepEqual(await audit(channel), before);
  checked++;
  return `Auth withheld the row after the starter lost ${remove} during the read`;
}

// A person lists a channel: the recorder must see the discovery and the row read that the cells below require to be absent.
async function personListControl(channel: string) {
  const who = await launcherPrincipal();
  assert.equal(await audit(channel), undefined);
  const added = await addLabel(who, channel);
  assert.ok(added.ok, JSON.stringify(added));
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  const ask = await prepareCommands(who, listCommands);
  const { result: answered, counted, text, byClass } = await observed(() => ask("label-list", { channel }));
  assert.ok("reply" in answered && answered.reply.ok, `${JSON.stringify(answered)}; OBSERVED list: ${text}`);
  assert.deepEqual(answered.reply.data, { channel, labelVersion: 1, labels: [tag] });
  await assertUnchanged(channel, before);
  assert.ok(counted.discovery >= 1 && counted["row read"] >= 1, `the recorder is blind to a person's list: OBSERVED list: ${text}`);
  assert.equal(byClass.write.length, 0, `a list wrote: ${text}`);
  return `the reply carries ${JSON.stringify(answered.reply.data)}; OBSERVED list: ${text}`;
}

const counts = { PASS: 0, FAIL: 0, NOT_REACHED: 0 };

// A step that a refusal cell needs before it can ask its question. A fault in it says the question was never asked: the cell is NOT REACHED, which is
// neither a pass nor a refusal that failed.
class NotReached extends Error { constructor(readonly step: string, message: string) { super(message); } }
async function setup<T>(step: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw new NotReached(step, error instanceof Error ? error.message : String(error)); }
}

async function stopFrom(first: number) {
  for (const stop of stops.splice(first).reverse()) await stop().catch(error => { counts.FAIL++; console.error("FAIL cleanup:", error.message); });
}

// A cell's agents and connections stop with it, so that they do not slow the sign-ins of later cells down.
async function cell(name: string, run: () => Promise<string>) {
  const first = stops.length;
  let kind: keyof typeof counts = "PASS";
  let detail: string;
  try { detail = await run(); }
  catch (error) {
    kind = error instanceof NotReached ? "NOT_REACHED" : "FAIL";
    detail = error instanceof NotReached ? `at step "${error.step}": ${error.message}` : error instanceof Error ? error.message : String(error);
  }
  counts[kind]++;
  console.log(`${kind.replace("_", " ")} ${name}: ${detail}`);
  await stopFrom(first);
}

async function hostedPair(actor: string, child: string, channel: string | string[]) {
  const read = typeof channel === "string" ? [channel] : channel;
  const uid = grant(actor, parentScope, read);
  const starter = await managerCaller(actor, uid);
  return { uid, starter, ...(await startChild(starter, child, read)) };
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

const personTag = "seed:person";

// Store a label through the person's own credential.
async function seed(channel: string) {
  const reply = await addLabel(await launcherPrincipal(), channel, "add", personTag);
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.deepEqual(reply.data, { channel, labelVersion: 1, status: "stored" });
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
  const who = await startedPrincipal(seat, actor, row.lifecycleUid);
  await checkDenied(who, channel, { expected: unrecorded });
  await seed(channel);
  return listsRefusedWithControl(who, channel, "legacy", unrecorded);
}

const localInstance = mintLifecycleUid();
const startFile = (actor: string) => join(stateDir, "parent-evidence", `start.${contractDigest([owner, actor]).slice(7)}.json`);
let localStarts = 0;

// The grant that the Manager of `cotal up --user-auth` writes for a served spawn. The caller is the starter's own, as the broker named it.
async function localGrant(starter: EpCaller, actor: string, read: string[], { uid = mintLifecycleUid(), scope = ["tags"], started = true, parent = starter.actor, custody = "local-manager" as "local-manager" | "foreground" } = {}) {
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor, lifecycleUid: uid,
    scope, allowSubscribe: read, allowPublish: [], parent: `${owner}.${parent}`,
    custody: custody === "foreground" ? { kind: custody } : { kind: custody, instanceId: localInstance },
    ...(started ? { start: { caller: starter, subject: `local-start.${++localStarts}` } } : {}) });
  return { caller: { owner, actor, uid }, actorToken };
}

async function localAgent(...args: Parameters<typeof localGrant>): Promise<Principal & { actorToken: string }> {
  const { caller, actorToken } = await localGrant(...args);
  return { caller, actorToken, token: (await post<{ token: string }>("/exchange", { owner, actor: caller.actor, actorToken })).token };
}

// The caller that a Manager sees when this agent asks it to start another one.
const asStarter = async ({ caller, actorToken }: { caller: EpCaller; actorToken: string }) =>
  (await managerCaller(caller.actor, caller.uid, undefined, actorToken)).caller;

// The label service's own check of the live grant, without a sign-in of the agent.
const liveGrant = (caller: EpCaller) => currentDisplayLabelGrant(space, stateDir, { ...caller, generation: "0".repeat(32) } as IssuedCaller, false);
const isUnrecorded = (error: unknown) => error instanceof EpEnvelopeError && error.code === "permission-denied" && error.message === unrecorded.message;

async function localStart(channel: string) {
  const starter = await managerCaller("local_parent", grant("local_parent", parentScope, [channel]));
  const first = await localAgent(starter.caller, "local_child", [channel], { scope: parentScope });
  assert.equal(findManagedActor(stateDir, owner, "local_child")?.originalDelegation, undefined);
  await firstEdit(first, channel);
  await bothLists(await prepareCommands(first, listCommands), channel, tag);
  const second = await localAgent(await asStarter(first), "local_grandchild", [channel]);
  const reply = await addLabel(second, channel, "set", "status:done");
  assert.ok(reply.ok, JSON.stringify(reply));
  await assertStored(second, channel, 2, "set", "status:done", ["status:done"]);
  const plain = await localAgent(starter.caller, "local_plain", [channel], { started: false });
  await checkDenied(plain, channel, { nonEmpty: true, expected: unrecorded });
  return "the agent and the one it started edit on their records; the same grant without a start is refused by name";
}

async function localKeeps() {
  const channel = "labels.localkeep";
  const starter = await managerCaller("keep_parent", grant("keep_parent", parentScope, [channel]));
  const first = await localGrant(starter.caller, "keep_child", [channel], { scope: parentScope });
  const second = await localGrant(await asStarter(first), "keep_grandchild", [channel]);
  assert.ok(liveGrant(first.caller)?.canRead(channel) && liveGrant(second.caller)?.canRead(channel));
  const before = readFileSync(startFile("keep_child"), "utf8");
  const sameLife = { uid: first.caller.uid, scope: parentScope };
  await localGrant(starter.caller, "keep_child", [channel], { ...sameLife, started: false });
  await localGrant(starter.caller, "keep_child", [channel], sameLife);
  assert.equal(readFileSync(startFile("keep_child"), "utf8"), before);
  assert.ok(liveGrant(first.caller)?.canRead(channel));
  assert.throws(() => liveGrant(second.caller), /no longer names the original parent grant/);
  const next = await localGrant(starter.caller, "keep_child", [channel], { scope: parentScope, started: false });
  assert.equal(existsSync(startFile("keep_child")), false);
  assert.throws(() => liveGrant(next.caller), isUnrecorded);
  return "the same lifecycle keeps its first record byte for byte; the agent below a rewritten grant is refused; a new lifecycle without a start has none";
}

async function localProof() {
  const channel = "labels.localproof";
  const uid = grant("proof_parent", parentScope, [channel]);
  const { caller } = await managerCaller("proof_parent", uid);
  const recorded = async (name: string, starter: EpCaller, options: Parameters<typeof localGrant>[3] = {}) => {
    await localGrant(starter, name, [channel], options);
    return existsSync(startFile(name));
  };
  assert.equal(await recorded("proof_control", caller), true);
  const other = await managerCaller("proof_other", grant("proof_other", parentScope, [channel]));
  const { generation, ...legacy } = caller;
  assert.match(generation, /^[0-9a-f]{32}$/);
  const refused = {
    "a caller without a generation": await recorded("proof_legacy", legacy),
    "a generation that no sign-in was given": await recorded("proof_generation", { ...caller, generation: randomBytes(16).toString("hex") } as IssuedCaller),
    "another lifecycle of the starter": await recorded("proof_lifecycle", { ...caller, uid: mintLifecycleUid() } as IssuedCaller),
    "a caller who is not the agent's starter": await recorded("proof_starter", other.caller, { parent: "proof_parent" }),
    "a foreground start": await recorded("proof_foreground", caller, { custody: "foreground" }),
    "a starter without a record": await (async () => {
      const plain = await localGrant(caller, "proof_plain", [channel], { scope: parentScope, started: false });
      return recorded("proof_below_plain", await asStarter(plain));
    })(),
    "a sign-in under a grant that was replaced since": await (async () => {
      grant("proof_parent", ["spawn", "run"], [channel], uid);
      grant("proof_parent", parentScope, [channel], uid);
      return recorded("proof_replaced", caller);
    })(),
  };
  assert.deepEqual(Object.values(refused), Object.values(refused).map(() => false), JSON.stringify(refused));
  const again = await managerCaller("proof_parent", uid);
  assert.equal(await recorded("proof_again", again.caller), true);
  return `no record for ${Object.keys(refused).join(", ")}; a new sign-in under the same grant gets one`;
}

async function localUnwritten(channel: string) {
  const starter = await managerCaller("unwritten_parent", grant("unwritten_parent", parentScope, [channel]));
  // A folder at the record's own path: the record can't take that name, and every other file can still be written.
  mkdirSync(startFile("unwritten_child"));
  const agent = await localAgent(starter.caller, "unwritten_child", [channel]);
  rmdirSync(startFile("unwritten_child"));
  assert.equal(findManagedActor(stateDir, owner, "unwritten_child")?.lifecycleUid, agent.caller.uid);
  await checkDenied(agent, channel, { nonEmpty: true, expected: unrecorded });
  await localGrant(starter.caller, "unwritten_control", [channel]);
  assert.ok(existsSync(startFile("unwritten_control")));
  return "the agent starts and signs in, and its label call is refused by name; the starter's next agent gets its record";
}

async function localRecords() {
  const channel = "labels.localrecord", actor = "record_child";
  const starter = await managerCaller("record_parent", grant("record_parent", parentScope, [channel]));
  const { caller } = await localGrant(starter.caller, actor, [channel]);
  const file = startFile(actor), saved = readFileSync(file, "utf8");
  type Stored = { space: string; child: { lifecycleUid: string }; parent: { actor: string; generation: string }; occurrence: { kind: string } };
  const withRecord = <T>(text: string, run: () => T): T => {
    writeFileSync(file, text);
    try { return run(); } finally { writeFileSync(file, saved); }
  };
  const edited = (change: (row: Stored) => void) => { const row = JSON.parse(saved) as Stored; change(row); return JSON.stringify(row); };
  assert.ok(liveGrant(caller)?.canRead(channel));
  const none = [edited(row => { row.space = "another"; }), edited(row => { row.child.lifecycleUid = mintLifecycleUid(); }), edited(row => { row.parent.actor = "proof_other"; })];
  for (const text of none) withRecord(text, () => assert.throws(() => liveGrant(caller), isUnrecorded));
  const damaged = ["{", "null", edited(row => { Object.assign(row, { ceiling: {} }); })];
  for (const text of damaged) withRecord(text, () => assert.throws(() => liveGrant(caller), /start record is malformed/));
  for (const text of [edited(row => { row.occurrence.kind = "manifest"; }), edited(row => { row.parent.generation = "x"; })])
    withRecord(text, () => assert.throws(() => liveGrant(caller), (error: unknown) => error instanceof Error && !isUnrecorded(error)));
  assert.ok(liveGrant(caller)?.canRead(channel));
  assert.equal(revokeManagedActor(stateDir, owner, actor), true);
  assert.equal(existsSync(file), false);
  return "a record of another space, lifecycle or starter is none; a damaged one is an error and never counts as missing; it goes with the grant";
}

async function localCut(channel: string) {
  const uid = grant("local_cut_parent", parentScope, [channel]);
  const starter = await managerCaller("local_cut_parent", uid);
  const first = await localAgent(starter.caller, "local_cut_child", [channel], { scope: parentScope });
  const second = await localAgent(await asStarter(first), "local_cut_grandchild", [channel]);
  const send = await heldSend(second, channel);
  await firstEdit(second, channel, send);
  const row = findManagedActor(stateDir, owner, "local_cut_child");
  assert.ok(row);
  narrowManagedActor(stateDir, { owner, actor: row.actor, lifecycleUid: first.caller.uid }, row, { scope: row.scope.filter(right => right !== "tags") });
  await checkRefused(send, channel, { value: "status:cut", nonEmpty: true });
  const control = await localAgent(starter.caller, "local_cut_control", [channel]);
  const kept = await heldSend(control, channel);
  assert.ok((await kept("status:control")).ok);
  assert.equal(revokeActor(stateDir, owner, "local_cut_parent"), true);
  await checkRefused(kept, channel, { value: "status:gone", nonEmpty: true });
  return "the agent below loses tags with its starter, on the connection it holds; revoking the person's grant ends the other one too";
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
  // The tool reads this same opening to say that a session from before the command needs a new sign-in.
  const claim = await addLabel(who, channel, "claim").then(reply => assert.fail(`expected a refusal: ${JSON.stringify(reply)}`), (e: unknown) => e);
  assert.ok(claim instanceof EpEnvelopeError && claim.code === "permission-denied" && claim.outcome === "not-executed" &&
    claim.message.startsWith("the call for auth.label-claim was REFUSED BY THE BROKER,"), String(claim));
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

// The starter's grant is rewritten without tags and then with them again, both times under the same lifecycle.
async function narrowAndRestore(send: Send, channel: string, actor: string, uid: string) {
  assert.equal(grant(actor, ["spawn", "run"], [channel], uid), uid);
  const removed = await checkRefused(send, channel, { value: "status:removed", nonEmpty: true });
  assert.equal(grant(actor, parentScope, [channel], uid), uid);
  return `tags removed: ${removed}; granted again: ${await checkRefused(send, channel, { value: "status:regranted", nonEmpty: true })}`;
}

async function startedSender(seat: Seat, actor: string, uid: string, channel: string) {
  const who = await startedPrincipal(seat, actor, uid);
  return { who, send: await heldSend(who, channel) };
}

async function withdrawn(channel: string) {
  const actor = "withdrawn_parent";
  const { seat, row, uid } = await hostedPair(actor, "withdrawn_child", channel);
  const { who, send } = await startedSender(seat, "withdrawn_child", row.lifecycleUid, channel);
  await firstEdit(who, channel, send);
  const ask = await prepareCommands(who, listCommands);
  await bothLists(ask, channel, tag);
  assert.equal(grant(actor, ["spawn", "run"], [channel], uid), uid);
  const removed = await checkRefused(send, channel, { value: "status:removed", nonEmpty: true });
  await listsRefusedAtEntry(ask, channel);
  assert.equal(grant(actor, parentScope, [channel], uid), uid);
  const restored = await checkRefused(send, channel, { value: "status:regranted", nonEmpty: true });
  await listsRefusedAtEntry(ask, channel);
  assert.ok(seat.agent.transportConnected, "the child stays connected");
  return `edits and both lists are refused after withdrawal and re-grant: ${removed}; ${restored}`;
}

async function toolOffered(channel: string) {
  const { seat, starter } = await hostedPair("tag_tools_parent", "tag_tools_child", channel);
  const without = await startChild(starter, "tag_tools_without", [channel], []);
  const [withTags, withoutTags] = await Promise.all([seat.listTools(), without.seat.listTools()]);
  assert.ok(withTags.tools.some(tool => tool.name === "cotal_tags"));
  assert.ok(withoutTags.tools.some(tool => tool.name === "cotal_invoke"), "the session without tags still lists its tools");
  assert.ok(!withoutTags.tools.some(tool => tool.name === "cotal_tags"));
  return "the connector offers cotal_tags only to the child with tags";
}

// No delivery service runs here, so a session's question about its current rights ends without an answer.
async function toolWithoutRights(channel: string) {
  const actor = "tag_rights_child";
  const { seat, starter, row } = await hostedPair("tag_rights_parent", actor, channel);
  const without = await startChild(starter, "tag_rights_without", [channel], []);
  const unanswered = await Promise.all([seat, without.seat].map(({ agent }) => rightsUnanswered(agent["ep"])));
  if (!unanswered.every(Boolean)) throw new NotReached("current rights unanswered", "a session's question about its live rights never failed");
  const [withTags, withoutTags] = await Promise.all([seat.listTools(), without.seat.listTools()]);
  assert.ok(withTags.tools.some(tool => tool.name === "cotal_tags"), "the child with tags must keep cotal_tags");
  assert.ok(withoutTags.tools.some(tool => tool.name === "cotal_invoke"), "the session without tags still lists its tools");
  assert.ok(!withoutTags.tools.some(tool => tool.name === "cotal_tags"));
  const reply = await seat.editTag("add", channel, tag);
  assert.deepEqual(reply, { content: [{ type: "text", text: `Saved the tag change for ${tag} on #${channel} (label version 1).` }] });
  await assertStored({ caller: { owner, actor, uid: row.lifecycleUid } }, channel, 1, "add", tag, [tag]);
  return "the child with tags keeps cotal_tags and Auth stores its edit; the child without tags is not offered it";
}

async function toolEdits(channel: string) {
  const actor = "tag_edit_child";
  const { seat, row } = await hostedPair("tag_edit_parent", actor, channel);
  assert.ok(row.lifecycleUid);
  const who = { caller: { owner, actor, uid: row.lifecycleUid } };
  assert.equal(await audit(channel), undefined);
  for (const [action, value, version, labels] of [["add", tag, 1, [tag]], ["set", "status:done", 2, ["status:done"]], ["remove", "status:done", 3, []]] as const) {
    const reply = await seat.editTag(action, `#${channel}`, value);
    assert.deepEqual(reply, { content: [{ type: "text", text: `Saved the tag change for ${value} on #${channel} (label version ${version}).` }] });
    await assertStored(who, channel, version, action, value, [...labels]);
    if (action === "add") {
      const before = await audit(channel);
      const duplicate = await seat.editTag("add", channel, value);
      assert.deepEqual(duplicate, { content: [{ type: "text", text: `Nothing to change for ${value} on #${channel} (label version 1).` }] });
      assert.deepEqual(await audit(channel), before, "a duplicate must not change the stored record");
      checked++;
    }
  }
  const own = `owner:${actor}`;
  const claim = async (value: string) => { const reply = await seat.editTag("claim", channel, value); assert.ok(!reply.isError, showReply(reply)); return showReply(reply); };
  assert.equal(await claim(own), `You have it: saved ${own} on #${channel} (label version 4).`);
  await assertStored(who, channel, 4, "add", own, [own]);
  const held = await audit(channel);
  assert.equal(await claim(own), `${own} is already on #${channel} (label version 4). If you did not put it there, somebody else uses the same tag.`);
  assert.equal(await claim("owner:somebody_else"), `Taken: #${channel} already has ${own} (label version 4). Nothing was changed.`);
  assert.deepEqual(await audit(channel), held, "a repeated and a refused claim must not change the stored record");
  checked++;
  return "Auth saved add, set, remove and claim at versions 1 to 4 with the child in the audit; the duplicate add, the repeated claim and the taken claim changed nothing";
}

async function toolWithdrawn(channel: string) {
  const parent = "tag_revoke_parent", actor = "tag_revoke_child";
  const { seat, row, uid } = await hostedPair(parent, actor, channel);
  assert.ok(row.lifecycleUid);
  const edit = () => seat.editTag("add", channel, tag);
  const control = await edit();
  assert.deepEqual(control, { content: [{ type: "text", text: `Saved the tag change for ${tag} on #${channel} (label version 1).` }] });
  const removed = await seat.editTag("remove", channel, tag);
  assert.deepEqual(removed, { content: [{ type: "text", text: `Saved the tag change for ${tag} on #${channel} (label version 2).` }] });
  await assertStored({ caller: { owner, actor, uid: row.lifecycleUid } }, channel, 2, "remove", tag, []);
  const before = await audit(channel);
  let disconnected = false;
  const watch = ({ connected }: { connected: boolean }) => { if (!connected) disconnected = true; };
  seat.agent.on("transport", watch);
  try {
    assert.equal(grant(parent, ["spawn", "run"], [channel], uid), uid);
    const reply = await edit();
    assert.deepEqual(reply, { content: [{ type: "text", text: `${denial.code}: ${denial.message}` }], isError: true });
    assert.ok(seat.agent.transportConnected && !disconnected, "the child stays connected");
    assert.deepEqual(await audit(channel), before, "a refused edit must not change the stored record");
    checked++;
    return showReply(reply);
  } finally { seat.agent.off("transport", watch); }
}

async function toolWithoutAuth(channel: string) {
  const actor = "tag_closed_child";
  const { seat, row } = await hostedPair("tag_closed_parent", actor, channel);
  assert.ok(row.lifecycleUid);
  const edit = () => seat.editTag("add", channel, tag);
  const control = await edit();
  assert.deepEqual(control, { content: [{ type: "text", text: `Saved the tag change for ${tag} on #${channel} (label version 1).` }] });
  await assertStored({ caller: { owner, actor, uid: row.lifecycleUid } }, channel, 1, "add", tag, [tag]);
  const removed = await seat.editTag("remove", channel, tag);
  assert.deepEqual(removed, { content: [{ type: "text", text: `Saved the tag change for ${tag} on #${channel} (label version 2).` }] });
  await assertStored({ caller: { owner, actor, uid: row.lifecycleUid } }, channel, 2, "remove", tag, []);
  const before = await audit(channel);
  await service.close();
  assert.ok(seat.agent.transportConnected, "the child's connection is live after Auth closes");
  const reply = await edit();
  const text = showReply(reply);
  assert.equal(reply.isError, true);
  assert.match(text, /^deadline-exceeded: no describe reply from auth within \d+ms on the ep rail$/);
  assert.doesNotMatch(text, /may have been made/);
  assert.ok(seat.agent.transportConnected, "discovery failed while the child's connection was live");
  assert.deepEqual(await audit(channel), before, "failed discovery must not change the stored record");
  checked++;
  return text;
}

async function ancestor(channel: string) {
  const actor = "ancestor_root";
  const uid = grant(actor, parentScope, [channel]);
  const middle = await startChild(await managerCaller(actor, uid), "ancestor_middle", [channel], parentScope);
  const bearerCmd = middle.seat.agent.config.userAuth?.bearerCmd;
  assert.ok(bearerCmd);
  const child = await startChild(await managerCaller("ancestor_middle", middle.row.lifecycleUid!, bearerCmd), "ancestor_child", [channel]);
  const { who, send } = await startedSender(child.seat, "ancestor_child", child.row.lifecycleUid!, channel);
  await firstEdit(who, channel, send);
  const detail = await narrowAndRestore(send, channel, actor, uid);
  assert.ok(child.seat.agent.transportConnected, "the grandchild stays connected");
  return detail;
}

async function changeAttestedReads(row: { actor: string; lifecycleUid: string }, allowSubscribe: string[],
  change: "narrow" | "restore" | "remove-tags" = "narrow") {
  const { actor, lifecycleUid } = row;
  const expected = findManagedActor(stateDir, owner, actor);
  assert.ok(expected?.originalDelegation && expected.lifecycleUid === lifecycleUid);
  const target = { owner, actor, lifecycleUid };
  const scope = change === "remove-tags" ? expected.scope.filter(capability => capability !== "tags") : expected.scope;
  const updated = change === "restore"
    ? restoreAttestedManagedChannels(stateDir, target, expected, { allowSubscribe }, (await service.resolvePluginChannelState(space)).enabled)
    : narrowAttestedManagedChild(stateDir, target, expected, { allowSubscribe, scope });
  assert.equal(updated.lifecycleUid, lifecycleUid);
  assert.deepEqual(updated.originalDelegation, expected.originalDelegation);
  assert.deepEqual(updated.allowSubscribe, allowSubscribe);
  assert.deepEqual(updated.scope, scope);
}

type Started = Awaited<ReturnType<typeof startChild>>;
const labelView = (channel: string, labels = [tag], labelVersion = 1) => ({ channel, labelVersion, labels });

async function heldTagger({ seat, row }: Started, names: string[], secondTag?: string) {
  const who = await startedPrincipal(seat, row.actor, row.lifecycleUid);
  const ask = await prepareCommands(who, [DISPLAY_LABEL_COMMANDS.add, ...listCommands]);
  const send = (channel: string): Send => async value => {
    const answer = await ask(DISPLAY_LABEL_COMMANDS.add, { channel, tag: value });
    if ("reply" in answer) return answer.reply;
    throw answer.thrown;
  };
  const rows: ReturnType<typeof labelView>[] = [];
  for (const channel of names) {
    let expected = labelView(channel);
    if (secondTag === undefined) await firstEdit(who, channel, send(channel));
    else expected = await nextLabel({ who, send }, channel, secondTag);
    rows.push(expected);
    assert.deepEqual(await listed(ask, "label-list", { channel }), expected);
  }
  assert.deepEqual(await listed(ask, "label-list-many", { channels: names }), { channels: rows });
  return { who, send, ask };
}

type HeldTagger = Awaited<ReturnType<typeof heldTagger>>;

async function nextLabel(agent: { who: Principal; send: (channel: string) => Send }, channel: string, value: string) {
  const reply = await agent.send(channel)(value);
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.deepEqual(reply.data, { channel, labelVersion: 2, status: "stored" });
  const labels = [tag, value].sort();
  await assertStored(agent.who, channel, 2, "add", value, labels);
  return labelView(channel, labels, 2);
}

async function refuseHeldTags({ send, ask }: HeldTagger, channel: string, mode: "single" | "both" = "both", expected = denial) {
  await checkRefused(send(channel), channel, { value: "status:refused", nonEmpty: true, expected });
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  if (mode === "both") await listsRefusedAtEntry(ask, channel, undefined, expected);
  else {
    const answer = await ask("label-list", { channel });
    assert.ok("reply" in answer && !answer.reply.ok, JSON.stringify(answer));
    assert.deepEqual(answer.reply.error, expected);
    assert.equal(answer.reply.data, undefined);
  }
  await assertUnchanged(channel, before);
}

async function narrowingChain(prefix: string, names: string[], scope = parentScope) {
  const root = `${prefix}_root`;
  const first = await startChild(await managerCaller(root, grant(root, scope, names)), `${prefix}_first`, names, scope);
  const bearerCmd = first.seat.agent.config.userAuth?.bearerCmd;
  assert.ok(bearerCmd);
  const second = await startChild(await managerCaller(first.row.actor, first.row.lifecycleUid, bearerCmd), `${prefix}_second`, names);
  return { first, second };
}

async function narrowOwn(x: string, y: string) {
  const child = await hostedPair("cut_own_parent", "cut_own_child", [x, y]);
  const agent = await heldTagger(child, [x, y]);
  await changeAttestedReads(child.row, [x]);
  const kept = await nextLabel(agent, x, "status:kept");
  assert.deepEqual(await listed(agent.ask, "label-list", { channel: x }), kept);
  await refuseHeldTags(agent, y, "single");
  assert.deepEqual(await listed(agent.ask, "label-list-many", { channels: [x, y] }), { channels: [kept] });
  await changeAttestedReads(child.row, [x, y], "restore");
  const restored = await nextLabel(agent, y, "status:restored");
  assert.deepEqual(await listed(agent.ask, "label-list-many", { channels: [x, y] }), { channels: [kept, restored] });
  return "the held session kept X, lost Y, and recovered Y after restoration";
}

async function narrowChain(x: string, y: string) {
  const { first, second } = await narrowingChain("cut_chain", [x, y]);
  const agent = await heldTagger(second, [x, y]);
  await changeAttestedReads(first.row, [x]);
  await refuseHeldTags(agent, x);
  await changeAttestedReads(second.row, [x]);
  const kept = await nextLabel(agent, x, "status:kept");
  assert.deepEqual(await listed(agent.ask, "label-list", { channel: x }), kept);
  await refuseHeldTags(agent, y, "single");
  assert.deepEqual(await listed(agent.ask, "label-list-many", { channels: [x, y] }), { channels: [kept] });
  return "both grants had to fit before the descendant could tag X again";
}

async function restoreStarter(x: string, y: string) {
  const { first, second } = await narrowingChain("restore_cut", [x, y]);
  const agent = await heldTagger(second, [x, y]);
  await changeAttestedReads(first.row, [x]);
  await refuseHeldTags(agent, y);
  await changeAttestedReads(first.row, [x, y], "restore");
  assert.deepEqual(findManagedActor(stateDir, owner, second.row.actor), second.row);
  const restored = await nextLabel(agent, y, "status:restored");
  assert.deepEqual(await listed(agent.ask, "label-list", { channel: y }), restored);
  assert.deepEqual(await listed(agent.ask, "label-list-many", { channels: [x, y] }), { channels: [labelView(x), restored] });
  return "restoring the starter's channel restored the descendant's tag access";
}

async function restoreWithoutTags(x: string, y: string) {
  const { first, second } = await narrowingChain("cut_scope", [x, y]);
  const starter = await heldTagger(first, [x, y]);
  const child = await heldTagger(second, [x, y], "status:second");
  await changeAttestedReads(first.row, [x], "remove-tags");
  for (const agent of [starter, child]) await refuseHeldTags(agent, x);
  await changeAttestedReads(first.row, [x, y], "restore");
  for (const agent of [starter, child]) {
    await refuseHeldTags(agent, x);
    await refuseHeldTags(agent, y);
  }
  return "both agents stay refused after both channels are restored to the starter";
}

async function replacedRestriction(x: string, y: string) {
  const { first, second } = await narrowingChain("cut_file", [x, y]);
  const agent = await heldTagger(second, [x, y]);
  await changeAttestedReads(first.row, [x]);
  await changeAttestedReads(second.row, [x]);
  await nextLabel(agent, x, "status:kept");
  const path = join(managedActorLedgerDir(stateDir), ledgerRowFilename(owner, first.row.actor));
  const original = readFileSync(path), copy = `${path}.copy`;
  writeFileSync(copy, original, { flag: "wx", mode: 0o600 });
  renameSync(copy, path);
  assert.deepEqual(readFileSync(path), original);
  assert.throws(() => findManagedActor(stateDir, owner, first.row.actor), /unconfirmed original occurrence/);
  await refuseHeldTags(agent, x, "both", unreadableGrant);
  return "the byte-identical replacement made the starter's restricted grant unavailable";
}

// The comparison of grants lets an admin starter through without listing `tags` or the channel, so the label service must still
// ask each link for them. The starter's row holds `admin` and `spawn` and never `tags`; the real Manager starts the child with
// `tags` and the channel, because the spawn bound exempts an admin starter. No grant is written again, so the recorded edge still
// names the starter's current grant and only the missing `tags` can refuse. The reply is the label service's own.
async function adminWithoutTags(channel: string, second: string) {
  const actor = "admin_parent";
  const names = [channel, second];
  const uid = grant(actor, ["admin", "spawn"], names);
  const current = findInteractiveActor(stateDir, owner, actor);
  assert.ok(current?.lifecycleUid === uid && current.scope.includes("admin") && !current.scope.includes("tags") && names.every(name => current.allowSubscribe.includes(name)));
  const { seat, row } = await startChild(await managerCaller(actor, uid), "admin_child", names);
  assert.ok(row.scope.includes("tags") && names.every(name => row.allowSubscribe.includes(name)));
  const who = await startedPrincipal(seat, row.actor, row.lifecycleUid);
  await checkDenied(who, channel);
  await seed(channel);
  await seed(second);
  const control = await hostedPair("admin_control_parent", "admin_control_child", names);
  const controlAsk = await startedLists(control.seat, control.row);
  await bothLists(controlAsk, channel, personTag);
  assert.deepEqual(await listed(controlAsk, "label-list-many", { channels: names }), {
    channels: names.map(channel => ({ channel, labelVersion: 1, labels: [personTag] })),
  });
  return listsRefusedAtEntry(await prepareCommands(who, listCommands), channel, second);
}

async function successor(channel: string) {
  const actor = "successor_parent";
  const { seat, row, uid } = await hostedPair(actor, "successor_child", channel);
  const { who, send } = await startedSender(seat, "successor_child", row.lifecycleUid!, channel);
  await firstEdit(who, channel, send);
  const ask = await prepareCommands(who, listCommands);
  await bothLists(ask, channel, tag);
  assert.equal(revokeActor(stateDir, owner, actor), true);
  assert.notEqual(grant(actor, parentScope, [channel]), uid);
  await listsRefusedAtEntry(ask, channel);
  assert.ok(seat.agent.transportConnected, "the child stays connected across the starter's replacement");
  return checkRefused(send, channel, { value: "status:successor", nonEmpty: true });
}

// A three-link chain whose MIDDLE link lacks one right while the root and the child hold both. The spawn bound exempts an admin
// spawner, so the middle link (started by an admin root, holding admin itself) starts a child that holds `tags` and the channel
// without holding them. No grant is written again and no row is edited: only the middle link's own row can refuse. The middle link
// holds `run`, and so does its starter, because the Manager's issued caller (the accepted-row read its own spawn call needs) is minted only
// to a managed seat with `run` whose parent holds `run`. Each step that must hold before the refusal is asked is a `setup` step.
async function middleLink(channel: string, visible: string, missing: "tags" | "read") {
  const actor = `mid${missing}_root`, middle = `mid${missing}_mid`, leaf = `mid${missing}_leaf`;
  const names = [channel, visible];
  const uid = grant(actor, ["admin", ...parentScope], names);
  const second = await setup("start the middle link", async () => startChild(await managerCaller(actor, uid), middle, missing === "read" ? [visible] : names,
    missing === "tags" ? ["admin", "spawn", "run"] : ["admin", "spawn", "run", "tags"]));
  await setup("the middle link holds exactly one of the two rights", async () => {
    const holdsTags = second.row.scope.includes("tags"), holdsRead = second.row.allowSubscribe.includes(channel);
    assert.deepEqual([holdsTags, holdsRead], [missing !== "tags", missing !== "read"], `${middle}: the middle link holds exactly one of the two rights`);
  });
  const child = await setup("start the child under the middle link", async () => {
    const bearerCmd = second.seat.agent.config.userAuth?.bearerCmd;
    assert.ok(bearerCmd, `${middle}: the launched configuration carries its own bearer command`);
    const started = await startChild(await managerCaller(middle, second.row.lifecycleUid, bearerCmd), leaf, names);
    assert.ok(started.row.scope.includes("tags") && names.every(name => started.row.allowSubscribe.includes(name)), `${leaf}: the child holds both rights`);
    return started;
  });
  await setup("a person stores a label first", () => seed(channel));
  await setup("a person stores a label on the second channel", () => seed(visible));
  const who = await setup("the child's own credential", () => startedPrincipal(child.seat, leaf, child.row.lifecycleUid));
  const edit = await checkDenied(who, channel, { nonEmpty: true });
  const ask = await prepareCommands(who, listCommands);
  if (missing === "tags") {
    const control = await hostedPair("midtags_control_parent", "midtags_control_child", names);
    const controlAsk = await startedLists(control.seat, control.row);
    await bothLists(controlAsk, channel, personTag);
    assert.deepEqual(await listed(controlAsk, "label-list-many", { channels: names }), {
      channels: names.map(channel => ({ channel, labelVersion: 1, labels: [personTag] })),
    });
    return listsRefusedAtEntry(ask, channel, visible);
  }
  const control = await prepareCommands(await launcherPrincipal(), listCommands);
  await bothLists(control, channel, personTag);
  const expected = { channel: visible, labelVersion: 1, labels: [personTag] };
  const visibleOnly = await observed(() => listed(ask, "label-list-many", { channels: [visible] }));
  assert.deepEqual(visibleOnly.result, { channels: [expected] });
  assert.ok(visibleOnly.counted.discovery > 0 && visibleOnly.counted["row read"] > 0, visibleOnly.text);
  const { result, counted } = await observed(() => listed(ask, "label-list-many", { channels: names }));
  assert.deepEqual(result, { channels: [expected] });
  assert.deepEqual([counted.discovery, counted["row read"]], [visibleOnly.counted.discovery, visibleOnly.counted["row read"]],
    "the unreadable name adds no discovery or row reads");
  const single = await observed(() => ask("label-list", { channel }));
  assert.ok("reply" in single.result && !single.result.reply.ok);
  assert.deepEqual(single.result.reply.error, denial);
  assert.equal(single.counted.discovery, 0);
  assert.equal(single.counted["row read"], 0);
  return `edit refused: ${edit}; list refused, batch returned only ${visible}`;
}

// The root of a three-link chain is revoked while the child stays connected with a call it prepared earlier. The edit that worked
// before the revoke is refused after it, and is still refused when the root's name is granted again under a new lifecycle.
async function revokedRoot(channel: string) {
  const actor = "revroot_root", middle = "revroot_mid", leaf = "revroot_leaf";
  const uid = grant(actor, parentScope, [channel]);
  const second = await setup("start the middle link", async () => startChild(await managerCaller(actor, uid), middle, [channel], parentScope));
  const child = await setup("start the child under the middle link", async () => {
    const bearerCmd = second.seat.agent.config.userAuth?.bearerCmd;
    assert.ok(bearerCmd, `${middle}: the launched configuration carries its own bearer command`);
    return startChild(await managerCaller(middle, second.row.lifecycleUid!, bearerCmd), leaf, [channel]);
  });
  const { who, send } = await setup("the child's own credential and call", () => startedSender(child.seat, leaf, child.row.lifecycleUid!, channel));
  await setup("the child's first edit stores a label", () => firstEdit(who, channel, send));
  const ask = await prepareCommands(who, listCommands);
  await bothLists(ask, channel, tag);
  assert.equal(revokeActor(stateDir, owner, actor), true);
  const revoked = await checkRefused(send, channel, { value: "status:revoked", nonEmpty: true });
  await listsRefusedAtEntry(ask, channel);
  assert.notEqual(grant(actor, parentScope, [channel]), uid);
  await listsRefusedAtEntry(ask, channel);
  assert.ok(child.seat.agent.transportConnected, "the grandchild stays connected");
  return `revoked: ${revoked}; root granted again under a new lifecycle: ${await checkRefused(send, channel, { value: "status:regranted", nonEmpty: true })}`;
}

async function purgeRefused(channel: string) {
  const { seat, row } = await hostedPair("lists_parent", "lists_child", channel);
  const who = await startedPrincipal(seat, "lists_child", row.lifecycleUid);
  await firstEdit(who, channel);
  const ask = await prepareCommands(who, [...listCommands, DISPLAY_LABEL_PURGE]);
  await bothLists(ask, channel, tag);
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  const purge = await ask(DISPLAY_LABEL_PURGE, { channel });
  assert.ok("thrown" in purge && brokerRefused(purge.thrown), `label-purge: ${JSON.stringify(purge)}`);
  await assertUnchanged(channel, before);
  const person = await prepareCommands(await launcherPrincipal(), [DISPLAY_LABEL_PURGE]);
  const control = await person(DISPLAY_LABEL_PURGE, { channel });
  assert.ok("reply" in control && control.reply.ok, JSON.stringify(control));
  assert.deepEqual(control.reply.data, { channel, result: "cleared" });
  return "both lists succeed; the broker refuses the child's purge, and the person's purge succeeds";
}

// The row file is overwritten and put back. Its identity changes, so neither its agent nor its starter is used again.
async function unreadableAndRestored(path: string, send: Send, channel: string) {
  const original = readFileSync(path);
  writeFileSync(path, "{");
  try { return await checkRefused(send, channel, { nonEmpty: true, expected: unreadableGrant }); }
  finally { writeFileSync(path, original); }
}

async function unreadable() {
  const own = "labels.unreadchild", starter = "labels.unreadparent";
  const child = await hostedPair("unreadc_parent", "unreadc_child", own);
  const sender = await startedSender(child.seat, "unreadc_child", child.row.lifecycleUid!, own);
  await firstEdit(sender.who, own, sender.send);
  const first = await unreadableAndRestored(join(managedActorLedgerDir(stateDir), ledgerRowFilename(owner, "unreadc_child")), sender.send, own);
  const parent = await hostedPair("unreadp_parent", "unreadp_child", starter);
  const other = await startedSender(parent.seat, "unreadp_child", parent.row.lifecycleUid!, starter);
  await firstEdit(other.who, starter, other.send);
  const second = await unreadableAndRestored(join(actorLedgerDir(stateDir), ledgerRowFilename(owner, "unreadp_parent")), other.send, starter);
  return `the child's own row file: ${first}; the starter's row file: ${second}`;
}

async function unreadableLists(channel: string, target: "child" | "starter") {
  const parent = `broken_${target}_parent`, child = `broken_${target}_child`;
  const { seat, row } = await hostedPair(parent, child, channel);
  await seed(channel);
  const ask = await startedLists(seat, row);
  await bothLists(ask, channel, personTag);
  const path = join(target === "child" ? managedActorLedgerDir(stateDir) : actorLedgerDir(stateDir), ledgerRowFilename(owner, target === "child" ? child : parent));
  const original = readFileSync(path);
  // Restore fixture bytes on exit; rewriting the file does not restore its grant occurrence.
  writeFileSync(path, "{");
  try { await listsRefusedAtEntry(ask, channel, undefined, unreadableGrant); }
  finally { writeFileSync(path, original); }
  return `both lists report unavailable for an unreadable ${target} row after passing with the original grant`;
}

// HANDLER CELL (what the label service in Auth answers to the child's own label call). STAND-IN: the test rewrites one field of a
// grant row file by hand, a malformed fixture that no ledger writer produces. A hand-edited row also changes its occurrence
// identity, so the occurrence comparison can stop the walk before the comparison of lists is called: the answer shows what the handler
// gave, not which statement of the label decision produced it. The child made one successful edit first.
async function malformedGrant(name: string, channel: string, [starter, child]: [string, string], target: "starter" | "child",
  edit: (row: Record<string, unknown>) => void, required: typeof unreadableGrant | typeof denial) {
  const pair = await hostedPair(starter, child, channel);
  const { who, send } = await startedSender(pair.seat, child, pair.row.lifecycleUid!, channel);
  await firstEdit(who, channel, send);
  const path = target === "starter" ? join(actorLedgerDir(stateDir), ledgerRowFilename(owner, starter))
    : join(managedActorLedgerDir(stateDir), ledgerRowFilename(owner, child));
  const original = readFileSync(path);
  const row = JSON.parse(original.toString("utf8")) as Record<string, unknown>;
  edit(row);
  writeFileSync(path, JSON.stringify(row, null, 2));
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  try {
    const reply = await send("status:malformed").catch((thrown: unknown) => {
      console.log(`OBSERVED ${name}: thrown ${thrown instanceof Error ? thrown.message : String(thrown)}`);
      throw thrown;
    });
    const seen = `OBSERVED ${name}: ${reply.ok ? `stored ${JSON.stringify(reply.data)}` : `${reply.error.code}, ${reply.error.outcome}, ${reply.error.message}`}`;
    console.log(seen);
    assert.ok(!reply.ok, seen);
    assert.deepEqual(reply.error, required, seen);
    await assertUnchanged(channel, before);
    return `answered by the label service in Auth; ${seen}`;
  } finally { writeFileSync(path, original); }
}

const list = (row: Record<string, unknown>, field: string) => row[field] as unknown[];

// FOCUSED CELLS: a classification check of the comparison itself, called directly. They are NOT an observation of the label handler.
const focusOwner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const focusedMessage = `agent "focus_child" would exceed what run focus-run's starter "${focusOwner}.focus_starter" held when the run was admitted - a run hands on only that: ` +
  "read [labels.focuswide] beyond [labels.focus] - start the run from a caller that holds these, or spawn the helper without them";

function focusedComparison(starterRead: unknown[]) {
  assertWithinRunDelegation("focus-run", { owner: focusOwner, actor: "focus_starter" },
    { scope: ["tags"], allowSubscribe: starterRead as string[], allowPublish: [] },
    { owner: focusOwner, actor: "focus_child", scope: ["tags"], allowSubscribe: ["labels.focus", "labels.focuswide"], allowPublish: [] }, false);
}

function thrownBy(run: () => void): unknown {
  try { run(); } catch (error) { return error; }
  return assert.fail("the comparison did not throw");
}

async function focusedRefusal() {
  const thrown = thrownBy(() => focusedComparison(["labels.focus"]));
  assert.ok(thrown instanceof Error, String(thrown));
  assert.equal(thrown.message, focusedMessage);
  assert.ok(thrown instanceof SpawnerGrantRefusal, `the deliberate overreach refusal is a ${thrown.constructor.name}, not a SpawnerGrantRefusal: ${thrown.message}`);
  return `thrown by the comparison called directly: SpawnerGrantRefusal, ${thrown.message}`;
}

async function focusedMalformedEntry() {
  const thrown = thrownBy(() => focusedComparison([7, "labels.focus"]));
  assert.ok(thrown instanceof Error, String(thrown));
  assert.ok(!(thrown instanceof SpawnerGrantRefusal), `a list entry that is not a string must not look like the deliberate refusal: ${thrown.message}`);
  return `thrown by the comparison called directly: ${thrown.constructor.name}, ${thrown.message}`;
}

// STAND-IN: the test supplies the edge to the ledger's own transaction, built by the shipped captureManagedParent. No real run launch or Manager start produced it.
function writeSuppliedRow(parent: { owner?: string; actor: string; uid: string }, actor: string, channel: string, occurrence: ManagedParentEdge["occurrence"] | undefined,
  custody: NonNullable<ActorRow["custody"]>) {
  const uid = mintLifecycleUid();
  const minted = newActorToken();
  const parentOwner = parent.owner ?? owner;
  const occurred = captureGrantOccurrence(stateDir, { owner: parentOwner, actor: parent.actor, uid: parent.uid });
  assert.ok(occurred, "the parent's grant occurrence is recorded");
  const child = { owner, actor, scope: ["tags"], allowSubscribe: [channel], allowPublish: [], parent: `${parentOwner}.${parent.actor}`, lifecycleUid: uid };
  const admitted = { owner: parentOwner, actor: parent.actor, uid: parent.uid, generation: randomBytes(16).toString("hex") } as IssuedCaller;
  withManagedGrantTransaction(stateDir, tx => {
    const edge = occurrence && captureManagedParent(tx.read, space, child, { caller: admitted, occurrence, grantOccurrence: occurred.grantOccurrence },
      false, assertWithinRunDelegation, stateDir);
    if (occurrence) assert.ok(edge, "the chain walk attests the supplied edge");
    tx.grantManaged({ ...child, tokenHash: minted.tokenHash, custody }, false, edge);
  });
  return { uid, actorToken: minted.actorToken };
}

// With `parentOwner`, the parent is an interactive root of another owner that holds `admin`, which is the only kind of parent the ledger lets a child of another owner have.
async function suppliedPrincipal(parentActor: string, actor: string, channel: string, occurrence: ManagedParentEdge["occurrence"], parentOwner?: string) {
  const parentUid = parentOwner === undefined ? grant(parentActor, parentScope, [channel])
    : grantActor(stateDir, { owner: parentOwner, actor: parentActor, scope: ["admin", ...parentScope], allowSubscribe: [channel], allowPublish: [] }).lifecycleUid!;
  const custody = findManagedActor(stateDir, owner, "started_child")?.custody;
  assert.ok(custody?.kind === "remote-manager", "a real started child's row carries hosted custody");
  const { uid, actorToken } = writeSuppliedRow({ ...(parentOwner === undefined ? {} : { owner: parentOwner }), actor: parentActor, uid: parentUid }, actor, channel, occurrence, custody);
  const row = findManagedActor(stateDir, owner, actor);
  assert.ok(row?.originalDelegation && row.custody?.kind === "remote-manager");
  assert.equal(assertManagedParentContinuity((o, a) => findActorUnified(stateDir, o, a), space, row.originalDelegation, false, assertWithinRunDelegation, stateDir), true);
  assert.equal(captureGrantOccurrence(stateDir, { owner, actor, uid })?.grantOccurrence, row.originalDelegation.grantOccurrence);
  const token = (await post<{ token: string }>("/exchange", { owner, actor, actorToken })).token;
  return { who: { caller: { owner, actor, uid }, token }, kind: row.originalDelegation.occurrence.kind };
}

async function runEdge(channel: string) {
  const occurrence = { kind: "run-admission" as const, runId: "stand-in-run", admissionDigest: contractDigest({ standIn: "run-admission" }) };
  const { who, kind } = await suppliedPrincipal("run_parent", "run_edge_child", channel, occurrence);
  assert.equal(kind, "run-admission");
  await firstEdit(who, channel);
  await bothLists(await prepareCommands(who, listCommands), channel, tag);

  const row = findManagedActor(stateDir, owner, who.caller.actor);
  assert.ok(row?.originalDelegation && row.custody);
  const { actor: parent, lifecycleUid: parentUid } = row.originalDelegation.parent;
  const actor = "run_legacy_child";
  const { uid, actorToken } = writeSuppliedRow({ actor: parent, uid: parentUid }, actor, channel, undefined, row.custody);
  const unproved = findManagedActor(stateDir, owner, actor);
  assert.ok(unproved);
  assert.equal(unproved.originalDelegation, undefined);
  assert.deepEqual([unproved.parent, unproved.scope, unproved.allowSubscribe, unproved.allowPublish, unproved.custody],
    [row.parent, row.scope, row.allowSubscribe, row.allowPublish, row.custody]);
  const { token } = await post<{ token: string }>("/exchange", { owner, actor, actorToken });
  const control = { caller: { owner, actor, uid }, token };
  await checkDenied(control, channel, { value: "no-edge", nonEmpty: true, expected: unrecorded });
  await listsRefusedAtEntry(await prepareCommands(control, listCommands), channel, undefined, unrecorded);
  return "the supplied run edge permits an edit and both lists; the equivalent grant without an edge is refused";
}

// STAND-IN: the root of the chain belongs to another owner and holds `admin`, `tags` and the channel, so the ledger's cross-owner rule exempts it and
// the child exchanges its own credential. The edge is a real issued spawn, so only the owner of the root can refuse. The row is supplied by the test.
async function foreignRoot(channel: string) {
  await setup("a person stores a label first", () => seed(channel));
  const { who } = await setup("the supplied row and the child's credential", async () => {
    const supplied = await suppliedPrincipal("foreign_parent", "foreign_child", channel, { kind: "issued-spawn", subject: "stand-in.spawn" }, `u_${"b".repeat(26)}`);
    assert.equal(supplied.kind, "issued-spawn");
    assert.equal(findManagedActor(stateDir, owner, "foreign_child")?.parent, `u_${"b".repeat(26)}.foreign_parent`);
    return supplied;
  });
  await checkDenied(who, channel, { nonEmpty: true });
  return listsRefusedWithControl(who, channel, "foreign_root");
}

async function listsRefusedWithControl(who: Principal, channel: string, name: string, expected = denial) {
  const { seat, row } = await hostedPair(`${name}_control_parent`, `${name}_control_child`, channel);
  await bothLists(await startedLists(seat, row), channel, personTag);
  return listsRefusedAtEntry(await prepareCommands(who, listCommands), channel, undefined, expected);
}

// STAND-IN control: the same supplied row with an issued-spawn occurrence reaches the walk and is admitted.
async function spawnEdge(channel: string) {
  const { who, kind } = await suppliedPrincipal("spawn_parent", "spawn_edge_child", channel, { kind: "issued-spawn", subject: "stand-in.spawn" });
  assert.equal(kind, "issued-spawn");
  assert.equal(await audit(channel), undefined);
  const reply = await addLabel(who, channel);
  assert.ok(reply.ok, JSON.stringify(reply));
  await assertStored(who, channel, 1, "add", tag, [tag]);
  return JSON.stringify(reply.data);
}

const base32 = (length: number) => Array.from(randomBytes(length), byte => "abcdefghijklmnopqrstuvwxyz234567"[byte % 32]).join("");

async function foreground(channel: string) {
  await seed(channel);
  const actor = `pa_${base32(26)}`, uid = mintLifecycleUid();
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor, lifecycleUid: uid,
    scope: ["run", "tags"], allowSubscribe: [channel], allowPublish: [], parent: `${owner}.${launcher}`, custody: { kind: "foreground" }, fresh: true });
  const row = findManagedActor(stateDir, owner, actor);
  assert.ok(row?.custody?.kind === "foreground" && row.scope.includes("tags") && row.allowSubscribe.includes(channel) && row.originalDelegation === undefined);
  const token = (await post<{ token: string }>("/exchange", { owner, actor, actorToken })).token;
  const who = { caller: { owner, actor, uid }, token };
  await checkDenied(who, channel, { nonEmpty: true });
  return listsRefusedWithControl(who, channel, "foreground");
}

// STAND-IN: the edge is supplied by the test. The ledger writer refuses a recorded edge on a row that is not hosted.
async function foregroundWithEdge(channel: string) {
  const parentUid = grant("supplied_parent", parentScope, [channel]);
  const actor = `pa_${base32(26)}`;
  let thrown: unknown;
  try { writeSuppliedRow({ actor: "supplied_parent", uid: parentUid }, actor, channel, { kind: "issued-spawn", subject: "stand-in.spawn" }, { kind: "foreground" }); }
  catch (error) { thrown = error; }
  assert.ok(thrown instanceof Error, "the writer must refuse; a written row is a failure");
  assert.equal(thrown.message, "original delegation requires a fresh hosted managed grant");
  assert.equal(findManagedActor(stateDir, owner, actor), undefined);
  return `writer refused: ${thrown.message}; no row was written, so there is no reader refusal and no credential to call with`;
}

async function chatSession(channel: string) {
  await seed(channel);
  const holderProof = randomBytes(24).toString("hex");
  const opened = await post<{ actor: string; lifecycleUid: string }>("/chat-session/open", { idpToken, holderHash: chatHolderHash(holderProof), read: [channel], post: [], ttlSec: 300 });
  assert.match(opened.actor, /^chat_[a-z2-7]{26}$/);
  assert.equal(findActorUnified(stateDir, owner, opened.actor), undefined, "a chat session has no grant row");
  const { token } = await post<{ token: string }>("/chat-session/bearer", { idpToken, actor: opened.actor, holderProof });
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  const commands = [...Object.values(DISPLAY_LABEL_COMMANDS), DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE];
  const ask = await prepareCommands({ caller: { owner, actor: opened.actor, uid: opened.lifecycleUid }, token }, commands);
  const person = await prepareCommands(await launcherPrincipal(), commands);
  const argsFor = (command: typeof commands[number]) => command === DISPLAY_LABEL_LIST_MANY ? { channels: [channel] }
    : command === DISPLAY_LABEL_PURGE || command === DISPLAY_LABEL_COMMANDS.list ? { channel } : { channel, tag };
  for (const command of commands) {
    const outcome = await ask(command, argsFor(command));
    assert.ok("thrown" in outcome && brokerRefused(outcome.thrown), `${command}: ${JSON.stringify(outcome)}`);
  }
  await assertUnchanged(channel, before);
  for (const command of commands) {
    const control = await person(command, argsFor(command));
    assert.ok("reply" in control && control.reply.ok, `${command}: ${JSON.stringify(control)}`);
  }
  return `the broker refused all ${commands.length} chat label commands and the person's own connection ran them all`;
}

async function ownRevoke(channel: string) {
  const { seat, row } = await hostedPair("ownrev_parent", "ownrev_child", channel);
  const { who, send } = await startedSender(seat, "ownrev_child", row.lifecycleUid!, channel);
  await firstEdit(who, channel, send);
  assert.equal(revokeManagedActor(stateDir, owner, "ownrev_child"), true);
  const revoked = await checkRefused(send, channel, { value: "status:revoked", nonEmpty: true });
  // The ledger takes the same name again as a managed grant with no recorded edge, but the exchange of its secret is refused: the old lifecycle is still active.
  const uid = mintLifecycleUid();
  const { actorToken } = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor: "ownrev_child",
    lifecycleUid: uid, scope: ["tags"], allowSubscribe: [channel], allowPublish: [], custody: { kind: "foreground" }, fresh: true });
  const regranted = findManagedActor(stateDir, owner, "ownrev_child");
  assert.ok(regranted?.lifecycleUid === uid && regranted.originalDelegation === undefined);
  const before = await audit(channel) as Parameters<typeof assertUnchanged>[1];
  const exchange = await post("/exchange", { owner, actor: "ownrev_child", actorToken }).then(() => undefined, (error: unknown) => error);
  assert.ok(exchange instanceof HttpRefusal && exchange.status === 401, `the exchange of the new secret must be refused: ${String(exchange)}`);
  assert.match(JSON.stringify(exchange.body), /is active at uid .*retiring a live predecessor is the takeover barrier's job/);
  await assertUnchanged(channel, before);
  return `revoked, the held call: ${revoked}; the same name granted again with no edge: the ledger wrote it, the auth exchange (HTTP) refused its credential with ${exchange.message}; ${await checkRefused(send, channel, { value: "status:old", nonEmpty: true })}`;
}

try {
  await startFixture();
  audit = await openAudit();
  await cell("CONTROL a person stores a label on this service", () => person("labels.person"));
  await cell("CONTROL a managed root that nobody started is refused", () => operatorRoot("labels.control"));
  await cell("POSITIVE a started child with a recorded original edge adds, sets and removes a label", async () => {
    const channel = "labels.started";
    const { seat, row } = await hostedPair("started", "started_child", channel);
    const who = await startedPrincipal(seat, "started_child", row.lifecycleUid!);
    assert.equal(await audit(channel), undefined);
    const stored: string[] = [];
    for (const [action, value, version, labels] of [["add", tag, 1, [tag]], ["set", "status:done", 2, ["status:done"]], ["remove", "status:done", 3, []]] as const) {
      const reply = await addLabel(who, channel, action, value);
      assert.ok(reply.ok, `${action}: ${JSON.stringify(reply)}`);
      assert.deepEqual(reply.data, { channel, labelVersion: version, status: "stored" });
      await assertStored(who, channel, version, action, value, [...labels]);
      stored.push(`${action} ${JSON.stringify(reply.data)} read back ${JSON.stringify(await audit(channel))}`);
    }
    return stored.join("; ");
  });
  await cell("REFUSAL edits and both lists stay refused after the starter's tags are removed and granted again", () => withdrawn("labels.withdrawn"));
  await cell("REFUSAL a grandparent's tags are removed and granted again; the grandchild is refused", () => ancestor("labels.ancestor"));
  await cell("CONTROL a person's list reads the label row and the recorder sees it", () => personListControl("labels.listperson"));
  await cell("REFUSAL a started child of an admin starter without tags cannot edit or list", () => adminWithoutTags("labels.adminstarter", "labels.adminsecond"));
  await cell("REFUSAL a middle link without tags refuses the whole list and batch", () => middleLink("labels.midtags", "labels.midtagsecond", "tags"));
  await cell("A middle link without channel read omits the name from a batch and refuses the single list", () => middleLink("labels.midread", "labels.midreadsecond", "read"));
  await cell("REFUSAL the grandchild cannot edit or list after its root is revoked and granted again", () => revokedRoot("labels.revokedroot"));
  await cell("REFUSAL the child cannot edit or list after a successor takes the starter's name", () => successor("labels.successor"));
  await cell("A verified started agent can list, and the broker refuses purge", () => purgeRefused("labels.lists"));
  await cell("A started agent lists the person's tag in MCP and the same version by direct call", () => comparePersonList("labels.listown"));
  await cell("A started agent's batch returns both rows in request order", () => orderedBatch("labels.batchfirst", "labels.batchsecond"));
  await cell("A started agent that loses one channel keeps tagging the other, and gets the first back", () => narrowOwn("labels.cutownx", "labels.cutowny"));
  await cell("An agent started by a narrowed one is refused until its own grant fits", () => narrowChain("labels.cutchainx", "labels.cutchainy"));
  await cell("A starter that gets its channel back gives it back to the agent it started", () => restoreStarter("labels.restorex", "labels.restorey"));
  await cell("Channels given back do not give tags back", () => restoreWithoutTags("labels.cutscopex", "labels.cutscopey"));
  await cell("A narrowed grant whose file was replaced by an identical copy answers unavailable, not a refusal of the right", () => replacedRestriction("labels.cutfilex", "labels.cutfiley"));
  await cell("Unreadable names give the same answer whether present or absent", () => hiddenNames("labels.hiddenvisible", "labels.hiddenexisting"));
  await cell("Losing the starter's tags during a list withholds the reply data", () => revokeDuringList("labels.readtags", "tags"));
  await cell("Losing the starter's channel read during a batch withholds the reply data", () => revokeDuringList("labels.readheld", "read"));
  await cell("An unreadable child grant makes both lists unavailable", () => unreadableLists("labels.unreadlistchild", "child"));
  await cell("An unreadable starter grant makes both lists unavailable", () => unreadableLists("labels.unreadlistparent", "starter"));
  await cell("UNAVAILABLE a started child's grant record that cannot be read is not a refusal", unreadable);
  const mal = (name: string) => `UNAVAILABLE ${name}`;
  await cell(mal("a starter's grant row with a list entry that is not a string is not a denial"), () =>
    malformedGrant("M1", "labels.malentry", ["mal1_parent", "mal1_child"], "starter", row => list(row, "allowSubscribe").push(7), unreadableGrant));
  await cell(mal("a starter's grant row with a channel entry outside the grammar is not a denial"), () =>
    malformedGrant("M2", "labels.malgrammar", ["mal2_parent", "mal2_child"], "starter", row => list(row, "allowPublish").push("a.>.b"), unreadableGrant));
  await cell(mal("a starter's grant row with a role that is not a string is not a denial"), () =>
    malformedGrant("M3", "labels.malrole", ["mal3_parent", "mal3_child"], "starter", row => { row.role = 7; }, unreadableGrant));
  // CONTROL. OBSERVED is the reply the label service in Auth returned. BY INSPECTION, not observed, the cause is the ledger's edge decoder
  // (readRow -> assertManagedParentEdge: the recorded ceiling no longer equals the row) refusing before a row is returned.
  await cell("DENIAL the calling child's own grant row changed so that it no longer equals its recorded ceiling is answered as a denial", () =>
    malformedGrant("M4", "labels.malchild", ["mal4_parent", "mal4_child"], "child", row => list(row, "allowSubscribe").push(7), denial)
      .then(() => "answered by the label service in Auth (observed); cause by inspection: the edge decoder's ceiling comparison"));
  // STAND-IN: a deliberately malformed synthetic row with a matching malformed ceiling, written by hand; no ledger writer or enrollment
  // produces it. This tests the managed edit path, not acceptance by enrollment.
  await cell(mal("the calling child's own grant row and its recorded ceiling carrying the same malformed entry is not a denial"), () =>
    malformedGrant("M5", "labels.malpair", ["mal5_parent", "mal5_child"], "child", row => {
      list(row, "allowSubscribe").push(7);
      list((row.originalDelegation as { ceiling: Record<string, unknown> }).ceiling, "allowSubscribe").push(7);
    }, unreadableGrant));
  await cell("FOCUSED the comparison's deliberate overreach refusal carries the spawner-refusal type and its message", focusedRefusal);
  await cell("FOCUSED a list entry that is not a string makes the comparison fail with something that is not that refusal", focusedMalformedEntry);
  // The test supplies both grants; no run was launched.
  await cell("A supplied run edge (no real run launched) permits an edit and both lists; a grant without an edge is refused", () => runEdge("labels.runedge"));
  await cell("CONTROL a supplied edge that records an issued spawn is admitted", () => spawnEdge("labels.spawnedge"));
  await cell("REFUSAL a supplied edge whose root belongs to another owner cannot edit or list", () => foreignRoot("labels.foreignroot"));
  await cell("REFUSAL a connected personal conversation cannot edit or list", () => foreground("labels.foreground"));
  // The edge is supplied by the test. The ledger writer refuses it, so no row exists and the label service is not reached.
  await cell("REFUSAL a supplied edge on a foreground row is refused by the ledger writer", () => foregroundWithEdge("labels.supplied"));
  await cell("REFUSAL the broker refuses a chat session on every label command", () => chatSession("labels.chat"));
  await cell("REFUSAL the child's own grant is revoked and granted again; the new credential is refused at exchange", () => ownRevoke("labels.ownrevoke"));
  await cell("REFUSAL an alias-only child from an agent file cannot edit or list", () => legacy("labels.legacy"));
  await cell("An agent of a local Manager edits and lists on its recorded start, and so does the agent it started", () => localStart("labels.localstart"));
  await cell("REFUSAL a local start whose record can't be written still starts its agent", () => localUnwritten("labels.localstart"));
  await cell("A local start is recorded once and is not renewed by a later write of the grant", localKeeps);
  await cell("A local start is recorded only for a checked caller whose sign-in belongs to its current grant", localProof);
  await cell("A local start record counts only for its own space, lifecycle and starter, and ends with the grant", localRecords);
  await cell("An agent of a local Manager loses tags with its starter's right and with its starter's grant", () => localCut("labels.localcut"));
  // The broker answers this one: the child holds no label publish right, and the client throws its refusal. The label service is not reached.
  await cell("REFUSAL a child whose own grant lacks tags is refused by the broker, not by the label service", () => missingTags("labels.scope"));
  await cell("REFUSAL a parent that holds tags but not the channel read cannot hand it on", () => missingRead("labels.read"));
  await cell("TODAY the generic invoke tool cannot reach a label command", () => genericInvoke("labels.invoke"));
  await cell("MCP offers the tags tool to a started child with tags and not to one without", () => toolOffered("labels.tool"));
  await cell("MCP keeps the tags tool of a started child while its current rights cannot be read", () => toolWithoutRights("labels.toolrights"));
  await cell("MCP tag edits are stored with the started child's audit", () => toolEdits("labels.tool"));
  await cell("MCP receives the label service's refusal after the starter loses tags", () => toolWithdrawn("labels.toolwithdrawn"));
  await cell("MCP reports failed discovery after Auth closes", () => toolWithoutAuth("labels.toolclosed"));
} finally {
  try { await stopFrom(0); }
  finally { await fx.close(); }
}

console.log(`STARTED AGENT DISPLAY LABELS: ${JSON.stringify(counts)}; ${checked} stored-record comparisons`);
emitSentinel({ passed: counts.PASS, failed: counts.FAIL + counts.NOT_REACHED });
if (counts.FAIL || counts.NOT_REACHED) process.exitCode = 1;
assert.deepEqual(counts, { PASS: 54, FAIL: 0, NOT_REACHED: 0 });
assert.equal(checked, 110);
