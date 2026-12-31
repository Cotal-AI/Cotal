/**
 * The supervisor guard of a hosted Manager unit against the real systemd user manager.
 *
 * A throwaway daemon-shaped service (a runtime unit file under $XDG_RUNTIME_DIR/systemd/user, so it
 * is not Transient) runs a small python3 main as the supervisor. That main sends sd_notify datagrams
 * itself, as the daemon will, and forwards control frames to a hosted Manager unit on request. The
 * Manager unit is a REAL transient unit started by the product's `launchManagerUnit`, whose main is a
 * fixture that serves the real control socket from the built `serveManagerUnit` and records every
 * effect a frame has. Synthetic decision cells live in smoke:manager-unit-supervisor; this suite is
 * the native evidence.
 *
 * Needs a systemd user manager on unified cgroup v2 and python3. It starts and stops only units whose
 * exact names it recorded, uses `systemctl --user` only, signals only pids it recorded (checked by
 * start token), and prints no unit property, environment or command line; values it reads are
 * compared, never printed. Everything is removed in `finally`, on SIGINT/SIGTERM and by a watchdog.
 *
 * L10 and L13 need the previous released build: COTAL_PREVIOUS_BUILD, the absolute path of an
 * installed `cotal-ai` package directory of that release (its `dist/daemon/*.js` and dependencies).
 * Without it both are reported as skipped, with the reason, and do not fail the run.
 *
 * Run: pnpm smoke:manager-unit-supervisor:live
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { processStartToken } from "@cotal-ai/seat";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { daemonPathsFor, daemonUnitName } from "../daemon/endpoint.js";
import type { ManagerTicket } from "../daemon/manager-host.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";
import { launchManagerUnit, type ManagerUnit } from "../daemon/manager-unit.js";

if (process.platform !== "linux") {
  console.log(`MANAGER UNIT SUPERVISOR LIVE COMPLETE on ${process.platform}: Linux user units only (no skip-as-pass)`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
let skipped = 0;
const skip = (name: string, reason: string): void => { skipped++; console.log(`  - SKIP: ${name} (${reason})`); };
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); return; }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (predicate: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (!predicate() && Date.now() < deadline) await wait(50);
  return predicate();
};

const run = randomBytes(5).toString("hex");
const VERSION = "0.0.0";
const root = makeSeatRoot("ul-");
const home = join(root, "home");
const runtime = join(root, "run");
for (const dir of [home, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
mkdirSync(paths.parent!, { recursive: true, mode: 0o700 });
mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
const xdg = process.env.XDG_RUNTIME_DIR;
if (!xdg) throw new Error("XDG_RUNTIME_DIR is not set; a systemd user manager is required");
const unitDir = join(xdg, "systemd", "user");
const supervisorScript = join(root, "sup.py");

/** Units this run created, by exact name, with the runtime unit file it wrote for each (if any). */
const units = new Map<string, string | undefined>();
/** Pids this run may signal, with their start tokens. */
const pids = new Map<number, string>();
const children = new Set<ChildProcess>();
const recordPid = (pid: number): void => { const t = processStartToken(pid); if (t) pids.set(pid, t); };
const sameStart = (pid: number, start: string | undefined): boolean => start !== undefined && processStartToken(pid) === start;

const ctl = (...args: string[]): string => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 15_000 }).trim();
const prop = (unit: string, name: string): string => { try { return ctl("show", `--property=${name}`, "--value", unit); } catch { return ""; } };
const activeState = (unit: string): string => prop(unit, "ActiveState");
const mainPid = (unit: string): number => Number(prop(unit, "MainPID")) || 0;

