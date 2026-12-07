import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  AUTH_ENDPOINT, CotalEndpoint, dialerFor, epRequestSubject, eventChannel, isPublishPermissionDenied,
  issuedBucket, issuedEvidenceKey, mintCreds, mintLifecycleUid, newIdentity, registryListingCaller,
  seedChannelRegistry, setupSpaceStreams, standaloneConnectOpts, type ConversationSelection, type EpCaller, type IssuedCaller, type IssuedEvidence,
} from "@cotal-ai/core";
import { resolveTargetOrThrow } from "../../../packages/workspace/src/connect.js";
import type { MeshTarget } from "../../../packages/workspace/src/mesh-target.js";
import { CONVERSATION_RESUME_PREFIX, conversationResumeToken } from "../../../packages/workspace/src/conversation-resume.js";
import { ApprovalRequired, configFromEnv, MeshAgent, registerCotalGatewayTools, registerCotalTools,
  type AgentConfig, type GatewayHost } from "@cotal-ai/connector-core";
import { startApprovalAuthority, type FixtureRequest, type LocalIssuer } from "../../../implementations/auth/smoke/_approval-authority.js";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { openAuthorityClient } from "../../../implementations/auth/src/authority-client.js";
import { saveIdpSession } from "../../../implementations/auth/src/login.js";
import { findManagedActor, grantActor, grantManagedActor, loadOwnerSecret, deriveOwnerForIdpSubject,
  startAuthService } from "../../../implementations/auth/src/index.js";
import { SpawnerGrantRefusal } from "../../../implementations/auth/src/ledger.js";
import { captureGrantOccurrence } from "../../../implementations/auth/src/managed-parent-admission.js";
import { chatHolderHash } from "../../../implementations/auth/src/chat-session-authority.js";
import { openPublishDenialWatch } from "../../../packages/core/src/endpoint-publish-denial.js";
import { provisionUserApp } from "../../../implementations/cli/src/lib/app-user-identity.js";
import { registryService } from "../../../implementations/registry/src/host.js";

type Stops = Array<() => Promise<unknown>>;
type ChatGrant = Parameters<typeof grantManagedActor>[1];
type RefusedSelection = { kind: "capability"; item: string } | { kind: "channel"; item: ConversationSelection["channels"][number] };

// Issuance seam: replace the legacy write with the real approval-linked entry point when available.
async function issueApprovedChat(stateDir: string, row: FixtureRequest, grant: ChatGrant,
  approval: { owner: string; actor: string; uid: string; grantOccurrence: string }): Promise<RefusedSelection[] | undefined> {
  assert.equal(grant.parent, `${approval.owner}.${approval.actor}`);
  try { grantManagedActor(stateDir, grant); }
  catch (error) {
    if (!(error instanceof SpawnerGrantRefusal) || !row.approved) throw error;
    // Translate the legacy writer's refusal to the issuer's selection reply.
    const refused: RefusedSelection[] = [];
    if (error.message.includes("scope [tags] beyond")) refused.push({ kind: "capability", item: "tags" });
    for (const item of row.approved.channels) {
      if (error.message.includes(`read [${item.channel}] beyond`)) refused.push({ kind: "channel", item });
    }
    if (!refused.length) throw error;
    return refused;
  }
}

async function fixtureIdp(stops: Stops) {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const jwk = { ...await exportJWK(publicKey), kid: "chat-tags", alg: "EdDSA" };
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  stops.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sub = "display-labels-chat-owner";
  const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject(sub)
    .setIssuer(origin).setAudience(origin).setIssuedAt().setExpirationTime("10m").sign(privateKey);
  return { origin, sub, token, url: `${origin}/api/auth` };
}

async function mcpClient(server: McpServer, stops: Stops) {
  const client = new Client({ name: "chat-label-smoke", version: "1" });
  const [caller, handler] = InMemoryTransport.createLinkedPair();
  stops.push(() => server.close(), () => client.close());
  await server.connect(handler);
  await client.connect(caller);
  return client;
}

