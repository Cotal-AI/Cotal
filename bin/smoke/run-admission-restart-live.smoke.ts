/**
 * REAL Manager and REAL JWT broker: stop after hosted run admission but before the journal's
 * first activation, then compare the store and served replies with an already activated run.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Connector, EndpointReply, IssuedCaller, ResolvedService, RunListRow, RunStatusView, RunSubmissionView, SpaceAuth } from "@cotal-ai/core";
import { emitSentinel, killAndAwaitExit, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";

const [, , mode, childSpace, childServers, childRoot] = process.argv;
const fixtureHome = mode === "--manager-child" ? process.env.COTAL_HOME : undefined;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
if (fixtureHome !== undefined) process.env.COTAL_HOME = fixtureHome;

const endpoint = "manager";
const source = 'await checkpoint("hold", "Hold before starting the helper");\nawait spawn("restart-helper", { events: false });\n';
const input = { source, file: "admission-restart.cotal.js" };
const commands = ["run-start", "run-start-keyed", "run-submission-status", "run-status", "run-ps", "run-resume"];
const missingId = `run-${"0".repeat(32)}`;
const repeatRefusal = "an earlier epoch of this manager accepted this submission, and it is not started again; run-submission-status reads it";
const unknownStart = "an earlier epoch of this manager accepted the submission; it is not known whether its run started or can still start";
const callerDeadlineMs = 12_000;
const core = await import("@cotal-ai/core");
const { connect } = await import("@nats-io/transport-node");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
type Connection = Awaited<ReturnType<typeof connect>>;
type Call = (command: string, args?: Record<string, unknown>, opts?: { id?: string; deadlineMs?: number }) => Promise<EndpointReply>;

/** Forward complete NATS frames. Discard an armed journal publish before it can reach the broker. */
async function activationRelay(server: string, space: string) {
  const sockets = new Set<Socket>();
  const journalPrefix = `${core.spacePrefix(space)}.wfj.`;
  const inventorySubject = `$JS.API.DIRECT.GET.KV_${core.recordsBucket(space)}`;
  let cut: ((runId: string) => void) | undefined;
  let blockedJournal: string | undefined;
  let inventoryRequests = 0;
  let spawnRequests = 0;
  const relay = createServer(client => {
    const upstream = connectSocket(Number(new URL(server).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    let pending = Buffer.alloc(0);
    client.on("data", (bytes: Buffer) => {
      pending = Buffer.concat([pending, bytes]);
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const [verb, subject = "", ...args] = pending.subarray(0, end).toString().split(" ");
        const publish = verb === "PUB" || verb === "HPUB";
        const length = end + 2 + (publish ? Number(args.at(-1)) + 2 : 0);
        if (pending.length < length) return;
        const frame = pending.subarray(0, length);
        pending = pending.subarray(length);
        if (publish) {
          if (subject === blockedJournal) continue;
          if (subject === inventorySubject) inventoryRequests++;
          const parsed = core.parseEpSubject(subject);
          if (parsed?.plane === "request" && parsed.command === "spawn") spawnRequests++;
          if (cut && subject.startsWith(journalPrefix)) {
            blockedJournal = subject;
            cut(subject.slice(journalPrefix.length));
            cut = undefined;
            continue;
          }
        }
        upstream.write(frame);
      }
    });
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  assert.ok(address && typeof address !== "string");
  const retireConnections = () => {
    // Close only this relay's connections, after the Manager using them has exited.
    for (const socket of sockets) socket.destroy();
    cut = undefined;
    blockedJournal = undefined;
  };
  return {
    servers: `nats://127.0.0.1:${address.port}`,
    arm: () => {
      assert.ok(cut === undefined && blockedJournal === undefined);
      return new Promise<string>(resolve => { cut = resolve; });
    },
    retireConnections,
    inventoryRequests: () => inventoryRequests,
    spawnRequests: () => spawnRequests,
    close: async () => {
      retireConnections();
      await new Promise<void>((resolve, reject) => relay.close(error => error ? reject(error) : resolve()));
    },
  };
}

async function runManager(space: string, servers: string, root: string): Promise<void> {
  const { Manager } = await import("@cotal-ai/manager");
  await import("@cotal-ai/runtime");
  const probe: Connector = {
    kind: "connector", name: "run-restart-probe", requires: ["node"], eventChannel: core.eventChannel,
    buildLaunch: () => {
      appendFileSync(join(root, "helper-launches"), "launch\n");
      return { command: process.execPath, args: ["-e", 'require("node:fs").appendFileSync(process.argv[1], "start\\n")', join(root, "helper-starts")], env: {} };
    },
  };
  core.registry.register(probe);
  let instanceId: string | undefined;
  const manager = new Manager({ space, servers, runtime: "pty", workspaceRoot: root, consolePort: 0,
    onServiceIdentity: identity => { instanceId = identity.instanceId; } });
  const disconnected = once(process, "disconnect");
  try {
    await manager.start();
    assert.ok(instanceId);
    process.send?.(instanceId);
    await disconnected;
  } finally {
    try { await manager.stop({ withAgents: true }); }
    catch (error) {
      console.error(error);
      process.exit(1);
    }
  }
  // The shipped Manager command exits when stop completes instead of waiting for the event loop.
  process.exit(0);
}

async function within<T>(task: Promise<T>, ms: number, label: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([task, delay(ms, undefined, { signal: timer.signal, ref: false }).then(() => { throw new Error(label); })]);
  } finally { timer.abort(); }
}

function startManager(space: string, servers: string, root: string, home: string) {
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(import.meta.url), "--manager-child", space, servers, root], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, COTAL_HOME: home,
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state") },
    stdio: ["ignore", "inherit", "pipe", "ipc"],
  });
  const release = teardownOnSignal(child);
  const stderr = child.stderr;
  if (stderr === null) {
    release();
    throw new Error("Manager child has no stderr pipe for boot diagnostics");
  }
  let diagnostics = "";
  stderr.setEncoding("utf8");
  stderr.on("data", (text: string) => {
    diagnostics += text;
    process.stderr.write(text);
  });
  // Node sends no "close" for a child whose IPC channel the parent disconnected, so wait for the exit and the end of its stderr.
  const exited = Promise.all([once(child, "exit"), once(stderr, "end")]).then(([exit]) => exit);
  const ready = within(Promise.race([
    once(child, "message").then(([id]) => { assert.equal(typeof id, "string"); return id as string; }),
    exited.then(([code, signal]) => { throw new Error(`Manager exited before readiness: ${code ?? signal}`); }),
  ]), 45_000, "Manager readiness timed out");
  return { child, ready, exited, release, assertScan: () => {
    assert.doesNotMatch(diagnostics, /workflow-run boot reconcile failed:/, "boot inventory must complete without error");
  } };
}

