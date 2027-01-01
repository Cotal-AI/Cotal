/**
 * REAL NATS TRANSPORT EDGES REACH CotalEndpoint AND MeshAgent WITHOUT FLAPPING READINESS.
 *
 * The unit-shaped transport-liveness smoke controls the status iterator so it can prove epoch
 * staleness deterministically. This companion owns a throwaway nats-server on an OS-assigned port
 * and proves the public nats.js lifecycle produces the ruled disconnect/reconnect edges in practice.
 * It never starts or stops a Cotal stack and it scrubs inherited broker configuration before dialing.
 *
 * Run: pnpm smoke:transport-liveness:broker
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, connect as netConnect, type Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshAgent } from "../src/agent.js";
import { registerCotalTools } from "../src/tools.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import type { AgentConfig } from "../src/config.js";
import { isReachable, chatStream, chatSubject, dmStream, channelBucket, unicastSubject, parsePrincipalKey, setupSpaceStreams, type Presence } from "../../../packages/core/dist/index.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { assertEphemeralBroker, scrubAmbientBrokerEnv } from "../../../packages/core/smoke/_ephemeral-only.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

scrubAmbientBrokerEnv();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn: () => boolean, timeoutMs = 12_000): Promise<boolean> => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (fn()) return true; await sleep(50); }
  return fn();
};
const awaitExit = (proc: ChildProcess, timeoutMs = 4_000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    proc.once("exit", () => { clearTimeout(timer); resolve(); });
  });

async function completes<T>(work: Promise<T>, timeoutMs = 5_000): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Hold a matching presence put once and send other records to the broker as normal. */
function gatePresence(agent: MeshAgent) {
  const { conn, presence } = agent.ep as unknown as {
    conn: { kv: { put(key: string, record: string): Promise<unknown> } };
    presence: { status: Presence["status"] };
  };
  type Put = { resolve(): void; reject(error: Error): void };
  type Gate = { matches(record: Presence): boolean; put?: Put };
  const kv = conn.kv;
  const originalPut = kv.put;
  const gates: Gate[] = [];
  const records: Presence[] = [];
  kv.put = (key, raw) => {
    const record = JSON.parse(raw) as Presence;
    records.push(record);
    const gate = gates.find((g) => !g.put && g.matches(record));
    if (!gate) return originalPut.call(kv, key, raw);
    return new Promise<void>((resolve, reject) => { gate.put = { resolve, reject }; })
      .then(() => originalPut.call(kv, key, raw));
  };
  return {
    presence, records,
    hold(matches: Gate["matches"]) {
      const gate: Gate = { matches };
      gates.push(gate);
      return {
        get started() { return gate.put !== undefined; },
        async take() { return await until(() => gate.put !== undefined, 10_000) ? gate.put : undefined; },
      };
    },
    restore() {
      kv.put = originalPut;
      for (const gate of gates) gate.put?.resolve();
    },
  };
}

async function stopOrderingAgent(agent: MeshAgent): Promise<void> {
  if (await completes(agent.stop().then(() => true, () => false))) return;
  // A failed ordering check must not leave the endpoint's broker connection open.
  await agent.ep.stop();
}

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) { pass++; console.log(`  \u2713 ${name}`); }
  else { fail++; console.log(`  \u2717 FAIL: ${name}`, extra ?? ""); }
};

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
assertEphemeralBroker(servers);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const configPath = join(dir, "server.conf");
writeFileSync(configPath, `port: ${port}\njetstream { store_dir: "${join(dir, "js")}" }\n`);
const startBroker = (config = configPath): ChildProcess => spawn("nats-server", ["-c", config], { stdio: "ignore" });
let broker = startBroker();
const releases = [teardownOnSignal(broker, dir)];

const cfg: AgentConfig = {
  space: `transport-live-${port}`,
  name: "transport-live-agent",
  servers,
  kind: "agent",
  tls: false,
  subscribe: [],
  allowSubscribe: [],
  allowPublish: [],
};
const agent = new MeshAgent(cfg);
const transport: Array<{ connected: boolean; server?: string }> = [];
const readiness: Array<{ connected: boolean }> = [];
let terminalIssueAtError: string | undefined;
agent.on("transport", (event) => transport.push(event));
agent.on("connection", (event) => readiness.push(event));
// MeshAgent registered its endpoint error handler in its constructor, before this listener. When the
// real supervisor emits its terminal error, read the public diagnostic AFTER MeshAgent processed it
// and BEFORE later re-establish attempts can report a newer pre-bind failure.
agent.ep.on("error", (error: Error) => {
  if (/^mesh connection closed/.test(error.message)) terminalIssueAtError = agent.connectionIssue;
});
let rebuildAgent: MeshAgent | undefined;
let staleAgent: MeshAgent | undefined;
let lateAgent: MeshAgent | undefined;
let inflightAgent: MeshAgent | undefined;
let overlapAgent: MeshAgent | undefined;
let blockerAgent: MeshAgent | undefined;
let blocker2Agent: MeshAgent | undefined;
let orderingAgent: MeshAgent | undefined;
let jsAgent: MeshAgent | undefined;
let jsBroker: ChildProcess | undefined;
let jsClient: Client | undefined;
let jsServer: McpServer | undefined;
let backoffAgent: MeshAgent | undefined;
let boBroker: ChildProcess | undefined;

