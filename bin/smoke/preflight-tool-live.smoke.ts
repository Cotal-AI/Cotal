/**
 * Live broker-backed combined proof for the shipped `cotal_preflight` tool against real Managers
 * serving `spawn({ checkOnly: true })` and a real registry serving `endpoints({ preflight })`.
 * Boots its own ephemeral loopback nats-server and tears down cleanly on exit or signal.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint,
  DEV_OWNER,
  EP_UNDECLARED_ARG,
  EpEnvelopeError,
  SPAWN_ACCEPTANCE_OUTPUT_SCHEMA,
  SPAWN_INPUT_SCHEMA,
  VOID_SCHEMA,
  VOID_SCHEMA_DIGEST,
  compileContract,
  composeSpaceAuth,
  createBrokerAuth,
  createSpaceAccountAuth,
  dialerFor,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  provisionAgent,
  registry,
  seedChannelRegistry,
  serveEndpoint,
  serverConfig,
  setupSpaceStreams,
  singleDocumentClosure,
  standaloneConnectOpts,
  undeclaredArg,
  withIssuerSession,
  type Connector,
  type EpCapability,
  type SpaceAuth,
} from "@cotal-ai/core";
import { authDir, saveSpaceAuth } from "@cotal-ai/workspace";
import { MeshAgent, cotalToolSpecs, type AgentConfig } from "@cotal-ai/connector-core";
import { Manager } from "@cotal-ai/manager";
import { SMOKE_BROKER_TOKEN, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { registerFixture, runRegistryFixture, type FixtureMesh } from "../../implementations/registry/smoke/_fixture.js";

// Scrub inherited COTAL_* env vars so no ambient broker leaks into the real Managers or agents.
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];

// Register a minimal node-backed connector so `worker.md` resolves as available on every test host.
const pfStubConnector: Connector = {
  kind: "connector",
  name: "pf-stub",
  requires: ["node"],
  buildLaunch: () => ({ command: process.execPath, args: ["-e", "process.exit(0)"] }),
};
registry.register(pfStubConnector);

const suite = createSuite();
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const suffix = randomUUID().slice(0, 8);
const space = `pflive-${suffix}`;
const hiddenSpace = `pfhid-${suffix}`;
const brokerAuth = await createBrokerAuth(`pf-broker-${suffix}`);
const mainAccount = await createSpaceAccountAuth(brokerAuth, space);
const hiddenAccount = await createSpaceAccountAuth(brokerAuth, hiddenSpace);
const auth: SpaceAuth = composeSpaceAuth(brokerAuth, mainAccount);
const hiddenAuth: SpaceAuth = composeSpaceAuth(brokerAuth, hiddenAccount);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = join(dir, "ws");
const hiddenRoot = join(dir, "ws-hidden");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
mkdirSync(join(hiddenRoot, ".cotal", "agents"), { recursive: true });
saveSpaceAuth(authDir(workspaceRoot), auth);
saveSpaceAuth(authDir(hiddenRoot), hiddenAuth);
const workerPersona =
  "---\nname: worker\nagent: pf-stub\ncapabilities: []\nallowSubscribe: [\"review.>\"]\nallowPublish: [\"review.>\"]\n---\nYou are a worker.\n";
writeFileSync(join(workspaceRoot, ".cotal", "agents", "worker.md"), workerPersona);
writeFileSync(join(hiddenRoot, ".cotal", "agents", "worker.md"), workerPersona);
writeFileSync(
  join(dir, "server.conf"),
  serverConfig(brokerAuth, [mainAccount, hiddenAccount], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }),
);

const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

const dial = (creds: string): Promise<NatsConnection> =>
  dialerFor(servers)({ servers, ...standaloneConnectOpts({ creds, tls: false }) });

let mgrInstanceId = "";
let hiddenMgrInstanceId = "";
const mgr = new Manager({
  space,
  servers,
  runtime: "pty",
  workspaceRoot,
  onServiceIdentity: (obs) => { mgrInstanceId = obs.instanceId; },
});
const hiddenMgr = new Manager({
  space: hiddenSpace,
  servers,
  runtime: "pty",
  workspaceRoot: hiddenRoot,
  onServiceIdentity: (obs) => { hiddenMgrInstanceId = obs.instanceId; },
});
let provisioner: CotalEndpoint | undefined;
let regFixture: Awaited<ReturnType<typeof runRegistryFixture>> | undefined;
let ordersHandle: ReturnType<typeof serveEndpoint> | undefined;
let ordersServeNc: NatsConnection | undefined;
let rev65Handle: ReturnType<typeof serveEndpoint> | undefined;
let rev65ServeNc: NatsConnection | undefined;
let spawnAgent: MeshAgent | undefined;
let noSpawnAgent: MeshAgent | undefined;

try {
  let up = false;
  for (let i = 0; i < 60 && broker.exitCode === null; i++) {
    if (await isReachable(servers)) { up = true; break; }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);

  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  const hiddenProvCreds = await mintCreds(hiddenAuth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  await setupSpaceStreams({ servers, space: hiddenSpace, creds: hiddenProvCreds });
  await seedChannelRegistry({
    servers,
    space,
    creds: provisionerCreds,
    file: { defaults: { replay: false }, channels: { "review.general": {} } },
  });
  await seedChannelRegistry({
    servers,
    space: hiddenSpace,
    creds: hiddenProvCreds,
    file: { defaults: { replay: false }, channels: { "review.general": {} } },
  });

  provisioner = new CotalEndpoint({
    space,
    servers,
    creds: provisionerCreds,
    card: { name: "provisioner", kind: "endpoint" },
    consume: false,
    registerPresence: false,
    watchPresence: false,
  });
  provisioner.on("error", () => {});
  await provisioner.start();

  // Start two real Managers: one visible in `space`, one hidden in `hiddenSpace`.
  await mgr.start();
  await hiddenMgr.start();
  if (!mgrInstanceId) throw new Error("visible Manager did not report service identity");
  if (!hiddenMgrInstanceId) throw new Error("hidden Manager did not report service identity");

  // Register real `orders.example` and `secret.example` endpoints and count invocations.
  const mesh: FixtureMesh = { auth, servers, space };
  const createInputSchema = {
    type: "object",
    additionalProperties: false,
    required: ["amount"],
    properties: { amount: { type: "number" } },
  };
  const createInputClosure = singleDocumentClosure(createInputSchema);
  const ordersCluster = {
    urn: "ai.example.orders",
    revision: 1,
    attributes: [],
    events: [],
    commands: [{
      name: "create",
      class: "ephemeral",
      capability: "create",
      inputDigest: createInputClosure.closureDigest,
      outputDigest: VOID_SCHEMA_DIGEST,
      targeted: true,
      modes: ["owner"],
    }],
  };
  const ordersReg = await registerFixture(mesh, "orders.example", ordersCluster, {
    extra: [createInputClosure.manifest, createInputSchema],
  });
  const secretReg = await registerFixture(mesh, "secret.example", { ...ordersCluster, urn: "ai.example.secret" }, {
    extra: [createInputClosure.manifest, createInputSchema],
  });
  const endpointRequests = { count: 0 };
  ordersServeNc = await dial(ordersReg.creds);
  ordersHandle = serveEndpoint(ordersServeNc, space, ordersReg.grant, [{
    command: "create",
    contract: {
      input: compileContract({ root: createInputSchema }),
      output: compileContract({ root: VOID_SCHEMA }),
    },
    handler: () => { endpointRequests.count++; return null; },
  }], { public: true });
  await ordersHandle.bound();

  // Start a real registry serving revision-2 `endpoints({ preflight })`.
  regFixture = await runRegistryFixture(mesh);

  // Connect two real MeshAgents: one with `spawn` + `orders.example:create` + listing, one without `spawn`.
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const connectAgent = async (opts: { name: string; capabilities: string[]; endpointCapabilities: EpCapability[] }) => {
    const identity = newIdentity();
    const lifecycleUid = mintLifecycleUid();
    const creds = await withIssuerSession({ servers, space, auth, tls: false }, (session) => provisionAgent(provisioner!, auth, identity, {
      subscribe: ["review.general"],
      allowSubscribe: ["review.>"],
      allowPublish: ["review.>"],
      lifecycleUid,
      capabilities: opts.capabilities,
      endpointCapabilities: opts.endpointCapabilities,
      expiresAt: exp,
      listingSeam: session,
    }));
    const cfg: AgentConfig = {
      space,
      name: opts.name,
      servers,
      creds,
      id: identity.id,
      lifecycleUid,
      managerInstanceId: mgrInstanceId,
      subscribe: ["review.general"],
      allowSubscribe: ["review.>"],
      allowPublish: ["review.>"],
      capabilities: opts.capabilities,
      kind: "agent",
      tls: false,
    };
    const agent = new MeshAgent(cfg);
    agent.on("error", () => {});
    agent.start();
    for (let i = 0; i < 60 && !agent.connected; i++) await new Promise((r) => setTimeout(r, 200));
    if (!agent.connected) throw new Error(`MeshAgent "${opts.name}" did not connect`);
    return { agent, cfg };
  };

  const spawner = await connectAgent({
    name: "lead",
    capabilities: ["spawn"],
    endpointCapabilities: [{
      endpoint: "orders.example",
      command: "create",
      instanceId: ordersReg.grant.instanceId,
      instanceOnly: true,
      target: { mode: "owner", tOwner: DEV_OWNER },
    }],
  });
  spawnAgent = spawner.agent;

  const noSpawner = await connectAgent({
    name: "viewer",
    capabilities: [],
    endpointCapabilities: [],
  });
  noSpawnAgent = noSpawner.agent;

  const spawnTool = cotalToolSpecs(spawner.cfg).find((t) => t.name === "cotal_preflight")!;
  const noSpawnTool = cotalToolSpecs(noSpawner.cfg).find((t) => t.name === "cotal_preflight")!;

  // Cell 1 (B1 — RED at a8fdcad68b): visible accepting Manager answers yes via real checkOnly spawn, launching 0 seats.
  const visMgr = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "manager.spawn",
    instance: mgrInstanceId,
    command: "spawn",
    args: { name: "worker" },
  });
  suite.check(
    "visible accepting Manager answers yes through cotal_preflight via real checkOnly spawn",
    visMgr.isError !== true
      && visMgr.text.startsWith("yes (perm=allowed, avail=accepting, compat=compatible)")
      && visMgr.text.includes(mgrInstanceId),
    visMgr,
  );

  // Cell 2 (B1): hidden real Manager (other space) and missing Manager answer identically as target not visible.
  const missingMgrId = mintLifecycleUid();
  const hidMgr = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "manager.spawn",
    instance: hiddenMgrInstanceId,
    command: "spawn",
    args: { name: "worker" },
  });
  const misMgr = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "manager.spawn",
    instance: missingMgrId,
    command: "spawn",
    args: { name: "worker" },
  });
  const reasonLine = (t: string) => t.split("\n")[1] ?? "";
  suite.check(
    "hidden real Manager and missing Manager answer identically as target not visible",
    hidMgr.isError !== true
      && misMgr.isError !== true
      && hidMgr.text.startsWith("no (perm=denied, avail=unknown, compat=unknown)")
      && hidMgr.text.includes("reason: target not visible")
      && reasonLine(hidMgr.text) === reasonLine(misMgr.text),
    { hidMgr, misMgr },
  );

  // Cell 3 (B1): session without spawn answers no (denied) for visible Manager.
  const noSpawnRes = await noSpawnTool.run(noSpawnAgent, noSpawner.cfg, {
    action: "manager.spawn",
    instance: mgrInstanceId,
    command: "spawn",
    args: { name: "worker" },
  });
  suite.check(
    "session without spawn answers no (denied) for visible Manager",
    noSpawnRes.isError !== true
      && noSpawnRes.text.startsWith("no (perm=denied,")
      && noSpawnRes.text.includes("missing spawn capability"),
    noSpawnRes,
  );

  // Cell 4 (B2 — RED at a8fdcad68b): overview lists covered endpoints from real registry and never claims unchecked "yes on 1 accepting".
  const overview = await spawnTool.run(spawnAgent, spawner.cfg, {});
  const overviewLines = overview.text.split("\n").filter((l) => l.length > 0);
  suite.check(
    "overview reads real registry listing, stays <= 12 lines, and never claims unchecked yes on accepting",
    overview.isError !== true
      && overviewLines.length <= 12
      && overview.text.includes("orders.example")
      && !overview.text.includes("secret.example")
      && !overview.text.includes("yes on 1 accepting")
      && overview.text.includes("unknown"),
    overview,
  );

  // Cell 5 (B1 — RED at a8fdcad68b): exact endpoint.invoke calls real registry endpoints({ preflight }) with 0 target-endpoint requests.
  const epGood = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "endpoint.invoke",
    endpoint: "orders.example",
    instance: ordersReg.grant.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 10 },
  });
  const epBad = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "endpoint.invoke",
    endpoint: "orders.example",
    instance: ordersReg.grant.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: "bad" },
  });
  suite.check(
    "exact endpoint.invoke calls real registry preflight mode for valid and invalid args with zero target-endpoint requests",
    epGood.isError !== true
      && epBad.isError !== true
      && epGood.text.startsWith("unknown (perm=unknown, avail=accepting, compat=compatible)")
      && epBad.text.startsWith("no (perm=unknown, avail=accepting, compat=incompatible)")
      && endpointRequests.count === 0,
    { epGood, epBad, endpointRequests: endpointRequests.count },
  );

  // Cell 6 (B1): hidden endpoint vs nonexistent endpoint answer identically as target not visible with 0 target requests.
  const epHidden = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "endpoint.invoke",
    endpoint: "secret.example",
    instance: secretReg.grant.instanceId,
    command: "create",
    mode: "owner",
    args: { amount: 10 },
  });
  const epGhost = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "endpoint.invoke",
    endpoint: "ghost.example",
    instance: mintLifecycleUid(),
    command: "create",
    mode: "owner",
    args: { amount: 10 },
  });
  suite.check(
    "hidden and nonexistent endpoints answer identically as target not visible with zero target requests",
    epHidden.isError !== true
      && epGhost.isError !== true
      && epHidden.text.startsWith("no (perm=denied, avail=unknown, compat=unknown)")
      && epHidden.text.includes("reason: target not visible")
      && reasonLine(epHidden.text) === reasonLine(epGhost.text)
      && endpointRequests.count === 0,
    { epHidden, epGhost, endpointRequests: endpointRequests.count },
  );

  // Cell 7: zero side effects — Managers launched 0 seats and target endpoint received 0 requests.
  suite.check(
    "real Managers launched 0 seats and target endpoint received 0 requests across all preflight checks",
    mgr.hostedSeatCount() === 0 && hiddenMgr.hostedSeatCount() === 0 && endpointRequests.count === 0,
    { visibleSeats: mgr.hostedSeatCount(), hiddenSeats: hiddenMgr.hostedSeatCount(), endpointRequests: endpointRequests.count },
  );

  // Cell 8: revision-65 Manager contract (closed SPAWN_INPUT_SCHEMA without checkOnly) refuses
  // checkOnly before admission with exact closed code/outcome/detail and 0 seats started.
  const rev65InputSchema = {
    type: "object",
    additionalProperties: false,
    required: [...SPAWN_INPUT_SCHEMA.required],
    properties: Object.fromEntries(Object.entries(SPAWN_INPUT_SCHEMA.properties).filter(([k]) => k !== "checkOnly")),
  };
  const rev65InputClosure = singleDocumentClosure(rev65InputSchema);
  const rev65OutputClosure = singleDocumentClosure(SPAWN_ACCEPTANCE_OUTPUT_SCHEMA);
  const rev65Cluster = {
    urn: "ai.cotal.manager",
    revision: 65,
    attributes: [],
    events: [],
    commands: [{
      name: "spawn",
      class: "ephemeral",
      capability: "manager.spawn",
      inputDigest: rev65InputClosure.closureDigest,
      outputDigest: rev65OutputClosure.closureDigest,
      targeted: false,
    }],
  };
  const rev65MgrId = mintLifecycleUid();
  const rev65Reg = await registerFixture(mesh, "manager", rev65Cluster, {
    extra: [rev65InputClosure.manifest, rev65InputSchema, rev65OutputClosure.manifest, SPAWN_ACCEPTANCE_OUTPUT_SCHEMA],
    instanceId: rev65MgrId,
  });
  let rev65SeatsStarted = 0;
  rev65ServeNc = await dial(rev65Reg.creds);
  rev65Handle = serveEndpoint(rev65ServeNc, space, rev65Reg.grant, [{
    command: "spawn",
    contract: {
      input: compileContract({ root: rev65InputSchema }),
      output: compileContract({ root: SPAWN_ACCEPTANCE_OUTPUT_SCHEMA }),
    },
    handler: () => {
      rev65SeatsStarted++;
      throw new Error("revision-65 spawn handler must never run for checkOnly");
    },
  }], { public: true });
  await rev65Handle.bound();

  let rev65Thrown: unknown;
  try {
    await spawnAgent.invokeEndpoint(
      "manager",
      "spawn",
      { name: "worker", checkOnly: true },
      { classInstanceId: rev65MgrId, deadlineMs: 3_000 },
    );
  } catch (e) {
    rev65Thrown = e;
  }
  const rev65Preflight = await spawnTool.run(spawnAgent, spawner.cfg, {
    action: "manager.spawn",
    instance: rev65MgrId,
    command: "spawn",
    args: { name: "worker" },
  });
  suite.check(
    "revision-65 closed spawn contract refuses checkOnly with exact closed code/detail and starts 0 seats",
    rev65Thrown instanceof EpEnvelopeError
      && rev65Thrown.code === "bad-request"
      && rev65Thrown.outcome === "not-executed"
      && undeclaredArg(rev65Thrown) === "checkOnly"
      && rev65Thrown.details?.some((d) => d.kind === EP_UNDECLARED_ARG && d.property === "checkOnly") === true
      && rev65Preflight.isError !== true
      && rev65Preflight.text.startsWith("unknown (perm=unknown, avail=unknown, compat=unknown)")
      && rev65Preflight.text.includes("reason: manager predates check-only spawn preflight")
      && rev65SeatsStarted === 0,
    {
      code: rev65Thrown instanceof EpEnvelopeError ? rev65Thrown.code : String(rev65Thrown),
      outcome: rev65Thrown instanceof EpEnvelopeError ? rev65Thrown.outcome : undefined,
      undeclared: rev65Thrown instanceof EpEnvelopeError ? undeclaredArg(rev65Thrown) : undefined,
      details: rev65Thrown instanceof EpEnvelopeError ? rev65Thrown.details : undefined,
      rev65Preflight,
      rev65SeatsStarted,
    },
  );
} finally {
  if (spawnAgent) await spawnAgent.stop().catch(() => {});
  if (noSpawnAgent) await noSpawnAgent.stop().catch(() => {});
  if (regFixture) await regFixture.stop().catch(() => {});
  if (rev65Handle) await rev65Handle.stop().catch(() => {});
  if (rev65ServeNc) await rev65ServeNc.drain().catch(() => rev65ServeNc?.close());
  if (ordersHandle) await ordersHandle.stop().catch(() => {});
  if (ordersServeNc) await ordersServeNc.drain().catch(() => ordersServeNc?.close());
  if (provisioner) await provisioner.stop().catch(() => {});
  await mgr.stop({ withAgents: true }).catch(() => {});
  await hiddenMgr.stop({ withAgents: true }).catch(() => {});
  broker.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

console.log(`PASS preflight-tool-live: cells=${suite.passed() + suite.failed()} passed=${suite.passed()} failed=${suite.failed()}`);
suite.finish();
