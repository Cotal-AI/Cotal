/**
 * A hosted Manager unit takes state-changing control frames only from the supervisor its service
 * manager attests.
 *
 * Runs the real `serveManagerUnit` in child processes over a synthetic ManagerHost. The host listens
 * on a real Unix socket, so every peer identity is the kernel's. Its `supervisor` attestation is read
 * from a file this suite writes, which stands in for the service manager. Peers are small node
 * processes this suite starts. No daemon, no systemd and no seat are involved; the real service
 * manager is exercised by a separate live suite.
 *
 * What the unit requires:
 * - every daemon-only state change (`stop`, `hold-workflows`, `hold-service`, `prepare`, `abort`) is
 *   accepted only from the peer whose pid and start token the attestation names AND the lifetime
 *   record names: both checks, neither alone;
 * - the intended supervisor is pinned at launch (service unit and invocation, verified against the
 *   attestation before the unit serves); a unit with no pins, or with pins the attestation contradicts,
 *   still starts and answers reads, refuses every guarded frame, and reports itself unpinned;
 * - the `machine-agents` read keeps its own, wider contract;
 * - a missing, inconsistent or unsupported attestation refuses, and a refused frame has no effect: no
 *   reply, no stop, nothing handed to the Manager, no supervisor-change notice;
 * - the supervisor changes only after a new invocation is attested and the previously accepted
 *   supervisor's exit is proved; a connection opened before that change, and a frame still waiting
 *   for its decision when the change is made, are refused; the Manager hears the change once, just
 *   before the new supervisor's first frame, and a reconnect alone produces no second notice;
 * - a request for an agent's terminal is taken from any process of this account that holds the unit's
 *   nonce; its connection goes to the Manager and stays open, and a malformed one never gets there;
 * - an accepted `stop` ends the unit also while its Manager still starts and nothing listens for a
 *   stop in it, and reaches a Manager that listens once, also when whoever asked closes late.
 *
 * Run: pnpm smoke:manager-unit-supervisor
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect as connectSocket } from "node:net";
import { createInterface } from "node:readline";
import { processStartToken } from "@cotal-ai/seat";
import { listenUnixManager } from "../daemon/manager-host-unix.js";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") {
  console.log(`MANAGER UNIT SUPERVISOR COMPLETE on ${process.platform}: Linux peer credentials only (no skip-as-pass)`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (predicate: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await wait(25);
  return predicate();
};

// Short enough for the unit sockets inside it to fit a Unix socket path.
const root = makeSeatRoot("us-");
const state = join(root, "state");
const runtime = join(root, "run");
for (const dir of [state, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const paths = { dir: runtime, socket: join(runtime, "daemon.sock"), state, lock: join(state, "daemon.lock") };
const attestation = join(root, "attestation.json");
const VERSION = "0.0.0";
const INVOCATION_1 = randomBytes(16).toString("hex");
const INVOCATION_2 = randomBytes(16).toString("hex");
const INVOCATION_3 = randomBytes(16).toString("hex");
const SUPERVISOR_UNIT = "cotal-daemon-supervisor-test.service";
const holdReads = join(root, "hold-reads");
const holdLaunch = join(root, "hold-launch");
const peerBirthStale = join(root, "peer-birth-stale");
const peerBirthNone = join(root, "peer-birth-none");
const GUARDED = ["stop", "hold-workflows", "hold-service", "prepare", "abort"] as const;
type Guarded = (typeof GUARDED)[number];

const children = new Set<ChildProcess>();
let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
process.once("SIGINT", () => { cleanup(); process.exit(130); });
process.once("SIGTERM", () => { cleanup(); process.exit(143); });
const watchdog = setTimeout(() => {
  console.log("  ✗ FAIL: the run passed its 90 s cap");
  cleanup();
  process.exit(1);
}, 90_000);
watchdog.unref();

const unitEntry = new URL("../daemon/manager-unit.ts", import.meta.url).href;
const unixEntry = new URL("../daemon/manager-host-unix.ts", import.meta.url).href;
const receiverEntry = new URL("../../implementations/manager/src/parent-generation.ts", import.meta.url).href;
/**
 * The unit's main: the real serveManagerUnit over a host whose attestation is a file (each read waits
 * while the hold file exists), or, in mode `unsupported`, a host with no attestation method. The
 * launch pins come from argv (`-` for none). Every effect a frame can have (the stop signal, a frame
 * handed to the Manager) is appended to the events file. In mode `starting` nothing listens for a stop.
 */
