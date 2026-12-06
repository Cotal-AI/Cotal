import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.env.GITHUB_ACTIONS, 'true');
assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
assert.ok(['darwin', 'win32'].includes(process.platform));
const windows = process.platform === 'win32';
const previous = process.env.PREVIOUS_VERSION;
const target = process.env.TARGET_VERSION;
assert.match(previous, /^\d+\.\d+\.\d+$/);
assert.match(target, /^\d+\.\d+\.\d+$/);
assert.notEqual(previous, target);
const out = join(process.env.RUNNER_TEMP, 'published-updater-result');
const scratch = join(process.env.RUNNER_TEMP, 'published-updater-work');
mkdirSync(out, { recursive: true });
mkdirSync(scratch);
const app = windows ? join(process.env.LOCALAPPDATA, 'Cotal') : '/Applications/Cotal.app';
const executable = windows ? join(app, 'cotal-desktop.exe') : join(app, 'Contents/MacOS/cotal-desktop');
const node = windows ? join(app, 'node.exe') : join(app, 'Contents/MacOS/cotal-node');
const runtime = windows ? join(app, 'runtime') : join(app, 'Contents/Resources/runtime');
const cli = join(runtime, 'dist', 'cotal.js');
const repo = fileURLToPath(new URL('../../', import.meta.url));
const execute = promisify(execFile);
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(COTAL_|TAURI_SIGNING_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key)));
Object.assign(env, { DO_NOT_TRACK: '1', COTAL_TELEMETRY: 'off' });
// HOLD_NEW_SERVICE_SECONDS: keep the replacement service from answering for this long, to stretch the gap past the app's thirty-second limit.
const holdSeconds = Number(process.env.HOLD_NEW_SERVICE_SECONDS || 0);
assert.ok(Number.isInteger(holdSeconds) && holdSeconds >= 0 && holdSeconds <= 120, 'HOLD_NEW_SERVICE_SECONDS must be a whole number from 0 to 120');
assert.ok(holdSeconds === 0 || !windows, 'HOLD_NEW_SERVICE_SECONDS is available on macOS only: the hold suspends the new service process');
const records = [];
function record(name, value) {
  records.push({ name, value, at: new Date().toISOString() });
  writeFileSync(join(out, 'observations.json'), JSON.stringify(records, null, 2));
  console.log(`[published-update] ${name}`);
}
const run = async (file, args, options = {}) => (await execute(file, args, { env, timeout: 240_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, ...options })).stdout;
async function call(...args) {
  let raw;
  try { raw = await run(node, [cli, ...args, '--json']); }
  catch (error) { if (!error.stdout?.trim()) throw error; raw = error.stdout; }
  const envelope = JSON.parse(raw);
  return { ...envelope, ok: envelope.outcome === 'ok' };
}
async function until(name, observe, accept, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  let last;
  do {
    try { last = await observe(); if (accept(last)) { record(name, last); return last; } }
    catch (error) { last = { error: error.message }; }
    await delay(500);
  } while (Date.now() < deadline);
  throw new Error(`${name} did not complete: ${JSON.stringify(last)}`);
}
const ps = windows ? join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe') : '';
const driver = join(repo, 'desktop/test', windows ? 'win-updater-driver.ps1' : 'mac-updater-driver.swift');
async function ui(operation, ...args) {
  const raw = windows
    ? await run(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driver, '-AppPath', executable, '-Operation', operation, ...(args.length ? ['-TargetId', args[0]] : [])])
    : await run('/usr/bin/swift', [driver, app, operation, ...args]);
  const result = JSON.parse(raw);
  return windows && operation === 'text' ? result.text : result;
}
// The sidebar word, read often. A macOS reader compiled once answers in a fraction of a second; the interpreter
// recompiles the driver on every call, which is what made the earlier window samples seconds apart.
let readSurface;
async function openSurfaceReader() {
  if (windows) return async () => { const dump = await ui('dump'); return { visible: dump.visible, word: dump.nodes?.find(node => node.id === 'connection-status')?.text ?? null }; };
  const binary = join(scratch, 'mac-updater-surface');
  let reader = ['/usr/bin/swift', driver, app, 'surface'];
  try {
    await run('/usr/bin/swiftc', ['-O', driver, '-o', binary], { timeout: 300_000 });
    reader = [binary, app, 'surface'];
    record('window reader compiled', { binary });
  } catch (error) {
    record('window reader runs interpreted', { message: readable(error.message).slice(0, 600) });
  }
  // Compiled or interpreted, the reader must show it can read the word before the update starts. A reader that cannot see the
  // window would otherwise report nothing for the whole update, and nothing is not a window that stayed on Connected.
  const read = async () => JSON.parse(await run(reader[0], reader.slice(1)));
  const probe = await read();
  assert.ok(probe.visible && typeof probe.word === 'string' && probe.word.length > 0, `the window reader cannot read the sidebar word: ${JSON.stringify(probe)}`);
  record('window reader first reading', probe);
  return read;
}
// Suspend the replacement service as soon as launchd starts it, hold it, then let it go. launchd restarts a job only when it
// exits, so a suspended one stays: it exists and has not answered, which is the service coming up slowly. Fixture only.
async function launchdPid() {
  const line = (await run('/bin/launchctl', ['list'])).split('\n').find(row => row.endsWith('\tai.cotal.daemon'));
  const pid = Number(line?.split('\t')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}
async function holdReplacementService(oldPid, seconds, isOver) {
  const searchStarted = Date.now();
  let pid;
  while (!isOver() && Date.now() - searchStarted < 240_000) {
    try { pid = await launchdPid(); } catch { pid = undefined; }
    if (pid && pid !== oldPid) break;
    pid = undefined;
    await delay(100);
  }
  if (!pid) return { held: false, reason: 'no replacement service process appeared' };
  process.kill(pid, 'SIGSTOP');
  const stoppedAt = new Date().toISOString();
  try { await delay(seconds * 1000); }
  finally { process.kill(pid, 'SIGCONT'); }
  return { held: true, pid, seconds, stoppedAt, releasedAt: new Date().toISOString() };
}
// Runs of window readings whose sidebar word is not "Connected". A reading's time is when it finished. The wait the
// app counts begins at its own first failed status request, which the window does not show, so a run is a bound:
// at least first-to-last not-Connected reading, at most last Connected reading before to first one after.
// Every change of the sidebar word or of its title, in order, with the time of the first reading that showed it. A reading that
// could not read the window is its own state, so the end of a stretch with no word is visible too.
function windowChanges(samples) {
  const state = sample => {
    const value = sample.value ?? {};
    if (value.error) return { word: 'read failed', title: null };
    return { word: value.word ?? 'no word', title: value.title ?? null };
  };
  const changes = [];
  let last;
  for (const sample of samples) {
    const now = state(sample);
    if (last && last.word === now.word && last.title === now.title) continue;
    changes.push({ at: sample.at, ...(last ? { afterMs: Date.parse(sample.at) - Date.parse(changes.at(-1).at) } : {}), word: now.word, title: now.title, ...(sample.value?.titleSource ? { titleFrom: sample.value.titleSource } : {}) });
    last = now;
  }
  return changes;
}
// What the Repair button would offer, read the way it reads first: the plan, without applying it. `daemon repair` with no --apply
// calls planRepair, the same function the window's repair-plan request calls, and changes nothing.
async function readRepairPlan(label) {
  const startedAt = Date.now();
  try {
    const reply = await call('daemon', 'repair');
    const steps = (reply.result?.steps ?? []).map(step => ({ step: step.step, outcome: step.outcome, consent: step.consent ?? null, found: step.found, change: step.change ?? null }));
    return { label, at: new Date(startedAt).toISOString(), milliseconds: Date.now() - startedAt, outcome: reply.outcome, digest: reply.result?.digest ?? null, steps, ...(reply.ok ? {} : { error: reply.error?.message ?? reply.error ?? 'no plan' }) };
  } catch (error) { return { label, at: new Date(startedAt).toISOString(), milliseconds: Date.now() - startedAt, error: String(error.message ?? error).slice(0, 300) }; }
}
function windowRuns(samples) {
  const bad = sample => sample.value?.word !== 'Connected';
  const runs = [];
  for (let index = 0; index < samples.length; index++) {
    if (!bad(samples[index])) continue;
    let last = index;
    while (last + 1 < samples.length && bad(samples[last + 1])) last++;
    const before = samples[index - 1], after = samples[last + 1];
    const first = Date.parse(samples[index].at), end = Date.parse(samples[last].at);
    runs.push({ words: [...new Set(samples.slice(index, last + 1).map(sample => sample.value?.word ?? (sample.value?.error ? `read failed: ${String(sample.value.error).slice(0, 80)}` : 'no word')))], readings: last - index + 1,
      atLeastMs: end - first, atMostMs: before && after ? Date.parse(after.at) - Date.parse(before.at) : null, from: samples[index].at, to: samples[last].at });
    index = last;
  }
  return runs;
}
const installed = () => JSON.parse(readFileSync(join(runtime, 'package.json'), 'utf8')).version;
// A failed PowerShell helper reports its whole command line, and the script travels as base64: keep the readable part.
const WINDOWS_MANAGER_START_FIXED_IN = '0.198.0';
const compareVersions = (left, right) => { const a = left.split('.').map(Number), b = right.split('.').map(Number); for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const readable = text => String(text).replace(/-EncodedCommand [A-Za-z0-9+/=]{20,}/g, match => `-EncodedCommand <script of ${match.length - 16} characters>`);
// The installed service's own reply does not carry the helper's stderr. This runs the same kind of scheduler read from
// the cell, so the next red has an exit code, a duration and stderr to compare with the service's twenty-second limit.
async function schedulerProbe() {
  const script = "$ErrorActionPreference='Stop';$s=New-Object -ComObject Schedule.Service;$s.Connect();@($s.GetFolder('\\').GetTasks(1)).Count";
  const startedAt = Date.now();
  try {
    const { stdout } = await execute(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { env, timeout: 60_000, windowsHide: true });
    return { exitCode: 0, milliseconds: Date.now() - startedAt, tasks: stdout.trim() };
  } catch (error) {
    return { exitCode: error.code ?? null, signal: error.signal ?? null, milliseconds: Date.now() - startedAt, stderr: String(error.stderr ?? '').trim().slice(0, 1000) };
  }
}
async function startFixtureManager() {
  const attempts = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const startedAt = Date.now();
    try {
      const started = await fixture.startManager();
      record('fixture Manager started', { attempt, milliseconds: Date.now() - startedAt, earlierAttempts: attempts });
      return started;
    } catch (error) {
      attempts.push({ attempt, milliseconds: Date.now() - startedAt, message: readable(error.message).slice(0, 1500) });
      record('fixture Manager start failed', attempts.at(-1));
    }
  }
  const probe = windows ? await schedulerProbe() : undefined;
  record('scheduler read from the cell', probe);
  const detail = `The fixture Manager did not start on the installed ${previous} service in two attempts: ${JSON.stringify({ attempts, probe })}`;
  // The first release that starts a hosted Manager from the Windows service within the helper's time is 0.198.0. Any older
  // published service on that runner is reported as blocked by that known fault, apart from a product red and from a pass.
  if (windows && compareVersions(previous, WINDOWS_MANAGER_START_FIXED_IN) < 0) throw Object.assign(new Error(detail), { blocked: true });
  throw new Error(detail);
}
const processBirth = async pid => (await run(node, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(join(runtime, 'dist/daemon/lifetime.js')).href)}); process.stdout.write(String(m.processBirth(${Number(pid)}) ?? ''));`])).trim();
const setupResult = () => {
  if (!windows) return null;
  try { return JSON.parse(readFileSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json'), 'utf8')); }
  catch { return null; }
};

async function observeUpdate({ before, row, originalAgent, identities, peer, watcher, first }) {
  readSurface = await openSurfaceReader();
  const serviceSamples = [{ at: new Date().toISOString(), value: before }], agentSamples = [], windowSamples = [], spaceSamples = [];
  let done = false;
  const safe = async fn => { try { return await fn(); } catch (error) { return { error: error.message }; } };
  const monitor = async (samples, observe, interval) => {
    while (!done) {
      const startedAt = new Date().toISOString();
      const value = await safe(observe);
      samples.push({ startedAt, at: new Date().toISOString(), value });
      await delay(interval);
    }
  };
  const monitors = [
    monitor(serviceSamples, () => call('daemon', 'status'), 500),
    monitor(agentSamples, async () => {
      const text = `hosted-update:${Date.now()}`;
      return { answered: await peer.exchangeMessage(originalAgent.id, text) === `${started.pid}:${text}` };
    }, 350),
    monitor(windowSamples, () => readSurface(), 250),
    monitor(spaceSamples, async () => watcher.view(originalAgent.id), 500),
  ];
  let setup, version, pressError, hold;
  const planReads = [];
  const planWhenRepairShown = holdSeconds > 0 ? (async () => {
    while (!done) {
      if (windowSamples.at(-1)?.value?.word === 'Repair needed') { planReads.push(await readRepairPlan('while Repair needed is on screen')); return; }
      await delay(250);
    }
  })() : undefined;
  const holding = holdSeconds > 0 ? holdReplacementService(identities[0].pid, holdSeconds, () => done).then(result => { hold = result; record('replacement service held', result); }, error => { hold = { held: false, reason: error.message }; }) : undefined;
  try {
    try { record('occupied update requested', await ui('click', 'restart-update')); }
    catch (error) { pressError = error; }
    const deadline = Date.now() + 240_000;
    do {
      version = await safe(installed);
      setup = setupResult();
      if (pressError) break;
      if (setup?.toVersion === target && setup.code !== 0) break;
      const latest = serviceSamples.at(-1)?.value;
      if (version === target && latest?.ok && latest.result?.state === 'ready' && latest.result.version === target) break;
      await delay(500);
    } while (Date.now() < deadline);
    await delay(3000);
  } finally { done = true; await Promise.all(monitors); await holding; await planWhenRepairShown; }
  const after = await safe(() => call('daemon', 'status'));
  const afterRow = after.result?.managers?.find(item => item.space === fixture.space);
  if (holdSeconds > 0) planReads.push(await readRepairPlan('after the update, service answering'));
  for (const read of planReads) console.log(`PUBLISHED_UPDATE_REPAIR_PLAN: ${JSON.stringify(read)}`);
  const afterAgent = after.result?.agents?.find(item => item.space === fixture.space)?.agents?.find(item => item.id === originalAgent.id);
  const afterIds = await Promise.all([after.result?.pid, afterRow?.pid, started.pid].map(async pid => ({ pid, birth: pid ? await safe(() => processBirth(pid)) : null })));
  const lastOld = serviceSamples.filter(sample => sample.value.ok && sample.value.result?.pid === identities[0].pid).at(-1)?.at;
  const firstNew = serviceSamples.find(sample => sample.value.ok && sample.value.result?.pid !== identities[0].pid)?.at;
  const repairSeen = windowSamples.some(sample => sample.value?.word === 'Repair needed');
  const runs = windowRuns(windowSamples);
  const longest = runs.reduce((worst, run) => (run.atMostMs ?? 0) > (worst?.atMostMs ?? 0) ? run : worst, undefined);
  const readingIntervals = windowSamples.slice(1).map((sample, index) => Date.parse(sample.at) - Date.parse(windowSamples[index].at));
  const windowView = { readings: windowSamples.length, longestPauseBetweenReadingsMs: readingIntervals.length ? Math.max(...readingIntervals) : null,
    notConnectedRuns: runs, longestNotConnected: longest ?? null, changes: windowChanges(windowSamples),
    titleReadable: windowSamples.some(sample => typeof sample.value?.title === 'string'), wordsSeen: [...new Set(windowSamples.map(sample => sample.value?.word ?? (sample.value?.error ? 'read failed' : 'no word')))], limitMs: 30_000 };
  // What a status request saw while the replacement service was held: a missing socket and a socket nobody answers are different errors.
  const duringHold = hold?.held ? serviceSamples.filter(sample => sample.at >= hold.stoppedAt && sample.at <= hold.releasedAt) : [];
  const statusDuringHold = { requests: duringHold.length, answered: duringHold.filter(sample => sample.value?.ok).length,
    errors: [...new Set(duringHold.filter(sample => !sample.value?.ok).map(sample => String(sample.value?.error?.cause?.code ?? sample.value?.error?.code ?? sample.value?.error ?? 'no error named').slice(0, 120)))] };
  const holdRecord = holdSeconds > 0 ? { requested: holdSeconds, ...hold, pastTheLimit: hold?.held === true && holdSeconds * 1000 > windowView.limitMs, statusDuringHold } : null;
  const gap = { hold: holdRecord, repairPlans: planReads, lastOldAnswer: lastOld ?? null, firstNewAnswer: firstNew ?? null, milliseconds: lastOld && firstNew ? Date.parse(firstNew) - Date.parse(lastOld) : null, repairSeen, windowView };
  record('service answer gap', gap);
  console.log(`PUBLISHED_UPDATE_SERVICE_GAP: ${JSON.stringify(gap)}`);
  const finalApp = await safe(() => ui('describe'));
  const same = (index) => identities[index].pid === afterIds[index].pid && identities[index].birth === afterIds[index].birth;
  // The seat's own broker connection, written by the seat itself: every edge it saw, and every credential it was issued.
  const seatLog = await safe(() => readFileSync(seat.transport, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));
  const edges = Array.isArray(seatLog) ? seatLog.filter(event => typeof event.connected === 'boolean') : seatLog;
  const seatErrors = Array.isArray(seatLog) ? seatLog.filter(event => event.error).map(event => ({ at: event.at, error: String(event.error).slice(0, 160) })) : [];
  // Only a connection edge counts as a drop. An error event is recorded and shown, not judged: the endpoint raises some while healthy.
  const seatDrops = Array.isArray(edges) ? edges.filter(event => event.connected === false) : [];
  // What a second participant saw of the agent, over the whole update. A row that is not online, a different runtime, or a heartbeat that stopped
  // for longer than the presence window (6 s) is the agent leaving the space as far as the space can tell, whatever its process did.
  const presenceWindowMs = 6000;
  const watched = spaceSamples.filter(sample => sample.value !== undefined);
  const notOnline = watched.filter(sample => !sample.value || sample.value.status === 'offline');
  const runtimes = [...new Set(watched.map(sample => sample.value?.runtime).filter(Boolean))];
  const beats = watched.map(sample => sample.value?.ts).filter(Number.isFinite);
  const beatPauses = beats.slice(1).map((value, index) => value - beats[index]).filter(value => value > 0);
  const longestBeatPause = beatPauses.length ? Math.max(...beatPauses) : null;
  const offlineEvents = watcher.events.filter(event => event.id === originalAgent.id && (event.type === 'offline' || event.status === 'offline'));
  const spaceView = { readings: watched.length, notOnlineReadings: notOnline.length, offlineEvents: offlineEvents.length, runtimes, longestHeartbeatPauseMs: longestBeatPause, presenceWindowMs,
    seatConnectionDrops: seatDrops.length, seatEdges: Array.isArray(edges) ? edges.length : edges, seatErrors, watcherTransportDrops: watcher.transport.filter(event => event.connected === false).length };
  const finalEcho = await safe(async () => await peer.exchangeMessage(originalAgent.id, 'hosted-update:after') === `${started.pid}:hosted-update:after`);
  const verdicts = [
    { part: 'APP', green: version === target && finalApp.visible && finalApp.pid !== first.pid, before: { version: previous, app: first }, after: { version, app: finalApp }, reason: setup?.code === 20 ? 'setup refused, code 20, agents running' : undefined },
    { part: 'AGENT', green: same(2) && afterAgent?.lifecycleUid === originalAgent.lifecycleUid && finalEcho === true && agentSamples.every(sample => sample.value.answered === true), before: { ...identities[2], id: originalAgent.id, lifecycleUid: originalAgent.lifecycleUid }, after: { ...afterIds[2], id: afterAgent?.id, lifecycleUid: afterAgent?.lifecycleUid, finalEcho, missedExchanges: agentSamples.filter(sample => sample.value.answered !== true).length } },
    { part: 'MANAGER', green: same(1) && afterRow?.instanceId === row.instanceId && afterRow?.state === 'answering', before: { ...identities[1], instanceId: row.instanceId }, after: { ...afterIds[1], instanceId: afterRow?.instanceId, state: afterRow?.state } },
    { part: 'WINDOW', green: !repairSeen && windowSamples.some(sample => typeof sample.value?.word === 'string') && (holdSeconds === 0 || hold?.held === true), before: { word: 'Connected', hold: holdRecord }, after: { repairSeen, wordsSeen: windowView.wordsSeen, longestNotConnected: windowView.longestNotConnected, readings: windowView.readings, longestPauseBetweenReadingsMs: windowView.longestPauseBetweenReadingsMs },
      reason: !windowSamples.some(sample => typeof sample.value?.word === 'string') ? 'the window reader never returned a sidebar word during the update, so the window was not observed' : repairSeen ? `the window showed "Repair needed" while the replacement service was ${hold?.held ? `held for ${holdSeconds} s` : 'still coming up'}` : hold && !hold.held ? `the hold did not take effect: ${hold.reason}` : undefined },
    { part: 'SEAT_IN_SPACE', green: watched.length > 0 && notOnline.length === 0 && offlineEvents.length === 0 && runtimes.length === 1 && seatDrops.length === 0 && (longestBeatPause ?? 0) <= presenceWindowMs && watcher.transport.every(event => event.connected !== false),
      before: { agentId: originalAgent.id, runtime: runtimes[0] ?? null }, after: spaceView,
      reason: watched.length === 0 ? 'the second participant never saw the agent' : seatDrops.length ? `the seat's own broker connection dropped ${seatDrops.length} time(s)` : notOnline.length || offlineEvents.length ? 'the space showed the agent as not online' : runtimes.length !== 1 ? `the agent's runtime id changed: ${runtimes.length} seen` : (longestBeatPause ?? 0) > presenceWindowMs ? `the agent's heartbeat paused ${longestBeatPause} ms, past the ${presenceWindowMs} ms presence window` : 'the second participant lost its own connection during the update' },
    { part: 'SERVICE', green: same(0) && after.ok && after.result?.state === 'ready' && version === target, before: { ...identities[0], version: before.result.version }, after: { ...afterIds[0], version: after.result?.version, state: after.result?.state } },
  ];
  for (const verdict of verdicts) console.log(`PUBLISHED_UPDATE_${verdict.part}_${verdict.green ? 'GREEN' : 'RED'}: ${JSON.stringify(verdict)}`);
  writeFileSync(join(out, 'continuity.json'), JSON.stringify({ verdicts, serviceSamples, agentSamples, windowSamples, spaceSamples, spaceView, seatEdges: edges, watcherEvents: watcher.events, watcherTransport: watcher.transport, gap, setup }, null, 2));
  const red = verdicts.filter(verdict => !verdict.green);
  if (pressError) { stage = 'prerequisite'; throw pressError; }
  assert.equal(red.length, 0, red.map(verdict => `${verdict.part}: ${verdict.reason ?? JSON.stringify({ before: verdict.before, after: verdict.after })}`).join('; '));
}

