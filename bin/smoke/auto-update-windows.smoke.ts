import "../../implementations/cli/smoke/update-isolation.js";
import strictAssert from "node:assert/strict";
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
import { windowsBootDisposition, readWindowsUpdatePause, clearWindowsUpdateAfterManualSuccess, isInterruptedUpdate, windowsUpdateManuallyCleared, UPDATE_HOUR_MS, WINDOWS_INTERRUPTED_UPDATE, readAutomaticUpdateNotice, writeUpdateRecovery } from "@cotal-ai/workspace";
import { automaticUpdates } from "../daemon/auto-update.js";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { handoffAttemptResult, windowsUpdaterExitResult } from "../daemon/update-handoff-attempt.js";
import { cleanWindowsUpdate, renderAutomaticUpdateTask, renderWindowsUpdateTask, windowsAutomaticPrefix, windowsInstalledEntry } from "../daemon/update-windows.js";
import { confirmWindowsActivation, readWindowsActivation, saveWindowsActivation } from "../daemon/update-windows-result.js";
import { installedGenerationVersion } from "../daemon/generation.js";
import { WINDOWS_SERVICE_START_WAIT_MS, WINDOWS_TASK_NO_LIMIT, windowsServiceStartWait } from "../daemon/update-handoff-limit.js";
import { daemonServeArgv } from "../daemon/install.js";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const home = mkdtempSync(join(tmpdir(), "windows-auto-state-"));
process.env.COTAL_HOME = home;