let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  for (const [unit, file] of units) {
    try {
      const state = ctl("show", "--property=LoadState,ActiveState", unit);
      if (!/^LoadState=not-found$/m.test(state)) {
        if (!/^ActiveState=(inactive|failed)$/m.test(state)) ctl("stop", unit);
        if (/^ActiveState=failed$/m.test(ctl("show", "--property=ActiveState", unit))) ctl("reset-failed", unit);
      }
    } catch (e) { console.log(`  cleanup: ${unit} did not stop (${(e as Error).message.split("\n")[0]})`); }
    if (file) rmSync(file, { force: true });
  }
  if ([...units.values()].some(Boolean)) { try { ctl("daemon-reload"); } catch { /* reported by the leak line */ } }
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const [pid, start] of pids) { if (sameStart(pid, start)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } }
  rmSync(root, { recursive: true, force: true });
}
function leakLine(): number {
  const loaded = [...units.keys()].filter((unit) => { try { return !/^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", unit)); } catch { return true; } });
  console.log(`${loaded.length} recorded units loaded${loaded.length ? `: ${loaded.join(" ")}` : ""}`);
  return loaded.length;
}
const abort = (code: number) => (): void => { cleanup(); leakLine(); process.exit(code); };
process.once("SIGINT", abort(130));
process.once("SIGTERM", abort(143));
const watchdog = setTimeout(() => { console.log("  ✗ FAIL: the run passed its 240 s cap"); abort(1)(); }, 240_000);
watchdog.unref();

/**
 * The supervisor main. argv: control socket path, mode (`auto` sends READY at start; `manual` waits),
 * stop delay in seconds. Each control connection carries one JSON command and gets one JSON reply.
 * - notify {msg, from: "main"|"child", linger}: send one sd_notify datagram from this process or from
 *   a child that stays alive `linger` seconds; replies with the sender's pid.
 * - frame {socket, line}: connect to a Manager unit socket, send the line, reply with the answer or closed.
 * - helper {control}: start a child of this process (so a member of the service's cgroup that is not
 *   its main process) that serves `control` with the `frame` command; replies with its pid.
 */
const SUPERVISOR = String.raw`
import json, os, socket, subprocess, sys, signal, time
def send_notify(msg):
    addr = os.environ.get("NOTIFY_SOCKET")
    if not addr: raise SystemExit("no NOTIFY_SOCKET")
    if addr.startswith("@"): addr = "\0" + addr[1:]
    s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    s.connect(addr); s.sendall(msg.encode()); s.close()
def frame(path, line, timeout=4.0):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(path)
        s.sendall((line + "\n").encode())
        buf = b""
        while b"\n" not in buf:
            chunk = s.recv(65536)
            if not chunk: return {"closed": True}
            buf += chunk
        return {"reply": json.loads(buf.split(b"\n")[0])}
    except Exception:
        return {"closed": True}
    finally:
        s.close()
def serve(control, handle, listening=None):
    try: os.unlink(control)
    except FileNotFoundError: pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); srv.bind(control); os.chmod(control, 0o600); srv.listen(8)
    if listening: listening()
    while True:
        c, _ = srv.accept()
        data = b""
        while b"\n" not in data:
            chunk = c.recv(65536)
            if not chunk: break
            data += chunk
        try: out = handle(json.loads(data.split(b"\n")[0]))
        except Exception as e: out = {"error": str(e)}
        c.sendall((json.dumps(out) + "\n").encode()); c.close()
if sys.argv[1] == "helper":
    serve(sys.argv[2], lambda cmd: frame(cmd["socket"], cmd["line"]))
    raise SystemExit(0)
control, mode, delay = sys.argv[1], sys.argv[2], float(sys.argv[3])
def on_term(*_):
    time.sleep(delay); os._exit(0)
signal.signal(signal.SIGTERM, on_term)
def handle(cmd):
    op = cmd["op"]
    if op == "notify":
        if cmd["from"] == "main":
            send_notify(cmd["msg"]); return {"pid": os.getpid()}
        code = "import os,socket,time,sys;a=os.environ['NOTIFY_SOCKET'];a='\\0'+a[1:] if a.startswith('@') else a;s=socket.socket(socket.AF_UNIX,socket.SOCK_DGRAM);s.connect(a);s.sendall(sys.argv[1].replace('{self}',str(os.getpid())).encode());time.sleep(float(sys.argv[2]))"
        p = subprocess.Popen([sys.executable, "-c", code, cmd["msg"], str(cmd.get("linger", 3))])
        return {"pid": p.pid}
    if op == "frame": return frame(cmd["socket"], cmd["line"])
    if op == "helper":
        p = subprocess.Popen([sys.executable, sys.argv[0], "helper", cmd["control"]])
        for _ in range(100):
            if os.path.exists(cmd["control"]): break
            time.sleep(0.05)
        return {"pid": p.pid}
    return {"error": "unknown op"}
# Ready only once the control socket answers, so "active" means a caller can reach this main.
serve(control, handle, (lambda: send_notify("READY=1")) if mode == "auto" else None)
`;

/** The Manager unit's main: the real serveManagerUnit; every effect a frame has goes to the events file. */
const managerFixture = (entry: string): string => `
import { appendFileSync, writeFileSync } from "node:fs";
import { serveManagerUnit } from ${JSON.stringify(entry)};
const [space, events, ready, pinUnit, pinInvocation] = process.argv.slice(2, 7);
const pins = pinUnit && pinUnit !== "-" ? { unit: pinUnit, invocation: pinInvocation } : undefined;
const record = (event) => appendFileSync(events, JSON.stringify(event) + "\\n");
process.on("SIGTERM", () => { record({ kind: "stop-signal" }); setTimeout(() => process.exit(0), 100); });
setInterval(() => {}, 1000);
const control = await serveManagerUnit(${JSON.stringify(home)}, space, ${JSON.stringify(paths)}, ${JSON.stringify(VERSION)}, process.argv.at(-1), undefined, pins);
control.receive((frame) => {
  record({ kind: frame.kind, op: frame.op, attemptId: frame.attemptId });
  if (frame.kind === "machine-generation") control.send({ kind: "machine-generation-result", attemptId: frame.attemptId, op: frame.op, ok: true, seats: 0 });
});
writeFileSync(ready, "ready");
`;

type Answer = { reply?: Record<string, unknown>; closed?: true; pid?: number; error?: string };
function command(control: string, cmd: Record<string, unknown>, ms = 8000): Promise<Answer> {
  return new Promise((resolve) => {
    const s = connect(control);
    let buf = "";
    const timer = setTimeout(() => { s.destroy(); resolve({ error: "control timed out" }); }, ms);
    s.on("connect", () => s.write(`${JSON.stringify(cmd)}\n`));
    s.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); s.destroy(); resolve(JSON.parse(buf.slice(0, i)) as Answer); } });
    s.on("error", () => { clearTimeout(timer); resolve({ error: "control unreachable" }); });
  });
}