const FIXTURE = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { serveManagerUnit } from ${JSON.stringify(unitEntry)};
import { listenUnixManager } from ${JSON.stringify(unixEntry)};
import { parentGenerationHandler } from ${JSON.stringify(receiverEntry)};
const [mode, dir, pinUnit, pinInvocation] = process.argv.slice(2, 6);
const pins = pinUnit === "-" ? undefined : { unit: pinUnit, invocation: pinInvocation };
const record = (event) => appendFileSync(dir + "/events.jsonl", JSON.stringify(event) + "\\n");
if (mode !== "starting") process.on("SIGTERM", () => record({ kind: "stop-signal" }));
setInterval(() => {}, 1000);
const where = { file: dir + "/manager-unit.json", identity: dir + "/manager-unit.json.pid", socket: dir + "/m.sock", unit: "cotal-manager-" + mode + ".service" };
const refuse = async () => { throw new Error("not used by this suite"); };
const host = {
  location: () => where,
  readRecord: (file) => JSON.parse(readFileSync(file, "utf8")),
  assertAvailable: async () => {}, prepareLaunch: async () => {}, launch: refuse, alive: () => true, inactive: async () => false,
  reap: () => {}, verify: refuse, signal: refuse, stop: refuse, connect: refuse,
  // Stand-ins for the occurrence the listener captured at acceptance: an earlier one, or none it could prove.
  listen: (w, receive) => listenUnixManager(w.socket, (socket, readPeer) => receive(socket, () => {
    const peer = readPeer();
    if (!peer) return peer;
    if (existsSync(${JSON.stringify(peerBirthStale)})) return { ...peer, birth: "1" };
    if (existsSync(${JSON.stringify(peerBirthNone)})) return { pid: peer.pid };
    return peer;
  })),
  ownIdentity: () => ({ invocation: "0123456789abcdef0123456789abcdef" }),
};
let reads = 0;
if (mode !== "unsupported" && mode !== "terminals") host.supervisor = async () => {
  while (existsSync(${JSON.stringify(holdReads)})) await new Promise((r) => setTimeout(r, 20));
  // The unit's first read (its launch read) waits on the hold-launch latch; it is recorded when it starts.
  if (++reads === 1 && existsSync(${JSON.stringify(holdLaunch)})) {
    record({ kind: "launch-read-held" });
    while (existsSync(${JSON.stringify(holdLaunch)})) await new Promise((r) => setTimeout(r, 20));
  }
  const raw = readFileSync(${JSON.stringify(attestation)}, "utf8");
  if (!raw.trim()) throw new Error("the service manager attests no supervisor");
  return JSON.parse(raw);
};
const control = await serveManagerUnit(${JSON.stringify(root)}, mode, ${JSON.stringify(paths)}, ${JSON.stringify(VERSION)}, where.unit, host, pins);
if (mode === "receiver") {
  // The Manager's real parent receiver over a Manager stand-in whose holds are recorded as they change.
  let service = false, workflow = false;
  const state = () => record({ kind: "hold-state", service, workflow });
  const generation = parentGenerationHandler({
    hostedRunId: () => undefined, hostedSeatCount: () => 0,
    hostedWorkflowEffectInFlight: () => false, armWorkflowGate: () => true, disarmWorkflowGate: () => true, releaseWorkflowsForMove: () => "ok" as const,
    releaseCustodiedSeats: async () => ({ ok: true, counts: { held: 0, notHeld: 0, noReply: 0 }, words: [] }), reclaimReleasedSeats: async () => {},
    holdWorkflowStarts: (held) => { workflow = held; state(); return true; },
    holdServiceAdmission: async (held) => { service = held; state(); return true; },
    preparePreservation: async (attemptId) => ({ attemptId, ok: true, state: "prepared", inventory: { version: "cotal-manager-resume/v2", space: "receiver", createdAt: new Date().toISOString(), agents: [] }, failures: [] }),
    abortPreservation: () => {},
  }, (frame) => control.send(frame));
  control.receive((frame) => { record({ kind: frame.kind, op: frame.op, attemptId: frame.attemptId }); void generation(frame); });
} else control.receive((frame) => {
  record({ kind: frame.kind, op: frame.op, attemptId: frame.attemptId });
  if (frame.kind === "machine-generation") control.send({ kind: "machine-generation-result", attemptId: frame.attemptId, op: frame.op, ok: true, seats: 0 });
  if (frame.kind === "machine-agents") control.send({ kind: "machine-agents-result", attemptId: frame.attemptId, ok: true, agents: [] });
});
if (mode === "terminals") control.terminals((request, socket) => {
  record({ kind: "terminal", ...request });
  socket.write('{"kind":"machine-terminal-result","ok":true}\\n');
  socket.on("data", (d) => socket.write(d));
});
writeFileSync(dir + "/ready", "ready");
`;
/**
 * A peer. Each stdin line is a JSON command with an `id`; each answer line carries that id.
 * `{ socket, line }` opens a connection, sends the line and answers the reply or `closed`;
 * `{ socket, hold: true }` opens a connection and answers `held`; `{ line }` sends on the held
 * connection and answers its reply or `closed`; `{ line, open: ms }` sends on the held connection,
 * reads nothing, closes it after that time and answers `dropped`; `{ socket, line, drop: true }` sends the line and
 * closes the connection at once, answering `dropped`.
 */
const PEER = `
import { connect } from "node:net";
import { createInterface } from "node:readline";
let held;
const out = (id, r) => process.stdout.write(JSON.stringify({ id, ...r }) + "\\n");
const watch = (id, s) => {
  let buf = "", done = false;
  const finish = (r) => { if (!done) { done = true; out(id, r); } };
  s.on("data", (d) => { buf += d; const i = buf.indexOf("\\n"); if (i >= 0) { finish({ reply: JSON.parse(buf.slice(0, i)) }); s.destroy(); } });
  s.on("close", () => finish({ closed: true }));
  s.on("error", () => {});
};
createInterface({ input: process.stdin }).on("line", (raw) => {
  const cmd = JSON.parse(raw);
  if (cmd.drop) { const d = connect(cmd.socket); d.on("error", () => {}); d.on("connect", () => { d.write(cmd.line + "\\n", () => { d.destroy(); out(cmd.id, { dropped: true }); }); }); return; }
  if (cmd.hold) { held = connect(cmd.socket); held.on("error", () => {}); held.on("connect", () => out(cmd.id, { held: true })); return; }
  if (cmd.open) { const s = held; held = undefined; s.write(cmd.line + "\\n"); setTimeout(() => { s.destroy(); out(cmd.id, { dropped: true }); }, cmd.open); return; }
  if (!cmd.socket) { const s = held; held = undefined; if (!s || s.destroyed) { out(cmd.id, { closed: true }); return; } watch(cmd.id, s); s.write(cmd.line + "\\n"); return; }
  const s = connect(cmd.socket);
  watch(cmd.id, s);
  s.on("connect", () => s.write(cmd.line + "\\n"));
});
`;

type Answer = { id?: number; reply?: Record<string, unknown>; closed?: true; held?: true; dropped?: true };
type Pins = { unit: string; invocation: string } | undefined;
type Effect = { kind: string; op?: string; attemptId?: string };
class Unit {
  readonly dir: string;
  readonly nonce = randomBytes(32).toString("hex");
  constructor(readonly mode: string, readonly pins: Pins = { unit: SUPERVISOR_UNIT, invocation: INVOCATION_1 }) {
    this.dir = join(root, mode);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }
  get socket(): string { return join(this.dir, "m.sock"); }
  private launch(fixture: string): ChildProcess {
    writeFileSync(join(this.dir, "manager-unit.json"), JSON.stringify({ v: 1, nonce: this.nonce, version: VERSION }), { mode: 0o600 });
    const pins = this.pins ? [this.pins.unit, this.pins.invocation] : ["-", "-"];
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), fixture, this.mode.replace(/[^a-z]/g, ""), this.dir, ...pins], { cwd: this.dir, stdio: ["ignore", "ignore", "ignore"] });
    children.add(child);
    return child;
  }
  /** Starts the unit without waiting for it to serve. */
  spawn(fixture: string): void { this.launch(fixture); }
  async start(fixture: string): Promise<ChildProcess> {
    const child = this.launch(fixture);
    if (!(await until(() => existsSync(join(this.dir, "ready")), 20_000))) throw new Error(`the ${this.mode} unit fixture did not start`);
    return child;
  }
  effects(): Effect[] {
    try {
      return readFileSync(join(this.dir, "events.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Effect);
    } catch {
      return [];
    }
  }
  line(frame: Record<string, unknown>): string { return JSON.stringify({ v: 1, nonce: this.nonce, frame }); }
}

class Peer {
  readonly child: ChildProcess;
  readonly start: string;
  private readonly answers = new Map<number, (a: Answer) => void>();
  private next = 0;
  constructor(file: string) {
    this.child = spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "inherit"] });
    children.add(this.child);
    const start = processStartToken(this.child.pid!);
    if (!start) throw new Error("a peer has no start token");
    this.start = start;
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      const answer = JSON.parse(line) as Answer;
      const resolve = this.answers.get(answer.id!);
      this.answers.delete(answer.id!);
      resolve?.(answer);
    });
  }
  get pid(): number { return this.child.pid!; }
  private command(cmd: Record<string, unknown>): Promise<Answer> {
    const id = ++this.next;
    return new Promise((resolve) => {
      this.answers.set(id, resolve);
      this.child.stdin!.write(`${JSON.stringify({ ...cmd, id })}\n`);
    });
  }
  send(unit: Unit, frame: Record<string, unknown>): Promise<Answer> { return this.command({ socket: unit.socket, line: unit.line(frame) }); }
  hold(unit: Unit): Promise<Answer> { return this.command({ socket: unit.socket, hold: true }); }
  sendHeld(unit: Unit, frame: Record<string, unknown>): Promise<Answer> { return this.command({ line: unit.line(frame) }); }
  keepOpen(unit: Unit, frame: Record<string, unknown>, open: number): Promise<Answer> { return this.command({ line: unit.line(frame), open }); }
  drop(unit: Unit, frame: Record<string, unknown>): Promise<Answer> { return this.command({ socket: unit.socket, line: unit.line(frame), drop: true }); }
  async exit(): Promise<boolean> {
    this.child.kill("SIGKILL");
    return until(() => processStartToken(this.pid) !== this.start, 5_000);
  }
}

const attest = (value: { pid: number; birth: string; invocation: string } | undefined): void =>
  writeFileSync(attestation, value ? JSON.stringify({ unit: SUPERVISOR_UNIT, notifyAccess: "main", ...value }) : "", { mode: 0o600 });
const attestPeer = (peer: Peer, invocation: string): void => attest({ pid: peer.pid, birth: peer.start, invocation });
const nameInRecord = (peer: Peer): void =>
  writeFileSync(paths.lock, `${JSON.stringify({ v: 1, pid: peer.pid, start: peer.start, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });

let attempt = 0;
const frameFor = (op: Guarded | "agents"): Record<string, unknown> => {
  if (op === "stop") return { kind: "stop" };
  if (op === "agents") return { kind: "machine-agents", attemptId: `agents-${++attempt}` };
  return { kind: "machine-generation", attemptId: `attempt-${++attempt}`, op };
};
/** Sends a frame, then waits long enough for any effect it could have to be recorded. */
async function outcome(unit: Unit, send: () => Promise<Answer>): Promise<{ refused: boolean; effects: Effect[] }> {
  const before = unit.effects().length;
  const answer = await send();
  await wait(400);
  return { refused: answer.closed === true && answer.reply === undefined, effects: unit.effects().slice(before) };
}
const refusedClean = (o: { refused: boolean; effects: Effect[] }): boolean => o.refused && o.effects.length === 0;
const changes = (unit: Unit): number => unit.effects().filter((e) => e.kind === "machine-supervisor-changed").length;

async function guardedOps(unit: Unit, named: Peer, attested: Peer): Promise<void> {
  for (const [i, op] of GUARDED.entries()) {
    const o = await outcome(unit, () => named.send(unit, frameFor(op)));
    check(`G${i + 1} ${op} from a peer the lifetime record names but the service manager does not attest is refused before any effect`, refusedClean(o), o);
  }
  const read = await outcome(unit, () => named.send(unit, frameFor("agents")));
  check("K1 the machine-agents read keeps its own contract: a same-user peer that is not the supervisor still gets it",
    !read.refused && read.effects.some((e) => e.kind === "machine-agents"), read);
  const attestedOnly = await outcome(unit, () => attested.send(unit, frameFor("hold-service")));
  check("B1 both checks: the attested supervisor is refused before any effect while the lifetime record names another process", refusedClean(attestedOnly), attestedOnly);
  nameInRecord(attested);
  const results: Record<string, boolean> = {};
  for (const op of GUARDED) {
    const o = await outcome(unit, () => attested.send(unit, frameFor(op)));
    results[op] = !o.refused && o.effects.some((e) => op === "stop" ? e.kind === "stop-signal" : e.op === op);
  }
  check("G6 every guarded op from the attested supervisor takes effect", Object.values(results).every(Boolean), results);
}

async function missingAttestation(unit: Unit, named: Peer, attested: Peer): Promise<void> {
  const before = changes(unit);
  attest(undefined);
  const unreadable = await outcome(unit, () => attested.send(unit, frameFor("prepare")));
  check("M1 with no readable attestation a guarded op from the supervisor is refused before any effect", refusedClean(unreadable), unreadable);
  attest({ pid: attested.pid, birth: "0", invocation: INVOCATION_1 });
  const inconsistent = await outcome(unit, () => attested.send(unit, frameFor("stop")));
  check("M2 an attestation whose start token is not the live process's is refused before any effect", refusedClean(inconsistent), inconsistent);
  attestPeer(attested, INVOCATION_1);
  const restored = await outcome(unit, () => attested.send(unit, frameFor("abort")));
  check("M2b once the attestation is consistent again the supervisor's op takes effect", !restored.refused && restored.effects.some((e) => e.op === "abort"), restored);
  writeFileSync(attestation, JSON.stringify({ unit: SUPERVISOR_UNIT, notifyAccess: "all", pid: attested.pid, birth: attested.start, invocation: INVOCATION_1 }), { mode: 0o600 });
  const legacyBoth = await outcome(unit, () => attested.send(unit, frameFor("hold-service")));
  nameInRecord(named);
  const legacyAttestedOnly = await outcome(unit, () => attested.send(unit, frameFor("hold-service")));
  nameInRecord(attested);
  attestPeer(attested, INVOCATION_1);
  check("B2 under an effective NotifyAccess=all, today's ops still need both checks: accepted with both, refused with the attestation alone",
    !legacyBoth.refused && legacyBoth.effects.some((e) => e.op === "hold-service") && refusedClean(legacyAttestedOnly), { both: legacyBoth, attestedOnly: legacyAttestedOnly });
  check("M4 none of these produced a supervisor-change notice to the Manager", changes(unit) === before, { before, after: changes(unit) });
}

async function rebind(unit: Unit, named: Peer, attested: Peer): Promise<void> {
  attestPeer(named, INVOCATION_1);
  nameInRecord(named);
  const sameInvocation = await outcome(unit, () => named.send(unit, frameFor("hold-service")));
  check("R1 another process attested under the same invocation is refused before any effect", refusedClean(sameInvocation), sameInvocation);
  attestPeer(named, INVOCATION_2);
  const whileAlive = await outcome(unit, () => named.send(unit, frameFor("hold-service")));
  check("R2 a new invocation's process is refused while the previously accepted supervisor lives", refusedClean(whileAlive), whileAlive);

  // A connection the new supervisor opens before the change; the unit waits about a second for its frame.
  attestPeer(attested, INVOCATION_1);
  const held = await named.hold(unit);
  const before = changes(unit);
  const gone = await attested.exit();
  attestPeer(named, INVOCATION_2);
  const stale = await outcome(unit, () => named.sendHeld(unit, frameFor("prepare")));
  check("R3 a connection opened before the supervisor changed is refused after it, before any effect",
    held.held === true && gone && refusedClean(stale), { held: held.held, gone, stale });
  const fresh = await outcome(unit, () => named.send(unit, frameFor("prepare")));
  const log = unit.effects();
  const at = log.findIndex((e) => e.op === "prepare" && e.attemptId === `attempt-${attempt}`);
  check("R4 after the old supervisor's exit is proved and a new invocation is attested, the new supervisor is accepted, and the Manager hears exactly one change, just before its first frame",
    !fresh.refused && at > 0 && log[at - 1]?.kind === "machine-supervisor-changed" && changes(unit) === before + 1 && changes(unit) === 1,
    { refused: fresh.refused, changes: changes(unit), before });
  const again = await outcome(unit, () => named.send(unit, frameFor("abort")));
  check("N1 the new supervisor reconnecting and sending again is accepted with no second change notice",
    !again.refused && again.effects.some((e) => e.op === "abort") && changes(unit) === 1, { refused: again.refused, changes: changes(unit) });
}

/** A frame waiting for its decision when its sender's occurrence ends is refused; the successor then rebinds once. */
async function queued(unit: Unit, current: Peer, next: Peer): Promise<void> {
  const before = unit.effects().length;
  const changesBefore = changes(unit);
  writeFileSync(holdReads, "");
  const pending = current.send(unit, frameFor("prepare"));
  await wait(400);
  const gone = await current.exit();
  attestPeer(next, INVOCATION_3);
  nameInRecord(next);
  rmSync(holdReads, { force: true });
  // The sender is gone, so nobody reads its answer; what counts is that the frame had no effect.
  void pending;
  await wait(800);
  const stale = { refused: true, effects: unit.effects().slice(before) };
  check("Q1 a frame waiting for its decision when its sender's occurrence ends and a new invocation is attested is refused with no effect",
    gone && refusedClean(stale), { gone, stale });
  const first = await outcome(unit, () => next.send(unit, frameFor("hold-service")));
  const second = await outcome(unit, () => next.send(unit, frameFor("abort")));
  check("Q2 the successor is then accepted with exactly one change notice, and its reconnect adds none",
    !first.refused && !second.refused && changes(unit) === changesBefore + 1, { first: first.refused, second: second.refused, changes: changes(unit) - changesBefore });
}

async function launchPins(fixture: string, supervisor: Peer): Promise<void> {
  const unpinned = new Unit("nopins", undefined);
  await unpinned.start(fixture);
  const hello = await supervisor.send(unpinned, { kind: "hello" });
  const refused = await outcome(unpinned, () => supervisor.send(unpinned, frameFor("hold-service")));
  check("P1 a unit launched with no supervisor pins refuses every guarded frame, even from the attested supervisor named by the lifetime record, and still answers reads",
    hello.reply?.version === VERSION && refusedClean(refused), { hello: hello.reply !== undefined, refused });
  check("P3 an unpinned unit says so in the observations its hello returns, so the daemon can show it",
    observed(hello, "manager-supervisor") === "unpinned", { supervisor: observed(hello, "manager-supervisor") });
  for (const [mode, pins] of [["stalepins", { unit: SUPERVISOR_UNIT, invocation: INVOCATION_2 }], ["otherpins", { unit: "cotal-daemon-another-test.service", invocation: INVOCATION_3 }]] as const) {
    const unit = new Unit(mode, pins);
    await unit.start(fixture);
    const reply = await supervisor.send(unit, { kind: "hello" });
    const guarded = await outcome(unit, () => supervisor.send(unit, frameFor("hold-service")));
    check(`P2 a unit whose launch pins the attestation contradicts (${mode === "stalepins" ? "another invocation" : "another service"}) still starts and answers reads, refuses every guarded frame, and reports itself unpinned`,
      reply.reply?.version === VERSION && refusedClean(guarded) && observed(reply, "manager-supervisor") === "unpinned", { hello: reply.reply !== undefined, guarded, supervisor: observed(reply, "manager-supervisor") });
  }
}
const observed = (answer: Answer, kind: string): unknown => {
  const rows = answer.reply?.observations;
  return Array.isArray(rows) ? (rows.find((row) => (row as { kind?: unknown }).kind === kind) as { state?: unknown } | undefined)?.state : undefined;
};

/** The launch read runs beside the unit's start: a slow service manager delays neither its identity nor its reads. */
/** Polls `ok` a fixed number of times, 50 ms apart; true as soon as it holds. Independent of machine load in what it decides. */
async function poll(times: number, ok: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < times; i++) { if (await ok()) return true; await wait(50); }
  return ok();
}

