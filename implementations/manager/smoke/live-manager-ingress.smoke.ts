/** Dedicated Manager requests through a real broker, with synthetic connection admissions and rights. */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, PermissionViolationError, type Msg, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  addRequestAccountClassCommands, admissionBucket, callerRailTokens, createRequestAccount, createSpaceAuth, DEV_OWNER, EpEnvelopeError, epPlaneTokens, epRequestSubject, importRequestAccount, mintAcceptedToken,
  mintCreds, mintGeneration, mintLifecycleUid, mintRequestReaderCreds, newIdentity, parseEndpointReply, registry, setupSpaceStreams,
  standaloneConnectOpts, withIssuerSession, type Connector, type EndpointReply, type EndpointRequest, type EpCaller,
} from "@cotal-ai/core";
import { authDir, recordMesh, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import "@cotal-ai/runtime";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS } from "../src/manager-service-contract.js";
import type { LiveManagerAuthority, LiveManagerCommand } from "../src/live-ingress-authority.js";
import { bootBrokerAccounts, type Broker } from "./_boot-broker.js";
import { bootDeliveryDaemon, type DeliveryDaemon } from "./_boot-delivery.js";

const space = `liveproof-${mintLifecycleUid().slice(0, 8)}`;
const root = mkdtempSync(join(tmpdir(), "live-proof-"));
const oldHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = join(root, "home");
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
const auth = await createSpaceAuth(space);
const requestAuth = await addRequestAccountClassCommands(auth, await createRequestAccount(auth, space, ["artifacts"]),
  ["live-spawn", "live-run-start"].map(command => ({ endpoint: "manager", command })));
auth.account.jwt = await importRequestAccount(auth, auth.account.jwt, requestAuth);

const rights = new Set<string>();
const claims = new Set<string>();
type Target = { space: string; owner: string; actor: string; lifecycleUid: string };
const admissions = new Map<number, { target: Target; generation: string }>();
const conns: NatsConnection[] = [];
let broker: Broker | undefined;
let manager: Manager | undefined;
let delivery: DeliveryDaemon | undefined;
let unavailable = false;
const dry = process.argv.includes("--legacy-only");
let reads = 0;
let runRead: (() => Promise<void>) | undefined;

