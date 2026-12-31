/**
 * What a graceful stop of an OpenCode terminal seat leaves running.
 *
 * Starts the built launcher (`dist/serve.js`) under the manager's own pty runtime, against a stub
 * `opencode` that logs each role it plays (serve, TUI, helpers) with its pid and its start field,
 * then stops the seat only through `handle.stop({ graceful: true })` and counts, per recorded role,
 * whether it is alive at 1, 5, 10 and 70 seconds.
 *
 *   a. every role ends when it is signalled
 *   b. the serve takes 4 s to end after its signal
 *   c. the TUI ignores its signal
 *   d. one helper stays in the launcher's group
 *   e. a seat role in the launcher's group that ignores both SIGTERM and SIGHUP
 *   f. a seat role the serve starts in a session of its own
 *   g. a role whose parent ended before the stop: it is not recorded, so it is not signalled and not
 *      ended. The cell grades that limit (it stays alive and receives no SIGTERM), so it passes
 *      before and after a fix that walks recorded children.
 *   q. a role two levels below the serve that ignores both signals, under a middle role that stays
 *      alive: the shape of a foreground child that blocks below a shell. It models depth only, not a
 *      real lock; the recorded walk follows parents that are still running, so it reaches the leaf.
 *   h. a pid whose start field changed is never signalled
 *   i. a children list is read only from numbers, and the walk takes a living recorded member's
 *      children and nothing else that runs beside it
 *   k. a recorded process gets one SIGTERM, then waits, then SIGKILL after the grace
 *   h, i and k run the recording functions directly over processes this suite starts itself.
 *   j. a despawn through a Manager over the suite's own pty handle, with its stop bound at 2 s, below
 *      the grace: the first reply is an error that counts the recorded processes still running and the
 *      name stays held; a despawn by a caller without the right is refused and signals nothing; the
 *      spawner's despawn is then repeated every second for at most 30 s until it answers ok, and it
 *      frees the name with both processes gone and each having received one SIGTERM, however many
 *      repeats it took. A reply is never printed, only whether it was the refusal sentence.
 *   l, m, n, o. the four other Manager stop paths, each over a seat with a role that ignores both
 *      signals: a once seat's stop, the forced stop of a just placed seat, a seat's own stop and a
 *      Manager shutdown. The name stays held from the stop call until the recorded processes ended
 *      (a start of the same name is refused by the predicate both start paths ask, `nameInUse`, and
 *      allowed once they ended), and a stop that cannot prove them within the bound says so in the
 *      Manager's log, or in the shutdown's error. The shutdown ends the Manager, so its cell grades
 *      the name held until the bound and the unproved seat named with its count, and not a freed name.
 *      Nothing is printed but booleans.
 *   r. a once seat whose stop was refused at its bound frees its name by itself when the recorded
 *      processes end after all, with one SIGTERM and no command sent. A despawn of the name after no
 *      proof at all is a named gap of this suite, not a cell.
 *   s. a late proof frees only the entry it was recorded for: an old stop is refused at its bound, a
 *      new seat takes the same name, the old processes then end, and the new seat keeps its row. The Manager is built in this file with its endpoint stubbed by cast, as the exit-cause
 *      suite does, and its log lines are not printed.
 *
 * A role is found only by the pid and start field the stub logged. A signal goes only to such a pid
 * after the start field still matches, one pid at a time, never to a group. No process list, command
 * line or environment of anything this suite did not start is read. The output carries fixed labels
 * and counts only. A cell whose setup did not hold is NOT REACHED: it counts as neither passed nor
 * failed, and the suite exits 1. Setup holds when every role is alive, the launcher leads its own
 * session, each role of the seat is in that session, except the roles started in a session of their
 * own, and a role that must be an orphan has lost its parent.
 *
 * Graded per cell: after 10 s and after 70 s no role of the seat is alive, except the roles a cell
 * lists as staying: the orphan of cell g, which nothing is meant to signal and which must still be
 * alive (it proves the count can tell a live role from a gone one). Cell g also grades that its
 * witness received no SIGTERM. The counts at 1 s and 5 s are printed and not graded.
 *
 * Run: pnpm smoke:opencode-graceful-stop   (Linux; needs the connector built)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHandle, LaunchSpec } from "@cotal-ai/core";
import { GRACE_MS } from "@cotal-ai/seat";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { createRuntime } from "../src/index.js";
import { Manager } from "../src/manager.js";
import { ChildrenListUnreadable, extendRecorded, parseChildren, recordPair, signalRecorded, type RecordedPair } from "../src/runtime/recorded-processes.js";

if (process.platform !== "linux") skipSuite("opencode-graceful-stop reads /proc and drives a POSIX stub opencode");

const ROLES = ["launcher", "serve", "tui", "helper_group", "deaf_group", "session_seat", "orphan_witness", "slow_group", "chain_mid", "chain_leaf"] as const;
type Role = typeof ROLES[number];
type Seen = "alive" | "gone" | "unlogged";
interface Recorded { pid: number; start: string }
/**
 * `own` lists the roles that start in a session of their own. `stays` lists the roles a cell grades
 * alive because nothing is meant to signal them. `orphan` is a role whose parent must have ended
 * before the stop. `witness` makes the cell also grade that no role received a SIGTERM.
 */