/** The launch read runs beside the unit's start: while it is held, the unit serves reads and decides no state change. */
async function heldLaunch(fixture: string, supervisor: Peer): Promise<void> {
  writeFileSync(holdLaunch, "");
  try {
    const unit = new Unit("heldlaunch", { unit: SUPERVISOR_UNIT, invocation: INVOCATION_3 });
    unit.spawn(fixture);
    const held = await poll(400, () => unit.effects().some((e) => e.kind === "launch-read-held"));
    let hello: Answer = {};
    const serving = held && await poll(100, async () => {
      if (!existsSync(join(unit.dir, "ready"))) return false;
      hello = await supervisor.send(unit, { kind: "hello" });
      return hello.reply?.version === VERSION;
    });
    check("U1 while the unit's launch read is held, it has written its identity and answers a read",
      held && serving && existsSync(join(unit.dir, "ready")), { held, serving });
    if (!serving) {
      rmSync(holdLaunch, { force: true });
      check("U2 a guarded frame sent while the launch read is held gets no decision until the read is released, and is then accepted", false, "not reached: the unit did not serve while its launch read was held");
      return;
    }
    const before = unit.effects().length;
    let answer: Answer | undefined;
    void supervisor.send(unit, frameFor("hold-service")).then((a) => { answer = a; });
    // A fixed number of polls while held; none may see a decision or an effect.
    let undecided = true;
    for (let i = 0; i < 20; i++) { if (answer !== undefined || unit.effects().slice(before).length > 0) undecided = false; await wait(50); }
    rmSync(holdLaunch, { force: true });
    const decided = await poll(400, () => answer !== undefined);
    check("U2 a guarded frame sent while the launch read is held gets no decision until the read is released, and is then accepted",
      undecided && decided && answer?.reply?.ok === true && unit.effects().slice(before).some((e) => e.op === "hold-service"), { undecided, decided, ok: answer?.reply?.ok });
  } finally { rmSync(holdLaunch, { force: true }); }
}