async function publishedInstaller() {
  const name = windows ? `Cotal_${previous}_x64-setup.exe` : `Cotal_${previous}_${process.arch === 'arm64' ? 'aarch64' : 'x64'}.app.tar.gz`;
  const metadata = JSON.parse(await run('gh', ['api', `repos/Cotal-AI/Cotal/releases/tags/v${previous}`], { env: process.env }));
  const asset = metadata.assets.find(item => item.name === name);
  assert.ok(!metadata.draft && asset, 'Previous public release asset is missing');
  assert.match(asset.digest, /^sha256:[a-f0-9]{64}$/);
  const destination = join(scratch, name);
  await run('gh', ['release', 'download', `v${previous}`, '--repo', 'Cotal-AI/Cotal', '--pattern', name, '--dir', scratch], { env: process.env });
  const digest = createHash('sha256').update(readFileSync(destination)).digest('hex');
  assert.equal(`sha256:${digest}`, asset.digest, 'Published asset digest mismatch');
  record('verified published installer', { name, digest });
  const feed = await fetch('https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json');
  assert.ok(feed.ok, `Published feed unavailable: ${feed.status}`);
  const manifest = await feed.json();
  assert.equal(manifest.version.replace(/^v/, ''), target, 'Real feed does not publish the requested target');
  return destination;
}

