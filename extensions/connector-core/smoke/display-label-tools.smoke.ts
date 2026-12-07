/** Real user-auth broker and managed seat through the connector's in-memory MCP transport. */
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { connect } from "@nats-io/transport-node";
import {
  AUTH_ENDPOINT, CotalEndpoint, DISPLAY_LABEL_COMMANDS, discardLaunchArtifacts, eventChannel, invokeCommand, issuedUserCaller,
  mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, registry, resolveService, seedChannelRegistry,
  parseEpSubject, setupSpaceStreams, standaloneConnectOpts, type Connector, type RuntimeProvider,
} from "@cotal-ai/core";
import { aclEnv, configFromEnv, cotalToolSpecs, isCotalPayloadExcludedTool, materialEnv, MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { openAuthorityClient } from "../../../implementations/auth/src/authority-client.js";
import { runAgentBearerEntry } from "../../../implementations/auth/src/agent-bearer.js";
import { cotalAuthProvider, deriveOwnerForIdpSubject, findManagedActor, grantActor, loadOwnerSecret, revokeActor, startAuthService } from "../../../implementations/auth/src/index.js";
import { nativeRemoteManager } from "../../../implementations/manager/smoke/_native-remote-manager.js";
import { revokeManagedActorIf } from "../../../implementations/auth/src/ledger.js";
import { registryService } from "../../../implementations/registry/src/host.js";
import { checkDisplayLabelEvents, checkDisplayLabelPermissionPrompt } from "./_display-label-events.js";

if (process.argv[2] === "agent-bearer") {
  assert.ok(await runAgentBearerEntry(process.argv.slice(3)));
  process.exit(0);
}

const suite = createSuite();
const fx = await startHostedAuthFixture("tags-tools", 1);
const account = fx.accounts[0]!;
const { space, stateDir, sentinelCreds, store, auth } = account;
const { servers } = fx;
const { privateKey, publicKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "tags-smoke", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>(resolve => idp.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
writeFileSync(join(stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/jwks` }), { mode: 0o600 });
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, origin, "tags-owner");
const channel = "labels.shared";
const tag = "status:managed";
const commands: string[] = Object.values(DISPLAY_LABEL_COMMANDS).sort();
const stops: Array<() => Promise<unknown>> = [() => new Promise<void>(resolve => idp.close(() => resolve()))];

const idpToken = () => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject("tags-owner")
  .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);

function personBearer(service: Awaited<ReturnType<typeof startAuthService>>, actor: string, extra: Record<string, unknown> = {}) {
  return async () => {
    const response = await fetch(`${service.url}/exchange`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
      body: JSON.stringify({ actor, idpToken: await idpToken(), ...extra }),
    });
    assert.equal(response.status, 200, "interactive bearer exchange");
    return (await response.json() as { token: string }).token;
  };
}

async function openPerson(service: Awaited<ReturnType<typeof startAuthService>>, events: string) {
  const actor = "person";
  const grant = grantActor(stateDir, { owner, actor, scope: [], allowSubscribe: [events], allowPublish: [] });
  const bearer = personBearer(service, actor);
  const person = new CotalEndpoint({ space, servers, bearer, sentinelCreds, lifecycleUid: grant.lifecycleUid!,
    card: { owner, actor, name: actor, kind: "agent" }, channels: [], consume: false, registerPresence: false, watchPresence: false });
  person.on("error", error => console.error("tool approval observer:", error));
  stops.push(() => person.stop());
  await person.start();
  return person;
}

async function openSeat(provisioner: CotalEndpoint, service: Awaited<ReturnType<typeof startAuthService>>,
  actor: string, scope: string[], allowSubscribe: string[], parent?: string, allowPublish: string[] = []) {
  const lifecycleUid = mintLifecycleUid();
  const grant = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor,
    scope, allowSubscribe, allowPublish, parent, lifecycleUid, fresh: true, custody: { kind: "foreground" } });
  await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { subscribe: [], allowSubscribe });
  const bearer = async () => {
    const response = await fetch(`${service.url}/exchange`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
      body: JSON.stringify({ owner, actor, actorToken: grant.actorToken }),
    });
    assert.equal(response.status, 200, "managed bearer exchange");
    const { token } = await response.json() as { token: string };
    return token;
  };
  const config: AgentConfig = { space, servers, kind: "agent", name: actor, lifecycleUid, subscribe: [],
    allowSubscribe, allowPublish, capabilities: scope, tls: false, userAuth: { owner, actor, sentinelCreds, bearer } };
  return { ...await openConnector(config), bearer };
}

async function openConnector(config: AgentConfig) {
  const agent = new MeshAgent(config, {});
  agent.on("error", error => console.error("managed connector:", error));
  stops.push(() => agent.stop());
  const server = new McpServer({ name: "tags-smoke", version: "1" });
  const client = new Client({ name: "tags-smoke", version: "1" });
  registerCotalTools(server, agent, config, "claude-code", {});
  const [caller, handler] = InMemoryTransport.createLinkedPair();
  stops.push(() => server.close(), () => client.close());
  await server.connect(handler);
  await client.connect(caller);
  await Promise.all([agent.start(), agent.waitUntilConnected()]);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return { agent, call, lifecycleUid: config.lifecycleUid!, listTools: () => client.listTools() };
}

type Seat = Awaited<ReturnType<typeof openConnector>>;
type Result = Awaited<ReturnType<Seat["call"]>>;
const text = (result: Result) => JSON.stringify(result.content);
function endpointData(result: Result): unknown {
  assert.ok(!result.isError && Array.isArray(result.content) && typeof result.content[0]?.text === "string");
  const [, , ...lines] = result.content[0].text.split("\n");
  return JSON.parse(lines.join("\n"));
}
function visible(result: Result): string[] {
  const rows = endpointData(result) as Array<{ command: string }>;
  assert.ok(rows.some(row => row.command === "retire-lifecycle"));
  return rows.map(row => row.command).filter(command => commands.includes(command)).sort();
}
const invoke = (seat: Seat, command: string, args: Record<string, unknown>) =>
  seat.call("cotal_invoke", { endpoint: "auth", command, args, timeoutMs: 4000 });

async function checkHostedDiscovery(service: Awaited<ReturnType<typeof startAuthService>>) {
  const harness = "tags-tools-fixture";
  const root = join(fx.dir, "manager");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  const child = "hosted_tags";
  let seat: Promise<Seat> | undefined;
  const connector: Connector = { kind: "connector", name: harness, requires: [], buildLaunch(opts) {
    assert.ok(opts.lifecycleUid);
    const artifacts: string[] = [];
    return { command: "fixture", args: [], artifacts, env: { ...materialEnv(opts, artifacts), ...aclEnv(opts),
      COTAL_SPACE: opts.space, COTAL_NAME: opts.name, COTAL_LIFECYCLE_UID: opts.lifecycleUid } };
  } };
  const runtime: RuntimeProvider = { kind: "runtime", name: harness, available: () => true, create: () => ({
    kind: harness, streamsTerminal: false, spawn(name, spec) {
      assert.equal(name, child);
      const opening = openConnector(configFromEnv(spec.env));
      seat = opening;
      void opening.catch(() => {});
      stops.push(async () => discardLaunchArtifacts(spec.artifacts));
      let running = true;
      return { name, kind: harness, status: () => running ? "running" : "exited", stop: () => { running = false; },
        release: () => {}, interrupt: () => {}, attach: () => { throw new Error("fixture has no terminal"); } };
    },
  }) };
  registry.register(connector, runtime);
  grantActor(stateDir, { owner, actor: "cli", scope: ["supervise", "spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const starter = grantActor(stateDir, { owner, actor: "hosted_starter", scope: ["spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  assert.ok(service.publicUrl);
  const hosted = await nativeRemoteManager({ space, servers, root, exchangeUrl: service.publicUrl, execution: "runtime", runtime: harness,
    call: async request => {
      const response = await fetch(`${service.publicUrl}/manager-service-authority`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: await idpToken(), request }),
      });
      const body: unknown = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    } });
  stops.push(() => hosted.manager.stop());
  const dial = standaloneConnectOpts({ bearer: await personBearer(service, starter.actor,
    { view: "manager-caller", managerInstanceId: hosted.state.instanceId })(), sentinelCreds, tls: false });
  const nc = await connect({ ...dial, servers });
  stops.push(() => nc.close());
  const caller = await issuedUserCaller(nc, space, String(dial.name), { owner, actor: starter.actor, uid: starter.lifecycleUid! });
  const manager = await resolveService(nc, space, "manager", caller, { instanceId: hosted.state.instanceId, commands: ["spawn"] });
  const started = await invokeCommand(nc, space, manager, "spawn", { name: child, agent: harness, events: false,
    persona: { prompt: "Check the channel's tags.", capabilities: ["tags"], allowSubscribe: [channel], allowPublish: [] } },
    { deadlineMs: 30_000, currentEpoch: async () => 0 });
  assert.ok(started.reply.ok, JSON.stringify(started.reply.error));
  const hostedSeat = await seat;
  assert.ok(hostedSeat && findManagedActor(stateDir, owner, child)?.originalDelegation);
  const described = await hostedSeat.call("cotal_describe", { endpoint: "auth" });
  const tools = await hostedSeat.listTools();
  suite.check("a verified hosted child sees all four label commands and cotal_tags", !described.isError &&
    visible(described).join() === commands.join() && tools.tools.some(tool => tool.name === "cotal_tags"), described.content);
  return { hostedSeat, starter };
}

async function checkAudit(seat: Seat) {
  try {
    const principal = (await checkAuditImage())?.audit.principal;
    const listing = await seat.agent.ep.listingCaller();
    suite.check("the stored audit names the seat's own actor, lifecycle and accepted generation",
      listing !== undefined && principal?.kind === "person" && principal.owner === owner && principal.actor === "editor" &&
      principal.uid === seat.lifecycleUid && principal.generation === listing.generation, principal);
  } catch (error) { suite.check("managed connector edit left an attributable audit", false, error); }
}

async function checkGenericTools(editor: Seat, noTags: Seat, noRead: Seat) {
  for (const [seat, expected] of [[editor, commands], [noTags, []]] as const) {
    const described = await seat.call("cotal_describe", { endpoint: "auth" });
    suite.check(`describe shows ${expected.length} label commands to ${seat.agent.config.name}`,
      !described.isError && visible(described).join() === expected.join(), described.content);
  }
  const added = await invoke(editor, "label-add", { channel, tag });
  suite.check("interactive connector invokes label-add", !added.isError && /stored/.test(text(added)), added.content);
  const listed = await invoke(editor, "label-list", { channel });
  suite.check("interactive connector invokes label-list", !listed.isError && text(listed).includes(tag), listed.content);
  for (const seat of [noTags, noRead]) {
    const denied = await invoke(seat, "label-add", { channel, tag });
    suite.check(`label-add names the refusal for ${seat.agent.config.name}`,
      denied.isError === true && /permission-denied/.test(text(denied)), denied.content);
  }
  await checkAudit(editor);
  await checkDescribeWithoutListing(editor);
}

async function checkDescribeWithoutListing(seat: Seat) {
  const describe = () => seat.call("cotal_describe", { endpoint: "auth", refresh: true });
  const { ep } = seat.agent;
  const connection = ep.presentedUserConnection()?.nc;
  assert.ok(connection);
  const binding = ep.presentedUserConnection;
  ep.presentedUserConnection = () => undefined;
  try {
    const described = await describe();
    suite.check("Auth describe retains non-label commands without a presented user connection",
      !described.isError && !visible(described).length, described.content);
  } finally { ep.presentedUserConnection = binding; }
  const request = connection.request;
  connection.request = (subject, data, opts) => subject.startsWith("$JS.API.DIRECT.GET.KV_cotal_accepted_")
    ? Promise.reject(new Error("fixture failed the accepted-generation listing read")) : request.call(connection, subject, data, opts);
  try {
    const described = await describe();
    suite.check("Auth describe retains non-label commands after a listing read error",
      !described.isError && !visible(described).length, described.content);
  } finally { connection.request = request; }
}

async function checkRetainedRefusal(seat: Seat, name: string) {
  const before = seat.agent.ep.nativeConnections();
  const result = await invoke(seat, "label-list", { channel });
  suite.check(name, before.length === 1 && isDeepStrictEqual(seat.agent.ep.nativeConnections(), before) &&
    result.isError === true && text(result).includes("REFUSED BY THE BROKER"), result.content);
}

const uniformLabelRefusal = (command: string) => ({
  isError: true, content: [{ type: "text", text: `auth.${command} failed: permission-denied (outcome not-executed): You are not authorized to use display labels on that channel.` }],
});

async function checkHostedWrites(seat: Seat, starter: { actor: string; lifecycleUid?: string }) {
  const add = (value: string) => invoke(seat, "label-add", { channel, tag: value });
  const first = await add("status:hosted");
  const saved = first.isError !== true && (endpointData(first) as { status?: string }).status === "stored";
  suite.check("a hosted child edits before its original delegation is withdrawn", saved, first);
  assert.ok(saved, "withdrawal requires a real first edit");
  const bindings = seat.agent.ep.nativeConnections();
  const before = await checkAuditImage();
  const caller = await seat.agent.ep.listingCaller();
  assert.ok(caller);
  assert.equal(bindings.length, 1);
  assert.deepEqual(before?.audit.principal, { kind: "agent", ...caller });
  const child = findManagedActor(stateDir, owner, caller.actor);
  assert.ok(child?.custody && child.lifecycleUid);
  const check = async (name: string) => {
    const result = await add("status:denied");
    suite.check(name, isDeepStrictEqual(result, uniformLabelRefusal("label-add")) &&
      isDeepStrictEqual(seat.agent.ep.nativeConnections(), bindings) && isDeepStrictEqual(await checkAuditImage(), before), result);
  };
  const parent = (scope: string[], lifecycleUid?: string) =>
    grantActor(stateDir, { owner, actor: starter.actor, scope, allowSubscribe: [channel], allowPublish: [], lifecycleUid });
  parent(["spawn"], starter.lifecycleUid);
  await check("a verified starter's tags withdrawal prevents new admissions on the retained child");
  parent(["spawn", "tags"], starter.lifecycleUid);
  await check("restoring tags does not repair the original delegation interval");
  parent(["admin", "spawn"], starter.lifecycleUid);
  await check("admin without tags cannot restore the withdrawn delegation");
  assert.ok(revokeActor(stateDir, owner, starter.actor));
  await check("a missing original starter prevents a new admission");
  assert.notEqual(parent(["spawn", "tags"]).lifecycleUid, starter.lifecycleUid);
  await check("a successor reusing the alias cannot restore the original delegation");
  assert.equal(revokeManagedActorIf(stateDir, owner, child.actor, { lifecycleUid: child.lifecycleUid, custody: child.custody }), "revoked");
  assert.equal(findManagedActor(stateDir, owner, child.actor), undefined);
  await check("a retained child whose own grant was revoked cannot edit");
}

async function checkAuditImage() {
  const stream = `KV_cotal_display_labels_${space}`;
  const reader = await openAuthorityClient({ server: servers, space, dataAccount: { pub: account.accountPublicKey, signingSeed: auth.account.signingSeed! },
    label: "smoke:label-tools-audit", log: console.error,
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    return (await jsm.streams.getMessage(stream, { last_by_subj: `$KV.cotal_display_labels_${space}.channel.${channel}` }))
      ?.json<{ audit: { principal: Record<string, unknown> } }>();
  } finally { await reader.close(); }
}

function checkTagsCatalog(seat: Seat) {
  const { config } = seat.agent;
  const offered = (cfg: AgentConfig) => cotalToolSpecs(cfg).some(tool => tool.name === "cotal_tags");
  suite.check("the tool catalog excludes tags outside user-auth and without its declared capability", offered(config) &&
    !offered({ ...config, userAuth: undefined }) && !offered({ ...config, userAuth: undefined, creds: "static fixture" }) &&
    !offered({ ...config, capabilities: [] }));
  suite.check("the payload exclusion includes bare and MCP display label tool names",
    isCotalPayloadExcludedTool("cotal_tags") && isCotalPayloadExcludedTool("mcp__cotal__cotal_tags"));
}

async function checkRefusedRenewal(provisioner: CotalEndpoint, service: Awaited<ReturnType<typeof startAuthService>>) {
  const actor = "renewing_editor";
  const { lifecycleUid } = grantActor(stateDir, { owner, actor, scope: ["tags"], allowSubscribe: [channel], allowPublish: [] });
  grantActor(stateDir, { owner, actor: "wrong_principal", scope: ["tags"], allowSubscribe: [channel], allowPublish: [] });
  assert.ok(lifecycleUid);
  await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] });
  const source = personBearer(service, actor, { ttlSec: 24 });
  const wrong = await personBearer(service, "wrong_principal", { ttlSec: 300 })();
  let first = true;
  const seat = await openConnector({ space, servers, kind: "agent", name: actor, lifecycleUid, subscribe: [],
    allowSubscribe: [channel], allowPublish: [], capabilities: ["tags"], tls: false,
    userAuth: { owner, actor, sentinelCreds, bearer: async () => {
      if (!first) return wrong;
      first = false;
      return source();
    } } });
  const before = await seat.agent.ep.listingCaller();
  assert.ok(before);
  const bindings = seat.agent.ep.nativeConnections();
  const until = AbortSignal.timeout(25_000);
  for (;;) {
    const [warning] = await once(seat.agent.ep, "warning", { signal: until });
    if (/bearer source returned principal .*wrong_principal/.test((warning as Error).message)) break;
  }
  assert.deepEqual(await seat.agent.ep.listingCaller(), before);
  assert.deepEqual(seat.agent.ep.nativeConnections(), bindings);
  assert.ok(seat.agent.transportConnected);
  const reply = await seat.call("cotal_tags", { action: "list", channel });
  const described = await seat.call("cotal_describe", { endpoint: "auth", refresh: true });
  assert.deepEqual(visible(described), commands);
  suite.check("a bearer fetched but refused by the endpoint leaves calls on the presented generation", !reply.isError &&
    JSON.stringify(reply.structuredContent) === JSON.stringify({ channel, labelVersion: 0, labels: [] }), reply);
  await seat.agent.stop();
}

async function checkManagedAuthority(provisioner: CotalEndpoint, service: Awaited<ReturnType<typeof startAuthService>>) {
  const grantStarter = (scope: string[], lifecycleUid?: string) =>
    grantActor(stateDir, { owner, actor: "delegator", scope, allowSubscribe: [channel], allowPublish: [], lifecycleUid });
  const first = grantStarter(["spawn"]);
  const parent = `${owner}.delegator`;
  const earlier = await openSeat(provisioner, service, "earlier", [], [channel], parent);
  await assert.rejects(openSeat(provisioner, service, "too_wide", ["tags"], [channel], parent), /exceed its spawner/);
  suite.check("the starter cannot hand on a capability it does not hold", !findManagedActor(stateDir, owner, "too_wide"));
  grantStarter(["spawn", "tags"], first.lifecycleUid);
  await checkRetainedRefusal(earlier, "a connected earlier start gains no tags when its starter gains tags");
  const narrower = await openSeat(provisioner, service, "narrower", [], [channel], parent);
  await checkRetainedRefusal(narrower, "a new start whose selected grant omits tags gets no tags");
  const child = await openSeat(provisioner, service, "delegated", ["tags"], [channel], parent);
  const described = await child.call("cotal_describe", { endpoint: "auth" });
  suite.check("an alias-only local child sees no label commands or tool", !described.isError && !visible(described).length &&
    !(await child.listTools()).tools.some(tool => tool.name === "cotal_tags"), described.content);
  const refused = await invoke(child, "label-list", { channel });
  suite.check("a direct call by an alias-only child gets the uniform Auth refusal", refused.isError === true &&
    text(refused).includes("permission-denied (outcome not-executed): You are not authorized to use display labels on that channel."), refused.content);
  const own = await openSeat(provisioner, service, "own_tags", ["tags"], [channel]);
  const before = await invoke(own, "label-list", { channel });
  const ownDescription = await own.call("cotal_describe", { endpoint: "auth" });
  suite.check("a parentless managed caller is denied and sees no label commands or tool", before.isError === true &&
    !ownDescription.isError && !visible(ownDescription).length &&
    !(await own.listTools()).tools.some(tool => tool.name === "cotal_tags"), before.content);
}

async function checkTagsTool(editor: Seat, noTags: Seat, writer: NatsConnection) {
  const tool = (seat: Seat, action: string, value?: string) =>
    seat.call("cotal_tags", { action, channel, ...(value === undefined ? {} : { tag: value }) });
  const cases = [
    { action: "list", expected: { channel, labelVersion: 1, labels: [tag] } },
    { action: "add", value: "triage", expected: { channel, labelVersion: 2, status: "stored" } },
    { action: "set", value: "status:ready", expected: { channel, labelVersion: 3, status: "stored" } },
    { action: "remove", value: "triage", expected: { channel, labelVersion: 4, status: "stored" } },
    { action: "list", expected: { channel, labelVersion: 4, labels: ["status:ready"] } },
  ];
  for (const { action, value, expected } of cases) {
    const result = await tool(editor, action, value);
    suite.check(`cotal_tags ${action} returns the label result`, !result.isError &&
      JSON.stringify(result.structuredContent) === JSON.stringify(expected), result);
  }
  const denied = await tool(noTags, "list");
  suite.check("cotal_tags is absent for a tag-free launch", denied.isError === true &&
    !(await noTags.listTools()).tools.some(spec => spec.name === "cotal_tags") && /not found/i.test(text(denied)), denied.content);
  const original = writer.request;
  const client = editor.agent.ep.presentedUserConnection()?.nc;
  assert.ok(client);
  const publish = client.publish;
  let requests = 0;
  client.publish = (subject, data, opts) => {
    const request = parseEpSubject(subject);
    if (request?.plane === "request" && request.endpoint === AUTH_ENDPOINT && request.command === "label-add") requests++;
    return publish.call(client, subject, data, opts);
  };
  let writes = 0;
  writer.request = async (subject, data, opts) => {
    const reply = await original.call(writer, subject, data, opts);
    if (subject !== `$KV.cotal_display_labels_${space}.channel.${channel}`) return reply;
    writes++;
    throw new Error("fixture withheld the actual broker acknowledgement");
  };
  try {
    const unknown = await tool(editor, "add", "lost");
    suite.check("cotal_tags reports unknown, advises list and sends one write", unknown.isError === true &&
      /unknown.*list/i.test(text(unknown)) && requests === 1 && writes === 1, { requests, writes, result: unknown.content });
  } finally { writer.request = original; client.publish = publish; }
  const listed = await tool(editor, "list");
  suite.check("a separate list observes the edit whose acknowledgement was lost", !listed.isError &&
    JSON.stringify(listed.structuredContent) === JSON.stringify({ channel, labelVersion: 5, labels: ["lost", "status:ready"] }), listed);
}

try {
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  const events = eventChannel({ owner, actor: "editor" });
  await seedChannelRegistry({ space, servers, creds, file: { defaults: {}, channels: { [channel]: {}, [events]: { replay: true } } } });
  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false,
    watchChannels: false, watchPresence: false, card: { name: "provisioner", kind: "endpoint" } });
  stops.push(() => provisioner.stop());
  await provisioner.start();
  let writer: NatsConnection | undefined;
  const service = await startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space, servers, stateDir, store, storeIdentity: store.identity, registry: registryService, publicFace: { port: 0, trustedProxy: false },
    probeDisplayLabelWriter: nc => { writer = nc; } });
  stops.push(() => service.close());
  const starter = grantActor(stateDir, { owner, actor: "starter", scope: ["spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const parent = `${starter.owner}.${starter.actor}`;
  const editorGrant = grantActor(stateDir, { owner, actor: "editor", scope: ["tags"], allowSubscribe: [channel], allowPublish: [events] });
  await provisionAgentDurables(provisioner, { owner, actor: "editor", lifecycleUid: editorGrant.lifecycleUid! }, { subscribe: [], allowSubscribe: [channel] });
  const editor = await openConnector({ space, servers, kind: "agent", name: "editor", lifecycleUid: editorGrant.lifecycleUid!,
    subscribe: [], allowSubscribe: [channel], allowPublish: [events], capabilities: ["tags"], tls: false,
    userAuth: { owner, actor: "editor", sentinelCreds, bearer: personBearer(service, "editor") } });
  const noTags = await openSeat(provisioner, service, "no_tags", [], [channel], parent);
  const noRead = await openSeat(provisioner, service, "no_read", ["tags"], []);
  checkTagsCatalog(editor);
  try { await checkRefusedRenewal(provisioner, service); }
  catch (error) { suite.check("the refused renewal fixture completed", false, error); }
  await checkGenericTools(editor, noTags, noRead);
  await checkManagedAuthority(provisioner, service);
  assert.ok(writer);
  await checkTagsTool(editor, noTags, writer);
  const watcher = await openSeat(provisioner, service, "watcher", [], [events]);
  await checkDisplayLabelEvents({ editor, watcher, space, servers, sentinelCreds, owner, channel, events, dir: fx.dir, check: suite.check });
  await checkDisplayLabelPermissionPrompt(editor, await openPerson(service, events), channel, suite.check);
  const { hostedSeat, starter: hostedStarter } = await checkHostedDiscovery(service);
  await checkHostedWrites(hostedSeat, hostedStarter);
} catch (error) {
  suite.check("managed connector fixture completed", false, error);
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => suite.check("fixture cleanup", false, error));
  await fx.close();
}
const ran = suite.passed() + suite.failed();
if (ran !== 44) suite.check(`cell count: ran ${ran}, expected 44`, false);
suite.finish();