/** Sends a frame and waits at most `ms` for its answer; an unanswered frame is not a refusal. */
async function outcomeWithin(unit: Unit, ms: number, send: () => Promise<Answer>): Promise<{ refused: boolean; effects: Effect[] }> {
  const before = unit.effects().length;
  const answer = await Promise.race([send(), wait(ms).then((): Answer => ({}))]);
  await wait(400);
  return { refused: answer.closed === true && answer.reply === undefined, effects: unit.effects().slice(before) };
}

/** Only the frames the daemon sends may reach the Manager; a notice the unit itself raises is never accepted as input. */
async function internalNotice(fixture: string, supervisor: Peer, peerFile: string): Promise<void> {
  const unit = new Unit("receiver", { unit: SUPERVISOR_UNIT, invocation: INVOCATION_3 });
  await unit.start(fixture);
  nameInRecord(supervisor);
  const held = await supervisor.send(unit, frameFor("hold-service"));
  const holding = (): boolean => (unit.effects().filter((e) => e.kind === "hold-state").at(-1) as { service?: boolean } | undefined)?.service === true;
  const heldFirst = held.reply?.ok === true && holding();
  const other = new Peer(peerFile);
  nameInRecord(other);
  const fromRecordPeer = await outcomeWithin(unit, 1500, () => other.send(unit, { kind: "machine-supervisor-changed", attemptId: "notice-1" }));
  nameInRecord(supervisor);
  const fromSupervisor = await outcomeWithin(unit, 1500, () => supervisor.send(unit, { kind: "machine-supervisor-changed", attemptId: "notice-2" }));
  const unknownKind = await outcomeWithin(unit, 1500, () => supervisor.send(unit, { kind: "machine-unknown", attemptId: "notice-3" }));
  const unknownOp = await outcomeWithin(unit, 1500, () => supervisor.send(unit, { kind: "machine-generation", attemptId: "notice-4", op: "release" }));
  check("I1 a supervisor-change notice sent as input, by the record-named peer or by the supervisor, is refused before it reaches the Manager, and the Manager's service hold stays held",
    heldFirst && refusedClean(fromRecordPeer) && refusedClean(fromSupervisor) && holding(), { heldFirst, fromRecordPeer, fromSupervisor, holding: holding() });
  check("I2 a frame of a kind or op the unit does not support is refused before it reaches the Manager",
    refusedClean(unknownKind) && refusedClean(unknownOp), { unknownKind, unknownOp });
  await other.exit();
}

