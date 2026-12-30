/** Retirement diagnostics through the built Manager's public spawn and real endpoint rails.
 * Provisioning and host release are fixture callbacks. The connector throws before any seat starts.
 * The last cells drive the loop that starts the Manager's own agents against a name whose retirement goes on.
 * The broker, contract publication, discovery, invocation and detached rollback chain are real. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  AUTH_ENDPOINT, DEV_OWNER, EpEnvelopeError, contractArtifactCanonicalBytes, contractDigest,
  contractStoreContext, createEndpointStreams, createSpaceAuth, endpointRegistrationBarrier,
  epAuthBucket, isReachable, managedRetirementOpId, mintCreds, mintLifecycleUid, newIdentity,
  openRecordsBucket, principalKey, provisionEndpointGateOpen, publishContractArtifact,
  registerServingInstance, remoteManagerActors, registry, serveEndpoint, CotalEndpoint, resolveService, type Connector,
} from "@cotal-ai/core";
import { Manager, type ManagerOptions } from "@cotal-ai/manager";
import { readTeamStartRefusals } from "@cotal-ai/workspace";
import { authClusterArtifacts, authCommandDefs, authContractArtifactValues } from "../../auth/src/auth-service-contract.js";
import { keepTeamStart, startOwnAgents, type OwnStart } from "../src/own-starts.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}retirement-copy-`));
// Retain the private fixture root for failure diagnosis. No operator home or mesh is consulted.
for (const key of Object.keys(process.env))
  if (key.startsWith("COTAL_") || key.startsWith("JCODE_COTAL_")) delete process.env[key];
process.env.HOME = join(root, "home");
process.env.COTAL_HOME = join(root, "home");
process.env.XDG_CONFIG_HOME = join(root, "config");
mkdirSync(process.env.HOME, { recursive: true });
const workspaceRoot = join(root, "workspace");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
const persona = (name: string, field = "") => writeFileSync(join(workspaceRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n${field}---\n`);
persona("worker");
const connector: Connector = { kind: "connector", name: "retirement-copy", requires: ["node"],
  buildLaunch: () => { throw new Error("fixture launch refused after provisioning"); } };
registry.register(connector);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "retirement-copy";
const broker = spawn("nats-server", ["-js", "-sd", join(root, "js"), "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
let nc: NatsConnection | undefined;
let serving: ReturnType<typeof serveEndpoint> | undefined;
let endpoint: CotalEndpoint | undefined;
const originalError = console.error;
const lines: string[] = [];
console.error = (...args: unknown[]) => { const line = args.map(String).join(" "); lines.push(line); originalError(line); };
let passed = 0, failed = 0;
async function cell(name: string, fn: () => Promise<void>): Promise<void> {
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; originalError(`  ✗ FAIL: ${name}`, error); }
}
const owner = `u_${"a".repeat(26)}`;
type Target = { id: string; name: string; lifecycleUid: string };
type Hold = { opId: string; owner: string; actor: string; target: Target; startedAt: number; lastError?: string };
type Internals = {
  config: { servers: string };
  ep: CotalEndpoint;
  userMode: boolean;
  managerInstanceId: string;
  managerServeIdentity: ReturnType<typeof newIdentity>;
  provisionUserAgent(name: string, opts: { lifecycleUid: string; capabilities?: string[] }): Promise<unknown>;
  leaseStopping: boolean;
  lifecycleInFlight: number;
  retirement: {
    retiring: Map<string, Hold>;
    confirmedRetiredPredecessors: Map<string, unknown>;
    deprovisioningFlight: Map<string, Promise<void>>;
  };
  servePlane: { serviceServe: { grant: { epoch: number } }; };
};
const expired = "the responder answered at a stale epoch";
const denied = "the serve issuance gate belongs to another principal; retirement was a full no-op";
let answer: "expired" | "denied" | "ok" = "expired";
const invoked: Array<{ uid: string; opId: unknown }> = [];
const mappings = new Map<string, string>();
let beforeAnswer: (() => void) | undefined;
let prepareRefusal: string | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  nc = await connect({ servers });
  await createEndpointStreams(await jetstreamManager(nc), new Kvm(nc), space);
  const records = await openRecordsBucket(nc, space);
  const authKv = await new Kvm(nc).open(epAuthBucket(space));
  const artifacts = authClusterArtifacts();
  const values = [...authContractArtifactValues(), artifacts.document, artifacts.manifest];
  const store = await contractStoreContext(nc, space);
  const byDigest = new Map(values.map((value) => [contractDigest(value), value]));
  for (const value of values) await publishContractArtifact(store, contractArtifactCanonicalBytes(value));
  const instanceId = mintLifecycleUid();
  await provisionEndpointGateOpen(authKv, { endpoint: AUTH_ENDPOINT, instanceId, principal: `${DEV_OWNER}.auth` });
  const { grant } = await registerServingInstance(records, {
    space, spec: { endpoint: AUTH_ENDPOINT, owner: DEV_OWNER, clusterDigests: [artifacts.closureDigest], protocol: { v: 1 } },
    instanceId, registrant: { owner: DEV_OWNER }, authority: { authorize: () => ({ authorized: true, revision: 0 }) },
    barrier: endpointRegistrationBarrier(authKv, space, { endpoint: AUTH_ENDPOINT, instanceId, opId: mintLifecycleUid() }),
    readClusterArtifact: (digest) => byDigest.get(digest),
  });
  const unusedLabel = () => { throw new EpEnvelopeError("unimplemented", "This fixture serves retirement only."); };
  serving = serveEndpoint(nc, space, grant, authCommandDefs({
    "label-add": unusedLabel, "label-remove": unusedLabel, "label-set": unusedLabel, "label-list": unusedLabel,
    "label-list-many": unusedLabel,
    "label-purge": unusedLabel,
    retireLifecycle: (ctx) => {
    const uid = ctx.request.target!.lifecycleUid;
    const args = ctx.request.args as { opId: string };
    invoked.push({ uid, opId: args.opId });
    beforeAnswer?.();
    if (answer !== "ok") throw new EpEnvelopeError(answer === "expired" ? "expired" : "permission-denied", answer === "expired" ? expired : denied);
    return { retired: true, lifecycleUid: uid, opId: args.opId, evictedPrincipals: [] };
  } }), { public: true }, { resolveTarget: (target) => {
    const lifecycleUid = mappings.get(`${target.owner}.${target.actor}`);
    return lifecycleUid === undefined ? undefined : { lifecycleUid, mappingRevision: 1 };
  } });
  await nc.flush();
  await resolveService(nc, space, AUTH_ENDPOINT, { owner, actor: "fixture", uid: mintLifecycleUid() }, { deadlineMs: 3000 });
  console.log("native auth discovery positive control passed");
  endpoint = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false,
    card: { name: "fixture", kind: "agent" } });
  await endpoint.start();
  const auth = await createSpaceAuth(space);
  const identities = { supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity() };
  const managerUid = mintLifecycleUid();
  const actors = remoteManagerActors(mintLifecycleUid());
  const prepared: Target[] = [];
  const remoteAuthority: NonNullable<ManagerOptions["remoteAuthority"]> = {
    owner, instanceId: mintLifecycleUid(), lifecycleUid: managerUid, identities, actors,
    supervisorCreds: "", executorCreds: "", serveCreds: "", goalWriterCreds: "", sessionLedgerCreds: "",
    serveGrant: grant, agentBearerExchangeUrl: "https://auth.example.test",
    renewExecutor: async () => { throw new Error("not used"); },
    mintSessionServing: async () => { throw new Error("not used"); },
    validateRetainedAgent: async () => { throw new Error("not used"); }, scanGoalIndex: async () => [], authorizeAdmin: async () => false,
    prepareAgentRetirement: async ({ target }) => {
      if (prepareRefusal !== undefined) throw new Error(prepareRefusal);
      mappings.set(principalKey(target.owner, target.actor).key, target.lifecycleUid);
      prepared.push({ id: principalKey(target.owner, target.actor).key, name: target.actor, lifecycleUid: target.lifecycleUid });
    },
    mintRetirementRequester: async ({ identity, target }) => mintCreds(auth, identity, "retirement-requester", {
      retirementRequester: { owner, actor: actors.serve, uid: managerUid, target },
    }),
  };
  const manager = new Manager({ space, servers, runtime: "pty", workspaceRoot, remoteAuthority });
  const internal = manager as unknown as Internals;
  internal.ep = endpoint;
  internal.userMode = true;
  internal.managerInstanceId = remoteAuthority.instanceId;
  internal.managerServeIdentity = identities.serve;
  internal.servePlane.serviceServe = { grant: { epoch: 1 } };
  const allocated: Target[] = [];
  const granted: { name: string; capabilities: string[] | undefined }[] = [];
  // Fixture provisioning replaces only allocation material, never rollback or retirement methods.
  internal.provisionUserAgent = async (name, opts) => {
    allocated.push({ id: principalKey(owner, name).key, name, lifecycleUid: opts.lifecycleUid });
    granted.push({ name, capabilities: opts.capabilities });
    return { owner, lifecycleUid: opts.lifecycleUid, files: {}, launch: { owner, actor: name, sentinelCredsPath: "", bearerCmd: [] } };
  };
  const drain = async () => {
    const end = Date.now() + 40_000;
    while ((internal.lifecycleInFlight > 0 || internal.retirement.deprovisioningFlight.size > 0) && Date.now() < end)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(internal.lifecycleInFlight, 0, "detached rollback drained");
    assert.equal(internal.retirement.deprovisioningFlight.size, 0, "no teardown remains running");
  };
  const start = () => manager.startAgent({ name: "worker", agent: "retirement-copy", events: false }, `${owner}.cli`);
  const hold = (target: Target): Hold => ({ opId: managedRetirementOpId(target.lifecycleUid), owner, actor: target.name, target, startedAt: Date.now() });
  const diagnostic = () => lines.filter((line) => /^(retire|despawn) worker:/.test(line)).at(-1)!;

  await cell("held stale-epoch retirement keeps the despawn copy and public same-name spawn re-drives it", async () => {
    const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
    const held = hold(target); internal.retirement.retiring.set("worker", held);
    const reply = await start(); await drain();
    assert.equal(reply.ok, false); assert.match(reply.error!, /reserved pending retirement/);
    assert.match(diagnostic(), /^despawn worker: the despawn stopped "worker"/);
    assert.match(diagnostic(), /The name stays held.*same-name spawn re-drives/);
    assert.equal(diagnostic(), `despawn worker: ${held.lastError}`);
    assert.equal(internal.retirement.retiring.get("worker"), held);
    assert.equal(invoked.at(-1)?.uid, target.lifecycleUid);
    internal.retirement.retiring.delete("worker");
  });
  for (const mode of ["expired", "denied", "dial-refused", "ok"] as const) {
    await cell(`orphan rollback ${mode} names its lifecycle without a despawn or hold claim`, async () => {
      answer = mode === "dial-refused" ? "expired" : mode;
      internal.config.servers = mode === "dial-refused" ? `nats://127.0.0.1:${await freePort()}` : servers;
      lines.length = 0;
      const before = allocated.length;
      const reply = await start(); await drain();
      assert.equal(reply.ok, false); assert.match(reply.error!, /fixture launch refused after provisioning/);
      assert.equal(allocated.length, before + 1, "public spawn reached allocation rather than the hold gate");
      const target = allocated.at(-1)!;
      assert.deepEqual(prepared.at(-1), target, "orphan rollback reaches full teardown");
      assert.equal(internal.retirement.retiring.has("worker"), false);
      const line = diagnostic();
      assert.ok(line?.startsWith(`retire worker: lifecycle ${target.lifecycleUid}`), line);
      assert.doesNotMatch(line, /despawn|name stays held|same-name spawn/i);
      if (mode === "ok") assert.match(line, /retired; the name had no hold to clear/);
      else if (mode === "denied") assert.ok(line.endsWith(denied), line);
      else { assert.match(line, /could NOT be confirmed/); assert.match(line, /no hold/i); }
      if (mode !== "dial-refused") {
        assert.equal(invoked.at(-1)?.uid, target.lifecycleUid);
        assert.equal(invoked.at(-1)?.opId, managedRetirementOpId(target.lifecycleUid));
      }
    });
  }
  await cell("confirmed held retirement clears only its hold and preserves success copy", async () => {
    answer = "ok"; internal.config.servers = servers;
    const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
    internal.retirement.retiring.set("worker", hold(target));
    const reply = await start(); await drain();
    assert.equal(reply.ok, false); assert.match(reply.error!, /reserved pending retirement/);
    assert.equal(internal.retirement.retiring.has("worker"), false);
    assert.equal(diagnostic(), "despawn worker: the agent's retirement completed; the name is free for reuse");
    assert.deepEqual(internal.retirement.confirmedRetiredPredecessors.get("worker"), { principal: target.id, lifecycleUid: target.lifecycleUid });
  });
  for (const mode of ["denied", "dial-refused"] as const) {
    await cell(`held ${mode} preserves the despawn prefix and last error`, async () => {
      answer = "denied";
      internal.config.servers = mode === "dial-refused" ? `nats://127.0.0.1:${await freePort()}` : servers;
      const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
      const held = hold(target); internal.retirement.retiring.set("worker", held);
      try {
        const reply = await start(); await drain();
        assert.equal(reply.ok, false); assert.match(reply.error!, /reserved pending retirement/);
        assert.equal(diagnostic(), `despawn worker: ${held.lastError}`);
        if (mode === "denied") assert.equal(held.lastError, denied);
        else assert.match(held.lastError!, /The name stays held.*same-name spawn re-drives/);
        assert.equal(internal.retirement.retiring.get("worker"), held);
      } finally { internal.retirement.retiring.delete("worker"); }
    });
  }
  await cell("a retried teardown that fails before the rail is logged, and the next refusal quotes it", async () => {
    answer = "denied"; internal.config.servers = servers;
    const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
    const held = hold(target); internal.retirement.retiring.set("worker", held);
    try {
      await start(); await drain();
      assert.equal(held.lastError, denied, "the first attempt reached the rail and was refused there");
      prepareRefusal = 'the host has no agent "worker"';
      lines.length = 0;
      await Promise.all([start(), start()]); await drain();
      const logged = lines.filter((line) => line.includes(prepareRefusal!));
      assert.deepEqual(logged, [`deprovision worker (${target.id}): ${prepareRefusal}`], "one line for the attempt both spawns share");
      const reply = await start(); await drain();
      assert.equal(reply.ok, false);
      assert.ok(reply.error!.includes(`(last attempt: ${prepareRefusal})`), reply.error);
      assert.equal(internal.retirement.retiring.get("worker"), held, "the name stays held");
    } finally { prepareRefusal = undefined; internal.retirement.retiring.delete("worker"); }
  });
  for (const change of ["new", "replaced", "cleared"] as const) {
    await cell(`a hold ${change} during the rail await cannot supply predecessor despawn claims`, async () => {
      answer = "expired"; internal.config.servers = servers;
      const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
      const prior = { ...hold(target), lastError: "prior diagnostic" };
      const successor = { ...hold({ ...target, lifecycleUid: mintLifecycleUid() }), lastError: "successor diagnostic" };
      if (change !== "new") internal.retirement.retiring.set("worker", prior);
      beforeAnswer = () => {
        if (change === "cleared") internal.retirement.retiring.delete("worker");
        else internal.retirement.retiring.set("worker", successor);
      };
      try {
        await start(); await drain();
        const uid = change === "new" ? allocated.at(-1)!.lifecycleUid : target.lifecycleUid;
        assert.ok(diagnostic().startsWith(`retire worker: lifecycle ${uid}:`), diagnostic());
        assert.doesNotMatch(diagnostic(), /despawn|name stays held|same-name spawn/i);
        assert.match(diagnostic(), /No hold reserves the name for this lifecycle/);
        assert.equal(prior.lastError, "prior diagnostic");
        assert.equal(successor.lastError, "successor diagnostic");
        assert.equal(internal.retirement.retiring.get("worker"), change === "cleared" ? undefined : successor);
      } finally { beforeAnswer = undefined; internal.retirement.retiring.delete("worker"); }
    });
  }
  // The loop that starts the roster, `--spawn` and a saved team, with a second agent whose name is free. A start that
  // passes the check of the name reaches the fixture's connector, which refuses it, so `granted` says what got that far.
  persona("second");
  const own = async (pauses: number[], onTry: (n: number, held: Hold) => void = () => {}) => {
    answer = "denied"; internal.config.servers = servers; lines.length = 0; granted.length = 0;
    const target = { id: `${owner}.worker`, name: "worker", lifecycleUid: mintLifecycleUid() };
    const held = hold(target), tries: string[] = [], told: (string | undefined)[] = [];
    internal.retirement.retiring.set("worker", held);
    const entry = (ref: string): OwnStart => ({ ref, stagger: false, started: () => "started", refused: (error) => `${ref}: ${error}`,
      answered: (reply) => { if (ref === "worker") told.push(reply.ok ? undefined : reply.error); },
      start: async (identity) => {
        tries.push(ref);
        if (ref === "worker") onTry(tries.filter((name) => name === ref).length, held);
        const reply = await manager.startAgent({ name: ref, ...(identity === undefined ? {} : { identity }), agent: "retirement-copy", events: false }, `${owner}.cli`);
        await drain();
        return reply;
      } });
    try { await startOwnAgents([entry("worker"), entry("second")], async () => true, pauses); }
    finally { answer = "ok"; internal.retirement.retiring.delete("worker"); }
    const said = (ref: string) => lines.filter((line) => line.includes(`✗ ${ref}: `));
    return { tries, told, starts: granted.filter(({ name }) => name === "worker"), said: said("worker"), second: said("second") };
  };
  await cell("control: asked for once, an agent whose earlier namesake is still being retired is not started", async () => {
    const got = await own([]);
    assert.deepEqual(got.tries, ["worker", "second"]);
    assert.equal(got.starts.length, 0);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /reserved pending retirement/);
  });
  await cell("the Manager asks for its own agent again until the retirement is done, after the agents whose names are free", async () => {
    persona("worker", "capabilities: [artifacts]\n");
    const got = await own([1, 1, 1, 1, 1], (n) => { if (n === 3) answer = "ok"; });
    assert.deepEqual(got.tries, ["worker", "second", "worker", "worker", "worker"]);
    assert.deepEqual(got.starts, [{ name: "worker", capabilities: ["artifacts"] }]);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /fixture launch refused after provisioning/);
    assert.equal(got.second.length, 1);
  });
  await cell("every answer is told, also while the name is still held", async () => {
    const got = await own([1, 1, 1, 1, 1], (n) => { if (n === 3) answer = "ok"; });
    assert.equal(got.told.length, 4);
    for (const reason of got.told.slice(0, 3)) assert.match(reason!, /reserved pending retirement/);
    assert.match(got.told[3]!, /fixture launch refused after provisioning/);
  });
  await cell("the record keeps the last refusal of each agent, and a start takes it away", async () => {
    const kept = () => readTeamStartRefusals(root, "a1b2").map(({ name, reason }) => `${name}: ${reason}`);
    const answer = (name: string, reply: Parameters<typeof keepTeamStart>[3]) => keepTeamStart(root, "a1b2", name, reply);
    answer("first", { ok: true });
    assert.deepEqual(kept(), []);
    answer("first", { ok: false, error: "still held" }); answer("second", { ok: false, error: "no slot" }); answer("first", { ok: false, error: "taken" });
    assert.deepEqual(kept(), ["second: no slot", "first: taken"]);
    answer("second", { ok: true });
    assert.deepEqual(kept(), ["first: taken"]);
  });
  await cell("each new try reads the permissions again: one taken away during the wait is not granted", async () => {
    const got = await own([1, 1, 1], (n) => { if (n === 2) { answer = "ok"; persona("worker", "capabilities: []\n"); } });
    assert.deepEqual(got.starts, [{ name: "worker", capabilities: [] }]);
  });
  await cell("a retirement that does not end is asked about a fixed number of times, and the log names the agent and what to do", async () => {
    const got = await own([1, 1, 1]);
    assert.deepEqual(got.tries, ["worker", "second", "worker", "worker", "worker"]);
    assert.equal(got.starts.length, 0);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /reserved pending retirement[^]*worker was not started\. Once this log says that the name is free, start this Manager again/);
    assert.equal(granted.filter(({ name }) => name === "second").length, 1, "the other agent was started once");
  });
  await cell("a Manager that is stopped during the wait starts nothing and does not ask again", async () => {
    try {
      const got = await own([1, 1, 1], (n) => { if (n === 2) { answer = "ok"; internal.leaseStopping = true; } });
      assert.deepEqual(got.tries, ["worker", "second", "worker"]);
      assert.equal(got.starts.length, 0);
      assert.equal(got.said.length, 1); assert.match(got.said[0]!, /manager is stopping/);
    } finally { internal.leaseStopping = false; }
  });
  await cell("another agent that had the name during the wait ends it", async () => {
    const got = await own([1, 1, 1], (n, held) => {
      if (n === 2) internal.retirement.retiring.set("worker", hold({ ...held.target, lifecycleUid: mintLifecycleUid() }));
    });
    assert.deepEqual(got.tries, ["worker", "second", "worker"]);
    assert.equal(got.starts.length, 0);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /reserved pending retirement/);
  });
  console.log(`retirement-copy: ${passed} passed, ${failed} failed; retained fixture ${root}`);
} finally {
  console.error = originalError;
  try { await endpoint?.stop(); }
  finally {
    try { await serving?.stop(); }
    finally {
      try { await nc?.close(); }
      finally { await killAndAwaitExit(broker); releaseBroker(); }
    }
  }
}
process.exitCode = failed ? 1 : 0;
