/** Built desktop install readiness with recording systemd tools, never the host service manager. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveIdpSession } from "@cotal-ai/auth";
import { peerCredentials } from "@cotal-ai/seat";
import { killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { filterDesktopApplicationPath, windowsApplicationPath } from "../daemon/desktop-path.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { queryDaemon } from "../daemon/client.js";
import { excludeLifetime } from "../daemon/lifetime.js";
import { serveDaemon } from "../daemon/server.js";
import { failureOf } from "../../desktop/src/failures.js";
import { planButton, readPlan } from "../../desktop/src/fixes-model.js";
import { requireResult, SERVICE_START_SOCKET_IN_USE, type Frame as AppFrame } from "../../desktop/src/model.js";

if (process.platform !== "linux") skipSuite("daemon-desktop-install: Linux recording systemd fixture only");
// systemd sets INVOCATION_ID in every unit it runs, and the daemon reads it to tell whether it runs as the native service
// (bin/daemon/command.ts, bin/daemon/manager-supervisor.ts). A run started inside a unit would hand it to every daemon here.
delete process.env.INVOCATION_ID;
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const nativeEntry = fileURLToPath(new URL("../dist/daemon-native.js", import.meta.url));
const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
const root = mkdtempSync(join(tmpdir(), "di-"));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const operations = (file: string): string[] => existsSync(file)
  ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line: string) => (JSON.parse(line) as { operation: string }).operation)
  : [];
function isolated(name: string, runNativeOnStart = false) {
  const dir = join(root, name);
  const cotalHome = join(dir, "cotal");
  for (const leaf of ["home", "cotal", "cotal/daemon", "config", "rt", "native", "cache", "data", "state"]) mkdirSync(join(dir, leaf), { recursive: true, mode: 0o700 });
  const calls = join(dir, "calls.jsonl");
  const context = join(dir, "context.json");
  writeFileSync(context, JSON.stringify({
    home: join(dir, "home"),
    config: join(dir, "config"),
    cotalHome,
    rt: join(dir, "rt"),
    calls,
    ...(runNativeOnStart ? { nativeEntry } : {}),
    units: ["cotal-daemon.service"],
  }), { mode: 0o600 });
  for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(dir, "native", tool), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
  Object.assign(env, {
    HOME: join(dir, "home"), COTAL_HOME: cotalHome, XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: join(dir, "rt"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${join(dir, "native")}:/usr/local/bin:/usr/bin:/bin:${dirname(process.execPath)}`, DAEMON_UNIT_FIXTURE: context, DO_NOT_TRACK: "1",
  });
  for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"]) writeFileSync(join(dir, "home", profile), `export PATH=${JSON.stringify(env.PATH)}\n`, { mode: 0o600 });
  return { dir, env, calls, receipt: join(dir, "cotal", "daemon", "service-unit.json"), unit: join(dir, "config", "systemd", "user", "cotal-daemon.service") };
}
type Isolated = ReturnType<typeof isolated>;
interface Frame {
  v: number;
  event: string;
  ok?: boolean;
  line?: string;
  progress?: { step: string; outcome: string; detail: string };
  error?: { code: string; message?: string; remedy?: string; native?: { code: string; detail?: unknown }; detail?: { installed?: boolean; account?: unknown } };
  result?: { installed: boolean; status: { state: string; pid: number }; omittedRelativePathEntries?: string[]; text?: string };
}
async function requestFrames(target: Isolated, body: string | Record<string, unknown>, timeoutMs = 35_000): Promise<Frame[]> {
  const payload = typeof body === "string" ? { op: body } : body;
  const label = String(payload.op);
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "daemon", "desktop"], { cwd: target.dir, env: smokeTelemetryEnv(target.env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      try {
        assert.equal(signal, null, `desktop ${label} signal; ${stderr}`);
        assert.equal(code, 0, `desktop ${label} exit; ${stderr}`);
        const frames = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Frame);
        assert.ok(frames.length > 0 && frames.every((frame) => frame.v === 1));
        assert.equal(frames.at(-1)?.event, "result");
        console.log(`${label}: ${JSON.stringify(frames.at(-1))}`);
        resolve(frames);
      } catch (error) { reject(error); }
    });
    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}
async function request(target: Isolated, body: string | Record<string, unknown>, timeoutMs = 35_000): Promise<Frame> {
  return (await requestFrames(target, body, timeoutMs)).at(-1)!;
}
function checkInstallation(target: Isolated): void {
  const receipt = JSON.parse(readFileSync(target.receipt, "utf8")) as { unit: string; unitPath: string; unitSha256: string };
  assert.equal(receipt.unit, "cotal-daemon.service");
  assert.equal(receipt.unitPath, target.unit);
  assert.equal(receipt.unitSha256, createHash("sha256").update(readFileSync(target.unit)).digest("hex"));
}

function cliInstall(target: Isolated) {
  return spawnSync(process.execPath, [cli, "daemon", "install", "--json"], {
    cwd: target.dir, env: smokeTelemetryEnv(target.env), encoding: "utf8", timeout: 15_000,
  });
}

const nativeChanges = new Set(["daemon-reload", "enable-linger", "enable", "disable", "start", "stop", "restart"]);

function killAfterUnitPublish(target: Isolated): string {
  const preload = join(target.dir, "kill-after-publish.mjs");
  writeFileSync(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(target.unit)}) process.kill(process.pid, "SIGKILL");
    };
    syncBuiltinESMExports();
  `, { mode: 0o600 });
  return preload;
}

function runReceiptEdit(target: Isolated, entry: string, operation: string, preload?: string, env = target.env) {
  const moduleUrl = new URL("../dist/daemon/install.js", import.meta.url).href;
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  return spawnSync(process.execPath, [...(preload ? ["--import", preload] : []), "--input-type=module", "-e", `
    process.execArgv = [];
    process.argv = [process.execPath, ${JSON.stringify(entry)}];
    const install = await import(${JSON.stringify(moduleUrl)});
    const paths = ${JSON.stringify(paths)};
    ${operation}
  `], { cwd: target.dir, env: smokeTelemetryEnv(env), encoding: "utf8", timeout: 15_000 });
}

function checkRuntimeRebind(target: Isolated): void {
  const prefix = join(target.dir, "shell");
  const packageDir = join(prefix, "lib", "node_modules", "cotal-ai");
  const entry = join(packageDir, "dist", "cotal.js");
  const oldNode = join(prefix, "runtime", "removed", "bin", "node");
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "dist/cotal.js" } }));
  writeFileSync(entry, "");
  const source = `Environment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${oldNode}" "${entry}" daemon serve\n`;
  writeFileSync(target.unit, source);
  const saved = JSON.parse(readFileSync(target.receipt, "utf8"));
  writeFileSync(target.receipt, JSON.stringify({ ...saved, unitSha256: createHash("sha256").update(source).digest("hex") }));
  const env = { ...target.env, COTAL_LAUNCHER: "1", COTAL_INSTALL_RECONCILE: "1", npm_config_prefix: prefix };
  const operation = "install.reconcileMissingShellRuntime(paths);";
  const killed = runReceiptEdit(target, entry, operation, killAfterUnitPublish(target), env);
  assert.equal(killed.signal, "SIGKILL", killed.stderr || killed.stdout);
  assert.ok(!readFileSync(target.unit, "utf8").includes(oldNode));
  const retried = runReceiptEdit(target, entry, operation, undefined, env);
  assert.equal(retried.status, 0, `s4-4 the next runtime rebind must repair the interrupted pair: ${retried.stderr || retried.stdout}`);
}

async function checkReceiptRecovery(finding: string): Promise<void> {
  const target = isolated(finding);
  try {
    const installed = cliInstall(target);
    assert.equal(installed.status, 0, installed.stderr || installed.stdout);
    checkInstallation(target);
    const source = readFileSync(target.unit, "utf8");
    const before = operations(target.calls).length;
    if (finding === "s4-6") {
      rmSync(target.receipt);
      const restored = cliInstall(target);
      assert.equal(restored.status, 0, restored.stderr || restored.stdout);
      assert.deepEqual(operations(target.calls).slice(before).filter(op => nativeChanges.has(op)), [],
        "s4-6 restoring a missing receipt must not change the active native unit");
    } else if (finding === "s4-5") {
      writeFileSync(target.receipt, '{"v":', { mode: 0o600 });
      const service = await request(target, "service");
      assert.equal((service.result as { availability?: string } | undefined)?.availability, "unknown",
        "s4-5 a corrupt receipt with a surviving unit must not look absent");
      const status = await request(target, "status");
      assert.equal(status.error?.native?.code, "SERVICE_RECORD_UNREADABLE");
      const installRefusal = cliInstall(target);
      assert.notEqual(installRefusal.status, 0);
      assert.match(installRefusal.stdout + installRefusal.stderr, /run `cotal daemon repair`/);
      const frame = await request(target, "repair-plan");
      const plan = frame.result as unknown as { digest: string; steps: { step: string; outcome: string }[] };
      assert.equal(plan.steps.find(step => step.step === "service-owner")?.outcome, "fix");
      assert.equal(planButton(readPlan(frame.result as unknown as Record<string, unknown>))?.label, "Restore the service record", "the app offers the change by its name");
      const restored = await request(target, { op: "repair-apply", digest: plan.digest, consent: [] });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      assert.ok((restored.result as { steps?: { changed?: string }[] } | undefined)?.steps?.[0]?.changed);
      assert.deepEqual(operations(target.calls).slice(before).filter(op => nativeChanges.has(op)), [],
        "s4-5 Repair only restores the receipt");
    } else {
      if (finding === "s4-4-runtime") checkRuntimeRebind(target);
      else {
        const killed = runReceiptEdit(target, cli,
          'install.planInstalledPathRefresh(paths, undefined, "/opt/receipt-recovery/bin:" + process.env.PATH)();', killAfterUnitPublish(target));
        assert.equal(killed.signal, "SIGKILL", killed.stderr || killed.stdout);
        assert.match(readFileSync(target.unit, "utf8"), /\/opt\/receipt-recovery\/bin/);
        const recovered = cliInstall(target);
        assert.equal(recovered.status, 0, `s4-4 the next install must repair the interrupted pair: ${recovered.stdout || recovered.stderr}`);
      }
      assert.deepEqual(operations(target.calls).slice(before).filter(op => nativeChanges.has(op) && op !== "daemon-reload"), []);
    }
    checkInstallation(target);
    if (!finding.startsWith("s4-4")) assert.equal(readFileSync(target.unit, "utf8"), source);
    console.log(`${finding}: receipt recovery passed`);
  } finally { rmSync(target.dir, { recursive: true, force: true }); }
}

const receiptFindings = ["s4-6", "s4-5", "s4-4-path", "s4-4-runtime"];
const receiptCell = process.argv[2];
for (const finding of receiptFindings) if (!receiptCell || receiptCell === finding) await checkReceiptRecovery(finding);
if (receiptCell && receiptFindings.includes(receiptCell)) {
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}

async function checkRestartLog(): Promise<void> {
  const target = isolated("log-restart");
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  const logPath = join(paths.state, "daemon.log");
  const env = smokeTelemetryEnv({ ...target.env, COTAL_DAEMON_NATIVE_SERVICE: "1", COTAL_SKIP_CONNECTOR_SEED: "1" });
  const args = [cli, "daemon", "serve"];
  const held = excludeLifetime(paths.lock);
  try {
    const first = spawnSync(process.execPath, args, { cwd: target.dir, env, stdio: "ignore", timeout: 10_000 });
    assert.equal(first.status, 2, "the first launch refuses on the fixture's lifetime lock");
  } finally { held.release(); }
  const before = (await request(target, "log")).result?.text ?? "";
  assert.match(before, /^daemon service launch \S+\ndaemon startup refused: .*held by a live process/);

  const next = spawn(process.execPath, args, { cwd: target.dir, env, stdio: "ignore" });
  try {
    const deadline = Date.now() + 10_000;
    while (true) {
      const status = await queryDaemon({ paths }).catch(() => undefined);
      if (status?.ok && status.result?.state === "ready" && status.result.pid === next.pid) break;
      assert.ok(next.exitCode === null && Date.now() < deadline, "the replacement daemon must answer ready");
      await sleep(50);
    }
    const current = readFileSync(logPath, "utf8");
    const stamp = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
    assert.match(current, new RegExp(`^daemon service launch \\S+\\n${stamp} daemon ready at `));
    assert.doesNotMatch(current, /daemon startup refused:/, "the current log stays scoped to this attempt");
    const after = (await request(target, "log")).result?.text ?? "";
    assert.ok(after.startsWith(`Previous launch:\n${before}`), "Settings retains the first launch's refusal");
    assert.match(after, new RegExp(`Current launch:\\ndaemon service launch \\S+\\n${stamp} daemon ready at `));
    console.log("native restart: Settings shows the previous refusal and the current ready launch");
  } finally {
    await killAndAwaitExit(next, "SIGTERM");
    rmSync(target.dir, { recursive: true, force: true });
  }
}

async function checkRepairReclaimsSocket(): Promise<void> {
  const target = isolated("repair-socket");
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  const installed = cliInstall(target);
  assert.equal(installed.status, 0, installed.stderr || installed.stdout);
  const original = spawn(process.execPath, [nativeEntry, "daemon", "serve"], { cwd: target.dir, env: smokeTelemetryEnv(target.env), stdio: "ignore" });
  const pidFile = join(target.dir, "started-pid");
  try {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const status = await queryDaemon({ paths }).catch(() => undefined);
      if (status?.ok && status.result.pid === original.pid) break;
      assert.ok(original.exitCode === null && Date.now() < deadline, "the initial daemon must answer");
      await sleep(50);
    }
    await killAndAwaitExit(original, "SIGKILL");
    const pin = join(target.dir, "dead-socket");
    linkSync(paths.socket, pin);
    writeFileSync(paths.lock, "");
    const file = join(target.dir, "context.json");
    const context = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...context, nativeEntry }));
    const socketLock = join(paths.dir!, "daemon.sock.lock");
    chmodSync(socketLock, 0o644);
    const refused = await request(target, "install");
    assert.equal(refused.error?.native?.code, "NOT_ANSWERING");
    assert.ok(refused.error?.message?.includes(`It refused to start: ${socketLock} is not a private regular file`), JSON.stringify(refused));
    assert.equal(lstatSync(pin).nlink, 2);
    assert.equal(lstatSync(socketLock).mode & 0o777, 0o644);
    chmodSync(socketLock, 0o600);
    const personStop = join(paths.state, "service-stopped-by-you");
    writeFileSync(personStop, "stopped\n", { mode: 0o600 });
    writeFileSync(file, JSON.stringify({ ...context, nativeEntry, startedPidFile: pidFile, unitFileState: "disabled" }));
    const frame = await request(target, "repair-plan");
    assert.ok(frame.ok, JSON.stringify(frame));
    const plan = frame.result as unknown as { digest: string; steps: { step: string; outcome: string }[] };
    assert.equal(plan.steps.find(step => step.step === "service-running")?.outcome, "fix");
    const applied = await request(target, { op: "repair-apply", digest: plan.digest, consent: ["start-stopped"] }, 90_000);
    assert.ok(applied.ok, JSON.stringify(applied));
    const status = await queryDaemon({ paths });
    assert.ok(status.ok && status.result.pid === Number(readFileSync(pidFile, "utf8")));
    assert.equal(lstatSync(pin).nlink, 1);
    assert.match((await request(target, "log")).result?.text ?? "", /recovered the stale socket.*\(\d+s old\): it belonged to this user and no process was listening/);
    assert.deepEqual({ unitFileState: JSON.parse(readFileSync(file, "utf8")).unitFileState, personStopped: existsSync(personStop) },
      { unitFileState: "enabled", personStopped: false }, "Repair with start-stopped consent resumes automatic start and clears the stop marker");
    console.log("Repair: starts the real daemon over its unrecorded stale socket and shows why it recovered");
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      const current = await queryDaemon({ paths }).catch(() => undefined);
      if (current?.ok && current.result.pid === pid) process.kill(pid, "SIGTERM");
      const deadline = Date.now() + 15_000;
      while (current?.ok && current.result.pid === pid && existsSync(paths.socket)) {
        assert.ok(Date.now() < deadline, "the repaired daemon must remove its socket when stopped");
        await sleep(50);
      }
    }
    await killAndAwaitExit(original, "SIGKILL");
  }
}

async function checkRepairReportsLiveConflict(): Promise<void> {
  const target = isolated("repair-conflict");
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  mkdirSync(paths.dir!, { mode: 0o700 });
  const listener = spawn(process.execPath, ["-e", `const s=require('node:net').createServer(); s.listen(process.argv[1],()=>{require('node:fs').chmodSync(process.argv[1],0o600); console.log('ready');});`, paths.socket], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const deadline = Date.now() + 10_000;
    while (!existsSync(paths.socket) || (lstatSync(paths.socket).mode & 0o777) !== 0o600) {
      assert.ok(listener.exitCode === null && Date.now() < deadline, "the unrelated listener must bind");
      await sleep(50);
    }
    const before = lstatSync(paths.socket);
    const refused = await request(target, "install");
    assert.equal(refused.error?.native?.code, "SOCKET_IN_USE");
    assert.throws(() => requireResult(refused as AppFrame), { message: `${SERVICE_START_SOCKET_IN_USE}\nNext: restart this computer, then try again.` });
    const timedOut: AppFrame = { ...refused as AppFrame, error: { ...refused.error!, code: "DEPENDENCY_UNAVAILABLE", native: { code: "NOT_ANSWERING", detail: { startupReason: "SOCKET_IN_USE" } } } };
    assert.throws(() => requireResult(timedOut), { message: `${SERVICE_START_SOCKET_IN_USE}\nNext: restart this computer, then try again.` });
    const shown = (() => { try { requireResult(refused as AppFrame); } catch (error) { return failureOf(error, "The background service didn't start"); } })();
    assert.deepEqual([shown?.title, shown?.label], ["The background service can't start", "Try again"], "the app names the cause and never offers a change it can't make");
    const plan = await request(target, "repair-plan");
    const steps = (plan.result as { steps?: { outcome: string; found: string }[] } | undefined)?.steps;
    assert.ok(plan.ok && steps, JSON.stringify(plan));
    assert.ok(steps.some(step => step.outcome === "cannot" && /can't verify|cannot verify/.test(step.found)), JSON.stringify(plan));
    assert.ok(!steps.some(step => step.outcome === "fix"), JSON.stringify(plan));
    assert.equal(planButton(readPlan(plan.result as unknown as Record<string, unknown>)), undefined, "the app offers no button for it");
    assert.equal(lstatSync(paths.socket).ino, before.ino);
    assert.deepEqual(operations(target.calls).filter(op => nativeChanges.has(op)), []);
    console.log("Repair: identifies a live foreign listener without taking it over or offering another start");
  } finally { await killAndAwaitExit(listener, "SIGTERM"); }
}

if (process.argv.includes("--repair-socket")) {
  await checkRepairReclaimsSocket();
  await checkRepairReportsLiveConflict();
  rmSync(root, { recursive: true, force: true });
  process.exit(0);
}
await checkRestartLog();
await checkRepairReclaimsSocket();
await checkRepairReportsLiveConflict();

const powerRefused = isolated("power-refused");
const stopPreview = await request(powerRefused, "stop");
assert.equal(stopPreview.ok, true);
assert.deepEqual(stopPreview.result, { state: "needs-confirm", agents: [], lines: [] });
assert.deepEqual((await request(powerRefused, { op: "stop", confirm: true, agents: [] })).error, { code: "TARGET_NOT_FOUND" });
assert.deepEqual((await request(powerRefused, "start")).error, { code: "TARGET_NOT_FOUND" });
const powerPaths = daemonPaths(powerRefused.env, powerRefused.env.COTAL_HOME);
mkdirSync(powerPaths.dir!, { mode: 0o700 });
writeFileSync(powerPaths.socket, "not a daemon socket", { mode: 0o600 });
assert.deepEqual((await request(powerRefused, "stop")).result, { state: "needs-confirm", agents: [], lines: [], unread: true });
assert.deepEqual(operations(powerRefused.calls), [], "the refusals do not touch the service manager");

// A real account-shell failure must remain actionable before any service operation: the refusal names the shell,
// how it ended and its last error output, so the person can fix that startup file.
const shellCases = [
  { name: "shell-failure", profile: "exit 1\n", reason: "exited with status 1" },
  { name: "shell-error-output", profile: "printf '\\033[31mbrew: \"command\" isn'\\''t `found`\\033[0m\\n' >&2\nexit 127\n",
    reason: "exited with status 127", lastLine: "brew: ’command’ isn’t ’found’" },
  { name: "shell-noisy-start", profile: "head -c 70000 /dev/zero | tr '\\0' x\n", reason: "printed more than 64 KiB while starting" },
];
for (const shellCase of shellCases) {
  const shellFailure = isolated(shellCase.name);
  for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"]) writeFileSync(join(shellFailure.dir, "home", profile), shellCase.profile, { mode: 0o600 });
  const refusedPath = await request(shellFailure, "install");
  assert.equal(refusedPath.ok, false);
  assert.equal(refusedPath.error?.code, "DEPENDENCY_UNAVAILABLE");
  const message = refusedPath.error?.message ?? "";
  const prefix = `the account's application PATH could not be read: the login shell ${userInfo().shell} ${shellCase.reason}`;
  assert.ok(message.startsWith(prefix), message);
  // Bash can report its own job-control warnings before reading the profile when there is no terminal.
  const tail = /^(?:; its last error output was "([^"'`\x00-\x1f\x7f]{1,300})")?; no service was changed$/.exec(message.slice(prefix.length));
  assert.ok(tail, message);
  if (shellCase.lastLine) assert.equal(tail[1]?.split(" / ").at(-1), shellCase.lastLine);
  const remedy: string = shellCase.name === "shell-noisy-start" ? "check that your login shell starts successfully, then choose Check again"
    : `Check that your login shell starts successfully, then choose Check again. If a startup file for ${basename(userInfo().shell ?? "")} starts another program, make the shell you want your login shell with chsh, or start the program only in a terminal, for example [ -t 1 ] && exec tmux.`;
  assert.equal(refusedPath.error?.remedy, remedy);
  assert.deepEqual(operations(shellFailure.calls), [], "PATH refusal precedes service-manager calls");
  assert.ok(!existsSync(shellFailure.receipt) && !existsSync(shellFailure.unit), "PATH refusal creates no installation");
}
console.log(`install PATH refusal names the shell's failure without service effects (${shellCases.length} cases)`);

// Windows keeps the PATH itself, so nothing is started to ask for it. A refusal says what Windows answered and never mentions a login shell.
assert.throws(() => windowsApplicationPath(false, () => { throw new Error("RegGetValueW(Path) failed (Windows error 5)"); }), (err: { code?: string; message?: string; remedy?: string }) => {
  assert.equal(err.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(err.message, "the account's application PATH could not be read: RegGetValueW(Path) failed (Windows error 5); no service was changed");
  assert.equal(err.remedy, "choose Try again, or run `cotal daemon install` in a terminal for diagnostics");
  return true;
});
// An entry that is not a full path is left out and counted, never repeated. It does not hide every app on the computer.
const own = "C:\\Program Files\\Cotal\\runtime";
const storedPath = (machine: string | undefined, user?: string, require = true) => windowsApplicationPath(require, () => ({ machine, user }), own);
assert.deepEqual(storedPath("C:\\Windows\\system32;%JAVA_HOME%\\bin", ".;C:\\Users\\José\\.local\\bin;"),
  { path: `C:\\Windows\\system32;C:\\Users\\José\\.local\\bin;${own}`, omittedRelativeEntries: [], pathNote: "Cotal left out 2 entries of your PATH that are not full paths, so some apps may not be found." });
assert.deepEqual(storedPath("C:\\Windows\\system32"), { path: `C:\\Windows\\system32;${own}`, omittedRelativeEntries: [] });
// Node calls a folder without its drive absolute, but which folder it is depends on the drive the process runs on.
assert.deepEqual(storedPath("d:/tools;\\apps;/apps;D:tools;\\\\server\\tools;\\\\server;C:"),
  { path: `d:/tools;\\\\server\\tools;${own}`, omittedRelativeEntries: [], pathNote: "Cotal left out 5 entries of your PATH that are not full paths, so some apps may not be found." });
// Without a single full path the look for agent apps (manager-entry.ts) refuses. Setup and the service's own start (daemon-native.ts) go on with Cotal's folder alone, so the person can see what is wrong.
for (const unusable of [undefined, "", "%JAVA_HOME%\\bin;\\apps"]) assert.throws(() => storedPath(unusable), /returned no absolute application PATH entries/);
assert.deepEqual(storedPath("%JAVA_HOME%\\bin", undefined, false), { path: own, omittedRelativeEntries: [], pathNote: "Cotal left out one entry of your PATH that is not a full path, so some apps may not be found." });
console.log("the stored Windows PATH: a refusal names the cause, and one unusable entry hides nothing else");

// A slow POSIX PATH read that exceeds the 30-second bound reports a timeout and keeps the POSIX login-shell remedy.
const slowShell = isolated("slow-shell");
for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"]) writeFileSync(join(slowShell.dir, "home", profile), "trap 'exit 143' TERM\nsleep 35 >/dev/null 2>&1 &\nwait\n", { mode: 0o600 });
const slowStart = Date.now();
const timedOutPath = await request(slowShell, "install", 45_000);
const slowElapsed = Date.now() - slowStart;
assert.ok(slowElapsed >= 29_000, `expected 30 s PATH read bound, got ${slowElapsed} ms`);
assert.equal(timedOutPath.ok, false);
assert.equal(timedOutPath.error?.code, "DEPENDENCY_UNAVAILABLE");
assert.equal(timedOutPath.error?.message, "reading the account's application PATH timed out after 30 seconds; no service was changed");
assert.equal(timedOutPath.error?.remedy, "check that your login shell starts successfully, then choose Check again");
assert.deepEqual(operations(slowShell.calls), [], "PATH timeout precedes service-manager calls");
assert.ok(!existsSync(slowShell.receipt) && !existsSync(slowShell.unit), "PATH timeout creates no installation");
console.log("install PATH timeout enforces 30 s bound and keeps POSIX login-shell remedy");

// Filter keeps absolute entries and deduplicates left-out relative entries in login-shell order.
assert.deepEqual(
  filterDesktopApplicationPath("./node_modules/.bin:/usr/local/bin:./bin:./node_modules/.bin:/usr/bin", "/opt/cotal/bin"),
  { path: "/usr/local/bin:/usr/bin:/opt/cotal/bin", omittedRelativeEntries: ["./node_modules/.bin", "./bin"] },
);
assert.throws(() => filterDesktopApplicationPath("./node_modules/.bin", "relative/node"), /absolute, pinned PATH/);

// Terminal `cotal daemon install` keeps refusing when PATH contains a relative entry.
const relativePath = isolated("relative-path");
const relativeLoginPath = `./node_modules/.bin:./bin:./node_modules/.bin:${relativePath.env.PATH}`;
for (const profile of [".bash_profile", ".bashrc", ".zprofile", ".zshrc", ".profile"]) {
  writeFileSync(join(relativePath.dir, "home", profile), `export PATH=${JSON.stringify(relativeLoginPath)}\n`, { mode: 0o600 });
}
const terminalRefused = spawnSync(process.execPath, [cli, "daemon", "install", "--dry-run", "--json"], {
  cwd: relativePath.dir,
  env: smokeTelemetryEnv({ ...relativePath.env, PATH: relativeLoginPath }),
  encoding: "utf8",
  timeout: 15_000,
});
assert.notEqual(terminalRefused.status, 0, "terminal install refuses a relative PATH entry");
const terminalEnvelope = JSON.parse(terminalRefused.stdout.trim()) as { outcome: string; error?: { code: string; message: string } };
assert.equal(terminalEnvelope.outcome, "refused");
assert.equal(terminalEnvelope.error?.code, "UNSUPPORTED");
assert.equal(terminalEnvelope.error?.message, "the daemon unit needs an absolute, pinned PATH; a relative or empty entry was not inherited");
assert.ok(!existsSync(relativePath.receipt) && !existsSync(relativePath.unit));
const serviceEnvironment = spawnSync(join(relativePath.dir, "native", "systemctl"), ["--user", "show-environment"], {
  env: relativePath.env, encoding: "utf8", timeout: 5_000,
});
assert.equal(serviceEnvironment.status, 0, serviceEnvironment.stderr);
assert.ok(serviceEnvironment.stdout.split("\n").includes(`COTAL_HOME=${relativePath.env.COTAL_HOME}`), "the user manager reports the test's Cotal home");
console.log("terminal install: relative PATH entry stays refused by design");

// App bridge install with a relative login-shell PATH entry leaves it out, names it in setup-progress,
// the install receipt and the result, and succeeds.
const relInstalling = requestFrames(relativePath, "install");
void relInstalling.catch(() => {});
let relDaemon: ReturnType<typeof spawn> | undefined;
let relDaemonExit: Promise<void> | undefined;
try {
  const deadline = Date.now() + 10_000;
  while (!operations(relativePath.calls).includes("start") && Date.now() < deadline) await sleep(50);
  assert.ok(operations(relativePath.calls).includes("start"), "relative-PATH install reached native start");
  relDaemon = spawn(process.execPath, [cli, "daemon", "serve"], { cwd: relativePath.dir, env: smokeTelemetryEnv(relativePath.env), stdio: ["ignore", "ignore", "pipe"] });
  relDaemonExit = new Promise<void>((resolve, reject) => { relDaemon!.once("error", reject); relDaemon!.once("close", () => resolve()); });
  const relFrames = await relInstalling;
  const progressFrame = relFrames.find((frame) => frame.event === "setup-progress");
  assert.deepEqual(progressFrame, {
    v: 1,
    event: "setup-progress",
    line: "service: left out relative PATH entries: ./node_modules/.bin, ./bin",
    progress: { step: "install", outcome: "running", detail: "left out relative PATH entries: ./node_modules/.bin, ./bin" },
  });
  const relReady = relFrames.at(-1)!;
  assert.equal(relReady.ok, true);
  assert.equal(relReady.result?.installed, true);
  assert.deepEqual(relReady.result?.omittedRelativePathEntries, ["./node_modules/.bin", "./bin"]);
  checkInstallation(relativePath);
  const recordedReceipt = JSON.parse(readFileSync(relativePath.receipt, "utf8")) as { omittedRelativePathEntries?: string[] };
  assert.deepEqual(recordedReceipt.omittedRelativePathEntries, ["./node_modules/.bin", "./bin"]);
  const unitSource = readFileSync(relativePath.unit, "utf8");
  assert.ok(!unitSource.includes("./node_modules/.bin") && !unitSource.includes("./bin"), "unit file pins only absolute PATH entries");
  // When an install or setup fails after dropping relative entries, the failure message also names them.
  writeFileSync(relativePath.unit, `${unitSource}\n# modified\n`, { mode: 0o600 });
  const failedWithOmitted = await request(relativePath, "install");
  assert.equal(failedWithOmitted.ok, false);
  assert.equal(failedWithOmitted.error?.code, "CONFLICT");
  assert.match(failedWithOmitted.error?.message ?? "", /Left out relative PATH entries: \.\/node_modules\/\.bin, \.\/bin\.$/);
  console.log("desktop bridge install: relative login-shell PATH entries left out and named in progress, receipt, result and failure");
} finally {
  if (relDaemon && relDaemon.exitCode === null && relDaemon.signalCode === null) {
    relDaemon.kill("SIGTERM");
    const timer = setTimeout(() => relDaemon!.kill("SIGKILL"), 5_000);
    try { await relDaemonExit; } finally { clearTimeout(timer); }
  }
  await relInstalling.catch(() => {});
}

// First prove that the real installed-service path can reach an answering foreground daemon.
const control = isolated("control");
// The user manager reports a unit with no unit file as not found, as systemd does, so the first status read finds no service.
const controlContext = JSON.parse(readFileSync(join(control.dir, "context.json"), "utf8"));
writeFileSync(join(control.dir, "context.json"), JSON.stringify({ ...controlContext, observeMissingUnit: true }), { mode: 0o600 });
const absent = await request(control, "status");
assert.equal(absent.error?.code, "NOT_RUNNING");
assert.equal(absent.error?.message, "The background service is not running on this computer. Choose Start service to set it up and start it.");
assert.deepEqual(absent.error?.detail, { installed: false }, "a service not set up yet is marked as not installed");
assert.ok(!existsSync(control.receipt));
const installing = request(control, "install");
// Observe rejection immediately even if a later setup assertion throws before we await it.
void installing.catch(() => {});
let daemon: ReturnType<typeof spawn> | undefined;
let daemonExit: Promise<void> | undefined;
try {
  const deadline = Date.now() + 10_000;
  while (!operations(control.calls).includes("start") && Date.now() < deadline) await sleep(50);
  assert.ok(operations(control.calls).includes("start"), "recording fixture received start");
  daemon = spawn(process.execPath, [cli, "daemon", "serve"], { cwd: control.dir, env: smokeTelemetryEnv(control.env), stdio: ["ignore", "ignore", "pipe"] });
  let diagnostics = "";
  daemon.stderr?.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
  daemonExit = new Promise<void>((resolve, reject) => { daemon!.once("error", reject); daemon!.once("close", () => resolve()); });
  const ready = await installing;
  assert.equal(ready.ok, true, diagnostics);
  assert.equal(ready.result?.installed, true);
  assert.equal(ready.result?.status.state, "ready");
  assert.equal(ready.result?.status.pid, daemon.pid);
  checkInstallation(control);
  const before = operations(control.calls);
  // The preceding status read found no receipt, so install's presence check asked the user manager for its unit directory once,
  // and for the unit's LoadState in each of its two rounds. The daemon folder is there and empty, so install looks for a surviving
  // unit once before it takes the lock. Under the lock it searches for a receipt-less source, then plans the new unit.
  // Each lookup resolves the user manager's directory before any service effect.
  assert.deepEqual(before, ["directory-read", "unit-read", "unit-read", "directory-read", "directory-read", "directory-read", "linger-read", "daemon-reload", "enable", "start"]);
  const alreadyRunning = await request(control, "install");
  assert.equal(alreadyRunning.ok, true);
  // An answering daemon only needs recorded-service validation, not a new install plan.
  assert.deepEqual(operations(control.calls).slice(before.length), ["directory-read"], "an answering installation receives no native start");
  const answering = await request(control, "status");
  assert.equal(answering.ok, true, "status answers while the installed daemon runs");
  console.log("positive control: fresh install and already-answering install passed");
} finally {
  if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
    daemon.kill("SIGTERM");
    const timer = setTimeout(() => daemon!.kill("SIGKILL"), 5_000);
    try { await daemonExit; } finally { clearTimeout(timer); }
  }
  await installing.catch(() => {});
}

// An installed service whose daemon stopped is not a missing installation.
checkInstallation(control);
const beforeStatus = operations(control.calls);
const stopped = await request(control, "status");
assert.equal(stopped.error?.code, "NOT_RUNNING");
assert.equal(stopped.error?.message, "The background service is installed but stopped. Choose Start service to start it.");
// The app shows Start service for this one, and stays quiet before the first sign-in for the one above.
assert.deepEqual(stopped.error?.detail, { installed: true });
// Status answers from the local record. It asks the service manager nothing.
assert.deepEqual(operations(control.calls).slice(beforeStatus.length), [], "a status request asks the service manager nothing");
console.log("installed and stopped: status names the stopped service, not a missing installation");

// Produce a real earlier-launch daemon.log on `control` before the install request starts, so its
// launch timestamp is strictly older than the install attempt and must not be reported.
const staleLock = excludeLifetime(join(control.dir, "cotal", "daemon", "daemon.lock"));
try {
  spawnSync(process.execPath, [nativeEntry, "daemon", "serve"], { cwd: control.dir, env: smokeTelemetryEnv(control.env), stdio: "ignore", timeout: 10_000 });
} finally {
  staleLock.release();
}
const staleLog = readFileSync(join(control.dir, "cotal", "daemon", "daemon.log"), "utf8");
assert.match(staleLog, /^daemon service launch \S+\ndaemon startup refused: /);
await sleep(10);

// The same timeout classification applies after a fresh install and a recorded-service start.
for (const target of [isolated("timeout"), control]) {
  const before = operations(target.calls);
  const started = Date.now();
  const timedOut = await request(target, "install");
  assert.ok(Date.now() - started >= 15_000, "real readiness window elapsed");
  checkInstallation(target);
  assert.deepEqual(operations(target.calls).slice(before.length), target === control
    // A recorded start validates the receipt twice and reads automatic startup before starting.
    // Unlike the control above, this fresh target has no preceding status recovery lookup. Its empty daemon folder adds the
    // look for a surviving unit before the lock.
    ? ["directory-read", "directory-read", "autostart-read", "start"] : ["directory-read", "directory-read", "directory-read", "linger-read", "daemon-reload", "enable", "start"]);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error?.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(timedOut.error?.native?.code, "NOT_ANSWERING");
  assert.equal(timedOut.error?.message, "Cotal asked the background service on this computer to start, and it did not answer within 15 seconds.");
  assert.equal(timedOut.error?.remedy, "restart the background service.");
  assert.ok(!JSON.stringify(timedOut).includes(target.dir), "fixed app guidance contains no private path or stale launch refusal");
  console.log(`${target === control ? "recorded start (stale log ignored)" : "fresh install"}: readiness timeout passed`);
}

// A refusal written during this install attempt is included with the "daemon startup refused:" prefix removed.
const refusedStart = isolated("refused-start", true);
const heldLock = excludeLifetime(join(refusedStart.dir, "cotal", "daemon", "daemon.lock"));
try {
  const started = Date.now();
  const timedOut = await request(refusedStart, "install");
  assert.ok(Date.now() - started >= 15_000, "real readiness window elapsed for refused start");
  checkInstallation(refusedStart);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error?.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(timedOut.error?.native?.code, "NOT_ANSWERING");
  assert.equal(
    timedOut.error?.message,
    `Cotal asked the background service on this computer to start, and it did not answer within 15 seconds. It refused to start: ${join(refusedStart.dir, "cotal", "daemon", "daemon.lock")} is held by a live process: this daemon is already being served. Nothing was changed`,
  );
  assert.equal(timedOut.error?.remedy, "restart the background service.");
  console.log("refused start: current-attempt daemon.log refusal included");
} finally {
  heldLock.release();
}

// One service log holds lines written before and after an update, so the refusal is read with or without a leading time.
{
  const stamp = new Date().toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const shapes: [string, string][] = [["unstamped", ""], ["stamped", `${stamp} `]];
  const results = await Promise.all(shapes.map(async ([name, prefix]) => {
    const target = isolated(`refusal-${name}`);
    writeFileSync(join(target.dir, "cotal", "daemon", "daemon.log"),
      `daemon service launch ${later}\n${prefix}daemon startup refused: held by a test process\n${prefix}daemon startup refusal code: SOCKET_IN_USE\n`, { mode: 0o600 });
    return [name, await request(target, "install")] as const;
  }));
  for (const [name, frame] of results) {
    assert.equal(frame.error?.native?.code, "NOT_ANSWERING", `${name}: the install did not answer`);
    assert.equal(frame.error?.message, "Cotal asked the background service on this computer to start, and it did not answer within 15 seconds. It refused to start: held by a test process", `${name}: the refusal line is read`);
    assert.equal((frame.error?.native?.detail as { startupReason?: string } | undefined)?.startupReason, "SOCKET_IN_USE", `${name}: the refusal code line is read`);
  }
  console.log("refusal lines: read with and without a leading time");
}

// Setup-path non-answer gets the 60-second app wording and attempt-scoped refusal, while an answering
// daemon on an older version does not carry NOT_ANSWERING. Both run over the real 60-second window.
const setupNonAnswerTarget = isolated("setup-not-answering", true);
const setupHeld = excludeLifetime(join(setupNonAnswerTarget.dir, "cotal", "daemon", "daemon.lock"));
const oldDaemon = await serveDaemon({
  paths: daemonPaths(control.env, join(control.dir, "cotal")),
  version: "0.0.0-old",
  peerUid: (sock) => peerCredentials(sock).uid,
});
try {
  const setupStarted = Date.now();
  const [setupTimedOut, oldVersionReply] = await Promise.all([
    request(setupNonAnswerTarget, { op: "setup", space: "team", idp: "https://cotal.cloud/api/auth" }, 90_000),
    request(control, { op: "setup", space: "team", idp: "https://cotal.cloud/api/auth" }, 90_000),
  ]);
  assert.ok(Date.now() - setupStarted >= 60_000, "real 60s setup readiness window elapsed");
  checkInstallation(setupNonAnswerTarget);
  assert.equal(setupTimedOut.ok, false);
  assert.equal(setupTimedOut.error?.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(setupTimedOut.error?.native?.code, "NOT_ANSWERING");
  assert.equal(
    setupTimedOut.error?.message,
    `Cotal asked the background service on this computer to start, and it did not answer within 60 seconds. It refused to start: ${join(setupNonAnswerTarget.dir, "cotal", "daemon", "daemon.lock")} is held by a live process: this daemon is already being served. Nothing was changed`,
  );
  assert.equal(setupTimedOut.error?.remedy, "restart the background service.");
  console.log("setup non-answer: real 60s window, app wording and current-attempt refusal included");

  assert.equal(oldVersionReply.ok, false);
  assert.equal(oldVersionReply.error?.code, "DEPENDENCY_UNAVAILABLE");
  assert.equal(oldVersionReply.error?.native, undefined, "an answering old daemon does not carry NOT_ANSWERING");
  assert.match(oldVersionReply.error?.message ?? "", /^the daemon did not answer .* within 60s of being started; nothing was registered$/);
  console.log("setup old-version answer: real 60s window, does not carry NOT_ANSWERING");
} finally {
  setupHeld.release();
  await oldDaemon.close();
}
// The app's uninstallers send remove-service: nothing recorded is left alone, and this installation's
// recorded service is removed through the shipped uninstall. Another installation's is kept (Windows setup proof).
{
  const none = isolated("remove-absent");
  const absentRemoval = await request(none, "remove-service");
  assert.equal(absentRemoval.ok, true, JSON.stringify(absentRemoval));
  assert.equal((absentRemoval.result as { state?: string } | undefined)?.state, "absent");
  assert.deepEqual(operations(none.calls), [], "with no recorded service, removal runs no native step");
  checkInstallation(control);
  const before = operations(control.calls).length;
  const removal = await request(control, "remove-service", 150_000);
  assert.equal(removal.ok, true, JSON.stringify(removal));
  assert.equal((removal.result as { state?: string } | undefined)?.state, "removed");
  const steps = operations(control.calls).slice(before);
  assert.ok(steps.includes("stop") && steps.includes("disable"), `removal stops and disables the recorded unit: ${steps.join(",")}`);
  assert.ok(!existsSync(control.receipt) && !existsSync(control.unit), "removal deletes the receipt and the unit");
  const again = await request(control, "remove-service");
  assert.equal((again.result as { state?: string } | undefined)?.state, "absent", "a second removal finds nothing");
  // The sign-in outlives the service, so the app asks for the service back and not for another sign-in.
  const idpUrl = "https://id.example.com/api/auth", signedOut = await request(control, "status");
  saveIdpSession(join(control.dir, "cotal"), idpUrl, { token: "smoke-session", sub: "ada", label: "ada@example.com", expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  const signedIn = await request(control, "status");
  assert.deepEqual([signedOut, signedIn].map(({ error }) => [error?.code, error?.detail?.account]), [["NOT_RUNNING", undefined], ["NOT_RUNNING", { idpUrl, label: "ada@example.com" }]], "a removed service names the account that is still signed in");
  console.log("remove-service: nothing recorded is left alone; this installation's service is removed");
}

// A recorded service whose package was removed, as `npm uninstall -g` does: the bridge says so only for a service that is down and that nobody
// stopped, whose runtime is there and whose package is gone from a folder that is still there. Never for a stopped service, a link, a folder
// where the program was, a path that can't be searched or a package folder that is not there, and reading changes nothing.
{
  const gone = isolated("program-removed");
  const goneContext = JSON.parse(readFileSync(join(gone.dir, "context.json"), "utf8"));
  writeFileSync(join(gone.dir, "context.json"), JSON.stringify({ ...goneContext, observeMissingUnit: true }), { mode: 0o600 });
  const modules = join(gone.dir, "prefix", "lib", "node_modules"), packageDir = join(modules, "cotal-ai"), program = join(packageDir, "dist", "cotal.js"), runtime = join(gone.dir, "prefix", "node");
  const lay = () => { mkdirSync(dirname(program), { recursive: true }); writeFileSync(program, "x"); writeFileSync(runtime, "x"); };
  const take = () => rmSync(packageDir, { recursive: true, force: true });
  lay();
  const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${runtime}" "${program}" daemon serve\nRestart=always\n`;
  mkdirSync(dirname(gone.unit), { recursive: true, mode: 0o700 });
  writeFileSync(gone.unit, source, { mode: 0o600 });
  writeFileSync(gone.receipt, JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: gone.unit, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
  const detail = async (stopped = false) => {
    const reply = await request(gone, "status");
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "NOT_RUNNING");
    assert.equal(reply.error?.message, stopped ? "You stopped the background service. Start it to run agents on this computer again."
      : "The background service is installed but stopped. Choose Start service to start it.");
    return reply.error?.detail;
  };
  const settingsFiles = [join(gone.dir, "cotal", "daemon", "mcp-from-cloud.json"), join(gone.dir, "cotal", "daemon", "skills-from-cloud.json"), join(gone.dir, "cotal", "daemon", "agent-apps-from-cloud.json"), join(gone.dir, "cotal", "update-settings.json")];
  const settings = [{ v: 1, allow: false }, { v: 1, allow: false }, { v: 1, allow: false }, { v: 1, auto: false, notify: false }];
  settingsFiles.forEach((file, at) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, `${JSON.stringify(settings[at])}\n`, { mode: 0o600 }); });
  const kept = settingsFiles.map(file => readFileSync(file, "utf8"));
  assert.deepEqual(await detail(), { installed: true }, "the program is there: the service is installed and down, and nothing says removed");
  const before = operations(gone.calls).length;
  const originalReceipt = readFileSync(gone.receipt, "utf8");
  const unchanged = () => {
    assert.deepEqual(operations(gone.calls).slice(before).filter(operation => nativeChanges.has(operation)), []);
    assert.equal(readFileSync(gone.unit, "utf8"), source);
    assert.equal(readFileSync(gone.receipt, "utf8"), originalReceipt);
  };

  take();
  assert.deepEqual(await detail(), { installed: true, programRemoved: true }, "the package was removed and its folder is still there");

  // A link at the package folder leads nowhere, as `npm link` and pnpm leave it, which a working installation behind a link can also look like.
  symlinkSync(join(gone.dir, "nowhere"), packageDir);
  assert.deepEqual(await detail(), { installed: true }, "a link that leads nowhere is not a removed package");
  unchanged();
  rmSync(packageDir, { force: true });

  // The package folder is there and its program is not: broken, not removed.
  mkdirSync(join(packageDir, "dist"), { recursive: true });
  assert.deepEqual(await detail(), { installed: true }, "a package folder without its program is broken, and the question stays");
  rmSync(packageDir, { recursive: true, force: true });
  assert.deepEqual(await detail(), { installed: true, programRemoved: true });

  // The folder that held the package is not there: a volume that is not mounted, a prefix that is not there yet.
  const held = dirname(modules);
  renameSync(held, `${held}-away`);
  assert.ok(existsSync(runtime), "the runtime still exists, so only the missing package ancestor can prevent classification");
  assert.deepEqual(await detail(), { installed: true }, "a missing volume is not a removed package: its folder is not there either");
  unchanged();
  renameSync(`${held}-away`, held);
  assert.deepEqual(await detail(), { installed: true, programRemoved: true });

  // The folder is there and can't be read.
  if (process.getuid?.() !== 0) {
    chmodSync(modules, 0o000);
    try {
      assert.deepEqual(await detail(), { installed: true }, "a folder that can't be read is not a removed package");
      unchanged();
    } finally { chmodSync(modules, 0o700); }
  }

  // A folder where the program was, and a program that is there but broken.
  mkdirSync(program, { recursive: true });
  assert.deepEqual(await detail(), { installed: true }, "a folder where the program was can't be told");
  rmSync(packageDir, { recursive: true, force: true });
  lay();
  writeFileSync(program, "");
  assert.deepEqual(await detail(), { installed: true }, "a program that is there but broken is not removed, and the question stays");
  unchanged();

  // The runtime is gone too: the app's service and a shell installation's go with their runtime, and that is not a removed package.
  take();
  rmSync(runtime);
  assert.deepEqual(await detail(), { installed: true }, "the runtime is gone as well, so nothing here says that a package was removed from a working installation");
  writeFileSync(runtime, "x");
  assert.deepEqual(await detail(), { installed: true, programRemoved: true }, "and with the runtime back it is the removed package again, the state the plan below reads");

  const stopMark = join(gone.dir, "cotal", "daemon", "service-stopped-by-you");
  writeFileSync(stopMark, "stopped\n", { mode: 0o600 });
  assert.deepEqual(await detail(true), { installed: true, stopped: "by-you" }, "a service the person stopped is never called removed");
  type OwnerPlan = { digest: string; steps: { step: string; outcome: string; consent?: string; removed?: boolean; found: string }[] };
  const readPlan = async () => {
    const reply = await request(gone, "repair-plan");
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const plan = reply.result as unknown as OwnerPlan;
    const owner = plan.steps.find(step => step.step === "service-owner")!;
    assert.ok(owner);
    return { plan, owner };
  };
  const stoppedOwner = (await readPlan()).owner;
  assert.deepEqual([stoppedOwner.consent, stoppedOwner.removed], ["takeover", undefined], "repair also withholds automatic takeover for a person's stop");
  unchanged();
  rmSync(stopMark);

  assert.equal(operations(gone.calls).slice(before).some(operation => nativeChanges.has(operation)), false, "reading changes nothing in the service manager");
  const { plan, owner } = await readPlan();
  assert.deepEqual([owner.outcome, owner.consent, owner.removed], ["fix", "takeover", true], JSON.stringify(owner));
  assert.equal(owner.found, "The background service points at a copy of Cotal that can't run from where it is now.");
  // Recreating just the package directory changes only removal evidence. The entry is still missing.
  mkdirSync(packageDir);
  const changed = await readPlan();
  assert.equal(changed.owner.removed, undefined);
  assert.deepEqual({ ...changed.owner, removed: true }, owner);
  const stale = await request(gone, { op: "repair-apply", digest: plan.digest, consent: ["takeover"] });
  assert.deepEqual([stale.ok, stale.error?.code, stale.error?.native?.code, stale.error?.message],
    [false, "CONFLICT", "PLAN_CHANGED", "this computer changed since it was checked; nothing was changed"]);
  unchanged();
  assert.deepEqual(settingsFiles.map(file => readFileSync(file, "utf8")), kept, "the choices about MCP servers, skills and updates read the same after");
  console.log("program-removed: the bridge says removed only for a service that is down, not stopped, whose runtime is there and whose package is gone from a folder that is still there; the plan moves it");
}

console.log(`daemon-desktop-install: passed; isolated evidence retained at ${root}`);
