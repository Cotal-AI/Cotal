/**
 * A hosted Manager hands its custodied seat to the next Manager of the same instance
 * (`implementations/manager/smoke/hosted-custody-handover.smoke.ts`).
 *
 * A real broker, auth service, delivery daemon and two hosted Managers on one root, one after the other in
 * this process, with one Pi seat on a local mock model. The first Manager spawns the seat and ends through
 * its own default stop, which releases a custodied seat. While no Manager runs, the custody store is read as
 * a census and one direct message goes to the seat. The second Manager starts on the same root, adopts the
 * seat by a protocol 2 claim, and a despawn through it ends the seat.
 *
 * Four forms:
 *  - live, with `--real-user-manager`: runs only in a unit of this login's user service manager and refuses
 *    to start otherwise. The seat is held by a custodian in a `cotal-seat-*` scope.
 *  - stand-in, without it: the user bus variables are removed before any Manager starts, so the seat runs in
 *    the first Manager's process and that Manager's stop ends it. No scope is started.
 *  - abrupt exit, with `--real-user-manager --manager-crash`: kills only the first fixture Manager
 *    in a separate process and checks that its live seat is taken over without a second launch. With `--sleep-cut` the
 *    seat's note names a sleep that did not complete, and it is taken over all the same; with `--requested-cut` the note
 *    names a stop that a person asked for, and the seat is ended.
 *  - workflow, with `--real-user-manager --workflow-agents`: a real run starts one agent and hands it a step, and the
 *    Manager starts another by itself. The next Manager must take both over, and the run must end by itself. With
 *    `--old-records` the first Manager records the starters as 0.255.1 does, and a Manager that compares as 0.255.1
 *    does runs in between and takes neither. With `--answer-first` the agent answers its step while the next Manager
 *    still checks whether it may take it over. With `--step-first` the run hands it that step only then, and with
 *    `--end-first` the run ends then.
 *
 * Lines, live form:
 *  - L0 control: this process runs in a unit of this login's user service manager;
 *  - L1 the Pi seat runs and reads idle on the mesh;
 *  - L2 the seat has a custody reference, its parent is not this process, and its scope unit is active;
 *  - L3 a signed-in Manager writes the seat's record at launch, 0600, naming this instance and the lifecycle;
 *  - L4 after the first Manager's own default stop the seat runs with the same pid and start, its scope is
 *    active, and its released reference names it;
 *  - L5 with no Manager running, the same custodian holds the live child for this Manager instance and lifecycle;
 *  - L6 the next Manager holds the seat under the same name, lifecycle, pid and start, by a protocol 2 claim,
 *    with its scope still active;
 *  - L7 one direct message sent while no Manager ran reaches the seat once;
 *  - L8 a despawn through the next Manager ends the seat and its scope and removes its record and released
 *    reference;
 *  - G  guard: the login lists as many `cotal-seat-*` units after the run as before it.
 * Lines, stand-in form:
 *  - S0 control: the user bus variables were removed before any Manager started;
 *  - L1 as above;
 *  - S2 the seat runs in the Manager's process with no custody reference, and the Manager's default stop ends it;
 *  - G  as above, read with the bus environment saved before the removal; not reached where no first count
 *    can be read, failed where a later one cannot.
 * A line after one it depends on that did not pass is NOT REACHED, which fails the suite.
 *
 * systemctl is read from /usr/bin or /bin, never through PATH. Processes are read by the pids the Manager
 * reports, with their start tokens. The crash form sends SIGKILL only to its own Manager subprocess and
 * does not create recovery records. After every Manager it started has stopped, the suite stops a seat scope only
 * when that unit is one it recorded by its exact name and is still listed, and it prints how many it stopped.
 */
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fork, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint, invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, principalKey, registry, resolveService, runDriverCaller, setupSpaceStreams, standaloneConnectOpts, submitAndFollowGoal,
  type AgentHandle, type Connector, type Presence,
} from "@cotal-ai/core";
import { bootToken, drainSeats, EndingNote, GRACE_MS, identityVerdict, processStartToken, processStatFields, readRecord, readRecordedSeatExit, recordPath } from "@cotal-ai/seat";
import { emitSentinel, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { piConnector } from "../../../extensions/pi/dist/index.js";
import * as authPkg from "../../auth/dist/index.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { Manager } from "../dist/index.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { readReleasedSeatReference, readSeatRecord, seatRecordPath } from "../src/resume.js";
import { matchingSeatEnding } from "../src/seat-ending.js";
import { endingState } from "./_restart-ending-evidence.js";

type Hosted = Awaited<ReturnType<typeof nativeRemoteManager>>;
type Held = { id: string; lifecycleUid: string; handle: AgentHandle & { custody?: () => Promise<{ protocol: number; gen?: number }> } };
const agentsOf = (m: Hosted) => (m.manager as unknown as { agents: Map<string, Held> }).agents;
const name = "handover_seat";
const crashCell = "manager-crash-takes-back-running-seat";

/** What 0.255.1 records as an agent's starter: the caller of its spawn, which is a run for a run's agent, and nobody
 *  for a start of the Manager's own. */
class RecordsTheCaller extends Manager {
  protected override async provisionUserAgent(...args: Parameters<Manager["provisionUserAgent"]>): ReturnType<Manager["provisionUserAgent"]> {
    const made = await super.provisionUserAgent(...args);
    if (!("error" in made) && made.enrolled) made.enrolled.starter = args[1].spawner;
    return made;
  }
}
/** How 0.241.0 to 0.255.1 compare the recorded starter with the service's. */
class ComparesTheText extends Manager {
  refusals = new Map<string, number>();
  protected override async validateRetainedAuthority(...args: Parameters<Manager["validateRetainedAuthority"]>): ReturnType<Manager["validateRetainedAuthority"]> {
    const found = await super.validateRetainedAuthority(...args);
    if (found.starter === args[0].authorityParent) return found;
    this.refusals.set(args[0].name, (this.refusals.get(args[0].name) ?? 0) + 1);
    throw new Error("fixture: the record names another starter");
  }
}

type HostedStart = { space: string; servers: string; root: string; exchangeUrl: string; idpToken: string };

const humanAuthority = ({ exchangeUrl, idpToken }: Pick<HostedStart, "exchangeUrl" | "idpToken">) => async (request: { kind: string }) => {
  const res = await fetch(`${exchangeUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) });
  if (!res.ok) throw new Error(`authority refused ${request.kind}`);
  return res.json();
};

async function startHosted(args: HostedStart, beforeAuthority?: (kind: string) => void | Promise<void>, ManagerClass?: typeof Manager): Promise<Hosted> {
  const { idpToken, ...start } = args;
  const ask = humanAuthority({ exchangeUrl: start.exchangeUrl, idpToken });
  const call = async (request: { kind: string }) => {
    await beforeAuthority?.(request.kind);
    return ask(request);
  };
  const manager = await nativeRemoteManager({ ...start, execution: "runtime", hostedCustody: true, call, ManagerClass });
  const { remotePresenceKeeperAuthority } = await import("../src/remote-authority.js");
  Object.assign(manager.remote, remotePresenceKeeperAuthority({ state: manager.state, owner: manager.owner, call, maintain: call }));
  return manager;
}

function traceLaunches(trace: string): void {
  registry.unregister("connector", "pi");
  const traced: Connector = { ...piConnector, buildLaunch(opts) {
    const launch = piConnector.buildLaunch(opts);
    if (opts.validateOnly || opts.name !== name) return launch;
    // Count actual process entries, including an unexpected second launch, without changing Pi's pid.
    return { ...launch, command: "/bin/sh", args: ["-c", 'printf "%s\\n" "$$" >> "$1" || exit 1; shift; exec "$@"', "handover-launch", trace, launch.command, ...launch.args] };
  } };
  registry.register(traced);
}

function observeSeat(manager: Hosted) {
  const seat = agentsOf(manager).get(name);
  if (!seat || seat.handle.status() !== "running" || !seat.handle.pid || !seat.handle.reference) return undefined;
  return { id: seat.id, lifecycleUid: seat.lifecycleUid, pid: seat.handle.pid, reference: seat.handle.reference };
}

type FirstSeat = NonNullable<ReturnType<typeof observeSeat>> & { claim: { protocol: number; gen?: number } };

async function crashWorker(): Promise<void> {
  assert.ok(process.send && process.connected, "the crash worker is started through fixture IPC");
  const [args] = await once(process, "message") as [HostedStart & { trace: string }];
  process.argv[1] = join(resolve(import.meta.dirname, "../../.."), "bin", "dist", "cotal.js");
  process.execArgv = [];
  traceLaunches(args.trace);
  const resumePending = process.argv.includes("--resume-pending-worker-stop");
  const manager = await startHosted(args, resumePending ? (kind) => {
    if (kind === "manager-managed-agent-prepare-retirement") writeFileSync(`${args.trace}.retirement`, "retirement requested\n");
  } : undefined);
  if (process.argv.includes("--stop-worker")) {
    process.once("SIGTERM", () => {
      const requested = process.argv.includes("--requested-worker-stop");
      if (resumePending) {
        const seat = manager.manager["agents"].get(name);
        assert.ok(seat, "the fixture Manager must have a seat when the resume fence is set");
        // Model the state after placement and before finalizing a resume.
        seat.suppressCleanup = true;
        manager.manager["resumeRequired"] = true;
      }
      void manager.manager.stop(requested ? {} : { unasked: "signal" }).then(
        () => process.exit(0),
        (error) => { console.error(error); process.exit(1); },
      );
    });
  }
  process.on("message", (command) => {
    if (command !== "observe-seat") return;
    void (async () => {
      const idle = await until(() => fixtureSeatIdle(manager), 30_000);
      const observed = observeSeat(manager);
      const claim = await agentsOf(manager).get(name)?.handle.custody?.();
      process.send?.({ idle, seat: observed && claim ? { ...observed, claim } : undefined });
    })().catch(() => { process.send?.({ error: "the first Manager could not prove its seat claim" }); });
  });
  process.send?.({ instanceId: manager.state.instanceId, epoch: manager.epoch });
}

function childReply<T>(child: ChildProcess, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    const onMessage = (message: unknown) => { clean(); resolve(message as T); };
    const onExit = () => { clean(); reject(new Error("the first Manager exited before answering")); };
    const onError = (error: Error) => { clean(); reject(error); };
    const timer = setTimeout(() => { clean(); reject(new Error("the first Manager did not answer in time")); }, timeoutMs);
    child.once("message", onMessage);
    child.once("exit", onExit);
    child.once("error", onError);
    if (child.exitCode !== null || child.signalCode !== null) onExit();
  });
}

function fixtureSeatIdle(manager: Hosted): boolean {
  return agentsOf(manager).get(name)?.handle.status() === "running" &&
    manager.manager["ep"].getRoster().some((p: Presence) => p.card.name === name && p.status === "idle");
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (fn()) return true; await wait(150); }
  return fn();
}

if (process.argv.includes("--crash-worker")) {
  const disconnected = once(process, "disconnect");
  await crashWorker();
  await disconnected;
  process.exit(0);
}

const live = process.argv.includes("--real-user-manager");
const crash = process.argv.includes("--manager-crash");
const stopCase = process.argv.find((arg) => arg.startsWith("--manager-stop="))?.slice("--manager-stop=".length);
assert.ok(stopCase === undefined || (["plain", "legacy-record", "requested", "resume-pending"].includes(stopCase) && live && !crash),
  "--manager-stop requires the isolated Linux user manager and plain, legacy-record, requested or resume-pending");
const workerCase = crash || stopCase !== undefined;
const stopCell = stopCase === undefined ? crashCell : `manager-stop-${stopCase}`;
const stopCut = process.argv.includes("--requested-cut");
const noteCut = stopCut ? "stopped-requested" : process.argv.includes("--sleep-cut") ? "sleep" : undefined;
const unreadable = process.argv.includes("--unreadable-sign-in");
const workflowCase = process.argv.includes("--workflow-agents"), oldRecords = process.argv.includes("--old-records");
const answerFirst = process.argv.includes("--answer-first"), endFirst = process.argv.includes("--end-first"), stepFirst = endFirst || process.argv.includes("--step-first");
assert.ok((!workflowCase || (live && !workerCase)) && (!oldRecords || workflowCase) && (!(answerFirst || stepFirst) || (workflowCase && !oldRecords && !(answerFirst && stepFirst))),
  "--workflow-agents requires --real-user-manager on an isolated Linux test machine");
assert.ok(!crash || live, "--manager-crash requires --real-user-manager on an isolated Linux test machine");
assert.ok(!(noteCut && unreadable) && (crash || (!noteCut && !unreadable)));
const repoRoot = resolve(import.meta.dirname, "../../..");
const piBinDir = process.env.COTAL_SMOKE_PI_BIN_DIR ?? join(repoRoot, "extensions", "pi", "node_modules", ".bin");
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_SKIP_ASSIST = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
process.argv[1] = join(repoRoot, "bin", "dist", "cotal.js");
process.execArgv = [];

const LIVE = [
  "L0 control: this process runs in a unit of this login's user service manager",
  "L1 the Pi seat runs and reads idle on the mesh",
  "L2 the seat has a custody reference, its parent is not this process, and its scope unit is active",
  "L3 a signed-in Manager writes the seat's record at launch, 0600, naming this instance and the lifecycle",
  "L4 after the first Manager's own default stop the seat runs with the same pid and start, its scope is active, and its released reference names it",
  "L5 with no Manager running, the same custodian holds the live child for this Manager instance and lifecycle",
  "L6 the next Manager holds the seat under the same name, lifecycle, pid and start, by a protocol 2 claim, with its scope still active",
  "L7 one direct message sent while no Manager ran reaches the seat once",
  "L8 a despawn through the next Manager ends the seat and its scope and removes its record and released reference",
  "G guard: the login lists as many cotal-seat units after the run as before it",
] as const;
const STAND_IN = [
  "S0 control: the user bus variables were removed before any Manager started",
  "S2 the seat runs in the Manager's process with no custody reference, and the Manager's default stop ends it",
] as const;
type Line = typeof LIVE[number] | typeof STAND_IN[number];
const LINES: readonly Line[] = live ? LIVE : [STAND_IN[0], LIVE[1], STAND_IN[1], LIVE[9]];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const passed = (line: Line) => graded.get(line) === true;
const cgroupOf = (pid: number | "self"): string | undefined => {
  try { return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find((row) => row.startsWith("0::"))?.slice(3); }
  catch { return undefined; }
};
// The machine's own bus, read before anything is removed: the unit count always uses it.
const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const busEnv = { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const userctl = (args: string[]) => systemctl && busEnv.XDG_RUNTIME_DIR
  ? spawnSync(systemctl, ["--user", ...args], { env: busEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })
  : undefined;
const seatUnits = (): string[] | undefined => {
  const listed = userctl(["list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"]);
  return listed?.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean) : undefined;
};
const unitActive = (unit: string): boolean => {
  const shown = userctl(["show", "--property=ActiveState", "--value", unit]);
  return shown?.status === 0 && shown.stdout.trim() === "active";
};

const own = cgroupOf("self");
const inUserUnit = own !== undefined && /\/user@\d+\.service\//.test(own) && /\.(scope|service)$/.test(own);
const unitsBefore = seatUnits();
if (live) {
  if (!inUserUnit || unitsBefore === undefined) {
    console.log(`REFUSED no user service manager answers here {"inUserUnit":${inUserUnit},"listed":${unitsBefore !== undefined}}`);
    if (workerCase) console.log(`FAIL ${stopCell} (fixture or action failed)`);
    process.exit(1);
  }
  if (!workerCase) grade(LIVE[0], true, { inUserUnit });
} else {
  delete process.env.XDG_RUNTIME_DIR;
  delete process.env.DBUS_SESSION_BUS_ADDRESS;
  grade(STAND_IN[0], process.env.XDG_RUNTIME_DIR === undefined && process.env.DBUS_SESSION_BUS_ADDRESS === undefined, { removed: true });
}
/** Units this run recorded by exact name, for the last step only. */
const recordedUnits = new Set<string>();
const stopUnattendedMs = 4_000;

const scratch = mkdtempSync(join(tmpdir(), crash ? "cotal-handover-" : "cotal-hosted-custody-handover-"));
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT, COTAL_SEAT_UNATTENDED_MS: process.env.COTAL_SEAT_UNATTENDED_MS };
const home = join(scratch, "home"), config = join(scratch, "config"), cotalHome = join(scratch, "cotal-home"), seatRoot = join(scratch, "seats");
for (const dir of [home, config, cotalHome, seatRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, COTAL_SEAT_ROOT: seatRoot });
if (crash || stopCase === "resume-pending") delete process.env.COTAL_SEAT_UNATTENDED_MS;
else if (stopCase) process.env.COTAL_SEAT_UNATTENDED_MS = String(stopUnattendedMs);
process.env.PATH = [piBinDir, saved.PATH ?? ""].join(delimiter);

/** The run's step in the workflow form. The model holds its answer until `go`, then ends the step as blocked. */
const runStep = { asked: false, answered: false, told: "", go: () => {}, open: Promise.resolve() };
if (workflowCase) runStep.open = new Promise<void>((resolve) => { runStep.go = resolve; });

/** A model that answers every request with one short reply, and records the last user text of each. */
async function startMockModel(): Promise<{ url: string; userTexts: string[]; close(): Promise<void> }> {
  const userTexts: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", async () => {
      const path = (req.url ?? "").replace(/\?.*$/, "");
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.2-sol", object: "model", owned_by: "mock", created: 0 }] }));
        return;
      }
      if (req.method !== "POST" || !path.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
      const messages = ((JSON.parse(raw || "{}") as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []);
      const text = (content: unknown): string => typeof content === "string" ? content
        : Array.isArray(content) ? content.map((part) => typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : "").join("\n") : "";
      userTexts.push(text(messages.filter((m) => m.role === "user").at(-1)?.content));
      let answer: Record<string, unknown> = { content: "ack" };
      if (runStep.answered) runStep.told ||= text(messages.filter((m) => m.role === "tool").at(-1)?.content);
      if (workflowCase && !runStep.answered && JSON.stringify(messages).includes("a run handed you")) {
        runStep.asked = true;
        await runStep.open;
        if (!runStep.answered) answer = { tool_calls: [{ index: 0, id: "call_step", type: "function", function: { name: "cotal_yield", arguments: JSON.stringify({ status: "blocked", note: "needs a key" }) } }] };
        runStep.answered = true;
      }
      const base = { id: `chatcmpl_${Date.now()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "gpt-6.2-sol" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", ...answer }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" in answer ? "tool_calls" : "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, userTexts,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const model = await startMockModel();
const piAgentDir = join(home, ".pi", "agent");
mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always", compaction: { enabled: false }, retry: { enabled: false } }));
writeFileSync(join(piAgentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: model.url, api: "openai-completions", apiKey: "mock-key",
  compat: { supportsDeveloperRole: false }, models: [{ id: "gpt-6.2-sol", reasoning: true, input: ["text"] }] } } }));

const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "hosted-custody-handover-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => {
  if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
  s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

const fx = await startHostedAuthFixture("hosted-custody-handover", 1);
const acc = fx.accounts[0]!;
let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let ctlMgr: Hosted | undefined;
let first: Hosted | undefined;
let second: Hosted | undefined;
let firstWorker: ChildProcess | undefined;
let firstStopped = false, secondStopped = false;
let callerNc: NatsConnection | undefined;
let sender: CotalEndpoint | undefined;
let fatal = false;
let crashPassed = false;
const crashEvidence = (phase: string, facts: Record<string, unknown>) =>
  console.log(`ending-evidence ${JSON.stringify({ cell: crashCell, phase, ...facts })}`);

const stopEvidence = (phase: string, facts: Record<string, unknown>) =>
  console.log(`ending-evidence ${JSON.stringify({ cell: stopCell, phase, ...facts })}`);

function processStillLive(pid: number, start: string): boolean {
  return identityVerdict(pid, start) === "live" && !["Z", "X"].includes(processStatFields(pid)?.[0] ?? "X");
}

async function checkResumePendingStop(args: HostedStart, initial: { instanceId: string; epoch: number }, seat: FirstSeat, child: ChildProcess, trace: string): Promise<boolean> {
  const file = seatRecordPath(args.root, args.space, name);
  const record = readSeatRecord(args.root, args.space, name);
  const custody = readRecord(recordPath(seatRoot, seat.reference.id));
  const { childStart, custodianStart } = custody;
  const managerPid = child.pid;
  const managerStart = managerPid === undefined ? undefined : processStartToken(managerPid);
  assert.ok(childStart && custodianStart && managerPid && managerStart && seat.claim.protocol === 2);
  assert.equal(custody.childPid, seat.pid);
  assert.equal(custody.lifecycleUid, seat.lifecycleUid);
  assert.ok(record?.state === "live" && record.agent.identity.lifecycleUid === seat.lifecycleUid);
  const { sessionId, sessionStatePath } = record.agent.launch;
  assert.ok(sessionId && sessionStatePath, "the fixture seat must have a bound conversation");
  const session = JSON.parse(readFileSync(sessionStatePath, "utf8"));
  assert.ok(session.sessionId === sessionId && session.status === "running");
  assert.ok(unitActive(`cotal-seat-${seat.lifecycleUid}-${seat.reference.id}.scope`));
  const original = readFileSync(file);
  const snapshot = () => ({
    ...endingState(args.root, args.space, name, seat.lifecycleUid),
    childLive: processStillLive(seat.pid, childStart),
    custodianLive: processStillLive(custody.custodianPid, custodianStart),
    reference: readReleasedSeatReference(args.root, args.space, name) ?? null,
    exit: readRecordedSeatExit(seatRoot, seat.reference.id) ?? null,
    sameRecord: existsSync(file) && readFileSync(file).equals(original),
    retirementPending: existsSync(join(dirname(file), `${seat.lifecycleUid}.retirement`)),
    retirementRequested: existsSync(`${trace}.retirement`),
    launchCount: readFileSync(trace, "utf8").trim().split(/\s+/).filter(Boolean).length,
  });
  const before = snapshot();
  const run = before.endings.find((ending) => ending.recordDigestMatches && ending.state === "running");
  assert.ok(run && before.childLive && before.custodianLive && before.exit === null && before.reference === null &&
    before.launchCount === 1 && !before.retirementPending && !before.retirementRequested);
  stopEvidence("before-sigterm", { resumeRequiredOnSignal: true, managerPid, managerStart, pid: seat.pid, childStart, ...before });
  await killAndAwaitExit(child, "SIGTERM", 45_000);
  assert.equal(child.exitCode, 0, "the fixture Manager must complete its real shutdown path");
  assert.equal(processStillLive(managerPid, managerStart), false);
  const after = snapshot();
  stopEvidence("after-resume-pending-stop", { resumeRequiredOnSignal: true, managerPid, managerStart, pid: seat.pid, childStart, ...after });
  if (after.launchCount !== 1) {
    console.log("STOP RULE: resume-pending Manager stop caused a second launch");
    throw new Error("restart recovery stop rule");
  }
  if (after.childLive || after.exit?.requested !== true || !after.sameRecord || after.retirementPending || after.retirementRequested || after.reference !== null ||
      !after.endings.some((ending) => ending.runId === run.runId && ending.recordDigestMatches && ending.state === "requested")) return false;

  traceLaunches(trace);
  const successor = second = await startHosted(args);
  assert.equal(successor.state.instanceId, initial.instanceId);
  assert.ok(successor.epoch > initial.epoch);
  // Boot awaits stopped-seat recovery; the separate custody adoption scan can still be in flight.
  await successor.manager.reclaimReleasedSeats();
  const managed = agentsOf(successor).has(name);
  const next = snapshot();
  stopEvidence("after-resume-pending-successor", { instanceId: successor.state.instanceId, epoch: successor.epoch, managed, ...next });
  if (managed || next.launchCount !== 1) {
    console.log("STOP RULE: a successor recovered a seat stopped while resume was pending");
    throw new Error("restart recovery stop rule");
  }
  return true;
}

async function checkStopHandover(args: HostedStart, initial: { instanceId: string; epoch: number }, seat: FirstSeat, child: ChildProcess, trace: string): Promise<boolean> {
  const file = recordPath(seatRoot, seat.reference.id);
  const custody = readRecord(file);
  const { childStart, custodianStart } = custody;
  const managerPid = child.pid;
  const managerStart = managerPid === undefined ? undefined : processStartToken(managerPid);
  assert.ok(childStart && custodianStart && managerPid && managerStart && seat.claim.protocol === 2 && seat.claim.gen !== undefined);
  assert.equal(custody.childPid, seat.pid);
  assert.equal(custody.lifecycleUid, seat.lifecycleUid);
  const unit = `cotal-seat-${seat.lifecycleUid}-${seat.reference.id}.scope`;
  if (stopCase === "legacy-record") {
    // Older custodians used the lifecycle for their hold but did not duplicate it in record.json.
    const { lifecycleUid: _lifecycle, ...legacy } = custody;
    writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });
    assert.equal(readRecord(file).lifecycleUid, undefined);
  }
  const holdFile = join(dirname(file), "hold.json");
  const snapshot = () => ({
    pid: seat.pid, start: childStart, lifecycleUid: seat.lifecycleUid,
    childLive: processStillLive(seat.pid, childStart), custodianLive: processStillLive(custody.custodianPid, custodianStart),
    scopeActive: unitActive(unit), custodyLifecycle: readRecord(file).lifecycleUid ?? null,
    hold: existsSync(holdFile) ? JSON.parse(readFileSync(holdFile, "utf8")) : null,
    reference: readReleasedSeatReference(args.root, args.space, name) ?? null,
    endings: endingState(args.root, args.space, name, seat.lifecycleUid).endings,
    launchCount: readFileSync(trace, "utf8").trim().split(/\s+/).filter(Boolean).length,
  });
  const before = snapshot();
  assert.ok(before.childLive && before.custodianLive && before.scopeActive && before.launchCount === 1 && before.reference === null);
  assert.ok(before.endings.some((ending) => ending.recordDigestMatches && ending.state === "running"));
  const requested = stopCase === "requested";
  stopEvidence("before-sigterm", { requested, unattendedMs: stopUnattendedMs, managerPid, managerStart, ...before });
  await killAndAwaitExit(child, "SIGTERM", 45_000);
  assert.equal(child.exitCode, 0, "the fixture Manager must complete its real shutdown path");
  assert.equal(processStillLive(managerPid, managerStart), false);
  await wait(stopUnattendedMs + GRACE_MS + 1_000);
  const gap = snapshot();
  stopEvidence("past-unattended-bound", { requested, managerPid, managerStart, ...gap });

  traceLaunches(trace);
  const successor = second = await startHosted(args);
  assert.equal(successor.state.instanceId, initial.instanceId);
  assert.ok(successor.epoch > initial.epoch);
  if (gap.childLive) await until(() => observeSeat(successor) !== undefined, 30_000);
  const adopted = observeSeat(successor);
  const claim = adopted ? await agentsOf(successor).get(name)?.handle.custody?.() : undefined;
  const after = snapshot();
  stopEvidence("after-successor", { requested, adopted: adopted ?? null, claim: claim ?? null, ...after });
  if (after.launchCount !== 1) {
    console.log("STOP RULE: a Manager stop caused a second launch");
    throw new Error("restart recovery stop rule");
  }
  return gap.childLive && gap.custodianLive && gap.scopeActive && gap.hold?.held === true &&
    gap.hold.lifecycleUid === seat.lifecycleUid && gap.reference?.id === seat.reference.id && gap.reference.lifecycleUid === seat.lifecycleUid &&
    gap.endings.some((ending) => ending.recordDigestMatches && ending.state === "running") && after.childLive &&
    adopted?.pid === seat.pid && adopted.lifecycleUid === seat.lifecycleUid && claim?.protocol === 2 && claim.gen !== undefined && claim.gen > seat.claim.gen;
}