async function stopManager(processOwner: ReturnType<typeof startManager>, hard = false): Promise<void> {
  const { child, exited, release, assertScan } = processOwner;
  try {
    if (hard) await killAndAwaitExit(child, "SIGKILL");
    else if (child.connected) child.disconnect();
    const [code, signal] = await within(exited, 15_000, "Manager did not exit");
    if (hard) assert.equal(signal, "SIGKILL", "the Manager must die inside the cut");
    else assert.equal(code, 0, `final Manager exited via ${signal}`);
    assertScan();
  } finally {
    if (child.exitCode === null && child.signalCode === null) await killAndAwaitExit(child, "SIGKILL");
    if (child.exitCode !== null || child.signalCode !== null) release();
  }
}

function dial(servers: string, creds: string): Promise<Connection> {
  return connect({ servers, ...core.standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
}

async function issuedCaller(space: string, servers: string, auth: SpaceAuth, instanceId: string) {
  const identity = core.newIdentity();
  const uid = core.mintLifecycleUid();
  const issued = { generation: core.mintGeneration(Math.floor(Date.now() / 1000) + 3600), acceptedToken: core.mintAcceptedToken() };
  const caller: IssuedCaller = { owner: core.DEV_OWNER, actor: identity.id, uid, generation: issued.generation };
  const endpointCapabilities = core.instanceOnlyManagerCapabilities(
    ["describe", ...commands].map(command => ({ endpoint, command })), instanceId);
  const creds = await core.withIssuerSession({ servers, space, auth, tls: false }, session =>
    core.mintCreds(auth, identity, "agent", { lifecycleUid: uid, capabilities: ["run", "role:worker"], endpointCapabilities, issued, expiresInSeconds: 600,
      issuance: { mode: "issue", store: session.store, accepted: session.accepted, sources: [] } }));
  return { caller, nc: await dial(servers, creds) };
}

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = performance.now() + 15_000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    assert.ok(performance.now() < deadline, label);
    await delay(50);
  }
}

