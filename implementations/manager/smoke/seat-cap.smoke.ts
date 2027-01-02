/**
 * MANAGER SEAT CAP smoke. Run: pnpm smoke:seat-cap (build first; bin/cotal.ts imports dist).
 *
 * The host ceiling bounds all managed launches. The per-owner cap bounds how many seats one
 * owner can hold and reports that owner's count and remedy when it refuses a launch.
 *
 * WHAT THIS GRADES, against a real broker and Manager. The per-owner cells use real seat processes;
 * cell 6b uses in-memory runtime handles so it can fill the host without starting dozens of processes.
 *   1  THE FIXTURE. The default admits more than the per-owner caps under test, so the per-owner
 *      refusals are not host-ceiling refusals.
 *   2  THE CEILING. Two launches land, the third refuses `resource-exhausted` carrying
 *      {owner, seats, cap} and `not-executed`.
 *   3  NOTHING LEFT BEHIND. The refusal reserves no name and the owner's count is unchanged.
 *   4  THE LIVE SEATS ARE UNTOUCHED. A spawn already running is never affected by a later refusal.
 *   5  RECOVERABLE. Stopping one of that owner's seats admits the next.
 *   6  A RESERVATION, NOT A READ. A concurrent burst past the cap still lands at most `cap`.
 *  6b  HOST CEILING. At the default or a configured ceiling, a burst admits exactly one seat
 *      when one slot remains and there is no per-owner cap.
 *   7  PER OWNER. Seats held for another owner do not count against this one, and the same N+1th
 *      launch succeeds on a manager whose cap is higher — so the cap is the cause, not a
 *      coincidence of the fixture.
 *   8  THE CLI. The real binary exits 2 with the manager's sentence and a remedy, and `--json`
 *      carries CONFLICT, the native code and the three numbers.
 *   9  THE CONNECTOR. `cotal_spawn` renders the manager's own refusal reply as the same sentence.
 *  9b  A RUNNING MANAGER. `cotal manager set --seat-cap` changes the cap while seats run: a raise admits the
 *      next launch, a lower one ends nothing, and a damaged record or a caller without the right changes
 *      neither the file nor the live cap.
 *  10  THE RECORD. A cap set at one start is what the next start reads back, `unlimited` round
 *      trips, and a value that is neither is a usage refusal.
 *
 * WHAT IT CANNOT SEE, said first. Every live seat here belongs to the mesh's one owner, because a
 * static mesh has exactly one; the second owner in cell 7 is PLANTED into the same `agents` map
 * the counter reads, with `userOwner` as the only discriminating field. That grades the count's
 * owner split and the refusal it produces, not a user-auth mesh's provisioning path. Cell 9 drives
 * the connector tool over the manager's OWN reply rather than over the wire, so it grades the
 * relay, not the bearer exchange underneath it.
 */
import { spawn as spawnProc } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isReachable, registry, seatCapFrom, serverConfig, setupSpaceStreams, mintCreds, newIdentity, createSpaceAuth, DEV_OWNER,
  mintLifecycleUid, processStartToken,
  type Connector, type ControlReply, type LaunchOpts, type LaunchSpec, type RuntimeProvider,
} from "@cotal-ai/core";
import {
  authDir, parseSeatCapFlag, readManagerSeatCap, recordManagerSeatCap, recordMesh, saveSpaceAuth,
  SEAT_CAP_UNLIMITED, isCommandFailure,
  canonicalLocalProcessPath, DEFAULT_MANAGER_MAX_AGENTS, inspectManagerMaxAgents, MANAGER_MAX_AGENTS_RECORD, MANAGER_SEAT_CAP_RECORD, MAX_MANAGER_MAX_AGENTS, parseManagerMaxAgentsFlag, readManagerMaxAgents, readManagerMaxSessions, recordManagerMaxAgents,
  acquireMaintenanceLock, maintenanceResumeVersion, readMaintenanceResumeDocument, releaseMaintenanceLock, workspaceSecretStore, writeMaintenanceResumeDocument, type JsonValue,
} from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { launchEnv } from "@cotal-ai/connector-core";
import { parseResumeControlArgs } from "../src/resume.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
// Dev-only smoke import of the sibling package's source, as the auth suites do: the tool spec
// is not on connector-core's published surface, and the point of the cell is the shipped renderer.
import { cotalToolSpecs } from "../../../extensions/connector-core/src/tool-specs.js";
import type { AgentConfig } from "../../../extensions/connector-core/src/config.js";
import { Manager } from "../src/manager.js";
import { SMOKE_BROKER_TOKEN, emitSentinel, freePort, makeSeatRoot, teardownOnSignal } from "@cotal-ai/smoke-kit";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

const CAP = 2;
const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
// The same live-broker guard the sibling CLI suite uses, and for the same reason: this one spawns
// the real binary, which resolves a mesh from the environment before it reads a flag.
const LIVE_HOST = "broker.cotal.ai";
for (const k of ["COTAL_SERVERS", "COTAL_SERVER", "COTAL_CREDS", "COTAL_SPACE"]) delete process.env[k];
for (const [k, v] of Object.entries(process.env))
  if (typeof v === "string" && v.includes(LIVE_HOST)) throw new Error(`refusing to run: ${k} points at the live broker (${v})`);
