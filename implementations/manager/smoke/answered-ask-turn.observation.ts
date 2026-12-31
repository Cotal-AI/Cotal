/**
 * Observation only: after an agent answers an ask, report how long the Manager waits before it
 * serves the following turn to the same seat. This prints timings and makes no acceptance claim.
 *
 * Run after a repository build:
 *   pnpm exec tsx implementations/manager/smoke/answered-ask-turn.observation.ts
 */
import { spawn as spawnProcess, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connector, EpCaller, LaunchOpts, LaunchSpec } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "cotal-answered-ask-observation-home-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = home;

const {
  DEV_OWNER,
  eventChannel,
  invokeCommand,
  newTakeoverId,
  openRecordsBucket,
  probeConnect,
  registry,
  replayRunJournal,
  resolveService,
  setupSpaceStreams,
} = await import("@cotal-ai/core");
const { connect } = await import("@nats-io/transport-node");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
const { Manager } = await import("../src/manager.js");
const { TurnRelay } = await import("../src/turn-relay.js");
const { EpfSettleWatcher, MeshHandler, resolveCheckpoint, startRun } = await import("@cotal-ai/runtime");
const { launchEnv } = await import("@cotal-ai/connector-core");

interface JournalEntryView {
  kind: string;
  state: string;
  requestId?: string;
  external?: Record<string, unknown>;
}

const SPACE = "answeredaskobservation";
const CALLER: EpCaller = { owner: DEV_OWNER, actor: "answered_ask_observer", uid: "o".repeat(26) };
const ASK_DEADLINE = "20s";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let settleCalls = 0;
let settleMatched: boolean | undefined;
const settleAnsweredAsk = TurnRelay.prototype.settleAnsweredAsk;
TurnRelay.prototype.settleAnsweredAsk = async function (...args): Promise<boolean> {
  settleCalls += 1;
  settleMatched = await settleAnsweredAsk.apply(this, args);
  return settleMatched;
};

async function waitUntil<T>(read: () => Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= until) throw new Error(`timed out waiting for ${label}`);
    await wait(100);
  }
}