async function checkCrashTakeover(args: HostedStart, initial: { instanceId: string; epoch: number }, seat: FirstSeat, child: ChildProcess, trace: string): Promise<boolean> {
  const unit = `cotal-seat-${seat.lifecycleUid}-${seat.reference.id}.scope`;
  const boot = bootToken();
  const start = processStartToken(seat.pid);
  const managerPid = child.pid;
  const managerStart = managerPid === undefined ? undefined : processStartToken(managerPid);
  assert.ok(boot && start && managerPid && managerStart, "the fixture process identities must be readable");
  const custody = readRecord(recordPath(seatRoot, seat.reference.id));
  const custodianStart = custody.custodianStart;
  assert.ok(custodianStart && custody.custodianPid !== managerPid && custody.childPid !== managerPid);
  assert.equal(custody.bootId, boot);
  assert.equal(custody.childPid, seat.pid);
  assert.equal(custody.childStart, start);
  assert.equal(custody.managerInstanceId, initial.instanceId);
  assert.equal(custody.space, args.space);
  assert.equal(basename(cgroupOf(custody.custodianPid) ?? ""), unit);
  assert.notEqual(cgroupOf(custody.custodianPid), cgroupOf(managerPid));
  const initialClaim = seat.claim.gen;
  assert.ok(seat.claim.protocol === 2 && initialClaim !== undefined);

  const file = relative(args.root, seatRecordPath(args.root, args.space, name));
  const snapshot = () => {
    const record = readSeatRecord(args.root, args.space, name);
    const released = readReleasedSeatReference(args.root, args.space, name);
    return {
      sameBoot: bootToken() === boot,
      seat: { id: seat.id, lifecycleUid: seat.lifecycleUid, pid: seat.pid, start, live: processStillLive(seat.pid, start) },
      custodian: { id: custody.id, pid: custody.custodianPid, start: custodianStart, live: processStillLive(custody.custodianPid, custodianStart) },
      scopeActive: unitActive(unit),
      seatRecord: { file, version: record?.version ?? null, state: record?.state ?? null, lifecycleUid: record?.agent.identity.lifecycleUid ?? null,
        instanceId: record?.instanceId ?? null, mode: record?.agent.identity.mode ?? null },
      runtimeRef: { file: file.replace(/\.json$/, ".runtime-ref"), value: released ?? null },
      endings: endingState(args.root, args.space, name, seat.lifecycleUid).endings,
      launchCount: readFileSync(trace, "utf8").trim().split(/\s+/).filter(Boolean).length,
    };
  };
  const before = snapshot();
  crashEvidence("before-kill", { manager: { pid: managerPid, start: managerStart, ...initial }, scope: unit, claim: seat.claim, ...before });
  assert.ok(before.seat.live && before.custodian.live && before.scopeActive);
  assert.equal(before.seatRecord.state, "live");
  assert.equal(before.seatRecord.mode, "user");
  assert.equal(before.seatRecord.lifecycleUid, seat.lifecycleUid);
  assert.equal(before.seatRecord.instanceId, initial.instanceId);
  assert.equal(before.launchCount, 1);
  assert.ok(before.endings.some((ending) => ending.recordDigestMatches && ending.state === "running"), "the launch the Manager is about to lose must have a bound running record");
  if (noteCut) {
    const ending = matchingSeatEnding(args.root, args.space, name, initial.instanceId, seat.lifecycleUid);
    assert.ok(ending?.row.state === "running" && EndingNote.requested(ending.target, noteCut).confirmed);
    const saved = snapshot();
    assert.ok(saved.endings.some((note) => note.recordDigestMatches && note.state === "requested"));
    crashEvidence("confirmed-stop-before-kill", saved);
  }
  await killAndAwaitExit(child, "SIGKILL");
  const manager = { pid: managerPid, signal: child.signalCode, live: processStillLive(managerPid, managerStart) };
  const gap = snapshot();
  crashEvidence("after-kill", { manager, ...gap });
  assert.ok(manager.signal === "SIGKILL" && !manager.live && gap.sameBoot && gap.seat.live && gap.custodian.live && gap.scopeActive,
    "the seat and its custodian must outlive the killed Manager on the same boot");

  traceLaunches(trace);
  let authorityReads = 0;
  const successor = second = await startHosted(args, unreadable ? (kind) => {
    if (kind !== "manager-retained-agent-validation") return;
    authorityReads++;
    throw new Error("fixture: sign-in service could not be read");
  } : undefined);
  assert.equal(successor.state.instanceId, initial.instanceId);
  assert.ok(successor.epoch > initial.epoch, "the successor must have a fresh serving epoch");
  await until(() => stopCut ? !processStillLive(seat.pid, start) : unreadable ? authorityReads > 0 : observeSeat(successor) !== undefined, 30_000);
  const adopted = observeSeat(successor);
  const claim = adopted ? await agentsOf(successor).get(name)?.handle.custody?.() : undefined;
  const sameSeat = adopted?.lifecycleUid === seat.lifecycleUid && adopted.id === seat.id && adopted.pid === seat.pid &&
    adopted.reference.kind === seat.reference.kind && adopted.reference.id === seat.reference.id;
  const result = snapshot();
  crashEvidence("after-successor", { manager: { pid: process.pid, instanceId: successor.state.instanceId, epoch: successor.epoch },
    adopted: adopted ?? null, sameSeat, claim: claim ?? null, authorityReads, ...result });
  if ((stopCut || unreadable) && (adopted || result.launchCount !== 1)) {
    console.log("STOP RULE: the successor recovered a stopped seat or ran without readable sign-in authority");
    throw new Error("restart recovery stop rule");
  }
  if (stopCut) return !result.seat.live && adopted === undefined && result.launchCount === 1;
  if (unreadable) return authorityReads > 0 && result.seat.live && result.custodian.live && claim === undefined;
  return result.sameBoot && result.seat.live && result.custodian.live && result.scopeActive && result.launchCount === 1 && sameSeat &&
    result.runtimeRef.value === null && result.endings.some((ending) => ending.recordDigestMatches && ending.state === "running") &&
    claim?.protocol === 2 && claim.gen !== undefined && claim.gen > initialClaim;
}