type Service = { unit: string; control: string };
let serviceCount = 0;
/** Writes and starts one throwaway notify service. `name` defaults to a fresh throwaway name. */
function startService(opts: { name?: string; notifyAccess: "main" | "all"; mode: "auto" | "manual"; timeoutStartSec: number; killMode?: "mixed" | "process"; stopDelay?: number }): Service {
  const unit = opts.name ?? `cotal-supervisor-test-${run}-${++serviceCount}.service`;
  const control = join(root, `ctl-${++serviceCount}.sock`);
  const file = join(unitDir, unit);
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  if (existsSync(file) && !units.has(unit)) throw new Error(`refusing to overwrite an existing unit file for ${unit}`);
  writeFileSync(file, ["[Unit]", "Description=Cotal supervisor guard test (throwaway)", "", "[Service]", "Type=notify", `NotifyAccess=${opts.notifyAccess}`,
    `TimeoutStartSec=${opts.timeoutStartSec}`, `KillMode=${opts.killMode ?? "mixed"}`, "TimeoutStopSec=15",
    `ExecStart=/usr/bin/env python3 ${supervisorScript} ${control} ${opts.mode} ${opts.stopDelay ?? 0}`, ""].join("\n"), { mode: 0o600 });
  units.set(unit, file);
  ctl("daemon-reload");
  ctl("start", "--no-block", unit);
  return { unit, control };
}
const controlReady = (s: Service): Promise<boolean> => until(() => existsSync(s.control), 10_000);
const notify = (s: Service, msg: string, from: "main" | "child", linger = 3) => command(s.control, { op: "notify", msg, from, linger });

