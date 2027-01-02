/** Retirement diagnostics through the built Manager's public spawn and real endpoint rails.
 * Provisioning and host release are fixture callbacks. The connector throws before any seat starts.
 * The last cells drive the loop that starts the Manager's own agents against a name whose retirement goes on, and against one
 * that an agent on the mesh still has.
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
  registerServingInstance, remoteManagerActors, registry, serveEndpoint, CotalEndpoint, resolveService, type Connector, type ControlReply, type Presence,
} from "@cotal-ai/core";
import { Manager, type ManagerOptions } from "@cotal-ai/manager";
import { readTeamStartRefusals } from "@cotal-ai/workspace";
import { authClusterArtifacts, authCommandDefs, authContractArtifactValues } from "../../auth/src/auth-service-contract.js";
import { materializePersona } from "../src/launch.js";
import { keepTeamStart, startOwnAgents, teamStart, type OwnStart } from "../src/own-starts.js";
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
    "label-add": unusedLabel, "label-remove": unusedLabel, "label-set": unusedLabel, "label-claim": unusedLabel, "label-list": unusedLabel,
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
  // The same loop with a saved team, while an agent on the mesh has the name of its first agent. `rows` says who has it at each
  // try: an agent whose tab was closed a moment before leaves the mesh between two of them.
  const namesake = (id = `${owner}.worker`, lifecycleUid: string | undefined = mintLifecycleUid()) =>
    ({ card: { id, name: "worker", kind: "agent" }, status: "idle", ts: Date.now(), ...(lifecycleUid ? { lifecycleUid } : {}) }) as Presence;
  let launches = 0;
  const team = async (pauses: number[], rows: (n: number) => Presence[], opts: { again?: boolean } = {}) => {
    answer = "ok"; internal.config.servers = servers; lines.length = 0; granted.length = 0;
    const mesh = endpoint!, launch = { runId: `team${++launches}`, owner }, tries: string[] = [], replies: ControlReply[] = [];
    const waiting = new Map<string, string | undefined>(), waited: unknown[] = [];
    const entry = (name: string): OwnStart => {
      const agent = { name, agent: "retirement-copy", hash: "retirementcopy", subscribe: [], allowSubscribe: [], allowPublish: [] };
      if (opts.again) materializePersona(workspaceRoot, launch.runId, agent);
      return teamStart(workspaceRoot, launch, agent, async (start, hooks) => {
        tries.push(name);
        waited.push([...waiting]);
        if (name === "worker") { const now = rows(tries.filter((one) => one === name).length); mesh.getRoster = () => now; }
        const reply = await manager.startAgent({ name, identity: start.name, agent: "retirement-copy", events: false }, `${owner}.cli`, hooks);
        await drain();
        if (name === "worker") replies.push(reply);
        return reply;
      });
    };
    try { await startOwnAgents([entry("worker"), entry("second")], async () => true, pauses, waiting); }
    finally { delete (mesh as { getRoster?: unknown }).getRoster; }
    return { tries, replies, waited: [...waited, [...waiting]], starts: granted.filter(({ name }) => name === "worker").length, said: lines.filter((line) => line.includes("✗ worker: ")), kept: readTeamStartRefusals(workspaceRoot, launch.runId).find((row) => row.name === "worker")?.reason };
  };
  await cell("a team's agent waits while an agent on the mesh has its name, after the agents whose names are free, and starts once that one has left", async () => {
    const other = namesake(), got = await team([1, 1, 1, 1, 1], (n) => n < 3 ? [other] : []);
    assert.deepEqual(got.tries, ["worker", "second", "worker", "worker"]);
    assert.equal(got.starts, 1);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /fixture launch refused after provisioning/);
  });
  await cell("one that does not leave is asked about a fixed number of times; the log and the record name the agent that was not started", async () => {
    const other = namesake(), got = await team([1, 1], () => [other]);
    assert.deepEqual(got.tries, ["worker", "second", "worker", "worker"]);
    assert.equal(got.starts, 0);
    assert.equal(got.said.length, 1); assert.match(got.said[0]!, /already held by a live incarnation[^]*worker was not started\. Close the other agent that has this name, then start this Manager again/);
    assert.match(got.kept!, /the name "worker" is hard-pinned/);
    // While it is asked for again its name and owner are told to a stop by name, and no longer once the wait is over.
    assert.deepEqual(got.waited, [[], [["worker", owner]], [["worker", owner]], [["worker", owner]], []]);
  });
  await cell("no refusal says who has the name", async () => {
    const other = namesake(), got = await team([], () => [other]);
    assert.equal(got.replies.length, 1); assert.match(got.replies[0]!.error!, /already held by a live incarnation/);
    for (const told of [other.card.id, other.lifecycleUid!]) assert.ok(!JSON.stringify(got.replies).includes(told) && !lines.some((line) => line.includes(told)), told);
  });
  await cell("a Manager that starts again with the same launch does not wait for it", async () => {
    const other = namesake(), got = await team([1, 1], (n) => n < 2 ? [other] : [], { again: true });
    assert.deepEqual(got.tries, ["worker", "second"]);
    assert.equal(got.starts, 0); assert.match(got.said[0]!, /already held by a live incarnation/);
  });
  const first = namesake();
  for (const [what, rows, tries] of [
    ["a new run of it that has the name by then", (n: number) => n < 2 ? [first] : [namesake()], 2],
    ["another agent of this owner that has the name by then", (n: number) => n < 2 ? [first] : [namesake(`${owner}.other`, first.lifecycleUid)], 2],
    ["an agent of another owner", (n: number) => n < 2 ? [namesake(`u_${"b".repeat(26)}.worker`)] : [], 1],
    ["an agent whose id names no owner", (n: number) => n < 2 ? [namesake("worker")] : [], 1],
    ["an agent without an id", (n: number) => n < 2 ? [namesake("")] : [], 1],
    ["two agents that both have the name", (n: number) => n < 2 ? [first, namesake(`${owner}.other`)] : [], 1],
  ] as const) {
    await cell(`the refusal is final for ${what}`, async () => {
      const got = await team([1, 1], rows);
      assert.deepEqual(got.tries, ["worker", "second", "worker"].slice(0, tries + 1));
      assert.equal(got.starts, 0); assert.match(got.said[0]!, /already held by a live incarnation/);
    });
  }
  await cell("so it is while this Manager itself holds the name", async () => {
    const reserved = (manager as unknown as { namesCapacity: { reserved: Map<string, string> } }).namesCapacity.reserved;
    reserved.set("worker", owner);
    try {
      const got = await team([1, 1], () => [first]);
      assert.deepEqual(got.tries, ["worker", "second"]);
      assert.equal(got.starts, 0);
    } finally { reserved.delete("worker"); }
  });
  await cell("a Manager that is stopped while a team's agent waits does not start it, although its name is free by then", async () => {
    try {
      const got = await team([1, 1, 1], (n) => { if (n === 2) internal.leaseStopping = true; return n < 2 ? [first] : []; });
      assert.deepEqual(got.tries, ["worker", "second", "worker"]);
      assert.equal(got.starts, 0); assert.match(got.said[0]!, /manager is stopping/);
    } finally { internal.leaseStopping = false; }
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
