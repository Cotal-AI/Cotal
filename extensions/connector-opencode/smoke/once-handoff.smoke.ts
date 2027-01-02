/**
 * A `once` task through both OpenCode plugins, against a fake OpenCode server and a scripted manager.
 *
 * A once task is handed to OpenCode at most once. The drive claims it right before the submission,
 * confirms it when the submission lands, and releases it when the submission fails, which seals it
 * and reports `turn-unconfirmed`. A claimed task is not offered to a native prompt meanwhile, and a
 * native prompt that carries a pending task confirms it. Each plugin registers its own teardown as
 * the exit a once seat takes when its report cannot land. Each plugin also runs in a process of its
 * own whose failed submission's report cannot land, because the broker carries no manager: its own
 * teardown ends that process with code 1, before connector-core's forced exit would.
 *
 * A turn can end before the submission's answer arrives, because the events come over another
 * transport. That end may be the task's own turn or one the host ran meanwhile, and neither
 * generation can tell which, so the task is sealed and reported instead of confirmed. On 1.x every
 * end that arrives after the send counts, with or without a busy status before it, and so does a
 * session replaced meanwhile. On 2.x an end counts when it is newer than the last one seen at the
 * send or carries no log position. An end before the send, a replay, and another session's end
 * leave the task to confirm as usual.
 *
 * On 2.x a turn's end asks the server what the agent left running in the background, because OpenCode
 * begins another turn by itself when that ends. A turn that begins while the server has not answered yet
 * takes the end's place, whatever the answer says. A result that OpenCode queued for the session starts such a
 * turn, so the end waits for it.
 *
 * The manager is the agent's `managerInvoke`, replaced for the run: `turn-pending` serves the rows
 * below and `turn-unconfirmed` records each report. The mesh is a real nats-server.
 *
 * Run: pnpm smoke:opencode-once
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CotalEndpoint, isReachable, mintLifecycleUid } from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { bootPlugin, bootPlugin2, deliverPrompt, fakeOpenCode2Context, disposeInProcess } from "./_boot-plugin.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, ms = 5_000) => {
  for (let i = 0; i < ms / 50 && !cond(); i++) await sleep(50);
};

// ── The scripted manager.
type Row = { goalId: string; payload: string; acceptedAt: number; once: true };
const onceRow = (goalId: string, prompt: string): Row => ({
  goalId, payload: JSON.stringify({ context: prompt, once: { spawner: "lead" } }), acceptedAt: Date.now(), once: true,
});
const pending = new Map<string, Row[]>();
const reports: Array<{ name: string; goalId: unknown }> = [];
const yields: Array<{ name: string; goalId: unknown; status: unknown; note: unknown }> = [];
const agents = new Map<string, MeshAgent>();
const nameOf = (a: MeshAgent) => (a as unknown as { config: { name: string } }).config.name;
(MeshAgent.prototype as unknown as { managerInvoke: (this: MeshAgent, command: string, args?: Record<string, unknown>) => Promise<unknown> }).managerInvoke =
  async function (command, args) {
    const name = nameOf(this);
    agents.set(name, this);
    if (command === "turn-pending") return { ok: true, data: { turns: [...(pending.get(name) ?? [])], notices: true } };
    if (command === "turn-unconfirmed") {
      reports.push({ name, goalId: args?.goalId });
      pending.set(name, (pending.get(name) ?? []).filter((r) => r.goalId !== args?.goalId));
      return { ok: true, data: { goalId: args?.goalId, state: "failed" } };
    }
    if (command === "turn-yield") {
      yields.push({ name, goalId: args?.goalId, status: args?.status, note: args?.note });
      pending.set(name, (pending.get(name) ?? []).filter((r) => r.goalId !== args?.goalId));
      return { ok: true, data: { goalId: args?.goalId, state: "succeeded" } };
    }
    return { ok: false, error: `unscripted manager command ${command}`, code: "refused" };
  };
const pull = (name: string) => (agents.get(name) as unknown as { turns: { requestTurnPull(): void } }).turns.requestTurnPull();
const offer = (name: string, row: Row) => { pending.set(name, [...(pending.get(name) ?? []), row]); pull(name); };
/** The manager settles a task without the seat, as its deadline does: the row leaves the pull. */
const settle = (name: string, goalId: string) => { pending.set(name, (pending.get(name) ?? []).filter((r) => r.goalId !== goalId)); pull(name); };
const yieldsOf = (goalId: string) => yields.filter((y) => y.goalId === goalId).length;
/** What the turn that ended reported for the task. */
const yielded = (goalId: string) => yields.filter((y) => y.goalId === goalId).map((y) => [y.status, y.note].filter(Boolean).join(": ")).join();
const reportsOf = (goalId: string) => reports.filter((r) => r.goalId === goalId).length;
const blockedByProvider = (goalId: string) => {
  const answers = yields.filter((y) => y.goalId === goalId);
  return answers.length === 1 && answers[0]?.status === "blocked" && typeof answers[0].note === "string" && /\(429\)\.$/.test(answers[0].note) && reportsOf(goalId) === 0;
};
const capacityMessage = "credential concurrency limit reached";
const capacityBody = JSON.stringify({ error: { code: "credential_concurrency_limit", message: capacityMessage, retryable: true } });