/** The workflow form. Returns its lines, each with whether it held. */
async function checkWorkflowAgents(args: HostedStart, owner: string, m1: Hosted, call: (command: string, input: Record<string, unknown>) => Promise<any>): Promise<Array<[string, boolean]>> {
  const names = [name, "own_seat"], lines: Array<[string, boolean]> = [];
  const line = (text: string, ok: boolean, facts: unknown) => { lines.push([text, ok]); console.log(`${ok ? "PASS" : "FAIL"} ${text} ${JSON.stringify(facts)}`); };
  const held = (m: Hosted) => names.map((n) => agentsOf(m).get(n)).map((seat) => seat && { lifecycleUid: seat.lifecycleUid, pid: seat.handle.pid! });
  const starters = () => names.map((n) => readSeatRecord(args.root, args.space, n)?.agent.authorityParent ?? null);
  const source = `const a = await spawn("${name}", { placement: { endpoint: "manager", instanceId: "${m1.state.instanceId}" }, events: false });\n${stepFirst ? 'await checkpoint("go", "Go on?", { timeout: "10m" });\n' : ""}${endFirst ? "" : 'const r = await turn(a, { name: "check", deadline: "4m" });\nif (r.status !== "blocked") { throw "the step ended as " + r.status; }\n'}`;
  const begun = await call("run-start", { source, file: "restart.cotal.js" }), { data } = begun;
  assert.ok(data?.runId, `the run must start: ${JSON.stringify(begun).slice(0, 300)}`);
  const alone = await m1.manager.startAgent({ name: "own_seat", events: false });
  assert.ok(alone.ok, `the Manager must start its own agent: ${JSON.stringify(alone).slice(0, 300)}`);
  assert.ok(await until(() => (stepFirst || runStep.asked) && held(m1).every(Boolean), 90_000), "the step must reach the run's agent");
  const status = async () => (await call("run-status", { runId: data.runId }).catch(() => undefined))?.data;
  if (stepFirst) for (let i = 0; i < 60 && !JSON.stringify(await status() ?? "").includes("checkpoint:go"); i++) await wait(500);
  const before = held(m1), starts = before.map((seat) => processStartToken(seat!.pid));
  for (const n of names) { const seat = agentsOf(m1).get(n)!; recordedUnits.add(`cotal-seat-${seat.lifecycleUid}-${seat.handle.reference?.id}.scope`); }
  const running = () => before.every((seat, i) => processStartToken(seat!.pid) === starts[i]);
  const stored = [`${owner}.launcher`, `${owner}.cli`];
  const written = oldRecords ? [principalKey(owner, runDriverCaller(data.runId, owner).actor).key, null] : stored;
  line("W1 the first Manager records the starters of a run's agent and of its own", isDeepStrictEqual(starters(), written), { recorded: starters() });
  await m1.manager.stop();
  firstStopped = true;
  if (oldRecords) {
    const between = second = await startHosted(args, undefined, ComparesTheText);
    const { refusals } = between.manager as ComparesTheText;
    await until(() => names.every((n) => (refusals.get(n) ?? 0) > 1), 30_000);
    line("W2 a Manager that compares as 0.255.1 does takes neither, and both keep running", held(between).every((seat) => seat === undefined) && running(),
      { refusals: Object.fromEntries(refusals), running: running() });
    await between.manager.stop();
  }
  let check = () => {};
  const checked = new Promise<void>((done) => { check = done; });
  const next = second = await startHosted(args, answerFirst || stepFirst ? async (kind) => { if (kind === "manager-retained-agent-validation") await checked; } : undefined);
  if (answerFirst) {
    await until(() => (next.manager as unknown as { goalWriterComponent: { goalReconcileDone: boolean } }).goalWriterComponent.goalReconcileDone, 30_000);
    runStep.go();
    await until(() => runStep.told !== "", 30_000);
    line("W6 an answer that comes before the take-over is kept by the agent", held(next).every((seat) => seat === undefined) &&
      runStep.told.includes("still taking over") && runStep.told.includes("The result is kept"), { told: runStep.told.slice(0, 300) });
    check();
  }
  if (stepFirst) {
    await until(() => (next.manager as unknown as { goalWriterComponent: { goalReconcileDone: boolean } }).goalWriterComponent.goalReconcileDone, 30_000);
    let answered: any;
    for (let i = 0; i < 60 && !answered?.ok; i++) { answered = await call("run-answer", { runId: data.runId, stepKey: "/checkpoint:go#0", value: true }).catch(() => undefined); if (!answered?.ok) await wait(500); }
    assert.ok(answered?.ok, `the pause must take its answer: ${JSON.stringify(answered).slice(0, 300)}`);
    await wait(8_000);
    if (endFirst) {
      check();
      await until(() => held(next)[1] !== undefined && held(next)[0] === undefined && processStartToken(before[0]!.pid) !== starts[0], 30_000);
      line("W8 a run that ends before the take-over still ends its own agent, and only that one", held(next)[0] === undefined && processStartToken(before[0]!.pid) !== starts[0] &&
        isDeepStrictEqual(held(next)[1], before[1]), { held: held(next).map(Boolean), running: before.map((seat, i) => processStartToken(seat!.pid) === starts[i]), state: (await status())?.status?.state ?? null });
      return lines;
    }
    const now = await status();
    line("W7 a step that comes before the take-over waits for it", held(next).every((seat) => seat === undefined) && !runStep.asked && now?.status?.state === "running",
      { state: now?.status?.state ?? null, held: held(next).map(Boolean), asked: runStep.asked });
    if (now?.status?.state !== "running") console.log(`RUN ${JSON.stringify(now).slice(0, 1800)}`);
    check();
  }
  await until(() => held(next).every(Boolean), 60_000);
  line("W3 the next Manager holds both agents with their lifecycle and process", isDeepStrictEqual(held(next), before) && running(), { held: held(next).map(Boolean), running: running() });
  line("W4 each record names the starter the service stores", isDeepStrictEqual(starters(), stored), { recorded: starters() });
  if (stepFirst) await until(() => runStep.asked, 30_000);
  runStep.go();
  let run: any;
  for (let i = 0; i < 90 && !["completed", "failed", "cancelled"].includes(run?.status?.state); i++) { await wait(1_000); run = (await call("run-status", { runId: data.runId }).catch(() => undefined))?.data; }
  // The program throws on any other answer than the "blocked" the agent gave.
  line("W5 the run reads the agent's own answer to its step and ends by itself", run?.status?.state === "completed", { state: run?.status?.state ?? null });
  return lines;
}
let workflowLines: Array<[string, boolean]> = [];

