import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { appliedUpdateSummary } from '../src/app-update.ts';

const execute = promisify(execFile);
assert.equal(process.platform, 'win32');
assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
const root = join(process.env.RUNNER_TEMP, 'win-updater-build');
const out = join(process.env.RUNNER_TEMP, 'win-updater-result');
mkdirSync(out, { recursive: true });
const build = JSON.parse(readFileSync(join(root, 'build-result.json'), 'utf8'));
assert.equal(build.debug, true);
const driver = fileURLToPath(new URL('win-updater-driver.ps1', import.meta.url));
const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const installDir = join(process.env.LOCALAPPDATA, 'Cotal');
const setupHome = join(process.env.LOCALAPPDATA, 'CotalSetup');
const inflightRecord = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-update-inflight.json');
const listingArm = join(dirname(inflightRecord), 'desktop-hold-listing');
const listingArmed = join(dirname(inflightRecord), 'desktop-listing-armed');
const listingHeld = join(dirname(inflightRecord), 'desktop-listing-held');
const serviceArm = join(dirname(inflightRecord), 'desktop-hold-service');
const serviceHeld = join(dirname(inflightRecord), 'desktop-service-held');
const serviceReleased = join(dirname(inflightRecord), 'desktop-service-released');
const readJobsExited = join(dirname(inflightRecord), 'desktop-read-jobs-exited');
const appExe = join(installDir, 'cotal-desktop.exe');
const node = join(installDir, 'node.exe');
const runtime = join(installDir, 'runtime');
const cli = join(runtime, 'dist', 'cotal.js');
const rawPathEntries = (process.env.PATH ?? '').split(delimiter).filter(entry => entry !== '');
const inheritedPath = rawPathEntries.filter(entry => isAbsolute(entry));
const droppedPath = rawPathEntries.filter(entry => !isAbsolute(entry));
const env = { ...process.env, PATH: [dirname(node), ...inheritedPath].join(delimiter), COTAL_SKIP_CONNECTOR_SEED: '1', COTAL_TELEMETRY: 'off', DO_NOT_TRACK: '1' };
for (const key of Object.keys(env)) {
  if ((key.startsWith('COTAL_') && key !== 'COTAL_SKIP_CONNECTOR_SEED' && key !== 'COTAL_TELEMETRY') || key.startsWith('TAURI_SIGNING_') || key.toLowerCase() === 'psmodulepath') {
    delete env[key];
  }
}

let mode = 'publication';
let targetHop = 'N1';
const requests = [];
const n1Bytes = readFileSync(join(root, 'N1-setup.exe'));
const n1Signature = readFileSync(join(root, 'N1-setup.exe.sig'), 'utf8').trim();
const n2Bytes = readFileSync(join(root, 'N2-setup.exe'));
const n2Signature = readFileSync(join(root, 'N2-setup.exe.sig'), 'utf8').trim();
const invalidBytes = readFileSync(join(root, 'invalid-install.exe'));
const invalidSignature = readFileSync(join(root, 'invalid-install.exe.sig'), 'utf8').trim();

