/** A signed-in session on a mesh whose delivery daemon serves no live rights, which is how `cotal up` starts it.
 *  The session asks for its live rights, gets no answer, and must keep the tools its sign-in grants. */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CotalEndpoint, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { MeshAgent, registerCotalTools } from "../src/index.js";
import { sessionLiveRights } from "../src/session-capabilities.js";
import { deriveOwnerToken, grantManagedActor, newActorToken, startAuthService } from "../../../implementations/auth/dist/index.js";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { bootDeliveryDaemon } from "../../../implementations/manager/smoke/_boot-delivery.js";

const { check, finish } = createSuite();
const fixture = await startHostedAuthFixture("standing-rights", 1);
const account = fixture.accounts[0]!;
const { space, stateDir, store } = account;
const { servers } = fixture;
const owner = deriveOwnerToken("s".repeat(32), "test|owner");
const gated = ["cotal_artifact_fetch", "cotal_artifact_send", "cotal_persona", "cotal_personas", "cotal_run", "cotal_spawn", "cotal_tags"];
const stops: Array<() => Promise<unknown>> = [];

try {
  const creds = await mintCreds(account.auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], registerPresence: false, watchPresence: false, consume: false,
    card: { name: "provisioner", kind: "endpoint" } });
  await provisioner.start();
  stops.push(() => provisioner.stop());
  const delivery = await bootDeliveryDaemon({ space, servers, auth: account.auth, reloadStoreIdentity: store.identity });
  stops.push(() => delivery.stop());
  const service = await startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space,
    servers, store, storeIdentity: store.identity, stateDir });
  stops.push(() => service.close());

  const open = async (actor: string, scope: string[]) => {
    const lifecycleUid = mintLifecycleUid();
    const { actorToken, tokenHash } = newActorToken();
    grantManagedActor(stateDir, { owner, actor, tokenHash, lifecycleUid, custody: { kind: "foreground" }, scope, allowSubscribe: [], allowPublish: [] });
    await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { durableMembership: false });
    const bearer = async () => {
      const response = await fetch(`${service.url}/exchange`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
        body: JSON.stringify({ owner, actor, actorToken, ttlSec: 120 }), signal: AbortSignal.timeout(8_000),
      });
      assert.equal(response.status, 200);
      return (await response.json() as { token: string }).token;
    };
    const agent = new MeshAgent({ space, name: actor, servers, tls: false, kind: "agent", lifecycleUid, subscribe: [], allowSubscribe: [], allowPublish: [],
      capabilities: scope, userAuth: { owner, actor, bearer, sentinelCreds: account.sentinelCreds } }, {});
    stops.push(() => agent.stop());
    await agent.start();
    await agent.waitUntilConnected(15_000);
    const server = new McpServer({ name: "tools", version: "1" });
    const client = new Client({ name: "session", version: "1" });
    registerCotalTools(server, agent, agent.config, "smoke", {});
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    stops.push(() => server.close(), () => client.close());
    await Promise.all([server.connect(serverWire), client.connect(clientWire)]);
    const tools = async () => (await client.listTools()).tools.map(tool => tool.name).filter(name => gated.includes(name)).sort();
    const answered = async () => {
      const deadline = Date.now() + 20_000;
      while (sessionLiveRights(agent) !== "unavailable" && Date.now() < deadline) await delay(100);
      return sessionLiveRights(agent) === "unavailable";
    };
    return { client, tools, answered };
  };

  const full = await open("full", ["artifacts", "run", "spawn", "tags"]);
  const plain = await open("plain", []);
  const reader = await open("reader", ["artifacts-read"]);
  check("No session gets an answer about its live rights", (await Promise.all([full, plain, reader].map(session => session.answered()))).every(Boolean));
  const all = await full.tools();
  check("The session keeps the file, start, run and tags tools its sign-in grants", JSON.stringify(all) === JSON.stringify(gated), all);
  const read = await reader.tools();
  check("A session that may only open files keeps that one tool", JSON.stringify(read) === JSON.stringify(["cotal_artifact_fetch"]), read);
  const none = await plain.tools();
  check("A session whose sign-in grants none of them is offered none", none.length === 0, none);
  const sent = JSON.stringify(await full.client.callTool({ name: "cotal_artifact_send", arguments: { path: "no-such-file", channel: "general" } })
    .catch((error: Error) => ({ thrown: error.message })));
  check("A file call reaches the tool, which finds no workspace here", sent.includes("this session has no workspace root to send attachments from"), sent);
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => check(`cleanup: ${(error as Error).message}`, false));
  await fixture.close();
}
finish();