interface CellDef {
  id: string; label: string; env: Record<string, string>; roles: readonly Role[];
  own?: readonly Role[]; stays?: readonly Role[]; orphan?: Role; witness?: true;
}
interface Held { handle?: AgentHandle; root: string; recorded: () => Map<Role, Recorded> }

const MARKS_S = [1, 5, 10, 70] as const;
const READY_MS = 30_000;
const POLL_MS = 100;
const CELLS: readonly CellDef[] = [
  { id: "a", label: "a: every role ends when it is signalled", env: {}, roles: ["launcher", "serve", "tui"] },
  { id: "b", label: "b: a serve that takes 4 s to end", env: { STUB_SERVE_END_MS: "4000" }, roles: ["launcher", "serve", "tui"] },
  { id: "c", label: "c: a TUI that ignores its signal", env: { STUB_TUI_IGNORE_TERM: "1" }, roles: ["launcher", "serve", "tui"] },
  {
    id: "d", label: "d: a helper in the launcher's group",
    env: { STUB_HELPER_GROUP: "1" }, roles: ["launcher", "serve", "tui", "helper_group"],
  },
  {
    id: "e", label: "e: a seat role in the launcher's group that ignores both signals",
    env: { STUB_DEAF_GROUP: "1" }, roles: ["launcher", "serve", "tui", "deaf_group"],
  },
  {
    id: "f", label: "f: a seat role the serve starts in a session of its own",
    env: { STUB_SESSION_SEAT: "1" }, roles: ["launcher", "serve", "tui", "session_seat"], own: ["session_seat"],
  },
  {
    id: "q", label: "q: a blocked child two levels below the serve, under a parent that stays alive, is ended",
    env: { STUB_CHAIN: "1" }, roles: ["launcher", "serve", "tui", "chain_mid", "chain_leaf"],
  },
  {
    id: "g", label: "g: a role whose parent ended before the stop is neither signalled nor ended",
    env: { STUB_ORPHAN: "1" }, roles: ["launcher", "serve", "tui", "orphan_witness"],
    stays: ["orphan_witness"], orphan: "orphan_witness", witness: true,
  },
];

/**
 * A helper records itself once its handlers are installed, so a role logged as deaf already is.
 * A witness ignores SIGHUP and writes a line for every SIGTERM it receives. A middle role starts a
 * witness, which stays in the seat's session, and ends at once, so the witness loses its parent.
 */
const HELPER = `const fs = require("node:fs");
const role = process.argv[2];
const mode = process.argv[3];
if (mode === "middle") {
  process.getBuiltinModule("node:child_process").spawn(process.execPath, [process.argv[1], role, "witness"], { stdio: "ignore" });
  process.exit(0);
}
function counted() { fs.appendFileSync(process.env.STUB_TERM_LOG + "." + role, "t\\n"); }
if (mode === "mid") {
  process.getBuiltinModule("node:child_process").spawn(process.execPath, [process.argv[1], "chain_leaf", "deaf"], { stdio: "ignore" });
}
if (mode === "deaf") { process.on("SIGHUP", function () {}); process.on("SIGTERM", counted); }
if (mode === "slow") {
  process.on("SIGHUP", function () {});
  process.on("SIGTERM", function () { counted(); setTimeout(function () { process.exit(0); }, 2500); });
}
if (mode === "witness") {
  process.on("SIGHUP", function () {});
  process.on("SIGTERM", function () { fs.appendFileSync(process.env.STUB_TERM_LOG, "t\\n"); });
}
const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8").replace(/^[\\s\\S]*\\) /, "").split(" ");
fs.appendFileSync(process.env.STUB_LOG, role + " " + process.pid + " " + stat[19] + "\\n");
setInterval(function () {}, 1000);
`;

const STUB = `const cp = process.getBuiltinModule("node:child_process");
const fs = process.getBuiltinModule("node:fs");
function startOf(pid) { return fs.readFileSync("/proc/" + pid + "/stat", "utf8").replace(/^[\\s\\S]*\\) /, "").split(" ")[19]; }
function record(role, pid) { fs.appendFileSync(process.env.STUB_LOG, role + " " + pid + " " + startOf(pid) + "\\n"); }
function helper(role, detached, mode) {
  cp.spawn(process.execPath, [process.env.STUB_HELPER, role, mode], { stdio: "ignore", detached: detached });
}
const mode = process.argv[2];
if (mode === "--version") console.log("1.2.3");
else if (mode === "serve") {
  record("serve", process.pid);
  console.log("[cotal-session] stub-session");
  if (process.env.STUB_HELPER_GROUP === "1") helper("helper_group", false, "plain");
  if (process.env.STUB_DEAF_GROUP === "1") helper("deaf_group", false, "deaf");
  if (process.env.STUB_SESSION_SEAT === "1") helper("session_seat", true, "plain");
  if (process.env.STUB_ORPHAN === "1") helper("orphan_witness", false, "middle");
  if (process.env.STUB_SLOW_GROUP === "1") helper("slow_group", false, "slow");
  if (process.env.STUB_CHAIN === "1") helper("chain_mid", false, "mid");
  process.on("SIGTERM", function () { setTimeout(function () { process.exit(0); }, Number(process.env.STUB_SERVE_END_MS || 0)); });
  setInterval(function () {}, 1000);
} else if (mode === "attach") {
  record("tui", process.pid);
  if (process.env.STUB_TUI_IGNORE_TERM === "1") process.on("SIGTERM", function () {});
  setInterval(function () {}, 1000);
} else process.exit(2);
`;

