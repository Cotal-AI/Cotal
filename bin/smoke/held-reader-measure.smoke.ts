/**
 * The 120-record measurement of the intended held-seat reader (`bin/daemon/held-agents.ts` over `packages/seat/src/held-seats.ts`), run alone.
 *
 * It drives `readHeldAgents` itself, in this process, over synthetic homes written under a private folder of /var/tmp. It is a measurement and
 * not a gate: nothing here changes a bound, and a figure over a bound is printed and returned to the access reviewer, never absorbed.
 *
 * What one pass times: the whole call, under its own real 2 s timer: the directory walk, the no-follow open, fstat of owner and mode, the size
 * bound, the read, the parse, the attribution to a registration and the start-token liveness of each record's child. Both tree hashes of a pass,
 * and the SHA-256 of the reader's files, are taken outside the timed call.
 *
 * Two loads of 120 held seats each: the realistic one (each file about 600 bytes) and a maximal one (every record and every hold file 65535
 * bytes, one byte under the 64 KiB bound). For each load, two groups. "First reader pass after fixture creation" is one pass on a home written
 * a moment before: the tree hash taken before the pass reads every file, so the operating system's file cache is warm for it, and no claim of a
 * cold physical disk is made and no cache is flushed. "Warm" is further passes on one home.
 *
 * What the synthetic seats are: each record names THIS process as its live child, with this process's own start token, as the red suite does,
 * so the liveness part runs 120 times against one process and not against 120 distinct ones. No other process's command line or environment is
 * read, and no real key, seat or Manager is touched.
 *
 * Printed: counts, milliseconds, byte sizes, hashes and closed words only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { bootToken, identityVerdict, processStartToken, readHeldSeats, seatId } from "@cotal-ai/seat";
import { MAX_MANAGER_MAX_AGENTS, spaceSegment } from "@cotal-ai/workspace";
import { MAX_HELD_AGENTS, readHeldAgents } from "../daemon/held-agents.js";

if (process.platform !== "linux") {
  console.log("GATED the reader reads a Linux custody store; nothing was started");
  process.exit(0);
}

const BOUND_MS = 2_000;
const FILE_LIMIT = 64 * 1024;
const PASSES = 25;
const RECORDS = MAX_HELD_AGENTS;
const READER_FILES = ["bin/daemon/held-agents.ts", "packages/seat/src/held-seats.ts", "packages/seat/src/record.ts", "packages/seat/src/hold.ts", "packages/seat/src/reap.ts", "packages/seat/src/index.ts"];
const repo = fileURLToPath(new URL("../..", import.meta.url));

let failed = 0, passed = 0;
const cell = (name: string, ok: boolean, facts: Record<string, string | number | boolean>): void => {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${JSON.stringify(facts)}`);
};
const info = (line: string): void => console.log(`INFO ${line}`);

// Taken first, before any timed call: which commit and which bytes of the reader this run measures.
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
const changed = spawnSync("git", ["status", "--porcelain", "--", ...READER_FILES], { cwd: repo, encoding: "utf8" }).stdout.trim().length > 0;
info(`reader-commit=${head} reader-files-modified=${changed ? "yes" : "no"}`);
for (const file of READER_FILES) info(`reader-file=${file} sha256=${createHash("sha256").update(readFileSync(join(repo, file))).digest("hex")}`);
info(`bound-constant-is-the-import=${MAX_HELD_AGENTS === MAX_MANAGER_MAX_AGENTS ? "yes" : "no"} records=${RECORDS} file-limit-bytes=${FILE_LIMIT} timer-ms=${BOUND_MS}`);

const boot = bootToken();
const own = processStartToken(process.pid);
if (boot === undefined || own === undefined) { console.log("GATED this host publishes no boot identity or no start token for this process; nothing was started"); process.exit(0); }
const scratchRoot = mkdtempSync("/var/tmp/held-reader-measure-");
chmodSync(scratchRoot, 0o700);

interface Space { readonly space: string; readonly instance: string; readonly count: number }
/** A child a record names: its pid and its start token, read when it was spawned. A fixture without one names this process. */
interface Child { readonly pid: number; readonly start: string }
interface Fixture { readonly base: string; readonly homeDir: string; readonly cotalHome: string; readonly seatRoot: string; readonly files: number; readonly largest: number; readonly total: number }
type Pad = "realistic" | "max";

// A Manager instance id is a lifecycle token, 26 to 32 lowercase letters and digits, or the cleanup record that carries it is refused as invalid.
const INSTANCE_A = "measureheldreaderinstancea0", INSTANCE_B = "measureheldreaderinstanceb0";
const lifecycleOf = (n: number): string => `measureheldreaderlifecycle${String(n).padStart(4, "0")}`;
const padded = (text: string, pad: Pad): string => pad === "max" ? `${text}${" ".repeat(FILE_LIMIT - 1 - Buffer.byteLength(text))}` : `${text}\n`;

