/**
 * A custodial seat outlives the stop of the hosted Manager unit that launched it.
 *
 * Drives a REAL hosted Manager unit (a transient systemd user service started by the product's own
 * `launchManagerUnit`) and REAL pty children (one synthetic seat launched by `CustodialPtyRuntime`
 * from inside that unit). The unit's main is a fixture that serves the real control socket; it is
 * not the full Manager, which would need a broker and a sign-in. The stop is the product barrier,
 * `ManagerUnit.stopUnit`, followed by the unit's inactive check.
 *
 * Needs a systemd user manager on unified cgroup v2. Every unit it touches is one whose exact name
 * it recorded (the Manager units it launched, the scope it read from its own custodian's cgroup);
 * every pid it signals is one it recorded, checked by start token first. The private home, the seat
 * root and every recorded unit are removed in `finally`, on SIGINT/SIGTERM and by a 55 s watchdog.
 * Values it searches for are printed only as found or not found.
 *
 * Run: pnpm smoke:manager-seat-scope:live
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adoptSeatSync, launchSeat, processStartToken, readRecord, reapSeat, recordPath, seatId, type SeatRecord } from "@cotal-ai/seat";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { holdLifetime } from "../daemon/lifetime.js";
import type { ManagerLocation, ManagerTicket } from "../daemon/manager-host.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";
import { launchManagerUnit, type ManagerUnit } from "../daemon/manager-unit.js";

if (process.platform !== "linux") {
  console.log(`MANAGER SEAT SCOPE COMPLETE on ${process.platform}: Linux user units only (no skip-as-pass)`);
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

const VERSION = "0.0.0";
const MANAGER = "manager-seat-scope-test";
const run = randomBytes(6).toString("hex");
const home = mkdtempSync(join(tmpdir(), "seat-scope-"));
const seatRoot = makeSeatRoot("ss-");
const paths = daemonPaths({ XDG_RUNTIME_DIR: home }, home);
const fakeValue = `fake-token-not-a-secret-${randomBytes(8).toString("hex")}`;
const fakeFile = join(home, "fake-value");

/** Every unit this run created or found its own custodian in, by exact name. Nothing else is touched. */
const units = new Set<string>();
/** Every pid this run may signal, with the start token it had when recorded. */
const pids = new Map<number, string>();
const recordPid = (pid: number): void => {
  const start = processStartToken(pid);
  if (start !== undefined) pids.set(pid, start);
};

const ctl = (...args: string[]): string => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 10_000 }).trim();
const prop = (unit: string, name: string): string => ctl("show", `--property=${name}`, "--value", unit);
const cgroupOf = (pid: number): string | undefined => {
  try {
    return readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find((l) => l.startsWith("0::"))?.slice(3);
  } catch {
    return undefined;
  }
};
const sameStart = (pid: number, start: string | undefined): boolean => start !== undefined && processStartToken(pid) === start;
const found = (haystack: string, needles: string[]): string => (needles.some((n) => haystack.includes(n)) ? "found" : "not found");

