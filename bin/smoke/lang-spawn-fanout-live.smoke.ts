/**
 * cotal-lang `fanOut` of `spawn` against the REAL manager, with a stand-in agent that joins presence.
 *
 *   a  a fanOut of eight spawns of one saved persona starts eight seats, each under its own name.
 *   b  a fanOut whose sibling branch fails leaves no seat of the cancelled spawn running, and the
 *      host log names it.
 *   c  control: a fanOut of two spawns that completes releases both seats.
 *   d  control: a run the host releases keeps its seat.
 *   e  a run that fails keeps the seat a fork may share (onFork: "adopt").
 *   f  a seat whose release cannot be confirmed is named in the host log, and the run still ends failed.
 *   g  a run that completes keeps the seat a race loser spawned with onFork: "adopt".
 *
 * Output is fixed labels and counts only. A cell whose setup did not hold prints NOT REACHED and is
 * counted apart from failed.
 *
 * Throwaway everything: own open nats-server on a free port, scratch COTAL_HOME + workspace root.
 * Needs nats-server + node on PATH. Run: pnpm smoke:lang-spawn-fanout-live
 */
import { spawn as spawnProc, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const home = mkdtempSync(join(tmpdir(), "cotal-langfan-home-"));
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;

const { connect } = await import("@nats-io/transport-node");
const { jetstream, jetstreamManager } = await import("@nats-io/jetstream");
const {
  probeConnect, registry, DEV_OWNER, openRecordsBucket, eventChannel,
  timerWriterContext, timerWriterConsumerConfig, timerWriterDurable, armCheckpointTimer,
  eptReqStreamName, replayRunJournal, newTakeoverId, resolveService, invokeCommand,
  setupSpaceStreams,
} = await import("@cotal-ai/core");
type LaunchOptsT = import("@cotal-ai/core").LaunchOpts;
type LaunchSpecT = import("@cotal-ai/core").LaunchSpec;
type ConnectorT = import("@cotal-ai/core").Connector;
type EpCallerT = import("@cotal-ai/core").EpCaller;
interface JournalEntryT { kind: string; state: string; status?: string; result?: unknown; external?: Record<string, unknown> }
const { recordMesh } = await import("@cotal-ai/workspace");
const { Manager } = await import("@cotal-ai/manager");
const { MeshHandler, EpfSettleWatcher, startRun, PauseToken } = await import("@cotal-ai/runtime");
const { launchEnv } = await import("@cotal-ai/connector-core");

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0, notReached = 0;
type Verdict = { kind: "pass" } | { kind: "fail"; counts: string } | { kind: "not-reached" };
const report = (label: string, v: Verdict) => {
  if (v.kind === "pass") { pass++; console.log(`CELL ${label}: PASS`); }
  else if (v.kind === "fail") { fail++; console.log(`CELL ${label}: FAIL ${v.counts}`); }
  else { notReached++; console.log(`CELL ${label}: NOT REACHED`); }
};

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = "langfan";
const CALLER: EpCallerT = { owner: DEV_OWNER, actor: "wf_langfan", uid: "c".repeat(26) };
const kids: ChildProcess[] = [];

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-langfan-ws-"));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
for (const n of ["wfa", "wfb", "wfc1", "wfc2", "wfd", "wfe", "wff", "wfg"])
  writeFileSync(join(workspaceRoot, ".cotal", "agents", `${n}.md`), `---\nname: ${n}\nrole: worker\nagent: join\n---\n`);

const coreDist = join(import.meta.dirname, "..", "..", "packages", "core", "dist", "index.js");
const JOIN_CHILD = [
  "const{pathToFileURL}=require('node:url');const{readFileSync}=require('node:fs');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,creds:process.env.COTAL_CREDS?readFileSync(process.env.COTAL_CREDS,'utf8'):undefined,lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1<<30);});",
].join("");
const envJoin = (o: LaunchOptsT): Record<string, string> => ({
  ...launchEnv(), CORE_DIST: coreDist,
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? SERVER),
  COTAL_ID: o.id ?? "", COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "", COTAL_NAME: o.name,
  ...(o.creds !== undefined ? { COTAL_CREDS: o.creds } : {}),
});
const joinCon: ConnectorT = { kind: "connector", name: "join", requires: ["node"], eventChannel, buildLaunch: (o): LaunchSpecT => ({ command: process.execPath, args: ["-e", JOIN_CHILD], env: envJoin(o) }) };
registry.register(joinCon);

