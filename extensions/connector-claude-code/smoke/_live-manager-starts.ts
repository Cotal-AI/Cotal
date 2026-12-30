import nodeAssert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { discardLaunchArtifacts } from "@cotal-ai/core";
import { controlEndpoint, materialEnv } from "@cotal-ai/connector-core";
import { countedAssert } from "@cotal-ai/smoke-kit";

type Target = { owner: string; actor: string; lifecycleUid: string };
type Agent = Target & { actorToken: string };
type Edit = { expectedRevision: number; operationId: string } & (
  { kind: "add"; rights: { kind: "capability"; capability: "spawn" | "run" }[]; expiresAt: number } |
  { kind: "remove"; grantId: string }
);
interface Fixture {
  dir: string; space: string; servers: string; sentinelCredsPath: string; managerInstanceId: string;
  live: Agent; legacy: Agent; exchangeUrl: string; exchangeCap: string;
  review(target: Target): Promise<{ revision: number }>;
  edit(target: Target, edit: Edit): Promise<{ revision: number; grantId?: string }>;
  observe(target: Target): Promise<{ serverId: string; cid: number }[]>;
  beforeIssuerRead(hook: (() => Promise<void>) | undefined): void;
  isRevokedSpawnAbsent(): boolean;
}

async function until<T>(probe: () => Promise<T | undefined>, label: string): Promise<T> {
  const end = Date.now() + 10_000;
  do {
    const result = await probe();
    if (result !== undefined) return result;
    await delay(50);
  } while (Date.now() < end);
  throw new Error(label);
}

/** How a connector process signs the agent in: the command it runs for a bearer, and the environment that command reads. */
export function fixtureSignIn(fixture: Pick<Fixture, "sentinelCredsPath" | "exchangeUrl" | "exchangeCap">, agent: Agent) {
  const { owner, actor, actorToken } = agent;
  const exchange = `const flags = process.argv.slice(2);
  const pin = flags.indexOf('--manager-instance');
  const manager = flags.includes('--manager-call') ? {view: 'manager-caller', ...(pin < 0 ? {} : {managerInstanceId: flags[pin + 1]})} : {};
  const response = await fetch(process.env.FIXTURE_EXCHANGE_URL, {
    method: 'POST', headers: {authorization: 'Bearer '+process.env.FIXTURE_EXCHANGE_CAP, 'content-type': 'application/json'},
    body: JSON.stringify({ owner: process.env.FIXTURE_OWNER, actor: process.env.FIXTURE_ACTOR, actorToken: process.env.FIXTURE_ACTOR_TOKEN, ...manager })
  }); if (!response.ok) throw new Error('test exchange refused: '+response.status); console.log((await response.json()).token);`;
  return { userAuth: { owner, actor, sentinelCredsPath: fixture.sentinelCredsPath, bearerCmd: [process.execPath, "--input-type=module", "-e", exchange, "--", "fixture"] },
    env: { FIXTURE_EXCHANGE_URL: fixture.exchangeUrl, FIXTURE_EXCHANGE_CAP: fixture.exchangeCap, FIXTURE_OWNER: owner, FIXTURE_ACTOR: actor, FIXTURE_ACTOR_TOKEN: actorToken } };
}

async function start(fixture: Fixture, agent: Agent, mediated: boolean) {
  const { dir, space, servers, managerInstanceId } = fixture;
  const { actor, lifecycleUid } = agent;
  const signIn = fixtureSignIn(fixture, agent);
  const artifacts: string[] = [];
  const control = controlEndpoint(space, actor, artifacts);
  const material = materialEnv({ servers, control,
    userAuth: { ...signIn.userAuth, ...(mediated ? { mediatedManagerIngress: true } : {}) } }, artifacts);
  const client = new Client({ name: "session-smoke", version: "1" });
  let notifications = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications++; });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../dist/mcp.cjs", import.meta.url))], cwd: dir, stderr: "inherit",
    env: { COTAL_HOME: process.env.COTAL_HOME!, COTAL_NAME: actor, COTAL_SPACE: space, COTAL_LIFECYCLE_UID: lifecycleUid,
      ...(mediated ? { COTAL_MANAGER_INSTANCE: managerInstanceId } : {}),
      COTAL_CONTROL_SOCKET: control.path, ...material, ...signIn.env } });
  const close = async () => { try { await client.close(); } finally { discardLaunchArtifacts(artifacts); } };
  try { await client.connect(transport); }
  catch (error) { await close(); throw error; }
  return { client, close, notifications: () => notifications };
}

const toolNames = async (client: Client) => (await client.listTools()).tools.map(tool => tool.name);
const resultText = (result: unknown) => JSON.stringify(result);
const startTools = ["cotal_spawn", "cotal_run"];