let fixtures = 0;
/** One synthetic home: a custody root of held seats under `<home>/.cotal/seats` and one cleanup record per space under the daemon home. */
function writeFixture(pad: Pad, spaces: readonly Space[], options: { children?: readonly Child[]; lifecycle?: (n: number) => string } = {}): Fixture {
  const base = join(scratchRoot, `home-${++fixtures}`);
  const homeDir = join(base, "home"), cotalHome = join(base, "cotal"), seatRoot = join(homeDir, ".cotal", "seats"), spaceRoot = join(base, "space-root");
  for (const dir of [base, homeDir, join(homeDir, ".cotal"), seatRoot, cotalHome, join(cotalHome, "daemon"), spaceRoot]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
  let files = 0, largest = 0, total = 0, serial = 0;
  const put = (path: string, text: string): void => {
    writeFileSync(path, text, { mode: 0o600 });
    const size = Buffer.byteLength(text);
    files++; total += size; largest = Math.max(largest, size);
  };
  for (const { space, instance, count } of spaces) {
    const dir = join(cotalHome, "daemon", spaceSegment(space));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    put(join(dir, "manager-cleanup.json"), `${JSON.stringify({ version: 1, space, provider: "cotal-auth", root: spaceRoot, storeIdentity: { kind: "fs", root: spaceRoot, id: "00000000-0000-4000-8000-000000000000" }, instanceId: instance, phase: "hosted" })}\n`);
    for (let n = 0; n < count; n++) {
      const id = seatId(), seat = join(seatRoot, id);
      mkdirSync(seat, { mode: 0o700 });
      const child = options.children?.[serial] ?? { pid: process.pid, start: own };
      const record = { version: 1, id, name: "synthetic-seat", socket: join(seat, "seat.sock"), token: "synthetic-token", custodianPid: process.pid, childPid: child.pid, custodianStart: own, childStart: child.start, bootId: boot, space: "synthetic-space", managerInstanceId: instance };
      put(join(seat, "record.json"), padded(JSON.stringify(record), pad));
      put(join(seat, "hold.json"), padded(JSON.stringify({ v: 1, held: true, instanceId: instance, lifecycleUid: (options.lifecycle ?? lifecycleOf)(serial++), releasedAt: "2026-12-14T00:00:00.000Z", gen: 1 }), pad));
    }
  }
  return { base, homeDir, cotalHome, seatRoot, files, largest, total };
}

/** `count` short-lived `sleep` children of this process, each with the pid and start token read at spawn. Nothing else is signalled afterwards: only these pids, and only while their start still equals the recorded one. */
interface Spawned { readonly child: Child; readonly handle: ChildProcess }
async function spawnChildren(count: number): Promise<Spawned[]> {
  const out: Spawned[] = [];
  for (let n = 0; n < count; n++) {
    const handle = spawn("sleep", ["600"], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { handle.once("spawn", () => resolve()); handle.once("error", reject); });
    const pid = handle.pid, start = pid === undefined ? undefined : processStartToken(pid);
    if (pid === undefined || start === undefined) { handle.kill("SIGKILL"); throw new Error("a synthetic child has no pid or no start token"); }
    out.push({ child: { pid, start }, handle });
  }
  return out;
}
/** Ends the spawned children by pid after checking each one's start against the recorded token, then waits for each to exit. Prints how many it ended and how many were already gone. */
async function endChildren(label: string, spawned: readonly Spawned[]): Promise<void> {
  let ended = 0, gone = 0;
  for (const { child, handle } of spawned) {
    if (identityVerdict(child.pid, child.start) !== "live") { gone++; continue; }
    const exited = new Promise<void>((resolve) => { if (handle.exitCode !== null || handle.signalCode !== null) resolve(); else handle.once("exit", () => resolve()); });
    try { process.kill(child.pid, "SIGTERM"); ended++; } catch { gone++; continue; }
    await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
    if (identityVerdict(child.pid, child.start) === "live") { try { process.kill(child.pid, "SIGKILL"); } catch { /* already gone */ } await exited; }
  }
  info(`${label} children=${spawned.length} ended=${ended} already-gone=${gone}`);
}

/** A hash of every path, type, size, mode, modification time, inode and byte under `root`. A read changes none of them. */
function treeHash(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name), rel = `${prefix}${name}`, info = lstatSync(path, { bigint: true });
      if (info.isDirectory()) { hash.update(`d|${rel}|${info.mode}\n`); walk(path, `${rel}/`); }
      else { hash.update(`f|${rel}|${info.size}|${info.mode}|${info.mtimeNs}|${info.ino}\n`); hash.update(readFileSync(path)); }
    }
  };
  walk(root, "");
  return hash.digest("hex");
}