const children: ChildProcess[] = [];
const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-answered-ask-observation-ws-"));
const store = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}answered-ask-observation-js-`));
let manager: InstanceType<typeof Manager> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined;

const coreDist = join(import.meta.dirname, "..", "..", "..", "packages", "core", "dist", "index.js");
const seatProgram = [
  "const{pathToFileURL}=require('node:url');const{readFileSync}=require('node:fs');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,creds:process.env.COTAL_CREDS?readFileSync(process.env.COTAL_CREDS,'utf8'):undefined,lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1<<30);});",
].join("");

function seatEnv(options: LaunchOpts, server: string): Record<string, string> {
  return {
    ...launchEnv(),
    CORE_DIST: coreDist,
    COTAL_SPACE: options.space,
    COTAL_SERVERS: String(options.servers ?? server),
    COTAL_ID: options.id ?? "",
    COTAL_LIFECYCLE_UID: options.lifecycleUid ?? "",
    COTAL_NAME: options.name,
    ...(options.creds !== undefined ? { COTAL_CREDS: options.creds } : {}),
  };
}

async function journalEntries(
  js: ReturnType<typeof jetstream>,
  jsm: Awaited<ReturnType<typeof jetstreamManager>>,
  runId: string,
): Promise<JournalEntryView[]> {
  const replay = await replayRunJournal(js, jsm, SPACE, runId, newTakeoverId());
  return replay.records
    .map((row) => row.record)
    .filter((row) => row.kind === "step")
    .map((row) => (row as { entry: JournalEntryView }).entry);
}

async function observe(): Promise<void> {
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const broker = spawnProcess("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", store], { stdio: "ignore" });
  teardownOnSignal(broker, store);
  children.push(broker);
  await waitUntil(async () => (await probeConnect(server, { timeoutMs: 400 })).ok ? true : undefined, 10_000, "the broker");

  mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(workspaceRoot, ".cotal", "agents", "observer.md"), "---\nname: observer\nrole: worker\nagent: observation-seat\n---\n");
  const connector: Connector = {
    kind: "connector",
    name: "observation-seat",
    requires: ["node"],
    eventChannel,
    buildLaunch: (options): LaunchSpec => ({ command: process.execPath, args: ["-e", seatProgram], env: seatEnv(options, server) }),
  };
  registry.register(connector);

  await setupSpaceStreams({ servers: server, space: SPACE });
  manager = new Manager({ space: SPACE, servers: server, runtime: "pty", workspaceRoot });
  await manager.start();
  nc = await connect({ servers: server, maxReconnectAttempts: 0 });
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const kv = await openRecordsBucket(nc, SPACE);
  const runId = "answered-ask-turn-observation";
  const handler = new MeshHandler(
    nc, kv, js, jsm,
    { space: SPACE, endpoint: "manager", runId, caller: CALLER, instanceId: "i".repeat(26), epoch: 1,
      holder: { id: "observation", lifecycleUid: "u_answered_ask_observation" }, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(jsm, SPACE, 3_000),
    () => Date.now(),
  );
  const source = `const seat = await spawn("observer");\nconst answer = await ask(seat, { name: "size", schema: { estimate: "number" }, deadline: "${ASK_DEADLINE}" });\nconst next = await turn(seat, { name: "after-answer", deadline: "1m" });\nlog("observed", answer.estimate, next.status);`;
  const run = startRun(js, jsm, {
    space: SPACE, endpoint: "manager", kv, runId,
    lease: { holder: "observation", epoch: 1, fencingToken: 1, takeoverId: newTakeoverId() },
    source, handler,
  });

  const ask = await waitUntil(async () => (await journalEntries(js, jsm, runId))
    .find((entry) => entry.kind === "ask" && entry.state === "pending" && typeof entry.external?.askToken === "string"),
  30_000, "the ask relay");
  const spawn = await waitUntil(async () => (await journalEntries(js, jsm, runId))
    .find((entry) => entry.kind === "spawn" && entry.external !== undefined), 10_000, "the seat acceptance");
  const floor = spawn.external as { owner: string; actor: string; uid: string };
  const seatCaller: EpCaller = { owner: floor.owner, actor: floor.actor, uid: floor.uid };
  const service = await resolveService(nc, SPACE, "manager", seatCaller);

  const pulledAsk = await waitUntil(async () => {
    const reply = await invokeCommand(nc!, SPACE, service, "turn-pending", undefined, { target: { mode: "self" }, deadlineMs: 5_000 });
    return ((reply.reply.data as { turns?: Array<{ goalId: string; payload: string }> } | undefined)?.turns ?? [])
      .find((turn) => turn.goalId === ask.external?.askToken);
  }, 10_000, "the ask at the seat");
  const payload = JSON.parse(pulledAsk.payload) as { step: string };
  await resolveCheckpoint({ kv, js, jsm, space: SPACE, endpoint: "manager" }, {
    runId, stepKey: payload.step, by: "observer", value: { estimate: 7 }, now: Date.now(),
  });
  const answerAcceptedAt = Date.now();
  console.log(`answer accepted: ${new Date(answerAcceptedAt).toISOString()}`);
  console.log(`manager settle point: entered=${settleCalls > 0} matched=${settleMatched ?? "not-entered"}`);

  const next = await waitUntil(async () => (await journalEntries(js, jsm, runId))
    .find((entry) => entry.kind === "turn" && entry.state === "pending" && typeof entry.external?.goalId === "string"),
  10_000, "the following turn acceptance");
  const nextGoalId = String(next.external?.goalId);
  await waitUntil(async () => {
    const reply = await invokeCommand(nc!, SPACE, service, "turn-pending", undefined, { target: { mode: "self" }, deadlineMs: 5_000 });
    return ((reply.reply.data as { turns?: Array<{ goalId: string }> } | undefined)?.turns ?? [])
      .some((turn) => turn.goalId === nextGoalId) ? true : undefined;
  }, 45_000, "the following turn at the seat");
  const nextServedAt = Date.now();
  console.log(`next turn served: ${new Date(nextServedAt).toISOString()}`);
  console.log(`gap ms: ${nextServedAt - answerAcceptedAt}`);

  await invokeCommand(nc, SPACE, service, "turn-yield", { goalId: nextGoalId, status: "done" }, { target: { mode: "self" }, deadlineMs: 10_000 });
  const outcome = await run;
  console.log(`run outcome: ${outcome.status}`);
}

try {
  await observe();
} catch (error) {
  process.exitCode = 1;
  console.log(`observation error: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await nc?.drain().catch(() => nc?.close());
  await manager?.stop({ withAgents: true }).catch(() => {});
  for (const child of children) {
    try { child.kill("SIGKILL"); } catch { /* already stopped */ }
  }
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  console.log("observation finished");
}