let mgr: InstanceType<typeof Manager> | undefined;
let rc = 1;
try {
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(PORT), "-js", "-sd", mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}langfan-js-`))], { stdio: "ignore" });
  teardownOnSignal(broker);
  kids.push(broker);
  let up = false;
  for (let i = 0; i < 60 && !up; i++) { up = (await probeConnect(SERVER, { timeoutMs: 400 })).ok; if (!up) await wait(120); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVER, space: SPACE });
  recordMesh({ space: SPACE, server: SERVER, root: workspaceRoot, mode: "open", ts: new Date().toISOString() });

  mgr = new Manager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot });
  await mgr.start();

  const nc = await connect({ servers: SERVER, maxReconnectAttempts: 0 });
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const kv = await openRecordsBucket(nc, SPACE);

  await jsm.consumers.add(eptReqStreamName(SPACE), timerWriterConsumerConfig(SPACE, { ackWaitMs: 5_000 }));
  const writerC = await js.consumers.get(eptReqStreamName(SPACE), timerWriterDurable(SPACE));
  const wctx = await timerWriterContext(nc, SPACE);
  const pumpState = { over: false };
  const pump = (async () => {
    while (!pumpState.over) {
      for await (const m of await writerC.fetch({ max_messages: 4, expires: 1_200 })) {
        await armCheckpointTimer(wctx, { subject: m.subject, headers: m.headers, data: m.data });
        m.ack();
      }
    }
  })();

  const mk = (runId: string) => new MeshHandler(
    nc, kv, js, jsm,
    { space: SPACE, endpoint: "manager", runId, caller: CALLER, instanceId: "i".repeat(26), epoch: 1, holder: { id: "cli-run", lifecycleUid: "u_langfan" }, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(jsm, SPACE, 3_000),
    () => Date.now(),
  );
  const lease = (() => { let n = 0; return () => ({ holder: "m1", epoch: 1, fencingToken: (n += 1), takeoverId: newTakeoverId() }); })();
  const entriesOf = async (runId: string, kind: string): Promise<JournalEntryT[]> => {
    const back = await replayRunJournal(js, jsm, SPACE, runId, newTakeoverId());
    return back.records
      .map((r) => r.record)
      .filter((r) => r.kind === "step")
      .map((r) => (r as { entry: unknown }).entry as JournalEntryT)
      .filter((e) => e.kind === kind);
  };
  const service = await resolveService(nc, SPACE, "manager", CALLER);
  const psNames = async (): Promise<string[]> => {
    const r = await invokeCommand(nc, SPACE, service, "ps", undefined, { deadlineMs: 10_000, currentEpoch: async () => 0 });
    return ((r.reply.data ?? []) as Array<{ name?: unknown }>).map((row) => String(row.name));
  };
  const drive = async (runId: string, source: string, limitMs: number): Promise<{ completed: boolean; message: string }> => {
    const run = startRun(js, jsm, { space: SPACE, endpoint: "manager", kv, runId, lease: lease(), source, handler: mk(runId) })
      .then((out) => ({ completed: out.status === "completed", message: "" }),
        (e: unknown) => ({ completed: false, message: String((e as Error)?.message ?? e) }));
    return (await Promise.race([run, wait(limitMs).then(() => ({ completed: false, message: "" }))]));
  };
  const nameOf = (agent: unknown): string => String(agent).split("#")[0] ?? "";

  // a: eight spawns of one persona, in one fanOut
  {
    const source = `
const items = ["a", "b", "c", "d", "e", "f", "g", "h"];
const seats = await fanOut(items, async (i) => {
  const d = await spawn("wfa", { name: "seat" });
  return d.agent;
}, { name: "fan", key: (i) => i });
log("seats", seats);
`;
    const out = await drive("lf-a", source, 150_000);
    const spawns = await entriesOf("lf-a", "spawn");
    const started = spawns.filter((e) => e.state === "settled" && e.status === "ok");
    const names = new Set(started.map((e) => nameOf((e.result as { agent?: unknown } | undefined)?.agent)));
    if (spawns.length === 0) report("a-fanout-eight-one-persona-eight-seats", { kind: "not-reached" });
    else if (out.completed && started.length === 8 && names.size === 8) report("a-fanout-eight-one-persona-eight-seats", { kind: "pass" });
    else report("a-fanout-eight-one-persona-eight-seats", { kind: "fail", counts: `started=${started.length} distinct=${names.size} expected=8` });
  }

  // b: a sibling fails while a spawn of another branch is accepted and parked
  {
    const source = `
