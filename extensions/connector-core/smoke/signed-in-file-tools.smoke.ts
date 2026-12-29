/**
 * The file tools of signed-in agents on a mesh that serves files and no live rights, which is how `cotal up` starts it.
 * Each session asks for its live rights and gets no answer. After that one agent sends a file and another opens it,
 * through a channel and through a direct message. The broker, the sign-in service and the file service are the shipped
 * ones, and every call goes through the connector's own tool list.
 *
 * `smoke:standing-tool-catalog` covers which tools such a session is offered.
 *
 * Run: pnpm smoke:signed-in-file-tools   (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_READ_CAPABILITY, CotalEndpoint, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, provisionAgentDurables, seedChannelRegistry, setupSpaceStreams,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
} from "../../../packages/workspace/dist/index.js";
import { MeshAgent, registerCotalTools } from "../src/index.js";
import {
  decideCurrentCapabilityGrant, deriveOwnerToken, grantActor, grantManagedActor, newActorToken, startAuthService,
} from "../../../implementations/auth/dist/index.js";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { startDeliveryService } from "../../../implementations/delivery/dist/index.js";
import { rightsUnanswered } from "./_unanswered-rights.js";

const { check, finish, passed, failed } = createSuite();
const EXPECTED = 7;
const channel = "work.files";
const fileTools = ["cotal_artifact_fetch", "cotal_artifact_send", "cotal_artifact_unshare"];
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const fixture = await startHostedAuthFixture("signed-files", 1, { fullResolver: true });
const { space, stateDir, store, auth, accountPublicKey, sentinelCreds } = fixture.accounts[0]!;
const { servers } = fixture;
const owner = deriveOwnerToken("s".repeat(32), "test|owner");
const stops: Array<() => Promise<unknown>> = [];

try {
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  await seedChannelRegistry({ space, servers, creds, file: { channels: { [channel]: { deliveryClass: "durable" } } } });
  const service = await startAuthService({ context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space, servers, store,
    storeIdentity: store.identity, stateDir });
  stops.push(() => service.close());

  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  const delivery = await startDeliveryService({
    context: { accountPublicKey, lifecycleUid: mintLifecycleUid() }, space, servers, stateDir, store, storeIdentity: store.identity,
    endpoints: [ARTIFACTS_ENDPOINT],
    // The same question a local mesh asks its sign-in state before each file command.
    authorizeArtifacts: async ({ caller, command, deadline, signal }) => (await decideCurrentCapabilityGrant(stateDir, {
      artifactCaller: { owner: caller.owner, actor: caller.actor, uid: caller.lifecycleUid }, command, space }, { deadline, signal })).decision,
  });
  stops.push(() => delivery.close());
  await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], registerPresence: false, watchPresence: false, consume: false,
    card: { name: "provisioner", kind: "endpoint" } });
  await provisioner.start();
  stops.push(() => provisioner.stop());
  grantActor(stateDir, { owner, actor: "cli", scope: ["spawn", ARTIFACTS_CAPABILITY], allowSubscribe: [channel], allowPublish: [channel] });

  const open = async (actor: string, scope: string[]) => {
    const lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
    const access = { allowSubscribe: [channel], allowPublish: [channel] };
    grantManagedActor(stateDir, { owner, actor, tokenHash, lifecycleUid, parent: `${owner}.cli`, custody: { kind: "foreground" }, scope, ...access });
    await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { subscribe: [channel], allowSubscribe: [channel] });
    const bearer = async () => {
      const response = await fetch(`${service.url}/exchange`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
        body: JSON.stringify({ owner, actor, actorToken, ttlSec: 120 }), signal: AbortSignal.timeout(8_000),
      });
      assert.equal(response.status, 200);
      return (await response.json() as { token: string }).token;
    };
    const root = join(fixture.dir, `work-${actor}`);
    mkdirSync(root);
    const env = { COTAL_WORKSPACE_ROOT: root };
    const agent = new MeshAgent({ space, name: actor, servers, tls: false, kind: "agent", lifecycleUid, subscribe: [channel], ...access,
      capabilities: scope, userAuth: { owner, actor, bearer, sentinelCreds } }, env);
    agent.on("error", () => {});
    stops.push(() => agent.stop());
    await agent.start();
    await agent.waitUntilConnected(15_000);
    const server = new McpServer({ name: "tools", version: "1" });
    const client = new Client({ name: "session", version: "1" });
    registerCotalTools(server, agent, agent.config, "smoke", env);
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    stops.push(() => server.close(), () => client.close());
    await Promise.all([server.connect(serverWire), client.connect(clientWire)]);
    const tools = async () => (await client.listTools()).tools.map(tool => tool.name).filter(name => fileTools.includes(name)).sort();
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }).catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
      return { failed: reply.isError === true, text: (reply.content as { type: string; text?: string }[]).map(part => part.text ?? "").join("\n") };
    };
    return { agent, root, tools, call };
  };

  const sender = await open("sender", [ARTIFACTS_CAPABILITY]);
  const reader = await open("reader", [ARTIFACTS_READ_CAPABILITY]);
  const plain = await open("plain", []);
  const all = [sender, reader, plain];
  check("no session gets an answer about its live rights", (await Promise.all(all.map(({ agent }) => rightsUnanswered(agent["ep"])))).every(Boolean));
  const offered = await Promise.all(all.map(({ tools }) => tools()));
  check("after that each session is offered the file tools its sign-in grants, and one without the right none",
    JSON.stringify(offered) === JSON.stringify([fileTools, ["cotal_artifact_fetch"], []]), offered);

  /** The file `reader` saved, as the tool names its path. */
  const savedBy = (reply: { failed: boolean; text: string }) => {
    const path = / to (\/.*)\.$/m.exec(reply.text)?.[1];
    return reply.failed || path === undefined ? undefined : { path, bytes: readFileSync(path) };
  };
  const made = (name: string) => {
    const bytes = randomBytes(300 * 1024);
    writeFileSync(join(sender.root, name), bytes);
    return { bytes, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
  };

  const report = made("report.bin");
  const posted = await sender.call("cotal_artifact_send", { channel, path: "report.bin" });
  check("an agent sends a file to a channel", !posted.failed && posted.text.startsWith(`Attached ${report.digest} to #${channel} at seq `), posted);
  const opened = await reader.call("cotal_artifact_fetch", { channel, digest: report.digest });
  const saved = savedBy(opened);
  check("another agent opens it and has the same bytes, in its own workspace",
    saved !== undefined && saved.bytes.equals(report.bytes) && saved.path.startsWith(join(reader.root, ".cotal", "attachments")), opened);

  const note = made("note.bin");
  const present = async () => (await sender.agent.readRoster()).roster.some(peer => peer.card.name === "reader" && peer.lifecycleUid !== undefined);
  for (let tries = 0; tries < 50 && !await present(); tries++) await delay(100);
  const direct = await sender.call("cotal_artifact_send", { to: "reader", path: "note.bin" });
  const ref = /\bref ([0-9a-f]{32})\b/.exec(direct.text)?.[1];
  const received = await reader.call("cotal_artifact_fetch", { digest: note.digest, ref });
  check("an agent sends a file in a direct message and the peer opens the same bytes", !direct.failed && savedBy(received)?.bytes.equals(note.bytes) === true,
    { direct, received });

  writeFileSync(join(reader.root, "report.bin"), report.bytes);
  const back = await reader.call("cotal_artifact_send", { channel, path: "report.bin" });
  check("an agent that may only open files can't send one", back.failed, back);
  const shut = await plain.call("cotal_artifact_fetch", { channel, digest: report.digest });
  check("an agent without the right can't open the file, though it reads the channel", shut.failed && !shut.text.includes("Saved"), shut);
} catch (error) {
  check("the suite ran to its end", false, (error as Error).stack ?? String(error));
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => check(`cleanup: ${(error as Error).message}`, false));
  await fixture.close();
}
finish();
if (passed() + failed() !== EXPECTED) {
  console.error(`expected ${EXPECTED} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
