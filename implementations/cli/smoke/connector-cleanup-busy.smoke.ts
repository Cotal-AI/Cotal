import "./update-isolation.js";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { SEEDED_EXTENSIONS, processStartToken } from "@cotal-ai/workspace";

// The process check in connector-process-holds.ts gives up after this long.
const PRODUCT_LIMIT_MS = 100;
// The cell's own scan reads less than the product's, so its time is a lower bound on a full product scan.
const TARGET_SCAN_MS = 6 * PRODUCT_LIMIT_MS;
const BATCH = 20;
const MAX_CHILDREN = 800;
const RUNS = 3;

// Each child opens its files, then waits on its stdin, which the cell never closes.
const HOLD = 'read -r count path; ulimit -n $((count + 16)) || exit 3; for ((i = 0; i < count; i++)); do exec {fd}<"$path" || exit 4; done; read -r _';
const RUNNING = "a running process could still use this set";
const RESERVED = "a seat holder is live or its exit cannot be verified";

if (process.platform !== "linux") skipSuite("connector cleanup reads the Linux process table");
if (process.argv.includes("--isolated-retention")) await runCells();
else runInNamespace();

/** A private PID namespace shows the cell only its own processes, so the scan time is the cell's load and nothing else. */
function runInNamespace(): void {
  const args = ["--user", "--map-auto", "--map-root-user", "--mount", "--pid", "--fork", "--kill-child"];
  const probe = spawnSync("unshare", [...args, "--mount-proc", "true"], { encoding: "utf8", timeout: 5000 });
  if (probe.status !== 0) skipSuite(`user and PID namespaces unavailable: ${(probe.error?.message ?? probe.stderr).replace(/\s+/g, " ").trim()}`);
  const jail = mkdtempSync(join(tmpdir(), "busy-cleanup-namespace-"));
  try {
    const repo = realpathSync.native(join(import.meta.dirname, "../../.."));
    const script = join(import.meta.dirname, "fixtures/connector-retention-namespace.sh");
    const result = spawnSync("unshare", [...args, "/bin/bash", script, repo, jail, process.execPath, import.meta.filename],
      { encoding: "utf8", timeout: 900_000, maxBuffer: 64 * 1024 * 1024 });
    for (const line of result.stdout.split("\n")) if (line && !line.startsWith("COTAL_SMOKE_SENTINEL")) console.log(line);
    if (result.stderr.trim()) console.error(result.stderr.trim());
    const counts = /^COTAL_SMOKE_SENTINEL cells=\d+ passed=(\d+) failed=(\d+)$/m.exec(result.stdout);
    assert.ok(counts, `the namespaced run printed no cell counts (exit ${result.status}${result.error ? `, ${result.error.message}` : ""})`);
    const passed = Number(counts[1]), failed = Number(counts[2]);
    emitSentinel({ passed, failed });
    if (failed || result.status !== 0) process.exitCode = 1;
  } finally { rmSync(jail, { recursive: true, force: true }); }
}

/** The reads the product's check makes for every same-account process, without its parsing. */
function scanProcessTable(): { processes: number; ms: number } {
  const started = performance.now();
  let processes = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const proc = `/proc/${pid}`;
    try {
      readFileSync(`${proc}/status`, "utf8");
      readFileSync(`${proc}/cmdline`, "utf8");
      readlinkSync(`${proc}/ns/mnt`);
      readlinkSync(`${proc}/root`);
      readlinkSync(`${proc}/cwd`);
      readFileSync(`${proc}/maps`, "utf8").split("\n");
      for (const fd of readdirSync(`${proc}/fd`)) {
        try { readlinkSync(`${proc}/fd/${fd}`); } catch { /* closed while listed */ }
      }
      readFileSync(`${proc}/environ`, "utf8");
      processes++;
    } catch { /* exited while listed */ }
  }
  return { processes, ms: performance.now() - started };
}

function median(values: number[]): number {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
}

function medianScan(): { processes: number; ms: number } {
  const runs = Array.from({ length: RUNS }, scanProcessTable);
  return { processes: median(runs.map(run => run.processes)), ms: median(runs.map(run => run.ms)) };
}