form: try {
  writeFileSync(join(acc.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
  const userRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-")));
  const controlRoot = realpathSync(mkdtempSync(join(scratch, "ws-ctl-")));
  mkdirSync(join(userRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(userRoot, ".cotal", "agents", `${name}.md`),
    `---\nname: ${name}\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nYou are ${name}. Reply concisely.\n`);
  if (workflowCase) for (const n of [name, "own_seat"]) writeFileSync(join(userRoot, ".cotal", "agents", `${n}.md`),
    `---\nname: ${n}\nagent: pi\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nYou are ${n}. Reply concisely.\n`);
  const ownerSecret = (await authPkg.loadOwnerSecret(acc.store, acc.space))!;
  const owner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "owner");
  authPkg.grantActor(acc.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise", ...(workflowCase ? ["spawn"] : [])], allowSubscribe: ["general"], allowPublish: ["general"] });
  authPkg.grantActor(acc.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn", ...(workflowCase ? ["run"] : [])], allowSubscribe: ["general"], allowPublish: ["general"] });
  const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject("owner").setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
  const remoteAuthority = await import("../src/remote-authority.js");
  const controlState = remoteAuthority.loadOrCreateRemoteManagerIdentity(controlRoot, acc.space);
  const assignment = { v: 1 as const, space: acc.space, accountPublicKey: acc.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };

  await setupSpaceStreams({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: acc.space, servers: fx.servers, auth: acc.auth, reloadStoreIdentity: acc.store.identity });
  authService = await authPkg.startAuthService({
    context: { accountPublicKey: acc.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: acc.space, servers: fx.servers, stateDir: acc.stateDir, store: acc.store, storeIdentity: acc.store.identity,
    publicFace: { port: 0, trustedProxy: false },
    platformControl: { observeAssignment: async () => assignment },
  });
  authPkg.saveAuthServiceInfo(acc.stateDir, { url: authService.url, cap: authService.cap, pid: process.pid });
  const service = authService;
  const controlCall = (request: any) =>
    service.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: acc.space, accountPublicKey: acc.accountPublicKey, assignmentRevision: 1, request });
  const start = { space: acc.space, servers: fx.servers, root: userRoot, exchangeUrl: service.publicUrl!, idpToken };
  const hosted = () => startHosted(start);
  ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  const trace = join(scratch, "launches.txt");
  let firstIdentity: { instanceId: string; epoch: number };
  if (workerCase) {
    const workerArgs = ["--crash-worker"];
    if (stopCase) workerArgs.push("--stop-worker");
    if (stopCase === "requested") workerArgs.push("--requested-worker-stop");
    if (stopCase === "resume-pending") workerArgs.push("--resume-pending-worker-stop");
    firstWorker = fork(import.meta.filename, workerArgs, { execArgv: ["--import", import.meta.resolve("tsx")], stdio: ["ignore", "inherit", "inherit", "ipc"] });
    const ready = childReply<typeof firstIdentity>(firstWorker, 90_000);
    firstWorker.send({ ...start, trace });
    firstIdentity = await ready;
  } else {
    first = await startHosted(start, undefined, oldRecords ? RecordsTheCaller : undefined);
    firstIdentity = { instanceId: first.state.instanceId, epoch: first.epoch };
  }

  const res = await fetch(`${service.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken, actor: "launcher", view: "manager-caller", managerInstanceId: firstIdentity.instanceId }) });
  const launcherToken = (await res.json() as { token: string }).token;
  const ncOpts = standaloneConnectOpts({ bearer: launcherToken, sentinelCreds: acc.sentinelCreds, tls: false });
  callerNc = await connect({ servers: fx.servers, ...ncOpts });
  const nc = callerNc;
  const epCaller = await issuedUserCaller(nc, acc.space, String(ncOpts.name), { owner, actor: "launcher", uid: (decodeJwt(launcherToken) as any).act.lifecycleUid });
  const svc = await resolveService(nc, acc.space, "manager", epCaller, { instanceId: firstIdentity.instanceId });
  if (!workerCase) {
    // The direct message's sender: an operator endpoint of this account, with no presence, consumer or watch.
    sender = new CotalEndpoint({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "operator"),
      channels: [], consume: false, registerPresence: false, watchPresence: false, card: { name: "sender", kind: "endpoint" } });
    sender.on("error", () => {});
    await sender.start();
  }

  if (workflowCase) {
    await import("../../runtime/dist/index.js");
    workflowLines = await checkWorkflowAgents(start, owner, first!, async (command, input) =>
      (await invokeCommand(nc, acc.space, await resolveService(nc, acc.space, "manager", epCaller, { instanceId: firstIdentity.instanceId }), command, input,
        { deadlineMs: 25_000, ...(command === "run-answer" ? { target: { mode: "self" as const } } : {}) })).reply);
    break form;
  }
  // Idle presence can precede the launch record. The Manager writes it before settling the spawn goal.
  const spawned = await submitAndFollowGoal(nc, acc.space, "manager", epCaller, 45_000,
    (signal) => invokeCommand(nc, acc.space, svc, "spawn", { name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, { deadlineMs: 30_000, signal }));
  if (firstWorker) {
    assert.ok(spawned.reply.ok, "the signed-in caller's spawn must succeed before the Manager ends");
    const observed = childReply<{ idle?: boolean; seat?: FirstSeat; error?: string }>(firstWorker, 45_000);
    firstWorker.send("observe-seat");
    const { idle, seat, error } = await observed;
    assert.ok(seat, error ?? "the first Manager must hold the running fixture seat");
    recordedUnits.add(`cotal-seat-${seat.lifecycleUid}-${seat.reference.id}.scope`);
    assert.ok(idle, "the signed-in seat must reach idle before the Manager ends");
    if (stopCase === "resume-pending") crashPassed = await checkResumePendingStop(start, firstIdentity, seat, firstWorker, trace);
    else if (stopCase) crashPassed = await checkStopHandover(start, firstIdentity, seat, firstWorker, trace);
    else crashPassed = await checkCrashTakeover(start, firstIdentity, seat, firstWorker, trace);
  } else {
    assert.ok(first && sender);
    const m1 = first;
    const idle = spawned.reply.ok === true && await until(() => fixtureSeatIdle(m1), 30_000);
    grade(LIVE[1], idle, { spawned: spawned.reply.ok === true, idle });
    if (!idle) throw Object.assign(new Error("idle"), { code: "SEAT_NOT_IDLE" });

    const held = agentsOf(m1).get(name)!;
    const pid = held.handle.pid!;
    const start = processStartToken(pid);
    const parent = Number(processStatFields(pid)?.[1]);
    const reference = held.handle.reference;
    const unit = reference ? `cotal-seat-${held.lifecycleUid}-${reference.id}.scope` : undefined;
    if (unit) recordedUnits.add(unit);

    if (!live) {
      await m1.manager.stop();
      firstStopped = true;
      const ended = start !== undefined && await until(() => processStartToken(pid) !== start, 15_000);
      grade(STAND_IN[1], reference === undefined && parent === process.pid && ended, { reference: reference !== undefined, parentIsManager: parent === process.pid, ended });
    } else {
      grade(LIVE[2], reference !== undefined && parent > 1 && parent !== process.pid && unit !== undefined && unitActive(unit),
        { reference: reference !== undefined, parentIsManager: parent === process.pid, active: unit !== undefined && unitActive(unit) });
      const recordFile = seatRecordPath(userRoot, acc.space, name);
      const record = readSeatRecord(userRoot, acc.space, name);
      const mode = existsSync(recordFile) ? statSync(recordFile).mode & 0o777 : null;
      grade(LIVE[3], record !== undefined && mode === 0o600 && record.instanceId === m1.state.instanceId && record.agent.identity.lifecycleUid === held.lifecycleUid,
        { record: record !== undefined, mode: mode === null ? null : mode.toString(8) });

      if (passed(LIVE[2])) {
        await m1.manager.stop();
        firstStopped = true;
        const stoppedAt = Date.now();
        const released = readReleasedSeatReference(userRoot, acc.space, name);
        const alive = start !== undefined && processStartToken(pid) === start;
        grade(LIVE[4], alive && unitActive(unit!) && released?.id === reference!.id && released.lifecycleUid === held.lifecycleUid,
          { alive, active: unitActive(unit!), released: released !== undefined });

        if (passed(LIVE[4])) {
          const census = await drainSeats(seatRoot);
          const entry = census.find((e) => e.id === reference!.id);
          const sameHold = entry?.instanceId === m1.state.instanceId && entry.lifecycleUid === held.lifecycleUid;
          grade(LIVE[5], entry?.state === "held" && sameHold && entry.childPid === pid && entry.custodianPid === parent,
            { listed: entry !== undefined, state: entry?.state ?? null, sameHold });

          const token = `handover-${randomBytes(6).toString("hex")}`;
          await sender.unicastAttributed(held.id, `${token} reply ack`);

          second = await hosted();
          const m2 = second;
          const adopted = await until(() => agentsOf(m2).get(name) !== undefined, 30_000) ? agentsOf(m2).get(name)! : undefined;
          console.log(`INFO gap from the first Manager's stop to the next Manager holding the seat: ${Date.now() - stoppedAt} ms`);
          const claim = adopted?.handle.custody ? await adopted.handle.custody().catch(() => undefined) : undefined;
          const same = adopted?.handle.pid === pid && processStartToken(pid) === start && adopted.lifecycleUid === held.lifecycleUid;
          grade(LIVE[6], same && claim?.protocol === 2 && unitActive(unit!), { held: adopted !== undefined, same, protocol: claim?.protocol ?? null, active: unitActive(unit!) });

          if (passed(LIVE[6])) {
            await until(() => model.userTexts.some((text) => text.includes(token)), 90_000);
            await wait(5_000);
            const seen = model.userTexts.filter((text) => text.includes(token)).length;
            grade(LIVE[7], seen === 1, { seen });

            const svc2 = await resolveService(nc, acc.space, "manager", epCaller, { instanceId: m2.state.instanceId });
            const r = await invokeCommand(nc, acc.space, svc2, "despawn", { graceful: true }, { deadlineMs: 60_000, target: { mode: "owner", owner, actor: name, lifecycleUid: held.lifecycleUid } });
            const ended = start !== undefined && await until(() => processStartToken(pid) !== start, 30_000);
            const unitGone = await until(() => !(seatUnits() ?? [unit!]).includes(unit!), 15_000);
            // The record and released reference go when the retirement is confirmed, which can follow the reply.
            const filesGone = await until(() => !existsSync(seatRecordPath(userRoot, acc.space, name)) && readReleasedSeatReference(userRoot, acc.space, name) === undefined, 30_000);
            const recordLeft = !filesGone && existsSync(seatRecordPath(userRoot, acc.space, name));
            const refLeft = !filesGone && readReleasedSeatReference(userRoot, acc.space, name) !== undefined;
            grade(LIVE[8], r.reply.ok === true && ended && unitGone && !recordLeft && !refLeft, { despawned: r.reply.ok === true, ended, unitGone, recordLeft, refLeft });
          }
        }
      }
    }
  }
} catch (error) {
  fatal = true;
  const code = (error as { code?: unknown } | undefined)?.code;
  console.log(`FATAL ${error instanceof Error ? error.name : "error"} code=${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "none"}`);
  if (workerCase) console.log(`FAIL ${stopCell} (fixture or action failed)`);
  if (workflowCase) console.log(error);
} finally {
  if (firstWorker) await killAndAwaitExit(firstWorker, "SIGKILL");
  await sender?.stop().catch(() => {});
  await callerNc?.drain().catch(() => callerNc?.close());
  if (second && !secondStopped) { await second.manager.stop({ withAgents: true }).catch(() => {}); secondStopped = true; }
  if (first && !firstStopped) await first.manager.stop({ withAgents: true }).catch(() => {});
  await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
  await authService?.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await model.close().catch(() => {});
  // Last step: a unit this run recorded by exact name that is still listed is stopped through the user
  // service manager. Nothing else is touched.
  let unitsStopped = 0;
  for (const unit of recordedUnits) {
    if (!(seatUnits() ?? []).includes(unit)) continue;
    if (userctl(["stop", unit])?.status === 0) unitsStopped++;
  }
  console.log(`INFO cotal-seat units this run stopped by exact name after every Manager stopped: ${unitsStopped}`);
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

if (workerCase) {
  const unitsAfter = seatUnits();
  const scopeLeft = unitsAfter === undefined || [...recordedUnits].some((unit) => unitsAfter.includes(unit));
  const ok = crashPassed && !fatal && !scopeLeft;
  if (scopeLeft) console.log(`FAIL ${stopCell} (fixture or action failed: scope cleanup was not confirmed)`);
  else if (!fatal) console.log(`${ok ? "PASS" : "FAIL"} ${stopCell}`);
  emitSentinel({ passed: ok ? 1 : 0, failed: ok ? 0 : 1 });
  process.exitCode = ok ? 0 : 1;
} else if (workflowCase) {
  const left = (seatUnits() ?? [...recordedUnits]).filter((unit) => recordedUnits.has(unit));
  const wanted = endFirst ? 2 : oldRecords || answerFirst || stepFirst ? 5 : 4, good = workflowLines.filter(([, ok]) => ok).length;
  if (left.length) console.log(`FAIL ${left.length} seat scopes are still listed after the run`);
  emitSentinel({ passed: good, failed: Math.max(wanted, workflowLines.length) - good });
  process.exit(good === wanted && !fatal && !left.length ? 0 : 1);
} else {
  if (unitsBefore !== undefined) {
    const unitsAfter = seatUnits();
    grade(LIVE[9], unitsAfter !== undefined && unitsAfter.length === unitsBefore.length, { before: unitsBefore.length, after: unitsAfter?.length ?? null });
  }

  let ok = 0, failed = 0, notReached = 0;
  for (const line of LINES) {
    const value = graded.get(line);
    if (value === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
    else if (value) ok++;
    else failed++;
  }
  console.log(`hosted-custody-handover (${live ? "live" : "stand-in"}): ${ok} passed, ${failed} failed, ${notReached} not reached`);
  process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
}