/** Damaged and left records in a home of their own: none holds the service up, none is lost, and a helper that still runs keeps its own. */
function damagedRecords(): void {
  const before = process.env.COTAL_HOME, dir = mkdtempSync(join(home, "damaged-")), nonce = "c".repeat(32), cut = '{"v":1,"nonce":"';
  const receipt = "update-windows.json", activation = "update-windows-activation.json", pause = "update-windows-paused.json", clear = "update-windows-clear.json", attempt = "update-attempt.json";
  const write = (name: string, text: string): void => writeFileSync(join(dir, name), text, { mode: 0o600 });
  const read = (name: string): string => readFileSync(join(dir, name), "utf8");
  const aside = (name: string): string[] => readdirSync(dir).filter(file => file.startsWith(`${name}.corrupt.`));
  const pending = JSON.stringify({ v: 1, nonce, source: "1.0.0", target: "1.0.0", activation: "pending", observedAt: 1 });
  process.env.COTAL_HOME = dir;
  try {
    const due = JSON.stringify({ version: "2.0.0", failures: 1, result: "updating to 2.0.0", next: 0 });
    for (const [name, text] of [[receipt, cut], [receipt, "{}"], [receipt, "x".repeat(70_000)], [activation, cut], [activation, "null"], [pause, cut], [pause, `{"v":1,"nonce":"${nonce}"}`]] as const) {
      write(attempt, due); write(name, text);
      assert.equal(cleanWindowsUpdate(), "absent", `${name} doesn't stop a start`);
      const [kept, ...more] = aside(name), after = JSON.parse(read(attempt));
      assert.ok(kept && !more.length && !existsSync(join(dir, name)), `${name} is moved aside once`);
      assert.equal(read(kept), text, "its bytes stay");
      assert.deepEqual([after.version, after.failures, after.result], ["2.0.0", 1, `A damaged record of the last automatic update was moved aside, to ${kept}.`]);
      assert.ok(after.next > Date.now() + UPDATE_HOUR_MS - 120_000 && after.next <= Date.now() + UPDATE_HOUR_MS, "the next automatic update is an hour away, not never");
      rmSync(join(dir, kept));
    }

    const gate = `cotal-update-${nonce}.gate`; write(gate, "");
    const helper = openSync(join(dir, gate), "r+");
    try {
      assert.ok(lockExclusiveNb(helper));
      for (const name of [receipt, activation, pause]) {
        write(name, cut);
        assert.equal(cleanWindowsUpdate(), "pending");
        assert.deepEqual([read(name), aside(name)], [cut, []], `${name} stays while a helper runs`);
        rmSync(join(dir, name));
      }
      write(pause, JSON.stringify({ v: 1, nonce, bootId: 1 })); write(activation, pending);
      assert.equal(cleanWindowsUpdate(), "pending");
      assert.deepEqual([readWindowsUpdatePause()?.nonce, readWindowsActivation()?.activation], [nonce, "pending"], "what a running helper left open stays open");
    } finally { closeSync(helper); }
    assert.equal(cleanWindowsUpdate(), "absent");
    assert.deepEqual([readWindowsUpdatePause(), readWindowsActivation()?.activation, readWindowsActivation()?.target], [undefined, "interrupted", installedGenerationVersion()], "without a receipt and a helper, both end");

    write(receipt, cut); write(".update-closure.lock", JSON.stringify({ pid: process.ppid, nonce: "another command" }));
    assert.deepEqual([cleanWindowsUpdate(), read(receipt), aside(receipt)], ["pending", cut, []], "nothing is moved while another command changes the installation, and the start doesn't wait for it");
    rmSync(join(dir, ".update-closure.lock")); rmSync(join(dir, receipt));

    write(activation, cut);
    assert.doesNotThrow(() => confirmWindowsActivation("1.0.0"), "a service that is up stays up");
    assert.equal(read(activation), cut);

    write(receipt, cut); write(pause, JSON.stringify({ v: 1, nonce, bootId: 1 })); write(clear, cut);
    clearWindowsUpdateAfterManualSuccess();
    assert.deepEqual([read(receipt), readWindowsUpdatePause(), aside(clear).length], [cut, undefined, 1], "a manual update that worked ends the pause and doesn't fail on a damaged record");

    if (process.platform !== "win32") {
      writeFileSync(join(dir, receipt), cut); chmodSync(join(dir, receipt), 0o644);
      assert.throws(() => cleanWindowsUpdate(), /not owned and private/);
      assert.deepEqual([read(receipt), aside(receipt)], [cut, []], "a file that can't be read isn't taken for a damaged one");
    }
  } finally { if (before === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = before; }
}

/** What a killed updater left half done: on Windows the service settles it with its next automatic update, also after two failures. */
async function leftRecovery(): Promise<void> {
  const before = { home: process.env.COTAL_HOME, config: process.env.XDG_CONFIG_HOME };
  const dir = mkdtempSync(join(home, "left-")), config = join(dir, "config"), snapshot = join(config, "cotal", ".update-snapshot-left"), record = join(dir, "update-recovery.json");
  mkdirSync(snapshot, { recursive: true, mode: 0o700 });
  process.env.COTAL_HOME = dir; process.env.XDG_CONFIG_HOME = config;
  const windows = process.platform === "win32", attempt = (): { failures: number; result: string } => JSON.parse(readFileSync(join(dir, "update-attempt.json"), "utf8"));
  const due = (): void => writeFileSync(join(dir, "update-attempt.json"), JSON.stringify({ version: "2.0.0", failures: 2, result: "Windows automatic updater was interrupted; retrying automatically", next: 0 }), { mode: 0o600 });
  const left = (phase: "replacing" | "paused"): void => writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "1.0.0", phase, reason: "global replacement in progress", owner: { pid: 2147483647, start: "1", nonce: "gone" }, snapshot });
  writeFileSync(join(dir, "update-check.json"), JSON.stringify({ v: 1, latest: "2.0.0", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() - 2 * UPDATE_HOUR_MS }), { mode: 0o600 });
  due(); left("replacing");
  // The updater also leaves the note that its service was not activated. What the next update does comes before it.
  saveWindowsActivation({ v: 1, nonce: "0".repeat(32), source: "1.0.0", target: "2.0.0", activation: "interrupted", observedAt: Date.now() });
  let prepared = 0;
  mock.timers.enable({ apis: ["setInterval"] });
  const updater = automaticUpdates({ version: "1.0.0", eligible: () => true, prepare: async () => { prepared++; }, abort: async () => {}, report: () => {} });
  try {
    const open = updater.status();
    assert.equal(open.automatic, windows);
    assert.match(open.lastResult, windows ? /^The last update was interrupted\. The next automatic update first puts the previous version back\.$/ : /^automatic updates paused: .*restore the interrupted update/);
    if (windows) {
      const bytes = readFileSync(record, "utf8");
      mock.timers.tick(30_000);
      for (const end = Date.now() + 60_000; Date.now() < end && !/handoff refused/.test(attempt().result);) await delay(50);
      // This checkout is no installation with a service, so the hand-off itself is refused. That it was tried is what counts here.
      assert.match(attempt().result, /^Windows automatic update handoff refused: /);
      assert.deepEqual([prepared, attempt().failures, readFileSync(record, "utf8")], [1, 2, bytes]);
    }
    left("paused");
    assert.equal(updater.status().automatic, false, "a restore that failed waits for a person");
    due(); writeFileSync(record, "{", { mode: 0o600 });
    const tried = prepared;
    assert.equal(updater.status().automatic, false);
    mock.timers.tick(30_000); await delay(500);
    assert.deepEqual([prepared, attempt().failures, readFileSync(record, "utf8")], [tried, 2, "{"], "a record that can't be read isn't settled");
  } finally {
    await updater.close(); mock.timers.reset();
    for (const [name, value] of [["COTAL_HOME", before.home], ["XDG_CONFIG_HOME", before.config]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

async function registrySelection({ desktop, packageRoot, updaterRoot, path, version, node, windows = true }: {
  desktop: boolean; packageRoot: string; updaterRoot: string; path?: string; version?: string; node: string; windows?: boolean;
}) {
  const settings = mkdtempSync(join(home, "registry-"));
  const empty = join(settings, "empty-path");
  mkdirSync(empty);
  writeFileSync(join(settings, "update-attempt.json"), '{"failures":0,"result":"due","next":0}\n', { mode: 0o600 });
  const source = `
    import { readFileSync, realpathSync } from 'node:fs';
    import { join } from 'node:path';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    for (const key of Object.keys(process.env)) if (/^(?:path|pathext)$/i.test(key)) delete process.env[key];
    process.env.PATH = ${JSON.stringify(path ?? empty)};
    process.env.PATHEXT = '.COM;.EXE;.BAT;.CMD';
    const { automaticUpdates } = await import(${JSON.stringify(pathToFileURL(join(updaterRoot, "dist/daemon/auto-update.js")).href)});
    const entry = realpathSync.native(${JSON.stringify(join(packageRoot, "dist/cotal.js"))});
    Object.defineProperty(globalThis, Symbol.for('cotal.execution.identity'), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
    Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(node)} });
    ${windows ? "Object.defineProperty(process, 'platform', { value: 'win32' });" : ""}
    const reports = [];
    const read = name => JSON.parse(readFileSync(join(process.env.COTAL_HOME, name), 'utf8'));
    mock.timers.enable({ apis: ['setInterval'] });
    const updater = automaticUpdates({ version: '1.0.0', eligible: () => true, prepare: async () => { throw new Error('unexpected update'); }, abort: async () => {}, report: line => reports.push(line) });
    try {
      mock.timers.tick(30_000);
      const deadline = Date.now() + 60_000;
      while (read('update-attempt.json').next === 0 && reports.length === 0 && Date.now() < deadline) await delay(25);
      const attempt = read('update-attempt.json');
      const cached = read('update-check.json');
      const status = await updater.check();
      console.log(JSON.stringify({ attempt, cached, status, reports }));
    } finally { await updater.close(); mock.timers.reset(); }
  `;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: settings, DO_NOT_TRACK: "1", npm_config_registry: "http://127.0.0.1:1" };
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: settings, env, timeout: 90_000, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
  assert.equal(code, 0, `registry fixture (desktop=${desktop}, registry version=${version ?? "none"}, signal=${signal ?? "none"}): ${err || out}`);
  const { attempt, cached, status, reports } = JSON.parse(out);
  assert.deepEqual(reports, []);
  assert.equal(status.channel, desktop ? "desktop" : "npm");
  assert.ok(attempt.next > Date.now(), "the scheduled pass advances its next attempt");
  assert.ok(cached.attemptedAt > 0);
  assert.equal(cached.latest, version);
  assert.equal(status.latest, version);
  if (version) assert.equal(cached.error, undefined);
  else assert.match(cached.error, /cannot run "npm": not found on PATH/);
  if (desktop) {
    assert.equal(status.automatic, false);
    assert.equal(status.lastResult, "Cotal Desktop updates this service");
    assert.ok(attempt.next > Date.now() + 23 * 3600_000);
  } else if (!version) {
    assert.equal(attempt.result, cached.error);
    assert.equal(status.lastResult, cached.error);
  }
}

function registryNode(root: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const node = join(bin, process.platform === "win32" ? "node.exe" : "node");
  if (process.platform === "win32") copyFileSync(process.execPath, node);
  else symlinkSync(process.execPath, node);
  return node;
}

function writeRegistryNpm(root: string, version: string) {
  mkdirSync(join(root, "bin"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"name":"npm","bin":{"npm":"bin/npm-cli.js"},"engines":{"node":">=22"}}');
  writeFileSync(join(root, "bin/npm-cli.js"), `if (process.argv.slice(2, 5).join(" ") !== "view cotal-ai@latest version") process.exit(1); console.log(JSON.stringify(${JSON.stringify(version)}));\n`);
}

/** Use direct package junctions so an absolute target does not depend on resolving a nested pnpm link through the relocated node_modules. */
function linkRuntimePackages(source: string, target: string): void {
  if (process.platform !== "win32") { symlinkSync(source, target, "dir"); return; }
  mkdirSync(target);
  const linkPackage = (name: string) => {
    const installed = join(source, name);
    if (existsSync(join(installed, "package.json"))) symlinkSync(realpathSync.native(installed), join(target, name), "junction");
  };
  for (const name of readdirSync(source).filter(name => !name.startsWith("."))) {
    if (!name.startsWith("@")) { linkPackage(name); continue; }
    mkdirSync(join(target, name));
    for (const pkg of readdirSync(join(source, name))) linkPackage(join(name, pkg));
  }
}

try {
  const refusalHome = mkdtempSync(join(home, "runner-refusal-"));
  const refusal = { version: "2.0.0", failures: 1, next: Date.now() + 60_000,
    checkRefusal: "config folder protection stopped the update (PERMISSION_DENIED); see update-attempt.log" };
  const attemptFile = join(refusalHome, "update-attempt.json");
  writeFileSync(attemptFile, JSON.stringify(windowsUpdaterExitResult(refusal, 1)), { mode: 0o600 });
  const notice = readAutomaticUpdateNotice("1.0.0", "2.0.0", true, refusalHome);
  assert.ok(notice?.state === "check");
  assert.equal(notice.check, "config folder protection");
  assert.equal(notice.code, "PERMISSION_DENIED");
  writeFileSync(attemptFile, JSON.stringify(handoffAttemptResult(refusal, "automatic updates disabled before Windows handoff", false)), { mode: 0o600 });
  assert.equal(readAutomaticUpdateNotice("1.0.0", "2.0.0", true, refusalHome), undefined);
  assert.equal(windowsBootDisposition(8, 8), "same");
  assert.equal(windowsBootDisposition(8, 9), "later");
  for (const pair of [[9, 8], [-1, 1], [1, 0x100000000], [1, NaN]]) assert.throws(() => windowsBootDisposition(pair[0]!, pair[1]!));
  const originalNow = Date.now;
  try { Date.now = () => -999999; assert.equal(windowsBootDisposition(8, 8), "same"); Date.now = () => 9999999999999; assert.equal(windowsBootDisposition(8, 8), "same"); }
  finally { Date.now = originalNow; }
  const nonce = "a".repeat(32);
  writeFileSync(join(home, "update-windows.json"), JSON.stringify({ nonce }), { mode: 0o600 });
  writeFileSync(join(home, "update-windows-paused.json"), JSON.stringify({ v: 1, nonce, bootId: 8 }), { mode: 0o600 });
  assert.equal(readWindowsUpdatePause()?.nonce, nonce);
  assert.equal(windowsUpdateManuallyCleared(nonce), false);
  assert.doesNotMatch(WINDOWS_INTERRUPTED_UPDATE, /restart|cotal|`/i, "the pause ends by itself, so nobody is told to do anything");
  for (const said of [WINDOWS_INTERRUPTED_UPDATE, "The last automatic update was interrupted. Restart the computer or run `cotal update` to clear it."])
    assert.ok(isInterruptedUpdate(said), "a pause is recognized, whichever version recorded it");
  clearWindowsUpdateAfterManualSuccess();
  assert.equal(readWindowsUpdatePause(), undefined);
  assert.equal(windowsUpdateManuallyCleared(nonce), true);
  writeFileSync(join(home, "update-windows-paused.json"), JSON.stringify({ v: 1, nonce: "b".repeat(32), bootId: 8 }), { mode: 0o600 });
  assert.equal(readWindowsUpdatePause()?.nonce, "b".repeat(32), "previous manual completion cannot clear a later attempt");
  writeFileSync(join(home, "update-windows-clear.json"), "{}", { mode: 0o600 });
  assert.throws(() => readWindowsUpdatePause(), /invalid.*clearance/);
  damagedRecords();
  await leftRecovery();
  const bytes = renderAutomaticUpdateTask("S-1-5-21-123", ["C:\\node.exe", "C:\\entry with & space.js", nonce, "C:\\private"], "C:\\private");
  assert.equal(bytes[0], 0xff); assert.equal(bytes[1], 0xfe);
  const xml = bytes.subarray(2).toString("utf16le");
  assert.match(xml, /<Triggers\/>/); assert.match(xml, /<RunLevel>LeastPrivilege/); assert.match(xml, /<LogonType>InteractiveToken/);
  assert.doesNotMatch(xml, /RestartOnFailure|LogonTrigger|Repetition|LocalSystem/);
  assert.match(xml, /entry with &amp; space/);
  assert.match(xml, /<AllowStartOnDemand>true/);
  assert.match(xml, /<ExecutionTimeLimit>PT30M<\/ExecutionTimeLimit>/, "the automatic update's task is bounded by the hand-off limit");
  // The Manager's task keeps no execution limit, byte for byte the task it registered before limits existed.
  const managerArgv = ["C:\\node.exe", "C:\\manager start.js", "C:\\private\\manager.json", "cotal-manager-unit"];
  const manager = renderWindowsUpdateTask("S-1-5-21-123", managerArgv, "C:\\private", WINDOWS_TASK_NO_LIMIT);
  const managerBefore = '<?xml version="1.0" encoding="UTF-16"?><Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><RegistrationInfo><Description>Cotal one-shot automatic update</Description></RegistrationInfo><Triggers/><Principals><Principal id="Author"><UserId>S-1-5-21-123</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><AllowStartOnDemand>true</AllowStartOnDemand></Settings><Actions Context="Author"><Exec><Command>C:\\node.exe</Command><Arguments>&quot;C:\\manager start.js&quot; C:\\private\\manager.json cotal-manager-unit</Arguments><WorkingDirectory>C:\\private</WorkingDirectory></Exec></Actions></Task>';
  assert.ok(manager.equals(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(managerBefore, "utf16le")])), "the Manager's task bytes, and so its launch digest, are unchanged");
  assert.throws(() => renderWindowsUpdateTask("S-1-5-21-123", managerArgv, "C:\\private", "P3D"), /execution limit/);
  assert.throws(() => renderAutomaticUpdateTask("bad", ["C:\\node.exe", "entry", nonce, home], "C:\\private"));
  assert.throws(() => renderAutomaticUpdateTask("S-1-5-21-123", ["relative", "entry", nonce, home], "C:\\private"));
  assert.throws(() => renderAutomaticUpdateTask("S-1-5-21-123", ["C:\\node.exe", "x".repeat(40000), nonce, "C:\\private"], "C:\\private"));
  const custodySource = readFileSync(new URL("../daemon/update-windows.ts", import.meta.url), "utf8");
  const gateSource = custodySource.slice(custodySource.indexOf("function gate("), custodySource.indexOf("function assertSource("));
  assert.match(gateSource, /openSync\(path, constants\.O_RDWR \| constants\.O_CREAT, 0o600\)/);
  assert.doesNotMatch(gateSource, /openPrivateAppend|O_APPEND|O_WRONLY/);
  assert.ok(gateSource.indexOf("protect(path)") < gateSource.indexOf("lockExclusiveNb(fd)"));
  const runner = readFileSync(new URL("../daemon/update-windows-runner.ts", import.meta.url), "utf8");
  assert.match(runner, /writeSecretFile\(logPath, ""\)/);
  assert.doesNotMatch(runner, /ftruncateSync|openPrivateAppend/);
  assert.ok(runner.indexOf('writeSecretFile(logPath, "")') < runner.indexOf("native.launch("));
  assert.ok(runner.indexOf("native.drain(WINDOWS_HELPER_DRAIN_MS)") < runner.indexOf("done = true;", runner.indexOf("native.launch(")));
  assert.match(runner, /if \(drained\) custody.complete\(done\)/);
  assert.doesNotMatch(runner, /OpenJobObject|DuplicateHandle|named-job/);
  assert.match(runner, /captureWindowsAutomaticActivation/);
  assert.ok(runner.indexOf("custody.complete(true)") < runner.indexOf("await activation.activate()"));
  assert.ok(runner.indexOf("native.drain(WINDOWS_HELPER_DRAIN_MS)") < runner.indexOf("await activation.activate()"));
  assert.match(runner, /await activation\.activate\(\);[^;]*?try \{ await activation\.startNext\(custody\.receipt\.deadline\); \}\s*catch \(error\) \{ appendFileSync\(logPath,/, "a start that fails is noted in the log and never fails the finished update");
  assert.equal(windowsServiceStartWait(undefined), WINDOWS_SERVICE_START_WAIT_MS, "a receipt without a deadline keeps the full wait");
  assert.equal(windowsServiceStartWait(1_000_000, 0), WINDOWS_SERVICE_START_WAIT_MS);
  assert.equal(windowsServiceStartWait(50_000, 0), 20_000, "the wait ends half a minute before the helper's own deadline");
  assert.equal(windowsServiceStartWait(10_000, 0), 0);
  const activation = readFileSync(new URL("../daemon/update-windows-activation.ts", import.meta.url), "utf8");
  assert.match(activation, /activation: "pending"/);
  assert.match(activation, /activation: target === source \? "not-needed" : "deferred"/);
  assert.doesNotMatch(activation, /restartInstalled|daemon-stop|task\.(pause|resume|start|startEnabled)\(/);
  assert.match(custodySource, /if \(boot === "same" && ownerAlive\(r\)\) return "pending"/);
  assert.match(runner, /if \(done\) \{[\s\S]*?\} else failed\(error\)/);
  const prefix = join(home, "owned-prefix"), packageRoot = join(prefix, "node_modules", "cotal-ai"), entry = join(packageRoot, "dist", "cotal.js");
  mkdirSync(join(packageRoot, "dist"), { recursive: true });
  writeFileSync(entry, "// fixture entry\n");
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "dist/cotal.js" } }));
  assert.equal(windowsAutomaticPrefix(entry), realpathSync(prefix));
  const keptIn = (generation: string) => {
    const kept = join(prefix, ".cotal-generations", generation, "cotal-ai", "dist", "cotal.js");
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, "// fixture entry\n");
    return kept;
  };
  assert.equal(windowsInstalledEntry(entry), entry, "npm's own package is the installation");
  assert.equal(windowsAutomaticPrefix(windowsInstalledEntry(keptIn("a".repeat(32)))), realpathSync(prefix), "a version beside npm's package updates the same npm folder");
  const unfinished = keptIn(".installing-abcdef");
  assert.equal(windowsInstalledEntry(unfinished), unfinished, "a folder that is no finished version does not name npm's package");
  for (const source of [runner, custodySource]) assert.match(source, /windowsInstalledEntry\(fileURLToPath\(new URL\("\.\.\/cotal\.js", import\.meta\.url\)\)\)/);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "foreign", bin: { cotal: "dist/cotal.js" } }));
  assert.throws(() => windowsAutomaticPrefix(entry), /cannot identify/);
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "dist/other.js" } }));
  writeFileSync(join(packageRoot, "dist", "other.js"), "");
  assert.throws(() => windowsAutomaticPrefix(entry), /cannot identify/);
  assert.match(runner, /key.toLowerCase\(\) === "npm_config_prefix"/);
  assert.match(runner, /destination differs from its owned installation/);
  const helperEntry = join(packageRoot, "dist", "daemon", "update-windows-runner.js");
  mkdirSync(join(packageRoot, "dist", "daemon"), { recursive: true });
  writeFileSync(helperEntry, "// fixture helper\n");
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "dist/cotal.js" } }));
  const savedArgv1 = process.argv[1], savedExecArgv = process.execArgv;
  try {
    process.execArgv = [];
    process.argv[1] = helperEntry;
    assert.throws(() => daemonServeArgv(undefined), /refusing to re-exec this process as `cotal`/);
    process.argv[1] = entry;
    if (process.platform === "win32") writeFileSync(join(packageRoot, "dist", "daemon-native.js"), "// fixture native entry\n");
    assert.deepEqual(daemonServeArgv(undefined).slice(-3), [entry, "daemon", "serve"]);
  } finally {
    process.argv[1] = savedArgv1!;
    process.execArgv = savedExecArgv;
  }
  assert.ok(runner.indexOf("admitWindowsUpdate(") < runner.indexOf("process.argv[1] ="));
  assert.ok(runner.indexOf("process.argv[1] =") > 0 && runner.indexOf("process.argv[1] =") < runner.indexOf("captureWindowsAutomaticActivation("));
  assert.match(runner, /if \(!launched\) drained = true;/);
  const installSource = readFileSync(new URL("../daemon/install.ts", import.meta.url), "utf8");
  assert.match(installSource, /startGate = openSync\(unitReceiptFile\(paths\), constants\.O_RDWR\)/);
  assert.match(installSource, /lockExclusiveNb\(startGate\)/);
  const lifetimeSource = readFileSync(new URL("../daemon/lifetime.ts", import.meta.url), "utf8");
  assert.match(lifetimeSource, /pin = win32ProcessBinding\(\)\.pinProcess\(pid\)/);
  assert.match(lifetimeSource, /pin\.exited\(\)/);
  assert.match(custodySource, /pin = win32ProcessBinding\(\)\.pinProcess\(r\.owner\.pid\)/);
  assert.match(custodySource, /!pin\.exited\(\)/);
  const desktopRoot = join(home, "desktop-app", "runtime"), desktopEntry = join(desktopRoot, "dist", "cotal.js"), desktopHome = join(home, "desktop-cotal-home"), fakeSysRoot = join(home, "fake-windows");
  mkdirSync(join(desktopRoot, "dist"), { recursive: true });
  mkdirSync(desktopHome, { recursive: true, mode: 0o700 });
  mkdirSync(join(fakeSysRoot, "System32"), { recursive: true });
  const schtasksLog = join(home, "schtasks.log");
  const fakeTaskTool = join(fakeSysRoot, "System32", "schtasks.exe");
  const taskToolControl = join(home, "schtasks-control.log");
  const taskToolProbe = join(home, "schtasks-probe.log");
  writeFileSync(fakeTaskTool, "fixture: intercepted before execution\n");
  cpSync(fileURLToPath(new URL("../dist", import.meta.url)), join(desktopRoot, "dist"), { recursive: true });
  const sourceModules = fileURLToPath(new URL("../node_modules", import.meta.url));
  const desktopModules = join(desktopRoot, "node_modules");
  const corePath = join(desktopModules, "@cotal-ai", "core");
  linkRuntimePackages(sourceModules, desktopModules);
  writeFileSync(join(desktopRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }));
  writeFileSync(join(desktopRoot, "desktop-runtime.json"), JSON.stringify({ schema: 1, version: "0.0.0-desktop" }));
  assert.throws(() => windowsAutomaticPrefix(desktopEntry), /desktop app runtime/);
  const runRelocatedStart = (runtimeRoot = desktopRoot) => {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import processTools from "node:child_process";',
          'import { appendFileSync, existsSync, readlinkSync } from "node:fs";',
          'import { syncBuiltinESMExports } from "node:module";',
          `const fakeTool = ${JSON.stringify(fakeTaskTool)};`,
          `const toolLog = ${JSON.stringify(schtasksLog)};`,
          `const controlLog = ${JSON.stringify(taskToolControl)};`,
          `const probeLog = ${JSON.stringify(taskToolProbe)};`,
          `const modules = ${JSON.stringify(desktopModules)}, core = ${JSON.stringify(corePath)};`,
          'const link = path => { try { return readlinkSync(path); } catch (error) { return error.code; } };',
          'const facts = () => ({ modulesLink: link(modules), coreLink: link(core), coreManifest: existsSync(core + "/package.json") });',
          'const before = facts();',
          // Intercept the call itself: a shell script with an .exe suffix would prove nothing on Windows.
          'processTools.execFileSync = (file, ...args) => {',
          '  if (file !== fakeTool) { appendFileSync(probeLog, "unexpected call\\n"); throw new Error("fixture refused an unexpected native command"); }',
          '  appendFileSync(args[0]?.[0] === "fixture-control" ? controlLog : toolLog, "called\\n");',
          '  throw new Error("fixture intercepted the task tool");',
          '};',
          'syncBuiltinESMExports();',
          'const { execFileSync } = await import("node:child_process");',
          'try { execFileSync(fakeTool, ["fixture-control"]); } catch (error) { if (error.message !== "fixture intercepted the task tool") throw error; }',
          'for (const key of Object.keys(process.env)) if (/^systemroot$/i.test(key)) delete process.env[key];',
          `process.env.SystemRoot = ${JSON.stringify(fakeSysRoot)};`,
          'let updateModule;',
          `try { updateModule = await import(${JSON.stringify(pathToFileURL(join(runtimeRoot, "dist", "daemon", "update-windows.js")).href)}); }`,
          'catch (error) { console.error(JSON.stringify({ before, after: facts() })); throw error; }',
          'const { startWindowsUpdate } = updateModule;',
          'Object.defineProperty(process, "platform", { value: "win32" });',
          "try { startWindowsUpdate(0); console.log(JSON.stringify({ refused: false })); }",
          "catch (e) { console.log(JSON.stringify({ refused: true, message: e instanceof Error ? e.message : String(e) })); }",
        ].join("\n"),
      ],
      {
        cwd: runtimeRoot,
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: desktopHome, COTAL_DAEMON_NATIVE_SERVICE: "1" },
        encoding: "utf8",
      },
    );
    if (result.status !== 0) {
      const link = (path: string) => { try { return readlinkSync(path); } catch (error) { return (error as NodeJS.ErrnoException).code; } };
      console.error(JSON.stringify({ parent: { modulesLink: link(desktopModules), coreLink: link(corePath),
        coreManifest: existsSync(join(corePath, "package.json")), sourceCoreManifest: existsSync(join(sourceModules, "@cotal-ai", "core", "package.json")) } }));
    }
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout.trim()) as { refused: boolean; message?: string };
  };
  const desktopOutcome = runRelocatedStart();
  assert.equal(desktopOutcome.refused, true);
  assert.match(desktopOutcome.message ?? "", /desktop app runtime/);
  assert.equal(readdirSync(desktopHome).length, 0, "desktop runtime refusal must write zero files");
  assert.equal(existsSync(schtasksLog), false, "desktop runtime refusal must create zero tasks");
  const bundled = join(home, "bundled-runtime");
  mkdirSync(join(bundled, "dist"), { recursive: true });
  writeFileSync(join(bundled, "dist/cotal.js"), "");
  writeFileSync(join(bundled, "package.json"), '{"name":"cotal-ai","bin":{"cotal":"./dist/cotal.js"}}');
  writeFileSync(join(bundled, "desktop-runtime.json"), "{}");
  writeRegistryNpm(join(bundled, "node_modules/npm"), "1.0.0");
  const path = join(home, "path-npm");
  mkdirSync(path);
  if (process.platform === "win32") {
    writeFileSync(join(path, "npm.cmd"), '@echo off\r\nif not "%~1 %~2 %~3"=="view cotal-ai@latest version" exit /b 1\r\necho "0.9.0"\r\n');
  } else {
    writeFileSync(join(path, "npm"), '#!/bin/sh\n[ "$1 $2 $3" = "view cotal-ai@latest version" ] || exit 1\necho \'"0.9.0"\'\n', { mode: 0o755 });
  }
  const nodeWithoutNpm = registryNode(join(home, "node-without-npm"));
  const binRoot = fileURLToPath(new URL("../", import.meta.url));
  writeFileSync(join(packageRoot, "package.json"), '{"name":"cotal-ai","bin":{"cotal":"./dist/cotal.js"}}');
  await registrySelection({ desktop: true, packageRoot: bundled, updaterRoot: desktopRoot, node: nodeWithoutNpm, version: "1.0.0" });
  await registrySelection({ desktop: true, packageRoot: bundled, updaterRoot: desktopRoot, node: nodeWithoutNpm, path, version: "0.9.0" });
  await registrySelection({ desktop: true, packageRoot: desktopRoot, updaterRoot: desktopRoot, node: nodeWithoutNpm });
  await registrySelection({ desktop: false, packageRoot, updaterRoot: binRoot, node: nodeWithoutNpm });
  if (process.platform !== "win32") {
    const nodePrefix = join(home, "node-install"), node = registryNode(nodePrefix);
    writeRegistryNpm(join(nodePrefix, "lib/node_modules/npm"), "1.0.0");
    await registrySelection({ desktop: false, packageRoot, updaterRoot: binRoot, node, windows: false, version: "1.0.0" });
  }
  rmSync(join(desktopRoot, "desktop-runtime.json"));
  const noMarkerOutcome = runRelocatedStart();
  assert.equal(noMarkerOutcome.refused, true);
  assert.match(noMarkerOutcome.message ?? "", /cannot identify its installed global CLI prefix/);
  assert.equal(readdirSync(desktopHome).length, 0, "prefix refusal must write zero files before any XML or receipt");
  assert.equal(existsSync(schtasksLog), false, "prefix refusal must create zero tasks");
  assert.equal(readFileSync(taskToolControl, "utf8"), "called\ncalled\n", "the callable control intercepted the task path in both child processes");
  assert.equal(existsSync(taskToolProbe), false, "both refusals precede all native calls");
  const installed = join(home, "kept-start"), keptRoot = join(installed, ".cotal-generations", "b".repeat(32), "cotal-ai");
  mkdirSync(dirname(keptRoot), { recursive: true });
  cpSync(packageRoot, join(installed, "node_modules", "cotal-ai"), { recursive: true });
  renameSync(desktopRoot, keptRoot);
  const keptOutcome = runRelocatedStart(keptRoot);
  assert.equal(keptOutcome.refused, true);
  assert.doesNotMatch(keptOutcome.message ?? "", /cannot identify its installed global CLI prefix/, "a service that runs a kept version gets past its npm folder");
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { rmSync(home, { recursive: true, force: true }); }
