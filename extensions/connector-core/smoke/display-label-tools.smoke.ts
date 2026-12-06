/** Real user-auth broker and managed seat through the connector's in-memory MCP transport. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint, DISPLAY_LABEL_COMMANDS, mintCreds, mintLifecycleUid, newIdentity,
  eventChannel, provisionAgentDurables, seedChannelRegistry, setupSpaceStreams,
} from "@cotal-ai/core";
import { MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { openAuthorityClient } from "../../../implementations/auth/src/authority-client.js";
import { cotalAuthProvider, deriveOwnerForIdpSubject, findManagedActor, grantActor, grantManagedActor, loadOwnerSecret, revokeActor, startAuthService } from "../../../implementations/auth/src/index.js";
import { registryService } from "../../../implementations/registry/src/host.js";
import { checkDisplayLabelEvents, checkDisplayLabelPermissionPrompt } from "./_display-label-events.js";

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
const commands = Object.values(DISPLAY_LABEL_COMMANDS).sort();
const stops: Array<() => Promise<unknown>> = [() => new Promise<void>(resolve => idp.close(() => resolve()))];

async function openPerson(service: Awaited<ReturnType<typeof startAuthService>>, events: string) {
  const actor = "person";
  const grant = grantActor(stateDir, { owner, actor, scope: [], allowSubscribe: [events], allowPublish: [] });
  const bearer = async () => {
    const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject("tags-owner")
      .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
    const response = await fetch(`${service.url}/exchange`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
      body: JSON.stringify({ actor, idpToken }),
    });
    assert.equal(response.status, 200, "observer bearer exchange");
    return (await response.json() as { token: string }).token;
  };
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
  return { agent, call, lifecycleUid, bearer };
}

type Seat = Awaited<ReturnType<typeof openSeat>>;
type Result = Awaited<ReturnType<Seat["call"]>>;
const text = (result: Result) => JSON.stringify(result.content);
const visible = (result: Result) => commands.filter(command => text(result).includes(`\\"command\\": \\"${command}\\"`));
const invoke = (seat: Seat, command: string, args: Record<string, unknown>) =>
  seat.call("cotal_invoke", { endpoint: "auth", command, args, timeoutMs: 4000 });

async function checkAudit(seat: Seat) {
  const stream = `KV_cotal_display_labels_${space}`;
  const reader = await openAuthorityClient({ server: servers, space, dataAccount: { pub: account.accountPublicKey, signingSeed: auth.account.signingSeed! },
    label: "smoke:label-tools-audit", log: console.error,
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    const record = await jsm.streams.getMessage(stream, { last_by_subj: `$KV.cotal_display_labels_${space}.channel.${channel}` });
    const principal = record?.json<{ audit: { principal: Record<string, unknown> } }>().audit.principal;
    const listing = await seat.agent.ep.listingCaller();
    suite.check("the stored audit names the seat's own actor, lifecycle and accepted generation",
      listing !== undefined && principal?.kind === "agent" && principal.owner === owner && principal.actor === "editor" &&
      principal.uid === seat.lifecycleUid && principal.generation === listing.generation, principal);
  } catch (error) { suite.check("managed connector edit left an attributable audit", false, error); }
  finally { await reader.close(); }
}

async function checkGenericTools(editor: Seat, noTags: Seat, noRead: Seat) {
  for (const [seat, expected] of [[editor, commands], [noTags, []]] as const) {
    const described = await seat.call("cotal_describe", { endpoint: "auth" });
    suite.check(`describe shows ${expected.length} label commands to ${seat.agent.config.name}`,
      !described.isError && visible(described).join() === expected.join(), described.content);
  }
  const added = await invoke(editor, "label-add", { channel, tag });
  suite.check("managed connector invokes label-add", !added.isError && /stored/.test(text(added)), added.content);
  const listed = await invoke(editor, "label-list", { channel });
  suite.check("managed connector invokes label-list", !listed.isError && text(listed).includes(tag), listed.content);
  for (const seat of [noTags, noRead]) {
    const denied = await invoke(seat, "label-add", { channel, tag });
    suite.check(`label-add names the refusal for ${seat.agent.config.name}`,
      denied.isError === true && /permission-denied/.test(text(denied)), denied.content);
  }
  await checkAudit(editor);
}

async function checkRetainedRefusal(seat: Seat, name: string) {
  const before = seat.agent.ep.nativeConnections();
  const result = await invoke(seat, "label-list", { channel });
  const same = JSON.stringify(seat.agent.ep.nativeConnections()) === JSON.stringify(before);
  suite.check(name, same && before.length === 1 && result.isError === true && /permission-denied/.test(text(result)), result.content);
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
  suite.check("a new start whose starter and selected grant allow tags gets the issued command surface", !described.isError && visible(described).length === commands.length, described.content);
  await checkRetainedRefusal(child, "an alias-only managed delegation cannot prove its original starter");
  grantStarter(["spawn"], first.lifecycleUid);
  await checkRetainedRefusal(child, "a non-admin starter that withdraws tags supplies no tags on the retained connection");
  grantStarter(["admin", "spawn"], first.lifecycleUid);
  await checkRetainedRefusal(child, "an admin starter that withdraws tags supplies no tags on the retained connection");
  assert.ok(revokeActor(stateDir, owner, "delegator"));
  await checkRetainedRefusal(child, "a missing starter supplies no tags on the retained connection");
  const replacement = grantStarter(["spawn", "tags"]);
  assert.notEqual(replacement.lifecycleUid, first.lifecycleUid);
  await checkRetainedRefusal(child, "a successor reusing the starter alias supplies no tags on the retained connection");
  const own = await openSeat(provisioner, service, "own_tags", ["tags"], [channel]);
  const before = await invoke(own, "label-list", { channel });
  suite.check("operator-rooted seat starts with working tags", !before.isError, before.content);
  const row = findManagedActor(stateDir, owner, "own_tags")!;
  grantManagedActor(stateDir, { ...row, tokenHash: row.tokenHash!, custody: row.custody!, scope: [] });
  await checkRetainedRefusal(own, "withdrawing the agent's own tags is enforced on the retained connection");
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
  suite.check("cotal_tags names the permission refusal", denied.isError === true && /permission-denied/.test(text(denied)), denied.content);
  const original = writer.request;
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
      /unknown.*list/i.test(text(unknown)) && writes === 1, { writes, result: unknown.content });
  } finally { writer.request = original; }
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
    space, servers, stateDir, store, storeIdentity: store.identity, registry: registryService, probeDisplayLabelWriter: nc => { writer = nc; } });
  stops.push(() => service.close());
  const starter = grantActor(stateDir, { owner, actor: "starter", scope: ["spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const parent = `${starter.owner}.${starter.actor}`;
  const editor = await openSeat(provisioner, service, "editor", ["tags"], [channel], undefined, [events]);
  const noTags = await openSeat(provisioner, service, "no_tags", [], [channel], parent);
  const noRead = await openSeat(provisioner, service, "no_read", ["tags"], []);
  await checkGenericTools(editor, noTags, noRead);
  await checkManagedAuthority(provisioner, service);
  assert.ok(writer);
  await checkTagsTool(editor, noTags, writer);
  const watcher = await openSeat(provisioner, service, "watcher", [], [events]);
  await checkDisplayLabelEvents({ editor, watcher, space, servers, sentinelCreds, owner, channel, events, dir: fx.dir, check: suite.check });
  await checkDisplayLabelPermissionPrompt(editor, await openPerson(service, events), channel, suite.check);
} catch (error) {
  suite.check("managed connector fixture completed", false, error);
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => suite.check("fixture cleanup", false, error));
  await fx.close();
}
suite.finish();
