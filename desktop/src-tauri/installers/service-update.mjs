import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, rawRoot, targetVersion] = process.argv.slice(2);
if (process.platform !== 'win32' || !['prepare', 'drain', 'close-app', 'held', 'finish', 'abort'].includes(mode) || !rawRoot || !/^\d+\.\d+\.\d+$/.test(targetVersion ?? '')) throw new Error('Unsupported installer service invocation.');
const root = resolve(rawRoot);
for (const key of Object.keys(process.env)) if (key.startsWith('COTAL_')) delete process.env[key];
process.env.COTAL_SKIP_CONNECTOR_SEED = '1';
process.env.COTAL_TELEMETRY = 'off';
const directory = join(process.env.LOCALAPPDATA, 'CotalSetup');
mkdirSync(directory, { recursive: true });
let lastStep = 'entry';
// How long the look at the new files took, for the log.
let checkedMs;
process.on('exit', code => {
  try {
    const file = join(directory, 'helper.log');
    const lines = existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').slice(-199) : [];
    lines.push(JSON.stringify({ mode, code, step: lastStep, ms: Math.round(performance.now()), checkedMs }));
    writeFileSync(file, `${lines.join('\n')}\n`);
  } catch { /* Diagnostics must not replace the helper's actual exit status. */ }
});
const stateFile = join(directory, 'service-update.json');
const resultFile = join(directory, 'result.json');
const messageFile = join(directory, 'message.txt');
// held only records which files were held when the copy stopped partway; it runs after setup has written
// its code-25 result, so it leaves that result in place.
if (mode !== 'held') {
  rmSync(resultFile, { force: true });
  rmSync(messageFile, { force: true });
}
const heldFile = join(directory, 'stopped-partway.txt');
const script = fileURLToPath(new URL('service-task.ps1', import.meta.url));
const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath')), COTAL_SETUP_ROOT: root, COTAL_SETUP_VERSION: targetVersion };
const write = (file, value) => { const temp = `${file}.${process.pid}.tmp`; writeFileSync(temp, `${JSON.stringify(value)}\n`); renameSync(temp, file); };
const task = (action, extra = {}) => {
  lastStep = `task:${action}`;
  try { return JSON.parse(execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Action', action], { env: { ...env, ...extra }, windowsHide: true, encoding: 'utf8', timeout: 30_000, maxBuffer: 256 * 1024 })); }
  catch (error) { throw new Error(`The owned task could not complete ${action}: ${String(error.stderr ?? error.message).trim()}`); }
};
let state;
let socket;
let request;
let modules;
let prepared = false;
let committed = false;
let paused = false;
// The live seats that refused a full stop, and whether the stop that keeps their Managers has begun.
let keeping = 0;
let retaining = false;
let skippedProcesses = [];
let executableNames = [];
// The programs a refusal names, so the app can tell when they have closed.
let blocking;
const programs = rows => rows.map(({ name, pid, birth }) => ({ kind: 'program', name, pid, birth }));
function outcome(code, message, name = code === 0 ? 'updated' : 'refused', activeAgents = 0, service = undefined) {
  lastStep = `outcome:${code}`;
  message = message.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 1800);
  write(resultFile, { schema: 1, outcome: name, code, message, activeAgents, service, blocking, fromVersion: state?.oldVersion ?? null, toVersion: targetVersion, skippedProcesses: state?.skippedProcesses ?? skippedProcesses, executableNames: state?.executableNames ?? executableNames, completedAt: new Date().toISOString() });
  writeFileSync(messageFile, `${message}\r\n`);
  process.stdout.write(`${message}\n`);
  process.exitCode = code;
}
async function load() {
  lastStep = 'load';
  process.argv = [process.execPath, join(root, 'runtime', 'dist', 'cotal.js')];
  process.execArgv = [];
  // Written out, because the build of the app keeps only the modules it finds by name.
  const get = name => import(pathToFileURL(join(root, 'runtime', 'dist', 'daemon', name)).href);
  const [endpoint, client, lifetime] = await Promise.all(['endpoint.js', 'client.js', 'lifetime.js'].map(get));
  return modules = { endpoint, client, lifetime, paths: endpoint.daemonPaths() };
}
// This helper talks to the installed runtime, which may predate reply correlation.
function createServiceRequester(socket) {
  const expired = new Set();
  let buffer = '';
  let pending;
  let failure;
  const fail = error => {
    if (failure) return;
    failure = error;
    buffer = '';
    pending?.finish(error);
    socket.off('data', onData);
    socket.off('end', onEnd);
    socket.off('close', onEnd);
    socket.destroy();
  };
  const onEnd = () => fail(new Error('The pinned service closed the connection without a reply.'));
  const onData = chunk => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      if (Buffer.byteLength(buffer.slice(0, nl + 1), 'utf8') > 64 * 1024) return fail(new Error('The pinned service reply exceeds the line limit.'));
      let response;
      try { response = JSON.parse(buffer.slice(0, nl)); }
      catch { return fail(new Error('The pinned service returned an invalid reply.')); }
      buffer = buffer.slice(nl + 1);
      if (!response || typeof response !== 'object' || Array.isArray(response) || response.v !== 1
          || typeof response.id !== 'string' || typeof response.ok !== 'boolean' || 'event' in response)
        return fail(new Error('The pinned service returned an invalid reply.'));
      if (response.ok
          ? !response.result || typeof response.result !== 'object' || Array.isArray(response.result)
          : !response.error || typeof response.error.code !== 'string' || typeof response.error.message !== 'string')
        return fail(new Error('The pinned service returned an invalid reply.'));
      // Only a request that actually timed out may leave a reply to discard.
      if (expired.delete(response.id)) continue;
      if (!pending || response.id !== pending.id) return fail(new Error('The pinned service returned an unknown reply.'));
      pending.finish(undefined, response);
    }
    if (Buffer.byteLength(buffer, 'utf8') >= 64 * 1024) fail(new Error('The pinned service reply exceeds the line limit.'));
  };
  socket.setEncoding('utf8');
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('close', onEnd);
  socket.on('error', fail);
  return async (op, commit = false) => {
    if (failure) throw failure;
    if (pending) throw new Error('A pinned service request is already pending.');
    lastStep = `request:${op}:${commit}`;
    const id = randomUUID().replaceAll('-', '');
    const response = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        expired.add(id);
        pending.finish(new Error("timed out waiting for the daemon's reply"));
      }, (op === 'daemon-stop' || op === 'daemon-retain-stop') && !commit ? 70_000 : 25_000);
      pending = { id, finish: (error, value) => {
        clearTimeout(timer);
        pending = undefined;
        if (error) reject(error); else resolve(value);
      } };
      try { socket.write(`${JSON.stringify({ v: 1, id, op, ...(commit ? { commit: true } : {}) })}\n`); }
      catch (error) { fail(error); }
    });
    lastStep = `response:${op}:${commit}`;
    if (!response.ok) {
      const error = new Error(response.error.message);
      error.code = response.error.code;
      // Socket errors carry string codes too; only this marks the service's own answer.
      error.refusal = true;
      throw error;
    }
    return response.result;
  };
}
async function absent() {
  lastStep = 'absent';
  try { const probe = await modules.client.openVerified({ paths: modules.paths, timeoutMs: 1000 }); probe.destroy(); return false; }
  catch (error) { if (error instanceof modules.endpoint.EndpointRefusal && error.code === 'NOT_RUNNING') return true; throw error; }
}
async function waitDead() {
  lastStep = 'wait-dead';
  const deadline = Date.now() + 130_000;
  do {
    // Never connect to a closing listener whose lifetime record may already be empty.
    if (modules.lifetime.processBirth(state.oldPid) !== state.oldBirth && await absent()) {
      const native = task('inspect');
      if (!native.enabled && native.instances === 0) return;
    }
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error('The old service did not confirm shutdown within 130 seconds. Run cotal daemon start before retrying setup.');
}
function census(servicePid) {
  const scan = task('census');
  if (!Array.isArray(scan?.processes) || !Array.isArray(scan?.skipped) || !Array.isArray(scan?.executableNames)) throw new Error('The owned task returned an invalid census response.');
  const rows = scan.processes;
  skippedProcesses = scan.skipped;
  executableNames = scan.executableNames;
  if (state) {
    state.skippedProcesses = skippedProcesses;
    state.executableNames = executableNames;
  }
  const service = rows.find(row => row.pid === servicePid);
  const launcher = service && rows.find(row => row.pid === service.parentPid && row.path.toLowerCase() === join(root, 'cotal-desktop.exe').toLowerCase());
  const allowed = new Set([process.pid, servicePid, launcher?.pid]);
  // GUI launchers and their bounded bridge children belong to the app tree.
  for (const row of rows) if (row.path.toLowerCase() === join(root, 'cotal-desktop.exe').toLowerCase()) allowed.add(row.pid);
  let changed;
  do {
    changed = false;
    for (const row of rows) if (allowed.has(row.parentPid) && !allowed.has(row.pid)) { allowed.add(row.pid); changed = true; }
  } while (changed);
  const foreign = rows.filter(row => !allowed.has(row.pid));
  blocking = foreign.length ? programs(foreign) : undefined;
  if (foreign.length) throw Object.assign(new Error(`Close programs using this installation before retrying: ${foreign.map(row => `${row.name} (${row.pid})`).join(', ')}. No files were replaced.`), { foreign });
  // The app and its bridges are allowed to run now, but they must be gone before any file is replaced.
  // Only the app's own bridges are ever recorded for drain to end: the installation's node.exe whose
  // parent is the app window process (an installed cotal-desktop.exe that is not the service launcher).
  // Never the service, its launcher, a Manager, an agent, or anything the service started. Each is
  // recorded by its process lifetime, so drain never mistakes a reused process id for it.
  if (state) state.appBridges = appBridges(rows, launcher?.pid);
  // The launcher is the one installed cotal-desktop.exe that close-app must never end.
  if (state && launcher) state.launcher = { pid: launcher.pid, birth: launcher.birth };
}
/** A short command, such as `cotal status` in a terminal, ends by itself. So a program that setup may not end gets
 *  some seconds before the refusal names it. Setup only looks again: it ends nothing here. */
const CENSUS_GRACE_MS = 10_000;
async function settle(look) {
  const deadline = Date.now() + CENSUS_GRACE_MS;
  for (;;) {
    try { return look(); }
    catch (error) { if (!error.foreign || Date.now() >= deadline) throw error; }
    await delay(500);
  }
}
function appBridges(rows, launcherPid) {
  const desktop = join(root, 'cotal-desktop.exe').toLowerCase();
  const node = join(root, 'node.exe').toLowerCase();
  const apps = new Set(rows.filter(row => row.path.toLowerCase() === desktop && row.pid !== launcherPid).map(row => row.pid));
  return rows.filter(row => row.path.toLowerCase() === node && apps.has(row.parentPid)).map(({ pid, birth }) => ({ pid, birth }));
}
/** The installed app windows the person opened after the running-app check: every installed
 *  cotal-desktop.exe except the background service's launcher, which prepare recorded by lifetime. The
 *  running-app check already ends these at its start; setup ends any that came back the same way. */
function reopenedApps(rows, launcher) {
  const desktop = join(root, 'cotal-desktop.exe').toLowerCase();
  // A launcher this setup did not identify (no running service when prepare looked) is still never an
  // app window: the census tells it apart by its parent, the Task Scheduler, never another Cotal process.
  return rows.filter(row => row.path.toLowerCase() === desktop && !(launcher && row.pid === launcher.pid && row.birth === launcher.birth) && !(row.daemon === true));
}
/** Ends exactly these census rows. The owned task opens each process once and, through that one handle,
 *  checks it is still the same program started at the same time, then ends it and waits for it to exit,
 *  so a process id reused since the census is never ended. Returns the process ids it ended. */
function endOwned(rows) {
  if (!rows.length) return [];
  const result = task('end', { COTAL_SETUP_END: JSON.stringify({ targets: rows.map(({ pid, birth, path }) => ({ pid, birth, path })) }) });
  if (!Array.isArray(result?.ended)) throw new Error('The owned task returned an invalid end response.');
  return result.ended;
}
function endReopenedApps(rows) {
  return endOwned(reopenedApps(rows, state.launcher));
}
/** close-app, before each pass of the copy. It never refuses the update and never writes a result: if
 *  the census or the end fails, the copy goes on, and a window still holding a file is met by the
 *  copy's own retries and, at worst, code 25, which opens the app to finish the update. */
function closeReopenedApps() {
  lastStep = 'close-app';
  try {
    const scan = task('census');
    if (!Array.isArray(scan?.processes)) throw new Error('The owned task returned an invalid census response.');
    const ended = endReopenedApps(scan.processes).length;
    return ended ? `Closed ${ended} Cotal window(s) opened during the update.` : 'No Cotal window was opened during the update.';
  } catch (error) {
    return `Cotal windows opened during the update could not be checked (${error.message}). Setup continues.`;
  }
}
/** held, after the copy stopped partway (code 25): which files of the installation are still held open, and
 *  by which program, from Windows Restart Manager. Read only. One line per file, "<file>: <program> (<pid>)",
 *  or a line that says none was found or why the list could not be read. It never changes setup's result. */
function heldLines(rows) {
  if (!rows.length) return ['No file of the installation was held open when setup looked.'];
  return rows.map(row => `${row.file}: ${row.name || 'a program'} (${row.pid})`);
}
function recordHeld() {
  lastStep = 'held';
  let lines;
  try {
    const result = task('held');
    if (!Array.isArray(result?.held)) throw new Error('The owned task returned an invalid held-files response.');
    lines = heldLines(result.held);
  } catch (error) {
    lines = [`The files held open could not be listed (${error.message}).`];
  }
  // Setup's code-25 result is written by the installer, which has no census. This step always completes
  // it with the census prepare recorded in the handover, as every other result carries one. Without a
  // census to write, or without a code-25 result, it refuses by name and leaves the result as it is:
  // never a result that silently lacks the census.
  try {
    const handover = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!Array.isArray(handover?.executableNames) || !Array.isArray(handover?.skippedProcesses)) throw new Error('the setup handover has no process census');
    const result = JSON.parse(readFileSync(resultFile, 'utf8'));
    if (result?.code !== 25) throw new Error('setup has not stopped partway (no code-25 result)');
    write(resultFile, { ...result, skippedProcesses: handover.skippedProcesses, executableNames: handover.executableNames });
  } catch (error) {
    lines.push(`The code-25 result could not be completed with the process census: ${error.message}.`);
    process.exitCode = 1;
  }
  writeFileSync(heldFile, `${lines.join('\r\n')}\r\n`);
  process.stdout.write(`${lines.join('\n')}\n`);
}
/**
 * Runs after setup has closed the app and before it replaces any file. A bridge the app started can
 * outlive the app (an app from before its bridges joined its job), and a running one keeps the
 * installation's Node and native modules open, so the copy would stop on a file it cannot write.
 * Wait for everything to leave the installation. An app window the person opened again is Cotal's own
 * and is ended at once, so the update completes as it would have before. After the grace period, end
 * the bridges prepare recorded, and only those (same pid, same start time). Refuse only if something
 * still runs from the installation at the limit: a program setup did not start and did not record,
 * such as a cotal command still running in a terminal, which is not setup's to end.
 */