async function chatConnector(config: AgentConfig, stops: Stops) {
  const agent = new MeshAgent(config, process.env, { eventsArmed: false });
  agent.on("error", error => console.error("chat connector:", error.message));
  stops.push(() => agent.stop());
  const server = new McpServer({ name: "chat-label-tools", version: "1" });
  registerCotalTools(server, agent, config);
  const client = await mcpClient(server, stops);
  await agent.start();
  await agent.waitUntilConnected(15_000);
  return { agent, tags: (channel: string, tag: string) => client.callTool({ name: "cotal_tags", arguments: { action: "add", channel, tag } }),
    invoke: (channel: string, tag: string) => client.callTool({ name: "cotal_invoke", arguments: {
      endpoint: "auth", command: "label-add", args: { channel, tag }, timeoutMs: 4000,
    } }) };
}

async function readEvidence(account: Awaited<ReturnType<typeof startHostedAuthFixture>>["accounts"][number], servers: string, stops: Stops) {
  const { space, auth, accountPublicKey } = account;
  const labels = `cotal_display_labels_${space}`;
  const issued = issuedBucket(space);
  const reader = await openAuthorityClient({ server: servers, space, dataAccount: { pub: accountPublicKey, signingSeed: auth.account.signingSeed! },
    label: "smoke:label-chat-evidence", log: console.error, grants: id => ({ subscribe: [`_INBOX_${id}.>`],
      publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.KV_${labels}`, `$JS.API.STREAM.MSG.GET.KV_${issued}`] }) });
  stops.push(() => reader.close());
  const jsm = await jetstreamManager(reader.nc);
  return {
    async audit(channel: string): Promise<unknown> {
      try { return (await jsm.streams.getMessage(`KV_${labels}`, { last_by_subj: `$KV.${labels}.channel.${channel}` }))?.json(); }
      catch (error) {
        if (error instanceof JetStreamApiError && error.code === 10037) return undefined;
        throw error;
      }
    },
    async evidence(caller: IssuedCaller): Promise<IssuedEvidence> {
      return (await jsm.streams.getMessage(`KV_${issued}`, { last_by_subj: `$KV.${issued}.${issuedEvidenceKey({ space, ...caller })}` }))!.json();
    },
  };
}

export async function startChatLabelFixture(channels: string[], stops: Stops) {
  const idp = await fixtureIdp(stops);
  const hosted = await startHostedAuthFixture("tags-chat", 2, { idpUrl: idp.url });
  stops.push(() => hosted.close());
  const { servers } = hosted;
  const account = hosted.accounts[0]!;
  const { stateDir, space, store, auth, accountPublicKey, sentinelCreds } = account;
  const home = join(hosted.dir, "home");
  mkdirSync(home, { mode: 0o700 });
  process.env.COTAL_HOME = home;
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, idp.origin, idp.sub);
  const grant = (actor: "cli" | "web", scope: string[], read: string[], lifecycleUid?: string) =>
    grantActor(stateDir, { owner, actor, scope, lifecycleUid, allowSubscribe: read, allowPublish: [eventChannel({ owner, actor })] });
  const cli = grant("cli", ["tags"], channels);
  const web = grant("web", ["admin", "tags"], [">"]);
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  await seedChannelRegistry({ space, servers, creds, file: { defaults: {}, channels: Object.fromEntries(channels.map(channel => [channel, {}])) } });
  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false,
    watchPresence: false, watchChannels: false, card: { name: "chat-provisioner", kind: "endpoint" } });
  stops.push(() => provisioner.stop());
  await provisioner.start();
  const service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
    servers, stateDir, store, storeIdentity: store.identity, publicFace: { port: 0, trustedProxy: false }, registry: registryService });
  stops.push(() => service.close());
  const human = randomBytes(32).toString("base64url");
  saveIdpSession(home, idp.url, { token: human, sub: idp.sub, expiresAt: Math.floor(Date.now() / 1000) + 600 });
  const authority = await startApprovalAuthority({ home, human });
  stops.push(() => authority.close());
  setDefaultCACertificates([...getCACertificates("default"), readFileSync(authority.caFile, "utf8")]);
  process.env.NODE_EXTRA_CA_CERTS = authority.caFile;
  assert.ok(service.publicUrl);
  const exchange = `${service.publicUrl}/exchange`;
  const attempts = new Map<string, ChatGrant>();
  const approvals = new Map<string, Parameters<typeof issueApprovedChat>[3]>();
  const local: LocalIssuer = { stateDir, provisioner, auth, servers, async issueManaged(row, input) {
    const approval = approvals.get(row.requestId);
    assert.ok(approval, "issuance must follow the fixture person's recorded decision");
    attempts.set(row.requestId, input);
    return issueApprovedChat(stateDir, row, input, approval);
  } };
  const userAuth = { provider: "cotal", idp: { url: idp.url, issuer: idp.origin, audience: idp.origin } };
  authority.addMesh({ space, server: servers, root: home, owner, userAuth, sentinelCreds, exchange, local,
    selection: true, resume: true, displayLabels: true });
  const oldSpace = hosted.accounts[1]!.space;
  authority.addMesh({ space: oldSpace, server: servers, root: home, owner, userAuth, sentinelCreds: hosted.accounts[1]!.sentinelCreds,
    selection: true, displayLabels: false });
  const target: MeshTarget = await resolveTargetOrThrow({ space });
  const oldTarget: MeshTarget = await resolveTargetOrThrow({ space: oldSpace });
  const callAuth = async (path: string, body: unknown, headers?: Record<string, string>) => {
    const res = await fetch(`${service.url}${path}`, { method: "POST", signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${service.cap}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { authority, owner, stateDir, space, servers, sentinelCreds, idp, grant, cli, web, attempts, target, oldTarget, callAuth,
    decide(row: FixtureRequest, approvingGrant: ReturnType<typeof grant>, decision: ConversationSelection | "deny") {
      assert.equal(approvingGrant.owner, owner);
      const { actor, lifecycleUid: uid } = approvingGrant;
      assert.ok(uid);
      const occurrence = captureGrantOccurrence(stateDir, { owner, actor, uid });
      assert.ok(occurrence);
      approvals.set(row.requestId, { owner, actor, uid, grantOccurrence: occurrence.grantOccurrence });
      authority.decide(row.requestId, decision === "deny" ? decision : { approve: decision });
      assert.equal(row.actor, undefined, "the decision itself must not issue a conversation");
    },
    postRequest: async (targetSpace: string, request: unknown) => {
      const res = await fetch(`${authority.base}/api/spaces/${targetSpace}/conversation-identities`, { method: "POST",
        headers: { authorization: `Bearer ${human}`, "content-type": "application/json" }, body: JSON.stringify(request) });
      return { status: res.status, body: await res.json() as unknown };
    }, ...await readEvidence(account, servers, stops) };
}

type Fixture = Awaited<ReturnType<typeof startChatLabelFixture>>;

export async function chatGateway(fixture: Fixture, stops: Stops, displayLabels: boolean) {
  const { space } = fixture;
  const opened = new Map<string, Awaited<ReturnType<typeof chatConnector>>>();
  const credentials = new Map<string, string>();
  const host: GatewayHost = {
    account(_auth, meta) {
      assert.equal(meta?.["fixture/connection"], fixture.owner);
      return fixture.owner;
    },
    async open(account, name, _context, selection, approvalId) {
      assert.equal(account, fixture.owner);
      const session = `fixture-${name}`;
      const original = [...fixture.authority.requests.values()].find(row => row.label === name);
      if (approvalId) assert.equal(approvalId, original?.approval.id);
      const result = await provisionUserApp(fixture.target, name, session, true, selection);
      if ("pending" in result) throw new ApprovalRequired(result.pending, space);
      const config = { ...configFromEnv(result.env), turnRelay: false as const };
      assert.ok(config.userAuth && findManagedActor(fixture.stateDir, account, config.userAuth.actor));
      const { dir } = result.retire;
      const saved = readFileSync(join(dir, "actor.token"), "utf8").trim();
      credentials.set(name, saved.startsWith(CONVERSATION_RESUME_PREFIX)
        ? conversationResumeToken(JSON.parse(saved.slice(CONVERSATION_RESUME_PREFIX.length))) : saved);
      const seat = opened.get(name) ?? await chatConnector(config, stops);
      assert.deepEqual(seat.agent.config.userAuth, config.userAuth);
      assert.equal(seat.agent.config.lifecycleUid, config.lifecycleUid);
      opened.set(name, seat);
      return { id: name, agent: seat.agent, config };
    },
    async find(account, id) {
      const seat = opened.get(id);
      return account === fixture.owner && seat ? { id, agent: seat.agent, config: seat.agent.config } : undefined;
    },
    async close() { throw new Error("fixture closes connections at teardown"); },
  };
  const server = new McpServer({ name: "chat-label-gateway", version: "1" });
  registerCotalGatewayTools(server, host, "display-label-chat", { selection: true, conversationDisplayLabels: displayLabels, approvalResume: true });
  const client = await mcpClient(server, stops);
  return { client, opened, credentials, connect: (args: Record<string, unknown>) => client.callTool({
    name: "cotal_connect", arguments: args, _meta: { "fixture/connection": fixture.owner },
  }) };
}

async function brokerRefusesLabel(fixture: Fixture, token: string, caller: EpCaller) {
  const { servers, space, sentinelCreds } = fixture;
  const opts = standaloneConnectOpts({ bearer: token, sentinelCreds, tls: false });
  const nc = await dialerFor(servers)({ ...opts, servers, reconnect: false });
  try {
    const issued = await registryListingCaller(nc, space, caller, { connId: String(opts.name), exp: decodeJwt(token).exp });
    const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: AUTH_ENDPOINT, command: "label-add", caller: issued ?? caller,
      nonce: randomBytes(18).toString("base64url") });
    const watch = openPublishDenialWatch(nc, subject, error => error, "display label publish");
    try {
      const denied = watch.denied.catch((error: unknown) => isPublishPermissionDenied(error));
      nc.publish(subject, "{}");
      assert.equal(await Promise.race([denied, nc.flush().then(() => new Promise<false>(resolve => setImmediate(() => resolve(false))))]), true);
    } finally { watch.release(); }
  } finally { await nc.close(); }
}

export async function restrictedBearers(fixture: Fixture, channel: string) {
  const { callAuth, owner, idp } = fixture;
  const idpToken = idp.token;
  const holderProof = randomBytes(32).toString("base64url");
  const chat = await callAuth("/chat-session/open", { idpToken, holderHash: chatHolderHash(holderProof), read: [channel], post: [], ttlSec: 60 });
  assert.equal(chat.status, 200);
  const { actor, lifecycleUid } = chat.body;
  assert.ok(typeof actor === "string" && typeof lifecycleUid === "string");
  try {
    const bare = await callAuth("/chat-session/bearer", { idpToken, actor, holderProof });
    const view = await callAuth("/exchange", { idpToken, actor: "web", view: "admin" });
    assert.equal(bare.status, 200);
    assert.equal(view.status, 200);
    assert.ok(typeof bare.body.token === "string" && typeof view.body.token === "string");
    await brokerRefusesLabel(fixture, bare.body.token, { owner, actor, uid: lifecycleUid });
    await brokerRefusesLabel(fixture, view.body.token, { owner, actor: "web", uid: fixture.web.lifecycleUid! });
  } finally {
    assert.equal((await callAuth("/chat-session/retire", { idpToken, actor, lifecycleUid, holderProof })).status, 200);
  }
}
