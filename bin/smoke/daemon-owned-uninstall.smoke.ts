/** Uninstall observes the shipped daemon's death, not only its supervisor's acknowledgement.
 *
 * Predicted new checks with the recording Linux supervisor (<home> is the private default daemon home):
 * ROW uninstall dry run | dangling home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | absent home: would-remove
 * ROW real uninstall | dangling home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | files: unchanged | intact home: removed | native calls: stop and disable
 * ROW linked home with its record | 17 subcommands, 21 invocations: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | linked folder: unchanged | in place, stop --dry-run: would-stop | stop --yes: stopped, disabled and marked
 * The linked row drives the shipped CLI, including bridge service, status and setup requests, and checks the folder after each call.
 * In-place controls omit foreground serve, which stays running, and real uninstall, which removes the fixture and has its own row.
 * Setup controls have an installed receipt and no answering daemon. CLI setup stops at the missing sign-in; bridge setup stops
 * at the recording supervisor's failed start, before sign-in or a network request.
 * ROW parked receipt, --dry-run | linked home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | linked folder: unchanged | the same folder in place: would-remove | receipt: restored
 * ROW parked receipt, --yes | linked home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | linked folder: unchanged | the same folder in place: removed | receipt: removed
 * ROW parked receipt, stop --yes | linked home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | linked folder: unchanged | the same folder in place: stopped | receipt: restored
 * In the parked rows the installed receipt starts at service-startup-recovery.json. It stays there on refusal; in place, it is
 * restored before stop or uninstall can proceed.
 * R1: default `daemon uninstall --dry-run` reaches planUninstall → recordedUnit → recoveredLinuxUnit without homeRead.
 * The receipt and retained Node were moved with the home. A dangling link at show-environment (install.ts:443) makes
 * verifyLinuxServiceNode's realpath fail ENOENT, then install-service-node.ts:244 detects the link. At fb72fdd5 the catch
 * at install.ts:453 translates this to a source mismatch. With the recheck it instead reports the symlink CONFLICT,
 * with no native writes and the unit and saved receipt intact. Control: absent home without a swap, would-remove.
 * R2 and R3 run `daemon uninstall --yes` with the home and its retained Node intact, and only the receipt removed.
 * With no saved receipt, both the plan and the locked read recover the unit; recordedUnit marks it recovered.
 * R2 swaps the home for a link to a 0755 marker directory at recoveredLinuxUnit's systemctl show, only after the lock exists. At
 * fb72fdd5 stopAndDeregister stops the unit, chmods the target to 0700, then refuses DIR_SYMLINK (:1248–1251). With a check after
 * that show it refuses symlink CONFLICT before stop or chmod. Target, its one marker file, link and unit stay intact.
 * R3 installs the same link at systemctl stop, after the fresh read. At fb72fdd5 the result is the same late refusal
 * and chmod as R2. With the fix the stop still happens; hardenHome's O_NOFOLLOW open rejects the replacement link.
 * Uninstall reports OPERATION_UNKNOWN: the service was told to stop, then <home> changed; uninstall did not continue
 * and the unit file was kept. No chmod or disable follows; the unit stays intact.
 * R2 and R3 each control with the same receipt-less home without the swap: removed, stop and disable recorded.
 * R4 is R1 with the dangling link made at systemctl show instead, after the unit's source was verified. `--dry-run` refuses symlink
 * CONFLICT with no native writes. Control: absent home without a swap, would-remove.
 * Check total: 22 (12 existing PASS lines, 2 existing ROW lines, 1 linked record ROW line, 3 parked receipt ROW lines and 4 race
 * ROW lines).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLock } from "@cotal-ai/core";
import { killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { daemonPaths, type DaemonPaths } from "../daemon/endpoint.js";
import { managerViaDaemon, openVerified, queryDaemon } from "../daemon/client.js";
import { requestInstalledDaemon } from "../daemon/install.js";
import { excludeLifetime, holdLifetime } from "../daemon/lifetime.js";
import { waitForInstalledDaemonGeneration } from "../daemon/update-generation.js";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";

if (process.platform !== "linux") skipSuite("owned uninstall: recording Linux supervisor required");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = join(repo, "bin/dist/cotal.js");
const EXPECTED_CHECKS = 21;
let checks = 0;
function pass(line: string): void { checks++; console.log(line); }

for (const dryRun of [true, false]) {
  const root = mkdtempSync(join(tmpdir(), "dou-home-"));
  try {
    const account = join(root, "home"), cotal = join(account, ".cotal"), runtime = join(root, "rt");
    const home = join(cotal, "daemon"), missing = join(root, "missing");
    for (const dir of [cotal, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const native = lostHomeNativeFixture(root, home, account);
    native.defaultUnit(true);
    const env = smokeTelemetryEnv({ ...native.env, HOME: account, COTAL_HOME: cotal, XDG_RUNTIME_DIR: runtime,
      XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
      USER: "probe", LOGNAME: "probe", TMPDIR: root });
    const unit = join(env.XDG_CONFIG_HOME!, "systemd", "user", native.defaultUnitName);
    const call = (op: string, ...flags: string[]) => {
      const child = spawnSync(process.execPath, [entry, "daemon", op, "--json", ...flags], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ok(child.stdout, `${op} did not return JSON`);
      return JSON.parse(child.stdout) as { result?: { state: string }; error?: { code: string; message: string } };
    };
    assert.equal(call("install").result?.state, "installed");
    const savedHome = join(cotal, "saved-daemon");
    // Keep an intact copy for the real-uninstall control, including its receipt.
    renameSync(home, savedHome);
    symlinkSync(missing, home);
    const calls = () => readFileSync(native.calls, "utf8");
    const before = calls();
    const original = readFileSync(unit);
    const receipt = join(savedHome, "service-unit.json");
    const originalReceipt = readFileSync(receipt);
    const link = lstatSync(home, { bigint: true });
    const flags = [dryRun ? "--dry-run" : "--yes"];
    const refused = call("uninstall", ...flags);
    assert.equal(refused.error?.code, "CONFLICT");
    assert.equal(refused.error?.message, `${home} is a symbolic link, not a daemon folder; nothing was changed`);
    assert.equal(calls(), before, "no native call was recorded");
    assert.equal(readlinkSync(home), missing);
    assert.equal(lstatSync(home, { bigint: true }).ino, link.ino);
    assert.equal(lstatSync(missing, { throwIfNoEntry: false }), undefined);
    assert.equal(lstatSync(join(home, "service-repair.lock"), { throwIfNoEntry: false }), undefined);
    assert.deepEqual(readFileSync(unit), original);
    assert.deepEqual(readFileSync(receipt), originalReceipt);
    rmSync(home);
    const refusal = `${refused.error.code}: ${refused.error.message}`;
    if (dryRun) {
      const control = call("uninstall", ...flags);
      assert.equal(control.result?.state, "would-remove");
      assert.equal(lstatSync(home, { throwIfNoEntry: false }), undefined);
      assert.deepEqual(readFileSync(unit), original);
      pass(`ROW uninstall dry run | dangling home: ${refusal} | absent home: ${control.result.state}`);
    } else {
      renameSync(savedHome, home);
      const control = call("uninstall", ...flags);
      assert.equal(control.result?.state, "removed");
      assert.match(calls().slice(before.length), /"operation":"stop"[\s\S]*"operation":"disable"/);
      assert.equal(existsSync(unit), false);
      assert.equal(existsSync(join(home, "service-unit.json")), false);
      pass(`ROW real uninstall | dangling home: ${refusal} | native calls: none | files: unchanged | intact home: ${control.result.state} | native calls: stop and disable`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const flag of ["--dry-run", "--yes"]) {
  const root = mkdtempSync(join(tmpdir(), "dou-parked-"));
  try {
    const account = join(root, "home"), cotal = join(account, ".cotal"), runtime = join(root, "rt");
    const home = join(cotal, "daemon"), folder = join(root, "linked-daemon");
    for (const dir of [cotal, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const native = lostHomeNativeFixture(root, home, account);
    native.defaultUnit(true);
    const env = smokeTelemetryEnv({ ...native.env, HOME: account, COTAL_HOME: cotal, XDG_RUNTIME_DIR: runtime,
      XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
      USER: "probe", LOGNAME: "probe", TMPDIR: root });
    const call = (...args: string[]) => {
      const child = spawnSync(process.execPath, [entry, "daemon", ...args, "--json"], { env, cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ok(child.stdout, `${args.join(" ")} did not return JSON`);
      return JSON.parse(child.stdout) as { result?: { state: string }; error?: { code: string; message: string } };
    };
    assert.equal(call("install").result?.state, "installed");
    const unit = join(env.XDG_CONFIG_HOME!, "systemd", "user", native.defaultUnitName), unitBytes = readFileSync(unit);
    const parked = "service-startup-recovery.json", receipt = "service-unit.json";
    const dryRun = flag === "--dry-run", linked = `${home} is a symbolic link, not a daemon folder; nothing was changed`;
    const inPlace = call("stop", "--dry-run");
    assert.equal(inPlace.result?.state, "would-stop", inPlace.error?.message);
    renameSync(home, folder);
    symlinkSync(folder, home);
    if (dryRun) {
      const stop = call("stop", "--dry-run"), uninstall = call("uninstall", "--dry-run");
      assert.equal(stop.result?.state, "would-stop", stop.error?.message);
      assert.equal(uninstall.error?.code, "CONFLICT");
      assert.equal(uninstall.error?.message, linked);
      pass(`ROW linked home with its record | stop --dry-run: ${stop.result.state} | uninstall --dry-run: ${uninstall.error.code}: ${uninstall.error.message} | the same folder in place, stop --dry-run: ${inPlace.result.state}`);
    }
    renameSync(join(folder, receipt), join(folder, parked));
    const contents = () => ({ mode: lstatSync(folder).mode, entries: readdirSync(folder).sort(), parked: readFileSync(join(folder, parked), "utf8") });
    const before = contents(), calls = readFileSync(native.calls, "utf8");
    const refused = call("uninstall", flag);
    assert.equal(refused.error?.code, "CONFLICT");
    assert.equal(refused.error?.message, linked);
    assert.equal(readFileSync(native.calls, "utf8"), calls, "no native call was recorded");
    assert.deepEqual(contents(), before);
    assert.equal(readlinkSync(home), folder);
    assert.deepEqual(readFileSync(unit), unitBytes);
    unlinkSync(home);
    renameSync(folder, home);
    const control = call("uninstall", flag);
    assert.equal(control.result?.state, dryRun ? "would-remove" : "removed", control.error?.message);
    assert.equal(existsSync(join(home, parked)), false);
    if (dryRun) assert.equal(readFileSync(join(home, receipt), "utf8"), before.parked);
    else assert.equal(existsSync(join(home, receipt)), false);
    assert.equal(existsSync(unit), dryRun);
    pass(`ROW parked receipt, ${flag} | linked home: ${refused.error.code}: ${refused.error.message} | native calls: none | linked folder: unchanged | the same folder in place: ${control.result.state} | receipt: ${dryRun ? "restored" : "removed"}`);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

type Race = "R1" | "R2" | "R3" | "R4";
function recoveryRace(race: Race, swap: boolean) {
  const absent = race === "R1" || race === "R4";
  const root = mkdtempSync(join(tmpdir(), "dou-race-"));
  try {
    const account = join(root, "home"), cotal = join(account, ".cotal"), runtime = join(root, "rt");
    const home = join(cotal, "daemon"), saved = join(root, "saved-home"), destination = join(root, "link-target");
    for (const dir of [cotal, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const native = lostHomeNativeFixture(root, home, account);
    native.defaultUnit(true);
    const tools = join(root, "race-tools"), event = join(root, "link-made");
    mkdirSync(tools);
    const env = smokeTelemetryEnv({ ...native.env, HOME: account, COTAL_HOME: cotal, XDG_RUNTIME_DIR: runtime,
      XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
      USER: "probe", LOGNAME: "probe", TMPDIR: root, PATH: `${tools}:${native.env.PATH}` });
    const invoke = (args: string[]) => {
      const child = spawnSync(process.execPath, args, { env, cwd: root, encoding: "utf8", timeout: 20_000 });
      assert.ifError(child.error);
      assert.ok(child.stdout, "fixture did not return JSON");
      return JSON.parse(child.stdout) as { result?: { state: string }; error?: { code: string; message: string } };
    };
    assert.equal(invoke([entry, "daemon", "install", "--json"]).result?.state, "installed");
    const unit = join(env.XDG_CONFIG_HOME!, "systemd", "user", native.defaultUnitName);
    const unitBytes = readFileSync(unit), receipt = join(saved, "service-unit.json");
    if (absent) renameSync(home, saved);
    else {
      mkdirSync(saved);
      renameSync(join(home, "service-unit.json"), receipt);
    }
    const receiptBytes = readFileSync(receipt);
    if (!absent) {
      mkdirSync(destination);
      chmodSync(destination, 0o755);
      writeFileSync(join(destination, "marker"), "untouched\n");
    }
    const recorder = join(native.env.PATH.split(":")[0]!, "systemctl");
    const trigger = race === "R1" ? "show-environment" : race === "R3" ? "stop" : "show";
    writeFileSync(join(tools, "systemctl"), `#!${process.execPath}
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const event = ${JSON.stringify(event)};
const home = ${JSON.stringify(home)};
if (${swap} && args.includes(${JSON.stringify(trigger)}) && !existsSync(event)
    && (${race !== "R2"} || existsSync(home + '/service-repair.lock'))) {
  if (${!absent}) renameSync(home, ${JSON.stringify(join(root, "moved-home"))});
  symlinkSync(${JSON.stringify(destination)}, home);
  const { dev, ino } = lstatSync(home, { bigint: true });
  writeFileSync(event, String(dev) + ':' + String(ino));
}
try { execFileSync(${JSON.stringify(recorder)}, args, { stdio: 'inherit' }); }
catch (error) { process.exit(error.status ?? 1); }
`, { mode: 0o700 });
    const before = readFileSync(native.calls, "utf8").length;
    const reply = invoke([entry, "daemon", "uninstall", absent ? "--dry-run" : "--yes", "--json"]);
    const writes = readFileSync(native.calls, "utf8").slice(before).trim().split("\n").filter(Boolean)
      .map(line => (JSON.parse(line) as { operation: string }).operation)
      .filter(op => ["enable-linger", "daemon-reload", "enable", "disable", "start", "stop", "restart"].includes(op));
    assert.deepEqual(readFileSync(receipt), receiptBytes);
    if (swap) {
      const { dev, ino } = lstatSync(home, { bigint: true });
      assert.equal(readFileSync(event, "utf8"), `${dev}:${ino}`);
      assert.equal(readlinkSync(home), destination);
      assert.deepEqual(readFileSync(unit), unitBytes);
      if (absent) assert.equal(existsSync(destination), false);
      else {
        assert.equal(lstatSync(destination).mode & 0o777, 0o755);
        assert.deepEqual(readdirSync(destination), ["marker"]);
        assert.equal(readFileSync(join(destination, "marker"), "utf8"), "untouched\n");
      }
      assert.equal(reply.error?.code, race === "R3" ? "OPERATION_UNKNOWN" : "CONFLICT");
      assert.equal(reply.error?.message, race === "R3" ? `the service was told to stop, then ${home} changed; uninstall did not continue and the unit file was kept`
        : `${home} is a symbolic link, not a daemon folder; nothing was changed`);
      assert.deepEqual(writes, race === "R3" ? ["stop"] : []);
      return `${reply.error.code}: ${reply.error.message} | native writes: ${writes.join(", ") || "none"} | link and files: unchanged${absent ? "" : " | target mode: 0755"}`;
    }
    assert.equal(reply.result?.state, absent ? "would-remove" : "removed", reply.error?.message);
    if (absent) {
      assert.deepEqual(writes, []);
      assert.deepEqual(readFileSync(unit), unitBytes);
    } else {
      assert.ok(writes.includes("stop") && writes.includes("disable"));
      assert.equal(existsSync(unit), false);
    }
    return `${reply.result.state} | native writes: ${writes.join(", ") || "none"}`;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

for (const race of ["R1", "R2", "R3", "R4"] as const)
  pass(`ROW ${race} recovery race | ${recoveryRace(race, true)} | no-swap control: ${recoveryRace(race, false)}`);

const barrierRoot = mkdtempSync(join(tmpdir(), "dou-lock-"));
const barrierPath = join(barrierRoot, "daemon.lock");
const holder = holdLifetime(barrierPath);
const original = readFileSync(barrierPath, "utf8");
assert.throws(() => excludeLifetime(barrierPath), { code: "LOCK_HELD" });
assert.equal(readFileSync(barrierPath, "utf8"), original, "refused exclusion preserves live identity record");
holder.release();
const before = readFileSync(barrierPath, "utf8");
const exclusion = excludeLifetime(barrierPath);
try {
  assert.throws(() => holdLifetime(barrierPath), { code: "LOCK_HELD" });
  assert.equal(readFileSync(barrierPath, "utf8"), before, "exclusion never writes a holder record");
} finally { exclusion.release(); }
pass("PASS native lifetime exclusion blocks starters and preserves records");

async function checkRepairLock(paths: DaemonPaths, pid: number, env: NodeJS.ProcessEnv) {
  const path = join(paths.state, "service-repair.lock");
  const stop = async (commit = false) => {
    const socket = await openVerified({ paths });
    try { return await requestInstalledDaemon(socket, "daemon-stop", commit); }
    finally { socket.destroy(); }
  };
  const own = acquireLock(path);
  try { assert.equal((await stop()).pid, pid, "the lock owner's stop is prepared but not committed"); }
  finally { own.release(); }

  const advisory = pathToFileURL(join(repo, "packages/core/dist/advisory-lock.js")).href;
  const repair = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireLock } from ${JSON.stringify(advisory)};
    const held = acquireLock(process.argv[1]);
    process.stdin.resume();
    process.stdin.once('end', () => held.release());
  `, path], { env, stdio: ["pipe", "ignore", "inherit"] });
  const exited = new Promise<number | null>(resolve => repair.once("close", resolve));
  try {
    for (let i = 0; !existsSync(path); i++) {
      assert.ok(i < 200 && repair.exitCode === null, "a different process acquired the repair lock");
      await delay(25);
    }
    const record = readFileSync(path, "utf8");
    assert.equal(JSON.parse(record).pid, repair.pid);
    assert.ok(!existsSync(join(paths.state, "service-repair.json")));
    assert.ok(!existsSync(join(paths.state, "service-policy-repair.json")));
    await assert.rejects(stop(), /provenance is still unknown/);
    await assert.rejects(stop(true), /no verified native launch provenance/);
    pass("PASS a different repair lock owner prevents stop and the daemon does not cache the owner's earlier approval");

    await managerViaDaemon({ paths }, { op: "managers-prepare-restart" });
    try {
      const ready = await queryDaemon({ paths });
      assert.ok(ready.ok && ready.result.update?.restartEvidence?.prepared);
      const { COTAL_HOME, XDG_RUNTIME_DIR } = process.env;
      process.env.COTAL_HOME = env.COTAL_HOME!;
      process.env.XDG_RUNTIME_DIR = env.XDG_RUNTIME_DIR!;
      try {
        // The installed-service preflight has already passed; exercise the actual activation wait and stop handshake.
        await assert.rejects(waitForInstalledDaemonGeneration("0.0.0-update", {
          installed: () => true, restartPrepared: true, timeoutMs: 10_000, quiet: true,
        }), /pinned daemon refused daemon-stop: DEPENDENCY_UNAVAILABLE: .*provenance is still unknown/);
      } finally {
        if (COTAL_HOME === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = COTAL_HOME;
        if (XDG_RUNTIME_DIR === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = XDG_RUNTIME_DIR;
      }
      const after = await queryDaemon({ paths });
      assert.ok(after.ok && after.result.pid === pid && after.result.update?.restartEvidence?.prepared);
      assert.equal(readFileSync(path, "utf8"), record, "neither stop caller changed the repair lock");
      pass("PASS prepared update activation refuses a foreign repair lock and leaves the original daemon answering");
    } finally { await managerViaDaemon({ paths }, { op: "managers-abort-restart" }); }
  } finally {
    repair.stdin.end();
    assert.equal(await exited, 0);
  }
}

type Mode = "owned" | "native-stop" | "stopped" | "foreground" | "changed-source" | "foreign-receipt" | "native-refusal" | "busy-endpoint" | "busy-once";
for (const mode of ["owned", "native-stop", "stopped", "foreground", "changed-source", "foreign-receipt", "native-refusal", "busy-endpoint", "busy-once"] as const satisfies readonly Mode[]) {
  const root = mkdtempSync(join(tmpdir(), "dou-"));
  const home = join(root, "home"), config = join(root, "config"), rt = join(root, "rt"), native = join(root, "native");
  for (const path of [home, config, rt, native]) mkdirSync(path, { mode: 0o700 });
  const effects = join(root, "effects");
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rt, PATH: `${native}:${process.env.PATH}`, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
  const paths = daemonPaths(env, home);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const unitPath = join(config, "systemd/user/cotal-daemon.service");
  mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
  const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${entry}" daemon serve\nRestart=always\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  const receiptFile = join(paths.state, "service-unit.json");
  const receipt = { v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() };
  writeFileSync(receiptFile, JSON.stringify(receipt), { mode: 0o600 });
  // Model the measured boundary: the owned supervisor acknowledges removal, but its
  // launcher child remains outside its custody, serving the actual endpoint.
  const pidFile = join(root, "owned-pid");
  writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nimport { appendFileSync, existsSync, readFileSync } from 'node:fs';\nconst args=process.argv.slice(2).join(' ');\nif(args==='--user show-environment') { ${mode === "owned" ? `if(!existsSync(${JSON.stringify(pidFile)}))process.exit(1);` : ""} console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)}); }\nelse {appendFileSync(${JSON.stringify(effects)},args+'\\n');${mode === "native-refusal" ? "process.exit(1);" : ""}${mode === "native-stop" ? `if(args.includes(' stop '))process.kill(Number(readFileSync(${JSON.stringify(pidFile)},'utf8')),'SIGTERM');` : ""}}\n`, { mode: 0o700 });
  const daemonEntry = mode === "foreground" ? entry : join(repo, "bin/dist/daemon-native.js");
  const daemon = spawn(process.execPath, [daemonEntry, "daemon", "serve"], { env: smokeTelemetryEnv(env), cwd: root, stdio: "ignore" });
  try {
    let pid: number | undefined;
    for (let i = 0; ; i++) {
      try { const reply = await queryDaemon({ paths }); if (reply.ok) { pid = reply.result.pid; break; } } catch { /* wait for actual endpoint */ }
      assert.ok(i < 200, "shipped daemon ready");
      await delay(25);
    }
    assert.equal(pid, daemon.pid, "the actual launched process owns the endpoint");
    const daemonLog = join(paths.state, "daemon.log");
    if (mode === "owned") {
      // Make the uninstaller exercise stop-time verification, not a cached startup success.
      for (let i = 0; !readFileSync(daemonLog, "utf8").includes("native ownership unknown: observation-failed"); i++) {
        assert.ok(i < 200, "startup ownership observation failed while the supervisor was unavailable");
        await delay(25);
      }
    }
    writeFileSync(pidFile, String(pid));
    if (mode === "owned") {
      await checkRepairLock(paths, pid, env);
      assert.equal(readFileSync(unitPath, "utf8"), source);
      assert.equal(readFileSync(receiptFile, "utf8"), JSON.stringify(receipt));
      assert.ok(!existsSync(effects), "foreign repair lock refusals leave the native service unchanged");
    }
    if (mode === "stopped") await killAndAwaitExit(daemon, "SIGTERM");
    if (mode === "changed-source") writeFileSync(unitPath, `${source}# changed\n`);
    if (mode === "foreign-receipt") writeFileSync(receiptFile, JSON.stringify({ ...receipt, unit: "foreign.service" }));
    const nodeArgs: string[] = [];
    const busyTrace = join(root, "busy-connects");
    if (mode === "busy-endpoint" || mode === "busy-once") {
      const preload = join(root, "busy-endpoint.mjs");
      writeFileSync(preload, `import net from 'node:net';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const path = ${JSON.stringify(paths.socket)};
const connect = net.connect;
let failed = false;
net.connect = (address, ...args) => {
  if (address !== path || (${mode === "busy-once"} && failed)) return connect(address, ...args);
  failed = true;
  appendFileSync(${JSON.stringify(busyTrace)}, 'busy\\n');
  const socket = new net.Socket();
  queueMicrotask(() => socket.destroy(Object.assign(new Error('connect EAGAIN ' + path), { code: 'EAGAIN', syscall: 'connect', address: path })));
  return socket;
};
syncBuiltinESMExports();\n`);
      nodeArgs.push("--import", preload);
    }
    const command = spawn(process.execPath, [...nodeArgs, entry, "daemon", "uninstall", "--yes", "--json"], { env: smokeTelemetryEnv(env), cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    command.stdout.on("data", b => output += b);
    command.stderr.on("data", b => output += b);
    const code = await new Promise<number | null>(resolve => command.once("exit", resolve));
    if (mode === "busy-once") {
      assert.equal(readFileSync(busyTrace, "utf8"), "busy\n");
      console.log(`BUSY ONCE: exit=${code}, nativeSubmitted=${existsSync(effects)}`);
      assert.equal(code, 0, "uninstall retries a single busy connection before sending shutdown");
      assert.equal(readFileSync(effects, "utf8").split("\n").filter(line => /\bstop\b/.test(line)).length, 1, "uninstall does not replay the native stop");
    }
    if (mode === "owned" || mode === "native-stop" || mode === "stopped" || mode === "busy-once") {
      assert.equal(code, 0, output);
      if (mode === "owned") assert.match(readFileSync(daemonLog, "utf8"), /native ownership owned: verified/, "uninstall verifies ownership while holding the repair lock");
      let answering = false;
      try { answering = (await queryDaemon({ paths })).ok; }
      catch (error) { assert.equal((error as { code?: string }).code, "NOT_RUNNING"); }
      assert.equal(answering, false, "owned uninstall must not report removed while the original shipped daemon still answers");
      assert.ok(daemon.exitCode !== null || daemon.signalCode !== null, "the exact owned process exited before removed was reported");
      assert.ok(!existsSync(unitPath) && !existsSync(receiptFile), "source and receipt removed after shutdown");
      pass(mode === "stopped" ? "PASS installed stopped daemon uninstalls under lifetime exclusion" : "PASS shipped native-entry uninstall confirms endpoint and exact process absence despite supervisor child-lifetime gap");
    } else {
      assert.notEqual(code, 0, output);
      assert.ok(existsSync(unitPath) && existsSync(receiptFile), `${mode}: uncertain or unowned removal retains source and receipt`);
      if (mode === "busy-endpoint") {
        assert.equal(readFileSync(busyTrace, "utf8"), "busy\nbusy\n", "uninstall makes only one retry on a busy endpoint");
        const { outcome, error } = JSON.parse(output);
        assert.equal(code, 3);
        assert.equal(outcome, "unknown");
        assert.equal(error.code, "OPERATION_UNKNOWN");
        assert.equal(error.message, "the local daemon endpoint is busy; uninstall was not confirmed");
        assert.match(error.remedy, /daemon status.*daemon uninstall --yes/);
        assert.equal(readFileSync(unitPath, "utf8"), source);
        assert.equal(readFileSync(receiptFile, "utf8"), JSON.stringify(receipt));
      }
      if (mode !== "native-refusal") {
        const reply = await queryDaemon({ paths });
        assert.ok(reply.ok && reply.result.pid === pid, `${mode}: same daemon remains answering`);
        assert.ok(!existsSync(effects), `${mode}: refusal before native effects`);
      } else {
        assert.ok(existsSync(effects), output);
        assert.match(readFileSync(effects, "utf8"), /stop cotal-daemon.service/);
        const reply = await queryDaemon({ paths });
        assert.ok(reply.ok && reply.result.pid === pid, "failed native removal does not commit daemon shutdown");
      }
      pass(`PASS shipped uninstall ${mode} refuses and retains ownership evidence`);
    }
  } finally {
    await killAndAwaitExit(daemon, "SIGTERM");
    console.log(`Retained ${mode} uninstall fixture: ${root}`);
  }
}
assert.equal(checks, EXPECTED_CHECKS, "every check reported");
console.log(`owned uninstall: ${checks} checks passed`);