/** A unit pinned to a fresh supervisor that has since exited, and a successor attested under a new invocation and named by the record. */
async function afterExit(fixture: string, peerFile: string, mode: string): Promise<{ unit: Unit; successor: Peer }> {
  const first = new Peer(peerFile);
  const pinned = randomBytes(16).toString("hex");
  attestPeer(first, pinned);
  nameInRecord(first);
  const unit = new Unit(mode, { unit: SUPERVISOR_UNIT, invocation: pinned });
  await unit.start(fixture);
  const bound = await first.send(unit, frameFor("hold-service"));
  if (bound.reply?.ok !== true) throw new Error(`the ${mode} unit did not accept its pinned supervisor`);
  await first.exit();
  const successor = new Peer(peerFile);
  attestPeer(successor, randomBytes(16).toString("hex"));
  nameInRecord(successor);
  return { unit, successor };
}

/** A rebind takes effect only with the frame that carries it: a frame refused or dropped before the binding commits changes nothing. */
async function rebindOrder(fixture: string, peerFile: string): Promise<void> {
  {
    const { unit, successor } = await afterExit(fixture, peerFile, "rebindrefused");
    const before = changes(unit);
    const refused = await outcome(unit, () => successor.send(unit, { kind: "machine-generation", op: "hold-service" }));
    const afterRefusal = changes(unit);
    const next = await outcome(unit, () => successor.send(unit, frameFor("hold-service")));
    const log = unit.effects();
    const at = log.findIndex((e) => e.op === "hold-service" && e.attemptId === `attempt-${attempt}`);
    check("O1 a guarded frame the unit refuses after the supervisor check (no attempt id) leaves the binding and the notice count unchanged; the successor's next valid frame then gets exactly one notice, just before it",
      refusedClean(refused) && afterRefusal === before && !next.refused && changes(unit) === before + 1 && log[at - 1]?.kind === "machine-supervisor-changed",
      { refused, afterRefusal: afterRefusal - before, next: next.refused, changes: changes(unit) - before });
    await successor.exit();
  }
  {
    const { unit, successor } = await afterExit(fixture, peerFile, "rebinddropped");
    const before = changes(unit);
    writeFileSync(holdReads, "");
    const dropped = await successor.drop(unit, frameFor("hold-service"));
    await wait(300);
    rmSync(holdReads, { force: true });
    await wait(600);
    const afterDrop = { changes: changes(unit) - before, effects: unit.effects().length };
    const next = await outcome(unit, () => successor.send(unit, frameFor("abort")));
    const log = unit.effects();
    const at = log.findIndex((e) => e.op === "abort" && e.attemptId === `attempt-${attempt}`);
    check("O2 a guarded frame whose connection closes while its decision is pending leaves the binding and the notice count unchanged; the successor's next frame then gets exactly one notice, just before it",
      dropped.dropped === true && afterDrop.changes === 0 && !next.refused && changes(unit) === before + 1 && log[at - 1]?.kind === "machine-supervisor-changed",
      { dropped: dropped.dropped, afterDrop: afterDrop.changes, next: next.refused, changes: changes(unit) - before });
    await successor.exit();
  }
}