async function drain() {
  lastStep = 'drain';
  state = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (state.schema !== 1 || state.installPath !== root || state.targetVersion !== targetVersion || state.phase !== 'copying') throw new Error('The setup handover is missing, invalid or belongs to another installation. Run the installer again.');
  const recorded = new Map((state.appBridges ?? []).map(row => [row.pid, row.birth]));
  const started = Date.now();
  let ended = false;
  for (;;) {
    const scan = task('census');
    if (!Array.isArray(scan?.processes)) throw new Error('The owned task returned an invalid census response.');
    let running = scan.processes.filter(row => row.pid !== process.pid);
    // A failed end leaves the process in the next census, and the limit below decides.
    let closed = [];
    try { closed = endReopenedApps(running); } catch { /* reported by the next pass if it still runs */ }
    if (closed.length) running = running.filter(row => !closed.includes(row.pid));
    if (running.length === 0) return;
    const elapsed = Date.now() - started;
    if (!ended && elapsed >= DRAIN_GRACE_MS) {
      ended = true;
      try { endOwned(running.filter(row => recorded.get(row.pid) === row.birth)); } catch { /* reported by the next pass if it still runs */ }
    }
    if (elapsed >= DRAIN_LIMIT_MS) {
      const names = running.map(row => `${row.name} (${row.pid})`).join(', ');
      blocking = programs(running);
      const error = new Error(`Programs from this installation were still running when setup was ready to replace its files: ${names}.`);
      error.code = 'STILL_RUNNING';
      throw error;
    }
    await delay(500);
  }
}
const DRAIN_GRACE_MS = 15_000;
const DRAIN_LIMIT_MS = 45_000;
/** What the rollback after a drain refusal actually confirmed, in one sentence for the result. */
function rollbackSentence(result) {
  if (result === 'running') return ' The previous version is still installed and its background service is running again.';
  if (result === 'unconfirmed') return ' The previous version is still installed. Its background service was started, but did not confirm it was ready.';
  return ' The previous version is still installed. Its background service was not running before the update, so it was left off.';
}
// Every file is compared with the list. A virus scanner reads a new file when it is first opened, and that is most of the time here: four
// files at once take about half as long as one after the other, and more than four gain nothing.
async function checkFiles(files) {
  const began = Date.now();
  let next = 0;
  const check = async () => {
    while (next < files.length) {
      if (Date.now() >= began + 120_000) throw new Error('Checking the new files took longer than 2 minutes. Run the installer again.');
      const file = files[next++];
      if (typeof file.path !== 'string' || file.path.split(/[\\/]/).includes('..') || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new Error('The replacement runtime inventory contains an invalid path or digest.');
      const bytes = await readFile(join(root, 'runtime', file.path));
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`The replacement runtime is incomplete at ${file.path}. Run the installer again.`);
    }
  };
  try { await Promise.all(Array.from({ length: 4 }, check)); }
  finally {
    // The first problem ends the others too.
    next = files.length;
    checkedMs = Date.now() - began;
  }
}
/** `quiet` returns what happened instead of writing a result, for a caller that writes its own. */
async function finish(rollback = false, quiet = false) {
  lastStep = rollback ? 'rollback' : 'finish';
  state = JSON.parse(readFileSync(stateFile, 'utf8'));
  if (state.schema !== 1 || state.installPath !== root || state.targetVersion !== targetVersion || !['preparing', 'copying', 'ready'].includes(state.phase)) throw new Error('The setup handover is missing, invalid or belongs to another installation. Run the installer again.');
  // An earlier run may have got as far as `ready`. Everything is checked again, and until then nothing may start from these files.
  if (!rollback && state.phase === 'ready') { state.phase = 'copying'; write(stateFile, state); }
  const native = task('inspect');
  if (Boolean(native.installed) !== state.installed || state.installed && native.receiptDigest !== state.receiptDigest) throw new Error('The owned installation changed during setup. No task was started.');
  const version = JSON.parse(readFileSync(join(root, 'runtime', 'package.json'), 'utf8')).version;
  if (version !== (rollback ? state.oldVersion : targetVersion)) throw new Error('The installed version does not match the setup handover. Run the installer again.');
  if (!rollback) {
    const manifest = JSON.parse(readFileSync(join(root, 'runtime', 'desktop-runtime.json'), 'utf8'));
    if (manifest.version !== targetVersion || !Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('The replacement runtime inventory is invalid. Run the installer again.');
    await checkFiles(manifest.files);
  }
  state.phase = 'ready';
  write(stateFile, state);
  if (state.installed && state.taskEnabled) task('enable');
  if (state.running) {
    task('start');
    await load();
    const deadline = Date.now() + 60_000;
    do {
      try {
        const reply = await modules.client.queryDaemon({ paths: modules.paths, timeoutMs: 1000 });
        if (reply.ok && reply.result.version === version && reply.result.state === 'ready') {
          rmSync(stateFile);
          if (quiet) return 'running';
          outcome(0, rollback ? 'Setup cancelled. The previous background service is running.' : `Cotal ${version} is installed and its background service is running.`, rollback ? 'cancelled' : 'updated');
          return;
        }
      } catch (error) {
        if (!(error instanceof modules.endpoint.EndpointRefusal && error.code === 'NOT_RUNNING')) throw error;
      }
      await delay(500);
    } while (Date.now() < deadline);
    if (quiet) { rmSync(stateFile); return 'unconfirmed'; }
    rmSync(stateFile);
    outcome(23, `Cotal ${version} is installed. Its background service is still starting. Open Cotal to see when it is ready.`, 'started-unconfirmed');
    return;
  }
  rmSync(stateFile);
  if (quiet) return 'off';
  outcome(0, state.recoveryMessage ?? (state.foreign ? `Cotal ${version} is installed. The service from another installation was left unchanged.` : state.installed ? `Cotal ${version} is installed. The background service remains stopped.` : `Cotal ${version} is installed. No background service was installed.`),
    undefined, 0, !state.recoveryMessage && !state.foreign && !state.installed ? 'none' : undefined);
}
try {
  if (mode === 'drain') {
    try { await drain(); process.stdout.write('Nothing runs from this installation. Setup can replace the files.\n'); }
    catch (error) {
      const code = error.code === 'STILL_RUNNING' ? 24 : 21;
      if (state?.preparedHere !== true || state.preparedBy !== process.ppid) {
        // A recovered handover: earlier files may already be the new version, so restarting the previous
        // service could run it on a mix. Leave the handover open; the next run of setup finishes it.
        outcome(code, `${error.message} No files were replaced by this run. The background service stays off until setup finishes, so run the update again once that program has closed.`, 'refused');
      } else {
        // This run prepared the handover and has replaced no file yet, so restoring the previous service
        // is exactly what abort would do. The message says only what the rollback confirmed.
        let recovery;
        try { recovery = rollbackSentence(await finish(true, true)); }
        catch (rollback) { recovery = ` Restoring the previous background service was not confirmed: ${rollback.message}. Run the installer again.`; }
        outcome(code, `${error.message} No files were replaced.${recovery}`, 'refused');
      }
    }
  } else if (mode === 'held') {
    recordHeld();
  } else if (mode === 'close-app') {
    // Ends installed app windows opened again during the copy; never the launcher, never anything else.
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (state.schema !== 1 || state.installPath !== root || state.phase !== 'copying') throw new Error('The setup handover is missing or not copying.');
    process.stdout.write(`${closeReopenedApps()}\n`);
  } else if (mode === 'finish' || mode === 'abort') {
    if (mode === 'abort' && !existsSync(stateFile)) { outcome(0, 'Setup cancelled. No service state changed.', 'cancelled'); }
    else await finish(mode === 'abort');
  } else {
    if (existsSync(stateFile)) throw new Error('An interrupted setup must be recovered by the installer before loading installed commands.');
    const native = task('inspect');
    const oldVersion = existsSync(join(root, 'runtime', 'package.json')) ? JSON.parse(readFileSync(join(root, 'runtime', 'package.json'), 'utf8')).version : null;
    state = { schema: 1, installPath: root, targetVersion, oldVersion, installed: native.installed, foreign: native.foreign ?? false, receiptDigest: native.receiptDigest ?? null, taskEnabled: native.enabled ?? false, running: false, phase: 'preparing' };
    if (native.installed) {
      await load();

      try { socket = await modules.client.openVerified({ paths: modules.paths }); }
      catch (error) { if (!(error instanceof modules.endpoint.EndpointRefusal && error.code === 'NOT_RUNNING')) throw error; }
      socket?.on('error', () => {});
      if (socket) {
        request = createServiceRequester(socket);
        const status = await request('status');
        state.oldVersion = status.version;
        state.oldPid = status.pid;
        state.oldBirth = modules.lifetime.processBirth(status.pid);
        if (!state.oldBirth || !native.enabled) throw new Error('The service lifetime or enabled state could not be confirmed.');
        prepared = true;
        try { await request('managers-prepare-restart'); }
        catch (error) {
          if (error.code !== 'SEATS_ACTIVE') throw error;
          keeping = Number(/holds (\d+) active seat/.exec(error.message)?.[1] ?? 1);
        }
        await settle(() => census(status.pid));
        // Unsupported old versions refuse rather than substituting task termination. Live seats are kept
        // only by a stop that retains their Managers; a service that cannot do that is refused, never stopped.
        retaining = keeping > 0;
        await request(retaining ? 'daemon-retain-stop' : 'daemon-stop');
        state.running = true;
      } else {
        await settle(() => census());
        if (native.instances !== 0) throw new Error('A native service instance exists without a readable listener. Run cotal daemon start and retry setup.');
      }
      write(stateFile, state);
      paused = true;
      task('disable');
      if (socket) {
        committed = true;
        try { await request(retaining ? 'daemon-retain-stop' : 'daemon-stop', true); }
        catch (error) {
          // A refusal is the service's answer that it did not stop; a lost reply or broken pipe proves nothing.
          if (retaining && error.refusal === true) committed = false;
          throw error;
        }
        socket.destroy(); socket = undefined;
        await waitDead();
      }
    } else await settle(() => census());
    state.phase = 'copying';
    // Drain may roll back only a handover this setup process prepared and has not copied over. Recovery
    // rewrites the handover without this mark, and a later setup run has another process id.
    state.preparedHere = true;
    state.preparedBy = process.ppid;
    write(stateFile, state);
    process.stdout.write('Background service prepared. Setup can replace the files.\n');
  }
} catch (error) {
  const active = error.code === 'SEATS_ACTIVE' ? Number(/holds (\d+) active seat/.exec(error.message)?.[1] ?? 1) : 0;
  let recovery = '';
  try {
    // A refused prepare already released its fence, and a retaining stop's hold ends with this connection.
    if (prepared && !committed && socket && !keeping) await request('managers-abort-restart');
    if (paused && !committed && state.taskEnabled) task('enable');
    // Only the run that wrote it takes it back. For a later one that couldn't finish, the setup is still open.
    if (mode === 'prepare' && !committed && state?.phase === 'preparing') rmSync(stateFile, { force: true });
    if (committed && mode === 'prepare') { await waitDead(); await finish(true); recovery = ' The previous service was restored.'; }
  } catch (rollback) { recovery = ` Recovery was not confirmed: ${rollback.message}. Run the installer again.`; }
  const unsupported = error.code === 'UNKNOWN_OP' ? ' This older service has no graceful stop request. After stopping its agents, run cotal daemon uninstall --yes with the old installed CLI, then run setup again.' : '';
  // "Nothing was changed" only when the rollback confirmed it; a failed one says so instead.
  const unchanged = recovery ? '' : ' Nothing was changed.';
  if (keeping && !retaining && error.foreign) outcome(20, `${keeping} agent(s) are running, and this update can't keep them running while their programs run from this installation: ${error.foreign.map(row => `${row.name} (${row.pid})`).join(', ')}.${unchanged} Stop them and choose Retry.${recovery}`, 'agents-not-kept', keeping);
  else if (retaining && !committed) outcome(20, `${keeping} agent(s) are running, and this update couldn't keep them running.${unchanged} Stop them and choose Retry. Details: ${error.message}${recovery}`, 'agents-not-kept', keeping);
  else outcome(active ? 20 : committed ? 22 : 21, `${active ? `${active} agent(s) are running. Stop them and choose Retry. ` : ''}${error.message}${unsupported}${recovery}`,'refused',active);
} finally { socket?.destroy(); }