type Managed = { unit: ManagerUnit; name: string; socket: string; nonce: string; events: string };
/** Launches a Manager unit pinned to the service `s` as it runs now (or unpinned), as the daemon launches one. */
async function launchManager(space: string, s: Service | undefined, entry = new URL("../dist/daemon/manager-unit.js", import.meta.url).href): Promise<Managed> {
  const pins = s ? [s.unit, prop(s.unit, "InvocationID")] : ["-", "-"];
  const fixture = join(root, `${space}.mjs`);
  writeFileSync(fixture, managerFixture(entry), { mode: 0o600 });
  const events = join(root, `${space}.events`);
  const ready = join(root, `${space}.ready`);
  const bare = linuxManagerHost.location(home, space, paths);
  mkdirSync(dirname(bare.file), { recursive: true, mode: 0o700 });
  const ticketOf = (): ManagerTicket => JSON.parse(readFileSync(bare.file, "utf8")) as ManagerTicket;
  let launched = false;
  const watcher = (async () => { while (!launched) { try { units.set(linuxManagerHost.location(home, space, paths, ticketOf()).unit, undefined); return; } catch { await wait(5); } } })();
  let unit: ManagerUnit;
  try { unit = await launchManagerUnit(home, space, paths, VERSION, process.execPath, [fixture, space, events, ready, ...pins], home, process.env); }
  finally { launched = true; await watcher; }
  const ticket = ticketOf();
  const where = linuxManagerHost.location(home, space, paths, ticket);
  units.set(where.unit, undefined);
  recordPid(unit.pid);
  if (!(await until(() => existsSync(ready), 20_000))) throw new Error(`the ${space} Manager fixture did not start`);
  return { unit, name: where.unit, socket: where.socket, nonce: ticket.nonce, events };
}
const effects = (m: Managed): Array<{ kind: string; op?: string; attemptId?: string }> => {
  try { return readFileSync(m.events, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
let attempt = 0;
const line = (m: Managed, op: "stop" | "hold-service" | "prepare" | "abort" | "hold-workflows"): string =>
  JSON.stringify({ v: 1, nonce: m.nonce, frame: op === "stop" ? { kind: "stop" } : { kind: "machine-generation", attemptId: `live-${++attempt}`, op } });
const viaSupervisor = (s: Service, m: Managed, op: Parameters<typeof line>[1]) => command(s.control, { op: "frame", socket: m.socket, line: line(m, op) });
/** The daemon names itself in its lifetime record; the service's main process stands in for it here. */
const nameInRecord = (pid: number): void =>
  writeFileSync(paths.lock, `${JSON.stringify({ v: 1, pid, start: processStartToken(pid), startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
const accepted = (a: Answer): boolean => a.reply?.ok === true;
async function refusedWithoutEffect(m: Managed, send: () => Promise<Answer>): Promise<{ refused: boolean; noEffect: boolean }> {
  const before = effects(m).length;
  const a = await send();
  await wait(500);
  return { refused: a.closed === true && a.reply === undefined, noEffect: effects(m).length === before };
}
const refusedFrames: number[] = [];

async function notifyCells(): Promise<void> {
  const s1 = startService({ notifyAccess: "main", mode: "manual", timeoutStartSec: 30 });
  if (!(await controlReady(s1))) throw new Error("the L1 service main did not start");
  recordPid(mainPid(s1.unit));
  const child = await notify(s1, "READY=1", "child");
  if (child.pid) recordPid(child.pid);
  await wait(1500);
  const stillActivating = activeState(s1.unit) === "activating";
  await notify(s1, "READY=1", "main");
  const active = await until(() => activeState(s1.unit) === "active", 5000);
  check("L1 readiness: READY=1 from a child is ignored; from the main process the service becomes active", stillActivating && active, { stillActivating, active });

  const s2 = startService({ notifyAccess: "main", mode: "manual", timeoutStartSec: 3 });
  const s3 = startService({ notifyAccess: "main", mode: "manual", timeoutStartSec: 3 });
  await Promise.all([controlReady(s2), controlReady(s3)]);
  recordPid(mainPid(s2.unit));
  recordPid(mainPid(s3.unit));
  const extendChild = await notify(s2, "EXTEND_TIMEOUT_USEC=8000000", "child", 6);
  if (extendChild.pid) recordPid(extendChild.pid);
  await notify(s3, "EXTEND_TIMEOUT_USEC=8000000", "main");
  await wait(4500);
  const childFailed = ["failed", "inactive", "deactivating"].includes(activeState(s2.unit));
  const mainExtended = activeState(s3.unit) === "activating";
  await notify(s3, "READY=1", "main");
  const s3Active = await until(() => activeState(s3.unit) === "active", 5000);
  check("L2 timeout extension: EXTEND_TIMEOUT_USEC from the main process carries the start past TimeoutStartSec; from a child it does not",
    childFailed && mainExtended && s3Active, { childFailed, mainExtended, s3Active });

  const before = mainPid(s1.unit);
  const mover = await notify(s1, "MAINPID={self}", "child", 4);
  if (mover.pid) recordPid(mover.pid);
  await wait(1500);
  check("L3 MAINPID= sent by a child of the main process is ignored; MainPID is unchanged", before > 0 && mainPid(s1.unit) === before, { changed: mainPid(s1.unit) !== before });
}

async function guardCells(): Promise<Service> {
  const supervisorUnit = daemonUnitName(home);
  const s = startService({ name: supervisorUnit, notifyAccess: "main", mode: "auto", timeoutStartSec: 30, killMode: "process", stopDelay: 2 });
  if (!(await controlReady(s)) || !(await until(() => activeState(s.unit) === "active", 10_000))) throw new Error("the supervisor service did not become active");
  recordPid(mainPid(s.unit));
  nameInRecord(mainPid(s.unit));
  const m = await launchManager(`guard-${run}`, s);

  const ops = (["hold-service", "prepare", "abort"] as const);
  const results: Record<string, boolean> = {};
  for (const op of ops) results[op] = accepted(await viaSupervisor(s, m, op));
  check("L4 positive launch: the service's main process is accepted for hold-service, prepare and abort", Object.values(results).every(Boolean), results);

  // A member of the service's cgroup that is not its main process. KillMode=process keeps it across the restart.
  const helperControl = join(root, "helper.sock");
  const helper = await command(s.control, { op: "helper", control: helperControl });
  if (helper.pid) recordPid(helper.pid);
  await until(() => existsSync(helperControl), 5000);
  const helperBefore = await refusedWithoutEffect(m, () => command(helperControl, { socket: m.socket, line: line(m, "prepare") }));

  const changesBefore = effects(m).filter((e) => e.kind === "machine-supervisor-changed").length;
  const oldMain = mainPid(s.unit);
  ctl("restart", "--no-block", s.unit);
  const restarted = await until(() => activeState(s.unit) === "active" && mainPid(s.unit) !== oldMain && mainPid(s.unit) > 0, 20_000);
  recordPid(mainPid(s.unit));
  nameInRecord(mainPid(s.unit));
  await until(() => existsSync(s.control), 5000);
  const afterRestart = await viaSupervisor(s, m, "prepare");
  const log = effects(m);
  const changes = log.filter((e) => e.kind === "machine-supervisor-changed").length - changesBefore;
  const at = log.findIndex((e) => e.attemptId === `live-${attempt}`);
  check("L5 legitimate restart: the new main process is accepted once the old one is gone, and the Manager hears one change just before its frame",
    restarted && accepted(afterRestart) && changes === 1 && log[at - 1]?.kind === "machine-supervisor-changed", { restarted, accepted: accepted(afterRestart), changes });

  const helperAfter = await refusedWithoutEffect(m, () => command(helperControl, { socket: m.socket, line: line(m, "prepare") }));
  for (const o of [helperBefore, helperAfter]) refusedFrames.push(o.refused && o.noEffect ? 0 : 1);
  check("L6 a process inside the service's cgroup that is not its main process is refused with no effect, before and after the restart",
    helper.pid !== undefined && helperBefore.refused && helperBefore.noEffect && helperAfter.refused && helperAfter.noEffect, { before: helperBefore, after: helperAfter });

  ctl("stop", s.unit);
  const pretender = spawn("python3", [supervisorScript, join(root, "pretender.sock"), "manual", "0"], { stdio: "ignore" });
  children.add(pretender);
  if (pretender.pid) recordPid(pretender.pid);
  await until(() => existsSync(join(root, "pretender.sock")), 5000);
  if (pretender.pid) nameInRecord(pretender.pid);
  const window = await refusedWithoutEffect(m, () => command(join(root, "pretender.sock"), { op: "frame", socket: m.socket, line: line(m, "hold-service") }));
  refusedFrames.push(window.refused && window.noEffect ? 0 : 1);
  check("L7 while the service is not running, a guarded frame is refused with no effect", window.refused && window.noEffect, window);

  ctl("start", "--no-block", s.unit);
  await until(() => activeState(s.unit) === "active", 10_000);
  recordPid(mainPid(s.unit));
  await until(() => existsSync(s.control), 5000);
  const unattested: Record<string, unknown> = {};
  for (const op of ["stop", "hold-workflows", "hold-service", "prepare", "abort"] as const) {
    const o = await refusedWithoutEffect(m, () => command(join(root, "pretender.sock"), { op: "frame", socket: m.socket, line: line(m, op) }));
    unattested[op] = o;
    refusedFrames.push(o.refused && o.noEffect ? 0 : 1);
  }
  check("L8 a same-user process named by the lifetime record and holding the ticket nonce is refused for every guarded op with no effect",
    Object.values(unattested).every((o) => (o as { refused: boolean; noEffect: boolean }).refused && (o as { noEffect: boolean }).noEffect), unattested);

  let socketStop = "accepted";
  try { await m.unit.stop(); } catch { socketStop = "refused"; }
  const signalled = socketStop === "refused" ? await m.unit.signal("SIGTERM") : false;
  const exited = await until(() => effects(m).some((e) => e.kind === "stop-signal"), 5000);
  const other = await launchManager(`stop-${run}`, s);
  await other.unit.stopUnit(await other.unit.verifyNative());
  const inactive = await until(() => ["inactive", "failed", ""].includes(activeState(other.name)), 10_000);
  check("L9 with the socket refusing the caller, the Manager unit still stops through systemd: kill of the verified unit, and the stop barrier",
    socketStop === "refused" && signalled && exited && inactive, { socketStop, signalled, exited, inactive });
  m.unit.release();
  other.unit.release();
  return s;
}

/** The previous released build's daemon module, or why it is not available. */
function previousBuild(file: string): { href: string } | { missing: string } {
  const root = process.env.COTAL_PREVIOUS_BUILD;
  if (!root) return { missing: "COTAL_PREVIOUS_BUILD is not set" };
  const path = join(root, "dist", "daemon", file);
  return existsSync(path) ? { href: new URL(`file://${path}`).href } : { missing: `COTAL_PREVIOUS_BUILD has no dist/daemon/${file}` };
}

async function previousUnit(s: Service): Promise<void> {
  const name = "L10 a Manager unit from the previous build is still controlled by the new supervisor";
  const build = previousBuild("manager-unit.js");
  if ("missing" in build) { skip(name, build.missing); return; }
  const entry = new URL(build.href).pathname;
  nameInRecord(mainPid(s.unit));
  const old = await launchManager(`old-${run}`, undefined, new URL(`file://${entry}`).href);
  const result = await viaSupervisor(s, old, "hold-service");
  check(name, accepted(result), { accepted: accepted(result) });
  await old.unit.stopUnit(await old.unit.verifyNative()).catch(() => {});
  old.unit.release();
}

/**
 * A unit launched by this build, then the daemon service restarted on the previous build (as a
 * restore does): the service's new main process holds the lifetime lock and sends a guarded frame
 * through the previous build's own `holdLifetime` and `findManagerUnit(...).request`. The unit must
 * rebind to it once the pinned process is gone, with one change notice.
 */
async function previousDaemon(s: Service): Promise<void> {
  const name = "L13 a unit launched by this build accepts the previous build's daemon after a restore restarts the service on it, with one change notice";
  const unitModule = previousBuild("manager-unit.js"), lifetimeModule = previousBuild("lifetime.js");
  if ("missing" in unitModule) { skip(name, unitModule.missing); return; }
  if ("missing" in lifetimeModule) { skip(name, lifetimeModule.missing); return; }
  nameInRecord(mainPid(s.unit));
  const m = await launchManager(`restore-${run}`, s);
  const before = effects(m).filter((e) => e.kind === "machine-supervisor-changed").length;
  const out = join(root, "previous-daemon.json");
  const client = join(root, "previous-daemon.mjs");
  writeFileSync(client, `
import { writeFileSync } from "node:fs";
import { holdLifetime } from ${JSON.stringify(lifetimeModule.href)};
import { findManagerUnit } from ${JSON.stringify(unitModule.href)};
const paths = ${JSON.stringify(paths)};
holdLifetime(paths.lock);
setInterval(() => {}, 1000);
let result;
try {
  const unit = await findManagerUnit(${JSON.stringify(home)}, ${JSON.stringify(`restore-${run}`)}, paths, false);
  const reply = await unit.request({ kind: "machine-generation", attemptId: "previous-daemon-1", op: "hold-service" });
  unit.release();
  result = { ok: reply.ok === true };
} catch (error) { result = { ok: false, error: String(error && error.message || error).slice(0, 200) }; }
writeFileSync(${JSON.stringify(out)}, JSON.stringify(result));
`, { mode: 0o600 });
  const file = units.get(s.unit)!;
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace(/^Type=notify$/m, "Type=exec").replace(/^ExecStart=.*$/m, `ExecStart=${process.execPath} ${client}`), { mode: 0o600 });
  ctl("daemon-reload");
  const oldMain = mainPid(s.unit);
  ctl("restart", "--no-block", s.unit);
  const restarted = await until(() => activeState(s.unit) === "active" && mainPid(s.unit) > 0 && mainPid(s.unit) !== oldMain, 20_000);
  if (restarted) recordPid(mainPid(s.unit));
  const answered = await until(() => existsSync(out), 20_000);
  const result = answered ? JSON.parse(readFileSync(out, "utf8")) as { ok: boolean; error?: string } : { ok: false, error: "no answer" };
  const log = effects(m);
  const changes = log.filter((e) => e.kind === "machine-supervisor-changed").length - before;
  const at = log.findIndex((e) => e.attemptId === "previous-daemon-1");
  check(name, restarted && result.ok && changes === 1 && log[at - 1]?.kind === "machine-supervisor-changed", { restarted, ok: result.ok, changes, error: result.error });
  // Back to this build's supervisor for the cells after this one.
  writeFileSync(file, original, { mode: 0o600 });
  ctl("daemon-reload");
  const clientMain = mainPid(s.unit);
  rmSync(s.control, { force: true });
  ctl("restart", "--no-block", s.unit);
  await until(() => activeState(s.unit) === "active" && mainPid(s.unit) !== clientMain && existsSync(s.control), 20_000);
  recordPid(mainPid(s.unit));
  nameInRecord(mainPid(s.unit));
  await m.unit.stopUnit(await m.unit.verifyNative()).catch(() => {});
  m.unit.release();
}

/** The same supervisor service with its unit file still on NotifyAccess=all, as an install not yet rewritten. */
async function notifyAll(s: Service): Promise<void> {
  const file = units.get(s.unit)!;
  writeFileSync(file, readFileSync(file, "utf8").replace("NotifyAccess=main", "NotifyAccess=all"), { mode: 0o600 });
  ctl("daemon-reload");
  ctl("restart", "--no-block", s.unit);
  const ready = await until(() => activeState(s.unit) === "active", 15_000);
  recordPid(mainPid(s.unit));
  nameInRecord(mainPid(s.unit));
  await until(() => existsSync(s.control), 5000);
  const m = await launchManager(`all-${run}`, s);
  const results: Record<string, boolean> = {};
  for (const op of ["hold-service", "prepare", "abort"] as const) results[op] = accepted(await viaSupervisor(s, m, op));
  check("L11 a service still on NotifyAccess=all reaches active, and its main process is accepted for today's guarded ops",
    ready && Object.values(results).every(Boolean), { ready, ...results });
  await m.unit.stopUnit(await m.unit.verifyNative()).catch(() => {});
  m.unit.release();
}

let failedEarly: unknown;
try {
  writeFileSync(supervisorScript, SUPERVISOR, { mode: 0o600 });
  const version = execFileSync("systemctl", ["--version"], { encoding: "utf8", timeout: 5000 }).split("\n")[0]?.match(/systemd (\d+)/)?.[1] ?? "unknown";
  console.log(`  systemd ${version}`);
  await notifyCells();
  const supervisor = await guardCells();
  await previousUnit(supervisor);
  await previousDaemon(supervisor);
  await notifyAll(supervisor);
  check("L12 no refused frame in this run had any effect on a Manager unit", refusedFrames.length > 0 && refusedFrames.every((x) => x === 0), { refused: refusedFrames.length, withEffect: refusedFrames.filter(Boolean).length });
} catch (e) {
  failedEarly = e;
  fail++;
  console.log(`  ✗ FAIL: the run stopped early: ${(e as Error).message.split("\n")[0]}`);
} finally {
  clearTimeout(watchdog);
  cleanup();
}
console.log(`\nMANAGER UNIT SUPERVISOR LIVE ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed, ${skipped} skipped)`);
const leaked = leakLine();
process.exit(fail === 0 && leaked === 0 && failedEarly === undefined ? 0 : 1);