/** The lifetime evidence a frame was matched against must still hold when the frame is dispatched. */
async function recordChange(fixture: string, peerFile: string): Promise<void> {
  const supervisor = new Peer(peerFile);
  const pinned = randomBytes(16).toString("hex");
  attestPeer(supervisor, pinned);
  nameInRecord(supervisor);
  const unit = new Unit("recordchange", { unit: SUPERVISOR_UNIT, invocation: pinned });
  await unit.start(fixture);
  const ready = await supervisor.send(unit, frameFor("abort"));
  const other = new Peer(peerFile);
  writeFileSync(holdReads, "");
  const before = unit.effects().length;
  const pending = supervisor.send(unit, frameFor("hold-service"));
  await wait(400);
  // The record now names another live process; the attestation still names the supervisor.
  nameInRecord(other);
  rmSync(holdReads, { force: true });
  const answer = await pending;
  await wait(400);
  const changed = { refused: answer.closed === true && answer.reply === undefined, effects: unit.effects().slice(before) };
  check("V1 a guarded frame matched against the lifetime record is refused with no effect when the record names another process by the time the attestation read ends",
    ready.reply?.ok === true && refusedClean(changed), { ready: ready.reply?.ok, changed });
  nameInRecord(supervisor);
  const restored = await outcome(unit, () => supervisor.send(unit, frameFor("hold-service")));
  check("V2 once the record names the supervisor again, its next guarded frame is accepted", !restored.refused && restored.effects.some((e) => e.op === "hold-service"), restored);
  await other.exit();
  await supervisor.exit();
}

