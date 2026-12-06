/** Real user-auth broker and managed seat through the connector's in-memory MCP transport. */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  CotalEndpoint, DISPLAY_LABEL_COMMANDS, mintCreds, mintLifecycleUid, newIdentity,
  provisionAgentDurables, seedChannelRegistry, setupSpaceStreams,
} from "@cotal-ai/core";
import { MeshAgent, registerCotalTools, type AgentConfig } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { openAuthorityClient } from "../../../implementations/auth/src/authority-client.js";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, startAuthService } from "../../../implementations/auth/src/index.js";
import { registryService } from "../../../implementations/registry/src/host.js";

const suite = createSuite();
const fx = await startHostedAuthFixture("tags-tools", 1);
const account = fx.accounts[0]!;
const { space, stateDir, sentinelCreds, store, auth } = account;
const { servers } = fx;
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, "http://127.0.0.1:1", "tags-owner");
const channel = "labels.shared";
const tag = "status:managed";
const commands = Object.values(DISPLAY_LABEL_COMMANDS).sort();
const stops: Array<() => Promise<unknown>> = [];

async function openSeat(provisioner: CotalEndpoint, service: Awaited<ReturnType<typeof startAuthService>>,
  actor: string, scope: string[], allowSubscribe: string[], parent?: string) {
  const lifecycleUid = mintLifecycleUid();
  const grant = await cotalAuthProvider.grantAgent({ store, dir: stateDir, space, broker: { server: servers }, owner, actor,
    scope, allowSubscribe, allowPublish: [], parent, lifecycleUid, fresh: true, custody: { kind: "foreground" } });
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
    allowSubscribe, allowPublish: [], capabilities: scope, tls: false, userAuth: { owner, actor, sentinelCreds, bearer } };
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
  agent.start();
  await agent.waitUntilConnected();
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  return { agent, call, lifecycleUid };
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

try {
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  await seedChannelRegistry({ space, servers, creds, file: { defaults: {}, channels: { [channel]: {} } } });
  const provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false,
    watchChannels: false, watchPresence: false, card: { name: "provisioner", kind: "endpoint" } });
  stops.push(() => provisioner.stop());
  await provisioner.start();
  const service = await startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space, servers, stateDir, store, storeIdentity: store.identity, registry: registryService });
  stops.push(() => service.close());
  const starter = grantActor(stateDir, { owner, actor: "starter", scope: ["spawn", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const parent = `${starter.owner}.${starter.actor}`;
  const editor = await openSeat(provisioner, service, "editor", ["tags"], [channel], parent);
  const noTags = await openSeat(provisioner, service, "no_tags", [], [channel], parent);
  const noRead = await openSeat(provisioner, service, "no_read", ["tags"], [], parent);
  await checkGenericTools(editor, noTags, noRead);
} catch (error) {
  suite.check("managed connector fixture completed", false, error);
} finally {
  for (const stop of stops.reverse()) await stop().catch(error => suite.check("fixture cleanup", false, error));
  await fx.close();
}
suite.finish();