if (!/^nats:\/\/127\.0\.0\.1:\d+$/.test(SERVERS)) throw new Error(`this suite only runs against an ephemeral loopback broker; got ${SERVERS}`);

const space = `seatcap-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}seatcap-`));
const home = join(dir, "home");
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
// A disposable custody root for this run's seats, read by the pty runtime at construction, so the
// suite's own reap can never reach a seat under the operator's shared `~/.cotal/seats`.
process.env.COTAL_SEAT_ROOT = makeSeatRoot("seatcap-seats-");
// Per-manager name sets. A seat's alias is mesh-wide and its static slot is per-space, so reusing
// one set across the managers below would collide on the alias and the slot, which is not the cap
// under test and would read as one.
const UNCAPPED = ["u1", "u2", "u3"];
const CAPPED = ["c1", "c2", "c3", "c4", "c5"];
const BURST = ["b1", "b2", "b3"];
const ROOMY = ["r1", "r2", "r3"];
const LIVE = ["l1", "l2", "l3", "l4"];
const HOST_SEATS = Array.from({ length: 52 }, (_, i) => `host${i + 1}`);
const PERSONAS = [...UNCAPPED, ...CAPPED, ...BURST, ...ROOMY, ...LIVE, "cli1", ...HOST_SEATS];
/** One workspace root per manager. Two managers of one space sharing a root re-register the same
 *  logical instance, and the second one's startup then tries to verify-evict the first's serve
 *  family through a delivery daemon this suite does not run. Separate roots keep each manager its
 *  own instance, which is also what a multi-manager space looks like. */
const mkRoot = (tag: string, personas = PERSONAS): string => {
  const r = join(dir, tag);
  mkdirSync(join(r, ".cotal", "agents"), { recursive: true });
  for (const n of personas) writeFileSync(join(r, ".cotal", "agents", `${n}.md`), `---\nname: ${n}\nrole: worker\n---\nbody\n`);
  saveSpaceAuth(authDir(r), auth);
  recordMesh({ space, server: SERVERS, root: r, mode: "auth", ts: new Date().toISOString() });
  return r;
};
const root = join(dir, "cap");
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));

const broker = spawnProc("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

// A seat that really joins presence under its manager-assigned id, so a launch settles `started`
// on a real mesh join and the manager holds a real child process for it.
const coreDist = join(import.meta.dirname, "..", "..", "..", "packages", "core", "dist", "index.js");
const JOIN_CHILD = [
  "const{pathToFileURL}=require('node:url');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,creds:require('node:fs').readFileSync(process.env.COTAL_CREDS,'utf8'),lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1<<30);});",
].join("");
const joiner: Connector = {
  kind: "connector", name: "joiner", requires: ["node"],
  buildLaunch: (o: LaunchOpts): LaunchSpec => ({
    command: process.execPath, args: ["-e", JOIN_CHILD],
    env: {
      ...launchEnv(), CORE_DIST: coreDist, COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? SERVERS),
      COTAL_CREDS: o.creds ?? "", COTAL_ID: o.id ?? "", COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "", COTAL_NAME: o.name,
    },
  }),
};
registry.register(joiner);

// The host-capacity cell uses in-memory seat handles so it can fill the Manager without launching
// dozens of processes. The connector uses the ordinary readiness path for an operator prompt.
const capStub = "seat-cap-stub";
const stubConnector: Connector = {
  kind: "connector", name: capStub, requires: ["node"],
  buildLaunch: () => ({ command: process.execPath, args: [] }),
  waitsForOperator: () => "a fixture prompt",
};
const stubRuntime: RuntimeProvider = {
  kind: "runtime", name: capStub, available: () => true,
  create: () => ({
    kind: capStub, streamsTerminal: true,
    spawn(name) {
      let stopped = false;
      return {
        name, kind: capStub, status: () => stopped ? "exited" : "running",
        stop: () => { stopped = true; }, interrupt: () => {},
        attach: () => ({
          cols: 80, rows: 24, backlog: () => Buffer.alloc(0),
          onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {},
        }),
      };
    },
  }),
};
registry.register(stubConnector, stubRuntime);