try {
  check("the owned throwaway broker starts", await until(() => false, 0) || await (async () => {
    for (let i = 0; i < 80; i++) { if (await isReachable(servers)) return true; await sleep(50); }
    return false;
  })());
  await agent.start(100);
  check(
    "initial transport=true arrives before or with full-bind readiness",
    await until(() => agent.transportConnected && agent.connected) &&
      transport[0]?.connected === true && readiness[0]?.connected === true,
    { transport, readiness, live: agent.transportConnected, ready: agent.connected },
  );

  broker.kill("SIGKILL");
  await awaitExit(broker);
  check(
    "a real broker loss emits transport=false while full-bind readiness does not flap",
    await until(() => !agent.transportConnected) && agent.connected === true &&
      transport.some((event) => event.connected === false) && readiness.length === 1,
    { transport, readiness, live: agent.transportConnected, ready: agent.connected },
  );

  broker = startBroker();
  releases.push(teardownOnSignal(broker, dir));
  check("the replacement broker starts", await (async () => {
    for (let i = 0; i < 80; i++) { if (await isReachable(servers)) return true; await sleep(50); }
    return false;
  })());
  check(
    "a real nats.js reconnect emits transport=true without another full-bind readiness edge",
    await until(() => agent.transportConnected) && agent.connected === true &&
      transport.filter((event) => event.connected === true).length >= 2 && readiness.length === 1,
    { transport, readiness, live: agent.transportConnected, ready: agent.connected },
  );

  // Keep the broker down until nats.js exhausts its reconnect attempts and closes the real current
  // connection. This reaches EndpointConnection.superviseConnection through nc.closed(), not through a
  // constructed fake, and observes the MeshAgent diagnostic the user-facing status surface reads.
  const ep = agent.ep as unknown as {
    conn: { nc?: {
      setServers(servers: string[]): void;
      reconnect(): Promise<void>;
    } };
    connection: { reestablishLoop(): Promise<void> };
  };
  ep.connection.reestablishLoop = async () => {};
  const unreachablePort = await pickFreePort();
  ep.conn.nc!.setServers([`127.0.0.1:${unreachablePort}`]);
  await ep.conn.nc!.reconnect();
  check(
    "a REAL terminal close marks readiness false before exposing its user-visible reason",
    // The transport clause is not decoration. cotal_connection_status renders
    // `connected:false, transportConnected:true` as "connecting", so a terminal close that left
    // transport true would report a permanently dead session as one that is coming up. The cell
    // below proves stop() clears the flag; only this proves a terminal close does.
    await until(() => !agent.connected && /mesh connection closed/.test(terminalIssueAtError ?? ""), 30_000) &&
      agent.transportConnected === false,
    { ready: agent.connected, terminalIssueAtError, latestIssue: agent.connectionIssue, transport },
  );

  await agent.stop();
  check("clean stop clears readiness and transport", agent.connected === false && agent.transportConnected === false, {
    ready: agent.connected,
    live: agent.transportConnected,
  });

  // stop() racing the INITIAL bind, against a REAL dial. The unit suite proves the state teardown
  // for this race by replacing connectAndBind wholesale, which leaves everything inside it unproven.
  // Gating armPlane3, the last await connectAndBind makes before it reports the endpoint live, holds
  // a real bind open at its final step, so stop() lands mid-bind and the method itself decides
  // whether to announce a connection that is already being torn down. Listening on the endpoint
  // rather than on the agent is the point, and it is the load-bearing clause here: MeshAgent
  // carries its own stopping guard, so its flag stays false either way and only a direct endpoint
  // listener is exposed to the late edge.
  const raceAgent = new MeshAgent({ ...cfg, name: `transport-live-race-${port}` });
  const raceEdges: Array<{ connected: boolean }> = [];
  raceAgent.ep.on("connection", (event: { connected: boolean }) => raceEdges.push(event));
  const raceEp = raceAgent.ep as unknown as { deliveryPlane: { armPlane3(): Promise<void> } };
  let bindAtFinalStep = false;
  let releaseBind: () => void = () => {};
  const bindGate = new Promise<void>((resolve) => { releaseBind = resolve; });
  raceEp.deliveryPlane.armPlane3 = async () => { bindAtFinalStep = true; await bindGate; };
  const raceStart = raceAgent.start(100).catch(() => {});
  // A real dial and bind on a loaded runner, not a local poll, so this gets the same budget as
  // the terminal-close cell. It returns the moment the bind arrives, so the cost is only paid
  // when the bind never gets there, and then the cell fails loudly rather than passing empty.
  const reachedFinalStep = await until(() => bindAtFinalStep, 30_000);
  // stop() waits for an in-flight initial bind to finish its stopped teardown, so awaiting it before
  // the release would wait on the gate this cell holds. Release once the endpoint itself has begun
  // stopping, which keeps the order the cell is about: the stop lands first, the bind ends after it.
  const raceStopping = raceAgent.stop();
  const raceEndpointStopping = await until(() => (raceAgent.ep as unknown as { lifecycle: { stopped?: boolean } }).lifecycle.stopped === true, 30_000);
  releaseBind();
  await raceStopping;
  await raceStart;
  check(
    "stop during a REAL initial bind never announces the connection it then tears down",
    reachedFinalStep && raceEndpointStopping && !raceEdges.some((event) => event.connected === true) && raceAgent.connected === false,
    { reachedFinalStep, raceEndpointStopping, raceEdges, ready: raceAgent.connected },
  );

  // A sibling of the readiness race, raised in review. watchStatus seeds `transport: true` as soon as
  // the dial returns, and connectAndBind calls it long before the bind finishes, so a stop() landing
  // while the dial is still in flight can have that seed fire on an endpoint that is already stopped.
  // Proven through a real dial rather than a stub: a TCP proxy accepts the client socket and holds it,
  // so the dial is genuinely pending while stop() runs, then pipes to the real broker so the handshake
  // completes for real. Nothing in the endpoint is replaced for this cell.
  let releaseDial: () => void = () => {};
  const dialGate = new Promise<void>((resolve) => { releaseDial = resolve; });
  let dialArrived = false;
  const dialSockets: Socket[] = [];
  const proxy = createServer((client) => {
    dialArrived = true;
    dialSockets.push(client);
    client.on("error", () => {});
    void dialGate.then(() => {
      const upstream = netConnect(port, "127.0.0.1", () => {
        client.pipe(upstream);
        upstream.pipe(client);
      });
      dialSockets.push(upstream);
      upstream.on("error", () => client.destroy());
    });
  });
  const proxyPort = await pickFreePort();
  await new Promise<void>((resolve) => proxy.listen(proxyPort, "127.0.0.1", () => resolve()));

  const dialAgent = new MeshAgent({
    ...cfg,
    name: `transport-live-dial-${port}`,
    servers: `nats://127.0.0.1:${proxyPort}`,
  });
  const dialEdges: Array<{ connected: boolean }> = [];
  dialAgent.ep.on("transport", (event: { connected: boolean }) => dialEdges.push(event));
  const dialStart = dialAgent.start(100).catch(() => {});
  const sawPendingDial = await until(() => dialArrived, 30_000);
  await dialAgent.stop();
  const edgesBeforeRelease = dialEdges.length;
  releaseDial();
  await dialStart;
  await sleep(750);
  check(
    "stop during a pending dial never seeds transport live afterwards",
    sawPendingDial && edgesBeforeRelease === 0 && !dialEdges.some((event) => event.connected === true),
    { sawPendingDial, edgesBeforeRelease, dialEdges },
  );
  for (const socket of dialSockets) socket.destroy();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));

  // #1028: the start() mid-bind cell above does not reach doRebuild. reconnect() is the public
  // door onto that path. Gate armPlane3 AFTER a successful first bind so the second connectAndBind
  // (the rebuild) is the one held open; wait on the gate itself, then land stop() inside that
  // window. Listening on the endpoint, not MeshAgent, for the same reason as the start() cell.
  rebuildAgent = new MeshAgent({ ...cfg, name: `transport-live-rebuild-${port}` });
  const rebuildEdges: Array<{ connected: boolean }> = [];
  rebuildAgent.ep.on("connection", (event: { connected: boolean }) => rebuildEdges.push(event));
  await rebuildAgent.start(100);
  check(
    "rebuild-race setup: first bind completed before the rebuild is forced",
    await until(() => rebuildAgent!.connected, 30_000) && rebuildEdges.some((event) => event.connected === true),
    { ready: rebuildAgent.connected, rebuildEdges },
  );
  const rebuildEp = rebuildAgent.ep as unknown as { deliveryPlane: { armPlane3(): Promise<void> }; reconnect(): Promise<void> };
  let rebuildBindAtFinalStep = false;
  let releaseRebuildBind: () => void = () => {};
  const rebuildBindGate = new Promise<void>((resolve) => { releaseRebuildBind = resolve; });
  rebuildEp.deliveryPlane.armPlane3 = async () => { rebuildBindAtFinalStep = true; await rebuildBindGate; };
  const rebuildEdgesBeforeReconnect = rebuildEdges.length;
  const rebuildWork = rebuildEp.reconnect().catch(() => {});
  const reachedRebuildFinalStep = await until(() => rebuildBindAtFinalStep, 30_000);
  check(
    "rebuild-race wait: stop is landed only after the rebuild bind reached armPlane3",
    reachedRebuildFinalStep,
    { reachedRebuildFinalStep, rebuildBindAtFinalStep },
  );
  // As in the initial-bind cell: stop() waits for the held bind, so release it once the endpoint has
  // begun stopping rather than after stop() returns.
  const rebuildStopping = rebuildAgent.stop();
  const rebuildEndpointStopping = await until(() => (rebuildAgent!.ep as unknown as { lifecycle: { stopped?: boolean } }).lifecycle.stopped === true, 30_000);
  releaseRebuildBind();
  await rebuildStopping;
  await rebuildWork;
  const rebuildNcAfterStop = (rebuildAgent.ep as unknown as { conn: { nc?: unknown } }).conn.nc;
  check(
    "stop during a REAL rebuild bind never announces the connection it then tears down",
    reachedRebuildFinalStep
      && rebuildEndpointStopping
      && !rebuildEdges.slice(rebuildEdgesBeforeReconnect).some((event) => event.connected === true)
      && rebuildAgent.connected === false,
    { reachedRebuildFinalStep, rebuildEndpointStopping, afterReconnect: rebuildEdges.slice(rebuildEdgesBeforeReconnect), ready: rebuildAgent.connected },
  );
  check(
    "stop during a REAL rebuild bind tears the just-bound connection rather than leaving nc live",
    reachedRebuildFinalStep && rebuildNcAfterStop === undefined,
    { reachedRebuildFinalStep, rebuildNcAfterStop: rebuildNcAfterStop === undefined ? "absent" : "present" },
  );
  // #1356: THE PRESENCE-REFUSAL RECORD MUST NOT OUTLIVE THE CONNECTION THAT OBSERVED IT.
  //
  // The first cut of that change kept the record until the next SUCCESSFUL write. A reviewer measured
  // the consequence on a live object: after a presence timeout it forced a bind failure, the endpoint's
  // own connectionIssue became "connection refused", and the very next connector log line still said
  // "the transport is fine and the fault is not the network". Same object wrong, fresh object right,
  // which isolates it to retained state rather than branch logic. These cells encode THAT
  // reproduction, not a reconstruction of it.
  //
  // The first cell is the true positive and it is the one that stops the fix from over-correcting:
  // clearing too eagerly would silently delete the diagnosis this whole change exists to add, and a
  // suite that only proves the sentence disappears cannot tell a repair from a deletion.
  staleAgent = new MeshAgent({ ...cfg, name: `transport-live-stale-${port}` });
  await staleAgent.start(100);
  await until(() => staleAgent!.connected, 30_000);
  const staleEp = staleAgent.ep as unknown as {
    conn: { kv?: unknown };
    identity: { servers: string };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { forMs: number; bucket: string } | undefined;
    reconnect(): Promise<void>;
  };
  const liveKv = staleEp.conn.kv;
  // Drive the REAL publishPresence catch: only the put is replaced, so the recording, the clearing and
  // the guard under test all run as shipped.
  staleEp.conn.kv = { put: () => Promise.reject(new Error("timeout")) };
  await staleEp.presence.publishPresence().catch(() => {});
  check(
    "a refused presence write IS recorded while the transport is genuinely up (the fix must not delete the diagnosis)",
    staleEp.presenceWriteFailure() !== undefined && staleAgent.transportConnected === true,
    { record: staleEp.presenceWriteFailure(), transport: staleAgent.transportConnected },
  );

  // The reviewer's reproduction: force a bind FAILURE while the record is set. `servers` is readonly
  // to the compiler only; overriding it here is the same door the reviewer used, and it reaches
  // closeFailedBind, which tears the connection down WITHOUT emitting a transport:false edge.
  staleEp.conn.kv = liveKv;
  staleEp.identity.servers = "nats://127.0.0.1:1";
  await staleEp.reconnect().catch(() => {});
  check(
    "a FAILED bind clears the presence-refusal record rather than carrying it onto the next connection",
    staleEp.presenceWriteFailure() === undefined,
    { record: staleEp.presenceWriteFailure() },
  );

  // The same defect wearing a smaller hat: the duration is computed from Date.now(), so a record kept
  // past stop() does not merely go stale, it keeps COUNTING UP for as long as the dead object is held.
  await staleAgent.stop();
  check(
    "a stopped session reports no presence-refusal record",
    staleEp.presenceWriteFailure() === undefined,
    { record: staleEp.presenceWriteFailure() },
  );

  // The operator-visible half. The retry sentence is composed in MeshAgent's own connect loop, which
  // runs only while a FIRST start is pending: start() is single-flight, so a session that connected
  // never re-enters it, and the same-object retry the record cells above came from is no longer
  // reachable through the public API. Those cells grade the record; this one grades the sentence, as
  // an operator meets it. A fresh agent dials a port nothing listens on yet, which then becomes an
  // owned broker. Its one start must log the network retry, without claiming the transport is fine,
  // BEFORE it connects. The transport was never up here, so this is the network branch only.
  const latePort = await pickFreePort();
  const lateServers = `nats://127.0.0.1:${latePort}`;
  assertEphemeralBroker(lateServers);
  const lateConfig = join(dir, "late.conf");
  writeFileSync(lateConfig, `port: ${latePort}\njetstream { store_dir: "${join(dir, "late-js")}" }\n`);
  lateAgent = new MeshAgent({ ...cfg, servers: lateServers, name: `transport-live-late-${port}` });
  const lateErr: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (chunk: unknown, ...rest: unknown[]) => boolean }).write = (
    chunk: unknown,
    ...rest: unknown[]
  ): boolean => {
    lateErr.push(String(chunk));
    return (realWrite as unknown as (c: unknown, ...r: unknown[]) => boolean)(chunk, ...rest);
  };
  let lateSettled: "connected" | "failed" | undefined;
  void lateAgent.start(100).then(() => (lateSettled = "connected"), () => (lateSettled = "failed"));
  const retried = await until(() => lateErr.join("").includes("; retrying in 100ms"), 15_000);
  const pendingAtRetry = lateSettled === undefined;
  const lateBroker = startBroker(lateConfig);
  releases.push(teardownOnSignal(lateBroker, dir));
  const lateConnected = await until(() => lateSettled !== undefined, 30_000) && lateSettled === "connected" && lateAgent.connected;
  (process.stderr as unknown as { write: unknown }).write = realWrite;
  const lateLog = lateErr.join("");
  const retryAt = lateLog.indexOf("mesh unreachable (");
  check(
    "a first start that cannot reach its broker logs a network retry, then connects once the broker is up",
    retried && pendingAtRetry && lateConnected && retryAt >= 0 && retryAt < lateLog.indexOf(`connected to ${lateServers}`) &&
      !lateLog.includes("the transport is fine and the fault is not the network"),
    { retried, pendingAtRetry, lateSettled, tail: lateLog.slice(-600) },
  );
  await lateAgent.stop();
  lateBroker.kill("SIGTERM");
  await awaitExit(lateBroker);

  // #1356 COMPOSED WITH #1421: A PUT THAT SETTLES AFTER TEARDOWN MUST NOT RE-PLANT THE RECORD.
  //
  // The cells above tear down while nothing is in flight, so they prove the SEQUENTIAL case only. A
  // reviewer measured the gap: #1421's rebind reaches publishPresence through onPresenceBucketEmpty
  // and no teardown awaits that flight, so the put can settle after clearPresenceWriteFailure() has
  // run and write its refusal onto a stopped endpoint or a freshly bound connection. The catch writes
  // ENDPOINT fields, not kv fields, so binding a new kv is not protection.
  //
  // The stimulus is a put held OPEN and settled by this suite, because the defect is entirely about
  // WHEN the rejection lands. A put that rejects immediately cannot reach it, which is why the four
  // cells above pass against the unfenced source.
  inflightAgent = new MeshAgent({ ...cfg, name: `transport-live-inflight-${port}` });
  await inflightAgent.start(100);
  await until(() => inflightAgent!.connected, 30_000);
  const inflightEp = inflightAgent.ep as unknown as {
    conn: { kv?: unknown };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { forMs: number; bucket: string } | undefined;
    reconnect(): Promise<void>;
  };

  let settleAfterStop: ((e: Error) => void) | undefined;
  const liveInflightKv = inflightEp.conn.kv;
  inflightEp.conn.kv = { put: () => new Promise<void>((_resolve, reject) => (settleAfterStop = reject)) };
  const heldAcrossStop = inflightEp.presence.publishPresence().catch(() => {});
  await until(() => settleAfterStop !== undefined, 10_000);
  // Restore the real kv BEFORE tearing down. stop() makes a best-effort offline publishPresence of its
  // own, and leaving the never-settling stub in place deadlocks the teardown this cell is measuring
  // rather than exercising it. The held put above is already captured and settles independently.
  inflightEp.conn.kv = liveInflightKv;
  await inflightAgent.stop();
  settleAfterStop?.(new Error("timeout"));
  await heldAcrossStop;
  check(
    "a presence put that settles AFTER stop() does not resurrect the record on the stopped endpoint",
    inflightEp.presenceWriteFailure() === undefined,
    { record: inflightEp.presenceWriteFailure() },
  );

  // The production-shaped arm. Heartbeat is 2s by default and a JetStream put timeout is ~5s, so a
  // rebuild finishes inside the window routinely. Here the rebuild binds a HEALTHY connection and the
  // old-epoch put then rejects: the record must stay clear, because this connection has published
  // nothing that failed.
  inflightAgent = new MeshAgent({ ...cfg, name: `transport-live-inflight2-${port}` });
  await inflightAgent.start(100);
  await until(() => inflightAgent!.connected, 30_000);
  const rebindEp = inflightAgent.ep as unknown as {
    conn: { kv?: unknown };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { forMs: number; bucket: string } | undefined;
    reconnect(): Promise<void>;
  };
  let settleAfterRebuild: ((e: Error) => void) | undefined;
  const liveRebindKv = rebindEp.conn.kv;
  rebindEp.conn.kv = { put: () => new Promise<void>((_resolve, reject) => (settleAfterRebuild = reject)) };
  const heldAcrossRebuild = rebindEp.presence.publishPresence().catch(() => {});
  await until(() => settleAfterRebuild !== undefined, 10_000);
  rebindEp.conn.kv = liveRebindKv;
  await rebindEp.reconnect();
  const boundAfterRebuild = inflightAgent.connected;
  settleAfterRebuild?.(new Error("timeout"));
  await heldAcrossRebuild;
  check(
    "a presence put from a RETIRED epoch does not plant a refusal on the connection that replaced it",
    boundAfterRebuild && rebindEp.presenceWriteFailure() === undefined,
    { boundAfterRebuild, record: rebindEp.presenceWriteFailure() },
  );

  // #1461: TWO PUTS ON ONE EPOCH, SETTLED IN REVERSE ORDER. The fence above orders epochs, not
  // puts: both puts below run against one live connection, so it cannot speak. Heartbeats (2s)
  // against a ~5s JetStream put timeout make the overlap routine. The stimulus again holds the
  // kv.put promises open and settles them, because the defect is entirely about WHICH settle lands
  // last: put A (held open) starts first, put B rejects and plants the record, then A — the OLDER
  // put — succeeds. A success is the latest evidence only when its put is the newest one in
  // flight, so A's success must not clear B's refusal. Put C then starts AFTER the refusal and
  // succeeds: that success is newer evidence and must still clear it.
  //
  // The agent gets its OWN variable: reusing inflightAgent would orphan inflight2 (its stop lives
  // only in the finally, which would then stop the wrong agent) and an unstopped endpoint's
  // reestablish loop outlives the suite — the process never exits.
  overlapAgent = new MeshAgent({ ...cfg, name: `transport-live-inflight3-${port}` });
  await overlapAgent.start(100);
  await until(() => overlapAgent!.connected, 30_000);
  const overlapEp = overlapAgent.ep as unknown as {
    conn: { kv?: unknown };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { since?: number; error?: string } | undefined;
  };
  const heldSameEpoch: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const liveOverlapKv = overlapEp.conn.kv;
  // Every put the stub sees lands in heldSameEpoch, the cell's own calls and the heartbeat's
  // alike, so nothing is ever silently swallowed. That makes raw indices unusable — a heartbeat
  // tick can land a put between any two awaits — so the cell takes puts from the FRONT of the
  // queue one at a time and settles each before starting the next leg, and a heartbeat put simply
  // plays the role the leg was about to cast anyway: any extra put settled with the same script
  // leaves every assertion below on the same observations.
  overlapEp.conn.kv = { put: () => new Promise<void>((resolve, reject) => heldSameEpoch.push({ resolve, reject })) };
  const takePut = async (): Promise<{ resolve: () => void; reject: (e: Error) => void }> => {
    await until(() => heldSameEpoch.length > 0, 10_000);
    return heldSameEpoch.shift()!;
  };
  // Put A is held open across put B's rejection.
  const putAPromise = overlapEp.presence.publishPresence().catch(() => {});
  const putA = await takePut();
  const putBPromise = overlapEp.presence.publishPresence().catch(() => {});
  const putB = await takePut();
  putB.reject(new Error("bucket refuses writes"));
  await putBPromise;
  const refusal = overlapEp.presenceWriteFailure();
  putA.resolve();
  await putAPromise;
  const afterOlderSuccess = overlapEp.presenceWriteFailure();
  // The C leg runs while the stub is STILL INSTALLED, so the only puts in flight are the ones this
  // cell started and settles itself. Restoring the real kv first would let a heartbeat-era put
  // resolve, and its condition-repair path would then re-issue into the real kv unparked — a put
  // the cell no longer controls. After the C leg the cell drains every held put and only then
  // restores the real kv, so stop()'s best-effort offline publish never touches the stub (the
  // shipped cell's note) and no promise is left parked inside a stopped endpoint.
  const putCPromise = overlapEp.presence.publishPresence().catch(() => {});
  const putC = await takePut();
  putC.resolve();
  await putCPromise;
  const afterNewerSuccess = overlapEp.presenceWriteFailure();
  check(
    "an OLDER put succeeding late does not clear a newer same-epoch refusal record",
    refusal !== undefined && afterOlderSuccess !== undefined && afterOlderSuccess.error === "bucket refuses writes",
    { refusal, afterOlderSuccess, afterNewerSuccess },
  );
  check(
    "a success whose put started AFTER the refusal still clears it",
    afterNewerSuccess === undefined,
    { afterNewerSuccess },
  );
  // Drain every held put (the cell's own leftovers and any heartbeat tick the stub captured), then
  // restore the real kv BEFORE teardown: stop() makes a best-effort offline publishPresence of its
  // own, and leaving the never-settling stub in place deadlocks it.
  for (const held of heldSameEpoch.splice(0)) held.resolve();
  overlapEp.conn.kv = liveOverlapKv;

  // #1461 PANEL ROUND 1, Blocker 1 (catch arm): put A starts first, put B starts, put A — the OLDER
  // put — rejects. A put that is merely in flight is not evidence yet, so a settle is superseded
  // only when a put that started after it has ALREADY SETTLED. B has not settled at all, so A's
  // rejection is the latest evidence and the refusal must be recorded. At the fence that compared
  // against the newest put STARTED, A's rejection was dropped and the bucket refused a write with
  // presenceWriteFailure() undefined.
  blockerAgent = new MeshAgent({ ...cfg, name: `transport-live-blocker1-${port}` });
  await blockerAgent.start(100);
  await until(() => blockerAgent!.connected, 30_000);
  const b1Ep = blockerAgent.ep as unknown as {
    conn: { kv?: unknown };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { error?: string } | undefined;
  };
  const heldB1: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const liveB1Kv = b1Ep.conn.kv;
  b1Ep.conn.kv = { put: () => new Promise<void>((resolve, reject) => heldB1.push({ resolve, reject })) };
  const takeB1 = async () => { await until(() => heldB1.length > 0, 10_000); return heldB1.shift()!; };
  const b1A = b1Ep.presence.publishPresence().catch(() => {});
  const b1PutA = await takeB1();
  b1Ep.presence.publishPresence().catch(() => {});
  await takeB1();
  b1PutA.reject(new Error("bucket refuses writes"));
  await b1A;
  const b1AfterOlderRejection = b1Ep.presenceWriteFailure();
  check(
    "an OLDER put rejecting while a NEWER put is merely in flight still records the refusal",
    b1AfterOlderRejection !== undefined && b1AfterOlderRejection.error === "bucket refuses writes",
    { b1AfterOlderRejection },
  );
  for (const held of heldB1.splice(0)) held.resolve();
  b1Ep.conn.kv = liveB1Kv;

  // #1461 PANEL ROUND 1, Blocker 2 (success arm): a refusal is recorded, put A starts after it,
  // put B starts, put A — the OLDER put — succeeds. B has not settled, so A's success is the latest
  // evidence and must clear the refusal. At the fence that compared against the newest put STARTED,
  // A's success was marked superseded and the record stayed planted after the bucket had accepted a
  // write.
  blocker2Agent = new MeshAgent({ ...cfg, name: `transport-live-blocker2-${port}` });
  await blocker2Agent.start(100);
  await until(() => blocker2Agent!.connected, 30_000);
  const b2Ep = blocker2Agent.ep as unknown as {
    conn: { kv?: unknown };
    presence: { publishPresence(): Promise<void> };
    presenceWriteFailure(): { error?: string } | undefined;
  };
  const heldB2: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const liveB2Kv = b2Ep.conn.kv;
  b2Ep.conn.kv = { put: () => new Promise<void>((resolve, reject) => heldB2.push({ resolve, reject })) };
  const takeB2 = async () => { await until(() => heldB2.length > 0, 10_000); return heldB2.shift()!; };
  const b2Seed = b2Ep.presence.publishPresence().catch(() => {});
  const b2SeedPut = await takeB2();
  b2SeedPut.reject(new Error("bucket refuses writes"));
  await b2Seed;
  const b2Refusal = b2Ep.presenceWriteFailure();
  const b2A = b2Ep.presence.publishPresence().catch(() => {});
  const b2PutA = await takeB2();
  b2Ep.presence.publishPresence().catch(() => {});
  await takeB2();
  b2PutA.resolve();
  await b2A;
  const b2AfterOlderSuccess = b2Ep.presenceWriteFailure();
  for (const held of heldB2.splice(0)) held.resolve();
  b2Ep.conn.kv = liveB2Kv;
  check(
    "an OLDER put succeeding while a NEWER put is merely in flight still clears the refusal",
    b2Refusal !== undefined && b2Refusal.error === "bucket refuses writes" && b2AfterOlderSuccess === undefined,
    { b2Refusal, b2AfterOlderSuccess },
  );

  // Hold the status/activity record itself, not the condition clear, heartbeat or agent endpoint
  // metadata refresh. At shutdown only a record with status offline counts as departure.
  orderingAgent = new MeshAgent({ ...cfg, name: `transport-live-ordering-${port}` });
  await orderingAgent.start(100);
  const ordering = gatePresence(orderingAgent);
  try {
    const endpointServed = await until(() => orderingAgent?.prompts !== undefined);
    const working = ordering.hold((row) => row.status === "working" && row.activity === "");
    const orderA = orderingAgent.setStatus("working", "").then(() => true, () => false);
    const statusPut = await working.take();
    const idle = ordering.hold((row) => row.status === "idle" && row.activity === "ordered idle");
    const orderB = orderingAgent.setStatus("idle", "ordered idle").then(() => true, () => false);
    await sleep(150);
    const idleStartedWhileHeld = idle.started;
    statusPut?.resolve();
    const idlePut = await idle.take();
    idlePut?.resolve();
    const orderingDone = (await completes(Promise.all([orderA, orderB])))?.every(Boolean);
    check(
      "two overlapping status writes land in call order: the later call's puts start only after the earlier call's have settled",
      statusPut !== undefined && idlePut !== undefined && !idleStartedWhileHeld && orderingDone === true && orderingAgent.status === "idle" && ordering.presence.status === "idle",
      { idleStartedWhileHeld, orderingDone, agentStatus: orderingAgent.status, epStatus: ordering.presence.status },
    );
    // The first row that carries either half of the update must carry both.
    const statusRecord = ordering.records.find((row) => row.status === "working" || row.activity === "");
    check(
      "a status write with an activity is one presence put carrying both",
      statusRecord?.status === "working" && statusRecord.activity === "",
      { status: statusRecord?.status, activity: statusRecord?.activity },
    );

    const waiting = ordering.hold((row) => row.status === "waiting" && row.activity === "ordered departure");
    const offline = ordering.hold((row) => row.status === "offline");
    const orderC = orderingAgent.setStatus("waiting", "ordered departure").then(() => true, () => false);
    let stopped = false;
    const heldPut = await waiting.take();
    const stopPromise = orderingAgent.stop().then(() => (stopped = true), () => false);
    await sleep(150);
    const offlineStartedWhileHeld = offline.started;
    heldPut?.resolve();
    const offlinePut = await offline.take();
    const stoppedBeforeOfflineSettled = stopped;
    offlinePut?.resolve();
    const departureDone = (await completes(Promise.all([orderC, stopPromise])))?.every(Boolean);
    check(
      "departure is ordered behind a status write already in flight",
      endpointServed && heldPut !== undefined && offlinePut !== undefined && !offlineStartedWhileHeld && !stoppedBeforeOfflineSettled && departureDone === true && ordering.presence.status === "offline",
      { endpointServed, offlineStartedWhileHeld, stoppedBeforeOfflineSettled, departureDone, epStatus: ordering.presence.status },
    );
  } finally {
    ordering.restore();
    await stopOrderingAgent(orderingAgent);
    orderingAgent = undefined;
  }

  // Fail the first status put itself, not a coincident metadata refresh, then settle the next.
  orderingAgent = new MeshAgent({ ...cfg, name: `transport-live-ordering2-${port}` });
  await orderingAgent.start(100);
  const rejection = gatePresence(orderingAgent);
  try {
    const denied = rejection.hold((row) => row.status === "waiting" && row.activity === "rejected write");
    const refusal = new Error("bucket refuses writes");
    const rejA = orderingAgent.setStatus("waiting", "rejected write").then(() => false, (error) => error === refusal);
    const rejAPut = await denied.take();
    rejAPut?.reject(refusal);
    const accepted = rejection.hold((row) => row.status === "idle" && row.activity === "next write");
    const rejB = orderingAgent.setStatus("idle", "next write").then(() => true, () => false);
    const rejBPut = await accepted.take();
    rejBPut?.resolve();
    const recovered = (await completes(Promise.all([rejA, rejB])))?.every(Boolean);
    check(
      "a rejected presence write does not stall the next one",
      rejAPut !== undefined && rejBPut !== undefined && recovered === true && rejection.presence.status === "idle",
      { firstPutArrived: denied.started, secondPutArrived: accepted.started, recovered, epStatus: rejection.presence.status },
    );
  } finally {
    rejection.restore();
    await stopOrderingAgent(orderingAgent);
    orderingAgent = undefined;
  }

  // An attention write admitted before stop holds departure. A status write after stop is refused.
  orderingAgent = new MeshAgent({ ...cfg, name: `transport-live-straggler-${port}` });
  await orderingAgent.start(100);
  const straggler = gatePresence(orderingAgent);
  try {
    const attention = straggler.hold((row) => row.attention === "focus");
    const attentionWrite = orderingAgent.setAttention("focus").then(() => true, () => false);
    const attentionPut = await attention.take();
    const offline = straggler.hold((row) => row.status === "offline");
    const stragglerStop = orderingAgent.stop().then(() => true, () => false);
    const stragglerWrite = orderingAgent.setStatus("working", "straggler").then(() => "accepted", (error: Error) => error.message);
    const stragglerRefusal = await completes(stragglerWrite, 1_500);
    await sleep(150);
    const offlineStartedWhileHeldStraggler = offline.started;
    attentionPut?.resolve();
    const offlinePut = await offline.take();
    offlinePut?.resolve();
    const stragglerDone = (await completes(Promise.all([attentionWrite, stragglerStop, stragglerWrite])))?.every(Boolean);
    const offlineIndex = straggler.records.findIndex((row) => row.status === "offline");
    const putAfterOffline = offlineIndex >= 0 && offlineIndex !== straggler.records.length - 1;
    const stragglerPut = straggler.records.some((row) => row.activity === "straggler");
    check(
      "a presence write admitted after stop() began is refused and no put lands after offline",
      attentionPut !== undefined && offlinePut !== undefined && stragglerDone === true && stragglerRefusal === "agent is stopping; presence writes are refused" && !offlineStartedWhileHeldStraggler && !putAfterOffline && !stragglerPut,
      { stragglerRefusal, offlineStartedWhileHeldStraggler, stragglerDone, putAfterOffline, stragglerPut },
    );
  } finally {
    straggler.restore();
    await stopOrderingAgent(orderingAgent);
    orderingAgent = undefined;
  }
  // A real WebSocket dial can reject with ConnectionError whose message is empty on Node 24.
  // Drive the actual transport and registered MCP routes, without constructing an error object.
  {
    const wsPort = await pickFreePort();
    const wsTcpPort = await pickFreePort();
    const wsProxyPort = await pickFreePort();
    const wsConfig = join(dir, "ws-reason.conf");
    writeFileSync(wsConfig, `host: 127.0.0.1\nport: ${wsTcpPort}\njetstream { store_dir: "${join(dir, "ws-reason")}" }\nwebsocket { host: 127.0.0.1\nport: ${wsPort}\nno_tls: true }\n`);
    const wsBroker = startBroker(wsConfig);
    const releaseWs = teardownOnSignal(wsBroker, dir);
    const wsSockets = new Set<Socket>();
    let refuseWs = false;
    const wsProxy = createServer((socket) => {
      wsSockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => wsSockets.delete(socket));
      if (refuseWs) { socket.destroy(); return; }
      const upstream = netConnect(wsPort, "127.0.0.1", () => {
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      wsSockets.add(upstream);
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => { wsSockets.delete(upstream); socket.destroy(); });
    });
    const wsCfg = { ...cfg, name: "ws-reason-agent", space: `ws-reason-${wsPort}`, servers: `ws://127.0.0.1:${wsProxyPort}` };
    const wsAgent = new MeshAgent(wsCfg);
    const wsServer = new McpServer({ name: "ws-reason", version: "0.0.0" });
    registerCotalTools(wsServer, wsAgent, wsCfg, "smoke");
    const [wsClientTransport, wsServerTransport] = InMemoryTransport.createLinkedPair();
    const wsClient = new Client({ name: "ws-reason-client", version: "0.0.0" });
    const wsTool = async (name: string): Promise<string> => {
      const reply = await wsClient.callTool({ name, arguments: {} });
      const content = reply.content as Array<{ type: string; text?: string }>;
      const text = content.find((part) => part.type === "text")?.text;
      if (text === undefined) throw new Error(`${name} returned no text`);
      return text;
    };
    try {
      await new Promise<void>((resolve) => wsProxy.listen(wsProxyPort, "127.0.0.1", resolve));
      for (let i = 0; i < 80; i++) { if (await isReachable(`nats://127.0.0.1:${wsTcpPort}`)) break; await sleep(50); }
      await wsAgent.start();
      await Promise.all([wsClient.connect(wsClientTransport), wsServer.connect(wsServerTransport)]);
      check("a real WebSocket MCP session starts ready before the socket fault", JSON.parse(await wsTool("cotal_connection_status")).state === "ready");
      refuseWs = true;
      for (const socket of wsSockets) socket.destroy();
      const terminal = await until(() => !wsAgent.connected && !!wsAgent.connectionIssue?.startsWith("mesh connection closed"), 30_000);
      const wsIssue = JSON.parse(await wsTool("cotal_connection_status")).connectionIssue as string | undefined;
      check("a REAL WebSocket terminal close keeps a nonempty native error reason", terminal && typeof wsIssue === "string" && /^mesh connection closed: \S/.test(wsIssue), wsIssue);
      const failedWsReconnect = await wsTool("cotal_reconnect");
      check("a REAL failed WebSocket reconnect keeps a nonempty native error reason", /^Reconnect failed: \S/.test(failedWsReconnect) && !/^Reconnect failed: \./.test(failedWsReconnect), failedWsReconnect);
      refuseWs = false;
      const wsRecovered = await until(() => wsAgent.connected && wsAgent.transportConnected, 45_000);
      check("the WebSocket reason change preserves automatic recovery and clears the issue", wsRecovered && !("connectionIssue" in JSON.parse(await wsTool("cotal_connection_status"))));
    } finally {
      refuseWs = false;
      for (const socket of wsSockets) socket.destroy();
      await wsClient.close().catch(() => {});
      await wsServer.close().catch(() => {});
      await wsAgent.stop().catch(() => {});
      for (const socket of wsSockets) socket.destroy();
      await new Promise<void>((resolve) => wsProxy.close(() => resolve()));
      wsBroker.kill("SIGTERM");
      await awaitExit(wsBroker);
      releaseWs();
    }
  }

  // JetStream can fail while core NATS continues answering. Exercise an actual broker reload,
  // not a replaced KV put, and read the registered MCP route that connectors expose.
  const jsPort = await pickFreePort();
  const jsServers = `nats://127.0.0.1:${jsPort}`;
  assertEphemeralBroker(jsServers);
  const jsConfig = join(dir, "js-health.conf");
  const writeJsConfig = (enabled: boolean): void => writeFileSync(jsConfig,
    `host: 127.0.0.1\nport: ${jsPort}\n${enabled ? `jetstream { store_dir: "${join(dir, "js-health")}" }` : "jetstream: disabled"}\n`);
  writeJsConfig(true);
  jsBroker = startBroker(jsConfig);
  releases.push(teardownOnSignal(jsBroker, dir));
  for (let i = 0; i < 80; i++) { if (await isReachable(jsServers)) break; await sleep(50); }
  const jsCfg = { ...cfg, servers: jsServers, space: `js-health-${jsPort}`, name: "js-health-agent", subscribe: ["publish-timeout"], allowSubscribe: ["publish-timeout"], allowPublish: ["publish-timeout"] };
  jsAgent = new MeshAgent(jsCfg);
  await jsAgent.start();
  await jsAgent.waitUntilConnected();
  jsServer = new McpServer({ name: "js-health", version: "0.0.0" });
  registerCotalTools(jsServer, jsAgent, jsCfg, "smoke");
  const [jsClientTransport, jsServerTransport] = InMemoryTransport.createLinkedPair();
  jsClient = new Client({ name: "js-health-client", version: "0.0.0" });
  await Promise.all([jsClient.connect(jsClientTransport), jsServer.connect(jsServerTransport)]);
  const tool = async (name: string): Promise<{ text: string; isError?: boolean }> => {
    const reply = await jsClient!.callTool({ name, arguments: {} });
    const content = reply.content as Array<{ type: string; text?: string }>;
    const text = content.find((part) => part.type === "text")?.text;
    if (text === undefined) throw new Error(`${name} returned no text`);
    return { text, isError: reply.isError === true };
  };
  const jsStatus = async (): Promise<Record<string, unknown>> => JSON.parse((await tool("cotal_connection_status")).text);
  const healthyJs = await jsStatus();
  check("a live JetStream-enabled MCP session starts ready", healthyJs.state === "ready", healthyJs);

  writeJsConfig(false);
  jsBroker.kill("SIGHUP");
  const refusedJs = await until(() => (jsAgent!.presenceWriteFailure?.consecutiveFailures ?? 0) >= 2, 15_000);
  const coreConnection = await connect({ servers: jsServers });
  try {
    await coreConnection.flush();
    check("core NATS still answers after the owned broker disables JetStream", refusedJs && jsAgent.transportConnected, jsAgent.presenceWriteFailure);
  } finally { await coreConnection.close(); }
  const failedJs = await jsStatus();
  const degradedInbox = await tool("cotal_inbox");
  check("a REAL presence-degraded inbox identifies its local-only view", degradedInbox.text.includes("Mesh connection is not ready (degraded)") && degradedInbox.text.includes("empty buffer does not mean no new mesh messages"), degradedInbox);
  check(
    "repeated REAL JetStream write failures report degraded despite bound and live transport",
    failedJs.state === "degraded" && failedJs.connected === true && failedJs.transportConnected === true,
    failedJs,
  );
  check(
    "the degraded MCP status names the current presence bucket and broker refusal",
    typeof failedJs.connectionIssue === "string" &&
      failedJs.connectionIssue.includes(`cotal_presence_${jsCfg.space}`) &&
      failedJs.connectionIssue.includes("jetstream is not enabled"),
    failedJs,
  );
  const refusedReconnect = await tool("cotal_reconnect");
  check(
    "reconnect while JetStream remains unavailable does not claim success",
    refusedReconnect.isError === true && refusedReconnect.text.startsWith("Reconnect failed: ") &&
      !refusedReconnect.text.includes("Reconnected ✓") && (await jsStatus()).state !== "ready",
    refusedReconnect,
  );

  // The refused reconnect above leaves the endpoint's own rebuild loop running. Its attempt can be
  // waiting out a JetStream request the reload swallowed, and a reconnect made meanwhile joins that
  // attempt and fails with its timeout. Wait for JetStream to answer on a separate connection, then
  // for no rebuild to be in flight. A loop asleep in its backoff is fine: the reconnect cuts it short.
  writeJsConfig(true);
  jsBroker.kill("SIGHUP");
  const sighupAt = Date.now();
  const jsEp = jsAgent.ep as unknown as { lifecycle: { rebuildPromise?: Promise<void> } };
  const probeStreams = [dmStream(jsCfg.space), `KV_${channelBucket(jsCfg.space)}`];
  let jsServing = false;
  const probe = await connect({ servers: jsServers });
  try {
    while (!jsServing && Date.now() - sighupAt < 20_000) {
      try {
        const jsm = await jetstreamManager(probe, { timeout: 1_500 });
        for (const stream of probeStreams) await jsm.streams.info(stream);
        jsServing = true;
      } catch { await sleep(100); }
    }
  } finally { await probe.close(); }
  const servedAfterMs = jsServing ? Date.now() - sighupAt : undefined;
  const noRebuildInFlight = await until(() => jsEp.lifecycle.rebuildPromise === undefined, 20_000);
  const quietAfterMs = Date.now() - sighupAt;
  const before = await jsStatus();
  const edges: boolean[] = [];
  const onEdge = (event: { connected: boolean }): void => { edges.push(event.connected); };
  jsAgent.on("connection", onEdge);
  const reconnectAt = Date.now();
  const restoredReconnect = await tool("cotal_reconnect");
  const reconnectMs = Date.now() - reconnectAt;
  jsAgent.off("connection", onEdge);
  const restoredJs = await jsStatus();
  const dropped = edges.indexOf(false);
  check(
    "a successful REAL rebind clears the write failure and restores ready",
    jsServing && noRebuildInFlight &&
      restoredReconnect.isError !== true && restoredJs.state === "ready" &&
      !("connectionIssue" in restoredJs) && !("presenceWriteFailure" in restoredJs) &&
      dropped >= 0 && edges.indexOf(true, dropped) > dropped,
    { restoredReconnect, restoredJs, before, edges, servedAfterMs, quietAfterMs, reconnectMs, sinceSighupMs: Date.now() - sighupAt, jsServing, noRebuildInFlight },
  );
  const fresh = new MeshAgent({ ...jsCfg, name: "not-started" });
  const freshServer = new McpServer({ name: "unbound-inbox", version: "0.0.0" });
  registerCotalTools(freshServer, fresh, jsCfg, "smoke");
  const [freshCt, freshSt] = InMemoryTransport.createLinkedPair();
  const freshClient = new Client({ name: "unbound-inbox", version: "0.0.0" });
  await Promise.all([freshClient.connect(freshCt), freshServer.connect(freshSt)]);
  try {
    const reply = await freshClient.callTool({ name: "cotal_inbox", arguments: {} });
    check("an unbound inbox does not present its empty buffer as a live mesh read", JSON.stringify(reply).includes("Mesh connection is not ready (disconnected)"), reply);
  } finally { await freshClient.close(); await freshServer.close(); await fresh.stop(); }


  // A real accepted put with its acknowledgement withheld, not a rejected put stub.
  // Only this owned TCP proxy drops downstream bytes, and no endpoint timing changes.
  const ackPort = await pickFreePort();
  const ackSpace = `ack-loss-${ackPort}`;
  let holdAck = false;
  const ackSockets: Socket[] = [];
  const ackProxy = createServer((client) => {
    const upstream = netConnect(port, "127.0.0.1");
    ackSockets.push(client, upstream);
    client.on("error", () => {}); upstream.on("error", () => {});
    client.pipe(upstream);
    upstream.on("data", (bytes) => { if (!holdAck) client.write(bytes); });
    client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
  });
  await new Promise<void>((resolve) => ackProxy.listen(ackPort, "127.0.0.1", resolve));
  const ackCfg = { ...cfg, space: ackSpace, servers: `nats://127.0.0.1:${ackPort}`, name: "ack-loss-agent" };
  const ackAgent = new MeshAgent(ackCfg);
  const observer = new MeshAgent({ ...cfg, space: ackSpace, name: "ack-loss-observer" });
  const ackServer = new McpServer({ name: "ack-loss", version: "0.0.0" });
  registerCotalTools(ackServer, ackAgent, ackCfg, "smoke");
  const [ackCt, ackSt] = InMemoryTransport.createLinkedPair();
  const ackClient = new Client({ name: "ack-loss", version: "0.0.0" });
  try {
    await ackAgent.start(); await observer.start();
    await Promise.all([ackClient.connect(ackCt), ackServer.connect(ackSt)]);
    await ackAgent.setActivity("healthy control");
    check("ack-loss fixture starts with a successfully stored presence control", (await observer.readRoster()).roster.some((p) => p.card.name === "ack-loss-agent" && p.activity === "healthy control"));
    holdAck = true;
    const marker = `accepted-${ackPort}`;
    const pending = ackClient.callTool({ name: "cotal_status", arguments: { activity: marker } });
    const accepted = await (async () => {
      for (let i = 0; i < 30; i++) {
        if ((await observer.readRoster()).roster.some((p) => p.card.name === "ack-loss-agent" && p.activity === marker)) return true;
        await sleep(50);
      }
      return false;
    })();
    const reply = await pending;
    holdAck = false;
    check("an accepted status whose REAL acknowledgement times out reports outcome unknown", accepted && reply.isError === true && JSON.stringify(reply).includes("presence write outcome is unknown") && JSON.stringify(reply).includes("Read the roster before retrying"), reply);
    await ackAgent.setActivity("recovery control");
    check("ack-loss fixture can store presence again after the proxy releases replies", (await observer.readRoster()).roster.some((p) => p.card.name === "ack-loss-agent" && p.activity === "recovery control"));

    // Drop the sender's roster response and first publish acknowledgement. Bob receives while
    // replies are dropped; the second same-id publish can be acknowledged once replies resume.
    const dmMarker = `ack-lost-dm-${ackPort}`;
    await ackAgent.readRoster();
    const auditNc = await connect({ servers });
    const dmInfo = async () => (await jetstreamManager(auditNc)).streams.info(dmStream(ackSpace));
    const before = await dmInfo().finally(() => auditNc.close());
    check("the DM duplicate window covers the entire bounded retry", before.config.duplicate_window === 120_000_000_000);
    holdAck = true;
    const sending = ackClient.callTool({ name: "cotal_dm", arguments: { to: observer.ep.card.name, text: dmMarker } });
    const arrived = await until(() => observer.inboxSnapshot(8).items.some((item) => item.text === dmMarker), 7_000);
    holdAck = false;
    const dmReply = await sending;
    const dmResult = JSON.stringify(dmReply);
    const copies = observer.inboxSnapshot(8).items.filter((item) => item.text === dmMarker);
    const storedNc = await connect({ servers });
    const after = await (await jetstreamManager(storedNc)).streams.info(dmStream(ackSpace)).finally(() => storedNc.close());
    check("a DM already delivered during reply loss resolves as sent with a duplicate acknowledgement",
      arrived && dmReply.isError !== true && dmResult.includes("duplicate publication") && copies.length === 1 && dmResult.includes(copies[0]!.id),
      { arrived, copies: copies.length, reply: dmResult });
    check("the retry stores exactly one DM in JetStream", after.state.last_seq === before.state.last_seq + 1);
  } finally {
    holdAck = false;
    await ackAgent.stop(); await observer.stop(); await ackClient.close(); await ackServer.close();
    for (const socket of ackSockets) socket.destroy();
    await new Promise<void>((resolve) => ackProxy.close(() => resolve()));
  }

  // After JetStream disable/re-enable, nats-server 2.12.1 can delete an existing stream
  // but reply 404. Restart only this owned broker so the publish-fault cells do not
  // depend on that reload artifact. The same MCP session must rebind ready first.
  jsBroker.kill("SIGTERM");
  await awaitExit(jsBroker);
  if (jsBroker.exitCode !== 0) throw new Error("the owned reload broker did not stop cleanly");
  jsBroker = startBroker(jsConfig);
  releases.push(teardownOnSignal(jsBroker, dir));
  for (let i = 0; i < 80; i++) { if (await isReachable(jsServers)) break; await sleep(50); }
  const publishRebind = await tool("cotal_reconnect");
  const publishReady = await jsStatus();
  if (publishRebind.isError || publishReady.state !== "ready") {
    throw new Error(`the owned publish fixture did not rebind ready: ${JSON.stringify({ publishRebind, publishReady })}`);
  }

  // A native stream fault leaves presence healthy. A missing PubAck cannot prove non-delivery:
  // the real DM below times out while its exact message remains readable from the broker.
  await setupSpaceStreams({ servers: jsServers, space: jsCfg.space });
  const publishConnection = await connect({ servers: jsServers });
  try {
    const manager = await jetstreamManager(publishConnection);
    const dmName = dmStream(jsCfg.space);
    const principal = parsePrincipalKey(jsAgent.ep.card.id);
    if (!principal) throw new Error("the live agent has no principal");
    const dmSubject = unicastSubject(jsCfg.space, principal.owner, principal.actor, principal.owner, principal.actor);
    const invoke = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const reply = await jsClient!.callTool({ name, arguments: args });
      const text = (reply.content as Array<{ type: string; text?: string }>).find((part) => part.type === "text")?.text;
      if (text === undefined) throw new Error(`${name} returned no text`);
      return text;
    };
    const dmText = "owned-puback-timeout";
    const healthySend = await invoke("cotal_send", { channel: "publish-timeout", text: "owned-publish-control" });
    check(
      "the channel publish control succeeds before its stream is removed",
      healthySend.startsWith("Posted to #publish-timeout"), healthySend,
    );
    await manager.streams.update(dmName, { no_ack: true });
    let dmError: Error | undefined;
    try { await jsAgent.ep.unicastAttributed(jsAgent.ep.card.id, dmText); }
    catch (error) { if (error instanceof Error) dmError = error; else throw error; }
    const stored = await manager.streams.getMessage(dmName, { last_by_subj: dmSubject });
    if (stored === null) throw new Error("the timed-out DM was not stored by the owned broker");
    check(
      "a REAL DM with no acknowledgement reports unconfirmed delivery and the stored message ID",
      dmError?.message.includes(JSON.stringify(dmSubject)) === true &&
        dmError.message.includes("Delivery is not confirmed") && dmError.cause instanceof AggregateError &&
        dmError.cause.errors.length === 2 && dmError.message.includes(`message_id: ${stored.json<{ id: string }>().id}`) &&
        stored.json<{ parts: Array<{ text?: string }> }>().parts[0]?.text === dmText,
      { error: dmError?.message, cause: (dmError?.cause as Error | undefined)?.name, stored: stored.seq },
    );
    await manager.streams.update(dmName, { no_ack: false });
    const acked = await jsAgent.ep.unicastAttributed(jsAgent.ep.card.id, "owned-puback-recovery");
    check("the same REAL DM path returns its storage ack after PubAck recovery", acked.ack.seq > stored.seq, acked.ack);

    const chatName = chatStream(jsCfg.space);
    await manager.streams.delete(chatName);
    const channel = "publish-timeout";
    const subject = chatSubject(jsCfg.space, principal.owner, principal.actor, channel);
    const refusedSend = await invoke("cotal_send", { channel, text: "owned-missing-chat" });
    check(
      "a REAL channel publish timeout names its subject through the registered MCP route",
      refusedSend.includes(JSON.stringify(subject)) && refusedSend.includes("The send outcome is unknown") &&
        !refusedSend.includes("was not sent"),
      refusedSend,
    );
    const afterPublishFailure = await jsStatus();
    check(
      "a publish-only fault does not invent a presence or transport failure",
      afterPublishFailure.state === "ready" && afterPublishFailure.transportConnected === true &&
        !("presenceWriteFailure" in afterPublishFailure),
      afterPublishFailure,
    );
    const recoveredPublish = await tool("cotal_reconnect");
    const recoveredSend = await invoke("cotal_send", { channel, text: "owned-recreated-chat" });
    check(
      "recreating the missing stream restores the same REAL channel publish path",
      recoveredPublish.isError !== true && recoveredSend.startsWith(`Posted to #${channel}`),
      { recoveredPublish, recoveredSend },
    );
  } finally { await publishConnection.close(); }
  // Run irreversible sealing only after publish-timeout recovery cells on this broker.
  // The bucket is owned by this fixture and never reused after sealing.
  const sealedNc = await connect({ servers: jsServers });
  const sealedJsm = await jetstreamManager(sealedNc);
  const sealedInfo = await sealedJsm.streams.info(`KV_cotal_presence_${jsCfg.space}`);
  const sealedConfig = { ...sealedInfo.config, sealed: true };
  await sealedJsm.streams.update(sealedInfo.config.name, sealedConfig);
  const refused = new MeshAgent({ ...jsCfg, name: "first-write-refused" });
  const refusedStart = refused.start().catch(() => {});
  const refusedServer = new McpServer({ name: "refused-presence", version: "0.0.0" });
  registerCotalTools(refusedServer, refused, jsCfg, "smoke");
  const [refusedCt, refusedSt] = InMemoryTransport.createLinkedPair();
  const refusedClient = new Client({ name: "refused-presence", version: "0.0.0" });
  await Promise.all([refusedClient.connect(refusedCt), refusedServer.connect(refusedSt)]);
  try {
    check("first-write fixture observes the REAL presence registration refusal", await until(() => refused.connectionIssue?.includes("presence registration failed") === true), refused.connectionIssue);
    for (const [name, args] of [
      ["cotal_send", { channel: "publish-timeout", text: "refused" }],
      ["cotal_dm", { to: "js-health-agent", text: "refused" }],
    ] as const) {
      const reply = await refusedClient.callTool({ name, arguments: args });
      const text = JSON.stringify(reply);
      check(`${name} names the recorded first presence write refusal rather than broker-start advice`, reply.isError === true && text.includes("presence registration failed") && text.includes(`cotal_presence_${jsCfg.space}`) && text.includes("sealed stream") && !text.includes("cotal up"), reply);
    }
  } finally {
    await refused.stop(); await refusedStart;
    await refusedClient.close(); await refusedServer.close(); await sealedNc.close();
  }

  // #7408: after a long outage the endpoint sleeps out a rebuild backoff that grows to a minute, and a
  // send made once the broker was back waited for an attempt nobody had scheduled, then failed with
  // the last attempt's "connection refused". Real broker, real terminal close and real failed
  // rebuilds; only the wait for the fourth failure reads private state.
  const boPort = await pickFreePort();
  const boServers = `nats://127.0.0.1:${boPort}`;
  assertEphemeralBroker(boServers);
  const boConfig = join(dir, "backoff.conf");
  writeFileSync(boConfig, `port: ${boPort}\njetstream { store_dir: "${join(dir, "backoff-js")}" }\n`);
  boBroker = startBroker(boConfig);
  releases.push(teardownOnSignal(boBroker, dir));
  for (let i = 0; i < 80; i++) { if (await isReachable(boServers)) break; await sleep(50); }
  const boCfg: AgentConfig = { ...cfg, space: `transport-backoff-${boPort}`, name: "backoff-agent", servers: boServers };
  await setupSpaceStreams({ servers: boServers, space: boCfg.space });
  backoffAgent = new MeshAgent(boCfg);
  await backoffAgent.start(100);
  const boEp = backoffAgent.ep as unknown as {
    conn: { nc?: { close(): Promise<void>; isClosed(): boolean } };
    reconnection: { retryAttempt: number }; lifecycle: { reestablishing: boolean; rebuildPromise?: Promise<void> };
  };
  boBroker.kill("SIGKILL");
  await awaitExit(boBroker);
  const reconnectingNc = boEp.conn.nc;
  await until(() => !backoffAgent!.transportConnected);
  backoffAgent.ep.retryNow();
  check(
    "retryNow leaves a link nats.js is still reconnecting alone",
    reconnectingNc !== undefined && boEp.conn.nc === reconnectingNc && !reconnectingNc.isClosed() && !boEp.lifecycle.reestablishing,
    { same: boEp.conn.nc === reconnectingNc, reestablishing: boEp.lifecycle.reestablishing },
  );
  // nats.js would retry for about 20 s before giving up. Closing the real connection is the same
  // terminal close, so the endpoint's own rebuild loop starts now.
  await reconnectingNc!.close();
  // After four failed rebuilds the loop sleeps 12 to 24 s, longer than the send's 10 s wait.
  const backedOff = await until(() => boEp.reconnection.retryAttempt >= 4 && boEp.lifecycle.reestablishing && !boEp.lifecycle.rebuildPromise, 40_000);
  boBroker = startBroker(boConfig);
  releases.push(teardownOnSignal(boBroker, dir));
  for (let i = 0; i < 80; i++) { if (await isReachable(boServers)) break; await sleep(50); }
  const sentAt = Date.now();
  const sent = await backoffAgent.send("after the outage", "lab").then(() => "sent", (e: Error) => e.message);
  const took = Date.now() - sentAt;
  check(
    "a send made while the endpoint sleeps out a long rebuild backoff reconnects and goes out at once",
    backedOff && sent === "sent" && took < 5_000,
    { backedOff, sent, took, retryAttempt: boEp.reconnection.retryAttempt },
  );

  // nats-server 2.16 puts the domain and the account in front of an acknowledgement subject, and Cotal's
  // credentials allow the shorter form. This broker refuses the longer one in the same way.
  const longPort = await pickFreePort();
  const longServers = `nats://127.0.0.1:${longPort}`;
  assertEphemeralBroker(longServers);
  const longConfig = join(dir, "acks.conf");
  writeFileSync(longConfig, `port: ${longPort}\njetstream { store_dir: "${join(dir, "acks-js")}" }\nno_auth_user: lab\n` +
    `authorization { users: [{ user: lab, password: lab, permissions: { subscribe: ">", publish: { allow: ">", deny: ["$JS.ACK.*.*.*.*.*.*.*.*.>", "$JS.ACK.OTHER.>"] } } }] }\n`);
  let longBroker = startBroker(longConfig);
  releases.push(teardownOnSignal(longBroker, dir));
  for (let i = 0; i < 80; i++) { if (await isReachable(longServers)) break; await sleep(50); }
  const longCfg: AgentConfig = { ...cfg, space: `transport-acks-${longPort}`, name: "ack-agent", servers: longServers };
  const longAgent = new MeshAgent(longCfg);
  try {
    await setupSpaceStreams({ servers: longServers, space: longCfg.space });
    await longAgent.start(100);
    await longAgent.waitUntilConnected();
    const refusals: string[] = [];
    longAgent.ep.on("error", (error: Error) => { refusals.push(error.message); });
    const { nc } = (longAgent.ep as unknown as { conn: { nc: { publish(subject: string): void } } }).conn;
    nc.publish("$JS.ACK.OTHER.reader.1.7.7.1.0");
    check(
      "another refused acknowledgement is an ordinary permission error and leaves the session ready",
      await until(() => refusals.some((line) => line.includes("$JS.ACK.OTHER"))) && longAgent.connectionState === "ready" && longAgent.connectionIssue === undefined,
      { refusals, state: longAgent.connectionState, issue: longAgent.connectionIssue },
    );
    for (const seq of [7, 8, 9]) nc.publish(`$JS.ACK._.ACCOUNT.CHAT_lab.reader.1.${seq}.${seq}.1.0`);
    nc.publish("$JS.ACK.OTHER.reader.1.8.8.1.0");
    const line = "add `feature_flags { js_ack_fc_v2: false }` to its configuration";
    check(
      "a broker that refuses the longer acknowledgements degrades the session and names the line to add, once",
      await until(() => refusals.filter((entry) => entry.includes("$JS.ACK.OTHER")).length === 2) && longAgent.connectionState === "degraded" &&
        longAgent.connectionIssue?.includes(line) === true && refusals.filter((entry) => entry.includes(line)).length === 1,
      { refusals, state: longAgent.connectionState, issue: longAgent.connectionIssue },
    );
    longBroker.kill("SIGKILL");
    await awaitExit(longBroker);
    await until(() => !longAgent.transportConnected);
    longBroker = startBroker(longConfig);
    releases.push(teardownOnSignal(longBroker, dir));
    check(
      "the session is ready again once its connection came back",
      await until(() => longAgent.transportConnected && longAgent.connectionState === "ready", 30_000) && longAgent.connectionIssue === undefined,
      { state: longAgent.connectionState, issue: longAgent.connectionIssue },
    );
  } finally {
    await longAgent.stop().catch(() => {});
    longBroker.kill("SIGKILL");
    await awaitExit(longBroker);
  }
} finally {
  await jsClient?.close().catch(() => {});
  await jsServer?.close().catch(() => {});
  await jsAgent?.stop().catch(() => {});
  if (jsBroker) { jsBroker.kill("SIGKILL"); await awaitExit(jsBroker); }
  await backoffAgent?.stop().catch(() => {});
  if (boBroker) { boBroker.kill("SIGKILL"); await awaitExit(boBroker); }
  await orderingAgent?.stop().catch(() => {});
  await blocker2Agent?.stop().catch(() => {});
  await blockerAgent?.stop().catch(() => {});
  await overlapAgent?.stop().catch(() => {});
  await inflightAgent?.stop().catch(() => {});
  await lateAgent?.stop().catch(() => {});
  await staleAgent?.stop().catch(() => {});
  await rebuildAgent?.stop().catch(() => {});
  await agent.stop().catch(() => {});
  broker.kill("SIGKILL");
  await awaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  for (const release of releases) release();
}

const EXPECTED_CELLS = 60;
const ran = pass + fail;
console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
console.log(`SUITE COMPLETE: ${ran} cells`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE: ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exitCode = 1;
} else process.exitCode = fail === 0 ? 0 : 1;