/** The occurrence a guarded decision is bound to is the one the listener saw when it accepted the socket. */
async function acceptOccurrence(fixture: string, peerFile: string): Promise<void> {
  // The listener itself: the peer it reports carries the start token read at acceptance.
  const path = join(root, "accept.sock");
  let reported: { pid: number; birth?: string } | undefined;
  const close = await listenUnixManager(path, (socket, readPeer) => { reported = readPeer(); socket.destroy(); });
  const client = connectSocket(path);
  client.on("error", () => {});
  await until(() => reported !== undefined, 5000);
  client.destroy();
  close();
  check("A1 the Unix listener reports the peer with the start token it read when it accepted the socket",
    reported?.pid === process.pid && reported.birth !== undefined && reported.birth === processStartToken(process.pid), { pid: reported?.pid === process.pid, birth: reported?.birth !== undefined });

  const supervisor = new Peer(peerFile);
  const pinned = randomBytes(16).toString("hex");
  attestPeer(supervisor, pinned);
  nameInRecord(supervisor);
  const unit = new Unit("acceptoccurrence", { unit: SUPERVISOR_UNIT, invocation: pinned });
  await unit.start(fixture);
  const baseline = await supervisor.send(unit, frameFor("abort"));
  // A2 pins that the guarded decision compares against the start token the listener reported at
  // acceptance, not one it reads later: the stand-in reports an earlier token than the live process
  // at that pid, and the unit must refuse. Before the listener carried that token, the unit read its
  // own after the frame arrived, so this cell held for a different reason; A1 is the cell that showed
  // the listener did not carry one.
  writeFileSync(peerBirthStale, "");
  const stale = await outcome(unit, () => supervisor.send(unit, frameFor("hold-service")));
  rmSync(peerBirthStale, { force: true });
  check("A2 a guarded frame whose peer the listener saw as an earlier occurrence than the process now at that pid is refused with no effect",
    baseline.reply?.ok === true && refusedClean(stale), { baseline: baseline.reply?.ok, stale });

  writeFileSync(peerBirthNone, "");
  const guarded = await outcome(unit, () => supervisor.send(unit, frameFor("hold-service")));
  const hello = await supervisor.send(unit, { kind: "hello" });
  const inspect = await supervisor.send(unit, { kind: "machine-generation", attemptId: `inspect-${++attempt}`, op: "inspect" });
  const agents = await supervisor.send(unit, frameFor("agents"));
  rmSync(peerBirthNone, { force: true });
  check("A3 when the listener cannot prove the peer's start token, guarded frames are refused with no effect, and hello, inspect and machine-agents answer as before",
    refusedClean(guarded) && hello.reply?.version === VERSION && inspect.reply?.ok === true && agents.reply?.ok === true,
    { guarded, hello: hello.reply !== undefined, inspect: inspect.reply?.ok, agents: agents.reply?.ok });
  await supervisor.exit();
}

async function unsupported(fixture: string, peer: Peer): Promise<void> {
  const unit = new Unit("unsupported", { unit: SUPERVISOR_UNIT, invocation: INVOCATION_3 });
  await unit.start(fixture);
  nameInRecord(peer);
  const o = await outcome(unit, () => peer.send(unit, frameFor("stop")));
  check("M3 a host with no attestation method refuses a guarded op before any effect", refusedClean(o), o);
}

