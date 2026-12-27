import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  DEV_OWNER, chatSubject, chatSubjectPrefix, createSpaceAuth, credsClaims, discardLaunchArtifacts,
  eventChannel, invokeCommand, mintCreds, newIdentity, registry, resolveService, setupSpaceStreams,
  standaloneConnectOpts, type Connector, type EpVerbTarget, type LaunchOpts, type Runtime, type RuntimeProvider,
} from "@cotal-ai/core";
import { controlEndpoint, launchEnv } from "@cotal-ai/connector-core";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { createSuite, makeSeatRoot, skipSuite } from "@cotal-ai/smoke-kit";
import { mintControlInstrument } from "../../../packages/workspace/src/connect.js";
import { askManager } from "../../../packages/workspace/src/control/manager.js";
import { Manager } from "../src/manager.js";
import { MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("work closure in this fixture uses Linux process birth records");

const { check, finish, passed, failed } = createSuite();
const root = realpathSync(makeSeatRoot("wake-settings-"));
process.env.COTAL_HOME = join(root, "home");
const project = join(root, "project");
mkdirSync(project, { recursive: true });
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
writeFileSync(join(root, ".cotal", "agents", "fixture.md"), "---\nname: fixture\ncapabilities: [spawn]\n---\nStay available.\n");
const space = `wake-${randomUUID().slice(0, 8)}`;
const connectorName = "settings-fixture";
const runtimeName = "settings-runtime";
const sourceSession = "source-conversation";
const prompt = "Initial prompt";
const firstCommand = { target: "command", name: "init" } as const;
const model = "chosen-model";
const variant = "high";
const modes = { fast: true };
const subscribe = ["follow"];
const joinChannels = ["added"];
const allowSubscribe = [...subscribe, ...joinChannels, "read-only"];
const allowPublish = ["post-only"];
const callerAcl = { allowSubscribe, allowPublish };
const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(root), auth);

const launches: LaunchOpts[] = [];
const artifacts: string[] = [];
const spawned: string[] = [];
const corePath = join(import.meta.dirname, "../../../packages/core/dist/index.js");
const connectorCorePath = join(import.meta.dirname, "../../../extensions/connector-core/dist/index.js");
const child = `
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { CotalEndpoint } = await import(pathToFileURL(process.env.SMOKE_CORE).href);
const { startControlServer } = await import(pathToFileURL(process.env.SMOKE_CONNECTOR_CORE).href);
const { space, servers, creds, lifecycleUid, acceptedToken, id, name, channels, allowSubscribe, control, sessionId, statePath, transcriptPath, busy, observations } = JSON.parse(process.env.SMOKE_SEAT);
const endpoint = new CotalEndpoint({ space, servers, creds: readFileSync(creds, "utf8"), lifecycleUid, acceptedToken,
  channels, allowSubscribe, registerPresence: true, watchPresence: false, card: { id, name, kind: "agent" } });
endpoint.on("error", (error) => console.error(error));
await endpoint.start();
writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "running" }));
writeFileSync(observations + "/" + process.pid + ".json", JSON.stringify({ channels: endpoint.channels, cwd: process.cwd() }));
const server = startControlServer({}, control, async () => ({}), {
  fatalBind: true,
  onSession: () => sessionId,
  onQuiesce: () => busy ? { ok: false, reason: "busy" } : { ok: true, sessionId, sessionFile: transcriptPath },
  onUnquiesce: () => ({ ok: true }),
});
process.once("SIGTERM", () => { server.close(); void endpoint.stop().finally(() => process.exit(0)); });
`;
const childArgs = ["--input-type=module", "-e", child];
const connector: Connector = {
  kind: "connector", name: connectorName, requires: ["node"], eventChannel,
  supportsModelVariant: true, supportsModes: true, supportsAskPermissions: true, supportsReasoningEvents: true,
  supportsSleep: true, supportsSessionContinuation: true, supportsSessionReopen: true,
  supportsResume: true, supportsPrompt: true,
  commands: { targets: ["command"], list: async () => ({ supported: true, commands: [firstCommand] }) },
  listModels: async () => ({ models: [
    { id: "default-model", isDefault: true },
    { id: model, variants: [{ name: "low" }, { name: variant }], defaultVariant: "low", modes: [{ id: "fast", label: "Fast", kind: "toggle", default: false }] },
  ] }),
  buildLaunch(opts) {
    const { folderWriterGap: _folderWriterGap, ...recorded } = opts;
    launches.push(structuredClone(recorded));
    const { space, servers, creds, lifecycleUid, acceptedToken, id, name } = opts;
    const control = controlEndpoint(space, name, artifacts);
    const statePath = join(root, `${lifecycleUid}.json`);
    const sessionId = opts.reopenSession ?? opts.continueSession ?? randomUUID();
    const transcriptPath = join(root, `${sessionId}.jsonl`);
    writeFileSync(transcriptPath, "{\"type\":\"session\"}\n", { flag: "a", mode: 0o600 });
    const seat = { space, servers, creds, lifecycleUid, acceptedToken, id, name, channels: opts.subscribe, allowSubscribe: opts.allowSubscribe,
      control, sessionId, statePath, transcriptPath, busy: name !== "ordinary", observations: root };
    return { command: process.execPath, args: childArgs, control, sessionStatePath: statePath,
      env: { ...launchEnv(), SMOKE_CORE: corePath, SMOKE_CONNECTOR_CORE: connectorCorePath, SMOKE_SEAT: JSON.stringify(seat) } };
  },
};