const registry = () => (globalThis as Record<symbol, { handoffs: Map<string, { state: string }>; exit?: () => void }>)[Symbol.for("cotal.once-handoff")];
const stateOf = (uid: string, goalId: string) => registry()?.handoffs.get(`${uid}:${goalId}`)?.state ?? "pending";

// ── The fake OpenCode server: 1.x and 2.x routes, each submission recorded. `next` scripts the
// answer to the next submission: a status, and an optional hold before it.
const SID = "ses_once";
const SID2 = "ses_once2";
const auth = `Basic ${Buffer.from("opencode:test-secret").toString("base64")}`;
const prompts: string[] = [];
let next: { status: number; hold?: Promise<void>; deliver?: Promise<void> } | undefined;
/** Holds the next submission's answer until the returned function is called. */
const holdAnswer = (): (() => void) => {
  let open!: () => void;
  next = { status: 204, hold: new Promise<void>((r) => (open = r)) };
  return () => open();
};
/** The next submission is answered 204 at once, and its delivery is published only when the
 *  returned function runs, so a cell can place the delivery against the executions it feeds. */
const holdDelivery = (): (() => void) => {
  let open!: () => void;
  next = { status: 204, deliver: new Promise<void>((r) => (open = r)) };
  return () => open();
};
// The 1.x session's messages, read for a turn end's position. `holdReads` holds every read until
// the returned function is called.
let readGate: Promise<void> | undefined;
let readsHeld = 0;
const holdReads = (): (() => void) => {
  let release!: () => void;
  readGate = new Promise<void>((r) => (release = r));
  return () => { readGate = undefined; release(); };
};
// The 2.x server's list of what the session left running. `holdJobs` holds every read of it until the
// returned function is called.
let jobs: { kind: string; status: string; sessionID: string }[] = [];
let jobGate: Promise<void> | undefined;
let jobReads = 0;
const holdJobs = (): (() => void) => {
  let release!: () => void;
  jobGate = new Promise<void>((r) => (release = r));
  return () => { jobGate = undefined; release(); };
};
const oc = createHttpServer((req, res) => {
  if (req.headers.authorization !== auth) { res.writeHead(401).end(); return; }
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (raw += d));
  req.on("end", async () => {
    if (req.method === "POST" && req.url === "/session") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: SID }));
      return;
    }
    if (req.method === "GET" && req.url === `/session/${SID}/message`) {
      const gate = readGate;
      if (gate) { readsHeld++; await gate; }
      res.writeHead(200, { "content-type": "application/json" }).end("[]");
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/api/experimental/job?")) {
      const listed = JSON.stringify({ data: jobs });
      jobReads++;
      await jobGate;
      res.writeHead(200, { "content-type": "application/json" }).end(listed);
      return;
    }
    if (req.method === "POST" && req.url === "/api/session") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: SID2 } }));
      return;
    }
    if (req.method === "POST" && (req.url === `/session/${SID}/prompt_async` || req.url === `/api/session/${SID2}/prompt`)) {
      const body = JSON.parse(raw) as { parts?: { text?: string }[]; text?: string };
      prompts.push(body.text ?? body.parts?.map((p) => p.text ?? "").join("\n") ?? "");
      const answer = next ?? { status: 204 };
      next = undefined;
      await answer.hold;
      res.writeHead(answer.status).end();
      if (answer.status < 300 && req.url === `/api/session/${SID2}/prompt`) {
        if (answer.deliver) void answer.deliver.then(() => deliverPrompt(SID2, body));
        else deliverPrompt(SID2, body);
      }
      return;
    }
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");
const ocUrl = `http://127.0.0.1:${(oc.address() as { port: number }).port}`;

const PORT = await freePort();
const servers = `nats://127.0.0.1:${PORT}`;
const space = "oconce";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const srv = spawn("nats-server", ["-js", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
const managerInstance = mintLifecycleUid();
const seatEnv = (name: string, uid: string) => {
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_NAME: name, COTAL_ID: name.toLowerCase(), COTAL_SPACE: space, COTAL_SERVERS: servers,
    COTAL_ROLE: "generalist", COTAL_LIFECYCLE_UID: uid, COTAL_MANAGER_INSTANCE: managerInstance,
    COTAL_OPENCODE_SERVER_URL: ocUrl, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "test-secret",
  });
};
const TASK = "started this seat for one task";
// connector-core's ONCE_EXIT_GRACE_MS: a seat's process exits this long after its exit starts.
const EXIT_GRACE_MS = 10_000;
type ExitRun = { code: number | null; signal: NodeJS.Signals | null; at: number; marks: Record<string, number>; err: string } | undefined;
/** One seat in a process of its own (`_once-exit-child.ts <mode>`), on a broker with no manager.
 *  Resolves once its output has closed, with its exit code and signal, when it exited, and the
 *  marks it printed, each with the time it was printed. */
