/** Uninstall observes the shipped daemon's death, not only its supervisor's acknowledgement.
 *
 * Predicted new checks with the recording Linux supervisor (<home> is the private default daemon home):
 * ROW uninstall dry run | dangling home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | absent home: would-remove
 * ROW real uninstall | dangling home: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: none | files: unchanged | intact home: removed | native calls: stop and disable
 * ROW linked home with its record | 17 subcommands, 21 invocations: CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | native calls: install=directory-read, setup=directory-read, others=none | linked folder: unchanged | in place, stop --dry-run: would-stop | stop --yes: stopped, disabled and marked
 * The linked row drives the shipped CLI, including bridge service, status and setup requests, and checks the folder after each call.
 * CLI install and setup each read only the systemd user environment. No other CLI case or bridge request calls the supervisor.
 * In-place controls omit foreground serve, which stays running, and real uninstall, which removes the fixture and has its own row.
 * Setup controls have an installed receipt and no answering daemon. CLI setup stops at the missing sign-in; bridge setup stops
 * at the recording supervisor's failed start, before sign-in or a network request.
 * ROW linked home, bridge repair-plan | CONFLICT: <home> is a symbolic link, not a daemon folder; nothing was changed | remedy: In your Cotal folder, "daemon" is a link. Put the real folder back in its place, or remove the link if that folder is gone, then try again. | native calls: none | linked folder: unchanged | in place: no link refusal
 * The remedy stands on its own when the desktop app hides the path in the refusal message.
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
 * ROW lost home absent | dry run: would-remove | real: removed | native: stop, stop, disable | home: 0700 daemon.lock | unit and receipt: absent | intact control: would-remove, removed, stop, disable
 * ROW lost home empty | dry run and real: CONFLICT: The daemon folder is empty. Nothing was removed. | remedy: Run `cotal daemon install` to rebuild the local state. If it succeeds, run `cotal daemon uninstall` again. | native writes: none | home: 0755 empty | unit and saved receipt: unchanged | after following remedy: installed, removed
 * ROW lost home empty with a changed unit | dry run and real: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed | remedy: none | native writes: none | home: 0755 empty | unit and saved receipt: unchanged
 * ROW lost home created before the lock | dry run: would-remove | real: CONFLICT: <home> changed after it was read; nothing was changed | native writes: none | home: 0755 empty | unit and saved receipt: unchanged
 * ROW lost home with an entry | dry run and real: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed | native writes: none | home: 0700 marker | unit and saved receipt: unchanged
 * ROW lost home with a foreign lock | dry run and real: CONFLICT: the daemon service has an unfinished repair; run `cotal daemon status` to finish it | native writes: none | home: 0700 service-repair.lock | unit and saved receipt: unchanged
 * ROW lost home disable fails | dry run: would-remove | real: OPERATION_UNKNOWN: the native disable request did not confirm completion; its exact user-unit state must be inspected before reconciliation | remedy: check the service with `systemctl --user status <unit>`. Uninstall left <home> in place and may refuse it on another try | native: stop, stop, disable | home: 0700 daemon.lock | unit and saved receipt: unchanged | another try: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed
 * ROW lost home disable fails with another file | dry run: would-remove | real: OPERATION_UNKNOWN: the native disable request did not confirm completion; its exact user-unit state must be inspected before reconciliation | remedy: check the service with `systemctl --user status <unit>`. Uninstall left <home> in place and may refuse it on another try | native: stop, stop, disable | home: 0700 daemon.lock and marker | unit and saved receipt: unchanged | another try: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed
 * ROW lost home unit changes after the stop | dry run: would-remove | real: OPERATION_UNKNOWN: the service was stopped, but its installation could not be verified again; uninstall did not continue and the unit file was kept | remedy: inspect `cotal daemon status` and the native service for that daemon, then retry the original uninstall command only if removal is still needed. Uninstall left <home> in place and may refuse it on another try | native: stop, stop, disable | home: 0700 daemon.lock | unit: kept with the change | saved receipt: unchanged | another try: CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed
 * The recording supervisor stops the exact fixture daemon and observes the unit and receipt at each native stop or disable.
 * The race hook creates the home immediately before uninstall's exclusive mkdir. The foreign lock is held by the live smoke
 * process, so both commands refuse it as an unfinished repair; neither command can use that lock as recovery evidence.
 * In closed-commit, the supervisor's stop has closed the connection when uninstall commits the shutdown, and the
 * process ends 300 ms later. The commit fails with ENOTCONN, as macOS reports it.
 * Check total: 33 (24 existing checks and 9 lost-home rows).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLock, registry, type Command } from "@cotal-ai/core";
import { killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import "../daemon/command.js";
import { daemonPaths, type DaemonPaths } from "../daemon/endpoint.js";
import { managerViaDaemon, openVerified, queryDaemon } from "../daemon/client.js";
import { requestInstalledDaemon } from "../daemon/install.js";
import { recordedSystemdArgv } from "../daemon/install-identity.js";
import { excludeLifetime, holdLifetime } from "../daemon/lifetime.js";
import { waitForInstalledDaemonGeneration } from "../daemon/update-generation.js";
import { lostHomeNativeFixture } from "./fixtures/daemon-lost-home.js";

if (process.platform !== "linux") skipSuite("owned uninstall: recording Linux supervisor required");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = join(repo, "bin/dist/cotal.js");
const EXPECTED_CHECKS = 33;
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

type ServiceReply = { ok?: boolean; event?: string; result?: { state?: string; availability?: string };
  error?: { code: string; message: string; remedy?: string } };

function linkedHomeFixture(root: string) {
  const account = join(root, "home"), cotal = join(account, ".cotal"), runtime = join(root, "rt");
  const home = join(cotal, "daemon"), folder = join(root, "linked-daemon");
  for (const dir of [cotal, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const native = lostHomeNativeFixture(root, home, account);
  native.defaultUnit(true);
  const env = smokeTelemetryEnv({ ...native.env, HOME: account, COTAL_HOME: cotal, XDG_RUNTIME_DIR: runtime,
    XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"),
    USER: "probe", LOGNAME: "probe", TMPDIR: root });
  const shell = join(root, "login-shell"), preload = join(root, "login-shell.mjs");
  // The bridge's real PATH reader must keep the recording tools even under a login shell.
  writeFileSync(shell, '#!/bin/sh\nshift 3\nexec /bin/sh -c "$1"\n', { mode: 0o700 });
  writeFileSync(preload, `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const userInfo = os.userInfo;
os.userInfo = (...args) => ({ ...userInfo(...args), shell: ${JSON.stringify(shell)} });
syncBuiltinESMExports();\n`);
  const invoke = (args: readonly string[], input?: string, extraEnv?: NodeJS.ProcessEnv): ServiceReply => {
    const nodeArgs = input === undefined ? [] : ["--import", preload];
    const child = spawnSync(process.execPath, [...nodeArgs, entry, "daemon", ...args, ...(input === undefined ? ["--json"] : [])],
      { input, env: smokeTelemetryEnv({ ...env, ...extraEnv }), cwd: root, encoding: "utf8", timeout: 20_000 });
    assert.ifError(child.error);
    assert.ok(child.stdout, `${args.join(" ")} did not return JSON: ${child.stderr}`);
    const frames = child.stdout.trim().split("\n").map(line => JSON.parse(line) as ServiceReply);
    if (input !== undefined) assert.equal(frames.at(-1)?.event, "result");
    return frames.at(-1)!;
  };
  // A daemon this process started stays a zombie while a blocking call runs, and uninstall waits for its exact exit.
  const invokeWhileReaping = async (args: readonly string[], extraEnv?: NodeJS.ProcessEnv): Promise<ServiceReply> => {
    const child = spawn(process.execPath, [entry, "daemon", ...args, "--json"], { env: smokeTelemetryEnv({ ...env, ...extraEnv }), cwd: root, stdio: ["ignore", "pipe", "inherit"], timeout: 20_000 });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => output += chunk);
    await once(child, "close");
    assert.ok(output, `${args.join(" ")} did not return JSON: exit ${child.exitCode}, signal ${child.signalCode}`);
    return JSON.parse(output) as ServiceReply;
  };
  const installed = invoke(["install"]);
  assert.equal(installed.result?.state, "installed", installed.error?.message);
  return { home, folder, invoke, invokeWhileReaping, env, calls: () => readFileSync(native.calls, "utf8"), context: native.env.DAEMON_UNIT_FIXTURE,
    unit: join(env.XDG_CONFIG_HOME!, "systemd", "user", native.defaultUnitName) };
}

function folderContents(folder: string) {
  return ["", ...readdirSync(folder, { encoding: "utf8", recursive: true }).sort()].map(name => {
    const path = join(folder, name), stat = lstatSync(path);
    const contents = stat.isSymbolicLink() ? readlinkSync(path)
      : stat.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : undefined;
    return { name, mode: stat.mode, contents };
  });
}

function linkedHomeRefusal(home: string, reply: ServiceReply, label: string, expectRemedy = true) {
  assert.equal(reply.error?.code, "CONFLICT", `${label}: ${JSON.stringify(reply)}`);
  assert.equal(reply.error?.message, `${home} is a symbolic link, not a daemon folder; nothing was changed`, label);
  if (expectRemedy) assert.equal(reply.error.remedy, 'In your Cotal folder, "daemon" is a link. Put the real folder back in its place, or remove the link if that folder is gone, then try again.', label);
  return `${reply.error.code}: ${reply.error.message}`;
}

function stoppedInPlace(fixture: ReturnType<typeof linkedHomeFixture>) {
  const before = fixture.calls().length;
  const reply = fixture.invoke(["stop", "--yes"]);
  assert.equal(reply.result?.state, "stopped", reply.error?.message);
  assert.match(fixture.calls().slice(before), /"operation":"disable"[\s\S]*"operation":"stop"/);
  assert.equal(readFileSync(join(fixture.home, "service-stopped-by-you"), "utf8"), "stopped\n");
}

function checkLinkedCommands(fixture: ReturnType<typeof linkedHomeFixture>) {
  const { home, folder, invoke, calls, unit, context } = fixture;
  const space = ["--space", "fixture-space"], idp = "http://127.0.0.1:1";
  const cases: Record<string, { flags?: readonly string[]; input?: object; skipControl?: boolean }[]> = {
    name: [{}], spaces: [{}], start: [{}], stop: [{ flags: ["--dry-run"] }, { flags: ["--yes"] }],
    desktop: [{ input: { op: "service" } }, { input: { op: "status" } }, { input: { op: "setup", space: space[1], idp } }],
    setup: [{}], status: [{}], serve: [{ skipControl: true }], install: [{}],
    uninstall: [{ flags: ["--dry-run"] }, { flags: ["--yes"], skipControl: true }], repair: [{}],
    login: [{ flags: ["--idp", idp, "--no-browser"] }], "connect-check": [{ flags: space }], register: [{ flags: space }],
    "service-connect": [{ flags: space }], "service-disconnect": [{ flags: space }], "service-status": [{ flags: space }],
  };
  const commands = registry.resolve<Command>("command", "daemon").subcommands!.map(command => command.name);
  assert.deepEqual(Object.keys(cases).sort(), [...commands].sort(), "each registered daemon subcommand needs a linked-home case");
  const trials = commands.flatMap(command => cases[command]!.map(({ flags = [], input, skipControl }) => ({
    args: [command, ...flags], input: input === undefined ? undefined : JSON.stringify(input) + "\n", skipControl,
  })));
  renameSync(home, folder);
  symlinkSync(folder, home);
  const before = folderContents(folder), unitBytes = readFileSync(unit);
  assert.equal(existsSync(join(folder, "service-stopped-by-you")), false);
  const reads: string[] = [];
  const refusals = trials.map(({ args, input }) => {
    const label = input === undefined ? args.join(" ") : `${args[0]} ${input.trim()}`;
    const beforeCalls = calls().length;
    const refusal = linkedHomeRefusal(home, invoke(args, input), label, input === undefined || JSON.parse(input).op !== "status");
    const operations = calls().slice(beforeCalls).split("\n").filter(Boolean)
      .map(line => (JSON.parse(line) as { operation: string }).operation);
    const readsEnvironment = args[0] === "install" || args[0] === "setup";
    assert.deepEqual(operations, readsEnvironment ? ["directory-read"] : [], `${label}: native supervisor operations`);
    if (readsEnvironment) reads.push(`${args[0]}=${operations[0]}`);
    assert.equal(readlinkSync(home), folder, label);
    assert.deepEqual(folderContents(folder), before, label);
    assert.deepEqual(readFileSync(unit), unitBytes, label);
    return refusal;
  });
  unlinkSync(home);
  renameSync(folder, home);
  // Fail the recorded unit's start promptly so the bridge setup control cannot proceed to sign-in.
  const native = readFileSync(context, "utf8");
  writeFileSync(context, JSON.stringify({ ...JSON.parse(native), failStart: true }));
  try { checkLinkedCommandControls(fixture, trials); }
  finally { writeFileSync(context, native); }
  stoppedInPlace(fixture);
  pass(`ROW linked home with its record | ${commands.length} subcommands, ${trials.length} invocations: ${refusals[0]} | native calls: ${reads.sort().join(", ")}, others=none | linked folder: unchanged | in place, stop --dry-run: would-stop | stop --yes: stopped, disabled and marked`);
}

function checkLinkedCommandControls(fixture: ReturnType<typeof linkedHomeFixture>, trials: readonly {
  args: string[]; input?: string; skipControl?: boolean;
}[]) {
  const { home, invoke, calls } = fixture;
  for (const { args, input, skipControl } of trials) {
    if (skipControl || (args[0] === "stop" && args[1] === "--yes")) continue;
    const before = calls().length, reply = invoke(args, input);
    const label = input === undefined ? args.join(" ") : `${args[0]} ${input.trim()}`;
    assert.notEqual(reply.error?.message, `${home} is a symbolic link, not a daemon folder; nothing was changed`, label);
    if (args[0] === "stop") assert.equal(reply.result?.state, "would-stop", label);
    if (args[0] === "setup") assert.equal(reply.error?.code, "AUTH_REQUIRED", label);
    if (input && JSON.parse(input).op === "setup") assert.match(calls().slice(before), /"operation":"start"/, label);
  }
}

function checkLinkedBridgeRepair(fixture: ReturnType<typeof linkedHomeFixture>) {
  const { home, folder, invoke, calls, unit } = fixture;
  const request = () => invoke(["desktop"], '{"op":"repair-plan"}\n');
  renameSync(home, folder);
  symlinkSync(folder, home);
  const before = folderContents(folder), beforeCalls = calls(), unitBytes = readFileSync(unit);
  const reply = request();
  const refusal = linkedHomeRefusal(home, reply, "desktop repair-plan");
  assert.equal(calls(), beforeCalls, "desktop repair-plan called the native supervisor");
  assert.equal(readlinkSync(home), folder);
  assert.deepEqual(folderContents(folder), before);
  assert.deepEqual(readFileSync(unit), unitBytes);
  unlinkSync(home);
  renameSync(folder, home);
  const control = request();
  assert.notEqual(control.error?.message, reply.error?.message, "in-place desktop repair-plan");
  pass(`ROW linked home, bridge repair-plan | ${refusal} | remedy: ${reply.error?.remedy} | native calls: none | linked folder: unchanged | in place: no link refusal`);
}

const linkedRoot = mkdtempSync(join(tmpdir(), "dou-linked-"));
try { checkLinkedCommands(linkedHomeFixture(linkedRoot)); }
finally { rmSync(linkedRoot, { recursive: true, force: true }); }

const repairRoot = mkdtempSync(join(tmpdir(), "dou-repair-"));
try { checkLinkedBridgeRepair(linkedHomeFixture(repairRoot)); }
finally { rmSync(repairRoot, { recursive: true, force: true }); }

for (const [op, flag] of [["uninstall", "--dry-run"], ["uninstall", "--yes"], ["stop", "--yes"]] as const) {
  const root = mkdtempSync(join(tmpdir(), "dou-parked-"));
  try {
    const fixture = linkedHomeFixture(root);
    const { home, folder, invoke, calls, unit } = fixture, unitBytes = readFileSync(unit);
    const parked = "service-startup-recovery.json", receipt = "service-unit.json";
    renameSync(home, folder);
    symlinkSync(folder, home);
    renameSync(join(folder, receipt), join(folder, parked));
    const before = folderContents(folder), beforeCalls = calls(), receiptBytes = readFileSync(join(folder, parked));
    const refusal = linkedHomeRefusal(home, invoke([op, flag]), `${op} ${flag}`);
    assert.equal(calls(), beforeCalls, "no native call was recorded");
    assert.deepEqual(folderContents(folder), before);
    assert.equal(readlinkSync(home), folder);
    assert.deepEqual(readFileSync(unit), unitBytes);
    unlinkSync(home);
    renameSync(folder, home);
    const state = op === "stop" ? "stopped" : flag === "--dry-run" ? "would-remove" : "removed";
    if (op === "stop") stoppedInPlace(fixture);
    else {
      const control = invoke([op, flag]);
      assert.equal(control.result?.state, state, control.error?.message);
    }
    assert.equal(existsSync(join(home, parked)), false);
    if (state !== "removed") assert.deepEqual(readFileSync(join(home, receipt)), receiptBytes);
    else assert.equal(existsSync(join(home, receipt)), false);
    assert.equal(existsSync(unit), state !== "removed");
    pass(`ROW parked receipt, ${op === "stop" ? "stop " : ""}${flag} | linked home: ${refusal} | native calls: none | linked folder: unchanged | the same folder in place: ${state} | receipt: ${state === "removed" ? "removed" : "restored"}`);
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

type LostUninstall = "absent" | "empty" | "empty with a changed unit" | "created before the lock" | "with an entry" | "with a foreign lock" | "disable fails" | "disable fails with another file" | "unit changes after the stop" | "intact";

const UNIT_CHANGE = "# changed by hand\n";

function lostUninstallHooks(root: string, fixture: ReturnType<typeof linkedHomeFixture>, pid: number) {
  const { home, unit, env } = fixture;
  const recorder = join(env.PATH!.split(":")[0]!, "systemctl");
  const original = join(dirname(recorder), "systemctl-original", "systemctl");
  mkdirSync(dirname(original));
  renameSync(recorder, original);
  const trace = join(root, "stop-trace");
  writeFileSync(recorder, `#!${process.execPath}
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const verb = args.includes('stop') ? 'stop' : args.includes('disable') ? 'disable' : undefined;
if (verb) appendFileSync(${JSON.stringify(trace)}, JSON.stringify([verb, existsSync(${JSON.stringify(unit)}), existsSync(${JSON.stringify(join(home, "service-unit.json"))}), existsSync(${JSON.stringify(join(fixture.folder, "service-unit.json"))})]) + '\\n');
if (verb === 'disable' && JSON.parse(readFileSync(process.env.DAEMON_UNIT_FIXTURE, 'utf8')).addMarkerOnDisable)
  writeFileSync(${JSON.stringify(join(home, "marker"))}, 'preserve me\\n');
try { execFileSync(${JSON.stringify(original)}, args, { stdio: 'inherit' }); }
catch (error) { process.exit(error.status ?? 1); }
if (verb === 'disable' && JSON.parse(readFileSync(process.env.DAEMON_UNIT_FIXTURE, 'utf8')).changeUnitOnDisable)
  appendFileSync(${JSON.stringify(unit)}, ${JSON.stringify(UNIT_CHANGE)});
if (verb === 'stop' && !existsSync(${JSON.stringify(join(home, "service-unit.json"))})) {
  try { process.kill(${pid}, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  const end = Date.now() + 5000;
  for (;;) {
    let stat;
    try { stat = readFileSync('/proc/${pid}/stat', 'utf8'); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z')) break;
    if (Date.now() >= end) throw new Error('fixture daemon did not exit after stop');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}
`, { mode: 0o700 });
  const preload = join(root, "mkdir-hook.mjs"), fired = join(root, "mkdir-fired");
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const mkdir = fs.mkdirSync;
fs.mkdirSync = (path, options) => {
  if (path === ${JSON.stringify(home)} && !options?.recursive && !fs.existsSync(${JSON.stringify(fired)})) {
    mkdir(path, { mode: 0o755 });
    fs.chmodSync(path, 0o755);
    fs.writeFileSync(${JSON.stringify(fired)}, 'created\\n');
  }
  return mkdir(path, options);
};
syncBuiltinESMExports();
`);
  return { trace, fired, extraEnv: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } };
}

async function lostUninstallTrial(kind: LostUninstall) {
  const root = mkdtempSync(join(tmpdir(), "dou-lost-"));
  try {
    const fixture = linkedHomeFixture(root);
    const { home, folder, env, unit } = fixture;
    const source = readFileSync(unit), argv = recordedSystemdArgv(source.toString("utf8"));
    const daemon = spawn(argv[0]!, argv.slice(1), { env: { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" }, cwd: root, stdio: "ignore" });
    const exited = once(daemon, "close");
    try {
      assert.ok(daemon.pid);
      const context = JSON.parse(readFileSync(fixture.context, "utf8"));
      writeFileSync(fixture.context, JSON.stringify({ ...context, mainPid: daemon.pid, execPid: daemon.pid, execStart: argv, workingDirectory: "" }));
      const paths = daemonPaths(env, env.COTAL_HOME);
      for (let attempt = 0; ; attempt++) {
        assert.ok(attempt < 200 && daemon.exitCode === null, "installed fixture daemon did not become ready");
        try { const reply = await queryDaemon({ paths }); if (reply.ok && reply.result.pid === daemon.pid) break; } catch { /* wait for endpoint */ }
        await delay(25);
      }
      for (let attempt = 0; !readFileSync(join(home, "daemon.log"), "utf8").includes("native ownership owned: verified"); attempt++) {
        assert.ok(attempt < 200 && daemon.exitCode === null, "installed fixture daemon did not verify native ownership");
        await delay(25);
      }
      const hooks = lostUninstallHooks(root, fixture, daemon.pid);
      if (kind !== "intact") renameSync(home, folder);
      return await checkLostUninstall(kind, fixture, hooks, source, daemon, exited);
    } finally { await killAndAwaitExit(daemon, "SIGTERM"); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}