const TSX = join(import.meta.dirname, "..", "..", "..", "node_modules", ".bin", "tsx");
const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
type Run = { status: number | null; stdout: string; out: string; timedOut: boolean; signal: NodeJS.Signals | null; launchError?: string };
function cotal(args: string[], timeoutMs = 120_000, cwd = root): Promise<Run> {
  return new Promise((res) => {
    const child = spawnProc(TSX, [BIN, ...args], {
      cwd, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", out = "", timedOut = false, settled = false;
    let status: number | null = null, signal: NodeJS.Signals | null = null;
    const done = (r: Run) => { if (settled) return; settled = true; clearTimeout(t); res(r); };
    const t = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("error", (e) => done({ status: null, stdout, out, timedOut, signal: null, launchError: e.message }));
    child.stdout!.on("data", (d: Buffer) => { stdout += d.toString(); out += d.toString(); });
    child.stderr!.on("data", (d: Buffer) => { out += d.toString(); });
    child.on("exit", (s, sg) => { status = s; signal = sg; });
    child.on("close", (s, sg) => done({ status: s ?? status, stdout, out, timedOut, signal: sg ?? signal }));
  });
}
/** Refuse to grade anything but a self-terminated child: every other shape fakes the refusal shape. */
function mustHaveRun(r: Run, what: string): void {
  const why = r.launchError ? `never launched (${r.launchError})`
    : r.timedOut ? "was SIGKILLed by this suite's timeout"
    : r.signal ? `was killed by ${r.signal} from outside this suite`
    : r.status === null ? "ended with neither an exit code nor a signal" : null;
  if (why === null) return;
  process.exitCode = 1;
  throw new Error(`FIXTURE FAILURE, not a product defect: ${what} ${why}.\n${r.out.slice(-800)}`);
}
type Envelope = { outcome: string; error?: { code: string; message: string; remedy?: string; cause?: { code?: string; outcome?: string; detail?: unknown } } };
const envelopeOf = (r: Run): Envelope | undefined => {
  const lines = r.stdout.split("\n").filter(Boolean);
  try { return JSON.parse(lines[lines.length - 1]!) as Envelope; } catch { return undefined; }
};

/** The manager internals this suite reads: the count under test, the refusal it builds, and the
 *  two maps a refused launch must not touch. */
type MgrPriv = {
  managerInstanceId: string;
  agents: Map<string, { name: string; userOwner?: string; handle?: { pid?: number } }>;
  startAgent(opts: { name: string; agent?: string; events?: boolean }): Promise<ControlReply>;
  opStop(args: Record<string, unknown>, caller: string, admin: boolean): Promise<ControlReply>;
  namesCapacity: {
    reserved: Map<string, string>;
    ownerSeats(owner: string): number;
  };
};
const managers: InstanceType<typeof Manager>[] = [];
async function bootManager(workspaceRoot: string, seatCap?: number | typeof SEAT_CAP_UNLIMITED, maxAgents?: number, resumeAttemptId?: string, runtime = "pty"): Promise<InstanceType<typeof Manager>> {
  const mgr = new Manager({ space, servers: SERVERS, runtime, workspaceRoot, seatCap, maxAgents, resumeAttemptId });
  await mgr.start();
  managers.push(mgr);
  return mgr;
}
const priv = (m: InstanceType<typeof Manager>): MgrPriv => m as unknown as MgrPriv;
const spawnSeat = (m: InstanceType<typeof Manager>, name: string): Promise<ControlReply> =>
  priv(m).startAgent({ name, agent: "joiner", events: false });

async function exerciseLiveLimits(raised: InstanceType<typeof Manager>, raisedRoot: string): Promise<boolean> {
  const instanceId = priv(raised).managerInstanceId;
  const context = { root: raisedRoot, space };
  const path = canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context);
  const receipt = async (value: number, explicit = true) => {
    const r = await cotal(["manager", "set", "--max-agents", String(value), "--space", space,
      ...(explicit ? ["--instance", instanceId] : []), "--json"], 120_000, raisedRoot);
    mustHaveRun(r, "manager set");
    return { run: r, body: JSON.parse(r.stdout) };
  };
  const snapshot = () => [...priv(raised).agents.values()].slice(0, 50).map(({ name, handle }) => {
    const pid = handle?.pid;
    return { name, pid, start: pid === undefined ? undefined : processStartToken(pid) };
  });
  for (const name of HOST_SEATS.slice(0, 50)) {
    const r = await spawnSeat(raised, name);
    if (!r.ok) { check("the default Manager starts 50 PTY seats", false, r); return false; }
  }
  const original = snapshot();
  const continuous = () => JSON.stringify(original) === JSON.stringify(snapshot());
  check("50 running PTY seats have distinct PIDs and OS start times", original.length === 50
    && new Set(original.map(row => row.pid)).size === 50 && original.every(row => row.pid && (process.platform === "win32" || row.start)), original);
  const next = HOST_SEATS[50]!;
  const full = await spawnSeat(raised, next);
  check("a 50-slot Manager initially refuses seat 51", !full.ok && full.error?.includes("50 of 50 slots") === true, full);

  const id = newIdentity(), uid = mintLifecycleUid();
  const creds = await mintCreds(auth, id, "manager-caller", { lifecycleUid: uid, managerInstanceId: instanceId, capabilities: ["admin"] });
  const denied = await askManager({ versionSkew: detail => detail, roster: async () => [] }, space, SERVERS,
    "setLimits", { maxAgents: 60 }, { creds, epCaller: { owner: DEV_OWNER, actor: id.id, uid } }, "owner", undefined, { instanceId });
  check("a managed caller with an admin scope still cannot change host settings", !denied.ok
    && denied.code === "permission-denied" && readManagerMaxAgents(context) === undefined && continuous(), denied);

  writeFileSync(path, "{broken", { mode: 0o600 });
  const corrupt = await receipt(60);
  const stillFull = await spawnSeat(raised, next);
  check("a corrupt record is refused and neither the file nor the live limit changes", corrupt.run.status !== 0
    && corrupt.body.error?.code === "SCHEMA_INVALID" && readFileSync(path, "utf8") === "{broken"
    && !stillFull.ok && stillFull.error?.includes("50 of 50 slots") === true, corrupt.run.out);
  recordManagerMaxAgents(context, 50);

  const lower = await receipt(40, false);
  const belowOccupancy = await spawnSeat(raised, next);
  check("lowering to 40 leaves 50 exact PTY processes running and refuses a new seat", lower.run.status === 0
    && lower.body.result?.maxAgents === 40 && lower.body.result?.admissionsBlocked === true
    && readManagerMaxAgents(context) === 40 && raised.hostedSeatCount() === 50 && continuous()
    && !belowOccupancy.ok && belowOccupancy.error?.includes("50 of 40 slots") === true, lower.run.out);
  const higher = await receipt(60);
  const extra = await spawnSeat(raised, next);
  const admitted = higher.run.status === 0 && higher.body.result?.maxAgents === 60 && readManagerMaxAgents(context) === 60
    && higher.body.result?.admissionsBlocked === false && extra.ok && raised.hostedSeatCount() === 51 && continuous();
  check("raising to 60 keeps the 50 exact PTY processes and admits seat 51", admitted, { higher: higher.run.out, extra });
  if (!admitted) return false;
  const saved = await receipt(40);
  const refused = await spawnSeat(raised, HOST_SEATS[51]!);
  check("a lowered limit saves while all 51 seats stay running", saved.run.status === 0 && readManagerMaxAgents(context) === 40
    && raised.hostedSeatCount() === 51 && !refused.ok && refused.error?.includes("51 of 40 slots") === true, saved.run.out);
  return true;
}

/** The per-owner cap of a running Manager, changed by the real command while its seats run. */
async function exerciseLiveSeatCap(mgr: InstanceType<typeof Manager>, liveRoot: string): Promise<void> {
  const M = priv(mgr), context = { root: liveRoot, space };
  const path = canonicalLocalProcessPath(MANAGER_SEAT_CAP_RECORD, context);
  const set = async (...flags: string[]) => {
    const r = await cotal(["manager", "set", ...flags, "--space", space, "--instance", M.managerInstanceId, "--json"], 120_000, liveRoot);
    mustHaveRun(r, "manager set");
    return { status: r.status, body: JSON.parse(r.stdout) as { result?: { seatCap?: unknown; maxAgents?: unknown }; error?: { code: string; message: string } }, out: r.out };
  };
  const limits = (r: Awaited<ReturnType<typeof set>>) => r.body.result as { seatCap?: unknown; maxAgents?: unknown; maxSessions?: unknown } | undefined;
  const pids = () => LIVE.flatMap((name) => { const pid = M.agents.get(name)?.handle?.pid; return pid === undefined ? [] : [{ name, pid, start: processStartToken(pid) }]; });
  const same = (earlier: ReturnType<typeof pids>) => JSON.stringify(pids().slice(0, earlier.length)) === JSON.stringify(earlier);
  for (const name of LIVE.slice(0, CAP)) { const r = await spawnSeat(mgr, name); if (!r.ok) throw new Error(`live cap fixture: ${r.error}`); }
  const two = pids();
  const over = await spawnSeat(mgr, LIVE[2]!);
  check("the running Manager refuses the launch over its cap first", two.length === CAP && !over.ok && seatCapFrom(over)?.cap === CAP, over);

  const id = newIdentity(), uid = mintLifecycleUid();
  const creds = await mintCreds(auth, id, "manager-caller", { lifecycleUid: uid, managerInstanceId: M.managerInstanceId, capabilities: ["admin"] });
  const ask = (change: Record<string, unknown>) => askManager({ versionSkew: (detail) => detail, roster: async () => [] }, space, SERVERS,
    "setLimits", change, { creds, epCaller: { owner: DEV_OWNER, actor: id.id, uid } }, "owner", undefined, { instanceId: M.managerInstanceId });
  const denied = await ask({ seatCap: 9 });
  check("a managed caller with an admin scope can't change the cap", !denied.ok && denied.code === "permission-denied" && readManagerSeatCap(context) === undefined, denied);
  const both = await ask({ seatCap: 9, maxAgents: 60 });
  check("one call can't change two limits", !both.ok && both.code === "bad-request" && both.answered !== true, both);

  writeFileSync(path, "{broken", { mode: 0o600 });
  const damaged = await set("--seat-cap", "3");
  const still = await spawnSeat(mgr, LIVE[2]!);
  check("a damaged record is refused, and neither the file nor the live cap changes", damaged.status !== 0 && damaged.body.error?.code === "SCHEMA_INVALID"
    && readFileSync(path, "utf8") === "{broken" && !still.ok && seatCapFrom(still)?.cap === CAP, damaged.out);
  recordManagerSeatCap(context, CAP);

  const raised = await set("--seat-cap", "3");
  const third = await spawnSeat(mgr, LIVE[2]!);
  check("raising it to 3 admits the next launch and keeps the running processes", raised.status === 0 && raised.body.result?.seatCap === 3
    && readManagerSeatCap(context) === 3 && third.ok && same(two), { set: raised.out, third });
  const three = pids();
  const lowered = await set("--seat-cap", "1");
  const refused = await spawnSeat(mgr, LIVE[3]!);
  check("lowering it to 1 ends none of the three and refuses the next launch", lowered.status === 0 && readManagerSeatCap(context) === 1 && three.length === 3
    && same(three) && !refused.ok && seatCapFrom(refused)?.seats === 3 && seatCapFrom(refused)?.cap === 1, { set: lowered.out, refused });
  const slots = await set("--max-agents", "49");
  check("changing the slot limit leaves the cap alone", slots.status === 0 && slots.body.result?.maxAgents === 49 && slots.body.result.seatCap === 1 && readManagerSeatCap(context) === 1, slots.out);
  const open = await set("--seat-cap", "unlimited");
  const fourth = await spawnSeat(mgr, LIVE[3]!);
  check("unlimited lifts it again", open.status === 0 && open.body.result?.seatCap === SEAT_CAP_UNLIMITED && readManagerSeatCap(context) === SEAT_CAP_UNLIMITED && fourth.ok && same(three), { set: open.out, fourth });
  const sessions = await set("--max-sessions", "7");
  check("the session ceiling changes through the same command, and leaves the two others alone", sessions.status === 0 && limits(sessions)?.maxSessions === 7 && limits(sessions)?.maxAgents === 49
    && limits(sessions)?.seatCap === SEAT_CAP_UNLIMITED && JSON.stringify(readManagerMaxSessions(context)) === JSON.stringify({ maxSessions: 7, start: null }) && same(three), sessions.out);
  for (const flags of [["--seat-cap", "0"], ["--max-sessions", "0"], ["--seat-cap", "2", "--max-agents", "60"], ["--max-sessions", "2", "--max-agents", "60"], []]) {
    const usage = await set(...flags);
    check(`manager set ${flags.join(" ") || "without a limit"} is a usage refusal`, usage.status !== 0 && usage.body.error?.code === "USAGE_INVALID" && readManagerSeatCap(context) === SEAT_CAP_UNLIMITED, usage.out);
  }
}

async function checkWideRestart(raisedRoot: string): Promise<void> {
  const raised = await bootManager(raisedRoot);
  if (!await exerciseLiveLimits(raised, raisedRoot)) return;
  const lifecycles = new Map(raised.hostedAgents().map(row => [row.name, row.lifecycleUid]));
  const lock = acquireMaintenanceLock(raisedRoot);
  let descriptor: ReturnType<typeof writeMaintenanceResumeDocument> | undefined;
  try {
    const cut = await raised.preserveState({ attemptId: "wide-restart", persistInventory: async inventory => {
      const wire = JSON.parse(JSON.stringify(inventory)) as JsonValue;
      descriptor = writeMaintenanceResumeDocument(lock, { version: maintenanceResumeVersion(wire), inventory: wire, launch: { space } });
    } });
    check("the live writer preserves all 51 seats before it exits", cut.ok && cut.inventory.agents.length === 51 && descriptor?.version === 2, cut.failures);
    if (!cut.ok || !descriptor) return;
  } finally { releaseMaintenanceLock(lock); }
  await raised.stop();
  await wait(7_000);
  const attemptId = "wide-restart";
  const saved = readManagerMaxAgents({ root: raisedRoot, space });
  check("the restart reads the Manager's last live setting", saved === 40);
  const restarted = await bootManager(raisedRoot, undefined, saved, attemptId);
  const document = readMaintenanceResumeDocument(raisedRoot, descriptor);
  const activation = restarted as unknown as {
    opResumePreserved(args: unknown): Promise<ControlReply>;
    opCommitResume(args: unknown): Promise<ControlReply>;
    opFinalizeResume(args: unknown): Promise<ControlReply>;
  };
  const resume = await activation.opResumePreserved(parseResumeControlArgs({ attemptId, inventory: document.inventory }));
  const rows = restarted.hostedAgents();
  check("the replacement restores all 51 live PTY seats under their exact lifecycles", resume.ok && rows.length === 51
    && rows.every(row => row.state === "running" && lifecycles.get(row.name) === row.lifecycleUid), resume.error);
  if (!resume.ok) return;
  const commit = await activation.opCommitResume({ attemptId });
  const final = commit.ok ? await activation.opFinalizeResume({ attemptId, durableCommitToken: (commit.data as { durableCommitToken: string }).durableCommitToken }) : commit;
  check("the replacement commits and finalizes the exact wide inventory", final.ok, final.error);
  const refuse = await spawnSeat(restarted, HOST_SEATS[51]!);
  check("the replacement refuses new seats without ending retained seats", !refuse.ok && refuse.error?.includes("51 of 40 slots") === true
    && restarted.hostedSeatCount() === 51, refuse);
}

try {
  let up = false;
  for (let i = 0; i < 80; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  // ---- 1. THE FIXTURE ------------------------------------------------------------------------
  // Without this, every refusal below could be the host ceiling in disguise and the suite would
  // read the same. An uncapped manager must admit MORE than the cap under test.
  console.log("1. an uncapped manager admits more than the cap under test");
  const open = await bootManager(mkRoot("uncapped"));
  const admitted: ControlReply[] = [];
  for (const n of UNCAPPED) admitted.push(await spawnSeat(open, n));
  check(`the default admits ${CAP + 1} seats for one owner, so nothing below is the host ceiling`,
    admitted.every((r) => r.ok), admitted.map((r) => ({ ok: r.ok, error: r.error })));
  check("and the mesh's one owner is what holds them",
    priv(open).namesCapacity.ownerSeats(DEV_OWNER) === 3, priv(open).namesCapacity.ownerSeats(DEV_OWNER));
  await open.stop();
  managers.splice(managers.indexOf(open), 1);

  // ---- 2. THE CEILING ------------------------------------------------------------------------
  console.log(`\n2. a manager with --seat-cap ${CAP} admits ${CAP} and refuses the next`);
  mkRoot("cap");
  const mgr = await bootManager(root, CAP);
  const M = priv(mgr);
  const first = await spawnSeat(mgr, CAPPED[0]!);
  const second = await spawnSeat(mgr, CAPPED[1]!);
  check(`the first ${CAP} launches land`, first.ok && second.ok, { first: first.error, second: second.error });
  const refused = await spawnSeat(mgr, CAPPED[2]!);
  check("the next one is refused", refused.ok === false, refused);
  check("under the resource-exhausted code, not the generic precondition", refused.code === "resource-exhausted", refused.code);
  const facts = seatCapFrom(refused);
  check("carrying the seat-cap marker with the owner, its count and the cap",
    facts?.owner === DEV_OWNER && facts?.seats === CAP && facts?.cap === CAP, facts);
  check("and a sentence that states all three and names the remedy",
    typeof refused.error === "string"
      && refused.error.includes(`holds ${CAP} of the ${CAP} seats`)
      && refused.error.includes(DEV_OWNER)
      && refused.error.includes("stop one of that owner's seats")
      && refused.error.includes("higher seat cap"), refused.error);

  // ---- 3. THE REFUSAL LEFT NOTHING BEHIND ----------------------------------------------------
  console.log("\n3. the refusal is not a half-launch");
  check("no name was reserved for it", !M.namesCapacity.reserved.has(CAPPED[2]!), [...M.namesCapacity.reserved.keys()]);
  check("no seat was added", !M.agents.has(CAPPED[2]!), [...M.agents.keys()]);
  check("and the owner's count is what it was before the attempt", M.namesCapacity.ownerSeats(DEV_OWNER) === CAP, M.namesCapacity.ownerSeats(DEV_OWNER));

  // ---- 4. THE LIVE SEATS ---------------------------------------------------------------------
  console.log("\n4. a spawn already running is never affected");
  const live = [...M.agents.keys()].sort();
  check("both admitted seats are still supervised after the refusal", live.join(",") === `${CAPPED[0]},${CAPPED[1]}`, live);

  // ---- 5. RECOVERABLE ------------------------------------------------------------------------
  console.log("\n5. stopping one of that owner's seats admits the next");
  const stopped = await M.opStop({ name: CAPPED[0]! }, `${DEV_OWNER}.smoke`, true);
  check("the stop is accepted", stopped.ok !== false, stopped);
  for (let i = 0; i < 100 && M.namesCapacity.ownerSeats(DEV_OWNER) >= CAP; i++) await wait(50);
  const readmitted = await spawnSeat(mgr, CAPPED[3]!);
  check("and the launch that was refused a moment ago now lands", readmitted.ok === true, readmitted.error);

  // ---- 6. A RESERVATION, NOT A CHECK-THEN-ACT READ -------------------------------------------
  // The count a launch reads must be the one its reservation lands against. Issued together, these
  // all read before any of the others could place a seat; only a reservation-shaped gate bounds them.
  console.log("\n6. a concurrent burst past the cap still lands at most the cap");
  const burstMgr = await bootManager(mkRoot("burst"), CAP);
  const B = priv(burstMgr);
  const burst = await Promise.all(BURST.map((n) => spawnSeat(burstMgr, n)));
  const landed = burst.filter((r) => r.ok).length;
  check(`at most ${CAP} of 3 concurrent launches landed`, landed <= CAP, { landed, errors: burst.map((r) => r.error) });
  check("and every refusal among them is the seat cap, not a name collision",
    burst.filter((r) => !r.ok).every((r) => seatCapFrom(r) !== undefined), burst.filter((r) => !r.ok).map((r) => r.error));
  check("the owner holds no more seats than the cap", B.namesCapacity.ownerSeats(DEV_OWNER) <= CAP, B.namesCapacity.ownerSeats(DEV_OWNER));
  await burstMgr.stop();
  managers.splice(managers.indexOf(burstMgr), 1);

  for (const maxAgents of [undefined, 4]) {
    const ceiling = maxAgents ?? DEFAULT_MANAGER_MAX_AGENTS;
    const tag = maxAgents === undefined ? "default" : "configured";
    console.log(`\n6b. a concurrent burst takes only the last host slot (${tag} limit: ${ceiling})`);
    const fillNames = Array.from({ length: ceiling - 1 }, (_, i) => `host_${tag}_fill_${i + 1}`);
    const hostBurstNames = Array.from({ length: 5 }, (_, i) => `host_${tag}_burst_${i + 1}`);
    const hostRoot = mkRoot(`host-burst-${tag}`, [...fillNames, ...hostBurstNames]);
    const hostMgr = await bootManager(hostRoot, SEAT_CAP_UNLIMITED, maxAgents, undefined, capStub);
    const H = priv(hostMgr);
    const startHostSeat = (name: string) => hostMgr.startAgent({ name, agent: capStub, events: false });
    for (let i = 0; i < fillNames.length; i += hostBurstNames.length) {
      const fill = await Promise.all(fillNames.slice(i, i + hostBurstNames.length).map(startHostSeat));
      const refusal = fill.find((reply) => !reply.ok);
      if (refusal) throw new Error(`host capacity fixture could not fill to one free slot: ${refusal.error}`);
    }
    check("the manager has exactly one free slot before the burst",
      H.agents.size === ceiling - 1 && H.namesCapacity.reserved.size === 0, H.agents.size);
    const hostBurst = await Promise.all(hostBurstNames.map(startHostSeat));
    const hostLanded = hostBurst.filter((r) => r.ok).length;
    const hostErrors = hostBurst.filter((r) => !r.ok).map((r) => r.error);
    check("exactly one of five concurrent launches landed", hostLanded === 1, { landed: hostLanded, errors: hostErrors });
    check("the other four got the usual host capacity refusal",
      hostErrors.length === 4 && hostErrors.every((error) => error?.startsWith(`at capacity (${ceiling} of ${ceiling} slots:`)), hostErrors);
    check("the manager holds exactly the host ceiling, with no reservations left",
      H.agents.size === ceiling && H.namesCapacity.reserved.size === 0, { managed: H.agents.size, reserved: H.namesCapacity.reserved.size });
    await hostMgr.stop();
    managers.splice(managers.indexOf(hostMgr), 1);
  }

  // ---- 7. PER OWNER, NOT GLOBAL ---------------------------------------------------------------
  // A static mesh has one owner, so the second one is PLANTED into the same `agents` map the count
  // reads, with `userOwner` as the only field that differs. If the count ignored it, the refusal
  // below would name the planted seats in its total and this cell would go red.
  console.log("\n7. the cap counts one owner's seats, not the manager's");
  const OTHER = "u_zzzzzzzzzzzzzzzzzzzzzzzzzz";
  const before = M.namesCapacity.ownerSeats(DEV_OWNER);
  for (const n of ["planted_1", "planted_2", "planted_3"]) M.agents.set(n, { name: n, userOwner: OTHER });
  check("another owner's seats do not move this owner's count", M.namesCapacity.ownerSeats(DEV_OWNER) === before, { before, now: M.namesCapacity.ownerSeats(DEV_OWNER) });
  check("they are counted against the owner that holds them", M.namesCapacity.ownerSeats(OTHER) === 3, M.namesCapacity.ownerSeats(OTHER));
  const stillRefused = await spawnSeat(mgr, CAPPED[4]!);
  const stillFacts = seatCapFrom(stillRefused);
  check("and this owner's refusal names its own count, not the manager's total",
    stillRefused.ok === false && stillFacts?.seats === before && stillFacts?.cap === CAP, { reply: stillRefused.error, stillFacts });
  for (const n of ["planted_1", "planted_2", "planted_3"]) M.agents.delete(n);
  // The cap is the CAUSE: the same N+1th launch, on a manager that admits more, succeeds.
  const higher = await bootManager(mkRoot("roomy"), CAP + 2);
  const roomyReplies: ControlReply[] = [];
  for (const n of ROOMY) roomyReplies.push(await spawnSeat(higher, n));
  check(`the launch this cap refused lands on a manager whose cap is ${CAP + 2}`,
    roomyReplies.every((r) => r.ok), roomyReplies.map((r) => r.error));
  await higher.stop();
  managers.splice(managers.indexOf(higher), 1);

  // ---- 8. THE CLI ------------------------------------------------------------------------------
  // The real binary against the real manager: the chain from the reply's marker to the exit code,
  // the sentence and the numbers a script reads is only covered by running it.
  console.log("\n8. `cotal spawn -d` over the cap");
  const cli = await cotal(["spawn", "-d", "cli1", "--agent", "joiner", "--no-events", "--on", M.managerInstanceId, "--space", space, "--json"]);
  mustHaveRun(cli, "the over-cap `cotal spawn -d`");
  check("it exits 2, a refusal at a known boundary before any effect", cli.status === 2, { status: cli.status, tail: cli.out.slice(-400) });
  const env = envelopeOf(cli);
  check("its outcome is refused and its code is CONFLICT", env?.outcome === "refused" && env?.error?.code === "CONFLICT", env?.error);
  check("the sentence is the manager's own, with all three facts",
    env?.error?.message.includes(`holds ${CAP} of the ${CAP} seats`) === true && env?.error?.message.includes(DEV_OWNER) === true, env?.error?.message);
  check("and a remedy naming what this owner can do and what the operator can do",
    env?.error?.remedy?.includes("cotal stop --name") === true && env?.error?.remedy?.includes("--seat-cap") === true, env?.error?.remedy);
  check("--json carries the native code and the three numbers",
    env?.error?.cause?.code === "resource-exhausted" && env?.error?.cause?.outcome === "not-executed"
      && JSON.stringify(env?.error?.cause?.detail) === JSON.stringify({ owner: DEV_OWNER, seats: CAP, cap: CAP }),
    env?.error?.cause);

  // ---- 9. THE CONNECTOR ------------------------------------------------------------------------
  // The tool renders the manager's OWN reply, captured above, so the input to this cell comes from
  // the real producer rather than from a reply this suite wrote to match.
  console.log("\n9. cotal_spawn surfaces the same sentence");
  // An open-mesh caller config: `cotal_spawn` is advertised to an authed agent only when it holds
  // the `spawn` capability, which is the wire boundary this mirrors, not the subject of this cell.
  const toolConfig: AgentConfig = {
    space, name: "smoke-caller", servers: SERVERS, kind: "agent", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [],
  };
  const spawnTool = cotalToolSpecs(toolConfig, "smoke").find((t) => t.name === "cotal_spawn");
  check("the cotal_spawn tool exists to render it", spawnTool !== undefined);
  const rendered = await spawnTool!.run({ spawn: async () => refused } as never, toolConfig, { name: CAPPED[2]! });
  check("it reports an error rather than a launch", rendered.isError === true, rendered);
  check("and its text carries the manager's sentence verbatim", rendered.text.includes(refused.error!), rendered.text);

  console.log("\n9b. the cap of a running Manager changes while its seats run");
  const liveRoot = mkRoot("live-cap");
  const liveMgr = await bootManager(liveRoot, CAP);
  await exerciseLiveSeatCap(liveMgr, liveRoot);
  await liveMgr.stop();
  managers.splice(managers.indexOf(liveMgr), 1);

  // ---- 10. THE RECORD ---------------------------------------------------------------------------
  // A cap an operator set is a decision, not a derivable fact: a bare restart, a repair or a
  // `spawn -f` that relaunches the manager must not silently reopen the host to one owner.
  console.log("\n10. the cap a start records is what the next start reads");
  const ctx = { root: join(dir, "recorded"), space };
  mkdirSync(join(ctx.root, ".cotal"), { recursive: true });
  check("nothing recorded yet reads as undefined, so the default stands", readManagerSeatCap(ctx) === undefined);
  recordManagerSeatCap(ctx, 7);
  check("a number round trips", readManagerSeatCap(ctx) === 7, readManagerSeatCap(ctx));
  recordManagerSeatCap(ctx, SEAT_CAP_UNLIMITED);
  check("and so does unlimited", readManagerSeatCap(ctx) === SEAT_CAP_UNLIMITED, readManagerSeatCap(ctx));
  check("the flag parses a positive integer", parseSeatCapFlag("--seat-cap", "4") === 4);
  check("the flag parses unlimited", parseSeatCapFlag("--seat-cap", "unlimited") === SEAT_CAP_UNLIMITED);
  check("an absent flag stays undefined so the recorded value applies", parseSeatCapFlag("--seat-cap", undefined) === undefined);
  for (const bad of ["0", "-1", "abc", "2.5", ""]) {
    let refusal: unknown;
    try { parseSeatCapFlag("--seat-cap", bad); } catch (e) { refusal = e; }
    check(`--seat-cap ${JSON.stringify(bad)} is a usage refusal, never a silent ceiling`,
      isCommandFailure(refusal) && refusal.code === "USAGE_INVALID", refusal);
  }
  const hostMax = priv(await bootManager(mkRoot("host-max"), undefined, 1));
  const firstHostSeat = await hostMax.startAgent({ name: "host1", agent: "joiner", events: false });
  const full = await hostMax.startAgent({ name: "host2", agent: "joiner", events: false });
  check("configured host ceiling refuses the next live spawn with its own remedy", firstHostSeat.ok && !full.ok
    && full.error?.includes("1 of 1 slots: 1 managed, 0 reserved, 0 cooling") === true
    && full.error.includes("--max-agents") && hostMax.agents.size === 1, full);
  const raisedRoot = mkRoot("host-raised");
  const delivery = await bootDeliveryDaemon({ space, servers: SERVERS, auth, reloadStoreIdentity: workspaceSecretStore(raisedRoot).identity });
  const beforeWide = managers.length;
  try { await checkWideRestart(raisedRoot); }
  finally {
    for (const manager of managers.slice(beforeWide)) await manager.stop({ withAgents: true }).catch(() => {});
    await delivery.stop();
  }
  check("host setting uses a separate root record", readManagerMaxAgents(ctx) === undefined);
  recordManagerMaxAgents(ctx, MAX_MANAGER_MAX_AGENTS);
  check("the protected host record round-trips independently of the per-owner record", readManagerMaxAgents(ctx) === MAX_MANAGER_MAX_AGENTS && readManagerSeatCap(ctx) === SEAT_CAP_UNLIMITED);
  for (const bad of ["unlimited", "0", String(MAX_MANAGER_MAX_AGENTS + 1)]) {
    let refusal: unknown;
    try { parseManagerMaxAgentsFlag(bad); } catch (error) { refusal = error; }
    check(`host flag rejects ${bad} with the supported range`, isCommandFailure(refusal) && refusal.code === "USAGE_INVALID" && refusal.message.includes(String(MAX_MANAGER_MAX_AGENTS)));
  }
  writeFileSync(canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, ctx), "{broken", { mode: 0o600 });
  let corrupt: unknown;
  try { readManagerMaxAgents(ctx); } catch (error) { corrupt = error; }
  check("the protected reader reports corruption and startup inspection provides a repair warning", isCommandFailure(corrupt) && corrupt.code === "SCHEMA_INVALID"
    && inspectManagerMaxAgents(ctx).warning?.includes("cotal up --max-agents") === true);
  recordManagerMaxAgents(ctx, 51);
  check("an explicit startup setting can replace bad record bytes", readManagerMaxAgents(ctx) === 51);
} finally {
  for (const m of managers) { try { await m.stop(); } catch { /* teardown */ } }
  releaseBroker();
  broker.kill("SIGKILL");
}

console.log(`\n${fail === 0 ? "✓" : "✗"} seat-cap: ${pass} passed, ${fail} failed`);
emitSentinel({ passed: pass, failed: fail });
process.exit(fail === 0 ? 0 : 1);