const serveJs = new URL("../../../extensions/connector-opencode/dist/serve.js", import.meta.url).pathname;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The start field of /proc/<pid>/stat, the one identity a recycled pid cannot share. */
function readStat(pid: number): { state: string; parent: string; session: string; start: string } | undefined {
  try {
    const rest = readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^[\s\S]*\) /, "").split(" ");
    return { state: rest[0] ?? "", parent: rest[1] ?? "", session: rest[3] ?? "", start: rest[19] ?? "" };
  } catch {
    return undefined;
  }
}
/** The seat's roles share the launcher's session, except the roles a cell starts in one of their own. */
function sessionsHold(def: CellDef, now: Map<Role, Recorded>): boolean {
  if (def.orphan !== undefined && now.get(def.orphan) === undefined) return false;
  const lead = now.get("launcher");
  const leadSession = lead === undefined ? undefined : readStat(lead.pid)?.session;
  if (leadSession === undefined || leadSession !== String(lead!.pid)) return false;
  return def.roles.every((role) => {
    const r = now.get(role);
    const session = r === undefined ? undefined : readStat(r.pid)?.session;
    return def.own?.includes(role) ? session !== undefined && session !== leadSession : session === leadSession;
  });
}
/** The orphan role has lost its parent when its parent is neither the serve nor a child of the serve. */
function orphanHolds(def: CellDef, now: Map<Role, Recorded>): boolean {
  if (def.orphan === undefined) return true;
  const role = now.get(def.orphan), serve = now.get("serve");
  const parent = role === undefined ? undefined : readStat(role.pid)?.parent;
  if (parent === undefined || serve === undefined || parent === String(serve.pid)) return false;
  return readStat(Number(parent))?.parent !== String(serve.pid);
}
function isAlive(r: Recorded): boolean {
  const stat = readStat(r.pid);
  return stat !== undefined && stat.start === r.start && stat.state !== "Z" && stat.state !== "X";
}
function readLog(file: string): Map<Role, Recorded> {
  const out = new Map<Role, Recorded>();
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    const [role, pid, start] = line.split(" ");
    if (!role || !pid || !start || !/^\d+$/.test(pid)) continue;
    if (role === "launcher" || !(ROLES as readonly string[]).includes(role) || out.has(role as Role)) continue;
    out.set(role as Role, { pid: Number(pid), start });
  }
  return out;
}
/** One recorded pid, signalled only while its start field still matches. */
function endRecorded(r: Recorded): void {
  if (!Number.isInteger(r.pid) || r.pid <= 1 || !isAlive(r)) return;
  try { process.kill(r.pid, "SIGKILL"); } catch { /* already gone */ }
}

const held: Held[] = [];
const unreached: string[] = [];
let passed = 0, failed = 0;

interface Result {
  def: CellDef;
  reached: boolean;
  stopMs: number;
  launcherExitMs: number | null;
  lastGoneMs: number | null;
  terms: number;
  seen: Map<number, Map<Role, Seen>>;
}
/** The number of SIGTERMs a witness role wrote down; only the suite's own log is read. */
function termCount(file: string): number {
  try { return readFileSync(file, "utf8").split("\n").filter((line) => line === "t").length; } catch { return 0; }
}

interface Seat { root: string; termLog: string; handle?: AgentHandle; recorded: () => Map<Role, Recorded>; ready: boolean }

/** Start the launcher under the pty runtime and wait until every role of the cell is up and placed as the cell says. */
async function launchSeat(def: CellDef): Promise<Seat> {
  const root = mkdtempSync(join(tmpdir(), "cotal-oc-gstop-"));
  const stub = join(root, "opencode");
  const log = join(root, "roles.log");
  const termLog = join(root, "term.log");
  const helper = join(root, "helper.cjs");
  writeFileSync(helper, HELPER);
  writeFileSync(termLog, "");
  writeFileSync(stub, `#!${process.execPath}\n${STUB}`, { mode: 0o700 });
  writeFileSync(log, "");
  const spec: LaunchSpec = {
    command: process.execPath,
    args: [serveJs],
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, TMPDIR: root,
      COTAL_NAME: `gstop${def.id}`, COTAL_HOME: root, COTAL_OPENCODE_HOME: root, COTAL_OPENCODE_BIN: stub, STUB_LOG: log, STUB_TERM_LOG: termLog, STUB_HELPER: helper, ...def.env,
    },
  };
  let handle: AgentHandle;
  try {
    handle = createRuntime("pty", `cotal-gstop-${def.id}`).spawn(`gstop${def.id}`, spec, root);
  } catch {
    held.push({ root, recorded: () => new Map() });
    return { root, termLog, recorded: () => new Map(), ready: false };
  }
  const launcherPid = handle.pid;
  const launcherStat = launcherPid === undefined ? undefined : readStat(launcherPid);
  const recorded = (): Map<Role, Recorded> => {
    const all = readLog(log);
    if (launcherPid !== undefined && launcherStat) all.set("launcher", { pid: launcherPid, start: launcherStat.start });
    return all;
  };
  held.push({ handle, root, recorded });
  const seat: Seat = { root, termLog, handle, recorded, ready: false };
  if (launcherStat === undefined) return seat;

  for (const end = Date.now() + READY_MS; Date.now() < end; await sleep(POLL_MS)) {
    const now = recorded();
    if (def.roles.every((role) => { const r = now.get(role); return r !== undefined && isAlive(r); }) && orphanHolds(def, now)) { seat.ready = sessionsHold(def, now); break; }
  }
  return seat;
}