async function fixtureHelpers() {
  // Keep fixture dependencies outside the replaceable install. Use the shipped package graph,
  // alongside the existing test-only helper sources, without building any package.
  const root = join(scratch, 'fixture');
  mkdirSync(root);
  cpSync(join(runtime, 'node_modules'), join(root, 'node_modules'), { recursive: true });
  const kit = join(root, 'smoke-kit');
  cpSync(join(repo, 'packages/smoke-kit'), kit, { recursive: true });
  mkdirSync(join(scratch, 'scripts'));
  cpSync(join(repo, 'scripts/mutation-command-safety.mjs'), join(scratch, 'scripts/mutation-command-safety.mjs'));
  symlinkSync(kit, join(root, 'node_modules/@cotal-ai/smoke-kit'), windows ? 'junction' : 'dir');
  for (const name of ['_fixture-space.mjs', '_fixture-seat.mjs']) cpSync(join(repo, 'bin/smoke', name), join(root, name));
  const workspace = await import(pathToFileURL(join(root, 'node_modules/@cotal-ai/workspace/dist/index.js')).href);
  const { createFixtureSpace } = await import(pathToFileURL(join(root, '_fixture-space.mjs')).href);
  const { installFixtureSeat } = await import(pathToFileURL(join(root, '_fixture-seat.mjs')).href);
  return { workspace, createFixtureSpace, installFixtureSeat };
}