/** Use one actual connector process per session and the hosted broker and services supplied by the suite. */
export async function runConnectorStarts(fixture: Fixture): Promise<number> {
  const counted = countedAssert(nodeAssert);
  const assert: typeof nodeAssert = counted.assert;
  const { cells } = counted;
  const target = ({ owner, actor, lifecycleUid }: Agent) => ({ owner, actor, lifecycleUid });
  const liveTarget = target(fixture.live), legacyTarget = target(fixture.legacy);
  const live = await start(fixture, fixture.live, true);
  let legacy: Awaited<ReturnType<typeof start>> | undefined;
  try {
    const liveConnections = await until(async () => {
      const observed = await fixture.observe(liveTarget);
      return observed.length === 1 ? observed : undefined;
    }, "live session did not join the broker");
    legacy = await start(fixture, fixture.legacy, false);
    const legacyConnections = await until(async () => {
      const observed = await fixture.observe(legacyTarget);
      return observed.length === 1 ? observed : undefined;
    }, "legacy session did not join the broker");
    function edit(revision: number, change: Omit<Extract<Edit, { kind: "add" }>, "operationId" | "expectedRevision"> | { kind: "remove"; grantId: string }) {
      return fixture.edit(liveTarget, { ...change, expectedRevision: revision, operationId: randomBytes(16).toString("hex") });
    }
    const initial = await toolNames(live.client);
    const legacyNames = await until(async () => {
      const names = await toolNames(legacy!.client);
      return names.includes("cotal_spawn") ? names : undefined;
    }, "legacy catalog did not offer standing spawn");
    assert.ok(startTools.every(name => !initial.includes(name)), "initial catalog hides both start tools");
    assert.ok(!legacyNames.includes("cotal_run"), "legacy catalog does not offer ungranted run");
    const notices = live.notifications();
    let { revision } = await fixture.review(liveTarget);
    const grant = (capability: "spawn" | "run") => edit(revision, { kind: "add", rights: [{ kind: "capability", capability }], expiresAt: Date.now() + 90_000 });
    const spawnGrant = await grant("spawn"); revision = spawnGrant.revision;
    const runGrant = await grant("run"); revision = runGrant.revision;
    assert.ok(spawnGrant.grantId && runGrant.grantId);
    await until(async () => {
      const names = await toolNames(live.client);
      return startTools.every(name => names.includes(name)) && live.notifications() > notices ? true : undefined;
    }, "start tools did not appear on the existing MCP session");
    assert.deepEqual(await toolNames(legacy.client), legacyNames);
    const spawned = await live.client.callTool({ name: "cotal_spawn", arguments: { name: "connector_worker", agent: "fixture", events: false } });
    assert.equal(spawned.isError, undefined, resultText(spawned));
    assert.match(resultText(spawned), /connector_worker.*accepted/);
    const ran = await live.client.callTool({ name: "cotal_run", arguments: { verb: "start", source: 'log("connector grant");' } });
    assert.equal(ran.isError, undefined, resultText(ran));
    assert.match(resultText(ran), /Started run run-[0-9a-f]{32}/);
    assert.ok(!(await toolNames(live.client)).some(name => name === "cotal_persona" || name === "cotal_personas"), "dedicated spawn does not grant persona operations");
    console.log("PASS both start tools use the dedicated Manager from the existing connector session");

    const revokedCalls = [
      { name: "cotal_run", arguments: { verb: "start", source: 'log("connector revoked");' }, grantId: runGrant.grantId },
      { name: "cotal_spawn", arguments: { name: "connector_revoked", agent: "fixture", events: false }, grantId: spawnGrant.grantId },
    ];
    for (const { name, arguments: args, grantId } of revokedCalls) {
      let revokedAtIssuer = false;
      fixture.beforeIssuerRead(async () => {
        fixture.beforeIssuerRead(undefined);
        revision = (await edit(revision, { kind: "remove", grantId })).revision;
        revokedAtIssuer = true;
      });
      const refused = await live.client.callTool({ name, arguments: args });
      assert.equal(refused.isError, true, resultText(refused));
      assert.match(resultText(refused), /current (right|grant).*does not permit/i);
      assert.ok(revokedAtIssuer, `${name} never reached the issuer`);
      await until(async () => (await toolNames(live.client)).includes(name) ? undefined : true, `revoked ${name} remained listed`);
    }
    assert.ok(fixture.isRevokedSpawnAbsent());
    assert.deepEqual(await fixture.observe(liveTarget), liveConnections);
    assert.deepEqual(await fixture.observe(legacyTarget), legacyConnections);
    assert.deepEqual(await toolNames(legacy.client), legacyNames);
    console.log("PASS in-flight starts return the Manager's refusal, with the original broker connection and legacy catalog unchanged");
  } finally {
    fixture.beforeIssuerRead(undefined);
    await Promise.all([live.close(), legacy?.close()]);
  }
  return cells();
}