async function runCell(def: CellDef): Promise<Result> {
  const result: Result = { def, reached: false, stopMs: 0, launcherExitMs: null, lastGoneMs: null, terms: 0, seen: new Map() };
  const seat = await launchSeat(def);
  const { handle, recorded, termLog } = seat;
  result.reached = seat.ready;
  if (handle === undefined || !seat.ready) return result;
  await sleep(500);

  const t0 = Date.now();
  handle.stop({ graceful: true });
  result.stopMs = Date.now() - t0;
  const pending = [...MARKS_S];
  while (pending.length > 0) {
    const elapsed = Date.now() - t0;
    const now = recorded();
    if (result.launcherExitMs === null && handle.status() === "exited") result.launcherExitMs = elapsed;
    const ownAlive = def.roles.filter((role) => !def.stays?.includes(role) && now.get(role) !== undefined && isAlive(now.get(role)!)).length;
    if (result.lastGoneMs === null && ownAlive === 0) result.lastGoneMs = elapsed;
    while (pending.length > 0 && elapsed >= pending[0]! * 1000) {
      const mark = pending.shift()!;
      result.terms = termCount(termLog);
      const row = new Map<Role, Seen>();
      for (const role of def.roles) {
        const r = now.get(role);
        row.set(role, r === undefined ? "unlogged" : isAlive(r) ? "alive" : "gone");
      }
      result.seen.set(mark, row);
    }
    await sleep(POLL_MS);
  }
  return result;
}

function grade(r: Result): boolean {
  if (!r.reached) return false;
  if (r.def.witness && r.terms !== 0) return false;
  return [10, 70].every((mark) => r.def.roles.every((role) => {
    const seen = r.seen.get(mark)?.get(role);
    return seen === (r.def.stays?.includes(role) ? "alive" : "gone");
  }));
}

function print(r: Result): void {
  const { id } = r.def;
  if (!r.reached) { console.log(`cell=${id} setup=not-held`); return; }
  console.log(`cell=${id} stop_call_ms=${r.stopMs} launcher_exit_ms=${r.launcherExitMs ?? "none"} last_gone_ms=${r.lastGoneMs ?? "none"}`);
  for (const role of r.def.roles) {
    const at = MARKS_S.map((mark) => `t${mark}=${r.seen.get(mark)?.get(role) ?? "unlogged"}`).join(" ");
    console.log(`cell=${id} role=${role} ${at}`);
  }
  if (r.def.witness) console.log(`cell=${id} terms_received=${r.terms}`);
}

/** A process this suite starts for the function cells. It logs its label, pid and start field once its
 *  handlers are installed, and writes one line to the terms file for each SIGTERM it receives. */
const FN_SLEEPER = `const fs = require("node:fs");
const cp = require("node:child_process");
const mode = process.argv[2];
const label = process.argv[3];
if (mode === "deaf") {
  process.on("SIGHUP", function () {});
  process.on("SIGTERM", function () { fs.appendFileSync(process.env.FN_TERMS, "t\\n"); });
}
if (mode === "parent") cp.spawn(process.execPath, [process.argv[1], "plain", "child"], { stdio: "ignore", env: process.env });
const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8").replace(/^[\\s\\S]*\\) /, "").split(" ");
fs.appendFileSync(process.env.FN_LOG, label + " " + process.pid + " " + stat[19] + "\\n");
setInterval(function () {}, 1000);
`;
const owned: ChildProcess[] = [];
const ownedPairs: Recorded[] = [];
const fnDirs: string[] = [];

function readFnLog(dir: string, label: string): Recorded | undefined {
  let text = "";
  try { text = readFileSync(join(dir, "fn.log"), "utf8"); } catch { return undefined; }
  for (const line of text.split("\n")) {
    const [name, pid, start] = line.split(" ");
    if (name === label && pid && start && /^\d+$/.test(pid)) return { pid: Number(pid), start };
  }
  return undefined;
}
async function awaitLogged(dir: string, label: string): Promise<Recorded | undefined> {
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(POLL_MS)) {
    const found = readFnLog(dir, label);
    if (found) { ownedPairs.push(found); return found; }
  }
  return undefined;
}
async function sleeper(dir: string, mode: "plain" | "deaf" | "parent", label: string): Promise<Recorded | undefined> {
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", FN_LOG: join(dir, "fn.log"), FN_TERMS: join(dir, "fn.terms") };
  owned.push(spawn(process.execPath, [join(dir, "fn-sleeper.cjs"), mode, label], { stdio: "ignore", env }));
  return awaitLogged(dir, label);
}
async function goneWithin(r: Recorded, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(POLL_MS)) if (!isAlive(r)) return true;
  return !isAlive(r);
}
const termLines = (dir: string): number => termCount(join(dir, "fn.terms"));