interface Pass { readonly ms: number; readonly known: boolean; readonly count: number; readonly unchanged: boolean }
/** One pass: the tree hash before, the timed call, the tree hash after. Only the call is timed. */
async function pass(fixture: Fixture): Promise<Pass> {
  const before = treeHash(fixture.base);
  const started = performance.now();
  const answer = await readHeldAgents(fixture.cotalHome, { HOME: fixture.homeDir });
  const ms = performance.now() - started;
  const after = treeHash(fixture.base);
  return { ms, known: answer.state === "known", count: answer.state === "known" ? answer.count : -1, unchanged: before === after };
}

const stats = (values: readonly number[]): { min: number; median: number; p95: number; max: number } => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  return { min: sorted[0]!, median: at(0.5), p95: at(0.95), max: sorted[sorted.length - 1]! };
};
const fixed = (value: number): string => value.toFixed(1);
const loadNow = (): string => loadavg()[0]!.toFixed(2);

interface Group { readonly passes: Pass[]; readonly fixture: Fixture }
const one = [{ space: "space-a", instance: INSTANCE_A, count: RECORDS }] as const;

/** `PASSES` homes, each written and passed once and removed: the first reader pass after fixture creation. */
async function firstPasses(pad: Pad): Promise<Group> {
  const passes: Pass[] = [];
  let sample: Fixture | undefined;
  for (let n = 0; n < PASSES; n++) {
    const fixture = writeFixture(pad, one);
    sample ??= fixture;
    passes.push(await pass(fixture));
    if (fixture !== sample) rmSync(fixture.base, { recursive: true, force: true });
  }
  rmSync(sample!.base, { recursive: true, force: true });
  return { passes, fixture: sample! };
}

/** One home, one untimed pass to settle it, then `PASSES` passes on it. */
async function warmPasses(pad: Pad): Promise<Group> {
  const fixture = writeFixture(pad, one);
  try {
    await readHeldAgents(fixture.cotalHome, { HOME: fixture.homeDir });
    const passes: Pass[] = [];
    for (let n = 0; n < PASSES; n++) passes.push(await pass(fixture));
    return { passes, fixture };
  } finally { rmSync(fixture.base, { recursive: true, force: true }); }
}

function report(label: string, group: Group): boolean {
  const s = stats(group.passes.map((p) => p.ms));
  const every = group.passes.every((p) => p.known && p.count === RECORDS);
  const inside = s.p95 < BOUND_MS && s.max < BOUND_MS;
  info(`${label} passes=${group.passes.length} min-ms=${fixed(s.min)} median-ms=${fixed(s.median)} p95-ms=${fixed(s.p95)} max-ms=${fixed(s.max)} load1-after=${loadNow()}`);
  cell(`${label} every pass reads known ${RECORDS} and p95 and max are inside ${BOUND_MS} ms`, every && inside, { allKnown: every, p95Inside: s.p95 < BOUND_MS, maxInside: s.max < BOUND_MS });
  return every && inside;
}

