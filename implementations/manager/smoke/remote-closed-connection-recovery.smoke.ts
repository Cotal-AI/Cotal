/**
 * A signerless manager's closed standing connection recovers through the all-duty family only.
 * The manager's own session-ledger dialer opens a connection under a short-lived JWT, and the broker
 * expires it until the client closes. The manager's real close handler then runs. The first
 * all-duty candidate is refused, so the attempt fails with last-good and debt kept. The next
 * attempt adopts the repaired family for the same held nkeys and re-dials. The per-duty executor
 * renewal and every local standing-credential mint path stay unused. Attach exercises the live
 * session ledger on both connections, with the same seat and session plane.
 *
 * The last cell calls the pre-re-dial check directly with a holder that renewal did not repair.
 *
 * Limit: the serve and goal-writer close handlers share this routing but are not driven live here,
 * and full Manager.start() is not run.
 *
 * Run: tsx implementations/manager/smoke/remote-closed-connection-recovery.smoke.ts (needs nats-server on PATH)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { launchEnv } from "@cotal-ai/connector-core";
import {
  createSessionsStore, createSpaceAuth, credsClaims, inspectCredHealth, isReachable, mintCreds, mintLifecycleUid, newIdentity, remoteManagerActors, serverConfig,
  standaloneConnectOpts, type AgentHandle, type Identity, type SpaceAuth,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { createRuntime } from "../src/index.js";
import { Manager } from "../src/manager.js";
import type { ManagerSessionPlane, SessionServing } from "../src/session/index.js";
import { ManagerSessionSigner } from "../src/session-signer.js";

let pass = 0;
let fail = 0;
async function cell(name: string, fn: () => Promise<void> | void) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ FAIL: ${name}`, e); }
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await wait(100);
  return pred();
}

const space = `closed${mintLifecycleUid().slice(0, 8).toLowerCase()}`;
const auth = await createSpaceAuth(space);
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js") }));
const srv = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, tmp);

const names = ["supervisor", "executor", "serve", "goalWriter", "sessionLedger"] as const;
type Name = (typeof names)[number];
const owner = `u_${"b".repeat(26)}`;
const instanceId = mintLifecycleUid();
const actors = remoteManagerActors(instanceId);
const held: Record<Name, Identity> = { supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity() };
const sign = async (signer: SpaceAuth, name: Name, ttl: number) => {
  const actor = name === "serve" ? actors.supervisor : actors[name];
  return mintCreds(signer, held[name], name === "goalWriter" ? "goal-writer" : name === "sessionLedger" ? "session-ledger" : "remote-manager", {
    principal: { owner, actor },
    ...(name === "goalWriter" ? { goalWriter: { endpoint: "manager" } } : {}),
    ...(name === "sessionLedger" ? { sessionLedger: { instanceId: instanceId } } : {}),
    ...(name === "supervisor" || name === "executor" || name === "serve" ? { remoteManager: { instanceId, owner, actor } } : {}),
    expiresInSeconds: ttl,
  });
};
const family = async (ttl: number) =>
  Object.fromEntries(await Promise.all(names.map(async (n) => [n, await sign(auth, n, ttl)]))) as Record<Name, string>;

type Internals = {
  dial(opts: object): Promise<NatsConnection>;
  dialServeConnection(state: unknown, readCreds: () => string): Promise<{ nc: NatsConnection; handle: { stop(): Promise<void> } }>;
  ep: { refreshCredsRequestSafe(): Promise<void> };
  leaseStopping: boolean;
  managerInstanceId: string;
  renewRemoteBeforeRedial(label: string, read: () => string | undefined): Promise<void>;
  servePlane: {
    startSessionPlane(): Promise<void>;
    stopSessionPlane(): Promise<void>;
    sessionPlane?: ManagerSessionPlane;
    sessionServingCredentials(): SessionServing;
    syncClassSpawn(): void;
    sessionLedgerIdentity?: Identity;
    sessionLedgerConn?: { nc: NatsConnection; creds?: string };
    sessionLedgerCreds?: string;
    sessionSigner?: ManagerSessionSigner;
    sessionAnchorsRegistered: boolean;
    serviceServe?: { nc: NatsConnection; identity: Identity; grant: { epoch: number }; creds?: string };
  };
  credentialRenewal: { remoteSupervisorCreds?: string; remoteExecutorCreds?: string; remoteRenewalDebt?: { processEpoch: number; reason: string; unadoptedSubjects: string[] }; };
  goalWriterComponent: { goalWriterCreds?: string; };
};

// The operator-visible reason each failed re-dial attempt logs.
const logged: string[] = [];
const origError = console.error;
console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); origError(...args); };

let m!: Internals;
let seat: AgentHandle | undefined;
try {
  await awaitBrokerReady(() => isReachable(SERVERS), { servers: SERVERS, attempts: 50, delayMs: 100 });
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  const provisioner = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }) });
  try { await createSessionsStore(await jetstreamManager(provisioner), new Kvm(provisioner), space); }
  finally { await provisioner.close(); }
  const target = { name: "worker", lifecycleUid: mintLifecycleUid() };
  const caller = { owner, actor: "operator", uid: mintLifecycleUid() };
  const worker = seat = createRuntime("pty", "session-ledger-smoke").spawn(target.name, {
    command: process.execPath, args: ["-e", "process.stdin.resume()"], env: launchEnv(),
  }, tmp);
  const TTL = 6;
  const initial = await family(TTL);
  let bundleCalls = 0;
  let executorCalls = 0;
  let refuse = true;
  const renewed: { value?: Record<Name, string> } = {};
  const manager = new Manager({
    space, servers: SERVERS, runtime: "pty",
    remoteAuthority: {
      owner, actors, instanceId, lifecycleUid: mintLifecycleUid(), identities: held,
      accountPublicKey: auth.account.pub,
      supervisorCreds: initial.supervisor, executorCreds: initial.executor, serveCreds: initial.serve,
      goalWriterCreds: initial.goalWriter, sessionLedgerCreds: initial.sessionLedger,
      renewExecutor: async () => { executorCalls++; throw new Error("per-duty executor renewal entered from a closed-connection handler"); },
      renewStandingBundle: async (processEpoch) => {
        bundleCalls++;
        assert.equal(processEpoch, 7);
        if (refuse) { refuse = false; throw new Error("injected issuer refusal"); }
        renewed.value = await family(3600);
        return renewed.value;
      },
      serveGrant: { epoch: 7 } as never,
      agentBearerExchangeUrl: "https://auth.example.test",
      mintSessionServing: ({ identity, endpoint, sessionId, epoch, exp }) => mintCreds(auth, identity, "session-serving", {
        sessionServing: { endpoint, sessionId, epoch }, expiresAt: exp,
      }),
      mintRetirementRequester: async () => "",
      validateRetainedAgent: async () => { throw new Error("no retained agents in this fixture"); },
      scanGoalIndex: async () => [], authorizeAdmin: async () => false,
      prepareAgentRetirement: async () => { throw new Error("no retained agents in this fixture"); },
    },
  });
  m = manager as unknown as Internals;
  m.managerInstanceId = instanceId;
  // The standing holders registerManagerService seeds from the remote authority. The serve,
  // supervisor, executor and goal-writer connections are not dialed here.
  m.credentialRenewal.remoteSupervisorCreds = initial.supervisor;
  m.credentialRenewal.remoteExecutorCreds = initial.executor;
  m.goalWriterComponent.goalWriterCreds = initial.goalWriter;
  m.servePlane.sessionLedgerCreds = initial.sessionLedger;
  m.servePlane.sessionLedgerIdentity = held.sessionLedger;
  // The registration that carries the session signer's anchors in its status is outside this fixture.
  m.servePlane.sessionSigner = new ManagerSessionSigner(held.sessionLedger.id);
  m.servePlane.sessionSigner.notePublished(m.servePlane.sessionSigner.anchors());
  m.servePlane.sessionAnchorsRegistered = true;
  m.ep = { refreshCredsRequestSafe: async () => {} };
  // Only session-ledger recovery is native here. Serve replacement is a transport seam,
  // not an authorization or dispatch test. Native serve continuity has its own live suite.
  m.servePlane.syncClassSpawn = () => {};
  m.servePlane.serviceServe = { nc: { flush: async () => {}, close: async () => {}, isClosed: () => false } as never, identity: held.serve, grant: { epoch: 7 }, creds: initial.serve };
  Object.assign(m.servePlane.serviceServe, { handle: { stop: async () => {} } });
  m.dialServeConnection = async (_state, readCreds) => {
    const nc = await m.dial({ authenticator: (nonce?: string) => credsAuthenticator(new TextEncoder().encode(readCreds()))(nonce), maxReconnectAttempts: -1 });
    await nc.flush();
    return { nc, handle: { stop: async () => {} } };
  };
  // The registration gate is outside this fixture; keep the per-session mint and connection real.
  const serving = m.servePlane.sessionServingCredentials();
  m.servePlane.sessionServingCredentials = () => ({
    ...serving,
    observeGate: async () => ({ key: `epgate.manager.${instanceId}`, revision: 1 }),
    stage: async () => {}, revoke: async () => {},
  });
  await m.servePlane.startSessionPlane();
  const sw = m.servePlane.sessionLedgerConn!;
  const first = sw.nc;
  const plane = m.servePlane.sessionPlane!;

  await cell("attach succeeds through the initial session-ledger connection", async () => {
    await first.flush();
    const { grant } = await plane.establishAttach(caller, target, worker.attach());
    assert.equal(grant.serving.instanceId, instanceId);
    assert.equal(plane.liveSessions, 1);
  });
  await cell("the broker expires the JWT and the client closes the connection", async () => {
    const closed = await Promise.race([first.closed().then(() => true), wait((TTL + 20) * 1000).then(() => false)]);
    assert.ok(closed, "connection never closed after expiry");
    assert.equal(inspectCredHealth(initial.sessionLedger).state, "expired");
  });
  await cell("the first recovery attempt asks for the all-duty family, is refused, and keeps last-good with debt", async () => {
    assert.ok(await until(() => bundleCalls >= 1, 5_000), "the close handler never requested the all-duty family");
    assert.ok(await until(() => m.credentialRenewal.remoteRenewalDebt !== undefined, 2_000));
    assert.match(m.credentialRenewal.remoteRenewalDebt!.reason, /injected issuer refusal/);
    assert.equal(m.credentialRenewal.remoteRenewalDebt!.processEpoch, 7);
    assert.equal(sw.creds, initial.sessionLedger);
    assert.equal(m.credentialRenewal.remoteExecutorCreds, initial.executor);
    assert.ok(logged.some((l) => /session-ledger re-dial attempt failed: injected issuer refusal/.test(l)),
      "the failed attempt must report the issuer's refusal, not a generic health failure");
  });
  await cell("the next attempt adopts the repaired family and re-dials on a new connection", async () => {
    assert.ok(await until(() => sw.nc !== first, 15_000), "the session ledger was never re-dialed");
    await sw.nc.flush();
    assert.equal(bundleCalls, 2);
    assert.equal(m.credentialRenewal.remoteRenewalDebt, undefined);
    assert.equal(sw.creds, renewed.value!.sessionLedger);
    assert.equal(m.servePlane.sessionLedgerCreds, renewed.value!.sessionLedger);
    assert.equal(m.servePlane.serviceServe!.creds, renewed.value!.serve);
    assert.equal(m.goalWriterComponent.goalWriterCreds, renewed.value!.goalWriter);
  });
  await cell("attach succeeds after the session-ledger re-dial without ending the existing session", async () => {
    assert.notEqual(sw.nc, first, "attach must exercise the replacement transport");
    assert.strictEqual(m.servePlane.sessionPlane, plane);
    assert.equal(worker.status(), "running");
    assert.equal(plane.liveSessions, 1);
    const { grant } = await plane.establishAttach(caller, target, worker.attach());
    assert.equal(grant.serving.instanceId, instanceId);
    assert.equal(plane.liveSessions, 2);
  });
  await cell("every duty keeps its held nkey, and no per-duty or local path ran", async () => {
    for (const n of names) assert.equal(credsClaims(renewed.value![n]).sub, held[n].id, `${n} keeps its held nkey`);
    assert.equal(executorCalls, 0);
  });
  await cell("the re-dialed connection stays served past the initial expiry", async () => {
    await wait(2_000);
    await sw.nc.flush();
  });
  // Direct call: a holder the adopted family did not repair (an expired credential the renewal
  // could not replace) must fail the attempt instead of re-dialing with it.
  await cell("a holder still unhealthy after all-duty renewal refuses the re-dial", async () => {
    await assert.rejects(m.renewRemoteBeforeRedial("probe", () => initial.sessionLedger), /not healthy after all-duty renewal/);
  });
} finally {
  console.error = origError;
  if (m) m.leaseStopping = true;
  await m?.servePlane.stopSessionPlane();
  seat?.stop({ graceful: false });
  await m?.servePlane.serviceServe?.nc?.close().catch(() => {});
  releaseBroker();
  await killAndAwaitExit(srv);
}

console.log(`\nremote-closed-connection-recovery: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