/** Run one function cell in a scratch folder of its own. Undefined from `run` means its setup did not hold. */
async function functionCell(id: string, label: string, run: (dir: string) => Promise<boolean | undefined>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "cotal-oc-gstop-fn-"));
  fnDirs.push(dir);
  writeFileSync(join(dir, "fn-sleeper.cjs"), FN_SLEEPER);
  writeFileSync(join(dir, "fn.log"), "");
  writeFileSync(join(dir, "fn.terms"), "");
  let ok: boolean | undefined;
  try { ok = await run(dir); } catch { ok = false; }
  verdict(id, label, ok);
}

/** Count one cell: undefined means its setup did not hold, which is neither passed nor failed. */
function verdict(id: string, label: string, ok: boolean | undefined): void {
  if (ok === undefined) { unreached.push(id); console.log(`cell=${id} setup=not-held`); console.log(`  NOT REACHED: ${label}`); }
  else if (ok) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ FAIL: ${label}`); }
}

/** Whether this kernel gives a task its list of children (a kernel built without CONFIG_PROC_CHILDREN
 *  has no such file). Without it the walk refuses by name and a cell that walks has nothing to read. */
function childrenFileExists(): boolean {
  try { readFileSync(`/proc/self/task/${process.pid}/children`, "utf8"); return true; } catch { return false; }
}

async function functionCells(): Promise<void> {
  await functionCell("h", "h: a pid whose start field changed is never signalled", async (dir) => {
    const s = await sleeper(dir, "plain", "h");
    if (!s) return undefined;
    const changed = signalRecorded({ pid: s.pid, start: `${s.start}0` });
    await sleep(500);
    const aliveAfterChanged = isAlive(s);
    const real = signalRecorded({ pid: s.pid, start: s.start });
    const goneAfterReal = await goneWithin(s, 5_000);
    console.log(`cell=h changed=${changed} alive_after_changed=${aliveAfterChanged} real=${real} gone_after_real=${goneAfterReal}`);
    return changed === "start-changed" && aliveAfterChanged && real === "terminated" && goneAfterReal;
  });
  await functionCell("i", "i: a children list is read only from numbers, and the walk takes a living member's children only", async (dir) => {
    if (!childrenFileExists()) return undefined;
    const parent = await sleeper(dir, "parent", "parent");
    const kid = await awaitLogged(dir, "child");
    const beside = await sleeper(dir, "plain", "beside");
    const root = parent === undefined ? undefined : recordPair(parent.pid);
    if (!parent || !kid || !beside || !root || root.start !== parent.start) return undefined;
    const parsed = JSON.stringify([parseChildren(""), parseChildren(" 12 34\n")]) === "[[],[12,34]]";
    const refused = ["12 x", "0", "-3", "1e3", "12.5", "1,2"].every((text) => {
      try { parseChildren(text); return false; } catch (error) { return error instanceof ChildrenListUnreadable && error.failure === "malformed"; }
    });
    const recorded = new Map<string, RecordedPair>([[`${root.pid}:${root.start}`, root]]);
    extendRecorded(recorded);
    const has = (r: Recorded): boolean => [...recorded.values()].some((p) => p.pid === r.pid && p.start === r.start);
    console.log(`cell=i parsed=${parsed} refused=${refused} recorded=${recorded.size} has_child=${has(kid)} has_beside=${has(beside)}`);
    return parsed && refused && recorded.size === 2 && has(kid) && !has(beside);
  });
  await functionCell("k", "k: a recorded process gets one SIGTERM, waits, then SIGKILL after the grace", async (dir) => {
    const s = await sleeper(dir, "deaf", "deaf");
    if (!s) return undefined;
    const pair: RecordedPair = { pid: s.pid, start: s.start };
    const first = signalRecorded(pair);
    await sleep(300);
    const second = signalRecorded(pair);
    const termsBefore = termLines(dir);
    await sleep(GRACE_MS + 200);
    const third = signalRecorded(pair);
    const goneAfterKill = await goneWithin(s, 5_000);
    const fourth = signalRecorded(pair);
    console.log(`cell=k first=${first} second=${second} terms_before_kill=${termsBefore} third=${third} gone_after_kill=${goneAfterKill} after=${fourth} terms=${termLines(dir)}`);
    return first === "terminated" && second === "waiting" && termsBefore === 1 && third === "killed" && goneAfterKill && fourth === "gone" && termLines(dir) === 1;
  });
}

interface ManagedRow {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle; suppressCleanup: boolean; terminalizing: boolean;
  startedAt: number; spawner: string; launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}
interface ManagerInternals {
  agents: Map<string, ManagedRow>;
  ep: unknown;
  attach: unknown;
  opStop(args: Record<string, unknown>, caller: string, admin: boolean): Promise<{ ok: boolean; error?: string }>;
  opStopSelf(callerId: string, args: Record<string, unknown>): unknown;
  stopOnceSeat(a: ManagedRow, reason: string): void;
  stopAndTrack(a: ManagedRow, cause: string): void;
  teardownManagedAgents(): Promise<void>;
  managedPrincipal(a: ManagedRow): string;
  namesCapacity: { nameInUse(name: string): boolean };
}
const BOUND_MS = 2_000;
/** How long a repeated despawn is tried, one a second, before the cell reads that none was answered ok. */
const REPEAT_WINDOW_MS = 30_000;
/** The ruled refusal sentence for a Manager whose stop bound is `boundMs`; its one group is the count. */
const sentenceFor = (boundMs: number): RegExp =>
  new RegExp(`custody was kept: (\\d+) of its recorded processes had not ended within ${Math.round(boundMs / 1000)} s\\. Run despawn again to try once more\\.$`);
const SPAWNER = "u_alice.actor";
const termsOf = (seat: Seat, role: Role): number => termCount(`${seat.termLog}.${role}`);

/** A Manager over the suite's own pty handle: its row is put in by cast, as the exit-cause suite does,
 *  and its log lines are not printed. Undefined when the Manager cannot be built. */
function managerOver(seat: Seat, name: string, tag = "j", boundMs = BOUND_MS): ManagerInternals | undefined {
  try {
    mkdirSync(join(seat.root, ".cotal", "agents"), { recursive: true });
    const manager = new Manager({ space: `gstop-${tag}`, runtime: "pty", workspaceRoot: seat.root, preserveStopTimeoutMs: boundMs }) as unknown as ManagerInternals;
    manager.ep = {
      ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
      getRoster: () => [], on: () => {}, off: () => {},
      releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {},
    };
    manager.attach = { stop: async () => {} };
    manager.agents.set(name, {
      id: `gstop${tag}nkey123`, name, lifecycleUid: `uid-gstop${tag}`, handle: seat.handle!, suppressCleanup: false, terminalizing: false,
      startedAt: Date.now(), spawner: SPAWNER, launch: { allowSubscribe: [], source: { kind: "persona" } },
    });
    return manager;
  } catch {
    return undefined;
  }
}

/** j: a stop that cannot prove its recorded processes ended within the bound keeps the name, a refused
 *  caller changes nothing, and repeats until the grace has passed end the rest and free the name. */
async function despawnCell(id: string, label: string, boundMs: number, refusedRepeats: number): Promise<void> {
  const sentence = sentenceFor(boundMs);
  const def: CellDef = { id, label, env: { STUB_DEAF_GROUP: "1", STUB_SLOW_GROUP: "1" }, roles: ["launcher", "serve", "tui", "deaf_group", "slow_group"] };
  const seat = await launchSeat(def);
  const name = `gstop${id}`;
  const manager = seat.ready ? managerOver(seat, name, id, boundMs) : undefined;
  const deaf = seat.recorded().get("deaf_group"), slow = seat.recorded().get("slow_group");
  if (manager === undefined || deaf === undefined || slow === undefined) return verdict(id, label, undefined);
  const realError = console.error;
  console.error = () => {};
  try {
    await sleep(500);
    const first = await manager.opStop({ name, graceful: true }, SPAWNER, false);
    const remaining = Number(sentence.exec(first.error ?? "")?.[1] ?? "none");
    const heldAfterFirst = manager.agents.has(name);
    const before = [termsOf(seat, "deaf_group"), termsOf(seat, "slow_group")];
    const refused = await manager.opStop({ name, graceful: true }, "u_mallory.actor", false);
    const heldAfterRefused = manager.agents.has(name);
    const unchanged = termsOf(seat, "deaf_group") === before[0] && termsOf(seat, "slow_group") === before[1] && isAlive(deaf);
    const refusedOk = refused.ok === false && /^not authorized/.test(refused.error ?? "") && unchanged;
    let third = await manager.opStop({ name, graceful: true }, SPAWNER, false);
    let repeats = 1, refusedAgain = 0;
    for (const end = Date.now() + REPEAT_WINDOW_MS; !third.ok && Date.now() < end; repeats++) {
      if (sentence.test(third.error ?? "")) refusedAgain++;
      await sleep(1_000);
      third = await manager.opStop({ name, graceful: true }, SPAWNER, false);
    }
    const lastIsSentence = sentence.test(third.error ?? "");
    const heldAfterThird = manager.agents.has(name);
    const deafTerms = termsOf(seat, "deaf_group"), slowTerms = termsOf(seat, "slow_group");
    console.log(`cell=${id} first_ok=${first.ok} remaining=${remaining} held_after_first=${heldAfterFirst} refused_ok=${refusedOk} held_after_refused=${heldAfterRefused} repeats=${repeats} refused_again=${refusedAgain} last_ok=${third.ok} last_is_refusal_sentence=${lastIsSentence} held_after_last=${heldAfterThird} deaf_alive=${isAlive(deaf)} slow_alive=${isAlive(slow)} deaf_terms=${deafTerms} slow_terms=${slowTerms}`);
    verdict(id, label, first.ok === false && remaining === 2 && heldAfterFirst && refusedOk && heldAfterRefused
      && third.ok === true && !heldAfterThird && !isAlive(deaf) && !isAlive(slow) && deafTerms === 1 && slowTerms === 1
      && refusedAgain >= refusedRepeats);
  } finally {
    console.error = realError;
  }
}

/**
 * r: a once seat whose stop was refused at its bound frees its name by itself when the recorded
 * processes end after all. The once path has no caller to repeat the stop, so nothing but the late
 * proof can free the row; no command is sent in this cell. Only booleans are printed.
 *
 * Not graded here, and named as a gap: that a despawn of the name still reaches the row when no proof
 * arrives inside the stop's own 60 s limit. That needs a role that survives SIGKILL, which a suite
 * cannot make without a hook in the product. What the code says instead: a once row is an ordinary
 * row, nothing filters it from a despawn by name, and a repeated stop reuses the recorded pairs.
 */
async function onceLeaveCell(): Promise<void> {
  const id = "r";
  const label = "r: a once seat refused at its bound frees its name when its recorded processes end after all";
  const def: CellDef = { id, label, env: { STUB_DEAF_GROUP: "1" }, roles: ["launcher", "serve", "tui", "deaf_group"] };
  const seat = await launchSeat(def);
  const name = `gstop${id}`;
  const manager = seat.ready ? managerOver(seat, name, id, 1_000) : undefined;
  const deaf = seat.recorded().get("deaf_group");
  const row = manager?.agents.get(name);
  if (manager === undefined || row === undefined || deaf === undefined) return verdict(id, label, undefined);
  const realError = console.error;
  console.error = () => {};
  try {
    await sleep(500);
    manager.stopOnceSeat(row, "turn-ended");
    await sleep(1_500);
    const heldAtBound = manager.agents.has(name) && manager.namesCapacity.nameInUse(name) && isAlive(deaf);
    let freed = false;
    for (const end = Date.now() + REPEAT_WINDOW_MS; !freed && Date.now() < end; await sleep(500)) {
      freed = !manager.agents.has(name) && !manager.namesCapacity.nameInUse(name) && !isAlive(deaf);
    }
    const terms = termsOf(seat, "deaf_group");
    console.log(`cell=${id} held_at_bound=${heldAtBound} freed_by_late_proof=${freed} terms=${terms}`);
    verdict(id, label, heldAtBound && freed && terms === 1);
  } finally {
    console.error = realError;
  }
}

/**
 * s: a late proof frees only the entry it was recorded for. A once seat's stop is refused at its bound,
 * a despawn of its name is answered once its processes are gone, a new seat starts under the same name,
 * and then the old handle's late settle runs: the new seat keeps its name and its row. The new seat is
 * another row in the Manager's map with its own handle and lifecycle uid, as the exit-cause suite puts
 * rows in. Only booleans are printed.
 */
async function lateProofCell(): Promise<void> {
  const id = "s";
  const label = "s: a late proof of an old stop changes nothing for a new seat under the same name";
  const def: CellDef = { id, label, env: { STUB_DEAF_GROUP: "1" }, roles: ["launcher", "serve", "tui", "deaf_group"] };
  const seat = await launchSeat(def);
  const name = `gstop${id}`;
  const manager = seat.ready ? managerOver(seat, name, id, 1_000) : undefined;
  const deaf = seat.recorded().get("deaf_group");
  const old = manager?.agents.get(name);
  if (manager === undefined || old === undefined || deaf === undefined) return verdict(id, label, undefined);
  const realError = console.error;
  console.error = () => {};
  try {
    await sleep(500);
    manager.stopOnceSeat(old, "turn-ended");
    await sleep(1_500);
    const refusedHeld = manager.agents.get(name) === old && isAlive(deaf);
    const successor: ManagedRow = { ...old, id: `gstop${id}succ`, lifecycleUid: `uid-gstop${id}-new`, handle: successorHandle(name), terminalizing: false };
    manager.agents.delete(name);
    manager.agents.set(name, successor);
    for (const end = Date.now() + 15_000; isAlive(deaf) && Date.now() < end; await sleep(250));
    await sleep(1_000);
    const keptRow = manager.agents.get(name) === successor && manager.namesCapacity.nameInUse(name) && !successor.terminalizing;
    console.log(`cell=${id} refused_held=${refusedHeld} old_processes_ended=${!isAlive(deaf)} successor_kept_row=${keptRow}`);
    verdict(id, label, refusedHeld && !isAlive(deaf) && keptRow);
  } finally {
    console.error = realError;
  }
}

/** A handle that stands for a running seat the suite did not start: it ends nothing and answers nothing. */
function successorHandle(name: string): AgentHandle {
  return {
    name, kind: "pty", status: () => "running", stop: () => {}, interrupt: () => {},
    attach: () => { throw new Error("no terminal"); }, waitForExit: () => new Promise<void>(() => {}),
  } as unknown as AgentHandle;
}

type StopPath = "once" | "stop-and-track" | "self" | "shutdown";
interface PathCell { id: string; path: StopPath; label: string; refuses: boolean }
/** The four Manager stop paths that do not go through despawn. `refuses` is false for the forced one,
 *  which kills at once and so proves within the bound. */
const PATH_CELLS: readonly PathCell[] = [
  { id: "l", path: "once", refuses: true, label: "l: a once seat's stop holds the name until its recorded processes ended" },
  { id: "m", path: "stop-and-track", refuses: false, label: "m: a forced stop of a just placed seat holds the name until its recorded processes ended" },
  { id: "n", path: "self", refuses: true, label: "n: a seat's own stop holds the name until its recorded processes ended" },
  { id: "o", path: "shutdown", refuses: true, label: "o: a Manager shutdown holds the name until the bound and names the unproved seat with its count" },
];
const COUNT_TEXT = /(\d+) (of its )?recorded processes had not ended/;

/** Start one stop path through the Manager's own method. A path that has no caller to answer returns
 *  nothing; the shutdown and the self-stop return what they answer with. */
function startPath(manager: ManagerInternals, row: ManagedRow, path: StopPath): unknown {
  if (path === "once") return manager.stopOnceSeat(row, "turn-ended");
  if (path === "stop-and-track") return manager.stopAndTrack(row, "supervise-record-failed");
  if (path === "self") return manager.opStopSelf(manager.managedPrincipal(row), { graceful: true });
  return manager.teardownManagedAgents();
}

/** One path cell: the name is held from the stop call until the recorded processes ended, a start of
 *  the same name is refused in that window (`nameInUse` is the predicate both start paths ask) and
 *  allowed after it, and a stop that could not prove them within the bound says so in the Manager's log. */
async function pathCell(c: PathCell): Promise<void> {
  const def: CellDef = { id: c.id, label: c.label, env: { STUB_DEAF_GROUP: "1" }, roles: ["launcher", "serve", "tui", "deaf_group"] };
  const seat = await launchSeat(def);
  const name = `gstop${c.id}`;
  const manager = seat.ready ? managerOver(seat, name, c.id) : undefined;
  const deaf = seat.recorded().get("deaf_group");
  const row = manager?.agents.get(name);
  if (manager === undefined || row === undefined || deaf === undefined) return verdict(c.id, c.label, undefined);
  const lines: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    await sleep(500);
    let threw = false, answered = "";
    let pending: unknown;
    try { pending = startPath(manager, row, c.path); } catch { threw = true; }
    const held = (): boolean => manager.agents.has(name) && manager.namesCapacity.nameInUse(name);
    const heldAtCall = held();
    try { await pending; } catch (error) { answered = String((error as { message?: unknown } | null)?.message ?? ""); }
    if (c.path !== "shutdown" && c.refuses) await sleep(BOUND_MS + 500);
    const heldAtBound = c.path === "shutdown" || !c.refuses || held();
    const running = c.path === "shutdown" || !c.refuses || isAlive(deaf);
    const countNamed = !c.refuses || lines.some((line) => COUNT_TEXT.test(line)) || (c.path === "shutdown" && COUNT_TEXT.test(answered));
    // A shutdown ends the Manager: its row stays until the Manager is gone, so the name is not graded as freed.
    let freed = c.path === "shutdown";
    for (const end = Date.now() + 20_000; !freed && Date.now() < end; await sleep(500)) {
      if (!manager.namesCapacity.nameInUse(name) && !isAlive(deaf)) { freed = true; break; }
    }
    const refusedByName = c.path !== "shutdown" || /had not ended within 2 s/.test(answered);
    console.log(`cell=${c.id} call_threw=${threw} held_at_call=${heldAtCall} held_at_bound=${heldAtBound} running_at_bound=${running} count_named=${countNamed} refused_by_name=${refusedByName} freed_after_proof=${freed} deaf_alive=${isAlive(deaf)}`);
    verdict(c.id, c.label, !threw && heldAtCall && heldAtBound && running && countNamed && refusedByName && freed);
  } finally {
    console.error = realError;
  }
}

try {
  const results = await Promise.all(CELLS.map(runCell));
  for (const r of results) {
    print(r);
    if (!r.reached) { unreached.push(r.def.id); console.log(`  NOT REACHED: ${r.def.label}`); continue; }
    if (grade(r)) { passed++; console.log(`  ✓ ${r.def.label}`); } else { failed++; console.log(`  ✗ FAIL: ${r.def.label}`); }
  }
  await functionCells();
  await despawnCell("j", "j: a second despawn after a refused proof ends the remaining recorded processes and frees the name", BOUND_MS, 0);
  await despawnCell("p", "p: a repeated despawn that is refused again is answered ok once the grace has passed, with no second SIGTERM", 1_000, 1);
  for (const c of PATH_CELLS) await pathCell(c);
  await onceLeaveCell();
  await lateProofCell();
} catch {
  failed++;
  console.log("suite=aborted");
} finally {
  for (const h of held) {
    try { if (h.handle?.status() === "running") h.handle.stop({ graceful: false }); } catch { /* already gone */ }
    for (const r of h.recorded().values()) endRecorded(r);
  }
  for (const child of owned) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  for (const r of ownedPairs) endRecorded(r);
  await sleep(1_000);
  let leftover = 0;
  for (const h of held) for (const r of h.recorded().values()) if (isAlive(r)) leftover++;
  for (const r of ownedPairs) if (isAlive(r)) leftover++;
  for (const h of held) rmSync(h.root, { recursive: true, force: true });
  for (const dir of fnDirs) rmSync(dir, { recursive: true, force: true });
  console.log(`leftover=${leftover}`);
}

if (unreached.length > 0) console.log(`${unreached.length} cell(s) not reached; the run is not complete`);
console.log(`\nopencode-graceful-stop.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached.length > 0 ? 1 : 0);