async function bind(space: string, nc: Connection, caller: IssuedCaller, instanceId: string) {
  const service: ResolvedService = await core.resolveService(nc, space, endpoint, caller, { instanceId, commands, deadlineMs: 10_000 });
  assert.equal(service.pinnedInstanceId, instanceId);
  const call: Call = async (command, args, opts) => (await core.invokeCommand(nc, space, service, command, args, {
    deadlineMs: 10_000, ...opts,
  })).reply;
  await until(async () => {
    const reply = await call("run-resume", { runId: missingId });
    if (reply.error?.code === "unavailable" && /still (taking back|booting its workflow-run host)/.test(reply.error.message)) return undefined;
    assert.equal(reply.error?.code, "not-found", JSON.stringify(reply));
    return true;
  }, "boot take-back did not finish");
  return { call, epoch: service.responder.epoch };
}

async function records(space: string, servers: string, auth: SpaceAuth, runId: string, caller: IssuedCaller, instanceId: string) {
  const takeoverId = core.newTakeoverId();
  const nc = await dial(servers, await core.mintCreds(auth, core.newIdentity(), "run-operator", {
    runOperator: { endpoint, runId, takeoverId },
  }));
  try {
    const jsm = await jetstreamManager(nc);
    const view = await core.readRunAdmission(jsm, space, endpoint, runId);
    assert.deepEqual(view.admission.caller, caller);
    assert.equal(view.admission.instanceId, instanceId);
    assert.equal(view.admission.provenance.kind, "issued");
    assert.equal(view.revoked, undefined);
    const keys = [endpoint, runId];
    const [spec, status, program, replay] = await Promise.all([
      core.readRecordLeader(jsm, space, core.recordSpecKey(core.RECORD_KINDS.run, keys)),
      core.readRecordLeader(jsm, space, core.recordStatusKey(core.RECORD_KINDS.run, keys)),
      core.readRecordLeader(jsm, space, core.recordAtomicKey(core.RECORD_KINDS.program, keys)),
      core.replayRunJournal(jetstream(nc), jsm, space, runId, takeoverId),
    ]);
    return { spec, status, program, journalEntries: replay.records.length };
  } finally { await nc.close(); }
}

async function submission(space: string, servers: string, auth: SpaceAuth, runId: string, caller: IssuedCaller, id: string) {
  const nc = await dial(servers, await core.mintCreds(auth, core.newIdentity(), "run-operator", {
    runOperator: { endpoint, runId, takeoverId: core.newTakeoverId() },
  }));
  try {
    const jsm = await jetstreamManager(nc);
    const stored = await core.readSubmissionRecord(jsm, space, core.runSubmissionKey(endpoint, caller, id));
    assert.ok(stored, "keyed start must have bound the original submission");
    const latestAdmission = await core.readSubmissionRecord(jsm, space, "admission.v1.manager.*");
    assert.ok(latestAdmission, "the latest admission must be readable");
    assert.equal(core.admissionSnapshot(latestAdmission.value).runId, runId);
    return { revision: stored.revision, binding: core.runSubmissionSnapshot(stored.value), admissionRevision: latestAdmission.revision };
  } finally { await nc.close(); }
}

async function cutStart(call: Call, command: "run-start" | "run-start-keyed", relay: Awaited<ReturnType<typeof activationRelay>>,
  assertStoredCut: (runId: string) => Promise<void>, stop: () => Promise<void>, id?: string): Promise<string> {
  const intercepted = relay.arm();
  const answer = call(command, input, { id, deadlineMs: callerDeadlineMs }).then(
    reply => ({ reply, error: undefined }), (error: unknown) => ({ reply: undefined, error }),
  );
  const runId = await within(Promise.race([intercepted, answer.then(result => {
    throw new Error(`${command} settled before the cut: ${JSON.stringify(result.reply ?? result.error)}`);
  })]), callerDeadlineMs, `${command}: first activation did not reach the relay`);
  assert.match(runId, /^run-[a-f0-9]{32}$/);
  await assertStoredCut(runId);
  await stop();
  const { reply, error } = await answer;
  assert.equal(reply, undefined, "the caller received no responder envelope or run ID");
  assert.ok(error instanceof core.EpEnvelopeError);
  assert.equal(error.code, "deadline-exceeded");
  assert.equal(error.outcome, "unknown");
  return runId;
}