async function checkLostUninstall(kind: LostUninstall, fixture: ReturnType<typeof linkedHomeFixture>, hooks: ReturnType<typeof lostUninstallHooks>,
  source: Buffer, daemon: ReturnType<typeof spawn>, exited: Promise<unknown>) {
  const { home, folder, unit, calls, invoke, invokeWhileReaping } = fixture;
  const intact = kind === "intact";
  const failsAfterStop = kind === "disable fails" || kind === "disable fails with another file" || kind === "unit changes after the stop";
  const initiallyAbsent = kind === "absent" || kind === "created before the lock" || failsAfterStop;
  const receipt = join(home, "service-unit.json"), savedReceipt = intact ? receipt : join(folder, "service-unit.json");
  const receiptBytes = readFileSync(savedReceipt);
  if (!intact && !initiallyAbsent) mkdirSync(home, { mode: 0o700 });
  const empty = kind === "empty" || kind === "empty with a changed unit";
  if (empty) chmodSync(home, 0o755);
  if (kind === "empty with a changed unit") { source = Buffer.concat([source, Buffer.from("# changed by hand\n")]); writeFileSync(unit, source); }
  if (kind === "with an entry") writeFileSync(join(home, "marker"), "preserve me\n");
  const foreign = kind === "with a foreign lock" ? acquireLock(join(home, "service-repair.lock")) : undefined;
  try {
    const before = initiallyAbsent ? undefined : folderContents(home);
    const beforeDry = calls().length;
    const dry = invoke(["uninstall", "--dry-run"]);
    assert.doesNotMatch(calls().slice(beforeDry), /"operation":"(?:stop|disable|daemon-reload)"/);
    assert.deepEqual(readFileSync(unit), source);
    assert.deepEqual(readFileSync(savedReceipt), receiptBytes);
    assert.deepEqual(existsSync(home) ? folderContents(home) : undefined, before);
    // A repair lock held by another live process is refused before the home is read.
    const refused = { code: "CONFLICT", message: foreign ? "the daemon service has an unfinished repair; run `cotal daemon status` to finish it"
      : kind === "empty" ? "The daemon folder is empty. Nothing was removed." : "the surviving daemon source does not match this installation's protected unit; nothing was changed" };
    const remedy = kind === "empty" ? "Run `cotal daemon install` to rebuild the local state. If it succeeds, run `cotal daemon uninstall` again." : undefined;
    const outcome = (reply: ServiceReply) => reply.error ? `${reply.error.code}: ${reply.error.message}` : reply.result?.state;
    const refusal = `${refused.code}: ${refused.message}`;
    assert.equal(outcome(dry), initiallyAbsent || intact ? "would-remove" : refusal);
    assert.equal(dry.error?.remedy, remedy);
    if (failsAfterStop) return await checkLostUninstallRetry(fixture, hooks, source, receiptBytes, exited, kind);
    const race = kind === "created before the lock", beforeReal = calls().length;
    const real = await invokeWhileReaping(["uninstall", "--yes"], race ? hooks.extraEnv : undefined);
    if (kind === "absent" || intact) {
      assert.equal(outcome(real), "removed");
      const expected = intact ? ["stop", "disable"] : ["stop", "stop", "disable"];
      const trace = readFileSync(hooks.trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as unknown);
      assert.deepEqual(trace, expected.map(verb => [verb, true, intact, !intact]));
      assert.ok(!existsSync(unit) && !existsSync(receipt));
      if (!intact) {
        assert.equal(lstatSync(home).mode & 0o777, 0o700);
        assert.deepEqual(readdirSync(home), ["daemon.lock"]);
        assert.deepEqual(readFileSync(savedReceipt), receiptBytes);
      } else {
        assert.equal(lstatSync(home).mode & 0o777, 0o700);
        assert.deepEqual(readdirSync(home).sort(), before!.map(entry => entry.name).filter(name => name && !name.includes("/") && name !== "service-unit.json").sort());
      }
      await exited;
      return expected.join(", ");
    }
    const expectedReal = race ? `CONFLICT: ${home} changed after it was read; nothing was changed` : refusal;
    assert.equal(outcome(real), expectedReal);
    assert.equal(real.error?.remedy, remedy);
    assert.doesNotMatch(calls().slice(beforeReal), /"operation":"(?:stop|disable|daemon-reload)"/);
    assert.ok(!existsSync(hooks.trace) && daemon.exitCode === null && daemon.signalCode === null);
    assert.deepEqual(readFileSync(unit), source);
    assert.deepEqual(readFileSync(savedReceipt), receiptBytes);
    assert.equal(existsSync(receipt), false);
    if (race) {
      assert.equal(readFileSync(hooks.fired, "utf8"), "created\n");
      assert.equal(lstatSync(home).mode & 0o777, 0o755);
      assert.deepEqual(readdirSync(home), []);
      return `dry run: ${outcome(dry)} | real: ${outcome(real)} | native writes: none | home: 0755 empty | unit and saved receipt: unchanged`;
    }
    assert.deepEqual(folderContents(home), before);
    const entries = empty ? "0755 empty" : kind === "with an entry" ? "0700 marker" : "0700 service-repair.lock";
    const row = `dry run and real: ${outcome(real)}${empty ? ` | remedy: ${real.error?.remedy ?? "none"}` : ""} | native writes: none | home: ${entries} | unit and saved receipt: unchanged`;
    if (kind !== "empty") return row;
    // The remedy, followed on the same folder while the daemon still runs. This fixture moved the old home aside. A deleted one
    // leaves the daemon's lock file without a name, and only then does the daemon make it again.
    unlinkSync(join(folder, "daemon.lock"));
    const installed = invoke(["install"]);
    assert.equal(installed.result?.state, "installed", installed.error?.message);
    assert.ok(existsSync(receipt) && daemon.exitCode === null && daemon.signalCode === null, "the install restored the record and left the daemon running");
    const removed = await invokeWhileReaping(["uninstall", "--yes"]);
    assert.equal(removed.result?.state, "removed", removed.error?.message);
    assert.ok(!existsSync(unit) && !existsSync(receipt));
    await exited;
    return `${row} | after following remedy: ${installed.result.state}, ${removed.result.state}`;
  } finally { foreign?.release(); }
}