let preflight: (() => Promise<void>) | undefined;
let launches = 0;
const connector: Connector = {
  kind: "connector", name: "fixture", requires: ["node"],
  listModels: async () => ({ models: [{ id: "fixture-model" }] }),
  resolveModel: async () => { await preflight?.(); return "fixture-model"; },
  buildLaunch: () => { launches++; return { command: process.execPath, args: ["-e", "setTimeout(() => {}, 4000)"], env: {} }; },
};
registry.register(connector);
for (const name of ["worker", "delegating"])
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n${name === "delegating" ? "capabilities: [spawn]\n" : ""}---\nFixture.\n`);

async function dial(creds: string): Promise<NatsConnection> {
  const nc = await connect({ servers: broker!.servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false });
  conns.push(nc);
  return nc;
}

function ingress(caller: EpCaller, command: string, nonce = randomBytes(24).toString("base64url"), targetSpace = space): string {
  return epRequestSubject(targetSpace, { caller, command: `live-${command}`, endpoint: "manager", route: { mode: "one" }, nonce });
}

async function openAgent() {
  const identity = newIdentity();
  const lifecycleUid = mintLifecycleUid();
  const expiresAt = Math.floor(Date.now() / 1000) + 600;
  const issued = { generation: mintGeneration(expiresAt), acceptedToken: mintAcceptedToken() };
  const creds = await withIssuerSession({ servers: broker!.servers, space, auth, tls: false }, s => mintCreds(auth, identity, "agent", {
    lifecycleUid, expiresAt, issued, issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [] },
    endpointCapabilities: ["live-spawn", "live-run-start"].map(command => ({ endpoint: "manager", command })),
  }));
  const nc = await dial(creds);
  const caller = { owner: DEV_OWNER, actor: identity.id, uid: lifecycleUid, generation: issued.generation };
  admissions.set(nc.info!.client_id!, { target: { space, owner: caller.owner, actor: caller.actor, lifecycleUid }, generation: issued.generation });
  return { nc, caller };
}

function wireCall(caller: EpCaller, command: LiveManagerCommand, args: Record<string, unknown>, n = randomBytes(24).toString("base64url")) {
  const contract = MANAGER_CONTRACTS[command];
  const request: EndpointRequest = { v: 1, id: mintLifecycleUid(), class: "ephemeral", replyExpected: true, deadlineMs: 8_000,
    op: { endpoint: "manager", command: `live-${command}`, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest },
    from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor }, args };
  const prefix = `cotal.${space}.${epPlaneTokens(caller).join(".")}.reply`;
  const tail = `${callerRailTokens(caller).join(".")}.${n}`;
  return { subject: ingress(caller, command, n), sentinel: `${prefix}._nr._nr._nr.${tail}`, reply: `${prefix}.*.*.*.${tail}`,
    body: new TextEncoder().encode(JSON.stringify(request)), id: request.id };
}

function observe(nc: NatsConnection, call: ReturnType<typeof wireCall>, count = 1): Promise<(EndpointReply | "no-responders")[]> {
  return new Promise((resolve, reject) => {
    const replies: (EndpointReply | "no-responders")[] = [];
    const timer = setTimeout(() => { sub.unsubscribe(); reject(new Error(`no reply for ${call.subject}`)); }, 8_000);
    const sub = nc.subscribe(call.reply, { callback: (error, msg: Msg) => {
      try {
        if (error) throw error;
        replies.push(msg.subject === call.sentinel && msg.headers?.code === 503 ? "no-responders"
          : parseEndpointReply(JSON.parse(new TextDecoder().decode(msg.data))));
        if (replies.length === count) { clearTimeout(timer); sub.unsubscribe(); resolve(replies); }
      } catch (e) { clearTimeout(timer); sub.unsubscribe(); reject(e); }
    } });
  });
}

async function call(nc: NatsConnection, wire: ReturnType<typeof wireCall>) {
  const pending = observe(nc, wire);
  nc.publish(wire.subject, wire.body, { reply: wire.sentinel });
  const [reply] = await pending;
  if (reply !== "no-responders") assert.equal(reply!.id, wire.id);
  return reply!;
}

async function refusedAtBroker(nc: NatsConnection, subject: string) {
  const statuses = nc.status()[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expires = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the broker accepted ${subject}`)), 3_000); });
    nc.publish(subject, new Uint8Array());
    await nc.flush();
    for (;;) {
      const { value: status, done } = await Promise.race([statuses.next(), expires]);
      if (done) assert.fail(`the broker connection closed checking ${subject}`);
      if (status.type === "error" && status.error instanceof PermissionViolationError &&
        status.error.operation === "publish" && status.error.subject === subject) return;
    }
  } finally { clearTimeout(timer); void statuses.return?.(); }
}

function refusal(reply: EndpointReply | "no-responders", code: string) {
  assert.notEqual(reply, "no-responders");
  if (reply === "no-responders") throw new Error("no responder");
  assert.deepEqual([reply.ok, reply.error?.code, reply.error?.outcome], [false, code, "not-executed"], JSON.stringify(reply));
}

function liveAuthority(broker: Broker): LiveManagerAuthority {
  return {
    space, dataAccount: auth.account.pub, requestAccount: requestAuth.account.pub, commands: ["spawn", "run-start"],
    openRequestConnection: async () => ({ nc: await dial(await mintRequestReaderCreds(requestAuth, {
      endpoint: "manager", instanceId: mintLifecycleUid(), commands: ["live-spawn", "live-run-start"], classOnly: true,
    }, newIdentity())), account: requestAuth.account.pub }),
    resolveBrokerServer: async ({ serverName }) => {
      const current = await fetch(`${broker.monitorUrl}/varz`).then(r => r.json()) as { server_name: string; server_id: string };
      return current.server_name === serverName ? current.server_id : undefined;
    },
    resolveLiveRightsCaller: async ({ owner, actor, serverId, cid, generation }) => {
      const admission = admissions.get(cid);
      const census = await fetch(`${broker.monitorUrl}/connz?auth=1`).then(r => r.json()) as { server_id: string; connections: { cid: number }[] };
      if (census.server_id !== serverId || !census.connections.some(row => row.cid === cid) ||
          admission?.target.owner !== owner || admission.target.actor !== actor || admission.generation !== generation)
        throw new EpEnvelopeError("permission-denied", "the fixture connection is not admitted");
      return admission.target;
    },
    readLiveCapability: async (target, capability) => {
      reads++;
      if (capability === "run") await runRead?.();
      if (unavailable) return { decision: "unavailable" };
      return { decision: rights.has(`${target.lifecycleUid}:${capability}`) ? "allowed" : "denied" };
    },
    claimNonce: async (target, nonce) => {
      const key = `${target.lifecycleUid}:${nonce}`;
      if (claims.has(key)) return "used";
      claims.add(key);
      return "claimed";
    },
  };
}