async function unlisted(call: Call, runId: string): Promise<void> {
  const status = await call("run-status", { runId });
  assert.equal(status.error?.code, "not-found", JSON.stringify(status));
  const list = await call("run-ps", { endpoint });
  assert.equal(list.ok, true, JSON.stringify(list));
  assert.ok(!(list.data as RunListRow[]).some(row => row.runId === runId));
  const resume = await call("run-resume", { runId });
  assert.equal(resume.error?.code, "not-found", JSON.stringify(resume));
}

async function parked(call: Call, runId: string, epoch: number): Promise<RunStatusView> {
  return until(async () => {
    const reply = await call("run-status", { runId });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const view = reply.data as RunStatusView;
    assert.equal(view.status?.state, "running");
    assert.ok(view.status);
    if (view.status.epoch !== epoch || !view.journal.some(row => row.kind === "step" && row.step === "/checkpoint:hold#0"
      && row.state === "pending" && row.asks === "Hold before starting the helper"))
      return undefined;
    return view;
  }, `run did not park in epoch ${epoch}`);
}

async function control(call: Call, restart: () => Promise<Call>): Promise<void> {
  const id = core.mintLifecycleUid();
  const start = await call("run-start-keyed", input, { id, deadlineMs: callerDeadlineMs });
  assert.equal(start.ok, true, JSON.stringify(start));
  const { runId } = start.data as { runId: string };
  const first = await parked(call, runId, 1);
  const successor = await restart();
  const after = await parked(successor, runId, 2);
  const read = await successor("run-submission-status", { submissionId: id });
  const { state, runId: bound, reason } = read.data as RunSubmissionView;
  assert.deepEqual({ state, bound, reason }, { state: "activated", bound: runId, reason: undefined }, JSON.stringify(read));
  const activations = after.journal.filter(row => row.kind === "activation");
  assert.deepEqual(first.journal.filter(row => row.kind === "activation").map(row => row.epoch), [1]);
  assert.deepEqual(activations.map(row => row.epoch), [1, 2]);
  assert.equal(first.status?.fencingToken, 1);
  assert.equal(after.status?.fencingToken, 2);
  assert.equal(new Set(activations.map(row => row.holder)).size, 2);
  assert.ok(!after.journal.some(row => row.kind === "step" && row.effect === "spawn"));
  console.log("RUN_ADMISSION_RESTART control tookBack=true status=running epochs=1,2 fences=1,2 pending=checkpoint read=activated");
}

function agentActivity(root: string, relay: Awaited<ReturnType<typeof activationRelay>>): void {
  const count = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").trimEnd().split("\n").length : 0;
  const activity = { requests: relay.spawnRequests(), launches: count("helper-launches"), starts: count("helper-starts") };
  assert.deepEqual(activity, { requests: 0, launches: 0, starts: 0 });
  console.log("RUN_ADMISSION_RESTART agents spawnRequests=0 launches=0 starts=0");
}