async function checkLostUninstallRetry(fixture: ReturnType<typeof linkedHomeFixture>, hooks: ReturnType<typeof lostUninstallHooks>,
  source: Buffer, receiptBytes: Buffer, exited: Promise<unknown>, kind: LostUninstall) {
  const { home, folder, unit, context, invoke, invokeWhileReaping } = fixture;
  const anotherFile = kind === "disable fails with another file", unitChanges = kind === "unit changes after the stop";
  const unitLeft = unitChanges ? Buffer.concat([source, Buffer.from(UNIT_CHANGE)]) : source;
  const savedReceipt = join(folder, "service-unit.json"), receipt = join(home, "service-unit.json");
  const native = readFileSync(context, "utf8");
  writeFileSync(context, JSON.stringify({ ...JSON.parse(native), failDisable: !unitChanges, addMarkerOnDisable: anotherFile, changeUnitOnDisable: unitChanges }));
  const real = await invokeWhileReaping(["uninstall", "--yes"]);
  assert.equal(real.error?.code, "OPERATION_UNKNOWN");
  assert.equal(real.error?.message, unitChanges ? "the service was stopped, but its installation could not be verified again; uninstall did not continue and the unit file was kept"
    : "the native disable request did not confirm completion; its exact user-unit state must be inspected before reconciliation");
  const advice = unitChanges ? "inspect `cotal daemon status` and the native service for that daemon, then retry the original uninstall command only if removal is still needed"
    : `check the service with \`systemctl --user status ${basename(unit)}\``;
  assert.equal(real.error?.remedy, `${advice}. Uninstall left ${home} in place and may refuse it on another try`);
  const trace = () => readFileSync(hooks.trace, "utf8").trim().split("\n").map(line => JSON.parse(line) as unknown);
  const expected = [["stop", true, false, true], ["stop", true, false, true], ["disable", true, false, true]];
  assert.deepEqual(trace(), expected);
  await exited;
  assert.deepEqual(readFileSync(unit), unitLeft);
  assert.deepEqual(readFileSync(savedReceipt), receiptBytes);
  assert.equal(existsSync(receipt), false);
  assert.equal(lstatSync(home).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(home).sort(), anotherFile ? ["daemon.lock", "marker"] : ["daemon.lock"]);
  assert.equal(readFileSync(join(home, "daemon.lock"), "utf8"), "");
  // The folder this uninstall made is now one that was there before, so another try refuses it and changes nothing.
  const left = folderContents(home), again = invoke(["uninstall", "--yes"]);
  const refusal = `${again.error?.code}: ${again.error?.message}`;
  assert.equal(refusal, "CONFLICT: the surviving daemon source does not match this installation's protected unit; nothing was changed");
  assert.deepEqual(trace(), expected);
  assert.deepEqual(folderContents(home), left);
  assert.deepEqual(readFileSync(unit), unitLeft);
  assert.deepEqual(readFileSync(savedReceipt), receiptBytes);
  if (anotherFile) assert.equal(readFileSync(join(home, "marker"), "utf8"), "preserve me\n");
  return `dry run: would-remove | real: ${real.error.code}: ${real.error.message} | remedy: ${real.error.remedy} | native: stop, stop, disable | home: 0700 daemon.lock${anotherFile ? " and marker" : ""} | ${unitChanges ? "unit: kept with the change | saved receipt: unchanged" : "unit and saved receipt: unchanged"} | another try: ${refusal}`;
}