const server = createServer((req, res) => {
  requests.push({ at: Date.now(), path: req.url, mode, targetHop });
  const version = targetHop === 'N2' ? '0.164.10' : '0.164.9';
  const activeBytes = targetHop === 'N2' ? n2Bytes : n1Bytes;
  const activeSignature = targetHop === 'N2' ? n2Signature : n1Signature;
  if (req.url === '/latest.json') {
    if (mode === 'publication') { res.writeHead(404); res.end(); return; }
    const sig = mode === 'install-error' ? invalidSignature : mode === 'bad-signature' ? activeSignature.slice(0, -8) + 'AAAAAAAA' : activeSignature;
    const entry = { url: 'http://127.0.0.1:43189/update.exe', ...(mode === 'missing-signature' ? {} : { signature: sig }) };
    const manifest = { version, platforms: { 'windows-x86_64': entry, 'windows-x86_64-nsis': entry } };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(manifest));
    return;
  }
  if (req.url === '/update.exe') {
    const responseBytes = mode === 'install-error' ? invalidBytes : activeBytes;
    res.setHeader('content-length', responseBytes.length);
    if (mode === 'slow') {
      let offset = 0;
      const timer = setInterval(() => {
        const next = Math.min(activeBytes.length, offset + Math.ceil(activeBytes.length / 40));
        res.write(activeBytes.subarray(offset, next));
        offset = next;
        if (offset === activeBytes.length) { clearInterval(timer); res.end(); }
      }, 500);
      res.on('close', () => clearInterval(timer));
      return;
    }
    if (mode === 'interrupted') { res.write(activeBytes.subarray(0, Math.floor(activeBytes.length / 3))); res.destroy(); return; }
    res.end(responseBytes);
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise(resolveListen => server.listen(43189, '127.0.0.1', resolveListen));

const records = [];
const record = (name, value) => {
  records.push({ name, at: new Date().toISOString(), value });
  writeFileSync(join(out, 'observations.json'), JSON.stringify(records, null, 2));
};
record('runner PATH filter', { droppedCount: droppedPath.length, dropped: droppedPath });

const run = async (command, args, options = {}) => {
  const result = await execute(command, args, { env, windowsHide: true, timeout: 240_000, maxBuffer: 4 * 1024 * 1024, ...options });
  return result.stdout;
};
const call = async (...args) => {
  let raw;
  try { raw = await run(node, [cli, ...args, '--json']); }
  catch (error) {
    if (typeof error.stdout === 'string' && error.stdout.trim()) raw = error.stdout;
    else throw error;
  }
  const envelope = JSON.parse(raw);
  return { ...envelope, ok: envelope.outcome === 'ok' };
};
let observeRefusalRow = false;
const ui = async (operation, targetId = '') => {
  if (operation === 'click') stopOnDrainTimeout();
  const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver, '-AppPath', appExe, '-Operation', operation];
  if (targetId) args.push('-TargetId', targetId);
  if (observeRefusalRow) args.push('-ObserveUpdateRow');
  const result = JSON.parse(await run(ps, args, { timeout: 90_000 }));
  if (observeRefusalRow) {
    if (result.beforeSettings) {
      record('stray refusal Home before Settings', result.beforeSettings);
      assert.ok(result.beforeSettings.appliedSummary, 'The reopened app must show its refused update on Home');
    }
    if (result.updateRow) record('stray refusal update row', { operation, targetId, ...result.updateRow });
    if (operation === 'click' && targetId === 'restart-update') observeRefusalRow = false;
  }
  if (operation === 'click' || operation === 'settings' || operation === 'close' || (operation === 'text' && result?.mainScreenWait?.waitedMs > 0)) {
    record(`ui ${[operation, targetId].filter(Boolean).join(' ')}`, result);
  }
  if (operation === 'click') stopOnDrainTimeout();
  return operation === 'text' ? result.text : result;
};
function readInFlightOperations() {
  try {
    const names = JSON.parse(readFileSync(inflightRecord, 'utf8'));
    if (Array.isArray(names) && names.every(name => typeof name === 'string' && /^[a-z]+(?:-[a-z]+)*$/.test(name))) return names;
  } catch { /* No readable drain-timeout record. */ }
  return null;
}
function stopOnDrainTimeout() {
  const names = readInFlightOperations();
  if (names === null) return;
  const message = names.length === 0
    ? 'Restart to update was turned away, nothing in flight at the snapshot.'
    : 'Restart to update was turned away while app requests were still in flight.';
  throw Object.assign(new Error(message), { inFlightOperations: names });
}
async function until(name, observe, accept, timeout = 240_000) {
  const deadline = Date.now() + timeout;
  let last, lastGood;
  do {
    stopOnDrainTimeout();
    let accepted = false;
    try { last = await observe(); lastGood = last; accepted = accept(last); }
    catch (error) { last = { error: error.message }; }
    stopOnDrainTimeout();
    if (accepted) { record(name, last); return last; }
    await delay(500);
  } while (Date.now() < deadline);
  record(`${name} timeout`, { last, lastGood });
  throw new Error(`${name} did not complete: ${JSON.stringify({ last, lastGood })}`);
}
const launchApp = (args = []) => {
  const child = spawn(appExe, args, { env, detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return child.pid;
};
const quitApp = async name => {
  const current = await ui('describe');
  await ui('quit');
  await until(name, () => { try { process.kill(current.pid, 0); return false; } catch { return true; } }, Boolean, 30_000);
};
const installed = () => JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
// A new terminal: PATH from the registry, the machine PATH then the user PATH, as Explorer builds it.
// The installer puts the app's cotal command on the user PATH.
const terminalCotal = async () => {
  const path = (await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')"])).trim();
  const fresh = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  return (await run(join(process.env.SystemRoot, 'System32', 'cmd.exe'), ['/d', '/c', 'cotal --version'], { env: { ...fresh, Path: path } })).trim();
};
const readSetupResult = () => {
  const file = join(setupHome, 'result.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
};

function receiptObservationLines() {
  const path = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-receipt-observation.log');
  return existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter(line => /^(startup mutexFound=(true|false)|pageLoad count=\d+) recordPresent=(true|false)$/.test(line)) : [];
}

function assertReceiptStarts(label, previousCount) {
  const starts = receiptObservationLines().filter(line => line.startsWith('startup ')).slice(previousCount);
  record(label, starts);
  assert.ok(starts.length > 0, 'Expected an app startup observation after setup');
  assert.equal(starts[0], 'startup mutexFound=false recordPresent=true');
}

const receiptStartCount = () => receiptObservationLines().filter(line => line.startsWith('startup ')).length;

const recoveryMode = process.env.WIN_UPDATER_INSTALL_AGAIN;
const installAgainProof = ['automatic', 'manual'].includes(recoveryMode);
const readHandover = () => {
  const file = join(setupHome, 'service-update.json');
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};
const drainCount = () => {
  const file = join(setupHome, 'helper.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(line => line.includes('"mode":"drain","code":0')).length : 0;
};

async function interruptCopy(previousApp) {
  const target = join(runtime, 'package.json');
  const previousDrains = drainCount();
  const previousStarts = receiptStartCount();
  const script = `$f=[IO.File]::Open('${target.replaceAll("'", "''")}','Open','Read','None'); try { Start-Sleep -Seconds 600 } finally { $f.Close() }`;
  let holder;
  let cancelled = false;
  const hold = until('new update drain completed', async () => drainCount(), count => cancelled || count > previousDrains, 120_000).then(() => {
    if (cancelled) return;
    holder = spawn(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { env, windowsHide: true, stdio: 'ignore' });
    record('copy file holder started', { target, pid: holder.pid });
  });
  // Attach a rejection handler while the UI press is pending.
  hold.catch(() => {});
  try {
    await ui('click', 'restart-update');
    await hold;
    await until('setup stopped partway with code 25', async () => readSetupResult(), value => value?.toVersion === '0.164.9' && value.code === 25);
    const held = await until('setup identifies the held file and process', async () => readFileSync(join(setupHome, 'stopped-partway.txt'), 'utf8'), text => text.split(/\r?\n/).some(line => line.startsWith('runtime\\package.json: ') && line.endsWith(`(${holder.pid})`)));
    record('interrupted copy evidence', { held, handover: readHandover() });
    assert.equal(readHandover()?.phase, 'copying');
    if (recoveryMode === 'manual') {
      await until('automatic retry downloaded', async () => requests.filter(item => item.path === '/update.exe').length, count => count === 2);
      await until('automatic retry failed while file remains held', async () => ({ result: readSetupResult(), drains: drainCount() }), value => value.drains > previousDrains + 1 && value.result?.code === 25, 240_000);
      record('automatic recovery still held', readSetupResult());
    } else {
      // Release while the first installer is still recording held-file diagnostics, before its relaunch.
      record('automatic recovery holder release', { pid: holder.pid });
    }
  } finally {
    cancelled = true;
    await hold.catch(() => {});
    if (holder && holder.exitCode === null && holder.signalCode === null) {
      const ended = new Promise(resolveExit => holder.once('exit', resolveExit));
      holder.kill();
      await ended;
    }
  }
  if (recoveryMode === 'manual') {
    await until('interrupted update reopened visible app', () => ui('describe'), value => value.visible && value.pid !== previousApp.pid);
    await until('main card offers Install again', () => ui('text', 'recover'), text => text === 'Install again');
    record('interrupted update main view', await ui('dump'));
  }
  return previousStarts;
}

async function recoverInterruptedCopy() {
  const priorDownloads = requests.filter(item => item.path === '/update.exe').length;
  if (recoveryMode === 'manual') await ui('click', 'recover');
  try {
    // Starting the installed CLI during setup would hold the very runtime being replaced.
    await until('Install again completes setup', async () => readSetupResult(), value => value?.toVersion === '0.164.9' && value.code === 0, 240_000);
    await until('Install again restores service', () => call('daemon', 'status'), value => value.ok && value.result.version === '0.164.9' && value.result.state === 'ready' && (!readHandover() || readHandover().phase === 'ready'), 240_000);
  } finally {
    record('Install again download requests', { before: priorDownloads, after: requests.filter(item => item.path === '/update.exe').length });
    record('Install again final setup', { setup: readSetupResult(), handover: readHandover(), version: installed() });
    try { record('Install again final service', await call('daemon', 'status')); } catch (error) { record('Install again final service error', error.message); }
    try { record('Install again final UI', await ui('dump')); } catch (error) { record('Install again final UI error', error.message); }
  }
}

/** Setup's last step is ended before it checked a file or after the check, with the service still off. Then the app starts: as at sign-in, or as
 *  setup starts it again after an update, where the update's record says whether its window opens, or by hand. It finishes setup by itself,
 *  and a window that is open meanwhile says that setup runs. Last, files are damaged after the check, or before setup copied any. Then it
 *  starts nothing and says what to do. */
async function proveLastStepFinishes() {
  const target = join(root, 'N1-setup.exe');
  const preload = new URL('win-updater-interrupt-finish.mjs', import.meta.url).href;
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const endLastStep = async (name, before) => {
    const marker = join(out, `${name}.json`);
    await assert.rejects(() => run(target, ['/S', '/UPDATE'], { env: { ...env, NODE_OPTIONS: `--import=${preload}`, WIN_UPDATER_INTERRUPT_MARKER: marker, WIN_UPDATER_INTERRUPT_BEFORE: before }, timeout: 420_000 }));
    const service = await nativeService();
    record(`${name}: last step ended`, { interrupted: JSON.parse(readFileSync(marker, 'utf8')), handover: readHandover(), service, version: installed() });
    assert.deepEqual([installed(), readHandover()?.phase, service.enabled, service.instances], ['0.164.9', before === 'enable' ? 'ready' : 'copying', false, 0]);
  };
  const endApp = async pid => { process.kill(pid); await until('app ended', async () => alive(pid), value => !value, 30_000); };
  mode = 'valid';
  const updateRecord = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-apply.json');
  for (const [name, before, args, reopen] of [['no file checked', 'inspect', ['--background']], ['service still off', 'enable', ['--background'], true], ['quiet update', 'inspect', [], false], ['opened by hand', 'enable', []]]) {
    await endLastStep(name, before);
    if (reopen !== undefined) writeFileSync(updateRecord, JSON.stringify({ schema: 1, from: '0.164.8', target: '0.164.9', phase: 'installing', reopen, relaunchPending: true, reason: null }));
    const app = launchApp(args), shown = reopen ?? !args.includes('--background');
    if (reopen === undefined && shown) await until(`${name}: says that setup runs`, () => ui('dump'), value => value.pid === app && value.nodes.some(row => row.text.includes('Installing Cotal')), 60_000);
    await until(`${name}: service runs again`, () => call('daemon', 'status'), value => value.ok && value.result.version === '0.164.9' && value.result.state === 'ready' && readHandover() === null);
    const window = await ui('describe');
    record(`${name}: finished`, { setup: readSetupResult(), service: await nativeService(), window });
    assert.deepEqual([readSetupResult()?.code, window.pid, window.visible], [0, app, shown], 'finished by the app that runs now, with its window as the update left it');
    // The app takes the update's record away once it has read it. One that stayed would decide for the next app whether its window opens.
    if (reopen !== undefined) await until(`${name}: result read`, async () => existsSync(updateRecord), value => !value);
    if (reopen) {
      await until(`${name}: says that it updated`, () => ui('text', 'applied-update'), text => text === 'Updated to Cotal 0.164.9.');
      const view = await ui('dump');
      record(`${name}: main view`, view);
      assert.deepEqual(view.nodes.filter(row => ['Download installer', 'Install again'].includes(row.text)), [], 'nothing asks for the installer again');
    }
    await endApp(app);
  }
  const last = JSON.parse(readFileSync(join(runtime, 'desktop-runtime.json'), 'utf8')).files.at(-1).path;
  for (const [name, before, file, phase] of [['damaged file', 'enable', last], ['damaged package', 'enable', 'package.json'], ['damaged before the copy', 'inspect', last, 'preparing']]) {
    await endLastStep(name, before);
    if (phase) writeFileSync(join(setupHome, 'service-update.json'), JSON.stringify({ ...readHandover(), phase }));
    writeFileSync(join(runtime, file), 'damaged');
    const app = launchApp(['--background']);
    await until(`${name}: window opened`, () => ui('describe'), value => value.pid === app && value.visible);
    await until(`${name}: offers the installer`, () => ui('text', 'recover'), text => text === 'Download installer');
    record(`${name}: main view`, await ui('dump'));
    const service = await nativeService();
    record(`${name}: refused`, { setup: readSetupResult(), handover: readHandover(), service });
    assert.deepEqual([readSetupResult()?.code, readHandover()?.phase, service.enabled, service.instances], [21, phase ?? 'copying', false, 0]);
    if (file === last) assert.ok(readSetupResult().message.includes(file), 'the refusal names the damaged file');
    await endApp(app);
  }
  await run(target, ['/S', '/UPDATE'], { timeout: 420_000 });
  await until('damaged files: installer repaired them', () => call('daemon', 'status'), value => value.ok && value.result.version === '0.164.9' && value.result.state === 'ready' && readHandover() === null);
  assert.equal(requests.filter(item => item.path === '/update.exe').length, 0, 'the app downloaded nothing');
}

let fixture, seat, manager;
let seatStarted = false;
let serviceInstalled = false;
let appInstalled = false;
let cleanupError;
let proofError;
const resumeServiceProof = process.env.WIN_UPDATER_RESUME_SERVICE === '1';
async function nativeService(action = 'inspect', version = '0.164.9', directory = installDir) {
  const script = fileURLToPath(new URL('../src-tauri/installers/service-task.ps1', import.meta.url));
  const result = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action], { env: { ...env, COTAL_SETUP_ROOT: directory, COTAL_SETUP_VERSION: version } });
  return action === 'inspect' ? JSON.parse(result) : result.trim();
}
async function proveResumeGuards() {
  const statePath = join(setupHome, 'service-update.json');
  const helper = fileURLToPath(new URL('../src-tauri/installers/service-update.mjs', import.meta.url));
  await run(process.execPath, [helper, 'prepare', installDir, '0.164.9']);
  await nativeService('enable');
  rmSync(statePath);
  const stopped = await nativeService();
  assert.equal(stopped.enabled, true);
  assert.equal(stopped.instances, 0);
  const marker = join(out, 'stopped-finish-interruption.json');
  const preload = new URL('win-updater-interrupt-finish.mjs', import.meta.url).href;
  const target = join(root, 'N1-setup.exe');
  await assert.rejects(() => run(target, ['/S', '/UPDATE'], { env: { ...env, NODE_OPTIONS: `--import=${preload}`, WIN_UPDATER_INTERRUPT_MARKER: marker }, timeout: 420_000 }));
  assert.equal(JSON.parse(readFileSync(marker, 'utf8')).state.running, false);
  await run(target, ['/S', '/UPDATE'], { timeout: 420_000 });
  const after = await nativeService();
  assert.equal(after.enabled, true);
  assert.equal(after.instances, 0);
  record('previously stopped service remains stopped', { before: stopped, after });

  const foreign = join(root, 'foreign-installation');
  mkdirSync(foreign, { recursive: true });
  const own = await nativeService();
  assert.equal((await nativeService('inspect', '0.164.9', foreign)).foreign, true);
  writeFileSync(statePath, JSON.stringify({ schema: 1, installPath: foreign, targetVersion: '0.164.9', phase: 'ready', installed: true, running: true, taskEnabled: true, receiptDigest: own.receiptDigest }));
  try {
    await assert.rejects(() => nativeService('recover', '0.164.9', foreign), /owned task changed/i);
    assert.deepEqual(await nativeService(), own);
    assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).phase, 'ready');
    record('foreign task was not touched by recovery', { before: own, after: await nativeService() });
  } finally { rmSync(statePath, { force: true }); }
}
async function proveResumeService() {
  const target = join(root, 'N1-setup.exe');
  const marker = join(out, 'finish-interruption.json');
  const preload = new URL('win-updater-interrupt-finish.mjs', import.meta.url).href;
  const initial = await nativeService();
  assert.ok(initial.installed && initial.enabled && initial.instances === 1);
  let firstCode = 0;
  try {
    await run(target, ['/S', '/UPDATE'], { env: { ...env, NODE_OPTIONS: `--import=${preload}`, WIN_UPDATER_INTERRUPT_MARKER: marker }, timeout: 420_000 });
  } catch (error) {
    firstCode = error.code;
  }
  assert.ok(existsSync(marker), `Installer never reached the pre-enable interruption; exit ${firstCode}`);
  assert.notEqual(firstCode, 0);
  const interrupted = JSON.parse(readFileSync(marker, 'utf8'));
  const statePath = join(setupHome, 'service-update.json');
  const handover = JSON.parse(readFileSync(statePath, 'utf8'));
  const disabled = await nativeService();
  record('interrupted finish before enabling service', { firstCode, interrupted, handover, disabled, setup: readSetupResult() });
  assert.ok(handover.running && handover.taskEnabled);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.instances, 0);
  assert.equal(installed(), '0.164.9');
  await run(target, ['/S', '/UPDATE'], { timeout: 420_000 });
  const rerun = readSetupResult();
  const native = await nativeService();
  const service = await call('daemon', 'status');
  record('installer rerun after interrupted finish', { rerun, native, service, handover: existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null });
  assert.equal(rerun?.code, 0);
  assert.equal(native.enabled, true, `Rerun must enable the original service: ${JSON.stringify({ rerun, native, service })}`);
  await until('rerun restored ready service', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.9' && reply.result.state === 'ready');
  assert.equal(existsSync(statePath), false);
  await proveResumeGuards();
  writeFileSync(join(out, 'result.json'), JSON.stringify({ source: build.source, passed: true, rerun, native }, null, 2));
}
const idleManagerProof = process.env.WIN_UPDATER_IDLE_MANAGER === '1';
const automaticAgentRetryProof = process.env.WIN_UPDATER_AUTOMATIC_AGENT_RETRY === '1';
/** A copy of the installed node.exe outside the installation, for a seat with no program under it. */
function outsideNode() {
  const copy = join(process.env.RUNNER_TEMP, 'outside-installation', 'node.exe');
  mkdirSync(dirname(copy), { recursive: true });
  if (!existsSync(copy)) writeFileSync(copy, readFileSync(node));
  return copy;
}
async function managerTaskCount() {
  const raw = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "@(Get-ScheduledTask -TaskName 'cotal-manager-*' -ErrorAction SilentlyContinue).Count"]);
  return Number(raw.trim());
}
async function seatAnswers(label, pid) {
  const status = await until(`${label}: seat listed`, () => call('daemon', 'status'), reply => reply.ok && reply.result.agents?.some(row => row.space === fixture.space && row.state === 'read' && row.agents.some(agent => agent.name === 'upgrade_fixture')));
  const agent = status.result.agents.find(row => row.space === fixture.space).agents.find(item => item.name === 'upgrade_fixture');
  const peer = await fixture.openPeer();
  assert.equal(await peer.exchangeMessage(agent.id, `hosted-update:${label}`), `${pid}:hosted-update:${label}`, `${label}: the seat answers a request`);
}
/** The two seat cases run in one dispatch. Each prints its start and end line with the expected and observed setup
 *  code, and a failure in one never stops the other; the proof fails at the end if either did. */