let cleaned = false;
let lifetime: ReturnType<typeof holdLifetime> | undefined;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  for (const unit of units) {
    try {
      const state = ctl("show", "--property=LoadState,ActiveState", unit);
      if (/^LoadState=not-found$/m.test(state)) continue;
      if (!/^ActiveState=(inactive|failed)$/m.test(state)) ctl("stop", unit);
      if (/^ActiveState=failed$/m.test(ctl("show", "--property=ActiveState", unit))) ctl("reset-failed", unit);
    } catch (e) {
      console.log(`  cleanup: ${unit} did not stop (${(e as Error).message.split("\n")[0]})`);
    }
  }
  for (const [pid, start] of pids) {
    if (!sameStart(pid, start)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  lifetime?.release();
  rmSync(home, { recursive: true, force: true });
  rmSync(seatRoot, { recursive: true, force: true });
}
function leakLine(): number {
  const loaded = [...units].filter((unit) => {
    try {
      return !/^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", unit));
    } catch {
      return true;
    }
  });
  console.log(`${loaded.length} recorded units loaded${loaded.length ? `: ${loaded.join(" ")}` : ""}`);
  return loaded.length;
}
const abort = (code: number) => (): void => {
  cleanup();
  leakLine();
  process.exit(code);
};
process.once("SIGINT", abort(130));
process.once("SIGTERM", abort(143));
const watchdog = setTimeout(() => {
  console.log("  ✗ FAIL: the run passed its 55 s cap");
  abort(1)();
}, 55_000);
watchdog.unref();

const managerUnitEntry = new URL("../dist/daemon/manager-unit.js", import.meta.url).href;
const runtimeEntry = new URL("../../implementations/manager/dist/runtime/custodial-pty.js", import.meta.url).href;
const managerEntry = new URL("../../implementations/manager/dist/runtime/index.js", import.meta.url).href;
const HEADLESS = "setInterval(()=>{},1000)";
const CHILD = "const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.on('data',(d)=>fs.appendFileSync(process.env.SINK,d));setInterval(()=>{},1000)";
/** The unit's main. Arguments carry paths only; the fake value is read from a private file. */
const FIXTURE = `
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { serveManagerUnit } from ${JSON.stringify(managerUnitEntry)};
import { CustodialPtyRuntime } from ${JSON.stringify(runtimeEntry)};
import { createRuntime } from ${JSON.stringify(managerEntry)};
const [mode, space, seatRoot, out, fakeFile] = process.argv.slice(2, 7);
let seat;
const hosted = [];
process.on("SIGTERM", () => {
  try { seat?.release?.(); } catch {}
  // The Manager's default stop: a handle with release is released, any other is stopped and awaited.
  void Promise.all(hosted.map(async (h) => {
    if (typeof h.release === "function") return h.release();
    h.stop({ graceful: false });
    await Promise.race([h.waitForExit(), new Promise((r) => setTimeout(r, 5000))]);
  })).finally(() => process.exit(0));
  if (!hosted.length) setTimeout(() => process.exit(0), 200);
});
setInterval(() => {}, 1000);
const children = (pid) => {
  const found = [];
  let tasks = [];
  try { tasks = readdirSync("/proc/" + pid + "/task"); } catch { return found; }
  for (const t of tasks) {
    let list = "";
    try { list = readFileSync("/proc/" + pid + "/task/" + t + "/children", "utf8"); } catch {}
    for (const c of list.split(" ").filter(Boolean).map(Number)) found.push(c, ...children(c));
  }
  return found;
};
await serveManagerUnit(${JSON.stringify(home)}, space, ${JSON.stringify(paths)}, ${JSON.stringify(VERSION)}, process.argv.at(-1));
const env = { PATH: process.env.PATH ?? "", SINK: seatRoot + "/" + mode + ".sink", FAKE_PROVIDER_KEY: readFileSync(fakeFile, "utf8").trim() };
if (mode === "nobus") { delete process.env.DBUS_SESSION_BUS_ADDRESS; delete process.env.XDG_RUNTIME_DIR; }
let result;
if (mode === "handover") {
  process.env.COTAL_SEAT_ROOT = seatRoot;
  const rt = createRuntime("auto", "cotal-" + space, { assignment: () => ({ space, managerInstanceId: ${JSON.stringify(MANAGER)} }), supervised: true });
  const terminal = rt.spawn("seat-handover", { command: process.execPath, args: ["-e", ${JSON.stringify(CHILD)}], env }, seatRoot);
  hosted.push(terminal);
  await terminal.write?.("BEFORE-HANDOVER");
  let handover;
  try { handover = await rt.handover({ kind: "pty", id: terminal.reference.id }); } catch (e) { handover = { error: String(e?.message ?? e).slice(0, 160) }; }
  let late;
  try { await terminal.write("LATE"); late = "accepted"; } catch (e) { late = String(e?.message ?? e).slice(0, 80); }
  hosted.length = 0;
  result = { id: terminal.reference?.id, spawned: true, handover, late };
} else if (mode === "hosted") {
  process.env.COTAL_SEAT_ROOT = seatRoot;
  const rt = createRuntime("auto", "cotal-" + space, { assignment: () => ({ space, managerInstanceId: ${JSON.stringify(MANAGER)} }), supervised: true });
  const terminal = rt.spawn("seat-hosted", { command: process.execPath, args: ["-e", ${JSON.stringify(CHILD)}], env }, seatRoot);
  const headless = rt.spawn("seat-headless", { command: process.execPath, args: ["-e", ${JSON.stringify(HEADLESS)}], env: { PATH: env.PATH }, headless: true }, seatRoot);
  hosted.push(terminal, headless);
  result = { id: terminal.reference?.id, spawned: true, release: typeof terminal.release === "function", headlessPid: headless.pid, headlessInProcess: headless.headless === true };
} else {
  const rt = new CustodialPtyRuntime(seatRoot, { space, managerInstanceId: ${JSON.stringify(MANAGER)} });
  // "collide" launches under an id the suite chose, whose scope name the suite already holds.
  const reference = mode === "collide" ? { kind: "pty", id: readFileSync(seatRoot + "/collide.id", "utf8").trim() } : rt.reserve();
  try {
    seat = rt.spawn("seat-" + mode, { command: process.execPath, args: ["-e", ${JSON.stringify(CHILD)}], env }, seatRoot, reference);
    result = { id: reference.id, spawned: true };
  } catch (e) {
    result = { id: reference.id, spawned: false };
  }
}
result.children = children(process.pid);
writeFileSync(out + ".tmp", JSON.stringify(result));
renameSync(out + ".tmp", out);
`;

type FixtureResult = { id?: string; spawned: boolean; children: number[]; release?: boolean; headlessPid?: number; headlessInProcess?: boolean; handover?: { id?: string; gen?: number; error?: string }; late?: string };
type Launched = { unit: ManagerUnit; name: string; where: ManagerLocation; ticket: ManagerTicket; result: FixtureResult };

/** Launches one hosted Manager unit and records its name as soon as the product has written it. */
async function launch(space: string, mode: "seat" | "nobus" | "hosted" | "collide" | "handover"): Promise<Launched> {
  const fixture = join(home, "unit.mjs");
  if (!existsSync(fixture)) writeFileSync(fixture, FIXTURE, { mode: 0o600 });
  const out = join(home, `${space}.json`);
  const bare = linuxManagerHost.location(home, space, paths);
  mkdirSync(dirname(bare.file), { recursive: true, mode: 0o700 });
  const ticketOf = (): ManagerTicket => JSON.parse(readFileSync(bare.file, "utf8")) as ManagerTicket;
  const where = (): ManagerLocation => linuxManagerHost.location(home, space, paths, ticketOf());
  let launched = false;
  const watcher = (async () => {
    while (!launched) {
      try {
        units.add(where().unit);
        return;
      } catch {
        await wait(5);
      }
    }
  })();
  let unit: ManagerUnit;
  try {
    unit = await launchManagerUnit(home, space, paths, VERSION, process.execPath, [fixture, mode, space, seatRoot, out, fakeFile], home, process.env);
  } finally {
    launched = true;
    await watcher;
  }
  const located = where();
  units.add(located.unit);
  recordPid(unit.pid);
  if (!(await until(() => existsSync(out), 15_000))) throw new Error(`the ${mode} fixture wrote no result`);
  const result = JSON.parse(readFileSync(out, "utf8")) as FixtureResult;
  return { unit, name: located.unit, where: located, ticket: ticketOf(), result };
}

/** Records the seat's processes and, as soon as the custodian exists, the scope it runs in. */
function adoptRecord(id: string | undefined): SeatRecord | undefined {
  if (id === undefined) return undefined;
  const path = recordPath(seatRoot, id);
  if (!existsSync(path)) return undefined;
  const rec = readRecord(path);
  recordPid(rec.custodianPid);
  recordPid(rec.childPid);
  const leaf = cgroupOf(rec.custodianPid)?.split("/").at(-1);
  if (leaf?.endsWith(".scope")) units.add(leaf);
  return rec;
}

async function survival(): Promise<void> {
  const { unit, name, where, ticket, result } = await launch(`seat-scope-${run}`, "seat");
  const rec = adoptRecord(result.id);
  const invocation = await unit.verifyNative();
  check("G0 the hosted Manager unit is active and transient, its main is the fixture, its invocation verified",
    prop(name, "ActiveState") === "active" && prop(name, "Transient") === "yes" && prop(name, "MainPID") === String(unit.pid) && /^[a-f0-9]{32}$/.test(invocation));
  if (!rec) {
    check("G1 the seat launched from inside the unit", false, { spawned: result.spawned });
    return;
  }
  const custodianStart = processStartToken(rec.custodianPid);
  const childStart = processStartToken(rec.childPid);
  check("G1 the seat launched from inside the unit; custodian and child are live", result.spawned && custodianStart !== undefined && childStart !== undefined);

  const unitGroup = prop(name, "ControlGroup");
  const custodianGroup = cgroupOf(rec.custodianPid) ?? "";
  const scope = custodianGroup.split("/").at(-1) ?? "";
  check("R1 the custodian's cgroup is neither the Manager unit's cgroup nor below it, and is the seat's own .scope",
    unitGroup !== "" && custodianGroup !== unitGroup && !custodianGroup.startsWith(`${unitGroup}/`) && scope.endsWith(".scope"),
    { unit: unitGroup, custodian: custodianGroup });

  await exposure(rec, hasOwnScope(scope, rec) ? scope : undefined);
  const needles = [fakeValue, rec.token];
  const hasScope = scope.endsWith(".scope") && units.has(scope);
  const scopeShow = hasScope ? ctl("show", scope) : "";
  console.log(`  scope properties: ${hasScope ? found(scopeShow, needles) : "no scope"}`);
  check("R6a the token and the provider value are not on the seat scope's properties", hasScope && found(scopeShow, needles) === "not found");
  const elsewhere = { unit: found(ctl("show", name), needles), environment: found(ctl("show-environment"), needles), cmdline: found(readFileSync(`/proc/${rec.custodianPid}/cmdline`, "utf8"), needles) };
  console.log(`  manager unit properties: ${elsewhere.unit}; service manager environment: ${elsewhere.environment}; custodian command line: ${elsewhere.cmdline}`);
  check("R6b the token and the provider value are not on the Manager unit, the service manager's environment or the custodian's command line",
    elsewhere.unit === "not found" && elsewhere.environment === "not found" && elsewhere.cmdline === "not found");

  const fixtureStart = processStartToken(unit.pid);
  await unit.stopUnit(invocation);
  const inactive = await linuxManagerHost.inactive(where, ticket);
  check("G2 the barrier ran: stopUnit returned, the unit is inactive and the fixture's pid and start token are gone", inactive && !sameStart(unit.pid, fixtureStart));
  unit.release();

  await wait(300);
  check("R2 after the barrier the custodian has the same pid and start token and is live", sameStart(rec.custodianPid, custodianStart));
  check("R3 after the barrier the child has the same pid and start token and is live", sameStart(rec.childPid, childStart));
  let procs = "";
  try {
    procs = hasScope ? readFileSync(`/sys/fs/cgroup${custodianGroup}/cgroup.procs`, "utf8") : "";
  } catch {
    /* scope gone */
  }
  const members = procs.split("\n").filter(Boolean).map(Number);
  check("R5 the scope's cgroup.procs still holds the custodian and the child", members.includes(rec.custodianPid) && members.includes(rec.childPid), { members: members.length });

  await successor(rec, hasScope ? scope : undefined);
}

async function successor(rec: SeatRecord, scope: string | undefined): Promise<void> {
  const handle = adoptSeatSync(readRecordOr(rec));
  let custody: { protocol: number; gen?: number } | undefined;
  let wrote = false;
  try {
    custody = await handle.custody();
    await handle.write("SUCCESSOR");
    wrote = await until(() => {
      try {
        return readFileSync(join(seatRoot, "seat.sink"), "utf8").includes("SUCCESSOR");
      } catch {
        return false;
      }
    }, 2_000);
  } catch {
    /* reported below */
  }
  check("R4 the successor adopts from the seat record: protocol 2, claim of generation 2 granted, its write reaches the child", custody?.protocol === 2 && custody.gen === 2 && wrote, custody);

  try {
    handle.stop({ graceful: false });
    await Promise.race([handle.waitForExit(), wait(5_000)]);
  } catch {
    /* the seat may already be gone */
  }
  handle.close();
  let reaped = false;
  try {
    reaped = (await reapSeat(seatRoot, rec.id)).outcome === "reaped";
  } catch {
    /* reported below */
  }
  const scopeGone = scope !== undefined && (await until(() => /^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", scope)), 5_000));
  const processesGone = !sameStart(rec.custodianPid, pids.get(rec.custodianPid)) && !sameStart(rec.childPid, pids.get(rec.childPid));
  check("R7 cleanup through the product: the seat is reaped, its scope existed and is now gone, no process of the seat remains", reaped && scopeGone && processesGone, { reaped, scope: scope ?? "none", scopeGone, processesGone });
}

const readRecordOr = (rec: SeatRecord): SeatRecord => {
  try {
    return readRecord(recordPath(seatRoot, rec.id));
  } catch {
    return rec;
  }
};

async function negativeLaunch(): Promise<void> {
  const { unit, result } = await launch(`seat-nobus-${run}`, "nobus");
  const rec = adoptRecord(result.id);
  check("R8 without a session bus the launch fails: no custodian, no seat record, no child of the fixture (no in-process seat)",
    !result.spawned && rec === undefined && result.children.length === 0,
    { spawned: result.spawned, record: rec !== undefined, children: result.children.length });
  for (const pid of result.children) recordPid(pid);
  await unit.stopUnit().catch(() => undefined);
  unit.release();
}

/** A plain stop of a hosted Manager keeps today's result: its seats stop with it. */
async function plainHostedStop(): Promise<void> {
  const { unit, name, where, ticket, result } = await launch(`seat-hosted-${run}`, "hosted");
  const rec = adoptRecord(result.id);
  if (result.headlessPid) recordPid(result.headlessPid);
  const unitGroup = prop(name, "ControlGroup");
  const scope = rec ? (cgroupOf(rec.custodianPid) ?? "").split("/").at(-1) ?? "" : "";
  check("H1 inside the hosted unit, the Manager's pty runtime starts a terminal seat under a custodian in its own scope",
    rec !== undefined && scope === `cotal-seat-${rec.id}.scope` && units.has(scope), { record: rec !== undefined, scope });
  check("H2 the terminal seat's handle has no release, so the default stop stops it", result.release === false, { release: result.release });
  const headlessGroup = result.headlessPid ? cgroupOf(result.headlessPid) : undefined;
  check("H3 a headless seat runs in the Manager's process, as today: in-process, in the unit's cgroup",
    result.headlessInProcess === true && headlessGroup === unitGroup, { inProcess: result.headlessInProcess, sameGroup: headlessGroup === unitGroup });
  const custodianStart = rec ? pids.get(rec.custodianPid) : undefined;
  const childStart = rec ? pids.get(rec.childPid) : undefined;
  const headlessStart = result.headlessPid ? pids.get(result.headlessPid) : undefined;
  await unit.stopUnit(await unit.verifyNative());
  const inactive = await linuxManagerHost.inactive(where, ticket);
  unit.release();
  const seatGone = rec !== undefined && (await until(() => !sameStart(rec.custodianPid, custodianStart) && !sameStart(rec.childPid, childStart), 5_000));
  const scopeGone = scope.endsWith(".scope") && (await until(() => /^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", scope)), 5_000));
  const headlessGone = result.headlessPid !== undefined && !sameStart(result.headlessPid, headlessStart);
  const unitGone = await until(() => /^LoadState=not-found$/m.test(ctl("show", "--property=LoadState", name)), 5_000);
  check("H4 a plain stop of the hosted unit ends the terminal seat and its scope and the headless seat, and leaves no unit loaded",
    inactive && seatGone && scopeGone && headlessGone && unitGone, { inactive, seatGone, scopeGone, headlessGone, unitGone });
}

const hasOwnScope = (scope: string, rec: SeatRecord): boolean => scope === `cotal-seat-${rec.id}.scope` && units.has(scope);

/**
 * What the seat's scope and its journal disclose. A positive control comes first: the scope's
 * Description and its journal window must hold the seat's own fixed description, so the reads are
 * proved to be of this unit before anything is called absent. Only found or not found is printed.
 */
async function exposure(rec: SeatRecord, scope: string | undefined): Promise<void> {
  const fixed = `cotal seat ${rec.id}`;
  const props = scope ? ctl("show", scope) : "";
  let journal = "";
  try {
    journal = scope ? execFileSync("journalctl", ["--user", `--user-unit=${scope}`, "--no-pager", "-o", "cat", "--since", "-5min"], { encoding: "utf8", timeout: 10_000 }) : "";
  } catch {
    /* read below as not found */
  }
  const description = /^Description=(.*)$/m.exec(props)?.[1] ?? "";
  console.log(`  seat scope Description is the fixed text: ${description === fixed ? "found" : "not found"}; fixed text in its journal window: ${journal.includes(fixed) ? "found" : "not found"}`);
  check("X1 positive control: the seat scope's Description is the fixed \"cotal seat <seat id>\"", scope !== undefined && description === fixed);
  check("X2 positive control: the journal window read for that scope holds the same fixed text", scope !== undefined && journal.includes(fixed));
  const markers = [fakeValue, rec.token];
  check("X3 neither the fake provider value nor the seat token is on the scope's properties or in its journal window",
    scope !== undefined && found(props, markers) === "not found" && found(journal, markers) === "not found");
  const custodianPath = (readFileSync(`/proc/${rec.custodianPid}/cmdline`, "utf8").split("\0")[1] ?? "").trim();
  const runMarker = (() => {
    const argv = readFileSync(`/proc/${rec.custodianPid}/cmdline`, "utf8").split("\0");
    return argv[argv.indexOf("--cotal-run") + 1] ?? "";
  })();
  const leaks = [process.execPath, custodianPath, runMarker].filter((v) => v.length > 0);
  check("X4 no path and no run marker reaches the scope's Description or its journal window",
    scope !== undefined && leaks.length === 3 && found(description, leaks) === "not found" && found(journal, leaks) === "not found");
}

/** A throwaway scope this suite starts and owns, recorded by exact name before it exists. */
async function decoyScope(name: string): Promise<{ pid: number; invocation: string }> {
  units.add(name);
  const helper = spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", `--unit=${name}`, "--", "sleep", "300"], { detached: true, stdio: "ignore" });
  helper.unref();
  if (helper.pid === undefined) throw new Error(`the decoy scope ${name} did not start`);
  const pid = helper.pid;
  if (!(await until(() => /^ActiveState=active$/m.test(ctl("show", "--property=ActiveState", name)), 5_000))) throw new Error(`the decoy scope ${name} is not active`);
  recordPid(pid);
  return { pid, invocation: prop(name, "InvocationID") };
}
const decoyIntact = (name: string, decoy: { pid: number; invocation: string }): boolean =>
  prop(name, "ActiveState") === "active" && prop(name, "InvocationID") === decoy.invocation && sameStart(decoy.pid, pids.get(decoy.pid));

/** Reap must refuse a record that names a unit other than its own seat's scope, and stop nothing. */
async function foreignScopeReap(): Promise<void> {
  const rec = launchSeat({ root: seatRoot, name: "foreign", spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "", SINK: join(seatRoot, "foreign.sink") } }, cwd: process.cwd() });
  recordPid(rec.custodianPid);
  recordPid(rec.childPid);
  const name = `cotal-seat-${seatId()}.scope`;
  const decoy = await decoyScope(name);
  const path = recordPath(seatRoot, rec.id);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), scope: name }), { mode: 0o600 });
  let refused = false;
  try {
    await reapSeat(seatRoot, rec.id, { graceMs: 3_000 });
  } catch {
    refused = true;
  }
  const seatLives = sameStart(rec.custodianPid, pids.get(rec.custodianPid)) && sameStart(rec.childPid, pids.get(rec.childPid));
  check("K1 a reap whose record names another seat's scope is refused before it signals anything: the seat's custodian and child still run", refused && seatLives, { refused, seatLives });
  check("K2 that reap leaves the named unit alone: still active, same invocation, its process alive", decoyIntact(name, decoy));
}