const exitChild = (mode: string, env: Record<string, string>): Promise<ExitRun> => {
  const here = dirname(fileURLToPath(import.meta.url));
  // Node runs the script itself, so the pid the bound kills is the seat's own. The tsx CLI runs it
  // in a child of its own, which a SIGKILL to the CLI leaves running.
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const child = spawn(process.execPath, ["--import", tsx, join(here, "_once-exit-child.ts"), mode], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout!.on("data", (b) => (out += String(b)));
  child.stderr!.on("data", (b) => (err += String(b)));
  return new Promise((r) => {
    // A child the bound or the suite's own exit outlived is killed by its pid, and its cell fails.
    const stop = () => { try { process.kill(child.pid!, "SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { stop(); r(undefined); }, 200_000);
    process.once("exit", stop);
    let exited: { code: number | null; signal: NodeJS.Signals | null; at: number } | undefined;
    child.once("exit", (code, signal) => { exited = { code, signal, at: Date.now() }; });
    child.once("close", () => {
      clearTimeout(timer);
      process.off("exit", stop);
      console.log(`    (${mode}: exit ${JSON.stringify(exited)}, marks ${out.trim().replace(/\n/g, ", ")})`);
      r(exited && { ...exited, marks: Object.fromEntries([...out.matchAll(/^([A-Z]+) (\d+)$/gm)].map((m) => [m[1]!, Number(m[2])])), err: err.slice(-800) });
    });
  });
};
const pub = new CotalEndpoint({ space, servers, card: { name: "Pubby", kind: "agent", id: "pubby" }, channels: [] });
pub.on("error", () => {});

type Hooks = Awaited<ReturnType<typeof bootPlugin>>;
let hooks: Hooks | undefined;
let dispose2: (() => Promise<void>) | void = undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await pub.start();
  // Each plugin in a process of its own whose report cannot land: started now, graded at the end.
  const exits = (["1x", "2x"] as const).map((gen) => ({
    gen,
    run: exitChild(gen, {
      COTAL_NAME: `Exit${gen}`, COTAL_ID: `exit${gen}`, COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_ROLE: "generalist",
      COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_MANAGER_INSTANCE: managerInstance,
      OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "test-secret",
    }),
  }));

  // ── 1.x
  const uid = mintLifecycleUid();
  seatEnv("Una", uid);
  // The event plane is on, so a turn end reads the session's messages for its position.
  mkdirSync(join(dir, "ws"), { recursive: true });
  Object.assign(process.env, { COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: join(dir, "ws") });
  pending.set("Una", [onceRow("g1", "write the release note")]);
  hooks = await bootPlugin();
  const fire = (event: unknown) => hooks!.event!({ event } as never);
  const chatMessage = (text: string) => {
    const output = { parts: [{ type: "text", text }] };
    return (hooks as unknown as { "chat.message": (i: unknown, o: typeof output) => Promise<void> })["chat.message"]({ sessionID: SID }, output).then(() => output.parts[0]!.text);
  };

  await until(() => prompts.length >= 1);
  check("1.x: a once task pending at boot drives one submission that carries it", prompts.length === 1 && prompts[0]!.includes(TASK) && prompts[0]!.includes("write the release note"), prompts);
  await until(() => stateOf(uid, "g1") === "confirmed");
  check("1.x: the landed submission confirms the handoff", stateOf(uid, "g1") === "confirmed", stateOf(uid, "g1"));

  await fire({ type: "session.idle", properties: { sessionID: SID } });
  const unaId = pub.getRoster().find((p) => p.card.name === "Una")?.card.id;
  if (!unaId) throw new Error("once-handoff: Una not in the roster");
  await pub.unicast(unaId, "a later dm");
  await until(() => prompts.length >= 2);
  check("1.x: a later drive does not carry the confirmed task again", prompts.length === 2 && prompts[1]!.includes("a later dm") && !prompts[1]!.includes(TASK), prompts);
  await fire({ type: "session.idle", properties: { sessionID: SID } });
  check("1.x: a native prompt does not carry the confirmed task again", !(await chatMessage("human prompt")).includes(TASK));
  await fire({ type: "session.idle", properties: { sessionID: SID } });

  next = { status: 500 };
  const beforeFail = prompts.length;
  offer("Una", onceRow("g2", "fails to submit"));
  await until(() => reports.some((r) => r.goalId === "g2"));
  check("1.x: a failed submission seals the task it carried", stateOf(uid, "g2") === "sealed", stateOf(uid, "g2"));
  check("1.x: ...and reports it to the manager once", reports.filter((r) => r.goalId === "g2").length === 1, reports);
  await sleep(2_500);
  check("1.x: the retry after the failure does not submit the sealed task again", prompts.slice(beforeFail).filter((p) => p.includes("fails to submit")).length === 1, prompts.slice(beforeFail));

  await fire({ type: "session.status", properties: { sessionID: SID, status: { type: "busy" } } });
  const beforeBusy = prompts.length;
  offer("Una", onceRow("g3", "taken by a native prompt"));
  await sleep(500);
  check("1.x: a once task offered while a turn runs is not driven", prompts.length === beforeBusy, prompts.slice(beforeBusy));
  // A prompt the human queues while that turn runs reaches the hook before the turn ends.
  const carried = await chatMessage("human prompt");
  check("1.x: a native prompt queued meanwhile carries it", carried.includes(TASK) && carried.includes("taken by a native prompt"), carried);
  check("1.x: ...and confirms the handoff", stateOf(uid, "g3") === "confirmed", stateOf(uid, "g3"));
  await fire({ type: "session.idle", properties: { sessionID: SID } });
  await sleep(500);
  check("1.x: the turn end after it does not drive the task again", prompts.slice(beforeBusy).every((p) => !p.includes("taken by a native prompt")), prompts.slice(beforeBusy));

  // ── 1.x: a turn that ends before the submission's answer arrives.
  const busy1 = () => fire({ type: "session.status", properties: { sessionID: SID, status: { type: "busy" } } });
  const idle1 = () => fire({ type: "session.idle", properties: { sessionID: SID } });
  const claimed = (u: string, g: string) => until(() => stateOf(u, g) === "claimed");
  const landed = (u: string, g: string) => until(() => stateOf(u, g) !== "claimed");
  // A turn the host runs after the task's: it yields every task its turn was handed.
  const laterTurn1 = async () => { await busy1(); await idle1(); await sleep(300); };
  // Binds the event plane to the session, so a turn end reads its position.
  await fire({ type: "session.created", properties: { info: { id: SID } } });
  await sleep(500);

  let open1 = holdAnswer();
  offer("Una", onceRow("g4", "ends before its answer"));
  await claimed(uid, "g4");
  await busy1();
  await idle1();
  open1();
  await landed(uid, "g4");
  await laterTurn1();
  check("1.x: a turn that ends before the submission's answer arrives seals the task", stateOf(uid, "g4") === "sealed", stateOf(uid, "g4"));
  check("1.x: ...reports it to the manager once, and no turn yields it", reportsOf("g4") === 1 && yieldsOf("g4") === 0, { reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g5", "ends on its status"));
  await claimed(uid, "g5");
  await busy1();
  await fire({ type: "session.status", properties: { sessionID: SID, status: { type: "idle" } } });
  open1();
  await landed(uid, "g5");
  await idle1();
  await laterTurn1();
  check("1.x: an idle status alone, before the answer, seals the task and no turn yields it", stateOf(uid, "g5") === "sealed" && reportsOf("g5") === 1 && yieldsOf("g5") === 0, { state: stateOf(uid, "g5"), reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g6", "errors before its answer"));
  await claimed(uid, "g6");
  await busy1();
  await fire({ type: "session.error", properties: { sessionID: SID, error: { name: "UnknownError", data: { message: "upstream failed" } } } });
  open1();
  await landed(uid, "g6");
  await idle1();
  await laterTurn1();
  check("1.x: a turn error before the answer seals the task and no turn yields it", stateOf(uid, "g6") === "sealed" && reportsOf("g6") === 1 && yieldsOf("g6") === 0, { state: stateOf(uid, "g6"), reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g7", "lands while its end is read"));
  await claimed(uid, "g7");
  await busy1();
  const heldBefore = readsHeld;
  const releaseRead = holdReads();
  const ending = idle1();
  await until(() => readsHeld > heldBefore);
  open1();
  await landed(uid, "g7");
  releaseRead();
  await ending;
  await laterTurn1();
  check("control: the turn end's position read was held while the answer arrived", readsHeld > heldBefore, { readsHeld });
  check("1.x: an answer that arrives while the turn end's position is read still seals the task, and no turn yields it", stateOf(uid, "g7") === "sealed" && reportsOf("g7") === 1 && yieldsOf("g7") === 0, { state: stateOf(uid, "g7"), reports, yields });

  // An idle that arrives before the submission is sent, and another session's end while it is held.
  await idle1();
  open1 = holdAnswer();
  offer("Una", onceRow("g8", "after a stale end"));
  await claimed(uid, "g8");
  await fire({ type: "session.idle", properties: { sessionID: "ses_other" } });
  open1();
  await landed(uid, "g8");
  check("1.x: an end before the send, or another session's end, does not seal the task", stateOf(uid, "g8") === "confirmed" && reportsOf("g8") === 0, { state: stateOf(uid, "g8"), reports });
  await laterTurn1();
  check("1.x: its own successful turn yields done", yieldsOf("g8") === 1 && yields.find((y) => y.goalId === "g8")?.status === "done", yields);

  for (const [goalId, idleFirst] of [["g-provider-error", false], ["g-provider-idle-first", true]] as const) {
    const promptsBefore = prompts.length;
    offer("Una", onceRow(goalId, "hit the provider concurrency limit"));
    await until(() => stateOf(uid, goalId) === "confirmed");
    await busy1();
    const working = agents.get("Una")?.status === "working";
    const idleStatus = () => fire({ type: "session.status", properties: { sessionID: SID, status: { type: "idle" } } });
    if (idleFirst) await idleStatus();
    await fire({ type: "session.error", properties: { sessionID: SID, error: { name: "APIError", data: { statusCode: 429, message: capacityMessage, isRetryable: true, responseBody: capacityBody } } } });
    await idleStatus();
    await idle1();
    await until(() => yieldsOf(goalId) > 0);
    check(`1.x: a confirmed provider failure yields blocked once (idle status ${idleFirst ? "first" : "last"})`,
      working && stateOf(uid, goalId) === "confirmed" && blockedByProvider(goalId) && prompts.length === promptsBefore + 1,
      { working, handoff: stateOf(uid, goalId), submissions: prompts.length - promptsBefore, yields: yields.filter((y) => y.goalId === goalId) });
  }

  open1 = holdAnswer();
  offer("Una", onceRow("g9", "answered with no end"));
  await claimed(uid, "g9");
  await sleep(300);
  open1();
  await landed(uid, "g9");
  check("1.x: an answer with no turn end before it confirms the task", stateOf(uid, "g9") === "confirmed" && reportsOf("g9") === 0, { state: stateOf(uid, "g9"), reports });
  await laterTurn1();

  offer("Una", onceRow("g14", "refused by the provider"));
  await until(() => stateOf(uid, "g14") === "confirmed");
  await busy1();
  // OpenCode sends these one after the other and waits for none.
  await Promise.all([
    fire({ type: "session.error", properties: { sessionID: SID, error: { name: "ProviderAuthError", data: { message: "made-up-words" } } } }),
    fire({ type: "session.status", properties: { sessionID: SID, status: { type: "idle" } } }),
    idle1(),
  ]);
  await until(() => yieldsOf("g14") > 0);
  check("1.x: a turn the provider refused yields its task blocked, with the reason and none of the provider's words",
    yielded("g14") === "blocked: The model provider refused the sign-in." && yielded("g9") === "done", yields);

  open1 = holdAnswer();
  offer("Una", onceRow("g10", "settled before its answer"));
  await claimed(uid, "g10");
  settle("Una", "g10");
  await until(() => stateOf(uid, "g10") !== "claimed");
  await busy1();
  await idle1();
  open1();
  await sleep(500);
  await laterTurn1();
  check("1.x: a task the manager settles while its answer is held is neither reported nor yielded when the answer arrives", reportsOf("g10") === 0 && yieldsOf("g10") === 0, { state: stateOf(uid, "g10"), reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g11", "ends with no busy seen"));
  await claimed(uid, "g11");
  // OpenCode sends an idle with no busy before it, for a cancel while idle or a run that fails first.
  await idle1();
  open1();
  await landed(uid, "g11");
  await laterTurn1();
  check("1.x: an idle with no busy before it, before the answer, seals the task and no turn yields it", stateOf(uid, "g11") === "sealed" && reportsOf("g11") === 1 && yieldsOf("g11") === 0, { state: stateOf(uid, "g11"), reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g12", "stopped before its answer"));
  await claimed(uid, "g12");
  await busy1();
  await fire({ type: "session.error", properties: { sessionID: SID, error: { name: "MessageAbortedError", data: { message: "The operation was aborted." } } } });
  open1();
  await landed(uid, "g12");
  await idle1();
  await laterTurn1();
  check("1.x: a turn the user stops before the answer seals the task and no turn yields it", stateOf(uid, "g12") === "sealed" && reportsOf("g12") === 1 && yieldsOf("g12") === 0, { state: stateOf(uid, "g12"), reports, yields });

  open1 = holdAnswer();
  offer("Una", onceRow("g13", "its session replaced"));
  await claimed(uid, "g13");
  // `/new` in the TUI replaces the session while the submission into the old one is held.
  await fire({ type: "session.created", properties: { info: { id: "ses_once_new" } } });
  await sleep(500);
  open1();
  await landed(uid, "g13");
  check("1.x: a session replaced while the answer is held seals the task", stateOf(uid, "g13") === "sealed" && reportsOf("g13") === 1, { state: stateOf(uid, "g13"), reports });

  // The registered once exit is the plugin's own teardown, which ends the process with code 1.
  const exitCodes: Array<number | undefined> = [];
  const realExit = process.exit;
  process.exit = ((code?: number) => { exitCodes.push(code); }) as typeof process.exit;
  try {
    registry()?.exit?.();
    await until(() => exitCodes.length > 0, 15_000);
  } finally {
    process.exit = realExit;
  }
  await until(() => !pub.getRoster().some((p) => p.card.name === "Una" && p.status !== "offline"));
  check("1.x: the registered once exit runs the plugin's teardown and exits 1", exitCodes[0] === 1 && !pub.getRoster().some((p) => p.card.name === "Una" && p.status !== "offline"), { exitCodes });
  hooks = undefined;

  // ── 2.x
  const uid2 = mintLifecycleUid();
  seatEnv("Duo", uid2);
  delete (globalThis as { __cotalOpencodeSetup?: boolean }).__cotalOpencodeSetup;
  next = { status: 500 };
  pending.set("Duo", [onceRow("h1", "fails on 2.x")]);
  const ctx = fakeOpenCode2Context();
  dispose2 = await bootPlugin2(ctx);
  await until(() => reports.some((r) => r.goalId === "h1"));
  check("2.x: a failed submission seals the task it carried", stateOf(uid2, "h1") === "sealed", stateOf(uid2, "h1"));
  check("2.x: ...and reports it to the manager once", reports.filter((r) => r.goalId === "h1").length === 1, reports);

  let open!: () => void;
  next = { status: 204, hold: new Promise<void>((r) => (open = r)) };
  const beforeHold = prompts.length;
  offer("Duo", onceRow("h2", "held on 2.x"));
  await until(() => prompts.length > beforeHold);
  check("2.x: a once task drives one submission that carries it", prompts.length === beforeHold + 1 && prompts.at(-1)!.includes("held on 2.x"), prompts.slice(beforeHold));
  check("2.x: the task is claimed while its submission is in flight", stateOf(uid2, "h2") === "claimed", stateOf(uid2, "h2"));
  // OpenCode 2.x awaits its prompt hook before it stores the prompt, so the cells await it too.
  const promptHook = ctx.sessionHooks.get("prompt") as unknown as (e: { sessionID: string; prompt: { text: string } }) => Promise<void>;
  const native = { sessionID: SID2, prompt: { text: "native prompt" } };
  await promptHook(native);
  check("2.x: a native prompt meanwhile does not carry the claimed task", !native.prompt.text.includes(TASK), native.prompt.text);
  open();
  await until(() => stateOf(uid2, "h2") === "confirmed");
  check("2.x: the submission confirms the handoff at delivery", stateOf(uid2, "h2") === "confirmed", stateOf(uid2, "h2"));

  // Each event below carries the session's durable log position, as the server's event stream does.
  let seq = 0;
  const exec2 = (type: string, at = ++seq, session = SID2) =>
    ctx.feed({ type, data: { sessionID: session }, durable: { aggregateID: session, seq: at } } as never);
  const laterTurn2 = async () => { exec2("session.execution.started"); exec2("session.execution.succeeded"); await sleep(300); };
  // The turn that carried h2 ends, so the session is free for a submission again.
  await laterTurn2();

  // A turn the host runs holds the session with no batch of this plugin's open, as 1.x's busy turn does.
  exec2("session.execution.started");
  await sleep(100);
  const beforeHost = prompts.length;
  offer("Duo", onceRow("h3", "taken by a 2.x native prompt"));
  await sleep(500);
  check("2.x: a once task offered while a host turn runs is not driven", prompts.length === beforeHost, prompts.slice(beforeHost));
  const native2 = { sessionID: SID2, prompt: { text: "native prompt" } };
  await promptHook(native2);
  check("2.x: a native prompt queued meanwhile carries it", native2.prompt.text.includes("taken by a 2.x native prompt"), native2.prompt.text);
  check("2.x: ...and confirms the handoff", stateOf(uid2, "h3") === "confirmed", stateOf(uid2, "h3"));
  exec2("session.execution.succeeded");
  await sleep(300);

  // ── 2.x: the task's own turn, in OpenCode's order: the item's delivery comes before the end of
  // the execution that runs it.

  for (const [g, end] of [["h4", "succeeded"], ["h5", "failed"], ["h6", "interrupted"]] as const) {
    const deliver = holdDelivery();
    offer("Duo", onceRow(g, `its own turn ends ${end}`));
    await claimed(uid2, g);
    exec2("session.execution.started");
    deliver();
    await landed(uid2, g);
    exec2(`session.execution.${end}`);
    await sleep(300);
    check(`2.x: a delivery before its own turn ends ${end} confirms the task, which that turn settles once, never sealed`,
      stateOf(uid2, g) === "confirmed" && reportsOf(g) === 0 && yieldsOf(g) === 1, { state: stateOf(uid2, g), reports, yields });
  }

  check("2.x: a failed turn yields its task blocked with the reason, and any other end yields it done",
    yielded("h4") === "done" && yielded("h5") === "blocked: The turn failed." && yielded("h6") === "done", yields);

  const capacityGoal = "h-provider-429";
  const beforeCapacity = prompts.length;
  offer("Duo", onceRow(capacityGoal, "hit the provider concurrency limit"));
  await until(() => stateOf(uid2, capacityGoal) === "confirmed" && agents.get("Duo")?.status === "working");
  const working = agents.get("Duo")?.status === "working";
  const capacityEnd = {
    type: "session.execution.failed",
    data: { sessionID: SID2, error: { type: "provider.rate-limit", status: 429, message: capacityMessage, response: { body: capacityBody } } },
    durable: { aggregateID: SID2, seq: ++seq },
  };
  ctx.feed(capacityEnd);
  await until(() => yieldsOf(capacityGoal) > 0);
  ctx.feed(capacityEnd);
  // Let a later healthy turn cross the boundary; a stale failure cannot answer it or resubmit the task.
  await laterTurn2();
  check("2.x: a confirmed provider capacity refusal yields blocked once and never submits the task again",
    working && stateOf(uid2, capacityGoal) === "confirmed" && blockedByProvider(capacityGoal) && prompts.length === beforeCapacity + 1,
    { working, handoff: stateOf(uid2, capacityGoal), submissions: prompts.length - beforeCapacity, yields: yields.filter((y) => y.goalId === capacityGoal) });

  let deliver2 = holdDelivery();
  offer("Duo", onceRow("h7", "ends with no start seen"));
  await claimed(uid2, "h7");
  // A turn the host started before the submission, whose start this plugin never saw, ends; then
  // the task's item is delivered.
  exec2("session.execution.succeeded");
  await sleep(200);
  deliver2();
  await landed(uid2, "h7");
  await laterTurn2();
  check("2.x: a positioned end with no start seen, before the delivery, neither seals nor confirms: the delivery confirms, and the later turn yields it once",
    stateOf(uid2, "h7") === "confirmed" && reportsOf("h7") === 0 && yieldsOf("h7") === 1, { state: stateOf(uid2, "h7"), reports, yields });

  let open2 = holdAnswer();
  offer("Duo", onceRow("h10", "ends with no position"));
  await claimed(uid2, "h10");
  ctx.feed({ type: "session.execution.succeeded", data: { sessionID: SID2 } } as never);
  await sleep(200);
  open2();
  await landed(uid2, "h10");
  await laterTurn2();
  check("2.x: an end with no log position, before the answer, seals the task, and no turn yields it", stateOf(uid2, "h10") === "sealed" && reportsOf("h10") === 1 && yieldsOf("h10") === 0, { state: stateOf(uid2, "h10"), reports, yields });

  open2 = holdAnswer();
  offer("Duo", onceRow("h8", "after a replayed end"));
  await claimed(uid2, "h8");
  // The last turn's end again, at its own position, and another session's end.
  exec2("session.execution.succeeded", seq);
  exec2("session.execution.succeeded", ++seq, "ses_other");
  await sleep(200);
  open2();
  await landed(uid2, "h8");
  check("2.x: a replayed end, or another session's, does not seal the task", stateOf(uid2, "h8") === "confirmed" && reportsOf("h8") === 0, { state: stateOf(uid2, "h8"), reports });
  await laterTurn2();
  check("2.x: ...and its own turn's end yields it", yieldsOf("h8") === 1, yields);

  open2 = holdAnswer();
  offer("Duo", onceRow("h9", "settled before its answer"));
  await claimed(uid2, "h9");
  settle("Duo", "h9");
  await until(() => stateOf(uid2, "h9") !== "claimed");
  exec2("session.execution.started");
  exec2("session.execution.succeeded");
  open2();
  await sleep(500);
  await laterTurn2();
  check("2.x: a task the manager settles while its answer is held is neither reported nor yielded when the answer arrives", reportsOf("h9") === 0 && yieldsOf("h9") === 0, { state: stateOf(uid2, "h9"), reports, yields });

  // ── 2.x: work that goes on in the background after the task's own turn.
  const running = [{ kind: "shell", status: "running", sessionID: SID2 }];
  const inItsTurn = async (g: string) => {
    offer("Duo", onceRow(g, `leaves work running, ${g}`));
    await until(() => stateOf(uid2, g) === "confirmed");
    exec2("session.execution.started");
    await sleep(100);
  };
  for (const [g, says, listed] of [["h11", "nothing runs", []], ["h12", "a command runs", running]] as const) {
    await inItsTurn(g);
    const release = holdJobs(), readBefore = jobReads, sentBefore = prompts.length;
    jobs = [...listed];
    exec2("session.execution.succeeded");
    await until(() => jobReads > readBefore);
    exec2("session.execution.started");
    await sleep(200);
    release();
    await sleep(300);
    const meanwhile = { yields: yieldsOf(g), status: agents.get("Duo")?.status, sent: prompts.length - sentBefore };
    jobs = [];
    exec2("session.execution.succeeded");
    await sleep(300);
    check(`2.x: a turn that begins before the server answers that ${says} takes the end's place, and its own end yields the task once`,
      meanwhile.yields === 0 && meanwhile.status === "working" && meanwhile.sent === 0 && yielded(g) === "done" && prompts.length === sentBefore, { meanwhile, yielded: yielded(g), sent: prompts.slice(sentBefore) });
  }

  await inItsTurn("h13");
  jobs = running;
  const beforeKept = prompts.length;
  exec2("session.execution.succeeded");
  await until(() => prompts.length > beforeKept);
  check("2.x: a turn that leaves a command running keeps its task open and asks the agent once whether it waits",
    yieldsOf("h13") === 0 && prompts.length === beforeKept + 1 && prompts.at(-1)!.includes("turn h13 stays open") && !prompts.at(-1)!.includes("leaves work running"), prompts.slice(beforeKept));
  await laterTurn2();
  check("2.x: ...and is not asked again while the command runs", yieldsOf("h13") === 0 && prompts.length === beforeKept + 1, prompts.slice(beforeKept));
  jobs = [];
  await laterTurn2();
  check("2.x: ...and the turn that follows the command yields it", yielded("h13") === "done" && prompts.length === beforeKept + 1, { yielded: yielded("h13"), sent: prompts.slice(beforeKept) });

  // OpenCode queues the result of a command that ends just now, lists the command as ended, and then starts a turn for it.
  const queue2 = (what: "enqueued" | "delivered" | "cancelled") => ctx.feed({ type: `session.inbox.${what}`, data: { sessionID: SID2, inboxID: "msg_result" } } as never);
  await inItsTurn("h14");
  exec2("session.execution.succeeded");
  queue2("enqueued");
  await sleep(300);
  const queuedYields = yieldsOf("h14");
  exec2("session.execution.started");
  queue2("delivered");
  await sleep(300);
  check("2.x: a result that waits for its own turn keeps the task open until that turn ends", queuedYields === 0 && yieldsOf("h14") === 0, { queuedYields, yields: yieldsOf("h14") });
  exec2("session.execution.succeeded");
  await sleep(300);
  check("2.x: ...and that turn yields it once", yielded("h14") === "done", yielded("h14"));
  await inItsTurn("h15");
  exec2("session.execution.succeeded");
  queue2("enqueued");
  await sleep(200);
  queue2("cancelled");
  await sleep(300);
  check("2.x: a queued item that is cancelled holds the end no longer", yielded("h15") === "done", yielded("h15"));

  // The registered once exit is the 2.x teardown, which ends the process with code 1.
  const exitCodes2: Array<number | undefined> = [];
  const realExit2 = process.exit;
  process.exit = ((code?: number) => { exitCodes2.push(code); }) as typeof process.exit;
  try {
    registry()?.exit?.();
    await until(() => exitCodes2.length > 0, 15_000);
  } finally {
    process.exit = realExit2;
  }
  await until(() => !pub.getRoster().some((p) => p.card.name === "Duo" && p.status !== "offline"));
  check("2.x: the registered once exit runs the plugin's teardown and exits 1", exitCodes2[0] === 1 && !pub.getRoster().some((p) => p.card.name === "Duo" && p.status !== "offline"), { exitCodes2 });
  dispose2 = undefined;

  for (const { gen, run } of exits) {
    const r = await run;
    check(gen === "1x" ? "1.x: a seat whose report cannot land is ended by the plugin's own teardown, before the forced exit, with code 1" : "2.x: a seat whose report cannot land is ended by the plugin's own teardown, before the forced exit, with code 1",
      r?.code === 1 && r.signal === null && r.marks.SEALED !== undefined && r.marks.EXIT !== undefined && r.marks.SEALED <= r.marks.EXIT
        && r.marks.EXIT <= r.at && r.at - r.marks.EXIT < EXIT_GRACE_MS - 1_000, r);
  }
} finally {
  await disposeInProcess(hooks).catch(() => undefined);
  await dispose2?.().catch(() => undefined);
  await pub.stop().catch(() => undefined);
  srv.kill("SIGKILL");
  oc.close();
  await sleep(150);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}

console.log(fail === 0 ? `\nOPENCODE ONCE SMOKE PASSED ✅ (${pass} checks)` : `\nOPENCODE ONCE SMOKE FAILED ❌ (${pass} passed, ${fail} failed)`);
console.log(`COTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