await fanOut(["slow", "bad"], async (i) => {
  if (i === "bad") {
    await sleep("6s", { name: "wait" });
    await spawn("wfmissing");
    return "bad";
  }
  const d = await spawn("wfb");
  await sleep("10m", { name: "park" });
  return d.agent;
}, { name: "fan", key: (i) => i });
`;
    const logB: string[] = [];
    const realErrorB = console.error;
    console.error = (...a: unknown[]) => { logB.push(a.map(String).join(" ")); };
    let out: { completed: boolean; message: string };
    try { out = await drive("lf-b", source, 120_000); } finally { console.error = realErrorB; }
    const spawns = await entriesOf("lf-b", "spawn");
    const accepted = spawns.find((e) => typeof e.external?.name === "string");
    const seat = typeof accepted?.external?.name === "string" ? accepted.external.name : undefined;
    if (out.completed || seat === undefined) report("b-failed-sibling-leaves-no-seat", { kind: "not-reached" });
    else {
      let left = true;
      for (let i = 0; i < 20 && left; i += 1) {
        left = (await psNames()).includes(seat);
        if (left) await wait(500);
      }
      const named = logB.some((l) => l.includes(seat) && l.includes("lf-b"));
      if (!left && named) report("b-failed-sibling-leaves-no-seat", { kind: "pass" });
      else report("b-failed-sibling-leaves-no-seat", { kind: "fail", counts: `seats-left=${left ? 1 : 0} named-in-log=${named ? 1 : 0}` });
    }
  }

  // c: control, a fanOut that completes releases its seats
  {
    const source = `
const seats = await fanOut(["one", "two"], async (i) => {
  const d = await spawn(i === "one" ? "wfc1" : "wfc2");
  return d.agent;
}, { name: "fan", key: (i) => i });
log("seats", seats);
`;
    const out = await drive("lf-c", source, 90_000);
    const spawns = await entriesOf("lf-c", "spawn");
    const started = spawns.filter((e) => e.state === "settled" && e.status === "ok");
    if (!out.completed || started.length !== 2) report("c-control-completed-fanout-releases-seats", { kind: "not-reached" });
    else {
      let left = 2;
      for (let i = 0; i < 20 && left > 0; i += 1) {
        const names = await psNames();
        left = ["wfc1", "wfc2"].filter((n) => names.includes(n)).length;
        if (left > 0) await wait(500);
      }
      if (left === 0) report("c-control-completed-fanout-releases-seats", { kind: "pass" });
      else report("c-control-completed-fanout-releases-seats", { kind: "fail", counts: `seats-left=${left}` });
    }
  }

  const seatUp = async (name: string): Promise<boolean> => (await psNames()).includes(name);
  const seatOf = (spawns: JournalEntryT[], persona: string): string | undefined => {
    const row = spawns.find((e) => typeof e.external?.name === "string" && String(e.external.name).startsWith(persona));
    return typeof row?.external?.name === "string" ? row.external.name : undefined;
  };

  // d: control, a RELEASED run keeps its seat, as the docs say
  {
    const pause = new PauseToken();
    const source = `