const seatCases = [];
async function seatCase(name, expected, body) {
  console.log(`CASE ${name} start: expected setup code ${expected}`);
  const entry = { name, expected, observed: null, passed: false };
  seatCases.push(entry);
  try { await body(code => { entry.observed = code; }); entry.passed = true; }
  catch (error) { entry.error = error.message; record(`${name} failed`, { message: error.message, stack: error.stack, setup: readSetupResult() }); }
  console.log(`CASE ${name} end: expected setup code ${expected}, observed ${entry.observed ?? 'none'}, ${entry.passed ? 'passed' : `FAILED: ${entry.error}`}`);
  writeFileSync(join(out, 'seat-cases.json'), JSON.stringify(seatCases, null, 2));
}
async function managerTaskProcesses() {
  const prefix = `${installDir}\\daemon\\mr\\`.replaceAll("'", "''");
  const script = `$rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${prefix}',[StringComparison]::OrdinalIgnoreCase) } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine); ConvertTo-Json -InputObject $rows -Compress`;
  const raw = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]);
  return raw.trim() ? JSON.parse(raw) : [];
}
async function proveIdleManagerUpdate(previous, processBirth) {
  const before = await until('idle Manager and no agents before update', () => call('daemon', 'status'), reply => reply.ok && reply.result.managers?.some(item => item.space === fixture.space && item.state === 'answering' && item.pid === previous.pid) && reply.result.agents?.length > 0 && reply.result.agents.every(row => row.state === 'read' && row.agents.length === 0));
  const birth = await processBirth(previous.pid);
  assert.ok(birth);
  const tasks = await managerTaskProcesses();
  assert.ok(tasks.some(row => row.CommandLine?.includes('manager-custodian')), 'Expected a real retained Manager custodian under the default installation root');
  const taskLifetimes = await Promise.all(tasks.map(async row => ({ ...row, birth: await processBirth(row.ProcessId) })));
  for (const row of taskLifetimes) assert.ok(row.birth);
  record('idle Manager before update', { manager: previous, birth, taskLifetimes, service: before });
  await ui('click', 'restart-update');
  await until('idle Manager update downloaded and verified', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
  const stray = spawn(node, ['-e', 'setInterval(()=>{},1000)'], { env, windowsHide: true, stdio: 'ignore' });
  const beforeStray = receiptStartCount();
  try {
    await ui('click', 'restart-update');
    const refusal = await until('stray installed node refused', async () => readSetupResult(), value => value?.toVersion === '0.164.9' && value.code === 21);
    assert.match(refusal.message, new RegExp(`node\\.exe \\(${stray.pid}\\)`));
    assert.equal(installed(), '0.164.8');
    assert.equal(await processBirth(previous.pid), birth);
  } finally {
    if (stray.exitCode === null && stray.signalCode === null) { const ended = new Promise(resolveExit => stray.once('exit', resolveExit)); stray.kill(); await ended; }
  }
  observeRefusalRow = true;
  await until('app returned after stray refusal', () => ui('describe'), value => value.visible);
  await ui('settings');
  assertReceiptStarts('stray refusal receipt startup', beforeStray);
  await ui('click', 'check-updates');
  await until('candidate after stray refusal', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('Close it, then choose Try again.'));
  const occupied = await seat.spawn(previous.instanceId);
  seatStarted = true;
  const occupiedBirth = await processBirth(occupied.pid);
  const beforeOccupied = receiptStartCount();
  const occupiedRefusal = await observeOccupiedSubmission();
  assert.equal(occupiedRefusal.activeAgents, 1);
  assert.equal(await processBirth(occupied.pid), occupiedBirth);
  assert.equal(await processBirth(previous.pid), birth);
  assert.equal((await call('daemon', 'status')).result.pid, before.result.pid);
  await seat.stop(previous.instanceId); seatStarted = false;
  await until('agent cleared', () => call('daemon', 'status'), reply => reply.ok && reply.result.agents?.every(row => row.state === 'read' && row.agents.length === 0));
  await until('app returned after occupied refusal', () => ui('describe'), value => value.visible);
  await ui('settings');
  assertReceiptStarts('occupied refusal receipt startup', beforeOccupied);
  await ui('click', 'check-updates');
  await observeAfterDespawn();
  await submitUpdate('idle retry');
  const setup = await until('idle Manager update setup returned', async () => readSetupResult(), value => value?.toVersion === '0.164.9' && value.code === 0);
  const after = await call('daemon', 'status');
  const afterTasks = await Promise.all((await managerTaskProcesses()).map(async row => ({ ...row, birth: await processBirth(row.ProcessId) })));
  const afterManager = after.result?.managers?.find(row => row.space === fixture.space);
  record('idle Manager setup result and lifetime', { setup, managerBirth: await processBirth(previous.pid), manager: afterManager, tasks: afterTasks, service: after });
  assert.equal(setup.code, 0, `Update with idle Manager must succeed: ${JSON.stringify(setup)}`);
  assert.equal(installed(), '0.164.9');
  const ready = await until('updated service sees same idle Manager instance', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.9' && reply.result.state === 'ready' && reply.result.managers?.some(item => item.space === fixture.space && item.state === 'answering' && item.instanceId === previous.instanceId && item.restarts === 0), 60_000);
  assert.ok(Date.now() - Date.parse(ready.result.startedAt) <= 60_000, 'Manager must answer within sixty seconds of service start');
  assert.notEqual(await processBirth(previous.pid), birth);
  for (const row of taskLifetimes) assert.notEqual(await processBirth(row.ProcessId), row.birth);
  const newTasks = await managerTaskProcesses();
  for (const row of newTasks) assert.ok(!taskLifetimes.some(old => old.ExecutablePath.toLowerCase() === row.ExecutablePath.toLowerCase()), 'Old retained runtime must no longer run');
  const joined = await seat.spawn(previous.instanceId);
  seatStarted = true;
  const joinedStatus = await until('agent joined on updated Manager', () => call('daemon', 'status'), reply => reply.ok && reply.result.agents?.some(row => row.space === fixture.space && row.state === 'read' && row.agents.some(agent => agent.name === joined.name)));
  const agent = joinedStatus.result.agents.find(row => row.space === fixture.space).agents.find(agent => agent.name === joined.name);
  const peer = await fixture.openPeer();
  assert.equal(await peer.exchangeMessage(agent.id, 'hosted-update:idle-restarted'), `${joined.pid}:hosted-update:idle-restarted`);
  writeFileSync(join(out, 'result.json'), JSON.stringify({ source: build.source, passed: true, idleManager: previous, setup }, null, 2));
}
async function submitUpdate(label) {
  const previous = await ui('describe');
  await ui('click', 'restart-update');
  const state = await until(`${label} download or setup started`, async () => {
    const setup = readSetupResult();
    const current = await ui('describe').catch(() => null);
    if (!current || current.pid !== previous.pid || !current.visible) return { started: true, setup };
    const text = await ui('text', 'settings-update-summary').catch(() => '');
    return { text };
  }, value => value.started || value.text?.includes('downloaded and verified'));
  if (!state.started) await ui('click', 'restart-update');
}
async function observeOccupiedSubmission() {
  const samples = [];
  const receiptFile = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-apply.json');
  const versions = new Set();
  let done = false;
  const monitor = (async () => {
    while (!done) {
      const at = new Date().toISOString();
      let receipt;
      try {
        receipt = readFileSync(receiptFile, 'utf8');
        if (!versions.has(receipt)) {
          versions.add(receipt);
          writeFileSync(join(out, `occupied-receipt-${versions.size}.json`), receipt);
        }
      } catch { /* Receipt may be between writes or retired on relaunch. */ }
      const window = await ui('describe').catch(error => ({ error: error.message }));
      const dump = window.visible ? await ui('dump').catch(error => ({ error: error.message })) : {};
      const button = dump.nodes?.find(row => row.id === 'restart-update' && !row.offscreen);
      const summary = dump.nodes?.find(row => row.id === 'settings-update-summary' && !row.offscreen);
      samples.push({ at, observedAt: new Date().toISOString(), window, button, summary, receipt });
      writeFileSync(join(out, 'occupied-submission-samples.json'), JSON.stringify(samples, null, 2));
      await delay(250);
    }
  })();
  try {
    await submitUpdate('occupied');
    return await until('occupied update refused', async () => readSetupResult(), value => value?.toVersion === '0.164.9' && value.code === 20);
  } finally { done = true; await monitor; }
}
async function observeAfterDespawn() {
  const samples = [];
  const prefix = `${installDir}\\`.replaceAll("'", "''");
  const script = `$rows=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${prefix}',[StringComparison]::OrdinalIgnoreCase) } | Select-Object Name,ProcessId); ConvertTo-Json -InputObject $rows -Compress`;
  await until('candidate after occupied refusal', async () => {
    const at = new Date().toISOString();
    const processes = await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script]).then(JSON.parse).catch(error => ({ error: error.message }));
    const status = await call('daemon', 'status').catch(error => ({ error: error.message }));
    const sentence = await ui('text', 'settings-update-summary').catch(error => ({ error: error.message }));
    const heldPath = join(setupHome, 'stopped-partway.txt');
    const held = existsSync(heldPath) ? readFileSync(heldPath, 'utf8') : null;
    samples.push({ at, observedAt: new Date().toISOString(), processes, update: status.result?.update, service: status.result?.state, sentence, held, heldSource: 'last setup held-file diagnostic, not a live handle census' });
    writeFileSync(join(out, 'after-despawn-samples.json'), JSON.stringify(samples, null, 2));
    return sentence;
  }, text => text === "Cotal 0.164.9 wasn't installed because an agent was using files it replaces. Nothing changed. Cotal installs it by itself once no agent is running and this window is closed.");
}
proof: try {
  rmSync(inflightRecord, { force: true });
  assert.equal(existsSync(installDir), false, 'Hosted app destination must be absent');
  await run(join(root, 'N-setup.exe'), ['/S']);
  appInstalled = true;
  assert.equal(installed(), '0.164.8');
  record('cotal command N in a new terminal', await terminalCotal());
  assert.equal((await terminalCotal()).includes('0.164.8'), true);
  const initial = await call('daemon', 'status');
  record('initial daemon status', initial);
  assert.equal(initial.ok, false, 'Default native service must be absent');
  assert.equal(initial.outcome, 'refused', 'Default native service must be absent');
  assert.equal(initial.error?.code, 'TARGET_UNAVAILABLE', 'Default native service must be absent');
  assert.equal(initial.error?.cause?.code, 'NOT_RUNNING', 'Default native service must be absent');
  const installation = await call('daemon', 'install');
  assert.equal(installation.ok, true, JSON.stringify(installation));
  serviceInstalled = true;
  const before = await until('installed Windows service N', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.8' && reply.result.state === 'ready');
  // Read process birth and start the hosted Manager in short-lived child processes so the
  // test runner never dlopens native .node addons inside the installed runtime directory.
  const processBirth = async pid => {
    const script = `import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(${JSON.stringify(join(runtime, 'dist/daemon/lifetime.js'))}).href); process.stdout.write(String(m.processBirth(${Number(pid)}) ?? ''));`;
    return (await run(node, ['--input-type=module', '-e', script])).trim();
  };
  record('service N kernel lifetime', { pid: before.result.pid, birth: await processBirth(before.result.pid) });
  if (resumeServiceProof) {
    await proveResumeService();
    break proof;
  }
  if (recoveryMode === 'finish') {
    await proveLastStepFinishes();
    writeFileSync(join(out, 'result.json'), JSON.stringify({ source: build.source, passed: true, lastStepFinishedByTheApp: true }, null, 2));
    break proof;
  }
  if (installAgainProof) {
    mode = 'valid';
    launchApp();
    const app = await until('visible N app', () => ui('describe'), value => value.visible);
    await ui('settings');
    await ui('click', 'check-updates');
    await until('N1 update candidate', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('Download update'));
    await ui('click', 'restart-update');
    await until('verified N1 before restart', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
    const beforeInterrupted = await interruptCopy(app);
    await recoverInterruptedCopy();
    assert.equal(installed(), '0.164.9');
    await until('app confirms recovered update', () => ui('text', 'applied-update'), text => text === 'Updated to Cotal 0.164.9.');
    assertReceiptStarts('interrupted copy receipt startups', beforeInterrupted);
    writeFileSync(join(out, 'result.json'), JSON.stringify({ source: build.source, passed: true, interruptedCopy: true }, null, 2));
    break proof;
  }

  const fixtureRoot = resolve(process.env.COTAL_WIN_FIXTURE_ROOT ?? '.');
  assert.ok(existsSync(join(fixtureRoot, 'bin/smoke/_fixture-seat.mjs')), 'Shared fixture must exist in the checkout');
  const fixtureHead = (await execute('git', ['rev-parse', 'HEAD'], { cwd: fixtureRoot, windowsHide: true })).stdout.trim();
  assert.match(fixtureHead, /^[a-f0-9]{40}$/);
  record('shared fixture source', { head: fixtureHead });
  const workspace = await import(pathToFileURL(join(fixtureRoot, 'packages/workspace/dist/index.js')).href);
  const { createFixtureSpace } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-space.mjs')).href);
  const { installFixtureSeat } = await import(pathToFileURL(join(fixtureRoot, 'bin/smoke/_fixture-seat.mjs')).href);
  fixture = await createFixtureSpace({ root: join(root, 'occupied'), machineHome: workspace.homeCotalDir(), runtime, node, env });
  // A seat that echoes can show it still answers after the update; the automatic retry case never asks it.
  seat = await installFixtureSeat({ root: join(root, 'occupied'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: !automaticAgentRetryProof });
  const startManagerScript = `
    import { pathToFileURL } from 'node:url';
    const { openVerified, readLine } = await import(pathToFileURL(${JSON.stringify(join(runtime, 'dist/daemon/client.js'))}).href);
    const { daemonPaths } = await import(pathToFileURL(${JSON.stringify(join(runtime, 'dist/daemon/endpoint.js'))}).href);
    const socket = await openVerified({ paths: daemonPaths() });
    try {
      const pending = readLine(socket, 110_000);
      socket.write(JSON.stringify({ v: 1, id: 'fixture-manager-start', op: 'manager-start', space: ${JSON.stringify(fixture.space)} }) + '\\n');
      process.stdout.write(await pending);
    } finally { socket.destroy(); }
  `;
  const managerReply = JSON.parse(await run(node, ['--input-type=module', '-e', startManagerScript]));
  assert.ok(managerReply.ok && managerReply.result?.state === 'answering', JSON.stringify(managerReply));
  manager = managerReply.result;
  await until('fixture Manager ready on service N', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.8' && reply.result.managers?.some(item => item.space === fixture.space && item.state === 'answering' && item.connectors?.some(connector => connector.state === 'available')));

  launchApp();
  const firstApp = await until('visible N app', () => ui('describe'), value => value.visible);
  record('app N kernel lifetime', firstApp);
  await ui('settings');
  await until('initial publication gap', () => ui('text', 'settings-update-summary'), text => text.includes('still being prepared'));
  const initialUi = await ui('dump');
  writeFileSync(join(out, 'app-ui.json'), JSON.stringify(initialUi, null, 2));
  assert.equal(initialUi.nodes.some(item => item.id === 'settings-update-summary' && (item.text ?? item.name ?? '').includes('still being prepared')), true, 'settings-update-summary must appear in app-ui.json with its text');
  mode = 'valid';
  await ui('click', 'check-updates');
  await until('visible candidate remains uninstalled', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('Download update'));
  assert.equal(installed(), '0.164.8');
  assert.equal(requests.filter(item => item.path === '/update.exe').length, 0, 'A visible app does not download automatically');
  if (idleManagerProof) {
    const status = await call('daemon', 'status');
    const idle = status.result.managers.find(item => item.space === fixture.space);
    assert.ok(idle?.pid && idle.instanceId);
    await proveIdleManagerUpdate(idle, processBirth);
    break proof;
  }

  assert.equal((await run(node, [cli, 'update', '--auto', 'off'])).includes('Automatic updates: off'), true);
  await quitApp('N app exited');
  launchApp(['--background']);
  await until('background N app running', () => ui('describe'), value => value.visible === false);
  await delay(5000);
  assert.equal(installed(), '0.164.8');
  assert.equal(requests.filter(item => item.path === '/update.exe').length, 0);
  record('automatic off leaves N and no download', { version: installed() });
  await quitApp('background N app exited');

  mode = 'publication';
  launchApp();
  await until('N visible for download controls', () => ui('describe'), value => value.visible);
  assert.equal((await run(node, [cli, 'update', '--auto', 'on'])).includes('Automatic updates: on'), true);
  await ui('settings');
  mode = 'slow';
  await ui('click', 'check-updates');
  await until('slow candidate', () => ui('text', 'settings-update-summary'), text => text.includes('Download update'));
  let count = requests.filter(item => item.path === '/update.exe').length;
  await ui('close');
  await until('hidden slow download started', async () => requests.filter(item => item.path === '/update.exe').length, value => value > count);
  launchApp();
  await until('Open during download immediately shows window', () => ui('describe'), value => value.visible, 15_000);
  assert.equal(installed(), '0.164.8');
  await ui('settings');
  await until('Open during download leaves verified N ready', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'), 90_000);
  assert.equal(installed(), '0.164.8');
  record('Open during slowed automatic download', { version: installed() });
  await quitApp('N exited after slow download');

  mode = 'publication';
  launchApp();
  await until('N visible before Quit download control', () => ui('describe'), value => value.visible);
  await ui('settings');
  mode = 'slow';
  await ui('click', 'check-updates');
  await until('second slow candidate', () => ui('text', 'settings-update-summary'), text => text.includes('Download update'));
  count = requests.filter(item => item.path === '/update.exe').length;
  await ui('close');
  await until('second hidden slow download started', async () => requests.filter(item => item.path === '/update.exe').length, value => value > count);
  await quitApp('Quit during download exits N');
  assert.equal(installed(), '0.164.8');

  mode = 'publication';
  launchApp();
  await until('N reopened for negative controls', () => ui('describe'), value => value.visible);
  await ui('settings');
  for (const control of ['missing-signature', 'bad-signature', 'interrupted', 'install-error']) {
    mode = control;
    const priorRequests = requests.filter(item => item.path === '/latest.json').length;
    await ui('click', 'check-updates');
    await until(`${control} manifest requested`, async () => requests.filter(item => item.path === '/latest.json').length, value => value > priorRequests);
    if (control !== 'missing-signature') {
      await ui('settings');
      await until(`${control} candidate`, () => ui('text', 'settings-update-summary'), text => text.includes('Download update'));
      const priorDownloads = requests.filter(item => item.path === '/update.exe').length;
      await ui('click', 'restart-update');
      await until(`${control} native download requested`, async () => requests.filter(item => item.path === '/update.exe').length, value => value > priorDownloads);
    }
    if (control === 'install-error') {
      await until('signed invalid installer is ready', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
      await ui('click', 'restart-update');
    }
    const refusal = {
      'missing-signature': "Desktop update failed: Cotal couldn't read the update information for this release. Nothing was installed. It will retry at the next check.",
      'bad-signature': 'The downloaded update could not be verified.',
      interrupted: 'The download was interrupted.',
      'install-error': "Desktop update failed: The downloaded update isn't a valid installer. Nothing was installed. It will retry at the next check.",
    }[control];
    await until(`${control} native refusal`, () => ui('text', 'settings-update-summary'), text => text === refusal);
    assert.equal(installed(), '0.164.8');
    const healthy = await call('daemon', 'status');
    assert.equal(healthy.ok, true);
    assert.equal(healthy.result.version, '0.164.8');
    record(`${control} preserves running N`, { version: installed(), daemon: healthy.result.pid });
    if (control === 'bad-signature' || control === 'interrupted') {
      // The failed download offers Retry download. Restart the test app to check a different manifest.
      await quitApp(`N exited after ${control}`);
      mode = 'publication';
      launchApp();
      await until(`N visible after ${control}`, () => ui('describe'), value => value.visible);
      await ui('settings');
      await until(`manifest reset after ${control}`, () => ui('text', 'settings-update-summary'), text => text.includes('still being prepared'));
    }
  }

  if (automaticAgentRetryProof) {
    // Retire any result from the invalid-installer control before the no-receipt scenario.
    await quitApp('N exited after download and installer controls');
    mode = 'publication';
    launchApp();
    await until('fresh N app visible before automatic retry proof', () => ui('describe'), value => value.visible);
    await ui('settings');
    await until('fresh N app sees publication gap', () => ui('text', 'settings-update-summary'), text => text.includes('still being prepared'));
  }
  mode = 'valid';
  await ui('click', 'check-updates');
  await until('valid N1 manifest after controls', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('Download update'));
  const started = await seat.spawn(manager.instanceId);
  seatStarted = true;
  const seatBirth = await processBirth(started.pid);
  assert.ok(seatBirth, 'Actual PTY child birth must be readable');
  record('real joined PTY seat', { pid: started.pid, birth: seatBirth, name: started.name, manager: manager.instanceId });
  const occupiedDaemon = (await call('daemon', 'status')).result;
  const preOccupiedApp = await ui('describe');
  await ui('settings');
  await until('Download action before occupied seat test', () => ui('text', 'settings-update-summary'), text => text.includes('Download update'));

  // Automatic apply while an agent is running must leave the app running, launch no installer, and show the waiting reason in Settings.
  await ui('close');
  await delay(5000);
  const stillRunningApp = await ui('describe');
  assert.equal(stillRunningApp.pid, preOccupiedApp.pid, 'Automatic apply must not exit the app while an agent is running');
  assert.equal(stillRunningApp.birth, preOccupiedApp.birth, 'Automatic apply must keep the same app lifetime while an agent is running');
  assert.equal(stillRunningApp.visible, false);
  assert.equal(installed(), '0.164.8');
  assert.equal(readSetupResult()?.toVersion === '0.164.9', false, 'Automatic apply must not launch NSIS while an agent is running');
  launchApp();
  await until('N app reopened after occupied automatic wait', () => ui('describe'), value => value.pid === preOccupiedApp.pid && value.visible === true);
  await ui('settings');
  await until('Settings shows automatic waiting reason for occupied seat', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.9') && text.includes('upgrade_fixture still uses files that this update replaces, so the update installs when it finishes. Nothing is stopped.'));
  record('occupied seat automatic apply waits without installer handoff', { app: stillRunningApp, daemonPid: occupiedDaemon.pid, seatPid: started.pid });

  if (automaticAgentRetryProof) {
    // Installing N1 here consumes the starting state for the explicit code-20 scenario below.
    const receiptFile = join(process.env.APPDATA, 'ai.cotal.desktop', 'desktop-apply.json');
    assert.equal(existsSync(receiptFile), false, 'The automatic agent wait must not write an apply receipt');
    await ui('close');
    const hidden = await ui('describe');
    assert.equal(hidden.visible, false, JSON.stringify(hidden));
    assert.equal(hidden.pid, stillRunningApp.pid, JSON.stringify(hidden));
    const firstRequest = requests.length;
    const stopRequestedAt = Date.now();
    await seat.stop(manager.instanceId);
    seatStarted = false;

    // Allow time for service status delivery, verified download and NSIS on a hosted runner.
    // Three minutes for the whole hop leaves seven minutes between this bound and the old deadline.
    const boundMs = 180_000;
    const remaining = () => Math.max(0, stopRequestedAt + boundMs - Date.now());
    const observe = () => {
      const download = requests.slice(firstRequest).find(item => item.path === '/update.exe');
      return {
        elapsedMs: Date.now() - stopRequestedAt,
        downloadMs: download ? download.at - stopRequestedAt : null,
        receipt: existsSync(receiptFile) ? JSON.parse(readFileSync(receiptFile, 'utf8')) : null,
        setup: readSetupResult(),
        installed: existsSync(join(runtime, 'package.json')) ? installed() : null,
      };
    };
    const label = `automatic retry within ${boundMs} ms of requesting seat stop`;
    const began = await until(`${label}: installer handoff`, observe, value =>
      (value.receipt?.target === '0.164.9' && value.receipt.phase === 'installing') || value.setup?.toVersion === '0.164.9', remaining());
    const finished = await until(`${label}: setup finished`, observe, value =>
      value.installed === '0.164.9' && value.setup?.toVersion === '0.164.9' && value.setup.outcome === 'updated' && value.setup.code === 0, remaining());
    assert.ok(finished.elapsedMs <= boundMs, `${label}: observed ${JSON.stringify({ began, finished })}`);
    await until('automatic retry relaunched N1 hidden', () => ui('describe'), value => value.pid !== hidden.pid && value.birth !== hidden.birth && value.visible === false);
    const timing = { boundMs, downloadMs: began.downloadMs, installerHandoffObservedMs: began.elapsedMs, setupFinishedObservedMs: finished.elapsedMs };
    record('automatic retry after occupied seat ended', timing);
    writeFileSync(join(out, 'result.json'), JSON.stringify({ source: build.source, passed: true, automaticAgentRetry: timing }, null, 2));
    break proof;
  }

  // Explicit Restart to update still hands off to NSIS and surfaces the code-20 reason in Settings.
  await ui('click', 'restart-update');
  await until('verified update before occupied setup', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
  // Selecting Agent apps requests a listing regardless of the focus refresh's cache age.
  rmSync(listingArmed, { force: true });
  rmSync(listingHeld, { force: true });
  rmSync(readJobsExited, { force: true });
  writeFileSync(listingArm, '');
  await ui('click', 'view-apps');
  try {
    await until('desktop-listing-held (plain agent app listing before Restart to update)', () => readFileSync(listingHeld, 'utf8'), route =>
      ['service', 'local', 'other-copy', 'checking', 'foreground', 'unrecorded-service', 'no-user-services', 'version-conflict', 'older-service', 'no-inventory-result'].includes(route), 30_000);
  } catch (error) {
    record('listing latch state on failure', { 'desktop-listing-armed': existsSync(listingArmed) });
    throw error;
  }
  rmSync(serviceHeld, { force: true });
  rmSync(serviceReleased, { force: true });
  writeFileSync(serviceArm, '');
  await ui('settings');
  await until('service portrait held before Restart to update', () => existsSync(serviceHeld), Boolean, 30_000);
  const beforeOccupied = receiptStartCount();
  await ui('click', 'restart-update');
  assert.equal(existsSync(serviceReleased), false, 'The service portrait must still be held at the Restart press');

  // w1a (changed): the fixture seat runs the installed node.exe, so the agents can't be kept and setup changes nothing.
  // The app is read again below, so the proof carries on to w1b after a failure here.
  let postOccupiedApp;
  await seatCase('w1a seat with a program under the installation', 20, async observe => {
    const occupiedSetup = await until('NSIS setup refuses occupied seat with code 20, agents not kept', async () => readSetupResult(), value => value && value.toVersion === '0.164.9' && typeof value.code === 'number');
    observe(occupiedSetup.code);
    assert.equal(occupiedSetup.code, 20, JSON.stringify(occupiedSetup));
    assert.equal(occupiedSetup.outcome, 'agents-not-kept', JSON.stringify(occupiedSetup));
    assert.ok(existsSync(readJobsExited), 'read jobs were confirmed empty before installer handoff');
    assert.equal(occupiedSetup.activeAgents, 1);
    postOccupiedApp = await until('N app relaunched visible after occupied setup refusal', () => ui('describe'), value => value.visible === true && value.pid !== preOccupiedApp.pid && value.birth !== preOccupiedApp.birth);
    assert.equal(installed(), '0.164.8');
    const postOccupiedDaemon = (await call('daemon', 'status')).result;
    assert.equal(postOccupiedDaemon.pid, occupiedDaemon.pid, 'Service N PID must survive occupied setup refusal');
    assert.equal(await processBirth(started.pid), seatBirth, 'Occupied seat process must survive setup refusal');
    await seatAnswers('not-kept-after', started.pid);
    const occupiedReceipt = { schema: 1, from: occupiedSetup.fromVersion ?? '0.164.8', target: occupiedSetup.toVersion, phase: 'failed', reopen: true, code: occupiedSetup.code, outcome: occupiedSetup.outcome, blocking: occupiedSetup.blocking, continuity: occupiedSetup.continuity };
    const expectedOccupied = appliedUpdateSummary(occupiedReceipt, installed(), postOccupiedDaemon, true);
    assert.ok(expectedOccupied, 'The shipped update summary must describe the refused receipt');
    await until('main view shows occupied update refusal', () => ui('text', 'applied-update'), text => text === expectedOccupied);
    assertReceiptStarts('occupied refusal receipt startup', beforeOccupied);
    await ui('settings');
    await until('Settings shows occupied update refusal', () => ui('text', 'settings-update-summary'), text => text === expectedOccupied);
    const postOccupiedDump = await ui('dump');
    record('occupied seat refusal verified in Settings', {
      app: postOccupiedApp,
      setup: occupiedSetup,
      daemonPid: postOccupiedDaemon.pid,
      seatPid: started.pid,
      settingsMessage: postOccupiedDump.nodes.find(item => item.id === 'settings-message')?.text ?? '',
      restartButtonVisible: postOccupiedDump.nodes.some(item => item.id === 'restart-update' && !item.offscreen),
      preferenceNode: postOccupiedDump.nodes.find(item => item.id === 'update-preference') ?? null,
    });
  });
  postOccupiedApp ??= await until('N app visible after the w1a case', () => ui('describe'), value => value.visible === true && value.pid !== preOccupiedApp.pid);

  await seat.stop(manager.instanceId);
  seatStarted = false;
  await until('occupied seat cleared in daemon status', () => call('daemon', 'status'), reply => reply.ok && reply.result.agents?.every(row => row.state === 'read' && row.agents.length === 0));

  // Hop 1 (0.164.8 -> 0.164.9): hidden automatic apply preserves hidden tray state across relaunch.
  await ui('close');
  await until('Hop 1 N1 installed on disk', async () => installed(), version => version === '0.164.9');
  const hop1Setup = await until('Hop 1 setup result updated to 0.164.9', async () => readSetupResult(), value => value && value.toVersion === '0.164.9' && value.outcome === 'updated' && value.code === 0);
  assert.equal(hop1Setup.fromVersion, '0.164.8');
  const hop1HiddenApp = await until('Hop 1 relaunched 0.164.9 app stays hidden in tray', () => ui('describe'), value => value.pid !== postOccupiedApp.pid && value.birth !== postOccupiedApp.birth && value.visible === false);
  record('Hop 1 hidden automatic relaunch', { app: hop1HiddenApp, setup: hop1Setup });

  launchApp();
  await until('Hop 1 0.164.9 shown on single-instance reopen', () => ui('describe'), value => value.pid === hop1HiddenApp.pid && value.visible === true);
  const hop1Service = await until('Hop 1 service and Manager ready on 0.164.9', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.9' && reply.result.state === 'ready' && reply.result.managers?.every(item => item.state === 'answering' && item.connectors?.some(connector => connector.state === 'available')));
  await until('Hop 1 app confirms Updated to Cotal 0.164.9.', () => ui('text', 'applied-update'), text => text === 'Updated to Cotal 0.164.9.');
  record('Hop 1 completed', { version: installed(), servicePid: hop1Service.result.pid });
  record('cotal command after Hop 1 in a new terminal', await terminalCotal());
  assert.equal((await terminalCotal()).includes('0.164.9'), true);

  await quitApp('first 0.164.9 app exited');
  // Start 0.164.9 with --background, then show via single-instance so Hop 2 tests Restart to update overriding --background on relaunch.
  launchApp(['--background']);
  await until('second 0.164.9 background start', () => ui('describe'), value => value.visible === false && value.commandLine.includes('--background'));
  launchApp();
  const secondN1App = await until('second 0.164.9 start visible', () => ui('describe'), value => value.visible === true);
  const secondDump = await ui('dump');
  assert.ok(!secondDump.nodes.some(item => (item.name ?? '').includes('Updated to Cotal 0.164.9.')), 'The result line is first-session only');
  record('Hop 1 second start result retired', { version: installed(), pid: secondN1App.pid });

  // Hop 2 (0.164.9 -> 0.164.10): N1 explicitly installs even with automatic updates off.
  targetHop = 'N2';
  mode = 'valid';
  assert.ok((await run(node, [cli, 'update', '--auto', 'off'])).includes('Automatic updates: off'));
  // w1b (new): a seat with no program under the installation, which is not today's Claude Code seat, is kept through
  // Hop 2's explicit install. Its node is a copy outside the installation, so setup finds nothing of the installation running.
  const hop1Manager = hop1Service.result.managers.find(item => item.space === fixture.space);
  // Its own connector name: the N1 Manager may be the one that already loaded the first seat's connector.
  const outsideSeat = await installFixtureSeat({ root: join(root, 'outside'), runtime, node: outsideNode(), env, cwd: fixture.participant, space: fixture.space, echo: true, harness: 'fixture-seat-outside' });
  // Cleanup stops the current seat on the current Manager.
  seat = outsideSeat;
  manager = hop1Manager;
  const kept = await outsideSeat.spawn(hop1Manager.instanceId);
  seatStarted = true;
  const keptBirth = await processBirth(kept.pid);
  assert.ok(keptBirth, 'Actual PTY child birth must be readable');
  await seatAnswers('kept-before', kept.pid);
  record('w1b seat with no program under the installation, before Hop 2', { pid: kept.pid, birth: keptBirth, manager: hop1Manager.instanceId, node: outsideNode() });
  await ui('settings');
  await ui('click', 'check-updates');
  await until('Hop 2 N2 candidate with automatic updates off', () => ui('text', 'settings-update-summary'), text => text.includes('0.164.10') && text.includes('Automatic updates are off. Choose Download update.'));
  await ui('click', 'restart-update');
  await until('verified N2 before restart', () => ui('text', 'settings-update-summary'), text => text.includes('downloaded and verified'));
  await ui('click', 'restart-update');
  const hop2Returned = await until('Hop 2 setup returned', async () => readSetupResult(), value => value && value.toVersion === '0.164.10' && typeof value.code === 'number');
  await seatCase('w1b seat with no program under the installation', 0, async observe => {
    observe(hop2Returned.code);
    assert.equal(hop2Returned.code, 0, JSON.stringify(hop2Returned));
    assert.equal(hop2Returned.outcome, 'updated');
    assert.equal(installed(), '0.164.10');
    assert.equal(await processBirth(kept.pid), keptBirth, 'The kept seat is the same process');
    await until('N2 service adopts the same Manager instance', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.10' && reply.result.state === 'ready'
      && reply.result.managers?.some(item => item.space === fixture.space && item.state === 'answering' && item.instanceId === hop1Manager.instanceId));
    assert.equal(await managerTaskCount(), 1, 'Exactly one cotal-manager task');
    await seatAnswers('kept-after', kept.pid);
  });
  // The rest of Hop 2 needs N2 installed; without it the proof stops here and reports both cases.
  if (!seatCases.at(-1).passed) throw new Error(`Seat cases failed: ${seatCases.filter(item => !item.passed).map(item => item.name).join('; ')}`);
  await outsideSeat.stop(hop1Manager.instanceId);
  seatStarted = false;
  await until('w1b seat cleared after Hop 2', () => call('daemon', 'status'), reply => reply.ok && reply.result.agents?.every(row => row.state === 'read' && row.agents.length === 0));
  const hop2Setup = hop2Returned;
  assert.equal(hop2Setup.fromVersion, '0.164.9');
  const hop2VisibleApp = await until('Hop 2 relaunched 0.164.10 app opens visible automatically', () => ui('describe'), value => value.pid !== secondN1App.pid && value.birth !== secondN1App.birth && value.visible === true);
  const hop2Service = await until('Hop 2 service and Manager ready on 0.164.10', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === '0.164.10' && reply.result.state === 'ready' && reply.result.managers?.every(item => item.state === 'answering' && item.connectors?.some(connector => connector.state === 'available')));
  await until('Hop 2 app confirms Updated to Cotal 0.164.10.', () => ui('text', 'applied-update'), text => text === 'Updated to Cotal 0.164.10.');
  await ui('settings');
  await ui('click', 'check-updates');
  await until('Hop 2 still reports automatic updates are off', () => ui('text', 'settings-update-summary'), text => text === 'Automatic updates are off. You are up to date.');
  record('Hop 2 explicit restart completed', { app: hop2VisibleApp, setup: hop2Setup, servicePid: hop2Service.result.pid });

  assert.equal((await run(node, [cli, '--version'])).trim().includes('0.164.10'), true);
  record('cotal command after Hop 2 in a new terminal', await terminalCotal());
  assert.equal((await terminalCotal()).includes('0.164.10'), true);
  const inventory = JSON.parse(readFileSync(join(runtime, 'desktop-runtime.json'), 'utf8'));
  assert.equal(inventory.version, '0.164.10');
  for (const file of inventory.files) {
    assert.equal(createHash('sha256').update(readFileSync(join(runtime, file.path))).digest('hex'), file.sha256);
  }
  const seeded = join(runtime, 'seeded-connectors');
  const connectorVersions = {};
  for (const name of readdirSync(seeded)) {
    const file = join(seeded, name, 'package.json');
    if (existsSync(file)) connectorVersions[name] = JSON.parse(readFileSync(file, 'utf8')).version;
  }
  assert.ok(Object.keys(connectorVersions).length >= 6);
  assert.ok(Object.values(connectorVersions).every(version => version === '0.164.10'));
  record('target bundled graph', { version: installed(), connectorVersions, checkedRuntimeFiles: inventory.files.length });

  const failedCases = seatCases.filter(item => !item.passed);
  if (failedCases.length) throw new Error(`Seat cases failed: ${failedCases.map(item => item.name).join('; ')}`);
  writeFileSync(join(out, 'result.json'), JSON.stringify({
    schema: 1,
    source: build.source,
    passed: true,
    seatCases,
    debug: true,
    realScheduledTask: true,
    realFixturePty: true,
    publication: false,
    hops: ['0.164.8->0.164.9 (hidden-automatic)', '0.164.9->0.164.10 (explicit-restart)'],
    controls: [
      'visible-waits',
      'off',
      'open-during-download',
      'quit-during-download',
      'missing-signature',
      'bad-signature',
      'interrupted-download',
      'install-error',
      'occupied-seat-automatic-waits',
      'occupied-seat-agents-not-kept',
      'seat-outside-installation-kept-hop2',
      'hidden-automatic-hop1',
      'second-start-result-retired',
      'explicit-restart-hop2',
      'target-service-and-manager-ready',
    ],
  }, null, 2));
} catch (error) {
  proofError = error;
  const failure = { message: error.message, stack: error.stack, observation: error.observation, setupResult: readSetupResult(),
    inFlightOperations: error.inFlightOperations ?? readInFlightOperations() };
  try {
    const setupCheck = await run(ps, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes; $procs = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -like '*installer*.exe' -or $_.Name -like '*setup*.exe' }); $rows = @(); foreach ($p in $procs) { $w = @(); try { $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$p.ProcessId); $els = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond); foreach ($el in $els) { if ($el.Current.Name) { $w += [string]$el.Current.Name } } } catch {} $rows += @{ pid = [int]$p.ProcessId; name = [string]$p.Name; commandLine = [string]$p.CommandLine; texts = $w } }; $rows | ConvertTo-Json -Depth 4 -Compress",
    ]);
    failure.activeSetupProcesses = JSON.parse(setupCheck || '[]');
  } catch (setupDiagError) {
    failure.activeSetupProcessesError = setupDiagError.message;
  }
  try {
    let desc = await ui('describe');
    failure.appBeforeReopen = desc;
    if (!desc.visible) {
      launchApp();
      desc = await until('reopen hidden app after failure', () => ui('describe'), value => value.visible === true, 30_000);
    }
    failure.appAfterReopen = desc;
    const currentDump = await ui('dump');
    writeFileSync(join(out, 'app-ui-before-settings.json'), JSON.stringify(currentDump, null, 2));
    await ui('settings');
    const settingsDump = await ui('dump');
    failure.settingsUpdateSummary = settingsDump.nodes.find(item => item.id === 'settings-update-summary')?.text ?? (await ui('text', 'settings-update-summary'));
    failure.settingsMessage = settingsDump.nodes.find(item => item.id === 'settings-message')?.text ?? '';
    failure.settingsLastCheck = settingsDump.nodes.find(item => item.id === 'settings-last-check')?.text ?? '';
    failure.restartButtonVisible = settingsDump.nodes.some(item => item.id === 'restart-update' && !item.offscreen);
    await ui('click', 'view-connection');
    const mainDump = await ui('dump');
    failure.appliedUpdate = mainDump.nodes.find(item => item.id === 'applied-update')?.text ?? '';
    failure.notice = mainDump.nodes.find(item => item.id === 'notice')?.text ?? '';
    record('failure settings diagnostics', {
      appBeforeReopen: failure.appBeforeReopen,
      appAfterReopen: failure.appAfterReopen,
      settingsUpdateSummary: failure.settingsUpdateSummary,
      settingsMessage: failure.settingsMessage,
      settingsLastCheck: failure.settingsLastCheck,
      restartButtonVisible: failure.restartButtonVisible,
      appliedUpdate: failure.appliedUpdate,
      notice: failure.notice,
    });
    writeFileSync(join(out, 'app-ui.json'), JSON.stringify({ settingsView: settingsDump, mainView: mainDump }, null, 2));
  } catch (diagnostic) {
    failure.uiDiagnosticError = diagnostic.message;
    writeFileSync(join(out, 'app-ui-error.txt'), diagnostic.message);
  }
  writeFileSync(join(out, 'failure.json'), JSON.stringify(failure, null, 2));
  throw error;
} finally {
  for (const file of ['helper.log', 'service-update.json', 'result.json', 'message.txt', 'stopped-partway.txt']) {
    const path = join(setupHome, file);
    if (existsSync(path)) writeFileSync(join(out, `setup-${file}`), readFileSync(path));
  }
  const appConfigDir = process.env.APPDATA ? join(process.env.APPDATA, 'ai.cotal.desktop') : '';
  try {
    const path = appConfigDir ? join(appConfigDir, 'desktop-receipt-observation.log') : '';
    const lines = path && existsSync(path) ? readFileSync(path, 'utf8').split(/\r?\n/).filter(line => /^(startup mutexFound=(true|false)|pageLoad count=\d+) recordPresent=(true|false)$/.test(line)) : [];
    writeFileSync(join(out, 'desktop-receipt-observation.log'), lines.length ? `${lines.join('\n')}\n` : '');
  } catch { /* Diagnostic collection must not replace the proof result. */ }
  for (const file of ['desktop-update.json', 'desktop-apply.json', 'presence.json']) {
    const path = appConfigDir ? join(appConfigDir, file) : '';
    if (path && existsSync(path)) writeFileSync(join(out, `config-${file}`), readFileSync(path));
  }
  let seatCleanup = 'not started';
  try {
    if (seatStarted && seat && manager) {
      await seat.stop(manager.instanceId);
      seatStarted = false;
      seatCleanup = 'stopped';
    }
  } catch (error) {
    seatCleanup = `failed: ${error.message}`;
    cleanupError = error;
  }
  try { await ui('quit'); } catch (error) { record('app quit observation', { reason: error.message }); }
  try {
    await run(ps, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'Cotal*installer*.exe' -or $_.Name -like 'N*-setup.exe' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ]);
  } catch { /* best-effort cleanup of any stalled setup process */ }
  try {
    if (serviceInstalled) {
      const removed = await call('daemon', 'uninstall', '--yes');
      assert.equal(removed.ok, true, JSON.stringify(removed));
    }
  } catch (error) { cleanupError ??= error; }
  try {
    if (appInstalled && existsSync(join(installDir, 'uninstall.exe'))) {
      await run(join(installDir, 'uninstall.exe'), ['/S', `_?=${installDir}`]);
    }
  } catch (error) { cleanupError ??= error; }
  try { await fixture?.close(); } catch (error) { cleanupError ??= error; }
  await new Promise(resolveClose => server.close(resolveClose));
  writeFileSync(join(out, 'requests.json'), JSON.stringify(requests, null, 2));
  writeFileSync(join(out, 'cleanup.json'), JSON.stringify({ confirmed: !cleanupError, seat: seatCleanup, reason: cleanupError?.message }, null, 2));
  if (cleanupError && !proofError) throw cleanupError;
}