/** An agent's terminal: one request, and then the connection itself is the terminal's. */
async function terminals(fixture: string, older: Unit): Promise<void> {
  const unit = new Unit("terminals", undefined);
  await unit.start(fixture);
  const instance = "i".repeat(26);
  const open = async (to: Unit, line: string): Promise<{ text: () => string; closed: () => boolean; write: (more: string) => void; end: () => void }> => {
    let text = "", closed = false;
    const socket = connectSocket(to.socket);
    socket.on("error", () => {});
    socket.on("data", (bytes) => { text += bytes.toString(); });
    socket.on("close", () => { closed = true; });
    socket.write(line + "\n");
    await until(() => text.includes("\n") || closed, 5_000);
    return { text: () => text, closed: () => closed, write: (more) => { socket.write(more); }, end: () => socket.destroy() };
  };
  const frame = { kind: "machine-terminal", instance, agent: "writer", lifecycle: "u".repeat(26) };
  const terminal = await open(unit, unit.line(frame));
  // Longer than a request may take to arrive.
  await wait(2_500);
  terminal.write("typed");
  const back = await until(() => terminal.text().endsWith("typed"), 5_000);
  check("T1 a terminal request from a process that is not the supervisor reaches the Manager with its agent, and its connection stays open both ways",
    back && !terminal.closed() && unit.effects().some((e) => JSON.stringify(e) === JSON.stringify({ kind: "terminal", instance, agent: "writer", lifecycle: "u".repeat(26) })), { text: terminal.text(), effects: unit.effects() });
  terminal.end();
  const before = unit.effects().length, refused: boolean[] = [];
  for (const line of [JSON.stringify({ v: 1, nonce: "0".repeat(64), frame }), unit.line({ ...frame, agent: "" }), unit.line({ ...frame, agent: "a".repeat(129) }), unit.line({ kind: "machine-terminal", agent: "writer" }), unit.line({ ...frame, lifecycle: 1 })]) {
    const answer = await open(unit, line);
    refused.push(answer.closed() && answer.text() === "");
    answer.end();
  }
  check("T2 a terminal request with another nonce, or without a usable instance, agent or run, is closed without an answer and never reaches the Manager",
    refused.length === 5 && refused.every(Boolean) && unit.effects().length === before, { refused, effects: unit.effects().slice(before) });
  const none = await open(older, older.line(frame));
  check("T3 a unit whose Manager opens no terminals closes the connection, so the caller can ask the mesh", none.closed() && none.text() === "", none.text());
}

async function stops(fixture: string, peerFile: string): Promise<void> {
  const supervisor = new Peer(peerFile);
  const pinned = randomBytes(16).toString("hex");
  attestPeer(supervisor, pinned);
  nameInRecord(supervisor);
  const pins = { unit: SUPERVISOR_UNIT, invocation: pinned };
  const unit = new Unit("starting", pins);
  const child = await unit.start(fixture);
  const hello = await supervisor.send(unit, { kind: "hello" });
  await wait(400);
  const running = child.exitCode === null && child.signalCode === null;
  const answer = await supervisor.send(unit, frameFor("stop"));
  const ended = await until(() => child.exitCode !== null || child.signalCode !== null, 5_000);
  check("S1 a stop that arrives while the Manager still starts, with nothing listening for it, is answered and ends the unit",
    hello.reply?.version === VERSION && running && answer.reply?.ok === true && ended && child.exitCode === 0,
    { hello: hello.reply?.version, running, answer, ended, code: child.exitCode, signal: child.signalCode });
  const listening = new Unit("listening", pins);
  await listening.start(fixture);
  const signals = () => listening.effects().filter((e) => e.kind === "stop-signal").length;
  await supervisor.hold(listening);
  // The peer holds the connection for 5 s, so a signal within 3 s didn't come from its close.
  const asked = supervisor.keepOpen(listening, frameFor("stop"), 5_000);
  await wait(500);
  const early = signals();
  const whileOpen = await until(() => signals() === 1, 2_500);
  await asked;
  await wait(400);
  check("S2 a stop from a peer that keeps its connection open reaches the Manager after a second, and not again when the connection closes",
    early === 0 && whileOpen && signals() === 1, { early, whileOpen, signals: signals() });
  await supervisor.exit();
}

let failedEarly: unknown;
try {
  const fixture = join(root, "unit.mts");
  const peerFile = join(root, "peer.mjs");
  writeFileSync(fixture, FIXTURE, { mode: 0o600 });
  writeFileSync(peerFile, PEER, { mode: 0o600 });
  const named = new Peer(peerFile);
  const attested = new Peer(peerFile);
  const third = new Peer(peerFile);
  attestPeer(attested, INVOCATION_1);
  nameInRecord(named);
  const unit = new Unit("attested");
  await unit.start(fixture);
  await guardedOps(unit, named, attested);
  await missingAttestation(unit, named, attested);
  await rebind(unit, named, attested);
  await queued(unit, named, third);
  await launchPins(fixture, third);
  await heldLaunch(fixture, third);
  await internalNotice(fixture, third, peerFile);
  await unsupported(fixture, third);
  await rebindOrder(fixture, peerFile);
  await recordChange(fixture, peerFile);
  await acceptOccurrence(fixture, peerFile);
  await terminals(fixture, unit);
  await stops(fixture, peerFile);
} catch (e) {
  failedEarly = e;
  fail++;
  console.log(`  ✗ FAIL: the run stopped early: ${(e as Error).message.split("\n")[0]}`);
} finally {
  clearTimeout(watchdog);
  cleanup();
}
console.log(`\nMANAGER UNIT SUPERVISOR ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 && failedEarly === undefined ? 0 : 1);
