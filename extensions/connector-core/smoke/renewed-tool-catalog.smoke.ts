import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { CotalEndpoint, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { currentToolConfig, cotalToolSpecs, MeshAgent, registerCotalTools } from "../src/index.js";
import { askOwnLiveRight } from "../src/live-rights-client.js";
import { sessionLiveRights } from "../src/session-capabilities.js";
import { deriveOwnerToken, grantManagedActor, newActorToken, startAuthService } from "../../../implementations/auth/dist/index.js";
import { startHostedAuthFixture } from "../../../implementations/auth/smoke/_hosted-auth-fixture.js";
import { bootDeliveryDaemon } from "../../../implementations/manager/smoke/_boot-delivery.js";

const { decodeJwt } = createRequire(new URL("../../../implementations/auth/package.json", import.meta.url))("jose");
const { check, finish } = createSuite();
const fixture = await startHostedAuthFixture("current-rights", 1);
const account = fixture.accounts[0]!;
const owner = deriveOwnerToken("s".repeat(32), "test|owner");
const actor = "worker";
const lifecycleUid = mintLifecycleUid();
const { actorToken, tokenHash } = newActorToken();
const row = { owner, actor, tokenHash, lifecycleUid, custody: { kind: "foreground" } as const, allowSubscribe: [], allowPublish: [] };
let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let agent: MeshAgent | undefined;
let provisioner: CotalEndpoint | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let client: InstanceType<typeof Client> | undefined;
let mcp: InstanceType<typeof McpServer> | undefined;
try {
  const creds = await mintCreds(account.auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ space: account.space, servers: fixture.servers, creds });
  grantManagedActor(account.stateDir, { ...row, scope: [] });
  provisioner = new CotalEndpoint({ space: account.space, servers: fixture.servers, creds,
    channels: [], registerPresence: false, watchPresence: false, consume: false, card: { name: "provisioner", kind: "endpoint" } });
  await provisioner.start();
  await provisionAgentDurables(provisioner, { owner, actor, lifecycleUid }, { durableMembership: false });
  delivery = await bootDeliveryDaemon({ space: account.space, servers: fixture.servers, auth: account.auth, reloadStoreIdentity: account.store.identity });
  service = await startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: account.space,
    servers: fixture.servers, store: account.store, storeIdentity: account.store.identity, stateDir: account.stateDir });
  let latest: { lifecycleUid: string; scope: string[] } | undefined;
  let revision = 0;
  let scope: string[] = [];
  let watchReads = 0;
  let exchanges = 0;
  let releaseWatch: (() => void) | undefined;
  let unavailable = false;
  const useWatch = process.argv.includes("--watch");
  const useAsk = process.argv.includes("--ask");
  let askCalls = 0;
  let ownAsks: Record<string, unknown>[] = [];
  async function exchange() {
    exchanges++;
    const response = await fetch(`${service!.url}/exchange`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` },
      body: JSON.stringify({ owner, actor, actorToken, ttlSec: useWatch ? 120 : 12 }), signal: AbortSignal.timeout(8_000),
    });
    assert.equal(response.status, 200);
    const { token } = await response.json() as { token: string };
    latest = decodeJwt(token).act;
    return token;
  }
  agent = new MeshAgent({ space: account.space, name: actor, servers: fixture.servers, tls: false, kind: "agent", lifecycleUid,
    subscribe: [], allowSubscribe: [], allowPublish: [], capabilities: [],
    ...(useWatch ? { liveRightAskTransport: { canAsk: async () => useAsk, ask: askOwnLiveRight } } : {}),
    ...(useAsk ? { mediatedCapabilityIngress: true as const } : {}),
    userAuth: { owner, actor, bearer: exchange, sentinelCreds: account.sentinelCreds } }, {});
  const endpoint = agent["ep"];
  const invoke = endpoint.invokeService.bind(endpoint);
  endpoint.invokeService = async (endpointName, command, args, options) => {
    if (endpointName === "delivery" && command === "ask-right") {
      assert.equal(useAsk, true);
      askCalls++;
      assert.deepEqual(args, { rights: [{ kind: "capability", capability: "artifacts" }], reason: "Read the brief" });
      const ask = { id: "own-request", state: "pending", revision: ++revision, expiresAt: Date.now() + 60_000, approver: "private-reviewer" };
      ownAsks = [ask];
      releaseWatch?.();
      return { reply: { ok: true, data: ask } } as Awaited<ReturnType<typeof invoke>>;
    }
    if (endpointName !== "delivery" || command !== "list" || !args?.rights) return invoke(endpointName, command, args, options);
    watchReads++;
    if (!useWatch) return { reply: { ok: true, data: {} } } as Awaited<ReturnType<typeof invoke>>;
    const request = args.rights as { afterRevision?: number; waitMs?: number };
    if (request.afterRevision === revision) {
      assert.equal(request.waitMs, 25_000);
      await new Promise<void>((resolve, reject) => {
        const signal = options?.signal;
        signal?.throwIfAborted();
        const abort = () => { releaseWatch = undefined; reject(signal?.reason); };
        signal?.addEventListener("abort", abort, { once: true });
        releaseWatch = () => { signal?.removeEventListener("abort", abort); releaseWatch = undefined; resolve(); };
      });
    }
    return { reply: { ok: true, data: { rights: unavailable ? "unavailable" : { revision, scope, allowSubscribe: [], allowPublish: [], ownAsks } } } } as Awaited<ReturnType<typeof invoke>>;
  };
  await Promise.race([agent.start(), delay(15_000, undefined, { ref: false }).then(() => { throw new Error("fixture did not bind"); })]);
  assert.ok(agent.connected, "fixture must connect to the broker");
  mcp = new McpServer({ name: "tools", version: "1" });
  registerCotalTools(mcp, agent, agent.config, "smoke", {});
  client = new Client({ name: "session", version: "1" });
  let notifications = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications++; });
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverWire), client.connect(clientWire)]);
  const gated = ["cotal_artifact_fetch", "cotal_artifact_send", "cotal_persona", "cotal_personas", "cotal_run", "cotal_spawn"];
  const visible = async () => (await client!.listTools()).tools.map((tool: { name: string }) => tool.name).filter((name: string) => gated.includes(name)).sort();
  async function checkScope(nextScope: string[], expected: string[]) {
    const before = notifications;
    const readsBefore = watchReads;
    grantManagedActor(account.stateDir, { ...row, scope: nextScope });
    scope = nextScope;
    revision++;
    releaseWatch?.();
    const deadline = Date.now() + (useWatch ? 4_000 : 16_000);
    let names = await visible();
    while (Date.now() < deadline && (JSON.stringify(names) !== JSON.stringify(expected) || !agent!.transportConnected ||
        (useWatch && !useAsk && nextScope.includes("artifacts") && !latest?.scope.includes("artifacts")))) {
      await delay(100);
      names = await visible();
    }
    assert.equal(latest?.lifecycleUid, lifecycleUid);
    if (!useWatch || (!useAsk && nextScope.includes("artifacts"))) assert.deepEqual(latest?.scope, nextScope);
    if (!useWatch) assert.ok(watchReads <= readsBefore + 1, "an older service is probed at most once per connection");
    check(`The same lifecycle and MCP session list ${expected.length} gated tools after the edit`,
      JSON.stringify(names) === JSON.stringify(expected) && agent!.connected && agent!.transportConnected && notifications > before, { names, notifications });
  }
  assert.deepEqual(await visible(), []);
  if (useWatch) {
    const deadline = Date.now() + 2_000;
    while (!releaseWatch && Date.now() < deadline) await delay(20);
    assert.ok(releaseWatch, "revision question is open on the initial connection");
    check("Access ask appears only when the delivery service offers its command",
      (await client.listTools()).tools.some(tool => tool.name === "cotal_ask_right") === useAsk);
    if (useAsk) {
      const broker = endpoint["conn"].nc;
      const cid = broker?.info?.client_id;
      const before = exchanges;
      const ask = (args: Record<string, unknown>) => client!.callTool({ name: "cotal_ask_right", arguments: args });
      const pending = await ask({ right: { kind: "capability", capability: "artifacts" }, reason: " Read the brief " });
      check("The request is pending and carries no reviewer identity", /own-request: pending/.test(JSON.stringify(pending)) &&
        !JSON.stringify(pending).includes("private-reviewer") && askCalls === 1);
      await delay(50);
      const own = await ask({ askId: "own-request" });
      const foreign = await ask({ askId: "different-request" });
      check("A status call only finds this lifecycle's own request", /own-request: pending/.test(JSON.stringify(own)) && foreign.isError === true && askCalls === 1);
      check("A pending request changes no gated tools", (await visible()).length === 0);
      for (const state of ["approved", "denied", "expired"] as const) {
        revision++;
        ownAsks = ownAsks.map(record => ({ ...record, state, revision }));
        scope = state === "approved" ? ["artifacts"] : [];
        releaseWatch?.();
        const deadline = Date.now() + 2_000;
        let reply = await ask({ askId: "own-request" });
        while (Date.now() < deadline && !JSON.stringify(reply).includes(`own-request: ${state}`)) {
          await delay(20);
          reply = await ask({ askId: "own-request" });
        }
        check(`The watched ${state} status projects the appropriate tools on the same connection`,
          JSON.stringify(reply).includes(`own-request: ${state}`) && (await visible()).length === (state === "approved" ? 2 : 0) &&
          cid !== undefined && endpoint["conn"].nc?.info?.client_id === cid && exchanges === before);
      }
    }
  }
  await checkScope(["artifacts", "spawn", "run"], gated);
  const fixed = cotalToolSpecs(currentToolConfig(agent, agent.config), "smoke", {}, undefined, undefined, undefined, true);
  await checkScope(["artifacts-read"], ["cotal_artifact_fetch"]);
  const refused = await fixed.find(tool => tool.name === "cotal_artifact_send")!.run(agent, agent.config, { path: "test", channel: "test" });
  check("A tool on a fixed catalog reports the capability removed from its session", refused.isError === true &&
    refused.text === "This session's current grant does not include artifacts.", refused);
  await checkScope([], []);
  if (useWatch && !useAsk) {
    const starts = ["cotal_persona", "cotal_personas", "cotal_spawn"];
    const tagTool = async () => (await client!.listTools()).tools.some(tool => tool.name === "cotal_tags");
    const until = async (reached: () => boolean | Promise<boolean>) => {
      const deadline = Date.now() + 4_000;
      while (!await reached() && Date.now() < deadline) await delay(20);
      return reached();
    };
    const same = async (expected: string[]) => JSON.stringify(await visible()) === JSON.stringify(expected);
    await checkScope(["spawn", "tags"], starts);
    check("A sign-in with tags is offered the tags tool", await until(tagTool), latest);
    unavailable = true;
    releaseWatch?.();
    check("The session's current rights cannot be read", await until(() => sessionLiveRights(agent!) === "unavailable"));
    check("A gap after an answer with tags keeps the start tools and the tags tool", await same(starts) && await tagTool(),
      { gated: await visible(), tags: await tagTool() });
    unavailable = false;
    scope = ["spawn"];
    revision++;
    releaseWatch?.();
    check("An answer without tags removes the tags tool and keeps the start tools",
      await until(async () => sessionLiveRights(agent!) !== "unavailable" && !await tagTool()) && await same(starts) && latest?.scope.includes("tags") === true,
      { gated: await visible(), tags: await tagTool(), bearer: latest?.scope });
    unavailable = true;
    releaseWatch?.();
    check("A gap after that answer does not bring the tags tool back",
      await until(() => sessionLiveRights(agent!) === "unavailable") && await same(starts) && !await tagTool(), { gated: await visible(), tags: await tagTool() });
  }
  if (useWatch) {
    unavailable = true;
    releaseWatch?.();
    const deadline = Date.now() + 2_000;
    let text = "";
    while (Date.now() < deadline && !text.includes("current grant unavailable")) {
      const spec = cotalToolSpecs(agent.config).find(tool => tool.name === "cotal_orientation")!;
      text = (await spec.run(agent, agent.config, {})).text;
      await delay(20);
    }
    check("Orientation distinguishes an unavailable current grant from an empty grant", text.includes("capabilities: current grant unavailable"));
  }
} finally {
  await Promise.allSettled([client?.close(), mcp?.close()]);
  try { await agent?.stop(); }
  finally {
    await Promise.allSettled([service?.close(), provisioner?.stop(), delivery?.stop()]);
    await fixture.close();
  }
}
finish();