function checkBrokerIdentity(nc: NatsConnection) {
  assert.ok(nc.info?.client_id && nc.info.server_id);
  return { cid: nc.info.client_id, serverId: nc.info.server_id };
}

async function exercise(nc: NatsConnection, caller: EpCaller) {
  const context = checkBrokerIdentity(nc);
  const spawn = () => wireCall(caller, "spawn", { name: "worker", agent: "fixture", events: false });
  const run = () => wireCall(caller, "run-start", { source: 'log("live start");' });
  const spawnRight = `${caller.uid}:spawn`, runRight = `${caller.uid}:run`;
  refusal(await call(nc, spawn()), "permission-denied");
  refusal(await call(nc, run()), "permission-denied");
  rights.add(spawnRight);
  rights.add(runRight);
  unavailable = true;
  refusal(await call(nc, spawn()), "unavailable");
  unavailable = false;
  const first = await call(nc, spawn());
  assert.equal(first !== "no-responders" && first.ok, true, JSON.stringify(first));
  const ran = await call(nc, run());
  assert.equal(ran !== "no-responders" && ran.ok, true, JSON.stringify(ran));
  await refusedAtBroker(nc, spawn().subject.replace("live-spawn", "spawn"));
  await refusedAtBroker(nc, run().subject.replace("live-run-start", "run-start"));
  console.log("PASS both commands on one connection after a live grant; both native commands remain broker-denied");

  const other = await openAgent();
  refusal(await call(other.nc, wireCall(other.caller, "spawn", { name: "worker", agent: "fixture", events: false })), "permission-denied");
  await refusedAtBroker(other.nc, spawn().subject);
  await refusedAtBroker(nc, ingress({ ...caller, uid: mintLifecycleUid() }, "spawn"));
  await refusedAtBroker(nc, ingress(caller, "spawn", undefined, `${space}-foreign`));
  await refusedAtBroker(nc, ingress(caller, "run-resume"));
  const foreignCommand = spawn();
  const body = JSON.parse(new TextDecoder().decode(foreignCommand.body)) as EndpointRequest;
  body.op.command = "run-resume";
  refusal(await call(nc, { ...foreignCommand, body: new TextEncoder().encode(JSON.stringify(body)) }), "op-mismatch");
  const recorded = admissions.get(context.cid)!;
  admissions.set(context.cid, { ...recorded, target: { ...recorded.target, lifecycleUid: mintLifecycleUid() } });
  const checkedBefore = reads;
  refusal(await call(nc, spawn()), "permission-denied");
  assert.equal(reads, checkedBefore, "a different lifecycle never reaches the capability read");
  admissions.set(context.cid, recorded);
  console.log("PASS another principal, lifecycle, space, command, and superseded admission are refused");

  refusal(await call(nc, wireCall(caller, "spawn", { name: "delegating", agent: "fixture", events: false })), "permission-denied");
  const duplicate = spawn();
  const two = observe(nc, duplicate, 2);
  nc.publish(duplicate.subject, duplicate.body, { reply: duplicate.sentinel });
  nc.publish(duplicate.subject, duplicate.body, { reply: duplicate.sentinel });
  const answers = await two;
  assert.equal(answers.filter(reply => reply !== "no-responders" && reply.ok).length, 1, JSON.stringify(answers));
  const replay = answers.find(reply => reply !== "no-responders" && !reply.ok);
  assert.ok(replay);
  refusal(replay, "conflict");
  const duplicateRun = run();
  const runReplies = observe(nc, duplicateRun, 2);
  nc.publish(duplicateRun.subject, duplicateRun.body, { reply: duplicateRun.sentinel });
  nc.publish(duplicateRun.subject, duplicateRun.body, { reply: duplicateRun.sentinel });
  const runAnswers = await runReplies;
  assert.equal(runAnswers.filter(reply => reply !== "no-responders" && reply.ok).length, 1, JSON.stringify(runAnswers));
  const runReplay = runAnswers.find(reply => reply !== "no-responders" && !reply.ok);
  assert.ok(runReplay);
  refusal(runReplay, "conflict");
  console.log("PASS spawn cannot delegate the live capability and a repeated nonce starts once");

  await revokeDuringSpawn(nc, wireCall(caller, "spawn", { name: "worker", agent: "fixture", model: "fixture-alias", events: false }), spawnRight);
  await revokeBeforeRunAdmission(nc, run(), runRight);
  refusal(await call(nc, spawn()), "permission-denied");
  refusal(await call(nc, run()), "permission-denied");
  assert.deepEqual(checkBrokerIdentity(nc), context);
  assert.equal(admissions.get(context.cid)?.target.lifecycleUid, caller.uid);
  console.log("PASS both commands refuse after removal with unchanged broker connection and lifecycle");
}