const provider: RuntimeProvider = { kind: "runtime", name: runtimeName, available: () => true, create: () => {
  const pty = new LegacyPtyRuntime({ DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "missing-bus")}` });
  const runtime: Runtime = {
    kind: runtimeName,
    streamsTerminal: pty.streamsTerminal,
    sleepPolicy: pty.sleepPolicy,
    spawn(name, spec, cwd) {
      const handle = pty.spawn(name, spec, cwd);
      spawned.push(name);
      return Object.assign(handle, { kind: runtimeName });
    },
  };
  return runtime;
} };
registry.register(connector, provider);

type Row = { name: string; id: string; lifecycleUid: string; model?: string; variant?: string; cwd?: string;
  mode: string; status: string; pid?: number; stopped?: { reason: string }; resume?: { source: string } };
const inspectedSettings = ({ name, id, lifecycleUid, model, variant, cwd, mode, resume }: Row) =>
  ({ name, id, lifecycleUid, model, variant, cwd, mode, source: resume?.source });
const launchSettings = ({ name, id, lifecycleUid, model, variant, modes, askPermissions, reasoningEvents, cwd,
  subscribe, allowSubscribe, allowPublish, autoName, capabilities }: LaunchOpts) =>
  ({ name, id, lifecycleUid, model, variant, modes, askPermissions, reasoningEvents, cwd, subscribe, allowSubscribe,
    allowPublish, autoName, capabilities });

function channelAccess(opts: LaunchOpts) {
  assert.ok(opts.creds);
  const { nats } = credsClaims(readFileSync(opts.creds, "utf8"));
  const prefix = chatSubjectPrefix(space);
  return {
    read: (nats?.sub?.allow ?? []).filter((subject) => subject.startsWith(prefix)).sort(),
    post: (nats?.pub?.allow ?? []).filter((subject) => subject.startsWith(prefix)).sort(),
    deny: { read: nats?.sub?.deny ?? [], post: nats?.pub?.deny ?? [] },
  };
}

const broker = await bootBroker(auth);
const manager = new Manager({ space, servers: broker.servers, workspaceRoot: root, runtime: "pty" });
const connections: NatsConnection[] = [];
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;

async function openCaller() {
  const instanceId = manager["managerInstanceId"];
  const { creds, epCaller } = await mintControlInstrument({ server: broker.servers, space, auth, tlsRequired: false }, "admin", instanceId);
  const nc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds, tls: false }) });
  connections.push(nc);
  const service = await resolveService(nc, space, MANAGER_ENDPOINT, epCaller, { instanceId, commands: ["inspect", "ps", "sleep", "wake"] });
  const ask = (args: Record<string, unknown>) => askManager({ versionSkew: (detail) => detail, roster: async () => [] }, space, broker.servers,
    "start", args, { creds, epCaller, tls: false }, "owner", 30_000, { instanceId });
  return {
    ask,
    call: async (command: "inspect" | "ps" | "sleep" | "wake", args: Record<string, unknown> | undefined, target?: EpVerbTarget) =>
      (await invokeCommand(nc, space, service, command, args, { ...(target ? { target } : {}), deadlineMs: 30_000 })).reply,
  };
}

type Caller = Awaited<ReturnType<typeof openCaller>>;
async function inspect(caller: Caller, name: string): Promise<Row> {
  const reply = await caller.call("inspect", { name });
  assert.ok(reply.ok, JSON.stringify(reply));
  return reply.data as Row;
}

async function start(caller: Caller, name: string, kickoff: { prompt: string } | { firstCommand: typeof firstCommand }, runtime = runtimeName) {
  const reply = await caller.ask({ name: "fixture", identity: name, agent: connectorName, model, variant, modes,
    askPermissions: true, reasoningEvents: true, cwd: project, runtime, subscribe, join: joinChannels, callerAcl,
    autoName: true, resume: sourceSession, ...kickoff });
  assert.ok(reply.ok, JSON.stringify(reply));
  const row = await inspect(caller, name);
  const launch = launches.findLast((opts) => opts.name === name);
  assert.ok(launch);
  const target: EpVerbTarget = { mode: "any", owner: DEV_OWNER, actor: row.id, lifecycleUid: row.lifecycleUid };
  return { row, launch, target };
}

function observations(row: Row): unknown {
  assert.ok(row.pid);
  return JSON.parse(readFileSync(join(root, `${row.pid}.json`), "utf8"));
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function wakeTogether(first: Caller, second: Caller, target: EpVerbTarget) {
  const releaseSpawn = latch();
  const atSpawn = latch();
  const bothAtManager = latch();
  const runtime = manager["runtimeFor"](runtimeName);
  const spawn = runtime.spawn;
  runtime.spawn = async (...args) => {
    atSpawn.release();
    await releaseSpawn.promise;
    return spawn.apply(runtime, args);
  };
  const wake = manager.wake;
  let arrived = 0;
  manager.wake = (...args) => {
    const result = wake.apply(manager, args);
    if (++arrived === 2) bothAtManager.release();
    return result;
  };
  const replies = Promise.all([first.call("wake", {}, target), second.call("wake", {}, target)]);
  try {
    const reached = await Promise.race([
      Promise.all([atSpawn.promise, bothAtManager.promise]).then(() => true),
      replies.then(() => false),
      delay(10_000, false, { ref: false }),
    ]);
    check("both wake requests enter the Manager before the process starts", reached);
  } finally {
    releaseSpawn.release();
    runtime.spawn = spawn;
    manager.wake = wake;
  }
  return replies;
}

async function checkWakeSettings(caller: Caller, other: Caller, now: boolean) {
  const name = now ? "forced" : "ordinary";
  const { row, launch, target } = await start(caller, name, now ? { firstCommand } : { prompt });
  const joined = [...subscribe, ...joinChannels];
  const publish = [...allowPublish, eventChannel({ owner: DEV_OWNER, actor: row.id })];
  const expected = { name, id: row.id, lifecycleUid: row.lifecycleUid, model, variant, modes, askPermissions: true,
    reasoningEvents: true, cwd: project, subscribe: joined, allowSubscribe, allowPublish: publish, autoName: true, capabilities: ["spawn"] };
  check(`${name}: initial launch uses the requested settings`, isDeepStrictEqual(launchSettings(launch), expected), launchSettings(launch));
  check(`${name}: initial launch receives its kickoff and fork source`, launch.resume === sourceSession &&
    (now ? (launch.firstCommand?.target === firstCommand.target && launch.firstCommand.name === firstCommand.name) : launch.prompt === prompt));
  const access = channelAccess(launch);
  check(`${name}: caller ACL grants only the expected reads and posts`,
    isDeepStrictEqual(access.read, allowSubscribe.map((channel) => chatSubject(space, "*", "*", channel)).sort()) &&
    isDeepStrictEqual(access.post, publish.map((channel) => chatSubject(space, DEV_OWNER, row.id, channel)).sort()), access);
  check(`${name}: inspect and the running process confirm the chosen runtime, directory, and joins`,
    row.status === "running" && row.mode === runtimeName && row.cwd === project && row.resume?.source === sourceSession &&
    isDeepStrictEqual(observations(row), { channels: joined, cwd: project }), inspectedSettings(row));

  if (now) {
    const busy = await caller.call("sleep", {}, target);
    check("ordinary sleep refuses the busy execution", !busy.ok && busy.error?.code === "failed-precondition" && /busy/.test(busy.error.message), busy);
  }
  // A rename on the mesh changes the name shown, and the row keeps the launch name.
  manager["seatStopComponent"]["noteShownName"](manager["agents"].get(name)!, `${name}-shown`);
  const slept = await caller.call("sleep", now ? { now: true } : {}, target);
  assert.ok(slept.ok, JSON.stringify(slept));
  const asleep = await inspect(caller, name);
  const shown = await inspect(caller, `${name}-shown`);
  check(`${name}: a sleeping agent is found by the name it shows`, shown.status === "asleep" && shown.lifecycleUid === asleep.lifecycleUid, shown);
  check(`${name}: inspect reports the same sleeping lifecycle with the correct stop marker`,
    asleep.status === "asleep" && (now ? asleep.stopped?.reason === "requested" : asleep.stopped === undefined) &&
    isDeepStrictEqual(inspectedSettings(asleep), inspectedSettings(row)), asleep);
  const entry = manager["sleepComponent"].asleepEntry(name);
  const saved = entry?.record.sleep.sessionId;
  assert.ok(saved);
  if (now) {
    assert.ok(entry?.record.priorProcesses?.boot && entry.record.priorProcesses.host);
    // Exercise the real boot-proof path without rebooting the test host.
    let earlierBoot = randomUUID();
    while (earlierBoot === entry.record.priorProcesses.boot?.toLowerCase()) earlierBoot = randomUUID();
    entry.record = { ...entry.record, priorProcesses: { ...entry.record.priorProcesses, boot: earlierBoot } };
  }

  const before = spawned.length;
  if (!now) await delay(1);
  const replies = now ? [await caller.call("wake", {}, target)] : await wakeTogether(caller, other, target);
  const receipts = replies.map((reply) => {
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.data as { lifecycleUid: string; conversation: string; asleepForMs: number };
  });
  check(`${name}: wake returns the same lifecycle and conversation`, receipts.every((receipt) =>
    receipt.lifecycleUid === row.lifecycleUid && receipt.conversation === "same"), receipts);
  if (!now) check("concurrent wake starts one process and acknowledges the already-awake lifecycle", spawned.length === before + 1 &&
    receipts.filter(({ asleepForMs }) => asleepForMs === 0).length === 1, receipts);

  const next = launches.findLast((opts) => opts.name === name);
  assert.ok(next && next !== launch);
  const awake = await inspect(caller, name);
  check(`${name}: wake preserves launch settings, and names nothing again`,
    isDeepStrictEqual(launchSettings(next), { ...expected, autoName: undefined }), launchSettings(next));
  check(`${name}: wake does not reissue the kickoff or fork`, next.prompt === undefined && next.firstCommand === undefined && next.resume === undefined);
  check(`${name}: wake targets the recorded conversation`, next.reopenSession === saved && next.continueSession === undefined);
  check(`${name}: the restarted process keeps the same channels and access`,
    isDeepStrictEqual(observations(awake), observations(row)) && isDeepStrictEqual(channelAccess(next), access));
  check(`${name}: inspect reports the same settings on a different running process`, awake.status === "running" &&
    awake.pid !== row.pid && awake.stopped === undefined && isDeepStrictEqual(inspectedSettings(awake), inspectedSettings(row)), awake);
}

async function checkProofRefusal(caller: Caller) {
  const name = "unproved";
  const { target } = await start(caller, name, { prompt });
  const slept = await caller.call("sleep", { now: true }, target);
  assert.ok(slept.ok, JSON.stringify(slept));
  const entry = manager["sleepComponent"].asleepEntry(name);
  const saved = entry?.record.sleep.sessionId;
  assert.ok(saved);
  assert.ok(entry?.record.priorProcesses);
  assert.equal(entry.record.priorProcesses.workReference, undefined);
  const before = launches.length;
  const reply = await caller.call("wake", {}, target);
  const wire = JSON.stringify(reply);
  check("wake refuses missing local work proof before launch and leaves the lifecycle asleep",
    !reply.ok && reply.error?.code === "failed-precondition" && reply.error.outcome === "not-executed" &&
    reply.error.message.includes("no work record") &&
     reply.error.message.includes("a later boot of the same computer could not be verified") && launches.length === before &&
    (await inspect(caller, name)).status === "asleep", reply);
  check("the public refusal contains no conversation ID", !wire.includes(saved) && !wire.includes("sessionId"));
}

async function checkHeldWakeRows(caller: Caller) {
  const name = "held-wake";
  const { target } = await start(caller, name, { prompt });
  assert.ok((await caller.call("sleep", { now: true }, target)).ok);
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.stopped && entry.record.priorProcesses?.boot);
  entry.record = { ...entry.record, priorProcesses: { ...entry.record.priorProcesses, boot: randomUUID() } };
  const runtime = manager["runtimeFor"](runtimeName);
  const spawn = runtime.spawn;
  const reached = latch();
  const allow = latch();
  runtime.spawn = async (...args) => {
    reached.release();
    await allow.promise;
    return spawn.apply(runtime, args);
  };
  const wake = caller.call("wake", {}, target);
  try {
    await Promise.race([reached.promise, wake.then((reply) => { throw new Error(JSON.stringify(reply)); })]);
    const inspected = await inspect(caller, name);
    const ps = await caller.call("ps", undefined);
    const listed = ps.ok && (ps.data as Row[]).find((row) => row.name === name);
    check("inspect and ps render a held wake without an asleep-only stopped marker",
      inspected.status === "waking" && !Object.hasOwn(inspected, "stopped") && !!listed &&
      listed.status === "waking" && !Object.hasOwn(listed, "stopped"), { inspected, ps });
  } finally {
    runtime.spawn = spawn;
    allow.release();
    await wake;
  }
}

try {
  await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();
  const first = await openCaller();
  const second = await openCaller();
  await checkWakeSettings(first, second, false);
  await checkWakeSettings(first, second, true);
  await checkProofRefusal(first);
  await checkHeldWakeRows(first);
} catch (error) {
  check("all scenarios completed", false, error instanceof Error ? error.stack : error);
} finally {
  try { await manager.stop({ withAgents: true }); }
  finally {
    for (const nc of connections) await nc.close();
    await delivery?.stop();
    await broker.stop();
    discardLaunchArtifacts(artifacts);
    rmSync(root, { recursive: true, force: true });
  }
}
check("every settings assertion ran", passed() + failed() === 30, { passed: passed(), failed: failed() });
finish();