const recoveredStops = await lostUninstallTrial("absent");
const intactStops = await lostUninstallTrial("intact");
pass(`ROW lost home absent | dry run: would-remove | real: removed | native: ${recoveredStops} | home: 0700 daemon.lock | unit and receipt: absent | intact control: would-remove, removed, ${intactStops}`);
for (const kind of ["empty", "empty with a changed unit", "created before the lock", "with an entry", "with a foreign lock", "disable fails", "disable fails with another file", "unit changes after the stop"] as const)
  pass(`ROW lost home ${kind} | ${await lostUninstallTrial(kind)}`);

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

type Mode = "owned" | "native-stop" | "stopped" | "foreground" | "changed-source" | "foreign-receipt" | "native-refusal" | "busy-endpoint" | "busy-once" | "closed-commit";
for (const mode of ["owned", "native-stop", "stopped", "foreground", "changed-source", "foreign-receipt", "native-refusal", "busy-endpoint", "busy-once", "closed-commit"] as const satisfies readonly Mode[]) {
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
      assert.ok(i < 1200 && daemon.exitCode === null, "shipped daemon ready");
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
    if (mode === "closed-commit") {
      const preload = join(root, "closed-commit.mjs");
      writeFileSync(preload, `import net from 'node:net';
const write = net.Socket.prototype.write;
net.Socket.prototype.write = function (data, ...rest) {
  if (!String(data).includes('"commit":true')) return write.call(this, data, ...rest);
  setTimeout(() => process.kill(${pid}, 'SIGTERM'), 300);
  this.destroy(Object.assign(new Error('write ENOTCONN'), { code: 'ENOTCONN', syscall: 'write' }));
  return false;
};\n`);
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
    if (mode === "owned" || mode === "native-stop" || mode === "stopped" || mode === "busy-once" || mode === "closed-commit") {
      assert.equal(code, 0, output);
      if (mode === "owned") assert.match(readFileSync(daemonLog, "utf8"), /native ownership owned: verified/, "uninstall verifies ownership while holding the repair lock");
      let answering = false;
      try { answering = (await queryDaemon({ paths })).ok; }
      catch (error) { assert.equal((error as { code?: string }).code, "NOT_RUNNING"); }
      assert.equal(answering, false, "owned uninstall must not report removed while the original shipped daemon still answers");
      assert.ok(daemon.exitCode !== null || daemon.signalCode !== null, "the exact owned process exited before removed was reported");
      assert.ok(!existsSync(unitPath) && !existsSync(receiptFile), "source and receipt removed after shutdown");
      pass(mode === "stopped" ? "PASS installed stopped daemon uninstalls under lifetime exclusion" : mode === "closed-commit" ? "PASS a connection the service closed before the commit does not make the removal unknown" : "PASS shipped native-entry uninstall confirms endpoint and exact process absence despite supervisor child-lifetime gap");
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