/** A reap must not stop a later occurrence of the seat's own scope name: it is left, custody kept. */
async function laterOccurrenceReap(): Promise<void> {
  const rec = launchSeat({ root: seatRoot, name: "later", spec: { command: process.execPath, args: ["-e", CHILD], env: { PATH: process.env.PATH ?? "", SINK: join(seatRoot, "later.sink") } }, cwd: seatRoot, space: "space-under-test", managerInstanceId: "manager-under-test" });
  recordPid(rec.custodianPid);
  recordPid(rec.childPid);
  const name = `cotal-seat-${rec.id}.scope`;
  const decoy = await decoyScope(name);
  const path = recordPath(seatRoot, rec.id);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), scope: name }), { mode: 0o600 });
  let refused = false;
  try {
    await reapSeat(seatRoot, rec.id, { graceMs: 3_000 });
  } catch {
    refused = true;
  }
  check("K5 a reap whose own scope name is held by a later occurrence leaves that unit active, same invocation, its process alive, and keeps custody",
    decoyIntact(name, decoy) && refused && existsSync(path), { intact: decoyIntact(name, decoy), refused, kept: existsSync(path) });
}

/** A launch whose scope name is already held must fail without stopping the unit that holds it. */
async function collidingLaunch(): Promise<void> {
  const id = seatId();
  writeFileSync(join(seatRoot, "collide.id"), id, { mode: 0o600 });
  const name = `cotal-seat-${id}.scope`;
  const decoy = await decoyScope(name);
  const { unit, result } = await launch(`seat-collide-${run}`, "collide");
  for (const pid of result.children) recordPid(pid);
  // The failed launch leaves no seat record, at most a failed-launch marker beside it naming the held scope.
  const record = result.id !== undefined && existsSync(recordPath(seatRoot, result.id));
  const markerFile = result.id !== undefined ? join(seatRoot, result.id, "failed-launch.json") : "";
  const marker = markerFile !== "" && existsSync(markerFile) ? (JSON.parse(readFileSync(markerFile, "utf8")) as { scope?: string }) : undefined;
  check("K3 a launch whose seat scope name is already held by another unit fails, leaving no seat record, at most a failed-launch marker of that scope",
    !result.spawned && !record && (marker === undefined || marker.scope === name), { spawned: result.spawned, record, marker: marker !== undefined });
  check("K4 the failed launch leaves the unit that held the name alone: still active, same invocation, its process alive", decoyIntact(name, decoy));
  await unit.stopUnit().catch(() => undefined);
  unit.release();
}