let allUnchanged = true;
const loads: Record<Pad, Fixture | undefined> = { realistic: undefined, max: undefined };
let overBound = false;
try {
  info(`machine cpus=${cpus().length} load1-start=${loadNow()}`);
  for (const pad of ["realistic", "max"] as const) {
    const first = await firstPasses(pad);
    const warm = await warmPasses(pad);
    loads[pad] = first.fixture;
    overBound = !report(`${pad}-first-reader-pass-after-fixture-creation`, first) || overBound;
    overBound = !report(`${pad}-warm`, warm) || overBound;
    allUnchanged = allUnchanged && [...first.passes, ...warm.passes].every((p) => p.unchanged);
    info(`${pad}-files count=${first.fixture.files} largest-bytes=${first.fixture.largest} total-bytes=${first.fixture.total} file-bound-bytes=${FILE_LIMIT}`);
  }
  cell("the tree of every home is unchanged by every pass", allUnchanged, { passes: PASSES * 4 });
  const realistic = loads.realistic!, maximal = loads.max!;
  cell("the largest single file is under the file bound and the file count is two per seat", realistic.largest < FILE_LIMIT && maximal.largest < FILE_LIMIT && maximal.largest === FILE_LIMIT - 1 && realistic.files === 2 * RECORDS + 1 && maximal.files === 2 * RECORDS + 1,
    { largestRealistic: realistic.largest, largestMax: maximal.largest, files: maximal.files, perSeat: 2, cleanupRecords: 1 });

  // Two spaces: the bound is aggregate, so one more than the bound across them reads unknown, and the bound itself across them reads known.
  const two = (a: number, b: number): readonly Space[] => [{ space: "space-a", instance: INSTANCE_A, count: a }, { space: "space-b", instance: INSTANCE_B, count: b }];
  const over = writeFixture("realistic", two(61, RECORDS + 1 - 61));
  const at = writeFixture("realistic", two(61, RECORDS - 61));
  try {
    const overRead = await pass(over), atRead = await pass(at);
    cell(`${RECORDS + 1} held seats across two spaces read unknown, never a lower count`, !overRead.known && overRead.unchanged, { known: overRead.known, count: overRead.count });
    cell(`${RECORDS} held seats across two spaces read known ${RECORDS}`, atRead.known && atRead.count === RECORDS && atRead.unchanged, { known: atRead.known, count: atRead.count });
  } finally { rmSync(over.base, { recursive: true, force: true }); rmSync(at.base, { recursive: true, force: true }); }

  // One lifecycle in two seat folders. Counted once only when both folders name the same child identity (pid and start token). Two different live children under one lifecycle break custody:
  // counting once would show fewer live processes than exist, so the answer is unknown.
  const pair = await spawnChildren(2);
  try {
    const same = writeFixture("realistic", [{ space: "space-a", instance: INSTANCE_A, count: 2 }], { children: [pair[0]!.child, pair[0]!.child], lifecycle: () => lifecycleOf(1) });
    const split = writeFixture("realistic", [{ space: "space-a", instance: INSTANCE_A, count: 2 }], { children: [pair[0]!.child, pair[1]!.child], lifecycle: () => lifecycleOf(1) });
    try {
      const sameRead = await pass(same), splitRead = await pass(split);
      cell("one lifecycle in two seat folders that name one child identity counts once", sameRead.known && sameRead.count === 1 && sameRead.unchanged, { known: sameRead.known, count: sameRead.count });
      cell("one lifecycle in two seat folders that name two different live children reads unknown", !splitRead.known && splitRead.unchanged, { known: splitRead.known, count: splitRead.count });
    } finally { rmSync(same.base, { recursive: true, force: true }); rmSync(split.base, { recursive: true, force: true }); }
  } finally { await endChildren("lifecycle-pair", pair); }

  // 120 distinct live children, one per record: the liveness part runs against 120 different /proc entries, not one. The children are `sleep` processes of this run, each recorded at spawn.
  const crowd = await spawnChildren(RECORDS);
  try {
    const home = writeFixture("realistic", one, { children: crowd.map((entry) => entry.child) });
    try {
      await readHeldAgents(home.cotalHome, { HOME: home.homeDir });
      const passes: Pass[] = [];
      for (let n = 0; n < PASSES; n++) passes.push(await pass(home));
      const ok = report("distinct-children-warm", { passes, fixture: home });
      allUnchanged = allUnchanged && passes.every((p) => p.unchanged);
      const live: number[] = [];
      for (let round = 0; round < PASSES; round++) {
        const begun = performance.now();
        let count = 0;
        for (const entry of crowd) if (identityVerdict(entry.child.pid, entry.child.start) === "live") count++;
        live.push(performance.now() - begun);
        if (count !== RECORDS) { cell("every distinct child is live to the liveness check", false, { live: count, of: RECORDS }); break; }
      }
      const l = stats(live);
      info(`distinct-children-liveness-alone checks=${RECORDS} passes=${live.length} min-ms=${fixed(l.min)} median-ms=${fixed(l.median)} p95-ms=${fixed(l.p95)} max-ms=${fixed(l.max)} distinct-pids=${new Set(crowd.map((entry) => entry.child.pid)).size}`);
      overBound = !ok || overBound;
    } finally { rmSync(home.base, { recursive: true, force: true }); }
  } finally { await endChildren("distinct-children", crowd); }

  // Where the time goes, on a fresh maximal home, outside every graded pass: the seat reader alone, and the synchronous liveness of 120 records, which no timer can cut short.
  const diag = writeFixture("max", one);
  try {
    const seatStart = performance.now();
    const seats = await readHeldSeats(join(diag.homeDir, ".cotal", "seats"), { maxRecords: RECORDS, maxFileBytes: FILE_LIMIT, timeoutMs: BOUND_MS });
    const seatMs = performance.now() - seatStart;
    const liveStart = performance.now();
    let live = 0;
    for (let n = 0; n < RECORDS; n++) if (identityVerdict(process.pid, own) === "live") live++;
    const liveMs = performance.now() - liveStart;
    info(`where-the-time-goes seat-reader-ms=${fixed(seatMs)} seat-state=${seats.state} liveness-checks=${RECORDS} liveness-live=${live} liveness-ms=${fixed(liveMs)} (one process named by every record)`);
  } finally { rmSync(diag.base, { recursive: true, force: true }); }
} finally {
  rmSync(scratchRoot, { recursive: true, force: true });
}
info(`machine load1-end=${loadNow()}`);
if (overBound) info("a figure is over a bound: it returns to the access reviewer, and no cap, size or timer was changed here");
console.log(`held-reader-measure: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