async function runCells(): Promise<void> {
  const repo = join(import.meta.dirname, "../../..");
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "busy-cleanup-")));
  const home = join(sandbox, "home"), config = join(home, "config"), baseConfig = join(home, "baseline-config"), run = join(home, "run");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run, COTAL_HOME: join(home, ".cotal"), DO_NOT_TRACK: "1", COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" });
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const cli = join(sandbox, "current/lib/node_modules/cotal-ai/dist/cotal.js");
  const meta = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
  const version = meta.version as string;
  const workspace = pathToFileURL(join(repo, "packages/workspace/dist/index.js")).href;
  const json = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  const setsOf = (configHome: string) => join(configHome, "cotal/installs", createHash("sha256").update(cli).digest("hex"), "sets");
  const sets = setsOf(config);

  /** Run the installed CLI. `automatic` lets the command run its own connector seed first, as an ordinary command does. */
  function invoke(args: string[], { automatic = false, configHome = config } = {}) {
    const started = performance.now();
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: sandbox, env: { ...env, XDG_CONFIG_HOME: configHome, COTAL_SKIP_CONNECTOR_SEED: automatic ? undefined : "1" }, encoding: "utf8", timeout: 300_000 });
    return { ...result, ms: performance.now() - started };
  }
  /** The cleanup `cotal update` runs once the new version is committed (bin/daemon/update-entry.ts), with no Manager or daemon running. */
  function updateCleanup() {
    const script = `Object.defineProperty(globalThis,Symbol.for('cotal.execution.identity'),{value:Object.freeze({logicalEntry:${JSON.stringify(cli)},loadedEntry:${JSON.stringify(cli)}})});
const {pruneRetainedConnectorConfig}=await import(${JSON.stringify(workspace)});
pruneRetainedConnectorConfig([],true,${JSON.stringify(version)});`;
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: sandbox, env, encoding: "utf8", timeout: 300_000 });
  }
  function install(): void {
    const pkg = dirname(dirname(cli));
    mkdirSync(pkg, { recursive: true, mode: 0o700 });
    json(join(pkg, "package.json"), meta);
    symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"), "dir");
    cpSync(join(repo, "bin/dist"), dirname(cli), { recursive: true });
  }
  /** A set as releases since the durable reservation write it: marked, with no seat holder unless one is added. */
  function retained(setVersion: string, { selected = false, setsDir = sets } = {}): string {
    const path = join(setsDir, setVersion), root = join(path, "cotal"), seed = join(root, "seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    mkdirSync(join(path, "holders"), { recursive: true, mode: 0o700 });
    json(join(path, "holders-v1.json"), { v: 1 });
    json(join(seed, "authority.json"), { everSeeded: Object.keys(SEEDED_EXTENSIONS) });
    json(join(seed, "witness.json"), { initialized: true, firstGeneration: setVersion });
    writeFileSync(join(seed, "payload"), Buffer.alloc(1024 * 1024, 1));
    json(join(seed, "stamp.json"), { generation: setVersion });
    json(join(path, "selection.json"), { v: 1, entry: cli, version: setVersion, root });
    if (selected) json(join(setsDir, "current.json"), { v: 1, entry: cli, version: setVersion, root });
    return path;
  }
  /** An older stamp on the selected copy makes the next automatic seed reconcile instead of returning at once. */
  function staleStamp(setsDir: string): void {
    const root = JSON.parse(readFileSync(join(setsDir, version, "selection.json"), "utf8")).root as string;
    json(join(root, "seed/stamp.json"), { generation: "0.0.1" });
  }

  const children: ChildProcess[] = [];
  const hard = Number(spawnSync("/bin/bash", ["-c", "ulimit -Hn"], { encoding: "utf8" }).stdout.trim());
  const perChild = Math.min(2000, (Number.isFinite(hard) ? hard : 1024) - 16);
  /** Start a child of this cell that holds `count` descriptors on `path`, and wait until /proc shows them. */
  async function holdOpen(path: string, count: number): Promise<ChildProcess> {
    const child = spawn("/bin/bash", ["-c", HOLD], { env, stdio: ["pipe", "ignore", "ignore"] });
    children.push(child);
    await once(child, "spawn");
    child.stdin!.write(`${count} ${path}\n`);
    const deadline = Date.now() + 10_000;
    for (;;) {
      let open = 0;
      try { open = readdirSync(`/proc/${child.pid}/fd`).filter(fd => readlinkSync(`/proc/${child.pid}/fd/${fd}`) === path).length; }
      catch { /* not readable yet */ }
      if (open >= count) return child;
      assert.equal(child.exitCode, null, `holder ${child.pid} exited with ${child.exitCode} before opening ${count} descriptors`);
      assert.ok(Date.now() < deadline, `holder ${child.pid} opened ${open} of ${count} descriptors`);
      await delay(10);
    }
  }
  /** A seat the Manager launched, as its durable reservation records it: pid, start token and boot. */
  async function reserve(set: string): Promise<void> {
    const seat = spawn("/bin/bash", ["-c", "read -r _"], { env, stdio: ["pipe", "ignore", "ignore"] });
    children.push(seat);
    await once(seat, "spawn");
    const start = processStartToken(seat.pid!);
    assert.ok(start, "the seat's start token is readable");
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    json(join(set, "holders/seat.json"), { v: 1, manager: "local", agent: "seat", custody: { pid: seat.pid, start, boot } });
  }
  async function makeBusy(file: string): Promise<{ processes: number; ms: number; load: number }> {
    let scan = medianScan(), load = 0;
    while (scan.ms < TARGET_SCAN_MS) {
      assert.ok(load < MAX_CHILDREN, `${load} children holding ${perChild} descriptors each brought a full scan to ${scan.ms.toFixed(1)} ms, short of ${TARGET_SCAN_MS} ms`);
      for (let i = 0; i < BATCH; i++) await holdOpen(file, perChild);
      load += BATCH;
      scan = medianScan();
    }
    return { ...scan, load };
  }

  let passed = 0, failed = 0;
  async function cell(name: string, body: () => void | Promise<void>): Promise<void> {
    try { await body(); passed++; console.log(`ok - ${name}`); }
    catch (error) { failed++; console.log(`not ok - ${name}\n    ${(error instanceof Error ? error.message : String(error)).split("\n").join("\n    ")}`); }
  }
  const keptLine = (output: string, setVersion: string, reason: string) =>
    assert.ok(new RegExp(`Connector set ${setVersion.replace(/\./g, "\\.")} kept\\b[^\\n]*: ${reason}\\.`).test(output), `no "${reason}" line for ${setVersion}:\n${output}`);

  try {
    install();
    for (const configHome of [config, baseConfig]) {
      retained(version, { selected: true, setsDir: setsOf(configHome) });
      staleStamp(setsOf(configHome));
      const warm = invoke(["ext", "seed"], { configHome });
      assert.equal(warm.status, 0, `the first seed failed:\n${warm.stdout}${warm.stderr}`);
    }
    // Started before the load, so they have lower pids than the load children.
    const held = retained("0.0.2"), reserved = retained("0.0.5");
    await holdOpen(join(held, "cotal/seed/payload"), 1);
    await reserve(reserved);
    const loadFile = join(sandbox, "load");
    writeFileSync(loadFile, "");
    const busy = await makeBusy(loadFile);
    console.log(`full process scan: ${busy.processes} processes (${busy.load} load children with ${perChild} open files each), median ${busy.ms.toFixed(1)} ms of ${RUNS}; the product's limit is ${PRODUCT_LIMIT_MS} ms`);

    // The baseline home has no older set, so its command never inspects processes for cleanup.
    const baseline: number[] = [], cleaning: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      staleStamp(setsOf(baseConfig));
      const plain = invoke(["ext", "remove", "@fixture/absent"], { automatic: true, configHome: baseConfig });
      assert.equal(plain.status, 0, plain.stdout + plain.stderr);
      baseline.push(plain.ms);
      retained("0.0.7");
      staleStamp(sets);
      const busyRun = invoke(["ext", "remove", "@fixture/absent"], { automatic: true });
      assert.equal(busyRun.status, 0, busyRun.stdout + busyRun.stderr);
      cleaning.push(busyRun.ms);
    }
    rmSync(join(sets, "0.0.7"), { recursive: true, force: true });
    await cell("an ordinary command's automatic seed does not pay for a full process scan", () => {
      const extra = median(cleaning) - median(baseline);
      console.log(`automatic seed: median ${median(baseline).toFixed(0)} ms with no older set, ${median(cleaning).toFixed(0)} ms with older sets (${extra.toFixed(0)} ms more); a full scan takes ${busy.ms.toFixed(0)} ms`);
      assert.ok(extra < busy.ms / 2, `older sets made the command ${extra.toFixed(0)} ms slower, at least half of a ${busy.ms.toFixed(0)} ms full scan`);
    });
    await cell("the automatic seed keeps the sets a running process or a live reservation uses", () => {
      assert.ok(existsSync(held) && existsSync(reserved), "the automatic seed removed a set in use");
    });

    const seedIdle = retained("0.0.1");
    const seed = invoke(["ext", "seed"]);
    console.log(`cotal ext seed took ${seed.ms.toFixed(0)} ms`);
    await cell("`cotal ext seed` on a busy machine removes an old set nothing uses", () => {
      assert.equal(seed.status, 0, seed.stderr);
      assert.equal(existsSync(seedIdle), false, `set 0.0.1 is still on disk. Seed output:\n${seed.stderr}`);
    });
    await cell("`cotal ext seed` keeps a set a running process holds open, and says so", () => {
      assert.ok(existsSync(held), "set 0.0.2 was removed while a process held one of its files open");
      keptLine(seed.stderr, "0.0.2", RUNNING);
    });
    await cell("`cotal ext seed` keeps a set with a live seat reservation, and says so", () => {
      assert.ok(existsSync(reserved), "set 0.0.5 was removed while its reserved seat runs");
      keptLine(seed.stderr, "0.0.5", RESERVED);
    });

    const updateIdle = retained("0.0.6");
    const update = updateCleanup();
    await cell("the update cleanup on a busy machine removes an old set nothing uses", () => {
      assert.equal(update.status, 0, update.stderr);
      assert.equal(existsSync(updateIdle), false, `set 0.0.6 is still on disk. Update output:\n${update.stderr}`);
    });
    await cell("the update cleanup keeps a set a running process holds open, and says so", () => {
      assert.ok(existsSync(held), "set 0.0.2 was removed while a process held one of its files open");
      keptLine(update.stderr, "0.0.2", RUNNING);
    });
    await cell("the update cleanup keeps a set with a live seat reservation, and says so", () => {
      assert.ok(existsSync(reserved), "set 0.0.5 was removed while its reserved seat runs");
      keptLine(update.stderr, "0.0.5", RESERVED);
    });

    // Four older sets of 1 MiB each: 0.0.2 and 0.0.5 in use, 0.0.3 and 0.0.4 idle.
    for (const name of ["0.0.1", "0.0.6"]) rmSync(join(sets, name), { recursive: true, force: true });
    retained("0.0.3");
    retained("0.0.4");
    const statusRuns = Array.from({ length: RUNS }, () => invoke(["status", "--json"]));
    const baseRuns = Array.from({ length: RUNS }, () => invoke(["status", "--json"], { configHome: baseConfig }));
    const status = statusRuns[0]!;
    const hints = status.status === 0 ? (JSON.parse(status.stdout).result.hints as string[]).filter(hint => /connector set/i.test(hint)) : [];
    await cell("`cotal status` reports the kept sets in one line", () => {
      assert.equal(status.status, 0, status.stderr);
      assert.equal(hints.length, 1, `expected one line, got ${hints.length}:\n${hints.join("\n")}`);
    });
    await cell("that line gives the count, the total size and the one command that cleans them", () => {
      const line = hints.join("\n");
      assert.match(line, /\b4 older connector sets\b/);
      const size = /(\d+(?:\.\d+)?) MiB/.exec(line);
      assert.ok(size && Number(size[1]) >= 4, `no total size of at least 4 MiB in: ${line}`);
      assert.match(line, /`cotal ext seed`/);
      assert.doesNotMatch(line, /process check|size unavailable/);
    });
    await cell("`cotal status` does not pay for a process scan to report kept sets", () => {
      const extra = median(statusRuns.map(r => r.ms)) - median(baseRuns.map(r => r.ms));
      console.log(`cotal status: median ${median(baseRuns.map(r => r.ms)).toFixed(0)} ms with no older set, ${median(statusRuns.map(r => r.ms)).toFixed(0)} ms with four (${extra.toFixed(0)} ms more)`);
      assert.ok(extra < busy.ms / 2, `four older sets made status ${extra.toFixed(0)} ms slower, at least half of a ${busy.ms.toFixed(0)} ms full scan`);
    });
  } finally {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    rmSync(sandbox, { recursive: true, force: true });
  }
  emitSentinel({ passed, failed });
}