/** Item 10, runtime half: a hosted Manager hands a scoped seat over; its unit's stop leaves the seat. */
async function handoverStop(): Promise<void> {
  const { unit, result } = await launch(`seat-handover-${run}`, "handover");
  const rec = adoptRecord(result.id);
  check("V1 the runtime hands the seat over: generation 1, acknowledged", result.handover?.gen === 1 && result.handover.id === rec?.id, result.handover);
  check("V2 a write on the handed-over handle is refused as superseded", typeof result.late === "string" && result.late.startsWith("superseded"), result.late);
  const custodianStart = rec ? pids.get(rec.custodianPid) : undefined;
  const childStart = rec ? pids.get(rec.childPid) : undefined;
  await unit.stopUnit(await unit.verifyNative());
  unit.release();
  await wait(300);
  check("V3 after the unit's stop the handed-over seat's custodian and child still run", rec !== undefined && sameStart(rec.custodianPid, custodianStart) && sameStart(rec.childPid, childStart));
  if (!rec) return;
  const successor = adoptSeatSync(readRecord(recordPath(seatRoot, rec.id)));
  const custody = await successor.custody().catch(() => undefined);
  await successor.write("SUCCESSOR-WRITE").catch(() => undefined);
  const seen = await until(() => {
    try {
      return readFileSync(join(seatRoot, "handover.sink"), "utf8").includes("SUCCESSOR-WRITE");
    } catch {
      return false;
    }
  }, 2_000);
  check("V4 the successor claims generation 2 and its write reaches the child", custody?.gen === 2 && seen, custody);
  successor.stop({ graceful: false });
  await Promise.race([successor.waitForExit(), wait(5_000)]);
  successor.close();
  await reapSeat(seatRoot, rec.id).catch(() => undefined);
}

let failedEarly: unknown;
try {
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
  writeFileSync(fakeFile, fakeValue, { mode: 0o600 });
  lifetime = holdLifetime(paths.lock);
  await survival();
  await negativeLaunch();
  await plainHostedStop();
  await foreignScopeReap();
  await collidingLaunch();
  await laterOccurrenceReap();
  await handoverStop();
} catch (e) {
  failedEarly = e;
  fail++;
  console.log(`  ✗ FAIL: the run stopped early: ${(e as Error).message.split("\n")[0]}`);
} finally {
  clearTimeout(watchdog);
  cleanup();
}
console.log(`\nMANAGER SEAT SCOPE ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
const leaked = leakLine();
process.exit(fail === 0 && leaked === 0 && failedEarly === undefined ? 0 : 1);