const d = await spawn("wfd");
await sleep("10m", { name: "park" });
`;
    const run = startRun(js, jsm, { space: SPACE, endpoint: "manager", kv, runId: "lf-d", lease: lease(), source, handler: mk("lf-d"), pause })
      .then((out) => out.status, (e: unknown) => `threw: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
    let seat: string | undefined;
    for (let i = 0; i < 60 && seat === undefined; i += 1) { await wait(500); seat = seatOf(await entriesOf("lf-d", "spawn"), "wfd"); }
    if (seat === undefined) report("d-released-run-keeps-its-seat", { kind: "not-reached" });
    else {
      pause.pause("the host stopped the run");
      const status = await Promise.race([run, wait(60_000).then(() => "still-running")]);
      if (status !== "released") report("d-released-run-keeps-its-seat", { kind: "not-reached" });
      else if (await seatUp(seat)) report("d-released-run-keeps-its-seat", { kind: "pass" });
      else report("d-released-run-keeps-its-seat", { kind: "fail", counts: "seats-left=0 expected=1" });
    }
  }

  // e: a failed run whose program forked keeps the seat a fork may share
  {
    const source = `
await fanOut(["keep", "bad"], async (i) => {
  if (i === "bad") {
    await sleep("6s", { name: "wait" });
    await spawn("wfmissing");
    return "bad";
  }
  const d = await spawn("wfe", { onFork: "adopt" });
  await sleep("10m", { name: "park" });
  return d.agent;
}, { name: "fan", key: (i) => i });
`;
    const out = await drive("lf-e", source, 120_000);
    const seat = seatOf(await entriesOf("lf-e", "spawn"), "wfe");
    if (out.completed || seat === undefined) report("e-failed-run-keeps-a-seat-a-fork-may-share", { kind: "not-reached" });
    else if (await seatUp(seat)) report("e-failed-run-keeps-a-seat-a-fork-may-share", { kind: "pass" });
    else report("e-failed-run-keeps-a-seat-a-fork-may-share", { kind: "fail", counts: "seats-left=0 expected=1" });
  }

  // g: a COMPLETED run whose race loser holds an adopt spawn keeps that seat too: no sweep of a run ends it
  {
    const source = `
const out = await race({
  keep: async () => {
    const d = await spawn("wfg", { onFork: "adopt" });
    await sleep("10m", { name: "park" });
    return d.agent;
  },
  fast: async () => {
    await sleep("12s", { name: "wait" });
    return "fast";
  },
}, { name: "r" });
log("winner", out.index);
`;
    const out = await drive("lf-g", source, 120_000);
    const seat = seatOf(await entriesOf("lf-g", "spawn"), "wfg");
    if (!out.completed || seat === undefined) report("g-completed-run-keeps-an-adopt-seat-of-a-loser", { kind: "not-reached" });
    else if (await seatUp(seat)) report("g-completed-run-keeps-an-adopt-seat-of-a-loser", { kind: "pass" });
    else report("g-completed-run-keeps-an-adopt-seat-of-a-loser", { kind: "fail", counts: "seats-left=0 expected=1" });
  }

  // f: a seat whose release cannot be confirmed is named in the log, and the run still ends failed
  {
    const source = `
await fanOut(["slow", "bad"], async (i) => {
  if (i === "bad") {
    await sleep("6s", { name: "wait" });
    await spawn("wfmissing");
    return "bad";
  }
  const d = await spawn("wff");
  await sleep("10m", { name: "park" });
  return d.agent;
}, { name: "fan", key: (i) => i });
`;
    const handler = mk("lf-f") as unknown as { invokeManager: (...args: unknown[]) => Promise<unknown> };
    const real = handler.invokeManager.bind(handler);
    handler.invokeManager = async (...args: unknown[]) => {
      if (args[1] === "despawn") throw Object.assign(new Error("the manager did not answer"), { code: "TIMEOUT" });
      return real(...args);
    };
    const lines: string[] = [];
    const realError = console.error;
    console.error = (...a: unknown[]) => { lines.push(a.map(String).join(" ")); };
    let out: { settled: boolean; threw: boolean };
    try {
      out = await Promise.race([
        startRun(js, jsm, { space: SPACE, endpoint: "manager", kv, runId: "lf-f", lease: lease(), source, handler: handler as never })
          .then(() => ({ settled: true, threw: false }), () => ({ settled: true, threw: true })),
        wait(150_000).then(() => ({ settled: false, threw: false })),
      ]);
    } finally { console.error = realError; }
    const seat = seatOf(await entriesOf("lf-f", "spawn"), "wff");
    const named = seat !== undefined && lines.some((l) => l.includes(seat) && l.includes("lf-f"));
    if (!out.settled) report("f-unconfirmed-release-is-named-and-the-run-still-ends", { kind: "fail", counts: "run-hung=1" });
    else if (seat === undefined || !out.threw) report("f-unconfirmed-release-is-named-and-the-run-still-ends", { kind: "not-reached" });
    else if (named) report("f-unconfirmed-release-is-named-and-the-run-still-ends", { kind: "pass" });
    else report("f-unconfirmed-release-is-named-and-the-run-still-ends", { kind: "fail", counts: "named-in-log=0" });
  }

  pumpState.over = true;
  await pump;
  await nc.drain().catch(() => undefined);
  const EXPECTED_CELLS = 7;
  if (pass + fail + notReached !== EXPECTED_CELLS) {
    console.log(`SUITE INCOMPLETE: ran ${pass + fail + notReached} of ${EXPECTED_CELLS} cells`);
    fail += 1;
  }
  rc = fail === 0 && notReached === 0 ? 0 : 1;
} finally {
  try { await mgr?.stop({ withAgents: true }); } catch { /* teardown */ }
  for (const k of kids) { try { k.kill("SIGKILL"); } catch { /* gone */ } }
  rmSync(home, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
}
console.log(`lang-spawn-fanout-live.smoke: ${pass} passed, ${fail} failed, ${notReached} not reached`);
process.exit(rc);