async function cells(root: string, home: string, space: string, servers: string, auth: SpaceAuth,
  relay: Awaited<ReturnType<typeof activationRelay>>): Promise<void> {
  let manager = startManager(space, relay.servers, root, home);
  let nc: Connection | undefined;
  const hardStop = async () => {
    await stopManager(manager, true);
    relay.retireConnections();
  };
  try {
    const instanceId = await manager.ready;
    const client = await issuedCaller(space, servers, auth, instanceId);
    nc = client.nc;
    const { caller } = client;
    let current = await bind(space, nc, caller, instanceId);
    const restart = async () => {
      const previousEpoch = current.epoch;
      const previousInventoryRequests = relay.inventoryRequests();
      manager = startManager(space, relay.servers, root, home);
      assert.equal(await manager.ready, instanceId);
      current = await bind(space, client.nc, caller, instanceId);
      assert.ok(current.epoch > previousEpoch, "restart must use a later Manager process epoch");
      assert.ok(relay.inventoryRequests() > previousInventoryRequests, "successor must read the boot inventory");
      manager.assertScan();
      return current.call;
    };
    const admissionOnly = async (runId: string) => {
      assert.deepEqual(await records(space, servers, auth, runId, caller, instanceId),
        { spec: undefined, status: undefined, program: undefined, journalEntries: 0 });
    };

    const plain = await cutStart(current.call, "run-start", relay, admissionOnly, hardStop);
    await admissionOnly(plain);
    console.log("RUN_ADMISSION_RESTART cut code=deadline-exceeded outcome=unknown receipt=none admission=present spec=absent status=absent program=absent journal=0");

    const successor = await restart();
    await admissionOnly(plain);
    await unlisted(successor, plain);
    await admissionOnly(plain);
    console.log("RUN_ADMISSION_RESTART boot tookBack=false admission=present status=not-found list=absent resume=not-found journal=0");

    const id = core.mintLifecycleUid(), bindingEpoch = current.epoch;
    const keyed = await cutStart(successor, "run-start-keyed", relay, admissionOnly, hardStop, id);
    await admissionOnly(keyed);
    const before = await submission(space, servers, auth, keyed, caller, id);
    assert.equal(before.binding.runId, keyed);
    assert.equal(before.binding.instanceId, instanceId);
    assert.equal(before.binding.processEpoch, bindingEpoch);
    const afterKeyed = await restart();
    const repeat = await afterKeyed("run-start-keyed", input, { id, deadlineMs: callerDeadlineMs });
    const read = await afterKeyed("run-submission-status", { submissionId: id });
    assert.equal(repeat.ok, false, JSON.stringify(repeat));
    assert.equal(repeat.error?.code, "failed-precondition", JSON.stringify(repeat));
    assert.equal(repeat.error?.message, repeatRefusal);
    const { fingerprint, callbackDeadline } = before.binding;
    assert.deepEqual(read.data, { submissionId: id, state: "admitted", runId: keyed, fingerprint, callbackDeadline, instanceId,
      processEpoch: current.epoch, reason: unknownStart }, JSON.stringify(read));
    assert.deepEqual(await submission(space, servers, auth, keyed, caller, id), before);
    await admissionOnly(keyed);
    console.log("RUN_ADMISSION_RESTART keyed first=deadline-exceeded/unknown admission=present binding=unchanged repeat=failed-precondition read=admitted reason=not-known journal=0");

    await control(afterKeyed, async () => { await hardStop(); return restart(); });
    await admissionOnly(plain);
    await admissionOnly(keyed);
    agentActivity(root, relay);
    await stopManager(manager);
  } finally {
    try { if (manager.child.exitCode === null && manager.child.signalCode === null) await stopManager(manager); }
    finally { await nc?.close(); }
  }
}

async function suite(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cotal-run-admission-restart-"));
  const root = join(dir, "workspace"), home = join(dir, "home");
  process.env.COTAL_HOME = home;
  const release = teardownPathOnSignal(dir);
  type Broker = import("../../implementations/manager/smoke/_boot-broker.js").Broker;
  type Delivery = import("../../implementations/manager/smoke/_boot-delivery.js").DeliveryDaemon;
  let broker: Broker | undefined;
  let delivery: Delivery | undefined;
  let relay: Awaited<ReturnType<typeof activationRelay>> | undefined;
  try {
    const [{ bootBroker }, { bootDeliveryDaemon }, workspace] = await Promise.all([
      import("../../implementations/manager/smoke/_boot-broker.js"),
      import("../../implementations/manager/smoke/_boot-delivery.js"),
      import("@cotal-ai/workspace"),
    ]);
    const space = `admission-restart-${core.mintLifecycleUid().slice(0, 8)}`;
    const auth = await core.createSpaceAuth(space);
    broker = await bootBroker(auth);
    const { servers } = broker;
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    mkdirSync(home);
    writeFileSync(join(root, ".cotal", "agents", "restart-helper.md"),
      "---\nname: restart-helper\nrole: worker\nagent: run-restart-probe\ncapabilities: []\n---\n");
    workspace.saveSpaceAuth(workspace.authDir(root), auth);
    await core.setupSpaceStreams({ servers, space, creds: await core.mintCreds(auth, core.newIdentity(), "provisioner") });
    workspace.recordMesh({ space, server: servers, root, mode: "auth", ts: new Date().toISOString() });
    delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: workspace.workspaceSecretStore(root).identity });
    relay = await activationRelay(servers, space);
    await cells(root, home, space, servers, auth, relay);
  } finally {
    const closed = await Promise.allSettled([relay?.close(), delivery?.stop()]);
    await broker?.stop();
    rmSync(dir, { recursive: true, force: true });
    release();
    for (const result of closed) if (result.status === "rejected") throw result.reason;
  }
  emitSentinel({ passed: 5, failed: 0 });
}

if (mode === "--manager-child") {
  assert.ok(childSpace && childServers && childRoot && fixtureHome && process.send);
  await runManager(childSpace, childServers, childRoot);
} else await suite();