let fixture, seat, manager, serviceInstalled, appInstalled, started, primaryError;
let stage = 'prerequisite';
try {
  assert.equal(existsSync(app), false, 'Hosted destination must be absent');
  const installer = await publishedInstaller();
  if (windows) await run(installer, ['/S']);
  else await run('/usr/bin/tar', ['-xzf', installer, '-C', '/Applications']);
  appInstalled = true;
  assert.equal(installed(), previous);
  const config = JSON.parse(await run(executable, ['--updater-config']));
  assert.deepEqual(config.endpoints, ['https://github.com/Cotal-AI/Cotal/releases/latest/download/desktop-latest.json']);
  assert.equal(config.test, false);
  const initial = await call('daemon', 'status');
  assert.equal(initial.error?.cause?.code, 'NOT_RUNNING');
  assert.equal((await call('daemon', 'install')).ok, true);
  serviceInstalled = true;
  await until('previous service ready', () => call('daemon', 'status'), reply => reply.ok && reply.result.version === previous && reply.result.state === 'ready');
  const { workspace, createFixtureSpace, installFixtureSeat } = await fixtureHelpers();
  fixture = await createFixtureSpace({ root: join(scratch, 'occupied'), machineHome: workspace.homeCotalDir(), runtime, node, env });
  seat = await installFixtureSeat({ root: join(scratch, 'occupied'), runtime, node, env, cwd: fixture.participant, space: fixture.space, echo: true });
  manager = await startFixtureManager();
  started = await seat.spawn(manager.instanceId);
  const before = await until('occupied fixture ready', () => call('daemon', 'status'), reply => reply.ok && reply.result.managers?.some(item => item.space === fixture.space && item.instanceId === manager.instanceId && item.state === 'answering'));
  const row = before.result.managers.find(item => item.instanceId === manager.instanceId);
  const originalAgent = before.result.agents?.find(item => item.space === fixture.space)?.agents?.find(item => item.name === started.name);
  assert.ok(originalAgent?.id, 'Joined fixture agent must appear in daemon inventory');
  const peer = await fixture.openPeer();
  const watcher = await fixture.openWatcher();
  const seenFirst = await until('second participant sees the agent', async () => watcher.view(originalAgent.id), value => value?.status && value.status !== 'offline', 30_000);
  record('second participant first sees the agent', seenFirst);
  assert.equal(await peer.exchangeMessage(originalAgent.id, 'hosted-update:before'), `${started.pid}:hosted-update:before`);
  const identities = await Promise.all([before.result.pid, row.pid, started.pid].map(async pid => ({ pid, birth: await processBirth(pid) })));
  for (const identity of identities) assert.ok(identity.birth);
  record('occupied process identities before update', identities);
  if (windows) { const child = spawn(executable, [], { env, detached: true, stdio: 'ignore' }); child.unref(); }
  else await run('/usr/bin/open', ['-n', app]);
  const first = await until('previous app visible', () => ui('describe'), value => value.visible);
  await ui('settings');
  await ui('click', 'check-updates');
  await until('published target offered', () => ui('text', 'settings-update-summary'), text => text.includes(target) && text.includes('Download update'));
  await ui('click', 'restart-update');
  await until('published target downloaded and verified', () => ui('text', 'settings-update-summary'), text => text.includes(target) && text.includes('downloaded and verified'));
  stage = 'product';
  await observeUpdate({ before, row, originalAgent, identities, peer, watcher, first });
} catch (error) {
  primaryError = error;
  let screen;
  if (appInstalled) { try { screen = await ui('dump'); } catch { /* The app may not be running. */ } }
  const setup = windows && existsSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json')) ? readFileSync(join(process.env.LOCALAPPDATA, 'CotalSetup/result.json'), 'utf8') : undefined;
  writeFileSync(join(out, 'failure.json'), JSON.stringify({ stage: error.blocked ? 'blocked' : stage, blocked: error.blocked === true ? { previous, fixedIn: WINDOWS_MANAGER_START_FIXED_IN, reason: 'the published service cannot start a hosted Manager on that runner' } : undefined, message: error.message, screen, setup }, null, 2));
  if (error.blocked) console.error(`PUBLISHED_UPDATE_WINDOWS_BLOCKED: the published ${previous} service cannot start a hosted Manager on this runner (its scheduled-task read has a 20 second PowerShell limit), fixed by #12442 in ${WINDOWS_MANAGER_START_FIXED_IN}. The app update was not reached, so this is neither a product red nor a pass. What this run measured is in failure.json and observations.json.`);
  console.error(`${error.blocked ? 'PUBLISHED_UPDATE_WINDOWS_BLOCKED_DETAIL' : stage === 'product' ? 'PUBLISHED_UPDATE_PRODUCT_RED' : 'PUBLISHED_UPDATE_CELL_RED'}: ${error.message}`);
  throw error;
} finally {
  const cleanup = [];
  for (const action of [async () => { if (started) await seat.stop(manager.instanceId); }, async () => { if (appInstalled) await ui('quit'); }, async () => { if (serviceInstalled) assert.equal((await call('daemon', 'uninstall', '--yes')).ok, true); }, async () => fixture?.close()]) {
    try { await action(); } catch (error) { cleanup.push(error.message); }
  }
  record('cleanup', cleanup);
  if (cleanup.length && !primaryError) throw new Error(`PUBLISHED_UPDATE_CELL_RED: cleanup: ${cleanup.join('; ')}`);
}
console.log('PUBLISHED_UPDATE_GREEN: target installed; original service, Manager and joined agent survived');