async function revokeBeforeRunAdmission(nc: NatsConnection, wire: ReturnType<typeof wireCall>, right: string) {
  const observer = await dial(await mintCreds(auth, newIdentity(), "provisioner"));
  const jsm = await jetstreamManager(observer);
  const entries = async () => (await jsm.streams.info(`KV_${admissionBucket(space)}`)).state.messages;
  const before = await entries();
  let observed = 0;
  runRead = async () => {
    // Admission, local activation slot, then the write boundary after issuer and store I/O.
    if (++observed === 3) rights.delete(right);
  };
  try { refusal(await call(nc, wire), "permission-denied"); }
  finally { runRead = undefined; }
  assert.equal(observed, 3);
  assert.equal(await entries(), before);
  await observer.close();
  console.log("PASS removal at workflow dispatch leaves the admission store unchanged");
}

async function revokeDuringSpawn(nc: NatsConnection, wire: ReturnType<typeof wireCall>, right: string) {
  // The actual connector's preflight runs after the first gate and before the Manager reserves a seat.
  let reached!: () => void, resume!: () => void;
  const reachedPreflight = new Promise<void>(resolve => { reached = resolve; });
  const finishPreflight = new Promise<void>(resolve => { resume = resolve; });
  preflight = async () => { reached(); await finishPreflight; };
  const prior = launches;
  const pending = call(nc, wire);
  try {
    await Promise.race([reachedPreflight, pending.then(result => { throw new Error(`spawn never reached preflight: ${JSON.stringify(result)}`); })]);
    rights.delete(right);
  } finally { resume(); preflight = undefined; }
  refusal(await pending, "permission-denied");
  assert.equal(launches, prior);
  console.log("PASS removal while spawn is in preflight prevents the first launch effect");
}

try {
  broker = await bootBrokerAccounts(auth, [auth], { monitor: true, extraAccounts: [requestAuth.account] });
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  saveSpaceAuth(authDir(root), auth);
  recordMesh({ space, server: broker.servers, root, mode: "auth", ts: new Date().toISOString() });
  if (!dry) delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  manager = new Manager({ space, servers: broker.servers, workspaceRoot: root, runtime: "pty",
    ...(dry ? {} : { liveManagerAuthority: liveAuthority(broker) }) });
  await manager.start();
  const { nc, caller } = await openAgent();
  if (dry) {
    assert.equal(await call(nc, wireCall(caller, "spawn", { name: "worker", events: false })), "no-responders");
    assert.equal(await call(nc, wireCall(caller, "run-start", { source: 'log("legacy");' })), "no-responders");
    assert.equal(launches, 0);
    console.log("PASS a Manager without the dedicated check does not answer");
  } else {
    await exercise(nc, caller);
  }
} finally {
  try { await manager?.stop({ withAgents: true }); }
  finally {
    await Promise.all(conns.map(nc => nc.close()));
    await delivery?.stop();
    await broker?.stop();
    rmSync(root, { force: true, recursive: true });
    if (oldHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = oldHome;
  }
}
